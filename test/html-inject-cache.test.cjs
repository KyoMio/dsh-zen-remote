/* dsh-zen-remote · HTML injection L1/L2 cache, single-pass scan & 304 short-circuit tests */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert')
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const crypto = require('node:crypto')
const { startGateway, request, stopAll, pairDevice, REMOTE_HEADERS } = require('./util.cjs')

const ROOT = path.join(__dirname, '..')
const SERVER_SOURCE = fs.readFileSync(path.join(ROOT, 'lan-gate-server.cjs'), 'utf8')
const INJECT_JS = fs.readFileSync(path.join(ROOT, 'pwa', 'inject.js'), 'utf8')

function buildRealisticDshHtml(opts) {
  const o = opts || {}
  const rev = o.rev || 'a1b2c3d4e5f6'
  const bootGraph = o.rawBootGraph !== undefined ? o.rawBootGraph : JSON.stringify({
    rev,
    release: { version: '0.3.0', commit: 'deadbeef' },
    entries: [
      { id: '@deepseek-ai/dsh-client-modules', rev: '1111aaaa2222bbbb', url: '/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1111aaaa2222bbbb' },
      { id: '@deepseek-ai/dsh-client-ui-layout', rev: '3333cccc4444dddd', url: '/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=3333cccc4444dddd' },
    ],
    batches: [
      {
        phase: 'boot',
        url: '/plugins/??@deepseek-ai/dsh-client-modules/client.js,@deepseek-ai/dsh-client-ui-layout/client.js&rev=5555eeee6666ffff',
        rev: '5555eeee6666ffff',
        entries: ['@deepseek-ai/dsh-client-modules', '@deepseek-ai/dsh-client-ui-layout'],
      },
    ],
  })
  const headTags = [
    '<meta charset="utf-8">',
    o.noViewport ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    o.withAppleMeta ? '<meta name="apple-mobile-web-app-capable" content="no">\n<meta name="mobile-web-app-capable" content="no">\n<link rel="apple-touch-icon" href="/old-apple.png">' : '',
    o.withIcons ? '<link rel="icon" href="/old-icon.ico"><link rel="shortcut icon" href="/old-shortcut.ico">' : '',
    '<link rel="manifest" href="./manifest.webmanifest" />',
    '<link rel="stylesheet" href="/assets/index-Abc12345.css">',
    '<link rel="preload" as="script" href="/plugins/??@deepseek-ai/dsh-client-ui-layout/client.js&rev=3333cccc4444dddd">',
    '<script src="/plugins/??@deepseek-ai/dsh-client-modules/client.js&rev=1111aaaa2222bbbb"></script>',
    o.noEntryScript ? '' : '<script type="module" src="/assets/index-Abc12345.js"></script>',
    o.withPickerScript ? '<script>globalThis["__DSH_DIRECTORY_PICKER_BACKEND__"] = {"kind":"native"}</script>' : '',
    bootGraph === null ? '' : `<script>globalThis["__DSH_BOOT__"] = ${bootGraph}</script>`,
  ].filter(Boolean).join('\n')
  const headBlock = o.noHead
    ? headTags
    : (o.unclosedHead ? `<head>\n${headTags}` : `<head>\n${headTags}\n</head>`)
  const bodyInner = [
    o.existingBootShell ? '<div id="dsh-zen-boot" data-state="starting"></div>' : '',
    o.noSpaRoot ? '<main>preview</main>' : '<div id="root"></div>',
    '<script>window.__DSH_BOOT_READY__ = true</script>',
    o.bodyInScript ? '<script>var x = "<body>";</script>' : '',
  ].filter(Boolean).join('\n')
  const bodyClose = o.duplicateBodyClose ? '</body>\n</body>' : '</body>'
  const htmlClose = o.duplicateHtmlClose ? '</html></html>' : (o.trailingAfterHtml ? '</html><div>trailing</div>' : '</html>')
  return `<!doctype html><html lang="en">${headBlock}<body>\n${bodyInner}\n${bodyClose}${htmlClose}`
}

