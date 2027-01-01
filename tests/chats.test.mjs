import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-chats-'));
  const runsRoot = path.join(root, 'runs');
  const store = new RunStore(runsRoot);
  const chats = new ChatStore(runsRoot, store);
  return { root, runsRoot, store, chats };
}

function createRun(store) {
  const state = store.create({ goal: '테스트 목표', inputs: [], images: [] });
  return state.id;
}

test('addMessage persists across a new ChatStore instance (restart)', () => {
  const { runsRoot, store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'result', text: '결과 메시지' });

  const reopened = new ChatStore(runsRoot, store);
  const view = reopened.view(chat.id);
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].text, '결과 메시지');
  assert.equal(view.unreadCount, 1);
});

test('repeated issue+run dedups instead of creating new unread entries', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'reviewer', kind: 'issue', text: '첫 라운드 의견', issueKey: 'issue-1' });
  chats.addMessage(chat.id, { runId, role: 'reviewer', kind: 'issue', text: '두 번째 라운드 의견', issueKey: 'issue-1' });

  const view = chats.view(chat.id);
  assert.equal(view.messages.length, 1);
  assert.equal(view.messages[0].text, '두 번째 라운드 의견');
  assert.equal(view.unreadCount, 1);
});

test('progress messages are read by default and never count as unread', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'progress', text: '진행 중' });

  const view = chats.view(chat.id);
  assert.equal(view.unreadCount, 0);
  assert.ok(view.messages[0].readAt);
});

test('markRead is idempotent and only marks existing message ids', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  const message = chats.addMessage(chat.id, { runId, role: 'head', kind: 'decision', text: '결정 필요' });

  chats.markRead(chat.id, [message.id, 'nonexistent-id']);
  let view = chats.view(chat.id);
  assert.equal(view.unreadCount, 0);
  assert.ok(view.messages[0].readAt);

  // Marking again must not throw and must stay idempotent.
  chats.markRead(chat.id, [message.id]);
  view = chats.view(chat.id);
  assert.equal(view.unreadCount, 0);
});

test('markRead with no ids clears all unread messages', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'issue', text: 'a', issueKey: 'k1' });
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'error', text: 'b' });

  chats.markRead(chat.id);
  const view = chats.view(chat.id);
  assert.equal(view.unreadCount, 0);
});

test('legacy chats without a messages field view as empty and read-only safe', () => {
  const { runsRoot, store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const file = path.join(runsRoot, '_chats', `${chat.id}.json`);
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  delete legacy.messages;
  fs.writeFileSync(file, JSON.stringify(legacy, null, 2), 'utf8');

  const view = chats.view(chat.id);
  assert.deepEqual(view.messages, []);
  assert.equal(view.unreadCount, 0);

  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'result', text: '새 메시지' });
  assert.equal(chats.view(chat.id).messages.length, 1);
});

test('notifications() exposes only generic fields, never message text', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  chats.addMessage(chat.id, { runId, role: 'head', kind: 'result', text: '민감한 내용이 포함된 텍스트' });

  const notifications = chats.notifications();
  assert.equal(notifications.total, 1);
  assert.equal(notifications.chats.length, 1);
  const [entry] = notifications.chats;
  assert.equal(entry.chatId, chat.id);
  assert.equal(entry.unreadCount, 1);
  const [message] = entry.messages;
  assert.deepEqual(Object.keys(message).sort(), ['createdAt', 'id', 'kind', 'runId', 'title']);
  assert.ok(!JSON.stringify(notifications).includes('민감한 내용이 포함된 텍스트'));
});

test('addMessage bounds text length', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  const longText = 'a'.repeat(10000);
  const message = chats.addMessage(chat.id, { runId, role: 'head', kind: 'result', text: longText });
  assert.ok(message.text.length <= ChatStore.MAX_MESSAGE_TEXT);
});

test('legacy needs_review run gets its last reviewer issues backfilled into chat messages, idempotently', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  store.update(runId, { status: 'needs_review', stage: 'needs_review', round: 1, resolvedWorkflow: 'review' });
  store.checkpoint(runId, 'round1_reviewer', { decision: 'REVISE', summary: '보완 필요',
    issues: [{ severity: 'major', message: '근거 부족' }] });
  chats.addTurn(chat.id, runId, '테스트 목표');

  const view = chats.view(chat.id);
  const issueMessages = view.messages.filter(message => message.kind === 'issue');
  assert.equal(issueMessages.length, 1);
  assert.equal(issueMessages[0].text, '근거 부족');
  assert.equal(issueMessages[0].role, 'reviewer');
  const decisionMessages = view.messages.filter(message => message.kind === 'decision');
  assert.equal(decisionMessages.length, 1);
  assert.equal(decisionMessages[0].requiresReply, true);

  // Opening the chat again must not duplicate the backfilled messages.
  const secondView = chats.view(chat.id);
  assert.equal(secondView.messages.filter(message => message.kind === 'issue').length, 1);
  assert.equal(secondView.messages.filter(message => message.kind === 'decision').length, 1);
});

test('marking a backfilled legacy issue read survives repeated view() polls', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  store.update(runId, { status: 'needs_review', stage: 'needs_review', round: 1, resolvedWorkflow: 'review' });
  store.checkpoint(runId, 'round1_reviewer', { decision: 'REVISE', summary: '보완 필요',
    issues: [{ severity: 'major', message: '근거 부족' }] });
  chats.addTurn(chat.id, runId, '테스트 목표');

  const firstView = chats.view(chat.id);
  assert.equal(firstView.unreadCount, 2);
  chats.markRead(chat.id);

  const secondView = chats.view(chat.id);
  assert.equal(secondView.unreadCount, 0);
  assert.equal(secondView.messages.length, 2);
  const updatedAfterSecondView = secondView.updatedAt;

  const thirdView = chats.view(chat.id);
  assert.equal(thirdView.unreadCount, 0);
  assert.equal(thirdView.messages.length, 2);
  assert.equal(thirdView.updatedAt, updatedAfterSecondView);
});

test('legacyReviewOutcome points lastProposalCheckpointKey-ready key at the actual draft, not the review', () => {
  const { store, chats } = setup();
  const runId = createRun(store);
  store.update(runId, { status: 'needs_review', round: 2, resolvedWorkflow: 'review' });
  store.checkpoint(runId, 'round2_builder', { summary: '초안 2회차', files: [] });
  store.checkpoint(runId, 'round2_reviewer', { decision: 'REVISE', summary: '보완 필요',
    issues: [{ severity: 'minor', message: '표현 보완' }] });

  const outcome = chats.legacyReviewOutcome(runId);
  assert.equal(outcome.checkpointKey, 'round2_builder');
  assert.equal(outcome.role, 'reviewer');
  assert.equal(outcome.issues[0].message, '표현 보완');
});

test('legacyReviewOutcome returns null once the last review actually passed', () => {
  const { store, chats } = setup();
  const runId = createRun(store);
  store.update(runId, { status: 'completed', round: 1, resolvedWorkflow: 'solo' });
  store.checkpoint(runId, 'round1_head_final', { decision: 'PASS', summary: 'ok', issues: [] });

  assert.equal(chats.legacyReviewOutcome(runId), null);
});

test('history includes needs_review turns, not only completed ones', () => {
  const { store, chats } = setup();
  const chat = chats.create('proj-1', '/workspace');
  const runId = createRun(store);
  store.update(runId, { status: 'needs_review', stage: 'needs_review', error: '미해결 의견이 있습니다.' });
  chats.addTurn(chat.id, runId, '테스트 목표');

  const history = chats.history(chat.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].summary, '미해결 의견이 있습니다.');
});
