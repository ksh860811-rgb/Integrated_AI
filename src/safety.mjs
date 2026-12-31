import fs from 'node:fs';
import path from 'node:path';

export const INPUT_EXTENSIONS = new Set(['.pptx', '.docx', '.md', '.txt', '.sas', '.r', '.py']);
export const OUTPUT_EXTENSIONS = new Set(['.md', '.txt', '.sas', '.r', '.py', '.js', '.mjs', '.json', '.csv', '.html', '.css']);
const BLOCKED_SEGMENTS = new Set(['.git', '.env', 'node_modules', '.codex', '.claude', '.aws']);
const WORKFLOWS = new Set(['review', 'collaborate', 'split']);
const PROVIDERS = new Set(['codex', 'claude', 'antigravity']);

export function validateWorkspaceRoot(config, value) {
  if (typeof value !== 'string' || !path.isAbsolute(value.trim())) throw new Error('작업 폴더의 절대 경로를 입력하세요.');
  const full = path.resolve(value.trim());
  if (full === path.parse(full).root) throw new Error('드라이브 전체를 작업 폴더로 지정할 수 없습니다.');
  const stat = fs.lstatSync(full);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('실제 폴더만 작업 폴더로 지정할 수 있습니다.');
  const real = fs.realpathSync(full);
  const runsRoot = path.resolve(config.runsRoot);
  if (real.toLowerCase() === runsRoot.toLowerCase() || inside(runsRoot, real)) {
    throw new Error('프로그램 결과 폴더는 작업 폴더로 지정할 수 없습니다.');
  }
  return real;
}

export function isReadOnlyWorkspace(config, value) {
  const folder = path.resolve(value);
  const protectedRoots = config.readOnlyRoots ?? [config.sourceRoot];
  return protectedRoots.some(root => {
    const protectedRoot = path.resolve(root);
    return folder.toLowerCase() === protectedRoot.toLowerCase() || inside(protectedRoot, folder);
  });
}

export function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function safeRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes(':') || path.isAbsolute(value)) {
    throw new Error('상대 경로만 사용할 수 있습니다.');
  }
  const parts = value.replaceAll('\\', '/').split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || BLOCKED_SEGMENTS.has(part.toLowerCase()) ||
    /[<>:"|?*\x00-\x1f]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('허용되지 않은 경로입니다.');
  }
  return parts.join(path.sep);
}

export function listSourceFiles(sourceRoot, maxItems = 500, extensionFilter = null) {
  const result = [];
  const walk = (dir, depth) => {
    if (depth > 6 || result.length >= maxItems) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (result.length >= maxItems) break;
      if (BLOCKED_SEGMENTS.has(entry.name.toLowerCase()) || entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && INPUT_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) &&
        (!extensionFilter || extensionFilter.has(path.extname(entry.name).toLowerCase()))) {
        const stat = fs.statSync(full);
        result.push({ path: path.relative(sourceRoot, full).replaceAll('\\', '/'), bytes: stat.size });
      }
    }
  };
  walk(sourceRoot, 0);
  return result.sort((a, b) => a.path.localeCompare(b.path, 'ko'));
}

export function resolveInputs(config, selectedFiles) {
  if (!Array.isArray(selectedFiles) || selectedFiles.length > config.maxSelectedFiles) {
    throw new Error(`선택 파일은 최대 ${config.maxSelectedFiles}개입니다.`);
  }
  const root = fs.realpathSync(config.sourceRoot);
  const seen = new Set();
  return selectedFiles.map(value => {
    const relative = safeRelative(value);
    if (seen.has(relative.toLowerCase())) throw new Error('중복된 파일입니다.');
    seen.add(relative.toLowerCase());
    const full = path.resolve(root, relative);
    if (!inside(root, full)) throw new Error('참고 폴더 밖의 파일입니다.');
    const stat = fs.lstatSync(full);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('일반 파일만 선택할 수 있습니다.');
    if (!inside(root, fs.realpathSync(full))) throw new Error('연결 경로가 참고 폴더 밖을 가리킵니다.');
    if (!INPUT_EXTENSIONS.has(path.extname(full).toLowerCase())) throw new Error('지원하지 않는 입력 파일 형식입니다.');
    if (stat.size > config.maxFileBytes) throw new Error('파일 크기 제한을 초과했습니다.');
    return { relative: relative.replaceAll('\\', '/'), full, bytes: stat.size };
  });
}

