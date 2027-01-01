import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUtf8Accumulator } from './chunked-utf8.mjs';

const cache = new Map();

// Antigravity's CLI has a documented "models" subcommand we can always try.
// Codex/Claude have no such stable, documented subcommand this program can
// safely guess at, so discovery for them only runs if the operator opts in
// via config.modelDiscovery.<provider> (an argv array run against that
// provider's configured executable). Without that, callers fall back to
// config.modelOptions, never a fabricated model id.
const DEFAULT_DISCOVERY_ARGS = { antigravity: ['models'] };

const MODEL_SLUG_RE = /^[a-z][a-z0-9._-]{0,63}$/i;

// Codex CLI keeps a local read-only cache of the models it knows about at
// ~/.codex/models_cache.json ({ models: [{ slug, display_name, ... }], fetched_at,
// etag, ... }). We only ever pull out validated slug strings from `models`;
// every other field (fetch timestamps, etag, display names, etc.) is cache
// metadata, not a model id, and must never be surfaced as one.
function readCodexModelCacheSlugs() {
  try {
    const file = path.join(os.homedir(), '.codex', 'models_cache.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(data?.models)) return [];
    return data.models.map(entry => entry?.slug)
      .filter(slug => typeof slug === 'string' && MODEL_SLUG_RE.test(slug));
  } catch { return []; }
}

const LOCAL_MODEL_CACHE_READERS = { codex: readCodexModelCacheSlugs };

// Merges config.modelOptions with any locally-cached model ids this provider
// has a reader for. Missing/malformed caches fall back to `configured`
// unchanged rather than failing the caller.
function withLocalCacheModels(provider, configured) {
  const models = LOCAL_MODEL_CACHE_READERS[provider]?.() ?? [];
  return models.length ? [...new Set([...configured, ...models])] : configured;
}

export async function listProviderModels(config, provider) {
  const configured = withLocalCacheModels(provider, config.modelOptions?.[provider] ?? []);
  const executable = config.providers?.[provider];
  const discoveryArgs = config.modelDiscovery?.[provider] ?? DEFAULT_DISCOVERY_ARGS[provider];
  if (!executable || !discoveryArgs) return configured;
  const saved = cache.get(provider);
  if (saved && Date.now() - saved.at < 300000) return saved.models;
  return new Promise(resolve => {
    const child = spawn(executable, discoveryArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const stdout = createUtf8Accumulator();
    let finished = false;
    const finish = models => { if (!finished) { finished = true; clearTimeout(timeout); resolve(models); } };
    child.stdout.on('data', chunk => { if (stdout.value.length < 100000) stdout.push(chunk); });
    const timeout = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else child.kill();
      finish(configured);
    }, 45000);
    child.on('error', () => finish(configured));
    child.on('close', code => {
      const output = stdout.finish();
      if (code !== 0) return finish(configured);
      const models = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)
        .map(line => line.match(/^\s*([a-z][a-z0-9._-]+)(?:\t+| {2,})/i)?.[1])
        .filter(Boolean).slice(0, 60);
      const unique = [...new Set([...configured, ...models])];
      cache.set(provider, { at: Date.now(), models: unique });
      finish(unique);
    });
  });
}
