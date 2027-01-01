import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createUtf8Accumulator, createBoundedUtf8Writer } from './chunked-utf8.mjs';

function cleanEnvironment() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/_API_KEY$/i.test(key) || /^(OPENAI_BASE_URL|ANTHROPIC_BASE_URL|ANTHROPIC_API_URL|AZURE_OPENAI_ENDPOINT)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function stopTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    killer.on('error', () => { try { child.kill(); } catch { /* already stopped */ } });
  } else {
    try { child.kill('SIGKILL'); } catch { /* already stopped */ }
  }
}

export function buildProviderCommand({ provider, executable, model = '', effort = '', runDirectory, answerPath, cliTimeoutMinutes, images = [] }) {
  if (provider === 'codex') {
    const args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '--cd', runDirectory, '--output-last-message', answerPath, '-'];
    if (effort) args.splice(1, 0, '--effort', effort);
    if (model) args.splice(1, 0, '--model', model);
    for (const image of images) args.splice(1, 0, '--image', image);
    return { file: executable, args };
  }
  if (provider === 'antigravity') {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--mode=plan',
      '--print-timeout', `${cliTimeoutMinutes}m`];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    return { file: executable, args };
  }
  if (process.platform === 'win32' && /\.cmd$/i.test(executable)) {
    const modelArgs = model ? ` --model "${model}"` : '';
    const effortArgs = effort ? ` --effort "${effort}"` : '';
    const args = ['/d', '/s', '/c', `"${executable}" -p "Respond to the supplied request only. Do not modify files or use tools." --output-format text --permission-mode plan --permission-prompts none --tools "" --no-session-persistence${modelArgs}${effortArgs}`];
    return { file: process.env.ComSpec || 'cmd.exe', args };
  }
  const args = ['-p', 'Respond to the supplied request only. Do not modify files or use tools.', '--output-format', 'text', '--permission-mode', 'plan', '--permission-prompts', 'none', '--tools', '', '--no-session-persistence'];
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return { file: executable, args };
}

export async function callProvider({ config, provider, model = '', effort = '', prompt, runDirectory, key, signal, onProgress, images = [] }) {
  if (!['codex', 'claude', 'antigravity'].includes(provider)) throw new Error('알 수 없는 AI입니다.');
  const executable = config.providers?.[provider];
  if (!executable || !fs.existsSync(executable)) throw new Error(`${provider} CLI 경로를 확인하세요: config.json`);
  if (provider === 'claude' && process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable)) {
    throw new Error('Claude CLI는 config.json에 claude.exe의 절대 경로를 지정하세요.');
  }
  if (images.length && provider !== 'codex') throw new Error('이미지 첨부는 Codex 호출에서만 지원됩니다.');
  if (prompt.length > config.maxPromptChars) throw new Error('AI 요청이 너무 깁니다. 파일이나 목표 범위를 줄이세요.');
  const dir = path.join(runDirectory, 'steps');
  const promptPath = path.join(dir, `${key}.prompt.txt`);
  const answerPath = path.join(dir, `${key}.answer.md`);
  const stdoutPath = path.join(dir, `${key}.stdout.log`);
  const stderrPath = path.join(dir, `${key}.stderr.log`);
  fs.writeFileSync(promptPath, prompt, 'utf8');

  const { file, args } = buildProviderCommand({ provider, executable, model, effort, runDirectory, answerPath,
    cliTimeoutMinutes: config.cliTimeoutMinutes, images });

  const child = spawn(file, args, { cwd: runDirectory, env: cleanEnvironment(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = fs.openSync(stdoutPath, 'w');
  const err = fs.openSync(stderrPath, 'w');
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let agyResult = null;
  const agy = createUtf8Accumulator();
  const maxLogBytes = 2_000_000;
  const stdoutWriter = createBoundedUtf8Writer(maxLogBytes);
  const stderrWriter = createBoundedUtf8Writer(maxLogBytes);
  child.stdout.on('data', chunk => {
    stdoutBytes += chunk.length;
    const toWrite = stdoutWriter.take(chunk);
    if (toWrite.length) fs.writeSync(out, toWrite);
    if (stdoutWriter.truncated) stdoutTruncated = true;
    if (provider === 'antigravity') {
      agy.push(chunk);
      if (agy.value.length > maxLogBytes) agy.value = agy.value.slice(-maxLogBytes);
      const lines = agy.value.split('\n');
      agy.value = lines.pop();
      for (const line of lines) {
        try { const event = JSON.parse(line); if (event.event === 'result') agyResult = event.result; }
        catch { /* diagnostics remain available in the stdout log */ }
      }
    }
  });
  child.stderr.on('data', chunk => {
    stderrBytes += chunk.length;
    const toWrite = stderrWriter.take(chunk);
    if (toWrite.length) fs.writeSync(err, toWrite);
  });
  child.stdin.on('error', () => {});
  child.stdin.end(provider === 'antigravity'
    ? `${JSON.stringify({ event: 'user', message: { content: prompt } })}\n` : prompt);

  const timeoutMs = config.cliTimeoutMinutes * 60_000;
  let timedOut = false;
  const timeout = setTimeout(() => { timedOut = true; stopTree(child); }, timeoutMs);
  const heartbeat = setInterval(() => onProgress?.({ stdoutBytes, stderrBytes }), 15_000);
  const abort = () => stopTree(child);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const code = await new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', resolve);
    });
    agy.value = agy.finish();
    const stdoutLeftover = stdoutWriter.finish();
    if (stdoutLeftover.length) fs.writeSync(out, stdoutLeftover);
    const stderrLeftover = stderrWriter.finish();
    if (stderrLeftover.length) fs.writeSync(err, stderrLeftover);
    if (signal?.aborted) throw new Error('사용자가 실행을 중단했습니다.');
    if (timedOut) throw new Error(`${provider} 응답 시간 초과 (${config.cliTimeoutMinutes}분)`);
    if (provider === 'antigravity' && agy.value.trim()) {
      try { const event = JSON.parse(agy.value); if (event.event === 'result') agyResult = event.result; }
      catch { /* the stdout log records malformed output */ }
    }
    if (code !== 0) throw new Error(`${provider} CLI 종료 코드 ${code}. 로그: ${stderrPath}`);
    if (provider === 'antigravity' && agyResult?.status !== 'SUCCESS') {
      throw new Error(`Antigravity 응답 실패: ${String(agyResult?.error ?? agyResult?.status ?? '결과 없음').slice(0, 300)}. 로그: ${stderrPath}`);
    }
    if (stdoutTruncated && !fs.existsSync(answerPath)) throw new Error(`${provider} 응답이 로그 크기 제한을 초과했습니다.`);
    const answer = provider === 'antigravity'
      ? (agyResult.structured_output ? JSON.stringify(agyResult.structured_output) : String(agyResult.response ?? '').trim())
      : fs.existsSync(answerPath)
      ? fs.readFileSync(answerPath, 'utf8').trim()
      : fs.readFileSync(stdoutPath, 'utf8').trim();
    if (!answer) throw new Error(`${provider} 응답이 비어 있습니다. 로그: ${stderrPath}`);
    return answer;
  } finally {
    clearTimeout(timeout);
    clearInterval(heartbeat);
    signal?.removeEventListener('abort', abort);
    fs.closeSync(out);
    fs.closeSync(err);
  }
}
