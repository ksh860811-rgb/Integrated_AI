import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callProvider } from '../src/providers.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const provider = process.argv[2];
if (process.argv[3] !== '--live' || !['codex', 'claude', 'antigravity'].includes(provider)) {
  console.error('사용법: node tests/provider-smoke.mjs antigravity --live');
  process.exit(2);
}

const config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
config.cliTimeoutMinutes = 5;
const runDirectory = path.join(config.runsRoot, '_provider_smoke');
fs.mkdirSync(path.join(runDirectory, 'steps'), { recursive: true });
const answer = await callProvider({
  config, provider, runDirectory, key: `smoke_${provider}_${Date.now()}`,
  prompt: 'This is an anonymous CLI connectivity test. Reply with one short JSON object: {"ok":true}.',
  onProgress: ({ stdoutBytes, stderrBytes }) => console.log(`진행: stdout ${stdoutBytes} B, stderr ${stderrBytes} B`)
});
const parsed = JSON.parse(answer.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
if (parsed.ok !== true) throw new Error('CLI 응답의 ok 값이 true가 아닙니다.');
console.log(`${provider} CLI 연결 확인 완료`);
