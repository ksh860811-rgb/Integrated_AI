import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class RunStore {
  constructor(root) {
    this.root = path.resolve(root);
    fs.mkdirSync(this.root, { recursive: true });
  }

  directory(id) {
    if (!/^\d{8}T\d{6}_[a-f0-9]{8}$/.test(id)) throw new Error('실행 ID가 올바르지 않습니다.');
    return path.join(this.root, id);
  }

  create(request) {
    const now = new Date();
    const stamp = now.toISOString().replaceAll('-', '').replaceAll(':', '').slice(0, 15);
    const id = `${stamp}_${crypto.randomBytes(4).toString('hex')}`;
    const dir = this.directory(id);
    fs.mkdirSync(path.join(dir, 'input'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'steps'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'output'), { recursive: true });
    const inputFiles = request.inputs.map((item, index) => {
      const name = `input${String(index + 1).padStart(2, '0')}${path.extname(item.full).toLowerCase()}`;
      const staged = path.join(dir, 'input', name);
      fs.copyFileSync(item.full, staged);
      return { originalRelative: item.relative, staged, bytes: item.bytes, origin: item.origin };
    });
    const imageFiles = (request.images ?? []).map((item, index) => {
      fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
      const name = `image${String(index + 1).padStart(2, '0')}${path.extname(item.full).toLowerCase()}`;
      const staged = path.join(dir, 'images', name);
      fs.copyFileSync(item.full, staged);
      return { originalName: item.originalName, staged, bytes: item.bytes };
    });
    const state = {
      id, status: 'queued', stage: 'queued', createdAt: now.toISOString(), updatedAt: now.toISOString(),
      request: { ...request, inputs: inputFiles, images: imageFiles }, round: 0, events: [], result: null, error: null
    };
    this.write(state);
    this.event(id, { kind: 'system', stage: 'queued', message: '실행이 생성되었습니다.' });
    return this.read(id);
  }

  // Copies HEAD-selected files (or none) into the run's input folder and
  // records them on request.inputs, exactly like create() does for
  // explicitly selected files. Idempotent: once request.filesStaged is set,
  // repeated calls (e.g. after a resumed/interrupted run re-runs the same
  // checkpointed selection) are no-ops, so the originals and the run folder
  // are never touched twice.
  stageInputs(id, items) {
    const state = this.read(id);
    if (state.request.filesStaged) return state;
    const dir = path.join(this.directory(id), 'input');
    const existingCount = state.request.inputs.length;
    const inputFiles = items.map((item, index) => {
      const name = `input${String(existingCount + index + 1).padStart(2, '0')}${path.extname(item.full).toLowerCase()}`;
      const staged = path.join(dir, name);
      fs.copyFileSync(item.full, staged);
      return { originalRelative: item.relative, staged, bytes: item.bytes, origin: item.origin };
    });
    state.request.inputs = [...state.request.inputs, ...inputFiles];
    state.request.filesStaged = true;
    this.write(state);
    return this.read(id);
  }

  write(state) {
    state.updatedAt = new Date().toISOString();
    const file = path.join(this.directory(state.id), 'state.json');
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  read(id) {
    const state = JSON.parse(fs.readFileSync(path.join(this.directory(id), 'state.json'), 'utf8'));
    return state;
  }

  update(id, values) {
    const state = this.read(id);
    Object.assign(state, values);
    this.write(state);
    return state;
  }

  event(id, { kind = 'info', stage = '', provider = '', message = '', details = '' }) {
    const event = { at: new Date().toISOString(), kind, stage, provider, message, details };
    fs.appendFileSync(path.join(this.directory(id), 'events.jsonl'), `${JSON.stringify(event)}\n`, 'utf8');
    const state = this.read(id);
    state.stage = stage || state.stage;
    state.events = [...state.events.slice(-149), event];
    this.write(state);
    return event;
  }

  checkpoint(id, key, value) {
    if (!/^[a-z0-9_-]+$/.test(key)) throw new Error('단계 키가 올바르지 않습니다.');
    const file = path.join(this.directory(id), 'steps', `${key}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
  }

  loadCheckpoint(id, key) {
    if (!/^[a-z0-9_-]+$/.test(key)) throw new Error('단계 키가 올바르지 않습니다.');
    const file = path.join(this.directory(id), 'steps', `${key}.json`);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }

  // Uncapped read of every run, newest first. Use this for lifecycle logic
  // (resuming queued runs, marking interrupted ones) where losing an older
  // run would be a correctness bug, not just a display truncation.
  listAll() {
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && /^\d{8}T\d{6}_[a-f0-9]{8}$/.test(entry.name))
      .map(entry => { try { return this.read(entry.name); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  list(limit = 50) {
    return this.listAll().slice(0, limit);
  }

  markInterrupted() {
    for (const state of this.listAll()) {
      if (state.status === 'running') {
        this.update(state.id, { status: 'interrupted', stage: 'interrupted', error: '프로그램이 종료되어 중단되었습니다.' });
      }
    }
  }

  outputFiles(id) {
    const root = path.join(this.directory(id), 'output');
    const files = [];
    const walk = dir => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) files.push({ path: path.relative(root, full).replaceAll('\\', '/'), bytes: fs.statSync(full).size });
      }
    };
    walk(root);
    return files;
  }
}
