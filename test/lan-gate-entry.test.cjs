/* dsh-zen-remote · lan-gate entry (lan-gate.mjs): port resolution, env isolation & disposal */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { mainEntryGatewayConfig } = require('./util.cjs')

const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-lan-gate-entry-'))
process.env.DSH_HOME = TEMP_HOME
process.on('exit', () => { try { fs.rmSync(TEMP_HOME, { recursive: true, force: true }) } catch { /* best effort */ } })

const FLUSH = () => new Promise((resolve) => setImmediate(resolve))
const loadEntry = () => import('../lan-gate.mjs')

async function spawnWith({ env = {}, config, webServerPort, webServer }) {
  const saved = { ...process.env }
  for (const key of [
    'LAN_GATE_TARGET_HOST',
    'LAN_GATE_TARGET_PORT',
    'LAN_GATE_TARGET_PROTOCOL',
    'LAN_GATE_HOSTED_GRANT_VERIFY_URL',
    'LAN_GATE_UPSTREAM_TOKEN_URL',
    'LAN_GATE_VAPID_SUBJECT',
    'LAN_GATE_VAPID_SUBJECT_EXPLICIT',
  ]) delete process.env[key]
  Object.assign(process.env, env)
  const spawned = []
  const resolvedWebServer = webServer !== undefined
    ? webServer
    : (webServerPort === undefined ? undefined : { port: webServerPort })
  const ctx = {
    webServer: resolvedWebServer,
    get() { return undefined },
    connection: { authenticatedUrl: (url) => `${url}?token=t` },
    effect(fn) { fn(); return () => {} },
    subprocess: {
      resolveExecutable: async () => process.execPath,
      spawn(opts) {
        spawned.push(opts)
        return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
      },
    },
  }
  try {
    const entry = await loadEntry()
    entry.apply(ctx, config)
    await FLUSH()
    assert.equal(spawned.length, 1, 'entry must spawn the gateway child exactly once')
    return { opts: spawned[0], hostEnvAfter: { ...process.env } }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
    Object.assign(process.env, saved)
  }
}

/** Fake ctx whose resolveExecutable hands out a manually-resolved promise. */
function makeDisposableCtx() {
  let resolveExecutable
  const spawned = []
  const terminated = []
  const disposers = []
  const ctx = {
    get: () => undefined,
    webServer: { port: 3999 },
    connection: { authenticatedUrl: (url) => `${url}?token=t` },
    effect(fn) { disposers.push(fn()) },
    subprocess: {
      resolveExecutable: () => new Promise((resolve) => { resolveExecutable = resolve }),
      spawn(opts) {
        const handle = {
          opts,
          terminate() { terminated.push(1) },
          done: Promise.resolve({ exitCode: 0, signal: null }),
        }
        spawned.push(handle)
        return handle
      },
    },
  }
  return {
    ctx,
    spawned,
    terminated,
    resolveExecutable: (value) => resolveExecutable(value),
    dispose: () => { for (const d of disposers) d() },
  }
}

test('lan-gate: inject declares webServer (the port is a required fact)', async () => {
  const entry = await loadEntry()
  assert.deepEqual(entry.inject, ['subprocess', 'connection', 'webServer'])
})

test('lan-gate: forwards to ctx.webServer.port when nothing overrides it', async () => {
  const { opts } = await spawnWith({ webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, '3999')
  assert.equal(opts.env.LAN_GATE_TARGET_PROTOCOL, 'http:')
  assert.ok(opts.env.LAN_GATE_UPSTREAM_TOKEN_URL.includes('127.0.0.1:3999'))
})

test('lan-gate: webServer absent or port undefined falls back to 3080', async () => {
  const { opts } = await spawnWith({ webServerPort: undefined })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, undefined, 'no variable invented for the child')
  assert.ok(opts.env.LAN_GATE_UPSTREAM_TOKEN_URL.includes('127.0.0.1:3080'))
})