function loadHtmlPipelineSandbox() {
  const start = SERVER_SOURCE.indexOf('const UUID_POLYFILL =')
  const end = SERVER_SOURCE.indexOf('// ---- push ')
  const sigStart = SERVER_SOURCE.indexOf('function hashText(value)')
  const sigEnd = SERVER_SOURCE.indexOf('function resolveComboEntriesForRequest(')
  assert.ok(start > 0 && end > start, 'found HTML injection block')
  assert.ok(sigStart > 0 && sigEnd > sigStart, 'found signature & cache block')

  const sandbox = {
    URL,
    String,
    RegExp,
    JSON,
    Buffer,
    Map,
    Array,
    Boolean,
    Object,
    Number,
    crypto,
    fs: { readFileSync: () => INJECT_JS },
    path: { join: (...a) => a.join('/') },
    PWA_DIR: '/pwa',
    pwaAssetCache: new Map(),
    HOSTED_RELAY_ID_RE: /^[a-z0-9][a-z0-9._-]{0,63}$/i,
    HOSTED_ENABLED: false,
    HOSTED_ROUTE_ID: '',
    HOSTED_STATUS_URL: '',
    HOSTED_STUN_SERVERS: [],
    HOSTED_ICE_SERVERS: [],
    state: { vapid: { publicKey: 'BTestVapidPublicKey_1234567890' } },
    _vapidStatus: 'configured',
    vapidSubjectStatus() { return sandbox._vapidStatus },
    esc(v) {
      return String(v || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
    },
    copyOf(lang) {
      return { pairLoadHint: lang === 'en' ? 'Loading...' : '正在加载…' }
    },
    net: { isIPv4: () => false, isIPv6: () => false },
  }
  const code = [
    SERVER_SOURCE.slice(start, end),
    SERVER_SOURCE.slice(sigStart, sigEnd),
    '({ SPA_ROOT_RE, UUID_POLYFILL, MANIFEST_LINK, FAVICON_LINK, THEME_META, APPLE_META, APPLE_TOUCH, PWA_BOOT_CACHE_MAX, HTML_INJECT_CACHE_MAX })',
  ].join('\n')
  const exportsObj = vm.runInNewContext(code, sandbox)
  Object.assign(sandbox, exportsObj)
  return sandbox
}

function referencePipeline(sandbox, rawHtml, kind, lang, manifestHref, pathContext, viaGateway) {
  let html = String(rawHtml || '')
  if (viaGateway === true) html = sandbox.rewriteDirectoryPickerBackend(html)
  html = sandbox.injectDeviceAttr(html, kind)
  if (kind !== 'desktop') html = sandbox.coverViewport(html)
  html = sandbox.stripExistingManifestLink(html)
  html = sandbox.stripExistingIconLinks(html)
  html = sandbox.stripExistingAppleMeta(html)
  let headInsert = -1
  let headClose = -1
  sandbox.eachHtmlTag(html, function (tagName, attrs, tag) {
    if (tagName !== 'head') return
    if (tag.closing) {
      if (headInsert >= 0 && headClose < 0) headClose = tag.start
      return
    }
    if (headInsert < 0) headInsert = tag.end
  }, true)
  if (headInsert >= 0) {
    const headTail = headClose > headInsert ? headClose : html.length
    const manifestTag = manifestHref ? ('<link rel="manifest" href="' + sandbox.esc(manifestHref) + '">') : sandbox.MANIFEST_LINK
    const head = html.slice(headInsert, headTail)
    const firstAsset = kind === 'desktop' || !sandbox.SPA_ROOT_RE.test(html) ? -1 : sandbox.firstLaunchAssetIndex(head)
    const boot = '<script>' + sandbox.UUID_POLYFILL + '</script>' + sandbox.pwaBoot(lang, viaGateway)
    const links = sandbox.FAVICON_LINK + manifestTag + sandbox.THEME_META + sandbox.APPLE_META + sandbox.APPLE_TOUCH +
      '<link rel="stylesheet" href="/pwa/app.css">'
    const content = firstAsset < 0 ? head + links + boot : head.slice(0, firstAsset) + boot + head.slice(firstAsset) + links
    html = html.slice(0, headInsert) + content + html.slice(headTail)
    if (kind !== 'desktop') html = sandbox.injectBootShell(html, lang, pathContext)
  }
  const bootSig = sandbox.bootGraphSignatureFromHtml(html)
  const structureValid = sandbox.isLaunchStructureValid(html) && Boolean(bootSig) && Boolean(sandbox.parseBootManifestFromHtml(html))
  const etag = structureValid
    ? sandbox.weakEtagForSignature(sandbox.launchSignatureFromHtml(html, bootSig, sandbox.pwaBootDigest(lang, viaGateway)))
    : null
  return { html, structureValid, etag }
}

test('single-pass + L1/L2 cache matches reference HTML and weak ETag byte-for-byte across matrix and malformed shells', () => {
  const sb = loadHtmlPipelineSandbox()
  const docs = [
    { name: 'standard', html: buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true }) },
    { name: 'apple-meta-adjacent-links', html: buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true }).replace('<meta name="apple-mobile-web-app-capable" content="no">\n', '<meta name="apple-mobile-web-app-capable" content="no"><link rel="icon" href="/x.ico">\n\n') },
    { name: 'no-viewport', html: buildRealisticDshHtml({ noViewport: true, withPickerScript: true }) },
    { name: 'no-head', html: buildRealisticDshHtml({ noHead: true }) },
    { name: 'unclosed-head', html: buildRealisticDshHtml({ unclosedHead: true }) },
    { name: 'dup-body-close', html: buildRealisticDshHtml({ duplicateBodyClose: true }) },
    { name: 'dup-html-close', html: buildRealisticDshHtml({ duplicateHtmlClose: true }) },
    { name: 'trailing-after-html', html: buildRealisticDshHtml({ trailingAfterHtml: true }) },
    { name: 'no-entry-script', html: buildRealisticDshHtml({ noEntryScript: true }) },
    { name: 'bad-boot-json', html: buildRealisticDshHtml({ rawBootGraph: '{not valid json' }) },
    { name: 'missing-boot-graph', html: buildRealisticDshHtml({ rawBootGraph: null }) },
    { name: 'existing-boot-shell', html: buildRealisticDshHtml({ existingBootShell: true }) },
    { name: 'no-spa-root', html: buildRealisticDshHtml({ noSpaRoot: true }) },
    { name: 'body-in-script', html: buildRealisticDshHtml({ bodyInScript: true }) },
  ]
  const kinds = [undefined, 'phone', 'desktop']
  const langs = ['zh', 'en']
  const viaGateways = [true, false]
  const manifestHrefs = ['', '/pwa/manifest.json?handoff=tok_1234567890abcdef']
  const pathContexts = [
    { path: 'lan', edge: '', home: '' },
    { path: 'hosted', edge: 'edge-us-1', home: 'home-ap-2' },
  ]

  for (const doc of docs) {
    const buf = Buffer.from(doc.html, 'utf8')
    for (const kind of kinds) {
      for (const lang of langs) {
        for (const viaGateway of viaGateways) {
          const prepared = sb.prepareHtmlInjection(buf, kind, lang, viaGateway)
          for (const manifestHref of manifestHrefs) {
            for (const pathContext of pathContexts) {
              const ref = referencePipeline(sb, doc.html, kind, lang, manifestHref, pathContext, viaGateway)
              const actualHtml = prepared.render(manifestHref, pathContext)
              const label = `${doc.name} kind=${kind} lang=${lang} via=${viaGateway} handoff=${Boolean(manifestHref)} path=${pathContext.path}`
              assert.strictEqual(actualHtml, ref.html, `HTML mismatch: ${label}`)
              assert.strictEqual(prepared.structureValid, ref.structureValid, `structureValid mismatch: ${label}`)
              assert.strictEqual(prepared.etag, ref.etag, `ETag mismatch: ${label}`)
            }
          }
          // Verify injectHtml direct helper matches too
          const directActual = sb.injectHtml(doc.html, kind, lang, manifestHrefs[1], pathContexts[1], viaGateway)
          const directRef = referencePipeline(sb, doc.html, kind, lang, manifestHrefs[1], pathContexts[1], viaGateway)
          assert.strictEqual(directActual, directRef.html, `injectHtml mismatch: ${doc.name} kind=${kind} lang=${lang} via=${viaGateway}`)
        }
      }
    }
  }
})

