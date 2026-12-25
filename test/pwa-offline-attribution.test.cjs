'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')

const SW_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'sw.js'), 'utf8')
const OFFLINE_HTML = fs.readFileSync(path.join(__dirname, '..', 'pwa', 'offline.html'), 'utf8')
const ORIGIN = 'https://hosted.example.test'

function loadSwWithMeta(fetchImpl, metaPayload) {
  const listeners = {}
  const cacheStores = new Map()
  const keyOf = (reqOrKey) => (typeof reqOrKey === 'string' ? reqOrKey : reqOrKey.url)
  const caches = {
    open: async (name) => {
      if (!cacheStores.has(name)) cacheStores.set(name, new Map())
      const store = cacheStores.get(name)
      return {
        match: async (reqOrKey) => store.get(keyOf(reqOrKey)),
        put: async (reqOrKey, res) => { store.set(keyOf(reqOrKey), res) },
        addAll: async (urls) => {
          for (const u of urls) {
            store.set(u, u === '/pwa/offline.html' ? new Response(OFFLINE_HTML, { headers: { 'Content-Type': 'text/html' } }) : { ok: true })
          }
        }
      }
    },
    keys: async () => Array.from(cacheStores.keys())
  }
  const self = {
    location: { origin: ORIGIN },
    skipWaiting() {},
    clients: { claim() {} },
    addEventListener: (type, fn) => { listeners[type] = fn }
  }
  const fetchShellAssetAware = async (req, init) => {
    const rawUrl = typeof req === 'string' ? req : (req && req.url ? req.url : '')
    let pathname = ''
    try { pathname = new URL(rawUrl, ORIGIN).pathname } catch (e) {}
    if (pathname === '/pwa/offline.html') return new Response(OFFLINE_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (pathname === '/pwa/manifest.json') return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (pathname.indexOf('/pwa/icons/') === 0) {
      if (pathname.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
      return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    }
    return fetchImpl(req, init)
  }
  const context = vm.createContext({
    self,
    caches,
    fetch: fetchShellAssetAware,
    URL,
    Set,
    Response,
    AbortController,
    setTimeout,
    clearTimeout,
    console
  })
  vm.runInContext(SW_SOURCE, context, { filename: 'sw.js' })
  return { listeners, caches, metaPayload }
}

async function initWithMeta(sw) {
  await new Promise((resolve) => {
    sw.listeners.install({ waitUntil: (p) => p.then(resolve) })
  })
  if (sw.metaPayload) {
    let waited = Promise.resolve()
    sw.listeners.message({
      data: { type: 'dsh-hosted-meta', ...sw.metaPayload },
      waitUntil: (p) => { waited = Promise.resolve(p) }
    })
    await waited
  }
}

async function navOfflineReason(statusResponseImpl) {
  const sw = loadSwWithMeta(async (req) => {
    if (typeof req === 'string' && req.includes('/status')) {
      return statusResponseImpl()
    }
    throw new Error('network down')
  }, { statusUrl: 'https://status.example.test/status?routeId=abcd', lang: 'en' })
  await initWithMeta(sw)
  let p
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (x) => { p = Promise.resolve(x) }
  })
  const res = await p
  const html = await res.text()
  const match = html.match(/window\.__DSH_OFFLINE_REASON__="([^"]+)"/)
  return match ? match[1] : null
}

test('sw offline attribution classifies desktop_offline, entitlement_paused, and edge_outage cleanly', async () => {
  assert.equal(
    await navOfflineReason(() => new Response(JSON.stringify({ ok: true, data: { state: 'desktop_offline' } }), { status: 200 })),
    'desktop_offline'
  )
  assert.equal(
    await navOfflineReason(() => new Response(JSON.stringify({ ok: true, data: { state: 'entitlement_paused' } }), { status: 200 })),
    'entitlement_paused'
  )
  assert.equal(
    await navOfflineReason(() => new Response(JSON.stringify({ ok: true, data: { state: 'not_found' } }), { status: 200 })),
    'desktop_offline'
  )
  assert.equal(
    await navOfflineReason(() => new Response(JSON.stringify({ ok: true, data: { status: 'desktop_offline' } }), { status: 200 })),
    'desktop_offline'
  )
  assert.equal(
    await navOfflineReason(() => new Response(JSON.stringify({ ok: true, data: { status: 'entitlement_paused' } }), { status: 200 })),
    'entitlement_paused'
  )
  assert.equal(
    await navOfflineReason(() => { throw new Error('timeout') }),
    'edge_outage'
  )
  assert.equal(
    await navOfflineReason(() => new Response('bad gateway', { status: 502 })),
    'edge_outage'
  )
})

test('offline.html renders all 3 attributed states cleanly in ZH and EN with zero billing copy', () => {
  assert.ok(!/订阅|套餐|充值|付费|billing|subscription|upgrade plan/i.test(OFFLINE_HTML))
  const scriptMatch = OFFLINE_HTML.match(/<script>([\s\S]*)<\/script>/)
  assert.ok(scriptMatch)

  for (const [reason, lang, expectedSub] of [
    ['desktop_offline', 'zh-CN', '电脑端未在线'],
    ['entitlement_paused', 'zh-CN', '托管接入已暂停'],
    ['edge_outage', 'zh-CN', '接入节点暂不可达'],
    ['desktop_offline', 'en-US', 'Desktop Offline'],
    ['entitlement_paused', 'en-US', 'Hosted Access Paused'],
    ['edge_outage', 'en-US', 'Edge Node Unavailable']
  ]) {
    let title = ''
    let h1 = ''
    let pHtml = ''
    const doc = {
      documentElement: { lang: '' },
      set title(v) { title = v },
      get title() { return title },
      querySelector(sel) {
        if (sel === 'h1') return { set textContent(v) { h1 = v }, get textContent() { return h1 } }
        return { set innerHTML(v) { pHtml = v }, get innerHTML() { return pHtml } }
      }
    }
    const ctx = vm.createContext({
      navigator: { language: lang },
      location: { search: `?reason=${reason}`, reload() {} },
      window: {},
      document: doc,
      URLSearchParams,
      setInterval: () => 0
    })
    vm.runInContext(scriptMatch[1], ctx)
    assert.equal(h1, expectedSub)
    assert.ok(title.includes(expectedSub))
    assert.ok(pHtml.length > 10)
  }
})

function buildOfflineDomHarness() {
  const mkNode = () => ({
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    onclick: null
  })
  const elements = {
    h1: mkNode(),
    p: mkNode(),
    button: mkNode(),
    '[data-shadow-card]': mkNode(),
    '[data-shadow-device]': mkNode(),
    '[data-shadow-seen]': mkNode(),
    '[data-shadow-check-wrap]': mkNode(),
    '[data-shadow-check-title]': mkNode(),
    '[data-shadow-tip="0"]': mkNode(),
    '[data-shadow-tip="1"]': mkNode(),
    '[data-shadow-poll]': mkNode()
  }
  const listeners = new Map()
  const doc = {
    hidden: false,
    title: '',
    documentElement: { lang: '' },
    querySelector(sel) {
      return elements[sel] || null
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(fn)
    },
    dispatch(type) {
      for (const fn of listeners.get(type) || []) fn({ type })
    }
  }
  return { elements, doc }
}

