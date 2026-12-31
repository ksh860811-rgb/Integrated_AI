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

  create(workspaceRoot, readOnly = false) {
    const now = new Date().toISOString();
    const chat = { id: crypto.randomUUID(), workspaceRoot, readOnly, title: '새 채팅',
      createdAt: now, updatedAt: now, turns: [] };
    this.write(chat);
    return chat;
  }

  addTurn(id, runId, goal) {
    const chat = this.read(id);
    chat.turns.push({ runId, goal, createdAt: new Date().toISOString() });
    if (chat.turns.length === 1) chat.title = goal.slice(0, 70);
    this.write(chat);
    return chat;
  }

  list() {
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.json$/.test(entry.name))
      .map(entry => { try { return this.read(entry.name.slice(0, -5)); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 100);
  }

  view(id) {
    const chat = this.read(id);
    return { ...chat, turns: chat.turns.map(turn => {
      const state = this.runStore.read(turn.runId);
      return { ...turn, status: state.status, stage: state.stage, error: state.error,
        summary: state.result?.summary ?? '', outputFiles: this.runStore.outputFiles(turn.runId) };
    }) };
  }

  history(id) {
    return this.view(id).turns.filter(turn => turn.status === 'completed')
      .slice(-6).map(turn => ({ goal: turn.goal.slice(0, 1200), summary: turn.summary.slice(0, 1600) }));
  }
}