test('lan-gate: re-resolution gives a legal env var its say again, an illegal one none', async () => {
  const { opts } = await spawnWith({ env: { LAN_GATE_TARGET_PORT: '3998' }, config: { targetPort: 3996 }, webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, '3998', 'a legal env var wins at the resolver again')

  const illegal = await spawnWith({ env: { LAN_GATE_TARGET_PORT: 'xyz' }, config: { targetPort: 3996 }, webServerPort: 3999 })
  assert.equal(illegal.opts.env.LAN_GATE_TARGET_PORT, '3996', 'an illegal env value is skipped; the config value stands')
})

test('lan-gate: an illegal LAN_GATE_TARGET_PORT falls back to the host port', async () => {
  const { opts } = await spawnWith({ env: { LAN_GATE_TARGET_PORT: 'xyz' }, webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, '3999')
  assert.ok(opts.env.LAN_GATE_UPSTREAM_TOKEN_URL.includes('127.0.0.1:3999'))
})

test('lan-gate: a standalone row port re-resolves against the env (same as push)', async () => {
  const { opts } = await spawnWith({ env: { LAN_GATE_PORT: '5000' }, config: { port: 4000 }, webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_PORT, '5000')
})

test('lan-gate: undefined resolved values delete the child env var instead of leaking the host value', async () => {
  const { opts } = await spawnWith({ env: { LAN_GATE_TARGET_PORT: 'xyz' } })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, undefined)
})

test('lan-gate: relaySecret overrides the host env, absence deletes the variable', async () => {
  const minted = await spawnWith({ env: { LAN_GATE_RELAY_SECRET: 'host-forged' }, config: { relaySecret: 'a'.repeat(64) }, webServerPort: 3999 })
  assert.equal(minted.opts.env.LAN_GATE_RELAY_SECRET, 'a'.repeat(64), 'the plugin-minted secret wins, never the host env')

  const absent = await spawnWith({ env: { LAN_GATE_RELAY_SECRET: 'stale' }, config: {}, webServerPort: 3999 })
  assert.equal(absent.opts.env.LAN_GATE_RELAY_SECRET, undefined, 'no config secret means the variable is gone from the child')
})

test('lan-gate: cordis config beats the host port', async () => {
  const { opts } = await spawnWith({ config: { targetPort: 3997 }, webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_TARGET_PORT, '3997')
  assert.ok(opts.env.LAN_GATE_UPSTREAM_TOKEN_URL.includes('127.0.0.1:3997'))
})

test('lan-gate: the host process.env is never written', async () => {
  const { hostEnvAfter } = await spawnWith({ config: { targetPort: 3997, host: '127.0.0.1' }, webServerPort: 3999 })
  assert.equal(hostEnvAfter.LAN_GATE_TARGET_PORT, undefined, 'host env must stay untouched')
  assert.equal(hostEnvAfter.LAN_GATE_HOST, undefined, 'config translation stays in the child copy')
})

test('lan-gate: config variables reach the child env copy', async () => {
  const { opts } = await spawnWith({ config: { host: '0.0.0.0' }, webServerPort: 3999 })
  assert.equal(opts.env.LAN_GATE_HOST, '0.0.0.0')
})

test('lan-gate: passes the built-in VAPID default as non-explicit and user config as explicit', async () => {
  const builtIn = await spawnWith({ webServerPort: 3999 })
  assert.equal(builtIn.opts.env.LAN_GATE_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(builtIn.opts.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '0')

  const fromRow = await spawnWith({ config: { vapidSubject: 'mailto:owner@example.com' }, webServerPort: 3999 })
  assert.equal(fromRow.opts.env.LAN_GATE_VAPID_SUBJECT, 'mailto:owner@example.com')
  assert.equal(fromRow.opts.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '1')

  const fromEnv = await spawnWith({ env: { LAN_GATE_VAPID_SUBJECT: 'mailto:env@example.com' }, webServerPort: 3999 })
  assert.equal(fromEnv.opts.env.LAN_GATE_VAPID_SUBJECT, 'mailto:env@example.com')
  assert.equal(fromEnv.opts.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '1')
})

test('KMN-39: a main-entry spread config keeps the real VAPID source in the child env', async () => {
  const builtIn = await mainEntryGatewayConfig({})
  const builtInSpawn = await spawnWith({ config: builtIn, webServerPort: 3999 })
  assert.equal(builtInSpawn.opts.env.LAN_GATE_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(
    builtInSpawn.opts.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT,
    '0',
    'the spread snapshot must not turn the built-in default into an explicit row value',
  )

  const explicit = await mainEntryGatewayConfig({ vapidSubject: 'mailto:support@zen-remote.com' })
  const explicitSpawn = await spawnWith({ config: explicit, webServerPort: 3999 })
  assert.equal(explicitSpawn.opts.env.LAN_GATE_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(
    explicitSpawn.opts.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT,
    '1',
    'an explicit row value identical to the default stays explicit',
  )
})

test('KMN-39: deferStart reads the live VAPID value and source when the child finally starts', async () => {
  const row = {}
  const gatewayConfig = await mainEntryGatewayConfig(row)
  const spawned = []
  let control
  const ctx = {
    webServer: { port: 3999 },
    get() { return undefined },
    connection: { authenticatedUrl: (url) => `${url}?token=t` },
    effect(fn) { fn(); return () => {} },
    subprocess: {
      resolveExecutable: async () => process.execPath,
      spawn(opts) {
        spawned.push(opts)
        return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
      },
    },
  }
  Object.defineProperty(gatewayConfig, 'deferStart', { value: true, enumerable: false })
  Object.defineProperty(gatewayConfig, 'onGatewayControl', {
    value: (ctrl) => { control = ctrl },
    enumerable: false,
  })
  const entry = await loadEntry()
  entry.apply(ctx, gatewayConfig)
  await FLUSH()
  assert.equal(spawned.length, 0, 'deferStart must not spawn before the control call')

  row.vapidSubject = 'mailto:late@example.com'
  control.ensureStarted()
  await FLUSH()
  await FLUSH()
  assert.equal(spawned.length, 1)
  assert.equal(spawned[0].env.LAN_GATE_VAPID_SUBJECT, 'mailto:late@example.com', 'the delayed child sees the current value')
  assert.equal(spawned[0].env.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '1', 'and the current source')
})

test('lan-gate: Windows .cmd/.bat wrapper from resolveExecutable falls back to real binary with ELECTRON_RUN_AS_NODE=1', async () => {
  const spawned = []
  const ctx = {
    webServer: { port: 3999 },
    get() { return undefined },
    connection: { authenticatedUrl: (url) => `${url}?token=t` },
    effect(fn) { fn(); return () => {} },
    subprocess: {
      resolveExecutable: async () => 'C:\\Program Files\\DeepSeek Harness\\resources\\runtime\\bin\\node.cmd',
      spawn(opts) {
        spawned.push(opts)
        return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
      },
    },
  }
  const entry = await loadEntry()
  entry.apply(ctx, {})
  await FLUSH()
  assert.equal(spawned.length, 1)
  assert.ok(!spawned[0].argv[0].endsWith('.cmd'), 'must not pass .cmd batch file to CreateProcessW')
  assert.equal(spawned[0].argv[0], process.env.DSH_DESKTOP_NODE_EXECUTABLE || process.execPath)
  assert.equal(spawned[0].env.ELECTRON_RUN_AS_NODE, '1')
})

test('disposing while the executable resolves must leave no orphan child', async () => {
  const entry = await loadEntry()
  const t = makeDisposableCtx()
  entry.apply(t.ctx, {})
  t.dispose()
  t.resolveExecutable('/node')
  await FLUSH()
  assert.equal(t.spawned.length, 0, 'spawn must not happen after the row was disposed')
  assert.equal(t.terminated.length, 0, 'nothing was ever spawned, so nothing to terminate')
})

test('a normal dispose after the child spawned still terminates it', async () => {
  const entry = await loadEntry()
  const t = makeDisposableCtx()
  entry.apply(t.ctx, {})
  t.resolveExecutable('/node')
  await FLUSH()
  assert.equal(t.spawned.length, 1)
  t.dispose()
  assert.equal(t.terminated.length, 1, 'the running gateway child is terminated')
})

test('a resolved config value overrides even a stale or illegal host env var', async () => {
  const entry = await loadEntry()
  const saved = process.env.LAN_GATE_PORT
  process.env.LAN_GATE_PORT = 'abc'
  try {
    const overridden = makeDisposableCtx()
    entry.apply(overridden.ctx, { port: 4000 })
    overridden.resolveExecutable('/node')
    await FLUSH()
    assert.equal(overridden.spawned.length, 1)
    assert.equal(overridden.spawned[0].opts.env.LAN_GATE_PORT, '4000', 'the resolved value must replace the env var, not bow to it')

    const passthrough = makeDisposableCtx()
    entry.apply(passthrough.ctx, {})
    passthrough.resolveExecutable('/node')
    await FLUSH()
    assert.equal(passthrough.spawned[0].opts.env.LAN_GATE_PORT, '3088', 'an illegal env value is skipped by the resolver; the child gets the default')
  } finally {
    if (saved === undefined) delete process.env.LAN_GATE_PORT
    else process.env.LAN_GATE_PORT = saved
  }
})

test('D23-3: resolveUpstreamTokenUrl prefers authenticatedUrl and filters webserver/entry-url entries', async () => {
  const { resolveUpstreamTokenUrl } = await import('../lib/upstream-token.js')
  const ws = { port: 3999 }

  // 1. Legacy host (0.1.2 ~ 0.2.2-rc.1): authenticatedUrl wins without emitting.
  let emitted = 0
  const legacyUrl = resolveUpstreamTokenUrl({
    connection: { authenticatedUrl: (base) => `${base}?token=legacy` },
    emit: () => { emitted += 1 },
  }, ws, 'http://127.0.0.1:3999')
  assert.equal(legacyUrl, 'http://127.0.0.1:3999?token=legacy')
  assert.equal(emitted, 0)

  // 2. DSH >=0.2.2-rc.2: emits webserver/entry-url with webServer as thisArg and filters candidates.
  let seenThis
  let seenBase
  const resolved = resolveUpstreamTokenUrl({
    connection: {},
    emit(thisArg, event, baseUrl, entries) {
      seenThis = thisArg
      seenBase = baseUrl
      assert.equal(event, 'webserver/entry-url')
      entries.push(
        null,
        { url: 123 },
        { url: 'not a valid url' },
        { url: 'http://evil.example:3999/?token=wrong-origin' },
        { url: 'http://127.0.0.1:3999/other?token=wrong-path' },
        { url: 'http://127.0.0.1:3999/' },
        { url: 'http://127.0.0.1:3999/?token=' },
        { url: 'http://127.0.0.1:3999/?token=a&token=b' },
        { label: 'dsh web', url: 'http://127.0.0.1:3999/?token=good-tok&open=1', open: true },
        { label: 'second', url: 'http://127.0.0.1:3999/?token=second-tok' },
      )
    },
  }, ws, 'http://127.0.0.1:3999')
  assert.equal(seenThis, ws)
  assert.equal(seenBase, 'http://127.0.0.1:3999')
  assert.equal(resolved, 'http://127.0.0.1:3999/?token=good-tok&open=1')
})

test('D23-3: lan-gate awaits loader.await() when webserver/entry-url is registered asynchronously and aborts if disposed during wait', async () => {
  const entry = await loadEntry()
  const savedToken = process.env.LAN_GATE_UPSTREAM_TOKEN_URL
  delete process.env.LAN_GATE_UPSTREAM_TOKEN_URL
  try {
    // Case A: host-authentication-token registers webserver/entry-url before loader.await() resolves.
    let resolveLoader
    let resolveExecCalls = 0
    let listenerRegistered = false
    const spawned = []
    const ws = { port: 3999, protocol: 'http:', host: '127.0.0.1' }
    const ctx = {
      webServer: ws,
      connection: {},
      get: (name) => (name === 'loader' ? { await: () => new Promise((r) => { resolveLoader = r }) } : undefined),
      emit(thisArg, event, baseUrl, entries) {
        if (thisArg === ws && event === 'webserver/entry-url' && listenerRegistered) {
          entries.push({ label: 'dsh web', url: `${baseUrl}/?token=late-token`, open: true })
        }
      },
      effect(fn) { return fn() },
      subprocess: {
        resolveExecutable: async () => { resolveExecCalls += 1; return process.execPath },
        spawn(opts) {
          spawned.push(opts)
          return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
        },
      },
    }

    // apply() stays synchronous and does not spawn while loader.await() is pending.
    entry.apply(ctx, {})
    await FLUSH()
    assert.equal(spawned.length, 0)
    assert.equal(resolveExecCalls, 0)

    listenerRegistered = true
    resolveLoader()
    await FLUSH()
    await FLUSH()
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0].env.LAN_GATE_UPSTREAM_TOKEN_URL, 'http://127.0.0.1:3999/?token=late-token')

    // Case B: disposed while loader.await() is pending -> never resolves executable or spawns.
    let resolveLoaderB
    let execCalledB = 0
    const spawnedB = []
    const disposersB = []
    const ctxB = {
      webServer: ws,
      connection: {},
      get: (name) => (name === 'loader' ? { await: () => new Promise((r) => { resolveLoaderB = r }) } : undefined),
      emit() {},
      effect(fn) { disposersB.push(fn()) },
      subprocess: {
        resolveExecutable: async () => { execCalledB += 1; return process.execPath },
        spawn(opts) {
          spawnedB.push(opts)
          return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
        },
      },
    }
    entry.apply(ctxB, {})
    await FLUSH()
    for (const d of disposersB) d()
    resolveLoaderB()
    await FLUSH()
    assert.equal(execCalledB, 0, 'disposed during loader.await() must abort before resolveExecutable')
    assert.equal(spawnedB.length, 0, 'disposed during loader.await() must never spawn')

    // Case C: 0.2.2-rc.2+ host with no token entry logs one warning.
    const warns = []
    const spawnedC = []
    const ctxC = {
      webServer: ws,
      connection: {},
      logger: { warn: (...args) => warns.push(args) },
      get: (name) => (name === 'loader' ? { await: () => Promise.resolve() } : undefined),
      emit() {},
      effect(fn) { return fn() },
      subprocess: {
        resolveExecutable: async () => process.execPath,
        spawn(opts) {
          spawnedC.push(opts)
          return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
        },
      },
    }
    entry.apply(ctxC, {})
    await FLUSH()
    await FLUSH()
    assert.equal(spawnedC.length, 1)
    assert.equal(spawnedC[0].env.LAN_GATE_UPSTREAM_TOKEN_URL, undefined)
    assert.equal(warns.length, 1)
    assert.match(String(warns[0][0]), /webserver\/entry-url/)
  } finally {
    if (savedToken === undefined) delete process.env.LAN_GATE_UPSTREAM_TOKEN_URL
    else process.env.LAN_GATE_UPSTREAM_TOKEN_URL = savedToken
  }
})

test('M23: stale handle exit and delayed stdout drain never emit events for a superseded generation', async () => {
  const entry = await loadEntry()
  const timers = []
  const events = []
  const ports = []
  const handles = []
  let control
  let resolveExecutable
  const makeCollector = () => {
    let pending = ''
    return {
      push(text) { pending = text },
      readFrom(offset) {
        if (offset > 0 || pending === '') return { text: '', nextOffset: offset }
        const text = pending
        pending = ''
        return { text, nextOffset: offset + text.length }
      },
    }
  }
  const ctx = {
    webServer: { port: 3999 },
    connection: { authenticatedUrl: (url) => `${url}?token=t` },
    get(name) {
      return name === 'timer' ? { timeout(fn, ms) { timers.push({ fn, ms, generation: handles.length }) } } : undefined
    },
    effect(fn) { return fn() },
    subprocess: {
      resolveExecutable: () => new Promise((resolve) => { resolveExecutable = resolve }),
      spawn() {
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        const handle = {
          collected: { stdout: makeCollector(), stderr: makeCollector() },
          terminate() {},
          done,
          resolveDone,
        }
        handles.push(handle)
        return handle
      },
    },
  }
  entry.apply(ctx, {
    onGatewayControl(ctrl) { control = ctrl },
    gatewayEvent(event, detail) { events.push({ event, detail }) },
    onGatewayPort(port, gen) { ports.push({ port, gen }) },
  })
  resolveExecutable(process.execPath)
  await FLUSH()
  await FLUSH()
  assert.equal(handles.length, 1)
  assert.deepEqual(events.map((e) => [e.event, e.detail.generation]), [['spawn', 1]])

  control.ensureStarted({ hosted: true })
  resolveExecutable(process.execPath)
  await FLUSH()
  await FLUSH()
  assert.equal(handles.length, 2)
  assert.deepEqual(events.map((e) => [e.event, e.detail.generation]), [['spawn', 1], ['exit', 1], ['spawn', 3]])

  // A delayed exit from the old handle must not emit an event for generation 1 again.
  handles[0].resolveDone({ exitCode: 0, signal: null })
  await FLUSH()
  await FLUSH()
  assert.deepEqual(events.map((e) => [e.event, e.detail.generation]), [['spawn', 1], ['exit', 1], ['spawn', 3]])

  // Old generation stdout drain must be ignored; the active handle still reports its port.
  handles[0].collected.stdout.push('[lan-gate] listening on 127.0.0.1:4444\n')
  const oldDrains = timers.filter((t) => t.generation === 1)
  for (const t of oldDrains) t.fn()
  assert.deepEqual(ports, [], 'stale stdout output must not report a port')

  handles[1].collected.stdout.push('[lan-gate] listening on 127.0.0.1:5555\n')
  const newDrains = timers.filter((t) => t.generation === 2)
  for (const t of newDrains) t.fn()
  assert.deepEqual(ports, [{ port: 5555, gen: 3 }])
})

test('lan-gate: resolves std:timer first (DSH >=0.4), falls back to legacy timer, and skips safely when absent', async () => {
  const entry = await loadEntry()
  const runCase = async (getService, listeningPort) => {
    const ports = []
    let stdoutPending = ''
    const makeCollector = (isStdout) => ({
      readFrom(offset) {
        if (!isStdout || offset > 0 || stdoutPending === '') return { text: '', nextOffset: offset }
        const text = stdoutPending
        stdoutPending = ''
        return { text, nextOffset: offset + text.length }
      },
    })
    const ctx = {
      webServer: { port: 3999 },
      connection: { authenticatedUrl: (url) => `${url}?token=t` },
      get: getService,
      effect(fn) { return fn() },
      subprocess: {
        resolveExecutable: async () => process.execPath,
        spawn() {
          return {
            collected: { stdout: makeCollector(true), stderr: makeCollector(false) },
            terminate() {},
            done: new Promise(() => {}),
          }
        },
      },
    }
    entry.apply(ctx, {
      onGatewayPort(port, gen) { ports.push({ port, gen }) },
    })
    await FLUSH()
    await FLUSH()
    if (listeningPort !== undefined) {
      stdoutPending = `[lan-gate] listening on 127.0.0.1:${listeningPort}\n`
    }
    return { ports }
  }

  // 1. DSH 0.4+ host: only std:timer is provided.
  const stdOnlyCalls = []
  const stdOnly = await runCase(
    (name) => (name === 'std:timer' ? { timeout(fn, ms) { stdOnlyCalls.push({ fn, ms }) } } : undefined),
    41234,
  )
  assert.deepEqual(stdOnlyCalls.map((t) => t.ms), [1500, 4500], 'std:timer must schedule 1500ms and 4500ms drainOnce polls')
  for (const t of stdOnlyCalls) t.fn()
  assert.deepEqual(stdOnly.ports, [{ port: 41234, gen: 1 }], 'std:timer drain must trigger onGatewayPort')

  // 2. Legacy DSH host (0.1.7–0.3.x): only timer is provided.
  const legacyOnlyCalls = []
  const legacyOnly = await runCase(
    (name) => (name === 'timer' ? { timeout(fn, ms) { legacyOnlyCalls.push({ fn, ms }) } } : undefined),
    42345,
  )
  assert.deepEqual(legacyOnlyCalls.map((t) => t.ms), [1500, 4500], 'legacy timer fallback must schedule 1500ms and 4500ms polls')
  for (const t of legacyOnlyCalls) t.fn()
  assert.deepEqual(legacyOnly.ports, [{ port: 42345, gen: 1 }], 'legacy timer fallback must trigger onGatewayPort')

  // 3. Both std:timer and timer present: std:timer wins without duplicate scheduling.
  const bothStdCalls = []
  const bothLegacyCalls = []
  const both = await runCase((name) => {
    if (name === 'std:timer') return { timeout(fn, ms) { bothStdCalls.push({ fn, ms }) } }
    if (name === 'timer') return { timeout(fn, ms) { bothLegacyCalls.push({ fn, ms }) } }
    return undefined
  }, 43456)
  assert.deepEqual(bothStdCalls.map((t) => t.ms), [1500, 4500], 'std:timer must take precedence when both keys exist')
  assert.deepEqual(bothLegacyCalls, [], 'legacy timer must not be scheduled when std:timer is present')
  for (const t of bothStdCalls) t.fn()
  assert.deepEqual(both.ports, [{ port: 43456, gen: 1 }])

  // 4. std:timer returns null: falls back to legacy timer.
  const nullFallbackCalls = []
  const nullFallback = await runCase((name) => {
    if (name === 'std:timer') return null
    if (name === 'timer') return { timeout(fn, ms) { nullFallbackCalls.push({ fn, ms }) } }
    return undefined
  }, 44567)
  assert.deepEqual(nullFallbackCalls.map((t) => t.ms), [1500, 4500], 'null std:timer must fall back to legacy timer')
  for (const t of nullFallbackCalls) t.fn()
  assert.deepEqual(nullFallback.ports, [{ port: 44567, gen: 1 }])

  // 5. Neither std:timer nor timer is provided: safely skips polling without throwing.
  const absent = await runCase(() => undefined, 45678)
  assert.deepEqual(absent.ports, [], 'absent timer must skip polling safely without reporting a port')
})

test('lan-gate: exports LAN_GATE_TARGET_HOST and LAN_GATE_TARGET_PROTOCOL for IPv4, IPv6, wildcard, and HTTPS upstreams', async () => {
  // Missing webServer (0.1.7 compatibility) must not inject target env vars, so
  // lan-gate-server.cjs can still read targetHost from lan-gate.config.json.
  const absent = await spawnWith({ webServer: undefined })
  assert.equal(absent.opts.env.LAN_GATE_TARGET_HOST, undefined, 'no host invented without ctx.webServer')
  assert.equal(absent.opts.env.LAN_GATE_TARGET_PROTOCOL, undefined, 'no protocol invented without ctx.webServer')
  assert.equal(absent.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'http://127.0.0.1:3080?token=t')

  // A webServer without a declared host leaves the env var for the config file.
  const noHost = await spawnWith({ webServer: { port: 3999, protocol: 'http:' } })
  assert.equal(noHost.opts.env.LAN_GATE_TARGET_HOST, undefined)
  assert.equal(noHost.opts.env.LAN_GATE_TARGET_PROTOCOL, 'http:')
  assert.equal(noHost.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'http://127.0.0.1:3999?token=t')

  // IPv4 wildcard binds normalize to 127.0.0.1
  for (const wildcard of ['0.0.0.0', '*']) {
    const res = await spawnWith({ webServer: { host: wildcard, port: 3999, protocol: 'http:' } })
    assert.equal(res.opts.env.LAN_GATE_TARGET_HOST, '127.0.0.1', `IPv4 wildcard ${JSON.stringify(wildcard)}`)
    assert.equal(res.opts.env.LAN_GATE_TARGET_PROTOCOL, 'http:')
    assert.equal(res.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'http://127.0.0.1:3999?token=t')
  }

  // IPv6 wildcard binds normalize to ::1
  for (const wildcard of ['::', '[::]', '::0', '0:0:0:0:0:0:0:0']) {
    const res = await spawnWith({ webServer: { host: wildcard, port: 3999, protocol: 'http:' } })
    assert.equal(res.opts.env.LAN_GATE_TARGET_HOST, '::1', `IPv6 wildcard ${JSON.stringify(wildcard)}`)
    assert.equal(res.opts.env.LAN_GATE_TARGET_PROTOCOL, 'http:')
    assert.equal(res.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'http://[::1]:3999?token=t')
  }

  // Concrete non-loopback IPv4 over HTTPS
  const ipv4Https = await spawnWith({
    webServer: { host: '192.168.1.50', port: 3443, protocol: 'https:' },
  })
  assert.equal(ipv4Https.opts.env.LAN_GATE_TARGET_HOST, '192.168.1.50')
  assert.equal(ipv4Https.opts.env.LAN_GATE_TARGET_PROTOCOL, 'https:')
  assert.equal(ipv4Https.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'https://192.168.1.50:3443?token=t')

  // Explicit target env vars keep priority over the probed webServer values
  const explicitEnv = await spawnWith({
    env: { LAN_GATE_TARGET_HOST: 'custom.example', LAN_GATE_TARGET_PROTOCOL: 'https:' },
    webServer: { host: '192.168.1.50', port: 3443, protocol: 'http:' },
  })
  assert.equal(explicitEnv.opts.env.LAN_GATE_TARGET_HOST, 'custom.example')
  assert.equal(explicitEnv.opts.env.LAN_GATE_TARGET_PROTOCOL, 'https:')
  assert.equal(explicitEnv.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'https://custom.example:3443?token=t')

  const envOnly = await spawnWith({
    env: { LAN_GATE_TARGET_HOST: 'env-only.example', LAN_GATE_TARGET_PROTOCOL: 'https:' },
    webServer: undefined,
  })
  assert.equal(envOnly.opts.env.LAN_GATE_TARGET_HOST, 'env-only.example')
  assert.equal(envOnly.opts.env.LAN_GATE_TARGET_PROTOCOL, 'https:')
  assert.equal(envOnly.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'https://env-only.example:3080?token=t')

  // IPv6 loopback (both raw and bracketed) exports unbracketed host and brackets URLs
  for (const ipv6Host of ['::1', '[::1]']) {
    const res = await spawnWith({ webServer: { host: ipv6Host, port: 3443, protocol: 'https:' } })
    assert.equal(res.opts.env.LAN_GATE_TARGET_HOST, '::1', `ipv6 ${ipv6Host}`)
    assert.equal(res.opts.env.LAN_GATE_TARGET_PROTOCOL, 'https:')
    assert.equal(res.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'https://[::1]:3443?token=t')
  }
})

test('lan-gate: constructs LAN_GATE_HOSTED_GRANT_VERIFY_URL using resolved protocol, bracketed IPv6 host, and target port', async () => {
  const hostedCfg = { hostedActive: true, hostedSecret: 's'.repeat(32) }

  const httpsIpv6 = await spawnWith({
    config: hostedCfg,
    webServer: { host: '::1', port: 3443, protocol: 'https:' },
  })
  assert.equal(
    httpsIpv6.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
    'https://[::1]:3443/_dsh/zen-remote/hosted/redeem-grant',
  )

  const httpIpv4 = await spawnWith({
    config: hostedCfg,
    webServer: { host: '10.0.0.8', port: 3081, protocol: 'http:' },
  })
  assert.equal(
    httpIpv4.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
    'http://10.0.0.8:3081/_dsh/zen-remote/hosted/redeem-grant',
  )

  const wildcardHttps = await spawnWith({
    config: hostedCfg,
    webServer: { host: '0.0.0.0', port: 3443, protocol: 'https:' },
  })
  assert.equal(
    wildcardHttps.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
    'https://127.0.0.1:3443/_dsh/zen-remote/hosted/redeem-grant',
  )

  // Explicit override in env is preserved
  const overridden = await spawnWith({
    env: { LAN_GATE_HOSTED_GRANT_VERIFY_URL: 'https://custom.local:9443/verify' },
    config: hostedCfg,
    webServer: { host: '::1', port: 3443, protocol: 'https:' },
  })
  assert.equal(
    overridden.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
    'https://custom.local:9443/verify',
  )
})

test('lan-gate: file-config targetHost and targetProtocol back parent URLs without injecting env overrides', async () => {
  const hostFile = path.join(TEMP_HOME, 'lan-gate.config.json')
  const hostedCfg = { hostedActive: true, hostedSecret: 's'.repeat(32) }
  fs.writeFileSync(hostFile, JSON.stringify({ targetHost: '::1', targetProtocol: 'https:' }))
  try {
    const viaFile = await spawnWith({
      config: hostedCfg,
      webServer: { port: 3443 },
    })
    assert.equal(viaFile.opts.env.LAN_GATE_TARGET_HOST, undefined, 'file targetHost must reach the child via its own config read')
    assert.equal(viaFile.opts.env.LAN_GATE_TARGET_PROTOCOL, undefined, 'file targetProtocol must reach the child via its own config read')
    assert.equal(viaFile.opts.env.LAN_GATE_UPSTREAM_TOKEN_URL, 'https://[::1]:3443?token=t')
    assert.equal(
      viaFile.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
      'https://[::1]:3443/_dsh/zen-remote/hosted/redeem-grant',
    )

    const noWebServer = await spawnWith({
      config: hostedCfg,
      webServer: undefined,
    })
    assert.equal(noWebServer.opts.env.LAN_GATE_TARGET_HOST, undefined)
    assert.equal(noWebServer.opts.env.LAN_GATE_TARGET_PROTOCOL, undefined)
    assert.equal(
      noWebServer.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
      'https://[::1]:3080/_dsh/zen-remote/hosted/redeem-grant',
    )

    const explicitEnv = await spawnWith({
      env: { LAN_GATE_TARGET_HOST: 'override.example', LAN_GATE_TARGET_PROTOCOL: 'http:' },
      config: hostedCfg,
      webServer: { port: 3443 },
    })
    assert.equal(explicitEnv.opts.env.LAN_GATE_TARGET_HOST, 'override.example')
    assert.equal(explicitEnv.opts.env.LAN_GATE_TARGET_PROTOCOL, 'http:')
    assert.equal(
      explicitEnv.opts.env.LAN_GATE_HOSTED_GRANT_VERIFY_URL,
      'http://override.example:3443/_dsh/zen-remote/hosted/redeem-grant',
    )
  } finally {
    fs.rmSync(hostFile, { force: true })
  }
})