export function validateRequest(config, body) {
  if (!body || typeof body !== 'object') throw new Error('요청 형식이 올바르지 않습니다.');
  const goal = String(body.goal ?? '').trim();
  if (goal.length < 5 || goal.length > 4000) throw new Error('목표는 5~4000자로 입력하세요.');
  const workflow = body.workflow ?? 'review';
  if (!WORKFLOWS.has(workflow)) throw new Error('알 수 없는 작업 방식입니다.');
  const roleKeys = workflow === 'review' ? ['head', 'builder', 'reviewer'] : ['head', 'workerA', 'workerB'];
  const defaults = { head: 'codex', builder: 'codex', reviewer: 'claude', workerA: 'claude', workerB: 'antigravity' };
  const roles = Object.fromEntries(roleKeys.map(key => [key, body.roles?.[key] ?? defaults[key]]));
  if (Object.values(roles).some(value => !PROVIDERS.has(value))) throw new Error('AI 역할 배정이 올바르지 않습니다.');
  const models = Object.fromEntries(roleKeys.map(key => [key, String(body.models?.[key] ?? '').trim()]));
  if (Object.values(models).some(value => value.length > 120 || (value && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)))) {
    throw new Error('모델 이름이 올바르지 않습니다.');
  }
  const rounds = Number(body.rounds ?? config.maxRounds);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > config.maxRounds) throw new Error(`왕복 횟수는 1~${config.maxRounds}회입니다.`);
  const mock = body.mock !== false;
  const externalTransfer = body.externalTransfer === true;
  if (!mock && !externalTransfer) throw new Error('실제 AI 호출 전 외부 전송 확인이 필요합니다.');
  const taskType = body.taskType ?? 'auto';
  if (!['auto', 'text', 'document', 'presentation'].includes(taskType)) throw new Error('작업 종류가 올바르지 않습니다.');
  const inputs = resolveInputs(config, body.selectedFiles ?? []);
  if (taskType === 'presentation' && inputs.some(x => !x.relative.toLowerCase().endsWith('.pptx'))) {
    throw new Error('PPT 작업에는 .pptx만 선택하세요.');
  }
  if (taskType === 'presentation' && inputs.length > 1) throw new Error('PPT 작업은 한 파일씩 처리합니다.');
  if (taskType !== 'auto' && taskType !== 'presentation' && inputs.some(x => x.relative.toLowerCase().endsWith('.pptx'))) {
    throw new Error('PPT 파일은 PPT 작업에서만 선택하세요.');
  }
  if (inputs.some(x => x.relative.toLowerCase().endsWith('.pptx')) && inputs.length > 1) {
    throw new Error('PPT 파일은 한 번에 하나만 선택하세요.');
  }
  return { goal, workflow, roles, models, rounds, mock, externalTransfer, taskType,
    workspaceRoot: config.sourceRoot, inputs };
}

export function validateOutputFiles(files) {
  if (!Array.isArray(files) || files.length > 12) throw new Error('출력 파일은 최대 12개입니다.');
  let bytes = 0;
  const seen = new Set();
  return files.map(file => {
    const relative = safeRelative(file?.path);
    if (seen.has(relative.toLowerCase())) throw new Error('출력 파일 경로가 중복되었습니다.');
    seen.add(relative.toLowerCase());
    if (['review_report.md', '_manifest.json'].includes(relative.toLowerCase())) {
      throw new Error('작업 기록용 파일 이름은 결과 파일에 사용할 수 없습니다.');
    }
    if (!OUTPUT_EXTENSIONS.has(path.extname(relative).toLowerCase())) throw new Error(`출력 형식이 허용되지 않습니다: ${relative}`);
    if (typeof file.content !== 'string') throw new Error('출력 파일 내용은 텍스트여야 합니다.');
    bytes += Buffer.byteLength(file.content, 'utf8');
    if (bytes > 1_000_000) throw new Error('출력 파일 전체가 1MB를 초과했습니다.');
    return { path: relative, content: file.content };
  });
}
