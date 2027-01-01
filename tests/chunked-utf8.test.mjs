import test from 'node:test';
import assert from 'node:assert/strict';
import { createUtf8Accumulator, createBoundedUtf8Writer } from '../src/chunked-utf8.mjs';

test('reassembles a Hangul syllable split across two chunks', () => {
  const text = '작업 폴더를 선택하세요';
  const bytes = Buffer.from(text, 'utf8');
  const splitPoint = 4; // lands inside the 3-byte UTF-8 sequence for the second syllable
  const acc = createUtf8Accumulator();
  acc.push(bytes.subarray(0, splitPoint));
  acc.push(bytes.subarray(splitPoint));
  assert.equal(acc.finish(), text);
});

test('reassembles every possible split point of a multibyte string without U+FFFD', () => {
  const text = '한글 경로 테스트 문자열입니다';
  const bytes = Buffer.from(text, 'utf8');
  for (let splitPoint = 1; splitPoint < bytes.length; splitPoint++) {
    const acc = createUtf8Accumulator();
    acc.push(bytes.subarray(0, splitPoint));
    acc.push(bytes.subarray(splitPoint));
    const result = acc.finish();
    assert.equal(result, text, `split at byte ${splitPoint} produced: ${result}`);
    assert.ok(!result.includes('�'));
  }
});

test('naive per-chunk decoding (the bug being fixed) does corrupt a split character', () => {
  const text = '가';
  const bytes = Buffer.from(text, 'utf8');
  assert.equal(bytes.length, 3);
  const naive = bytes.subarray(0, 1).toString('utf8') + bytes.subarray(1).toString('utf8');
  assert.ok(naive.includes('�'));
  assert.notEqual(naive, text);
});

test('bounded writer trims a cap that lands mid-codepoint within a single chunk', () => {
  const text = '작업 폴더를 선택하세요';
  const bytes = Buffer.from(text, 'utf8');
  // Cap at 4 bytes: lands inside the 3-byte sequence for the second syllable,
  // same split point used by the accumulator test above.
  const writer = createBoundedUtf8Writer(4);
  const written = writer.take(bytes);
  assert.ok(writer.truncated);
  const decoded = written.toString('utf8');
  assert.ok(!decoded.includes('�'));
  assert.equal(decoded, '작'); // only the first complete syllable survives the 4-byte cap
});

test('bounded writer does not split a Hangul character spanning two data chunks at the cap', () => {
  const text = '가나다라마바사';
  const bytes = Buffer.from(text, 'utf8');
  // Cap set so the boundary falls inside the 3-byte char for '다' (bytes 6-8),
  // with its first byte delivered in chunk A and the rest in chunk B.
  const cap = 7;
  const splitPoint = 7; // 가(3) 나(3) = 6 bytes, then 1 byte of 다 in chunk A
  const writer = createBoundedUtf8Writer(cap);
  const chunkA = writer.take(bytes.subarray(0, splitPoint));
  const chunkB = writer.take(bytes.subarray(splitPoint));
  const decoded = Buffer.concat([chunkA, chunkB]).toString('utf8');
  assert.ok(!decoded.includes('�'));
  assert.equal(decoded, '가나');
  assert.ok(writer.truncated);
});

test('bounded writer passes through data unchanged when under the cap, flushing trailing split bytes on finish', () => {
  const text = '한글 경로 테스트';
  const bytes = Buffer.from(text, 'utf8');
  const splitPoint = 4; // inside a multibyte sequence, well under the cap
  const writer = createBoundedUtf8Writer(1_000_000);
  const chunkA = writer.take(bytes.subarray(0, splitPoint));
  const chunkB = writer.take(bytes.subarray(splitPoint));
  const leftover = writer.finish();
  const decoded = Buffer.concat([chunkA, chunkB, leftover]).toString('utf8');
  assert.equal(decoded, text);
  assert.ok(!writer.truncated);
});

test('bounded writer drops an incomplete trailing Korean character instead of emitting invalid UTF-8 on finish()', () => {
  const bytes = Buffer.from('가', 'utf8').subarray(0, 2); // 2 of 3 bytes: never completes
  const writer = createBoundedUtf8Writer(2);
  const written = writer.take(bytes);
  assert.equal(written.length, 0); // withheld as pending, awaiting more bytes that never arrive
  const leftover = writer.finish();
  assert.equal(leftover.length, 0);
  assert.ok(!writer.truncated);
});

test('bounded writer does not exceed the cap on finish() when written lands exactly on the cap with a pending split byte', () => {
  const bytes = Buffer.concat([
    Buffer.from('가나', 'utf8'), // 6 complete bytes, exactly the cap
    Buffer.from('다', 'utf8').subarray(0, 1), // 1 extra byte: an incomplete lead byte
  ]);
  const cap = 6;
  const writer = createBoundedUtf8Writer(cap);
  const written = writer.take(bytes);
  assert.equal(written.toString('utf8'), '가나');
  assert.equal(writer.bytesWritten, cap);
  const leftover = writer.finish();
  assert.equal(leftover.length, 0);
  assert.ok(writer.bytesWritten <= cap);
});

test('value can be truncated mid-stream (log size caps) without breaking finish()', () => {
  const acc = createUtf8Accumulator();
  acc.push(Buffer.from('선택된 폴더', 'utf8'));
  acc.value = acc.value.slice(-2); // simulates the maxLogBytes trim done by callers
  assert.equal(acc.value, '폴더');
  acc.push(Buffer.from(': 경로', 'utf8'));
  assert.equal(acc.finish(), '폴더: 경로');
});
