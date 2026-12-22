import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const require = createRequire(import.meta.url)
const { startGateway, request: gwRequest, stopAll, freePort } = require('./util.cjs')

test('Fix 1: lan-gate.mjs resolves non-loopback target host, maps wildcards, and propagates protocol', async () => {
  const lanGateSrc = fs.readFileSync(path.join(ROOT, 'lan-gate.mjs'), 'utf8')
  assert.match(lanGateSrc, /LAN_GATE_TARGET_HOST/)
  assert.match(lanGateSrc, /LAN_GATE_TARGET_PROTOCOL/)
  assert.match(lanGateSrc, /0\.0\.0\.0/)
  const serverSrc = fs.readFileSync(path.join(ROOT, 'lan-gate-server.cjs'), 'utf8')
  assert.match(serverSrc, /formatHostPort\(TARGET_HOST,\s*TARGET_PORT\)/)
  assert.match(serverSrc, /isLoopbackTrustedHost\(/)
})

test('Fix 3: dom-observer-hub shares one MutationObserver across subscribers and disconnects when empty', async () => {
  const { subscribeBodyMutations } = await import('../src/client/effects/dom-observer-hub.ts?' + Math.random())
  let created = 0
  let disconnected = 0
  let lastCb = null
  const origMO = globalThis.MutationObserver
  const origDoc = globalThis.document
  const origRaf = globalThis.requestAnimationFrame
  globalThis.MutationObserver = class {
    constructor(cb) { created += 1; lastCb = cb }
    observe() {}
    disconnect() { disconnected += 1 }
  }
  globalThis.document = { body: {} }
  globalThis.requestAnimationFrame = undefined
  try {
    let hitsA = 0
    let hitsB = 0
    let immediateHits = 0
    const unsubA = subscribeBodyMutations({
      match: (r) => r.type === 'childList',
      onImmediate: () => { immediateHits += 1 },
      onMutations: () => { hitsA += 1 },
    })
    const unsubB = subscribeBodyMutations({
      match: (r) => r.type === 'attributes',
      attributeFilter: ['data-open'],
      onMutations: () => { hitsB += 1 },
    })
    assert.ok(created >= 1)
    const activeBefore = created - disconnected
    assert.equal(activeBefore, 1, 'only one active document.body MutationObserver')
    lastCb([{ type: 'childList' }])
    assert.equal(immediateHits, 1)
    assert.equal(hitsA, 1)
    assert.equal(hitsB, 0)
    lastCb([{ type: 'attributes' }])
    assert.equal(hitsB, 1)
    unsubA()
    assert.equal(created - disconnected, 1, 'observer stays active while one subscriber remains')
    unsubB()
    assert.equal(created - disconnected, 0, 'observer disconnects when last subscriber unsubscribes')
  } finally {
    globalThis.MutationObserver = origMO
    globalThis.document = origDoc
    globalThis.requestAnimationFrame = origRaf
  }

  const injectSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'inject.js'), 'utf8')
  assert.doesNotMatch(injectSrc, /\.innerText\b/, 'pwa/inject.js must not read .innerText')
})

test('Fix 6 & 7: dark theme-color sync, legacy dark overlay rules, landscape phone media query, and horizontal safe-area tokens', async () => {
  const { PHONE_OR_LANDSCAPE_QUERY } = await import('../src/client/sidebar-panels.ts')
  assert.match(PHONE_OR_LANDSCAPE_QUERY, /\(max-width: 767px\)/)
  assert.match(PHONE_OR_LANDSCAPE_QUERY, /\(orientation: landscape\)/)
  assert.match(PHONE_OR_LANDSCAPE_QUERY, /\(pointer: coarse\)/)

  const { BASE_CSS } = await import('../src/client/styles/base.css.ts')
  assert.match(BASE_CSS, /--mnav-sal:\s*env\(safe-area-inset-left,\s*0px\)/)
  assert.match(BASE_CSS, /--mnav-sar:\s*env\(safe-area-inset-right,\s*0px\)/)

  const phoneChromeSrc = fs.readFileSync(path.join(ROOT, 'src', 'client', 'effects', 'phone-chrome.ts'), 'utf8')
  assert.match(phoneChromeSrc, /data-ds-dark-theme/)
  assert.match(phoneChromeSrc, /prefers-color-scheme:\s*dark/)
  assert.match(phoneChromeSrc, /isIosOrIpadOsUserAgent/)

  const injectSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'inject.js'), 'utf8')
  assert.match(injectSrc, /body\[data-ds-dark-theme\] #dsh-zen-update-banner/)
  assert.match(injectSrc, /body\[data-ds-dark-theme\] #dsh-pwa-notif-hint/)
})

