import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUtf8Accumulator } from './chunked-utf8.mjs';

const bridge = path.join(path.dirname(fileURLToPath(import.meta.url)), 'office_bridge.ps1');

async function powershell(args, timeoutMs = 120_000) {
  const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bridge, ...args], {
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  });
  const stderr = createUtf8Accumulator();
  child.stderr.on('data', chunk => {
    stderr.push(chunk);
    if (stderr.value.length > 5000) stderr.value = stderr.value.slice(-5000);
  });
  const timeout = setTimeout(() => {
    if (process.platform === 'win32' && child.pid) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGKILL');
  }, timeoutMs);
  try {
    const code = await new Promise((resolve, reject) => { child.on('close', resolve); child.on('error', reject); });
    const error = stderr.finish().slice(-5000);
    if (code !== 0) throw new Error(`Office 처리 실패: ${error.trim() || `exit ${code}`}`);
  } finally { clearTimeout(timeout); }
}

export async function extractDocument(file, tempDirectory) {
  const extension = path.extname(file).toLowerCase();
  if (extension === '.pptx' || extension === '.docx') {
    const output = path.join(tempDirectory, `${path.basename(file)}.extract.json`);
    await powershell(['-Mode', 'Extract', '-Source', file, '-OutputJson', output]);
    const parsed = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (extension === '.pptx') {
      const slides = parsed.slides ?? [];
      return { type: 'presentation', slides, text: slides.map(slide =>
        `Slide ${slide.number}: ${slide.shapes.map(shape => `[shape ${shape.id}] ${shape.text}`).join(' | ')}`).join('\n') };
    }
    return { type: 'document', paragraphs: parsed.paragraphs ?? [], text: (parsed.paragraphs ?? []).join('\n') };
  }
  return { type: 'text', text: fs.readFileSync(file, 'utf8') };
}

export async function applyPresentation(source, destination, edits, tempDirectory) {
  const file = path.join(tempDirectory, 'ppt_edits.json');
  fs.writeFileSync(file, JSON.stringify(edits), 'utf8');
  await powershell(['-Mode', 'Apply', '-Source', source, '-Destination', destination, '-EditsJson', file], 180_000);
  if (!fs.existsSync(destination) || fs.statSync(destination).size === 0) throw new Error('PPT 결과 파일이 생성되지 않았습니다.');
  const before = await extractDocument(source, tempDirectory);
  const after = await extractDocument(destination, tempDirectory);
  if (before.slides.length !== after.slides.length) throw new Error('PPT 슬라이드 수가 변경되었습니다.');
  return { beforeSlides: before.slides.length, afterSlides: after.slides.length };
}

export async function createMockPresentation(destination) {
  await powershell(['-Mode', 'CreateMock', '-Destination', destination], 180_000);
  return destination;
}

export async function createDocument(sourceText, destination, tempDirectory) {
  await powershell(['-Mode', 'CreateDocument', '-SourceText', sourceText, '-Destination', destination]);
  if (!fs.existsSync(destination) || fs.statSync(destination).size === 0) throw new Error('Word 결과 파일이 생성되지 않았습니다.');
  const parsed = await extractDocument(destination, tempDirectory);
  if (!parsed.paragraphs.length) throw new Error('Word 결과 파일에 문단이 없습니다.');
  return { paragraphs: parsed.paragraphs.length };
}
