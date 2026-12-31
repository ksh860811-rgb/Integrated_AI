import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-chats-'));
  const runs = new RunStore(path.join(root, 'runs'));
  const chats = new ChatStore(path.join(root, 'runs'), runs);
  return { runs, chats };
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
});

test('chat view falls back to the legacy summary when no finalAnswer is recorded', () => {
  const { runs, chats } = setup();
  const state = runs.create({ inputs: [] });
  runs.update(state.id, { status: 'completed', stage: 'completed', result: { summary: '이전 버전 결과 요약' } });
  const chat = chats.create(null, 'D:\\workspace', false);
  chats.addTurn(chat.id, state.id, '목표 설명');

  const view = chats.view(chat.id);
  assert.equal(view.turns[0].summary, '이전 버전 결과 요약');
});
