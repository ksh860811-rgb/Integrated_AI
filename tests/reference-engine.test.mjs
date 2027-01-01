import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { Engine, sourceContext } from '../src/engine.mjs';
import { validateRequest } from '../src/safety.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-reference-engine-'));
  const sourceRoot = path.join(root, 'project');
  fs.mkdirSync(sourceRoot);
  const config = { sourceRoot, runsRoot: path.join(root, 'runs'), maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1000000, maxPromptChars: 65000, maxGoalChars: 16000, cliTimeoutMinutes: 1, providers: {} };
  const store = new RunStore(config.runsRoot);
  const engine = new Engine(config, store);
  return { root, config, store, engine };
}

async function waitFor(store, id, expected, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = store.read(id);
    if (expected.includes(state.status)) return state;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`상태 대기 시간 초과: ${store.read(id).status}`);
}

test('discoverReferences finds material inside an explicit external folder, excludes a backup folder, and never stages anything as an editable input', async () => {
  const { root, config, store, engine } = setup();
  const external = path.join(root, 'external_refs');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'protocol.docx'), 'mock', 'utf8');
  fs.mkdirSync(path.join(external, '백업'));
  fs.writeFileSync(path.join(external, '백업', 'old_protocol.docx'), 'mock', 'utf8');

  const goal = `${external} 폴더에서 protocol 자료를 참고하되 백업은 제외해 주세요`;
  const request = validateRequest(config, { goal, workflow: 'solo', mock: true, selectedFiles: [] });
  const state = store.create(request);
  await engine.discoverReferences(state.id, state, new AbortController().signal);
  const finished = store.read(state.id);

  assert.equal(finished.request.inputs.length, 0, '참고 자료 탐색은 편집 대상 입력을 전혀 건드리지 않아야 합니다.');
  assert.ok(finished.selectedReferences.some(ref => ref.relative === 'protocol.docx'));
  assert.ok(!finished.selectedReferences.some(ref => ref.relative.includes('old_protocol.docx')));
  assert.ok(finished.events.some(event => event.stage === 'reference_discovery'));
});

test('an explicit path the user never typed and a missing path are both surfaced, never silently dropped', async () => {
  const { config, store, engine } = setup();
  const goal = 'D:\\이런_경로는_없습니다\\refs 폴더를 참고해 검토해 주세요';
  const request = validateRequest(config, { goal, workflow: 'solo', mock: true, selectedFiles: [] });
  const state = store.create(request);
  await engine.discoverReferences(state.id, state, new AbortController().signal);
  const finished = store.read(state.id);
  assert.ok(finished.events.some(event => event.stage === 'reference_discovery' && event.kind === 'warning' &&
    event.message.includes('찾을 수 없는 경로')));
});

test('a Word plan citing two PPT references plus SAS/Word reference docs keeps the single editable-PPT rule and resolves to document output', async () => {
  const { root, config, store, engine } = setup();
  const external = path.join(root, 'external_refs');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'deck1.pptx'), 'mock', 'utf8');
  fs.writeFileSync(path.join(external, 'deck2.pptx'), 'mock', 'utf8');
  fs.writeFileSync(path.join(external, 'sap.sas'), 'mock', 'utf8');
  fs.writeFileSync(path.join(external, 'protocol.docx'), 'mock', 'utf8');

  const goal = `${external} 폴더의 deck1.pptx와 deck2.pptx, sap.sas, protocol.docx를 참고해서 새 워드 보고서를 작성해줘`;
  const request = validateRequest(config, { goal, workflow: 'solo', taskType: 'auto', mock: true, selectedFiles: [] });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed'], 45000);
  assert.equal(finished.status, 'completed', finished.error);

  // Editable input selection never saw the external folder at all (it only scans the
  // project/workspace root), so the single-PPTX editable-input invariant is untouched.
  assert.equal(finished.request.inputs.length, 0);

  const pptxReferences = finished.selectedReferences.filter(ref => ref.ext === '.pptx');
  assert.equal(pptxReferences.length, 2, '읽기 전용 참고 자료로는 PPT 두 개를 함께 선택할 수 있어야 합니다.');
  assert.ok(finished.selectedReferences.some(ref => ref.ext === '.sas'));
  assert.ok(finished.selectedReferences.some(ref => ref.ext === '.docx'));

  assert.equal(finished.outputType, 'document');
  assert.ok(finished.result.files.some(file => file.path === 'document_reviewed.docx'));
});

test('sourceContext keeps a keyword-centered excerpt of a long reference instead of only its first characters, so a keyword near the end is not missed', async () => {
  const { root, config, store, engine } = setup();
  const external = path.join(root, 'external_refs');
  fs.mkdirSync(external);
  const keyword = 'specialendpointxyz';
  const longText = `${'가'.repeat(30000)}\n${keyword} 관련 핵심 결과 문단\n`;
  fs.writeFileSync(path.join(external, 'protocol_long.txt'), longText, 'utf8');

  const goal = `${external} 폴더의 protocol_long.txt를 참고해서 ${keyword}에 대한 새 워드 보고서를 작성해줘`;
  const request = validateRequest(config, { goal, workflow: 'solo', taskType: 'auto', mock: true, selectedFiles: [] });
  const state = store.create(request);
  await engine.discoverReferences(state.id, state, new AbortController().signal);
  const discovered = store.read(state.id);
  assert.ok(discovered.selectedReferences.some(ref => ref.relative === 'protocol_long.txt'));

  const context = await sourceContext(store, discovered, config);
  assert.ok(context.sourceText.includes(keyword),
    '목표와 연관된 자료 끝부분의 핵심 키워드가 앞부분만 자르는 방식 때문에 빠지면 안 됩니다.');
  assert.ok(context.sourceText.length <= config.maxPromptChars);
});

test('two lengthy reference text files no longer throw "추출 텍스트가 너무 깁니다"; the run completes with a final answer and Word output', async () => {
  const { root, config, store, engine } = setup();
  const external = path.join(root, 'external_refs');
  fs.mkdirSync(external);
  fs.writeFileSync(path.join(external, 'sap_long.sas'), '나'.repeat(60000), 'utf8');
  fs.writeFileSync(path.join(external, 'protocol_long.txt'), '다'.repeat(60000), 'utf8');

  const goal = `${external} 폴더의 sap_long.sas와 protocol_long.txt를 참고해서 새 워드 보고서를 작성해줘`;
  const request = validateRequest(config, { goal, workflow: 'solo', taskType: 'auto', mock: true, selectedFiles: [] });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed'], 45000);
  assert.equal(finished.status, 'completed', finished.error);
  assert.ok(!finished.events.some(event => /너무 깁니다/.test(event.message)));
  assert.equal(finished.selectedReferences.length, 2);
  assert.ok(typeof finished.result.finalAnswer === 'string' && finished.result.finalAnswer.length > 0);
  assert.ok(finished.result.files.some(file => file.path === 'document_reviewed.docx'));
});
