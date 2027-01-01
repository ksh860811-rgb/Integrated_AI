import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listProviderModels } from '../src/models.mjs';

function tempExe(root, name) {
  const file = path.join(root, name);
  fs.writeFileSync(file, '');
  return file;
}

test('without a configured executable, the configured model list is returned as-is', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  await withFakeHome(home, async () => {
    const config = { modelOptions: { codex: ['gpt-5'] }, providers: {} };
    assert.deepEqual(await listProviderModels(config, 'codex'), ['gpt-5']);
  });
});

test('claude/codex never trigger CLI discovery unless modelDiscovery explicitly opts in', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-models-'));
  const codexExe = tempExe(root, 'codex.exe');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  await withFakeHome(home, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: { codex: codexExe } };
    // No modelDiscovery.codex entry, so this must return the configured list
    // immediately without ever spawning codex.exe (no fabricated model ids).
    assert.deepEqual(await listProviderModels(config, 'codex'), ['o1']);
  });
});

test('a configured modelDiscovery command that fails to spawn falls back to config.modelOptions', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-models-'));
  const missing = path.join(root, 'does-not-exist.exe');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  await withFakeHome(home, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: { codex: missing },
      modelDiscovery: { codex: ['list-models'] } };
    const models = await listProviderModels(config, 'codex');
    assert.deepEqual(models, ['o1']);
  });
});

test('antigravity model discovery defaults to the "models" subcommand and falls back cleanly when it fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-models-'));
  const missing = path.join(root, 'agy-missing.exe');
  const config = { modelOptions: { antigravity: ['gemini'] }, providers: { antigravity: missing } };
  const models = await listProviderModels(config, 'antigravity');
  assert.deepEqual(models, ['gemini']);
});

function withFakeHome(root, fn) {
  const savedUserProfile = process.env.USERPROFILE;
  const savedHome = process.env.HOME;
  process.env.USERPROFILE = root;
  process.env.HOME = root;
  return Promise.resolve().then(fn).finally(() => {
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  });
}

function writeCodexCache(home, data) {
  const dir = path.join(home, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'models_cache.json'), JSON.stringify(data), 'utf8');
}

test('codex model discovery merges valid slugs from the local ~/.codex/models_cache.json with config.modelOptions', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  writeCodexCache(home, { models: [{ slug: 'gpt-5-codex', display_name: 'GPT-5 Codex' }, { slug: 'o1-mini' }],
    fetched_at: '2027-01-01T00:00:00Z', etag: 'abc123' });
  await withFakeHome(home, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: {} };
    const models = await listProviderModels(config, 'codex');
    assert.deepEqual(models.sort(), ['gpt-5-codex', 'o1', 'o1-mini'].sort());
  });
});

test('codex model discovery strips non-slug cache metadata and rejects invalid entries', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  writeCodexCache(home, { models: [{ slug: 'ok-model' }, { slug: '../../etc/passwd' },
    { slug: '  not a slug  ' }, { notSlug: 'nope' }, 'plain-string', null],
    fetched_at: '2027-01-01T00:00:00Z', etag: 'abc123' });
  await withFakeHome(home, async () => {
    const config = { modelOptions: { codex: [] }, providers: {} };
    const models = await listProviderModels(config, 'codex');
    assert.deepEqual(models, ['ok-model']);
  });
});

test('codex model discovery tolerates a missing or malformed cache without failing', async () => {
  const missingHome = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  await withFakeHome(missingHome, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: {} };
    assert.deepEqual(await listProviderModels(config, 'codex'), ['o1']);
  });

  const malformedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  fs.mkdirSync(path.join(malformedHome, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(malformedHome, '.codex', 'models_cache.json'), '{ not valid json', 'utf8');
  await withFakeHome(malformedHome, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: {} };
    assert.deepEqual(await listProviderModels(config, 'codex'), ['o1']);
  });

  const wrongShapeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-codex-home-'));
  writeCodexCache(wrongShapeHome, { notModels: [] });
  await withFakeHome(wrongShapeHome, async () => {
    const config = { modelOptions: { codex: ['o1'] }, providers: {} };
    assert.deepEqual(await listProviderModels(config, 'codex'), ['o1']);
  });
});
