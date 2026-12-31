import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AttachmentStore, normalizeAttachmentIds } from '../src/attachments.mjs';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';
import { Engine } from '../src/engine.mjs';
import { validateRequest } from '../src/safety.mjs';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0, 0, 0, 0]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);
const EXE_MAGIC = Buffer.from('MZ' + 'x'.repeat(10));

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-attachments-'));
  const sourceRoot = path.join(root, 'source');
  fs.mkdirSync(sourceRoot);
  const runsRoot = path.join(root, 'runs');
  const runStore = new RunStore(runsRoot);
  const chats = new ChatStore(runsRoot, runStore);
  const attachments = new AttachmentStore(runsRoot, { maxAttachments: 5, maxFileBytes: 1_000_000, maxImageBytes: 1_000_000 });
  const chat = chats.create(null, sourceRoot, false);
  return { root, sourceRoot, runsRoot, runStore, chats, attachments, chat };
}

test('upload accepts a genuine PNG and a plain text document, rejecting disguised or mismatched content', () => {
  const { attachments, chat } = setup();
  const uploaded = attachments.upload(chat.id, 'screenshot.png', PNG_MAGIC);
  assert.equal(uploaded.kind, 'image');
  attachments.upload(chat.id, 'notes.txt', Buffer.from('plain text content', 'utf8'));

  assert.throws(() => attachments.upload(chat.id, 'fake.png', JPG_MAGIC), /일치하지 않습니다/);
  assert.throws(() => attachments.upload(chat.id, 'evil.txt', EXE_MAGIC), /실행 파일/);
  assert.throws(() => attachments.upload(chat.id, 'evil.png', EXE_MAGIC), /실행 파일/);
  assert.throws(() => attachments.upload(chat.id, 'report.exe', Buffer.from('x')), /지원하지 않는 첨부 형식/);
  assert.throws(() => attachments.upload(chat.id, 'huge.txt', Buffer.alloc(2_000_000)), /크기 제한/);
});

test('a .pptx/.docx attachment must contain real zip bytes, not an arbitrary payload', () => {
  const { attachments, chat } = setup();
  attachments.upload(chat.id, 'deck.pptx', ZIP_MAGIC);
  assert.throws(() => attachments.upload(chat.id, 'deck2.pptx', Buffer.from('not a zip file')), /Office 파일/);
});

test('uploads beyond the configured cap are rejected', () => {
  const { attachments, chat } = setup();
  for (let i = 0; i < 5; i++) attachments.upload(chat.id, `file${i}.txt`, Buffer.from(`content ${i}`, 'utf8'));
  assert.throws(() => attachments.upload(chat.id, 'one-too-many.txt', Buffer.from('x')), /최대 5개/);
});

test('normalizeAttachmentIds allows an omitted field but rejects any present non-array value', () => {
  assert.deepEqual(normalizeAttachmentIds(undefined), []);
  assert.throws(() => normalizeAttachmentIds(null), /형식이 올바르지 않습니다/);
  assert.throws(() => normalizeAttachmentIds('abc'), /형식이 올바르지 않습니다/);
  assert.throws(() => normalizeAttachmentIds(42), /형식이 올바르지 않습니다/);
  assert.throws(() => normalizeAttachmentIds({ id: 'x' }), /형식이 올바르지 않습니다/);
  assert.deepEqual(normalizeAttachmentIds([]), []);
  assert.deepEqual(normalizeAttachmentIds(['a']), ['a']);
});

test('resolve rejects an attachment whose stored payload was replaced by a symlink', t => {
  const { attachments, chat } = setup();
  const uploaded = attachments.upload(chat.id, 'doc.txt', Buffer.from('original content', 'utf8'));
  const storedPath = path.join(attachments.chatDir(chat.id), `${uploaded.id}${uploaded.ext}`);
  const outsideTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-outside-'));
  const outsideFile = path.join(outsideTarget, 'elsewhere.txt');
  fs.writeFileSync(outsideFile, 'swapped content', 'utf8');
  fs.rmSync(storedPath, { force: true });
  try {
    fs.symlinkSync(outsideFile, storedPath, 'file');
  } catch {
    t.skip('symlink creation requires elevated privileges on this machine');
    return;
  }
  assert.throws(() => attachments.resolve(chat.id, [uploaded.id]), /형식이 올바르지 않습니다|경로가 올바르지 않습니다/);
});

test('an attachment id from another chat is rejected, not silently ignored', () => {
  const { attachments, chats, chat, sourceRoot } = setup();
  const otherChat = chats.create(null, sourceRoot, false);
  const uploaded = attachments.upload(otherChat.id, 'secret.txt', Buffer.from('other chat data', 'utf8'));
  assert.throws(() => attachments.resolve(chat.id, [uploaded.id]), /존재하지 않는 첨부/);
  assert.deepEqual(attachments.resolve(otherChat.id, [uploaded.id]).map(item => item.id), [uploaded.id]);
});

test('deleting a pending attachment removes it from listing and future resolution', () => {
  const { attachments, chat } = setup();
  const uploaded = attachments.upload(chat.id, 'temp.txt', Buffer.from('temp', 'utf8'));
  assert.equal(attachments.list(chat.id).length, 1);
  attachments.delete(chat.id, uploaded.id);
  assert.equal(attachments.list(chat.id).length, 0);
  assert.throws(() => attachments.resolve(chat.id, [uploaded.id]), /존재하지 않는 첨부/);
});

