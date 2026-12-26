/* dsh-zen-remote · CLI official OAuth resume/sign-out over the IPC boundary.
 *
 * The CLI never touches zen-remote-state.json itself: every action goes
 * through ctx.ipc.request to the host process, which owns the shared
 * PairingOAuthClient and its atomic state-file writer. This test drives the
 * real BUILT CLI flow against a real local HTTP mock gateway through a fake
 * IPC that forwards the pairing actions to one shared client instance.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const { randomBytes } = require('node:crypto')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const PEER_OAUTH_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'peer-oauth.js')).href
const I18N_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'i18n.js')).href
const PAIRING_OAUTH_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'peer', 'pairing-oauth.js')).href
const STATE_STORE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'state-store.js')).href
const CLIENT_ROUTES_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'client-routes.js')).href

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const token = () => randomBytes(32).toString('base64url')

test('CLI resumes an expired persisted session with silent renewal, then signs out through cancel without touching state files directly', async (t) => {
  const { runOfficialPairingFlow } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { PairingOAuthClient } = await import(PAIRING_OAUTH_URL)
  const { readPairingOAuth, writePairingOAuth } = await import(STATE_STORE_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)

  const grantId = randomBytes(8).toString('hex')
  const oldAccess = token()
  const oldRefresh = token()
  const newAccess = token()
  const newRefresh = token()
  const refreshRequests = []
  const revokeRequests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = String(req.url).split('?')[0]
      const body = raw === '' ? null : JSON.parse(raw)
      const send = (status, payload) => {
        const bytes = Buffer.from(JSON.stringify(payload))
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(bytes.length) })
        res.end(bytes)
      }
      if (url === '/api/v1/oauth/token' && req.method === 'POST') {
        refreshRequests.push(body)
        if (body?.refresh_token !== oldRefresh) {
          send(400, { ok: false, error: { code: 'invalid_grant' } })
          return
        }
        send(200, {
          ok: true,
          data: {
            access_token: newAccess,
            token_type: 'Bearer',
            expires_in: 1800,
            refresh_token: newRefresh,
            refresh_expires_in: 30 * 24 * 60 * 60,
            grant_id: grantId,
          },
        })
        return
      }
      if (url === '/api/v1/oauth/revoke' && req.method === 'POST') {
        revokeRequests.push({ headers: req.headers, body })
        send(200, { ok: true, data: null })
        return
      }
      if (url === '/api/v1/oauth/networks' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${newAccess}`) {
          send(401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        send(200, { ok: true, data: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] })
        return
      }
      if (url === '/api/v1/oauth/profile' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${newAccess}`) {
          send(401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        send(200, { ok: true, data: { email: 'cli-user@example.com' } })
        return
      }
      if (url === '/api/v1/oauth/networks/0123456789abcdef/relays' && req.method === 'GET') {
        if (req.headers.authorization !== `Bearer ${newAccess}`) {
          send(401, { ok: false, error: { code: 'invalid_token' } })
          return
        }
        send(200, { ok: true, data: [] })
        return
      }
      send(404, { ok: false, error: { code: 'not_found' } })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const cleanup = createCleanupStack(t)
  cleanup.add(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-oauth-cli-'))
  const file = path.join(dir, 'zen-remote-state.json')
  cleanup.rmTempDir(dir)
  writePairingOAuth(file, {
    gateway: `http://127.0.0.1:${port}`,
    token: oldAccess,
    expiresAt: Date.now() - 30 * 60_000,
    refreshToken: oldRefresh,
    refreshExpiresAt: Date.now() + 30 * 24 * 60 * 60_000,
    grantId,
    generation: 1,
  })

  const shared = new PairingOAuthClient(fetch, {
    load: () => readPairingOAuth(file),
    save: (record) => writePairingOAuth(file, record),
    clear: () => writePairingOAuth(file, undefined),
  })
  cleanup.add(() => shared.dispose())
  const actions = []
  const ipc = {
    async request(_method, route, body) {
      assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
      actions.push(body.action)
      if (body.action === 'status') {
        const status = await shared.status({ refresh: true })
        return { status: 200, body: { ok: true, ...status } }
      }
      if (body.action === 'networks') return { status: 200, body: { ok: true, networks: await shared.networks() } }
      if (body.action === 'profile') return { status: 200, body: { ok: true, ...await shared.profile() } }
      if (body.action === 'relays') return { status: 200, body: { ok: true, relays: await shared.relays(body.networkId) } }
      if (body.action === 'cancel') {
        await shared.cancel({ onlyIfPending: body.onlyIfPending === true })
        return { status: 200, body: { ok: true } }
      }
      throw new Error(`unexpected pairing action: ${body.action}`)
    },
  }
  const stdout = { isTTY: false, write() {} }
  const baseCtx = {
    args: { command: 'peer.join', options: {} },
    ipc,
    t: createTranslator('en'),
    interactive: false,
    stdout,
    stderr: stdout,
    env: {},
    platform: 'linux',
  }

  const outcome = await runOfficialPairingFlow(baseCtx, stdout)
  assert.deepEqual(outcome, {
    ok: true,
    networkId: '0123456789abcdef',
    networkName: 'main',
    preferredRelayId: null,
    account: 'cli-user@example.com',
  })
  assert.deepEqual(actions, ['status', 'networks', 'profile', 'relays'])
  assert.equal(refreshRequests.length, 1, 'resume status silently renewed the expired access token')
  assert.equal(refreshRequests[0].refresh_token, oldRefresh)
  assert.deepEqual(readPairingOAuth(file), {
    gateway: `http://127.0.0.1:${port}`,
    token: newAccess,
    expiresAt: readPairingOAuth(file).expiresAt,
    refreshToken: newRefresh,
    refreshExpiresAt: readPairingOAuth(file).refreshExpiresAt,
    grantId,
    generation: 2,
  })

  // Second run (post-restart): the persisted session resumes from the rotated
  // token and the interactive sign-out choice revokes the whole family.
  actions.length = 0
  const choices = []
  const prompter = {
    async selectOne(question, options) {
      choices.push({ question, count: options.length })
      if (choices.length === 1) return options.length - 1 // sign out
      return 2 // switch self-hosted -> finish without a fresh auth handshake
    },
    close() {},
  }
  const signOutCtx = { ...baseCtx, interactive: true, prompter }
  const signOutOutcome = await runOfficialPairingFlow(signOutCtx, stdout)
  assert.deepEqual(signOutOutcome, { ok: false, code: 'switch-self-hosted', exitCode: 0 })
  assert.deepEqual(actions, ['status', 'networks', 'profile', 'cancel'])
  assert.equal(choices.length, 2)
  assert.equal(readPairingOAuth(file), undefined, 'CLI sign-out cleared the persisted pairingOAuth block')
  assert.equal(revokeRequests.length, 1)
  assert.equal(revokeRequests[0].headers.authorization, `Bearer ${newAccess}`)
  assert.deepEqual(revokeRequests[0].body, { refresh_token: newRefresh, token_type_hint: 'refresh_token' })

  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli', 'peer-oauth.ts'), 'utf8')
  assert.doesNotMatch(source, /readPairingOAuth|writePairingOAuth|zen-remote-state|from ['"]node:fs['"]/, 'CLI pairing credentials live exclusively in the host process behind IPC')
})

test('MF-13: CLI reports a transient networks failure for a ready session instead of starting a fresh handshake', async () => {
  const { runOfficialPairingFlow } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)
  const enT = createTranslator('en')
  const zhT = createTranslator('zh')
  assert.notEqual(enT('peer.oauth.transient'), 'peer.oauth.transient')
  assert.notEqual(zhT('peer.oauth.transient'), 'peer.oauth.transient')
  assert.notEqual(enT('peer.oauth.transient'), zhT('peer.oauth.transient'))
  for (const mode of ['503', '429', 'network-throw', 'typeerror']) {
    const actions = []
    const ipc = {
      async request(_method, route, body) {
        assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
        actions.push(body.action)
        if (body.action === 'status') {
          return { status: 200, body: { ok: true, state: 'ready', expiresAt: Date.now() + 60_000 } }
        }
        if (body.action === 'networks') {
          if (mode === 'typeerror') throw new TypeError('Failed to fetch')
          if (mode === 'network-throw') throw Object.assign(new Error('network down'), { code: 'network' })
          if (mode === '429') return { status: 429, body: { ok: false, error: { code: 'rate_limited' } } }
          return { status: 503, body: { ok: false, error: { code: 'gateway-unavailable' } } }
        }
        if (body.action === 'start') {
          return { status: 200, body: { ok: true, authorizationUrl: 'https://gateway.example.net/auth', expiresAt: Date.now() + 60_000 } }
        }
        return { status: 200, body: { ok: true } }
      },
    }
    const output = []
    const stdout = { isTTY: false, write(text) { output.push(text) } }
    const t = createTranslator('en')
    const outcome = await runOfficialPairingFlow({
      args: { command: 'peer.join', options: {} },
      ipc,
      t,
      interactive: false,
      stdout,
      stderr: stdout,
      env: {},
      platform: 'linux',
    }, stdout)
    assert.deepEqual(outcome, {
      ok: false,
      code: mode === '503' ? 'gateway-unavailable' : mode === '429' ? 'rate_limited' : 'network',
      exitCode: 1,
    })
    assert.deepEqual(actions, ['status', 'networks'], `${mode}: a ready session never falls through to start()`)
    assert.ok(output.join('').includes(t('peer.oauth.transient')), `${mode}: dedicated transient copy is rendered`)
  }
})

test('R3-01: CLI explicit sign-out checks cancel failure and never prints signed-out copy', async () => {
  const { runOfficialPairingFlow } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)
  const t = createTranslator('en')
  for (const mode of ['empty-networks', 'network-list']) {
    const actions = []
    const ipc = {
      async request(_method, route, body) {
        assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
        actions.push(body.action)
        if (body.action === 'status') {
          return { status: 200, body: { ok: true, state: 'ready', expiresAt: Date.now() + 60_000 } }
        }
        if (body.action === 'networks') {
          return {
            status: 200,
            body: {
              ok: true,
              networks: mode === 'empty-networks'
                ? []
                : [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }],
            },
          }
        }
        if (body.action === 'profile') return { status: 200, body: { ok: true, email: 'cli-user@example.com' } }
        if (body.action === 'cancel') {
          return { status: 500, body: { ok: false, error: { code: 'storage-clear-failed' } } }
        }
        return { status: 200, body: { ok: true } }
      },
    }
    const output = []
    const stdout = { isTTY: false, write(text) { output.push(text) } }
    const prompter = {
      async selectOne(_question, options) {
        return mode === 'empty-networks' ? 1 : options.length - 1
      },
      close() {},
    }
    const outcome = await runOfficialPairingFlow({
      args: { command: 'peer.join', options: {} },
      ipc,
      t,
      interactive: true,
      prompter,
      stdout,
      stderr: stdout,
      env: {},
      platform: 'linux',
    }, stdout)
    assert.deepEqual(outcome, { ok: false, code: 'storage-clear-failed', exitCode: 1 })
    const text = output.join('')
    assert.equal(text.includes(t('peer.oauth.signedOut')), false, `${mode}: failure must not claim signed out`)
    assert.ok(text.includes('Sign-out failed'), `${mode}: explicit sign-out failure message is rendered`)
    assert.ok(text.includes(t('peer.oauth.clearFailed')), `${mode}: clear failure reason is rendered`)
    assert.deepEqual(actions, ['status', 'networks', 'profile', 'cancel'])
  }
})

test('R3-04: CLI fresh handshake polling maps non-standard 429/503 and TypeError to transient copy and cancels pending handshake', async () => {
  const { runOfficialPairingFlow } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)
  const t = createTranslator('en')
  const scenarios = []
  for (const phase of ['status', 'networks']) {
    for (const kind of ['429', '503', 'typeerror']) scenarios.push({ phase, kind })
  }
  for (const { phase, kind } of scenarios) {
    const actions = []
    const cancelBodies = []
    let statusCalls = 0
    const fail = () => {
      if (kind === 'typeerror') throw new TypeError('Failed to fetch')
      if (kind === '429') {
        return { status: 429, body: { ok: false, error: { code: 'custom-429' } } }
      }
      return { status: 503, body: { ok: false, error: { code: 'upstream-down' } } }
    }
    const ipc = {
      async request(_method, route, body) {
        assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
        actions.push(body.action)
        if (body.action === 'status') {
          statusCalls += 1
          if (statusCalls === 1) return { status: 200, body: { ok: true, state: 'idle', expiresAt: null } }
          if (phase === 'status') return fail()
          return { status: 200, body: { ok: true, state: 'ready', expiresAt: Date.now() + 60_000 } }
        }
        if (body.action === 'start') {
          return {
            status: 200,
            body: {
              ok: true,
              authorizationUrl: 'https://gateway.example.net/auth',
              userCode: 'ABCD-EFGH',
              expiresAt: Date.now() + 60_000,
            },
          }
        }
        if (body.action === 'networks') {
          if (phase === 'networks') return fail()
          return { status: 200, body: { ok: true, networks: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] } }
        }
        if (body.action === 'profile') return { status: 200, body: { ok: true, email: 'cli-user@example.com' } }
        if (body.action === 'cancel') {
          cancelBodies.push(body)
          return { status: 200, body: { ok: true } }
        }
        return { status: 200, body: { ok: true } }
      },
    }
    const output = []
    const stdout = { isTTY: false, write(text) { output.push(text) } }
    const outcome = await runOfficialPairingFlow({
      args: { command: 'peer.join', options: {} },
      ipc,
      t,
      interactive: false,
      stdout,
      stderr: stdout,
      env: {},
      platform: 'linux',
    }, stdout, { mode: 'device' })
    const expectedCode = kind === 'typeerror'
      ? 'network'
      : kind === '429' ? 'custom-429' : 'upstream-down'
    assert.deepEqual(outcome, { ok: false, code: expectedCode, exitCode: 1 }, `${phase}/${kind}`)
    assert.ok(output.join('').includes(t('peer.oauth.transient')), `${phase}/${kind}: transient copy rendered`)
    assert.equal(cancelBodies.length, 1, `${phase}/${kind}: pending handshake cleanup runs in finally`)
    assert.equal(cancelBodies[0].onlyIfPending, true)
    assert.deepEqual(
      actions,
      phase === 'status' ? ['status', 'start', 'status', 'cancel'] : ['status', 'start', 'status', 'networks', 'cancel'],
      `${phase}/${kind}: never falls through to a different flow`,
    )
  }
})

test('R4-03: CLI fresh handshake polling maps socket/IPC error codes to transient copy and cancels pending handshake', async () => {
  const { runOfficialPairingFlow } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)
  const t = createTranslator('en')
  const codes = ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']
  for (const phase of ['status', 'networks']) {
    for (const code of codes) {
      let statusCalls = 0
      const actions = []
      const cancelBodies = []
      const socketError = (verb) => {
        const cause = Object.assign(new Error(`${verb} ${code}`), { code })
        return phase === 'networks'
          ? Object.assign(new Error('IPC request failed'), { cause })
          : cause
      }
      const ipc = {
        async request(_method, route, body) {
          assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
          actions.push(body.action)
          if (body.action === 'status') {
            statusCalls += 1
            if (statusCalls === 1) return { status: 200, body: { ok: true, state: 'idle', expiresAt: null } }
            if (phase === 'status') throw socketError('read')
            return { status: 200, body: { ok: true, state: 'ready', expiresAt: Date.now() + 60_000 } }
          }
          if (body.action === 'start') {
            return {
              status: 200,
              body: {
                ok: true,
                authorizationUrl: 'https://gateway.example.net/auth',
                userCode: 'ABCD-EFGH',
                expiresAt: Date.now() + 60_000,
              },
            }
          }
          if (body.action === 'networks') {
            if (phase === 'networks') throw socketError('write')
            return {
              status: 200,
              body: { ok: true, networks: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] },
            }
          }
          if (body.action === 'profile') return { status: 200, body: { ok: true, email: 'cli-user@example.com' } }
          if (body.action === 'cancel') {
            cancelBodies.push(body)
            return { status: 200, body: { ok: true } }
          }
          return { status: 200, body: { ok: true } }
        },
      }
      const output = []
      const stdout = { isTTY: false, write(text) { output.push(text) } }
      const outcome = await runOfficialPairingFlow({
        args: { command: 'peer.join', options: {} },
        ipc,
        t,
        interactive: false,
        stdout,
        stderr: stdout,
        env: {},
        platform: 'linux',
      }, stdout, { mode: 'device' })
      assert.deepEqual(outcome, { ok: false, code, exitCode: 1 }, `${phase}/${code}`)
      assert.ok(output.join('').includes(t('peer.oauth.transient')), `${phase}/${code}: transient copy rendered`)
      assert.equal(cancelBodies.length, 1, `${phase}/${code}: pending handshake cleanup runs in finally`)
      assert.equal(cancelBodies[0].onlyIfPending, true)
      assert.deepEqual(
        actions,
        phase === 'status' ? ['status', 'start', 'status', 'cancel'] : ['status', 'start', 'status', 'networks', 'cancel'],
        `${phase}/${code}: never falls through to a different flow`,
      )
    }
  }
})

test('R5-03: CLI maps UND_ERR timeout codes to transient even with opaque messages', async () => {
  const { runOfficialPairingFlow, formatPairingError } = await import(PEER_OAUTH_URL)
  const { createTranslator } = await import(I18N_URL)
  const { CLIENT_PEER_PAIRING_ROUTE } = await import(CLIENT_ROUTES_URL)
  const t = createTranslator('en')
  const run = async (ipc) => {
    const output = []
    const stdout = { isTTY: false, write(text) { output.push(text) } }
    const outcome = await runOfficialPairingFlow({
      args: { command: 'peer.join', options: {} },
      ipc,
      t,
      interactive: false,
      stdout,
      stderr: stdout,
      env: {},
      platform: 'linux',
    }, stdout, { mode: 'device' })
    return { outcome, output: output.join('') }
  }
  const codes = ['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']
  for (const code of codes) {
    assert.equal(formatPairingError(t, code), t('peer.oauth.transient'), `${code}: formatter maps to transient`)
    for (const phase of ['status', 'networks']) {
      let statusCalls = 0
      const actions = []
      const cancelBodies = []
      const opaqueError = () => {
        if (phase === 'networks') {
          const cause = Object.assign(new Error('opaque error'), { code })
          return Object.assign(new Error('opaque error'), { cause })
        }
        return Object.assign(new Error('opaque error'), { code })
      }
      const ipc = {
        async request(_method, route, body) {
          assert.equal(route, CLIENT_PEER_PAIRING_ROUTE)
          actions.push(body.action)
          if (body.action === 'status') {
            statusCalls += 1
            if (statusCalls === 1) return { status: 200, body: { ok: true, state: 'idle', expiresAt: null } }
            if (phase === 'status') throw opaqueError()
            return { status: 200, body: { ok: true, state: 'ready', expiresAt: Date.now() + 60_000 } }
          }
          if (body.action === 'start') {
            return {
              status: 200,
              body: {
                ok: true,
                authorizationUrl: 'https://gateway.example.net/auth',
                userCode: 'ABCD-EFGH',
                expiresAt: Date.now() + 60_000,
              },
            }
          }
          if (body.action === 'networks') {
            if (phase === 'networks') throw opaqueError()
            return {
              status: 200,
              body: { ok: true, networks: [{ id: '0123456789abcdef', name: 'main', admissionMode: 'both' }] },
            }
          }
          if (body.action === 'profile') return { status: 200, body: { ok: true, email: 'cli-user@example.com' } }
          if (body.action === 'cancel') {
            cancelBodies.push(body)
            return { status: 200, body: { ok: true } }
          }
          return { status: 200, body: { ok: true } }
        },
      }
      const { outcome, output } = await run(ipc)
      assert.deepEqual(outcome, { ok: false, code, exitCode: 1 }, `${code}/${phase}`)
      assert.ok(output.includes(t('peer.oauth.transient')), `${code}/${phase}: transient copy rendered`)
      assert.equal(cancelBodies.length, 1, `${code}/${phase}: pending handshake cleanup runs in finally`)
      assert.equal(cancelBodies[0].onlyIfPending, true)
      assert.deepEqual(
        actions,
        phase === 'status' ? ['status', 'start', 'status', 'cancel'] : ['status', 'start', 'status', 'networks', 'cancel'],
        `${code}/${phase}: never falls through to a different flow`,
      )
    }
    const resumeActions = []
    const resumeIpc = {
      async request(_method, _route, body) {
        resumeActions.push(body.action)
        return { status: 400, body: { ok: false, error: { code } } }
      },
    }
    const resumed = await run(resumeIpc)
    assert.deepEqual(resumed.outcome, { ok: false, code, exitCode: 1 }, `${code}: resume result failure`)
    assert.ok(resumed.output.includes(t('peer.oauth.transient')), `${code}: resume result uses transient copy`)
    assert.deepEqual(resumeActions, ['status'])
  }
})
