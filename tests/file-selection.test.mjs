import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';
import { AttachmentStore } from '../src/attachments.mjs';
import { Engine } from '../src/engine.mjs';
import { validateRequest, buildWorkspaceInventory, validateSelectedFileNames, enforceSolePresentation } from '../src/safety.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-autoselect-'));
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

test('omitting selectedFiles enables automatic selection; passing it (even empty) keeps the legacy manual path', () => {
  const { config } = setup();
  const auto = validateRequest(config, { goal: '익명 목표만으로 자동 선택 확인', workflow: 'solo', mock: true });
  assert.equal(auto.autoSelectFiles, true);
  assert.deepEqual(auto.inputs, []);
  const manual = validateRequest(config, { goal: '명시적으로 빈 선택 유지', workflow: 'solo', mock: true, selectedFiles: [] });
  assert.equal(manual.autoSelectFiles, false);
  assert.deepEqual(manual.inputs, []);
});

test('automatic mock selection picks only files the goal mentions, zero when nothing matches, and stages them idempotently', async () => {
  const { config, store, engine } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'quarterly_report.txt'), 'content', 'utf8');
  fs.writeFileSync(path.join(config.sourceRoot, 'unrelated_notes.txt'), 'content', 'utf8');

  const matching = validateRequest(config, { goal: 'quarterly_report 파일의 품질을 검토해 주세요', workflow: 'solo', mock: true });
  const matchState = store.create(matching);
  engine.start(matchState.id);
  const matchFinished = await waitFor(store, matchState.id, ['completed', 'failed']);
  assert.equal(matchFinished.status, 'completed', matchFinished.error);
  assert.deepEqual(matchFinished.selectedFiles, ['quarterly_report.txt']);
  assert.equal(matchFinished.request.inputs.length, 1);
  assert.equal(matchFinished.request.inputs[0].originalRelative, 'quarterly_report.txt');
  assert.ok(fs.existsSync(matchFinished.request.inputs[0].staged));
  assert.equal(fs.readFileSync(path.join(config.sourceRoot, 'quarterly_report.txt'), 'utf8'), 'content');

  const none = validateRequest(config, { goal: '파일 이름을 언급하지 않는 일반적인 목표입니다', workflow: 'solo', mock: true });
  const noneState = store.create(none);
  engine.start(noneState.id);
  const noneFinished = await waitFor(store, noneState.id, ['completed', 'failed']);
  assert.equal(noneFinished.status, 'completed', noneFinished.error);
  assert.deepEqual(noneFinished.selectedFiles, []);
  assert.deepEqual(noneFinished.request.inputs, []);
});

test('resuming after a stop does not re-stage or duplicate automatically selected files', async () => {
  const { config, store, engine } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'budget_plan.txt'), 'content', 'utf8');
  const request = validateRequest(config, { goal: 'budget_plan 내용을 검토해 주세요', workflow: 'review', mock: true, rounds: 2 });
  const state = store.create(request);
  engine.start(state.id);
  await new Promise(resolve => setTimeout(resolve, 150));
  engine.stop(state.id);
  await waitFor(store, state.id, ['stopped', 'failed']);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.deepEqual(finished.selectedFiles, ['budget_plan.txt']);
  assert.equal(finished.request.inputs.length, 1);
});

test('HEAD cannot select a path outside the shown inventory, beyond the max count, or a PPT alongside anything else', () => {
  const inventory = [{ path: 'a.txt', bytes: 10 }, { path: 'b.txt', bytes: 10 },
    { path: 'c.pptx', bytes: 10 }, { path: 'd.pptx', bytes: 10 }];
  assert.throws(() => validateSelectedFileNames(['../outside.txt'], inventory, 3));
  assert.throws(() => validateSelectedFileNames(['secret.env'], inventory, 3));
  assert.throws(() => validateSelectedFileNames(['a.txt', 'b.txt', 'c.pptx', 'd.pptx'], inventory, 3));
  assert.throws(() => validateSelectedFileNames(['c.pptx', 'd.pptx'], inventory, 3));
  // A PPTX must be the sole selection, not just capped at one PPTX among others.
  assert.throws(() => validateSelectedFileNames(['a.txt', 'c.pptx'], inventory, 3));
  assert.deepEqual(validateSelectedFileNames([], inventory, 3), []);
  assert.deepEqual(validateSelectedFileNames(['c.pptx'], inventory, 3), ['c.pptx']);
  assert.deepEqual(validateSelectedFileNames(['a.txt', 'b.txt'], inventory, 3), ['a.txt', 'b.txt']);
});

