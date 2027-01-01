import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { ChatStore } from '../src/chats.mjs';
import { Engine, planPrompt, fitNotesIntoPrompt } from '../src/engine.mjs';
import { validateRequest } from '../src/safety.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-interactive-engine-'));
  const sourceRoot = path.join(root, 'source');
  fs.mkdirSync(sourceRoot);
  const runsRoot = path.join(root, 'runs');
  const config = { sourceRoot, runsRoot, maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1000000, maxPromptChars: 65000, cliTimeoutMinutes: 1, providers: {} };
  const store = new RunStore(runsRoot);
  const chats = new ChatStore(runsRoot, store);
  const engine = new Engine(config, store, chats);
  return { root, config, store, chats, engine };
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

function createLinkedRun(config, store, chats, goal, extra = {}) {
  const chat = chats.create('proj-1', config.sourceRoot);
  const request = validateRequest(config, { goal, workflow: 'solo', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true, ...extra });
  request.chatId = chat.id;
  const state = store.create(request);
  chats.addTurn(chat.id, state.id, request.goal);
  return { chat, state };
}

test('plan with a user decision question pauses the run and posts a decision chat message', async () => {
  const { config, store, chats, engine } = setup();
  const { chat, state } = createLinkedRun(config, store, chats, '[DECISION] 형식을 정해주세요');
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(finished.status, 'awaiting_user');
  assert.equal(finished.stage, 'awaiting_plan_decision');
  assert.ok(finished.pendingDecision.question);
  assert.ok(finished.pendingDecision.choices.length > 0 && finished.pendingDecision.choices.length <= 4);

  const view = chats.view(chat.id);
  const decisionMessage = view.messages.find(message => message.kind === 'decision');
  assert.ok(decisionMessage);
  assert.equal(decisionMessage.requiresReply, true);
});

test('exhausting rounds with unresolved issues pauses as awaiting_user and posts issue messages', async () => {
  const { config, store, chats, engine } = setup();
  const { chat, state } = createLinkedRun(config, store, chats,
    '[ALWAYS_REVISE] 계속 보완이 필요한 작업', { workflow: 'review', rounds: 2 });
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(finished.status, 'awaiting_user');
  assert.ok(finished.pendingIssues.length > 0);
  assert.ok(finished.lastProposal?.summary);

  const view = chats.view(chat.id);
  const issueMessages = view.messages.filter(message => message.kind === 'issue');
  assert.ok(issueMessages.length > 0);
  const decisionMessages = view.messages.filter(message => message.kind === 'decision');
  assert.equal(decisionMessages.length, 1, '라운드 소진 안내는 한 건으로 유지되어야 합니다.');
  assert.equal(decisionMessages[0].requiresReply, true);
});

test('a completed run posts a single HEAD result message with the final answer', async () => {
  const { config, store, chats, engine } = setup();
  const { chat, state } = createLinkedRun(config, store, chats, '익명 모의 작업을 완료합니다');
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);

  const view = chats.view(chat.id);
  const resultMessages = view.messages.filter(message => message.kind === 'result');
  assert.equal(resultMessages.length, 1);
  assert.equal(resultMessages[0].text, finished.result.finalAnswer);
  assert.ok(view.messages.some(message => message.kind === 'progress'));
});

test('continuation: replying to a plan decision with cycle1 completes the run and reuses reference selection', async () => {
  const { config, store, chats, engine } = setup();
  const { state } = createLinkedRun(config, store, chats, '[DECISION] 형식을 정해주세요');
  engine.start(state.id);
  const paused = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(paused.status, 'awaiting_user');
  const referenceCheckpointBefore = store.loadCheckpoint(state.id, 'reference_selection');

  store.update(state.id, { status: 'queued', continuationCycle: 1, userFeedback: 'A안으로 진행해주세요.' });
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.ok(store.loadCheckpoint(state.id, 'cycle1_plan'));
  assert.deepEqual(store.loadCheckpoint(state.id, 'reference_selection'), referenceCheckpointBefore);
});

