import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProfileBusyError, withProfileLock } from '../src/browser.js';

const lockFile = () => join(mkdtempSync(join(tmpdir(), 'lock-')), 'profile.lock');

test('repeated runs do not accumulate exit listeners', async () => {
  const file = lockFile();
  const before = process.listenerCount('exit');
  for (let i = 0; i < 20; i++) await withProfileLock(async () => {}, file);
  assert.equal(process.listenerCount('exit'), before);
  assert.equal(existsSync(file), false);
});

test('nested acquire in the same process is busy', async () => {
  const file = lockFile();
  await withProfileLock(async () => {
    await assert.rejects(withProfileLock(async () => {}, file), ProfileBusyError);
  }, file);
});

test('stale lock of a dead pid is taken over', async () => {
  const file = lockFile();
  writeFileSync(file, '999999');
  assert.equal(await withProfileLock(async () => 'ran', file), 'ran');
});
