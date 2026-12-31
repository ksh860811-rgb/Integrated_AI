import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class ChatStore {
  constructor(runsRoot, runStore) {
    this.root = path.join(runsRoot, '_chats');
    this.runStore = runStore;
    fs.mkdirSync(this.root, { recursive: true });
  }

  file(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('채팅 ID가 올바르지 않습니다.');
    return path.join(this.root, `${id}.json`);
  }

  read(id) {
    return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
  }

  write(chat) {
    chat.updatedAt = new Date().toISOString();
    const file = this.file(chat.id);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(chat, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  create(projectId, workspaceRoot, readOnly = false) {
    const now = new Date().toISOString();
    const chat = { id: crypto.randomUUID(), projectId, workspaceRoot, readOnly, title: '새 채팅',
      createdAt: now, updatedAt: now, turns: [] };
    this.write(chat);
    return chat;
  }

  // Backfills chats created before projects existed. Reads every chat file
  // directly (not the capped/sorted `list()`) and assigns a project only
  // when one is missing, without touching updatedAt so recency order is
  // unaffected.
  migrate(projects, config) {
    for (const entry of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.json$/.test(entry.name)) continue;
      const id = entry.name.slice(0, -5);
      let chat;
      try { chat = this.read(id); } catch { continue; }
      if (chat.projectId) continue;
      const project = projects.ensureForRoot(config, chat.workspaceRoot, chat.readOnly);
      chat.projectId = project.id;
      const file = this.file(id);
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(chat, null, 2), 'utf8');
      fs.renameSync(`${file}.tmp`, file);
    }
  }

  addTurn(id, runId, goal) {
    const chat = this.read(id);
    chat.turns.push({ runId, goal, createdAt: new Date().toISOString() });
    if (chat.turns.length === 1) chat.title = goal.slice(0, 70);
    this.write(chat);
    return chat;
  }

  // Uncapped read of every chat, newest first. Use this when grouping chats
  // under projects, where hiding older chats would misreport project state,
  // not just truncate a display list.
  listAll() {
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.json$/.test(entry.name))
      .map(entry => { try { return this.read(entry.name.slice(0, -5)); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  list(limit = 100) {
    return this.listAll().slice(0, limit);
  }

  view(id) {
    const chat = this.read(id);
    return { ...chat, turns: chat.turns.map(turn => {
      const state = this.runStore.read(turn.runId);
      return { ...turn, status: state.status, stage: state.stage, error: state.error,
        queuePosition: state.queuePosition ?? null,
        summary: state.result?.finalAnswer ?? state.result?.summary ?? '', outputFiles: this.runStore.outputFiles(turn.runId) };
    }) };
  }

  history(id) {
    return this.view(id).turns.filter(turn => turn.status === 'completed')
      .slice(-6).map(turn => ({ goal: turn.goal.slice(0, 1200), summary: turn.summary.slice(0, 1600) }));
  }
}