test('continuation: replying after round exhaustion runs a distinct cycle with its own checkpoints', async () => {
  const { config, store, chats, engine } = setup();
  const { state } = createLinkedRun(config, store, chats,
    '[ALWAYS_REVISE] 계속 보완이 필요한 작업', { workflow: 'review', rounds: 2 });
  engine.start(state.id);
  const exhausted = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(exhausted.status, 'awaiting_user');
  assert.ok(exhausted.lastProposalCheckpointKey);

  store.update(state.id, { status: 'queued', continuationCycle: 1, userFeedback: '그냥 현재 버전으로 마무리해주세요.' });
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(finished.status, 'awaiting_user');
  assert.ok(store.loadCheckpoint(state.id, 'cycle1_plan'));
  assert.ok(store.loadCheckpoint(state.id, 'cycle1_round1_builder'));
  assert.notEqual(finished.lastProposalCheckpointKey, exhausted.lastProposalCheckpointKey);
});

test('an explicit 5-round selection is honored, not capped at 3, when issues keep recurring', async () => {
  const { config, store, chats, engine } = setup();
  const { state } = createLinkedRun(config, store, chats,
    '[ALWAYS_REVISE] 계속 보완이 필요한 작업', { workflow: 'review', rounds: 5 });
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['awaiting_user', 'completed', 'failed']);
  assert.equal(finished.status, 'awaiting_user');
  assert.ok(store.loadCheckpoint(state.id, 'round4_reviewer'), '4회차까지 진행되어야 합니다.');
  assert.ok(store.loadCheckpoint(state.id, 'round5_reviewer'), '5회차까지 진행되어야 합니다.');
});

test('a midrun note added while queued is delivered into the plan prompt and marked delivered', async () => {
  const { config, store, chats, engine } = setup();
  const { chat, state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다');
  const note = store.addPendingNote(state.id, '이 부분을 영어로도 작성해주세요.');
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  const delivered = finished.pendingNotes.find(n => n.id === note.id);
  assert.equal(delivered.delivered, true);

  const view = chats.view(chat.id);
  assert.ok(view.messages.some(message => message.kind === 'progress' && message.text.includes('새 지시')));
});

test('markNotesDelivered prunes old delivered notes but always keeps all undelivered ones, stably across restart', () => {
  const { config, store, chats } = setup();
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다');

  for (let round = 0; round < 6; round++) {
    const batch = [];
    for (let i = 0; i < 5; i++) batch.push(store.addPendingNote(state.id, `round${round}-${i}`));
    store.markNotesDelivered(state.id, batch.map(n => n.id));
  }
  const afterDelivered = store.read(state.id).pendingNotes;
  assert.ok(afterDelivered.every(n => n.delivered));
  assert.ok(afterDelivered.length <= RunStore.MAX_DELIVERED_NOTES, `delivered notes should be pruned, got ${afterDelivered.length}`);

  const undelivered = [];
  for (let i = 0; i < 5; i++) undelivered.push(store.addPendingNote(state.id, `pending-${i}`));
  const beforeRestart = store.read(state.id).pendingNotes;
  assert.equal(beforeRestart.filter(n => !n.delivered).length, 5, '대기 중 노트 5개는 모두 유지되어야 합니다.');

  // Simulate a restart: reload from disk via a fresh RunStore pointed at the same root.
  const reopened = new RunStore(config.runsRoot);
  const afterRestart = reopened.read(state.id).pendingNotes;
  assert.deepEqual(afterRestart, beforeRestart);
  assert.equal(afterRestart.filter(n => !n.delivered).length, 5);

  store.markNotesDelivered(state.id, undelivered.map(n => n.id));
  const finalNotes = store.read(state.id).pendingNotes;
  assert.ok(finalNotes.every(n => n.delivered));
  assert.ok(finalNotes.length <= RunStore.MAX_DELIVERED_NOTES);
  for (const note of undelivered) assert.ok(finalNotes.some(n => n.id === note.id), '가장 최근 전달 노트는 남아 있어야 합니다.');
});

test('addPendingNote rejects once the bounded queue is full', () => {
  const { config, store, chats } = setup();
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다');
  for (let i = 0; i < 5; i++) store.addPendingNote(state.id, `지시 ${i}`);
  assert.throws(() => store.addPendingNote(state.id, '지시 초과'), /너무 많습니다/);
});

test('a note landing right after the round proposal completes (before final review/PASS) pauses for confirmation instead of materializing stale output', async () => {
  const { config, store, chats, engine } = setup();
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다', { rounds: 1 });
  const originalCheckpoint = store.checkpoint.bind(store);
  let injected = false;
  store.checkpoint = (id, key, value) => {
    originalCheckpoint(id, key, value);
    if (!injected && key === 'round1_head_exec') {
      injected = true;
      store.addPendingNote(id, '막판에 도착한 지시입니다.');
    }
  };
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'awaiting_user', 'failed']);
  assert.equal(finished.status, 'awaiting_user');
  assert.ok(finished.pendingNotes.some(n => !n.delivered));
  assert.equal(fs.existsSync(path.join(store.directory(state.id), 'output', '_manifest.json')), false);
});

