import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunStore } from './src/store.mjs';
import { ChatStore } from './src/chats.mjs';
import { ProjectStore } from './src/projects.mjs';
import { AttachmentStore, normalizeAttachmentIds } from './src/attachments.mjs';
import { Scheduler } from './src/scheduler.mjs';
import { Engine } from './src/engine.mjs';
import { PROVIDER_EFFORTS, inside, isReadOnlyWorkspace, listSourceFiles, validateRequest, validateWorkspaceRoot } from './src/safety.mjs';
import { pickFolder } from './src/folder-picker.mjs';
import { listProviderModels } from './src/models.mjs';
import { contentDispositionHeader } from './src/content-disposition.mjs';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config.json'), 'utf8'));
if (config.host !== '127.0.0.1') throw new Error('로컬 서버 주소는 127.0.0.1만 허용합니다.');
if (!fs.existsSync(config.sourceRoot)) throw new Error('참고 폴더가 없습니다: config.json의 sourceRoot');
if (!path.resolve(config.runsRoot).startsWith(path.resolve(projectRoot) + path.sep)) throw new Error('runsRoot는 프로그램 폴더 안이어야 합니다.');
const store = new RunStore(config.runsRoot);
const chats = new ChatStore(config.runsRoot, store);
const projects = new ProjectStore(config.runsRoot);
const attachments = new AttachmentStore(config.runsRoot, { maxAttachments: config.maxAttachments ?? 5,
  maxFileBytes: config.maxFileBytes, maxImageBytes: config.maxImageBytes ?? 8_000_000 });
chats.migrate(projects, config);
store.markInterrupted();
const engine = new Engine(config, store, chats);
const scheduler = new Scheduler(engine, store, { maxConcurrent: config.maxConcurrentRuns ?? 2 });
scheduler.resumeQueued();

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation' };
mime['.docx'] = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function reply(res, status, body) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length,
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(data);
}

