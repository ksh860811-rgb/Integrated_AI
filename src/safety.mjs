import fs from 'node:fs';
import path from 'node:path';

export const INPUT_EXTENSIONS = new Set(['.pptx', '.docx', '.md', '.txt', '.sas', '.r', '.py']);
export const OUTPUT_EXTENSIONS = new Set(['.md', '.txt', '.sas', '.r', '.py', '.js', '.mjs', '.json', '.csv', '.html', '.css']);
// Tabular raw-data formats that may contain subject-level rows: never read as content,
// by any extraction path (editable input or read-only reference), only reported as metadata.
export const METADATA_ONLY_EXTENSIONS = new Set(['.sas7bdat', '.xpt', '.csv']);
const BLOCKED_SEGMENTS = new Set(['.git', '.env', 'node_modules', '.codex', '.claude', '.aws']);
export const WORKFLOWS = new Set(['auto', 'solo', 'review', 'collaborate', 'split']);
export const PROVIDERS = new Set(['codex', 'claude', 'antigravity']);
// Per-CLI reasoning-effort levels. Codex's accepted set also depends on the selected
// model, which this program does not enumerate, so codex validation stays permissive
// at the token level and is not claimed to be a fully prevalidated model/effort pair.
export const PROVIDER_EFFORTS = {
  claude: new Set(['low', 'medium', 'high', 'xhigh', 'max']),
  antigravity: new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']),
  codex: new Set(['low', 'medium', 'high', 'xhigh', 'max'])
};
export const EFFORTS = new Set([...PROVIDER_EFFORTS.claude, ...PROVIDER_EFFORTS.antigravity, ...PROVIDER_EFFORTS.codex]);
export const ROLE_KEYS = ['head', 'builder', 'workerA', 'workerB', 'reviewer'];
export const ROLE_DEFAULTS = { head: 'codex', builder: 'codex', reviewer: 'claude', workerA: 'claude', workerB: 'antigravity' };
export const WORKFLOW_ROLE_KEYS = {
  solo: ['head'],
  review: ['head', 'builder', 'reviewer'],
  collaborate: ['head', 'workerA', 'workerB'],
  split: ['head', 'workerA', 'workerB']
};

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

// Bounded, read-only inventory of candidate workspace files for HEAD's
// automatic file-selection step: filenames and sizes only, never content.
// Reuses listSourceFiles' existing extension/hidden/symlink/depth rules and
// additionally drops anything the app's own runs folder would produce, in
// case a workspace root happens to contain it.
export function buildWorkspaceInventory(config, workspaceRoot, maxItems = 500) {
  const runsRoot = config.runsRoot ? path.resolve(config.runsRoot) : null;
  return listSourceFiles(workspaceRoot, maxItems)
    .filter(file => file.bytes <= config.maxFileBytes)
    .filter(file => !runsRoot || !inside(runsRoot, path.resolve(workspaceRoot, file.path)));
}

// Validates HEAD's (or the mock's) {selectedFiles} answer to the automatic
// file-selection step against the exact inventory shown to it: every path
// must be a verbatim inventory entry (no path the model invented), within
// the configured count limit, with no duplicates and at most one PPTX.

// A PPTX input must always stand alone: never alongside another PPTX, and
// never alongside any other document, regardless of whether each item came
// from a manual selection, an upload, or HEAD's automatic workspace pick.
export function enforceSolePresentation(items) {
  const pptxCount = items.filter(item => /\.pptx$/i.test(item.relative)).length;
  if (pptxCount > 1) throw new Error('PPT 파일은 한 번에 하나만 선택할 수 있습니다.');
  if (pptxCount === 1 && items.length > 1) throw new Error('PPT 파일은 다른 파일과 함께 선택할 수 없습니다.');
}

