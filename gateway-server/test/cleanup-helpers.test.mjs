import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_RM_RETRY_OPTIONS,
  createCleanupStack,
  patchGlobals,
  rmTempDirSync,
  withGlobalProps,
} from './helpers/cleanup.mjs';

test('rmTempDirSync passes maxRetries and retryDelay and removes real temp directories', (t) => {
  assert.deepEqual(DEFAULT_RM_RETRY_OPTIONS, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 50,
  });

  const calls = [];
  const mockRm = t.mock.method(fs, 'rmSync', (target, opts) => {
    calls.push({ target, opts });
  });
  rmTempDirSync('/tmp/gw-fake-a');
  rmTempDirSync('/tmp/gw-fake-b', { retryDelay: 25 });
  rmTempDirSync('');
  mockRm.mock.restore();

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], {
    target: '/tmp/gw-fake-a',
    opts: { recursive: true, force: true, maxRetries: 5, retryDelay: 50 },
  });
  assert.deepEqual(calls[1], {
    target: '/tmp/gw-fake-b',
    opts: { recursive: true, force: true, maxRetries: 5, retryDelay: 25 },
  });

  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-gw-cleanup-helper-'));
  fs.writeFileSync(path.join(realDir, 'probe.txt'), 'ok', 'utf8');
  rmTempDirSync(realDir);
  assert.equal(fs.existsSync(realDir), false);
});

test('createCleanupStack executes LIFO and isolates errors across steps', async () => {
  const hooks = [];
  const fakeT = { after: (fn) => hooks.push(fn) };
  const order = [];

  const cleanup = createCleanupStack(fakeT);
  assert.equal(hooks.length, 1);

  cleanup.add(() => {
    order.push('rm-dir');
  });
  cleanup.add(async () => {
    order.push('stop-gateway');
    throw new Error('gateway stop failed');
  });
  cleanup.add(() => {
    order.push('kill-child');
  });

  await assert.rejects(() => hooks[0](), /gateway stop failed/);
  assert.deepEqual(order, ['kill-child', 'stop-gateway', 'rm-dir']);
});

test('patchGlobals and withGlobalProps delete previously absent global keys', async () => {
  const ABSENT_KEY = '__zrGwAbsentGlobalProp__';
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false);

  const restore = patchGlobals({ [ABSENT_KEY]: { test: true } });
  assert.deepEqual(globalThis[ABSENT_KEY], { test: true });
  restore();
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false);

  await assert.rejects(
    () => withGlobalProps({ [ABSENT_KEY]: 1 }, async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, ABSENT_KEY), false);
});

test('patchGlobals rolls back earlier changes when a later property cannot be replaced', () => {
  const target = {};
  Object.defineProperty(target, 'existing', { get: () => 'original', configurable: true });
  Object.defineProperty(target, 'locked', { value: 'unchanged' });
  const before = Object.getOwnPropertyDescriptors(target);
  assert.throws(() => patchGlobals({ existing: 1, added: 2, locked: 3 }, target), TypeError);
  assert.deepEqual(Object.getOwnPropertyDescriptors(target), before);
});
