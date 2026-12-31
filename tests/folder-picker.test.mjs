import test from 'node:test';
import assert from 'node:assert/strict';
import { pickFolder } from '../src/folder-picker.mjs';

test('pickFolder refuses to run outside Windows', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  try {
    assert.throws(() => pickFolder(), /Windows/);
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
});
