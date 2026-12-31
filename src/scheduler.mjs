// Bounded scheduler for run submissions: caps total concurrent runs and
// serializes live (non-mock) runs that share the same project root so they
// cannot overwrite each other's files. Queue membership lives only in
// memory, but each queued run's position is mirrored onto its persisted
// state so the UI (and a restarted server) can show accurate status.
export class Scheduler {
  constructor(engine, store, { maxConcurrent = 2 } = {}) {
    this.engine = engine;
    this.store = store;
    const parsed = Number(maxConcurrent);
    // A zero, negative, non-integer, or absurdly large value would either
    // stall the queue forever or defeat the concurrency cap, so fall back
    // to a sane default instead of trusting raw config input.
    this.maxConcurrent = Number.isInteger(parsed) && parsed > 0 && parsed <= 50 ? parsed : 2;
    this.queue = [];
    this.running = new Set();
  }

  submit(id) {
    this.queue.push(id);
    this._drain();
  }

  // Removes a still-queued run before it ever starts, e.g. from a user
  // "stop" request. Running or already-finished runs must go through
  // engine.stop instead.
  cancel(id) {
    const state = this.store.read(id);
    if (state.status !== 'queued') throw new Error('대기 중인 작업만 취소할 수 있습니다.');
    this.queue = this.queue.filter(queuedId => queuedId !== id);
    this.store.update(id, { status: 'stopped', stage: 'stopped', queuePosition: null,
      error: '사용자가 대기 중인 작업을 취소했습니다.' });
    this.store.event(id, { kind: 'warning', stage: 'stopped', message: '대기 중인 작업이 취소되었습니다.' });
    this._drain();
  }

  // Called once at startup after interrupted (previously running) work has
  // been marked for manual resume. Runs that were only ever queued never
  // had a side effect started, so resubmitting them in creation order is
  // safe without a separate user confirmation. Uses the uncapped listing
  // so runs beyond the display cap are not silently dropped after restart.
  resumeQueued() {
    const pending = this.store.listAll()
      .filter(state => state.status === 'queued')
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // Pushing the whole batch before a single _drain() call (instead of one
    // submit()+_drain() per run) avoids an O(n^2) sweep over an ever-growing
    // queue, which is what made restarts with many queued runs slow.
    this.queue.push(...pending.map(state => state.id));
    this._drain();
  }

  _busyProjectKeys() {
    const busy = new Set();
    for (const id of this.running) {
      const request = this.store.read(id).request;
      if (!request.mock) busy.add(request.workspaceRoot.toLowerCase());
    }
    return busy;
  }

  _drain() {
    const busy = this._busyProjectKeys();
    const remaining = [];
    // Keep the state already read for each still-queued run so the position
    // pass below doesn't re-read it from disk, and so it can skip writing
    // when the position hasn't actually changed (e.g. a run still blocked
    // behind a busy project after an unrelated run elsewhere completes).
    const remainingStates = new Map();
    for (const id of this.queue) {
      let state;
      try { state = this.store.read(id); } catch { continue; }
      if (state.status !== 'queued') continue;
      if (this.running.size >= this.maxConcurrent) { remaining.push(id); remainingStates.set(id, state); continue; }
      const key = state.request.workspaceRoot.toLowerCase();
      if (!state.request.mock && busy.has(key)) { remaining.push(id); remainingStates.set(id, state); continue; }
      this.running.add(id);
      if (!state.request.mock) busy.add(key);
      this.store.update(id, { queuePosition: null });
      try {
        this.engine.start(id, () => { this.running.delete(id); this._drain(); });
      } catch (error) {
        // A synchronous throw from engine.start means it never registered an
        // onSettled callback, so this run would otherwise occupy `running`
        // forever and wedge the queue behind it.
        this.running.delete(id);
        if (!state.request.mock) busy.delete(key);
        try { this.store.update(id, { status: 'failed', stage: 'failed', error: error.message }); } catch { /* run removed */ }
        try { this.store.event(id, { kind: 'error', stage: 'failed', message: error.message }); } catch { /* run removed */ }
      }
    }
    this.queue = remaining;
    this.queue.forEach((id, index) => {
      const nextPosition = index + 1;
      const state = remainingStates.get(id);
      if (state && state.queuePosition === nextPosition) return;
      try { this.store.update(id, { queuePosition: nextPosition }); } catch { /* run removed */ }
    });
  }
}
