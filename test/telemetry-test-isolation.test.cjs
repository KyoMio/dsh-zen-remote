'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const libUrl = (rel) => pathToFileURL(path.join(ROOT, 'lib', rel)).href

function isLoopbackUrl(raw) {
  try {
    const u = new URL(String(raw))
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]'
  } catch {
    return false
  }
}

test('isTelemetryHardDisabled blocks NODE_TEST_CONTEXT by default and honors allowInTest', async () => {
  const envMod = await import(libUrl('telemetry/env.js'))

  assert.equal(
    envMod.isTelemetryHardDisabled({ NODE_TEST_CONTEXT: 'child-v8' }, 'https://pairing.example.com'),
    true,
  )
  assert.equal(
    envMod.resolveTelemetryEndpoint({ NODE_TEST_CONTEXT: 'child-v8' }, 'https://pairing.example.com'),
    null,
  )
  assert.equal(
    envMod.isTelemetryHardDisabled(
      { NODE_TEST_CONTEXT: 'child-v8' },
      'https://pairing.example.com',
      { allowInTest: true },
    ),
    false,
  )
  assert.equal(
    envMod.resolveTelemetryEndpoint(
      { NODE_TEST_CONTEXT: 'child-v8' },
      'https://pairing.example.com',
      { allowInTest: true },
    ),
    'https://pairing.example.com/api/v1/telemetry/events',
  )
  assert.equal(
    envMod.isTelemetryHardDisabled(
      { NODE_TEST_CONTEXT: 'child-v8', ZR_TELEMETRY: '0' },
      'https://pairing.example.com',
      { allowInTest: true },
    ),
    true,
  )
})

test('compiled lib/official-pairing-origin.js respects runtime ZR_OFFICIAL_PAIRING_ORIGIN overrides', () => {
  const originModuleUrl = libUrl('official-pairing-origin.js')
  const readOriginWithEnv = (override) => {
    const env = { ...process.env }
    if (override === undefined) delete env.ZR_OFFICIAL_PAIRING_ORIGIN
    else env.ZR_OFFICIAL_PAIRING_ORIGIN = override
    return execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import { OFFICIAL_PAIRING_ORIGIN } from ${JSON.stringify(originModuleUrl)}; process.stdout.write(OFFICIAL_PAIRING_ORIGIN)`],
      { env, encoding: 'utf8' },
    )
  }

  assert.equal(readOriginWithEnv('off'), '')
  assert.equal(readOriginWithEnv('none'), '')
  assert.equal(readOriginWithEnv('https://override.example/path?q=1'), 'https://override.example')
  assert.notEqual(readOriginWithEnv(undefined), '', 'default origin stays populated when env override is absent')
})

test('apply() in test context fires zero non-loopback fetch calls even when intercept shape mismatches occur', async () => {
  const indexMod = await import(libUrl('index.js'))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-tele-iso-'))
  const prevHome = process.env.DSH_HOME
  const savedFetch = globalThis.fetch
  const nonLoopbackFetches = []
  const disposers = []

  try {
    process.env.DSH_HOME = dir
    globalThis.fetch = async (url, init) => {
      if (!isLoopbackUrl(url)) {
        nonLoopbackFetches.push({ url: String(url), method: init?.method ?? 'GET' })
        return new Response('{}', { status: 202 })
      }
      return await savedFetch(url, init)
    }

    // Fake webServer & typertGateway intentionally lack symbols.original so shape_mismatch paths fire.
    const services = {
      logger: { warn() {} },
      webServer: { register: () => () => {} },
      typertGateway: { register: () => () => {} },
      sessions: { get: () => undefined },
      sessionQuery: {},
      connection: { admit: () => ({ peer: {} }) },
    }
    const ctx = {
      plugin() {},
      on() { return () => {} },
      logger: { warn() {} },
      reflect: { get: (name) => services[name] },
      effect(fn) {
        const stop = fn()
        if (typeof stop === 'function') disposers.push(stop)
      },
      inject(deps, cb) {
        if (!deps.every((d) => services[d] !== undefined)) return
        cb({
          ...services,
          get: (name) => services[name],
          reflect: { get: (name) => services[name] },
          inject: ctx.inject,
          effect: ctx.effect,
        })
      },
    }

    indexMod.apply(ctx, { role: 'host', telemetryEnabled: true })
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.deepEqual(nonLoopbackFetches, [], 'apply() must never send non-loopback telemetry fetches under node --test')
  } finally {
    while (disposers.length > 0) {
      try { disposers.pop()() } catch {}
    }
    globalThis.fetch = savedFetch
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('run-tests.mjs injects ZR_TELEMETRY=0 into child test processes unless ZR_TEST_ALLOW_TELEMETRY=1', async (t) => {
  const { runTestFiles } = await import(pathToFileURL(path.join(ROOT, 'scripts', 'run-tests.mjs')).href)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-run-tele-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))

  fs.writeFileSync(
    path.join(dir, 'check-env.test.cjs'),
    `
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
test('records env', () => {
  fs.writeFileSync(
    path.join(__dirname, 'seen.json'),
    JSON.stringify({ zrTelemetry: process.env.ZR_TELEMETRY ?? null }),
  )
})
`,
  )

  const baseEnv = { ...process.env }
  delete baseEnv.ZR_TELEMETRY
  delete baseEnv.ZR_TEST_ALLOW_TELEMETRY

  const defaultRun = await runTestFiles({
    files: ['check-env.test.cjs'],
    concurrency: 1,
    timeoutMs: 10_000,
    cwd: dir,
    env: baseEnv,
    handleSignals: false,
  })
  assert.equal(defaultRun.passed, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8')), { zrTelemetry: '0' })

  const optInRun = await runTestFiles({
    files: ['check-env.test.cjs'],
    concurrency: 1,
    timeoutMs: 10_000,
    cwd: dir,
    env: { ...baseEnv, ZR_TEST_ALLOW_TELEMETRY: '1' },
    handleSignals: false,
  })
  assert.equal(optInRun.passed, 1)
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'seen.json'), 'utf8')), { zrTelemetry: null })
})
