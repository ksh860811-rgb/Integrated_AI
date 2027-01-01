import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUtf8Accumulator } from './chunked-utf8.mjs';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pick_folder.ps1');

export function pickFolder() {
  if (process.platform !== 'win32') throw new Error('폴더 선택 창은 Windows에서만 사용할 수 있습니다.');
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = createUtf8Accumulator();
    const stderr = createUtf8Accumulator();
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    const timeout = setTimeout(() => { child.kill(); reject(new Error('폴더 선택 시간이 초과되었습니다.')); }, 120000);
    child.on('error', cause => { clearTimeout(timeout); reject(cause); });
    child.on('close', code => {
      clearTimeout(timeout);
      const output = stdout.finish();
      const error = stderr.finish();
      if (code !== 0) reject(new Error(`폴더 선택 창 오류: ${error.trim().slice(0, 300)}`));
      else resolve(output.trim());
    });
  });
}
