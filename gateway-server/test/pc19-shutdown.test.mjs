// PC-19 第二片：真实 SIGTERM 入口的受控 SQLite 子进程验证（零 skip，全平台必跑）。
// 挂起/超时兜底预算在 full-server.test.mjs 用 closeBudgetMs/abortStepBudgetMs 覆写覆盖。
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../dist/store/sqlite-store.js';
import { makeTmpDir } from './helpers/fixtures.mjs';

const TEST_ROOT = path.dirname(fileURLToPath(import.meta.url));
const CHILD_PATH = path.join(TEST_ROOT, 'pc19-shutdown-child.mjs');
const READY_DEADLINE_MS = 10_000;
const EXIT_FALLBACK_MS = 10_000;

function waitForReady(child, capture, deadlineMs = READY_DEADLINE_MS) {
  const startedAt = performance.now();
  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;
    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const finishResolve = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onExit = (code, signal) => {
      finishReject(new Error(
        `child exited before ready (code=${code}, signal=${signal}); stdout=${capture.stdout.slice(-400)} stderr=${capture.stderr.slice(-400)}`,
      ));
    };
    const onError = (err) => {
      finishReject(new Error(
        `child error before ready (${err.message}); stdout=${capture.stdout.slice(-400)} stderr=${capture.stderr.slice(-400)}`,
      ));
    };
    child.once('exit', onExit);
    child.once('error', onError);

    const tick = () => {
      if (settled) return;
      const match = capture.stdout.match(/PC19_CHILD_READY bytes=(\d+) net=([0-9a-f]+) sender=([0-9a-f]+) port=(\d+)/);
      if (match !== null) {
        finishResolve({ bytes: Number(match[1]), netId: match[2], senderNodeId: match[3], port: Number(match[4]) });
        return;
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        onExit(child.exitCode, child.signalCode);
        return;
      }
      if (performance.now() - startedAt > deadlineMs) {
        finishReject(new Error(`child not ready within ${deadlineMs}ms; stdout=${capture.stdout.slice(-400)} stderr=${capture.stderr.slice(-400)}`));
        return;
      }
      timer = setTimeout(tick, 20);
    };
    tick();
  });
}

function waitForExit(child, capture) {
  return new Promise((resolve) => {
    const startedAt = performance.now();
    const fallback = setTimeout(() => {
      capture.fallbackKilled = true;
      child.kill('SIGKILL');
    }, EXIT_FALLBACK_MS);
    child.once('exit', (code, signal) => {
      clearTimeout(fallback);
      resolve({ code, signal, wallMs: performance.now() - startedAt, ...capture });
    });
  });
}

describe('PC-19 第二片：真实 SIGTERM 子进程（SQLite os.tmpdir 零 skip）', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  test('正常 SIGTERM：真实主入口组装退出 0，重开 SQLite 读回末批累计', async (t) => {
    const dataDir = makeTmpDir('zr-pc19-sd-');
    dirs.push(dataDir);
    const child = spawn(process.execPath, ['--experimental-sqlite', CHILD_PATH], {
      env: {
        ...process.env,
        ZR_GATEWAY_PORT: '0',
        ZR_GATEWAY_UDP_ALT_PORT: '0',
        ZR_GATEWAY_DATA_DIR: dataDir,
        ZR_GATEWAY_ADMIN_USER: 'pc19sd-admin@local',
        ZR_GATEWAY_ADMIN_PASSWORD: 'pc19sd-admin-pass',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    });
    const capture = { stdout: '', stderr: '', fallbackKilled: false };
    child.stdout.on('data', (d) => { capture.stdout += d; });
    child.stderr.on('data', (d) => { capture.stderr += d; });

    const ready = await waitForReady(child, capture);
    assert.ok(ready.port > 0, `子进程必须回传内核分配的实际监听端口，实际 ${ready.port}`);
    child.kill('SIGTERM');
    const outcome = await waitForExit(child, capture);
    assert.equal(outcome.fallbackKilled, false, '正常关停必须在兜底 deadline 内自行退出');
    assert.equal(outcome.signal, null);
    assert.equal(outcome.code, 0, `stderr=${capture.stderr.slice(0, 400)}`);

    const reopened = new SqliteStore({ path: path.join(dataDir, 'gateway.sqlite') });
    try {
      const members = await reopened.listMembers(ready.netId);
      const sender = members.find((m) => m.nodeId === ready.senderNodeId);
      assert.ok(sender, `发送者 ${ready.senderNodeId} 应在成员表中`);
      assert.equal(sender.cumulativeRelayBytes, ready.bytes, '末批必须已落库');
      assert.ok(sender.lastSeenAt !== null, '末批应携带 lastSeenAt');
    } finally {
      await reopened.close();
    }
  });

  test('子进程提前崩溃时 waitForReady 立即拒绝而不空等超时', async (t) => {
    const child = spawn(process.execPath, ['-e', 'console.error("simulated crash"); process.exit(2);'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGKILL'); } catch {}
      }
    });
    const capture = { stdout: '', stderr: '', fallbackKilled: false };
    child.stdout.on('data', (d) => { capture.stdout += d; });
    child.stderr.on('data', (d) => { capture.stderr += d; });

    const startedAt = performance.now();
    await assert.rejects(
      () => waitForReady(child, capture, READY_DEADLINE_MS),
      /child exited before ready \(code=2, signal=null\)/,
    );
    const elapsedMs = performance.now() - startedAt;
    assert.ok(elapsedMs < 1000, `子进程提前崩溃应在 1000ms 内快速失败，实际 ${elapsedMs.toFixed(1)}ms`);
  });
});
