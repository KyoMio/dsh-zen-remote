/* Shared helpers: boot the real gateway child process behind a mock DSH
 * upstream and talk to it over real HTTP. The only test seam is the gateway's
 * HTTP surface. */
'use strict'
const http = require('node:http')
const net = require('node:net')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { pathToFileURL } = require('node:url')
const { closeServerGracefully } = require('./helpers/cleanup.cjs')

const GATEWAY = path.join(__dirname, '..', 'lan-gate-server.cjs')

// Simulates the reverse proxy: loopback socket + forwarded headers = remote client.
const REMOTE_HEADERS = { 'x-forwarded-for': '203.0.113.9', 'x-forwarded-proto': 'https' }

// The gateway announces its port in ONE console.log line, but the pipe can
// split that line anywhere: with the port cut between chunks ('...:532' then
// '97 (pwa=on...)\n') a whole-buffer regex resolves the truncated 532. Only
// newline-terminated lines are parsed, and the digits must end at a delimiter,
// so a partial port is never mistaken for the real one.
const LISTENING_LINE_RE = /\[lan-gate\] listening on \S+:(\d+)(?=\s|$)/
function parseListeningPort(text) {
  const lastComplete = text.lastIndexOf('\n')
  if (lastComplete < 0) return null
  const match = LISTENING_LINE_RE.exec(text.slice(0, lastComplete))
  return match === null ? null : Number(match[1])
}

// stdout and stderr are two independent byte streams. A stderr line landing
// between two stdout chunks must not close (or corrupt) the stdout port line,
// so each stream keeps its own buffer and is parsed on its own; logs() still
// returns the merged record for failure diagnostics.
function createStdioCapture(child) {
  let merged = ''
  let stdout = ''
  let stderr = ''
  const textOf = (chunk) => (typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
  child.stdout.on('data', (chunk) => {
    const text = textOf(chunk)
    merged += text
    stdout += text
  })
  child.stderr.on('data', (chunk) => {
    const text = textOf(chunk)
    merged += text
    stderr += text
  })
  return {
    logs: () => merged,
    port: () => parseListeningPort(stdout) ?? parseListeningPort(stderr),
  }
}

// Mock DSH homepage in the 0.1.2 shape (mirrors the real index.html's
// structure, rev hashes made deterministic): the body carries the SPA
// <div id="root"> and ends with the __DSH_BOOT_READY__ settlement script;
// head carries preload links for
// the client-modules combo script, the blocking bootstrap <script>, the
// manifest link and a viewport meta; the body ends with the
// __DSH_BOOT_READY__ settlement script. The gateway's injection lands before
// </head> — i.e. after DSH's bootstrap lines and before __DSH_BOOT_READY__ —
// and the ordering test in gateway.test.cjs guards that. `upstream-ok` is
// the marker older tests assert on, kept inside the conversation main.
function defaultPage() {
  return [
    '<!doctype html><html lang="en"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    '<link rel="preload" as="script" href="/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=testrev-a">',
    '<link rel="preload" as="script" href="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=testrev-b">',
    '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=testrev"></script>',
    '<link rel="manifest" href="./manifest.webmanifest" />',
    '</head><body>',
    '<main data-slot="conversation">upstream-ok</main>',
    '<div id="root"></div>',
    '<script>window.__DSH_BOOT_READY__ = true</script>',
    '</body></html>'
  ].join('\n')
}

function startMockTarget(port, html) {
  const page = html || defaultPage()
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  // A listen error (EADDRINUSE) must reject, not hang: an unresolved listen
  // promise stalls the whole suite with zero output.
  const p = new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
  return p
}

// Mock DSH upstream that acts like 0.1.2's browser auth: no signed cookie →
// 401; `GET /?token=T` → 303 + Set-Cookie (unless opts.tokenOk is false, the
// "even the token fails" guard case); cookie present → 200 HTML page;
// /api/* always 401. Every request is recorded in `seen` so tests can assert
// on what the gateway actually sent (e.g. the Host header of the exchange).
function startMockAuthTarget(port, opts) {
  const tokenOk = !opts || opts.tokenOk !== false
  const page = defaultPage()
  const seen = []
  const server = http.createServer((req, res) => {
    const url = req.url || '/'
    seen.push({ method: req.method, path: url, headers: req.headers })
    if (String(url).indexOf('token=') >= 0) {
      if (!tokenOk) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); res.end('401 Unauthorized'); return }
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-x=v; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    if (String(req.headers.cookie || '').indexOf('dsh-auth-x=') >= 0) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page)
      return
    }
    if (String(url).indexOf('/api/') === 0) { res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' }); res.end('401 Unauthorized'); return }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('401 Unauthorized')
  })
  const p = new Promise((resolve, reject) => {
    server.on('error', reject) // refuse, never hang
    server.listen(port, '127.0.0.1', () => resolve({ server, seen }))
  })
  return p
}

