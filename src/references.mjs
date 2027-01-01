import fs from 'node:fs';
import path from 'node:path';
import { INPUT_EXTENSIONS, METADATA_ONLY_EXTENSIONS, inside } from './safety.mjs';

// Read-only reference materials add two extractable-text formats (PDF, via pdfjs-dist) and
// one metadata-only spreadsheet format (XLSX headers) on top of the existing editable-input
// formats. Editable/staged input selection (src/safety.mjs INPUT_EXTENSIONS, resolveInputs)
// is a completely separate, unchanged mechanism: references are never staged for editing.
export const REFERENCE_DOCUMENT_EXTENSIONS = new Set([...INPUT_EXTENSIONS, '.pdf']);
export const REFERENCE_SPREADSHEET_EXTENSIONS = new Set(['.xlsx']);
export const ALL_REFERENCE_EXTENSIONS = new Set([
  ...REFERENCE_DOCUMENT_EXTENSIONS, ...REFERENCE_SPREADSHEET_EXTENSIONS, ...METADATA_ONLY_EXTENSIONS
]);

const BLOCKED_DIR_SEGMENTS = new Set(['.git', '.env', 'node_modules', '.codex', '.claude', '.aws', '.ssh']);
// Windows system/profile folders a careless or malicious goal must never turn into a
// read-only reference root, even if the user (or a compromised prompt) names one explicitly.
const SYSTEM_DIR_SEGMENTS = new Set(['windows', 'program files', 'program files (x86)', 'programdata',
  '$recycle.bin', 'system volume information', 'appdata', 'windows.old', 'perflogs', 'msocache']);

function referenceKind(ext) {
  if (METADATA_ONLY_EXTENSIONS.has(ext)) return 'metadata-only';
  if (REFERENCE_SPREADSHEET_EXTENSIONS.has(ext)) return 'spreadsheet';
  return 'document';
}

// A stable, re-derivable identifier for one inventory item, used both as the value HEAD
// must echo back to select it and as the dedup/lookup key, so no free-form path string from
// a model response is ever trusted as a filesystem path.
export function referenceKey(item) {
  return item.explicit ? `explicit::${item.full}` : `root${item.rootIndex}::${item.relative}`;
}

export function wantsBackupExcluded(goal) {
  const text = String(goal ?? '');
  return /(백업|backup)[^,.\n]{0,6}(은|는|을|를)?\s*(제외|빼고|빼줘|제거|exclude)/i.test(text) ||
    /exclude[^\n]{0,20}backup/i.test(text);
}