function runOfflineScript(opts = {}) {
  const { elements, doc } = buildOfflineDomHarness()
  if (typeof opts.hidden === 'boolean') doc.hidden = opts.hidden
  let reloads = 0
  let nextTimerId = 1
  const timers = new Map()
  const allocateTimerId = () => {
    if (!opts.reuseTimerIds) return nextTimerId++
    let id = 1
    while (timers.has(id)) id += 1
    return id
  }
  const clearedIds = []
  const fetchCalls = []
  const winListeners = new Map()
  const store = opts.storage || {}
  const nav = {
    language: opts.lang || 'en-US',
    ...(typeof opts.onLine === 'boolean' ? { onLine: opts.onLine } : {})
  }
  const win = {
    ...(opts.reason !== undefined ? { __DSH_OFFLINE_REASON__: opts.reason } : {}),
    ...(opts.meta !== undefined ? { __DSH_OFFLINE_META__: opts.meta } : {}),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, [])
      winListeners.get(type).push(fn)
    },
    dispatch(type) {
      for (const fn of winListeners.get(type) || []) fn({ type })
    }
  }
  const ctx = vm.createContext({
    navigator: nav,
    location: { search: opts.search || '', reload: () => { reloads += 1 } },
    window: win,
    document: doc,
    URLSearchParams,
    URL,
    Date: opts.Date || Date,
    ...(opts.AbortController ? { AbortController: opts.AbortController } : {}),
    sessionStorage: {
      getItem: (k) => Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null,
      setItem: (k, v) => { store[k] = String(v) },
      removeItem: (k) => { delete store[k] }
    },
    fetch: opts.fetch,
    setTimeout: (fn, delay) => {
      const id = allocateTimerId()
      timers.set(id, { id, fn, delay })
      return id
    },
    clearTimeout: (id) => {
      clearedIds.push(id)
      timers.delete(id)
    }
  })
  const scripts = [...(opts.html || OFFLINE_HTML).matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  assert.ok(scripts.length >= 1)
  for (const code of scripts) vm.runInContext(code, ctx)
  return {
    elements,
    doc,
    win,
    nav,
    store,
    fetchCalls,
    clearedIds,
    get reloads() { return reloads },
    get pendingTimers() { return [...timers.values()] },
    runNextTimer: async () => {
      const next = [...timers.values()][0]
      if (!next) return null
      timers.delete(next.id)
      next.fn()
      await new Promise((r) => setImmediate(r))
      return next
    }
  }
}

test('sw injects validated __DSH_OFFLINE_META__ alongside __DSH_OFFLINE_REASON__ and escapes XSS payloads', async () => {
  const xssName = '</script><img src=x>&\u2028\u2029$&$'
  const lastSeenAt = '2026-12-15T14:00:00.000Z'
  const checkedAt = '2026-12-15T14:05:00.000Z'
  const statusUrl = 'https://status.example.test/status?routeId=shadow-1'

  const sw = loadSwWithMeta(async (req) => {
    if (typeof req === 'string' && req.includes('/status')) {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          state: 'desktop_offline',
          deviceName: `  ${xssName}  `,
          lastSeenAt,
          checkedAt
        }
      }), { status: 200 })
    }
    return new Response('bad gateway', { status: 503 })
  }, { statusUrl, lang: 'zh' })
  await initWithMeta(sw)

  let p
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (x) => { p = Promise.resolve(x) }
  })
  const html = await (await p).text()
  assert.match(html, /window\.__DSH_OFFLINE_REASON__="desktop_offline"/)
  assert.ok(!html.includes('</script><img src=x>'), 'raw HTML must escape </script> inside injected metadata')
  assert.ok(html.includes('\\u003c/script\\u003e\\u003cimg src=x\\u003e\\u0026'))

  // Execute the injected metadata script + offline.html script together.
  const sim = runOfflineScript({
    html,
    lang: 'zh-CN',
    Date: class extends Date { static now() { return Date.parse(checkedAt) } },
    fetch: async () => new Response(JSON.stringify({ ok: true, data: { state: 'desktop_offline' } }), { status: 200 })
  })
  assert.equal(sim.win.__DSH_OFFLINE_REASON__, 'desktop_offline')
  assert.deepEqual(JSON.parse(JSON.stringify(sim.win.__DSH_OFFLINE_META__)), {
    reason: 'desktop_offline',
    state: 'desktop_offline',
    deviceName: xssName,
    lastSeenAt,
    checkedAt,
    statusUrl,
    lang: 'zh'
  })
  assert.equal(sim.elements['[data-shadow-device]'].textContent, xssName)
  assert.equal(sim.elements['[data-shadow-device]'].innerHTML, '')
  assert.equal(sim.elements['[data-shadow-seen]'].textContent, '上次在线：5 分钟前')

  // Reject invalid statusUrl, trim deviceName to 64 chars, and drop non-ISO timestamps.
  const longName = 'A'.repeat(80)
  const swSanitize = loadSwWithMeta(async (req) => {
    if (typeof req === 'string' && req.includes('/status')) {
      return new Response(JSON.stringify({
        ok: true,
        data: {
          state: 'desktop_offline',
          deviceName: ` ${longName} `,
          lastSeenAt: 'not-an-iso-timestamp',
          checkedAt: 'yesterday'
        }
      }), { status: 200 })
    }
    throw new Error('network down')
  }, { statusUrl: 'https://status.example.test/status?routeId=len', lang: 'en' })
  await initWithMeta(swSanitize)
  let p2
  swSanitize.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (x) => { p2 = Promise.resolve(x) }
  })
  const html2 = await (await p2).text()
  const sim2 = runOfflineScript({ html: html2, lang: 'en-US' })
  assert.equal(sim2.win.__DSH_OFFLINE_META__.deviceName, 'A'.repeat(64))
  assert.equal(sim2.win.__DSH_OFFLINE_META__.lastSeenAt, null)
  assert.equal(sim2.win.__DSH_OFFLINE_META__.checkedAt, null)

  // Reject unsafe non-http(s) statusUrl in dsh-hosted-meta.
  const fetchedUrls = []
  const swUnsafe = loadSwWithMeta(async (req) => {
    fetchedUrls.push(typeof req === 'string' ? req : req.url)
    throw new Error('network down')
  }, { statusUrl: 'javascript:alert(1)' })
  await initWithMeta(swUnsafe)
  let p3
  swUnsafe.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (x) => { p3 = Promise.resolve(x) }
  })
  const html3 = await (await p3).text()
  assert.deepEqual(fetchedUrls, [ORIGIN + '/'])
  assert.equal(html3, OFFLINE_HTML)
})

test('offline.html renders Device Shadow card, relative lastSeenAt, and wake checklist in ZH and EN', () => {
  const nowMs = Date.parse('2026-12-15T14:30:00.000Z')
  const FixedDate = class extends Date {
    static now() { return nowMs }
  }

  for (const [lang, lastSeenAt, expectedSeen, expectedTitle, expectedCheckTitle] of [
    ['zh-CN', '2026-12-15T14:29:40.000Z', '上次在线：刚刚', '电脑端未在线', '唤醒检查'],
    ['zh-CN', '2026-12-15T14:18:00.000Z', '上次在线：12 分钟前', '电脑端未在线', '唤醒检查'],
    ['zh-CN', '2026-12-15T11:30:00.000Z', '上次在线：3 小时前', '电脑端未在线', '唤醒检查'],
    ['en-US', '2026-12-15T14:29:40.000Z', 'Last seen just now', 'Desktop Offline', 'Wake checklist'],
    ['en-US', '2026-12-15T14:18:00.000Z', 'Last seen 12 min ago', 'Desktop Offline', 'Wake checklist'],
    ['en-US', '2026-12-15T11:30:00.000Z', 'Last seen 3h ago', 'Desktop Offline', 'Wake checklist']
  ]) {
    const sim = runOfflineScript({
      lang,
      Date: FixedDate,
      reason: 'desktop_offline',
      meta: {
        reason: 'desktop_offline',
        state: 'desktop_offline',
        deviceName: 'Kyomio-MacBook',
        lastSeenAt
      }
    })
    assert.equal(sim.elements.h1.textContent, expectedTitle)
    assert.equal(sim.elements['[data-shadow-card]'].hidden, false)
    assert.equal(sim.elements['[data-shadow-device]'].textContent, 'Kyomio-MacBook')
    assert.equal(sim.elements['[data-shadow-device]'].innerHTML, '')
    assert.equal(sim.elements['[data-shadow-seen]'].textContent, expectedSeen)
    assert.equal(sim.elements['[data-shadow-seen]'].hidden, false)
    assert.equal(sim.elements['[data-shadow-check-wrap]'].hidden, false)
    assert.equal(sim.elements['[data-shadow-check-title]'].textContent, expectedCheckTitle)
    assert.ok(sim.elements['[data-shadow-tip="0"]'].textContent.length > 8)
    assert.ok(sim.elements['[data-shadow-tip="1"]'].textContent.length > 8)
  }

  // Without desktop_offline or device metadata, Device Shadow stays hidden.
  const plain = runOfflineScript({ lang: 'en-US', reason: 'edge_outage' })
  assert.equal(plain.elements['[data-shadow-card]'].hidden, true)
  assert.equal(plain.elements['[data-shadow-check-wrap]'].hidden, true)
})