export function validateSelectedFileNames(selectedFiles, inventory, maxSelectedFiles) {
  if (!Array.isArray(selectedFiles)) throw new Error('HEAD 파일 선택 응답 형식이 올바르지 않습니다.');
  if (selectedFiles.length > maxSelectedFiles) throw new Error(`선택 파일은 최대 ${maxSelectedFiles}개입니다.`);
  const known = new Set(inventory.map(item => item.path));
  const seen = new Set();
  const files = selectedFiles.map(value => {
    const relative = String(value);
    if (!known.has(relative)) throw new Error('목록에 없는 파일을 선택했습니다.');
    const key = relative.toLowerCase();
    if (seen.has(key)) throw new Error('중복된 파일입니다.');
    seen.add(key);
    return relative;
  });
  if (files.some(file => /\.pptx$/i.test(file)) && files.length > 1) throw new Error('PPT 파일은 한 번에 하나만 선택할 수 있습니다.');
  return files;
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
    // origin marks this as a true workspace file (as opposed to an uploaded attachment),
    // which applyWorkspaceOutput later relies on to authorize overwriting an existing
    // workspace file: only a path the user actually selected from the workspace itself
    // can ever replace a workspace file that already exists at apply time.
    return { relative: relative.replaceAll('\\', '/'), full, bytes: stat.size, origin: 'workspace' };
  });
}

export function validateProviderToken(value, label = 'AI') {
  if (!PROVIDERS.has(value)) throw new Error(`${label} 이름이 올바르지 않습니다.`);
  return value;
}

export function validateModelToken(value, label = '모델') {
  const model = String(value ?? '').trim();
  if (model.length > 120 || (model && !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))) {
    throw new Error(`${label} 이름이 올바르지 않습니다.`);
  }
  return model;
}

export function validateEffortToken(value, label = '추론 노력') {
  const effort = String(value ?? '').trim();
  if (effort && !EFFORTS.has(effort)) throw new Error(`${label} 값이 올바르지 않습니다: ${effort}`);
  return effort;
}

// Must run once the role's provider is finally known (pin > suggestion > default),
// since the same effort token can be valid for one CLI and invalid for another.
export function validateEffortForProvider(effort, provider, label = '추론 노력') {
  if (!effort) return effort;
  const allowed = PROVIDER_EFFORTS[provider];
  if (!allowed || !allowed.has(effort)) {
    throw new Error(`${label}: ${provider}에서 지원하지 않는 추론 노력 값입니다: ${effort}`);
  }
  return effort;
}

export function checkProviderAvailability(config, provider, label) {
  if (!config.providers) return;
  const executable = config.providers[provider];
  if (!executable || !fs.existsSync(executable)) {
    throw new Error(`${label} 역할의 ${provider} CLI 경로를 확인하세요: config.json`);
  }
}

function readPin(body, key) {
  const pin = body.pins?.[key];
  const provider = pin?.provider ?? body.roles?.[key];
  const model = pin?.model ?? body.models?.[key];
  const effort = pin?.effort ?? body.efforts?.[key];
  if (provider === undefined && model === undefined && effort === undefined) return null;
  const result = {};
  if (provider !== undefined) result.provider = validateProviderToken(provider, `${key} 역할 AI`);
  if (model !== undefined) result.model = validateModelToken(model, `${key} 역할 모델`);
  if (effort !== undefined) result.effort = validateEffortToken(effort, `${key} 역할 추론 노력`);
  return result;
}