test('L1 pwaBootCache and L2 htmlInjectCache enforce bounded LRU size limits', () => {
  const sb = loadHtmlPipelineSandbox()
  for (let i = 0; i < 40; i++) {
    sb.HOSTED_ROUTE_ID = `route-${i}`
    sb.getPwaBootEntry('en', true)
  }
  assert.ok(sb.pwaBootCache.size <= sb.PWA_BOOT_CACHE_MAX, `pwaBootCache size ${sb.pwaBootCache.size} exceeds max ${sb.PWA_BOOT_CACHE_MAX}`)
  assert.strictEqual(sb.pwaBootCache.size, sb.PWA_BOOT_CACHE_MAX)

  sb.HOSTED_ROUTE_ID = 'route-stable'
  for (let i = 0; i < 40; i++) {
    const doc = buildRealisticDshHtml({ rev: `rev-${i.toString(16).padStart(8, '0')}` })
    sb.prepareHtmlInjection(Buffer.from(doc, 'utf8'), 'phone', 'en', true)
  }
  assert.ok(sb.htmlInjectCache.size <= sb.HTML_INJECT_CACHE_MAX, `htmlInjectCache size ${sb.htmlInjectCache.size} exceeds max ${sb.HTML_INJECT_CACHE_MAX}`)
  assert.strictEqual(sb.htmlInjectCache.size, sb.HTML_INJECT_CACHE_MAX)
})