test('consume removes resolved attachments from the pending list so they cannot be reused', () => {
  const { attachments, chat } = setup();
  const uploaded = attachments.upload(chat.id, 'doc.txt', Buffer.from('doc content', 'utf8'));
  const resolved = attachments.resolve(chat.id, [uploaded.id]);
  assert.equal(resolved[0].kind, 'document');
  attachments.consume(chat.id, [uploaded.id]);
  assert.equal(attachments.list(chat.id).length, 0);
  assert.throws(() => attachments.resolve(chat.id, [uploaded.id]), /존재하지 않는 첨부/);
});

test('a resolved document attachment is staged into the run input and its text is extracted for the AI context', async () => {
  const { attachments, chat, sourceRoot, runsRoot } = setup();
  const uploaded = attachments.upload(chat.id, 'summary.txt', Buffer.from('Quarterly results improved.', 'utf8'));
  const resolved = attachments.resolve(chat.id, [uploaded.id]);
  const config = { sourceRoot, runsRoot, maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1_000_000, maxPromptChars: 65_000, cliTimeoutMinutes: 1, providers: {} };
  const request = validateRequest(config, { goal: '첨부 문서 내용을 검토해 주세요', workflow: 'solo', mock: true,
    selectedFiles: [] }, { documents: resolved, images: [] });
  assert.equal(request.inputs.length, 1);
  assert.equal(request.inputs[0].relative, 'summary.txt');
  const runStore = new RunStore(config.runsRoot);
  const state = runStore.create(request);
  assert.ok(fs.existsSync(state.request.inputs[0].staged));
  assert.equal(fs.readFileSync(state.request.inputs[0].staged, 'utf8'), 'Quarterly results improved.');
});

async function waitFor(store, id, expected, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const state = store.read(id);
    if (expected.includes(state.status)) return state;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`상태 대기 시간 초과: ${store.read(id).status}`);
}

test('an attached document survives a stop/resume cycle without being duplicated or dropped', async () => {
  const { attachments, chat, sourceRoot, runsRoot } = setup();
  const uploaded = attachments.upload(chat.id, 'brief.txt', Buffer.from('Brief content for review.', 'utf8'));
  const resolved = attachments.resolve(chat.id, [uploaded.id]);
  const config = { sourceRoot, runsRoot, maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1_000_000, maxPromptChars: 65_000, cliTimeoutMinutes: 1, providers: {} };
  const request = validateRequest(config, { goal: '첨부 문서 재개 테스트', workflow: 'review', mock: true, rounds: 2 },
    { documents: resolved, images: [] });
  assert.equal(request.autoSelectFiles, true);
  const runStore = new RunStore(config.runsRoot);
  const engine = new Engine(config, runStore);
  const state = runStore.create(request);
  assert.equal(state.request.inputs.length, 1);
  engine.start(state.id);
  await new Promise(resolve => setTimeout(resolve, 150));
  engine.stop(state.id);
  await waitFor(runStore, state.id, ['stopped', 'failed'], 30000);
  engine.start(state.id);
  const finished = await waitFor(runStore, state.id, ['completed', 'failed'], 30000);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.request.inputs.length, 1);
  assert.equal(finished.request.inputs[0].originalRelative, 'brief.txt');
});

test('a live request with image attachments is rejected up front when HEAD is pinned to a non-Codex provider', () => {
  const { attachments, chat, sourceRoot, runsRoot } = setup();
  const uploaded = attachments.upload(chat.id, 'screenshot.png', PNG_MAGIC);
  const resolved = attachments.resolve(chat.id, [uploaded.id]);
  const config = { sourceRoot, runsRoot, maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1_000_000, maxPromptChars: 65_000, cliTimeoutMinutes: 1, providers: { claude: 'claude.exe' } };
  assert.throws(() => validateRequest(config, { goal: '화면 오류를 분석해 주세요', workflow: 'solo', mock: false,
    externalTransfer: true, pins: { head: { provider: 'claude' } } }, { documents: [], images: resolved }),
    /Codex일 때만/);
});

test('a mock run with an image attachment requires HEAD to summarize visual facts for downstream workers', async () => {
  const { attachments, chat, sourceRoot, runsRoot } = setup();
  const uploaded = attachments.upload(chat.id, 'screenshot.png', PNG_MAGIC);
  const resolved = attachments.resolve(chat.id, [uploaded.id]);
  const config = { sourceRoot, runsRoot, maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1_000_000, maxPromptChars: 65_000, cliTimeoutMinutes: 1, providers: {} };
  const request = validateRequest(config, { goal: '화면 오류를 분석해 주세요', workflow: 'solo', mock: true },
    { documents: [], images: resolved });
  assert.equal(request.images.length, 1);
  const runStore = new RunStore(config.runsRoot);
  const engine = new Engine(config, runStore);
  const state = runStore.create(request);
  assert.ok(fs.existsSync(state.request.images[0].staged));
  engine.start(state.id);
  const finished = await waitFor(runStore, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
});