test('offline.html polls statusUrl with backoff, pauses when hidden, handles dynamic flips, and reloads on ready or Retry', async () => {
  const statusUrl = 'https://status.example.test/status?routeId=poll-1'
  const pollLog = []
  let nextPayload = { ok: true, data: { state: 'desktop_offline', deviceName: 'Office-Mac', lastSeenAt: '2026-12-15T14:25:00.000Z', checkedAt: '2026-12-15T14:30:00.000Z' } }

  const sim = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    meta: {
      reason: 'desktop_offline',
      state: 'desktop_offline',
      deviceName: 'Initial-Mac',
      lastSeenAt: '2026-12-15T14:20:00.000Z',
      checkedAt: '2026-12-15T14:29:00.000Z',
      statusUrl
    },
    fetch: async (url, init) => {
      pollLog.push({ url, init })
      return new Response(JSON.stringify(nextPayload), { status: 200 })
    }
  })

  // Initial load schedules ~5s poll without reloading.
  assert.equal(sim.reloads, 0)
  assert.equal(sim.pendingTimers.length, 1)
  assert.ok(sim.pendingTimers[0].delay >= 4000 && sim.pendingTimers[0].delay <= 6000)

  // Poll 1: still desktop_offline -> updates device shadow, stays on page, backs off to ~10s.
  await sim.runNextTimer()
  assert.equal(pollLog.length, 1)
  assert.equal(pollLog[0].url, statusUrl)
  assert.deepEqual(JSON.parse(JSON.stringify(pollLog[0].init)), { mode: 'cors', credentials: 'omit', cache: 'no-store' })
  assert.equal(sim.reloads, 0)
  assert.equal(sim.elements['[data-shadow-device]'].textContent, 'Office-Mac')
  assert.ok(sim.pendingTimers[0].delay >= 8000 && sim.pendingTimers[0].delay <= 12000)

  // Poll 2: flips dynamically from desktop_offline to entitlement_paused via textContent, backs off to ~20s.
  nextPayload = { ok: true, data: { state: 'entitlement_paused', checkedAt: '2026-12-15T14:30:10.000Z' } }
  await sim.runNextTimer()
  assert.equal(sim.reloads, 0)
  assert.equal(sim.elements.h1.textContent, 'Hosted Access Paused')
  assert.ok(sim.elements.p.textContent.includes('Hosted access') || sim.elements.p.textContent.includes('hosted access'))
  assert.equal(sim.elements['[data-shadow-card]'].hidden, true)
  assert.equal(sim.elements['[data-shadow-check-wrap]'].hidden, true)
  assert.ok(sim.pendingTimers[0].delay >= 16000 && sim.pendingTimers[0].delay <= 24000)

  // Poll 3: still paused -> backs off to ~30s cap.
  await sim.runNextTimer()
  assert.ok(sim.pendingTimers[0].delay >= 24000 && sim.pendingTimers[0].delay <= 36000)

  // Poll 4: remains capped at ~30s.
  await sim.runNextTimer()
  assert.ok(sim.pendingTimers[0].delay >= 24000 && sim.pendingTimers[0].delay <= 36000)

  // Hiding the document clears the pending timer and skips polling until visible again.
  sim.doc.hidden = true
  sim.doc.dispatch('visibilitychange')
  assert.equal(sim.pendingTimers.length, 0)
  assert.ok(sim.clearedIds.length >= 1)

  // Returning to foreground immediately polls; state === 'ready' triggers location.reload().
  nextPayload = { ok: true, data: { state: 'ready', checkedAt: '2026-12-15T14:31:00.000Z' } }
  sim.doc.hidden = false
  sim.doc.dispatch('visibilitychange')
  await new Promise((r) => setImmediate(r))
  assert.equal(pollLog.length, 5)
  assert.equal(sim.reloads, 1)
  assert.equal(sim.elements.button.disabled, true)
  assert.equal(sim.pendingTimers.length, 0)

  // Explicit Retry click reloads even while desktop_offline.
  const manual = runOfflineScript({
    lang: 'zh-CN',
    reason: 'desktop_offline',
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: async () => new Response(JSON.stringify({ state: 'desktop_offline' }), { status: 200 })
  })
  assert.equal(manual.reloads, 0)
  manual.elements.button.onclick()
  assert.equal(manual.reloads, 1)
  assert.equal(manual.elements.button.disabled, true)
  assert.equal(manual.pendingTimers.length, 0)
})