test('Fix 10: unified platform detection covers iPadOS 13+, global WebViews, Android wv, unlisted iOS WKWebView, and anchored xhs', async () => {
  const { detectPwaInstallPlatform, isInAppWebViewUserAgent, isIosOrIpadOsUserAgent } = await import('../src/client/pwa-install-guide.ts')

  // iPadOS 13+ reports Macintosh with maxTouchPoints > 1
  assert.equal(
    isIosOrIpadOsUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 5),
    true,
  )
  assert.equal(
    isIosOrIpadOsUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 0),
    false,
  )
  const ipadEnv = detectPwaInstallPlatform(
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
    false,
    5,
  )
  assert.equal(ipadEnv, 'ios-safari')

  // Global in-app WebViews
  for (const ua of [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/440.0]',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 310.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0 Mobile Safari/537.36',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Line/14.0.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 xhs/8.0',
  ]) {
    assert.equal(
      isInAppWebViewUserAgent(ua),
      true,
      `expected in-app-webview for UA: ${ua}`,
    )
    assert.equal(
      detectPwaInstallPlatform(ua, false),
      'in-app-webview',
      `expected detectPwaInstallPlatform=in-app-webview for UA: ${ua}`,
    )
  }

  // Anchored \bxhs\b should NOT match arbitrary substrings like XHSClient
  assert.equal(
    isInAppWebViewUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36 XHSClient/1.0'),
    false,
  )
})

test('Fix 8 & 11: deferred /pwa/inject.js immutable caching, app.css preload, and LAN_GATE_BASE_PATH subpath rewriting', async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>DSH</title><script type="module" src="./assets/index-Abc12345.js"></script></head><body><div id="root"></div></body></html>')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const targetPort = upstream.address().port
  const gw = startGateway(await freePort(), targetPort, { LAN_GATE_BASE_PATH: '/zen' })
  const port = await gw.ready
  try {
    const page = await gwRequest(port, { path: '/zen/', headers: { accept: 'text/html' } })
    assert.equal(page.status, 200)
    assert.match(page.body, /<link rel="manifest" href="\/zen\/pwa\/manifest\.json">/)
    assert.match(page.body, /<link rel="apple-touch-icon" href="\/zen\/pwa\/icons\/icon-maskable-192\.png">/)
    assert.match(page.body, /<link rel="preload" href="\/zen\/pwa\/app\.css" as="style"/)
    assert.match(page.body, /<noscript><link rel="stylesheet" href="\/zen\/pwa\/app\.css"><\/noscript>/)
    assert.match(page.body, /window\.__DSH_PWA__\.basePath="\/zen"/)
    assert.match(page.body, /window\.__DSH_PWA__\._bootInline=true/)
    const injectMatch = page.body.match(/<script defer src="(\/zen\/pwa\/inject\.js\?v=[a-f0-9]+)"><\/script>/)
    assert.ok(injectMatch, 'deferred versioned /zen/pwa/inject.js script tag present')

    const injectRes = await gwRequest(port, { path: injectMatch[1] })
    assert.equal(injectRes.status, 200)
    assert.match(injectRes.headers['cache-control'] || '', /immutable/)

    const manifestRes = await gwRequest(port, { path: '/zen/pwa/manifest.json' })
    assert.equal(manifestRes.status, 200)
    const manifest = JSON.parse(manifestRes.body)
    assert.equal(manifest.start_url, '/zen/')
    assert.equal(manifest.scope, '/zen/')
    assert.ok(manifest.icons.every((i) => i.src.startsWith('/zen/pwa/')))
    assert.ok(manifest.shortcuts.every((s) => s.url.startsWith('/zen/') && s.icons.every((i) => i.src.startsWith('/zen/pwa/'))))

    const swRes = await gwRequest(port, { path: '/zen/pwa/sw.js' })
    assert.equal(swRes.status, 200)
    assert.equal(swRes.headers['service-worker-allowed'], '/zen/')
    assert.ok(swRes.body.includes('const BASE_PATH = "/zen"'))

    const offlineRes = await gwRequest(port, { path: '/zen/pwa/offline.html' })
    assert.equal(offlineRes.status, 200)
    assert.ok(offlineRes.body.includes('window.__DSH_BASE_PATH__="/zen"'))
  } finally {
    await stopAll(upstream, gw.child)
  }
})
