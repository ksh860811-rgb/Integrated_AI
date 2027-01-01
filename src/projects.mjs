import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isReadOnlyWorkspace, validateWorkspaceRoot } from './safety.mjs';

export class ProjectStore {
  constructor(runsRoot) {
    this.root = path.join(runsRoot, '_projects');
    fs.mkdirSync(this.root, { recursive: true });
  }

  file(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('프로젝트 ID가 올바르지 않습니다.');
    return path.join(this.root, `${id}.json`);
  }

  read(id) {
    return JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
  }

  write(project) {
    project.updatedAt = new Date().toISOString();
    const file = this.file(project.id);
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(project, null, 2), 'utf8');
    fs.renameSync(temp, file);
  }

  // Raw, uncapped read of every project file regardless of archived status.
  // Internal helper for list()/findByRoot(), which need to see archived
  // projects too (to revive them on re-registration) even though list()
  // hides them from the normal active-project view by default.
  _readAll() {
    return fs.readdirSync(this.root, { withFileTypes: true })
      .filter(entry => entry.isFile() && /^[a-f0-9-]{36}\.json$/.test(entry.name))
      .map(entry => { try { return this.read(entry.name.slice(0, -5)); } catch { return null; } })
      .filter(Boolean)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  // includeArchived=false (the default) hides deleted/archived projects from
  // the normal active list; pass true to show the archive for browsing.
  list(includeArchived = false) {
    return this._readAll().filter(project => includeArchived || !project.archivedAt);
  }

  // Must see archived projects too, so registering the same folder again
  // revives its existing project (and therefore its chat history) instead
  // of creating an unrelated duplicate with a new id.
  findByRoot(root) {
    const target = path.resolve(root).toLowerCase();
    return this._readAll().find(project => path.resolve(project.root).toLowerCase() === target) ?? null;
  }

  // Clears a prior archive so chats tied to this project id become visible
  // in the default list again, e.g. its folder was registered again or a
  // legacy/continue flow just created a new chat under it.
  _revive(project) {
    if (!project.archivedAt) return project;
    delete project.archivedAt;
    this.write(project);
    return project;
  }

  // Reapplies read-only policy to an already-registered project. Policy can
  // only grow stricter over time (a root moved under readOnlyRoots), never
  // looser, so a persisted readOnly=false must not block the project from
  // becoming protected once config changes; it must never flip a protected
  // project back to writable here.
  _refreshReadOnly(config, project) {
    const policyReadOnly = isReadOnlyWorkspace(config, project.root);
    if (policyReadOnly && !project.readOnly) {
      project.readOnly = true;
      this.write(project);
    }
    return project;
  }

  // Registers a folder as a project once; a later call with the same resolved
  // root returns the existing project instead of creating a duplicate.
  register(config, rootValue, name) {
    const root = validateWorkspaceRoot(config, rootValue);
    const existing = this.findByRoot(root);
    if (existing) return this._refreshReadOnly(config, this._revive(existing));
    const readOnly = isReadOnlyWorkspace(config, root);
    const now = new Date().toISOString();
    const project = { id: crypto.randomUUID(), name: String(name || path.basename(root) || root).trim().slice(0, 120) || root,
      root, readOnly, createdAt: now, updatedAt: now };
    this.write(project);
    return project;
  }

  // Used for migrating pre-phase-2 chats and for the legacy /api/chats
  // endpoint, both of which only carry a workspace root, not a project id.
  ensureForRoot(config, rootValue, readOnlyHint) {
    const root = validateWorkspaceRoot(config, rootValue);
    const existing = this.findByRoot(root);
    if (existing) return this._refreshReadOnly(config, this._revive(existing));
    const readOnly = isReadOnlyWorkspace(config, root) || Boolean(readOnlyHint);
    const now = new Date().toISOString();
    const project = { id: crypto.randomUUID(), name: path.basename(root) || root,
      root, readOnly, createdAt: now, updatedAt: now };
    this.write(project);
    return project;
  }

  // Renames a project by id; the folder path and every attached chat are
  // untouched, since chats reference the project only by id.
  rename(id, name) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) throw new Error('프로젝트 이름을 입력하세요.');
    if (trimmed.length > 120) throw new Error('프로젝트 이름은 120자 이하여야 합니다.');
    const project = this.read(id);
    project.name = trimmed;
    this.write(project);
    return project;
  }

  // Deregisters only this project's metadata record. The workspace folder,
  // its chats, runs, outputs and attachments are never touched: archivedAt
  // just hides the project from list() until the same folder is registered
  // again (register() revives it, restoring its chats) or it is browsed via
  // list(true).
  archive(id) {
    const project = this.read(id);
    if (project.archivedAt) return project;
    project.archivedAt = new Date().toISOString();
    this.write(project);
    return project;
  }
}