// Finds absolute Windows path candidates the user actually typed in free-form goal text:
// quoted spans (allowing inner spaces) plus unquoted non-whitespace runs. UNC paths
// (\\server\share) and relative paths never match, since a drive letter is required.
export function extractExplicitPathCandidates(goal, maxCandidates = 40) {
  const text = String(goal ?? '');
  const candidates = [];
  const seen = new Set();
  const add = value => {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed) || candidates.length >= maxCandidates) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };
  const quotedPatterns = [/"([A-Za-z]:\\[^"\r\n]+)"/g, /'([A-Za-z]:\\[^'\r\n]+)'/g, /“([A-Za-z]:\\[^”\r\n]+)”/g];
  for (const re of quotedPatterns) {
    for (const match of text.matchAll(re)) add(match[1]);
  }
  for (const match of text.matchAll(/[A-Za-z]:\\[^\s"'“”‘’]+/g)) add(match[0]);
  return candidates;
}

// Windows paths may legally contain Korean characters, so a glued-on particle (e.g.
// "...\study1에서" or "...\study1와") cannot be told apart from part of the name by
// character class alone.
// The exact candidate (after trimming trailing punctuation) must exist on disk; the only
// other thing ever tried is stripping one of a small, known set of attached particles from
// the very end of the string, never crossing a path separator and never falling back to any
// ancestor directory. A genuinely missing path must always be reported as missing, never
// silently widened to a parent that happens to exist.
const ATTACHED_PARTICLES = ['에서', '와', '과', '의', '를', '을', '은', '는'];

function tryResolve(attempt) {
  try {
    const resolved = path.resolve(attempt);
    const stat = fs.lstatSync(resolved);
    return { resolved, stat };
  } catch {
    return null;
  }
}

function resolveCandidatePath(raw) {
  const stripped = raw.replace(/[)\]}>,.;:!?"'”’]+$/u, '');
  const direct = tryResolve(stripped);
  if (direct) return direct;
  for (const particle of ATTACHED_PARTICLES) {
    if (!stripped.endsWith(particle)) continue;
    const trimmed = stripped.slice(0, -particle.length);
    if (trimmed.length < 3 || /[\\/]$/.test(trimmed)) continue; // don't cross a path separator
    const found = tryResolve(trimmed);
    if (found) return found;
  }
  return null;
}

function isSystemPath(resolved) {
  return resolved.split(path.sep).some(segment => SYSTEM_DIR_SEGMENTS.has(segment.toLowerCase()));
}

function isResultPath(config, resolved) {
  const runsRoot = config.runsRoot ? path.resolve(config.runsRoot) : null;
  if (!runsRoot) return false;
  return resolved.toLowerCase() === runsRoot.toLowerCase() || inside(runsRoot, resolved);
}

function classifyCandidate(config, resolved, stat) {
  if (stat.isSymbolicLink()) return { status: 'rejected', reason: '심볼릭 링크는 참고 경로로 사용할 수 없습니다.' };
  if (isResultPath(config, resolved)) return { status: 'rejected', reason: '프로그램 결과 폴더는 참고 경로로 사용할 수 없습니다.' };
  if (isSystemPath(resolved)) return { status: 'rejected', reason: '시스템/프로필 폴더는 참고 경로로 사용할 수 없습니다.' };
  if (stat.isDirectory()) {
    if (resolved === path.parse(resolved).root) return { status: 'rejected', reason: '드라이브 전체는 참고 폴더로 사용할 수 없습니다.' };
    return { status: 'ok', kind: 'directory' };
  }
  if (stat.isFile()) return { status: 'ok', kind: 'file' };
  return { status: 'rejected', reason: '일반 파일이나 폴더만 참고 경로로 사용할 수 있습니다.' };
}

// Resolves every explicit absolute path the user typed into the goal, plus the project root
// itself, into a bounded set of read-only reference roots (directories to scan) and
// explicitly named files (added to the inventory directly). Missing and rejected candidates
// are returned separately so the caller can surface them in run events, never silently.
export function resolveReferenceRoots(config, goal, projectRoot, options = {}) {
  const maxRoots = options.maxRoots ?? 20;
  const explicitCap = Math.max(0, maxRoots - 1); // the project root always occupies one slot
  const rawCandidates = extractExplicitPathCandidates(goal, Math.max(maxRoots * 5, 30));
  const acceptedRoots = [];
  const explicitFiles = [];
  const rejected = [];
  const missing = [];
  const projectResolved = path.resolve(projectRoot);

  for (const raw of rawCandidates) {
    const found = resolveCandidatePath(raw);
    if (!found) { missing.push({ raw }); continue; }
    if (found.resolved.toLowerCase() === projectResolved.toLowerCase()) continue; // already included below
    const verdict = classifyCandidate(config, found.resolved, found.stat);
    if (verdict.status !== 'ok') { rejected.push({ raw, resolved: found.resolved, reason: verdict.reason }); continue; }
    const resolvedKey = found.resolved.toLowerCase();
    // The same real path typed twice (possibly via two different raw spellings, e.g. one
    // with a glued particle) is not a new root: skip it silently without charging the cap,
    // so a harmless duplicate never displaces a genuinely distinct root.
    if (verdict.kind === 'file') {
      if (explicitFiles.some(item => item.full.toLowerCase() === resolvedKey)) continue;
      if (acceptedRoots.length + explicitFiles.length >= explicitCap) {
        rejected.push({ raw, reason: '참고 경로 개수 제한을 초과했습니다.' });
        continue;
      }
      explicitFiles.push({ raw, full: found.resolved });
    } else {
      if (acceptedRoots.some(item => item.root.toLowerCase() === resolvedKey)) continue;
      if (acceptedRoots.length + explicitFiles.length >= explicitCap) {
        rejected.push({ raw, reason: '참고 경로 개수 제한을 초과했습니다.' });
        continue;
      }
      acceptedRoots.push({ raw, root: found.resolved });
    }
  }

  const roots = [{ source: 'project', root: projectResolved, label: '프로젝트 폴더' },
    ...acceptedRoots.map((item, index) => ({ source: 'explicit', root: item.root, raw: item.raw, label: `참고 폴더 ${index + 1}` }))];
  return { roots, explicitFiles, rejected, missing };
}

// Bounded, read-only, multi-root inventory: filenames/sizes/types only, never content.
// Depth and total visited-entry count are capped so a huge external folder tree is never
// scanned without bound, but which files make the cut is decided by goal/filename relevance
// (scored while walking, same scoring rankReferenceCandidates uses later), not by first-seen
// order -- so a relevant file far past the first maxItemsPerRoot directory entries is never
// silently hidden behind thousands of irrelevant ones. Explicitly-typed file paths are always
// included regardless of any count cap. Backup folders are skipped when the user asked.
export function buildReferenceInventory(config, roots, explicitFiles = [], options = {}) {
  const maxDepth = options.maxDepth ?? 6;
  const maxItemsPerRoot = options.maxItemsPerRoot ?? 150;
  const maxItemsTotal = options.maxItemsTotal ?? 400;
  const maxVisitedPerRoot = options.maxVisitedPerRoot ?? 5000;
  const excludeBackup = Boolean(options.excludeBackup);
  const maxFileBytes = config.maxReferenceFileBytes ?? config.maxFileBytes ?? 20_000_000;
  const goalLower = String(options.goal ?? '').toLowerCase();
  const goalTokens = [...new Set((goalLower.match(/[0-9a-z가-힣]{2,}/gi) ?? []).map(token => token.toLowerCase()))];
  const items = [];
  const seenKeys = new Set();

  const pushItem = entry => {
    const key = entry.full.toLowerCase();
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    items.push(entry);
    return true;
  };

  const scoreBaseName = base => {
    let score = 0;
    if (base.length >= 2 && goalLower.includes(base)) score += 50;
    for (const token of goalTokens) if (base.includes(token)) score += 2;
    return score;
  };

  // Explicit, user-typed paths are part of the inventory unconditionally: they must never be
  // crowded out by an unrelated root's scan results competing for the total-items budget.
  for (const file of explicitFiles) {
    const ext = path.extname(file.full).toLowerCase();
    if (!ALL_REFERENCE_EXTENSIONS.has(ext)) continue;
    let stat;
    try { stat = fs.statSync(file.full); } catch { continue; }
    if (stat.size > maxFileBytes) continue;
    pushItem({ rootIndex: -1, rootLabel: '명시 경로', relative: path.basename(file.full), full: file.full,
      ext, bytes: stat.size, kind: referenceKind(ext), explicit: true });
  }

  roots.forEach((rootInfo, rootIndex) => {
    if (items.length >= maxItemsTotal) return;
    let visited = 0;
    const candidates = [];
    const walk = (dir, depth) => {
      if (depth > maxDepth || visited >= maxVisitedPerRoot) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (visited >= maxVisitedPerRoot) break;
        visited++;
        const lowerName = entry.name.toLowerCase();
        if (BLOCKED_DIR_SEGMENTS.has(lowerName) || SYSTEM_DIR_SEGMENTS.has(lowerName)) continue;
        if (excludeBackup && /백업|back[\s_-]?up/i.test(entry.name)) continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (isResultPath(config, full)) continue;
        if (entry.isDirectory()) { walk(full, depth + 1); continue; }
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!ALL_REFERENCE_EXTENSIONS.has(ext)) continue;
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        if (stat.size > maxFileBytes) continue;
        const relative = path.relative(rootInfo.root, full).replaceAll('\\', '/');
        const base = relative.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
        candidates.push({ score: scoreBaseName(base), entry: { rootIndex, rootLabel: rootInfo.label, relative,
          full, ext, bytes: stat.size, kind: referenceKind(ext), explicit: false } });
      }
    };
    walk(rootInfo.root, 0);
    candidates.sort((a, b) => b.score - a.score || a.entry.relative.localeCompare(b.entry.relative, 'ko'));
    let countInRoot = 0;
    for (const { entry } of candidates) {
      if (items.length >= maxItemsTotal || countInRoot >= maxItemsPerRoot) break;
      if (pushItem(entry)) countInRoot++;
    }
  });

  return items.sort((a, b) => Number(b.explicit) - Number(a.explicit) || a.relative.localeCompare(b.relative, 'ko'));
}

