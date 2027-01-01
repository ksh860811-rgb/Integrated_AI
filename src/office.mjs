import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createUtf8Accumulator } from './chunked-utf8.mjs';
import { METADATA_ONLY_EXTENSIONS } from './safety.mjs';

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

// Dispatches by extension for both editable-input extraction (pptx/docx/text, unchanged)
// and read-only reference extraction (adds PDF via pdfjs-dist and XLSX header/sheet-name
// metadata via the same PowerShell ZIP bridge). Tabular raw-data formats that may hold
// subject-level rows are never read as content here, regardless of caller: only a
// metadata-only status is returned, so no extraction call site can accidentally leak rows.
export async function extractDocument(file, tempDirectory, options = {}) {
  const extension = path.extname(file).toLowerCase();
  if (METADATA_ONLY_EXTENSIONS.has(extension)) {
    return { type: 'metadata-only', text: '', status: 'metadata-only',
      reason: '표 형태의 원자료(.sas7bdat/.xpt/.csv)는 메타데이터만 확인하며 내용은 읽지 않습니다.' };
  }
  if (extension === '.pdf') return extractPdf(file, options);
  if (extension === '.xlsx') return extractXlsxMetadata(file, tempDirectory);
  if (extension === '.pptx' || extension === '.docx') {
    const output = path.join(tempDirectory, `${path.basename(file)}.extract.json`);
    await powershell(['-Mode', 'Extract', '-Source', file, '-OutputJson', output]);
    const parsed = JSON.parse(fs.readFileSync(output, 'utf8'));
    if (extension === '.pptx') {
      const slides = parsed.slides ?? [];
      return { type: 'presentation', slides, status: 'read', text: slides.map(slide =>
        `Slide ${slide.number}: ${slide.shapes.map(shape => `[shape ${shape.id}] ${shape.text}`).join(' | ')}`).join('\n') };
    }
    return { type: 'document', paragraphs: parsed.paragraphs ?? [], status: 'read', text: (parsed.paragraphs ?? []).join('\n') };
  }
  return { type: 'text', status: 'read', text: fs.readFileSync(file, 'utf8') };
}

// PDF text extraction via pdfjs-dist's official Node getDocument/getTextContent API, using
// only local file bytes (no remote font/CMap URLs). Budget-bounded by page count and total
// characters; a document with no extractable text layer (e.g. a scanned PDF) is reported as
// unsupported rather than silently treated as empty, successfully-reviewed content.
export async function extractPdf(file, { maxPages = 40, maxChars = 20000 } = {}) {
  let getDocument;
  try {
    ({ getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs'));
  } catch (error) {
    return { type: 'pdf', text: '', pages: [], pageCount: 0, status: 'unsupported',
      reason: `PDF 추출 모듈을 불러오지 못했습니다: ${error.message}` };
  }
  const data = new Uint8Array(fs.readFileSync(file));
  let doc;
  try {
    doc = await getDocument({ data, useWorkerFetch: false, isEvalSupported: false,
      disableFontFace: true, useSystemFonts: false }).promise;
  } catch (error) {
    return { type: 'pdf', text: '', pages: [], pageCount: 0, status: 'unsupported',
      reason: `PDF를 열 수 없습니다: ${error.message}` };
  }
  const pageCount = doc.numPages;
  const pages = [];
  let total = 0;
  const limit = Math.min(pageCount, maxPages);
  try {
    for (let number = 1; number <= limit && total < maxChars; number++) {
      let page;
      try { page = await doc.getPage(number); } catch { continue; }
      const content = await page.getTextContent();
      const pageText = content.items.map(item => (typeof item.str === 'string' ? item.str : '')).join(' ')
        .replace(/\s+/g, ' ').trim();
      if (pageText) { pages.push({ page: number, text: pageText }); total += pageText.length; }
    }
  } finally {
    try { await doc.destroy(); } catch { /* best-effort cleanup */ }
  }
  if (!pages.length) {
    return { type: 'pdf', text: '', pages: [], pageCount, status: 'unsupported',
      reason: '텍스트 레이어가 없는 스캔 문서로 보여 내용을 추출하지 못했습니다.' };
  }
  return { type: 'pdf', pages, pageCount, status: 'read',
    truncated: limit < pageCount || total >= maxChars,
    text: pages.map(item => `[p.${item.page}] ${item.text}`).join('\n') };
}

// Never reads full worksheet rows: only sheet names and the first row (treated as headers)
// of the first sheet, read directly from the OOXML ZIP parts via .NET, the same approach
// office_bridge.ps1 already uses for PPTX/DOCX extraction. No Excel COM automation needed.
export async function extractXlsxMetadata(file, tempDirectory) {
  const output = path.join(tempDirectory, `${path.basename(file)}.xlsxmeta.json`);
  try {
    await powershell(['-Mode', 'ExtractXlsxMeta', '-Source', file, '-OutputJson', output]);
  } catch (error) {
    return { type: 'spreadsheet', text: '', status: 'unsupported', reason: `XLSX 메타데이터를 읽지 못했습니다: ${error.message}` };
  }
  const parsed = JSON.parse(fs.readFileSync(output, 'utf8'));
  const sheets = parsed.sheets ?? [];
  const headers = parsed.headers ?? [];
  return { type: 'spreadsheet', sheets, headers, status: 'read',
    text: `시트: ${sheets.join(', ') || '없음'}\n첫 번째 시트의 첫 행(제목 행으로 추정, 데이터 아님): ${headers.join(', ') || '없음'}` };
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
