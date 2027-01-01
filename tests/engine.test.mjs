import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { Engine, inferOutputType, computeSourceBudget, planPrompt, proposalPrompt, reviewPrompt,
  finalAnswerPrompt, fileSelectionPrompt, referenceSelectionPrompt, buildExcerpt, goalTokens } from '../src/engine.mjs';
import { validateRequest } from '../src/safety.mjs';
import { extractDocument } from '../src/office.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-engine-'));
  const sourceRoot = path.join(root, 'source');
  fs.mkdirSync(sourceRoot);
  const config = { sourceRoot, runsRoot: path.join(root, 'runs'), maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1000000, maxPromptChars: 65000, cliTimeoutMinutes: 1, providers: {} };
  const store = new RunStore(config.runsRoot);
  const engine = new Engine(config, store);
  return { root, config, store, engine };
}

async function waitFor(store, id, expected, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = store.read(id);
    if (expected.includes(state.status)) return state;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`상태 대기 시간 초과: ${store.read(id).status}`);
}

test('mock builder-review saves a result after review revision without touching source', async () => {
  const { config, store, engine } = setup();
  const source = path.join(config.sourceRoot, 'source.txt');
  fs.writeFileSync(source, 'Original content', 'utf8');
  const request = validateRequest(config, { goal: '익명 모의 자료의 품질 검토', workflow: 'review',
    taskType: 'text', selectedFiles: ['source.txt'], rounds: 2, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.round, 2);
  assert.equal(fs.readFileSync(source, 'utf8'), 'Original content');
  assert.ok(store.outputFiles(state.id).some(file => file.path === 'result.md'));
  assert.ok(finished.events.some(event => event.kind === 'revision'));
});

test('manual stop and resume reuse the same run without source changes', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '모의 공동 작업을 진행합니다', workflow: 'collaborate',
    taskType: 'text', selectedFiles: [], rounds: 2, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  await new Promise(resolve => setTimeout(resolve, 150));
  engine.stop(state.id);
  assert.equal((await waitFor(store, state.id, ['stopped', 'failed'])).status, 'stopped');
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.ok(store.outputFiles(state.id).some(file => file.path === 'review_report.md'));
});

test('document mode creates a readable Word result in the run folder', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 Word 문서 작성', workflow: 'review',
    taskType: 'document', selectedFiles: [], rounds: 1, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed'], 60000);
  assert.equal(finished.status, 'completed', finished.error);
  const result = path.join(store.directory(state.id), 'output', 'document_reviewed.docx');
  assert.ok(fs.statSync(result).size > 0);
  const content = await extractDocument(result, path.join(store.directory(state.id), 'steps'));
  assert.ok(content.paragraphs.some(paragraph => paragraph.includes('모의 작업 결과')));
});

test('automatic output inference recognizes the staged mock PPT and Word requests', () => {
  assert.equal(inferOutputType('슬라이드 문구 수정', [{ staged: 'D:\\runs\\input\\mock.pptx' }]), 'presentation');
  assert.equal(inferOutputType('Word 문서 작성', []), 'document');
  assert.equal(inferOutputType('SAS 결과 검토', []), 'text');
});

// A goal can contain many generic words that each match dozens of early, irrelevant passages
// in a long document (so their windows alone could fill the whole cap), while the one keyword
// that actually pinpoints the relevant passage occurs only once, late in the document. The
// rare/late keyword's window must still survive a tight cap, and a truthful truncated flag
// must still be reported since the document could not fit entirely.
test('buildExcerpt keeps a late, rare goal keyword under a tight cap instead of only early matches', () => {
  const commonWords = ['검토', '자료', '결과', '분석'];
  const filler = (word, repeats) => `${word} 문단입니다. `.repeat(repeats);
  const earlyNoise = commonWords.map(word => filler(word, 400)).join('\n');
  const lateKeyword = 'ZQX특이사항';
  const tailSection = `${lateKeyword} 이 값이 핵심 발견입니다.\n${'마무리 '.repeat(200)}`;
  const fullText = `${earlyNoise}\n${tailSection}`;
  assert.ok(fullText.length > 4000, '테스트 문서가 cap보다 커야 합니다.');

  const goal = `${commonWords.join(' ')} ${lateKeyword}`;
  const tokens = goalTokens(goal);
  const { text, truncated } = buildExcerpt(fullText, 4000, tokens);

  assert.ok(truncated, '문서 전체가 들어가지 않으면 truncated는 true여야 합니다.');
  assert.ok(text.length <= 4000);
  assert.ok(text.includes(lateKeyword), '늦게 등장하는 희귀 키워드 주변 본문이 살아남아야 합니다.');
});

