import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { INPUT_EXTENSIONS, inside } from './safety.mjs';

export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
export const ATTACHMENT_EXTENSIONS = new Set([...IMAGE_EXTENSIONS, ...INPUT_EXTENSIONS]);

const EXECUTABLE_MAGIC = [Buffer.from('MZ'), Buffer.from([0x7f, 0x45, 0x4c, 0x46])]; // PE, ELF

function detectImageExtension(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return '.jpg';
  if (buffer.length >= 12 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

// Validates the declared extension against actual file bytes, rejecting any
// disguised executable regardless of the extension the client claims.
function validateMagicBytes(buffer, ext) {
  for (const magic of EXECUTABLE_MAGIC) {
    if (buffer.length >= magic.length && buffer.subarray(0, magic.length).equals(magic)) {
      throw new Error('실행 파일 형식은 첨부할 수 없습니다.');
    }
  }
  if (IMAGE_EXTENSIONS.has(ext)) {
    const detected = detectImageExtension(buffer);
    const normalizedExt = ext === '.jpeg' ? '.jpg' : ext;
    if (!detected || detected !== normalizedExt) throw new Error('이미지 파일 내용이 확장자와 일치하지 않습니다.');
    return;
  }
  if (ext === '.pptx' || ext === '.docx') {
    if (buffer.length < 2 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) throw new Error('Office 파일 내용이 올바르지 않습니다.');
    return;
  }
  // Remaining text formats (.md/.txt/.sas/.r/.py): reject embedded NUL bytes,
  // a common binary-content signal for disguised non-text payloads.
  if (buffer.includes(0)) throw new Error('텍스트 파일에 바이너리 내용이 포함되어 있습니다.');
}

// Distinguishes an omitted attachmentIds field (no attachments intended) from
// a malformed one (client bug or tampering), which must be rejected rather
// than silently treated as an empty selection.
export function normalizeAttachmentIds(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('첨부 ID 형식이 올바르지 않습니다.');
  return value;
}

function sanitizeName(originalName) {
  const base = path.basename(String(originalName ?? '').replaceAll('\\', '/')).trim();
  if (!base || base.length > 180 || /[<>:"|?*\x00-\x1f]/.test(base)) throw new Error('첨부 파일 이름이 올바르지 않습니다.');
  const ext = path.extname(base).toLowerCase();
  if (!ATTACHMENT_EXTENSIONS.has(ext)) throw new Error(`지원하지 않는 첨부 형식입니다: ${ext || '(확장자 없음)'}`);
  return { name: base, ext };
}

export class AttachmentStore {
  constructor(runsRoot, { maxAttachments = 5, maxFileBytes = 12_000_000, maxImageBytes = 8_000_000 } = {}) {
    this.root = path.join(runsRoot, '_attachments');
    this.maxAttachments = maxAttachments;
    this.maxFileBytes = maxFileBytes;
    this.maxImageBytes = maxImageBytes;
    fs.mkdirSync(this.root, { recursive: true });
  }

  chatDir(chatId) {
    if (!/^[a-f0-9-]{36}$/.test(chatId)) throw new Error('채팅 ID가 올바르지 않습니다.');
    return path.join(this.root, chatId);
  }

  metaFile(chatId) {
    return path.join(this.chatDir(chatId), '_meta.json');
  }

  readMeta(chatId) {
    const file = this.metaFile(chatId);
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  }

  writeMeta(chatId, list) {
    const dir = this.chatDir(chatId);
    fs.mkdirSync(dir, { recursive: true });
    const file = this.metaFile(chatId);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(`${file}.tmp`, file);
  }

  list(chatId) {
    return this.readMeta(chatId).map(({ id, name, ext, kind, bytes, createdAt }) => ({ id, name, ext, kind, bytes, createdAt }));
  }

  // Stores one uploaded attachment under a random opaque id, scoped to the
  // chat's own directory, after validating extension, size and real file
  // content (magic bytes) rather than trusting the claimed name/type.
  upload(chatId, originalName, buffer) {
    const { name, ext } = sanitizeName(originalName);
    const kind = IMAGE_EXTENSIONS.has(ext) ? 'image' : 'document';
    const cap = kind === 'image' ? this.maxImageBytes : this.maxFileBytes;
    if (buffer.length === 0) throw new Error('빈 파일은 첨부할 수 없습니다.');
    if (buffer.length > cap) throw new Error('첨부 파일 크기 제한을 초과했습니다.');
    validateMagicBytes(buffer, ext);
    const meta = this.readMeta(chatId);
    if (meta.length >= this.maxAttachments) throw new Error(`첨부는 최대 ${this.maxAttachments}개입니다.`);
    const id = crypto.randomBytes(16).toString('hex');
    const dir = this.chatDir(chatId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}${ext}`), buffer, { flag: 'wx' });
    const entry = { id, name, ext, kind, bytes: buffer.length, createdAt: new Date().toISOString() };
    meta.push(entry);
    this.writeMeta(chatId, meta);
    return entry;
  }

  delete(chatId, id) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('첨부 ID가 올바르지 않습니다.');
    const meta = this.readMeta(chatId);
    const entry = meta.find(item => item.id === id);
    if (!entry) throw new Error('첨부를 찾을 수 없습니다.');
    const file = path.join(this.chatDir(chatId), `${entry.id}${entry.ext}`);
    fs.rmSync(file, { force: true });
    this.writeMeta(chatId, meta.filter(item => item.id !== id));
  }

  // Resolves opaque ids to staged entries, scoped strictly to this chat's own
  // directory: an id belonging to another chat simply does not exist here,
  // so cross-chat use is rejected the same way as an unknown id.
  resolve(chatId, ids) {
    if (!Array.isArray(ids)) throw new Error('첨부 ID 형식이 올바르지 않습니다.');
    if (ids.length > this.maxAttachments) throw new Error(`첨부는 최대 ${this.maxAttachments}개입니다.`);
    const meta = this.readMeta(chatId);
    const byId = new Map(meta.map(item => [item.id, item]));
    const seen = new Set();
    return ids.map(value => {
      const id = String(value);
      if (seen.has(id)) throw new Error('중복된 첨부입니다.');
      seen.add(id);
      const entry = byId.get(id);
      if (!entry) throw new Error('이 채팅에 속하지 않거나 존재하지 않는 첨부입니다.');
      const full = path.join(this.chatDir(chatId), `${entry.id}${entry.ext}`);
      if (!inside(this.chatDir(chatId), full) || !fs.existsSync(full)) throw new Error('첨부 파일을 찾을 수 없습니다.');
      // Upload metadata can outlive the file it describes (e.g. replaced by a
      // symlink after upload), so re-check the real on-disk file, not just
      // the path, right before it is staged into a run.
      const stat = fs.lstatSync(full);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('첨부 파일 형식이 올바르지 않습니다.');
      if (!inside(this.chatDir(chatId), fs.realpathSync(full))) throw new Error('첨부 파일 경로가 올바르지 않습니다.');
      return { ...entry, full };
    });
  }

  // Removes resolved attachments from the pending list once their bytes have
  // been copied into a run, so a sent attachment stops showing as pending
  // and cannot be reused by a later unrelated message.
  consume(chatId, ids) {
    const meta = this.readMeta(chatId);
    const idSet = new Set(ids);
    for (const entry of meta) {
      if (idSet.has(entry.id)) fs.rmSync(path.join(this.chatDir(chatId), `${entry.id}${entry.ext}`), { force: true });
    }
    this.writeMeta(chatId, meta.filter(entry => !idSet.has(entry.id)));
  }
}
