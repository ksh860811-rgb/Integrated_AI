import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { Engine, pickMockWorkflow } from '../src/engine.mjs';
import { validateRequest } from '../src/safety.mjs';
import { buildProviderCommand } from '../src/providers.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-routing-'));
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

test('pin precedence: pinned provider/model/effort override role defaults for a fixed workflow', () => {
  const { config } = setup();
  const request = validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { builder: { provider: 'claude', model: 'opus', effort: 'high' } } });
  assert.equal(request.roles.builder, 'claude');
  assert.equal(request.models.builder, 'opus');
  assert.equal(request.efforts.builder, 'high');
  assert.equal(request.roles.head, 'codex');
});

test('legacy roles/models bodies still act as pins for explicit workflows', () => {
  const { config } = setup();
  const request = validateRequest(config, { goal: '익명 예제 분석', workflow: 'split', mock: true,
    roles: { workerB: 'claude' }, models: { workerB: 'opus' } });
  assert.equal(request.roles.workerB, 'claude');
  assert.equal(request.models.workerB, 'opus');
  assert.equal(request.roles.workerA, 'claude');
});

test('explicit solo with a conflicting pinned worker/reviewer is rejected, not ignored', () => {
  const { config } = setup();
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'solo', mock: true,
    pins: { builder: { provider: 'claude' } } }));
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'solo', mock: true,
    pins: { reviewer: { provider: 'claude' } } }));
  assert.doesNotThrow(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'solo', mock: true,
    pins: { head: { provider: 'claude', effort: 'low' } } }));
});

test('unknown provider, model and effort tokens are rejected with clear errors', () => {
  const { config } = setup();
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { head: { provider: 'gpt-unknown' } } }));
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { head: { model: '--not-a-model' } } }));
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { head: { effort: 'ultra' } } }));
});

test('each CLI receives --model and --effort alongside its usual arguments', () => {
  const common = { executable: 'tool.exe', model: 'opus', effort: 'high', runDirectory: 'D:\\run',
    answerPath: 'D:\\run\\steps\\plan.answer.md', cliTimeoutMinutes: 5 };
  const codex = buildProviderCommand({ provider: 'codex', ...common });
  assert.ok(codex.args.includes('--model') && codex.args.includes('opus'));
  assert.ok(codex.args.includes('--effort') && codex.args.includes('high'));
  const antigravity = buildProviderCommand({ provider: 'antigravity', ...common });
  assert.ok(antigravity.args.includes('--model') && antigravity.args.includes('opus'));
  assert.ok(antigravity.args.includes('--effort') && antigravity.args.includes('high'));
  const claude = buildProviderCommand({ provider: 'claude', ...common });
  assert.ok(claude.args.includes('--model') && claude.args.includes('opus'));
  assert.ok(claude.args.includes('--effort') && claude.args.includes('high'));
});

test('omitting model/effort leaves the CLI call without those flags', () => {
  const codex = buildProviderCommand({ provider: 'codex', executable: 'codex.exe', runDirectory: 'D:\\run',
    answerPath: 'D:\\run\\steps\\plan.answer.md', cliTimeoutMinutes: 5 });
  assert.ok(!codex.args.includes('--model'));
  assert.ok(!codex.args.includes('--effort'));
});

test('codex CLI call includes a --image flag per staged screenshot; other providers never receive it', () => {
  const common = { executable: 'tool.exe', runDirectory: 'D:\\run', answerPath: 'D:\\run\\steps\\plan.answer.md',
    cliTimeoutMinutes: 5, images: ['D:\\run\\images\\image01.png', 'D:\\run\\images\\image02.jpg'] };
  const codex = buildProviderCommand({ provider: 'codex', ...common });
  assert.ok(codex.args.includes('--image'));
  assert.ok(codex.args.includes('D:\\run\\images\\image01.png'));
  assert.ok(codex.args.includes('D:\\run\\images\\image02.jpg'));
  const claude = buildProviderCommand({ provider: 'claude', ...common });
  assert.ok(!claude.args.includes('--image'));
});

