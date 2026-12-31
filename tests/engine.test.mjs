import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { Engine, inferOutputType } from '../src/engine.mjs';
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
