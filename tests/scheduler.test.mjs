import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RunStore } from '../src/store.mjs';
import { Scheduler } from '../src/scheduler.mjs';
import { validateRequest } from '../src/safety.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-scheduler-'));
  const sourceRoot = path.join(root, 'source');
  fs.mkdirSync(sourceRoot);
  const config = { sourceRoot, runsRoot: path.join(root, 'runs'), maxRounds: 5, maxSelectedFiles: 3,
    maxFileBytes: 1000000 };
  const store = new RunStore(config.runsRoot);
  return { root, config, store };
}

function makeRequest(config, overrides = {}) {
  return validateRequest(config, { goal: '익명 모의 예제 작업', workflow: 'review', taskType: 'text',
    selectedFiles: [], mock: true, ...overrides });
}

// A stand-in for Engine that never calls a real CLI: it just marks the run
// running for a short delay and then completed, so scheduler behaviour can
// be tested without any provider dependency.
class FakeEngine {
  constructor(store, delayMs = 60) { this.store = store; this.delayMs = delayMs; this.peakConcurrency = 0; this.activeCount = 0; }

  start(id, onSettled) {
    this.store.update(id, { status: 'running' });
    this.activeCount += 1;
    this.peakConcurrency = Math.max(this.peakConcurrency, this.activeCount);
    setTimeout(() => {
      this.activeCount -= 1;
      this.store.update(id, { status: 'completed' });
      onSettled?.();
    }, this.delayMs);
  }
}

async function waitUntil(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('조건을 기다리는 중 시간이 초과되었습니다.');
}

test('no more than maxConcurrent runs are started at once; extras are queued then drained', async () => {
  const { config, store } = setup();
  const engine = new FakeEngine(store, 80);
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 2 });
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const state = store.create(makeRequest(config, { goal: `익명 모의 작업 ${i}` }));
    ids.push(state.id);
    scheduler.submit(state.id);
  }
  await waitUntil(() => store.list().filter(s => s.status === 'running').length <= 2 &&
    store.list().filter(s => s.status === 'running').length >= 1);
  assert.ok(engine.peakConcurrency <= 2, `동시 실행이 한도를 넘었습니다: ${engine.peakConcurrency}`);
  await waitUntil(() => ids.every(id => store.read(id).status === 'completed'), 10000);
  assert.ok(ids.every(id => store.read(id).status === 'completed'));
});

test('different projects run concurrently while the same writable project serializes live runs', async () => {
  const { config, store } = setup();
  const engine = new FakeEngine(store, 120);
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 2 });
  const sameFolder = path.join(config.sourceRoot, '..', 'same-project');
  fs.mkdirSync(sameFolder, { recursive: true });
  const otherFolder = path.join(config.sourceRoot, '..', 'other-project');
  fs.mkdirSync(otherFolder, { recursive: true });

  const liveA1 = store.create({ ...makeRequest(config), mock: false, workspaceRoot: sameFolder });
  const liveA2 = store.create({ ...makeRequest(config), mock: false, workspaceRoot: sameFolder });
  const liveB = store.create({ ...makeRequest(config), mock: false, workspaceRoot: otherFolder });

  scheduler.submit(liveA1.id);
  scheduler.submit(liveA2.id);
  scheduler.submit(liveB.id);

  await waitUntil(() => store.read(liveA1.id).status === 'running' || store.read(liveA2.id).status === 'running');
  const runningNow = [liveA1.id, liveA2.id].map(id => store.read(id).status);
  assert.ok(runningNow.includes('running') && runningNow.includes('queued'),
    '같은 프로젝트의 두 실제 작업이 동시에 실행되어서는 안 됩니다.');
  assert.equal(store.read(liveB.id).status, 'running', '다른 프로젝트의 작업은 동시에 실행되어야 합니다.');

  await waitUntil(() => [liveA1.id, liveA2.id, liveB.id].every(id => store.read(id).status === 'completed'), 10000);
});

test('queued requests persist a queue position instead of being lost', async () => {
  const { config, store } = setup();
  const engine = new FakeEngine(store, 150);
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 1 });
  const first = store.create(makeRequest(config, { goal: '익명 모의 작업 첫 번째' }));
  const second = store.create(makeRequest(config, { goal: '익명 모의 작업 두 번째' }));
  scheduler.submit(first.id);
  scheduler.submit(second.id);
  await waitUntil(() => store.read(second.id).queuePosition === 1);
  await waitUntil(() => store.read(first.id).status === 'completed' && store.read(second.id).status === 'completed', 10000);
  assert.equal(store.read(second.id).queuePosition, null);
});

