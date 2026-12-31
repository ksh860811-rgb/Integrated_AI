import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProjectStore } from '../src/projects.mjs';
import { ChatStore } from '../src/chats.mjs';
import { RunStore } from '../src/store.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-projects-'));
  const projectA = path.join(root, 'project-a');
  const projectB = path.join(root, 'project-b');
  const protectedRoot = path.join(root, 'protected');
  const runsRoot = path.join(root, 'runs');
  fs.mkdirSync(projectA); fs.mkdirSync(projectB); fs.mkdirSync(protectedRoot); fs.mkdirSync(runsRoot);
  const config = { sourceRoot: protectedRoot, readOnlyRoots: [protectedRoot], runsRoot,
    maxSelectedFiles: 3, maxFileBytes: 10000, maxRounds: 5 };
  return { root, projectA, projectB, protectedRoot, runsRoot, config };
}

test('registering a project twice returns the same stable id and survives a restart', () => {
  const { config, projectA } = setup();
  const projects = new ProjectStore(config.runsRoot);
  const first = projects.register(config, projectA, 'Project A');
  const again = projects.register(config, projectA, 'different name ignored');
  assert.equal(again.id, first.id);
  assert.equal(projects.list().length, 1);

  const reopened = new ProjectStore(config.runsRoot);
  const reloaded = reopened.list().find(p => p.id === first.id);
  assert.ok(reloaded);
  assert.equal(reloaded.root, first.root);
  assert.equal(reloaded.name, 'Project A');
});

test('two registered projects remain independently listed after restart', () => {
  const { config, projectA, projectB } = setup();
  const projects = new ProjectStore(config.runsRoot);
  const a = projects.register(config, projectA, 'Project A');
  const b = projects.register(config, projectB, 'Project B');
  assert.notEqual(a.id, b.id);

  const reopened = new ProjectStore(config.runsRoot);
  const ids = reopened.list().map(p => p.id).sort();
  assert.deepEqual(ids, [a.id, b.id].sort());
});

test('protected read-only roots are registered as read-only projects', () => {
  const { config, protectedRoot } = setup();
  const projects = new ProjectStore(config.runsRoot);
  const project = projects.register(config, protectedRoot, '보호 폴더');
  assert.equal(project.readOnly, true);
});

test('registering the runs folder or a non-directory is rejected', () => {
  const { config, runsRoot } = setup();
  const projects = new ProjectStore(config.runsRoot);
  assert.throws(() => projects.register(config, runsRoot, 'bad'));
  assert.throws(() => projects.register(config, path.join(runsRoot, 'missing'), 'bad'));
});

test('listAll surfaces chats beyond the 100-item display cap used by list()', () => {
  const { config, projectA } = setup();
  const runs = new RunStore(config.runsRoot);
  const chats = new ChatStore(config.runsRoot, runs);
  const projects = new ProjectStore(config.runsRoot);
  const project = projects.register(config, projectA, 'Project A');
  const ids = [];
  for (let i = 0; i < 105; i++) ids.push(chats.create(project.id, project.root, project.readOnly).id);

  assert.equal(chats.list().length, 100);
  const all = chats.listAll();
  assert.equal(all.length, 105);
  assert.ok(ids.every(id => all.some(chat => chat.id === id)));
});

test('a stricter read-only policy refreshes an already-registered project on lookup', () => {
  const { config, projectA } = setup();
  const projects = new ProjectStore(config.runsRoot);
  const writable = projects.register(config, projectA, 'Project A');
  assert.equal(writable.readOnly, false);

  const strictConfig = { ...config, readOnlyRoots: [...config.readOnlyRoots, projectA] };
  const refreshed = projects.register(strictConfig, projectA, 'Project A');
  assert.equal(refreshed.id, writable.id);
  assert.equal(refreshed.readOnly, true);

  const reopened = new ProjectStore(config.runsRoot);
  const reloaded = reopened.list().find(p => p.id === writable.id);
  assert.equal(reloaded.readOnly, true, 'the stricter status must be persisted, not just returned in-memory');
});

test('ensureForRoot ORs a prior read-only hint with current policy instead of letting a stale false win', () => {
  const { root, config, projectA } = setup();
  const projects = new ProjectStore(config.runsRoot);
  const project = projects.ensureForRoot(config, projectA, false);
  assert.equal(project.readOnly, false);

  const other = path.join(root, 'project-other');
  fs.mkdirSync(other);
  const createdReadOnly = projects.ensureForRoot(config, other, true);
  assert.equal(createdReadOnly.readOnly, true, 'a true hint must not be overridden by a looser policy');
});

test('pre-phase-2 chats without a projectId are migrated and grouped by folder', () => {
  const { config, projectA } = setup();
  const runs = new RunStore(config.runsRoot);
  const chats = new ChatStore(config.runsRoot, runs);
  const projects = new ProjectStore(config.runsRoot);

  // Simulate a chat created before projects existed: write the file directly
  // without a projectId field.
  const legacy = { id: '11111111-1111-1111-1111-111111111111', workspaceRoot: projectA,
    readOnly: false, title: '기존 채팅', createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z', turns: [] };
  fs.writeFileSync(path.join(chats.root, `${legacy.id}.json`), JSON.stringify(legacy, null, 2), 'utf8');

  chats.migrate(projects, config);

  const migrated = chats.read(legacy.id);
  assert.ok(migrated.projectId);
  assert.equal(migrated.updatedAt, legacy.updatedAt);
  const project = projects.list().find(p => p.id === migrated.projectId);
  assert.equal(project.root.toLowerCase(), path.resolve(projectA).toLowerCase());

  // Running migration again must not create a duplicate project for the same folder.
  chats.migrate(projects, config);
  assert.equal(projects.list().filter(p => p.root.toLowerCase() === path.resolve(projectA).toLowerCase()).length, 1);
});
