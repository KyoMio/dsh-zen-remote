/* dsh-zen-remote · T17b/T17b-fix gateway EADDRINUSE same-port retry
 *
 * A row reload (a settings save touching a restart-required field) asks the
 * OLD gateway child to exit and spawns the new one immediately — so the new
 * child's first listen attempt can hit EADDRINUSE against the port the dying
 * process has not released yet. The old first-error jump to port+1 stranded
 * the new child on a port nothing else targets (admin API and push kept
 * pointing at the configured port). This file boots the REAL gateway child
 * (test/util.cjs) against a placeholder that holds the configured port and
 * pins the contract: the gateway logs the same-port retry, keeps retrying
 * while the port stays busy, and after the port is freed ends up listening
 * exactly there — the log's final port is the configured one, and the
 * loopback admin API answers on it.
 *
 * T17b-fix: the port is NOT freed on a fixed timer — a slow machine could
 * take longer than the delay to reach the first listen attempt, the port
 * would already be free, and the retry path would never execute at all.
 * Instead the test waits for the gateway's own `port N busy, retrying` log
 * line (the observable proof the retry path ran) and only then frees the
 * port, so the scenario holds at any machine speed.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const net = require('node:net')
const { createCleanupStack } = require('./helpers/cleanup.cjs')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { startGateway, startGatewayAt, request, stopAll, parseListeningPort, createStdioCapture } = require('./util.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return
    await sleep(50)
  }
  assert.ok(fn(), message)
}

test('T17b: a port freed inside the retry window is rebound on the ORIGINAL port', async (t) => {
  // System-assigned so parallel test-run copies cannot collide. The blocker
  // binds port 0 directly (the port the gateway must end up on); the upstream
  // port is never dialled by this test, it just needs a bound port number.
  const cleanup = createCleanupStack(t)
  const dummyTarget = net.createServer(() => {})
  await new Promise((resolve, reject) => { dummyTarget.on('error', reject); dummyTarget.listen(0, '127.0.0.1', resolve) })
  cleanup.add(() => new Promise((resolve) => dummyTarget.close(() => resolve())))
  const TARGET_PORT = dummyTarget.address().port
  // Hold the configured port, start the gateway behind it: the first listen
  // attempt must hit EADDRINUSE and enter the same-port retry loop.
  const blocker = net.createServer(() => {})
  await new Promise((resolve, reject) => { blocker.on('error', reject); blocker.listen(0, '127.0.0.1', resolve) })
  cleanup.add(() => new Promise((resolve) => blocker.close(() => resolve())))
  const PORT = blocker.address().port
  const gw = startGateway(PORT, TARGET_PORT)
  cleanup.add(() => stopAll(null, gw.child))
  try {
    // Free the port only after the retry is OBSERVED: this line is the
    // gateway's own announcement that it is inside the retry loop (one line
    // per 200ms attempt), so the release cannot race the first attempt.
    await waitFor(
      () => gw.logs().includes(`port ${PORT} busy, retrying`),
      8000,
      'the gateway hit EADDRINUSE and logged the same-port retry, logs: ' + gw.logs(),
    )
    await new Promise((resolve) => blocker.close(resolve))

    // gw.ready resolves when "[lan-gate] listening" appears (4s cap; the
    // next retry is at most 200ms away).
    await gw.ready
    const logs = gw.logs()
    assert.ok(
      logs.includes(`port ${PORT} busy, retrying`),
      'the retry log line appeared, logs: ' + logs,
    )
    assert.ok(
      logs.includes('listening on 127.0.0.1:' + PORT),
      'the gateway ended up on the ORIGINAL port, logs: ' + logs,
    )
    assert.ok(
      !logs.includes('falling back to port'),
      'the retry window absorbed the wait; no port walk happened, logs: ' + logs,
    )
    const res = await request(PORT, { path: '/lan-gate/status' })
    assert.strictEqual(res.status, 200)
    assert.strictEqual(JSON.parse(res.body).port, PORT)
  } finally {
    try { blocker.close(() => {}) } catch (e) {}
    try { dummyTarget.close(() => {}) } catch (e) {}
    await stopAll(null, gw.child)
  }
})

test('T9: gateway writes bound listening port to lan-gate-runtime.json and removes it on clean shutdown', async (t) => {
  const cleanup = createCleanupStack(t)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-runtime-port-'))
  cleanup.rmTempDir(home)
  const dummyTarget = net.createServer(() => {})
  await new Promise((resolve) => dummyTarget.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => new Promise((resolve) => dummyTarget.close(resolve)))
  const targetPort = dummyTarget.address().port
  const gw = startGatewayAt(home, 0, targetPort)
  try {
    const boundPort = await gw.ready
    assert.ok(boundPort > 0)
    const runtimeFile = path.join(home, 'lan-gate-runtime.json')
    assert.strictEqual(fs.existsSync(runtimeFile), true, 'gateway must write lan-gate-runtime.json with actual bound port')
    const meta = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'))
    assert.strictEqual(meta.port, boundPort)
    assert.strictEqual(meta.pid, gw.child.pid)
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(runtimeFile).mode & 0o777, 0o600)
    }
  } finally {
    await stopAll(null, gw.child)
  }
})

test('parseListeningPort waits for the full line: a port split across chunks is never truncated', () => {
  const first = '[lan-gate] listening on 127.0.0.1:532'
  assert.strictEqual(parseListeningPort(first), null, 'a chunk that stops mid-port yields no port yet')
  assert.strictEqual(
    parseListeningPort(first + '97 (pwa=on, auth=pairing)\n'),
    53297,
    'the completed line parses the full 53297 port, not the truncated 532',
  )
  assert.strictEqual(parseListeningPort('[lan-gate] gateway starting on port 53297\n'), null, 'other lines never match')
})

test('createStdioCapture parses stdout and stderr independently: an interleaved stderr line cannot truncate or hide the port', () => {
  const child = { stdout: new EventEmitter(), stderr: new EventEmitter() }
  const capture = createStdioCapture(child)
  child.stdout.emit('data', '[lan-gate] listening on 127.0.0.1:532')
  child.stderr.emit('data', 'at startup (fixture.js:1:2)\n')
  assert.strictEqual(capture.port(), null, 'the stderr line must not complete or truncate the split stdout line')
  child.stdout.emit('data', '97 (pwa=on, auth=pairing)\n')
  assert.strictEqual(capture.port(), 53297, 'the port is parsed from the completed stdout line')
  assert.ok(capture.logs().includes('at startup (fixture.js:1:2)'), 'logs() keeps the merged diagnostic stream')
  assert.ok(capture.logs().includes('listening on 127.0.0.1:532'), 'and the stdout prefix before the stderr interleave')
  assert.ok(capture.logs().includes('97 (pwa=on, auth=pairing)'), 'and the stdout remainder after it')
})
