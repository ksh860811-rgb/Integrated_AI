import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatStore } from '../src/chats.mjs';
import { ProjectStore } from '../src/projects.mjs';
import { RunStore } from '../src/store.mjs';
import { applyWorkspaceOutput } from '../src/workspace-output.mjs';
import { isReadOnlyWorkspace, validateRequest, validateWorkspaceRoot } from '../src/safety.mjs';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-workspace-'));
  const workspace = path.join(root, 'workspace');
  const protectedRoot = path.join(root, 'protected');
  const runsRoot = path.join(root, 'runs');
  fs.mkdirSync(workspace); fs.mkdirSync(protectedRoot); fs.mkdirSync(runsRoot);
  return { root, workspace, protectedRoot, runsRoot,
    config: { sourceRoot: protectedRoot, readOnlyRoots: [protectedRoot], runsRoot,
      maxSelectedFiles: 3, maxFileBytes: 10000, maxRounds: 5 } };
}

test('chats keep separate folders and prior completed turns', () => {
  const { config, workspace } = setup();
  const runs = new RunStore(config.runsRoot);
  const chats = new ChatStore(config.runsRoot, runs);
  const projects = new ProjectStore(config.runsRoot);
  const folder = validateWorkspaceRoot(config, workspace);
  const project = projects.register(config, folder);
  const chat = chats.create(project.id, folder);
  const request = validateRequest({ ...config, sourceRoot: folder }, {
    goal: '익명 예제 분석', workflow: 'split', mock: true,
    roles: { head: 'codex', workerA: 'claude', workerB: 'antigravity' } });
  assert.deepEqual(Object.keys(request.roles), ['head', 'workerA', 'workerB']);
  const run = runs.create(request);
  chats.addTurn(chat.id, run.id, request.goal);
  runs.update(run.id, { status: 'completed', result: { summary: '완료' } });
  assert.equal(chats.history(chat.id)[0].summary, '완료');
  assert.equal(chats.view(chat.id).workspaceRoot, folder);
});

test('reviewed output updates an editable workspace with a backup, while protected sources stay intact', () => {
  const { config, workspace, protectedRoot, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'test-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'result.md'), 'old');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'new');
  fs.writeFileSync(path.join(protectedRoot, 'result.md'), 'protected');
  const result = applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace }, runDirectory, ['result.md']);
  assert.deepEqual(result.applied, ['result.md']);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(runDirectory, 'backup', 'result.md'), 'utf8'), 'old');
  assert.deepEqual(applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace }, runDirectory, ['result.md']), result);
  const skipped = applyWorkspaceOutput(config, { mock: false, workspaceRoot: protectedRoot }, runDirectory, ['result.md']);
  assert.equal(skipped.readOnly, true);
  assert.equal(isReadOnlyWorkspace(config, protectedRoot.toUpperCase()), true);
  assert.equal(fs.readFileSync(path.join(protectedRoot, 'result.md'), 'utf8'), 'protected');
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: path.dirname(protectedRoot) },
    runDirectory, [path.join('protected', 'result.md')]));
});