test('A-P2-10 & A-P2-11: offline.html clears stale shadow on not_found, aborts hung polls, defers hidden ready reloads, and probes origin on outage', async () => {
  const statusUrl = 'https://status.example.test/status?routeId=hard-1'

  // 1. not_found clears stale deviceName & lastSeenAt, and ready while hidden defers reload until visible.
  let payload = {
    ok: true,
    data: { state: 'not_found', checkedAt: '2026-12-15T14:32:00.000Z' }
  }
  const sim = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    meta: {
      reason: 'desktop_offline',
      state: 'desktop_offline',
      deviceName: 'Stale-Device',
      lastSeenAt: '2026-12-15T14:10:00.000Z',
      checkedAt: '2026-12-15T14:11:00.000Z',
      statusUrl
    },
    fetch: async () => new Response(JSON.stringify(payload), { status: 200 })
  })
  await sim.runNextTimer()
  assert.equal(sim.elements['[data-shadow-device]'].textContent, 'Desktop')
  assert.equal(sim.elements['[data-shadow-seen]'].hidden, true)

  // Return state='ready' right as document becomes hidden -> must defer reload until visibility returns.
  const simHiddenReady = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: async () => {
      simHiddenReady.doc.hidden = true
      return new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 })
    }
  })
  await simHiddenReady.runNextTimer()
  assert.equal(simHiddenReady.reloads, 0, 'ready response arriving while hidden must not reload immediately')
  simHiddenReady.doc.hidden = false
  simHiddenReady.doc.dispatch('visibilitychange')
  assert.equal(simHiddenReady.reloads, 1, 'deferred reload executes as soon as document becomes visible')

  // 2. Hung fetch aborts via AbortController after 6000ms and unblocks pollInFlight for future polls.
  const signals = []
  let resolveSecond = null
  let fetchIndex = 0
  const simHung = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: (url, init) => {
      fetchIndex += 1
      signals.push(init.signal)
      if (fetchIndex === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return new Promise((resolve) => {
        resolveSecond = () => resolve(new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 }))
      })
    }
  })
  // Trigger initial poll -> adds 6000ms timeout timer
  simHung.pendingTimers[0] && await simHung.runNextTimer()
  assert.equal(signals.length, 1)
  assert.equal(signals[0].aborted, false)
  // Trigger 6000ms timeout timer -> aborts hung fetch & schedules backoff retry
  await simHung.runNextTimer()
  assert.equal(signals[0].aborted, true, 'timeout must abort hung status fetch')
  assert.ok(simHung.pendingTimers.length === 1, 'unblocked pollInFlight schedules retry timer')
  // Retry fires cleanly
  const retryPromise = simHung.runNextTimer()
  assert.equal(signals.length, 2)
  resolveSecond()
  await retryPromise
  assert.equal(simHung.reloads, 1)

  // 3. After 3 consecutive /status failures, probes /?zr_probe=... on original PWA origin and reloads when live shell responds.
  const requestedUrls = []
  let probeOfflineFirst = true
  const simProbe = runOfflineScript({
    lang: 'en-US',
    reason: 'edge_outage',
    AbortController,
    meta: { reason: 'edge_outage', state: 'edge_outage', statusUrl },
    fetch: async (url) => {
      const u = String(url)
      requestedUrls.push(u)
      if (u.startsWith('/?zr_probe=')) {
        if (probeOfflineFirst) {
          probeOfflineFirst = false
          return new Response('<html>offline</html>', { status: 200, headers: { 'X-Zen-Remote-Offline': '1' } })
        }
        return new Response('<html><div id="root"></div></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      throw new Error('edge status unreachable')
    }
  })
  // Error #1 & #2: no origin probe yet
  await simProbe.runNextTimer()
  await simProbe.runNextTimer()
  assert.equal(requestedUrls.filter((u) => u.startsWith('/?zr_probe=')).length, 0)
  // Error #3 -> probes origin, gets X-Zen-Remote-Offline: 1, does NOT reload
  await simProbe.runNextTimer()
  assert.equal(requestedUrls.filter((u) => u.startsWith('/?zr_probe=')).length, 1)
  assert.equal(simProbe.reloads, 0)
  // Error #4 -> probes origin, gets real shell (#root without offline header) -> reloads
  await simProbe.runNextTimer()
  assert.equal(requestedUrls.filter((u) => u.startsWith('/?zr_probe=')).length, 2)
  assert.equal(simProbe.reloads, 1)
})

test('sw skips zr_probe recovery fetches and marks offline fallback responses with X-Zen-Remote-Offline', async () => {
  const sw = loadSwWithMeta(async () => {
    throw new Error('offline')
  }, { statusUrl: 'https://status.example.test/status?routeId=probe-1', lang: 'en' })
  await initWithMeta(sw)

  let probeIntercepted = false
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/?zr_probe=123', mode: 'cors' },
    respondWith: () => { probeIntercepted = true }
  })
  assert.equal(probeIntercepted, false, 'zr_probe requests must bypass service worker interception')

  let navPromise
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (p) => { navPromise = Promise.resolve(p) }
  })
  const offlineRes = await navPromise
  assert.equal(offlineRes.headers.get('X-Zen-Remote-Offline'), '1')
})

test('B-P2-3: offline poll aborts stalled response body streams on status json and zr_probe text and recovers', async () => {
  const statusUrl = 'https://status.example.test/status?routeId=body-stall'
  const encoder = new TextEncoder()

  // 1. Stalled status JSON ReadableStream body triggers 6000ms abort and recovers on next poll
  let statusAttempt = 0
  const statusSignals = []
  const simStalledStatusBody = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: async (_url, init) => {
      statusAttempt += 1
      statusSignals.push(init.signal)
      if (statusAttempt === 1) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('{"ok":true'))
            init.signal.addEventListener('abort', () => {
              controller.error(new Error('stream_aborted'))
            }, { once: true })
          },
        })
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 })
    },
  })
  await simStalledStatusBody.runNextTimer()
  assert.equal(statusSignals[0].aborted, false, 'body still streaming before 6000ms timeout')
  assert.equal(simStalledStatusBody.pendingTimers.length, 1)
  assert.equal(simStalledStatusBody.pendingTimers[0].delay, 6000)
  await simStalledStatusBody.runNextTimer()
  assert.equal(statusSignals[0].aborted, true, 'timeout must abort stalled /status JSON body stream')
  assert.equal(simStalledStatusBody.pendingTimers.length, 1, 'backoff retry scheduled after aborted body')
  await simStalledStatusBody.runNextTimer()
  assert.equal(simStalledStatusBody.reloads, 1)

  // 2. Stalled /?zr_probe= HTML ReadableStream body triggers 6000ms abort and recovers on retry
  let probeAttempt = 0
  const probeSignals = []
  const simStalledProbeBody = runOfflineScript({
    lang: 'en-US',
    reason: 'edge_outage',
    AbortController,
    meta: { reason: 'edge_outage', state: 'edge_outage', statusUrl },
    fetch: async (url, init) => {
      const u = String(url)
      if (u.startsWith('/?zr_probe=')) {
        probeAttempt += 1
        probeSignals.push(init.signal)
        if (probeAttempt === 1) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(encoder.encode('<html>'))
              init.signal.addEventListener('abort', () => {
                controller.error(new Error('probe_stream_aborted'))
              }, { once: true })
            },
          })
          return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/html' } })
        }
        return new Response('<html><div id="root"></div></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      throw new Error('edge status unreachable')
    },
  })
  await simStalledProbeBody.runNextTimer()
  await simStalledProbeBody.runNextTimer()
  await simStalledProbeBody.runNextTimer()
  assert.equal(probeSignals.length, 1)
  assert.equal(probeSignals[0].aborted, false)
  assert.equal(simStalledProbeBody.pendingTimers.length, 1)
  assert.equal(simStalledProbeBody.pendingTimers[0].delay, 6000)
  await simStalledProbeBody.runNextTimer()
  assert.equal(probeSignals[0].aborted, true, 'timeout must abort stalled zr_probe text stream')
  assert.equal(simStalledProbeBody.reloads, 0)
  await simStalledProbeBody.runNextTimer()
  assert.equal(simStalledProbeBody.reloads, 1)
})

