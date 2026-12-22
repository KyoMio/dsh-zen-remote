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
  const fetchShellAssetAware = async (req) => {
    const rawUrl = typeof req === 'string' ? req : (req && req.url ? req.url : '')
    let pathname = ''
    try { pathname = new URL(rawUrl, ORIGIN).pathname } catch (e) {}
    if (pathname === '/pwa/offline.html') return new Response(OFFLINE_HTML, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
    if (pathname === '/pwa/manifest.json') return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/manifest+json' } })
    if (pathname.indexOf('/pwa/icons/') === 0) {
      if (pathname.endsWith('.svg')) return new Response('<svg/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } })
      return new Response('png', { status: 200, headers: { 'Content-Type': 'image/png' } })
    }
    return fetchImpl(req)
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
      const id = nextTimerId++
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
    statusUrl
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
  assert.deepEqual(JSON.parse(JSON.stringify(pollLog[0].init)), { mode: 'cors', cache: 'no-store' })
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

