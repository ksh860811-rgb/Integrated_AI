import { spawn } from 'node:child_process';

const cache = new Map();

export async function listProviderModels(config, provider) {
  const configured = config.modelOptions?.[provider] ?? [];
  if (provider !== 'antigravity' || !config.providers?.antigravity) return configured;
  const saved = cache.get(provider);
  if (saved && Date.now() - saved.at < 300000) return saved.models;
  return new Promise(resolve => {
    const child = spawn(config.providers.antigravity, ['models'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    let finished = false;
    const finish = models => { if (!finished) { finished = true; clearTimeout(timeout); resolve(models); } };
    child.stdout.on('data', chunk => { if (output.length < 100000) output += chunk.toString('utf8'); });
    const timeout = setTimeout(() => {
      if (process.platform === 'win32' && child.pid) {
        spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } else child.kill();
      finish(configured);
    }, 45000);
    child.on('error', () => finish(configured));
    child.on('close', code => {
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