function startGateway(port, targetPort, extraEnv) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-pwa-test-'))
  const gw = startGatewayAt(home, port, targetPort, extraEnv)
  gw.child._zrHome = home
  return gw
}
function startGatewayAt(home, port, targetPort, extraEnv, { script = GATEWAY, cwd } = {}) {
  const child = spawn(process.execPath, [script], {
    cwd,
    env: {
      ...process.env,
      DSH_HOME: home,
      LAN_GATE_PORT: String(port),
      LAN_GATE_TARGET_PORT: String(targetPort),
      ...(extraEnv || {})
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const capture = createStdioCapture(child)
  const result = { child, ready: null, logs: capture.logs, home, port: Number(port) || 0 }
  result.ready = new Promise((resolve, reject) => {
    let settled = false
    let timer = null
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null }
      child.stdout.off('data', onData)
      child.stderr.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const onData = () => {
      if (settled) return
      const boundPort = capture.port()
      if (boundPort === null) return
      settled = true
      cleanup()
      result.port = boundPort
      resolve(boundPort)
    }
    const onExit = (code, signal) => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`gateway exited before listening (code=${code}, signal=${signal}): ${capture.logs()}`))
    }
    const onError = (err) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error(`gateway did not become ready within 15000ms: ${capture.logs()}`))
    }, 15000)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
    onData()
  })
  return result
}

function startResetServer() {
  return new Promise((resolve, reject) => {
    const server = net.createServer((s) => s.destroy())
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        port,
        close: () => new Promise((done) => {
          server.close(() => done())
        }),
      })
    })
  })
}

function request(port, opts) {
  const body = opts.body === undefined ? undefined : (typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body))
  const headers = Object.assign({}, opts.headers || {})
  if (body !== undefined && !headers['content-type']) headers['content-type'] = 'application/json'
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: opts.method || 'GET', path: opts.path, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8'), raw: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    if (body !== undefined) req.write(body)
    req.end()
  })
}

function cookieFrom(res) {
  const sc = res.headers['set-cookie']
  if (!sc || !sc.length) return undefined
  return String(sc[0]).split(';')[0]
}

async function pairDevice(port, name) {
  const gen = await request(port, { method: 'POST', path: '/lan-gate/pair' })
  const code = JSON.parse(gen.body).code
  const claim = await request(port, { method: 'POST', path: '/lan-gate/pair/claim', headers: REMOTE_HEADERS, body: { code, name: name || 'test-phone' } })
  return { claim, cookie: cookieFrom(claim), id: JSON.parse(claim.body).id }
}

// Desktop-client pairing: mints a desktop-client code locally, redeems it via
// /lan-gate/pair/claim-desktop, returns the Bearer token + device id.
async function pairDesktop(port, name) {
  const gen = await request(port, { method: 'POST', path: '/lan-gate/pair', body: { role: 'desktop-client' } })
  const code = JSON.parse(gen.body).code
  const claim = await request(port, { method: 'POST', path: '/lan-gate/pair/claim-desktop', headers: REMOTE_HEADERS, body: { code, name: name || '台式机' } })
  const j = JSON.parse(claim.body)
  return { gen, claim, j, token: j.token, id: j.id }
}

// Mock DSH upstream that RECORDS every request and every WebSocket upgrade
// (and serves a trivial page): the gateway only pipes raw bytes, no frames
// are exchanged. opts.statusFor(path, req) may return a status code to force
// instead of the default 200. close() first destroys the tunnel sockets: a
// revoked tunnel leaves this side half-open, and server.close() would wait
// on it forever.
function startRecordingTarget(port, opts) {
  const o = opts || {}
  const seen = []
  const upgrades = []
  const tunnels = new Set()
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, path: req.url, headers: req.headers })
    const forced = o.statusFor ? o.statusFor(req.url || '/', req) : 0
    if (forced) { res.writeHead(forced, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('upstream-' + forced); return }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><main>roles-ok</main></body></html>')
  })
  server.on('upgrade', (req, socket) => {
    upgrades.push({ path: req.url, headers: req.headers })
    tunnels.add(socket)
    socket.on('close', () => tunnels.delete(socket))
    const crypto = require('node:crypto')
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    socket.on('error', () => {})
  })
  const close = () => {
    tunnels.forEach((s) => { try { s.destroy() } catch (e) {} })
    return closeServerGracefully(server)
  }
  const p = new Promise((resolve, reject) => {
    server.on('error', reject) // refuse, never hang
    server.listen(port, '127.0.0.1', () => resolve({ server, seen, upgrades, close }))
  })
  return p
}

