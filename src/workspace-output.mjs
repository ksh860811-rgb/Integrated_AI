import fs from 'node:fs';
import path from 'node:path';
import { inside, isReadOnlyWorkspace, safeRelative } from './safety.mjs';

function validateDestination(config, root, relative) {
  const safe = safeRelative(relative);
  const target = path.resolve(root, safe);
  if (!inside(root, target) || isReadOnlyWorkspace(config, target)) {
    throw new Error('보호된 폴더 또는 작업 폴더 밖에는 결과를 저장할 수 없습니다.');
  }
  let parent = root;
  for (const segment of safe.split(path.sep).slice(0, -1)) {
    parent = path.join(parent, segment);
    if (fs.existsSync(parent)) {
      if (fs.lstatSync(parent).isSymbolicLink() || !inside(root, fs.realpathSync(parent))) {
        throw new Error('연결 폴더를 통한 결과 저장은 허용되지 않습니다.');
      }
    }
  }
  if (fs.existsSync(target) && (!fs.lstatSync(target).isFile() || fs.lstatSync(target).isSymbolicLink())) {
    throw new Error('일반 파일만 교체할 수 있습니다.');
  }
  return { relative: safe, target };
}

export function applyWorkspaceOutput(config, request, runDirectory, paths) {
  if (request.mock || isReadOnlyWorkspace(config, request.workspaceRoot)) {
    return { applied: [], readOnly: true };
  }
  const root = fs.realpathSync(request.workspaceRoot);
  const marker = path.join(runDirectory, 'workspace_applied.json');
  if (fs.existsSync(marker)) {
    const saved = JSON.parse(fs.readFileSync(marker, 'utf8'));
    const requested = paths.map(item => safeRelative(item).replaceAll('\\', '/'));
    if (saved.workspaceRoot !== root || JSON.stringify(saved.applied) !== JSON.stringify(requested)) {
      throw new Error('이 실행은 다른 작업 폴더 또는 다른 결과 파일에 이미 반영되었습니다.');
    }
    return saved;
  }
  const outputRoot = path.join(runDirectory, 'output');
  const destinations = paths.map(relative => {
    const destination = validateDestination(config, root, relative);
    const source = path.resolve(outputRoot, destination.relative);
    if (!inside(outputRoot, source) || !fs.existsSync(source) || !fs.statSync(source).isFile()) {
      throw new Error('검토된 결과 파일을 찾을 수 없습니다.');
    }
    return { ...destination, source };
  });
  const backups = path.join(runDirectory, 'backup');
  const applied = [];
  try {
    for (const item of destinations) {
      const backup = path.join(backups, item.relative);
      const existed = fs.existsSync(item.target);
      if (existed) {
        fs.mkdirSync(path.dirname(backup), { recursive: true });
        if (!fs.existsSync(backup)) fs.copyFileSync(item.target, backup);
      }
      fs.mkdirSync(path.dirname(item.target), { recursive: true });
      applied.push({ ...item, backup: existed ? backup : null });
      fs.copyFileSync(item.source, item.target);
    }
  } catch (error) {
    for (const item of applied.reverse()) {
      if (item.backup) fs.copyFileSync(item.backup, item.target);
      else fs.rmSync(item.target, { force: true });
    }
    throw error;
  }
  const result = { workspaceRoot: root,
    applied: destinations.map(item => item.relative.replaceAll('\\', '/')), readOnly: false };
  fs.writeFileSync(marker, JSON.stringify(result, null, 2), { encoding: 'utf8', flag: 'wx' });
  return result;
}
