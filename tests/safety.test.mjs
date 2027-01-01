import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeRelative, resolveInputs, validateRequest, validateOutputFiles } from '../src/safety.mjs';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'integrated-ai-safety-'));
  fs.writeFileSync(path.join(root, 'sample.pptx'), 'mock', 'utf8');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=mock', 'utf8');
  return { sourceRoot: root, maxSelectedFiles: 3, maxFileBytes: 10000, maxRounds: 5 };
}

test('relative paths reject traversal, drive paths and hidden credentials', () => {
  for (const value of ['../outside.txt', 'C:relative.txt', 'C:\\outside.txt', '.env', 'dir/.env']) {
    assert.throws(() => safeRelative(value));
  }
  assert.equal(safeRelative('docs/sample.pptx'), path.join('docs', 'sample.pptx'));
});

test('only explicitly selected, allowed files can enter staging', () => {
  const config = fixture();
  assert.equal(resolveInputs(config, ['sample.pptx']).length, 1);
  assert.throws(() => resolveInputs(config, ['.env']));
  assert.throws(() => resolveInputs(config, ['sample.pptx', 'sample.pptx']));
  assert.throws(() => resolveInputs(config, ['../outside.txt']));
});

test('live work requires an explicit transfer acknowledgement', () => {
  const config = fixture();
  const base = { goal: '익명 모의 자료 검토', workflow: 'review', taskType: 'text', selectedFiles: [], mock: false };
  assert.throws(() => validateRequest(config, base));
  assert.equal(validateRequest(config, { ...base, externalTransfer: true }).mock, false);
});

test('maxGoalChars is configurable: the default is 16000, but an explicit lower cap is honored', () => {
  const config = fixture();
  const longGoal = '가'.repeat(16500);
  const accepted = validateRequest(config, { goal: longGoal.slice(0, 16000), workflow: 'solo', mock: true, selectedFiles: [] });
  assert.equal(accepted.goal.length, 16000);
  assert.throws(() => validateRequest(config, { goal: longGoal, workflow: 'solo', mock: true, selectedFiles: [] }), /목표는 5~16000자/);
  const capped = { ...config, maxGoalChars: 4000 };
  assert.throws(() => validateRequest(capped, { goal: '가'.repeat(4500), workflow: 'solo', mock: true, selectedFiles: [] }), /목표는 5~4000자/);
  assert.equal(validateRequest(capped, { goal: '가'.repeat(4000), workflow: 'solo', mock: true, selectedFiles: [] }).goal.length, 4000);
});

test('rounds defaults to defaultRounds (or 3) when omitted, while an explicit selection up to maxRounds is honored', () => {
  const config = fixture();
  const base = { goal: '익명 예제 분석', workflow: 'solo', mock: true, selectedFiles: [] };
  assert.equal(validateRequest(config, base).rounds, 3);
  assert.equal(validateRequest(config, { ...base, rounds: 5 }).rounds, 5);
  assert.throws(() => validateRequest(config, { ...base, rounds: 6 }), /왕복 횟수는 1~5회/);
  const customDefault = { ...config, defaultRounds: 2 };
  assert.equal(validateRequest(customDefault, base).rounds, 2);
});

test('model names cannot be interpreted as extra CLI flags', () => {
  const config = fixture();
  assert.throws(() => validateRequest(config, { goal: '익명 예제 분석', workflow: 'review', mock: true,
    models: { head: '--dangerously-skip-permissions' } }));
});

test('AI-generated outputs cannot escape the run or create executable files', () => {
  assert.throws(() => validateOutputFiles([{ path: '../outside.md', content: 'x' }]));
  assert.throws(() => validateOutputFiles([{ path: 'bad.exe', content: 'x' }]));
  assert.throws(() => validateOutputFiles([{ path: 'review_report.md', content: 'x' }]));
  assert.deepEqual(validateOutputFiles([{ path: 'docs/result.md', content: 'okay' }]), [{ path: path.join('docs', 'result.md'), content: 'okay' }]);
});
