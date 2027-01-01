import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';
import { ProjectStore } from '../src/projects.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-chats-'));
  const runsRoot = path.join(root, 'runs');
  const runs = new RunStore(runsRoot);
  const chats = new ChatStore(runsRoot, runs);
  const projects = new ProjectStore(runsRoot);
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  const config = { sourceRoot: workspace, readOnlyRoots: [], runsRoot, maxSelectedFiles: 3, maxFileBytes: 10000, maxRounds: 5 };
  return { root, runs, chats, projects, workspace, config };
}

test('chat view shows the HEAD finalAnswer as the assistant reply when available', () => {
  const { runs, chats } = setup();
  const state = runs.create({ inputs: [] });
  runs.update(state.id, { status: 'completed', stage: 'completed',
    result: { summary: '내부 요약', finalAnswer: '사용자에게 보여줄 최종 답변입니다.' } });
  const chat = chats.create(null, 'D:\\workspace', false);
  chats.addTurn(chat.id, state.id, '목표 설명');

  const view = chats.view(chat.id);
  assert.equal(view.turns[0].summary, '사용자에게 보여줄 최종 답변입니다.');
  assert.equal(view.turns[0].hasFinalAnswer, true);
});

test('chat view falls back to the legacy summary when no finalAnswer is recorded, flagged as not a true final answer', () => {
  const { runs, chats } = setup();
  const state = runs.create({ inputs: [] });
  runs.update(state.id, { status: 'completed', stage: 'completed', result: { summary: '이전 버전 결과 요약' } });
  const chat = chats.create(null, 'D:\\workspace', false);
  chats.addTurn(chat.id, state.id, '목표 설명');

  const view = chats.view(chat.id);
  assert.equal(view.turns[0].summary, '이전 버전 결과 요약');
  assert.equal(view.turns[0].hasFinalAnswer, false);
});

test('chat view never reports a final answer for a failed or still-running run', () => {
  const { runs, chats } = setup();
  const failed = runs.create({ inputs: [] });
  runs.update(failed.id, { status: 'failed', stage: 'failed', error: '오류 발생' });
  const chat = chats.create(null, 'D:\\workspace', false);
  chats.addTurn(chat.id, failed.id, '목표 설명');
  const view = chats.view(chat.id);
  assert.equal(view.turns[0].hasFinalAnswer, false);
  assert.equal(view.turns[0].summary, '');
  assert.equal(view.turns[0].error, '오류 발생');
});

test('adoptLegacyRun creates a chat from a legacy run\'s recorded workspace and goal without touching its outputs', () => {
  const { runs, chats, projects, workspace, config } = setup();
  const state = runs.create({ inputs: [], goal: '레거시 목표', workspaceRoot: workspace });
  runs.update(state.id, { status: 'completed', stage: 'completed',
    result: { summary: '결과', finalAnswer: '레거시 최종 답변' } });
  fs.writeFileSync(path.join(runs.directory(state.id), 'output', 'result.md'), '기존 결과');

  const chat = chats.adoptLegacyRun(config, projects, { ...state, request: { ...state.request, goal: '레거시 목표' } });
  assert.equal(chat.workspaceRoot.toLowerCase(), path.resolve(workspace).toLowerCase());
  const view = chats.view(chat.id);
  assert.equal(view.turns.length, 1);
  assert.equal(view.turns[0].runId, state.id);
  assert.equal(view.turns[0].summary, '레거시 최종 답변');
  assert.ok(fs.existsSync(path.join(runs.directory(state.id), 'output', 'result.md')), '기존 출력 파일이 보존되어야 합니다');
});

test('adoptLegacyRun rejects a run already linked to a chat', () => {
  const { runs, chats, projects, workspace, config } = setup();
  const state = runs.create({ inputs: [], goal: '목표', workspaceRoot: workspace });
  const run = { ...state, request: { ...state.request, chatId: 'existing-chat-id' } };
  assert.throws(() => chats.adoptLegacyRun(config, projects, run), /이미 채팅에 연결된 실행/);
});

test('adoptLegacyRun refuses to invent a workspace for a malformed legacy record', () => {
  const { runs, chats, projects, config } = setup();
  const state = runs.create({ inputs: [], goal: '목표' });
  const run = { ...state, request: { ...state.request, workspaceRoot: undefined } };
  assert.throws(() => chats.adoptLegacyRun(config, projects, run), /유효한 작업 폴더 정보가 없어/);
});