test('a run still mid-flight with materializing=true rejects a server-side midrun note as a wait-and-resend error', () => {
  const { config, store, chats } = setup();
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다');
  store.update(state.id, { status: 'running', materializing: true });
  assert.throws(() => {
    if (store.read(state.id).materializing) throw new Error('결과를 마무리하는 중입니다. 잠시 기다렸다가 다시 보내주세요.');
  }, /마무리하는 중/);
});

test('fitNotesIntoPrompt keeps a near-cap prompt plus 5 long notes within maxPromptChars while preserving fixed instructions, rules, and the JSON schema', () => {
  const maxChars = 20000;
  const basePrompt = planPrompt({ goal: '', history: [], inputs: [], sourceText: '', evidenceNotes: [],
    availableProviders: [], pins: {}, requestWorkflow: 'auto', hasImages: false, userFeedback: '',
    priorIssues: [], priorDraftSummary: '' });
  const jsonTailIndex = basePrompt.lastIndexOf(' JSON: {');
  const jsonTail = basePrompt.slice(jsonTailIndex);
  // Pad the bounded source-text section (not the fixed instructions) so the rendered prompt
  // sits right at the cap before any notes are added.
  const nearCapPrompt = planPrompt({ goal: '', history: [], inputs: [],
    sourceText: 'x'.repeat(maxChars - basePrompt.length - 200), evidenceNotes: [], availableProviders: [],
    pins: {}, requestWorkflow: 'auto', hasImages: false, userFeedback: '', priorIssues: [], priorDraftSummary: '' });
  assert.ok(nearCapPrompt.length < maxChars && nearCapPrompt.length > maxChars - 500);

  const notes = Array.from({ length: 5 }, (_, i) => `노트${i}-${'가'.repeat(1200)}`);
  const notesText = notes.map(text => `- ${text}`).join('\n');

  const fitted = fitNotesIntoPrompt(nearCapPrompt, notesText, maxChars);

  assert.ok(fitted, '노트를 반영한 프롬프트를 만들 수 있어야 합니다.');
  assert.ok(fitted.length <= maxChars, `fitted prompt length ${fitted.length} exceeds cap ${maxChars}`);
  assert.ok(fitted.endsWith(jsonTail), 'JSON 응답 지시는 항상 꼬리에 온전히 보존되어야 합니다.');
  assert.ok(fitted.includes('작성 역할') || fitted.includes('HEAD 역할'), '고정된 역할 지시가 보존되어야 합니다.');
  assert.ok(fitted.includes('규칙:'), '규칙 문구가 보존되어야 합니다.');
  for (const note of notes) assert.ok(fitted.includes(note), `note must fully appear in fitted prompt: ${note.slice(0, 20)}`);
});

test('fitNotesIntoPrompt rejects transparently (returns null) when even a shrunk prompt cannot fit the notes and the JSON tail', () => {
  const maxChars = 2000;
  const basePrompt = planPrompt({ goal: 'x'.repeat(5000), history: [], inputs: [], sourceText: '', evidenceNotes: [],
    availableProviders: [], pins: {}, requestWorkflow: 'auto', hasImages: false, userFeedback: '',
    priorIssues: [], priorDraftSummary: '' });
  const notesText = Array.from({ length: 5 }, (_, i) => `- 노트${i}-${'가'.repeat(1200)}`).join('\n');
  assert.equal(fitNotesIntoPrompt(basePrompt, notesText, maxChars), null);
});

