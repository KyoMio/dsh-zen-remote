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
  const context = vm.createContext({
    self,
    caches,
    fetch: fetchImpl,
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