test('live requests reject a pinned provider whose CLI path is not configured', () => {
  const { root, config } = setup();
  config.providers = { codex: path.join(root, 'missing-codex.exe') };
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: false,
    externalTransfer: true, pins: { head: { provider: 'codex' } } }), /CLI 경로/);
});

test('live requests reject a pinned provider that has no entry at all in config.json', () => {
  const { config } = setup();
  config.providers = {};
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: false,
    externalTransfer: true, pins: { head: { provider: 'claude' } } }), /CLI 경로/);
});

test('provider-specific effort levels are validated against the selected CLI, not a generic list', () => {
  const { config } = setup();
  assert.doesNotThrow(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { reviewer: { provider: 'antigravity', effort: 'none' } } }));
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { reviewer: { provider: 'claude', effort: 'none' } } }), /지원하지 않는 추론 노력/);
});

test('auto workflow mock run resolves and records a workflow/role decision on run state', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '자동 라우팅 모의 작업 1', workflow: 'auto', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.ok(['solo', 'review', 'collaborate', 'split'].includes(finished.resolvedWorkflow));
  assert.ok(finished.resolvedRoles.head);
  assert.ok(typeof finished.result.finalAnswer === 'string' && finished.result.finalAnswer.length > 0);
});

test('mock workflow picker deterministically cycles through every workflow (pure, no run execution)', () => {
  const seen = new Set();
  for (let i = 0; i < 24; i++) seen.add(pickMockWorkflow(`자동 라우팅 모의 합성 목표 번호 ${i} 테스트`));
  assert.deepEqual([...seen].sort(), ['collaborate', 'review', 'solo', 'split']);
});

test('explicit split workflow runs both participants to completion', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 분업 작업', workflow: 'split', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'split');
});

function findGoalFor(workflow, prefix) {
  for (let i = 0; i < 100; i++) {
    const goal = `${prefix} ${i}`;
    if (pickMockWorkflow(goal) === workflow) return goal;
  }
  throw new Error(`${workflow}를 선택하는 합성 목표를 찾지 못했습니다.`);
}

test('auto workflow never silently drops a pinned reviewer onto a solo run', async () => {
  const { config, store, engine } = setup();
  const soloGoal = findGoalFor('solo', '자동 라우팅 고정 검토자 확인 목표');
  const request = validateRequest(config, { goal: soloGoal, workflow: 'auto', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true, pins: { reviewer: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'review');
  assert.equal(finished.resolvedRoles.reviewer, 'claude');
  assert.ok(finished.events.some(event => event.kind === 'override'),
    'HEAD의 solo 선택을 review로 전환하는 override 이벤트가 기록되어야 합니다.');
});

test('auto workflow overrides a solo pick into a compatible two-worker workflow when workerA/workerB are pinned', async () => {
  const { config, store, engine } = setup();
  const soloGoal = findGoalFor('solo', '자동 라우팅 고정 참여자 확인 목표');
  const request = validateRequest(config, { goal: soloGoal, workflow: 'auto', taskType: 'text', selectedFiles: [],
    rounds: 1, mock: true, pins: { workerA: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'collaborate');
  assert.equal(finished.resolvedRoles.workerA, 'claude');
  assert.ok(finished.events.some(event => event.kind === 'override'));
});

test('builder and workerA/workerB pins conflict and are rejected early, not silently dropped', () => {
  const { config } = setup();
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'auto', mock: true,
    pins: { builder: { provider: 'claude' }, workerA: { provider: 'claude' } } }), /함께 지정할 수 없습니다/);
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'auto', mock: true,
    pins: { builder: { provider: 'claude' }, workerB: { provider: 'claude' } } }), /함께 지정할 수 없습니다/);
});