function serveFile(res, file, download = false) {
  const stat = fs.statSync(file);
  const type = mime[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Content-Length': stat.size,
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' };
  if (download) headers['Content-Disposition'] = contentDispositionHeader(file);
  res.writeHead(200, headers);
  fs.createReadStream(file).pipe(res);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65_536) throw new Error('요청이 너무 깁니다.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function readRaw(req, maxBytes) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('첨부 파일이 너무 큽니다.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// Continues the same run (awaiting_user from the current engine, or a legacy
// needs_review run) with the user's reply instead of creating a new run:
// only a short text reply (and, for a live/non-mock run, a repeated external
// transfer confirmation) are accepted, never a changed pin/workflow/role or
// new attachments, so a "feedback" body can never silently alter the
// original request.
const CONTINUE_ALLOWED_KEYS = new Set(['goal', 'attachmentIds', 'externalTransfer']);

// Sends a bounded text-only note into the SAME run while it is still
// queued/running, without changing its status, workflow, pins, files, or
// submitting a duplicate scheduler job: only appended to a bounded queue the
// engine delivers into its next plan/proposal prompt.
const MIDRUN_NOTE_ALLOWED_KEYS = new Set(['goal', 'externalTransfer']);
function addMidrunNote(chatId, runId, state, body) {
  if (!body || typeof body !== 'object') throw new Error('요청 형식이 올바르지 않습니다.');
  for (const key of Object.keys(body)) {
    if (!MIDRUN_NOTE_ALLOWED_KEYS.has(key)) throw new Error(`실행 중 지시에서는 ${key} 항목을 바꿀 수 없습니다.`);
  }
  const maxGoalChars = config.maxGoalChars ?? 16000;
  if (typeof body.goal !== 'string') throw new Error('지시 내용이 올바르지 않습니다.');
  const text = body.goal.trim();
  if (!text || text.length > maxGoalChars) throw new Error(`지시는 1~${maxGoalChars}자로 입력하세요.`);
  if (state.request.chatId !== chatId) throw new Error('채팅과 실행이 연결되어 있지 않습니다.');
  if (!state.request.mock && body.externalTransfer !== true) {
    throw new Error('실제 AI 호출 작업 중에 지시를 보내려면 외부 전송 확인이 필요합니다.');
  }
  // Re-read just before deciding: once the engine has started materializing its
  // final output, a new note can no longer be safely folded into this run, so
  // reject with a clear wait-and-resend error instead of silently dropping it.
  const latest = store.read(runId);
  if (latest.materializing) throw new Error('결과를 마무리하는 중입니다. 잠시 기다렸다가 다시 보내주세요.');
  if (!['queued', 'running'].includes(latest.status)) throw new Error('이 작업은 더 이상 실행 중이 아닙니다.');
  const note = store.addPendingNote(runId, text);
  chats.addMessage(chatId, { runId, role: 'user', kind: 'progress', text });
  chats.addMessage(chatId, { runId, role: 'system', kind: 'progress',
    text: '새 지시를 받았습니다. 다음 단계에 반영합니다.', issueKey: `midrun_note_${note.id}_ack` });
  return { id: runId, chatId, status: store.read(runId).status, noteId: note.id };
}
function continueChatRun(chatId, runId, state, body) {
  if (!body || typeof body !== 'object') throw new Error('요청 형식이 올바르지 않습니다.');
  for (const key of Object.keys(body)) {
    if (!CONTINUE_ALLOWED_KEYS.has(key)) throw new Error(`이어가기 답장에서는 ${key} 항목을 바꿀 수 없습니다.`);
  }
  const maxGoalChars = config.maxGoalChars ?? 16000;
  if (typeof body.goal !== 'string') throw new Error('답장 내용이 올바르지 않습니다.');
  const text = body.goal.trim();
  if (!text || text.length > maxGoalChars) throw new Error(`답장은 1~${maxGoalChars}자로 입력하세요.`);
  if (body.attachmentIds !== undefined && !(Array.isArray(body.attachmentIds) && body.attachmentIds.length === 0)) {
    throw new Error('이어가기 답장에는 첨부 파일을 추가할 수 없습니다.');
  }
  if (state.request.chatId !== chatId) throw new Error('채팅과 실행이 연결되어 있지 않습니다.');
  if (!state.request.mock && body.externalTransfer !== true) {
    throw new Error('실제 AI 호출 작업을 이어가려면 외부 전송 확인이 필요합니다.');
  }
  const updates = { continuationCycle: (state.continuationCycle ?? 0) + 1, userFeedback: text,
    status: 'queued', stage: 'queued', error: null, pendingDecision: null };
  if (state.status === 'needs_review' && !state.pendingIssues) {
    const outcome = chats.legacyReviewOutcome(runId);
    if (outcome) {
      updates.pendingIssues = outcome.issues;
      updates.lastProposalCheckpointKey = outcome.checkpointKey;
    }
  }
  store.update(runId, updates);
  chats.addMessage(chatId, { runId, role: 'user', kind: 'progress', text });
  scheduler.submit(runId);
  return { id: runId, chatId, status: store.read(runId).status };
}

const server = http.createServer(async (req, res) => {
  try {
    const expectedHost = `${config.host}:${config.port}`;
    const allowedHosts = new Set([expectedHost, `localhost:${config.port}`]);
    if (!allowedHosts.has(req.headers.host)) return reply(res, 403, { error: '로컬 주소로만 접속하세요.' });
    if (!['GET', 'HEAD'].includes(req.method)) {
      const origin = req.headers.origin;
      if (origin && ![`http://${expectedHost}`, `http://localhost:${config.port}`].includes(origin)) {
        return reply(res, 403, { error: '다른 사이트에서 요청할 수 없습니다.' });
      }
    }
    const url = new URL(req.url, `http://${expectedHost}`);
    const pathname = decodeURIComponent(url.pathname);
    if (req.method === 'GET' && pathname === '/api/health') {
      return reply(res, 200, { name: 'Integrated AI Workbench', sourceRoot: config.sourceRoot,
        maxRounds: config.maxRounds, maxSelectedFiles: config.maxSelectedFiles, maxGoalChars: config.maxGoalChars ?? 16000,
        maxConcurrentRuns: config.maxConcurrentRuns ?? 2,
        maxAttachments: config.maxAttachments ?? 5, maxFileBytes: config.maxFileBytes, maxImageBytes: config.maxImageBytes ?? 8_000_000,
        modelOptions: config.modelOptions ?? {},
        effortOptions: Object.fromEntries(Object.entries(PROVIDER_EFFORTS).map(([name, set]) => [name, [...set]])),
        effortNote: 'codex의 허용 값은 선택한 모델에 따라 달라질 수 있어 모델/노력 조합까지 사전 검증되지는 않습니다.',
        providers: Object.fromEntries(Object.entries(config.providers).map(([name, executable]) => [name, fs.existsSync(executable)])) });
    }
    if (req.method === 'GET' && pathname === '/api/models') {
      const provider = url.searchParams.get('provider');
      if (!['codex', 'claude', 'antigravity'].includes(provider)) throw new Error('AI 이름이 올바르지 않습니다.');
      return reply(res, 200, { models: await listProviderModels(config, provider) });
    }
    if (req.method === 'GET' && pathname === '/api/source-files') {
      const chatId = url.searchParams.get('chat');
      const root = chatId ? chats.read(chatId).workspaceRoot : config.sourceRoot;
      return reply(res, 200, { files: listSourceFiles(root, 500)
        .filter(file => file.bytes <= config.maxFileBytes) });
    }
    if (req.method === 'POST' && pathname === '/api/pick-folder') {
      const folder = await pickFolder();
      return reply(res, 200, { folder });
    }
    if (req.method === 'GET' && pathname === '/api/projects') {
      const archived = url.searchParams.get('archived') === '1';
      const allChats = chats.listAll();
      return reply(res, 200, { projects: projects.list(archived).filter(project => Boolean(project.archivedAt) === archived)
        .map(project => ({ id: project.id, name: project.name,
        root: project.root, readOnly: project.readOnly, archivedAt: project.archivedAt ?? null,
        createdAt: project.createdAt, updatedAt: project.updatedAt,
        chats: allChats.filter(chat => chat.projectId === project.id).map(chat => {
          const latest = chat.turns.at(-1);
          const latestState = latest ? store.read(latest.runId) : null;
          return { id: chat.id, title: chat.title, updatedAt: chat.updatedAt, turns: chat.turns.length,
            status: latestState?.status ?? null, queuePosition: latestState?.queuePosition ?? null,
            unreadCount: chats.unreadCount(chat) };
        }) })) });
    }
    if (req.method === 'POST' && pathname === '/api/projects') {
      const body = await readJson(req);
      return reply(res, 201, projects.register(config, body.root, body.name));
    }
    const projectItemMatch = pathname.match(/^\/api\/projects\/([a-f0-9-]{36})$/);
    if (projectItemMatch && req.method === 'PATCH') {
      const body = await readJson(req);
      return reply(res, 200, projects.rename(projectItemMatch[1], body.name));
    }
    if (projectItemMatch && req.method === 'DELETE') {
      const id = projectItemMatch[1];
      projects.read(id); // throws a clear 404-ish error if the id is unknown
      const active = chats.listAll().filter(chat => chat.projectId === id).some(chat =>
        chat.turns.some(turn => {
          try { return ['queued', 'running'].includes(store.read(turn.runId).status); } catch { return false; }
        }));
      if (active) throw new Error('이 프로젝트에 진행 중이거나 대기 중인 작업이 있어 삭제할 수 없습니다.');
      projects.archive(id);
      return reply(res, 200, { ok: true });
    }
    const projectChatsMatch = pathname.match(/^\/api\/projects\/([a-f0-9-]{36})\/chats$/);
    if (req.method === 'POST' && projectChatsMatch) {
      const project = projects.read(projectChatsMatch[1]);
      return reply(res, 201, chats.create(project.id, project.root, project.readOnly));
    }
    if (req.method === 'GET' && pathname === '/api/chats') {
      return reply(res, 200, { chats: chats.list().map(chat => ({ id: chat.id, title: chat.title,
        projectId: chat.projectId ?? null, workspaceRoot: chat.workspaceRoot,
        updatedAt: chat.updatedAt, turns: chat.turns.length, unreadCount: chats.unreadCount(chat) })) });
    }
    if (req.method === 'GET' && pathname === '/api/notifications') {
      return reply(res, 200, chats.notifications());
    }
    if (req.method === 'POST' && pathname === '/api/chats') {
      const body = await readJson(req);
      const root = validateWorkspaceRoot(config, body.workspaceRoot);
      const project = projects.ensureForRoot(config, root);
      return reply(res, 201, chats.create(project.id, root, project.readOnly));
    }
    const attachmentListMatch = pathname.match(/^\/api\/chats\/([a-f0-9-]{36})\/attachments$/);
    if (attachmentListMatch) {
      const id = attachmentListMatch[1];
      chats.read(id); // throws if the chat doesn't exist
      if (req.method === 'GET') return reply(res, 200, { attachments: attachments.list(id) });
      if (req.method === 'POST') {
        const name = url.searchParams.get('name') ?? '';
        const cap = Math.max(config.maxFileBytes, config.maxImageBytes ?? 8_000_000) + 1024;
        const buffer = await readRaw(req, cap);
        return reply(res, 201, attachments.upload(id, name, buffer));
      }
    }
    const attachmentItemMatch = pathname.match(/^\/api\/chats\/([a-f0-9-]{36})\/attachments\/([a-f0-9]{32})$/);
    if (attachmentItemMatch && req.method === 'DELETE') {
      const [, id, attachmentId] = attachmentItemMatch;
      chats.read(id);
      attachments.delete(id, attachmentId);
      return reply(res, 200, { ok: true });
    }
    const chatMatch = pathname.match(/^\/api\/chats\/([a-f0-9-]{36})(?:\/(messages|read))?$/);
    if (chatMatch) {
      const id = chatMatch[1];
      if (req.method === 'GET' && !chatMatch[2]) return reply(res, 200, chats.view(id));
      if (req.method === 'POST' && chatMatch[2] === 'read') {
        const body = await readJson(req);
        if (body.messageIds !== undefined && !Array.isArray(body.messageIds)) {
          throw new Error('messageIds는 배열이어야 합니다.');
        }
        chats.markRead(id, Array.isArray(body.messageIds) ? body.messageIds : null);
        return reply(res, 200, chats.view(id));
      }
      if (req.method === 'POST' && chatMatch[2] === 'messages') {
        const chat = chats.read(id);
        const latest = chat.turns.at(-1);
        const latestState = latest ? store.read(latest.runId) : null;
        const body = await readJson(req);
        if (latestState && ['queued', 'running'].includes(latestState.status)) {
          return reply(res, 201, addMidrunNote(id, latest.runId, latestState, body));
        }
        if (latestState && ['awaiting_user', 'needs_review'].includes(latestState.status)) {
          return reply(res, 201, continueChatRun(id, latest.runId, latestState, body));
        }
        const attachmentIds = normalizeAttachmentIds(body.attachmentIds);
        const resolved = attachments.resolve(id, attachmentIds);
        const resolvedAttachments = { documents: resolved.filter(item => item.kind === 'document'),
          images: resolved.filter(item => item.kind === 'image') };
        const request = validateRequest({ ...config, sourceRoot: chat.workspaceRoot }, body, resolvedAttachments);
        request.chatId = id;
        request.history = chats.history(id);
        const state = store.create(request);
        attachments.consume(id, attachmentIds);
        chats.addTurn(id, state.id, request.goal);
        scheduler.submit(state.id);
        return reply(res, 201, { id: state.id, chatId: id, status: store.read(state.id).status });
      }
    }
    if (req.method === 'GET' && pathname === '/api/runs') {
      // Bounded pagination (?unlinked=1&limit=&offset=) lets the legacy-runs UI
      // page through every unlinked run without ever loading them all into one
      // response or silently hiding anything past a fixed cap.
      const unlinkedOnly = url.searchParams.get('unlinked') === '1';
      const limit = Math.min(Math.max(parseInt(url.searchParams.get('limit'), 10) || 50, 1), 50);
      const offset = Math.max(parseInt(url.searchParams.get('offset'), 10) || 0, 0);
      let all = store.listAll();
      if (unlinkedOnly) all = all.filter(state => !state.request.chatId);
      const page = all.slice(offset, offset + limit);
      return reply(res, 200, { total: all.length, runs: page.map(state => ({ id: state.id, status: state.status,
        stage: state.stage, createdAt: state.createdAt, goal: state.request.goal, queuePosition: state.queuePosition ?? null,
        workflow: state.request.workflow, chatId: state.request.chatId ?? null })) });
    }
    if (req.method === 'POST' && pathname === '/api/runs') {
      const request = validateRequest(config, await readJson(req));
      const state = store.create(request);
      scheduler.submit(state.id);
      return reply(res, 201, { id: state.id, status: store.read(state.id).status });
    }
    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(?:\/(.*))?$/);
    if (runMatch) {
      const id = runMatch[1];
      const action = runMatch[2] ?? '';
      const state = store.read(id);
      if (req.method === 'GET' && !action) return reply(res, 200, { ...state, outputFiles: store.outputFiles(id) });
      if (req.method === 'POST' && action === 'stop') {
        if (state.status === 'queued') scheduler.cancel(id); else engine.stop(id);
        return reply(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'resume') {
        if (!['failed', 'interrupted', 'stopped'].includes(state.status)) throw new Error('이 상태에서는 재개할 수 없습니다.');
        store.update(id, { status: 'queued', stage: 'queued', error: null });
        scheduler.submit(id);
        return reply(res, 200, { ok: true });
      }
      if (req.method === 'POST' && action === 'continue') {
        const chat = chats.adoptLegacyRun(config, projects, state);
        store.update(id, { request: { ...state.request, chatId: chat.id } });
        return reply(res, 201, chats.view(chat.id));
      }
      if (req.method === 'GET' && action.startsWith('files/')) {
        const relative = action.slice(6);
        const root = path.join(store.directory(id), 'output');
        const file = path.resolve(root, relative);
        if (!inside(root, file) || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new Error('결과 파일이 없습니다.');
        if (!inside(fs.realpathSync(root), fs.realpathSync(file))) throw new Error('결과 파일 경로가 올바르지 않습니다.');
        return serveFile(res, file, true);
      }
    }
    if (req.method === 'GET') {
      const assets = { '/': 'index.html', '/app.js': 'app.js', '/workbench.js': 'workbench.js',
        '/workbench-logic.mjs': 'workbench-logic.mjs', '/style.css': 'style.css', '/workbench.css': 'workbench.css' };
      const name = assets[pathname];
      if (name) return serveFile(res, path.join(projectRoot, 'app', name));
    }
    reply(res, 404, { error: '주소를 찾을 수 없습니다.' });
  } catch (error) {
    const status = error instanceof SyntaxError ? 400 : (error.code === 'ENOENT' ? 404 : 400);
    reply(res, status, { error: error.message });
  }
});

server.listen(config.port, config.host, () => {
  console.log(`Integrated AI Workbench: http://${config.host}:${config.port}`);
  console.log('보호된 작업 폴더는 읽기 전용입니다. 실제 AI 호출은 화면에서 별도 확인해야 시작됩니다.');
});

function shutdown() {
  for (const id of engine.active.keys()) { try { engine.stop(id); } catch { /* already stopped */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