// Every prompt a provider ever receives (plan/proposal/review/final answer, plus the two
// automatic-selection prompts) must fit config.maxPromptChars by construction, even in the
// worst case: a long goal, long chat history, attached-image summary, several unread/
// truncated references, and a large plan/proposal/review payload all at once.
test('every prompt builder stays within config.maxPromptChars even under worst-case inputs', () => {
  const config = { maxPromptChars: 65000 };
  const goal = '가'.repeat(16000);
  const history = Array.from({ length: 400 }, (_, i) => `이전 턴 ${i}: ${'나'.repeat(40)}`);
  const evidenceNotes = Array.from({ length: 30 }, (_, i) => ({ source: `참고자료${i}.pptx`,
    status: i % 2 === 0 ? 'truncated' : 'skipped-budget', note: '분량 제한으로 일부만 읽었습니다.' }));
  const budget = computeSourceBudget(config, goal.length, JSON.stringify(history).length, true);
  assert.ok(budget >= 1500);
  const sourceText = 'X'.repeat(budget);
  const inputs = [{ originalRelative: 'input01.pptx' }, { originalRelative: 'input02.docx' }];
  const context = { goal, history, inputs, sourceText, visualSummary: '시각 요약 '.repeat(300),
    evidenceNotes, pins: { builder: { provider: 'codex', model: 'gpt', effort: 'high' } },
    availableProviders: ['codex', 'claude', 'antigravity'], hasImages: true, requestWorkflow: 'auto',
    maxPromptChars: config.maxPromptChars };
  const plan = { summary: '계획 요약 '.repeat(300), acceptance: Array.from({ length: 12 }, (_, i) => `조건 ${i}`.repeat(20)) };
  const proposal = { summary: '제안 요약 '.repeat(800),
    files: [{ path: 'result.md', content: 'Y'.repeat(50000) }], pptEdits: [] };
  const review = { decision: 'REVISE', summary: '검토 요약 '.repeat(300), issues: [{ severity: 'major', message: '이슈'.repeat(100) }] };

  for (const prompt of [
    planPrompt(context),
    proposalPrompt(context, plan, `직전 제안: ${'Z'.repeat(20000)}`),
    reviewPrompt(context, plan, proposal),
    finalAnswerPrompt(context, plan, proposal, review, ['result.md', 'document_reviewed.docx'])
  ]) {
    assert.ok(prompt.length <= config.maxPromptChars, `prompt length ${prompt.length} exceeds ${config.maxPromptChars}`);
  }

  const inventory = Array.from({ length: 500 }, (_, i) => ({ path: `folder/very_long_file_name_${i}.txt`, bytes: 123456 }));
  const selectionContext = { goal, history, inventory, maxSelectedFiles: 3, maxPromptChars: config.maxPromptChars,
    attachedPresentation: false, attachedDocument: false };
  assert.ok(fileSelectionPrompt(selectionContext).length <= config.maxPromptChars);

  const referenceCandidates = Array.from({ length: 60 }, (_, i) => ({
    rootIndex: i % 3, rootLabel: `참고 폴더 ${i % 3}`, relative: `deep/nested/reference_file_${i}.pptx`,
    kind: 'document', bytes: 654321, explicit: false }));
  const referenceContext = { goal, history, referenceCandidates, maxSelectedReferences: 8,
    maxPromptChars: config.maxPromptChars };
  assert.ok(referenceSelectionPrompt(referenceContext).length <= config.maxPromptChars);
});
