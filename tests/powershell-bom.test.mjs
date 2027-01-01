import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// PowerShell picks a script's source encoding from its byte-order mark. A
// .ps1 file with Korean string literals but no UTF-8 BOM gets read with the
// legacy console codepage, mangling every Korean literal at parse time -
// independent of anything Node does with the process's stdout/stderr.
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const HANGUL = /[\uac00-\ud7a3]/;

function listPs1Files(dir) {
  return fs.readdirSync(dir)
    .filter(name => name.endsWith('.ps1'))
    .map(name => path.join(dir, name));
}

const ps1Files = [...listPs1Files(repoRoot), ...listPs1Files(path.join(repoRoot, 'src'))];

test('shipped PowerShell scripts with Korean literals are saved with a UTF-8 BOM', () => {
  const withKorean = ps1Files.filter(file => HANGUL.test(fs.readFileSync(file, 'utf8')));
  assert.ok(withKorean.length > 0, 'expected at least one shipped .ps1 file with Korean text');
  for (const file of withKorean) {
    const head = fs.readFileSync(file).subarray(0, 3);
    assert.ok(head.equals(UTF8_BOM), `${path.relative(repoRoot, file)} is missing a UTF-8 BOM`);
  }
});

test('a BOM-prefixed PowerShell script outputs a Korean path to Node as valid UTF-8', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('PowerShell subprocess roundtrip is Windows-only');
    return;
  }
  const koreanPath = 'C:\\사용자\\문서\\선택된 폴더';
  const script = `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\nWrite-Output '${koreanPath}'\n`;
  const tmpFile = path.join(os.tmpdir(), `bom-roundtrip-${process.pid}-${Date.now()}.ps1`);
  fs.writeFileSync(tmpFile, Buffer.concat([UTF8_BOM, Buffer.from(script, 'utf8')]));
  try {
    const output = await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', tmpFile],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      const chunks = [];
      child.stdout.on('data', chunk => chunks.push(chunk));
      child.on('error', reject);
      child.on('close', () => resolve(Buffer.concat(chunks).toString('utf8').trim()));
    });
    assert.equal(output, koreanPath);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});