test('HEAD mock file selection never pairs a PPTX with another file', async () => {
  const { config, store, engine } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'budget_plan.txt'), 'content', 'utf8');
  fs.writeFileSync(path.join(config.sourceRoot, 'quarterly_deck.pptx'), 'content', 'utf8');
  const request = validateRequest(config,
    { goal: 'budget_plan과 quarterly_deck 내용을 모두 검토해 주세요', workflow: 'solo', mock: true });
  const state = store.create(request);
  engine.start(state.id);
  // Stop right after HEAD's auto-selection lands, before the engine goes on
  // to extract the staged PPTX (which needs real Office automation).
  const deadline = Date.now() + 10000;
  while (store.read(state.id).selectedFiles === undefined && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const selected = store.read(state.id).selectedFiles;
  engine.stop(state.id);
  await waitFor(store, state.id, ['stopped', 'failed', 'completed']);
  assert.deepEqual(selected, ['quarterly_deck.pptx']);
});

test('validateRequest only treats a genuinely omitted selectedFiles as automatic selection; any present non-array value is rejected', () => {
  const { config } = setup();
  assert.throws(() => validateRequest(config, { goal: '잘못된 선택 파일 형식 확인용 목표', workflow: 'solo', mock: true, selectedFiles: null }));
  assert.throws(() => validateRequest(config, { goal: '잘못된 선택 파일 형식 확인용 목표', workflow: 'solo', mock: true, selectedFiles: 'a.txt' }));
  assert.throws(() => validateRequest(config, { goal: '잘못된 선택 파일 형식 확인용 목표', workflow: 'solo', mock: true, selectedFiles: 42 }));
  assert.throws(() => validateRequest(config, { goal: '잘못된 선택 파일 형식 확인용 목표', workflow: 'solo', mock: true, selectedFiles: {} }));
  const auto = validateRequest(config, { goal: '선택 파일을 아예 생략한 목표입니다', workflow: 'solo', mock: true });
  assert.equal(auto.autoSelectFiles, true);
});

test('workspace inventory excludes blocked segments, oversized files and the app runs folder', () => {
  const { config } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'normal.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(config.sourceRoot, '.env'), 'SECRET=1', 'utf8');
  fs.mkdirSync(path.join(config.sourceRoot, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(config.sourceRoot, 'runs', 'leaked.txt'), 'x', 'utf8');
  fs.writeFileSync(path.join(config.sourceRoot, 'huge.txt'), 'x'.repeat(config.maxFileBytes + 1), 'utf8');
  const nestedRunsConfig = { ...config, runsRoot: path.join(config.sourceRoot, 'runs') };
  const inventory = buildWorkspaceInventory(nestedRunsConfig, config.sourceRoot);
  const paths = inventory.map(item => item.path);
  assert.ok(paths.includes('normal.txt'));
  assert.ok(!paths.includes('.env'));
  assert.ok(!paths.some(p => p.startsWith('runs/')));
  assert.ok(!paths.includes('huge.txt'));
});

test('a stageInputs failure midway leaves filesStaged unset and the retry stages a clean, non-duplicated set', () => {
  const { config, store } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'first.txt'), 'first', 'utf8');
  fs.writeFileSync(path.join(config.sourceRoot, 'second.txt'), 'second', 'utf8');
  const request = validateRequest(config, { goal: '부분 복사 실패 재시도 확인용 목표', workflow: 'solo', mock: true });
  const state = store.create(request);

  const missingFull = path.join(config.sourceRoot, 'missing.txt');
  const items = [
    { relative: 'first.txt', full: path.join(config.sourceRoot, 'first.txt'), bytes: 5 },
    { relative: 'missing.txt', full: missingFull, bytes: 5 }
  ];
  assert.throws(() => store.stageInputs(state.id, items));
  const afterFailure = store.read(state.id);
  assert.equal(afterFailure.request.filesStaged, undefined);
  assert.deepEqual(afterFailure.request.inputs, []);

  const retryItems = [
    { relative: 'first.txt', full: path.join(config.sourceRoot, 'first.txt'), bytes: 5 },
    { relative: 'second.txt', full: path.join(config.sourceRoot, 'second.txt'), bytes: 6 }
  ];
  const staged = store.stageInputs(state.id, retryItems);
  assert.equal(staged.request.filesStaged, true);
  assert.equal(staged.request.inputs.length, 2);
  assert.deepEqual(staged.request.inputs.map(i => i.originalRelative), ['first.txt', 'second.txt']);
  const names = staged.request.inputs.map(i => path.basename(i.staged));
  assert.equal(new Set(names).size, names.length);
  for (const input of staged.request.inputs) {
    assert.ok(fs.existsSync(input.staged));
  }

  // Idempotent: a second call with different items is a no-op once staged.
  const again = store.stageInputs(state.id, []);
  assert.equal(again.request.inputs.length, 2);
});

