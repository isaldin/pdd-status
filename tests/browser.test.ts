import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearStaleChromeLocks, ProfileBusyError, withProfileLock } from '../src/browser.js';

test('clearStaleChromeLocks removes Chrome singleton links left by a dead container, keeps the profile', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pdd-profile-'));
  // Chrome кладёт висячие симлинки: SingletonLock → "<hostname>-<pid>"
  symlinkSync('76e6e144ed8b-187', join(dir, 'SingletonLock'));
  symlinkSync('/tmp/.org.chromium.Chromium.x/SingletonSocket', join(dir, 'SingletonSocket'));
  symlinkSync('123456', join(dir, 'SingletonCookie'));
  writeFileSync(join(dir, 'Local State'), '{}');

  clearStaleChromeLocks(dir);
  assert.deepEqual(readdirSync(dir), ['Local State']);
});

test('clearStaleChromeLocks on a missing profile dir does nothing', () => {
  clearStaleChromeLocks(join(tmpdir(), 'pdd-no-such-profile'));
});

test('withProfileLock: a lock left by a killed container whose PID equals ours is taken over', async () => {
  // под init: true PID процесса после рестарта контейнера тот же, что у убитого
  const lock = join(mkdtempSync(join(tmpdir(), 'lock-')), 'profile.lock');
  writeFileSync(lock, String(process.pid));
  assert.equal(await withProfileLock(async () => 'ran', lock), 'ran');
  assert.equal(existsSync(lock), false);
});

test('withProfileLock: the same process taking the lock twice is still busy', async () => {
  const lock = join(mkdtempSync(join(tmpdir(), 'lock-')), 'profile.lock');
  await withProfileLock(async () => {
    await assert.rejects(withProfileLock(async () => 'inner', lock), ProfileBusyError);
  }, lock);
});