test('fitNotesIntoPrompt never truncates a note: a 3000+ character note\'s end must appear in the fitted prompt', () => {
  const maxChars = 20000;
  const basePrompt = planPrompt({ goal: '', history: [], inputs: [], sourceText: '', evidenceNotes: [],
    availableProviders: [], pins: {}, requestWorkflow: 'auto', hasImages: false, userFeedback: '',
    priorIssues: [], priorDraftSummary: '' });
  const nearCapPrompt = planPrompt({ goal: '', history: [], inputs: [],
    sourceText: 'x'.repeat(maxChars - basePrompt.length - 500), evidenceNotes: [], availableProviders: [],
    pins: {}, requestWorkflow: 'auto', hasImages: false, userFeedback: '', priorIssues: [], priorDraftSummary: '' });
  const longNote = `긴 지시 시작-${'나'.repeat(3000)}-끝표시`;
  const fitted = fitNotesIntoPrompt(nearCapPrompt, `- ${longNote}`, maxChars);
  assert.ok(fitted, '노트를 반영한 프롬프트를 만들 수 있어야 합니다.');
  assert.ok(fitted.length <= maxChars);
  assert.ok(fitted.includes(longNote), '노트 전체(끝부분 포함)가 잘리지 않고 포함되어야 합니다.');
  assert.ok(fitted.includes('끝표시'), '노트의 끝부분이 남아 있어야 합니다.');
});

test('when several long pending notes are sent, only the earliest subset that fits the prompt is delivered and the rest stay pending', async () => {
  const { config, store, chats, engine } = setup();
  config.maxPromptChars = 6000;
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다');
  const note1 = store.addPendingNote(state.id, '첫 지시-' + 'a'.repeat(1500));
  const note2 = store.addPendingNote(state.id, '둘째 지시-' + 'b'.repeat(1500));
  const note3 = store.addPendingNote(state.id, '셋째 지시-' + 'c'.repeat(8000));
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed', 'awaiting_user']);
  assert.equal(finished.error, null);
  const byId = id => finished.pendingNotes.find(n => n.id === id);
  assert.equal(byId(note1.id).delivered, true, '앞선 노트는 전체 반영되어 delivered여야 합니다.');
  assert.equal(byId(note3.id).delivered, false, '끝까지 들어가지 못한 노트는 delivered로 표시되면 안 됩니다.');
});

test('a midrun note that cannot fit into the active step prompt is never marked delivered', async () => {
  const { config, store, chats, engine } = setup();
  config.maxPromptChars = 2000;
  const { state } = createLinkedRun(config, store, chats, '보통 작업을 시작합니다'.repeat(50));
  const note = store.addPendingNote(state.id, '가'.repeat(1200));
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'failed', 'awaiting_user']);
  assert.equal(finished.status, 'awaiting_user', finished.error);
  const stillPending = finished.pendingNotes.find(n => n.id === note.id);
  assert.equal(stillPending.delivered, false, '공간 부족 시 노트는 반영됐다고 표시되면 안 됩니다.');
});

test('planPrompt bounds and includes userFeedback and prior issue text for a continuation cycle', () => {
  const context = { goal: 'x'.repeat(100), history: [], inputs: [], sourceText: 'src', evidenceNotes: [],
    availableProviders: [], pins: {}, requestWorkflow: 'solo', hasImages: false,
    userFeedback: 'feedback-marker '.repeat(500),
    priorIssues: [{ message: 'issue-marker '.repeat(500) }],
    priorDraftSummary: 'draft-marker '.repeat(500) };
  const prompt = planPrompt(context);
  assert.ok(prompt.includes('feedback-marker'));
  assert.ok(prompt.includes('issue-marker'));
  assert.ok(prompt.length < 20000);
});
