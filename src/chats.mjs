import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { validateWorkspaceRoot } from './safety.mjs';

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
    const chat = JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
    if (!Array.isArray(chat.messages)) chat.messages = [];
    return chat;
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
      createdAt: now, updatedAt: now, turns: [], messages: [] };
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

  // Kinds that represent something the user must notice (issue/decision/result/error)
  // start unread; progress updates are informational and never need a badge.
  static UNREAD_KINDS = new Set(['issue', 'decision', 'result', 'error']);
  static MAX_MESSAGE_TEXT = 4000;

  addMessage(id, { runId, role, kind, text, requiresReply = false, severity = null, issueKey = null }) {
    const chat = this.read(id);
    const boundedText = typeof text === 'string' ? text.slice(0, ChatStore.MAX_MESSAGE_TEXT) : '';
    const now = new Date().toISOString();
    const unread = ChatStore.UNREAD_KINDS.has(kind);
    if (issueKey != null) {
      const existing = chat.messages.find(message => message.issueKey === issueKey && message.runId === runId);
      if (existing) {
        existing.text = boundedText;
        existing.severity = severity;
        existing.requiresReply = requiresReply;
        existing.createdAt = now;
        if (unread) existing.readAt = null;
        this.write(chat);
        return existing;
      }
    }
    const message = { id: crypto.randomUUID(), runId, role, kind, text: boundedText,
      requiresReply, severity, issueKey, createdAt: now, readAt: unread ? null : now };
    chat.messages.push(message);
    this.write(chat);
    return message;
  }

  markRead(id, messageIds = null) {
    const chat = this.read(id);
    const now = new Date().toISOString();
    const targets = Array.isArray(messageIds) ? new Set(messageIds) : null;
    for (const message of chat.messages) {
      if (message.readAt) continue;
      if (targets && !targets.has(message.id)) continue;
      message.readAt = now;
    }
    this.write(chat);
    return chat;
  }

  unreadCount(chat) {
    return chat.messages.filter(message => !message.readAt).length;
  }

  // Generic, text-free summary for badges/lists: total unread across chats,
  // plus per-chat message metadata with no message text or source names.
  static GENERIC_TITLES = { issue: '새 의견', decision: '결정 필요', result: '결과 도착', error: '오류 발생' };

  notifications() {
    const chats = this.listAll();
    let total = 0;
    const perChat = [];
    for (const chat of chats) {
      const unread = chat.messages.filter(message => !message.readAt);
      if (unread.length === 0) continue;
      total += unread.length;
      perChat.push({ chatId: chat.id, unreadCount: unread.length,
        messages: unread.map(message => ({ id: message.id, title: ChatStore.GENERIC_TITLES[message.kind] ?? '알림',
          kind: message.kind, createdAt: message.createdAt, runId: message.runId })) });
    }
    return { total, chats: perChat };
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

  // Normalizes an issue message into a stable key, mirroring Engine's own
  // normalizeIssueKey, so the same legacy issue backfilled again later
  // updates one chat message instead of duplicating it.
  static legacyIssueKey(prefix, message) {
    const slug = String(message).toLowerCase().replace(/[^0-9a-z가-힣]+/g, '').slice(0, 40);
    return `${prefix}_${slug || 'issue'}`;
  }

  // The checkpoint key of the round's actual proposal draft (not the review
  // itself), matching the keys Engine#execute writes per workflow, so a
  // continuation cycle's prior-draft summary comes from the real draft.
  static draftCheckpointKey(resolvedWorkflow, round) {
    if (resolvedWorkflow === 'review') return `round${round}_builder`;
    if (resolvedWorkflow === 'collaborate' || resolvedWorkflow === 'split') return `round${round}_merged`;
    return `round${round}_head_exec`;
  }

  // Reads (never mutates) a legacy needs_review run's own checkpoints to find
  // the last round's unresolved issues: an independent reviewer's REVISE
  // verdict first, otherwise HEAD's own final review. checkpointKey points
  // to that round's actual proposal draft, for reuse as lastProposalCheckpointKey.
  // Returns null when neither review checkpoint exists or the last review
  // actually passed.
  legacyReviewOutcome(runId) {
    const state = this.runStore.read(runId);
    const round = Number.isInteger(state.round) && state.round > 0 ? state.round : 1;
    const draftKey = ChatStore.draftCheckpointKey(state.resolvedWorkflow, round);
    const reviewerKey = `round${round}_reviewer`;
    const reviewer = this.runStore.loadCheckpoint(runId, reviewerKey);
    if (reviewer?.decision === 'REVISE') return { role: 'reviewer', issues: reviewer.issues, checkpointKey: draftKey };
    const headFinalKey = `round${round}_head_final`;
    const headFinal = this.runStore.loadCheckpoint(runId, headFinalKey);
    if (headFinal && headFinal.decision !== 'PASS') return { role: 'head', issues: headFinal.issues, checkpointKey: draftKey };
    return null;
  }

  // Idempotently posts chat messages for a legacy (pre-continuation) run left
  // in needs_review: the unresolved issues from its own checkpoint plus one
  // generic decision prompt asking the user to reply. Never touches the
  // run's own output/checkpoints, only this chat's messages.
  backfillLegacyReview(id) {
    const chat = this.read(id);
    for (const turn of chat.turns) {
      let state;
      try { state = this.runStore.read(turn.runId); } catch { continue; }
      if (state.status !== 'needs_review') continue;
      const outcome = this.legacyReviewOutcome(turn.runId);
      if (!outcome) continue;
      for (const issue of outcome.issues) {
        const issueKey = ChatStore.legacyIssueKey(`legacy_${outcome.role}_issue`, issue.message);
        if (chat.messages.some(message => message.issueKey === issueKey && message.runId === turn.runId)) continue;
        this.addMessage(id, { runId: turn.runId, role: outcome.role, kind: 'issue', text: issue.message,
          severity: issue.severity, issueKey });
      }
      const decisionKey = `legacy_${turn.runId}_decision`;
      if (chat.messages.some(message => message.issueKey === decisionKey && message.runId === turn.runId)) continue;
      this.addMessage(id, { runId: turn.runId, role: 'system', kind: 'decision', requiresReply: true,
        text: '과거 방식으로 실행된 작업이라 자동으로 이어지지 않았습니다. 위 의견을 확인한 뒤 답장해서 이어가거나 다른 지시를 보내주세요.',
        issueKey: decisionKey });
    }
  }

  view(id) {
    this.backfillLegacyReview(id);
    const chat = this.read(id);
    return { ...chat, unreadCount: this.unreadCount(chat), turns: chat.turns.map(turn => {
      const state = this.runStore.read(turn.runId);
      // hasFinalAnswer distinguishes a true HEAD final answer (result.finalAnswer)
      // from a legacy run's plain result.summary, so the UI never implies an old
      // run produced a HEAD answer it never actually wrote.
      return { ...turn, status: state.status, stage: state.stage, error: state.error,
        queuePosition: state.queuePosition ?? null, hasFinalAnswer: Boolean(state.result?.finalAnswer),
        summary: state.result?.finalAnswer ?? state.result?.summary ?? '', outputFiles: this.runStore.outputFiles(turn.runId) };
    }) };
  }

  // Turns a legacy (pre-chat, or otherwise still unlinked) run into a new
  // chat using its own recorded workspace and goal as the chat's first turn.
  // Never creates a new run or touches its outputs: the existing run id is
  // just attached as the chat's first turn. Throws a clear error instead of
  // inventing a workspace when the run has no valid recorded root, or is
  // already linked to a chat.
  adoptLegacyRun(config, projects, run) {
    if (run.request.chatId) throw new Error('이미 채팅에 연결된 실행입니다. 해당 채팅을 여세요.');
    let root;
    try { root = validateWorkspaceRoot(config, run.request.workspaceRoot); }
    catch { throw new Error('이 실행 기록에는 유효한 작업 폴더 정보가 없어 채팅으로 이어갈 수 없습니다.'); }
    const project = projects.ensureForRoot(config, root);
    const chat = this.create(project.id, root, project.readOnly);
    this.addTurn(chat.id, run.id, run.request.goal);
    return chat;
  }

  // Includes turns still awaiting the user's reply (needs_review/awaiting_user), not
  // just completed ones, so HEAD sees unresolved issues when a new message arrives.
  static HISTORY_STATUSES = new Set(['completed', 'needs_review', 'awaiting_user']);

  history(id) {
    return this.view(id).turns.filter(turn => ChatStore.HISTORY_STATUSES.has(turn.status))
      .slice(-6).map(turn => ({ goal: turn.goal.slice(0, 1200),
        summary: (turn.summary || turn.error || '').slice(0, 1600) }));
  }
}