test('offline.html: prefers meta.lang over navigator.language, recovers immediately on online, and probes before LAN reload', async () => {
  // 1. meta.lang overrides navigator.language; empty meta.lang falls back to navigator.language.
  const zhFromMeta = runOfflineScript({
    lang: 'en-US',
    meta: { lang: 'zh-CN' }
  })
  assert.equal(zhFromMeta.doc.documentElement.lang, 'zh-CN')
  assert.equal(zhFromMeta.elements.h1.textContent, '离线')
  assert.equal(zhFromMeta.elements.button.textContent, '重试')

  const enFallback = runOfflineScript({
    lang: 'en-US',
    meta: { lang: '' }
  })
  assert.equal(enFallback.doc.documentElement.lang, 'en')
  assert.equal(enFallback.elements.h1.textContent, 'Offline')
  assert.equal(enFallback.elements.button.textContent, 'Retry')

  // 2. Hosted mode: window online resets backoff and triggers immediate poll when visible (skips when hidden).
  const statusUrl = 'https://status.example.test/status?routeId=online-1'
  let hostedPolls = 0
  let hostedReady = false
  const hostedSim = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    storage: { dsh_offline_retry: '3' },
    meta: { reason: 'desktop_offline', statusUrl },
    fetch: async () => {
      hostedPolls += 1
      return new Response(JSON.stringify({ ok: true, data: { state: hostedReady ? 'ready' : 'desktop_offline' } }), { status: 200 })
    }
  })
  assert.equal(hostedPolls, 0)
  assert.equal(hostedSim.pendingTimers.length, 1)
  assert.ok(hostedSim.pendingTimers[0].delay >= 24000, 'starts at 30s backoff')

  // Online while hidden resets backoff without polling.
  hostedSim.doc.hidden = true
  hostedSim.win.dispatch('online')
  await new Promise((r) => setImmediate(r))
  assert.equal(hostedPolls, 0, 'online while hidden does not poll immediately')
  assert.equal(Object.prototype.hasOwnProperty.call(hostedSim.store, 'dsh_offline_retry'), false, 'online resets stored backoff')

  // Online while visible immediately polls without waiting for the 30s timer.
  hostedSim.doc.hidden = false
  hostedReady = true
  hostedSim.win.dispatch('online')
  await new Promise((r) => setImmediate(r))
  assert.equal(hostedPolls, 1, 'online while visible polls immediately')
  assert.equal(hostedSim.reloads, 1, 'immediate poll reloads when status is ready')

  // 3. LAN mode (no statusEndpoint): pauses while hidden or offline, probes origin before reloading.
  const lanProbes = []
  let lanHostUp = false
  const lanHidden = runOfflineScript({
    lang: 'en-US',
    hidden: true,
    onLine: true,
    fetch: async (url) => {
      lanProbes.push(String(url))
      return new Response('<html><div id="root"></div></html>', { status: 200 })
    }
  })
  assert.equal(lanHidden.pendingTimers.length, 0, 'hidden LAN tab schedules zero reconnect timers')
  assert.equal(lanHidden.reloads, 0, 'hidden LAN tab performs zero reloads')
  assert.equal(lanProbes.length, 0, 'hidden LAN tab performs zero probes')

  const lanOffline = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: false,
    fetch: async (url) => {
      lanProbes.push(String(url))
      return new Response('<html><div id="root"></div></html>', { status: 200 })
    }
  })
  assert.equal(lanOffline.pendingTimers.length, 0, 'offline LAN tab schedules zero reconnect timers')
  assert.equal(lanOffline.reloads, 0, 'offline LAN tab performs zero reloads')
  assert.equal(lanProbes.length, 0, 'offline LAN tab performs zero probes')

  // Visible & online LAN tab probes origin and only reloads once probe confirms live shell.
  const lanLive = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: true,
    AbortController,
    fetch: async (url) => {
      lanProbes.push(String(url))
      if (!lanHostUp) {
        return new Response('<html>offline</html>', { status: 503, headers: { 'x-zen-remote-offline': '1' } })
      }
      return new Response('<html><div id="root"></div></html>', { status: 200 })
    }
  })
  assert.equal(lanLive.pendingTimers.length, 1)
  await lanLive.runNextTimer()
  assert.equal(lanProbes.length, 1)
  assert.ok(lanProbes[0].startsWith('/?zr_probe='), 'LAN reconnect probes origin shell before reload')
  assert.equal(lanLive.reloads, 0, 'failed LAN probe does not call location.reload()')
  assert.equal(lanLive.pendingTimers.length, 1, 'failed LAN probe reschedules with backoff')

  // Going online while visible resets backoff and immediately probes; live response triggers reload.
  lanHostUp = true
  lanLive.win.dispatch('online')
  await new Promise((r) => setImmediate(r))
  assert.equal(lanProbes.length, 2, 'online event immediately triggers LAN probe')
  assert.equal(lanLive.reloads, 1, 'successful LAN probe triggers location.reload()')

  // If tab hides before LAN probe resolves, reload is deferred until visibility returns.
  let resolveLanProbe
  const lanDeferred = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: true,
    fetch: () => new Promise((resolve) => { resolveLanProbe = resolve })
  })
  const tickPromise = lanDeferred.runNextTimer()
  lanDeferred.doc.hidden = true
  resolveLanProbe(new Response('<html><div id="root"></div></html>', { status: 200 }))
  await tickPromise
  assert.equal(lanDeferred.reloads, 0, 'LAN probe resolving while hidden defers reload')
  lanDeferred.doc.hidden = false
  lanDeferred.doc.dispatch('visibilitychange')
  assert.equal(lanDeferred.reloads, 1, 'deferred LAN reload runs when tab becomes visible')
})

test('offline.html: LAN probe treats 401/403 as recovered and ignores responses carrying x-zen-remote-offline', async () => {
  for (const status of [401, 403]) {
    const sim = runOfflineScript({
      lang: 'en-US',
      hidden: false,
      onLine: true,
      fetch: async () => new Response('<html>unauthorized</html>', {
        status,
        headers: { 'Content-Type': 'text/html' }
      })
    })
    assert.equal(sim.pendingTimers.length, 1)
    await sim.runNextTimer()
    assert.equal(sim.reloads, 1, 'LAN probe status ' + status + ' without offline header reloads for re-auth')
  }

  for (const status of [401, 503]) {
    const sim = runOfflineScript({
      lang: 'en-US',
      hidden: false,
      onLine: true,
      fetch: async () => new Response('<html>offline</html>', {
        status,
        headers: { 'Content-Type': 'text/html', 'x-zen-remote-offline': '1' }
      })
    })
    assert.equal(sim.pendingTimers.length, 1)
    await sim.runNextTimer()
    assert.equal(sim.reloads, 0, 'LAN probe status ' + status + ' with offline header must not reload')
    assert.equal(sim.pendingTimers.length, 1, 'offline header status reschedules reconnect')
  }

  // Hosted mode: after 3 status errors, a 401 origin probe still triggers reload.
  const statusUrl = 'https://status.example.test/status?routeId=probe-401'
  const probeUrls = []
  const hosted = runOfflineScript({
    lang: 'en-US',
    reason: 'edge_outage',
    AbortController,
    meta: { reason: 'edge_outage', state: 'edge_outage', statusUrl },
    fetch: async (url) => {
      const u = String(url)
      if (u.startsWith('/?zr_probe=')) {
        probeUrls.push(u)
        return new Response('<html>unpaired</html>', { status: 401, headers: { 'Content-Type': 'text/html' } })
      }
      throw new Error('edge status unreachable')
    }
  })
  await hosted.runNextTimer()
  await hosted.runNextTimer()
  await hosted.runNextTimer()
  assert.equal(probeUrls.length, 1)
  assert.equal(hosted.reloads, 1, 'hosted 401 origin probe reloads into pairing flow')
})

test('offline.html: online event aborts a hung in-flight probe and immediately retries in hosted and LAN modes', async () => {
  // Hosted mode
  const hostedStatusUrl = 'https://status.example.test/status?routeId=online-abort'
  const hostedSignals = []
  let hostedCalls = 0
  const hosted = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl: hostedStatusUrl },
    fetch: (_url, init) => {
      hostedCalls += 1
      hostedSignals.push(init.signal)
      if (hostedCalls === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 }))
    }
  })
  hosted.pendingTimers[0] && await hosted.runNextTimer()
  assert.equal(hostedSignals.length, 1)
  assert.equal(hostedSignals[0].aborted, false)
  assert.equal(hosted.reloads, 0)

  hosted.win.dispatch('online')
  assert.equal(hostedSignals[0].aborted, true, 'online aborts the hung hosted status poll')
  await new Promise((r) => setImmediate(r))
  assert.equal(hostedSignals.length, 2, 'online immediately starts a fresh hosted poll')
  assert.equal(hosted.reloads, 1, 'fresh hosted poll reloads when status is ready')

  // LAN mode
  const lanSignals = []
  let lanCalls = 0
  const lan = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: true,
    AbortController,
    fetch: (_url, init) => {
      lanCalls += 1
      lanSignals.push(init.signal)
      if (lanCalls === 1) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      return Promise.resolve(new Response('<html><div id="root"></div></html>', { status: 200 }))
    }
  })
  const hungLanTick = lan.runNextTimer()
  assert.equal(lanSignals.length, 1)
  assert.equal(lanSignals[0].aborted, false)
  assert.equal(lan.reloads, 0)

  lan.win.dispatch('online')
  assert.equal(lanSignals[0].aborted, true, 'online aborts the hung LAN origin probe')
  await hungLanTick
  await new Promise((r) => setImmediate(r))
  assert.equal(lanSignals.length, 2, 'online immediately starts a fresh LAN probe')
  assert.equal(lan.reloads, 1, 'fresh LAN probe reloads when origin shell is live')
})