test('explicit workflow rejects pins for roles the workflow cannot use instead of dropping them', () => {
  const { config } = setup();
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    pins: { workerA: { provider: 'claude' } } }), /review 작업 방식에서는 workerA 역할을 지정할 수 없습니다/);
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'collaborate', mock: true,
    pins: { builder: { provider: 'claude' } } }), /collaborate 작업 방식에서는 builder 역할을 지정할 수 없습니다/);
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'split', mock: true,
    pins: { builder: { provider: 'claude' } } }), /split 작업 방식에서는 builder 역할을 지정할 수 없습니다/);
  assert.doesNotThrow(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'collaborate', mock: true,
    pins: { reviewer: { provider: 'claude' } } }));
});

test('workerA/workerB pinned alongside an independent reviewer is compatible, not a conflict', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 협업 검토 병행 작업', workflow: 'collaborate', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true,
    pins: { workerA: { provider: 'claude' }, reviewer: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'collaborate');
  assert.equal(finished.hasIndependentReviewer, true);
  assert.equal(finished.resolvedRoles.reviewer, 'claude');
});

test('auto workflow routes a review pick to collaborate when workerA/workerB are pinned', async () => {
  const { config, store, engine } = setup();
  const reviewGoal = findGoalFor('review', '자동 라우팅 리뷰 선택 참여자 고정 확인 목표');
  const request = validateRequest(config, { goal: reviewGoal, workflow: 'auto', taskType: 'text', selectedFiles: [],
    rounds: 1, mock: true, pins: { workerA: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'collaborate');
  assert.ok(finished.events.some(event => event.kind === 'override'));
});

test('auto workflow routes a collaborate pick to review when builder is pinned', async () => {
  const { config, store, engine } = setup();
  const collaborateGoal = findGoalFor('collaborate', '자동 라우팅 협업 선택 builder 고정 확인 목표');
  const request = validateRequest(config, { goal: collaborateGoal, workflow: 'auto', taskType: 'text', selectedFiles: [],
    rounds: 1, mock: true, pins: { builder: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'review');
  assert.equal(finished.resolvedRoles.builder, 'claude');
  assert.ok(finished.events.some(event => event.kind === 'override'));
});

test('HEAD-suggested independent reviewer runs for collaborate/split even without a user pin', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 협업 작업 추천 검토', workflow: 'collaborate', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.hasIndependentReviewer, true);
  assert.ok(finished.events.some(event => event.stage.endsWith('_reviewer')));
});

test('pinned independent reviewer is still used after a collaboration workflow', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 협업 작업', workflow: 'collaborate', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true, pins: { reviewer: { provider: 'claude' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.hasIndependentReviewer, true);
  assert.equal(finished.resolvedRoles.reviewer, 'claude');
  assert.ok(finished.events.some(event => event.stage.endsWith('_reviewer')));
});

test('old request shapes without pins/efforts fields still run and resume', async () => {
  const { config, store, engine } = setup();
  const oldRequest = { goal: '이전 버전 저장 형식 호환성 확인', workflow: 'review',
    roles: { head: 'codex', builder: 'codex', reviewer: 'claude' }, models: {}, rounds: 1,
    mock: true, externalTransfer: false, taskType: 'text', workspaceRoot: config.sourceRoot, inputs: [] };
  const state = store.create(oldRequest);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'review');
  assert.equal(finished.resolvedRoles.head, 'codex');
});

test('solo workflow uses a single AI for planning, execution and final check', async () => {
  const { config, store, engine } = setup();
  const request = validateRequest(config, { goal: '익명 모의 단독 작업', workflow: 'solo', taskType: 'text',
    selectedFiles: [], rounds: 1, mock: true, pins: { head: { provider: 'codex' } } });
  const state = store.create(request);
  engine.start(state.id);
  const finished = await waitFor(store, state.id, ['completed', 'needs_review', 'failed']);
  assert.equal(finished.status, 'completed', finished.error);
  assert.equal(finished.resolvedWorkflow, 'solo');
  assert.deepEqual(Object.keys(finished.resolvedRoles), ['head']);
  assert.ok(finished.events.some(event => event.stage === 'round1_head_exec'));
});
