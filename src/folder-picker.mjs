import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'pick_folder.ps1');

export function pickFolder() {
  if (process.platform !== 'win32') throw new Error('폴더 선택 창은 Windows에서만 사용할 수 있습니다.');
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-STA', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.on('data', chunk => { output += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { error += chunk.toString('utf8'); });
    const timeout = setTimeout(() => { child.kill(); reject(new Error('폴더 선택 시간이 초과되었습니다.')); }, 120000);
    child.on('error', cause => { clearTimeout(timeout); reject(cause); });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) reject(new Error(`폴더 선택 창 오류: ${error.trim().slice(0, 300)}`));
      else resolve(output.trim());
    });
  });
}