test('offline.html: a late abort rejection from poll 1 cannot clear poll 2 timeout in hosted or LAN mode', async () => {
  // Hosted mode: poll 1 hangs, online starts poll 2, then poll 1's abort rejection runs.
  const hostedStatusUrl = 'https://status.example.test/status?routeId=abort-timeout'
  const hostedSignals = []
  let hostedCalls = 0
  let releaseHostedPoll1
  const hosted = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl: hostedStatusUrl },
    fetch: (_url, init) => {
      hostedCalls += 1
      hostedSignals.push(init.signal)
      if (hostedCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseHostedPoll1 = () => reject(new Error('aborted'))
        })
      }
      if (hostedCalls === 2) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('poll_timeout')),
            { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 }))
    }
  })
  hosted.pendingTimers[0] && await hosted.runNextTimer()
  assert.equal(hostedSignals.length, 1)
  const hostedPoll2TimerCount = () => hosted.pendingTimers.filter((t) => t.delay === 6000).length
  assert.equal(hostedPoll2TimerCount(), 1, 'poll 1 registers its own 6000ms timeout')

  hosted.win.dispatch('online')
  assert.equal(hostedSignals.length, 2, 'online starts replacement poll 2 immediately')
  assert.equal(hostedSignals[1].aborted, false)
  assert.equal(hostedPoll2TimerCount(), 1, 'poll 2 registers its own 6000ms timeout')
  releaseHostedPoll1()
  await new Promise((r) => setImmediate(r))
  assert.equal(hostedPoll2TimerCount(), 1, 'poll 1 abort rejection must not clear poll 2 6000ms timeout')

  await hosted.runNextTimer()
  assert.equal(hostedSignals[1].aborted, true, 'poll 2 6000ms timeout aborts its own hung request')
  assert.equal(hosted.reloads, 0)
  assert.equal(hosted.pendingTimers.length, 1, 'poll 2 timeout schedules the backoff retry')
  await hosted.runNextTimer()
  assert.equal(hostedCalls, 3, 'backoff retry starts poll 3')
  assert.equal(hosted.reloads, 1, 'poll 3 recovers and reloads')

  // LAN mode: probe 1 hangs, online starts probe 2, then probe 1's abort rejection runs.
  const lanSignals = []
  let lanCalls = 0
  let releaseLanPoll1
  const lan = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: true,
    AbortController,
    fetch: (_url, init) => {
      lanCalls += 1
      lanSignals.push(init.signal)
      if (lanCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseLanPoll1 = () => reject(new Error('aborted'))
        })
      }
      if (lanCalls === 2) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('poll_timeout')),
            { once: true })
        })
      }
      return Promise.resolve(new Response('<html><div id="root"></div></html>', { status: 200 }))
    }
  })
  await lan.runNextTimer()
  assert.equal(lanSignals.length, 1)
  const lanPoll2TimerCount = () => lan.pendingTimers.filter((t) => t.delay === 6000).length
  assert.equal(lanPoll2TimerCount(), 1, 'LAN probe 1 registers its own 6000ms timeout')

  lan.win.dispatch('online')
  assert.equal(lanSignals.length, 2, 'online starts replacement LAN probe 2 immediately')
  assert.equal(lanPoll2TimerCount(), 1, 'LAN probe 2 registers its own 6000ms timeout')
  releaseLanPoll1()
  await new Promise((r) => setImmediate(r))
  assert.equal(lanPoll2TimerCount(), 1, 'LAN probe 1 abort rejection must not clear probe 2 6000ms timeout')

  await lan.runNextTimer()
  assert.equal(lanSignals[1].aborted, true, 'LAN probe 2 6000ms timeout aborts its own hung request')
  assert.equal(lan.reloads, 0)
  assert.equal(lan.pendingTimers.length, 1, 'LAN probe 2 timeout reschedules reconnect')
  await lan.runNextTimer()
  assert.equal(lanCalls, 3, 'LAN reconnect tick starts probe 3')
  assert.equal(lan.reloads, 1, 'LAN probe 3 recovers and reloads')
})

test('offline.html: reused timer IDs from an aborted poll cannot clear the replacement 6000ms timeout', async () => {
  // Hosted mode with a smallest-available timer ID allocator; poll 1 timer is cleared
  // before poll 2 starts, so poll 2 receives the same ID poll 1 held.
  const hostedStatusUrl = 'https://status.example.test/status?routeId=reuse-id'
  const hostedSignals = []
  let hostedCalls = 0
  let releaseHostedPoll1
  const hosted = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    AbortController,
    reuseTimerIds: true,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl: hostedStatusUrl },
    fetch: (_url, init) => {
      hostedCalls += 1
      hostedSignals.push(init.signal)
      if (hostedCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseHostedPoll1 = () => reject(new Error('aborted'))
        })
      }
      if (hostedCalls === 2) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('poll_timeout')),
            { once: true })
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 }))
    }
  })
  hosted.pendingTimers[0] && await hosted.runNextTimer()
  assert.equal(hostedSignals.length, 1)
  const hostedPoll1TimerId = hosted.pendingTimers[0].id
  const hostedPoll2Timers = () => hosted.pendingTimers.filter((t) => t.delay === 6000)
  assert.equal(hostedPoll2Timers().length, 1)

  hosted.win.dispatch('online')
  assert.equal(hostedSignals.length, 2, 'online starts replacement poll 2 immediately')
  const hostedPoll2TimerId = hostedPoll2Timers()[0].id
  assert.equal(hostedPoll2TimerId, hostedPoll1TimerId, 'replacement poll 2 reuses poll 1 timer ID')
  releaseHostedPoll1()
  await new Promise((r) => setImmediate(r))
  assert.equal(hostedPoll2Timers().length, 1, 'poll 1 abort cannot clear reused-ID poll 2 timeout')
  assert.equal(hostedPoll2Timers()[0].id, hostedPoll2TimerId)

  await hosted.runNextTimer()
  assert.equal(hostedSignals[1].aborted, true, 'reused-ID poll 2 timeout still fires and aborts poll 2')
  assert.equal(hosted.reloads, 0)
  assert.equal(hosted.pendingTimers.length, 1, 'poll 2 timeout still schedules backoff retry')
  await hosted.runNextTimer()
  assert.equal(hostedCalls, 3, 'backoff retry starts poll 3')
  assert.equal(hosted.reloads, 1, 'poll 3 recovers and reloads')

  // LAN mode with the same reused-ID allocator.
  const lanSignals = []
  let lanCalls = 0
  let releaseLanPoll1
  const lan = runOfflineScript({
    lang: 'en-US',
    hidden: false,
    onLine: true,
    AbortController,
    reuseTimerIds: true,
    fetch: (_url, init) => {
      lanCalls += 1
      lanSignals.push(init.signal)
      if (lanCalls === 1) {
        return new Promise((_resolve, reject) => {
          releaseLanPoll1 = () => reject(new Error('aborted'))
        })
      }
      if (lanCalls === 2) {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(new Error('poll_timeout')),
            { once: true })
        })
      }
      return Promise.resolve(new Response('<html><div id="root"></div></html>', { status: 200 }))
    }
  })
  await lan.runNextTimer()
  assert.equal(lanSignals.length, 1)
  const lanPoll1TimerId = lan.pendingTimers[0].id
  const lanPoll2Timers = () => lan.pendingTimers.filter((t) => t.delay === 6000)
  assert.equal(lanPoll2Timers().length, 1)

  lan.win.dispatch('online')
  assert.equal(lanSignals.length, 2, 'online starts replacement LAN probe 2 immediately')
  const lanPoll2TimerId = lanPoll2Timers()[0].id
  assert.equal(lanPoll2TimerId, lanPoll1TimerId, 'replacement LAN probe 2 reuses probe 1 timer ID')
  releaseLanPoll1()
  await new Promise((r) => setImmediate(r))
  assert.equal(lanPoll2Timers().length, 1, 'LAN probe 1 abort cannot clear reused-ID probe 2 timeout')
  assert.equal(lanPoll2Timers()[0].id, lanPoll2TimerId)

  await lan.runNextTimer()
  assert.equal(lanSignals[1].aborted, true, 'reused-ID LAN probe 2 timeout still fires and aborts probe 2')
  assert.equal(lan.reloads, 0)
  assert.equal(lan.pendingTimers.length, 1, 'LAN probe 2 timeout still schedules reconnect')
  await lan.runNextTimer()
  assert.equal(lanCalls, 3, 'LAN reconnect tick starts probe 3')
  assert.equal(lan.reloads, 1, 'LAN probe 3 recovers and reloads')
})