export function validateRequest(config, body, attachments = { documents: [], images: [] }) {
  if (!body || typeof body !== 'object') throw new Error('요청 형식이 올바르지 않습니다.');
  const goal = String(body.goal ?? '').trim();
  const maxGoalChars = config.maxGoalChars ?? 16000;
  if (goal.length < 5 || goal.length > maxGoalChars) throw new Error(`목표는 5~${maxGoalChars}자로 입력하세요.`);
  const workflow = body.workflow ?? 'auto';
  if (!WORKFLOWS.has(workflow)) throw new Error('알 수 없는 작업 방식입니다.');

  const pins = {};
  for (const key of ROLE_KEYS) {
    const pin = readPin(body, key);
    if (pin) pins[key] = pin;
  }
  if (pins.builder && (pins.workerA || pins.workerB)) {
    throw new Error('builder 역할과 참여자 A/B 역할은 서로 다른 작업 방식을 요구하므로 함께 지정할 수 없습니다.');
  }
  if (workflow !== 'auto') {
    const incompatible = {
      solo: ['builder', 'workerA', 'workerB', 'reviewer'],
      review: ['workerA', 'workerB'],
      collaborate: ['builder'],
      split: ['builder']
    }[workflow] ?? [];
    for (const key of incompatible) {
      if (pins[key]) throw new Error(`${workflow} 작업 방식에서는 ${key} 역할을 지정할 수 없습니다.`);
    }
  }

  const mock = body.mock !== false;
  if (!mock && (attachments.images ?? []).length && pins.head?.provider && pins.head.provider !== 'codex') {
    throw new Error('이미지가 첨부된 요청은 HEAD가 Codex일 때만 처리할 수 있습니다. Codex 이외의 CLI는 화면 이미지를 분석하지 못합니다.');
  }
  if (!mock) {
    for (const key of Object.keys(pins)) {
      if (pins[key].provider) checkProviderAvailability(config, pins[key].provider, key);
    }
  }

  let roles = {};
  let models = {};
  let efforts = {};
  if (workflow !== 'auto') {
    const roleKeys = WORKFLOW_ROLE_KEYS[workflow];
    roles = Object.fromEntries(roleKeys.map(key => [key, pins[key]?.provider ?? ROLE_DEFAULTS[key]]));
    models = Object.fromEntries(roleKeys.map(key => [key, pins[key]?.model ?? '']));
    efforts = Object.fromEntries(roleKeys.map(key => [key, pins[key]?.effort ?? '']));
    for (const key of roleKeys) {
      if (efforts[key]) validateEffortForProvider(efforts[key], roles[key], `${key} 역할 추론 노력`);
    }
  }

  const rounds = Number(body.rounds ?? config.defaultRounds ?? 3);
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > config.maxRounds) throw new Error(`왕복 횟수는 1~${config.maxRounds}회입니다.`);
  const externalTransfer = body.externalTransfer === true;
  if (!mock && !externalTransfer) throw new Error('실제 AI 호출 전 외부 전송 확인이 필요합니다.');
  const taskType = body.taskType ?? 'auto';
  if (!['auto', 'text', 'document', 'presentation'].includes(taskType)) throw new Error('작업 종류가 올바르지 않습니다.');
  // selectedFiles is optional: when the caller omits it entirely, HEAD picks
  // workspace files automatically at run time (see Engine#autoSelectFiles).
  // Callers (including existing tests) that pass selectedFiles explicitly,
  // even an empty array, keep the prior manual-selection behavior untouched.
  if (body.selectedFiles !== undefined && !Array.isArray(body.selectedFiles)) {
    throw new Error('선택 파일 형식이 올바르지 않습니다.');
  }
  const autoSelectFiles = body.selectedFiles === undefined;
  const selectedInputs = autoSelectFiles ? [] : resolveInputs(config, body.selectedFiles);
  const attachmentDocs = (attachments.documents ?? []).map(doc => (
    { relative: doc.name, full: doc.full, bytes: doc.bytes, origin: 'attachment' }));
  const inputs = [...selectedInputs, ...attachmentDocs];
  if (taskType === 'presentation' && inputs.some(x => !x.relative.toLowerCase().endsWith('.pptx'))) {
    throw new Error('PPT 작업에는 .pptx만 선택하세요.');
  }
  if (taskType === 'presentation' && inputs.length > 1) throw new Error('PPT 작업은 한 파일씩 처리합니다.');
  if (taskType !== 'auto' && taskType !== 'presentation' && inputs.some(x => x.relative.toLowerCase().endsWith('.pptx'))) {
    throw new Error('PPT 파일은 PPT 작업에서만 선택하세요.');
  }
  enforceSolePresentation(inputs);
  const images = (attachments.images ?? []).map(image => ({ originalName: image.name, full: image.full, bytes: image.bytes }));
  return { goal, workflow, roles, models, efforts, pins, rounds, mock, externalTransfer, taskType,
    workspaceRoot: config.sourceRoot, inputs, autoSelectFiles, images };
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
