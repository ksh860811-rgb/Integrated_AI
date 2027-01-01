import { StringDecoder } from 'node:string_decoder';

// Buffers from child-process stdout/stderr 'data' events can split a
// multibyte UTF-8 character (e.g. any Hangul syllable, 3 bytes) across two
// chunks. Decoding each chunk independently with chunk.toString('utf8')
// replaces the split bytes with U+FFFD. StringDecoder carries the
// incomplete trailing bytes over to the next write() call instead.
export function createUtf8Accumulator() {
  const decoder = new StringDecoder('utf8');
  let text = '';
  return {
    push(chunk) { text += decoder.write(chunk); },
    finish() { text += decoder.end(); return text; },
    get value() { return text; },
    set value(next) { text = next; },
  };
}

// Returns the length of the largest prefix of buf that does not end in the
// middle of a multibyte UTF-8 sequence (at most 3 trailing bytes can be an
// incomplete sequence, since UTF-8 characters are at most 4 bytes).
// Assumes buf contains only complete, well-formed UTF-8 up to that trailing
// sequence; it does not validate continuation bytes or reject overlong /
// out-of-range encodings elsewhere in buf.
export function utf8SafeBoundary(buf) {
  const len = buf.length;
  const maxBack = Math.min(3, len);
  for (let back = 1; back <= maxBack; back++) {
    const byte = buf[len - back];
    if ((byte & 0xc0) !== 0x80) {
      let seqLen;
      if ((byte & 0x80) === 0x00) seqLen = 1;
      else if ((byte & 0xe0) === 0xc0) seqLen = 2;
      else if ((byte & 0xf0) === 0xe0) seqLen = 3;
      else if ((byte & 0xf8) === 0xf0) seqLen = 4;
      else seqLen = 1;
      return seqLen > back ? len - back : len;
    }
  }
  return len;
}

// Bounds a raw byte stream (e.g. child-process stdout/stderr 'data' events)
// to at most maxBytes, while guaranteeing every write() it returns ends on a
// complete UTF-8 codepoint, even when a codepoint is split across chunks.
export function createBoundedUtf8Writer(maxBytes) {
  let written = 0;
  let pending = Buffer.alloc(0);
  let truncated = false;
  return {
    get bytesWritten() { return written; },
    get truncated() { return truncated; },
    take(chunk) {
      if (truncated) return Buffer.alloc(0);
      const combined = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      const boundary = utf8SafeBoundary(combined);
      const complete = combined.subarray(0, boundary);
      pending = combined.subarray(boundary);
      const remaining = maxBytes - written;
      if (remaining <= 0) {
        truncated = true;
        pending = Buffer.alloc(0);
        return Buffer.alloc(0);
      }
      if (complete.length <= remaining) {
        written += complete.length;
        return complete;
      }
      const cutBoundary = utf8SafeBoundary(complete.subarray(0, remaining));
      written += cutBoundary;
      truncated = true;
      pending = Buffer.alloc(0);
      return complete.subarray(0, cutBoundary);
    },
    finish() {
      // Any leftover bytes here are, by construction of take(), always an
      // incomplete trailing multibyte sequence with no continuation coming -
      // emitting them would write invalid UTF-8, so they are dropped.
      pending = Buffer.alloc(0);
      return Buffer.alloc(0);
    },
  };
}
