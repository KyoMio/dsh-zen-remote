/* dsh-mobile-pwa · gateway smoke, BOOT_SHELL, long-cache, auth-exchange & Web Push E2E tests */
'use strict'
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert')
const { execFileSync, spawn } = require('node:child_process')
const net = require('node:net')
const http = require('node:http')
const http2 = require('node:http2')
const tls = require('node:tls')
const zlib = require('node:zlib')
const vm = require('node:vm')
const crypto = require('node:crypto')
const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const { startMockTarget, startMockAuthTarget, startGateway, startGatewayAt, request, stopAll, pairDevice, lanGateChildEnvFromRow, REMOTE_HEADERS } = require('./util.cjs')

const VIEWPORT_RE = /<meta[^>]*name=["']?viewport["']?[^>]*>/gi
const DSH_VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1" />'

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
    '</body></html>',
  ].join('\n')
}

let SHARED_PORT = 0
let sharedUpstream
let sharedGw
let sharedSeen = []
let sharedHandler = null
let onUpstreamSocket = null

before(async () => {
  const page = defaultPage()
  sharedUpstream = http.createServer((req, res) => {
    sharedSeen.push({ method: req.method, path: req.url, headers: req.headers })
    if (sharedHandler) { sharedHandler(req, res); return }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(page)
  })
  sharedUpstream.on('connection', (sock) => {
    if (onUpstreamSocket) onUpstreamSocket(sock)
  })
  await new Promise((resolve, reject) => {
    sharedUpstream.on('error', reject)
    sharedUpstream.listen(0, '127.0.0.1', resolve)
  })
  sharedGw = startGateway(0, sharedUpstream.address().port, { LAN_GATE_LOGO_TIMEOUT_MS: '120' })
  SHARED_PORT = await sharedGw.ready
})

after(async () => {
  await stopAll({
    close: (done) => {
      sharedUpstream.closeAllConnections?.()
      sharedUpstream.close(done)
    },
  }, sharedGw && sharedGw.child)
})

beforeEach(() => {
  sharedSeen = []
  sharedHandler = null
  onUpstreamSocket = null
})

test('gateway logo route: serves built-in Zen Remote SVGs on both exact paths without calling upstream', async () => {
  sharedHandler = () => {
    throw new Error('logo route must not proxy upstream third-party icons')
  }
  for (const p of ['/lan-gate/logo.svg', '/lan-gate/logo-dark.svg']) {
    const res = await request(SHARED_PORT, { path: p, headers: REMOTE_HEADERS })
    assert.strictEqual(res.status, 200, p)
    assert.strictEqual(res.headers['content-type'], 'image/svg+xml', p)
    assert.strictEqual(res.headers['x-content-type-options'], 'nosniff')
    assert.ok(res.body.includes('<svg') && res.body.includes('Zen Remote'), p)
  }
  assert.strictEqual(sharedSeen.length, 0)
})

test('gateway logo route: response headers are whitelisted, 200 carries CSP + nosniff; POST 405, HEAD bodyless', async () => {
  const res = await request(SHARED_PORT, { path: '/lan-gate/logo.svg', headers: REMOTE_HEADERS })
  assert.strictEqual(res.status, 200)
  assert.strictEqual(res.headers['content-type'], 'image/svg+xml')
  assert.strictEqual(res.headers['content-security-policy'], "default-src 'none'")
  assert.strictEqual(res.headers['x-content-type-options'], 'nosniff')
  assert.strictEqual(res.headers['cache-control'], 'public, max-age=300')

  const post = await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/logo.svg', headers: REMOTE_HEADERS, body: {} })
  assert.strictEqual(post.status, 405)

  const head = await request(SHARED_PORT, { method: 'HEAD', path: '/lan-gate/logo.svg', headers: REMOTE_HEADERS })
  assert.strictEqual(head.status, 200)
  assert.strictEqual(head.headers['content-type'], 'image/svg+xml')
  assert.strictEqual(head.body, '', 'HEAD answers headers only')
})

test('gateway logo route: lookalike paths and path variants hit the pairing wall', async () => {
  for (const p of ['/lan-gate/logo.svg/../x', '/lan-gate/logo.svg%2f..', '/favicon.svg', '/lan-gate/logo.svgx', '//lan-gate/logo.svg', '/LAN-GATE/logo.svg', '/lan-gate/logo.svg;x', 'http://evil.example/lan-gate/logo.svg']) {
    const res = await request(SHARED_PORT, { path: p, headers: REMOTE_HEADERS })
    assert.strictEqual(res.status, 401, p)
    assert.ok(res.body.includes('id="code"'), p + ' gets the pairing page, not the logo')
  }
})

test('gateway pairing page: styled shell with Zen Remote logo and the original form contract', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: REMOTE_HEADERS })
  assert.strictEqual(page.status, 401)
  assert.ok(page.body.includes('<picture class="logo">'), 'the logo is a picture element')
  assert.ok(page.body.includes('/lan-gate/logo.svg') && page.body.includes('/lan-gate/logo-dark.svg'))
  assert.ok(page.body.includes('media="(prefers-color-scheme: dark)"'), 'dark-mode sources/theme-color are present')
  assert.ok(page.body.includes('#f7f8fa') && page.body.includes('#151517'), 'light/dark page backgrounds')
  for (const id of ['id="code"', 'id="name"', 'id="go"', 'id="err"']) {
    assert.ok(page.body.includes(id), id + ' survives the restyle')
  }
})

test('gateway pairing page: shows the settings hint once in each language with explicit labels and Connect CTA', async () => {
  for (const [lang, settings, cta] of [
    ['en', 'DeepSeek Harness Plugins page', 'Connect'],
    ['zh-CN', 'DeepSeek Harness「插件」页', '确认连接'],
  ]) {
    const page = await request(SHARED_PORT, { path: '/', headers: { ...REMOTE_HEADERS, 'accept-language': lang } })
    assert.strictEqual(page.status, 401)
    const visibleHtml = page.body.split('<script>')[0]
    assert.ok(visibleHtml.match(/<p class="sub">[^<]+<\/p>/)?.[0].includes(settings), lang)
    assert.strictEqual(visibleHtml.split(settings).length - 1, 1, lang)
    assert.ok(visibleHtml.includes('<label for="code">'), lang + ' has explicit code label')
    assert.ok(visibleHtml.includes('<label for="name">'), lang + ' has explicit name label')
    assert.ok(visibleHtml.includes('id="go">' + cta + '</button>'), lang + ' uses updated submit CTA')
    assert.ok(!visibleHtml.includes('data-pwa-load-hint'), lang + ' omits repeated bottom first-load disclaimer')
  }
})

test('gateway pairing page: client-side validates 8-char code before fetch in ZH and EN', async () => {
  for (const [lang, expectedErr] of [
    ['zh-CN', '请输入完整的 8 位配对码'],
    ['en', 'Please enter the full 8-character pairing code'],
  ]) {
    const page = await request(SHARED_PORT, { path: '/', headers: { ...REMOTE_HEADERS, 'accept-language': lang } })
    assert.strictEqual(page.status, 401)
    const scriptMatch = page.body.match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(scriptMatch, `${lang} pairing page must include inline script`)

    let focusedCount = 0
    const makeEl = () => {
      const listeners = new Map()
      return {
        value: '',
        textContent: '',
        disabled: false,
        addEventListener(type, fn) {
          listeners.set(type, fn)
        },
        dispatch(type) {
          const fn = listeners.get(type)
          if (fn) fn.call(this)
        },
        focus() {
          focusedCount += 1
        },
      }
    }
    const elements = {
      code: makeEl(),
      name: makeEl(),
      go: makeEl(),
      err: makeEl(),
    }
    const fetchCalls = []
    const replaced = []
    const sandbox = {
      document: {
        getElementById(id) {
          return elements[id] ?? null
        },
      },
      fetch(url, init) {
        fetchCalls.push({ url, init })
        return Promise.resolve({
          status: 200,
          json: () => Promise.resolve({ ok: true }),
        })
      },
      location: {
        replace(target) {
          replaced.push(target)
        },
      },
    }
    vm.runInNewContext(scriptMatch[1], sandbox)

    for (const [raw, normalized] of [
      ['', ''],
      ['ABC', 'ABC'],
      ['ab23-cd4o01il', 'AB23CD4'],
    ]) {
      focusedCount = 0
      elements.code.value = raw
      elements.err.textContent = ''
      elements.go.disabled = false
      elements.go.dispatch('click')
      assert.strictEqual(elements.code.value, normalized, `${lang} normalizes "${raw}"`)
      assert.strictEqual(fetchCalls.length, 0, `${lang} blocks fetch for invalid "${raw}"`)
      assert.strictEqual(elements.err.textContent, expectedErr, `${lang} shows length error for "${raw}"`)
      assert.strictEqual(focusedCount, 1, `${lang} focuses code input on invalid "${raw}"`)
      assert.strictEqual(elements.go.disabled, false, `${lang} keeps submit enabled on invalid "${raw}"`)
    }

    elements.code.value = 'ab23-cd45'
    elements.name.value = 'My Phone'
    elements.go.dispatch('click')
    await new Promise((resolve) => setImmediate(resolve))
    assert.strictEqual(elements.code.value, 'AB23CD45')
    assert.strictEqual(elements.err.textContent, '')
    assert.strictEqual(fetchCalls.length, 1, `${lang} calls fetch for valid 8-char code`)
    assert.strictEqual(fetchCalls[0].url, '/lan-gate/pair/claim')
    assert.deepStrictEqual(JSON.parse(fetchCalls[0].init.body), { code: 'AB23CD45', name: 'My Phone' })
    assert.deepStrictEqual(replaced, ['/'])
  }
})

test('gateway: starts and reports pwa:true', async () => {
  const status = await request(SHARED_PORT, { path: '/lan-gate/status' })
  assert.strictEqual(status.status, 200)
  const j = JSON.parse(status.body)
  assert.strictEqual(j.state, 'running')
  assert.strictEqual(j.pwa, true)
})

test('gateway: serves PWA assets (/pwa/manifest.json, /pwa/sw.js)', async () => {
  const manifest = await request(SHARED_PORT, { path: '/pwa/manifest.json' })
  assert.strictEqual(manifest.status, 200)
  const manifestJson = JSON.parse(manifest.body)
  assert.strictEqual(manifestJson.display, 'standalone')
  assert.strictEqual(manifestJson.background_color, '#ffffff')
  assert.strictEqual(manifestJson.theme_color, '#ffffff')

  const sw = await request(SHARED_PORT, { path: '/pwa/sw.js' })
  assert.strictEqual(sw.status, 200)
  assert.ok(sw.body.includes('dsh-mobile-pwa'))
})

test('gateway: /pwa/sw.js response carries Service-Worker-Allowed: / so it can control the whole app', async () => {
  const sw = await request(SHARED_PORT, { path: '/pwa/sw.js' })
  assert.strictEqual(sw.status, 200)
  assert.strictEqual(sw.headers['service-worker-allowed'], '/')
  const offline = await request(SHARED_PORT, { path: '/pwa/offline.html' })
  assert.ok(sw.body.includes(JSON.stringify(offline.body)), 'a failed cache install still shows the same offline UI')

  const manifest = await request(SHARED_PORT, { path: '/pwa/manifest.json' })
  assert.strictEqual(manifest.headers['service-worker-allowed'], undefined)
})

test('gateway: injected bootstrap registers the service worker with scope "/"', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.match(page.body, /navigator\.serviceWorker\.register\(['"]\/pwa\/sw\.js['"],\s*\{\s*scope:\s*['"]\/['"]\s*\}\)/, 'register() call passes an explicit scope of "/"')
})

test('gateway: strips an upstream-supplied manifest link so the gateway\'s own /pwa/manifest.json is the only one and actually governs', async () => {
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="manifest" href="/manifest.webmanifest" /></head><body>ok</body></html>')
  }
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  const links = page.body.match(/<link[^>]*rel=["']?manifest["']?[^>]*>/gi) || []
  assert.strictEqual(links.length, 1, 'exactly one manifest link survives')
  assert.ok(links[0].includes('/pwa/manifest.json'), 'the surviving link is the gateway\'s own')
  assert.ok(!page.body.includes('/manifest.webmanifest'), 'the shadowed upstream manifest link is gone')
})

test('gateway: strips upstream apple/mobile PWA meta and touch-icon links and avoids black-translucent', async () => {
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end([
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
      '<meta name="apple-mobile-web-app-capable" content="yes">',
      '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
      '<meta name="apple-mobile-web-app-title" content="DSH">',
      '<meta name="mobile-web-app-capable" content="yes">',
      '<link rel="apple-touch-icon" href="/apple-touch-icon.png" />',
      '</head><body>ok</body></html>',
    ].join(''))
  }
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(page.status, 200)
  assert.ok(!/apple-mobile-web-app-status-bar-style/i.test(page.body), 'strips apple status-bar-style meta')
  assert.ok(!/black-translucent/i.test(page.body), 'never emits black-translucent')
  assert.ok(!/apple-mobile-web-app-capable/i.test(page.body), 'strips deprecated apple-mobile-web-app-capable meta')
  assert.ok(!/href="\/apple-touch-icon\.png"/i.test(page.body), 'strips duplicate upstream apple-touch-icon')
  assert.ok(page.body.includes('<meta name="mobile-web-app-capable" content="yes">'))
  assert.ok(page.body.includes('<meta name="apple-mobile-web-app-title" content="Zen Remote">'))
  assert.ok(page.body.includes('<link rel="apple-touch-icon" href="/pwa/icons/icon-maskable-192.png">'))
})

test('gateway: injects manifest link, PWA bootstrap & app.css into HTML (local)', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(page.status, 200)
  assert.ok(page.body.includes('rel="manifest"'), 'manifest link injected')
  assert.ok(page.body.includes('/pwa/app.css'), 'app.css linked')
  assert.ok(page.body.includes('window.__DSH_PWA__'), 'PWA bootstrap present')
  assert.match(page.body, /window\.__DSH_PWA__=\{vapid:"[A-Za-z0-9_-]{20,}",lang:"(zh|en)"\}/, 'real VAPID public key and resolved page language injected')
  assert.ok(!page.body.includes('href="/lan-gate/admin"'), 'no admin entry chip in injected HTML anymore')
})

test('starts the mobile session request before plugin preloads and keeps app CSS after DSH bootstrap', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(page.status, 200)
  const html = page.body
  const BOOTSTRAP = '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=testrev"></script>'
  const headEnd = html.indexOf('</head>')
  assert.ok(html.includes(BOOTSTRAP), 'fixture bootstrap script present after proxying')
  const catalog = html.indexOf("origFetch('/api/session/list'")
  assert.ok(catalog > 0 && catalog < html.indexOf('<link rel="preload"'), 'session request precedes the first large batch')
  assert.ok(html.indexOf('/pwa/app.css') > html.indexOf(BOOTSTRAP),
    '注入位置改了会让 0.1.2 的客户端引导拿不到模块表：app.css must come after the DSH bootstrap script')
  for (const marker of ['/pwa/app.css', 'window.__DSH_PWA__', '/pwa/manifest.json']) {
    const at = html.indexOf(marker)
    assert.ok(at !== -1 && at < headEnd, `injected marker "${marker}" sits before </head>`)
  }
  const bootReady = html.indexOf('__DSH_BOOT_READY__')
  assert.ok(bootReady > headEnd, '__DSH_BOOT_READY__ lives in the body tail')
  const tail = html.slice(bootReady)
  assert.ok(!tail.includes('/pwa/app.css') && !tail.includes('__DSH_PWA__') && !tail.includes('/pwa/manifest.json'),
    'nothing the gateway injected may follow the __DSH_BOOT_READY__ settlement script')
})

test('gateway: first-paint shell is self-contained on phones and absent on explicit desktop devices', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(page.status, 200)
  const html = page.body
  assert.ok(html.includes('<style data-dsh-zen-boot>'), 'shell CSS is inlined with the markup')
  assert.ok(html.includes('id="dsh-zen-boot"'), 'shell markup is inlined in the body')
  assert.ok(html.includes('@media (min-width:1024px){#dsh-zen-boot{display:none!important}}'),
    'desktop width hides the placeholder in CSS')
  assert.ok(!html.includes('dsh-zen-boot-expire'), 'no unconditional CSS fade that exposes a white empty root')
  assert.ok(!html.includes('#dsh-zen-boot .zb-debug{'), 'boot shell hides the former debug line CSS')
  assert.ok(!html.includes('id="dsh-zen-boot-debug"'), 'boot shell omits the bottom debug line markup')
  assert.ok(html.includes('data-zr-path="lan"'), 'boot shell carries the initial path context')
  assert.ok(html.includes('html[data-ds-theme-source="dark"] #dsh-zen-boot'), 'shell fills follow the host\'s resolved theme')
  assert.ok(html.includes('html[data-ds-theme-source="light"] #dsh-zen-boot'), 'including an explicitly pinned light theme')
  const bodyOpen = html.search(/<body[^>]*>/i)
  const shellAt = html.indexOf('id="dsh-zen-boot"')
  const bootReady = html.indexOf('__DSH_BOOT_READY__')
  assert.ok(bodyOpen >= 0 && shellAt > bodyOpen, 'shell lives in <body>')
  assert.ok(bootReady < 0 || shellAt < bootReady, 'shell is parsed before DSH settles')
  const shell = html.slice(html.indexOf('<style data-dsh-zen-boot>'), html.indexOf('</script>', shellAt))
  assert.match(shell, /id="dsh-zen-boot-msg"[^>]*role="status"/, 'status changes are announced')
  assert.match(shell, /<button[^>]*data-act="retry"[^>]*hidden/, 'the single retry action starts hidden')
  assert.match(shell, /\.zb-bar\{[^}]*animation:[^}]*infinite/, 'the progress bar loops')
  assert.match(shell, /prefers-reduced-motion:\s*reduce[^}]*\.zb-bar\{[^}]*animation:none/, 'the bar respects reduced motion')
  assert.doesNotMatch(shell, /scaleX|PerformanceObserver|aria-valuenow/, 'no simulated progress')
  assert.ok(!/https?:\/\//.test(shell), 'placeholder references no external URL')
  assert.ok(!/url\(/.test(html.slice(html.indexOf('<style data-dsh-zen-boot>'), shellAt)),
    'placeholder CSS loads no images or fonts')

  const { cookie, id } = await pairDevice(SHARED_PORT, 'desk')
  await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'set-kind', id, kind: 'desktop' } })
  const desktop = await request(SHARED_PORT, { path: '/', headers: Object.assign({ accept: 'text/html', cookie }, REMOTE_HEADERS) })
  assert.ok(!desktop.body.includes('dsh-zen-boot'), 'explicit desktop gets no mobile placeholder')
})

test('gateway: only content-addressed /assets/ gets immutable caching', async () => {
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/assets/index-ZZZZ1111.js') {
      const body = zlib.gzipSync('<!doctype html><html><head></head><body>login</body></html>')
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' })
      res.end(body)
      return
    }
    const isStatic = /\.(?:js|css|woff2)$/.test(u)
    let contentType = 'text/html; charset=utf-8'
    if (/\.(?:m?js)$/.test(u)) contentType = 'text/javascript; charset=utf-8'
    else if (/\.css$/.test(u)) contentType = 'text/css; charset=utf-8'
    else if (/\.woff2$/.test(u)) contentType = 'font/woff2'
    const headers = { 'content-type': contentType }
    if (u === '/assets/vendor-DcuzkuQH.js') headers['cache-control'] = 'no-cache'
    if (u === '/assets/secret-DcuzkuQH.js') headers['cache-control'] = 'no-store'
    if (u === '/assets/priv-DcuzkuQH.js') headers['cache-control'] = 'private, max-age=60'
    if (u === '/assets/app.css') headers['cache-control'] = 'no-cache'
    res.writeHead(200, headers)
    res.end(isStatic ? 'console.log(1)' : '<!doctype html><html><head></head><body>ok</body></html>')
  }
  for (const p of ['/assets/index-CN7NIWNw.js', '/assets/langs/cpp-DddhVWhK.js', '/assets/fonts/montserrat-light-Cvd2VjE_.woff2']) {
    const res = await request(SHARED_PORT, { path: p })
    assert.strictEqual(res.status, 200, p)
    assert.strictEqual(res.headers['cache-control'], 'public, max-age=31536000, immutable', p + ' is content-addressed')
  }
  const upstreamOwn = await request(SHARED_PORT, { path: '/assets/vendor-DcuzkuQH.js' })
  assert.strictEqual(upstreamOwn.headers['cache-control'], 'no-cache', 'an upstream directive on a hashed path wins')
  const noStore = await request(SHARED_PORT, { path: '/assets/secret-DcuzkuQH.js' })
  assert.strictEqual(noStore.headers['cache-control'], 'no-store', 'no-store on a hashed path stays authoritative')
  const privateRes = await request(SHARED_PORT, { path: '/assets/priv-DcuzkuQH.js' })
  assert.strictEqual(privateRes.headers['cache-control'], 'private, max-age=60', 'private on a hashed path stays authoritative')
  for (const p of ['/assets/vendor-bootstrap.css', '/assets/app-BOOTSTRAP.js']) {
    const res = await request(SHARED_PORT, { path: p })
    assert.strictEqual(res.status, 200, p)
    assert.strictEqual(res.headers['cache-control'], undefined, p + ' only looks hash-shaped, not content-addressed')
  }
  const compressed = await request(SHARED_PORT, { path: '/assets/index-ZZZZ1111.js' })
  assert.strictEqual(compressed.headers['content-encoding'], 'gzip')
  assert.strictEqual(compressed.headers['cache-control'], undefined, 'HTML is never marked immutable, whatever its encoding')
  const plain = await request(SHARED_PORT, { path: '/assets/app.css' })
  assert.strictEqual(plain.headers['cache-control'], 'no-cache', 'an upstream directive is not overridden')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(page.headers['cache-control'], 'no-store', 'HTML stays uncached')
})

test('gateway: boot manifest combo batches assemble per-plugin parts with exact UTF-8 lengths', async () => {
  const manifest = {
    rev: 'graph-1',
    entries: [
      { id: 'pkg-a', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111' },
      { id: 'pkg-b', url: 'plugins/??pkg-b/client.js&rev=bbbb2222', rev: 'bbbb2222' },
      { id: 'pkg-c', url: 'plugins/??pkg-c/client.js&rev=cccc3333', rev: 'cccc3333' }
    ],
    batches: [
      { phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0', rev: 'd0d0e0e0', entries: ['pkg-a', 'pkg-b', 'pkg-c'] }
    ]
  }
  const html = '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script></head><body><div id="root"></div></body></html>'
  const parts = {
    'pkg-a': '/*A*/',
    'pkg-b': '/*B-中*/',
    'pkg-c': '/*C*/'
  }
  const partPaths = []
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    const single = /^\/plugins\/\?\?(pkg-[abc])\/client\.js&rev=[a-f0-9]+$/.exec(u)
    if (single) {
      partPaths.push(u)
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(parts[single[1]])
      return
    }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end('/*batch-fallback*/')
  }
  const paired = await pairDevice(SHARED_PORT, 'parts-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  const page = await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  assert.strictEqual(page.status, 200)

  const comboPath = '/plugins/??pkg-a/client.js,pkg-b/client.js,pkg-c/client.js&rev=d0d0e0e0'
  const first = await request(SHARED_PORT, { path: comboPath, headers })
  assert.strictEqual(first.status, 200)
  assert.strictEqual(first.body, parts['pkg-a'] + '\n;\n' + parts['pkg-b'] + '\n;\n' + parts['pkg-c'])
  assert.strictEqual(first.headers['x-dsh-part-meta'], JSON.stringify([
    { id: 'pkg-a', rev: 'aaaa1111' },
    { id: 'pkg-b', rev: 'bbbb2222' },
    { id: 'pkg-c', rev: 'cccc3333' }
  ]))
  assert.strictEqual(first.headers['x-dsh-part-lengths'], [
    Buffer.byteLength(parts['pkg-a']),
    Buffer.byteLength(parts['pkg-b']),
    Buffer.byteLength(parts['pkg-c'])
  ].join(','))
  assert.strictEqual(partPaths.length, 3, 'missing parts fetched once each over loopback')
  const fetched = sharedSeen.filter((r) => r.path.startsWith('/plugins/??pkg-'))
  assert.ok(fetched.every((r) => r.headers['accept-encoding'] === 'identity'), 'part fetch asks for identity encoding')
  assert.ok(fetched.every((r) => !String(r.headers.cookie || '').includes('lg_device=')), 'gateway device cookie is not sent upstream')

  const second = await request(SHARED_PORT, { path: comboPath, headers })
  assert.strictEqual(second.body, first.body)
  assert.strictEqual(partPaths.length, 3, 'cached parts are reused without hitting upstream again')

  const unknown = await request(SHARED_PORT, {
    path: '/plugins/??unknown/client.js&rev=deadbeef',
    headers: { ...headers, 'x-dsh-want-parts': '1' }
  })
  assert.strictEqual(unknown.status, 409, 'want-parts on an unregistered combo is rejected')
  assert.strictEqual(unknown.headers['x-dsh-part-meta'], undefined)
  const fallback = await request(SHARED_PORT, { path: '/plugins/??unknown/client.js&rev=deadbeef', headers })
  assert.strictEqual(fallback.status, 200)
  assert.strictEqual(fallback.body, '/*batch-fallback*/', 'legacy combo falls back to the standard proxy')
  assert.strictEqual(fallback.headers['x-dsh-part-meta'], undefined)
})

test('gateway: plugin-delta is authenticated, allowlisted against the boot manifest and returns one gzipped payload', async () => {
  const manifest = {
    rev: 'graph-2',
    entries: [
      { id: 'pkg-a', url: 'plugins/??pkg-a/client.js&rev=aaaa9999', rev: 'aaaa9999' },
      { id: 'pkg-b', url: 'plugins/??pkg-b/client.js&rev=bbbb8888', rev: 'bbbb8888' }
    ],
    batches: [
      { phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-a', 'pkg-b'] }
    ]
  }
  const html = '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script></head><body><div id="root"></div></body></html>'
  const parts = { 'pkg-a': '/*delta-A*/', 'pkg-b': '/*delta-B*/' }
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
      return
    }
    const single = /^\/plugins\/\?\?(pkg-[ab])\/client\.js&rev=[a-f0-9]+$/.exec(u)
    if (single) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(parts[single[1]])
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('missing')
  }
  const paired = await pairDevice(SHARED_PORT, 'delta-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })

  const delta = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: [{ id: 'pkg-a', rev: 'aaaa9999' }, { id: 'pkg-b', rev: 'bbbb8888' }]
  })
  assert.strictEqual(delta.status, 200)
  assert.strictEqual(delta.headers['content-encoding'], 'gzip', 'delta is always one gzipped response')
  assert.strictEqual(zlib.gunzipSync(delta.raw).toString('utf8'), parts['pkg-a'] + '\n;\n' + parts['pkg-b'])
  assert.strictEqual(delta.headers['x-dsh-part-meta'], JSON.stringify([
    { id: 'pkg-a', rev: 'aaaa9999' },
    { id: 'pkg-b', rev: 'bbbb8888' }
  ]))
  assert.strictEqual(delta.headers['x-dsh-part-lengths'], [
    Buffer.byteLength(parts['pkg-a']),
    Buffer.byteLength(parts['pkg-b'])
  ].join(','))

  const notAllowed = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: [{ id: 'pkg-a', rev: 'ffff9999' }]
  })
  assert.strictEqual(notAllowed.status, 409, 'rev mismatch is a manifest conflict, never 403 auth loss')
  const unknownId = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: [{ id: 'pkg-z', rev: 'aaaa9999' }]
  })
  assert.strictEqual(unknownId.status, 409)
  const malformed = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: { id: 'pkg-a', rev: 'aaaa9999' }
  })
  assert.strictEqual(malformed.status, 400)
  const unpaired = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers: REMOTE_HEADERS,
    body: [{ id: 'pkg-a', rev: 'aaaa9999' }]
  })
  assert.strictEqual(unpaired.status, 401, 'unpaired remote cannot use plugin-delta')
  const getOnly = await request(SHARED_PORT, { path: '/lan-gate/plugin-delta', headers })
  assert.strictEqual(getOnly.status, 405)
})

test('gateway: forced gzip failure on plugin-delta returns an error while optional gzip still falls back to raw body', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-gzip-fail-'))
  const hookFile = path.join(tmpDir, 'gzip-fail-hook.cjs')
  fs.writeFileSync(hookFile, [
    "'use strict'",
    "const zlib = require('node:zlib')",
    'zlib.gzip = function (buf, opts, cb) {',
    "  if (typeof opts === 'function') cb = opts",
    "  setImmediate(function () { cb(new Error('forced-gzip-failure')) })",
    '}',
  ].join('\n'))

  const graph = {
    rev: 'gzip-fail-rev',
    entries: [{ id: 'pkg-fail', rev: 'aaaa1111', url: 'plugins/??pkg-fail/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-fail/client.js&rev=bbbb2222', rev: 'bbbb2222', entries: ['pkg-fail'] }],
  }
  const page = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = '
    + JSON.stringify(graph)
    + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div><!-- '
    + 'z'.repeat(2048) + ' --></body></html>'
  const pluginBody = 'export const gzipFailPart = 1;\n'
  sharedHandler = (req, res) => {
    if (String(req.url || '').startsWith('/plugins/??')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(pluginBody)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  }

  const gw = startGateway(0, sharedUpstream.address().port, {
    NODE_OPTIONS: (process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + ' ' : '') + '--require="' + hookFile.replace(/\\/g, '/') + '"',
  })
  t.after(async () => {
    await stopAll(null, gw.child)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  })
  const port = await gw.ready
  const paired = await pairDevice(port, 'gzip-fail-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }

  const boot = await request(port, { path: '/', headers: { ...headers, accept: 'text/html' } })
  assert.strictEqual(boot.status, 200)

  const fallback = await request(port, { path: '/', headers: { ...headers, accept: 'text/html', 'accept-encoding': 'gzip' } })
  assert.strictEqual(fallback.status, 200, 'optional gzip failure keeps the 200 raw fallback')
  assert.strictEqual(fallback.headers['content-encoding'], undefined)
  assert.match(fallback.headers.vary || '', /\bAccept-Encoding\b/i)
  assert.strictEqual(fallback.headers['content-length'], String(fallback.raw.length))
  assert.ok(fallback.body.includes('id="root"'))

  const deltaFail = await request(port, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers: { ...headers, 'accept-encoding': 'gzip' },
    body: JSON.stringify([{ id: 'pkg-fail', rev: 'aaaa1111' }]),
  })
  assert.strictEqual(deltaFail.status, 500, 'forced gzip failure must not return 200 uncompressed payload')
  assert.strictEqual(deltaFail.headers['content-encoding'], undefined)
  assert.deepStrictEqual(JSON.parse(deltaFail.body), { ok: false, reason: 'compression-failed' })
})

test('gateway: revalidate GET / carries a weak ETag, answers 304 on match, and never precedes 401/403', async () => {
  const graph1 = {
    rev: 'etag-1',
    entries: [
      { id: 'pkg-a', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111' },
      { id: 'pkg-b', url: 'plugins/??pkg-b/client.js&rev=bbbb2222', rev: 'bbbb2222' }
    ],
    batches: [
      { phase: 'application', url: 'plugins/??pkg-a/client.js,pkg-b/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-a', 'pkg-b'] }
    ]
  }
  const graph2 = {
    rev: 'etag-2',
    entries: graph1.entries,
    batches: [
      { phase: 'application', url: 'plugins/??pkg-b/client.js,pkg-a/client.js&rev=f0f0a0a0', rev: 'f0f0a0a0', entries: ['pkg-b', 'pkg-a'] }
    ]
  }
  const pageFor = (graph) => '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div><!-- ' + 'p'.repeat(2048) + ' --></body></html>'
  let currentHtml = pageFor(graph1)
  let upstreamStatus = 200
  sharedHandler = (_req, res) => {
    if (upstreamStatus !== 200) {
      res.writeHead(upstreamStatus, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('rejected')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(currentHtml)
  }
  const paired = await pairDevice(SHARED_PORT, 'etag-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"[A-Za-z0-9_-]+"$/, 'weak ETag derived from the launch signature')
  assert.strictEqual(first.headers['cache-control'], 'no-store')

  const notModified = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(notModified.status, 304)
  assert.strictEqual(notModified.body, '')
  assert.strictEqual(notModified.headers['cache-control'], 'no-store')
  assert.strictEqual(notModified.headers.etag, first.headers.etag)
  assert.match(notModified.headers.vary || '', /\bAccept-Encoding\b/i, 'compressible HTML 304 varies on Accept-Encoding')

  const postRevalidate = await request(SHARED_PORT, {
    method: 'POST',
    path: '/',
    headers: { ...headers, 'if-none-match': first.headers.etag, 'accept-encoding': 'gzip' },
  })
  assert.strictEqual(postRevalidate.status, 200, 'POST revalidation never answers 304')
  assert.strictEqual(postRevalidate.headers['content-encoding'], 'gzip')

  const mismatch = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': 'W/"other"' } })
  assert.strictEqual(mismatch.status, 200)

  const english = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'accept-language': 'en' } })
  assert.strictEqual(english.status, 200)
  assert.notStrictEqual(english.headers.etag, first.headers.etag, 'pwaBoot config digest participates in the ETag')

  currentHtml = pageFor(graph2)
  const graphChanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(graphChanged.status, 200, 'a changed boot graph must not match the old ETag')
  assert.notStrictEqual(graphChanged.headers.etag, first.headers.etag, 'ordered __DSH_BOOT__ graph participates in the ETag')
  assert.ok(graphChanged.body.includes('f0f0a0a0'), 'the new graph is delivered')

  currentHtml = '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph2) + '</script></head><body><div id="root"></div></body></html>'
  const unknown = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': graphChanged.headers.etag } })
  assert.strictEqual(unknown.status, 200, 'unknown shell structure is never eligible for 304')
  assert.strictEqual(unknown.headers.etag, undefined, 'unknown shell structure carries no ETag')

  currentHtml = pageFor(graph1)
  upstreamStatus = 401
  const unauth = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(unauth.status, 401, 'upstream 401 is checked before If-None-Match can return 304')
  upstreamStatus = 403
  const forbidden = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(forbidden.status, 403, 'upstream 403 is checked before If-None-Match can return 304')
})

test('gateway: HTML 304 preserves upstream Vary dimensions alongside Accept-Encoding for identity and gzip requests', async () => {
  const graph = {
    rev: 'vary-rev',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-a'] }],
  }
  const page = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = '
    + JSON.stringify(graph)
    + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div><!-- '
    + 'v'.repeat(2048) + ' --></body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'Vary': 'Accept-Language, Origin' })
    res.end(page)
  }
  const paired = await pairDevice(SHARED_PORT, 'vary-phone')
  const base = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }

  for (const acceptEncoding of ['identity', 'gzip']) {
    const headers = { ...base, 'accept-encoding': acceptEncoding }
    const first = await request(SHARED_PORT, { path: '/', headers })
    assert.strictEqual(first.status, 200)
    assert.strictEqual(first.headers['content-encoding'], acceptEncoding === 'gzip' ? 'gzip' : undefined)
    const firstVary = String(first.headers.vary || '')
    assert.match(firstVary, /\bAccept-Language\b/i)
    assert.match(firstVary, /\bOrigin\b/i)
    assert.match(firstVary, /\bAccept-Encoding\b/i)
    assert.strictEqual((firstVary.match(/\bAccept-Encoding\b/gi) || []).length, 1, 'Accept-Encoding appears once in 200 Vary')

    const notModified = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
    assert.strictEqual(notModified.status, 304, acceptEncoding)
    assert.strictEqual(notModified.raw.length, 0)
    const notModifiedVary = String(notModified.headers.vary || '')
    assert.match(notModifiedVary, /\bAccept-Language\b/i, '304 keeps upstream Accept-Language dimension')
    assert.match(notModifiedVary, /\bOrigin\b/i, '304 keeps upstream Origin dimension')
    assert.match(notModifiedVary, /\bAccept-Encoding\b/i, '304 keeps Accept-Encoding dimension')
    assert.strictEqual((notModifiedVary.match(/\bAccept-Encoding\b/gi) || []).length, 1, 'Accept-Encoding appears once in 304 Vary')
    assert.strictEqual(notModifiedVary, firstVary, '304 Vary matches 200 Vary')
  }
})

function extractBootShellScript(html) {
  const match = html.slice(html.indexOf('id="dsh-zen-boot"')).match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match, 'the inlined shell includes a startup script')
  return match[1]
}
function runBootShellScript(script, opts) {
  const removed = []
  const shell = { parentNode: { removeChild: (node) => removed.push(node) } }
  const root = { childElementCount: opts.rootChildren || 0 }
  const rootAvailable = opts.rootAvailable !== false
  let dcl = null
  const observers = []
  function MutationObserver(cb) { this.cb = cb; this.observe = () => {}; this.disconnect = () => { this.disconnected = true }; observers.push(this) }
  const document = {
    readyState: 'loading',
    documentElement: {},
    getElementById: (id) => id === 'dsh-zen-boot' ? shell : (id === 'root' && rootAvailable ? root : null),
    addEventListener: (type, fn) => { if (type === 'DOMContentLoaded') dcl = fn }
  }
  vm.runInNewContext(script, { document, MutationObserver }, { filename: 'boot-shell.js' })
  return {
    removed,
    root,
    observers,
    fireDcl: () => { assert.strictEqual(typeof dcl, 'function'); dcl() },
  }
}

test('gateway: without the head script, the inline fallback dismisses on real UI and skips the host placeholder', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  const script = extractBootShellScript(page.body)

  const immediate = runBootShellScript(script, { rootChildren: 1 })
  assert.strictEqual(immediate.removed.length, 0)
  immediate.fireDcl()
  assert.strictEqual(immediate.removed.length, 1, 'removed at DOMContentLoaded')

  const late = runBootShellScript(script, { rootChildren: 0 })
  late.fireDcl()
  assert.strictEqual(late.removed.length, 0, 'shell stays while the host is empty')
  assert.ok(late.observers.length >= 1, 'observer installed on #root')
  // DSH mounts <div data-dsh-boot=""> while loading plugins — splash must remain visible
  late.root.childElementCount = 1
  late.root.firstElementChild = { hasAttribute: (attr) => attr === 'data-dsh-boot' }
  late.observers[0].cb()
  assert.strictEqual(late.removed.length, 0, 'splash stays visible over data-dsh-boot placeholder')
  // Replaced by real workspace UI ([data-slot="root"]) — splash removes synchronously
  late.root.firstElementChild = { hasAttribute: () => false }
  late.observers[0].cb()
  assert.strictEqual(late.removed.length, 1, 'removed when real workspace renders')

  const missing = runBootShellScript(script, { rootAvailable: false })
  missing.fireDcl()
  assert.strictEqual(missing.removed.length, 1, 'a document without #root is not the SPA')
})

test('gateway: gzips HTML and /pwa/* textual assets when Accept-Encoding: gzip is accepted', async () => {
  const bigHtml = '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div>' + 'a'.repeat(4000) + '</body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(bigHtml)
  }

  const rawRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: SHARED_PORT, path: '/', headers: { accept: 'text/html', 'accept-encoding': 'gzip' } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.strictEqual(rawRes.status, 200)
  assert.strictEqual(rawRes.headers['content-encoding'], 'gzip')
  assert.match(String(rawRes.headers.vary || ''), /Accept-Encoding/i)
  const inflated = zlib.gunzipSync(rawRes.buf).toString('utf8')
  assert.ok(inflated.includes('id="dsh-zen-boot"'))
  assert.ok(inflated.includes('id="dsh-zen-boot-bar"'))
  assert.ok(inflated.includes('history.replaceState'))
  assert.ok(rawRes.buf.length < Buffer.byteLength(inflated, 'utf8') / 2)

  const pwaRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: SHARED_PORT, path: '/pwa/direct-client.js', headers: { 'accept-encoding': 'gzip' } }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
  assert.strictEqual(pwaRes.status, 200)
  assert.strictEqual(pwaRes.headers['content-encoding'], 'gzip')
  assert.ok(zlib.gunzipSync(pwaRes.buf).toString('utf8').includes('DirectAwareWebSocket'))
})

test('gateway: non-SPA HTML (no <head> or no #root) gets no boot shell', async () => {
  for (const html of ['<body><main>no head</main></body>',
                      '<!doctype html><html><head><meta charset="utf-8"></head><body><main>plugin preview</main></body></html>']) {
    sharedHandler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(html)
    }
    const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
    assert.ok(!page.body.includes('dsh-zen-boot'), 'no overlay for ' + html.slice(0, 40))
  }
})

function extractInlineScripts(html) {
  const out = []
  const re = /<script([^>]*)>([\s\S]*?)<\/script>/gi
  let m
  while ((m = re.exec(html))) { if (!/src\s*=/.test(m[1])) out.push(m[2]) }
  return out
}
function balanced(s) {
  let depth = 0
  for (const ch of s) {
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth < 0) return false }
  }
  return depth === 0
}

test('gateway: adds a normalized auto-fit viewport meta when upstream has none', async () => {
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><meta charset="utf-8"></head><body>ok</body></html>')
  }
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  const metas = page.body.match(VIEWPORT_RE) || []
  assert.strictEqual(metas.length, 1, 'exactly one viewport meta')
  assert.match(metas[0], /width=device-width,\s*initial-scale=1/)
  assert.doesNotMatch(metas[0], /viewport-fit/)
})

test('gateway: rewrites an existing viewport meta to strip viewport-fit=cover without duplicating', async () => {
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" /></head><body>ok</body></html>')
  }
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  const metas = page.body.match(VIEWPORT_RE) || []
  assert.strictEqual(metas.length, 1, 'exactly one viewport meta')
  assert.match(metas[0], /width=device-width,\s*initial-scale=1/)
  assert.doesNotMatch(metas[0], /viewport-fit/)
})

test('gateway: leaves the viewport alone for kind=desktop devices', async () => {
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' + DSH_VIEWPORT + '</head><body>ok</body></html>')
  }
  const { cookie, id } = await pairDevice(SHARED_PORT, 'desk')
  await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'set-kind', id, kind: 'desktop' } })
  const page = await request(SHARED_PORT, { path: '/', headers: Object.assign({ accept: 'text/html', cookie }, REMOTE_HEADERS) })
  assert.ok(page.body.includes('data-lan-device="desktop"'), 'served as a desktop device')
  const metas = page.body.match(VIEWPORT_RE) || []
  assert.strictEqual(metas.length, 1)
  assert.doesNotMatch(metas[0], /viewport-fit/)
})

test('gateway: injected inline scripts have balanced braces (quoting bug guard)', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  const scripts = extractInlineScripts(page.body)
  assert.ok(scripts.length > 0, 'expected inline scripts')
  for (const s of scripts) {
    assert.ok(balanced(s), 'inline script braces balanced: ' + s.slice(0, 40))
    assert.doesNotThrow(() => new vm.Script(s), 'inline script compiles: ' + s.slice(0, 40))
  }
  assert.ok(page.body.includes('randomUUID'), 'uuid polyfill present')
  assert.ok(page.body.includes('consumeSessionListPrefetch'), 'session list prefetch wired into inject.js')
  assert.ok(page.body.includes('dsh-mobile-nav.session-list'), 'auth-lost handler clears cached session list')
})

function deviceAttr(html) {
  const m = html.match(/<html[^>]*\bdata-lan-device="([^"]*)"/)
  return m ? m[1] : null
}
function cssShellApplies(html) { return deviceAttr(html) !== 'desktop' }
function touchGesturesLoad(html) { return deviceAttr(html) !== 'desktop' }

test('app.css no longer gates on the literal "phone" value; it gates on non-desktop', async () => {
  const css = await request(SHARED_PORT, { path: '/pwa/app.css' })
  assert.strictEqual(css.status, 200)
  const rulesOnly = css.body.replace(/\/\*[\s\S]*?\*\//g, '')
  assert.ok(!rulesOnly.includes('[data-lan-device="phone"]'), 'no rule left gated on literal phone')
  assert.ok(rulesOnly.includes(':not([data-lan-device="desktop"])'), 'rules gate on non-desktop instead')
})

test('inject.js loads touch-gestures.js for non-desktop, not only literal "phone"', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.ok(page.body.includes("!== 'desktop'"), 'load gate checks non-desktop')
  assert.ok(!page.body.includes("=== 'phone'"), 'no lingering literal-phone gate')
})

test('device gating: an auto-kind paired device (a real phone\'s default) gets the shell CSS + touch gestures', async () => {
  const { cookie } = await pairDevice(SHARED_PORT, '手机-auto')
  const page = await request(SHARED_PORT, { path: '/', headers: Object.assign({ accept: 'text/html', cookie }, REMOTE_HEADERS) })
  assert.strictEqual(deviceAttr(page.body), null, 'auto kind carries no data-lan-device attribute')
  assert.ok(cssShellApplies(page.body), 'app.css :not(desktop) selector matches an auto device')
  assert.ok(touchGesturesLoad(page.body), 'touch-gestures.js loads for an auto device')
})

test('device gating: a device explicitly pinned to "desktop" does NOT get the shell CSS or touch gestures', async () => {
  const { cookie, id } = await pairDevice(SHARED_PORT, '电脑')
  await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'set-kind', id, kind: 'desktop' } })
  const page = await request(SHARED_PORT, { path: '/', headers: Object.assign({ accept: 'text/html', cookie }, REMOTE_HEADERS) })
  assert.strictEqual(deviceAttr(page.body), 'desktop')
  assert.ok(!cssShellApplies(page.body), 'app.css :not(desktop) selector excludes an explicit desktop device')
  assert.ok(!touchGesturesLoad(page.body), 'touch-gestures.js does not load for an explicit desktop device')
})

test('injected HTML carries no trace of the old inline DEVICE_CSS block', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.ok(!page.body.includes('.Sh0Q9G_triggerLabel'), 'no hashed composer-label selector')
  assert.ok(!page.body.includes('--dsw-font-s-14-font-size'), 'no old font-size-variable compression block')
  assert.ok(!page.body.includes('min-height:44px'), 'no old touch-target min-height rule')
  assert.ok(!page.body.includes('@media (max-width:820px)'), 'no old 820px fallback block')
  assert.ok(page.body.includes('<link rel="stylesheet" href="/pwa/app.css">'), 'app.css link still present')
})

test('manifest + icons are readable without the device cookie (credential-less browser fetch)', async () => {
  const manifest = await request(SHARED_PORT, { path: '/pwa/manifest.json', headers: REMOTE_HEADERS })
  assert.equal(manifest.status, 200, 'manifest served without auth')
  assert.ok(manifest.body.includes('"Zen Remote"'), 'gateway manifest carries Zen Remote brand, not the pairing page')
  const icon = await request(SHARED_PORT, { path: '/pwa/icons/icon-192.png', headers: REMOTE_HEADERS })
  assert.equal(icon.status, 200, 'icons served without auth')
  const sw = await request(SHARED_PORT, { path: '/pwa/sw.js', headers: REMOTE_HEADERS })
  assert.notEqual(sw.status, 200, 'sw.js still requires pairing')
})

async function bootAuth(opts) {
  const target = await startMockAuthTarget(0, opts)
  const targetPort = target.server.address().port
  const gw = startGateway(0, targetPort, { LAN_GATE_UPSTREAM_TOKEN_URL: 'http://127.0.0.1:' + targetPort + '/?token=TESTTOKEN' })
  const port = await gw.ready
  return { port, targetPort, target, gw, stop: () => stopAll(target.server, gw.child) }
}

test('auth exchange: a cookie-less HTML GET is swapped for the upstream token, then lands on the injected page', async () => {
  const { port, targetPort, target, stop } = await bootAuth()
  try {
    const first = await request(port, { path: '/', headers: { accept: 'text/html' } })
    assert.strictEqual(first.status, 303, 'a cookie-less HTML navigation is answered with 303')
    const cookies = first.headers['set-cookie'] || []
    assert.ok(Array.isArray(cookies) && cookies.length > 0, 'the upstream set-cookie is passed through')
    assert.match(cookies[0], /^dsh-auth-x=v;/, 'the upstream cookie value arrives verbatim')
    assert.match(cookies[0], /;\s*SameSite=Lax\b/i, 'SameSite=Strict is relaxed to SameSite=Lax so standalone redirects carry it')
    assert.doesNotMatch(cookies[0], /;\s*SameSite=Strict\b/i, 'SameSite=Strict must not remain on exchanged cookie')
    assert.ok(String(first.headers.location || '').indexOf('dsh-auth-retry=1') >= 0, 'location carries the retry marker')

    const paired = await pairDevice(port, 'https-auth-phone')
    const httpsFirst = await request(port, { path: '/from-https', headers: Object.assign({ accept: 'text/html', cookie: paired.cookie }, REMOTE_HEADERS) })
    assert.strictEqual(httpsFirst.status, 303)
    const httpsCookies = httpsFirst.headers['set-cookie'] || []
    assert.ok(httpsCookies.length > 0)
    assert.match(httpsCookies[0], /;\s*SameSite=Lax\b/i)
    assert.match(httpsCookies[0], /;\s*Secure\b/i, 'HTTPS forwarded exchange ensures Secure attribute')

    const cookie = String(cookies[0]).split(';')[0]
    const second = await request(port, { path: first.headers.location, headers: { accept: 'text/html', cookie } })
    assert.strictEqual(second.status, 200, 'following the redirect with the cookie reaches the page')
    assert.ok(second.body.includes('/pwa/app.css'), 'the served page carries the gateway injection')

    const third = await request(port, { path: first.headers.location, headers: { accept: 'text/html' } })
    assert.strictEqual(third.status, 200, 'a marked 401 is served the tap-through page, not redirected')
    assert.ok(third.body.indexOf('href="') >= 0, 'the tap-through page carries a same-site link')
    assert.strictEqual(third.headers['location'], undefined, 'no third redirect')

    const apiRes = await request(port, { path: '/api/x', headers: { accept: 'text/html' } })
    assert.strictEqual(apiRes.status, 401)
    assert.strictEqual(apiRes.headers['set-cookie'], undefined, 'no cookie minted for an API call')
    assert.strictEqual(apiRes.headers['location'], undefined, 'no redirect for an API call')

    const exchange = target.seen.find((r) => r.method === 'GET' && String(r.path).indexOf('token=') >= 0)
    assert.ok(exchange, 'the gateway performed one token exchange')
    assert.strictEqual(exchange.headers.host, '127.0.0.1:' + targetPort, 'exchange Host is the loopback target, not the public domain')
  } finally { await stop() }
})

test('auth exchange: paired mobile homepage gets HTML and renewed DSH cookie in one response', async () => {
  const { port, stop } = await bootAuth()
  try {
    const paired = await pairDevice(port, 'paired-home')
    const headers = { ...REMOTE_HEADERS, accept: 'text/html', cookie: paired.cookie }
    const first = await request(port, { path: '/', headers })
    assert.equal(first.status, 200)
    assert.match(first.body, /id="dsh-zen-boot"/)
    assert.match(first.headers['set-cookie'][0], /^dsh-auth-x=v;.*Secure/i)
    const normal = await request(port, { path: '/', headers: { ...headers, 'sec-fetch-site': 'cross-site' } })
    assert.equal(normal.status, 303, 'cross-site navigation keeps the redirect handshake')
  } finally {
    await stop()
  }
})

test('auth exchange: 0.1.1 mode (no token env) passes the upstream 401 through untouched', async () => {
  const target = await startMockAuthTarget(0)
  const gw = startGateway(0, target.server.address().port)
  const port = await gw.ready
  try {
    const res = await request(port, { path: '/', headers: { accept: 'text/html' } })
    assert.strictEqual(res.status, 401)
    assert.strictEqual(res.headers['set-cookie'], undefined, 'no cookie is minted in 0.1.1 mode')
    assert.strictEqual(res.headers['location'], undefined, 'no redirect in 0.1.1 mode')
  } finally { await stopAll(target.server, gw.child) }
})

test('auth exchange guard: an upstream that rejects even the token gets the tap-through page, never a redirect loop', async () => {
  const { port, stop } = await bootAuth({ tokenOk: false })
  try {
    const res = await request(port, { path: '/', headers: { accept: 'text/html' } })
    assert.notEqual(res.status, 303, 'the guard must not redirect again')
    assert.ok(res.status >= 200 && res.status < 300, 'the guard serves a page')
    assert.ok(res.body.indexOf('href="/"') >= 0, 'the guard page carries the same-site tap-through link')
    assert.ok(res.body.includes('data-dsh-tap-through="1"'), 'tap-through page carries machine-detectable marker')
    assert.strictEqual(res.headers['location'], undefined)
  } finally { await stop() }
})

test('auth exchange: SW revalidation (x-dsh-sw-revalidate: 1) transparently returns 200 injected HTML + normalized Set-Cookie without 303 redirect', async () => {
  const okBoot = await bootAuth()
  try {
    const paired = await pairDevice(okBoot.port, 'sw-reval-phone')
    const res = await request(okBoot.port, {
      path: '/',
      headers: {
        ...REMOTE_HEADERS,
        accept: 'text/html',
        'x-dsh-sw-revalidate': '1',
        cookie: paired.cookie + '; dsh-auth-old=stale'
      }
    })
    assert.strictEqual(res.status, 200, 'SW revalidation must get 200 directly instead of 303')
    assert.strictEqual(res.headers['location'], undefined, 'SW revalidation must not redirect')
    const setCookies = res.headers['set-cookie'] || []
    assert.ok(Array.isArray(setCookies) && setCookies.length > 0, 'refreshed Set-Cookie is returned')
    assert.match(setCookies[0], /^dsh-auth-x=v;/i)
    assert.match(setCookies[0], /;\s*SameSite=Lax\b/i)
    assert.match(setCookies[0], /;\s*Secure\b/i)
    assert.ok(res.body.includes('/pwa/app.css'), 'response contains injected PWA bootstrap')
    assert.ok(res.body.includes('id="dsh-zen-boot"'), 'response contains boot splash HTML')
  } finally {
    await okBoot.stop()
  }

  const badBoot = await bootAuth({ tokenOk: false })
  try {
    const pairedBad = await pairDevice(badBoot.port, 'sw-reval-fail-phone')
    const failRes = await request(badBoot.port, {
      path: '/',
      headers: {
        ...REMOTE_HEADERS,
        accept: 'text/html',
        'x-dsh-sw-revalidate': '1',
        cookie: pairedBad.cookie + '; dsh-auth-old=stale'
      }
    })
    assert.strictEqual(failRes.status, 503, 'failed token exchange on SW revalidation returns 503, never 200 tap-through page')
    assert.ok(!failRes.body.includes('data-dsh-tap-through'), 'must not return tap-through HTML on SW revalidation')
  } finally {
    await badBoot.stop()
  }
})

test('auth exchange: Road B WebSocket upgrade and paired web /plugins/ requests refresh stale dsh-auth cookie automatically', async () => {
  const seen = []
  const upgrades = []
  const tunnels = new Set()
  const upstream = http.createServer((req, res) => {
    const u = req.url || '/'
    seen.push({ method: req.method, path: u, headers: req.headers })
    if (u.includes('token=TESTTOKEN')) {
      res.writeHead(303, {
        location: '/',
        'set-cookie': 'dsh-auth-fresh=ok; Path=/; HttpOnly; SameSite=Strict'
      })
      res.end()
      return
    }
    const ck = String(req.headers.cookie || '')
    if (!ck.includes('dsh-auth-fresh=ok')) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('401 Unauthorized')
      return
    }
    if (u.startsWith('/plugins/events')) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      res.end(': ok\n\n')
      return
    }
    if (u.startsWith('/plugins/')) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end('/* fresh plugin js */')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  upstream.on('upgrade', (req, sock) => {
    upgrades.push({ path: req.url, headers: req.headers })
    const ck = String(req.headers.cookie || '')
    if (!ck.includes('dsh-auth-fresh=ok')) {
      sock.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
      return
    }
    tunnels.add(sock)
    sock.on('close', () => tunnels.delete(sock))
    const accept = crypto.createHash('sha1').update(String(req.headers['sec-websocket-key']) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
    sock.on('error', () => {})
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const upPort = upstream.address().port
  const gw = startGateway(0, upPort, { LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${upPort}/?token=TESTTOKEN` })
  const port = await gw.ready
  const { rawUpgrade } = require('./util.cjs')
  try {
    const paired = await pairDevice(port, 'roadb-refresh-phone')
    const staleCookie = paired.cookie + '; dsh-auth-old=stale'

    const eventsRes = await request(port, {
      path: '/plugins/events',
      headers: { ...REMOTE_HEADERS, accept: 'text/event-stream', cookie: staleCookie }
    })
    assert.strictEqual(eventsRes.status, 200, '/plugins/events succeeds with stale dsh-auth cookie refreshed')
    const evCookies = eventsRes.headers['set-cookie'] || []
    assert.ok(evCookies.some((c) => /^dsh-auth-fresh=ok;/i.test(c) && /SameSite=Lax/i.test(c) && /Secure/i.test(c)))

    const sameNameOldValue = paired.cookie + '; dsh-auth-fresh=expired'
    const jsRes = await request(port, {
      path: '/plugins/??test/client.js&rev=a1b2c3d4',
      headers: { ...REMOTE_HEADERS, cookie: sameNameOldValue }
    })
    assert.strictEqual(jsRes.status, 200, '/plugins/ bundle succeeds with stale dsh-auth cookie refreshed')

    const ws = await rawUpgrade(port, '/api/remote.mux', { ...REMOTE_HEADERS, cookie: sameNameOldValue })
    try {
      assert.match(ws.buf, /^HTTP\/1\.1 101 Switching Protocols/m, 'Road B WebSocket upgrade succeeds after cookie refresh')
    } finally {
      try { ws.sock.destroy() } catch {}
    }
    assert.equal(seen.filter((r) => r.path.includes('token=TESTTOKEN')).length, 1)
    assert.strictEqual(upgrades.length, 1, 'upstream received the upgraded WebSocket request')
    assert.ok(String(upgrades[0].headers.cookie || '').includes('dsh-auth-fresh=ok'), 'upstream upgrade carries fresh dsh-auth cookie')
    assert.ok(!String(upgrades[0].headers.cookie || '').includes('dsh-auth-old=stale'), 'stale dsh-auth cookie removed from upgrade')
    assert.ok(!String(upgrades[0].headers.cookie || '').includes('lg_device='), 'gateway device cookie stays stripped')
  } finally {
    tunnels.forEach((s) => { try { s.destroy() } catch {} })
    await stopAll({ close: (cb) => upstream.close(cb) }, gw.child)
  }
})

test('gateway: a retired bootstrap revision refreshes the whole launch once, never a mixed plugin graph', async () => {
  const paired = await pairDevice(SHARED_PORT, 'upgrade-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  const bootstrap = '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev='
  const live = '123456789abc'
  const old = '987654321abc'
  let homeStatus = 200
  sharedHandler = (req, res) => {
    if (req.url !== '/') { res.writeHead(404); res.end('missing'); return }
    res.writeHead(homeStatus, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><head><script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=' + live + '"></script></head><body><div id="root"></div></body></html>')
  }
  const retired = await request(SHARED_PORT, { path: bootstrap + old, headers })
  assert.equal(retired.status, 200)
  assert.match(retired.headers['content-type'], /javascript/)
  assert.equal(retired.headers['cache-control'], 'no-store')
  assert.equal(retired.headers.vary, '*')
  const probe = sharedSeen.find((entry) => entry.path === '/')
  assert.equal(probe.headers['x-zen-remote-role'], 'web')
  assert.ok(!String(probe.headers.cookie).includes('lg_device='))
  const origin = 'https://example.test'
  const window = {}
  window.top = window
  const calls = []
  window.stop = () => calls.push('stop')
  const location = { origin, pathname: '/lan-gate/pwa-handoff', search: '?t=expired', replace: (path) => calls.push(path) }
  const document = { currentScript: { src: origin + bootstrap + old } }
  const run = (desktop) => vm.runInNewContext(retired.body, { document, window, location, URL, URLSearchParams, matchMedia: () => ({ matches: desktop }) })
  run(true)
  assert.deepEqual(calls, [])
  run(false)
  location.pathname = '/'
  location.search = '?__dsh_pwa_retry=1'
  run(false)
  assert.deepEqual(calls, ['stop', '/?__dsh_pwa_retry=1'])
  for (const path of [bootstrap + live, bootstrap + old + '&extra=1', '/plugins/??other/client.js&rev=' + old]) {
    assert.equal((await request(SHARED_PORT, { path, headers })).status, 404)
  }
  homeStatus = 401
  assert.equal((await request(SHARED_PORT, { path: bootstrap + old, headers })).status, 404)
})

test('pwa diag: identify failed bootstrap responses before the app starts without persisting request data', async () => {
  const paired = await pairDevice(SHARED_PORT, 'launch-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  sharedHandler = (_req, res) => { res.writeHead(404); res.end() }
  await request(SHARED_PORT, { path: '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=0123deadbeef', headers })
  await request(SHARED_PORT, { path: '/pwa/sw.js', headers })
  const status = JSON.parse((await request(SHARED_PORT, { path: '/lan-gate/status' })).body)
  assert.deepEqual(status.pwaDiag.slice(-2).map(({ ev, detail }) => [ev, detail]), [
    ['launch-bootstrap', '404'], ['launch-worker', '200']
  ])
  assert.ok(!JSON.stringify(status.pwaDiag).includes('0123deadbeef'))
  assert.ok(!JSON.stringify(status.pwaDiag).includes(paired.cookie))
})

test('pwa diag: POST /pwa/diag records closed-set diagnostics into /lan-gate/status ring buffer (paired/local only, capped)', async () => {
  const anon = await request(SHARED_PORT, {
    method: 'POST',
    path: '/pwa/diag',
    headers: REMOTE_HEADERS,
    body: { ev: 'boot', detail: 'unpaired' }
  })
  assert.strictEqual(anon.status, 401)

  const paired = await pairDevice(SHARED_PORT, 'diag-phone')
  const postOk = await request(SHARED_PORT, {
    method: 'POST',
    path: '/pwa/diag',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie },
    body: {
      ev: 'ui-mounted',
      detail: 'home-ready',
      mode: 'road-b',
      rootCount: 1,
      hasHome: true,
      textLen: 412,
      secretLeak: 'should-not-store'
    }
  })
  assert.strictEqual(postOk.status, 200)
  assert.deepStrictEqual(JSON.parse(postOk.body), { ok: true })

  for (let i = 0; i < 70; i++) {
    await request(SHARED_PORT, {
      method: 'POST',
      path: '/pwa/diag',
      headers: { ...REMOTE_HEADERS, cookie: paired.cookie },
      body: { ev: `tick-${i}`, detail: 'cap-check' }
    })
  }
  const status = JSON.parse((await request(SHARED_PORT, { path: '/lan-gate/status' })).body)
  assert.ok(Array.isArray(status.pwaDiag), 'status includes pwaDiag array')
  assert.ok(status.pwaDiag.length <= 60, `pwaDiag ring buffer capped at 60 (got ${status.pwaDiag.length})`)
  const last = status.pwaDiag[status.pwaDiag.length - 1]
  assert.strictEqual(last.ev, 'tick-69')
  assert.strictEqual(last.src, 'client')
  assert.strictEqual(JSON.stringify(status.pwaDiag).includes('should-not-store'), false, 'extra unknown fields are dropped')
})

test('GW-5: a proxy signature from an untrusted socket is recorded as lastForwardedSource', async (t) => {
  let lan
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) {
      if (entry.family === 'IPv4' && !entry.internal) { lan = entry.address; break }
    }
    if (lan) break
  }
  if (!lan) {
    t.skip('no non-loopback IPv4 interface on this host')
    return
  }

  const target = await startMockTarget(0)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zen-remote-gw5-'))
  const gw = startGatewayAt(home, 0, target.address().port, { LAN_GATE_HOST: '0.0.0.0' })
  const port = await gw.ready
  try {
    const before = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.strictEqual(before.lastForwardedSource, null)

    const marked = await fetch(`http://${lan}:${port}/lan-gate/status`, { headers: { 'x-forwarded-for': '203.0.113.9' } })
    assert.strictEqual(marked.status, 403)
    const after = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.strictEqual(after.lastForwardedSource.ip, lan, 'the recorded ip is the SOCKET peer, not the XFF claim')
    assert.strictEqual(typeof after.lastForwardedSource.at, 'number')

    await fetch(`http://${lan}:${port}/lan-gate/status`)
    const final = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.strictEqual(final.lastForwardedSource.ip, lan, 'the last detection survives headerless traffic')
  } finally {
    await stopAll(target, gw.child)
    try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  }
})

test('GW-9: a web claim records lastWebClaim; a proxy that drops X-Forwarded-Proto reads secure:false', async () => {
  const first = await pairDevice(SHARED_PORT, 'phone-a')
  assert.strictEqual(first.claim.status, 200)
  assert.ok(String(first.claim.headers['set-cookie'][0]).includes('Secure'))
  const s1 = JSON.parse((await request(SHARED_PORT, { path: '/lan-gate/status' })).body)
  assert.strictEqual(s1.lastWebClaim.secure, true)
  assert.strictEqual(typeof s1.lastWebClaim.at, 'number')

  const gen2 = await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/pair' })
  const code2 = JSON.parse(gen2.body).code
  const claim2 = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/pair/claim',
    headers: { 'x-forwarded-for': '203.0.113.9' },
    body: { code: code2, name: 'phone-b' },
  })
  assert.strictEqual(claim2.status, 200)
  assert.ok(!String(claim2.headers['set-cookie'][0]).includes('Secure'))
  const s2 = JSON.parse((await request(SHARED_PORT, { path: '/lan-gate/status' })).body)
  assert.strictEqual(s2.lastWebClaim.secure, false)
  assert.ok(s2.lastWebClaim.at >= s1.lastWebClaim.at)
})

function fakeSubscription(pushPort) {
  const ecdh = crypto.createECDH('prime256v1')
  ecdh.generateKeys()
  return {
    endpoint: 'http://127.0.0.1:' + pushPort + '/push/abc',
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: crypto.randomBytes(16).toString('base64url') }
  }
}

function startMockPushService(statusCode) {
  const captured = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      captured.push({ headers: req.headers, body: Buffer.concat(chunks) })
      res.writeHead(statusCode, {})
      res.end()
    })
  })
  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => resolve({ server, captured, port: server.address().port }))
  })
}

test('WebPush: subscribe requires a paired device; send delivers VAPID-signed encrypted push; expired 410 drops subscription', async () => {
  const push201 = await startMockPushService(201)
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { LAN_GATE_ALLOW_HTTP_PUSH: '1' })
  const port = await gw.ready
  try {
    const anon = await request(port, { method: 'POST', path: '/pwa/push/subscribe', headers: REMOTE_HEADERS, body: { subscription: fakeSubscription(push201.port) } })
    assert.strictEqual(anon.status, 401)

    const { cookie } = await pairDevice(port)
    const bad = await request(port, { method: 'POST', path: '/pwa/push/subscribe', headers: { ...REMOTE_HEADERS, cookie }, body: { subscription: { endpoint: 'javascript:alert(1)' } } })
    assert.strictEqual(bad.status, 400)

    const ok = await request(port, { method: 'POST', path: '/pwa/push/subscribe', headers: { ...REMOTE_HEADERS, cookie }, body: { subscription: fakeSubscription(push201.port) } })
    assert.strictEqual(ok.status, 200)

    const send = await request(port, { method: 'POST', path: '/pwa/push/send', body: { title: 'DSH 任务完成', body: '会话 X' } })
    assert.strictEqual(send.status, 200)
    assert.deepStrictEqual(JSON.parse(send.body), { ok: true, sent: 1, failed: 0 })

    assert.strictEqual(push201.captured.length, 1)
    const req = push201.captured[0]
    assert.match(String(req.headers.authorization || ''), /^vapid /i, 'VAPID Authorization header present')
    assert.strictEqual(req.headers['content-encoding'], 'aes128gcm', 'payload is encrypted')
    assert.ok(req.body.length > 0)
    assert.throws(() => JSON.parse(req.body.toString('utf8')), 'body must not be plaintext JSON')

    // Per-device push toggle: pause via admin action or phone PWA preserves subscription and skips sends.
    const statusBeforePause = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    const devId = statusBeforePause.devices[0].id
    assert.strictEqual(statusBeforePause.devices[0].pushEnabled, true)

    const pwaStatus1 = await request(port, { path: '/pwa/push/status', headers: { ...REMOTE_HEADERS, cookie } })
    assert.strictEqual(pwaStatus1.status, 200)
    assert.deepStrictEqual(JSON.parse(pwaStatus1.body), { ok: true, id: devId, pushEnabled: true, hasPush: true })

    const pauseViaAdmin = await request(port, {
      method: 'POST',
      path: '/lan-gate/action',
      body: { action: 'set-push', id: devId, enabled: false },
    })
    assert.strictEqual(pauseViaAdmin.status, 200)

    const badSetPush = await request(port, {
      method: 'POST',
      path: '/lan-gate/action',
      body: { action: 'set-push', id: devId, enabled: 'no' },
    })
    assert.strictEqual(badSetPush.status, 400)

    const missingSetPush = await request(port, {
      method: 'POST',
      path: '/lan-gate/action',
      body: { action: 'set-push', id: 'no-such-device', enabled: false },
    })
    assert.strictEqual(missingSetPush.status, 404)

    const sendWhilePaused = await request(port, { method: 'POST', path: '/pwa/push/send', body: { title: 'Paused test' } })
    assert.strictEqual(sendWhilePaused.status, 200)
    assert.deepStrictEqual(JSON.parse(sendWhilePaused.body), { ok: true, sent: 0, failed: 0 })
    assert.strictEqual(push201.captured.length, 1, 'paused device is skipped without dropping subscription')

    const statusWhilePaused = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.strictEqual(statusWhilePaused.pushSubscriptions, 1)
    assert.strictEqual(statusWhilePaused.devices[0].pushEnabled, false)
    assert.strictEqual(statusWhilePaused.devices[0].hasPush, true)

    const anonToggle = await request(port, { method: 'POST', path: '/pwa/push/toggle', headers: REMOTE_HEADERS, body: { enabled: true } })
    assert.strictEqual(anonToggle.status, 401)
    const localToggle = await request(port, { method: 'POST', path: '/pwa/push/toggle', body: { enabled: true } })
    assert.strictEqual(localToggle.status, 401)

    const resumeViaPwa = await request(port, {
      method: 'POST',
      path: '/pwa/push/toggle',
      headers: { ...REMOTE_HEADERS, cookie },
      body: { enabled: true },
    })
    assert.strictEqual(resumeViaPwa.status, 200)
    assert.deepStrictEqual(JSON.parse(resumeViaPwa.body), { ok: true, pushEnabled: true })

    const sendResumed = await request(port, { method: 'POST', path: '/pwa/push/send', body: { title: 'Resumed test' } })
    assert.strictEqual(sendResumed.status, 200)
    assert.deepStrictEqual(JSON.parse(sendResumed.body), { ok: true, sent: 1, failed: 0 })
    assert.strictEqual(push201.captured.length, 2, 'resumed device receives push again without re-subscribing')

    // Expired subscription (410) is dropped after send.
    await new Promise((r) => push201.server.close(r))
    const push410 = await startMockPushService(410)
    try {
      const sub410 = await request(port, { method: 'POST', path: '/pwa/push/subscribe', headers: { ...REMOTE_HEADERS, cookie }, body: { subscription: fakeSubscription(push410.port) } })
      assert.strictEqual(sub410.status, 200)
      const send410 = await request(port, { method: 'POST', path: '/pwa/push/send', body: {} })
      assert.deepStrictEqual(JSON.parse(send410.body), { ok: true, sent: 0, failed: 1 })
      const status = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
      assert.strictEqual(status.pushSubscriptions, 0, 'dead subscription removed')
    } finally {
      await new Promise((r) => push410.server.close(r))
    }
  } finally {
    await stopAll(target, gw.child)
    if (push201.server.listening) await new Promise((r) => push201.server.close(r))
  }
})

test('WebPush SSRF: rejects non-public endpoints at subscribe time and fails closed for pre-existing persisted subscriptions', async () => {
  let probeConnections = 0
  const probeServer = net.createServer((sock) => {
    probeConnections++
    sock.destroy()
  })
  await new Promise((resolve, reject) => {
    probeServer.on('error', reject)
    probeServer.listen(0, '127.0.0.1', resolve)
  })
  const probePort = probeServer.address().port
  const target = await startMockTarget(0)
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-push-ssrf-test-'))
  let gw = startGatewayAt(home, 0, target.address().port)
  let port = await gw.ready
  try {
    const { cookie } = await pairDevice(port)
    const keys = fakeSubscription(probePort).keys
    const blockedEndpoints = [
      'https://127.0.0.1:' + probePort + '/internal-health-check',
      'https://[::1]/push',
      'https://[::ffff:127.0.0.1]/push',
      'https://[::ffff:10.0.0.1]/push',
      'https://[::ffff:169.254.169.254]/push',
      'https://[64:ff9b::127.0.0.1]/push',
      'https://[64:ff9b::169.254.169.254]/push',
      'https://[64:ff9b:1::93.184.216.34]/push',
      'https://[::]/push',
      'https://[fc00::1]/push',
      'https://[fe80::1]/push',
      'https://[ff02::1]/push',
      'https://169.254.169.254/latest/meta-data/',
      'https://10.0.0.1/push',
      'https://172.16.0.1/push',
      'https://192.168.1.1/push',
      'https://100.64.0.1/push',
      'https://0.0.0.0/push',
      'https://224.0.0.1/push',
      'https://240.0.0.1/push',
      'https://localhost:' + probePort + '/push',
      'https://printer.local/push',
      'https://metadata.internal/push',
      'https://user:pass@93.184.216.34/push',
      'http://127.0.0.1:' + probePort + '/push',
    ]
    for (const endpoint of blockedEndpoints) {
      const subRes = await request(port, {
        method: 'POST',
        path: '/pwa/push/subscribe',
        headers: { ...REMOTE_HEADERS, cookie },
        body: { subscription: { endpoint, keys } },
      })
      assert.strictEqual(subRes.status, 400, 'must reject ' + endpoint)
      assert.deepStrictEqual(JSON.parse(subRes.body), { ok: false, reason: 'bad-subscription' }, endpoint)
    }

    const sendAfterBlocked = await request(port, { method: 'POST', path: '/pwa/push/send', body: { title: 'SSRF check' } })
    assert.strictEqual(sendAfterBlocked.status, 200)
    assert.deepStrictEqual(JSON.parse(sendAfterBlocked.body), { ok: true, sent: 0, failed: 0 })
    assert.strictEqual(probeConnections, 0, 'blocked subscriptions must initiate zero outbound connections')

    // Public IPv4-mapped IPv6 and public NAT64 endpoints remain allowed at subscribe time.
    for (const allowedEndpoint of [
      'https://[::ffff:93.184.216.34]/push',
      'https://[64:ff9b::93.184.216.34]/push',
    ]) {
      const okRes = await request(port, {
        method: 'POST',
        path: '/pwa/push/subscribe',
        headers: { ...REMOTE_HEADERS, cookie },
        body: { subscription: { endpoint: allowedEndpoint, keys } },
      })
      assert.strictEqual(okRes.status, 200, 'must allow public ' + allowedEndpoint)
      assert.deepStrictEqual(JSON.parse(okRes.body), { ok: true }, allowedEndpoint)
    }

    // Pre-existing non-public subscription persisted before this fix must also fail closed inside deliverPush.
    const statusBefore = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    const devId = statusBefore.devices[0].id
    await stopAll(null, gw.child)
    gw = null
    const statePath = path.join(home, 'lan-gate-state.json')
    const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    persisted.pushSubscriptions = persisted.pushSubscriptions || {}
    persisted.pushSubscriptions[devId] = {
      endpoint: 'https://127.0.0.1:' + probePort + '/legacy-ssrf',
      keys,
      at: Date.now(),
      ua: 'legacy-test',
    }
    fs.writeFileSync(statePath, JSON.stringify(persisted, null, 2))

    gw = startGatewayAt(home, 0, target.address().port)
    port = await gw.ready
    const sendLegacy = await request(port, { method: 'POST', path: '/pwa/push/send', body: { title: 'Legacy SSRF check' } })
    assert.strictEqual(sendLegacy.status, 200)
    assert.deepStrictEqual(JSON.parse(sendLegacy.body), { ok: true, sent: 0, failed: 1 })
    assert.strictEqual(probeConnections, 0, 'deliverPush must fail closed without connecting to pre-existing non-public endpoint')
  } finally {
    await stopAll(target, gw && gw.child)
    if (probeServer.listening) await new Promise((r) => probeServer.close(r))
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('gateway + inject.js: one shell handles failed boot, blank root recovery and lost pairing', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'zh-CN' } })
  const injectSrc = page.body.match(/<script>(window\.__DSH_PWA__=[\s\S]*?)<\/script>/)[1]
  let textWrites = 0
  const docListeners = {}
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      get textContent() { return this._text ?? '' },
      set textContent(text) { this._text = text; textWrites++ },
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return this.attributes[k] ?? null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr && c._findByAttr(k, v)
          if (nested) return nested
        }
        return null
      }
    }
    return el
  }
  const findById = (node, id) => {
    if (node.id === id) return node
    for (const c of node.children) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }

  const body = makeEl('body')
  const boot = makeEl('div')
  boot.id = 'dsh-zen-boot'
  const msg = boot.appendChild(makeEl('div'))
  msg.id = 'dsh-zen-boot-msg'
  msg.textContent = '正在启动…'
  const retry = boot.appendChild(makeEl('button'))
  retry.setAttribute('data-act', 'retry')
  retry.hidden = true
  const root = makeEl('div'); root.id = 'root'
  body.appendChild(boot)
  body.appendChild(root)

  const observers = []
  function FakeMutationObserver(cb) {
    this.cb = cb
    this.targets = []
    this.disconnected = false
    this.observe = (target) => { this.targets.push(target); this.disconnected = false }
    this.disconnect = () => { this.disconnected = true }
    observers.push(this)
  }

  const timers = []
  const intervals = []
  const swListeners = {}
  const removedKeys = []
  const replacedUrls = []
  const win = {
    location: { origin: 'https://d.example', pathname: '/', reload: () => {}, replace: (u) => replacedUrls.push(u) },
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    Response,
    URL,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: (k) => removedKeys.push(k)
    },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    Notification: { permission: 'default' },
    navigator: {
      language: 'zh-CN',
      serviceWorker: {
        addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
        register: async () => ({}),
        ready: Promise.resolve({})
      }
    },
    document: {
      readyState: 'loading',
      documentElement: { getAttribute: () => null },
      head: makeEl('head'),
      body,
      createElement: (tag) => makeEl(tag),
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
      getElementById: (id) => findById(body, id),
      querySelector: (sel) => {
        if (sel === '[data-mobile-nav="home"]') return body._findByAttr('data-mobile-nav', 'home')
        return null
      }
    },
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'zh', hosted: { routeId: 'r1' } }
  }

  const sandbox = {
    window: win,
    location: win.location,
    document: win.document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    MutationObserver: FakeMutationObserver,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return intervals.length },
    clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true },
    console
  }

  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  vm.runInNewContext(extractBootShellScript(page.body), sandbox, { filename: 'boot-shell.js' })
  assert.equal(retry.hidden, true)
  timers.find((t) => t.ms === 8000).fn()
  assert.match(msg.textContent, /正在准备/, 'the shell advances even while the parser is waiting')
  assert.equal(retry.hidden, true)
  win.document.readyState = 'interactive'
  for (const cb of docListeners.readystatechange ?? []) cb()
  assert.equal(swListeners.message?.length, 1, 'register before a slow module can block DOMContentLoaded')
  const failure = makeEl('div')
  failure.setAttribute('data-dsh-boot', '')
  failure.textContent = 'HARNESS Failed to load plugins'
  root.appendChild(failure)
  const notify = () => { for (const obs of observers) { if (!obs.disconnected) obs.cb() } }
  notify()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot)
  assert.match(msg.textContent, /加载失败/)
  assert.equal(retry.hidden, false, 'a failed bootstrap exposes the original retry control')
  const writes = textWrites
  notify()
  assert.equal(textWrites, writes, 'repeated failure notifications cannot recursively mutate the guard')
  assert.deepEqual(replacedUrls, ['/?__dsh_pwa_retry=1'], 'one automatic network retry on bootstrap failure')
  win.location.search = '?__dsh_pwa_retry=1'
  notify()
  assert.equal(replacedUrls.length, 1, 'failed network retries stop automatically')
  retry.listeners.click[0]()
  assert.equal(replacedUrls.pop(), '/?__dsh_pwa_retry=1', 'manual retry bypasses the cached navigation')
  replacedUrls.length = 0
  failure.remove()
  for (const cb of docListeners.DOMContentLoaded ?? []) cb()
  assert.equal(swListeners.message.length, 1)
  const realChild = makeEl('div')
  root.appendChild(realChild)
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null)

  assert.ok(timers.find((t) => t.ms === 12000).cleared, 'a completed boot cancels the slow message')
  // A transient empty root should never cover a recovered workspace.
  realChild.remove()
  notify()
  root.appendChild(realChild)
  notify()
  assert.ok(timers.find((t) => t.ms === 1500).cleared)
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null)
  realChild.remove()
  for (const obs of observers) { if (!obs.disconnected && obs.targets.includes(root)) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'guard waits for 1500ms debounce before appearing')
  const blankTimer = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(blankTimer, 'post-mount empty #root arms 1500ms blank watchdog timer')
  blankTimer.cleared = true
  blankTimer.fn()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'a single blank tick is not enough to cover the page')
  const blankConfirm = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(blankConfirm, 'a persistent blank root arms the confirmation tick')
  blankConfirm.cleared = true
  blankConfirm.fn()
  const guardAfterBlank = findById(body, 'dsh-zen-boot')
  assert.strictEqual(guardAfterBlank, boot, 'a persistent blank root restores the original shell')
  assert.strictEqual(guardAfterBlank.querySelector('[data-act="retry"]'), retry)
  assert.equal(retry.hidden, false)

  // Restoring real UI in #root clears #dsh-zen-boot automatically
  const recoveredChild = makeEl('div')
  recoveredChild.setAttribute('data-mobile-nav', 'home')
  recoveredChild.textContent = 'Workspaces'
  root.appendChild(recoveredChild)
  for (const obs of observers) { if (!obs.disconnected && obs.targets.includes(root)) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'guard removes itself when #root recovers')

  // Collapsed/visually blank #root child post-mount (no home shell, zero height, empty innerText) -> triggers guard after 1500ms
  recoveredChild.remove()
  const emptyShell = makeEl('div')
  root.appendChild(emptyShell)
  root.getBoundingClientRect = () => ({ height: 0, width: 393 })
  root.innerText = '   '
  for (const obs of observers) { if (!obs.disconnected && obs.targets.includes(root)) obs.cb() }
  const hiddenHome = makeEl('div')
  hiddenHome.setAttribute('data-mobile-nav', 'home')
  hiddenHome.setAttribute('aria-hidden', 'true')
  root.appendChild(hiddenHome)
  notify()
  const collapsedTimer = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(collapsedTimer, 'collapsed empty post-mount UI arms 1500ms blank watchdog timer')
  collapsedTimer.cleared = true
  collapsedTimer.fn()
  const collapsedConfirm = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(collapsedConfirm, 'collapsed empty post-mount UI arms the confirmation tick')
  collapsedConfirm.cleared = true
  collapsedConfirm.fn()
  assert.ok(findById(body, 'dsh-zen-boot'), 'collapsed empty post-mount UI displays #dsh-zen-boot')

  // A fixed workspace can paint text with a collapsed parent.
  root.innerText = 'Sessions loaded'
  for (const obs of observers) { if (!obs.disconnected && obs.targets.includes(root)) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'guard clears once visible UI text recovers')

  // dsh-pwa-auth-lost after mount still displays guard overlay, clears all 4 nav keys, and calls location.replace('/')
  for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  notify()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot, 'auth loss covers the workspace until navigation')
  assert.match(msg.textContent, /配对/)
  assert.equal(retry.textContent, '重新配对')
  assert.equal(retry.hidden, false)
  assert.deepStrictEqual(removedKeys.sort(), [
    'dsh-mobile-nav.harvested-chips',
    'dsh-mobile-nav.session-list',
    'dsh-mobile-nav.workspace',
    'dsh-mobile-nav.workspace-title'
  ])
  assert.deepStrictEqual(replacedUrls, ['/'])
})

test('gateway + inject.js: post-mount blank observer skips additive streaming, coalesces removals, and tears down on auth-lost', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'zh-CN' } })
  const injectSrc = page.body.match(/<script>(window\.__DSH_PWA__=[\s\S]*?)<\/script>/)[1]
  const docListeners = {}
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: '',
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return this.attributes[k] ?? null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        if (sel === '[data-mobile-nav="home"]') return this._findByAttr('data-mobile-nav', 'home')
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr && c._findByAttr(k, v)
          if (nested) return nested
        }
        return null
      }
    }
    return el
  }
  const findById = (node, id) => {
    if (node.id === id) return node
    for (const c of node.children) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }

  const body = makeEl('body')
  const boot = makeEl('div')
  boot.id = 'dsh-zen-boot'
  const msg = boot.appendChild(makeEl('div'))
  msg.id = 'dsh-zen-boot-msg'
  const retry = boot.appendChild(makeEl('button'))
  retry.setAttribute('data-act', 'retry')
  retry.hidden = true
  const root = makeEl('div')
  root.id = 'root'
  let rootText = 'Active chat reply'
  let innerTextReads = 0
  Object.defineProperty(root, 'innerText', {
    configurable: true,
    enumerable: true,
    get() {
      innerTextReads += 1
      return rootText
    },
    set(val) {
      rootText = String(val)
    }
  })
  body.appendChild(boot)
  body.appendChild(root)

  const observers = []
  function FakeMutationObserver(cb) {
    this.cb = cb
    this.targets = []
    this.disconnected = false
    this.observe = (target) => { this.targets.push(target); this.disconnected = false }
    this.disconnect = () => { this.disconnected = true }
    observers.push(this)
  }

  const timers = []
  const intervals = []
  const swListeners = {}
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', reload: () => {}, replace: () => {} },
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
    Response,
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    Notification: { permission: 'default' },
    navigator: {
      language: 'zh-CN',
      serviceWorker: {
        addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
        register: async () => ({}),
        ready: Promise.resolve({})
      }
    },
    document: {
      readyState: 'interactive',
      documentElement: { getAttribute: () => null },
      head: makeEl('head'),
      body,
      createElement: (tag) => makeEl(tag),
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
      getElementById: (id) => findById(body, id),
      querySelector: (sel) => {
        if (sel === '[data-mobile-nav="home"]') return body._findByAttr('data-mobile-nav', 'home')
        return null
      }
    },
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'zh', hosted: { routeId: 'r1' } }
  }

  const sandbox = {
    window: win,
    location: win.location,
    document: win.document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    MutationObserver: FakeMutationObserver,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return intervals.length },
    clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true },
    console
  }

  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  // Mount active mobile session view where home is hidden (aria-hidden="true").
  const home = makeEl('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'true')
  root.appendChild(home)
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'mounted session UI dismisses boot overlay')
  const postMountObs = observers.find((obs) => !obs.disconnected && obs.targets.includes(root))
  assert.ok(postMountObs, 'onUiMounted attaches a post-mount MutationObserver on #root')
  const armPostMountBlankWatchdog = () => {
    rootText = '   '
    postMountObs.cb([{ type: 'childList', addedNodes: [], removedNodes: [makeEl('span')] }])
    const coalesce = timers.findLast((t) => !t.cleared && t.ms === 250)
    assert.ok(coalesce, 'blank mutation arms a coalesce timer')
    coalesce.cleared = true
    coalesce.fn()
    const blankWatchdog = timers.findLast((t) => !t.cleared && t.ms === 1500)
    assert.ok(blankWatchdog, 'coalesced blank check arms the 1500ms blank watchdog timer')
    return blankWatchdog
  }

  // 50 additive streaming mutations trigger zero root.innerText reads and no coalesce timer.
  innerTextReads = 0
  const timersBeforeStream = timers.length
  for (let i = 0; i < 50; i += 1) {
    const chunk = makeEl('span')
    postMountObs.cb([{ type: 'childList', addedNodes: [chunk], removedNodes: [] }])
  }
  assert.strictEqual(innerTextReads, 0, 'additive streaming mutations must not read root.innerText')
  assert.strictEqual(timers.length, timersBeforeStream, 'additive streaming mutations must not schedule blank-check timers')

  // A burst of 20 removal mutations coalesces into a single trailing check and still arms the 1500ms watchdog.
  rootText = '   '
  const timersBeforeBurst = timers.length
  for (let i = 0; i < 20; i += 1) {
    const removed = makeEl('span')
    postMountObs.cb([{ type: 'childList', addedNodes: [], removedNodes: [removed] }])
  }
  assert.strictEqual(innerTextReads, 0, 'removal burst defers root.innerText read until the coalesce timer fires')
  const activeCoalesceTimers = timers.slice(timersBeforeBurst).filter((t) => !t.cleared && t.ms === 250)
  assert.strictEqual(activeCoalesceTimers.length, 1, 'removal burst schedules exactly one coalesce timer')
  activeCoalesceTimers[0].cleared = true
  activeCoalesceTimers[0].fn()
  assert.ok(innerTextReads > 0, 'firing the coalesce timer checks root.innerText')
  const blankTimer = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(blankTimer, 'coalesced blank check still arms the 1500ms blank watchdog timer')

  // Scenario A: additive recovery while the first 1500ms blank timer hangs runs synchronously and cancels it.
  rootText = 'Recovered during first blank tick'
  innerTextReads = 0
  const timersBeforeFirstRecovery = timers.length
  postMountObs.cb([{ type: 'childList', addedNodes: [makeEl('p')], removedNodes: [] }])
  assert.ok(innerTextReads > 0, 'additive recovery during the first blank tick reads root.innerText synchronously')
  assert.strictEqual(blankTimer.cleared, true, 'additive recovery during the first blank tick clears postMountBlankTimer immediately')
  assert.strictEqual(timers.slice(timersBeforeFirstRecovery).filter((t) => t.ms === 250).length, 0, 'additive recovery during the first blank tick creates no 250ms coalesce timer')

  // Scenario B: additive recovery while the confirmation tick hangs runs synchronously and cancels it.
  const firstBlankTick = armPostMountBlankWatchdog()
  firstBlankTick.cleared = true
  firstBlankTick.fn()
  const confirmTimer = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(confirmTimer, 'persistent blank state still arms the 1500ms confirmation tick')
  rootText = 'Recovered during confirmation tick'
  innerTextReads = 0
  const timersBeforeConfirmRecovery = timers.length
  postMountObs.cb([{ type: 'childList', addedNodes: [makeEl('p')], removedNodes: [] }])
  assert.ok(innerTextReads > 0, 'additive recovery during the confirmation tick reads root.innerText synchronously')
  assert.strictEqual(confirmTimer.cleared, true, 'additive recovery during the confirmation tick clears postMountBlankConfirmTimer immediately')
  assert.strictEqual(timers.slice(timersBeforeConfirmRecovery).filter((t) => t.ms === 250).length, 0, 'additive recovery during the confirmation tick creates no 250ms coalesce timer')

  // A persistent blank still restores #dsh-zen-boot after the coalesce check and both stability ticks.
  const sustainedBlank = armPostMountBlankWatchdog()
  sustainedBlank.cleared = true
  sustainedBlank.fn()
  const confirmSustained = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(confirmSustained, 'sustained blank state still arms the confirmation tick')
  confirmSustained.cleared = true
  confirmSustained.fn()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot, 'sustained blank state restores #dsh-zen-boot')

  // While #dsh-zen-boot is attached, an additive mutation runs synchronously and clears the overlay immediately.
  rootText = 'Recovered chat text'
  postMountObs.cb([{ type: 'childList', addedNodes: [makeEl('p')], removedNodes: [] }])
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'attached boot overlay clears synchronously on recovery mutation')

  // aria-hidden attribute mutation coalesces behind the trailing timer, and dsh-pwa-auth-lost tears down observer & timers.
  innerTextReads = 0
  const timersBeforeAttr = timers.length
  postMountObs.cb([{ type: 'attributes', attributeName: 'aria-hidden' }])
  assert.strictEqual(innerTextReads, 0, 'aria-hidden mutation while healthy defers check to coalesce timer')
  const pendingCoalesce = timers.slice(timersBeforeAttr).find((t) => !t.cleared && t.ms === 250)
  assert.ok(pendingCoalesce, 'aria-hidden mutation arms a coalesce timer')

  for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.strictEqual(postMountObs.disconnected, true, 'dsh-pwa-auth-lost disconnects the post-mount observer')
  assert.strictEqual(pendingCoalesce.cleared, true, 'dsh-pwa-auth-lost clears pending coalesced blank-check timers')
})

test('gateway + inject.js: active session shows an update banner and reloads once on idle Home; idle Home reloads immediately', async () => {
  const injectFor = async (lang) => {
    const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': lang === 'zh' ? 'zh-CN' : 'en' } })
    return page.body.match(/<script>(window\.__DSH_PWA__=[\s\S]*?)<\/script>/)[1]
  }
  const buildFixture = async (lang, homeVisible) => {
    const injectSrc = await injectFor(lang)
    const makeEl = (tag) => {
      const el = {
        tagName: String(tag || 'DIV').toUpperCase(),
        id: '',
        textContent: '',
        innerHTML: '',
        style: { cssText: '' },
        children: [],
        parentNode: null,
        attributes: {},
        listeners: {},
        get childElementCount() { return this.children.length },
        get firstElementChild() { return this.children[0] || null },
        appendChild(child) { child.parentNode = this; this.children.push(child); return child },
        remove() {
          if (!this.parentNode) return
          this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
          this.parentNode = null
        },
        setAttribute(k, v) { this.attributes[k] = String(v) },
        removeAttribute(k) { delete this.attributes[k] },
        getAttribute(k) { return this.attributes[k] ?? null },
        hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
        querySelector(sel) {
          const m = /^\[data-mobile-nav="([^"]+)"\]$/.exec(sel)
          if (m) return this._findByAttr('data-mobile-nav', m[1])
          if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
          if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
          return null
        },
        _findByAttr(k, v) {
          for (const c of this.children) {
            if (c.getAttribute(k) === v) return c
            const nested = c._findByAttr && c._findByAttr(k, v)
            if (nested) return nested
          }
          return null
        }
      }
      return el
    }
    const findById = (node, id) => {
      if (node.id === id) return node
      for (const c of node.children) {
        const hit = findById(c, id)
        if (hit) return hit
      }
      return null
    }
    const body = makeEl('body')
    const head = makeEl('head')
    const root = makeEl('div'); root.id = 'root'
    const home = makeEl('div')
    home.setAttribute('data-mobile-nav', 'home')
    home.setAttribute('aria-hidden', homeVisible ? 'false' : 'true')
    home.setAttribute('aria-busy', 'false')
    home.appendChild(makeEl('button')).setAttribute('data-mobile-nav', 'home-row')
    root.appendChild(home)
    body.appendChild(root)
    const observers = []
    function FakeMutationObserver(cb) {
      this.cb = cb
      this.disconnected = false
      this.observe = () => { this.disconnected = false }
      this.disconnect = () => { this.disconnected = true }
      observers.push(this)
    }
    const timers = []
    const intervals = []
    const swListeners = {}
    const docListeners = {}
    const winListeners = {}
    const posted = []
    const navigations = []
    const sessionStore = new Map()
    const scriptEl = { src: 'https://d.example/assets/index-HashOne1.js' }
    const win = {
      location: { origin: 'https://d.example', pathname: '/', search: '', replace: (u) => navigations.push(u) },
      matchMedia: (query) => ({ matches: query.includes('max-width: 767px') }),
      fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      Response,
      URL,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: {
        getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
        setItem: (k, v) => { sessionStore.set(k, String(v)) }
      },
      Notification: { permission: 'default' },
      navigator: {
        language: lang === 'zh' ? 'zh-CN' : 'en-US',
        serviceWorker: {
          addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
          controller: { postMessage: (m) => posted.push(m) },
          register: async () => ({}),
          ready: Promise.resolve({})
        }
      },
      document: {
        readyState: 'loading',
        visibilityState: 'visible',
        documentElement: { getAttribute: () => null },
        head,
        body,
        activeElement: body,
        createElement: (tag) => makeEl(tag),
        addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
        removeEventListener: (t, fn) => {
          if (!docListeners[t]) return
          docListeners[t] = docListeners[t].filter((f) => f !== fn)
        },
        getElementById: (id) => findById(body, id),
        querySelector: (sel) => {
          if (sel === 'script[type="module"][src]') return scriptEl
          return body.querySelector(sel)
        }
      },
      addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn) },
      removeEventListener: (t, fn) => {
        if (!winListeners[t]) return
        winListeners[t] = winListeners[t].filter((f) => f !== fn)
      },
      dispatchEvent: () => true
    }
    const sandbox = {
      window: win,
      location: win.location,
      document: win.document,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      MutationObserver: FakeMutationObserver,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
      clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
      setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return intervals.length },
      clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true },
      console
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    win.document.readyState = 'interactive'
    for (const fn of docListeners.readystatechange || []) fn()
    const emitSw = (type, detail) => {
      const data = Object.assign({ type }, detail || {})
      for (const fn of swListeners.message || []) fn({ data })
    }
    const notify = () => { for (const obs of observers) { if (!obs.disconnected) obs.cb() } }
    const tick = () => { for (const iv of intervals) { if (!iv.cleared) iv.fn() } }
    return { body, root, home, head, win, makeEl, navigations, emitSw, notify, tick, findById, observers, intervals, posted, winListeners, docListeners, scriptEl }
  }

  const parseBannerCss = (css, media = null, out = []) => {
    let i = 0
    while (i < css.length) {
      while (i < css.length && /\s/.test(css[i])) i++
      if (i >= css.length) break
      if (css.startsWith('@media', i)) {
        const openIdx = css.indexOf('{', i)
        if (openIdx === -1) break
        const cond = css.slice(i + 6, openIdx).trim().replace(/\s+/g, ' ')
        let depth = 1
        let j = openIdx + 1
        while (j < css.length && depth > 0) {
          if (css[j] === '{') depth++
          else if (css[j] === '}') depth--
          j++
        }
        parseBannerCss(css.slice(openIdx + 1, j - 1), cond, out)
        i = j
        continue
      }
      const openIdx = css.indexOf('{', i)
      if (openIdx === -1) break
      const closeIdx = css.indexOf('}', openIdx + 1)
      if (closeIdx === -1) break
      const rawSelector = css.slice(i, openIdx).trim()
      const decls = css.slice(openIdx + 1, closeIdx).split(';').map((part) => part.trim()).filter(Boolean).map((part) => {
        const colon = part.indexOf(':')
        return colon === -1 ? null : { prop: part.slice(0, colon).trim().toLowerCase(), value: part.slice(colon + 1).trim() }
      }).filter(Boolean)
      const selectors = rawSelector.split(',').map((s) => s.trim().replace(/\s+/g, ' '))
      out.push({ media, selectors, decls, order: out.length })
      i = closeIdx + 1
    }
    return out
  }
  const effectiveCssDecl = (rules, media, selector, prop) => {
    let value = null
    let lastOrder = -1
    for (const r of rules) {
      if (r.media !== media || !r.selectors.includes(selector)) continue
      for (const d of r.decls) {
        if (d.prop === prop) {
          value = d.value
          lastOrder = r.order
        }
      }
    }
    return { value, lastOrder }
  }

  // Chinese active session: banner appears, no reload until Home becomes idle.
  const zh = await buildFixture('zh', false)
  zh.emitSw('dsh-pwa-shell-updated')
  const banner = zh.findById(zh.body, 'dsh-zen-update-banner')
  assert.ok(banner, 'active-session update shows #dsh-zen-update-banner')
  const style = zh.findById(zh.head, 'dsh-zen-update-banner-style')
  assert.ok(style, 'banner injects its stylesheet')
  const bannerRules = parseBannerCss(style.textContent)
  assert.equal(effectiveCssDecl(bannerRules, '(min-width:1024px)', '#dsh-zen-update-banner', 'display').value, 'none!important', 'banner hidden at desktop width')
  assert.equal(effectiveCssDecl(bannerRules, null, '#dsh-zen-update-banner', 'position').value, 'fixed', 'banner uses fixed positioning')
  assert.equal(
    effectiveCssDecl(bannerRules, null, '#dsh-zen-update-banner', 'top').value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'banner effective top floats at +12px and aligns with --mnav-sat / --mnav-vvt'
  )
  assert.equal(
    effectiveCssDecl(bannerRules, null, '#dsh-zen-update-banner[data-avoid-conn="1"]', 'top').value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'floating update pill stays cleanly above session-conn-banner at +12px'
  )
  assert.equal(
    effectiveCssDecl(bannerRules, null, '#dsh-zen-update-banner', 'left').value,
    'calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2)',
    'banner centers horizontally as a floating pill'
  )
  assert.equal(
    effectiveCssDecl(bannerRules, '(min-width:768px) and (max-width:1023.98px)', '#dsh-zen-update-banner', 'max-width').value,
    'min(520px,calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)))',
    'centered floating pill stays >=124px inside 768-1023.98px viewports, clearing the 58px sidebar FAB'
  )
  for (const [media, prefix, expectedBg, expectedColor] of [
    [null, '', 'rgba(15,17,21,.08)', '#111318'],
    ['(prefers-color-scheme:dark)', '', 'rgba(255,255,255,.12)', '#f4f5f7'],
    [null, 'body[data-ds-dark-theme] ', 'rgba(255,255,255,.12)', '#f4f5f7'],
    [null, 'html[data-ds-theme-source="light"] ', 'rgba(15,17,21,.08)', '#111318'],
    [null, 'html[data-ds-theme-source="dark"] ', 'rgba(255,255,255,.12)', '#f4f5f7']
  ]) {
    const primaryBg = effectiveCssDecl(bannerRules, media, `${prefix}#dsh-zen-update-banner button`, 'background')
    const dismissBg = effectiveCssDecl(bannerRules, media, `${prefix}#dsh-zen-update-banner button[data-act="dismiss"]`, 'background')
    const dismissColor = effectiveCssDecl(bannerRules, media, `${prefix}#dsh-zen-update-banner button[data-act="dismiss"]`, 'color')
    assert.equal(dismissBg.value, expectedBg, `dismiss background set for ${media || prefix || 'default'}`)
    assert.equal(dismissColor.value, expectedColor, `dismiss color set for ${media || prefix || 'default'}`)
    assert.ok(dismissBg.lastOrder > primaryBg.lastOrder, `dismiss rule overrides primary button for ${media || prefix || 'default'}`)
  }
  assert.ok(banner.children.some((c) => c.textContent === 'PWA应用可更新'), 'zh title')
  assert.ok(banner.children.some((c) => c.textContent === '刷新'), 'zh refresh action')
  assert.ok(banner.children.some((c) => c.getAttribute('data-act') === 'dismiss' && c.textContent === '稍后'), 'zh dismiss action')
  assert.deepStrictEqual(zh.navigations, [], 'no reload while the user is not idle on Home')
  zh.home.setAttribute('aria-hidden', 'false')
  zh.notify()
  assert.deepStrictEqual(zh.navigations, ['/?__dsh_pwa_retry=1'], 'returning to idle Home reloads once')
  assert.equal(zh.findById(zh.body, 'dsh-zen-update-banner'), null, 'banner clears before reload')
  zh.emitSw('dsh-pwa-shell-updated')
  assert.strictEqual(zh.navigations.length, 1, 'dsh_shell_reload_at debounces a repeat update')

  // English active session: refresh button reloads immediately.
  const enActive = await buildFixture('en', false)
  enActive.emitSw('dsh-pwa-entry-changed')
  const enBanner = enActive.findById(enActive.body, 'dsh-zen-update-banner')
  assert.ok(enBanner)
  assert.ok(enBanner.children.some((c) => c.textContent === 'PWA update available'), 'en title')
  const refreshButton = enBanner.children.find((c) => c.tagName === 'BUTTON')
  assert.strictEqual(refreshButton.textContent, 'Refresh', 'en refresh action')
  const enDismissButton = enBanner.children.find((c) => c.tagName === 'BUTTON' && c.getAttribute('data-act') === 'dismiss')
  assert.ok(enDismissButton && enDismissButton.textContent === 'Later', 'en dismiss action')
  refreshButton.listeners.click[0]()
  assert.deepStrictEqual(enActive.navigations, ['/?__dsh_pwa_retry=1'])

  // Idle Home already: reload immediately without a banner.
  const enIdle = await buildFixture('en', true)
  enIdle.emitSw('dsh-pwa-shell-updated')
  assert.equal(enIdle.findById(enIdle.body, 'dsh-zen-update-banner'), null, 'idle Home reloads without a banner')
  assert.deepStrictEqual(enIdle.navigations, ['/?__dsh_pwa_retry=1'])

  // Foreground/online recovery asks the SW to recheck with the running entry and boot signature.
  const recheck = await buildFixture('zh', true)
  await new Promise((resolve) => setImmediate(resolve))
  recheck.posted.length = 0
  recheck.win.__DSH_BOOT__ = {
    rev: 'g1',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  for (const fn of recheck.docListeners.visibilitychange || []) fn()
  assert.strictEqual(recheck.posted.length, 1, 'visibilitychange visible triggers one shell recheck')
  assert.strictEqual(recheck.posted[0].type, 'dsh-warm-shell')
  assert.strictEqual(recheck.posted[0].entry, recheck.scriptEl.src)
  assert.ok(recheck.posted[0].bootSig.includes('aaaa1111'), 'recheck carries the running boot signature')
  for (const fn of recheck.winListeners.online || []) fn()
  assert.strictEqual(recheck.posted.length, 1, 'reconnect rechecks are debounced')

  // Throttled reload keeps pendingShellUpdate and the banner until a reload actually starts.
  const throttled = await buildFixture('zh', false)
  throttled.win.sessionStorage.setItem('dsh_shell_reload_at', String(Date.now()))
  throttled.emitSw('dsh-pwa-shell-updated')
  assert.ok(throttled.findById(throttled.body, 'dsh-zen-update-banner'))
  throttled.home.setAttribute('aria-hidden', 'false')
  throttled.notify()
  assert.deepStrictEqual(throttled.navigations, [], 'reload is refused inside the throttle window')
  assert.ok(throttled.findById(throttled.body, 'dsh-zen-update-banner'), 'banner stays while throttled')
  throttled.win.sessionStorage.setItem('dsh_shell_reload_at', '0')
  throttled.notify()
  assert.deepStrictEqual(throttled.navigations, ['/?__dsh_pwa_retry=1'], 'pending update survives the throttle window')
  assert.equal(throttled.findById(throttled.body, 'dsh-zen-update-banner'), null)

  // Pre-mount update throttled by dsh_shell_reload_at still keeps pending state and banner.
  const preMount = await buildFixture('zh', false)
  const preRoot = preMount.home.parentNode
  preMount.win.sessionStorage.setItem('dsh_shell_reload_at', String(Date.now()))
  preMount.home.remove()
  preMount.emitSw('dsh-pwa-shell-updated')
  assert.deepStrictEqual(preMount.navigations, [], 'pre-mount reload is throttled')
  assert.ok(preMount.findById(preMount.body, 'dsh-zen-update-banner'), 'throttled pre-mount update still shows the banner')
  preMount.win.sessionStorage.setItem('dsh_shell_reload_at', '0')
  preRoot.appendChild(preMount.home)
  preMount.home.setAttribute('aria-hidden', 'false')
  preMount.notify()
  assert.deepStrictEqual(preMount.navigations, ['/?__dsh_pwa_retry=1'], 'pending pre-mount update reloads after the throttle window')

  // Style URL changed without an ETag: the receiver compares the assets signature strictly.
  const styleOnly = await buildFixture('zh', true)
  const styleBoot = {
    rev: 'g-style-version',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  styleOnly.win.__DSH_BOOT__ = styleBoot
  styleOnly.win.__DSH_PWA__.launchMeta = { assets: 'https://d.example/assets/style-Abc12345.css' }
  const styleBootSig = JSON.stringify({
    rev: 'g-style-version',
    release: null,
    entries: [['pkg-a', 'aaaa1111', 'plugins/??pkg-a/client.js&rev=aaaa1111']],
    batches: [['application', 'plugins/??pkg-a/client.js&rev=aaaa1111', 'aaaa1111', ['pkg-a']]]
  })
  styleOnly.emitSw('dsh-pwa-shell-updated', {
    assets: 'https://d.example/assets/style-Zzz98765.css',
    bootSig: styleBootSig,
    entry: styleOnly.scriptEl.src,
    etag: ''
  })
  assert.deepStrictEqual(styleOnly.navigations, ['/?__dsh_pwa_retry=1'],
    'a style URL change with no ETag reloads instead of matching same version')

  // ETag changed while the running page has no ETag: missing own ETag must be a mismatch.
  const etagOnly = await buildFixture('zh', true)
  const etagBoot = {
    rev: 'g-etag-version',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  etagOnly.win.__DSH_BOOT__ = etagBoot
  etagOnly.win.__DSH_PWA__.launchMeta = { assets: 'https://d.example/assets/style-Abc12345.css' }
  const etagBootSig = JSON.stringify({
    rev: 'g-etag-version',
    release: null,
    entries: [['pkg-a', 'aaaa1111', 'plugins/??pkg-a/client.js&rev=aaaa1111']],
    batches: [['application', 'plugins/??pkg-a/client.js&rev=aaaa1111', 'aaaa1111', ['pkg-a']]]
  })
  etagOnly.emitSw('dsh-pwa-shell-updated', {
    assets: 'https://d.example/assets/style-Abc12345.css',
    bootSig: etagBootSig,
    entry: etagOnly.scriptEl.src,
    etag: 'W/"new-etag"'
  })
  assert.deepStrictEqual(etagOnly.navigations, ['/?__dsh_pwa_retry=1'],
    'missing running-page ETag is a mismatch even when bootSig, entry and assets match')

  // A cross-page 304 launch-meta must not overwrite the running page's A-version identity.
  const crossPage = await buildFixture('zh', true)
  crossPage.win.__DSH_PWA__.launchMeta = {
    assets: 'https://d.example/assets/style-Abc12345.css',
    bootSig: 'A-boot-sig',
    etag: 'W/"A-etag"'
  }
  crossPage.emitSw('dsh-pwa-launch-meta', {
    cache: 'cached',
    serverTiming: '',
    path: '',
    edge: '',
    home: '',
    assets: 'https://d.example/assets/style-Zzz98765.css',
    bootSig: 'B-boot-sig',
    etag: 'W/"B-etag"'
  })
  assert.deepStrictEqual(crossPage.navigations, [], 'launch-meta alone never reloads the page')
  assert.strictEqual(crossPage.win.__DSH_PWA__.launchMeta.assets, 'https://d.example/assets/style-Abc12345.css')
  assert.strictEqual(crossPage.win.__DSH_PWA__.launchMeta.bootSig, 'A-boot-sig')
  assert.strictEqual(crossPage.win.__DSH_PWA__.launchMeta.etag, 'W/"A-etag"')
  crossPage.emitSw('dsh-pwa-shell-updated', {
    assets: 'https://d.example/assets/style-Zzz98765.css',
    bootSig: 'B-boot-sig',
    entry: crossPage.scriptEl.src,
    etag: 'W/"B-etag"'
  })
  assert.deepStrictEqual(crossPage.navigations, ['/?__dsh_pwa_retry=1'],
    'a later B-version shell-updated still refreshes the A-version page')

  // Pending watcher binds visibilitychange on document (not window) and cleans up all resources on reload.
  const vis = await buildFixture('zh', false)
  const baseVisCount = (vis.docListeners.visibilitychange || []).length
  const basePopCount = (vis.winListeners.popstate || []).length
  const baseObsCount = vis.observers.length
  const baseIntervalCount = vis.intervals.length
  vis.emitSw('dsh-pwa-shell-updated')
  assert.strictEqual((vis.winListeners.visibilitychange || []).length, 0,
    'visibilitychange must not be bound on window')
  assert.strictEqual((vis.docListeners.visibilitychange || []).length, baseVisCount + 1,
    'visibilitychange is bound on document')
  assert.strictEqual((vis.winListeners.popstate || []).length, basePopCount + 1,
    'popstate is bound on window')
  assert.strictEqual(vis.observers.length, baseObsCount + 1, 'mounts one #root MutationObserver')
  assert.strictEqual(vis.intervals.length, baseIntervalCount + 1, 'starts one polling interval')
  const visObs = vis.observers[vis.observers.length - 1]
  const visInterval = vis.intervals[vis.intervals.length - 1]
  // Repeated shell-updated while pending must not accumulate duplicate watchers.
  vis.emitSw('dsh-pwa-shell-updated')
  vis.emitSw('dsh-pwa-entry-changed')
  assert.strictEqual(vis.observers.length, baseObsCount + 1, 'repeat updates do not add duplicate observers')
  assert.strictEqual(vis.intervals.length, baseIntervalCount + 1, 'repeat updates do not add duplicate intervals')
  assert.strictEqual((vis.docListeners.visibilitychange || []).length, baseVisCount + 1,
    'repeat updates do not add duplicate visibilitychange listeners')
  assert.strictEqual((vis.winListeners.popstate || []).length, basePopCount + 1,
    'repeat updates do not add duplicate popstate listeners')
  // Hidden visibilitychange must not reload even when Home is idle.
  vis.home.setAttribute('aria-hidden', 'false')
  vis.win.document.visibilityState = 'hidden'
  for (const fn of [...(vis.docListeners.visibilitychange || [])]) fn()
  assert.deepStrictEqual(vis.navigations, [], 'hidden visibilitychange does not trigger reload')
  assert.strictEqual(visObs.disconnected, false, 'observer remains active while hidden')
  assert.strictEqual(visInterval.cleared, false, 'interval remains active while hidden')
  // Returning to foreground (visible) reloads immediately and releases all watcher resources.
  vis.win.document.visibilityState = 'visible'
  for (const fn of [...(vis.docListeners.visibilitychange || [])]) fn()
  assert.deepStrictEqual(vis.navigations, ['/?__dsh_pwa_retry=1'],
    'document visibilitychange (visible) reloads immediately on idle Home')
  assert.equal(vis.findById(vis.body, 'dsh-zen-update-banner'), null, 'banner removed on visibility reload')
  assert.strictEqual(visObs.disconnected, true, '#root MutationObserver disconnected after reload')
  assert.strictEqual(visInterval.cleared, true, 'polling interval cleared after reload')
  assert.strictEqual((vis.docListeners.visibilitychange || []).length, baseVisCount,
    'document visibilitychange listener removed after reload')
  assert.strictEqual((vis.winListeners.popstate || []).length, basePopCount,
    'window popstate listener removed after reload')

  // Manual refresh button click also releases observer, timer, and event listeners.
  const manualCleanup = await buildFixture('en', false)
  const manualBaseVis = (manualCleanup.docListeners.visibilitychange || []).length
  const manualBasePop = (manualCleanup.winListeners.popstate || []).length
  manualCleanup.emitSw('dsh-pwa-shell-updated')
  const manualObs = manualCleanup.observers[manualCleanup.observers.length - 1]
  const manualInterval = manualCleanup.intervals[manualCleanup.intervals.length - 1]
  const manualBtn = manualCleanup.findById(manualCleanup.body, 'dsh-zen-update-banner')
    .children.find((c) => c.tagName === 'BUTTON')
  manualBtn.listeners.click[0]()
  assert.deepStrictEqual(manualCleanup.navigations, ['/?__dsh_pwa_retry=1'])
  assert.strictEqual(manualObs.disconnected, true, 'manual refresh disconnects observer')
  assert.strictEqual(manualInterval.cleared, true, 'manual refresh clears interval')
  assert.strictEqual((manualCleanup.docListeners.visibilitychange || []).length, manualBaseVis,
    'manual refresh removes visibilitychange listener')
  assert.strictEqual((manualCleanup.winListeners.popstate || []).length, manualBasePop,
    'manual refresh removes popstate listener')

  // Auth loss clears pending update banner and releases watcher resources.
  const authCleanup = await buildFixture('zh', false)
  const authBaseVis = (authCleanup.docListeners.visibilitychange || []).length
  const authBasePop = (authCleanup.winListeners.popstate || []).length
  authCleanup.emitSw('dsh-pwa-shell-updated')
  const authObs = authCleanup.observers[authCleanup.observers.length - 1]
  const authInterval = authCleanup.intervals[authCleanup.intervals.length - 1]
  authCleanup.emitSw('dsh-pwa-auth-lost')
  assert.equal(authCleanup.findById(authCleanup.body, 'dsh-zen-update-banner'), null,
    'auth-lost hides update banner')
  assert.strictEqual(authObs.disconnected, true, 'auth-lost disconnects #root observer')
  assert.strictEqual(authInterval.cleared, true, 'auth-lost clears polling interval')
  assert.strictEqual((authCleanup.docListeners.visibilitychange || []).length, authBaseVis,
    'auth-lost removes visibilitychange listener')
  assert.strictEqual((authCleanup.winListeners.popstate || []).length, authBasePop,
    'auth-lost removes popstate listener')

  // Throttled reload keeps watcher active until throttle expires, then cleans up after reload.
  const throttledVis = await buildFixture('zh', false)
  const throttledBaseVis = (throttledVis.docListeners.visibilitychange || []).length
  const throttledBasePop = (throttledVis.winListeners.popstate || []).length
  throttledVis.win.sessionStorage.setItem('dsh_shell_reload_at', String(Date.now()))
  throttledVis.emitSw('dsh-pwa-shell-updated')
  const throttledObs = throttledVis.observers[throttledVis.observers.length - 1]
  const throttledInterval = throttledVis.intervals[throttledVis.intervals.length - 1]
  throttledVis.home.setAttribute('aria-hidden', 'false')
  for (const fn of [...(throttledVis.docListeners.visibilitychange || [])]) fn()
  assert.deepStrictEqual(throttledVis.navigations, [], 'throttled visibilitychange does not reload')
  assert.strictEqual(throttledObs.disconnected, false, 'throttled reload keeps observer active')
  assert.strictEqual(throttledInterval.cleared, false, 'throttled reload keeps interval active')
  assert.strictEqual((throttledVis.docListeners.visibilitychange || []).length, throttledBaseVis + 1,
    'throttled reload keeps visibilitychange listener active')
  assert.strictEqual((throttledVis.winListeners.popstate || []).length, throttledBasePop + 1,
    'throttled reload keeps popstate listener active')
  throttledVis.win.sessionStorage.setItem('dsh_shell_reload_at', '0')
  for (const fn of [...(throttledVis.docListeners.visibilitychange || [])]) fn()
  assert.deepStrictEqual(throttledVis.navigations, ['/?__dsh_pwa_retry=1'],
    'reloads on visibilitychange after throttle window expires')
  assert.strictEqual(throttledObs.disconnected, true, 'observer disconnected once post-throttle reload succeeds')
  assert.strictEqual(throttledInterval.cleared, true, 'interval cleared once post-throttle reload succeeds')
  assert.strictEqual((throttledVis.docListeners.visibilitychange || []).length, throttledBaseVis,
    'visibilitychange listener removed after post-throttle reload')
  assert.strictEqual((throttledVis.winListeners.popstate || []).length, throttledBasePop,
    'popstate listener removed after post-throttle reload')

  // Dismissing ("Later") hides the banner, suppresses the same version, re-shows on any single-field
  // version change, normalizes same-origin entry URLs, dedupes across SW message types, handles
  // version bumps while open, and still reloads once when returning to idle Home.
  const dismissVersioned = await buildFixture('zh', false)
  const baseVer = {
    assets: 'https://d.example/assets/style-v1.css',
    bootSig: 'v1-boot-sig',
    entry: 'https://d.example/assets/index-HashV1.js',
    etag: 'W/"v1"'
  }
  dismissVersioned.emitSw('dsh-pwa-shell-updated', baseVer)
  const v1Banner = dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner')
  assert.ok(v1Banner, 'v1 update shows banner')
  const v1Buttons = v1Banner.children.filter((c) => c.tagName === 'BUTTON')
  assert.strictEqual(v1Buttons[0].getAttribute('data-act'), 'refresh', 'refresh remains the first BUTTON child')
  assert.strictEqual(v1Buttons[1].getAttribute('data-act'), 'dismiss', 'dismiss follows refresh')
  assert.strictEqual(v1Buttons[1].textContent, '稍后', 'zh dismiss label')
  const dismissObs = dismissVersioned.observers[dismissVersioned.observers.length - 1]
  const dismissInterval = dismissVersioned.intervals[dismissVersioned.intervals.length - 1]
  v1Buttons[1].listeners.click[0]()
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'clicking dismiss removes the banner immediately')
  assert.deepStrictEqual(dismissVersioned.navigations, [], 'clicking dismiss does not reload immediately')
  assert.strictEqual(dismissObs.disconnected, false, 'dismiss keeps #root observer running for idle-home reload')
  assert.strictEqual(dismissInterval.cleared, false, 'dismiss keeps polling interval running for idle-home reload')
  dismissVersioned.emitSw('dsh-pwa-shell-updated', baseVer)
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'repeat shell-updated for the dismissed version does not re-show the banner')
  // Same-origin relative entry normalizes to the same version key and stays suppressed.
  dismissVersioned.emitSw('dsh-pwa-shell-updated', Object.assign({}, baseVer, { entry: '/assets/index-HashV1.js' }))
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'same-origin relative entry normalizes to the same version key and stays suppressed')
  // Cross-event repetition (dsh-pwa-entry-changed with the same version) stays suppressed.
  dismissVersioned.emitSw('dsh-pwa-entry-changed', Object.assign({}, baseVer, { entry: '/assets/index-HashV1.js' }))
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'cross-message dsh-pwa-entry-changed for the dismissed version stays suppressed')

  // Independent single-field mutations: changing ONLY one of assets / bootSig / entry / etag must re-show.
  let currentVer = Object.assign({}, baseVer)
  for (const [field, nextVal] of [
    ['assets', 'https://d.example/assets/style-v2.css'],
    ['bootSig', 'v2-boot-sig'],
    ['entry', 'https://d.example/assets/index-HashV2.js'],
    ['etag', 'W/"v2"']
  ]) {
    currentVer = Object.assign({}, currentVer, { [field]: nextVal })
    dismissVersioned.emitSw('dsh-pwa-shell-updated', currentVer)
    const nextBanner = dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner')
    assert.ok(nextBanner, `changing only ${field} resets dismissal and re-shows the banner`)
    nextBanner.children.find((c) => c.getAttribute('data-act') === 'dismiss').listeners.click[0]()
    assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
      `dismissing ${field}-updated version hides the banner again`)
    dismissVersioned.emitSw('dsh-pwa-entry-changed', currentVer)
    assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
      `repeat entry-changed after dismissing ${field}-updated version stays suppressed`)
  }

  // Newer version arrives while banner is already open; clicking "Later" dismisses the newer version.
  const openV1 = Object.assign({}, currentVer, { etag: 'W/"open-v1"' })
  const openV2 = Object.assign({}, currentVer, { etag: 'W/"open-v2"' })
  const openV3 = Object.assign({}, currentVer, { etag: 'W/"open-v3"' })
  dismissVersioned.emitSw('dsh-pwa-shell-updated', openV1)
  const openBanner = dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner')
  assert.ok(openBanner, 'openV1 shows the banner')
  dismissVersioned.emitSw('dsh-pwa-shell-updated', openV2)
  assert.strictEqual(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), openBanner,
    'openV2 while banner is open keeps the existing banner element mounted')
  openBanner.children.find((c) => c.getAttribute('data-act') === 'dismiss').listeners.click[0]()
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'dismissing after openV2 arrived hides the banner')
  dismissVersioned.emitSw('dsh-pwa-shell-updated', openV2)
  assert.equal(dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner'), null,
    'openV2 stays suppressed because dismiss recorded the latest pending version')
  dismissVersioned.emitSw('dsh-pwa-shell-updated', openV3)
  const openV3Banner = dismissVersioned.findById(dismissVersioned.body, 'dsh-zen-update-banner')
  assert.ok(openV3Banner, 'openV3 re-shows after openV2 was dismissed')
  openV3Banner.children.find((c) => c.getAttribute('data-act') === 'dismiss').listeners.click[0]()

  dismissVersioned.home.setAttribute('aria-hidden', 'false')
  dismissVersioned.notify()
  assert.deepStrictEqual(dismissVersioned.navigations, ['/?__dsh_pwa_retry=1'],
    'returning to idle Home after dismiss still auto-reloads once')
  assert.strictEqual(dismissObs.disconnected, true, 'post-dismiss idle reload disconnects observer')
  assert.strictEqual(dismissInterval.cleared, true, 'post-dismiss idle reload clears interval')

  // Coexistence with session-conn-banner: shifts below retry bar when visible and restores when cleared.
  const connCoexist = await buildFixture('zh', false)
  const connBanner = connCoexist.makeEl('div')
  connBanner.setAttribute('data-mobile-nav', 'session-conn-banner')
  connBanner.setAttribute('data-state', 'disconnected')
  connCoexist.root.appendChild(connBanner)
  connCoexist.emitSw('dsh-pwa-shell-updated', { etag: 'W/"conn-1"' })
  const coexistBanner = connCoexist.findById(connCoexist.body, 'dsh-zen-update-banner')
  assert.ok(coexistBanner, 'update banner still renders alongside session-conn-banner')
  assert.strictEqual(coexistBanner.getAttribute('data-avoid-conn'), '1',
    'update banner sets data-avoid-conn="1" when session-conn-banner is already mounted')
  connBanner.remove()
  connCoexist.notify()
  assert.equal(coexistBanner.getAttribute('data-avoid-conn'), null,
    'update banner clears data-avoid-conn once session-conn-banner unmounts')
  connCoexist.root.appendChild(connBanner)
  connCoexist.notify()
  assert.strictEqual(coexistBanner.getAttribute('data-avoid-conn'), '1',
    'update banner sets data-avoid-conn="1" when session-conn-banner mounts later')

  // Anonymous shell-updated (no version fields) stays suppressed after dismiss until idle Home reload.
  const dismissAnon = await buildFixture('en', false)
  dismissAnon.emitSw('dsh-pwa-shell-updated')
  const anonBanner = dismissAnon.findById(dismissAnon.body, 'dsh-zen-update-banner')
  assert.ok(anonBanner, 'anonymous update shows banner')
  anonBanner.children.find((c) => c.getAttribute('data-act') === 'dismiss').listeners.click[0]()
  assert.equal(dismissAnon.findById(dismissAnon.body, 'dsh-zen-update-banner'), null,
    'dismissing anonymous update hides banner')
  dismissAnon.emitSw('dsh-pwa-shell-updated')
  assert.equal(dismissAnon.findById(dismissAnon.body, 'dsh-zen-update-banner'), null,
    'repeat anonymous shell-updated stays suppressed after dismiss')
  dismissAnon.home.setAttribute('aria-hidden', 'false')
  dismissAnon.notify()
  assert.deepStrictEqual(dismissAnon.navigations, ['/?__dsh_pwa_retry=1'],
    'returning to idle Home still reloads once after anonymous dismiss')

  // Cleanup degrades safely when removeEventListener or #root is missing.
  const degraded = await buildFixture('zh', false)
  delete degraded.win.document.removeEventListener
  delete degraded.win.removeEventListener
  const degradedRoot = degraded.home.parentNode
  degradedRoot.remove()
  assert.doesNotThrow(() => {
    degraded.emitSw('dsh-pwa-shell-updated')
    degraded.emitSw('dsh-pwa-auth-lost')
  }, 'watcher start and cleanup degrade safely without #root or removeEventListener')
})

test('gateway: plugin-delta rejects cross-chunk oversized bodies, dedupes entries and enforces aggregate limits', async () => {
  const manifest = {
    rev: 'm05-graph',
    entries: [
      { id: 'dup-a', url: 'plugins/??dup-a/client.js&rev=1111aaaa', rev: '1111aaaa' },
      { id: 'dup-b', url: 'plugins/??dup-b/client.js&rev=2222bbbb', rev: '2222bbbb' }
    ],
    batches: [
      { phase: 'application', url: 'plugins/??dup-a/client.js,dup-b/client.js&rev=aaaa0001', rev: 'aaaa0001', entries: ['dup-a', 'dup-b'] }
    ]
  }
  const parts = { 'dup-a': '/*dup-a*/', 'dup-b': '/*dup-b*/' }
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    const single = /^\/plugins\/\?\?(dup-[ab])\/client\.js&rev=[0-9a-f]+$/i.exec(u)
    if (single) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(parts[single[1]])
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('missing')
  }
  const paired = await pairDevice(SHARED_PORT, 'm05-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })

  const oversizedBody = JSON.stringify([{ id: 'dup-a', rev: '1111aaaa' }]) + ' '.repeat(34000)
  const oversized = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: SHARED_PORT, method: 'POST', path: '/lan-gate/plugin-delta',
      headers: { ...headers, 'content-type': 'application/json' }
    }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.write(oversizedBody.slice(0, 8000))
    setTimeout(() => {
      req.write(oversizedBody.slice(8000))
      req.end()
    }, 5)
  })
  assert.strictEqual(oversized.status, 413, 'a chunk pushing cumulative size past the cap answers 413')
  assert.match(oversized.body, /payload-too-large/)

  const dup = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: [
      { id: 'dup-a', rev: '1111aaaa' },
      { id: 'dup-a', rev: '1111aaaa' },
      { id: 'dup-b', rev: '2222bbbb' }
    ]
  })
  assert.strictEqual(dup.status, 200)
  const dupMeta = JSON.parse(dup.headers['x-dsh-part-meta'])
  assert.deepStrictEqual(dupMeta, [{ id: 'dup-a', rev: '1111aaaa' }, { id: 'dup-b', rev: '2222bbbb' }])
  assert.strictEqual(dup.headers['x-dsh-part-lengths'].split(',').length, 2)
  assert.strictEqual(zlib.gunzipSync(dup.raw).toString('utf8'), parts['dup-a'] + '\n;\n' + parts['dup-b'])

  // Aggregate response cap: four 7 MiB parts exceed the 24 MiB ceiling.
  const bigManifest = {
    rev: 'm05-big',
    entries: Array.from({ length: 4 }, (_, i) => ({ id: 'big-' + i, url: 'plugins/??big-' + i + '/client.js&rev=' + String(i + 1).repeat(8), rev: String(i + 1).repeat(8) })),
    batches: [{
      phase: 'application',
      url: 'plugins/??' + [0, 1, 2, 3].map((i) => 'big-' + i + '/client.js').join(',') + '&rev=bbbb0002',
      rev: 'bbbb0002',
      entries: [0, 1, 2, 3].map((i) => 'big-' + i)
    }]
  }
  const bigPart = '/*' + 'x'.repeat(7 * 1024 * 1024) + '*/'
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(bigManifest) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end(bigPart)
  }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  const tooBig = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: [0, 1, 2, 3].map((i) => ({ id: 'big-' + i, rev: String(i + 1).repeat(8) }))
  })
  assert.strictEqual(tooBig.status, 413, 'aggregate bytes over the cap answer 413')
  assert.strictEqual(tooBig.headers['x-dsh-part-meta'], undefined)
})

test('gateway: stale batch URLs and single revs are rejected, and non-JS MIME never enters script caches', async () => {
  const manifest = {
    rev: 'm06-graph',
    entries: [
      { id: 'mime-a', url: 'plugins/??mime-a/client.js&rev=abcde123', rev: 'abcde123' },
      { id: 'mime-b', url: 'plugins/??mime-b/client.js&rev=abcde456', rev: 'abcde456' }
    ],
    batches: [
      { phase: 'application', url: 'plugins/??mime-a/client.js,mime-b/client.js&rev=abcdef01', rev: 'abcdef01', entries: ['mime-a', 'mime-b'] }
    ]
  }
  let mime = 'application/json'
  let comboBody = '/*whole-combo*/'
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    if (u.startsWith('/plugins/??mime-a/client.js&rev=abcde123') || u.startsWith('/plugins/??mime-b/client.js&rev=abcde456')) {
      const headers = mime === '' ? {} : { 'content-type': mime }
      res.writeHead(200, headers)
      res.end(mime === 'text/html' ? '<!doctype html><html><body>login</body></html>' : '{"not":"javascript"}')
      return
    }
    if (u.startsWith('/plugins/??')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(comboBody)
      return
    }
    res.writeHead(404)
    res.end('missing')
  }
  const paired = await pairDevice(SHARED_PORT, 'm06-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })

  const staleBatch = await request(SHARED_PORT, {
    path: '/plugins/??mime-b/client.js,mime-a/client.js&rev=abcdef01',
    headers: { ...headers, 'x-dsh-want-parts': '1' }
  })
  assert.strictEqual(staleBatch.status, 409, 'reordered batch URL is not the authoritative batch')
  const staleRev = await request(SHARED_PORT, {
    path: '/plugins/??mime-a/client.js&rev=ffffffff',
    headers: { ...headers, 'x-dsh-want-parts': '1' }
  })
  assert.strictEqual(staleRev.status, 409, 'stale single rev is rejected')

  for (const bad of ['application/json', 'text/plain', 'text/html', '']) {
    mime = bad
    const delta = await request(SHARED_PORT, {
      method: 'POST',
      path: '/lan-gate/plugin-delta',
      headers,
      body: [{ id: 'mime-a', rev: 'abcde123' }]
    })
    assert.strictEqual(delta.status, 502, 'non-JS MIME (' + (bad || 'empty') + ') is rejected before delta assembly')
    assert.strictEqual(delta.headers['x-dsh-part-meta'], undefined)
    const combo = await request(SHARED_PORT, {
      path: '/plugins/??mime-a/client.js,mime-b/client.js&rev=abcdef01',
      headers: { ...headers, 'x-dsh-want-parts': '1' }
    })
    assert.strictEqual(combo.status, 200)
    assert.strictEqual(combo.headers['x-dsh-part-meta'], undefined, 'non-JS part response is never framed as parts')
    assert.strictEqual(combo.body, comboBody)
  }
})

test('gateway: revoking a device aborts an in-flight plugin-delta upstream load', async () => {
  const manifest = {
    rev: 'm04-graph',
    entries: [{ id: 'hang-a', url: 'plugins/??hang-a/client.js&rev=abcdef12', rev: 'abcdef12' }],
    batches: [{ phase: 'application', url: 'plugins/??hang-a/client.js&rev=abcdef12', rev: 'abcdef12', entries: ['hang-a'] }]
  }
  let partStartedResolve
  const partStarted = new Promise((resolve) => { partStartedResolve = resolve })
  let upstreamClosedResolve
  const upstreamClosed = new Promise((resolve) => { upstreamClosedResolve = resolve })
  const upstream = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifest) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    if (String(req.url).startsWith('/plugins/??')) {
      partStartedResolve()
      req.on('aborted', () => upstreamClosedResolve())
      res.on('close', () => upstreamClosedResolve())
      return
    }
    res.writeHead(404)
    res.end('missing')
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, upstream.address().port)
  const port = await gw.ready
  try {
    const paired = await pairDevice(port, 'm04-phone')
    const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
    await request(port, { path: '/', headers: { ...headers, accept: 'text/html' } })
    let clientSettledResolve
    const clientSettled = new Promise((resolve) => { clientSettledResolve = resolve })
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/lan-gate/plugin-delta',
      headers: { ...headers, 'content-type': 'application/json' }
    }, (res) => {
      let body = ''
      res.on('data', (c) => { body += c })
      res.on('end', () => clientSettledResolve({ status: res.statusCode, body }))
    })
    req.on('error', (err) => clientSettledResolve({ error: err }))
    req.end(JSON.stringify([{ id: 'hang-a', rev: 'abcdef12' }]))
    await partStarted
    await request(port, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: paired.id } })
    await Promise.race([upstreamClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('upstream not aborted')), 2000))])
    const settled = await Promise.race([clientSettled, new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 2000))])
    assert.ok(settled.error || settled.timeout || settled.status !== 200 || !String(settled.body || '').includes('hang-a'), 'revoked request never returns plugin script')
  } finally {
    try { upstream.closeAllConnections?.() } catch (e) {}
    await stopAll({ close: (cb) => upstream.close(cb) }, gw.child)
  }
})

test('in-app WebView pre-intercept leaves one-time hosted ticket/grant and handoff credentials unconsumed', async (t) => {
  let verifyCalls = 0
  const verifier = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      verifyCalls += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true, sameAccount: false }))
    })
  })
  await new Promise((resolve, reject) => {
    verifier.on('error', reject)
    verifier.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, sharedUpstream.address().port, {
    LAN_GATE_HOSTED_SECRET: 'test-hosted-secret',
    LAN_GATE_HOSTED_MODE: 'gateway-tls',
    LAN_GATE_HOSTED_ROUTE_ID: 'route-kmn35',
    LAN_GATE_HOSTED_FQDN: 'd-kmn35.example.test',
    LAN_GATE_HOSTED_GRANT_VERIFY_URL: 'http://127.0.0.1:' + verifier.address().port + '/verify',
  })
  t.after(async () => {
    await stopAll({ close: (cb) => verifier.close(cb) }, gw.child)
  })
  const port = await gw.ready

  const wechatUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50'
  const qqUa = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36 MQQBrowser/14.5 QQ/9.0'
  const feishuUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Lark/7.0'
  const safariUa = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'

  const ticket = JSON.parse((await request(port, {
    method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'WebView phone' },
  })).body).ticket
  assert.ok(ticket)

  for (const [ua, lang, expected] of [
    [wechatUa, 'zh-CN,zh;q=0.9', '请改用系统浏览器打开'],
    [qqUa, 'en-US,en;q=0.9', 'Open in your system browser'],
    [feishuUa, 'zh-CN,zh;q=0.9', '请改用系统浏览器打开'],
  ]) {
    const r = await request(port, {
      path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
      headers: { ...REMOTE_HEADERS, 'user-agent': ua, accept: 'text/html', 'accept-language': lang },
    })
    assert.equal(r.status, 200, `WebView ${ua} gets the escape page`)
    assert.match(String(r.headers['cache-control'] || ''), /no-store/)
    assert.match(String(r.headers['content-security-policy'] || ''), /default-src 'none'/)
    assert.match(String(r.headers['content-security-policy'] || ''), /script-src 'unsafe-inline'/)
    assert.equal(r.headers['referrer-policy'], 'no-referrer')
    assert.match(r.body, new RegExp(expected))
    assert.match(r.body, /复制链接|Copy link/)
    if (lang.startsWith('zh')) {
      assert.ok(r.body.includes('如果无法自动复制，请长按上方链接手动复制：'), 'zh copy hint points at the link above it')
      assert.equal(r.body.includes('长按下方链接手动复制'), false)
    } else {
      assert.ok(r.body.includes('If copying fails, long-press the link above to copy it manually:'), 'en copy hint points at the link above it')
      assert.equal(r.body.includes('long-press the link below to copy it manually'), false)
    }
    assert.equal(r.headers['set-cookie'], undefined, 'WebView escape page must not issue a device cookie')
  }
  const mixedAccept = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa, accept: 'text/html,application/json' },
  })
  assert.equal(mixedAccept.status, 200, 'mixed Accept text/html,application/json still gets the escape page')
  assert.match(mixedAccept.body, /请改用系统浏览器打开/)
  const navigateJsonFirst = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa, accept: 'application/json,text/html', 'sec-fetch-mode': 'navigate' },
  })
  assert.equal(navigateJsonFirst.status, 200, 'sec-fetch-mode: navigate overrides a JSON-first mixed Accept')
  const safariTicket = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(safariTicket.status, 303, 'the untouched ticket still redeems in Safari')
  assert.equal(safariTicket.headers.location, '/')
  assert.match(String(safariTicket.headers['set-cookie']?.[0] || ''), /^lg_device=/)

  const ticket2 = JSON.parse((await request(port, {
    method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'API phone' },
  })).body).ticket
  const apiRes = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket2)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa, accept: 'application/json' },
  })
  assert.equal(apiRes.status, 200, 'explicit JSON API calls bypass the HTML pre-intercept')
  assert.equal(JSON.parse(apiRes.body).ok, true)

  const ticketHead = JSON.parse((await request(port, {
    method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'HEAD phone' },
  })).body).ticket
  const headRedeem = await request(port, {
    method: 'HEAD',
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticketHead)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(headRedeem.status, 405, 'HEAD cannot redeem a one-time hosted ticket')
  assert.equal(headRedeem.headers['set-cookie'], undefined)
  const safariAfterHead = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticketHead)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(safariAfterHead.status, 303, 'the ticket survives a HEAD request')

  for (const ua of [wechatUa, qqUa, feishuUa]) {
    const r = await request(port, {
      path: '/lan-gate/hosted/redeem?grant=g-kmn35',
      headers: { ...REMOTE_HEADERS, 'user-agent': ua, accept: 'text/html' },
    })
    assert.equal(r.status, 200)
    assert.match(r.body, /复制链接|Copy link/)
  }
  assert.equal(verifyCalls, 0, 'WebView must not call verifyHostedGrantCallback')
  const safariGrant = await request(port, {
    path: '/lan-gate/hosted/redeem?grant=g-kmn35',
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(safariGrant.status, 200)
  assert.equal(verifyCalls, 1, 'Safari consumes the untouched grant')
  assert.match(safariGrant.body, /Waiting for desktop approval|等待桌面端确认/)

  const { cookie } = await pairDevice(port, 'HandoffPhone')
  const htmlRes = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie, accept: 'text/html', 'user-agent': safariUa },
  })
  assert.equal(htmlRes.status, 200)
  const handoffMatch = /\/pwa\/manifest\.json\?handoff=([^"&]+)/.exec(htmlRes.body)
  assert.ok(handoffMatch, 'authenticated page embeds a handoff token')
  const handoff = decodeURIComponent(handoffMatch[1])
  for (const ua of [wechatUa, qqUa, feishuUa]) {
    const r = await request(port, {
      path: `/lan-gate/pwa-handoff?t=${encodeURIComponent(handoff)}`,
      headers: { ...REMOTE_HEADERS, 'user-agent': ua, accept: 'text/html' },
    })
    assert.equal(r.status, 200)
    assert.match(r.body, /复制链接|Copy link/)
    assert.equal(r.headers['set-cookie'], undefined, 'WebView handoff escape must not consume the token')
  }
  const headHandoff = await request(port, {
    method: 'HEAD',
    path: `/lan-gate/pwa-handoff?t=${encodeURIComponent(handoff)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(headHandoff.status, 405, 'HEAD cannot redeem the install handoff token')
  assert.equal(headHandoff.headers['set-cookie'], undefined)
  const safariHandoff = await request(port, {
    path: `/lan-gate/pwa-handoff?t=${encodeURIComponent(handoff)}`,
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(safariHandoff.status, 303, 'the untouched handoff token still works in Safari')
  assert.equal(safariHandoff.headers.location, '/')
  assert.match(String(safariHandoff.headers['set-cookie']?.[0] || ''), /^lg_device=/)

  for (const landingPath of ['/?code=ABCD2345', '/', '/pair', '/?handoff=ignored']) {
    const pairLandingWebView = await request(port, {
      path: landingPath,
      headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9' },
    })
    assert.equal(pairLandingWebView.status, 200, `pairing landing ${landingPath} in WebView gets the escape page`)
    assert.match(pairLandingWebView.body, /请改用系统浏览器打开/)
  }
  const mixedLandingWebView = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa, accept: 'text/html,application/json' },
  })
  assert.equal(mixedLandingWebView.status, 200, 'mixed Accept cannot bypass the WebView landing intercept')
  assert.match(mixedLandingWebView.body, /请改用系统浏览器打开/)
  const pairLandingSafari = await request(port, {
    path: '/?code=ABCD2345',
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa, accept: 'text/html' },
  })
  assert.equal(pairLandingSafari.status, 401, 'system browser still gets the normal pairing page')

  // M18: POST /lan-gate/pair/claim inside an in-app WebView is refused without consuming the code.
  const gen = await request(port, { method: 'POST', path: '/lan-gate/pair' })
  const pairCode = JSON.parse(gen.body).code
  assert.ok(pairCode)
  const blockedClaim = await request(port, {
    method: 'POST', path: '/lan-gate/pair/claim',
    headers: { ...REMOTE_HEADERS, 'user-agent': wechatUa },
    body: { code: pairCode, name: 'WebView' },
  })
  assert.equal(blockedClaim.status, 403)
  assert.equal(JSON.parse(blockedClaim.body).reason, 'webview-blocked')
  assert.equal(blockedClaim.headers['set-cookie'], undefined)
  const safariClaim = await request(port, {
    method: 'POST', path: '/lan-gate/pair/claim',
    headers: { ...REMOTE_HEADERS, 'user-agent': safariUa },
    body: { code: pairCode, name: 'Safari' },
  })
  assert.equal(safariClaim.status, 200, 'the one-time pairing code survives the WebView rejection')
  assert.equal(JSON.parse(safariClaim.body).ok, true)

  // M19: untrusted forwarded host/proto are ignored; the validated Host is used.
  let hostedPort = null
  for (let i = 0; i < 30 && !hostedPort; i++) {
    const status = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    if (status.hosted && status.hosted.port) hostedPort = status.hosted.port
    else await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(hostedPort, 'hosted loopback listener is bound')
  const untrustedTicket = JSON.parse((await request(port, {
    method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'untrusted host' },
  })).body).ticket
  const hostedSig = crypto.createHmac('sha256', 'test-hosted-secret')
    .update('route-kmn35|1|198.51.100.3').digest('hex')
  const rawEscape = await new Promise((resolve, reject) => {
    const sock = net.connect(hostedPort, '127.0.0.1', () => {
      sock.write(
        'ZRH1P route-kmn35 1 198.51.100.3 ' + hostedSig + '\n' +
        'GET /lan-gate/hosted/redeem?ticket=' + encodeURIComponent(untrustedTicket) + ' HTTP/1.1\r\n' +
        'Host: d-kmn35.example.test\r\n' +
        'X-Forwarded-Host: attacker.example\r\n' +
        'X-Forwarded-Proto: http\r\n' +
        'User-Agent: ' + wechatUa + '\r\n' +
        'Accept: text/html\r\n' +
        'Connection: close\r\n\r\n',
      )
    })
    let out = ''
    sock.on('data', (chunk) => { out += chunk.toString('utf8') })
    sock.on('end', () => resolve(out))
    sock.on('error', reject)
  })
  assert.match(rawEscape, /^HTTP\/1\.1 200 /)
  assert.ok(!rawEscape.includes('attacker.example'), 'untrusted X-Forwarded-Host must not reach the escape page')
  assert.match(rawEscape, /value="https:\/\/d-kmn35\.example\.test\/lan-gate\/hosted\/redeem\?ticket=/)
  assert.match(rawEscape, /content-security-policy:/i)
  assert.match(rawEscape, /referrer-policy: no-referrer/i)
})

test('webview escape page over HTTP/2 uses :authority and strict security headers', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-kmn35-h2-'))
  const keyPath = path.join(dir, 'leaf.key.pem')
  const certPath = path.join(dir, 'leaf.cert.pem')
  const hostedSecret = crypto.randomBytes(32).toString('hex')
  const routeId = 'kmn35h2route'
  const fqdn = `d-${routeId}.example.test`
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-keyout', keyPath, '-out', certPath, '-days', '2', '-nodes',
    '-subj', `/CN=${fqdn}`, '-addext', `subjectAltName=DNS:${fqdn}`,
  ], { stdio: 'ignore' })
  const keyPem = fs.readFileSync(keyPath, 'utf8')
  const certPem = fs.readFileSync(certPath, 'utf8')
  const gw = startGateway(0, sharedUpstream.address().port, {
    LAN_GATE_HOSTED_SECRET: hostedSecret,
    LAN_GATE_HOSTED_PORT: '0',
  })
  t.after(async () => {
    await stopAll(null, gw.child)
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const port = await gw.ready
  let hostedPort = null
  for (let i = 0; i < 30 && !hostedPort; i++) {
    const status = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    if (status.hosted && status.hosted.port) hostedPort = status.hosted.port
    else await new Promise((resolve) => setTimeout(resolve, 25))
  }
  assert.ok(hostedPort, 'hosted loopback listener is bound')
  const certRes = await request(port, {
    method: 'POST', path: '/lan-gate/hosted/reload-cert',
    body: { keyPem, certPem, routeId, fqdn },
  })
  assert.equal(certRes.status, 200)
  const ticket = JSON.parse((await request(port, {
    method: 'POST', path: '/lan-gate/hosted/preapproved-ticket', body: { name: 'h2 phone' },
  })).body).ticket
  assert.ok(ticket)
  const sig = crypto.createHmac('sha256', hostedSecret).update(`${routeId}|1|198.51.100.3`).digest('hex')
  const sock = net.connect(hostedPort, '127.0.0.1')
  await new Promise((resolve) => sock.once('connect', resolve))
  sock.write(`ZRH1 ${routeId} 1 198.51.100.3 ${sig}\n`)
  const tlsSock = tls.connect({ socket: sock, servername: fqdn, ca: certPem, ALPNProtocols: ['h2'] })
  await new Promise((resolve, reject) => {
    tlsSock.once('secureConnect', resolve)
    tlsSock.once('error', reject)
  })
  const client = http2.connect(`https://${fqdn}`, { createConnection: () => tlsSock })
  try {
    const res = await new Promise((resolve, reject) => {
      const req = client.request({
        ':method': 'GET',
        ':path': `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
        ':authority': fqdn,
        'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.50',
        accept: 'text/html,application/json',
        'x-forwarded-host': 'attacker.example',
        'x-forwarded-proto': 'http',
      })
      let status = 0
      let headers = {}
      const chunks = []
      req.on('response', (h) => { status = h[':status']; headers = h })
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }))
      req.on('error', reject)
      req.end()
    })
    assert.equal(res.status, 200)
    assert.match(res.body, new RegExp('value="https://' + fqdn.replace(/\./g, '\\.') + '/lan-gate/hosted/redeem\\?ticket='))
    assert.ok(!res.body.includes('attacker.example'), 'untrusted X-Forwarded-Host must not reach the HTTP/2 escape page')
    assert.match(String(res.headers['content-security-policy'] || ''), /default-src 'none'/)
    assert.match(String(res.headers['content-security-policy'] || ''), /script-src 'unsafe-inline'/)
    assert.equal(res.headers['referrer-policy'], 'no-referrer')
    assert.match(String(res.headers['cache-control'] || ''), /no-store/)
  } finally {
    client.close()
  }
  const safari = await request(port, {
    path: `/lan-gate/hosted/redeem?ticket=${encodeURIComponent(ticket)}`,
    headers: {
      ...REMOTE_HEADERS,
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      accept: 'text/html',
    },
  })
  assert.equal(safari.status, 303, 'the ticket survives the HTTP/2 WebView escape page')
})

test('pwa/inject.js classifies push failures and enables the foreground reminder fallback', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const makeNode = (tag) => {
    const node = {
      tagName: String(tag || '').toUpperCase(),
      children: [],
      parentNode: null,
      style: {},
      innerHTML: '',
      textContent: '',
      id: '',
      attributes: {},
      listeners: {},
      setAttribute(k, v) { this.attributes[k] = String(v) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (this.parentNode) {
          const idx = this.parentNode.children.indexOf(this)
          if (idx >= 0) this.parentNode.children.splice(idx, 1)
          this.parentNode = null
        }
      },
      querySelector() { return null },
    }
    return node
  }
  const body = makeNode('body')
  const head = makeNode('head')
  const docListeners = {}
  const systemNotifications = []
  const doc = {
    title: 'DSH',
    visibilityState: 'visible',
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head,
    body,
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
    getElementById: (id) => body.children.find((c) => c.id === id) || null,
    querySelector: () => null,
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', href: 'https://d.example/' },
    matchMedia: () => ({ matches: false }),
    fetch: async () => new Response('{}', { status: 200 }),
    Response,
    URL,
    PushManager: function PushManager() {},
    Notification: Object.assign(
      function FakeNotification() { systemNotifications.push(Array.from(arguments)) },
      { permission: 'denied' },
    ),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    navigator: {
      language: 'zh-CN',
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      onLine: true,
      serviceWorker: {
        addEventListener: () => {},
        register: async () => ({}),
        ready: Promise.resolve({}),
      },
    },
    document: doc,
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'zh' },
  }
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    fetch: (...args) => win.fetch(...args),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    console,
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  const pwa = win.__DSH_PWA__
  const classify = pwa.classifyPushFailure
  assert.equal(typeof classify, 'function')
  assert.equal(classify(new Error('x'), { isIOS: true, isStandalone: false }), 'unsupported')
  assert.equal(classify(Object.assign(new Error('denied'), { name: 'NotAllowedError' }), { permission: 'denied' }), 'permission-denied')
  assert.equal(classify(Object.assign(new Error('bad key'), { name: 'InvalidAccessError' }), { vapidMissing: true }), 'vapid-invalid')
  assert.equal(classify(Object.assign(new Error('Failed to fetch'), { name: 'AbortError' }), { onLine: true }), 'channel-unreachable')
  assert.equal(classify(new Error('network down'), { onLine: false }), 'channel-unreachable')

  await pwa.subscribe().then(
    () => assert.fail('denied permission must reject'),
    (err) => assert.equal(err.pushReason, 'permission-denied'),
  )
  assert.equal(pwa.pushFailure.reason, 'permission-denied')
  assert.equal(pwa.pushFallback.active, true)
  pwa.askPush(true)
  const card = body.children.find((c) => c.id === 'dsh-pwa-notif-hint')
  assert.ok(card, 'push failure card renders')
  assert.match(card.innerHTML, /通知权限已被拒绝/)
  assert.match(card.innerHTML, /Safari \/ Chrome/)
  assert.equal(card.attributes['aria-labelledby'], 'dsh-pwa-notif-title', 'the dialog is named by its title')
  assert.match(card.innerHTML, /class="dsh-pwa-notif-head"/)
  assert.match(card.innerHTML, /class="dsh-pwa-notif-badge"/)
  assert.match(card.innerHTML, /class="dsh-pwa-notif-title" id="dsh-pwa-notif-title"/)
  assert.match(card.innerHTML, /<svg[^>]*viewBox="0 0 24 24"[^>]*stroke="currentColor"/)
  assert.equal(card.innerHTML.includes('🔔'), false, 'notification card must not use a bell emoji')
  const notifStyle = head.children.find((c) => c.id === 'dsh-pwa-notif-style')
  assert.ok(notifStyle, 'notification card injects its adaptive style')
  assert.match(notifStyle.textContent, /@media \(prefers-color-scheme:dark\)/)
  assert.match(notifStyle.textContent, /html\[data-ds-theme-source="light"\] #dsh-pwa-notif-hint/)
  assert.match(notifStyle.textContent, /html\[data-ds-theme-source="dark"\] #dsh-pwa-notif-hint/)
  assert.match(notifStyle.textContent, /--n-bg:rgba\(255,255,255,\.97\)/)
  assert.match(notifStyle.textContent, /--n-bg:rgba\(28,31,38,\.96\)/)

  pwa.remindForeground('会话 A')
  assert.match(doc.title, /^● /, 'foreground fallback sets a title cue')
  const reminder = body.children.find((c) => c.id === 'dsh-pwa-foreground-reminder')
  assert.ok(reminder, 'foreground fallback renders an in-app reminder')
  assert.match(reminder.innerHTML, /智能体已完成当前任务/)
  assert.match(reminder.innerHTML, /<svg[^>]*viewBox="0 0 24 24"/)
  assert.equal(reminder.innerHTML.includes('🔔'), false, 'foreground reminder must not use a bell emoji')
  assert.ok(!reminder.innerHTML.includes('会话 A'), 'foreground fallback never leaks the session title')
  assert.equal(systemNotifications.length, 0, 'foreground fallback never sends a system Notification')

  doc.visibilityState = 'hidden'
  doc.title = 'DSH'
  if (reminder.parentNode) reminder.remove()
  pwa.remindForeground('hidden')
  assert.equal(doc.title, 'DSH', 'hidden page gets no title cue')
  assert.equal(body.children.some((c) => c.id === 'dsh-pwa-foreground-reminder'), false, 'hidden page gets no in-app reminder')
  doc.visibilityState = 'visible'

  win.Notification.permission = 'granted'
  const fakeSub = { toJSON: () => ({ endpoint: 'https://push.example.test/1', keys: { p256dh: 'k', auth: 'a' } }) }
  const fakeReg = { pushManager: { subscribe: async () => fakeSub, getSubscription: async () => fakeSub } }
  win.navigator.serviceWorker.ready = Promise.resolve(fakeReg)
  win.fetch = async () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  pwa.pushFailure = { reason: 'channel-unreachable', at: 1 }
  pwa.pushFallback = { active: true, reason: 'channel-unreachable' }
  await pwa.resyncPush()
  assert.equal(pwa.pushFailure, null, 'resync success clears pushFailure')
  assert.equal(pwa.pushFallback, null, 'resync success clears pushFallback')
  assert.equal(body.children.some((c) => c.id === 'dsh-pwa-notif-hint'), false, 'resync success removes the stale failure card')

  pwa.pushFailure = { reason: 'channel-unreachable', at: 2 }
  pwa.pushFallback = { active: true, reason: 'channel-unreachable' }
  pwa.vapid = 'AQIDBA'
  await pwa.subscribe()
  assert.equal(pwa.pushFailure, null, 'subscribe success clears pushFailure')
  assert.equal(pwa.pushFallback, null, 'subscribe success clears pushFallback')

  pwa.pushFallback = { active: false }
  doc.title = 'DSH'
  pwa.remindForeground('ignored')
  assert.equal(doc.title, 'DSH', 'no title cue when push is healthy')
})

test('KMN-39: /lan-gate/vapid-subject hot IPC enforces precedence, validation, and local-only walls', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, {})
  const port = await gw.ready
  try {
    const statusOf = async () => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    let status = await statusOf()
    assert.equal(status.vapidSubject, 'mailto:support@zen-remote.com')
    assert.equal(status.vapidSubjectStatus, 'configured')

    const withOrigin = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { origin: `http://127.0.0.1:${port}` },
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(withOrigin.status, 403)
    const plain = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ vapidSubject: 'mailto:oauth@example.test' }),
    })
    assert.equal(plain.status, 415)
    const via = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { 'x-zen-remote-via': 'gateway' },
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(via.status, 403)
    const remote = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: REMOTE_HEADERS,
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(remote.status, 403)
    const get = await request(port, { method: 'GET', path: '/lan-gate/vapid-subject' })
    assert.equal(get.status, 405)
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured', 'rejected calls never mutate the subject')

    const invalid = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:admin@localhost', source: 'oauth-auto' },
    })
    assert.equal(invalid.status, 200)
    assert.equal(JSON.parse(invalid.body).changed, false)
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')

    const oauth = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(oauth.status, 200)
    assert.equal(JSON.parse(oauth.body).vapidSubjectStatus, 'oauth-auto')
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'oauth-auto')
    assert.equal(status.vapidSubject, 'mailto:oauth@example.test')

    const hostedReload = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'route-1',
        fqdn: 'push.example.test',
        vapidSubject: 'mailto:hosted@example.test',
      },
    })
    assert.equal(hostedReload.status, 200)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'oauth-auto', 'OAuth auto-fill outranks the hosted fallback')
    assert.equal(status.vapidSubject, 'mailto:oauth@example.test')

    const cleared = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { clearOAuth: true },
    })
    assert.equal(cleared.status, 200)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback')
    assert.equal(status.vapidSubject, 'mailto:hosted@example.test')
  } finally {
    await stopAll(null, gw.child)
  }

  const configuredGw = startGateway(0, target.address().port, { LAN_GATE_VAPID_SUBJECT: 'mailto:owner@example.test' })
  const configuredPort = await configuredGw.ready
  try {
    const status = JSON.parse((await request(configuredPort, { path: '/lan-gate/status' })).body)
    assert.equal(status.vapidSubjectStatus, 'configured')
    assert.equal(status.vapidSubject, 'mailto:owner@example.test')
    const overwrite = await request(configuredPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(overwrite.status, 200)
    assert.equal(JSON.parse(overwrite.body).changed, false)
    const after = JSON.parse((await request(configuredPort, { path: '/lan-gate/status' })).body)
    assert.equal(after.vapidSubjectStatus, 'configured')
    assert.equal(after.vapidSubject, 'mailto:owner@example.test')
  } finally {
    await stopAll(null, configuredGw.child)
    await stopAll(target, null)
  }
})

test('KMN-39: explicit built-in default VAPID subject blocks OAuth, while non-explicit default allows hot override', async () => {
  const target = await startMockTarget(0)
  const explicitDefault = startGateway(0, target.address().port, {
    LAN_GATE_VAPID_SUBJECT: 'mailto:support@zen-remote.com',
    LAN_GATE_VAPID_SUBJECT_EXPLICIT: '1',
  })
  const defaultGw = startGateway(0, target.address().port, {})
  const explicitPort = await explicitDefault.ready
  const defaultPort = await defaultGw.ready
  try {
    const initial = JSON.parse((await request(explicitPort, { path: '/lan-gate/status' })).body)
    assert.equal(initial.vapidSubjectStatus, 'configured')
    assert.equal(initial.vapidSubject, 'mailto:support@zen-remote.com')
    const blocked = await request(explicitPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(blocked.status, 200)
    assert.equal(JSON.parse(blocked.body).changed, false)
    const afterBlocked = JSON.parse((await request(explicitPort, { path: '/lan-gate/status' })).body)
    assert.equal(afterBlocked.vapidSubjectStatus, 'configured')
    assert.equal(afterBlocked.vapidSubject, 'mailto:support@zen-remote.com')

    const builtIn = JSON.parse((await request(defaultPort, { path: '/lan-gate/status' })).body)
    assert.equal(builtIn.vapidSubjectStatus, 'configured')
    assert.equal(builtIn.vapidSubject, 'mailto:support@zen-remote.com')
    const oauth = await request(defaultPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(oauth.status, 200)
    assert.equal(JSON.parse(oauth.body).changed, true)
    assert.equal(JSON.parse(oauth.body).vapidSubjectStatus, 'oauth-auto')
    const cleared = await request(defaultPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { clearOAuth: true },
    })
    assert.equal(cleared.status, 200)
    const afterClear = JSON.parse((await request(defaultPort, { path: '/lan-gate/status' })).body)
    assert.equal(afterClear.vapidSubjectStatus, 'configured', 'clearing OAuth falls back to the built-in default')
    assert.equal(afterClear.vapidSubject, 'mailto:support@zen-remote.com')
  } finally {
    await stopAll(target, explicitDefault.child)
    await stopAll(null, defaultGw.child)
  }
})

test('KMN-39: the main-entry spread config keeps its VAPID source through the real child', async () => {
  const target = await startMockTarget(0)
  const builtInEnv = await lanGateChildEnvFromRow({})
  assert.equal(builtInEnv.LAN_GATE_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(builtInEnv.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '0')

  const explicitEnv = await lanGateChildEnvFromRow({ vapidSubject: 'mailto:support@zen-remote.com' })
  assert.equal(explicitEnv.LAN_GATE_VAPID_SUBJECT, 'mailto:support@zen-remote.com')
  assert.equal(explicitEnv.LAN_GATE_VAPID_SUBJECT_EXPLICIT, '1')

  const builtInGw = startGateway(0, target.address().port, {
    LAN_GATE_VAPID_SUBJECT: builtInEnv.LAN_GATE_VAPID_SUBJECT,
    LAN_GATE_VAPID_SUBJECT_EXPLICIT: builtInEnv.LAN_GATE_VAPID_SUBJECT_EXPLICIT,
  })
  const explicitGw = startGateway(0, target.address().port, {
    LAN_GATE_VAPID_SUBJECT: explicitEnv.LAN_GATE_VAPID_SUBJECT,
    LAN_GATE_VAPID_SUBJECT_EXPLICIT: explicitEnv.LAN_GATE_VAPID_SUBJECT_EXPLICIT,
  })
  try {
    const builtInPort = await builtInGw.ready
    const explicitPort = await explicitGw.ready
    const statusOf = async (port) => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)

    let builtIn = await statusOf(builtInPort)
    assert.equal(builtIn.vapidSubjectStatus, 'configured')
    assert.equal(builtIn.vapidSubject, 'mailto:support@zen-remote.com')
    const oauth = await request(builtInPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(JSON.parse(oauth.body).changed, true, 'the non-explicit default accepts an OAuth override')
    assert.equal(JSON.parse(oauth.body).vapidSubjectStatus, 'oauth-auto')
    const cleared = await request(builtInPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { clearOAuth: true },
    })
    assert.equal(JSON.parse(cleared.body).vapidSubjectStatus, 'configured')
    const hosted = await request(builtInPort, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'kmn39-main-entry',
        fqdn: 'push.example.test',
        vapidSubject: 'mailto:hosted@example.test',
      },
    })
    assert.equal(hosted.status, 200)
    builtIn = await statusOf(builtInPort)
    assert.equal(builtIn.vapidSubjectStatus, 'hosted-fallback', 'the non-explicit default accepts a hosted fallback')
    assert.equal(builtIn.vapidSubject, 'mailto:hosted@example.test')

    let explicit = await statusOf(explicitPort)
    assert.equal(explicit.vapidSubjectStatus, 'configured')
    assert.equal(explicit.vapidSubject, 'mailto:support@zen-remote.com')
    const blocked = await request(explicitPort, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(JSON.parse(blocked.body).changed, false, 'the explicit default blocks the OAuth override')
    assert.equal(JSON.parse(blocked.body).vapidSubjectStatus, 'configured')
    const hostedBlocked = await request(explicitPort, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'kmn39-explicit',
        fqdn: 'push.example.test',
        vapidSubject: 'mailto:hosted@example.test',
      },
    })
    assert.equal(hostedBlocked.status, 200)
    explicit = await statusOf(explicitPort)
    assert.equal(explicit.vapidSubjectStatus, 'configured', 'the explicit default blocks the hosted fallback too')
    assert.equal(explicit.vapidSubject, 'mailto:support@zen-remote.com')
  } finally {
    await stopAll(null, builtInGw.child)
    await stopAll(target, explicitGw.child)
  }
})

test('KMN-41/M16/M17: hosted iceServers stay out of pwaBoot and are served via authenticated /pwa/direct/ice', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { LAN_GATE_HOSTED_ENABLED: '1' })
  const port = await gw.ready
  try {
    const bootOf = async () => {
      const page = await request(port, { path: '/', headers: { accept: 'text/html' } })
      assert.equal(page.status, 200)
      const match = /window\.__DSH_PWA__=(\{[\s\S]*?\});window\.__DSH_PWA__\.vapidSubjectStatus="([a-z-]+)";/.exec(page.body)
      assert.ok(match, 'pwaBoot shape present')
      return { boot: vm.runInNewContext(`(${match[1]})`, {}), status: match[2], body: page.body }
    }
    let boot = await bootOf()
    assert.equal(boot.status, 'configured')
    assert.equal(boot.boot.hosted?.iceServers, undefined)
    assert.equal(boot.boot.hosted?.hasIceServers, undefined)

    const invalidEntries = [
      { urls: 'stun:[:::]:3478' },
      { urls: 'stun:host..com:3478' },
      { urls: 'stun:host:99999' },
      { urls: 'stun:host:0' },
      { urls: 'http://evil.example.test:3478', username: 'bad', credential: 'bad' },
      { urls: 'turn:relay.example.test:3478', username: 'missing-credential' },
    ]
    const caps = Array.from({ length: 20 }, (_, i) => ({ urls: `stun:cap${i}.example.test:3478` }))
    const reload = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'ice-route',
        fqdn: 'ice.example.test',
        statusUrl: 'https://ice.example.test/status',
        stunServers: ['stun:edge.example.test:19393'],
        iceServers: [
          { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
          { urls: ['stun:edge.example.test:19393', 'turn:relay.example.test:3478?transport=udp'], username: 'u2', credential: 'p2' },
          { urls: 'stun:stun.example.test:3478', username: 'leak-u', credential: 'leak-p' },
          ...invalidEntries,
          ...caps,
        ],
      },
    })
    assert.equal(reload.status, 200)
    boot = await bootOf()
    assert.equal(boot.boot.hosted.iceServers, undefined)
    assert.equal(boot.boot.hosted.hasIceServers, true)
    assert.deepEqual(boot.boot.hosted.stunServers, ['stun:edge.example.test:19393'])
    assert.ok(!boot.body.includes('iceServers'), 'pwaBoot must not embed ICE credentials or server lists')
    for (const secret of ['turns:relay.example.test', 'leak-u', 'leak-p', 'relay.example.test:3478']) {
      assert.ok(!boot.body.includes(secret), `pwaBoot HTML must not contain ${secret}`)
    }

    const iceRes = await request(port, { path: '/pwa/direct/ice' })
    assert.equal(iceRes.status, 200)
    assert.equal(iceRes.headers['cache-control'], 'no-store, private')
    const iceJson = JSON.parse(iceRes.body)
    assert.equal(iceJson.ok, true)
    assert.deepEqual(iceJson.stunServers, ['stun:edge.example.test:19393'])
    assert.equal(iceJson.iceServers.length, 16)
    assert.deepEqual(iceJson.iceServers.slice(0, 3), [
      { urls: 'turns:relay.example.test:5349?transport=tcp', username: 'u1', credential: 'p1' },
      { urls: ['stun:edge.example.test:19393', 'turn:relay.example.test:3478?transport=udp'], username: 'u2', credential: 'p2' },
      { urls: 'stun:stun.example.test:3478' },
    ])
    const serializedIce = JSON.stringify(iceJson.iceServers)
    for (const bad of ['http://', '[:::', 'host..com', 'missing-credential', 'leak-u', 'leak-p']) {
      assert.ok(!serializedIce.includes(bad), `sanitized ICE list must not contain ${bad}`)
    }
    assert.equal(iceJson.iceServers.some((entry) => entry.urls === 'stun:stun.example.test:3478' && ('username' in entry || 'credential' in entry)), false)

    const clearedIce = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'ice-route',
        fqdn: 'ice.example.test',
        stunServers: ['stun:edge.example.test:19393'],
        iceServers: [],
      },
    })
    assert.equal(clearedIce.status, 200)
    boot = await bootOf()
    assert.equal('hasIceServers' in boot.boot.hosted, false)
    assert.deepEqual(boot.boot.hosted.stunServers, ['stun:edge.example.test:19393'])
    const clearedIceRes = JSON.parse((await request(port, { path: '/pwa/direct/ice' })).body)
    assert.deepEqual(clearedIceRes.iceServers, [])
    assert.deepEqual(clearedIceRes.stunServers, ['stun:edge.example.test:19393'])

    const reset = await request(port, { method: 'POST', path: '/lan-gate/hosted/reload-cert', body: { clear: true } })
    assert.equal(reset.status, 200)
    boot = await bootOf()
    assert.equal('hasIceServers' in (boot.boot.hosted ?? {}), false)
    assert.equal('stunServers' in (boot.boot.hosted ?? {}), false)
    const resetIceRes = JSON.parse((await request(port, { path: '/pwa/direct/ice' })).body)
    assert.deepEqual(resetIceRes.iceServers, [])
    assert.deepEqual(resetIceRes.stunServers, [])
  } finally {
    await stopAll(target, gw.child)
  }
})

test('KMN-39: pwa/inject.js shows a missing-vapidSubject hint pointing at Zen Remote Push Settings', () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const makeNode = (tag) => ({
    tagName: String(tag || '').toUpperCase(),
    children: [],
    parentNode: null,
    style: {},
    innerHTML: '',
    textContent: '',
    id: '',
    attributes: {},
    listeners: {},
    setAttribute(k, v) { this.attributes[k] = String(v) },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
    appendChild(child) { child.parentNode = this; this.children.push(child); return child },
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      }
    },
    querySelector() { return { addEventListener() {}, remove() {} } },
  })
  const body = makeNode('body')
  const head = makeNode('head')
  const doc = {
    title: 'DSH',
    visibilityState: 'visible',
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head,
    body,
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    addEventListener: () => {},
    getElementById: (id) => body.children.find((c) => c.id === id) || null,
    querySelector: () => null,
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', href: 'https://d.example/' },
    matchMedia: () => ({ matches: false }),
    fetch: async () => new Response('{}', { status: 200 }),
    Response,
    URL,
    PushManager: function PushManager() {},
    Notification: { permission: 'denied' },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    navigator: {
      language: 'zh-CN',
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      onLine: true,
      serviceWorker: {
        addEventListener: () => {},
        register: async () => ({}),
        ready: Promise.resolve({}),
      },
    },
    document: doc,
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'zh', vapidSubjectStatus: 'missing' },
  }
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    console,
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  win.__DSH_PWA__.askPush(true)
  const card = body.children.find((c) => c.id === 'dsh-pwa-notif-hint')
  assert.ok(card, 'opening notification status while missing shows a card')
  assert.match(card.innerHTML, /推送联系人/)
  assert.match(card.innerHTML, /Zen Remote/)
  assert.match(card.innerHTML, /mailto:you@example\.com/)
  assert.match(card.innerHTML, /当前已自动回退使用内置默认联系人/)
  assert.match(card.innerHTML, /mailto:support@zen-remote\.com/)
  assert.equal(card.innerHTML.includes('Apple'), false, 'the hint describes the fallback instead of claiming Apple rejects everything')

  win.__DSH_PWA__.vapidSubjectStatus = 'configured'
  win.Notification.permission = 'default'
  win.__DSH_PWA__.askPush(true)
  const consent = body.children.find((c) => c.id === 'dsh-pwa-notif-hint')
  assert.ok(consent, 'normal notification opt-in card renders')
  assert.match(consent.innerHTML, /任务完成提醒/)
  assert.equal(consent.innerHTML.includes('🔔'), false, 'card title dropped the bell emoji in favor of SVG')
  assert.match(consent.innerHTML, /class="dsh-pwa-notif-badge"/)
  assert.match(consent.innerHTML, /<svg[^>]*viewBox="0 0 24 24"/)
  assert.match(consent.innerHTML, /dsh-pwa-notif-primary/)
  assert.match(consent.innerHTML, /dsh-pwa-notif-secondary/)
  assert.ok(head.children.some((c) => c.id === 'dsh-pwa-notif-style'), 'adaptive style element injected')
})

test('KMN-25: /lan-gate/vapid-subject enforces the shared strict VAPID subject contract vectors', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, {})
  const port = await gw.ready
  try {
    const statusOf = async () => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    const rejects = [
      '',
      '   ',
      'mailto:',
      'mailto:admin@localhost',
      'mailto:service.example',
      'mailto:j.doe@intranet',
      'mailto:user@example.local',
      'mailto:user@host.invalid',
      'mailto:user@host.example',
      'mailto:a@b',
      'mailto:a@@b.com',
      'mailto:.a@b.com',
      'mailto:a..b@c.com',
      'mailto:user@example.com ',
      'mailto:user@example.com\n',
      'https://test.invalid:badport',
      'https://127.0.0.1',
      'https://[::1]',
      'https://localhost',
      'https://foo.local',
      'https://user:pass@example.com',
      'http://example.com',
    ]
    for (const subject of rejects) {
      const res = await request(port, {
        method: 'POST',
        path: '/lan-gate/vapid-subject',
        body: { vapidSubject: subject, source: 'oauth-auto' },
      })
      assert.equal(res.status, 200, `reject status for ${JSON.stringify(subject)}`)
      assert.equal(JSON.parse(res.body).changed, false, `reject vector ${JSON.stringify(subject)}`)
    }
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')

    const accepts = [
      'mailto:localhost-alert@example.com',
      'mailto:user@example.com',
      'mailto:a@b.c',
      'mailto:foo@bar.baz',
      'mailto:admin@example.net',
      'mailto:support@zen-remote.com',
      'https://example.com/push',
      'https://example.test',
      'https://example.com',
    ]
    for (const subject of accepts) {
      const res = await request(port, {
        method: 'POST',
        path: '/lan-gate/vapid-subject',
        body: { vapidSubject: subject, source: 'oauth-auto' },
      })
      assert.equal(res.status, 200, `accept status for ${subject}`)
      assert.equal(JSON.parse(res.body).changed, true, `accept vector ${subject}`)
      const status = await statusOf()
      assert.equal(status.vapidSubjectStatus, 'oauth-auto')
      assert.equal(status.vapidSubject, subject)
    }
  } finally {
    await stopAll(target, gw.child)
  }
})

test('KMN-25: setVapidDetails failure keeps the previous VAPID slots and status atomically', async () => {
  const preloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-vapid-preload-'))
  const preloadPath = path.join(preloadDir, 'preload.cjs')
  fs.writeFileSync(preloadPath, [
    "const Module = require('node:module')",
    'const origLoad = Module._load',
    'let placeholderCalls = 0',
    'Module._load = function (request, parent, isMain) {',
    '  const mod = origLoad.apply(this, arguments)',
    "  if (request === 'web-push' && mod && typeof mod.setVapidDetails === 'function' && !mod.__zrWrapped) {",
    '    const origSet = mod.setVapidDetails.bind(mod)',
    '    mod.setVapidDetails = function (subject, pub, priv) {',
    "      if (typeof subject === 'string' && subject.includes('boom-')) throw new Error('forced boom failure')",
    "      if (subject === 'mailto:support@zen-remote.com') {",
    '        placeholderCalls += 1',
    "        if (placeholderCalls > 1) throw new Error('forced placeholder failure')",
    '      }',
    '      return origSet(subject, pub, priv)',
    '    }',
    '    mod.__zrWrapped = true',
    '  }',
    '  return mod',
    '}',
  ].join('\n'))
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { NODE_OPTIONS: '--require="' + preloadPath.replace(/\\/g, '/') + '"' })
  const port = await gw.ready
  try {
    const statusOf = async () => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')
    const ok = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:ok@example.test', source: 'oauth-auto' },
    })
    assert.equal(ok.status, 200)
    assert.equal((await statusOf()).vapidSubject, 'mailto:ok@example.test')

    const boom = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:boom-user@example.test', source: 'oauth-auto' },
    })
    assert.equal(boom.status, 500)
    assert.equal(JSON.parse(boom.body).ok, false)
    let status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'oauth-auto')
    assert.equal(status.vapidSubject, 'mailto:ok@example.test', 'failed apply keeps the previous subject')

    const clearFail = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { clearOAuth: true },
    })
    assert.equal(clearFail.status, 500)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'oauth-auto')
    assert.equal(status.vapidSubject, 'mailto:ok@example.test', 'failed clear keeps the previous subject')

    const recovered = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:recovered@example.test', source: 'oauth-auto' },
    })
    assert.equal(recovered.status, 200)
    assert.equal((await statusOf()).vapidSubject, 'mailto:recovered@example.test')
  } finally {
    await stopAll(target, gw.child)
    fs.rmSync(preloadDir, { recursive: true, force: true })
  }
})

test('KMN-23: /lan-gate/vapid-subject validates X-Lan-Gate-Relay-Secret when RELAY_SECRET is set', async () => {
  const target = await startMockTarget(0)
  const secret = 's'.repeat(64)
  const gw = startGateway(0, target.address().port, { LAN_GATE_RELAY_SECRET: secret })
  const port = await gw.ready
  try {
    const payload = { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' }
    const missing = await request(port, { method: 'POST', path: '/lan-gate/vapid-subject', body: payload })
    assert.equal(missing.status, 403)
    const wrong = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { 'x-lan-gate-relay-secret': 'x'.repeat(64) },
      body: payload,
    })
    assert.equal(wrong.status, 403)
    const short = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { 'x-lan-gate-relay-secret': 'short' },
      body: payload,
    })
    assert.equal(short.status, 403)
    const ok = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      headers: { 'x-lan-gate-relay-secret': secret },
      body: payload,
    })
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(ok.body).vapidSubjectStatus, 'oauth-auto')
  } finally {
    await stopAll(target, gw.child)
  }
})

test('KMN-26: reload-cert clears stale hosted VAPID fallback on missing subject, route change, and clear', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, {})
  const port = await gw.ready
  try {
    const statusOf = async () => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    const reload = (body) => request(port, { method: 'POST', path: '/lan-gate/hosted/reload-cert', body })
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')

    await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: 'mailto:hosted-one@example.test' })
    let status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback')
    assert.equal(status.vapidSubject, 'mailto:hosted-one@example.test')

    await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test' })
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'configured')
    assert.equal(status.vapidSubject, 'mailto:support@zen-remote.com')

    await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: 'mailto:hosted-two@example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'hosted-fallback')
    await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: '' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')

    await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: 'mailto:hosted-three@example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'hosted-fallback')
    await reload({ mode: 'gateway-tls', routeId: 'r2', fqdn: 'b.example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'configured')

    await reload({ mode: 'gateway-tls', routeId: 'r2', fqdn: 'b.example.test', vapidSubject: 'mailto:hosted-four@example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'hosted-fallback')
    await reload({ clear: true })
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'configured')
    assert.equal(status.vapidSubject, 'mailto:support@zen-remote.com')

    const oauth = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:oauth@example.test', source: 'oauth-auto' },
    })
    assert.equal(oauth.status, 200)
    await reload({ mode: 'gateway-tls', routeId: 'r3', fqdn: 'c.example.test', vapidSubject: 'mailto:hosted-five@example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'oauth-auto')
    await reload({ mode: 'gateway-tls', routeId: 'r3', fqdn: 'c.example.test' })
    assert.equal((await statusOf()).vapidSubjectStatus, 'oauth-auto')
    const cleared = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { clearOAuth: true },
    })
    assert.equal(cleared.status, 200)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'configured', 'clearing OAuth must not resurrect a cleared hosted fallback')
    assert.equal(status.vapidSubject, 'mailto:support@zen-remote.com')
  } finally {
    await stopAll(target, gw.child)
  }
})

test('KMN-25: invalid configured LAN_GATE_VAPID_SUBJECT does not crash gateway startup', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { LAN_GATE_VAPID_SUBJECT: 'https://test.invalid:badport' })
  const port = await gw.ready
  try {
    const status = JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    assert.equal(status.vapidSubjectStatus, 'missing')
    assert.equal(status.vapidSubject, 'mailto:support@zen-remote.com', 'missing status uses the safe default for web-push')
    assert.match(
      gw.logs(),
      /using the built-in default "mailto:support@zen-remote\.com" so iOS push keeps working/,
      'the startup warning describes the automatic fallback',
    )
    assert.equal(gw.logs().includes('Apple will reject'), false, 'the warning must not claim iOS push is broken while the fallback is active')
  } finally {
    await stopAll(target, gw.child)
  }
})

test('gateway: ETag covers unquoted attributes and preloads; unknown shells drop upstream validators', async () => {
  const graph = {
    rev: 'm01-unquoted',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-Abc12345.js'
  let mode = 'valid'
  sharedHandler = (_req, res) => {
    if (mode === 'unknown') {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        etag: 'W/"upstream-fake"',
        'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT'
      })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<link rel=preload as=script href=' + preload + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-unquoted-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'unquoted entry/preload shell gets a launch ETag')
  preload = '/assets/lazy-Xyz98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'a changed unquoted preload invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  mode = 'unknown'
  const unknown = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unknown.status, 200)
  assert.strictEqual(unknown.headers.etag, undefined, 'unknown shell never forwards upstream ETag')
  assert.strictEqual(unknown.headers['last-modified'], undefined, 'unknown shell never forwards upstream Last-Modified')
})

test('gateway: unquoted preload rev invalidates ETag and strict body suffix rejects > attribute bypass', async () => {
  const graph = {
    rev: 'm01-rev',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let rev = '11112222'
  let tail = '</body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<link rel=preload as=script href=/plugins/??pkg-a/client.js&rev=' + rev + '>' +
      '<link rel=stylesheet href=/assets/style-Abc12345.css?rev=' + rev + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div>' + tail)
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-rev-suffix-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'unquoted preload rev shell gets a launch ETag')
  rev = '33334444'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing only an unquoted preload rev invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)

  tail = '</body><img alt="A > B" onerror="x"></html>'
  const evil = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(evil.status, 200, 'malformed suffix is never eligible for 304')
  assert.strictEqual(evil.headers.etag, undefined, 'malformed suffix never carries an ETag')

  tail = '</body>  \n</html>'
  const safe = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(safe.status, 200)
  assert.match(safe.headers.etag, /^W\/"/, 'whitespace and </html> after </body> stay eligible')
})

test('gateway: ETag tracks quoted > in media attributes before unquoted stylesheet and preload hrefs', async () => {
  const graph = {
    rev: 'm01-media-etag',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let css = '/assets/app-1234abcd.css'
  let preload = '/assets/lazy-Abc12345.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<link rel=stylesheet media="(width > 600px)" href=' + css + '>' +
      '<link rel=preload as=script media=\'(width > 600px)\' href=' + preload + '>' +
      '<script type=module data-note="a > b" src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-media-etag-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'quoted > media shell gets a launch ETag')
  css = '/assets/app-9876abcd.css'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing CSS rev after a quoted > media attr invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  preload = '/assets/lazy-Zyx98765.js'
  const third = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(third.status, 200, 'changing preload URL after a single-quoted > media attr invalidates the ETag')
  assert.notStrictEqual(third.headers.etag, second.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': third.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged quoted > media shell still answers 304')
})

test('gateway: a commented-out first preload never becomes the pwaBoot injection point', async () => {
  const graph = {
    rev: 'm01-comment-preload',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<!-- <link rel=preload as=script href=/assets/lazy-Abc12345.js> -->' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-comment-preload-phone')
  const page = await request(SHARED_PORT, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'accept-language': 'zh-CN' }
  })
  assert.strictEqual(page.status, 200)
  const comment = '<!-- <link rel=preload as=script href=/assets/lazy-Abc12345.js> -->'
  const commentStart = page.body.indexOf(comment)
  assert.ok(commentStart >= 0, 'commented-out preload stays in the document')
  const commentEnd = commentStart + comment.length
  const bootAt = page.body.indexOf('window.__DSH_PWA__')
  assert.ok(bootAt > commentEnd, 'pwaBoot is injected after the comment, never inside it')
  const scriptMatch = page.body.match(/<script>(window\.__DSH_PWA__=[\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'pwaBoot script tag is intact outside the comment')
  const doc = {
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head: { appendChild() {} },
    body: {},
    createElement: () => ({}),
    addEventListener() {}
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', reload() {}, replace() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    Notification: { permission: 'default' },
    navigator: { language: 'zh-CN', userAgent: '' },
    addEventListener() {},
    dispatchEvent: () => true
  }
  const sandbox = {
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    URL,
    Response,
    console
  }
  vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'pwa-boot.js' })
  assert.strictEqual(win.__DSH_PWA__.lang, 'zh')
  assert.strictEqual(typeof win.__DSH_PWA__.vapidSubjectStatus, 'string')
})

test('gateway: a commented-out </head> never captures pwaBoot or hides the real head close', async () => {
  const graph = {
    rev: 'm01-comment-head',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<!-- </head> -->' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<link rel=preload as=script href=/assets/lazy-Abc12345.js>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-comment-head-phone')
  const page = await request(SHARED_PORT, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'accept-language': 'zh-CN' }
  })
  assert.strictEqual(page.status, 200)
  assert.ok(page.body.includes('<!-- </head> -->'), 'the commented closing head tag stays intact')
  const commentEnd = page.body.indexOf('<!-- </head> -->') + '<!-- </head> -->'.length
  const bootAt = page.body.indexOf('window.__DSH_PWA__')
  assert.ok(bootAt > commentEnd, 'pwaBoot is injected after the commented closing head tag')
  assert.ok(bootAt < page.body.lastIndexOf('</head>'), 'pwaBoot sits inside the real <head>')
  const active = page.body.replace(/<!--[\s\S]*?-->/g, '')
  const scriptMatch = active.match(/<script>(window\.__DSH_PWA__=[\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'pwaBoot script tag is active markup outside HTML comments')
  assert.ok(active.indexOf('window.__DSH_PWA__') < active.indexOf('lazy-Abc12345'), 'active pwaBoot precedes the first real preload')
  const doc = {
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head: { appendChild() {} },
    body: {},
    createElement: () => ({}),
    addEventListener() {}
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', reload() {}, replace() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    Notification: { permission: 'default' },
    navigator: { language: 'zh-CN', userAgent: '' },
    addEventListener() {},
    dispatchEvent: () => true
  }
  const sandbox = {
    window: win,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    URL,
    Response,
    console
  }
  vm.runInNewContext(scriptMatch[1], sandbox, { filename: 'pwa-boot.js' })
  assert.strictEqual(win.__DSH_PWA__.lang, 'zh')
  assert.strictEqual(typeof win.__DSH_PWA__.vapidSubjectStatus, 'string')
})

test('gateway: SVG title markup never hides a following preload from the launch ETag', async () => {
  const graph = {
    rev: 'm01-svg-title',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-Abc12345.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '<svg xmlns="http://www.w3.org/2000/svg"><title/></svg>' +
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Icon</svg>' +
      '<link rel=preload as=script href=' + preload + '>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-svg-title-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'SVG title shell keeps its launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload after SVG title markup invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged SVG title shell still answers 304')
})

test('gateway: style text containing < does not hide a following preload from ETag', async () => {
  const graph = {
    rev: 'm01-style-preload',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-1234abcd.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<style>.a::before{content:"<Go back"}</style>' +
      '<link rel=preload as=script media="(width > 600px)" href=' + preload + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-style-preload-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'style+preload shell gets a launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload href after style text invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged style+preload shell still answers 304')
})

test('gateway: unquoted attribute value ending in slash never turns <style> into a self-closing tag', async () => {
  const graph = {
    rev: 'm01-style-data-base',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-1234abcd.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<style data-base=/>.a::before{content:"<Go back"}</style>' +
      '<link rel=preload as=script media="(width > 600px)" href=' + preload + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-style-data-base-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'style with unquoted slash attribute keeps its launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload after <style data-base=/> invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged <style data-base=/> shell still answers 304')
})

test('gateway: unquoted slash attribute keeps <svg data-x=/> open so <title> does not swallow the preload', async () => {
  const graph = {
    rev: 'm01-svg-data-x',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-Abc12345.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<svg data-x=/><title>Icon' +
      '<link rel=preload as=script media="(width > 600px)" href=' + preload + '>' +
      '</title></svg>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-svg-data-x-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'svg with unquoted slash attribute keeps its launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload inside SVG <title> invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
})

test('gateway: <svg/> self-closes so a following HTML <title> stays raw text and ignores link text', async () => {
  const graph = {
    rev: 'm01-svg-self-close',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let titleLink = '/assets/title-Abc12345.js'
  let preload = '/assets/lazy-1234abcd.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<svg/><title>Icon<link rel=preload as=script media="(width > 600px)" href=' + titleLink + '></title>' +
      '<link rel=preload as=script media="(width > 600px)" href=' + preload + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-svg-self-close-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.match(first.headers.etag, /^W\/"/, 'self-closing SVG shell keeps its launch ETag')
  titleLink = '/assets/title-Zyx98765.js'
  const titleChanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(titleChanged.status, 304, 'link text inside HTML <title> never enters the launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload after HTML <title> invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
})

test('gateway: empty unquoted attribute before a quoted > media link terminates and signs the preload', { timeout: 10000 }, async () => {
  const graph = {
    rev: 'm01-media-empty-value',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/lazy-Abc12345.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<link data-x= media="(width > 600px)">' +
      '<link rel=preload as=script media="(width > 600px)" href=' + preload + '>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-media-empty-value-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.ok(first.body.includes(preload), 'the preload after the empty attribute tag is preserved')
  assert.match(first.headers.etag, /^W\/"/, 'empty attribute before quoted > media keeps a launch ETag')
  preload = '/assets/lazy-Zyx98765.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the preload after <link data-x= media="..."> invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged shell answers 304 promptly')
})

test('gateway: NBSP in an unquoted SVG attribute keeps SVG <title> modulepreload in the launch ETag', async () => {
  const graph = {
    rev: 'm01-svg-nbsp',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let preload = '/assets/a.js'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<svg data-x=foo\u00a0/><title><link rel="modulepreload" href="' + preload + '"></title></svg>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div></body></html>')
  }
  const paired = await pairDevice(SHARED_PORT, 'm01-svg-nbsp-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const first = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(first.status, 200)
  assert.ok(first.body.includes('href="' + preload + '"'), 'modulepreload inside SVG <title> stays in the response')
  assert.match(first.headers.etag, /^W\/"/, 'NBSP SVG shell keeps a launch ETag')
  preload = '/assets/b.js'
  const second = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': first.headers.etag } })
  assert.strictEqual(second.status, 200, 'changing the SVG <title> modulepreload after a NBSP value invalidates the ETag')
  assert.notStrictEqual(second.headers.etag, first.headers.etag)
  const unchanged = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': second.headers.etag } })
  assert.strictEqual(unchanged.status, 304, 'unchanged NBSP SVG shell answers 304')
})

test('gateway: HTML5 self-closing attribute boundaries decide whether an SVG <title> preload signs the launch ETag', async () => {
  const cases = [
    { name: '<svg / id="a"/>', tag: '<svg / id="a"/>', selfClosing: true },
    { name: '<svg data-x="1" / >', tag: '<svg data-x="1" / >', selfClosing: false },
    { name: '<svg data-x=foo/>', tag: '<svg data-x=foo/>', selfClosing: false },
    { name: '<svg data-x=foo />', tag: '<svg data-x=foo />', selfClosing: true }
  ]
  const paired = await pairDevice(SHARED_PORT, 'm01-self-closing-boundaries-phone')
  const baseHeaders = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  for (let idx = 0; idx < cases.length; idx++) {
    const c = cases[idx]
    const graph = {
      rev: 'm01-selfclose-' + idx,
      entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
      batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
    }
    let inner = '/assets/inner-Abc12345.js'
    let real = '/assets/lazy-1234abcd.js'
    sharedHandler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      const title = '<title>Icon<link rel=preload as=script media="(width > 600px)" href=' + inner + '>' +
        (c.selfClosing ? '</title>' : '</title></svg>')
      res.end('<!doctype html><html><head><base href="/">' +
        '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
        c.tag + title +
        '<link rel=preload as=script media="(width > 600px)" href=' + real + '>' +
        '<script type=module src=/assets/index-HashOne1.js></script>' +
        '</head><body><div id="root"></div></body></html>')
    }
    const first = await request(SHARED_PORT, { path: '/', headers: baseHeaders })
    assert.strictEqual(first.status, 200, c.name)
    assert.match(first.headers.etag, /^W\//, c.name + ' gets a launch ETag')
    inner = '/assets/inner-Zyx98765.js'
    const changed = await request(SHARED_PORT, { path: '/', headers: { ...baseHeaders, 'if-none-match': first.headers.etag } })
    if (c.selfClosing) {
      assert.strictEqual(changed.status, 304, c.name + ' closes <svg> so link text inside HTML <title> never signs the ETag')
    } else {
      assert.strictEqual(changed.status, 200, c.name + ' keeps <svg> open so the SVG <title> preload signs the ETag')
      assert.notStrictEqual(changed.headers.etag, first.headers.etag, c.name + ' changes the ETag when the SVG <title> preload changes')
    }
    real = '/assets/lazy-Zyx98765.js'
    const realChanged = await request(SHARED_PORT, { path: '/', headers: { ...baseHeaders, 'if-none-match': changed.headers.etag } })
    assert.strictEqual(realChanged.status, 200, c.name + ' still signs the following preload')
    assert.notStrictEqual(realChanged.headers.etag, changed.headers.etag, c.name + ' changes the ETag when the following preload changes')
  }
})

test('gateway: duplicate </body> smuggling an event handler is denied ETag and 304', async () => {
  const graph = {
    rev: 'm02-dup-body',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let tail = '</body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      etag: 'W/"upstream-dup"',
      'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT'
    })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="dsh-zen-boot"></div><div id="root"></div>' + tail)
  }
  const paired = await pairDevice(SHARED_PORT, 'm02-dup-body-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const normal = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(normal.status, 200)
  assert.match(normal.headers.etag, /^W\//, 'normal shell gets a launch ETag')
  tail = '</body><img src=x onerror="EVIL_BODY_HANDLER()"></body></html>'
  const evil = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': normal.headers.etag } })
  assert.strictEqual(evil.status, 200, 'duplicate </body> shell is never answered 304')
  assert.strictEqual(evil.headers.etag, undefined, 'duplicate </body> shell carries no ETag')
  assert.strictEqual(evil.headers['last-modified'], undefined, 'duplicate </body> shell drops upstream Last-Modified')
})

test('gateway: HTML5 abruptly closed comment after </body> is denied ETag', async () => {
  const graph = {
    rev: 'm02-abrupt-comment',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let tail = '</body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      etag: 'W/"upstream-abrupt-comment"',
      'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT'
    })
    res.end('<!doctype html><html><head><base href="/">' +
      '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>' +
      '<script type=module src=/assets/index-HashOne1.js></script>' +
      '</head><body><div id="root"></div>' + tail)
  }
  const paired = await pairDevice(SHARED_PORT, 'm02-abrupt-comment-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
  const normal = await request(SHARED_PORT, { path: '/', headers })
  assert.strictEqual(normal.status, 200)
  assert.match(normal.headers.etag, /^W\//, 'normal shell gets a launch ETag')
  tail = '</body><!--><span>tail text</span><!-- --></html>'
  const evil = await request(SHARED_PORT, { path: '/', headers: { ...headers, 'if-none-match': normal.headers.etag } })
  assert.strictEqual(evil.status, 200, 'abruptly closed comment tail is never answered 304')
  assert.strictEqual(evil.headers.etag, undefined, 'abruptly closed comment tail carries no ETag')
  assert.strictEqual(evil.headers['last-modified'], undefined, 'abruptly closed comment tail drops upstream Last-Modified')
})

test('gateway: malformed SPA boot graph clears the manifest and want-parts never falls back to the proxy', async () => {
  const graph = {
    rev: 'm06-clear',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111', entries: ['pkg-a'] }]
  }
  let page = '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script></head><body><div id="root"></div></body></html>'
  let comboProxyCalls = 0
  sharedHandler = (req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(page)
      return
    }
    comboProxyCalls += 1
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end('/*proxy*/')
  }
  const paired = await pairDevice(SHARED_PORT, 'm06-clear-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  page = '<!doctype html><html><head></head><body><div id="root"></div></body></html>'
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  const delta = await request(SHARED_PORT, {
    method: 'POST', path: '/lan-gate/plugin-delta', headers,
    body: [{ id: 'pkg-a', rev: 'aaaa1111' }]
  })
  assert.strictEqual(delta.status, 409, 'missing new boot manifest must not keep the old allowlist')
  assert.match(delta.body, /manifest-unavailable/)
  const combo = await request(SHARED_PORT, {
    path: '/plugins/??pkg-a/client.js&rev=aaaa1111',
    headers: { ...headers, 'x-dsh-want-parts': '1' }
  })
  assert.strictEqual(combo.status, 409, 'want-parts with no authoritative manifest is rejected')
  assert.match(combo.body, /manifest-mismatch/)
  assert.strictEqual(comboProxyCalls, 0, 'want-parts mismatch never falls back to the standard proxy')
})

test('gateway: keep-alive device requests do not leak socket close listeners', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port)
  const port = await gw.ready
  try {
    const paired = await pairDevice(port, 'm04-keepalive-phone')
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 })
    const once = () => new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port, path: '/', method: 'GET', agent,
        headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html' }
      }, (res) => {
        res.resume()
        res.on('end', () => resolve(res.statusCode))
      })
      req.on('error', reject)
      req.end()
    })
    for (let i = 0; i < 25; i += 1) {
      assert.strictEqual(await once(), 200)
    }
    agent.destroy()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.doesNotMatch(gw.logs(), /MaxListenersExceededWarning|possible EventEmitter memory leak/i, 'socket close listener must be removed on unregister')
  } finally {
    await stopAll(target, gw.child)
  }
})

test('KMN-26: reload-cert VAPID clear/update failure returns 500 and rolls back hosted state', async () => {
  const preloadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-vapid-reload-preload-'))
  const preloadPath = path.join(preloadDir, 'preload.cjs')
  fs.writeFileSync(preloadPath, [
    "const Module = require('node:module')",
    'const origLoad = Module._load',
    'let placeholderCalls = 0',
    'Module._load = function (request, parent, isMain) {',
    '  const mod = origLoad.apply(this, arguments)',
    "  if (request === 'web-push' && mod && typeof mod.setVapidDetails === 'function' && !mod.__zrWrapped) {",
    '    const origSet = mod.setVapidDetails.bind(mod)',
    '    mod.setVapidDetails = function (subject, pub, priv) {',
    "      if (typeof subject === 'string' && subject.includes('boom-')) throw new Error('forced boom failure')",
    "      if (subject === 'mailto:support@zen-remote.com') {",
    '        placeholderCalls += 1',
    "        if (placeholderCalls > 1) throw new Error('forced placeholder failure')",
    '      }',
    '      return origSet(subject, pub, priv)',
    '    }',
    '    mod.__zrWrapped = true',
    '  }',
    '  return mod',
    '}',
  ].join('\n'))
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { NODE_OPTIONS: '--require="' + preloadPath.replace(/\\/g, '/') + '"' })
  const port = await gw.ready
  try {
    const statusOf = async () => JSON.parse((await request(port, { path: '/lan-gate/status' })).body)
    const reload = (body) => request(port, { method: 'POST', path: '/lan-gate/hosted/reload-cert', body })
    const applied = await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: 'mailto:ok-hosted@example.test' })
    assert.equal(applied.status, 200)
    let status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback')
    assert.equal(status.vapidSubject, 'mailto:ok-hosted@example.test')

    const boom = await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test', vapidSubject: 'mailto:boom-hosted@example.test' })
    assert.equal(boom.status, 500)
    assert.equal(JSON.parse(boom.body).ok, false)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback')
    assert.equal(status.vapidSubject, 'mailto:ok-hosted@example.test', 'failed hosted update keeps the previous subject')

    const clearFail = await reload({ clear: true })
    assert.equal(clearFail.status, 500)
    assert.equal(JSON.parse(clearFail.body).ok, false)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback', 'failed clear keeps the hosted fallback')
    assert.equal(status.vapidSubject, 'mailto:ok-hosted@example.test')
    assert.equal(status.hosted.routeId, 'r1', 'failed clear must not mutate hosted route state')
    assert.equal(status.hosted.fqdn, 'a.example.test')

    const emptyFail = await reload({ mode: 'gateway-tls', routeId: 'r1', fqdn: 'a.example.test' })
    assert.equal(emptyFail.status, 500)
    status = await statusOf()
    assert.equal(status.vapidSubjectStatus, 'hosted-fallback')
    assert.equal(status.vapidSubject, 'mailto:ok-hosted@example.test')
  } finally {
    await stopAll(target, gw.child)
    fs.rmSync(preloadDir, { recursive: true, force: true })
  }
})

test('gateway: streaming plugin budget aborts early and oversized parts answer 413 for GET and POST', async () => {
  const entries = Array.from({ length: 8 }, (_, i) => ({
    id: 'stream-' + i,
    rev: String(i + 1).repeat(8),
    url: 'plugins/??stream-' + i + '/client.js&rev=' + String(i + 1).repeat(8)
  }))
  const manifest = {
    rev: 'm05-stream',
    entries,
    batches: [{
      phase: 'application',
      url: 'plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=c0c0d0d0',
      rev: 'c0c0d0d0',
      entries: entries.map((e) => e.id)
    }]
  }
  const hugeManifest = {
    rev: 'm05-huge',
    entries: [{ id: 'huge-a', rev: 'deadbeef', url: 'plugins/??huge-a/client.js&rev=deadbeef' }],
    batches: [{ phase: 'application', url: 'plugins/??huge-a/client.js&rev=deadbeef', rev: 'deadbeef', entries: ['huge-a'] }]
  }
  const pageFor = (graph) => '<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script></head><body><div id="root"></div></body></html>'
  let currentPage = pageFor(manifest)
  let bytesWritten = 0
  let abortedStreams = 0
  let hugeAbortedStreams = 0
  let comboProxyCalls = 0
  const writeBackpressuredPart = (res, { totalBytes, chunkBytes, fill, pacingMs, onAbort }) => {
    const chunk = Buffer.alloc(chunkBytes, fill)
    let sent = 0
    let ended = false
    let closed = false
    let timer = null
    const stopTimer = () => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
    }
    res.on('close', () => {
      closed = true
      stopTimer()
      if (!ended && !res.writableEnded) onAbort()
    })
    const pump = () => {
      while (!closed && !res.destroyed && !ended) {
        if (sent >= totalBytes) {
          ended = true
          res.end()
          return
        }
        sent += chunk.length
        bytesWritten += chunk.length
        if (!res.write(chunk)) {
          res.once('drain', () => {
            if (closed || res.destroyed) return
            if (pacingMs > 0) {
              timer = setTimeout(() => {
                timer = null
                pump()
              }, pacingMs)
            } else {
              pump()
            }
          })
          return
        }
        if (pacingMs > 0) {
          timer = setTimeout(() => {
            timer = null
            pump()
          }, pacingMs)
          return
        }
      }
    }
    pump()
  }
  const upstream = http.createServer((req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(currentPage)
      return
    }
    if (/^\/plugins\/\?\?stream-\d+\/client\.js&rev=[0-9]+$/.test(u)) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      // 8 parts x 6 MiB exceeds only the 24 MiB aggregate cap; each part stays under the 8 MiB single-part cap.
      writeBackpressuredPart(res, {
        totalBytes: 6 * 1024 * 1024,
        chunkBytes: 64 * 1024,
        fill: 120,
        pacingMs: 1,
        onAbort: () => { abortedStreams += 1 },
      })
      return
    }
    if (u === '/plugins/??huge-a/client.js&rev=deadbeef') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      // One 16 MiB part exceeds only the 8 MiB single-part cap; it stays under the 24 MiB aggregate cap.
      writeBackpressuredPart(res, {
        totalBytes: 16 * 1024 * 1024,
        chunkBytes: 64 * 1024,
        fill: 121,
        pacingMs: 1,
        onAbort: () => { hugeAbortedStreams += 1 },
      })
      return
    }
    comboProxyCalls += 1
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
    res.end('/*proxy*/')
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, upstream.address().port)
  const port = await gw.ready
  try {
    const paired = await pairDevice(port, 'm05-stream-phone')
    const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
    await request(port, { path: '/', headers: { ...headers, accept: 'text/html' } })
    const comboUrl = '/plugins/??' + entries.map((e) => e.id + '/client.js').join(',') + '&rev=c0c0d0d0'
    const getRes = await request(port, { path: comboUrl, headers: { ...headers, 'x-dsh-want-parts': '1' } })
    assert.strictEqual(getRes.status, 413, 'GET aggregate overflow answers 413 instead of falling back')
    assert.strictEqual(comboProxyCalls, 0, 'GET overflow never falls back to a whole-batch proxy fetch')
    const waitAbort = async (check) => {
      for (let i = 0; i < 120 && !check(); i++) await new Promise((r) => setTimeout(r, 25))
    }
    await waitAbort(() => abortedStreams > 0)
    assert.ok(abortedStreams > 0, 'streaming budget aborts at least one concurrent download early (wrote ' + bytesWritten + ' bytes)')
    const postRes = await request(port, {
      method: 'POST',
      path: '/lan-gate/plugin-delta',
      headers,
      body: entries.map((e) => ({ id: e.id, rev: e.rev }))
    })
    assert.strictEqual(postRes.status, 413, 'POST aggregate overflow answers 413 instead of 502')

    currentPage = pageFor(hugeManifest)
    await request(port, { path: '/', headers: { ...headers, accept: 'text/html' } })
    const hugeUrl = '/plugins/??huge-a/client.js&rev=deadbeef'
    const hugeGet = await request(port, { path: hugeUrl, headers: { ...headers, 'x-dsh-want-parts': '1' } })
    assert.strictEqual(hugeGet.status, 413, 'single part over 8 MiB answers 413 on GET')
    assert.strictEqual(comboProxyCalls, 0, 'single oversized part never falls back to a whole-batch proxy fetch')
    await waitAbort(() => hugeAbortedStreams > 0)
    assert.ok(hugeAbortedStreams > 0, 'single part over 8 MiB aborts the upstream stream early')
    const hugePost = await request(port, {
      method: 'POST',
      path: '/lan-gate/plugin-delta',
      headers,
      body: [{ id: 'huge-a', rev: 'deadbeef' }]
    })
    assert.strictEqual(hugePost.status, 413, 'single part over 8 MiB answers 413 on POST')
  } finally {
    try { upstream.closeAllConnections?.() } catch (e) {}
    await stopAll({ close: (cb) => upstream.close(cb) }, gw.child)
  }
})
test('gateway: hashed JS/CSS requires strict MIME (parameter spoof rejected) before immutable caching', async () => {
  const types = {
    '/assets/index-ParamSp1.js': 'application/json; x=text/javascript',
    '/assets/index-ParamSp2.css': 'text/plain; x=text/css',
    '/assets/index-Good1234.js': 'text/javascript; charset=utf-8',
    '/assets/index-Good5678.css': 'text/css; charset=utf-8'
  }
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    res.writeHead(200, { 'content-type': types[u] || 'text/html; charset=utf-8' })
    res.end('console.log(1)')
  }
  for (const bad of ['/assets/index-ParamSp1.js', '/assets/index-ParamSp2.css']) {
    const res = await request(SHARED_PORT, { path: bad })
    assert.strictEqual(res.headers['cache-control'], undefined, bad + ' must not receive immutable caching')
  }
  for (const good of ['/assets/index-Good1234.js', '/assets/index-Good5678.css']) {
    const res = await request(SHARED_PORT, { path: good })
    assert.strictEqual(res.headers['cache-control'], 'public, max-age=31536000, immutable', good)
  }
})

test('gateway: inline boot shell FSM turns slow at 12s, unlocks retry after 6s, and updates the debug context', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'zh-CN' } })
  const script = extractBootShellScript(page.body)
  function makeEl(tag) {
    return {
      tagName: tag,
      id: '',
      textContent: '',
      hidden: false,
      disabled: false,
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-act=retry]') return this.children.find((c) => c.getAttribute('data-act') === 'retry') || null
        return null
      }
    }
  }
  const boot = makeEl('div')
  boot.id = 'dsh-zen-boot'
  boot.setAttribute('data-state', 'starting')
  boot.setAttribute('data-zr-path', 'hosted')
  boot.setAttribute('data-zr-edge', 'tw-1')
  boot.setAttribute('data-zr-home', 'sj-1')
  boot.setAttribute('data-zr-cache', 'live')
  const msg = makeEl('div'); msg.id = 'dsh-zen-boot-msg'; msg.textContent = '正在启动…'
  const btn = makeEl('button'); btn.setAttribute('data-act', 'retry'); btn.hidden = true; btn.textContent = '重试'
  boot.appendChild(msg); boot.appendChild(btn)
  const root = { childElementCount: 0 }
  const timers = []
  const navigations = []
  const swListeners = []
  let nextTimer = 1
  const document = {
    readyState: 'loading',
    getElementById: (id) => id === 'dsh-zen-boot' ? boot : id === 'dsh-zen-boot-msg' ? msg : id === 'root' ? root : null,
    addEventListener: () => {}
  }
  const navigator = { serviceWorker: { addEventListener: (t, fn) => { if (t === 'message') swListeners.push(fn) } } }
  const sandbox = {
    window: {},
    document,
    navigator,
    location: { pathname: '/', search: '', replace: (u) => navigations.push(u) },
    history: { replaceState() {} },
    setTimeout: (fn, ms) => { const id = nextTimer++; timers.push({ id, fn, ms, cleared: false }); return id },
    clearTimeout: (id) => { const t = timers.find((x) => x.id === id); if (t) t.cleared = true },
    MutationObserver: function (cb) { this.cb = cb; this.observe = () => {}; this.disconnect = () => {} }
  }
  vm.runInNewContext(script, sandbox, { filename: 'boot-shell.js' })
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'live')
  const slowTimer = timers.find((t) => !t.cleared && t.ms === 12000)
  assert.ok(slowTimer, 'a 12s slow threshold replaces the old 30s fade-out')
  slowTimer.fn()
  assert.strictEqual(boot.getAttribute('data-state'), 'slow')
  assert.match(msg.textContent, /加载时间较长/)
  assert.strictEqual(btn.hidden, false)
  assert.strictEqual(btn.disabled, false)
  for (const fn of btn.listeners.click || []) fn()
  assert.deepStrictEqual(navigations, ['/?__dsh_pwa_retry=1'])
  assert.strictEqual(btn.disabled, true)
  assert.strictEqual(btn.textContent, '正在重试…')
  btn.listeners.click.forEach((fn) => fn())
  assert.strictEqual(navigations.length, 1, 'disabled retry prevents re-entry while navigation hangs')
  const resetTimer = timers.find((t) => !t.cleared && t.ms === 6000)
  assert.ok(resetTimer, 'a 6s timeout unlocks a dead retry')
  resetTimer.fn()
  assert.strictEqual(btn.disabled, false)
  assert.strictEqual(btn.textContent, '重试')
  assert.match(msg.textContent, /仍无法连接/)
  for (const fn of swListeners) fn({ data: { type: 'dsh-pwa-launch-meta', cache: 'cached', serverTiming: 'zr-edge;desc="tw-9", zr-home;desc="sj-8", zr-path;desc="hosted"' } })
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'cached')
  assert.strictEqual(boot.getAttribute('data-zr-timing'), 'zr-edge;desc="tw-9", zr-home;desc="sj-8", zr-path;desc="hosted"')
})

test('gateway + inject.js: sw-unreachable keeps normal loading, blank guard waits for stability, retry feedback unlocks, launch-meta attrs stay in sync', () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const docListeners = {}
  const winListeners = {}
  const swListeners = {}
  const timers = []
  const intervals = []
  const navigations = []
  const observers = []
  function makeEl(tag) {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: '',
      innerText: '',
      innerHTML: '',
      className: '',
      hidden: false,
      disabled: false,
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null },
      remove() {
        if (!this.parentNode) return
        this.parentNode.removeChild(this)
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      removeAttribute(k) { delete this.attributes[k] },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
        const m = /^\[data-mobile-nav="([^"]+)"\]$/.exec(sel)
        if (m) return this._findByAttr('data-mobile-nav', m[1])
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr && c._findByAttr(k, v)
          if (nested) return nested
        }
        return null
      }
    }
    return el
  }
  const findById = (node, id) => {
    if (node.id === id) return node
    for (const c of node.children) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }
  const body = makeEl('body')
  const boot = makeEl('div')
  boot.id = 'dsh-zen-boot'
  boot.setAttribute('data-state', 'starting')
  boot.setAttribute('data-zr-path', 'hosted')
  boot.setAttribute('data-zr-edge', 'tw-1')
  boot.setAttribute('data-zr-home', 'sj-1')
  boot.setAttribute('data-zr-cache', 'live')
  const msg = makeEl('div'); msg.id = 'dsh-zen-boot-msg'; msg.textContent = 'Starting…'
  const retry = makeEl('button'); retry.setAttribute('data-act', 'retry'); retry.hidden = true; retry.disabled = false; retry.textContent = '重试'
  boot.appendChild(msg); boot.appendChild(retry)
  const root = makeEl('div'); root.id = 'root'
  body.appendChild(boot); body.appendChild(root)
  const scriptEl = { src: 'https://d.example/assets/index-HashOne1.js' }
  const document = {
    readyState: 'loading',
    documentElement: { getAttribute: () => null },
    head: makeEl('head'),
    body,
    visibilityState: 'visible',
    createElement: (tag) => makeEl(tag),
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
    getElementById: (id) => findById(body, id),
    querySelector: (sel) => {
      if (sel === '[data-mobile-nav="home"]') return body._findByAttr('data-mobile-nav', 'home')
      if (sel === '[data-act="retry"]') return body._findByAttr('data-act', 'retry')
      if (sel === 'script[type="module"][src]') return scriptEl
      return null
    }
  }
  function FakeMutationObserver(cb) {
    this.cb = cb
    this.disconnected = false
    this.observe = () => { this.disconnected = false }
    this.disconnect = () => { this.disconnected = true }
    observers.push(this)
  }
  const storage = new Map()
  const removedSessionKeys = []
  let navTiming = []
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', replace: (u) => navigations.push(u) },
    matchMedia: (query) => ({ matches: query.includes('767px') && !query.includes('min-width') }),
    fetch: async () => Response.json({ type: 'server-response', result: { ok: true, value: { items: [] } } }),
    Response,
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: {
      getItem: (k) => storage.has(k) ? storage.get(k) : null,
      setItem: (k, v) => storage.set(k, String(v)),
      removeItem: (k) => { removedSessionKeys.push(k); storage.delete(k) }
    },
    Notification: { permission: 'default' },
    navigator: {
      language: 'zh-CN',
      serviceWorker: {
        addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
        register: async () => ({}),
        ready: Promise.resolve({})
      }
    },
    document,
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn) },
    dispatchEvent: (ev) => { for (const fn of winListeners[ev.type] || []) fn(ev); return true },
    __DSH_PWA__: { lang: 'zh' }
  }
  const sandbox = {
    window: win,
    location: win.location,
    document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    MutationObserver: FakeMutationObserver,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    performance: {
      getEntriesByType: (type) => type === 'navigation' ? [{ serverTiming: navTiming }] : []
    },
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return intervals.length },
    clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true },
    console
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  document.readyState = 'interactive'
  for (const fn of docListeners.readystatechange || []) fn()
  assert.strictEqual(boot.getAttribute('data-zr-edge'), 'tw-1')
  assert.strictEqual(boot.getAttribute('data-zr-home'), 'sj-1')
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'live')
  const swEmit = (data) => { for (const fn of swListeners.message || []) fn({ data }) }
  swEmit({ type: 'dsh-pwa-revalidation-status', status: 'unreachable', reason: 'desktop_offline' })
  assert.strictEqual(msg.textContent, 'Starting…', 'background sw-unreachable never overwrites a normally loading boot page')
  assert.strictEqual(boot.getAttribute('data-state'), 'starting')
  assert.strictEqual(retry.hidden, true)
  // Advance to the slow phase with a healthy background check.
  const slowTimer = timers.findLast((t) => !t.cleared && t.ms === 12000)
  assert.ok(slowTimer)
  slowTimer.cleared = true
  slowTimer.fn()
  swEmit({ type: 'dsh-pwa-revalidation-status', status: 'reachable' })
  assert.match(msg.textContent, /加载时间较长|This is taking longer/)
  assert.strictEqual(retry.hidden, false)
  assert.strictEqual(retry.disabled, false)
  // Manual retry shows a busy state and unlocks after 6s.
  storage.set('dsh_offline_retry', '3')
  retry.listeners.click[0]()
  assert.deepStrictEqual(navigations, ['/?__dsh_pwa_retry=1'])
  assert.strictEqual(storage.has('dsh_offline_retry'), false, 'manual boot-shell retry clears persisted offline backoff')
  assert.strictEqual(retry.disabled, true)
  assert.strictEqual(retry.textContent, '正在重试…')
  retry.listeners.click[0]()
  assert.strictEqual(navigations.length, 1, 'retry re-entry is blocked while navigation hangs')
  const retryTimer = timers.findLast((t) => !t.cleared && t.ms === 6000)
  assert.ok(retryTimer)
  retryTimer.cleared = true
  retryTimer.fn()
  assert.strictEqual(retry.disabled, false)
  assert.strictEqual(retry.textContent, '重试')
  assert.match(msg.textContent, /仍无法连接/)
  // A synchronous navigation throw restores the complete retry button state.
  const replaceOk = win.location.replace
  win.location.replace = () => { throw new Error('sync-navigation-failure') }
  retry.listeners.click[0]()
  assert.strictEqual(navigations.length, 1, 'a synchronous throw cannot navigate twice')
  assert.strictEqual(retry.disabled, false)
  assert.strictEqual(retry.textContent, '重试')
  assert.notStrictEqual(boot.getAttribute('data-state'), 'retrying')
  win.location.replace = replaceOk
  // Boot path metadata still follows SW launch-meta messages without rendering a bottom debug line.
  swEmit({ type: 'dsh-pwa-launch-meta', cache: 'cached', serverTiming: 'zr-edge;desc="tw-9", zr-home;desc="sj-8", zr-path;desc="hosted"' })
  assert.strictEqual(boot.getAttribute('data-zr-edge'), 'tw-9')
  assert.strictEqual(boot.getAttribute('data-zr-home'), 'sj-8')
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'cached')
  swEmit({ type: 'dsh-pwa-launch-meta', cache: 'live', serverTiming: 'zr-path;desc="lan"' })
  assert.strictEqual(boot.getAttribute('data-zr-edge'), null, 'stale hosted edge id is cleared')
  assert.strictEqual(boot.getAttribute('data-zr-home'), null, 'stale hosted home id is cleared')
  assert.strictEqual(boot.getAttribute('data-zr-path'), 'lan')
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'live')
  navTiming = [
    { name: 'zr-edge', description: 'old-edge' },
    { name: 'zr-home', description: 'old-home' },
    { name: 'zr-path', description: 'hosted' }
  ]
  swEmit({ type: 'dsh-pwa-launch-meta', cache: 'cached', serverTiming: '', path: '', edge: '', home: '', etag: 'W/"x"' })
  assert.strictEqual(boot.getAttribute('data-zr-edge'), null)
  assert.strictEqual(boot.getAttribute('data-zr-home'), null)
  assert.strictEqual(boot.getAttribute('data-zr-path'), null, 'a timing-less 304 launch-meta clears data-zr-path')
  assert.strictEqual(boot.getAttribute('data-zr-timing'), null, 'a timing-less 304 launch-meta clears data-zr-timing')
  assert.strictEqual(boot.getAttribute('data-zr-cache'), 'cached')
  // Mount real UI then simulate a short blank during a session switch.
  const home = makeEl('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'false')
  home.setAttribute('aria-busy', 'false')
  const row = makeEl('button')
  row.setAttribute('data-mobile-nav', 'home-row')
  home.appendChild(row)
  root.appendChild(home)
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'real UI dismisses the shell')
  assert.ok(removedSessionKeys.includes('dsh_offline_retry'), 'formal UI mount clears the offline retry backoff counter')
  home.remove()
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  const blankTimer = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(blankTimer)
  blankTimer.cleared = true
  blankTimer.fn()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'one blank tick does not cover the screen')
  root.appendChild(home)
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  const pendingConfirm = timers.findLast((t) => !t.cleared && t.ms === 1500)
  if (pendingConfirm) {
    pendingConfirm.cleared = true
    pendingConfirm.fn()
  }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null, 'a short session-switch blank never flashes a full-screen error')
  // Persistent blank still recovers the shell after both stability ticks.
  home.remove()
  root.innerText = ''
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  const blank2 = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(blank2)
  blank2.cleared = true
  blank2.fn()
  const confirm2 = timers.findLast((t) => !t.cleared && t.ms === 1500)
  assert.ok(confirm2)
  confirm2.cleared = true
  confirm2.fn()
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot, 'a persistent blank restores the shell')
  // Mount real UI and deliver a same-version shell-updated broadcast: no extra reload.
  const home2 = makeEl('div')
  home2.setAttribute('data-mobile-nav', 'home')
  home2.setAttribute('aria-hidden', 'false')
  home2.setAttribute('aria-busy', 'false')
  const row2 = makeEl('button')
  row2.setAttribute('data-mobile-nav', 'home-row')
  home2.appendChild(row2)
  root.appendChild(home2)
  for (const obs of observers) { if (!obs.disconnected) obs.cb() }
  assert.strictEqual(findById(body, 'dsh-zen-boot'), null)
  win.__DSH_BOOT__ = {
    rev: 'g-new',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: '' }],
    batches: []
  }
  boot.setAttribute('data-zr-etag', 'W/"v-new"')
  navigations.length = 0
  const matchingSig = JSON.stringify({
    rev: 'g-new',
    release: null,
    entries: [['pkg-a', 'aaaa1111', '']],
    batches: []
  })
  swEmit({
    type: 'dsh-pwa-shell-updated',
    bootSig: matchingSig,
    entry: 'https://d.example/assets/index-HashOne1.js',
    etag: 'W/"v-new"'
  })
  assert.strictEqual(navigations.length, 0, 'the page running the target version skips the same-version reload even after mount')
  swEmit({
    type: 'dsh-pwa-shell-updated',
    bootSig: 'older-version',
    entry: 'https://d.example/assets/index-OldHash1.js',
    etag: 'W/"old"'
  })
  assert.deepStrictEqual(navigations, ['/?__dsh_pwa_retry=1'], 'an older tab is still refreshed by the broadcast')
})

test('gateway + inject.js: warm-shell waits for the same-origin WebSocket to open (10s fallback)', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  for (const mode of ['ws', 'fallback', 'auth-lost', 'async-auth-lost']) {
    const posted = []
    const docListeners = {}
    const swListeners = {}
    const timers = []
    const sockets = []
    class FakeWebSocket {
      constructor(url) {
        this.url = String(url)
        this.readyState = 0
        this.openListeners = []
        sockets.push(this)
      }
      addEventListener(type, fn) {
        if (type === 'open') this.openListeners.push(fn)
      }
    }
    FakeWebSocket.CONNECTING = 0
    FakeWebSocket.OPEN = 1
    FakeWebSocket.CLOSING = 2
    FakeWebSocket.CLOSED = 3
    const makeEl = (tag) => {
      const el = {
        tagName: String(tag || 'DIV').toUpperCase(),
        id: '',
        textContent: '',
        hidden: false,
        style: { cssText: '' },
        children: [],
        parentNode: null,
        attributes: {},
        listeners: {},
        get childElementCount() { return this.children.length },
        get firstElementChild() { return this.children[0] || null },
        appendChild(child) { child.parentNode = this; this.children.push(child); return child },
        remove() { if (this.parentNode) this.parentNode.removeChild(this) },
        removeChild(child) { this.children = this.children.filter((c) => c !== child); child.parentNode = null },
        setAttribute(k, v) { this.attributes[k] = String(v) },
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
        hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
        querySelector() { return null }
      }
      return el
    }
    const body = makeEl('body')
    const root = makeEl('div'); root.id = 'root'
    body.appendChild(root)
    const document = {
      readyState: 'loading',
      documentElement: { getAttribute: () => null },
      head: makeEl('head'),
      body,
      visibilityState: 'visible',
      createElement: (tag) => makeEl(tag),
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
      getElementById: (id) => id === 'root' ? root : null,
      querySelector: (sel) => {
        if (sel === 'script[type="module"][src]') return { src: 'https://d.example/assets/index-HashOne1.js' }
        if (sel === 'meta[name="dsh-pwa-launch-id"]') {
          return { getAttribute: (name) => name === 'content' ? 'L-test' : null }
        }
        return null
      }
    }
    const isAsyncAuthLost = mode === 'async-auth-lost'
    const controller = isAsyncAuthLost ? null : { postMessage: (m) => posted.push(m) }
    let resolveReady = null
    const readyDeferred = isAsyncAuthLost ? new Promise((resolve) => { resolveReady = resolve }) : null
    const win = {
      location: { origin: 'https://d.example', pathname: '/', search: '', replace() {} },
      matchMedia: () => ({ matches: false }),
      WebSocket: FakeWebSocket,
      fetch: async () => Response.json({ type: 'server-response', result: { ok: true, value: { items: [] } } }),
      Response,
      URL,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {} },
      Notification: { permission: 'default' },
      navigator: {
        language: 'en-US',
        serviceWorker: {
          addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
          controller,
          register: async () => ({ active: controller }),
          ready: isAsyncAuthLost ? readyDeferred : Promise.resolve({ active: controller })
        }
      },
      document,
      addEventListener: () => {},
      dispatchEvent: () => true,
      __DSH_PWA__: { lang: 'en' }
    }
    const sandbox = {
      window: win,
      location: win.location,
      document,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      setTimeout: (fn, ms) => { timers.push({ fn, ms, cleared: false }); return timers.length },
      clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
      setInterval: () => 0,
      clearInterval: () => {},
      console
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    document.readyState = 'interactive'
    for (const fn of docListeners.readystatechange || []) fn()
    win.WebSocket = win.WebSocket
    const ws = new win.WebSocket('wss://d.example/api/ws')
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    assert.ok(ws instanceof FakeWebSocket)
    assert.ok(!posted.some((m) => m.type === 'dsh-warm-shell'), mode + ': warm-shell stays queued before WS open')
    assert.ok(!posted.some((m) => m.type === 'dsh-pwa-shell-ready'), mode + ': ready signal stays queued before WS open')
    if (mode === 'auth-lost') {
      const fallback = timers.find((t) => !t.cleared && t.ms === 10000)
      assert.ok(fallback, 'a 10s fallback timer is armed before revocation')
      for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-auth-lost' } })
      assert.strictEqual(fallback.cleared, true, 'auth loss cancels the 10s warm fallback timer')
      ws.readyState = 1
      for (const fn of ws.openListeners) fn()
      fallback.fn()
      assert.ok(!posted.some((m) => m.type === 'dsh-pwa-shell-ready'), 'a late WS open cannot send ready after auth loss')
      assert.ok(!posted.some((m) => m.type === 'dsh-warm-shell'), 'a late 10s callback cannot send warm-shell after auth loss')
      continue
    }
    if (mode === 'async-auth-lost') {
      ws.readyState = 1
      for (const fn of ws.openListeners) fn()
      for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-auth-lost' } })
      resolveReady({ active: { postMessage: (m) => posted.push(m) } })
      for (let i = 0; i < 8; i += 1) await Promise.resolve()
      assert.ok(!posted.some((m) => m.type === 'dsh-pwa-shell-ready'), 'a pending navigator.serviceWorker.ready cannot post ready after auth loss')
      assert.ok(!posted.some((m) => m.type === 'dsh-warm-shell'), 'a pending ready cannot queue warm-shell after auth loss')
      continue
    }
    if (mode === 'ws') {
      ws.readyState = 1
      for (const fn of ws.openListeners) fn()
    } else {
      const fallback = timers.find((t) => !t.cleared && t.ms === 10000)
      assert.ok(fallback, 'a 10s fallback timer is armed')
      fallback.fn()
    }
    assert.ok(posted.some((m) => m.type === 'dsh-pwa-shell-ready'), mode + ': ready is sent once the trigger fires')
    assert.ok(posted.find((m) => m.type === 'dsh-pwa-shell-ready').launchId === 'L-test', mode + ': ready carries the launchId')
    const warm = posted.find((m) => m.type === 'dsh-warm-shell')
    assert.ok(warm, mode + ': warm-shell is sent once ready')
    assert.ok(Array.isArray(warm.assets))
    assert.strictEqual(warm.launchId, 'L-test', mode + ': warm-shell carries the launchId')
  }
})

test('gateway: 256-entry plugin batches and long-id delta bodies are accepted while 257 is rejected', async () => {
  const entries = Array.from({ length: 256 }, (_, i) => {
    const id = 'pkg-' + String(i).padStart(3, '0') + '-' + 'x'.repeat(12)
    const rev = (i + 1).toString(16).padStart(8, '0')
    return { id, rev, url: 'plugins/??' + id + '/client.js&rev=' + rev }
  })
  const manifestFor = (list) => ({
    rev: 'g-256',
    entries: list,
    batches: [{
      phase: 'application',
      url: 'plugins/??' + list.map((e) => e.id + '/client.js').join(',') + '&rev=feed0001',
      rev: 'feed0001',
      entries: list.map((e) => e.id)
    }]
  })
  let currentList = entries
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(manifestFor(currentList)) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    const single = /^\/plugins\/\?\?(.+)\/client\.js&rev=[0-9a-f]+$/i.exec(u)
    if (single) {
      let id = single[1]
      try { id = decodeURIComponent(id) } catch {}
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end('/*' + id + '*/')
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('missing')
  }
  const paired = await pairDevice(SHARED_PORT, 'm256-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  const delta = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: entries.map((e) => ({ id: e.id, rev: e.rev }))
  })
  assert.strictEqual(delta.status, 200)
  const payload = zlib.gunzipSync(delta.raw).toString('utf8')
  assert.ok(payload.startsWith('/*' + entries[0].id + '*/'))
  assert.ok(payload.includes('/*' + entries[255].id + '*/'))
  assert.strictEqual(JSON.parse(delta.headers['x-dsh-part-meta']).length, 256)
  assert.strictEqual(delta.headers['x-dsh-part-lengths'].split(',').length, 256)
  assert.strictEqual(delta.headers['x-dsh-part-hashes'], undefined, '256-entry batch omits X-DSH-Part-Hashes to stay well under Node 16 KiB header cap')

  const entries257 = entries.concat([{ id: 'pkg-256-extra', rev: '99999999', url: 'plugins/??pkg-256-extra/client.js&rev=99999999' }])
  currentList = entries257
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  const tooMany = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers,
    body: entries257.map((e) => ({ id: e.id, rev: e.rev }))
  })
  assert.strictEqual(tooMany.status, 413)
  assert.match(tooMany.body, /payload-too-large/)
})

test('gateway: /lan-gate/plugin-hashes returns stable content hashes across restarts, enforces auth/role/rev, and tags chunk responses', async () => {
  let gen = 1
  const bootFor = (g) => {
    const revA = g === 1 ? '1111aaaa' : '3333cccc'
    const revB = g === 1 ? '2222bbbb' : '4444dddd'
    const batchRev = g === 1 ? 'aaaa0001' : 'cccc0002'
    return {
      rev: g === 1 ? 'g-hash-1' : 'g-hash-2',
      entries: [
        { id: 'pkg-a', rev: revA, url: `plugins/??pkg-a/client.js&rev=${revA}` },
        { id: 'pkg-b', rev: revB, url: `plugins/??pkg-b/client.js&rev=${revB}` }
      ],
      batches: [{
        phase: 'application',
        url: `plugins/??pkg-a/client.js,pkg-b/client.js&rev=${batchRev}`,
        rev: batchRev,
        entries: ['pkg-a', 'pkg-b']
      }]
    }
  }
  sharedHandler = (req, res) => {
    const u = String(req.url || '')
    if (u === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(bootFor(gen)) + '</script></head><body><div id="root"></div></body></html>')
      return
    }
    if (u.startsWith('/plugins/??pkg-a/client.js&rev=')) {
      const rev = u.slice(u.indexOf('&rev=') + 5)
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(`export const a = 1;\n//# sourceMappingURL=??pkg-a/client.js.map&rev=${rev}\n`)
      return
    }
    if (u.startsWith('/plugins/??pkg-b/client.js&rev=')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(gen === 1 ? 'export const b = 1;' : 'export const b = 2;')
      return
    }
    if (u.startsWith('/plugins/pkg-a/client.chunk.js?rev=')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' })
      res.end('export const chunk = 1;')
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('missing')
  }

  const unauth = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes', headers: REMOTE_HEADERS })
  assert.strictEqual(unauth.status, 401, 'unpaired remote client is rejected')

  const paired = await pairDevice(SHARED_PORT, 'hash-phone')
  const genDesk = await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/pair', body: { role: 'desktop-client' } })
  const claimDesk = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/pair/claim-desktop',
    headers: REMOTE_HEADERS,
    body: { code: JSON.parse(genDesk.body).code, name: 'hash-desktop' }
  })
  const desktopToken = JSON.parse(claimDesk.body).token
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  const desktopHeaders = { ...REMOTE_HEADERS, authorization: 'Bearer ' + desktopToken }

  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })

  const forbidden = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=g-hash-1', headers: desktopHeaders })
  assert.strictEqual(forbidden.status, 403, 'desktop-client role cannot fetch plugin hashes')

  const conflict = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=stale-rev', headers })
  assert.strictEqual(conflict.status, 409, 'mismatched boot rev returns 409')

  const h1Res = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=g-hash-1', headers })
  assert.strictEqual(h1Res.status, 200)
  assert.match(String(h1Res.headers['cache-control'] || ''), /no-store/)
  const h1 = JSON.parse(h1Res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(h1Res.raw).toString('utf8') : h1Res.body)
  assert.strictEqual(h1.ok, true)
  assert.strictEqual(h1.rev, 'g-hash-1')
  assert.match(h1.hashes['pkg-a'], /^[0-9a-f]{16}$/)
  assert.match(h1.hashes['pkg-b'], /^[0-9a-f]{16}$/)

  const parts = await request(SHARED_PORT, {
    path: '/plugins/??pkg-a/client.js,pkg-b/client.js&rev=aaaa0001',
    headers: { ...headers, 'x-dsh-want-parts': '1' }
  })
  assert.strictEqual(parts.status, 200)
  assert.strictEqual(parts.headers['x-dsh-part-hashes'], `${h1.hashes['pkg-a']},${h1.hashes['pkg-b']}`)

  const chunk = await request(SHARED_PORT, {
    path: '/plugins/pkg-a/client.chunk.js?rev=1111aaaa',
    headers
  })
  assert.strictEqual(chunk.status, 200)
  assert.strictEqual(chunk.headers['x-dsh-chunk-owner-hash'], h1.hashes['pkg-a'])

  // Simulate DSH restart: all revs change; pkg-a body is identical aside from trailing sourceMappingURL rev, pkg-b changes
  gen = 2
  await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  const h2Res = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=g-hash-2', headers })
  assert.strictEqual(h2Res.status, 200)
  const h2 = JSON.parse(h2Res.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(h2Res.raw).toString('utf8') : h2Res.body)
  assert.strictEqual(h2.hashes['pkg-a'], h1.hashes['pkg-a'], 'unchanged plugin keeps identical content hash across restart even with new sourceMappingURL rev')
  assert.notStrictEqual(h2.hashes['pkg-b'], h1.hashes['pkg-b'], 'changed plugin gets a new content hash')

  await request(SHARED_PORT, { method: 'POST', path: '/lan-gate/action', body: { action: 'revoke', id: paired.id } })
  const revoked = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=g-hash-2', headers })
  assert.strictEqual(revoked.status, 401, 'revoked device is rejected')
})

test('file download/ticket routes pre-refresh upstream auth before forwarding to DSH', async (t) => {
  const { target, stop, port } = await bootAuth()
  try {
    const { cookie } = await pairDevice(port, 'file-phone')
    let sawTokenExchange = false
    for (const [method, path] of [
      ['GET', '/_dsh/zen-remote/file-download?ticket=abc'],
      ['POST', '/_dsh/zen-remote/file-ticket'],
    ]) {
      target.seen.length = 0
      const res = await request(port, {
        method,
        path,
        headers: { ...REMOTE_HEADERS, cookie, accept: 'application/json' },
        body: method === 'POST' ? {} : undefined,
      })
      assert.strictEqual(res.status, 200, `${method} ${path} must pre-refresh instead of 401ing`)
      if (target.seen.some((hit) => hit.path.includes('token='))) sawTokenExchange = true
      const forwarded = target.seen.find((hit) => hit.path.indexOf('/_dsh/zen-remote/file-') === 0)
      assert.ok(forwarded, `${path} must reach upstream after refresh`)
      assert.match(String(forwarded.headers.cookie || ''), /dsh-auth-x=v/, `${path} forwards the refreshed upstream auth cookie`)
      assert.strictEqual(forwarded.headers['x-zen-remote-via'], 'gateway')
    }
    assert.ok(sawTokenExchange, 'the first file transfer request exchanges the upstream token')
  } finally {
    await stop()
  }
})

test('file download/ticket are not HTML navigations: an upstream 401 passes through instead of exchange or tap-through', async (t) => {
  const target = http.createServer((req, res) => {
    if (String(req.url || '').includes('token=')) {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-x=v; Path=/' })
      res.end()
      return
    }
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('401 Unauthorized')
  })
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve))
  const targetPort = target.address().port
  const gw = startGateway(0, targetPort, {
    LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${targetPort}/?token=SECRET`,
  })
  t.after(() => stopAll(target, gw.child))
  const port = await gw.ready
  const { cookie } = await pairDevice(port, 'html-phone')
  for (const path of ['/_dsh/zen-remote/file-download?ticket=abc', '/_dsh/zen-remote/file-ticket']) {
    const res = await request(port, {
      method: path.includes('ticket') && !path.includes('download') ? 'POST' : 'GET',
      path,
      headers: { ...REMOTE_HEADERS, cookie, accept: 'text/html' },
      body: path.includes('ticket') && !path.includes('download') ? {} : undefined,
    })
    assert.strictEqual(res.status, 401, `${path} must pass the 401 through, got ${res.status}`)
    assert.ok(!res.body.includes('id="code"'), `${path} must not be answered with the pairing/tap-through page`)
    assert.ok(!res.body.includes('<html'), `${path} must not be wrapped in an HTML exchange page`)
  }
})

test('gateway: file transfer and attachment responses bypass HTML injection across GET, HEAD, and Range', async (t) => {
  const fileBytes = Buffer.from('<!doctype html><html lang="en"><head><meta charset="utf-8"><title>download</title></head><body><div id="root">raw-file-body</div></body></html>')
  const target = http.createServer((req, res) => {
    const fileHeaders = {
      'content-type': 'text/html; charset=utf-8',
      'content-disposition': 'attachment; filename="download.html"',
      'cache-control': 'no-store, private',
    }
    if (String(req.url || '').startsWith('/_dsh/zen-remote/file-download')) {
      if (req.method === 'HEAD') {
        res.writeHead(200, { ...fileHeaders, 'content-length': String(fileBytes.length) })
        res.end()
        return
      }
      if (req.headers.range === 'bytes=0-15') {
        const slice = fileBytes.subarray(0, 16)
        res.writeHead(206, {
          ...fileHeaders,
          'content-range': `bytes 0-15/${fileBytes.length}`,
          'content-length': String(slice.length),
        })
        res.end(slice)
        return
      }
      res.writeHead(200, { ...fileHeaders, 'content-length': String(fileBytes.length) })
      res.end(fileBytes)
      return
    }
    if (String(req.url || '') === '/attachment.html') {
      res.writeHead(200, { ...fileHeaders, 'content-length': String(fileBytes.length) })
      res.end(fileBytes)
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found')
  })
  await new Promise((resolvePromise) => target.listen(0, '127.0.0.1', resolvePromise))
  const targetPort = target.address().port
  const gw = startGateway(0, targetPort)
  t.after(() => stopAll(target, gw.child))
  const port = await gw.ready

  const getRes = await request(port, { path: '/_dsh/zen-remote/file-download?ticket=abc', headers: { accept: 'text/html' } })
  assert.strictEqual(getRes.status, 200)
  assert.deepStrictEqual(getRes.raw, fileBytes, 'GET body must pass through byte-for-byte')
  assert.strictEqual(getRes.headers['cache-control'], 'no-store, private')
  assert.ok(!getRes.body.includes('__DSH_PWA__'))
  assert.ok(!getRes.body.includes('handoff='))

  const headRes = await request(port, { method: 'HEAD', path: '/_dsh/zen-remote/file-download?ticket=abc', headers: { accept: 'text/html' } })
  assert.strictEqual(headRes.status, 200)
  assert.strictEqual(headRes.headers['content-length'], String(fileBytes.length), 'HEAD keeps upstream Content-Length')
  assert.strictEqual(headRes.headers['cache-control'], 'no-store, private')
  assert.strictEqual(headRes.raw.length, 0)

  const rangeRes = await request(port, {
    path: '/_dsh/zen-remote/file-download?ticket=abc',
    headers: { accept: 'text/html', range: 'bytes=0-15' },
  })
  assert.strictEqual(rangeRes.status, 206)
  assert.deepStrictEqual(rangeRes.raw, fileBytes.subarray(0, 16), '206 body must match the requested byte slice')
  assert.strictEqual(rangeRes.headers['content-range'], `bytes 0-15/${fileBytes.length}`)
  assert.strictEqual(rangeRes.headers['content-length'], '16')
  assert.strictEqual(rangeRes.headers['cache-control'], 'no-store, private')

  const attachment = await request(port, { path: '/attachment.html', headers: { accept: 'text/html' } })
  assert.strictEqual(attachment.status, 200)
  assert.deepStrictEqual(attachment.raw, fileBytes, 'attachment HTML must pass through untouched')
  assert.ok(!attachment.body.includes('__DSH_PWA__'))
  assert.strictEqual(attachment.headers['cache-control'], 'no-store, private')
})

test('gateway: pwaBoot viaGateway flag and ETag separate local direct pages from paired remote pages', async () => {
  const graph = {
    rev: 'via-flag-etag',
    entries: [
      { id: 'pkg-a', url: 'plugins/??pkg-a/client.js&rev=aaaa1111', rev: 'aaaa1111' },
    ],
    batches: [
      { phase: 'application', url: 'plugins/??pkg-a/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-a'] },
    ],
  }
  const page = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = '
    + JSON.stringify(graph)
    + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div></body></html>'
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  }
  const local = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html' } })
  assert.strictEqual(local.status, 200)
  assert.match(local.body, /window\.__DSH_PWA__\.viaGateway=false/)
  assert.ok(!local.body.includes('window.__DSH_PWA__.viaGateway=true'))
  assert.match(local.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)

  const paired = await pairDevice(SHARED_PORT, 'via-flag-phone')
  const remoteHeaders = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html' }
  const remote = await request(SHARED_PORT, { path: '/', headers: remoteHeaders })
  assert.strictEqual(remote.status, 200)
  assert.match(remote.body, /window\.__DSH_PWA__\.viaGateway=true/)
  assert.match(remote.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)
  assert.notStrictEqual(remote.headers.etag, local.headers.etag, 'viaGateway participates in the launch ETag')

  const remoteAgain = await request(SHARED_PORT, { path: '/', headers: remoteHeaders })
  assert.strictEqual(remoteAgain.headers.etag, remote.headers.etag, 'paired remote ETag stays stable')
})

test('gateway: launch ETag changes when only the injected apple-touch-icon link changes (same upstream HTML and boot graph)', async () => {
  const graph = {
    rev: 'apple-touch-etag',
    entries: [{ id: 'pkg-a', rev: 'aaaa1111', url: 'plugins/??pkg-a/client.js&rev=aaaa1111' }],
    batches: [{ phase: 'application', url: 'plugins/??pkg-a/client.js&rev=e0e0f0f0', rev: 'e0e0f0f0', entries: ['pkg-a'] }],
  }
  const page = '<!doctype html><html><head><base href="/"><link rel="stylesheet" href="/assets/index-abc12345.css">'
    + '<script>globalThis["__DSH_BOOT__"] = ' + JSON.stringify(graph) + '</script>'
    + '<script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div></body></html>'
  const target = await startMockTarget(0, page)
  const gw = startGateway(0, target.address().port)
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-apple-touch-etag-'))
  let oldGw = null
  try {
    const port = await gw.ready
    const paired = await pairDevice(port, 'apple-touch-etag-phone')
    const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'x-dsh-sw-revalidate': '1' }
    const current = await request(port, { path: '/', headers })
    assert.strictEqual(current.status, 200)
    assert.match(current.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)
    assert.ok(current.body.includes('<link rel="apple-touch-icon" href="/pwa/icons/icon-maskable-192.png">'))
    const sameEtag = await request(port, { path: '/', headers: { ...headers, 'if-none-match': current.headers.etag } })
    assert.strictEqual(sameEtag.status, 304, 'unchanged launch answers 304')

    const oldHome = path.join(oldDir, 'home')
    fs.mkdirSync(oldHome, { recursive: true })
    fs.cpSync(path.join(__dirname, '..', 'pwa'), path.join(oldDir, 'pwa'), { recursive: true })
    const serverSource = fs.readFileSync(path.join(__dirname, '..', 'lan-gate-server.cjs'), 'utf8')
    const oldAppleTouch = "const APPLE_TOUCH = '<link rel=\"apple-touch-icon\" href=\"/pwa/icons/icon-192.png\">'"
    const newAppleTouch = "const APPLE_TOUCH = '<link rel=\"apple-touch-icon\" href=\"/pwa/icons/icon-maskable-192.png\">'"
    assert.ok(serverSource.includes(newAppleTouch), 'current gateway injects the maskable 192 apple-touch-icon')
    const oldScript = path.join(oldDir, 'lan-gate-server.cjs')
    fs.writeFileSync(oldScript, serverSource.replace(newAppleTouch, oldAppleTouch))
    fs.copyFileSync(path.join(gw.home, 'lan-gate-state.json'), path.join(oldHome, 'lan-gate-state.json'))
    oldGw = startGatewayFromScript(oldScript, oldHome, target.address().port)
    const oldPort = await oldGw.ready
    const legacy = await request(oldPort, { path: '/', headers })
    assert.strictEqual(legacy.status, 200)
    assert.match(legacy.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)
    assert.ok(legacy.body.includes('<link rel="apple-touch-icon" href="/pwa/icons/icon-192.png">'))
    assert.notStrictEqual(
      current.headers.etag,
      legacy.headers.etag,
      'the same upstream HTML/boot graph with a different apple-touch-icon must produce a different launch ETag',
    )

    const revalidated = await request(port, { path: '/', headers: { ...headers, 'if-none-match': legacy.headers.etag } })
    assert.strictEqual(revalidated.status, 200, 'a cached launch with the old apple-touch-icon ETag is not answered 304')
    assert.ok(revalidated.body.includes('<link rel="apple-touch-icon" href="/pwa/icons/icon-maskable-192.png">'))
    assert.strictEqual(revalidated.headers.etag, current.headers.etag)
  } finally {
    if (oldGw) await stopAll(null, oldGw.child)
    await stopAll(target, gw.child)
    fs.rmSync(oldDir, { recursive: true, force: true })
  }
})

function startGatewayFromScript(scriptPath, home, targetPort) {
  const child = spawn(process.execPath, [scriptPath], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      DSH_HOME: home,
      LAN_GATE_PORT: '0',
      LAN_GATE_TARGET_PORT: String(targetPort),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  const result = { child, logs: () => out }
  child.stdout.on('data', (chunk) => { out += chunk })
  child.stderr.on('data', (chunk) => { out += chunk })
  result.ready = new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('legacy gateway did not become ready within 4000ms: ' + out))
    }, 4000)
    if (typeof timer.unref === 'function') timer.unref()
    const onData = () => {
      if (settled) return
      const m = out.match(/\[lan-gate\] listening on \S+:(\d+)/)
      if (!m) return
      settled = true
      clearTimeout(timer)
      resolve(Number(m[1]))
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`legacy gateway exited before listening (code=${code}, signal=${signal}): ${out}`))
    })
    onData()
  })
  return result
}

test('gateway + inject.js: controllerchange re-syncs hosted meta and warm-shell, and visibilitychange/online throttle reg.update()', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const docListeners = {}
  const winListeners = {}
  const swListeners = {}
  const postedV1 = []
  const postedV2 = []
  let updateCalls = 0
  let fakeNow = 1_700_000_000_000

  class FakeDate extends Date {
    static now() { return fakeNow }
  }
  class FakeWebSocket {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.openListeners = []
    }
    addEventListener(type, fn) {
      if (type === 'open') this.openListeners.push(fn)
    }
  }

  const swV1 = { postMessage: (m) => postedV1.push(m) }
  const swV2 = { postMessage: (m) => postedV2.push(m) }
  const reg = {
    active: swV1,
    update: async () => { updateCalls += 1 }
  }
  const root = { childElementCount: 1, firstElementChild: { hasAttribute: () => false }, querySelector: () => null }
  const document = {
    readyState: 'loading',
    visibilityState: 'visible',
    hidden: false,
    documentElement: { getAttribute: () => 'phone' },
    head: { appendChild: () => {} },
    body: { appendChild: () => {}, removeChild: () => {} },
    createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
    getElementById: (id) => (id === 'root' ? root : null),
    querySelector: (sel) => {
      if (sel === 'script[type="module"][src]') return { src: 'https://d.example/assets/index-HashOne1.js' }
      if (sel === 'meta[name="dsh-pwa-launch-id"]') return { getAttribute: () => 'L-old-worker' }
      return null
    },
    querySelectorAll: () => [],
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) }
  }
  const serviceWorker = {
    controller: swV1,
    addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
    register: async () => reg,
    ready: Promise.resolve(reg)
  }
  const navigatorObj = {
    language: 'zh-CN',
    onLine: true,
    serviceWorker
  }
  const win = {
    location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '', replace: () => {}, reload: () => {} },
    matchMedia: () => ({ matches: false }),
    WebSocket: FakeWebSocket,
    Response,
    URL,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    Notification: { permission: 'default' },
    navigator: navigatorObj,
    document,
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn) },
    dispatchEvent: () => true,
    __DSH_PWA__: {
      lang: 'zh',
      hosted: { statusUrl: 'https://status.example.test/status?routeId=r1' }
    }
  }
  const sandbox = {
    window: win,
    location: win.location,
    document,
    navigator: navigatorObj,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date: FakeDate,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  document.readyState = 'interactive'
  for (const fn of docListeners.readystatechange || []) fn()
  for (let i = 0; i < 6; i += 1) await Promise.resolve()

  // Initial registration sends hosted meta to swV1.
  assert.ok(postedV1.some((m) => m.type === 'dsh-hosted-meta' && m.statusUrl === 'https://status.example.test/status?routeId=r1' && m.lang === 'zh'))

  // Open WS so shellWarmReady becomes true.
  const ws = new win.WebSocket('wss://d.example/api/ws')
  ws.readyState = 1
  for (const fn of ws.openListeners) fn()
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
  assert.ok(postedV1.some((m) => m.type === 'dsh-warm-shell'))

  // Simulate worker takeover: controller switches to swV2 and fires controllerchange.
  serviceWorker.controller = swV2
  reg.active = swV2
  for (const fn of swListeners.controllerchange || []) fn()
  for (let i = 0; i < 6; i += 1) await Promise.resolve()

  assert.ok(
    postedV2.some((m) => m.type === 'dsh-hosted-meta' && m.statusUrl === 'https://status.example.test/status?routeId=r1' && m.lang === 'zh'),
    'controllerchange re-sends dsh-hosted-meta to the new controller'
  )
  assert.ok(
    postedV2.some((m) => m.type === 'dsh-pwa-shell-ready' && m.launchId === 'L-old-worker'),
    'controllerchange re-sends dsh-pwa-shell-ready when shell is already warm-ready'
  )
  assert.ok(
    postedV2.some((m) => m.type === 'dsh-warm-shell' && m.launchId === 'L-old-worker'),
    'controllerchange triggers a warm-shell sync on the new controller'
  )

  // visibilitychange (visible) and online call reg.update() with throttling.
  assert.strictEqual(updateCalls, 0)
  document.visibilityState = 'hidden'
  document.hidden = true
  for (const fn of docListeners.visibilitychange || []) fn()
  assert.strictEqual(updateCalls, 0, 'hidden visibilitychange does not call reg.update()')

  document.visibilityState = 'visible'
  document.hidden = false
  for (const fn of docListeners.visibilitychange || []) fn()
  assert.strictEqual(updateCalls, 1, 'visible visibilitychange calls reg.update()')

  for (const fn of winListeners.online || []) fn()
  assert.strictEqual(updateCalls, 1, 'immediate online event is throttled after visibilitychange')

  fakeNow += 61_000
  for (const fn of winListeners.online || []) fn()
  assert.strictEqual(updateCalls, 2, 'online calls reg.update() once throttle window expires')

  fakeNow += 61_000
  navigatorObj.onLine = false
  for (const fn of docListeners.visibilitychange || []) fn()
  assert.strictEqual(updateCalls, 2, 'reg.update() is skipped while navigator.onLine is false')
})

test('gateway + inject.js: controllerchange skips duplicate dsh-warm-shell when shellChecked is already set', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')

  async function runControllerChange(initialShellChecked) {
    const swListeners = {}
    const docListeners = {}
    const postedV1 = []
    const postedV2 = []
    class FakeWebSocket {
      constructor(url) {
        this.url = url
        this.readyState = 0
        this.openListeners = []
      }
      addEventListener(type, fn) {
        if (type === 'open') this.openListeners.push(fn)
      }
    }
    const swV1 = { postMessage: (m) => postedV1.push(m) }
    const swV2 = { postMessage: (m) => postedV2.push(m) }
    const reg = { active: swV1, update: async () => {} }
    const root = { childElementCount: 1, firstElementChild: { hasAttribute: () => false }, querySelector: () => null }
    const document = {
      readyState: 'loading',
      visibilityState: 'visible',
      hidden: false,
      documentElement: { getAttribute: () => 'phone' },
      head: { appendChild: () => {} },
      body: { appendChild: () => {}, removeChild: () => {} },
      createElement: () => ({ style: {}, setAttribute: () => {}, appendChild: () => {} }),
      getElementById: (id) => (id === 'root' ? root : null),
      querySelector: (sel) => {
        if (sel === 'script[type="module"][src]') return { src: 'https://d.example/assets/index-HashOne1.js' }
        if (sel === 'meta[name="dsh-pwa-launch-id"]') return { getAttribute: () => 'L-checked' }
        return null
      },
      querySelectorAll: () => [],
      addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) }
    }
    const serviceWorker = {
      controller: swV1,
      addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
      register: async () => reg,
      ready: Promise.resolve(reg)
    }
    const navigatorObj = { language: 'zh-CN', onLine: true, serviceWorker }
    const win = {
      location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '', replace: () => {}, reload: () => {} },
      matchMedia: () => ({ matches: false }),
      WebSocket: FakeWebSocket,
      Response,
      URL,
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      Notification: { permission: 'default' },
      navigator: navigatorObj,
      document,
      addEventListener: () => {},
      dispatchEvent: () => true,
      __DSH_PWA__: {
        lang: 'zh',
        hosted: { statusUrl: 'https://status.example.test/status?routeId=r2' },
        ...(initialShellChecked ? { shellChecked: true } : {})
      }
    }
    const sandbox = {
      window: win,
      location: win.location,
      document,
      navigator: navigatorObj,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      setTimeout: () => 0,
      clearTimeout: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      console
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    document.readyState = 'interactive'
    for (const fn of docListeners.readystatechange || []) fn()
    for (let i = 0; i < 8; i += 1) await Promise.resolve()

    const ws = new win.WebSocket('wss://d.example/api/ws')
    ws.readyState = 1
    for (const fn of ws.openListeners) fn()
    for (let i = 0; i < 8; i += 1) await Promise.resolve()

    serviceWorker.controller = swV2
    reg.active = swV2
    for (const fn of swListeners.controllerchange || []) fn()
    for (let i = 0; i < 8; i += 1) await Promise.resolve()
    return { postedV1, postedV2 }
  }

  const checked = await runControllerChange(true)
  assert.ok(
    checked.postedV2.some((m) => m.type === 'dsh-hosted-meta' && m.statusUrl === 'https://status.example.test/status?routeId=r2' && m.lang === 'zh'),
    'shellChecked pages still re-send dsh-hosted-meta on controllerchange'
  )
  assert.ok(
    checked.postedV2.some((m) => m.type === 'dsh-pwa-shell-ready' && m.launchId === 'L-checked'),
    'shellChecked pages still re-send dsh-pwa-shell-ready on controllerchange'
  )
  assert.ok(
    !checked.postedV1.some((m) => m.type === 'dsh-warm-shell'),
    'shellChecked pages never queue a duplicate dsh-warm-shell on ready or controllerchange'
  )
  assert.ok(
    !checked.postedV2.some((m) => m.type === 'dsh-warm-shell'),
    'shellChecked pages do not re-send dsh-warm-shell on controllerchange'
  )

  const unchecked = await runControllerChange(false)
  assert.ok(
    unchecked.postedV2.some((m) => m.type === 'dsh-warm-shell' && m.launchId === 'L-checked'),
    'pages without shellChecked still send dsh-warm-shell on controllerchange'
  )
})

test('inject.js: VAPID key mismatch unsubscribes in resyncPush & doSubscribe, InvalidStateError maps to vapid-invalid, and iPadOS 13+ is detected', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const runInject = ({ userAgent, maxTouchPoints = 0, standalone = true, vapid = 'AQIDBA', permission = 'granted' }) => {
    const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const makeEl = (tag) => ({
      tagName: tag,
      id: '',
      innerHTML: '',
      textContent: '',
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v },
      querySelector() { return { addEventListener() {} } },
      remove() {
        const list = this.parentNode && this.parentNode.children
        if (list) { const i = list.indexOf(this); if (i >= 0) list.splice(i, 1) }
      },
    })
    const doc = {
      readyState: 'loading',
      visibilityState: 'visible',
      title: 'DSH',
      documentElement: { dataset: {}, getAttribute: () => null },
      head,
      body,
      createElement: makeEl,
      getElementById: (id) => body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null,
      querySelector: () => null,
      addEventListener: () => {},
    }
    const dispatched = []
    const swListeners = {}
    const posted = []
    const win = {
      location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '' },
      matchMedia: (q) => ({ matches: q.includes('standalone') ? standalone : false }),
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      PushManager: function () {},
      Notification: { permission, requestPermission: async () => permission },
      fetch: async (url, init) => {
        posted.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
      navigator: {
        userAgent,
        maxTouchPoints,
        standalone,
        onLine: true,
        serviceWorker: {
          addEventListener: (ev, fn) => { swListeners[ev] = fn },
          register: async () => ({ active: { postMessage: () => {} } }),
          ready: Promise.resolve({}),
        },
      },
      document: doc,
      addEventListener: () => {},
      dispatchEvent: (ev) => { dispatched.push(ev); return true },
      __DSH_PWA__: { lang: 'en', vapid },
    }
    const sandbox = {
      window: win,
      location: win.location,
      document: doc,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Uint8Array,
      ArrayBuffer,
      fetch: (...args) => win.fetch(...args),
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
      console,
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    return { win, pwa: win.__DSH_PWA__, doc, body, posted, dispatched, swListeners }
  }

  // 1. InvalidStateError maps to vapid-invalid
  const base = runInject({ userAgent: 'Mozilla/5.0 (Linux; Android 14)', standalone: true, vapid: 'AQIDBA' })
  assert.strictEqual(
    base.pwa.classifyPushFailure(Object.assign(new Error('different applicationServerKey'), { name: 'InvalidStateError' }), { onLine: true, vapidMissing: false }),
    'vapid-invalid',
  )

  // 2. resyncPush unsubscribes stale subscription on applicationServerKey mismatch before subscribing
  const events = []
  const staleKey = new Uint8Array([9, 9, 9, 9]).buffer
  const staleSub = {
    options: { applicationServerKey: staleKey },
    unsubscribe: async () => { events.push('unsubscribe'); return true },
    toJSON: () => ({ endpoint: 'https://push.example.test/stale', keys: { p256dh: 'old', auth: 'old' } }),
  }
  const freshSub = {
    options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer },
    unsubscribe: async () => { events.push('unexpected-unsub'); return true },
    toJSON: () => ({ endpoint: 'https://push.example.test/fresh', keys: { p256dh: 'new', auth: 'new' } }),
  }
  base.win.navigator.serviceWorker.ready = Promise.resolve({
    pushManager: {
      getSubscription: async () => staleSub,
      subscribe: async (opts) => {
        events.push('subscribe:' + Array.from(opts.applicationServerKey).join(','))
        return freshSub
      },
    },
  })
  await base.pwa.resyncPush()
  assert.deepStrictEqual(events, ['unsubscribe', 'subscribe:1,2,3,4'])
  assert.strictEqual(base.posted[base.posted.length - 1].body.subscription.endpoint, 'https://push.example.test/fresh')

  // 3. subscribe() / doSubscribe() also unsubscribes stale mismatched subscription before subscribing
  events.length = 0
  await base.pwa.subscribe()
  assert.deepStrictEqual(events, ['unsubscribe', 'subscribe:1,2,3,4'])

  // 4. iPadOS 13+ Safari (Macintosh UA + maxTouchPoints > 1) is detected as iOS when not standalone
  const ipadUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15'
  const ipadTab = runInject({ userAgent: ipadUa, maxTouchPoints: 5, standalone: false, permission: 'default' })
  assert.deepStrictEqual({ ...ipadTab.pwa.pushFallback }, { active: true, reason: 'unsupported' })
  await ipadTab.pwa.subscribe().then(
    () => assert.fail('iPadOS Safari tab must reject push subscribe as unsupported'),
    (err) => assert.strictEqual(err.pushReason, 'unsupported'),
  )
  ipadTab.pwa.askPush(true)
  const ipadCard = ipadTab.body.children.find((c) => c.id === 'dsh-pwa-notif-hint')
  assert.ok(ipadCard && /Home Screen/.test(ipadCard.innerHTML), 'iPadOS Safari tab receives iOS Home Screen push guidance')

  // macOS desktop (Macintosh UA + maxTouchPoints === 0) is NOT treated as iOS
  const macDesktop = runInject({ userAgent: ipadUa, maxTouchPoints: 0, standalone: false, permission: 'default' })
  assert.strictEqual(macDesktop.pwa.pushFallback, null)
})

test('inject.js: offline cold start defers resyncPush, reconnect retries with deduplication, 5xx/network stay silent, 401/403 stop retries, and manual flows keep errors', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const flushMicrotasks = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  const mountPushSandbox = ({
    onLine = true,
    permission = 'granted',
    vapid = 'AQIDBA',
    fetchImpl,
    readyPromise,
  } = {}) => {
    const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const makeEl = (tag) => ({
      tagName: tag,
      id: '',
      innerHTML: '',
      textContent: '',
      attributes: {},
      setAttribute(k, v) { this.attributes[k] = v },
      querySelector() { return { addEventListener() {} } },
      remove() {
        const list = this.parentNode && this.parentNode.children
        if (list) { const i = list.indexOf(this); if (i >= 0) list.splice(i, 1) }
      },
    })
    const doc = {
      readyState: 'loading',
      visibilityState: 'visible',
      title: 'DSH',
      documentElement: { dataset: {}, getAttribute: () => null },
      head,
      body,
      createElement: makeEl,
      getElementById: (id) => body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null,
      querySelector: () => null,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const winListeners = {}
    const sessionStore = new Map()
    const pushPosts = []
    const fakeSub = {
      options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer },
      toJSON: () => ({ endpoint: 'https://push.example.test/sub', keys: { p256dh: 'k', auth: 'a' } }),
    }
    const fakeReg = {
      pushManager: {
        getSubscription: async () => fakeSub,
        subscribe: async () => fakeSub,
      },
    }
    const win = {
      location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '' },
      matchMedia: (q) => ({ matches: q.includes('standalone') }),
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: {
        getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
        setItem: (k, v) => { sessionStore.set(k, String(v)) },
        removeItem: (k) => { sessionStore.delete(k) },
      },
      PushManager: function () {},
      Notification: { permission, requestPermission: async () => permission },
      fetch: async (url, init) => {
        if (url === '/pwa/push/subscribe') {
          pushPosts.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
        }
        if (fetchImpl) return fetchImpl(url, init)
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
      navigator: {
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        maxTouchPoints: 0,
        standalone: true,
        onLine,
        serviceWorker: {
          addEventListener: () => {},
          register: async () => ({ active: { postMessage: () => {} } }),
          ready: readyPromise || Promise.resolve(fakeReg),
        },
      },
      document: doc,
      addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn) },
      dispatchEvent: (ev) => {
        const list = winListeners[ev.type] || []
        for (const fn of list) fn(ev)
        return true
      },
      __DSH_PWA__: { lang: 'en', vapid },
    }
    const sandbox = {
      window: win,
      location: win.location,
      document: doc,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Uint8Array,
      ArrayBuffer,
      fetch: (...args) => win.fetch(...args),
      setTimeout: () => 1,
      clearTimeout: () => {},
      setInterval: () => 1,
      clearInterval: () => {},
      atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
      console: { warn: () => {}, log: () => {}, error: () => {} },
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    return { win, pwa: win.__DSH_PWA__, doc, body, pushPosts, sessionStore, fakeReg, fakeSub }
  }

  // 1. Offline cold start defers resyncPush without fetching or showing error state/card
  let resolveInFlight
  const offlineBoot = mountPushSandbox({
    onLine: false,
    fetchImpl: () => new Promise((resolve) => {
      resolveInFlight = () => resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }),
  })
  await flushMicrotasks()
  assert.strictEqual(offlineBoot.pushPosts.length, 0, 'offline cold start must not POST /pwa/push/subscribe')
  assert.strictEqual(offlineBoot.pwa.pushFailure, null, 'offline cold start must not set pushFailure')
  assert.strictEqual(offlineBoot.pwa.pushFallback, null, 'offline cold start must not set pushFallback')
  assert.strictEqual(offlineBoot.doc.getElementById('dsh-pwa-notif-hint'), null, 'offline cold start must not render error card')
  assert.strictEqual(offlineBoot.sessionStore.get('dsh-pwa-push-fail-shown'), undefined, 'offline cold start must not mark shown key')

  // 2. Reconnect event burst (online + revalidation-status + connection-state) deduplicates to 1 POST
  offlineBoot.win.navigator.onLine = true
  offlineBoot.win.dispatchEvent(new CustomEvent('online'))
  offlineBoot.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  offlineBoot.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'connected' } }))
  await flushMicrotasks()
  assert.strictEqual(offlineBoot.pushPosts.length, 1, 'reconnect burst must deduplicate into a single /pwa/push/subscribe POST')
  resolveInFlight()
  await flushMicrotasks()
  assert.strictEqual(offlineBoot.pwa.pushFailure, null)
  assert.strictEqual(offlineBoot.pwa.pushFallback, null)

  // Subsequent online event after successful recovery should not trigger redundant POST
  offlineBoot.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(offlineBoot.pushPosts.length, 1, 'no redundant resync after push is synced')

  // 3. Automatic resyncPush encountering 502, 503, and Failed to fetch stays silent and recovers on reconnect events
  const responses = [
    () => new Response('{"error":"bad gateway"}', { status: 502, headers: { 'Content-Type': 'application/json' } }),
    () => new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
    () => Promise.reject(new TypeError('Failed to fetch')),
    () => new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }),
  ]
  const transient = mountPushSandbox({
    onLine: true,
    fetchImpl: () => {
      const next = responses.shift()
      return Promise.resolve().then(next)
    },
  })
  await flushMicrotasks()
  assert.strictEqual(transient.pushPosts.length, 1, 'initial 502 attempt made')
  assert.strictEqual(transient.pwa.pushFailure, null, '502 during auto resync must not set pushFailure')
  assert.strictEqual(transient.doc.getElementById('dsh-pwa-notif-hint'), null, '502 during auto resync must not render error card')
  assert.strictEqual(transient.sessionStore.get('dsh-pwa-push-fail-shown'), undefined)

  // Retry via dsh-pwa:revalidation-status (reachable) -> hits 503, stays silent
  transient.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  await flushMicrotasks()
  assert.strictEqual(transient.pushPosts.length, 2, 'revalidation-status reachable retries pending push resync')
  assert.strictEqual(transient.pwa.pushFailure, null, '503 during auto resync must not set pushFailure')
  assert.strictEqual(transient.doc.getElementById('dsh-pwa-notif-hint'), null)

  // Retry via dsh-pwa:connection-state (direct) -> hits Failed to fetch, stays silent
  transient.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct' } }))
  await flushMicrotasks()
  assert.strictEqual(transient.pushPosts.length, 3, 'connection-state direct retries pending push resync')
  assert.strictEqual(transient.pwa.pushFailure, null, 'Failed to fetch during auto resync must not set pushFailure')
  assert.strictEqual(transient.doc.getElementById('dsh-pwa-notif-hint'), null)

  // Retry via dsh-pwa:connection-state (ready) -> succeeds and clears any stale failure state/card/sessionStorage
  transient.pwa.pushFailure = { reason: 'channel-unreachable', at: 1 }
  transient.pwa.pushFallback = { active: true, reason: 'channel-unreachable' }
  transient.sessionStore.set('dsh-pwa-push-fail-shown', '1')
  transient.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'ready' } }))
  await flushMicrotasks()
  assert.strictEqual(transient.pushPosts.length, 4, 'connection-state ready retries pending push resync')
  assert.strictEqual(transient.pwa.pushFailure, null, 'recovery clears pushFailure')
  assert.strictEqual(transient.pwa.pushFallback, null, 'recovery clears pushFallback')
  assert.strictEqual(transient.sessionStore.has('dsh-pwa-push-fail-shown'), false, 'recovery clears sessionStorage shown flag')

  // 4. Dropping offline while navigator.serviceWorker.ready is pending preserves pending state for next online
  let resolveReady
  const readyWait = mountPushSandbox({
    onLine: true,
    readyPromise: new Promise((resolve) => { resolveReady = resolve }),
  })
  readyWait.win.navigator.onLine = false
  resolveReady(readyWait.fakeReg)
  await flushMicrotasks()
  assert.strictEqual(readyWait.pushPosts.length, 0, 'going offline during serviceWorker.ready must not POST')
  assert.strictEqual(readyWait.pwa.pushFailure, null)
  readyWait.win.navigator.onLine = true
  readyWait.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(readyWait.pushPosts.length, 1, 'online after ready-phase offline drop retries and succeeds')

  // 5. 401 and 403 are treated as authLost (not channel-unreachable) and stop retries
  for (const status of [401, 403]) {
    const authCase = mountPushSandbox({
      onLine: true,
      fetchImpl: async () => new Response('{"error":"unauthorized"}', { status, headers: { 'Content-Type': 'application/json' } }),
    })
    await flushMicrotasks()
    assert.strictEqual(authCase.pushPosts.length, 1)
    assert.strictEqual(authCase.pwa.pushFailure, null, `${status} must not mark channel-unreachable`)
    assert.strictEqual(authCase.pwa.pushFallback, null, `${status} must not activate pushFallback`)
    assert.strictEqual(authCase.doc.getElementById('dsh-pwa-notif-hint'), null, `${status} must not render push failure card`)
    authCase.win.dispatchEvent(new CustomEvent('online'))
    authCase.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
    await flushMicrotasks()
    assert.strictEqual(authCase.pushPosts.length, 1, `${status} must stop further automatic push retries`)
  }

  // dsh-pwa:auth-lost event clears pending resync so later online does not retry
  const authEventCase = mountPushSandbox({ onLine: false })
  await flushMicrotasks()
  authEventCase.win.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
  authEventCase.win.navigator.onLine = true
  authEventCase.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(authEventCase.pushPosts.length, 0, 'dsh-pwa:auth-lost must clear pending push resync')

  // 6. Persistent non-401/403 4xx in auto resyncPush keeps failure mark and single-shot card
  const persistent4xx = mountPushSandbox({
    onLine: true,
    fetchImpl: async () => new Response('{"reason":"bad subscription payload"}', { status: 400, headers: { 'Content-Type': 'application/json' } }),
  })
  await flushMicrotasks()
  assert.strictEqual(persistent4xx.pwa.pushFailure.reason, 'channel-unreachable')
  assert.strictEqual(persistent4xx.pwa.pushFallback.active, true)
  assert.ok(persistent4xx.doc.getElementById('dsh-pwa-notif-hint'), 'persistent 400 still renders failure card')
  assert.strictEqual(persistent4xx.sessionStore.get('dsh-pwa-push-fail-shown'), '1')

  // 7. Manual askPush(true) and subscribe() still report errors immediately when offline or on 503
  const manualOffline = mountPushSandbox({
    onLine: false,
    fetchImpl: async () => { throw new TypeError('Failed to fetch') },
  })
  await flushMicrotasks()
  assert.strictEqual(manualOffline.doc.getElementById('dsh-pwa-notif-hint'), null)
  manualOffline.pwa.askPush(true)
  await flushMicrotasks()
  assert.strictEqual(manualOffline.pwa.pushFailure.reason, 'channel-unreachable', 'manual askPush(true) while offline marks failure')
  assert.ok(manualOffline.doc.getElementById('dsh-pwa-notif-hint'), 'manual askPush(true) while offline renders failure card')

  // When online returns, stale channel-unreachable failure & card from manual attempt are cleared automatically
  manualOffline.win.fetch = async (url, init) => {
    if (url === '/pwa/push/subscribe') manualOffline.pushPosts.push({ url, body: JSON.parse(init.body) })
    return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  manualOffline.win.navigator.onLine = true
  manualOffline.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(manualOffline.pwa.pushFailure, null, 'online recovery clears stale channel-unreachable failure')
  assert.strictEqual(manualOffline.doc.getElementById('dsh-pwa-notif-hint'), null, 'online recovery removes stale failure card')

  const manual503 = mountPushSandbox({
    onLine: true,
    permission: 'granted',
    fetchImpl: async () => new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  })
  await flushMicrotasks()
  assert.strictEqual(manual503.pwa.pushFailure, null, 'auto 503 stayed silent')
  await manual503.pwa.subscribe().then(
    () => assert.fail('manual subscribe() on 503 must reject'),
    (err) => assert.strictEqual(err.pushReason, 'channel-unreachable'),
  )
  assert.strictEqual(manual503.pwa.pushFailure.reason, 'channel-unreachable', 'manual subscribe() on 503 sets pushFailure')
})

test('inject.js: M1 in-flight recovery queueing, M2 bounded backoff & real recovery signals, M3 manual 401/403 feedback, and M4 non-retryable persistent errors', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const flushMicrotasks = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  const mountRichPushSandbox = ({
    onLine = true,
    permission = 'granted',
    requestPermissionResult = 'granted',
    vapid = 'AQIDBA',
    fetchImpl,
    getSubscriptionImpl,
    subscribeImpl,
  } = {}) => {
    const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
    const makeEl = (tag) => {
      const btnListeners = {}
      return {
        tagName: tag,
        id: '',
        innerHTML: '',
        textContent: '',
        attributes: {},
        setAttribute(k, v) { this.attributes[k] = v },
        querySelector(sel) {
          return {
            addEventListener: (ev, fn) => { (btnListeners[`${sel}:${ev}`] ||= []).push(fn) },
          }
        },
        clickButton(sel) {
          const list = btnListeners[`${sel}:click`] || []
          for (const fn of list) fn()
        },
        remove() {
          const list = this.parentNode && this.parentNode.children
          if (list) { const i = list.indexOf(this); if (i >= 0) list.splice(i, 1) }
        },
      }
    }
    const docListeners = {}
    const doc = {
      readyState: 'loading',
      visibilityState: 'visible',
      title: 'DSH',
      documentElement: { dataset: {}, getAttribute: () => null },
      head,
      body,
      createElement: makeEl,
      getElementById: (id) => body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null,
      querySelector: () => null,
      addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn) },
      removeEventListener: (ev, fn) => {
        const list = docListeners[ev]
        if (list) { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1) }
      },
      dispatchEvent: (ev) => {
        const list = docListeners[ev.type] || []
        for (const fn of list) fn(ev)
        return true
      },
    }
    const winListeners = {}
    const sessionStore = new Map()
    const pushPosts = []
    const timers = new Map()
    const swListeners = {}
    let nextTimerId = 1
    const fakeSub = {
      options: { applicationServerKey: new Uint8Array([1, 2, 3, 4]).buffer },
      toJSON: () => ({ endpoint: 'https://push.example.test/sub', keys: { p256dh: 'k', auth: 'a' } }),
    }
    const fakeReg = {
      pushManager: {
        getSubscription: async () => (getSubscriptionImpl ? getSubscriptionImpl() : fakeSub),
        subscribe: async (opts) => (subscribeImpl ? subscribeImpl(opts) : fakeSub),
      },
    }
    class FakeWebSocket {
      constructor(url) {
        this.url = url
        this.readyState = 0
        this._listeners = {}
      }
      addEventListener(ev, fn) {
        (this._listeners[ev] ||= []).push(fn)
      }
      open() {
        this.readyState = 1
        for (const fn of (this._listeners.open || [])) fn()
      }
    }
    FakeWebSocket.CONNECTING = 0
    FakeWebSocket.OPEN = 1
    FakeWebSocket.CLOSING = 2
    FakeWebSocket.CLOSED = 3

    const win = {
      location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '', replace: () => {} },
      matchMedia: (q) => ({ matches: q.includes('standalone') }),
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      sessionStorage: {
        getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
        setItem: (k, v) => { sessionStore.set(k, String(v)) },
        removeItem: (k) => { sessionStore.delete(k) },
      },
      WebSocket: FakeWebSocket,
      PushManager: function () {},
      Notification: {
        permission,
        requestPermission: async () => {
          win.Notification.permission = requestPermissionResult
          return requestPermissionResult
        },
      },
      fetch: async (url, init) => {
        if (url === '/pwa/push/subscribe') {
          pushPosts.push({ url, body: init && init.body ? JSON.parse(init.body) : null })
        }
        if (fetchImpl) return fetchImpl(url, init)
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
      navigator: {
        userAgent: 'Mozilla/5.0 (Linux; Android 14)',
        maxTouchPoints: 0,
        standalone: true,
        onLine,
        serviceWorker: {
          addEventListener: (ev, fn) => { (swListeners[ev] ||= []).push(fn) },
          register: async () => ({ active: { postMessage: () => {} } }),
          ready: Promise.resolve(fakeReg),
        },
      },
      document: doc,
      addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn) },
      dispatchEvent: (ev) => {
        const list = winListeners[ev.type] || []
        for (const fn of list) fn(ev)
        return true
      },
      __DSH_PWA__: { lang: 'en', vapid },
    }
    const sandbox = {
      window: win,
      location: win.location,
      document: doc,
      navigator: win.navigator,
      localStorage: win.localStorage,
      sessionStorage: win.sessionStorage,
      CustomEvent: globalThis.CustomEvent,
      Response,
      URL,
      Date,
      Math,
      Object,
      JSON,
      Promise,
      Uint8Array,
      ArrayBuffer,
      fetch: (...args) => win.fetch(...args),
      setTimeout: (fn, ms) => {
        const id = nextTimerId++
        timers.set(id, { fn, ms })
        return id
      },
      clearTimeout: (id) => { timers.delete(id) },
      setInterval: () => 1,
      clearInterval: () => {},
      atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
      console: { warn: () => {}, log: () => {}, error: () => {} },
    }
    vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
    const runNextBackoffTimer = () => {
      const entry = [...timers.entries()].find(([, t]) => [5000, 15000, 30000, 60000].includes(t.ms))
      if (!entry) return null
      const [id, t] = entry
      timers.delete(id)
      t.fn()
      return t.ms
    }
    const pendingBackoffDelays = () => [...timers.values()].map((t) => t.ms).filter((ms) => [5000, 15000, 30000, 60000].includes(ms))
    const emitSwMessage = (data) => {
      for (const fn of [...(swListeners.message || [])]) fn({ data })
    }
    return { win, pwa: win.__DSH_PWA__, doc, body, pushPosts, sessionStore, timers, runNextBackoffTimer, pendingBackoffDelays, emitSwMessage }
  }

  // ---- M1: Recovery event arriving while a resync request is in-flight ----
  // M1a: offline cold start -> online starts POST #1 (pending) -> reachable arrives -> POST #1 fails 503 -> follow-up POST #2 fires and succeeds
  let resolveFirstM1a
  let m1aCalls = 0
  const m1a = mountRichPushSandbox({
    onLine: false,
    fetchImpl: () => {
      m1aCalls += 1
      if (m1aCalls === 1) {
        return new Promise((resolve) => {
          resolveFirstM1a = () => resolve(new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }))
        })
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    },
  })
  await flushMicrotasks()
  assert.strictEqual(m1a.pushPosts.length, 0)
  m1a.win.navigator.onLine = true
  m1a.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(m1a.pushPosts.length, 1, 'M1a: online starts first POST')
  // Recovery signal arrives BEFORE first POST settles
  m1a.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  await flushMicrotasks()
  assert.strictEqual(m1a.pushPosts.length, 1, 'M1a: in-flight coalescing prevents parallel POST')
  // First POST now fails with 503 -> queued recovery signal triggers follow-up POST #2
  resolveFirstM1a()
  await flushMicrotasks()
  assert.strictEqual(m1a.pushPosts.length, 2, 'M1a: queued recovery triggers follow-up POST after transient 503')
  assert.strictEqual(m1a.pwa.pushFailure, null)
  assert.strictEqual(m1a.pendingBackoffDelays().length, 0, 'M1a: success clears backoff timers')

  // M1b: online cold start (pushResyncPending initially false) -> recovery arrives in-flight -> POST #1 fails 503 -> follow-up POST #2 fires
  let resolveFirstM1b
  let m1bCalls = 0
  const m1b = mountRichPushSandbox({
    onLine: true,
    fetchImpl: () => {
      m1bCalls += 1
      if (m1bCalls === 1) {
        return new Promise((resolve) => {
          resolveFirstM1b = () => resolve(new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }))
        })
      }
      return Promise.resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    },
  })
  await flushMicrotasks()
  assert.strictEqual(m1b.pushPosts.length, 1)
  m1b.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  resolveFirstM1b()
  await flushMicrotasks()
  assert.strictEqual(m1b.pushPosts.length, 2, 'M1b: online boot records recovery while in-flight and retries after 503')

  // M1c: recovery arrives in-flight -> POST #1 succeeds -> consumed without follow-up POST
  let resolveFirstM1c
  const m1c = mountRichPushSandbox({
    onLine: true,
    fetchImpl: () => new Promise((resolve) => {
      resolveFirstM1c = () => resolve(new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } }))
    }),
  })
  await flushMicrotasks()
  m1c.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  resolveFirstM1c()
  await flushMicrotasks()
  assert.strictEqual(m1c.pushPosts.length, 1, 'M1c: successful POST consumes queued recovery with no duplicate POST')

  // M1d: recovery arrives in-flight -> POST #1 fails with 401 or persistent 400 -> NO follow-up POST
  for (const status of [401, 400]) {
    let resolveFirst
    const m1d = mountRichPushSandbox({
      onLine: true,
      fetchImpl: () => new Promise((resolve) => {
        resolveFirst = () => resolve(new Response('{"reason":"bad-subscription"}', { status, headers: { 'Content-Type': 'application/json' } }))
      }),
    })
    await flushMicrotasks()
    m1d.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
    resolveFirst()
    await flushMicrotasks()
    assert.strictEqual(m1d.pushPosts.length, 1, `M1d: status ${status} must not trigger follow-up POST`)
    assert.strictEqual(m1d.pendingBackoffDelays().length, 0, `M1d: status ${status} must not schedule backoff`)
  }

  // ---- M2: Standalone 5xx/network recovery via bounded backoff and real production signals ----
  // M2a: bounded backoff recovers without online event, and caps at 4 retries on continuous 503
  let m2aAttempts = 0
  const m2a = mountRichPushSandbox({
    onLine: true,
    fetchImpl: async () => {
      m2aAttempts += 1
      if (m2aAttempts < 3) return new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } })
      return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
  })
  await flushMicrotasks()
  assert.strictEqual(m2a.pushPosts.length, 1)
  assert.deepStrictEqual(m2a.pendingBackoffDelays(), [5000], 'M2a: first 503 schedules 5s backoff')
  assert.strictEqual(m2a.runNextBackoffTimer(), 5000)
  await flushMicrotasks()
  assert.strictEqual(m2a.pushPosts.length, 2)
  assert.deepStrictEqual(m2a.pendingBackoffDelays(), [15000], 'M2a: second 503 schedules 15s backoff')
  assert.strictEqual(m2a.runNextBackoffTimer(), 15000)
  await flushMicrotasks()
  assert.strictEqual(m2a.pushPosts.length, 3, 'M2a: third attempt succeeds via backoff')
  assert.deepStrictEqual(m2a.pendingBackoffDelays(), [], 'M2a: success clears backoff')

  // Verify bounded backoff stops after 4 retries on continuous 503
  const m2Bound = mountRichPushSandbox({
    onLine: true,
    fetchImpl: async () => new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  })
  await flushMicrotasks()
  const firedDelays = []
  let d
  while ((d = m2Bound.runNextBackoffTimer()) !== null) {
    firedDelays.push(d)
    await flushMicrotasks()
  }
  assert.deepStrictEqual(firedDelays, [5000, 15000, 30000, 60000], 'M2a: backoff is strictly bounded')
  assert.strictEqual(m2Bound.pushPosts.length, 5, 'M2a: 1 initial + 4 bounded retries')

  // M2b: offline pauses backoff and auth-lost stops backoff
  const m2Offline = mountRichPushSandbox({
    onLine: true,
    fetchImpl: async () => new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  })
  await flushMicrotasks()
  assert.deepStrictEqual(m2Offline.pendingBackoffDelays(), [5000])
  m2Offline.win.navigator.onLine = false
  m2Offline.win.dispatchEvent(new CustomEvent('offline'))
  assert.deepStrictEqual(m2Offline.pendingBackoffDelays(), [], 'M2b: offline pauses backoff timer')

  const m2Auth = mountRichPushSandbox({
    onLine: true,
    fetchImpl: async () => new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } }),
  })
  await flushMicrotasks()
  assert.deepStrictEqual(m2Auth.pendingBackoffDelays(), [5000])
  m2Auth.win.dispatchEvent(new CustomEvent('dsh-pwa:auth-lost'))
  assert.deepStrictEqual(m2Auth.pendingBackoffDelays(), [], 'M2b: auth-lost cancels backoff timer')

  // M2c: real production recovery signals (same-origin WS open, direct, visibilitychange, pageshow)
  const recoveryTriggers = [
    ['same-origin WebSocket open', (ctx) => {
      const ws = new ctx.win.WebSocket('wss://d.example/ws')
      ws.open()
    }],
    ['connection-state direct', (ctx) => {
      ctx.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct' } }))
    }],
    ['visibilitychange visible', (ctx) => {
      ctx.doc.visibilityState = 'hidden'
      ctx.doc.dispatchEvent(new CustomEvent('visibilitychange'))
      ctx.doc.visibilityState = 'visible'
      ctx.doc.dispatchEvent(new CustomEvent('visibilitychange'))
    }],
    ['pageshow', (ctx) => {
      ctx.win.dispatchEvent(new CustomEvent('pageshow'))
    }],
  ]
  for (const [label, trigger] of recoveryTriggers) {
    let calls = 0
    const ctx = mountRichPushSandbox({
      onLine: true,
      fetchImpl: async () => {
        calls += 1
        if (calls === 1) return new Response('{"error":"unavailable"}', { status: 503, headers: { 'Content-Type': 'application/json' } })
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    await flushMicrotasks()
    assert.strictEqual(ctx.pushPosts.length, 1, `M2c (${label}): initial 503`)
    trigger(ctx)
    await flushMicrotasks()
    assert.strictEqual(ctx.pushPosts.length, 2, `M2c (${label}): recovers pending push resync`)
    assert.deepStrictEqual(ctx.pendingBackoffDelays(), [], `M2c (${label}): clears backoff after recovery`)
  }

  // M2d: integrated production inject.js + direct-client.js + ice-url-utils.cjs under virtual clock:
  // continuous 503 with direct-client road-b fallback loops must NOT reset push backoff budget
  {
    const iceUtilsSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'ice-url-utils.cjs'), 'utf8')
    const directSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'direct-client.js'), 'utf8')
    const mountIntegratedPushDirect = ({
      permission = 'granted',
      requestPermissionResult = 'granted',
      fetchImpl,
      autoConnectDirect = true,
    } = {}) => {
      let nowMs = 1_700_000_000_000
      let nextTimerId = 1
      const timers = new Map()
      const winListeners = {}
      const docListeners = {}
      const swListeners = {}
      const pushPosts = []
      const directFetches = []
      const roadBEvents = []
      const authLostEvents = []
      const locationReplaces = []
      const localStore = new Map()
      const sessionStore = new Map()
      const makeEl = (tag) => {
        const attrs = new Map()
        const el = {
          tagName: String(tag || 'div').toUpperCase(),
          id: '',
          innerHTML: '',
          textContent: '',
          style: {},
          className: '',
          children: [],
          parentNode: null,
          listeners: {},
          setAttribute: (k, v) => { attrs.set(String(k), String(v)) },
          getAttribute: (k) => attrs.has(String(k)) ? attrs.get(String(k)) : null,
          addEventListener: (ev, fn) => { (el.listeners[ev] ||= []).push(fn) },
          removeEventListener: (ev, fn) => {
            if (!el.listeners[ev]) return
            el.listeners[ev] = el.listeners[ev].filter((f) => f !== fn)
          },
          appendChild: (c) => { c.parentNode = el; el.children.push(c); return c },
          remove: () => {
            if (el.parentNode) {
              el.parentNode.children = el.parentNode.children.filter((c) => c !== el)
              el.parentNode = null
            }
          },
          contains: () => false,
          querySelector: (sel) => {
            if (sel === '[data-act="on"]' || sel === '[data-act="off"]') {
              return {
                addEventListener: (ev, fn) => { (el.listeners[sel + ':' + ev] ||= []).push(fn) },
              }
            }
            return null
          },
          clickButton: (sel) => {
            for (const fn of (el.listeners[sel + ':click'] || [])) fn({})
          },
        }
        return el
      }
      const body = makeEl('body')
      const head = makeEl('head')
      const doc = {
        readyState: 'complete',
        visibilityState: 'visible',
        body,
        head,
        documentElement: makeEl('html'),
        activeElement: null,
        createElement: makeEl,
        getElementById: (id) => body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null,
        querySelector: () => null,
        addEventListener: (ev, fn) => { (docListeners[ev] ||= []).push(fn) },
        removeEventListener: (ev, fn) => {
          if (!docListeners[ev]) return
          docListeners[ev] = docListeners[ev].filter((f) => f !== fn)
        },
        dispatchEvent: (ev) => {
          for (const fn of [...(docListeners[ev.type] || [])]) fn(ev)
          return true
        },
      }
      const fakeSub = { endpoint: 'https://push.example/sub/int', toJSON: () => ({ endpoint: 'https://push.example/sub/int' }) }
      const fakeReg = {
        pushManager: {
          getSubscription: async () => fakeSub,
          subscribe: async () => fakeSub,
        },
      }
      class FakeWS {
        constructor(url) {
          this.url = url
          this.readyState = 0
          this.listeners = {}
        }
        addEventListener(ev, fn) { (this.listeners[ev] ||= []).push(fn) }
        send() {}
        close() { this.readyState = 3 }
        open() {
          this.readyState = 1
          for (const fn of (this.listeners.open || [])) fn({})
        }
      }
      FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3
      class FakeRTCPeerConnection {
        constructor() {
          this.iceConnectionState = 'new'
          this.connectionState = 'new'
          this.iceGatheringState = 'new'
          this.localDescription = null
          this.onicecandidate = null
          this.onicegatheringstatechange = null
          this.oniceconnectionstatechange = null
          this.onconnectionstatechange = null
        }
        createDataChannel() {
          return {
            readyState: 'connecting',
            bufferedAmount: 0,
            close() { this.readyState = 'closed' },
            send() {},
          }
        }
        async createOffer() { return { type: 'offer', sdp: 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n' } }
        async setLocalDescription(desc) {
          this.localDescription = desc
          this.iceGatheringState = 'complete'
          if (typeof this.onicecandidate === 'function') this.onicecandidate({ candidate: null })
          if (typeof this.onicegatheringstatechange === 'function') this.onicegatheringstatechange()
        }
        async setRemoteDescription() {}
        async addIceCandidate() {}
        close() { this.connectionState = 'closed'; this.iceConnectionState = 'closed' }
      }
      const VirtualDate = class extends Date {
        constructor(...args) {
          super(...(args.length ? args : [nowMs]))
        }
        static now() { return nowMs }
      }
      const win = {
        location: { origin: 'https://d.example', host: 'd.example', protocol: 'https:', pathname: '/', search: '', hash: '', replace: (u) => { locationReplaces.push(u) } },
        matchMedia: () => ({ matches: false }),
        PushManager: function () {},
        WebSocket: FakeWS,
        RTCPeerConnection: FakeRTCPeerConnection,
        AbortController: globalThis.AbortController,
        localStorage: {
          getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
          setItem: (k, v) => { localStore.set(k, String(v)) },
          removeItem: (k) => { localStore.delete(k) },
        },
        sessionStorage: {
          getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
          setItem: (k, v) => { sessionStore.set(k, String(v)) },
          removeItem: (k) => { sessionStore.delete(k) },
        },
        Notification: {
          permission,
          requestPermission: async () => {
            win.Notification.permission = requestPermissionResult
            return requestPermissionResult
          },
        },
        fetch: async (url, init) => {
          const u = String(url)
          if (u === '/pwa/push/subscribe') pushPosts.push({ url: u, at: nowMs })
          if (u.startsWith('/pwa/direct/')) directFetches.push({ url: u, at: nowMs })
          return fetchImpl(u, init)
        },
        navigator: {
          userAgent: 'Mozilla/5.0 (Linux; Android 14)',
          maxTouchPoints: 0,
          standalone: true,
          onLine: true,
          serviceWorker: {
            addEventListener: (ev, fn) => { (swListeners[ev] ||= []).push(fn) },
            register: async () => ({ active: { postMessage: () => {} } }),
            ready: Promise.resolve(fakeReg),
          },
        },
        document: doc,
        addEventListener: (ev, fn) => { (winListeners[ev] ||= []).push(fn) },
        removeEventListener: (ev, fn) => {
          if (!winListeners[ev]) return
          winListeners[ev] = winListeners[ev].filter((f) => f !== fn)
        },
        dispatchEvent: (ev) => {
          if (ev.type === 'dsh-pwa:connection-state' && ev.detail && ev.detail.phase === 'road-b') {
            roadBEvents.push({ at: nowMs, reason: ev.detail.reason })
          }
          if (ev.type === 'dsh-pwa:auth-lost') authLostEvents.push(nowMs)
          for (const fn of [...(winListeners[ev.type] || [])]) fn(ev)
          return true
        },
        __DSH_PWA__: {
          lang: 'en',
          vapid: 'AQIDBA',
          hosted: { direct: true, stunServers: ['stun:stun.example:3478'] },
        },
      }
      const sandbox = {
        window: win,
        self: win,
        location: win.location,
        document: doc,
        navigator: win.navigator,
        localStorage: win.localStorage,
        sessionStorage: win.sessionStorage,
        RTCPeerConnection: FakeRTCPeerConnection,
        AbortController: globalThis.AbortController,
        CustomEvent: globalThis.CustomEvent,
        Response,
        Headers,
        URL,
        Date: VirtualDate,
        Math,
        Object,
        JSON,
        Promise,
        Uint8Array,
        ArrayBuffer,
        fetch: (...args) => win.fetch(...args),
        setTimeout: (fn, ms) => {
          const id = nextTimerId++
          const delay = Math.max(0, Number(ms) || 0)
          timers.set(id, { fn, due: nowMs + delay, ms: delay })
          return id
        },
        clearTimeout: (id) => { timers.delete(id) },
        setInterval: () => 1,
        clearInterval: () => {},
        atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
        console: { warn: () => {}, log: () => {}, error: () => {} },
      }
      const ctx = vm.createContext(sandbox)
      vm.runInContext(injectSrc, ctx, { filename: 'inject.js' })
      vm.runInContext(iceUtilsSrc, ctx, { filename: 'ice-url-utils.cjs' })
      if (autoConnectDirect) {
        vm.runInContext(directSrc, ctx, { filename: 'direct-client.js' })
      }
      const advanceTime = async (deltaMs) => {
        const target = nowMs + deltaMs
        for (let guard = 0; guard < 500; guard += 1) {
          await flushMicrotasks()
          let nextId = null
          let nextTimer = null
          for (const [id, t] of timers.entries()) {
            if (t.due <= target && (!nextTimer || t.due < nextTimer.due)) {
              nextId = id
              nextTimer = t
            }
          }
          if (!nextTimer) break
          timers.delete(nextId)
          nowMs = nextTimer.due
          nextTimer.fn()
        }
        nowMs = target
        await flushMicrotasks()
      }
      const emitSwMessage = (data) => {
        for (const fn of [...(swListeners.message || [])]) fn({ data })
      }
      return {
        win,
        pwa: win.__DSH_PWA__,
        doc,
        pushPosts,
        directFetches,
        roadBEvents,
        authLostEvents,
        locationReplaces,
        advanceTime,
        emitSwMessage,
      }
    }

    // Continuous 503 from hosted gateway (desktop offline, phone online)
    let serverRecovered = false
    const int503 = mountIntegratedPushDirect({
      permission: 'granted',
      fetchImpl: async (url) => {
        if (serverRecovered && url === '/pwa/push/subscribe') {
          return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
        }
        return new Response('{"ok":false,"reason":"gateway-503"}', { status: 503, headers: { 'Content-Type': 'application/json' } })
      },
    })
    await int503.advanceTime(120_000)
    assert.ok(int503.roadBEvents.length >= 4, `M2d: direct-client emitted repeated road-b fallbacks (got ${int503.roadBEvents.length})`)
    assert.strictEqual(int503.pushPosts.length, 5, 'M2d: push POSTs stay strictly capped at 5 after 120s despite direct-client road-b loops')
    await int503.advanceTime(180_000) // total 300s
    assert.strictEqual(int503.pushPosts.length, 5, 'M2d: push POSTs stay strictly capped at 5 after 300s with no recovery')

    // Once a genuine recovery signal arrives (direct channel open), push resync recovers cleanly
    serverRecovered = true
    int503.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct', reason: 'channel-open' } }))
    await flushMicrotasks()
    assert.strictEqual(int503.pushPosts.length, 6, 'M2d: real direct recovery signal still resumes pending push resync')

    // ---- M3d: Integrated inject.js + direct-client.js background resume & auth-lost orderings ----
    // Helper: simulate page resumed from background where direct-client triggers ICE handshake and user clicks Enable
    const runAuthRaceCase = async (ordering) => {
      let resolveIce
      let resolveSub
      const iceReady = new Promise((r) => { resolveIce = r })
      const subReady = new Promise((r) => { resolveSub = r })
      const race = mountIntegratedPushDirect({
        permission: 'default',
        requestPermissionResult: 'granted',
        fetchImpl: (url) => {
          if (url === '/pwa/direct/ice') {
            return iceReady.then(() => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
          }
          if (url === '/pwa/push/subscribe') {
            return subReady.then(() => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
          }
          return Promise.resolve(new Response('{"ok":false}', { status: 401, headers: { 'Content-Type': 'application/json' } }))
        },
      })
      await flushMicrotasks()
      race.pwa.askPush(true)
      const promptCard = race.doc.getElementById('dsh-pwa-notif-hint')
      assert.ok(promptCard, `M3d (${ordering}): prompt card rendered`)

      if (ordering === 'subscribe-first') {
        promptCard.clickButton('[data-act="on"]')
        await flushMicrotasks()
        resolveSub()
        await flushMicrotasks()
        resolveIce()
        await flushMicrotasks()
      } else if (ordering === 'ice-first-while-sub-in-flight') {
        promptCard.clickButton('[data-act="on"]')
        await flushMicrotasks()
        assert.strictEqual(race.pushPosts.length, 1, 'M3d (ice-first-while-sub-in-flight): subscribe POST is in-flight')
        resolveIce()
        await flushMicrotasks()
        assert.strictEqual(race.pwa.authLost, true, 'M3d (ice-first-while-sub-in-flight): direct-client set pwa.authLost = true')
        assert.strictEqual(race.authLostEvents.length, 0, 'M3d (ice-first-while-sub-in-flight): direct-client did not emit SW auth-lost event')
        assert.strictEqual(race.locationReplaces.length, 0, 'M3d (ice-first-while-sub-in-flight): direct-client did not redirect')
        resolveSub()
        await flushMicrotasks()
      } else if (ordering === 'ice-before-click') {
        resolveIce()
        await flushMicrotasks()
        assert.strictEqual(race.pwa.authLost, true, 'M3d (ice-before-click): direct-client set pwa.authLost = true before click')
        assert.strictEqual(race.authLostEvents.length, 0, 'M3d (ice-before-click): no SW auth-lost event emitted')
        promptCard.clickButton('[data-act="on"]')
        await flushMicrotasks()
      } else if (ordering === 'sw-auth-lost-before-click') {
        race.emitSwMessage({ type: 'dsh-pwa-auth-lost' })
        await flushMicrotasks()
        assert.strictEqual(race.authLostEvents.length, 1, 'M3d (sw-auth-lost-before-click): SW auth-lost event emitted')
        promptCard.clickButton('[data-act="on"]')
        await flushMicrotasks()
      } else if (ordering === 'sw-auth-lost-while-sub-in-flight') {
        promptCard.clickButton('[data-act="on"]')
        await flushMicrotasks()
        assert.strictEqual(race.pushPosts.length, 1)
        race.emitSwMessage({ type: 'dsh-pwa-auth-lost' })
        await flushMicrotasks()
        resolveSub()
        await flushMicrotasks()
      }
      return race
    }

    const r1 = await runAuthRaceCase('subscribe-first')
    assert.strictEqual(r1.pushPosts.length, 1, 'M3d (subscribe-first): 1 POST')
    const c1 = r1.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(c1 && /pairing has expired/i.test(c1.innerHTML), 'M3d (subscribe-first): shows pairing-expired card')

    const r2 = await runAuthRaceCase('ice-first-while-sub-in-flight')
    assert.strictEqual(r2.pushPosts.length, 1, 'M3d (ice-first-while-sub-in-flight): 1 POST')
    const c2 = r2.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(c2 && /pairing has expired/i.test(c2.innerHTML), 'M3d (ice-first-while-sub-in-flight): still shows pairing-expired card despite direct-client pwa.authLost')

    const r3 = await runAuthRaceCase('ice-before-click')
    assert.strictEqual(r3.pushPosts.length, 0, 'M3d (ice-before-click): 0 POSTs after direct-client authLost')
    const c3 = r3.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(c3 && /pairing has expired/i.test(c3.innerHTML), 'M3d (ice-before-click): still shows pairing-expired card on manual click')

    // Also verify manual askPush(true) when permission is already granted after direct-client stopForAuthLost()
    const grantedIceFirst = mountIntegratedPushDirect({
      permission: 'granted',
      fetchImpl: async (url) => {
        if (url === '/pwa/direct/ice') return new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } })
        return new Response('{"ok":true}', { status: 200, headers: { 'Content-Type': 'application/json' } })
      },
    })
    await flushMicrotasks()
    const postsBeforeManual = grantedIceFirst.pushPosts.length
    assert.strictEqual(grantedIceFirst.pwa.authLost, true)
    grantedIceFirst.pwa.askPush(true)
    await flushMicrotasks()
    assert.strictEqual(grantedIceFirst.pushPosts.length, postsBeforeManual, 'M3d (granted askPush after ICE 401): 0 extra POSTs')
    const grantedCard = grantedIceFirst.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(grantedCard && /pairing has expired/i.test(grantedCard.innerHTML), 'M3d (granted askPush after ICE 401): shows pairing-expired card')

    const rSwBefore = await runAuthRaceCase('sw-auth-lost-before-click')
    assert.strictEqual(rSwBefore.pushPosts.length, 0, 'M3d (sw-auth-lost-before-click): 0 POSTs')
    assert.strictEqual(rSwBefore.doc.getElementById('dsh-pwa-notif-hint'), null, 'M3d (sw-auth-lost-before-click): no duplicate push card when SW took over')

    const rSwInFlight = await runAuthRaceCase('sw-auth-lost-while-sub-in-flight')
    assert.strictEqual(rSwInFlight.pushPosts.length, 1, 'M3d (sw-auth-lost-while-sub-in-flight): 1 in-flight POST')
    assert.strictEqual(rSwInFlight.doc.getElementById('dsh-pwa-notif-hint'), null, 'M3d (sw-auth-lost-while-sub-in-flight): no duplicate push card when SW took over in-flight')
  }

  // ---- M3: Manual subscribe / button click / askPush(true) on 401/403 ----
  for (const status of [401, 403]) {
    // M3a: real button click flow ("Enable" button)
    const btnCase = mountRichPushSandbox({
      onLine: true,
      permission: 'default',
      requestPermissionResult: 'granted',
      fetchImpl: async () => new Response('{"error":"unauthorized"}', { status, headers: { 'Content-Type': 'application/json' } }),
    })
    btnCase.pwa.pushFailure = { reason: 'channel-unreachable', at: 1 }
    btnCase.pwa.pushFallback = { active: true, reason: 'channel-unreachable' }
    btnCase.pwa.askPush(true)
    const promptCard = btnCase.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(promptCard, `M3a (${status}): prompt card rendered`)
    promptCard.clickButton('[data-act="on"]')
    await flushMicrotasks()
    assert.strictEqual(btnCase.pushPosts.length, 1)
    assert.strictEqual(btnCase.pwa.pushFailure, null, `M3a (${status}): clears stale channel-unreachable pushFailure`)
    assert.strictEqual(btnCase.pwa.pushFallback, null, `M3a (${status}): clears stale pushFallback`)
    const authCard = btnCase.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(authCard, `M3a (${status}): renders auth-lost feedback card`)
    assert.match(authCard.innerHTML, /pairing has expired/i, `M3a (${status}): card explains pairing/auth expiry`)
    assert.doesNotMatch(authCard.innerHTML, /Cannot reach the push channel/i, `M3a (${status}): card does not show misleading channel error`)
    // Subsequent online does not retry automatically
    btnCase.win.dispatchEvent(new CustomEvent('online'))
    await flushMicrotasks()
    assert.strictEqual(btnCase.pushPosts.length, 1, `M3a (${status}): auto retry remains stopped after 401/403`)

    // Direct subscribe() rejects with err.authLost = true when SW has not taken over
    const directSub = mountRichPushSandbox({
      onLine: true,
      permission: 'granted',
      fetchImpl: async () => new Response('{"error":"unauthorized"}', { status, headers: { 'Content-Type': 'application/json' } }),
    })
    await flushMicrotasks()
    await directSub.pwa.subscribe().then(
      () => assert.fail(`M3a (${status}): direct subscribe() must reject on ${status}`),
      (err) => {
        assert.strictEqual(err.authLost, true)
        assert.strictEqual(err.status, status)
      },
    )

    // M3b: manual askPush(true) when permission is already granted
    const askManual = mountRichPushSandbox({
      onLine: true,
      permission: 'granted',
      fetchImpl: async () => new Response('{"error":"unauthorized"}', { status, headers: { 'Content-Type': 'application/json' } }),
    })
    await flushMicrotasks()
    assert.strictEqual(askManual.doc.getElementById('dsh-pwa-notif-hint'), null, `M3b (${status}): auto resync stayed silent`)
    askManual.pwa.pushFailure = { reason: 'channel-unreachable', at: 1 }
    askManual.pwa.pushFallback = { active: true, reason: 'channel-unreachable' }
    askManual.pwa.askPush(true)
    await flushMicrotasks()
    assert.strictEqual(askManual.pwa.pushFailure, null, `M3b (${status}): manual askPush(true) clears stale channel-unreachable`)
    assert.strictEqual(askManual.pwa.pushFallback, null, `M3b (${status}): manual askPush(true) clears stale pushFallback`)
    const manualAuthCard = askManual.doc.getElementById('dsh-pwa-notif-hint')
    assert.ok(manualAuthCard && /pairing has expired/i.test(manualAuthCard.innerHTML), `M3b (${status}): manual askPush(true) shows auth-lost card`)
  }

  // M3c: when real SW dsh-pwa-auth-lost has already taken over, manual subscribe() / askPush(true) avoid duplicate card
  const swAuthTakenOver = mountRichPushSandbox({
    onLine: true,
    permission: 'granted',
    fetchImpl: async () => new Response('{"error":"unauthorized"}', { status: 401, headers: { 'Content-Type': 'application/json' } }),
  })
  swAuthTakenOver.doc.readyState = 'interactive'
  swAuthTakenOver.doc.dispatchEvent(new CustomEvent('readystatechange'))
  await flushMicrotasks()
  swAuthTakenOver.emitSwMessage({ type: 'dsh-pwa-auth-lost' })
  const subRes = await swAuthTakenOver.pwa.subscribe()
  assert.strictEqual(subRes, null, 'M3c: subscribe() resolves null when real SW auth-lost is active')
  swAuthTakenOver.pwa.askPush(true)
  await flushMicrotasks()
  assert.strictEqual(swAuthTakenOver.doc.getElementById('dsh-pwa-notif-hint'), null, 'M3c: no duplicate push card when real SW auth-lost is active')

  // ---- M4: Persistent/deterministic failures do not auto-retry or re-pop cards ----
  // M4a: 400 bad-subscription & 429 too-many-subscriptions do not retry on online/direct/reachable/pageshow/visibilitychange
  for (const [status, reason] of [[400, 'bad-subscription'], [429, 'too-many-subscriptions']]) {
    const pCase = mountRichPushSandbox({
      onLine: true,
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, reason }), { status, headers: { 'Content-Type': 'application/json' } }),
    })
    await flushMicrotasks()
    assert.strictEqual(pCase.pushPosts.length, 1)
    assert.strictEqual(pCase.pwa.pushFailure.reason, 'channel-unreachable')
    assert.deepStrictEqual(pCase.pendingBackoffDelays(), [], `M4a (${status}): no backoff scheduled`)
    pCase.win.dispatchEvent(new CustomEvent('online'))
    pCase.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct' } }))
    pCase.win.dispatchEvent(new CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
    pCase.win.dispatchEvent(new CustomEvent('pageshow'))
    pCase.doc.dispatchEvent(new CustomEvent('visibilitychange'))
    await flushMicrotasks()
    assert.strictEqual(pCase.pushPosts.length, 1, `M4a (${status}): persistent ${status} must not auto-retry on recovery events`)
  }

  // M4b: manual 400 -> dismiss card -> online must NOT retry or re-pop the card
  const manual400 = mountRichPushSandbox({
    onLine: true,
    permission: 'default',
    requestPermissionResult: 'granted',
    fetchImpl: async () => new Response('{"ok":false,"reason":"bad-subscription"}', { status: 400, headers: { 'Content-Type': 'application/json' } }),
  })
  manual400.pwa.askPush(true)
  manual400.doc.getElementById('dsh-pwa-notif-hint').clickButton('[data-act="on"]')
  await flushMicrotasks()
  assert.strictEqual(manual400.pushPosts.length, 1)
  const errCard400 = manual400.doc.getElementById('dsh-pwa-notif-hint')
  assert.ok(errCard400, 'M4b: manual 400 shows error card')
  errCard400.remove()
  assert.strictEqual(manual400.doc.getElementById('dsh-pwa-notif-hint'), null)
  manual400.win.dispatchEvent(new CustomEvent('online'))
  manual400.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct' } }))
  await flushMicrotasks()
  assert.strictEqual(manual400.pushPosts.length, 1, 'M4b: manual 400 must not auto-retry on online/direct')
  assert.strictEqual(manual400.doc.getElementById('dsh-pwa-notif-hint'), null, 'M4b: dismissed 400 card must not re-pop on online')

  // M4c: offline cold start -> online -> deterministic InvalidStateError clears pending and does not retry
  let invalidStateCalls = 0
  const offlineToVapid = mountRichPushSandbox({
    onLine: false,
    getSubscriptionImpl: async () => null,
    subscribeImpl: async () => {
      invalidStateCalls += 1
      const err = new Error('A subscription with a different applicationServerKey already exists.')
      err.name = 'InvalidStateError'
      throw err
    },
  })
  await flushMicrotasks()
  assert.strictEqual(invalidStateCalls, 0, 'M4c: offline cold start defers subscribe')
  offlineToVapid.win.navigator.onLine = true
  offlineToVapid.win.dispatchEvent(new CustomEvent('online'))
  await flushMicrotasks()
  assert.strictEqual(invalidStateCalls, 1)
  assert.strictEqual(offlineToVapid.pwa.pushFailure.reason, 'vapid-invalid')
  assert.deepStrictEqual(offlineToVapid.pendingBackoffDelays(), [], 'M4c: InvalidStateError schedules no backoff')
  offlineToVapid.win.dispatchEvent(new CustomEvent('online'))
  offlineToVapid.win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase: 'direct' } }))
  await flushMicrotasks()
  assert.strictEqual(invalidStateCalls, 1, 'M4c: deterministic InvalidStateError must clear pending and not retry on recovery')
})

test('WebPush: pushSendHandler preserves sanitized tag, sessionId, and relative url while blocking open redirects', async () => {
  const crypto = require('node:crypto')
  const decryptAes128Gcm = (ciphertext, receiverPriv, receiverPubRaw, authSecret) => {
    const salt = ciphertext.subarray(0, 16)
    const idLen = ciphertext[20]
    const senderPubRaw = ciphertext.subarray(21, 21 + idLen)
    const encrypted = ciphertext.subarray(21 + idLen)
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.setPrivateKey(receiverPriv)
    const sharedSecret = ecdh.computeSecret(senderPubRaw)
    const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), receiverPubRaw, senderPubRaw])
    const ikm = Buffer.from(crypto.hkdfSync('sha256', sharedSecret, authSecret, keyInfo, 32))
    const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
    const nonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
    const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce)
    decipher.setAuthTag(encrypted.subarray(encrypted.length - 16))
    const plain = Buffer.concat([decipher.update(encrypted.subarray(0, encrypted.length - 16)), decipher.final()])
    let end = plain.length
    while (end > 0 && plain[end - 1] === 0) end -= 1
    assert.strictEqual(plain[end - 1], 2, 'RFC 8291 delimiter byte')
    return JSON.parse(plain.subarray(0, end - 1).toString('utf8'))
  }

  const push201 = await startMockPushService(201)
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port, { LAN_GATE_ALLOW_HTTP_PUSH: '1' })
  const port = await gw.ready
  try {
    const { cookie } = await pairDevice(port)
    const ecdh = crypto.createECDH('prime256v1')
    ecdh.generateKeys()
    const auth = crypto.randomBytes(16)
    const sub = {
      endpoint: `http://127.0.0.1:${push201.port}/push/routing-test`,
      keys: {
        p256dh: ecdh.getPublicKey().toString('base64url'),
        auth: auth.toString('base64url'),
      },
    }
    const subRes = await request(port, { method: 'POST', path: '/pwa/push/subscribe', headers: { ...REMOTE_HEADERS, cookie }, body: { subscription: sub } })
    assert.strictEqual(subRes.status, 200)

    const sendOk = await request(port, {
      method: 'POST',
      path: '/pwa/push/send',
      body: {
        title: 'Approval needed',
        body: 'bash needs approval',
        tag: 'dsh-approval-sess-7',
        sessionId: 'sess-7',
        url: '/?session=sess-7',
      },
    })
    assert.strictEqual(sendOk.status, 200)
    const payload1 = decryptAes128Gcm(push201.captured[0].body, ecdh.getPrivateKey(), ecdh.getPublicKey(), auth)
    assert.strictEqual(payload1.tag, 'dsh-approval-sess-7')
    assert.deepStrictEqual(payload1.data, { url: '/?session=sess-7', sessionId: 'sess-7' })

    const sendBadUrl = await request(port, {
      method: 'POST',
      path: '/pwa/push/send',
      body: {
        title: 'Redirect test',
        body: 'bad url',
        tag: 'dsh-question-sess-8',
        sessionId: 'sess-8',
        url: 'https://evil.example/steal',
      },
    })
    assert.strictEqual(sendBadUrl.status, 200)
    const payload2 = decryptAes128Gcm(push201.captured[1].body, ecdh.getPrivateKey(), ecdh.getPublicKey(), auth)
    assert.strictEqual(payload2.tag, 'dsh-question-sess-8')
    assert.deepStrictEqual(payload2.data, { url: '/', sessionId: 'sess-8' })

    const sendProtoRel = await request(port, {
      method: 'POST',
      path: '/pwa/push/send',
      body: {
        title: 'Proto-rel test',
        url: '//evil.example/steal',
      },
    })
    assert.strictEqual(sendProtoRel.status, 200)
    const payload3 = decryptAes128Gcm(push201.captured[2].body, ecdh.getPrivateKey(), ecdh.getPublicKey(), auth)
    assert.deepStrictEqual(payload3.data, { url: '/' })
  } finally {
    await stopAll(target, gw.child)
    await new Promise((resolve) => push201.server.close(resolve))
  }
})

test('inject.js re-sends dsh-pwa-vapid to readyReg.active after service worker ready', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
  const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
  const makeEl = (tag) => ({
    tagName: tag,
    id: '',
    innerHTML: '',
    textContent: '',
    style: {},
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = v },
    querySelector() { return null },
    addEventListener() {},
    remove() {},
  })
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    title: 'DSH',
    documentElement: { dataset: {}, getAttribute: () => null },
    head,
    body,
    createElement: makeEl,
    getElementById: (id) => body.children.find((c) => c.id === id) || head.children.find((c) => c.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
  }
  const registeredPosts = []
  const readyPosts = []
  const registeringWorker = { postMessage: (m) => registeredPosts.push(m) }
  const activeWorker = { postMessage: (m) => readyPosts.push(m) }
  const swListeners = {}
  const win = {
    location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '' },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    fetch: async () => new Response('{}', { status: 200 }),
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      maxTouchPoints: 0,
      onLine: true,
      serviceWorker: {
        addEventListener: (ev, fn) => { swListeners[ev] = fn },
        register: async () => ({ active: null, waiting: null, installing: registeringWorker }),
        ready: Promise.resolve({ active: activeWorker }),
      },
    },
    document: doc,
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'en', vapid: 'AQIDBA' },
  }
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    Uint8Array,
    ArrayBuffer,
    fetch: (...args) => win.fetch(...args),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    console,
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  assert.ok(registeredPosts.some((m) => m.type === 'dsh-pwa-vapid' && m.vapid === 'AQIDBA'), 'register path posts vapid to installing worker')
  assert.ok(readyPosts.some((m) => m.type === 'dsh-pwa-vapid' && m.vapid === 'AQIDBA'), 'ready path re-posts vapid to active worker')
})

test('MF-2 gateway WebView detection covers overseas WebViews, wv and xhs word boundary without iOS PWA false positives', async () => {
  const target = await startMockTarget(0)
  const gw = startGateway(0, target.address().port)
  const port = await gw.ready
  const webviews = [
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS]',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 FBAV/450.0.0.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 350.0.0.0',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Line/15.0.0',
    'Mozilla/5.0 (Linux; Android 14; Pixel 7 Build/AP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36',
  ]
  try {
    for (const ua of webviews) {
      const r = await request(port, {
        path: '/',
        headers: { ...REMOTE_HEADERS, 'user-agent': ua, accept: 'text/html', 'accept-language': 'zh-CN,zh;q=0.9' },
      })
      assert.equal(r.status, 200, `WebView ${ua} gets escape page`)
      assert.match(r.body, /<h1>请改用系统浏览器打开<\/h1>/)
    }
    for (const ua of [
      'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36 ExampleXhsClient/1.0',
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    ]) {
      const r = await request(port, {
        path: '/',
        headers: { ...REMOTE_HEADERS, 'user-agent': ua, accept: 'text/html' },
      })
      assert.equal(r.status, 401, `${ua} is not blocked as a WebView`)
      assert.doesNotMatch(r.body, /<h1>请改用系统浏览器打开<\/h1>/)
    }
  } finally {
    await stopAll(target, gw.child)
  }
})

test('MF-4 inject.js stops automatic push resync after auth-lost received before serviceWorker.ready resolves', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const body = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
  const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this; return el } }
  const makeEl = (tag) => ({
    tagName: String(tag || 'DIV').toUpperCase(),
    id: '',
    innerHTML: '',
    textContent: '',
    style: {},
    attributes: {},
    setAttribute(k, v) { this.attributes[k] = String(v) },
    getAttribute() { return null },
    querySelector() { return null },
    addEventListener() {},
    remove() {},
  })
  const docListeners = {}
  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    title: 'DSH',
    documentElement: { dataset: {}, getAttribute: () => null },
    head,
    body,
    createElement: makeEl,
    getElementById: (id) => body.children.find((c) => c.id === id) || null,
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (t, fn) => { (docListeners[t] ||= []).push(fn) },
  }
  const swListeners = {}
  const pushFetches = []
  const replaced = []
  let resolveReady
  const readyPromise = new Promise((resolve) => { resolveReady = resolve })
  const win = {
    location: { origin: 'https://d.example', host: 'd.example', href: 'https://d.example/', pathname: '/', search: '', replace: (u) => replaced.push(u) },
    matchMedia: () => ({ matches: false }),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    PushManager: function PushManager() {},
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    fetch: async (url) => {
      if (String(url).includes('/pwa/push/subscribe')) pushFetches.push(String(url))
      return { ok: true, status: 200, json: async () => ({ ok: true }), text: async () => '{}' }
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14)',
      maxTouchPoints: 0,
      onLine: true,
      language: 'en',
      standalone: false,
      serviceWorker: {
        addEventListener: (ev, fn) => { swListeners[ev] = fn },
        register: async () => ({}),
        ready: readyPromise,
      },
    },
    document: doc,
    addEventListener: () => {},
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'en', vapid: 'AQIDBA' },
  }
  const sandbox = {
    window: win,
    location: win.location,
    document: doc,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    CustomEvent: globalThis.CustomEvent,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    Uint8Array,
    ArrayBuffer,
    fetch: (...args) => win.fetch(...args),
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    atob: (s) => Buffer.from(String(s), 'base64').toString('binary'),
    console,
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  assert.equal(typeof swListeners.message, 'function', 'inject.js registers its SW message listener')
  const calls = { getSubscription: 0, unsubscribe: 0, subscribe: 0 }
  swListeners.message({ data: { type: 'dsh-pwa-auth-lost' } })
  resolveReady({
    pushManager: {
      getSubscription: async () => {
        calls.getSubscription += 1
        return {
          options: { applicationServerKey: new Uint8Array([9, 9, 9, 9]).buffer },
          unsubscribe: async () => { calls.unsubscribe += 1; return true },
          toJSON: () => ({ endpoint: 'https://push.example.test/stale', keys: { p256dh: 'p', auth: 'a' } }),
        }
      },
      subscribe: async () => {
        calls.subscribe += 1
        return { toJSON: () => ({ endpoint: 'https://push.example.test/new', keys: { p256dh: 'p', auth: 'a' } }) }
      },
    },
  })
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepStrictEqual(calls, { getSubscription: 0, unsubscribe: 0, subscribe: 0 }, 'auth-lost halts resync at ready callback')
  assert.deepStrictEqual(pushFetches, [], 'no /pwa/push/subscribe POST after auth-lost')
})

test('gateway: PWA assets serve pre-compressed buffers with weak ETag, 304 Not Modified, HEAD, and handoff manifest no-store', async () => {
  const swPlain = await request(SHARED_PORT, { path: '/pwa/sw.js', headers: { 'accept-encoding': 'identity' } })
  assert.strictEqual(swPlain.status, 200)
  assert.strictEqual(swPlain.headers['content-encoding'], undefined)
  assert.strictEqual(swPlain.headers['cache-control'], 'no-cache')
  assert.strictEqual(swPlain.headers['service-worker-allowed'], '/')
  assert.strictEqual(swPlain.headers['content-length'], String(swPlain.raw.length))
  assert.match(swPlain.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)
  assert.match(swPlain.headers.vary || '', /\bAccept-Encoding\b/i, 'uncompressed compressible asset still varies on Accept-Encoding')

  const swGz = await request(SHARED_PORT, { path: '/pwa/sw.js', headers: { 'accept-encoding': 'gzip' } })
  assert.strictEqual(swGz.status, 200)
  assert.strictEqual(swGz.headers['content-encoding'], 'gzip')
  assert.match(swGz.headers.vary || '', /\bAccept-Encoding\b/i)
  assert.strictEqual(swGz.headers['service-worker-allowed'], '/')
  assert.strictEqual(swGz.headers['content-length'], String(swGz.raw.length))
  assert.strictEqual(swGz.headers.etag, swPlain.headers.etag)
  assert.deepStrictEqual(zlib.gunzipSync(swGz.raw), swPlain.raw)

  const sw304 = await request(SHARED_PORT, { path: '/pwa/sw.js', headers: { 'if-none-match': swPlain.headers.etag, 'accept-encoding': 'gzip' } })
  assert.strictEqual(sw304.status, 304)
  assert.strictEqual(sw304.raw.length, 0)
  assert.strictEqual(sw304.headers.etag, swPlain.headers.etag)
  assert.strictEqual(sw304.headers['cache-control'], 'no-cache')
  assert.strictEqual(sw304.headers['service-worker-allowed'], '/')

  const swMismatch = await request(SHARED_PORT, { path: '/pwa/sw.js', headers: { 'if-none-match': 'W/"stale-etag"' } })
  assert.strictEqual(swMismatch.status, 200)
  assert.deepStrictEqual(swMismatch.raw, swPlain.raw)

  const swHead = await request(SHARED_PORT, { method: 'HEAD', path: '/pwa/sw.js', headers: { 'accept-encoding': 'gzip' } })
  assert.strictEqual(swHead.status, 200)
  assert.strictEqual(swHead.raw.length, 0)
  assert.strictEqual(swHead.headers['content-encoding'], 'gzip')
  assert.strictEqual(swHead.headers['content-length'], String(swGz.raw.length))
  assert.strictEqual(swHead.headers['service-worker-allowed'], '/')
  assert.match(swHead.headers.vary || '', /\bAccept-Encoding\b/i)

  const swPost = await request(SHARED_PORT, {
    method: 'POST',
    path: '/pwa/sw.js',
    headers: { 'if-none-match': swPlain.headers.etag, 'accept-encoding': 'gzip' },
  })
  assert.strictEqual(swPost.status, 200, 'POST with a matching If-None-Match must not answer 304')
  assert.strictEqual(swPost.headers['content-encoding'], 'gzip')
  assert.deepStrictEqual(zlib.gunzipSync(swPost.raw), swPlain.raw)

  const injectPlain = await request(SHARED_PORT, { path: '/pwa/inject.js', headers: { 'accept-encoding': 'identity' } })
  assert.strictEqual(injectPlain.status, 200)
  assert.strictEqual(injectPlain.headers['service-worker-allowed'], undefined)
  assert.match(injectPlain.headers.etag || '', /^W\/"[A-Za-z0-9_-]+"$/)

  const injectGz = await request(SHARED_PORT, { path: '/pwa/inject.js', headers: { 'accept-encoding': 'gzip' } })
  assert.strictEqual(injectGz.status, 200)
  assert.strictEqual(injectGz.headers['content-encoding'], 'gzip')
  assert.deepStrictEqual(zlib.gunzipSync(injectGz.raw), injectPlain.raw)

  const inject304 = await request(SHARED_PORT, { path: '/pwa/inject.js', headers: { 'if-none-match': injectPlain.headers.etag } })
  assert.strictEqual(inject304.status, 304)
  assert.strictEqual(inject304.raw.length, 0)
  assert.strictEqual(inject304.headers.etag, injectPlain.headers.etag)
  assert.strictEqual(inject304.headers['cache-control'], 'no-cache')

  // Unknown /pwa/* path must still fall through synchronously to forwardRequest.
  sharedHandler = (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('upstream-fallback')
  }
  const fallback = await request(SHARED_PORT, { path: '/pwa/does-not-exist-asset.txt' })
  assert.strictEqual(fallback.status, 200)
  assert.strictEqual(fallback.body, 'upstream-fallback')

  // Handoff manifest preserves Cache-Control: no-store, HEAD behavior, and does not mutate cached base manifest.
  sharedHandler = null
  const paired = await pairDevice(SHARED_PORT, 'manifest-handoff-phone')
  const page = await request(SHARED_PORT, { path: '/', headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html' } })
  const handoffMatch = /href="(\/pwa\/manifest\.json\?handoff=[^"]+)"/.exec(page.body)
  assert.ok(handoffMatch, 'paired mobile page injects handoff manifest link')
  const handoffPath = handoffMatch[1]
  const handoffTok = new URL(handoffPath, 'http://x').searchParams.get('handoff')

  const handoffRes = await request(SHARED_PORT, { path: handoffPath, headers: REMOTE_HEADERS })
  assert.strictEqual(handoffRes.status, 200)
  assert.strictEqual(handoffRes.headers['content-type'], 'application/manifest+json; charset=utf-8')
  assert.strictEqual(handoffRes.headers['cache-control'], 'no-store')
  assert.strictEqual(handoffRes.headers['content-length'], String(handoffRes.raw.length))
  const handoffJson = JSON.parse(handoffRes.body)
  assert.strictEqual(handoffJson.start_url, '/lan-gate/pwa-handoff?t=' + encodeURIComponent(handoffTok))

  const handoffHead = await request(SHARED_PORT, { method: 'HEAD', path: handoffPath, headers: REMOTE_HEADERS })
  assert.strictEqual(handoffHead.status, 200)
  assert.strictEqual(handoffHead.raw.length, 0)
  assert.strictEqual(handoffHead.headers['cache-control'], 'no-store')
  assert.strictEqual(handoffHead.headers['content-length'], String(handoffRes.raw.length))

  const baseManifest = await request(SHARED_PORT, { path: '/pwa/manifest.json' })
  assert.strictEqual(baseManifest.status, 200)
  assert.strictEqual(JSON.parse(baseManifest.body).start_url, '/', 'cached base manifest start_url is not mutated')
})

test('gateway: live hooked child performs zero post-startup pwa disk reads and gzipSync, and survives disconnect before async gzip callback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-pwa-runtime-'))
  const readLog = path.join(tmpDir, 'pwa-reads.log')
  const zlibLog = path.join(tmpDir, 'zlib-calls.log')
  const releaseFile = path.join(tmpDir, 'release-gzip')
  const hookFile = path.join(tmpDir, 'runtime-hook.cjs')
  const pwaDirAbs = path.resolve(path.join(__dirname, '..', 'pwa'))
  const delayMarker = 'ZR-DELAY-GZIP-CALLBACK-MARKER'
  fs.writeFileSync(readLog, '')
  fs.writeFileSync(zlibLog, '')
  fs.writeFileSync(hookFile, [
    "'use strict'",
    "const fs = require('node:fs')",
    "const path = require('node:path')",
    "const zlib = require('node:zlib')",
    'const readLog = ' + JSON.stringify(readLog),
    'const zlibLog = ' + JSON.stringify(zlibLog),
    'const releaseFile = ' + JSON.stringify(releaseFile),
    'const pwaDir = ' + JSON.stringify(pwaDirAbs),
    'const delayMarker = Buffer.from(' + JSON.stringify(delayMarker) + ')',
    'const origReadFileSync = fs.readFileSync',
    'fs.readFileSync = function (filePath) {',
    '  try {',
    "    if (typeof filePath === 'string' && path.resolve(filePath).indexOf(pwaDir) === 0) {",
    "      fs.appendFileSync(readLog, path.resolve(filePath) + '\\n')",
    '    }',
    '  } catch (e) {}',
    '  return origReadFileSync.apply(this, arguments)',
    '}',
    'function note(line) { try { fs.appendFileSync(zlibLog, line + \'\\n\') } catch (e) {} }',
    'const origGzipSync = zlib.gzipSync',
    'zlib.gzipSync = function () { note(\'gzipSync\'); return origGzipSync.apply(this, arguments) }',
    'const origGzip = zlib.gzip',
    'zlib.gzip = function (buf, opts, cb) {',
    '  note(\'gzip\')',
    '  const delayed = Buffer.isBuffer(buf) && buf.indexOf(delayMarker) !== -1',
    '  if (!delayed) return origGzip.apply(this, arguments)',
    '  return origGzip.call(this, buf, opts, function (err, gz) {',
    '    note(\'delayed-wait\')',
    '    const timer = setInterval(function () {',
    '      let ready = false',
    '      try { ready = fs.existsSync(releaseFile) } catch (e) {}',
    '      if (!ready) return',
    '      clearInterval(timer)',
    '      note(\'delayed-cb\')',
    '      cb(err, gz)',
    '    }, 10)',
    '  })',
    '}',
  ].join('\n'))

  const entries = []
  for (let i = 0; i < 40; i++) {
    const rev = 'aaaa' + String(i).padStart(4, '0')
    entries.push({ id: 'pkg-hooked-' + String(i).padStart(2, '0'), rev, url: 'plugins/??pkg-hooked-' + String(i).padStart(2, '0') + '/client.js&rev=' + rev })
  }
  const graph = {
    rev: 'zero-disk-rev',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??' + entries[0].id + '/client.js&rev=bbbb1111', rev: 'bbbb1111', entries: [entries[0].id] }],
  }
  const bootHtml = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = '
    + JSON.stringify(graph)
    + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div><main>boot</main></body></html>'
  const delayedHtml = '<!doctype html><html><head></head><body><div id="root"></div><main>' + delayMarker + ' ' + 'd'.repeat(2048) + '</main></body></html>'
  const pluginBody = 'export const v = ' + JSON.stringify('p'.repeat(4096)) + ';\n'
  const target = http.createServer((req, res) => {
    if (req.url && req.url.startsWith('/plugins/??')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(pluginBody)
      return
    }
    if (req.url === '/delayed') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(delayedHtml)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(bootHtml)
  })
  await new Promise((resolve, reject) => {
    target.on('error', reject)
    target.listen(0, '127.0.0.1', resolve)
  })
  const targetPort = target.address().port
  const gw = startGateway(0, targetPort, {
    NODE_OPTIONS: (process.env.NODE_OPTIONS ? process.env.NODE_OPTIONS + ' ' : '') + '--require="' + hookFile.replace(/\\/g, '/') + '"',
  })
  t.after(async () => {
    await stopAll(target, gw.child)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  })
  const port = await gw.ready

  // Startup preloads pwa/ assets and pre-compresses them with gzipSync; clear both logs so only post-startup calls appear.
  const startupReads = fs.readFileSync(readLog, 'utf8').trim()
  assert.ok(startupReads.length > 0, 'startup preloads pwa/ assets into memory')
  assert.ok(fs.readFileSync(zlibLog, 'utf8').split('\n').includes('gzipSync'), 'startup pre-compresses pwa assets')
  fs.writeFileSync(readLog, '')
  fs.writeFileSync(zlibLog, '')

  const paired = await pairDevice(port, 'zero-disk-phone')
  const page = await request(port, { path: '/', headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html' } })
  const handoffMatch = /href="(\/pwa\/manifest\.json\?handoff=[^"]+)"/.exec(page.body)
  assert.ok(handoffMatch)

  const swFirst = await request(port, { path: '/pwa/sw.js', headers: { 'accept-encoding': 'gzip' } })
  assert.strictEqual(swFirst.status, 200)
  for (let i = 0; i < 5; i++) {
    const sw304 = await request(port, { path: '/pwa/sw.js', headers: { 'if-none-match': swFirst.headers.etag, 'accept-encoding': 'gzip' } })
    assert.strictEqual(sw304.status, 304)
    const inj = await request(port, { path: '/pwa/inject.js', headers: { 'accept-encoding': 'gzip' } })
    assert.strictEqual(inj.status, 200)
    const man = await request(port, { path: handoffMatch[1], headers: REMOTE_HEADERS })
    assert.strictEqual(man.status, 200)
  }

  const htmlGz = await request(port, {
    path: '/',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'accept-encoding': 'gzip' },
  })
  assert.strictEqual(htmlGz.status, 200)
  assert.strictEqual(htmlGz.headers['content-encoding'], 'gzip')

  const hashesGz = await request(port, {
    path: '/lan-gate/plugin-hashes?rev=zero-disk-rev',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie, 'accept-encoding': 'gzip' },
  })
  assert.strictEqual(hashesGz.status, 200)
  assert.strictEqual(hashesGz.headers['content-encoding'], 'gzip')

  const deltaGz = await request(port, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers: { ...REMOTE_HEADERS, cookie: paired.cookie, 'accept-encoding': 'gzip', 'content-type': 'application/json' },
    body: JSON.stringify([{ id: entries[0].id, rev: entries[0].rev }]),
  })
  assert.strictEqual(deltaGz.status, 200)
  assert.strictEqual(deltaGz.headers['content-encoding'], 'gzip')

  const perRequestReads = fs.readFileSync(readLog, 'utf8').trim()
  assert.strictEqual(perRequestReads, '', 'zero fs.readFileSync calls under pwa/ during request handling')
  const zlibLines = fs.readFileSync(zlibLog, 'utf8').split('\n').filter(Boolean)
  assert.strictEqual(zlibLines.filter((line) => line === 'gzipSync').length, 0, 'zero zlib.gzipSync calls after startup')
  assert.ok(zlibLines.filter((line) => line === 'gzip').length >= 3, 'async zlib.gzip used for HTML, plugin-hashes, and plugin-delta responses')

  // Client disconnects while the async gzip callback is still pending: hook delays the callback
  // until told to release, so the client is gone before the gateway's write callback runs.
  async function waitForZlib(predicate, label) {
    for (let i = 0; i < 250; i++) {
      if (predicate(fs.readFileSync(zlibLog, 'utf8'))) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('timed out waiting for ' + label)
  }
  let delayedReq
  const closed = new Promise((resolve) => {
    delayedReq = http.request({
      host: '127.0.0.1',
      port,
      path: '/delayed',
      headers: { ...REMOTE_HEADERS, cookie: paired.cookie, accept: 'text/html', 'accept-encoding': 'gzip' },
    })
    delayedReq.on('error', () => {})
    delayedReq.on('close', resolve)
    delayedReq.end()
  })
  await waitForZlib((text) => text.includes('delayed-wait'), 'gzip callback wait')
  delayedReq.destroy()
  await closed
  await new Promise((resolve) => setTimeout(resolve, 300))
  fs.writeFileSync(releaseFile, 'release')
  await waitForZlib((text) => text.includes('delayed-cb'), 'gzip callback release')
  await new Promise((resolve) => setTimeout(resolve, 50))
  const health = await request(port, { path: '/lan-gate/status' })
  assert.strictEqual(health.status, 200)
})

test('gateway: Windows can rename the plugin directory while the child is listening', { skip: process.platform !== 'win32' }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-gateway-cwd-'))
  let gw
  t.after(async () => {
    if (gw) await stopAll(null, gw.child)
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const pkg = path.join(root, 'plugin')
  const script = path.join(pkg, 'lan-gate-server.cjs')
  fs.mkdirSync(path.join(pkg, 'pwa'), { recursive: true })
  for (const file of ['lan-gate-server.cjs', 'pwa/ice-url-utils.cjs']) {
    fs.copyFileSync(path.join(__dirname, '..', file), path.join(pkg, file))
  }
  // The gateway loads its lan-gate/ modules from its own directory.
  fs.cpSync(path.join(__dirname, '..', 'lan-gate'), path.join(pkg, 'lan-gate'), { recursive: true })
  gw = startGatewayAt('../home', 0, 1, { LAN_GATE_HOST: '127.0.0.1' }, { script, cwd: pkg })
  const port = await gw.ready
  fs.renameSync(pkg, path.join(root, 'previous'))
  const status = await request(port, { path: '/lan-gate/status' })
  assert.strictEqual(status.status, 200)
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root, 'home', 'lan-gate-runtime.json'), 'utf8')).port, port)
})

test('gateway: PWA asset cache loads real directory and symlink alias and terminates on ancestor symlink loop', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-pwa-symlink-'))
  let gw = null
  t.after(async () => {
    if (gw) await stopAll(null, gw)
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  })
  const pkgDir = path.join(tmpDir, 'pkg')
  const pwaDir = path.join(pkgDir, 'pwa')
  const realDir = path.join(pwaDir, 'real')
  const home = path.join(tmpDir, 'home')
  fs.mkdirSync(realDir, { recursive: true })
  fs.mkdirSync(home, { recursive: true })
  const cssBody = '.symlink-alias-check { color: red; }\n'
  fs.writeFileSync(path.join(realDir, 'alias-check.css'), cssBody)
  try {
    fs.symlinkSync('real', path.join(pwaDir, 'alias'), 'dir')
    fs.symlinkSync('..', path.join(realDir, 'loop'), 'dir')
  } catch (err) {
    if (process.platform !== 'win32') throw err
    t.skip('directory symlinks are not permitted on this Windows host')
    return
  }
  fs.copyFileSync(path.join(__dirname, '..', 'lan-gate-server.cjs'), path.join(pkgDir, 'lan-gate-server.cjs'))

  gw = spawn(process.execPath, [path.join(pkgDir, 'lan-gate-server.cjs')], {
    env: {
      ...process.env,
      DSH_HOME: home,
      LAN_GATE_HOST: '127.0.0.1',
      LAN_GATE_PORT: '0',
      LAN_GATE_TARGET_PORT: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let logs = ''
  gw.stdout.on('data', (d) => { logs += d })
  gw.stderr.on('data', (d) => { logs += d })
  const port = await new Promise((resolve, reject) => {
    let settled = false
    const finish = (err, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const onData = () => {
      const m = /\[lan-gate\] listening on \S+:(\d+)/.exec(logs)
      if (m) finish(null, Number(m[1]))
    }
    const timer = setTimeout(() => finish(new Error('copied gateway did not listen: ' + logs)), 4000)
    if (typeof timer.unref === 'function') timer.unref()
    gw.stdout.on('data', onData)
    gw.stderr.on('data', onData)
    gw.once('error', (err) => finish(err))
    gw.once('exit', (code, signal) => finish(new Error('copied gateway exited before listening (code=' + code + ', signal=' + signal + '): ' + logs)))
    onData()
  })

  for (const p of ['/pwa/real/alias-check.css', '/pwa/alias/alias-check.css']) {
    const res = await request(port, { path: p })
    assert.strictEqual(res.status, 200, p + ' is cached and served')
    assert.strictEqual(res.body, cssBody, p + ' body matches')
  }
})

test('gateway: async gzip compresses buffered HTML, plugin-hashes, and plugin-delta and survives mid-flight disconnect', async () => {
  const entries = []
  for (let i = 0; i < 40; i++) {
    entries.push({ id: 'pkg-gzip-' + i, url: 'plugins/??pkg-gzip-' + i + '/client.js&rev=aaaa' + String(i).padStart(4, '0'), rev: 'aaaa' + String(i).padStart(4, '0') })
  }
  const graph = {
    rev: 'async-gzip-rev',
    entries,
    batches: [{ phase: 'application', url: 'plugins/??pkg-gzip-0/client.js&rev=bbbb1111', rev: 'bbbb1111', entries: ['pkg-gzip-0'] }],
  }
  const largePadding = '<!-- ' + 'x'.repeat(2048) + ' -->'
  const htmlPage = '<!doctype html><html><head><link rel="stylesheet" href="/assets/index-abc12345.css"><script>globalThis["__DSH_BOOT__"] = '
    + JSON.stringify(graph)
    + '</script><script type="module" src="/assets/index-HashOne1.js"></script></head><body><div id="root"></div>' + largePadding + '</body></html>'
  const pluginBody = 'export const v = ' + JSON.stringify('p'.repeat(4096)) + ';\n'

  sharedHandler = (req, res) => {
    if (req.url && req.url.startsWith('/plugins/??')) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      res.end(pluginBody)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(htmlPage)
  }

  const paired = await pairDevice(SHARED_PORT, 'async-gzip-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie, 'accept-encoding': 'gzip' }

  const htmlRes = await request(SHARED_PORT, { path: '/', headers: { ...headers, accept: 'text/html' } })
  assert.strictEqual(htmlRes.status, 200)
  assert.strictEqual(htmlRes.headers['content-encoding'], 'gzip')
  assert.match(htmlRes.headers.vary || '', /\bAccept-Encoding\b/i)
  const htmlText = zlib.gunzipSync(htmlRes.raw).toString('utf8')
  assert.ok(htmlText.includes('window.__DSH_PWA__'))

  const hashesRes = await request(SHARED_PORT, { path: '/lan-gate/plugin-hashes?rev=async-gzip-rev', headers })
  assert.strictEqual(hashesRes.status, 200)
  assert.strictEqual(hashesRes.headers['content-encoding'], 'gzip')
  assert.match(hashesRes.headers.vary || '', /\bAccept-Encoding\b/i)
  const hashesJson = JSON.parse(zlib.gunzipSync(hashesRes.raw).toString('utf8'))
  assert.strictEqual(hashesJson.ok, true)
  assert.strictEqual(Object.keys(hashesJson.hashes).length, 40)

  const hashesPlain = await request(SHARED_PORT, {
    path: '/lan-gate/plugin-hashes?rev=async-gzip-rev',
    headers: { ...headers, 'accept-encoding': 'identity' },
  })
  assert.strictEqual(hashesPlain.status, 200)
  assert.strictEqual(hashesPlain.headers['content-encoding'], undefined)
  assert.match(hashesPlain.headers.vary || '', /\bAccept-Encoding\b/i, 'uncompressed >=1024B response still varies on Accept-Encoding')
  assert.strictEqual(hashesPlain.headers['content-length'], String(hashesPlain.raw.length))

  const deltaRes = await request(SHARED_PORT, {
    method: 'POST',
    path: '/lan-gate/plugin-delta',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify([{ id: entries[0].id, rev: entries[0].rev }]),
  })
  assert.strictEqual(deltaRes.status, 200)
  assert.strictEqual(deltaRes.headers['content-encoding'], 'gzip')
  assert.strictEqual(deltaRes.headers.vary, 'Accept-Encoding')
  assert.ok(deltaRes.headers['x-dsh-part-meta'])
  assert.ok(deltaRes.headers['x-dsh-part-lengths'])
  assert.strictEqual(zlib.gunzipSync(deltaRes.raw).toString('utf8'), pluginBody)

  // Client disconnects mid-request while response is being compressed: gateway must stay healthy.
  await new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: SHARED_PORT, path: '/', headers: { ...headers, accept: 'text/html' } })
    req.on('error', () => resolve())
    req.on('close', () => resolve())
    req.end()
    setImmediate(() => req.destroy())
  })
  const health = await request(SHARED_PORT, { path: '/lan-gate/status' })
  assert.strictEqual(health.status, 200)
})

test('inject.js: dsh-pwa-auth-lost throttles repeat location.replace("/") via sessionStorage while keeping T.authLost overlay visible', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: '',
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      hidden: false,
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      removeAttribute(k) { delete this.attributes[k] },
      getAttribute(k) { return this.attributes[k] ?? null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr?.(k, v)
          if (nested) return nested
        }
        return null
      },
    }
    return el
  }
  const findById = (node, id) => {
    if (!node) return null
    if (node.id === id) return node
    for (const c of node.children || []) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }

  const body = makeEl('body')
  const head = makeEl('head')
  const root = body.appendChild(makeEl('div')); root.id = 'root'
  const boot = body.appendChild(makeEl('div')); boot.id = 'dsh-zen-boot'
  const msg = boot.appendChild(makeEl('div')); msg.id = 'dsh-zen-boot-msg'
  const retry = boot.appendChild(makeEl('button')); retry.setAttribute('data-act', 'retry'); retry.hidden = true

  const swListeners = {}
  const removedKeys = []
  const replacedUrls = []
  const sessionStore = new Map()
  let nowMs = 50_000
  const FakeDate = class extends Date {
    static now() { return nowMs }
  }
  const nav = {
    language: 'en-US',
    onLine: true,
    serviceWorker: {
      addEventListener: (type, fn) => { (swListeners[type] ||= []).push(fn) },
      register: () => Promise.resolve({}),
      ready: new Promise(() => {}),
    },
  }
  const win = {
    __DSH_PWA__: {},
    navigator: nav,
    location: {
      origin: 'https://d.example',
      host: 'd.example',
      pathname: '/',
      search: '',
      href: 'https://d.example/',
      replace: (u) => { replacedUrls.push(u) },
      reload: () => {},
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
  }
  const doc = {
    readyState: 'interactive',
    documentElement: { getAttribute: () => null },
    body,
    head,
    getElementById: (id) => findById(body, id) || findById(head, id),
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
    addEventListener() {},
  }
  const sandbox = {
    window: win,
    self: win,
    document: doc,
    location: win.location,
    navigator: nav,
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: (k) => { removedKeys.push(k) },
    },
    sessionStorage: {
      getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
      setItem: (k, v) => { sessionStore.set(k, String(v)) },
      removeItem: (k) => { sessionStore.delete(k) },
    },
    Date: FakeDate,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    console,
  }

  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  assert.ok((swListeners.message || []).length > 0, 'SW message listener registered')

  // First auth-lost clears all 4 keys, shows T.authLost + retry button, and calls location.replace('/').
  for (const fn of swListeners.message) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(removedKeys.slice().sort(), [
    'dsh-mobile-nav.harvested-chips',
    'dsh-mobile-nav.session-list',
    'dsh-mobile-nav.workspace',
    'dsh-mobile-nav.workspace-title',
  ])
  assert.deepStrictEqual(replacedUrls, ['/'])
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot)
  assert.match(msg.textContent, /pairing|Pair/i)
  assert.strictEqual(retry.hidden, false)

  // Second auth-lost within 15s window still clears keys and keeps T.authLost overlay visible, but stops redirecting.
  nowMs += 3_000
  for (const fn of swListeners.message) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(replacedUrls, ['/'], 'repeat auth-lost within 15s window must not call location.replace again')
  assert.strictEqual(findById(body, 'dsh-zen-boot'), boot, 'T.authLost boot overlay remains mounted')
  assert.strictEqual(retry.hidden, false, 'manual Pair/Retry button remains visible')

  // After 15s window expires, another auth-lost is permitted to redirect again.
  nowMs += 15_000
  for (const fn of swListeners.message) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(replacedUrls, ['/', '/'], 'auth-lost redirects again after 15s throttle window expires')

  // A system clock rollback (now < stored timestamp) must not suppress the
  // redirect forever: the guard only throttles timestamps in the past.
  nowMs = 60_000
  for (const fn of swListeners.message) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(replacedUrls, ['/', '/', '/'], 'clock rollback still permits the auth-lost redirect')
})

test('inject.js: non-desktop device launched at >=1024px attaches boot connection guard on rotate below 1024px', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: '',
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      hidden: false,
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      removeAttribute(k) { delete this.attributes[k] },
      getAttribute(k) { return this.attributes[k] ?? null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr?.(k, v)
          if (nested) return nested
        }
        return null
      },
    }
    return el
  }
  const findById = (node, id) => {
    if (!node) return null
    if (node.id === id) return node
    for (const c of node.children || []) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }

  const body = makeEl('body')
  const head = makeEl('head')
  const root = body.appendChild(makeEl('div')); root.id = 'root'
  const boot = body.appendChild(makeEl('div')); boot.id = 'dsh-zen-boot'
  const msg = boot.appendChild(makeEl('div')); msg.id = 'dsh-zen-boot-msg'; msg.textContent = 'Starting…'
  const retry = boot.appendChild(makeEl('button')); retry.setAttribute('data-act', 'retry'); retry.hidden = true

  const winListeners = {}
  const desktopMq = {
    media: '(min-width: 1024px)',
    matches: true,
    listeners: new Set(),
    addEventListener(type, fn) { if (type === 'change') this.listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') this.listeners.delete(fn) },
    setMatches(next) {
      this.matches = next
      for (const fn of [...this.listeners]) fn({ matches: next, media: this.media })
    },
  }
  const nav = { language: 'en-US', onLine: true }
  const win = {
    __DSH_PWA__: {},
    navigator: nav,
    location: {
      origin: 'https://d.example',
      host: 'd.example',
      pathname: '/',
      search: '',
      href: 'https://d.example/',
      replace: () => {},
      reload: () => {},
    },
    matchMedia: (q) => (q === '(min-width: 1024px)' ? desktopMq : { matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener: (type, fn) => { (winListeners[type] ||= []).push(fn) },
    removeEventListener: () => {},
    dispatchEvent: (ev) => {
      for (const fn of winListeners[ev.type] || []) fn(ev)
      return true
    },
  }
  const doc = {
    readyState: 'interactive',
    documentElement: { getAttribute: () => null },
    body,
    head,
    getElementById: (id) => findById(body, id) || findById(head, id),
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
    addEventListener() {},
  }
  const timers = []
  const sandbox = {
    window: win,
    self: win,
    document: doc,
    location: win.location,
    navigator: nav,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    console,
  }

  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })

  // At 1024px landscape launch, no boot connection listeners are attached yet, only the matchMedia listener.
  assert.strictEqual((winListeners.offline || []).length, 0, 'no offline boot guard listener while >=1024px')
  assert.strictEqual((winListeners.online || []).length, 0, 'no online boot guard listener while >=1024px')
  assert.strictEqual((winListeners['dsh-pwa:revalidation-status'] || []).length, 0, 'no revalidation-status listener while >=1024px')
  assert.strictEqual(desktopMq.listeners.size, 1, 'non-desktop at >=1024px attaches matchMedia change listener')

  // Rotate to portrait (<1024px): guard installs immediately while the viewport
  // watcher stays attached for later landscape round-trips until real UI mounts.
  desktopMq.setMatches(false)
  assert.strictEqual(desktopMq.listeners.size, 1, 'matchMedia listener stays attached after installing guard')
  assert.strictEqual((winListeners.offline || []).length, 1, 'offline listener installed after rotating <1024px')
  assert.strictEqual((winListeners.online || []).length, 1, 'online listener installed after rotating <1024px')
  assert.strictEqual((winListeners['dsh-pwa:revalidation-status'] || []).length, 1, 'revalidation-status listener installed after rotating <1024px')

  // Verify subsequent offline, online, and dsh-pwa:revalidation-status events are handled.
  nav.onLine = false
  win.dispatchEvent({ type: 'offline' })
  assert.strictEqual(retry.hidden, false, 'offline event surfaces boot issue with retry button')

  nav.onLine = true
  win.dispatchEvent({ type: 'online' })
  assert.strictEqual(retry.hidden, true, 'online event clears offline boot issue')

  const slowTimer = timers.find((t) => !t.cleared && t.ms === 12000)
  assert.ok(slowTimer, 'boot shell schedules 12s slow timer after rotating below 1024px')
  slowTimer.fn()
  const slowMsg = msg.textContent
  win.dispatchEvent(new sandbox.CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'unreachable', reason: 'timeout' } }))
  assert.strictEqual(retry.hidden, false, 'revalidation-status unreachable surfaces boot issue')
  assert.notStrictEqual(msg.textContent, slowMsg, 'revalidation-status unreachable updates boot message to unreachable copy')

  win.dispatchEvent(new sandbox.CustomEvent('dsh-pwa:revalidation-status', { detail: { status: 'reachable' } }))
  assert.strictEqual(msg.textContent, slowMsg, 'revalidation-status reachable restores non-issue boot message')
})

function createLandscapeBootFixture(options = {}) {
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      hidden: false,
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      removeChild(child) {
        this.children = this.children.filter((c) => c !== child)
        child.parentNode = null
        return child
      },
      remove() {
        if (!this.parentNode) return
        this.parentNode.removeChild(this)
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      removeAttribute(k) { delete this.attributes[k] },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) ? this.attributes[k] : null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      removeEventListener(type, fn) {
        if (!this.listeners[type]) return
        this.listeners[type] = this.listeners[type].filter((entry) => entry !== fn)
      },
      querySelector(sel) {
        if (sel === '[data-act="retry"]' || sel === '[data-act=retry]') return this._find((c) => c.getAttribute('data-act') === 'retry')
        if (sel === '.zb-msg') return this._find((c) => c.className === 'zb-msg')
        if (sel === '[data-dsh-boot]') return this._find((c) => c.hasAttribute('data-dsh-boot'))
        return null
      },
      _find(predicate) {
        for (const child of this.children) {
          if (predicate(child)) return child
          const nested = child._find(predicate)
          if (nested) return nested
        }
        return null
      },
    }
    return el
  }
  const findById = (node, id) => {
    if (!node) return null
    if (node.id === id) return node
    for (const child of node.children || []) {
      const hit = findById(child, id)
      if (hit) return hit
    }
    return null
  }

  const body = makeEl('body')
  const head = makeEl('head')
  const root = body.appendChild(makeEl('div')); root.id = 'root'
  const boot = body.appendChild(makeEl('div'))
  boot.id = 'dsh-zen-boot'
  boot.setAttribute('data-zr-path', 'lan')
  boot.setAttribute('data-zr-cache', 'live')
  const msg = boot.appendChild(makeEl('div'))
  msg.id = 'dsh-zen-boot-msg'
  msg.className = 'zb-msg'
  msg.textContent = 'Starting…'
  const actions = boot.appendChild(makeEl('div'))
  const retry = actions.appendChild(makeEl('button'))
  retry.setAttribute('data-act', 'retry')
  retry.hidden = true
  retry.disabled = false

  const winListeners = {}
  const desktopMq = {
    media: '(min-width: 1024px)',
    matches: options.desktop ?? true,
    listeners: new Set(),
    addEventListener(type, fn) { if (type === 'change') this.listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') this.listeners.delete(fn) },
    setMatches(next) {
      this.matches = next
      for (const fn of [...this.listeners]) fn({ matches: next, media: this.media })
    },
  }
  const replacedUrls = []
  const localData = new Map()
  const sessionData = new Map()
  const localStorageStub = {
    getItem: (key) => (localData.has(key) ? localData.get(key) : null),
    setItem: (key, value) => { localData.set(key, String(value)) },
    removeItem: (key) => { localData.delete(key) },
  }
  const sessionStorageStub = {
    getItem: (key) => (sessionData.has(key) ? sessionData.get(key) : null),
    setItem: (key, value) => { sessionData.set(key, String(value)) },
    removeItem: (key) => { sessionData.delete(key) },
  }
  const swListeners = {}
  const nav = {
    language: 'en-US',
    onLine: true,
    ...(options.serviceWorker
      ? {
          serviceWorker: {
            addEventListener: (type, fn) => { (swListeners[type] ||= []).push(fn) },
            removeEventListener: (type, fn) => {
              if (swListeners[type]) swListeners[type] = swListeners[type].filter((entry) => entry !== fn)
            },
            register: () => new Promise(() => {}),
            ready: new Promise(() => {}),
          },
        }
      : {}),
  }
  const win = {
    __DSH_PWA__: {},
    navigator: nav,
    location: {
      origin: 'https://d.example',
      host: 'd.example',
      pathname: '/',
      search: '',
      href: 'https://d.example/',
      replace: (url) => { replacedUrls.push(url) },
      reload: () => {},
    },
    matchMedia: (query) => (query === '(min-width: 1024px)' ? desktopMq : { matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener(type, fn) { (winListeners[type] ||= []).push(fn) },
    removeEventListener(type, fn) {
      if (!winListeners[type]) return
      winListeners[type] = winListeners[type].filter((entry) => entry !== fn)
    },
    dispatchEvent(ev) {
      for (const fn of [...(winListeners[ev.type] || [])]) fn(ev)
      return true
    },
  }
  const docListeners = {}
  const doc = {
    readyState: options.readyState ?? 'interactive',
    documentElement: { getAttribute: () => null },
    body,
    head,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => findById(body, id) || findById(head, id),
    querySelector: () => null,
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn) },
    removeEventListener(type, fn) {
      if (!docListeners[type]) return
      docListeners[type] = docListeners[type].filter((entry) => entry !== fn)
    },
  }
  const observers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = []
      observers.push(this)
    }
    observe(target) { this.targets.push(target) }
    disconnect() { this.disconnected = true }
  }
  const timers = []
  let nowMs = options.nowMs ?? 1_000_000
  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowMs)
      else super(...args)
    }
    static now() { return nowMs }
  }
  const sandbox = {
    window: win,
    self: win,
    document: doc,
    location: win.location,
    navigator: nav,
    localStorage: localStorageStub,
    sessionStorage: sessionStorageStub,
    Date: FakeDate,
    MutationObserver: FakeMutationObserver,
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    },
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return timers.length
    },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    URLSearchParams,
    console,
  }
  return {
    body, head, root, boot, msg, retry, desktopMq, nav, win, winListeners, doc, docListeners,
    observers, timers, sandbox, replacedUrls, findById, makeEl, swListeners, localStorageStub, sessionStorageStub,
    advanceClock: (ms) => { nowMs += ms },
    now: () => nowMs,
  }
}

test('inject.js + inline fallback: landscape launch rotates to portrait once, clears the inline timer/observer/click and Retry navigates once', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const fx = createLandscapeBootFixture()

  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })

  assert.strictEqual(typeof fx.boot.__dshBootCleanup, 'function', 'inline fallback exposes its cleanup hook on #dsh-zen-boot')
  const inlineTimer = fx.timers.find((timer) => timer.ms === 12000)
  assert.ok(inlineTimer && !inlineTimer.cleared, 'inline fallback owns an active 12s slow timer while landscape')
  const inlineObserver = fx.observers[0]
  assert.ok(inlineObserver && !inlineObserver.disconnected, 'inline fallback owns the first #root observer')
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'inline fallback attaches one Retry click listener')

  fx.desktopMq.setMatches(false)

  assert.strictEqual(inlineTimer.cleared, true, 'portrait takeover cancels the inline 12s timer')
  assert.strictEqual(inlineObserver.disconnected, true, 'portrait takeover disconnects the inline observer')
  assert.notStrictEqual(typeof fx.boot.__dshBootCleanup, 'function', 'portrait takeover clears the inline cleanup hook')
  assert.strictEqual(fx.timers.filter((timer) => !timer.cleared && timer.ms === 12000).length, 1, 'exactly one 12s slow timer remains after takeover')
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'exactly one Retry click listener remains after takeover')

  for (const fn of [...fx.retry.listeners.click]) fn()
  assert.deepStrictEqual(fx.replacedUrls, ['/?__dsh_pwa_retry=1'], 'one Retry click performs one navigation')
  assert.strictEqual(fx.timers.filter((timer) => timer.ms === 6000).length, 1, 'one Retry click schedules exactly one reset timer')
})

test('inject.js: a detached #dsh-zen-boot is reused after rotating below 1024px and showBoot remounts it for an issue', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const fx = createLandscapeBootFixture()

  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })

  const inlineTimer = fx.timers.find((timer) => timer.ms === 12000)
  const inlineObserver = fx.observers[0]
  assert.ok(inlineTimer && !inlineTimer.cleared)
  assert.ok(inlineObserver && !inlineObserver.disconnected)

  fx.boot.remove()
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), null, 'landscape boot shell is detached before rotation')

  fx.desktopMq.setMatches(false)

  assert.strictEqual(inlineTimer.cleared, true, 'takeover cancels the inline 12s timer for a detached shell')
  assert.strictEqual(inlineObserver.disconnected, true, 'takeover disconnects the inline observer for a detached shell')
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'takeover leaves one Retry click listener for a detached shell')
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), fx.boot, 'showBoot remounts the retained shell after rotation')

  fx.boot.remove()
  fx.retry.hidden = true
  fx.nav.onLine = false
  fx.win.dispatchEvent({ type: 'offline' })

  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), fx.boot, 'showBoot remounts a detached #dsh-zen-boot for an issue')
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'issue')
  assert.strictEqual(fx.retry.hidden, false, 'issue state exposes the Retry action')
  assert.match(fx.msg.textContent, /offline|网络/i)
})

test('inject.js: landscape auth-lost (redirect throttled) recovers the T.authLost pairing button on rotate to portrait', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const fx = createLandscapeBootFixture({ serviceWorker: true })
  const clearedKeys = [
    'dsh-mobile-nav.session-list',
    'dsh-mobile-nav.harvested-chips',
    'dsh-mobile-nav.workspace',
    'dsh-mobile-nav.workspace-title',
  ]
  for (const key of clearedKeys) fx.localStorageStub.setItem(key, 'stale')

  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })

  assert.strictEqual(typeof fx.boot.__dshBootCleanup, 'function', 'inline fallback owns the landscape shell')
  const inlineTimer = fx.timers.find((timer) => timer.ms === 12000 && !timer.cleared)
  const inlineObserver = fx.observers[0]
  assert.ok(inlineTimer, 'inline fallback armed its 12s timer in landscape')
  assert.ok(inlineObserver && !inlineObserver.disconnected, 'inline fallback observed #root in landscape')

  fx.sessionStorageStub.setItem('dsh_auth_lost_redirect_at', String(fx.now() - 1000))
  for (const fn of [...(fx.swListeners.message || [])]) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(fx.replacedUrls, [], 'throttled auth-lost keeps the landscape page alive')
  assert.strictEqual(fx.win.__DSH_PWA__.authLost, true)
  for (const key of clearedKeys) {
    assert.strictEqual(fx.localStorageStub.getItem(key), null, `auth-lost cleared ${key}`)
  }
  assert.strictEqual(inlineTimer.cleared, false, 'landscape auth-lost leaves the inline fallback alive until takeover')
  const onlineBefore = (fx.winListeners.online || []).length
  const revalidationBefore = (fx.winListeners['dsh-pwa:revalidation-status'] || []).length

  fx.desktopMq.setMatches(false)

  assert.strictEqual(inlineTimer.cleared, true, 'portrait takeover cancels the inline 12s timer')
  assert.strictEqual(inlineObserver.disconnected, true, 'portrait takeover disconnects the inline observer')
  assert.notStrictEqual(typeof fx.boot.__dshBootCleanup, 'function', 'portrait takeover clears the inline cleanup hook')
  assert.strictEqual((fx.swListeners.message || []).length, 1, 'portrait takeover removes the inline SW message listener')
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'exactly one pairing Retry click listener remains')
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'issue')
  assert.strictEqual(fx.retry.hidden, false, 'auth lost exposes the re-pair button')
  assert.match(fx.retry.textContent, /pair again|重新配对/i)
  assert.strictEqual((fx.winListeners.offline || []).length, 0, 'auth-lost recovery does not install boot connection guard listeners')
  assert.strictEqual((fx.winListeners.online || []).length, onlineBefore, 'auth-lost recovery adds no auto-reconnect online listener')
  assert.strictEqual((fx.winListeners['dsh-pwa:revalidation-status'] || []).length, revalidationBefore)

  for (const fn of [...fx.retry.listeners.click]) fn()
  assert.deepStrictEqual(fx.replacedUrls, ['/'], 'pairing Retry navigates to pairing once')
})

test('inject.js: rotating after the landscape inline timer reached slow keeps slow + Retry without resetting the timer', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)

  const fx = createLandscapeBootFixture()
  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })
  const inlineTimer = fx.timers.find((timer) => timer.ms === 12000 && !timer.cleared)
  assert.ok(inlineTimer, 'inline fallback armed the 12s slow timer')
  fx.advanceClock(12_000)
  inlineTimer.fn()
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'slow')
  assert.strictEqual(fx.retry.hidden, false)

  fx.desktopMq.setMatches(false)

  assert.strictEqual(fx.boot.getAttribute('data-state'), 'slow', 'slow state survives rotation to portrait')
  assert.strictEqual(fx.retry.hidden, false, 'Retry stays visible instead of being hidden again')
  assert.strictEqual(fx.retry.textContent, 'Retry')
  assert.strictEqual(fx.retry.listeners.click.length, 1)
  assert.strictEqual(
    fx.timers.filter((timer) => !timer.cleared && (timer.ms === 8000 || timer.ms === 12000)).length,
    0,
    'already-slow shell schedules no fresh 8s/12s timers on takeover',
  )
  for (const fn of [...fx.retry.listeners.click]) fn()
  assert.deepStrictEqual(fx.replacedUrls, ['/?__dsh_pwa_retry=1'], 'one Retry click performs one navigation')
  assert.strictEqual(fx.timers.filter((timer) => timer.ms === 6000 && !timer.cleared).length, 1)

  const elapsed = createLandscapeBootFixture()
  vm.runInNewContext(injectSrc, elapsed.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, elapsed.sandbox, { filename: 'boot-shell.js' })
  elapsed.advanceClock(13_000)
  elapsed.desktopMq.setMatches(false)
  assert.strictEqual(elapsed.boot.getAttribute('data-state'), 'slow', 'elapsed >= 12s enters slow even before the inline timer fires')
  assert.strictEqual(elapsed.retry.hidden, false)
  assert.strictEqual(
    elapsed.timers.filter((timer) => !timer.cleared && (timer.ms === 8000 || timer.ms === 12000)).length,
    0,
  )
})

test('inject.js: portrait -> landscape slow expiry -> portrait syncs slow + Retry with one listener and stops the watcher on UI mount', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const fx = createLandscapeBootFixture({ desktop: false, readyState: 'loading' })

  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })
  fx.doc.readyState = 'interactive'
  for (const fn of [...(fx.docListeners.readystatechange || [])]) fn()

  assert.strictEqual(fx.desktopMq.listeners.size, 1, 'portrait launch installs the persistent desktop viewport watcher')
  assert.strictEqual(fx.retry.listeners.click.length, 1)
  const preparingTimer = fx.timers.find((timer) => timer.ms === 8000 && !timer.cleared)
  const slowTimer = fx.timers.find((timer) => timer.ms === 12000 && !timer.cleared)
  assert.ok(preparingTimer && slowTimer, 'portrait boot shell armed 8s/12s timers')

  fx.advanceClock(1_000)
  fx.desktopMq.setMatches(true)
  assert.strictEqual(fx.desktopMq.listeners.size, 1, 'watcher stays attached while rotating to landscape')
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'starting')
  assert.strictEqual(fx.retry.hidden, true)

  fx.advanceClock(12_000)
  fx.desktopMq.setMatches(false)
  assert.strictEqual(fx.desktopMq.listeners.size, 1)
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'slow', 'returning to portrait syncs the elapsed slow state')
  assert.strictEqual(fx.retry.hidden, false, 'returning to portrait shows the Retry action')
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'viewport round-trip keeps a single Retry click listener')

  // Timers that fire late cannot downgrade the elapsed slow state.
  preparingTimer.fn()
  slowTimer.fn()
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'slow')
  assert.strictEqual(fx.retry.hidden, false)

  for (const fn of [...fx.retry.listeners.click]) fn()
  assert.deepStrictEqual(fx.replacedUrls, ['/?__dsh_pwa_retry=1'])
  assert.strictEqual(fx.timers.filter((timer) => timer.ms === 6000 && !timer.cleared).length, 1)

  // Real UI mount tears down the guard and the persistent viewport watcher.
  fx.root.appendChild(fx.makeEl('main'))
  const guardObserver = fx.observers.find((observer) => !observer.disconnected && observer.targets.includes(fx.root))
  assert.ok(guardObserver, 'boot guard observes #root before mount')
  guardObserver.cb()
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), null, 'mounted UI removes the boot shell')
  assert.strictEqual(fx.desktopMq.listeners.size, 0, 'mounted UI stops the persistent viewport watcher')
})

test('inject.js: landscape auth-lost after real UI mount re-arms the viewport watcher and recovers T.authLost on portrait return', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const fx = createLandscapeBootFixture({ desktop: false, readyState: 'loading', serviceWorker: true })
  const clearedKeys = [
    'dsh-mobile-nav.session-list',
    'dsh-mobile-nav.harvested-chips',
    'dsh-mobile-nav.workspace',
    'dsh-mobile-nav.workspace-title',
  ]

  vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
  vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })
  fx.doc.readyState = 'interactive'
  for (const fn of [...(fx.docListeners.readystatechange || [])]) fn()

  assert.strictEqual(fx.desktopMq.matches, false)
  assert.strictEqual(fx.desktopMq.listeners.size, 1, 'portrait boot installs the viewport watcher')
  assert.ok(fx.findById(fx.body, 'dsh-zen-boot'), 'portrait boot shell mounted before real UI')

  // Step 1: mount real UI, which stops the boot guard and releases the watcher.
  fx.root.appendChild(fx.makeEl('main'))
  const guardObserver = fx.observers.find((observer) => !observer.disconnected && observer.targets.includes(fx.root))
  assert.ok(guardObserver, 'boot guard observes #root before mount')
  guardObserver.cb()
  assert.strictEqual(guardObserver.disconnected, true, 'real UI mount stops the boot guard observer')
  assert.strictEqual(fx.desktopMq.listeners.size, 0, 'real UI mount releases the viewport watcher')
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), null, 'real UI mount removes the boot shell')
  const offlineBefore = (fx.winListeners.offline || []).length
  const onlineBefore = (fx.winListeners.online || []).length
  const revalidationBefore = (fx.winListeners['dsh-pwa:revalidation-status'] || []).length
  const observersBefore = fx.observers.length

  // Step 2: rotate to landscape after the watcher was released.
  fx.advanceClock(5_000)
  fx.desktopMq.setMatches(true)
  assert.strictEqual(fx.desktopMq.listeners.size, 0, 'landscape rotation after UI mount has no watcher')

  // Step 3: throttled auth-lost arrives while landscape; showBoot early-returns,
  // so the handler re-arms the viewport watcher for the portrait return.
  fx.sessionStorageStub.setItem('dsh_auth_lost_redirect_at', String(fx.now() - 1000))
  for (const key of clearedKeys) fx.localStorageStub.setItem(key, 'stale')
  for (const fn of [...(fx.swListeners.message || [])]) fn({ data: { type: 'dsh-pwa-auth-lost' } })
  assert.deepStrictEqual(fx.replacedUrls, [], 'throttled auth-lost keeps the landscape page alive')
  assert.strictEqual(fx.win.__DSH_PWA__.authLost, true)
  for (const key of clearedKeys) {
    assert.strictEqual(fx.localStorageStub.getItem(key), null, `auth-lost cleared ${key}`)
  }
  assert.strictEqual(fx.desktopMq.listeners.size, 1, 'landscape auth-lost re-arms the viewport watcher')
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), null, 'landscape showBoot remains a no-op')
  assert.strictEqual((fx.winListeners.offline || []).length, offlineBefore, 'no boot guard listener is installed during recovery')
  assert.strictEqual((fx.winListeners.online || []).length, onlineBefore)
  assert.strictEqual((fx.winListeners['dsh-pwa:revalidation-status'] || []).length, revalidationBefore)
  assert.strictEqual(fx.observers.length, observersBefore, 'recovery does not reinstall the boot guard observer')

  // Step 4: rotate back to portrait; the re-armed watcher recovers the overlay.
  fx.advanceClock(1_000)
  fx.desktopMq.setMatches(false)
  assert.strictEqual(fx.findById(fx.body, 'dsh-zen-boot'), fx.boot, 'portrait return remounts #dsh-zen-boot')
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'issue')
  assert.strictEqual(fx.retry.hidden, false, 'auth-lost overlay exposes the re-pair button')
  assert.match(fx.retry.textContent, /pair again|重新配对/i)
  assert.strictEqual(fx.retry.listeners.click.length, 1, 'one pairing Retry click listener is bound')
  assert.strictEqual(fx.desktopMq.listeners.size, 1, 'viewport watcher stays armed for later rotations')
  assert.strictEqual(fx.observers.length, observersBefore, 'portrait recovery keeps the boot guard stopped')
  assert.strictEqual((fx.winListeners.offline || []).length, offlineBefore)
  assert.strictEqual((fx.winListeners.online || []).length, onlineBefore)
  assert.strictEqual((fx.winListeners['dsh-pwa:revalidation-status'] || []).length, revalidationBefore)

  fx.win.dispatchEvent({ type: 'offline' })
  fx.win.dispatchEvent({ type: 'online' })
  assert.deepStrictEqual(fx.replacedUrls, [], 'auto reconnect stays inert under auth loss')
  assert.strictEqual(fx.boot.getAttribute('data-state'), 'issue')
  assert.strictEqual(fx.retry.hidden, false)

  for (const fn of [...fx.retry.listeners.click]) fn()
  assert.deepStrictEqual(fx.replacedUrls, ['/'], 'pairing Retry navigates to pairing once')
})

test('gateway: inline bootShellScript fallback retry() preserves root session parameter and falls back cleanly', async () => {
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)
  const cases = [
    { pathname: '/', search: '?session=sess-42', expected: '/?session=sess-42&__dsh_pwa_retry=1', withUsp: true },
    { pathname: '/', search: '?session=sess-42', expected: '/?session=sess-42&__dsh_pwa_retry=1', withUsp: false },
    { pathname: '/', search: '?session=' + encodeURIComponent('a/b&c=d'), expected: '/?session=a%2Fb%26c%3Dd&__dsh_pwa_retry=1', withUsp: true },
    { pathname: '/', search: '?session=', expected: '/?__dsh_pwa_retry=1', withUsp: true },
    { pathname: '/', search: '?session=%20%20', expected: '/?__dsh_pwa_retry=1', withUsp: true },
    { pathname: '/', search: '', expected: '/?__dsh_pwa_retry=1', withUsp: true },
    { pathname: '/lan-gate/pwa-handoff', search: '?session=sess-42', expected: '/?__dsh_pwa_retry=1', withUsp: true },
  ]
  for (const c of cases) {
    const fx = createLandscapeBootFixture({ desktop: false })
    fx.win.location.pathname = c.pathname
    fx.win.location.search = c.search
    if (!c.withUsp) delete fx.sandbox.URLSearchParams
    vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })
    assert.strictEqual(fx.retry.listeners.click.length, 1, `inline fallback binds retry click (${c.pathname}${c.search})`)
    fx.retry.listeners.click[0]()
    assert.deepStrictEqual(
      fx.replacedUrls,
      [c.expected],
      `inline fallback retry target for ${c.pathname}${c.search} (URLSearchParams=${c.withUsp})`
    )
  }
})

test('gateway: retired bootstrap 404 recovery script preserves root session parameter', async () => {
  const paired = await pairDevice(SHARED_PORT, 'upgrade-session-phone')
  const headers = { ...REMOTE_HEADERS, cookie: paired.cookie }
  const bootstrap = '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev='
  const live = '123456789abc'
  const old = '987654321abc'
  sharedHandler = (req, res) => {
    if (req.url !== '/') { res.writeHead(404); res.end('missing'); return }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<html><head><script src="plugins/??@deepseek-ai/dsh-client-modules/client.js&amp;rev=' + live + '"></script></head><body><div id="root"></div></body></html>')
  }
  const retired = await request(SHARED_PORT, { path: bootstrap + old, headers })
  assert.strictEqual(retired.status, 200)
  const origin = 'https://example.test'
  const runCase = (pathname, search) => {
    const calls = []
    const win = {}
    win.top = win
    win.stop = () => calls.push('stop')
    const loc = { origin, pathname, search, replace: (target) => calls.push(target) }
    const doc = { currentScript: { src: origin + bootstrap + old } }
    vm.runInNewContext(retired.body, {
      document: doc,
      window: win,
      location: loc,
      URL,
      URLSearchParams,
      matchMedia: () => ({ matches: false }),
    })
    return calls
  }
  assert.deepStrictEqual(runCase('/', '?session=sess-42'), ['stop', '/?session=sess-42&__dsh_pwa_retry=1'])
  assert.deepStrictEqual(
    runCase('/', '?session=' + encodeURIComponent('a/b&c=d')),
    ['stop', '/?session=a%2Fb%26c%3Dd&__dsh_pwa_retry=1']
  )
  assert.deepStrictEqual(runCase('/', '?session='), ['stop', '/?__dsh_pwa_retry=1'])
  assert.deepStrictEqual(runCase('/', '?session=%20'), ['stop', '/?__dsh_pwa_retry=1'])
  assert.deepStrictEqual(runCase('/', ''), ['stop', '/?__dsh_pwa_retry=1'])
  assert.deepStrictEqual(runCase('/lan-gate/pwa-handoff', '?t=expired&session=sess-42'), ['stop', '/?__dsh_pwa_retry=1'])
  assert.deepStrictEqual(runCase('/', '?session=sess-42&__dsh_pwa_retry=1'), [], 'retry marker prevents reload loop')
})

test('inject.js: retryFromNetwork preserves root session and pendingNotificationSession across reload, boot failure, and manual retry', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)

  const bootInject = ({ pathname = '/', search = '', urlApiMode = 'all' } = {}) => {
    const fx = createLandscapeBootFixture({ desktop: false, readyState: 'loading', serviceWorker: true })
    fx.win.location.pathname = pathname
    fx.win.location.search = search
    if (urlApiMode === 'url-only') {
      delete fx.sandbox.URLSearchParams
    } else if (urlApiMode === 'none') {
      delete fx.sandbox.URL
      delete fx.sandbox.URLSearchParams
    }
    vm.runInNewContext(injectSrc, fx.sandbox, { filename: 'inject.js' })
    vm.runInNewContext(inlineSrc, fx.sandbox, { filename: 'boot-shell.js' })
    fx.doc.readyState = 'interactive'
    for (const fn of [...(fx.docListeners.readystatechange || [])]) fn()
    return fx
  }

  // 1. Pre-mount shell-updated reload preserves ?session=sess-42 via browser primary URLSearchParams branch
  const shellReload = bootInject({ search: '?session=sess-42' })
  for (const fn of [...(shellReload.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-1"' } })
  }
  assert.deepStrictEqual(shellReload.replacedUrls, ['/?session=sess-42&__dsh_pwa_retry=1'])

  // 2. Bootstrap failure auto-retry preserves special characters across URLSearchParams, URL-only, and manual fallback
  const encodedSpecial = encodeURIComponent('a/b&c=d')
  for (const urlApiMode of ['all', 'url-only', 'none']) {
    const bootFail = bootInject({ search: '?session=' + encodedSpecial, urlApiMode })
    const failure = bootFail.makeEl('div')
    failure.setAttribute('data-dsh-boot', '')
    failure.textContent = 'HARNESS Failed to load plugins'
    bootFail.root.appendChild(failure)
    for (const obs of bootFail.observers) { if (!obs.disconnected) obs.cb() }
    assert.deepStrictEqual(
      bootFail.replacedUrls,
      ['/?session=a%2Fb%26c%3Dd&__dsh_pwa_retry=1'],
      `auto-retry preserves special chars with urlApiMode=${urlApiMode}`
    )
  }

  // 2b. Manual retry on a fresh retried document after another boot failure: button is visible and enabled before click
  const manualRetry = bootInject({ search: '?session=' + encodedSpecial + '&__dsh_pwa_retry=1' })
  const repeatFailure = manualRetry.makeEl('div')
  repeatFailure.setAttribute('data-dsh-boot', '')
  repeatFailure.textContent = 'HARNESS Failed to load plugins'
  manualRetry.root.appendChild(repeatFailure)
  for (const obs of manualRetry.observers) { if (!obs.disconnected) obs.cb() }
  assert.deepStrictEqual(manualRetry.replacedUrls, [], 'retried document does not auto-retry again')
  assert.strictEqual(manualRetry.retry.hidden, false, 'manual Retry button is visible after repeated boot failure')
  assert.strictEqual(manualRetry.retry.disabled, false, 'manual Retry button is enabled before user click')
  manualRetry.retry.listeners.click[0]()
  assert.deepStrictEqual(manualRetry.replacedUrls, ['/?session=a%2Fb%26c%3Dd&__dsh_pwa_retry=1'])

  // 3. Pre-mount pendingNotificationSession fallback via sessionId
  const pendingDirect = bootInject({ search: '' })
  for (const fn of [...(pendingDirect.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: 'notif-99', url: '/' } })
  }
  for (const fn of [...(pendingDirect.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-2"' } })
  }
  assert.deepStrictEqual(pendingDirect.replacedUrls, ['/?session=notif-99&__dsh_pwa_retry=1'])

  // 3b. Newer pre-mount notification click overrides older cold-start URL session on reload and manual retry
  const newerOnReload = bootInject({ search: '?session=prev-1' })
  for (const fn of [...(newerOnReload.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: 'sess-77', url: '/?session=sess-77' } })
  }
  for (const fn of [...(newerOnReload.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-2b"' } })
  }
  assert.deepStrictEqual(
    newerOnReload.replacedUrls,
    ['/?session=sess-77&__dsh_pwa_retry=1'],
    'newer notification click overrides older URL session on shell-updated reload'
  )

  const newerOnManual = bootInject({ search: '?session=prev-1' })
  for (const fn of [...(newerOnManual.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: 'sess-77', url: '/?session=sess-77' } })
  }
  const slowTimer = newerOnManual.timers.find((timer) => timer.ms === 12000 && !timer.cleared)
  assert.ok(slowTimer, '12s slow timer is armed')
  newerOnManual.advanceClock(12_000)
  slowTimer.fn()
  assert.strictEqual(newerOnManual.retry.hidden, false, 'Retry button is visible after 12s slow timer')
  assert.strictEqual(newerOnManual.retry.disabled, false, 'Retry button is enabled after 12s slow timer')
  newerOnManual.retry.listeners.click[0]()
  assert.deepStrictEqual(
    newerOnManual.replacedUrls,
    ['/?session=sess-77&__dsh_pwa_retry=1'],
    'newer notification click overrides older URL session on manual retry'
  )

  // 3c. Notification click without a session still preserves the original cold-start URL session
  const emptyNotifKeepUrl = bootInject({ search: '?session=prev-1' })
  for (const fn of [...(emptyNotifKeepUrl.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: null, url: '/' } })
  }
  for (const fn of [...(emptyNotifKeepUrl.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-2c"' } })
  }
  assert.deepStrictEqual(
    emptyNotifKeepUrl.replacedUrls,
    ['/?session=prev-1&__dsh_pwa_retry=1'],
    'notification click without session preserves original cold-start URL session'
  )

  // 4. Pre-mount pendingNotificationSession fallback via url query string
  const pendingUrl = bootInject({ search: '' })
  for (const fn of [...(pendingUrl.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: null, url: '/?session=from%2Furl#top' } })
  }
  for (const fn of [...(pendingUrl.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-3"' } })
  }
  assert.deepStrictEqual(pendingUrl.replacedUrls, ['/?session=from%2Furl&__dsh_pwa_retry=1'])

  // 5. Post-mount idle home reload does NOT resurrect pendingNotificationSession
  const postMount = bootInject({ search: '' })
  const homeEl = postMount.makeEl('div')
  homeEl.setAttribute('data-mobile-nav', 'home')
  postMount.root.appendChild(homeEl)
  postMount.doc.querySelector = (sel) => (sel === '[data-mobile-nav="home"]' ? homeEl : null)
  for (const fn of [...(postMount.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-notification-click', sessionId: 'stale-notif', url: '/' } })
  }
  for (const fn of [...(postMount.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-5"' } })
  }
  assert.deepStrictEqual(postMount.replacedUrls, ['/?__dsh_pwa_retry=1'])

  // 6. Empty session, missing session, and non-root pathname stay /?__dsh_pwa_retry=1
  for (const opts of [
    { pathname: '/', search: '?session=' },
    { pathname: '/', search: '?session=%20' },
    { pathname: '/', search: '' },
    { pathname: '/lan-gate/pwa-handoff', search: '?session=sess-42' },
  ]) {
    const fx = bootInject(opts)
    for (const fn of [...(fx.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-shell-updated', etag: 'W/"new-4"' } })
    }
    assert.deepStrictEqual(fx.replacedUrls, ['/?__dsh_pwa_retry=1'], `fallback for ${opts.pathname}${opts.search}`)
  }

  // 7. authLost still redirects to '/' even when ?session=sess-42 is present
  const authLostFx = bootInject({ search: '?session=sess-42' })
  authLostFx.sessionStorageStub.setItem('dsh_auth_lost_redirect_at', String(authLostFx.now() - 1000))
  for (const fn of [...(authLostFx.swListeners.message || [])]) {
    fn({ data: { type: 'dsh-pwa-auth-lost' } })
  }
  authLostFx.retry.listeners.click[0]()
  assert.deepStrictEqual(authLostFx.replacedUrls, ['/'], 'authLost manual retry still navigates to /')
})

test('inject.js + direct-client.js: direct ICE 401 and signaling 403 auth-lost strip session from manual and entry-failure retries', async () => {
  const injectSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'inject.js'), 'utf8')
  const iceUtilsSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'ice-url-utils.cjs'), 'utf8')
  const directSrc = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'direct-client.js'), 'utf8')
  const page = await request(SHARED_PORT, { path: '/', headers: { accept: 'text/html', 'accept-language': 'en-US' } })
  const inlineSrc = extractBootShellScript(page.body)

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }

  class MinimalRTCPeerConnection {
    constructor() {
      this.iceGatheringState = 'complete'
      this.connectionState = 'new'
      this.iceConnectionState = 'new'
      this.localDescription = { type: 'offer', sdp: 'v=0\r\na=candidate:1 1 UDP 2122252543 192.168.1.2 50000 typ host\r\n' }
    }
    createDataChannel() {
      return { readyState: 'connecting', send() {}, close() {} }
    }
    async createOffer() { return this.localDescription }
    async setLocalDescription(desc) { this.localDescription = desc }
    async setRemoteDescription() {}
    close() {}
  }

  const runDirectAuthLost = async ({ mode, trigger }) => {
    const fx = createLandscapeBootFixture({ desktop: false, readyState: 'loading', serviceWorker: true })
    fx.win.location.pathname = '/'
    fx.win.location.search = '?session=B'
    fx.win.__DSH_PWA__ = {
      lang: 'en',
      hosted: { direct: true, stunServers: ['stun:stun.example:3478'] },
    }
    fx.win.RTCPeerConnection = MinimalRTCPeerConnection
    fx.win.AbortController = globalThis.AbortController
    fx.win.fetch = async (url) => {
      const u = String(url)
      if (u === '/pwa/direct/ice') {
        if (mode === 'ice-401') return new Response('{}', { status: 401 })
        return new Response(JSON.stringify({ iceServers: [{ urls: ['stun:stun.example:3478'] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (u === '/pwa/direct/signal') {
        return new Response('{}', { status: 403 })
      }
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    fx.sandbox.RTCPeerConnection = MinimalRTCPeerConnection
    fx.sandbox.AbortController = globalThis.AbortController
    fx.sandbox.fetch = (...args) => fx.win.fetch(...args)
    fx.sandbox.Response = Response
    fx.sandbox.Promise = Promise

    const ctx = vm.createContext(fx.sandbox)
    vm.runInContext(injectSrc, ctx, { filename: 'inject.js' })
    vm.runInContext(inlineSrc, ctx, { filename: 'boot-shell.js' })
    fx.doc.readyState = 'interactive'
    for (const fn of [...(fx.docListeners.readystatechange || [])]) fn()

    // Buffer a notification before auth-lost arrives from direct-client.js.
    for (const fn of [...(fx.swListeners.message || [])]) {
      fn({ data: { type: 'dsh-pwa-notification-click', sessionId: 'B', url: '/?session=B' } })
    }

    vm.runInContext(iceUtilsSrc, ctx, { filename: 'ice-url-utils.cjs' })
    vm.runInContext(directSrc, ctx, { filename: 'direct-client.js' })
    await flushMicrotasks()

    assert.strictEqual(fx.win.__DSH_PWA__.authLost, true, `${mode} sets window.__DSH_PWA__.authLost = true`)

    if (trigger === 'manual') {
      const slowTimer = fx.timers.find((timer) => timer.ms === 12000 && !timer.cleared)
      assert.ok(slowTimer, '12s slow timer is armed')
      fx.advanceClock(12_000)
      slowTimer.fn()
      assert.strictEqual(fx.retry.hidden, false, 'Retry button is visible')
      assert.strictEqual(fx.retry.disabled, false, 'Retry button is enabled')
      fx.retry.listeners.click[0]()
      return fx.replacedUrls
    }

    const scriptEl = fx.makeEl('script')
    scriptEl.type = 'module'
    scriptEl.src = 'https://d.example/assets/index-deadbeef.js'
    const prevQuerySelector = fx.doc.querySelector
    fx.doc.querySelector = (sel) => (sel === 'script[type="module"][src]' ? scriptEl : prevQuerySelector(sel))
    for (const fn of [...(fx.winListeners.error || [])]) fn({ target: scriptEl })
    return fx.replacedUrls
  }

  assert.deepStrictEqual(
    await runDirectAuthLost({ mode: 'ice-401', trigger: 'manual' }),
    ['/?__dsh_pwa_retry=1'],
    'direct ICE 401 strips session on manual retry'
  )
  assert.deepStrictEqual(
    await runDirectAuthLost({ mode: 'ice-401', trigger: 'entry' }),
    ['/?__dsh_pwa_retry=2'],
    'direct ICE 401 strips session on entry failure retry'
  )
  assert.deepStrictEqual(
    await runDirectAuthLost({ mode: 'signal-403', trigger: 'manual' }),
    ['/?__dsh_pwa_retry=1'],
    'direct signal 403 strips session on manual retry'
  )
  assert.deepStrictEqual(
    await runDirectAuthLost({ mode: 'signal-403', trigger: 'entry' }),
    ['/?__dsh_pwa_retry=2'],
    'direct signal 403 strips session on entry failure retry'
  )
})