test('enforceSolePresentation rejects more than one PPTX or a PPTX mixed with anything else', () => {
  assert.throws(() => enforceSolePresentation([{ relative: 'a.pptx' }, { relative: 'b.pptx' }]), /한 번에 하나만/);
  assert.throws(() => enforceSolePresentation([{ relative: 'a.pptx' }, { relative: 'b.txt' }]), /함께 선택할 수 없습니다/);
  assert.doesNotThrow(() => enforceSolePresentation([{ relative: 'a.pptx' }]));
  assert.doesNotThrow(() => enforceSolePresentation([{ relative: 'a.txt' }, { relative: 'b.txt' }]));
});

test('an attached PPT blocks automatic selection of any workspace file, staging only the attachment', async () => {
  const { config, store, engine } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'budget_plan.txt'), 'content', 'utf8');
  const chats = new ChatStore(config.runsRoot, store);
  const attachments = new AttachmentStore(config.runsRoot, { maxAttachments: 5, maxFileBytes: 1_000_000, maxImageBytes: 1_000_000 });
  const chat = chats.create(null, config.sourceRoot, false);
  const uploaded = attachments.upload(chat.id, 'deck.pptx', Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]));
  const resolved = attachments.resolve(chat.id, [uploaded.id]);

  const request = validateRequest(config, { goal: 'budget_plan과 deck 내용을 모두 반영해 주세요', workflow: 'solo', mock: true },
    { documents: resolved, images: [] });
  assert.equal(request.autoSelectFiles, true);
  const state = store.create(request);
  await engine.autoSelectFiles(state.id, state, new AbortController().signal);
  const finished = store.read(state.id);
  assert.deepEqual(finished.selectedFiles, []);
  assert.equal(finished.request.inputs.length, 1);
  assert.equal(finished.request.inputs[0].originalRelative, 'deck.pptx');
});

test('an attached document blocks automatic selection of a workspace PPT, staging only the attachment', async () => {
  const { config, store, engine } = setup();
  fs.writeFileSync(path.join(config.sourceRoot, 'quarterly_deck.pptx'), 'content', 'utf8');
  const chats = new ChatStore(config.runsRoot, store);
  const attachments = new AttachmentStore(config.runsRoot, { maxAttachments: 5, maxFileBytes: 1_000_000, maxImageBytes: 1_000_000 });
  const chat = chats.create(null, config.sourceRoot, false);
  const uploaded = attachments.upload(chat.id, 'notes.txt', Buffer.from('attached notes', 'utf8'));
  const resolved = attachments.resolve(chat.id, [uploaded.id]);

  const request = validateRequest(config, { goal: 'notes와 quarterly_deck 내용을 모두 반영해 주세요', workflow: 'solo', mock: true },
    { documents: resolved, images: [] });
  assert.equal(request.autoSelectFiles, true);
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.deepEqual(finished.selectedFiles, []);
  assert.equal(finished.request.inputs.length, 1);
  assert.equal(finished.request.inputs[0].originalRelative, 'notes.txt');
});

test('a symlinked file inside the workspace never enters the inventory', t => {
  const { config } = setup();
  const target = path.join(config.sourceRoot, 'real.txt');
  fs.writeFileSync(target, 'content', 'utf8');
  const link = path.join(config.sourceRoot, 'linked.txt');
  try {
    fs.symlinkSync(target, link, 'file');
  } catch {
    t.skip('symlink creation requires elevated privileges on this machine');
    return;
  }
  const inventory = buildWorkspaceInventory(config, config.sourceRoot);
  const paths = inventory.map(item => item.path);
  assert.ok(paths.includes('real.txt'));
  assert.ok(!paths.includes('linked.txt'));
});