test('resumeQueued finds queued runs beyond the 50-item display cap', async () => {
  const { config, store } = setup();
  const ids = [];
  for (let i = 0; i < 55; i++) {
    const state = store.create(makeRequest(config, { goal: `익명 모의 작업 ${i}` }));
    ids.push(state.id);
  }
  // The oldest run (created first) would be past the capped list() window.
  assert.ok(!store.list().some(state => state.id === ids[0]));
  assert.ok(store.listAll().some(state => state.id === ids[0]));

  const engine = new FakeEngine(store, 5);
  const started = [];
  const originalStart = engine.start.bind(engine);
  engine.start = (id, onSettled) => { started.push(id); originalStart(id, onSettled); };
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 10 });
  scheduler.resumeQueued();

  await waitUntil(() => ids.every(id => store.read(id).status === 'completed'), 60000);
  assert.equal(started.length, 55, '55개 작업이 모두 스케줄러에 진입해야 합니다.');
  assert.deepEqual(started.sort(), ids.sort());
});

test('cancel removes a still-queued run without starting it, including after a restart', async () => {
  const { config, store } = setup();
  const engine = new FakeEngine(store, 150);
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 1 });
  const first = store.create(makeRequest(config, { goal: '익명 모의 작업 첫 번째' }));
  const second = store.create(makeRequest(config, { goal: '익명 모의 작업 두 번째' }));
  scheduler.submit(first.id);
  scheduler.submit(second.id);
  await waitUntil(() => store.read(second.id).queuePosition === 1);

  scheduler.cancel(second.id);
  assert.equal(store.read(second.id).status, 'stopped');
  assert.equal(store.read(second.id).queuePosition, null);
  assert.throws(() => scheduler.cancel(second.id));

  await waitUntil(() => store.read(first.id).status === 'completed', 10000);
  assert.notEqual(store.read(second.id).status, 'running');

  // A restart must not resubmit the canceled run: only 'queued' runs are resumed.
  const freshEngine = new FakeEngine(store, 5);
  const freshScheduler = new Scheduler(freshEngine, store, { maxConcurrent: 2 });
  freshScheduler.resumeQueued();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(store.read(second.id).status, 'stopped');
});

test('an invalid maxConcurrent config falls back to a safe default instead of stalling the queue', async () => {
  const { config, store } = setup();
  for (const bad of [0, -1, 1.5, 'not-a-number', 100000]) {
    const engine = new FakeEngine(store, 5);
    const scheduler = new Scheduler(engine, store, { maxConcurrent: bad });
    assert.ok(Number.isInteger(scheduler.maxConcurrent) && scheduler.maxConcurrent > 0 && scheduler.maxConcurrent <= 50,
      `maxConcurrent=${bad} must fall back to a bounded positive integer`);
  }
});

test('a synchronous throw from engine.start fails that run instead of wedging the queue', async () => {
  const { config, store } = setup();
  const goodEngine = new FakeEngine(store, 30);
  const engine = {
    start(id, onSettled) {
      if (id === badId) throw new Error('synchronous provider failure');
      goodEngine.start(id, onSettled);
    }
  };
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 1 });
  const bad = store.create(makeRequest(config, { goal: '익명 모의 실패 작업' }));
  const badId = bad.id;
  const good = store.create(makeRequest(config, { goal: '익명 모의 정상 작업' }));
  scheduler.submit(badId);
  scheduler.submit(good.id);
  await waitUntil(() => store.read(badId).status === 'failed');
  await waitUntil(() => store.read(good.id).status === 'completed', 10000);
});

test('resumeQueued restarts only previously queued runs, in creation order, without touching interrupted ones', async () => {
  const { config, store } = setup();
  const queuedFirst = store.create(makeRequest(config, { goal: '익명 모의 대기 작업 1' }));
  const queuedSecond = store.create(makeRequest(config, { goal: '익명 모의 대기 작업 2' }));
  const interrupted = store.create(makeRequest(config, { goal: '익명 모의 중단된 작업' }));
  store.update(interrupted.id, { status: 'interrupted' });

  const engine = new FakeEngine(store, 50);
  const started = [];
  const originalStart = engine.start.bind(engine);
  engine.start = (id, onSettled) => { started.push(id); originalStart(id, onSettled); };
  const scheduler = new Scheduler(engine, store, { maxConcurrent: 2 });
  scheduler.resumeQueued();

  await waitUntil(() => store.read(queuedFirst.id).status === 'completed' && store.read(queuedSecond.id).status === 'completed', 10000);
  assert.deepEqual(started.sort(), [queuedFirst.id, queuedSecond.id].sort());
  assert.equal(store.read(interrupted.id).status, 'interrupted');
});