test('sw: offline navigation preserves stored hosted-meta lang in status success and failure fallback paths', async () => {
  for (const mode of ['status-ok', 'status-fail']) {
    const statusUrl = 'https://status.example.test/status?routeId=lang-' + mode
    const sw = loadSwWithMeta(async (req) => {
      const u = typeof req === 'string' ? req : req.url
      if (u === statusUrl) {
        if (mode === 'status-fail') throw new Error('status unreachable')
        return new Response(JSON.stringify({
          ok: true,
          data: { state: 'desktop_offline', deviceName: 'Lab-Mac' }
        }), { status: 200 })
      }
      throw new Error('origin offline')
    }, { statusUrl, lang: 'zh' })
    await initWithMeta(sw)

    let nav
    sw.listeners.fetch({
      request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
      respondWith: (p) => { nav = Promise.resolve(p) }
    })
    const html = await (await nav).text()
    assert.match(html, /window\.__DSH_OFFLINE_META__=/)
    assert.match(html, /"lang":"zh"/, mode + ': generated offline HTML carries stored lang')

    const sim = runOfflineScript({
      html,
      lang: 'en-US',
      fetch: async () => new Response(JSON.stringify({ ok: true, data: { state: 'desktop_offline' } }), { status: 200 })
    })
    assert.equal(sim.doc.documentElement.lang, 'zh-CN', mode + ': stored meta.lang overrides navigator.language en-US')
    assert.equal(
      sim.elements.h1.textContent,
      mode === 'status-ok' ? '电脑端未在线' : '接入节点暂不可达',
      mode + ': Chinese offline title rendered'
    )
    assert.equal(sim.elements.button.textContent, '重试', mode + ': Chinese retry button rendered')
  }
})

test('offline.html: hosted mode pauses polling when offline, aborts on offline event, guards visibilitychange, and resumes on online', async () => {
  const statusUrl = 'https://status.example.test/status?routeId=hosted-offline-guard'

  // 1. Starting offline in hosted mode schedules zero timers and performs zero fetches.
  let coldCalls = 0
  const coldOffline = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    hidden: false,
    onLine: false,
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: async () => {
      coldCalls += 1
      return new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 })
    }
  })
  assert.equal(coldOffline.pendingTimers.length, 0, 'offline hosted startup schedules zero poll timers')
  assert.equal(coldCalls, 0, 'offline hosted startup performs zero fetch calls')

  // Visibility toggle while offline must not start pollOnce() or probeOriginShell().
  coldOffline.doc.hidden = true
  coldOffline.doc.dispatch('visibilitychange')
  coldOffline.doc.hidden = false
  coldOffline.doc.dispatch('visibilitychange')
  await new Promise((r) => setImmediate(r))
  assert.equal(coldCalls, 0, 'visibilitychange while offline does not trigger hosted poll')
  assert.equal(coldOffline.pendingTimers.length, 0, 'visibilitychange while offline schedules zero timers')

  // 2. Dispatching offline while a hosted poll is in flight aborts it and clears timers;
  //    late rejection from the aborted poll must not advance backoff or reschedule.
  const signals = []
  const urls = []
  let releaseAbortedPoll
  let readyOnNext = false
  const live = runOfflineScript({
    lang: 'en-US',
    reason: 'desktop_offline',
    hidden: false,
    onLine: true,
    storage: { dsh_offline_retry: '2' },
    AbortController,
    meta: { reason: 'desktop_offline', state: 'desktop_offline', statusUrl },
    fetch: (url, init) => {
      urls.push(String(url))
      signals.push(init.signal)
      if (urls.length === 1) {
        return new Promise((_resolve, reject) => {
          releaseAbortedPoll = () => reject(new Error('aborted'))
        })
      }
      return Promise.resolve(new Response(JSON.stringify({
        ok: true,
        data: { state: readyOnNext ? 'ready' : 'desktop_offline' }
      }), { status: 200 }))
    }
  })
  assert.equal(live.pendingTimers.length, 1, 'online hosted startup schedules initial poll')
  await live.runNextTimer()
  assert.equal(urls.length, 1)
  assert.equal(signals[0].aborted, false)

  live.nav.onLine = false
  live.win.dispatch('offline')
  assert.equal(signals[0].aborted, true, 'offline event aborts in-flight hosted poll')
  assert.equal(live.pendingTimers.length, 0, 'offline event clears pending poll timers')

  // Late rejection after offline abort must not mutate backoff or reschedule.
  releaseAbortedPoll()
  await new Promise((r) => setImmediate(r))
  assert.equal(live.store.dsh_offline_retry, '2', 'late rejection after offline abort does not advance backoff')
  assert.equal(live.pendingTimers.length, 0, 'late rejection after offline abort does not reschedule')

  // Visibility return while still offline does not poll or probe.
  live.doc.hidden = true
  live.doc.dispatch('visibilitychange')
  live.doc.hidden = false
  live.doc.dispatch('visibilitychange')
  await new Promise((r) => setImmediate(r))
  assert.equal(urls.length, 1, 'returning to foreground while offline does not poll')
  assert.equal(live.pendingTimers.length, 0)

  // Online while hidden resets backoff without polling immediately; returning to foreground polls.
  live.doc.hidden = true
  live.nav.onLine = true
  live.win.dispatch('online')
  await new Promise((r) => setImmediate(r))
  assert.equal(Object.prototype.hasOwnProperty.call(live.store, 'dsh_offline_retry'), false, 'online resets stored backoff')
  assert.equal(urls.length, 1, 'online while hidden defers polling until visible')

  readyOnNext = true
  live.doc.hidden = false
  live.doc.dispatch('visibilitychange')
  await new Promise((r) => setImmediate(r))
  assert.equal(urls.length, 2, 'returning to foreground after online immediately polls')
  assert.equal(live.reloads, 1, 'recovered hosted poll triggers reload')

  // 3. Error callback and finalizeError do not trigger probeOriginShell or advance backoff when offline.
  const errorUrls = []
  let failCallCount = 0
  let rejectThirdPoll
  const errSim = runOfflineScript({
    lang: 'en-US',
    reason: 'edge_outage',
    hidden: false,
    onLine: true,
    AbortController,
    meta: { reason: 'edge_outage', state: 'edge_outage', statusUrl },
    fetch: (url) => {
      const u = String(url)
      errorUrls.push(u)
      failCallCount += 1
      if (failCallCount <= 2) {
        return Promise.reject(new Error('edge unreachable'))
      }
      if (failCallCount === 3) {
        return new Promise((_resolve, reject) => {
          rejectThirdPoll = () => reject(new Error('network lost'))
        })
      }
      return Promise.resolve(new Response(JSON.stringify({ ok: true, data: { state: 'ready' } }), { status: 200 }))
    }
  })
  // First 2 failures happen while online -> consecutiveStatusErrors becomes 2, backoff becomes 2.
  await errSim.runNextTimer()
  await errSim.runNextTimer()
  assert.equal(errorUrls.length, 2)
  assert.equal(errSim.store.dsh_offline_retry, '2')

  // 3rd poll starts online, then device goes offline before rejection settles.
  await errSim.runNextTimer()
  assert.equal(errorUrls.length, 3)
  errSim.nav.onLine = false
  rejectThirdPoll()
  await new Promise((r) => setImmediate(r))
  assert.equal(errorUrls.filter((u) => u.startsWith('/?zr_probe=')).length, 0, 'offline failure must not invoke probeOriginShell')
  assert.equal(errSim.store.dsh_offline_retry, '2', 'offline failure must not advance backoff')
  assert.equal(errSim.pendingTimers.length, 0, 'offline failure must not reschedule next poll')

  // Online while visible immediately resets backoff and polls to recovery.
  errSim.nav.onLine = true
  errSim.win.dispatch('online')
  await new Promise((r) => setImmediate(r))
  assert.equal(errorUrls.length, 4, 'online event resumes hosted polling immediately')
  assert.equal(errSim.reloads, 1, 'resumed hosted poll reloads when ready')

  // 4. Going offline while probeOriginShell() is in flight prevents finalizeError from advancing backoff or rescheduling.
  const probeGuardUrls = []
  let rejectProbe
  const probeGuardSim = runOfflineScript({
    lang: 'en-US',
    reason: 'edge_outage',
    hidden: false,
    onLine: true,
    AbortController,
    meta: { reason: 'edge_outage', state: 'edge_outage', statusUrl },
    fetch: (url) => {
      const u = String(url)
      probeGuardUrls.push(u)
      if (u.startsWith('/?zr_probe=')) {
        return new Promise((_resolve, reject) => {
          rejectProbe = () => reject(new Error('probe lost'))
        })
      }
      return Promise.reject(new Error('edge unreachable'))
    }
  })
  await probeGuardSim.runNextTimer()
  await probeGuardSim.runNextTimer()
  assert.equal(probeGuardSim.store.dsh_offline_retry, '2')
  // 3rd status error triggers probeOriginShell() while online.
  await probeGuardSim.runNextTimer()
  assert.equal(probeGuardUrls.filter((u) => u.startsWith('/?zr_probe=')).length, 1)
  // Device goes offline before probeOriginShell() resolves false into finalizeError().
  probeGuardSim.nav.onLine = false
  rejectProbe()
  await new Promise((r) => setImmediate(r))
  assert.equal(probeGuardSim.store.dsh_offline_retry, '2', 'finalizeError while offline must not advance backoff')
  assert.equal(probeGuardSim.pendingTimers.length, 0, 'finalizeError while offline must not reschedule next poll')
})

