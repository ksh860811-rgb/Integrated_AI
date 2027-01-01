import path from 'node:path';

// Builds an HTTP-safe Content-Disposition header for arbitrary filenames
// (including Korean/Unicode). Node's header validation rejects raw non-ASCII
// bytes, so we provide an ASCII-safe fallback plus an RFC 5987 filename*
// for browsers to prefer.
export function contentDispositionHeader(file) {
  const name = path.basename(file);
  // eslint-disable-next-line no-control-regex
  const asciiSafe = name.replace(/[\x00-\x1f\x7f"\\]/g, '_').replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${asciiSafe}"; filename*=UTF-8''${encoded}`;
}