// Raw-socket WebSocket upgrade against the gateway: resolves as soon as the
// first response line is readable (101 = tunnel up, 403 = refused). The
// socket is returned open so the caller can wait for it to be closed.
function rawUpgrade(port, urlPath, headers) {
  return new Promise((resolve) => {
    const lines = ['GET ' + urlPath + ' HTTP/1.1', 'Host: 127.0.0.1', 'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13']
    for (const k of Object.keys(headers || {})) lines.push(k + ': ' + headers[k])
    const sock = net.connect(port, '127.0.0.1', () => { sock.write(lines.join('\r\n') + '\r\n\r\n') })
    let buf = ''
    let done = false
    let timer = null
    const finish = () => { if (done) return; done = true; if (timer) { clearTimeout(timer); timer = null } resolve({ sock, buf }) }
    timer = setTimeout(finish, 10000)
    if (typeof timer.unref === 'function') timer.unref()
    sock.on('data', (d) => { buf += d.toString('utf8'); if (/HTTP\/1\.1 (101|403|429)/.test(buf)) finish() })
    sock.on('close', finish)
    sock.on('error', finish)
  })
}

/**
 * KMN-39: reproduce the main entry's gateway config shape — the resolved
 * values spread into a plain object (so lan-gate.mjs sees an own
 * `vapidSubject` and would call its source 'row'), plus the non-enumerable
 * live value/source getters src/index.ts installs. Returns the same object
 * apply() hands to the gateway sub-plugin, so tests can drive the real
 * lan-gate.mjs entry with it.
 */
async function mainEntryGatewayConfig(row) {
  const { resolveConfig } = await import(pathToFileURL(path.join(__dirname, '..', 'lib', 'config.js')).href)
  const effective = resolveConfig(row, {}, {})
  const config = { ...effective.values }
  Object.defineProperty(config, 'vapidSubject', {
    get: () => resolveConfig(row, {}, {}).values.vapidSubject,
    enumerable: true,
  })
  Object.defineProperty(config, 'getVapidSubjectExplicit', {
    value: () => resolveConfig(row, {}, {}).sources.vapidSubject !== 'default',
    enumerable: false,
  })
  return config
}

/** Build the child env lan-gate.mjs would spawn with for a main-entry-shaped
 * gateway config, without starting a real process. */
async function lanGateChildEnvFromRow(row) {
  const config = await mainEntryGatewayConfig(row)
  const entry = await import(pathToFileURL(path.join(__dirname, '..', 'lan-gate.mjs')).href)
  const savedVapid = process.env.LAN_GATE_VAPID_SUBJECT
  const savedExplicit = process.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT
  delete process.env.LAN_GATE_VAPID_SUBJECT
  delete process.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT
  try {
    let childEnv
    const ctx = {
      webServer: { port: 3999 },
      get: () => undefined,
      connection: { authenticatedUrl: (url) => `${url}?token=t` },
      effect(fn) { fn(); return () => {} },
      subprocess: {
        resolveExecutable: async () => process.execPath,
        spawn(opts) {
          childEnv = opts.env
          return { done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {} }
        },
      },
    }
    entry.apply(ctx, config)
    await new Promise((resolve) => setImmediate(resolve))
    if (childEnv === undefined) throw new Error('lan-gate.mjs did not spawn the gateway child')
    return childEnv
  } finally {
    if (savedVapid === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT
    else process.env.LAN_GATE_VAPID_SUBJECT = savedVapid
    if (savedExplicit === undefined) delete process.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT
    else process.env.LAN_GATE_VAPID_SUBJECT_EXPLICIT = savedExplicit
  }
}

// Awaits child exit + server close so the next test can rebind the same ports.
function stopAll(target, child, opts) {
  return new Promise((resolve) => {
    let n = (target ? 1 : 0) + (child ? 1 : 0)
    if (n === 0) { resolve(); return }
    const done = () => { if (--n === 0) resolve() }
    const cleanupHome = () => {
      if (child && child._zrHome && !(opts && opts.keepHome)) {
        try { fs.rmSync(child._zrHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch (e) {}
      }
      done()
    }
    if (target) void closeServerGracefully(target).finally(done)
    if (child) {
      if (child.exitCode !== null || child.signalCode !== null) cleanupHome()
      else {
        let settled = false
        let killTimer = null
        const finishChild = () => {
          if (settled) return
          settled = true
          if (killTimer) { clearTimeout(killTimer); killTimer = null }
          cleanupHome()
        }
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL') } catch (e) {}
        }, 5000)
        if (typeof killTimer.unref === 'function') killTimer.unref()
        child.once('exit', finishChild)
        try { child.kill('SIGTERM') } catch (e) { finishChild() }
      }
    }
  })
}

module.exports = { GATEWAY, REMOTE_HEADERS, parseListeningPort, createStdioCapture, startMockTarget, startMockAuthTarget, startGateway, startGatewayAt, startResetServer, request, cookieFrom, pairDevice, pairDesktop, startRecordingTarget, rawUpgrade, mainEntryGatewayConfig, lanGateChildEnvFromRow, stopAll }
