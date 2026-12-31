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

// Builds a staged-input snapshot the way RunStore would: a copy of the file's bytes at the
// moment it was selected, tagged with its workspace origin and original relative path.
function stageSnapshot(runDirectory, relative, content) {
  const dir = path.join(runDirectory, 'input');
  fs.mkdirSync(dir, { recursive: true });
  const staged = path.join(dir, path.basename(relative));
  fs.writeFileSync(staged, content);
  return { originalRelative: relative, staged, bytes: Buffer.byteLength(content), origin: 'workspace' };
}

test('reviewed output updates an editable workspace with a backup, while protected sources stay intact', () => {
  const { config, workspace, protectedRoot, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'test-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'result.md'), 'old');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'new');
  fs.writeFileSync(path.join(protectedRoot, 'result.md'), 'protected');
  const inputs = [stageSnapshot(runDirectory, 'result.md', 'old')];
  const result = applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs }, runDirectory, ['result.md']);
  assert.deepEqual(result.applied, ['result.md']);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(runDirectory, 'backup', 'result.md'), 'utf8'), 'old');
  assert.deepEqual(applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs }, runDirectory, ['result.md']), result);
  const skipped = applyWorkspaceOutput(config, { mock: false, workspaceRoot: protectedRoot, inputs }, runDirectory, ['result.md']);
  assert.equal(skipped.readOnly, true);
  assert.equal(isReadOnlyWorkspace(config, protectedRoot.toUpperCase()), true);
  assert.equal(fs.readFileSync(path.join(protectedRoot, 'result.md'), 'utf8'), 'protected');
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: path.dirname(protectedRoot), inputs },
    runDirectory, [path.join('protected', 'result.md')]));
});

test('a workspace file edited after selection is not overwritten, and no backup or write occurs', () => {
  const { config, workspace, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'stale-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  const inputs = [stageSnapshot(runDirectory, 'result.md', 'old')];
  fs.writeFileSync(path.join(workspace, 'result.md'), 'edited by user after selection');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'new');
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs },
    runDirectory, ['result.md']), /변경되어/);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'edited by user after selection');
  assert.equal(fs.existsSync(path.join(runDirectory, 'backup', 'result.md')), false);
});

test('an existing workspace file that was never selected as an input is rejected, not overwritten', () => {
  const { config, workspace, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'unselected-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'result.md'), 'untouched by this run');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'new');
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs: [] },
    runDirectory, ['result.md']), /선택하지 않은/);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'untouched by this run');
  assert.equal(fs.existsSync(path.join(runDirectory, 'backup', 'result.md')), false);
});

test('an attached document that happens to share a workspace filename cannot authorize overwriting it', () => {
  const { config, workspace, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'attachment-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'result.md'), 'real workspace file');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'new');
  const attachmentStaged = stageSnapshot(runDirectory, 'result.md', 'real workspace file');
  attachmentStaged.origin = 'attachment';
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs: [attachmentStaged] },
    runDirectory, ['result.md']), /선택하지 않은/);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'real workspace file');
  assert.equal(fs.existsSync(path.join(runDirectory, 'backup', 'result.md')), false);
});

test('a queued run whose staged snapshot goes stale while waiting fails to apply instead of overwriting', () => {
  const { config, workspace, runsRoot } = setup();
  const runDirectory = path.join(runsRoot, 'queued-run');
  fs.mkdirSync(path.join(runDirectory, 'output'), { recursive: true });
  // Selection happens while the run is queued: the snapshot captures the file as it was then.
  const inputs = [stageSnapshot(runDirectory, 'result.md', 'value at selection time')];
  fs.writeFileSync(path.join(workspace, 'result.md'), 'value at selection time');
  // The workspace file changes while the run waits in the queue, before the AI output is ready.
  fs.writeFileSync(path.join(workspace, 'result.md'), 'value changed while queued');
  fs.writeFileSync(path.join(runDirectory, 'output', 'result.md'), 'ai output based on stale snapshot');
  assert.throws(() => applyWorkspaceOutput(config, { mock: false, workspaceRoot: workspace, inputs },
    runDirectory, ['result.md']), /변경되어/);
  assert.equal(fs.readFileSync(path.join(workspace, 'result.md'), 'utf8'), 'value changed while queued');
});