test('sw & offline.html: same-origin statusUrl omits credentials on status fetches while keeping same-origin recovery probe', async () => {
  const sameOriginStatusUrl = ORIGIN + '/api/v1/hosted-pwa/status?routeId=0123456789abcdef'
  const swStatusCalls = []
  const sw = loadSwWithMeta(async (req, init) => {
    const u = typeof req === 'string' ? req : req.url
    if (u === sameOriginStatusUrl) {
      swStatusCalls.push({ url: u, init })
      return new Response(JSON.stringify({
        ok: true,
        data: { state: 'desktop_offline', deviceName: 'Studio-Mac', checkedAt: '2026-12-15T14:30:00.000Z' }
      }), { status: 200 })
    }
    return new Response('tunnel unavailable', { status: 503 })
  }, { statusUrl: sameOriginStatusUrl, lang: 'en' })
  await initWithMeta(sw)

  // 1. SW 503 navigation fallback fetches same-origin statusUrl with credentials: 'omit'.
  let navPromise
  sw.listeners.fetch({
    request: { method: 'GET', url: ORIGIN + '/', mode: 'navigate' },
    respondWith: (p) => { navPromise = Promise.resolve(p) }
  })
  const html = await (await navPromise).text()
  assert.equal(swStatusCalls.length, 1)
  assert.equal(swStatusCalls[0].url, sameOriginStatusUrl)
  assert.equal(swStatusCalls[0].init.mode, 'cors')
  assert.equal(swStatusCalls[0].init.credentials, 'omit')
  assert.equal(swStatusCalls[0].init.cache, 'no-store')

  // 2. offline.html polls same-origin statusUrl with credentials: 'omit' and reloads when ready.
  const pollCalls = []
  let nextState = 'desktop_offline'
  const sim = runOfflineScript({
    html,
    lang: 'en-US',
    AbortController,
    fetch: async (url, init) => {
      pollCalls.push({ url: String(url), init })
      return new Response(JSON.stringify({
        ok: true,
        data: { state: nextState, checkedAt: '2026-12-15T14:31:00.000Z' }
      }), { status: 200 })
    }
  })
  await sim.runNextTimer()
  assert.equal(pollCalls.length, 1)
  assert.equal(pollCalls[0].url, sameOriginStatusUrl)
  assert.equal(pollCalls[0].init.mode, 'cors')
  assert.equal(pollCalls[0].init.credentials, 'omit')
  assert.equal(pollCalls[0].init.cache, 'no-store')
  assert.equal(sim.reloads, 0)

  nextState = 'ready'
  await sim.runNextTimer()
  assert.equal(pollCalls.length, 2)
  assert.equal(pollCalls[1].init.credentials, 'omit')
  assert.equal(sim.reloads, 1)

  // 3. After 3 same-origin status failures (each omitting credentials), probeOriginShell still uses credentials: 'same-origin'.
  const recoveryCalls = []
  const recoverySim = runOfflineScript({
    html,
    lang: 'en-US',
    AbortController,
    fetch: async (url, init) => {
      const u = String(url)
      recoveryCalls.push({ url: u, init })
      if (u.startsWith('/?zr_probe=')) {
        return new Response('<html><div id="root"></div></html>', { status: 200, headers: { 'Content-Type': 'text/html' } })
      }
      throw new Error('status unreachable')
    }
  })
  await recoverySim.runNextTimer()
  await recoverySim.runNextTimer()
  await recoverySim.runNextTimer()
  const statusAttempts = recoveryCalls.filter((c) => c.url === sameOriginStatusUrl)
  const probeAttempts = recoveryCalls.filter((c) => c.url.startsWith('/?zr_probe='))
  assert.equal(statusAttempts.length, 3)
  for (const attempt of statusAttempts) {
    assert.equal(attempt.init.credentials, 'omit')
  }
  assert.equal(probeAttempts.length, 1)
  assert.equal(probeAttempts[0].init.credentials, 'same-origin')
  assert.equal(recoverySim.reloads, 1)
})