// Ranks candidates without sending the full (possibly hundreds-of-entries) inventory to a
// model: filenames the goal explicitly names (or explicitly-typed file paths) rank highest,
// then goal-keyword overlap, then a stable alphabetical tie-break.
export function rankReferenceCandidates(goal, inventory, maxCandidates = 60) {
  const goalLower = String(goal ?? '').toLowerCase();
  const tokens = [...new Set((goalLower.match(/[0-9a-z가-힣]{2,}/gi) ?? []).map(token => token.toLowerCase()))];
  const scored = inventory.map(item => {
    const base = item.relative.split('/').pop().replace(/\.[^.]+$/, '').toLowerCase();
    let score = 0;
    if (item.explicit) score += 100;
    if (base.length >= 2 && goalLower.includes(base)) score += 50;
    for (const token of tokens) if (base.includes(token)) score += 2;
    return { item, score };
  });
  scored.sort((a, b) => b.score - a.score || a.item.relative.localeCompare(b.item.relative, 'ko'));
  return scored.slice(0, maxCandidates).map(entry => entry.item);
}

// Validates HEAD's reference-selection answer against the exact ranked candidate list shown
// to it: every key must be one actually offered, within the configured count, no duplicates.
// Unlike editable-input selection, multiple PPTX references are allowed together, since these
// are read-only context for a new document/plan, never an edit target.
export function validateReferenceSelection(selected, candidates, maxSelected) {
  if (!Array.isArray(selected)) throw new Error('HEAD 참고 자료 선택 응답 형식이 올바르지 않습니다.');
  if (selected.length > maxSelected) throw new Error(`참고 자료는 최대 ${maxSelected}개입니다.`);
  const byKey = new Map(candidates.map(item => [referenceKey(item), item]));
  const seen = new Set();
  return selected.map(value => {
    const key = String(value);
    if (!byKey.has(key)) throw new Error('목록에 없는 참고 자료를 선택했습니다.');
    if (seen.has(key)) throw new Error('중복된 참고 자료입니다.');
    seen.add(key);
    return byKey.get(key);
  });
}
