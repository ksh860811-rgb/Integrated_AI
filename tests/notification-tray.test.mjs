import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'notification-tray.ps1');

test('desktop.ps1 starts the notification tray helper as a hidden process', () => {
  const desktopScript = fs.readFileSync(path.join(repoRoot, 'desktop.ps1'), 'utf8');
  assert.match(desktopScript, /notification-tray\.ps1/);
  assert.match(desktopScript, /WindowStyle Hidden/);
});

test('notification-tray.ps1 creates and disposes a badge icon with -CheckOnly', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('PowerShell WinForms/GDI+ self-test is Windows-only');
    return;
  }
  const output = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-STA', '-File', scriptPath, '-CheckOnly',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.on('error', reject);
    child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
  });
  assert.equal(output, 'OK');
});
