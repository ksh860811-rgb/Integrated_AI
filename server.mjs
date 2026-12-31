import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunStore } from './src/store.mjs';
import { Engine } from './src/engine.mjs';
import { inside, listSourceFiles, validateRequest } from './src/safety.mjs';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(fs.readFileSync(path.join(projectRoot, 'config.json'), 'utf8'));
if (config.host !== '127.0.0.1') throw new Error('로컬 서버 주소는 127.0.0.1만 허용합니다.');
if (!fs.existsSync(config.sourceRoot)) throw new Error('참고 폴더가 없습니다: config.json의 sourceRoot');
if (!path.resolve(config.runsRoot).startsWith(path.resolve(projectRoot) + path.sep)) throw new Error('runsRoot는 프로그램 폴더 안이어야 합니다.');
const store = new RunStore(config.runsRoot);
store.markInterrupted();
const engine = new Engine(config, store);

const mime = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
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
  if (download) headers['Content-Disposition'] = `attachment; filename="${path.basename(file).replaceAll('"', '')}"`;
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
        maxRounds: config.maxRounds, maxSelectedFiles: config.maxSelectedFiles,
        providers: Object.fromEntries(Object.entries(config.providers).map(([name, executable]) => [name, fs.existsSync(executable)])) });
    }
    if (req.method === 'GET' && pathname === '/api/source-files') {
      const type = url.searchParams.get('type');
      const filter = type === 'presentation' ? new Set(['.pptx']) : new Set(['.docx', '.md', '.txt', '.sas', '.r', '.py']);
      return reply(res, 200, { files: listSourceFiles(config.sourceRoot, 500, filter)
        .filter(file => file.bytes <= config.maxFileBytes) });
    }
    if (req.method === 'GET' && pathname === '/api/runs') {
      return reply(res, 200, { runs: store.list().map(state => ({ id: state.id, status: state.status,
        stage: state.stage, createdAt: state.createdAt, goal: state.request.goal, workflow: state.request.workflow })) });
    }
    if (req.method === 'POST' && pathname === '/api/runs') {
      const request = validateRequest(config, await readJson(req));
      const state = store.create(request);
      engine.start(state.id);
      return reply(res, 201, { id: state.id });
    }
    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)(?:\/(.*))?$/);
    if (runMatch) {
      const id = runMatch[1];
      const action = runMatch[2] ?? '';
      const state = store.read(id);
      if (req.method === 'GET' && !action) return reply(res, 200, { ...state, outputFiles: store.outputFiles(id) });
      if (req.method === 'POST' && action === 'stop') { engine.stop(id); return reply(res, 200, { ok: true }); }
      if (req.method === 'POST' && action === 'resume') {
        if (!['failed', 'interrupted', 'stopped'].includes(state.status)) throw new Error('이 상태에서는 재개할 수 없습니다.');
        engine.start(id);
        return reply(res, 200, { ok: true });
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
      const assets = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css' };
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
  console.log('원본 폴더는 읽기만 합니다. 실제 AI 호출은 화면에서 별도 확인해야 시작됩니다.');
});

function shutdown() {
  for (const id of engine.active.keys()) { try { engine.stop(id); } catch { /* already stopped */ } }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