test('E2E 304 short-circuit preserves headers, isolates per-device handoffs, and invalidates on VAPID/hosted config changes', async () => {
  let currentHtml = buildRealisticDshHtml({ withAppleMeta: true, withIcons: true, withPickerScript: true })
  const upstream = http.createServer((req, res) => {
    const url = req.url || '/'
    if (url.includes('token=')) {
      res.writeHead(303, { location: '/', 'set-cookie': 'dsh-auth-x=v; Path=/; HttpOnly; SameSite=Strict' })
      res.end()
      return
    }
    if (!String(req.headers.cookie || '').includes('dsh-auth-x=')) {
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('401 Unauthorized')
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Vary': 'Accept-Language',
    })
    res.end(currentHtml)
  })
  await new Promise((resolve, reject) => {
    upstream.on('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  const gw = startGateway(0, upstream.address().port, {
    LAN_GATE_HOSTED_ENABLED: '1',
    LAN_GATE_UPSTREAM_TOKEN_URL: `http://127.0.0.1:${upstream.address().port}/?token=test-exchange-token`,
  })
  try {
    const port = await gw.ready
    const dev1 = await pairDevice(port)
    const dev2 = await pairDevice(port)
    const h1 = { ...REMOTE_HEADERS, accept: 'text/html', cookie: dev1.cookie, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1' }
    const h2 = { ...REMOTE_HEADERS, accept: 'text/html', cookie: dev2.cookie, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1' }

    // 1. Cold 200 for device 1 & warm 200 for device 2: same ETag, distinct handoff URLs
    const r1 = await request(port, { path: '/', headers: h1 })
    assert.strictEqual(r1.status, 200)
    assert.match(r1.headers.etag || '', /^W\/"[A-Za-z0-9_-]{32}"$/)
    const m1 = /<link rel="manifest" href="(\/pwa\/manifest\.json\?handoff=[^"]+)">/.exec(r1.body)
    assert.ok(m1, 'device 1 receives handoff manifestHref')

    const r2 = await request(port, { path: '/', headers: h2 })
    assert.strictEqual(r2.status, 200)
    assert.strictEqual(r2.headers.etag, r1.headers.etag, 'ETag is device-independent (strips manifest query)')
    const m2 = /<link rel="manifest" href="(\/pwa\/manifest\.json\?handoff=[^"]+)">/.exec(r2.body)
    assert.ok(m2, 'device 2 receives handoff manifestHref')
    assert.notStrictEqual(m1[1], m2[1], 'each device gets its own handoff token')

    // 2. Warm 304 short-circuit on GET and HEAD: headers match cache-miss path
    const r304 = await request(port, { path: '/', headers: { ...h1, 'if-none-match': r1.headers.etag } })
    assert.strictEqual(r304.status, 304)
    assert.strictEqual(r304.body, '')
    assert.strictEqual(r304.headers.etag, r1.headers.etag)
    assert.strictEqual(r304.headers['cache-control'], 'no-store')
    assert.ok(String(r304.headers.vary || '').toLowerCase().includes('accept-language'), 'preserves upstream Vary')
    assert.ok(String(r304.headers.vary || '').toLowerCase().includes('accept-encoding'), 'appends Vary: Accept-Encoding')
    const setCookies = Array.isArray(r304.headers['set-cookie']) ? r304.headers['set-cookie'] : [r304.headers['set-cookie']].filter(Boolean)
    assert.ok(setCookies.some((c) => c.includes('dsh-auth-x=v')), 'preserves auth-exchange Set-Cookie on 304')

    const r304Dev2 = await request(port, {
      path: '/',
      headers: { ...h2, cookie: `${dev2.cookie}; dsh-auth-x=v`, 'if-none-match': r2.headers.etag },
    })
    assert.strictEqual(r304Dev2.status, 304)
    assert.strictEqual(r304Dev2.headers.etag, r1.headers.etag)

    // Verify 304 short-circuit skips issueInstallHandoff completely for a newly paired device
    const dev3 = await pairDevice(port)
    const stateBefore304 = JSON.parse(fs.readFileSync(path.join(gw.home, 'lan-gate-state.json'), 'utf8'))
    const handoffsBefore = Object.keys(stateBefore304.installHandoffs || {}).length
    const r304Dev3 = await request(port, {
      path: '/',
      headers: { ...REMOTE_HEADERS, accept: 'text/html', cookie: `${dev3.cookie}; dsh-auth-x=v`, 'accept-language': 'en-US,en;q=0.9', 'x-dsh-sw-revalidate': '1', 'if-none-match': r1.headers.etag },
    })
    assert.strictEqual(r304Dev3.status, 304)
    const stateAfter304 = JSON.parse(fs.readFileSync(path.join(gw.home, 'lan-gate-state.json'), 'utf8'))
    const handoffsAfter = Object.keys(stateAfter304.installHandoffs || {}).length
    assert.strictEqual(handoffsAfter, handoffsBefore, '304 short-circuit must not mint a new install handoff')

    // 3. VAPID subject update invalidates caches immediately -> new ETag, old ETag gets 200 (never stale 304)
    const vapidUpdate = await request(port, {
      method: 'POST',
      path: '/lan-gate/vapid-subject',
      body: { vapidSubject: 'mailto:ops@example.com', source: 'oauth-auto' },
    })
    assert.strictEqual(vapidUpdate.status, 200)
    const afterVapid = await request(port, { path: '/', headers: { ...h1, 'if-none-match': r1.headers.etag } })
    assert.strictEqual(afterVapid.status, 200, 'old ETag must not get 304 after VAPID subject status change')
    assert.notStrictEqual(afterVapid.headers.etag, r1.headers.etag, 'VAPID change produces a new ETag')

    // New ETag now hits 304
    const afterVapid304 = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterVapid.headers.etag } })
    assert.strictEqual(afterVapid304.status, 304)

    // 4. Hosted config update invalidates caches immediately -> new ETag, old ETag gets 200
    const hostedUpdate = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: {
        mode: 'gateway-tls',
        routeId: 'route-cache-test',
        fqdn: 'cache-test.example.com',
        statusUrl: 'https://status.example.com',
        stunServers: ['stun:stun.example.com:3478'],
      },
    })
    assert.strictEqual(hostedUpdate.status, 200)
    const afterHosted = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterVapid.headers.etag } })
    assert.strictEqual(afterHosted.status, 200, 'old ETag must not get 304 after hosted config change')
    assert.notStrictEqual(afterHosted.headers.etag, afterVapid.headers.etag, 'hosted config change produces a new ETag')

    // Clearing hosted config invalidates caches again
    const hostedClear = await request(port, {
      method: 'POST',
      path: '/lan-gate/hosted/reload-cert',
      body: { clear: true },
    })
    assert.strictEqual(hostedClear.status, 200)
    const afterClear = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterHosted.headers.etag } })
    assert.strictEqual(afterClear.status, 200, 'old ETag must not get 304 after hosted config clear')
    assert.strictEqual(afterClear.headers.etag, afterVapid.headers.etag, 'clearing hosted config restores previous ETag')

    // 5. Malformed upstream HTML degrades gracefully: no ETag, never 304
    currentHtml = buildRealisticDshHtml({ noHead: true })
    const malformed = await request(port, { path: '/', headers: { ...h1, 'if-none-match': afterClear.headers.etag } })
    assert.strictEqual(malformed.status, 200)
    assert.strictEqual(malformed.headers.etag, undefined, 'malformed HTML must not emit ETag')
  } finally {
    await stopAll(upstream, gw.child)
  }
})
