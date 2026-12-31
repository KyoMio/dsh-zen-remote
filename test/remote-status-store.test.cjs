'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')

async function settle() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

const ALWAYS_VISIBLE = { visible: () => true, subscribe: () => () => {} }

function makeHintSource() {
  const src = {
    listener: undefined,
    attached: 0,
    detached: 0,
    subscribe(listener) {
      src.attached += 1
      src.listener = listener
      return () => { src.detached += 1; src.listener = undefined }
    },
    fire() { if (src.listener !== undefined) src.listener() },
  }
  return src
}

function makeFakeFetch(statusState = 'offline') {
  const fake = {
    calls: [],
    statusState,
    hold: false,
    releaseHint: undefined,
  }
  fake.fetch = async (url, init) => {
    const method = init?.method ?? 'GET'
    fake.calls.push({ url, method })
    if (method === 'POST') {
      if (fake.hold) await new Promise((resolve) => { fake.releaseHint = resolve })
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ state: fake.statusState, versionMismatch: false, serverName: 's', closed: {} }),
    }
  }
  return fake
}

const hintPosts = (fake) => fake.calls.filter((call) => call.method === 'POST')
const statusGets = (fake) => fake.calls.filter((call) => call.method === 'GET')

let storeMod
async function importStore() {
  storeMod ??= await import('../src/client-data/remote-status.ts')
  return storeMod
}

async function makeStore(fake, src, gapMs) {
  const { createRemoteStatusStore } = await importStore()
  return createRemoteStatusStore(fake.fetch, ALWAYS_VISIBLE, 60_000, src, gapMs)
}

test('hint: one event = exactly one POST to client/network-hint and follow-up refresh', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 })
  const { NETWORK_HINT_ROUTE } = await importStore()
  const src = makeHintSource()
  const fake = makeFakeFetch('offline')
  const store = await makeStore(fake, src)
  const off = store.subscribe(() => {})
  try {
    await settle()
    assert.equal(statusGets(fake).length, 1)
    src.fire()
    await settle()
    const posts = hintPosts(fake)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].url, NETWORK_HINT_ROUTE)
    assert.equal(statusGets(fake)[0].url, '/_dsh/zen-remote/client/remote-status')
    assert.deepEqual(fake.calls.map((call) => call.method), ['GET', 'POST', 'GET'])
  } finally { off() }
})

test('hint: in-flight dedupe collapses overlapping hints', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 })
  const src = makeHintSource()
  const fake = makeFakeFetch('offline')
  fake.hold = true
  const store = await makeStore(fake, src)
  const off = store.subscribe(() => {})
  try {
    await settle()
    src.fire()
    await settle()
    assert.equal(hintPosts(fake).length, 1)
    src.fire()
    await settle()
    assert.equal(hintPosts(fake).length, 1)
    fake.releaseHint()
    await settle()
    assert.equal(hintPosts(fake).length, 1)
  } finally { off() }
})

test('hint: the client-side gap refuses a fast second event and admits after gap', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 })
  const src = makeHintSource()
  const fake = makeFakeFetch('offline')
  const store = await makeStore(fake, src, 50)
  const off = store.subscribe(() => {})
  try {
    await settle()
    src.fire()
    await settle()
    assert.equal(hintPosts(fake).length, 1)
    src.fire()
    await settle()
    assert.equal(hintPosts(fake).length, 1)
    t.mock.timers.tick(60)
    src.fire()
    await settle()
    assert.equal(hintPosts(fake).length, 2)
  } finally { off() }
})

test('lifecycle: hint source attach/detach/re-attach, manual notify, no source, and windowNetworkHint under Node', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 })
  const src = makeHintSource()
  const fake = makeFakeFetch('offline')
  const store = await makeStore(fake, src)
  assert.equal(src.attached, 0)
  const off = store.subscribe(() => {})
  assert.equal(src.attached, 1)
  await settle()
  store.notifyNetworkRestored()
  await settle()
  assert.equal(hintPosts(fake).length, 1)
  assert.equal(fake.calls.at(-1).method, 'GET')
  off()
  assert.equal(src.detached, 1)
  const off2 = store.subscribe(() => {})
  assert.equal(src.attached, 2)
  off2()
  assert.equal(src.detached, 2)

  const noSrcFake = makeFakeFetch('offline')
  const noSrcStore = await makeStore(noSrcFake)
  const offNoSrc = noSrcStore.subscribe(() => {})
  try {
    await settle()
    assert.equal(statusGets(noSrcFake).length, 1)
    assert.equal(noSrcStore.getSnapshot().ready, true)
    noSrcStore.notifyNetworkRestored()
    await settle()
    assert.equal(hintPosts(noSrcFake).length, 1)
  } finally { offNoSrc() }

  const { windowNetworkHint } = await importStore()
  let fired = 0
  const detach = windowNetworkHint.subscribe(() => { fired += 1 })
  assert.equal(typeof detach, 'function')
  detach()
  assert.doesNotThrow(detach)
  const nodeFake = makeFakeFetch('offline')
  const nodeStore = await makeStore(nodeFake, windowNetworkHint)
  const offNode = nodeStore.subscribe(() => {})
  try {
    await settle()
    assert.equal(hintPosts(nodeFake).length, 0)
    assert.equal(fired, 0)
  } finally { offNode() }
})

test('gate: healthy (online) swallows hint; undefined/offline passes', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 10_000 })
  {
    const src = makeHintSource()
    const fake = makeFakeFetch('online')
    const store = await makeStore(fake, src)
    const off = store.subscribe(() => {})
    try {
      await settle()
      assert.equal(store.getSnapshot().view?.state, 'online')
      src.fire()
      await settle()
      assert.equal(hintPosts(fake).length, 0)
      assert.equal(statusGets(fake).length, 1)
      store.notifyNetworkRestored()
      await settle()
      assert.equal(hintPosts(fake).length, 0)
    } finally { off() }
  }

  {
    const src = makeHintSource()
    const fake = makeFakeFetch('offline')
    const store = await makeStore(fake, src, 50)
    const off = store.subscribe(() => {})
    try {
      src.fire()
      await settle()
      assert.equal(store.getSnapshot().ready, true)
      assert.equal(hintPosts(fake).length, 1)

      t.mock.timers.tick(60)
      const before = fake.calls.length
      src.fire()
      await settle()
      const recent = fake.calls.slice(before)
      assert.ok(recent.some((call) => call.method === 'POST'))
      assert.equal(recent.at(-1).method, 'GET')
    } finally { off() }
  }
})

function multiServerBody() {
  return {
    state: 'online',
    versionMismatch: false,
    serverName: 'A-main',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    servers: {
      aaaa1111: { state: 'online', versionMismatch: false, serverName: 'A-main', bridgedPlugins: ['dsh-better-sidebar'] },
      bbbb2222: { state: 'offline', versionMismatch: false, serverName: 'B-backup', bridgedPlugins: [] },
    },
  }
}

const tKey = (key) => `#${key}`

test('MS-6: parseRemoteStatusBody, resolveServerStatusView, describeRemoteStatus, bannerText', async () => {
  const { parseRemoteStatusBody, resolveServerStatusView, describeRemoteStatus, bannerText } = await importStore()
  const now = 1_700_000_000_000
  const view = parseRemoteStatusBody(multiServerBody(), now)
  assert.deepEqual(view.servers.aaaa1111, {
    state: 'online', versionMismatch: false, serverName: 'A-main', bridgedPlugins: ['dsh-better-sidebar'],
  })
  assert.deepEqual(view.servers.bbbb2222, {
    state: 'offline', versionMismatch: false, serverName: 'B-backup', bridgedPlugins: [],
  })
  assert.equal(view.state, 'online')
  assert.equal(view.serverName, 'A-main')
  assert.deepEqual(view.bridgedPlugins, ['dsh-better-sidebar'])

  assert.deepEqual(parseRemoteStatusBody({ servers: 'garbage' }, now).servers, {})
  assert.deepEqual(parseRemoteStatusBody({ servers: 42 }, now).servers, {})
  assert.deepEqual(parseRemoteStatusBody({ servers: ['a'] }, now).servers, {})
  assert.deepEqual(
    parseRemoteStatusBody({ servers: { aaaa1111: 'garbage' } }, now).servers.aaaa1111,
    { state: 'offline', versionMismatch: false, serverName: '', bridgedPlugins: [] },
  )
  assert.deepEqual(
    parseRemoteStatusBody({ servers: { aaaa1111: { state: 'online', bridgedPlugins: 'x', versionMismatch: 1 } } }, now).servers.aaaa1111,
    { state: 'online', versionMismatch: false, serverName: '', bridgedPlugins: [] },
  )
  assert.deepEqual(parseRemoteStatusBody({ servers: { '': { state: 'online' } } }, now).servers, {})

  const legacy = parseRemoteStatusBody({ state: 'online', serverName: 's', closed: { s1: 'idle' } }, now)
  assert.deepEqual(legacy.servers, {})
  assert.equal(legacy.state, 'online')

  assert.equal(resolveServerStatusView(view, 'zr~aaaa1111~s1'), view.servers.aaaa1111)
  assert.equal(resolveServerStatusView(view, 'zr~bbbb2222~s2'), view.servers.bbbb2222)
  assert.equal(resolveServerStatusView(view, 'zr~cccc3333~x'), undefined)
  assert.equal(resolveServerStatusView(view, 'session-local'), undefined)
  assert.equal(resolveServerStatusView(view, undefined), view)
  assert.equal(resolveServerStatusView(view), view)
  assert.equal(resolveServerStatusView(undefined, 'zr~aaaa1111~s1'), undefined)
  assert.equal(resolveServerStatusView(null, 'zr~aaaa1111~s1'), undefined)
  const handView = { state: 'online', versionMismatch: false, serverName: 's', closed: {}, bridgedPlugins: [], asOf: 1 }
  assert.equal(resolveServerStatusView(handView, 'zr~aaaa1111~s1'), handView)

  assert.deepEqual(describeRemoteStatus(view, tKey, 'zr~aaaa1111~s1'), { state: 'online', hoverText: '#remoteStatusOnline' })
  assert.deepEqual(describeRemoteStatus(view, tKey, 'zr~bbbb2222~s2'), { state: 'offline', hoverText: '#remoteStatusOffline' })
  assert.deepEqual(describeRemoteStatus(view, tKey), { state: 'online', hoverText: '#remoteStatusOnline' })
  assert.deepEqual(describeRemoteStatus(view, tKey, 'zr~cccc3333~x'), { state: 'offline', hoverText: '#remoteStatusOffline' })
  assert.deepEqual(describeRemoteStatus(undefined, tKey, 'zr~aaaa1111~s1'), { state: 'offline', hoverText: '#remoteStatusOffline' })

  const mismatched = parseRemoteStatusBody({
    ...multiServerBody(),
    servers: {
      ...multiServerBody().servers,
      bbbb2222: { state: 'online', versionMismatch: true, serverName: 'B-backup', bridgedPlugins: [] },
    },
  }, 1)
  assert.deepEqual(describeRemoteStatus(mismatched, tKey, 'zr~bbbb2222~s2'), { state: 'mismatch', hoverText: '#remoteStatusMismatch' })

  assert.equal(bannerText(view, 'zr~aaaa1111~s1', tKey), undefined)
  assert.equal(bannerText(view, 'zr~bbbb2222~s2', tKey), '#remoteBannerOffline')
  const closed = parseRemoteStatusBody({ ...multiServerBody(), closed: { 'zr~bbbb2222~s2': 'idle' } }, 1)
  assert.equal(bannerText(closed, 'zr~bbbb2222~s2', tKey), '#remoteBannerClosedIdle')
  assert.equal(bannerText(closed, 'zr~aaaa1111~s1', tKey), undefined)
})

test('PB-14 & MS-6: bridgedPlugins parsing, shouldStampBridgeAttribute, and shouldStampBridgeForSession', async () => {
  const {
    parseRemoteStatusBody,
    shouldStampBridgeAttribute,
    shouldStampBridgeForSession,
    bridgeStampAttribute,
  } = await importStore()
  const now = 1_700_000_000_000

  assert.deepEqual(parseRemoteStatusBody({ state: 'online', bridgedPlugins: ['dsh-better-sidebar', 'other-panel'] }, now).bridgedPlugins, ['dsh-better-sidebar', 'other-panel'])
  assert.deepEqual(parseRemoteStatusBody({ bridgedPlugins: ['dsh-better-sidebar', 42, null, '', 'x'] }, now).bridgedPlugins, ['dsh-better-sidebar', 'x'])
  assert.deepEqual(parseRemoteStatusBody({ state: 'online' }, now).bridgedPlugins, [])
  assert.deepEqual(parseRemoteStatusBody({ bridgedPlugins: 'dsh-better-sidebar' }, now).bridgedPlugins, [])
  assert.deepEqual(parseRemoteStatusBody({ bridgedPlugins: { 0: 'dsh-better-sidebar' } }, now).bridgedPlugins, [])
  assert.deepEqual(parseRemoteStatusBody('garbage', now).bridgedPlugins, [])

  assert.equal(bridgeStampAttribute('dsh-better-sidebar'), 'data-zr-bridge-dsh-better-sidebar')
  assert.equal(bridgeStampAttribute('other-panel'), 'data-zr-bridge-other-panel')
  // Scoped npm names are legal PLUGIN_PATTERN inputs but their `@` / `/` throw
  // InvalidCharacterError in setAttribute. The escape form carries the raw name
  // losslessly, so names the old dash folding merged stay distinct stamps.
  const scopedStamp = bridgeStampAttribute('@scope/my-plugin')
  assert.equal(scopedStamp, `data-zr-bridge--${Buffer.from('@scope/my-plugin', 'utf8').toString('hex')}`)
  assert.match(scopedStamp, /^data-zr-bridge--[0-9a-f]+$/)
  assert.notEqual(scopedStamp, bridgeStampAttribute('@scope-my-plugin'), 'the escaped form never collapses onto a plain name')
  // Four names that all fell onto one attribute once. Plain names stay verbatim;
  // every other shape takes the hex escape, so no two plugins can be bridged as
  // one, and `dsh-better-sidebar` keeps the literal its stylesheet gates on.
  const colliding = ['dsh-better-sidebar', '@dsh/better-sidebar', '@dsh-better/sidebar', 'dsh.better-sidebar']
  const collisionStamps = colliding.map((plugin) => bridgeStampAttribute(plugin))
  assert.equal(collisionStamps[0], 'data-zr-bridge-dsh-better-sidebar')
  assert.equal(new Set(collisionStamps).size, colliding.length, `the four names must produce four distinct attributes, got ${JSON.stringify(collisionStamps)}`)
  for (const [index, attr] of collisionStamps.entries()) {
    assert.match(attr, /^data-zr-bridge-{1,2}[a-z0-9_-]+$/, 'every stamp is a legal html attribute name')
    const hex = /^data-zr-bridge--([0-9a-f]+)$/.exec(attr)
    if (hex !== null) {
      assert.equal(Buffer.from(hex[1], 'hex').toString('utf8'), colliding[index], 'the escape form decodes back to the raw plugin name')
    }
  }
  assert.equal(shouldStampBridgeAttribute(['dsh-better-sidebar'], 'dsh-better-sidebar'), true)
  assert.equal(shouldStampBridgeAttribute(['other-panel'], 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeAttribute(undefined, 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeAttribute('dsh-better-sidebar', 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeAttribute(null, 'dsh-better-sidebar'), false)

  const checkView = parseRemoteStatusBody({ state: 'online', versionMismatch: true, serverName: 'srv', closed: { s1: 'idle' } }, 1)
  assert.equal(checkView.state, 'online')
  assert.equal(checkView.versionMismatch, true)
  assert.equal(checkView.serverName, 'srv')
  assert.deepEqual(checkView.closed, { s1: 'idle' })
  assert.equal(checkView.asOf, 1)

  const msView = parseRemoteStatusBody(multiServerBody(), 1)
  assert.equal(shouldStampBridgeForSession(msView, 'zr~aaaa1111~s1', 'dsh-better-sidebar'), true)
  assert.equal(shouldStampBridgeForSession(msView, 'zr~bbbb2222~s2', 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeForSession(msView, 'zr~aaaa1111~s1', 'other-panel'), false)
  assert.equal(shouldStampBridgeForSession(msView, 'zr~cccc3333~x', 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeForSession(msView, undefined, 'dsh-better-sidebar'), true)
  assert.equal(shouldStampBridgeForSession(msView, 'session-local', 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeForSession(undefined, 'zr~aaaa1111~s1', 'dsh-better-sidebar'), false)

  const legacy = parseRemoteStatusBody({ state: 'online', bridgedPlugins: ['dsh-better-sidebar'] }, 1)
  assert.equal(shouldStampBridgeForSession(legacy, 'zr~aaaa1111~s1', 'dsh-better-sidebar'), true)
})

test('M28: explicit empty servers map never falls back for a virtual session status or bridge stamp', async () => {
  const {
    parseRemoteStatusBody,
    resolveServerStatusView,
    describeRemoteStatus,
    shouldStampBridgeForSession,
  } = await importStore()
  const view = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    servers: {},
  }, 1_700_000_000_000)
  assert.equal(view.hasServersMap, true)
  assert.equal(view.state, 'online')
  assert.deepEqual(view.bridgedPlugins, ['dsh-better-sidebar'])

  const virtualB = 'zr~bbbb2222~srv-b'
  assert.equal(resolveServerStatusView(view, virtualB), undefined)
  assert.equal(resolveServerStatusView(view, 'srv-b'), undefined)
  assert.deepEqual(describeRemoteStatus(view, tKey, virtualB), { state: 'offline', hoverText: '#remoteStatusOffline' })
  assert.equal(shouldStampBridgeForSession(view, virtualB, 'dsh-better-sidebar'), false)
  assert.equal(resolveServerStatusView(view, 'session-local'), undefined)
  assert.equal(shouldStampBridgeForSession(view, 'session-local', 'dsh-better-sidebar'), false)

  // A populated map also stays strict for a server it does not contain.
  const populated = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'ServerA',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    servers: {
      bbbb2222: { state: 'online', versionMismatch: false, serverName: 'ServerB', bridgedPlugins: [] },
    },
  }, 1_700_000_000_000)
  assert.equal(resolveServerStatusView(populated, 'zr~cccc3333~srv-c'), undefined)
  assert.deepEqual(describeRemoteStatus(populated, tKey, 'zr~cccc3333~srv-c'), {
    state: 'offline',
    hoverText: '#remoteStatusOffline',
  })
  assert.equal(shouldStampBridgeForSession(populated, 'zr~cccc3333~srv-c', 'dsh-better-sidebar'), false)
  assert.equal(shouldStampBridgeForSession(populated, virtualB, 'dsh-better-sidebar'), false)

  // Only a legacy body without a servers map keeps the top-level fallback.
  const legacy = parseRemoteStatusBody({
    state: 'online',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
  }, 1_700_000_000_000)
  assert.equal(legacy.hasServersMap, false)
  assert.equal(resolveServerStatusView(legacy, virtualB), legacy)
  assert.equal(shouldStampBridgeForSession(legacy, virtualB, 'dsh-better-sidebar'), true)
})

test('MS-6: switching remote A to remote B re-judges the bridge stamp without a new poll', async (t) => {
  const attrs = new Map()
  const root = {
    setAttribute: (name, value) => { attrs.set(name, value) },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => { attrs.delete(name) },
    style: { setProperty() {}, removeProperty() {} },
  }
  const realFetch = globalThis.fetch
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  globalThis.document = {
    documentElement: root,
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      state: 'online',
      closed: {},
      bridgedPlugins: ['dsh-better-sidebar'],
      servers: {
        aaaa1111: { state: 'online', bridgedPlugins: ['dsh-better-sidebar'] },
        bbbb2222: { state: 'online', bridgedPlugins: [] },
      },
    }),
  })

  const SESSION_A = 'zr~aaaa1111~s1'
  const SESSION_B = 'zr~bbbb2222~s2'
  const currentListeners = new Set()
  const uiSession = {
    current: {
      value: { key: SESSION_A },
      subscribe: (listener) => { currentListeners.add(listener); return () => { currentListeners.delete(listener) } },
    },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => { effects.set(label, producer) },
    get: (name) => (name === 'uiSession' ? uiSession : undefined),
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [SESSION_A]: { retainedBy: { mainView: 1 } },
            [SESSION_B]: { retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
    },
  }
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts')
  const { CLIENT_ADAPTER_RULES } = await import('../src/client/adapter-rules/index.ts')
  const { bridgeStampAttribute, getRemoteStatusStore } = await importStore()
  const sidebarStampAttr = bridgeStampAttribute('dsh-better-sidebar')
  installRemoteSessionGuard(ctx, CLIENT_ADAPTER_RULES)
  const dispose = effects.get('dsh-zen-remote: bridge stamp')()
  t.after(() => {
    dispose()
    globalThis.fetch = realFetch
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
  })

  await getRemoteStatusStore().refresh()
  assert.equal(attrs.get(sidebarStampAttr), '1')

  uiSession.current.value = { key: SESSION_B }
  for (const listener of currentListeners) listener()
  assert.equal(attrs.has(sidebarStampAttr), false)

  uiSession.current.value = { key: SESSION_A }
  for (const listener of currentListeners) listener()
  assert.equal(attrs.get(sidebarStampAttr), '1')
})

test('T7 chat silence: RemoteStatusIcon and RemoteComposerBanner never alter state on gatewayOutdated/pluginOutdated', async () => {
  const { bannerText, describeRemoteStatus } = await importStore()
  const t = (key) => key
  const onlineView = {
    state: 'online',
    versionMismatch: false,
    serverName: 'study-pc',
    closed: {},
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'study-pc',
        closed: {},
      },
    },
  }
  const desc = describeRemoteStatus(onlineView, t, 'zr~aaaa1111~s1')
  assert.equal(desc.state, 'online')
  assert.equal(bannerText(onlineView, 'zr~aaaa1111~s1', t), undefined)

  // Only true incompatible uses the existing disconnect state
  const incompatDesc = describeRemoteStatus(
    { state: 'incompatible', versionMismatch: false, serverName: 's', closed: {} },
    t,
    'zr~aaaa1111~s1',
  )
  assert.equal(incompatDesc.state, 'offline')
})

test('peerMode remote-status uses peer-specific offline/revoked/unjoined copy and isolates multi-peer offline state', async () => {
  const { parseRemoteStatusBody, describeRemoteStatus, bannerText } = await importStore()
  const now = 1_700_000_000_000
  const view = parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'mac-mini',
    closed: {},
    peerMode: true,
    servers: {
      aaaa1111: { state: 'online', versionMismatch: false, serverName: 'mac-mini', bridgedPlugins: [] },
      bbbb2222: { state: 'offline', versionMismatch: false, serverName: 'imac', bridgedPlugins: [] },
    },
  }, now)
  assert.equal(view.peerMode, true)
  assert.deepEqual(describeRemoteStatus(view, tKey, 'zr~aaaa1111~s1'), { state: 'online', hoverText: '#remoteStatusOnline' })
  assert.equal(bannerText(view, 'zr~aaaa1111~s1', tKey), undefined)
  assert.deepEqual(describeRemoteStatus(view, tKey, 'zr~bbbb2222~s2'), { state: 'offline', hoverText: '#remoteStatusPeerOffline' })
  assert.equal(bannerText(view, 'zr~bbbb2222~s2', tKey), '#remoteBannerPeerOffline')

  const revoked = parseRemoteStatusBody({ state: 'revoked', peerMode: true, closed: {} }, now)
  assert.deepEqual(describeRemoteStatus(revoked, tKey, 'zr~bbbb2222~s2'), { state: 'revoked', hoverText: '#remoteStatusPeerRevoked' })
  assert.equal(bannerText(revoked, 'zr~bbbb2222~s2', tKey), '#remoteBannerPeerRevoked')

  const unjoined = parseRemoteStatusBody({ state: 'unpaired', peerMode: true, closed: {} }, now)
  assert.deepEqual(describeRemoteStatus(unjoined, tKey, 'zr~bbbb2222~s2'), { state: 'unpaired', hoverText: '#remoteStatusPeerUnjoined' })
  assert.equal(bannerText(unjoined, 'zr~bbbb2222~s2', tKey), '#remoteBannerPeerUnjoined')
})

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const okJson = (serverName) => ({
  ok: true,
  status: 200,
  json: async () => ({ state: 'online', versionMismatch: false, serverName, closed: {}, workspaceManage: true }),
})

test('MF-1: overlapping refresh awaits latest outcome and stale flag tracks failures cleanly', async () => {
  const { createRemoteStatusStore } = await importStore()

  // 1. Superseded call 1 awaits successful call 2 and both resolve to true (no stale flag on healthy snapshot).
  {
    const reqs = [deferred(), deferred()]
    let idx = 0
    const store = createRemoteStatusStore(() => reqs[idx++].promise, ALWAYS_VISIBLE, 60_000)
    const p1 = store.refresh()
    const p2 = store.refresh()
    reqs[0].resolve({ ok: false, status: 500, json: async () => ({}) })
    reqs[1].resolve(okJson('fresh-2'))
    const [r1, r2] = await Promise.all([p1, p2])
    assert.equal(r1, true)
    assert.equal(r2, true)
    assert.equal(store.getSnapshot().view?.serverName, 'fresh-2')
    assert.equal('stale' in store.getSnapshot(), false)
  }

  // 2. Superseded call 1 resolves to false when newer call 2 fails; last healthy view is kept and stale:true is published once.
  {
    const d1 = deferred()
    const d2 = deferred()
    const reqs = [okJson('initial'), d1.promise, d2.promise, { ok: false, status: 503, json: async () => ({}) }]
    let idx = 0
    const store = createRemoteStatusStore(() => {
      const next = reqs[idx++]
      return next && typeof next.then === 'function' ? next : Promise.resolve(next)
    }, ALWAYS_VISIBLE, 60_000)
    let publishes = 0
    const off = store.subscribe(() => { publishes += 1 })
    try {
      await settle()
      assert.equal(store.getSnapshot().view?.serverName, 'initial')
      assert.equal('stale' in store.getSnapshot(), false)
      const afterInit = publishes

      const p1 = store.refresh()
      const p2 = store.refresh()
      d1.resolve(okJson('old-1'))
      d2.resolve({ ok: false, status: 502, json: async () => ({}) })
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(r1, false)
      assert.equal(r2, false)
      assert.equal(store.getSnapshot().ready, true)
      assert.equal(store.getSnapshot().view?.serverName, 'initial')
      assert.equal(store.getSnapshot().stale, true)
      assert.equal(publishes, afterInit + 1)

      // Consecutive failure does not republish stale:true redundantly.
      assert.equal(await store.refresh(), false)
      assert.equal(store.getSnapshot().stale, true)
      assert.equal(publishes, afterInit + 1)
    } finally { off() }
  }

  // 2b. Hung request A (never resolves) settles IMMEDIATELY when newer request B resolves or fails.
  {
    const hungA = new Promise(() => {})
    const dB = deferred()
    let idx = 0
    const store = createRemoteStatusStore(() => (idx++ === 0 ? hungA : dB.promise), ALWAYS_VISIBLE, 60_000)
    const pA = store.refresh()
    const pB = store.refresh()
    dB.resolve(okJson('settled-fast'))
    assert.deepEqual(await Promise.all([pA, pB]), [true, true])
    assert.equal(store.getSnapshot().view?.serverName, 'settled-fast')

    const hungC = new Promise(() => {})
    const dD = deferred()
    let idx2 = 0
    const store2 = createRemoteStatusStore(() => (idx2++ === 0 ? okJson('seed') : idx2 === 2 ? hungC : dD.promise), ALWAYS_VISIBLE, 60_000)
    assert.equal(await store2.refresh(), true)
    const pC = store2.refresh()
    const pD = store2.refresh()
    dD.resolve({ ok: false, status: 503, json: async () => ({}) })
    assert.deepEqual(await Promise.all([pC, pD]), [false, false])
    assert.equal(store2.getSnapshot().stale, true)
    assert.equal(store2.getSnapshot().view?.serverName, 'seed')
  }

  // 3. Call 2 succeeds BEFORE call 1 throws: call 1 returns true and does NOT mark snapshot stale.
  {
    const req1 = deferred()
    const req2 = deferred()
    let idx = 0
    const store = createRemoteStatusStore(() => (idx++ === 0 ? req1.promise : req2.promise), ALWAYS_VISIBLE, 60_000)
    const p1 = store.refresh()
    const p2 = store.refresh()
    req2.resolve(okJson('winner-2'))
    assert.equal(await p2, true)
    assert.equal(store.getSnapshot().view?.serverName, 'winner-2')
    assert.equal('stale' in store.getSnapshot(), false)

    req1.reject(new Error('late network error'))
    assert.equal(await p1, true)
    assert.equal(store.getSnapshot().view?.serverName, 'winner-2')
    assert.equal('stale' in store.getSnapshot(), false)
  }

  // 4. Invalid JSON, !res.ok, and thrown fetch mark stale:true; subsequent success clears stale.
  for (const failMode of ['http', 'json', 'throw']) {
    let shouldFail = false
    const store = createRemoteStatusStore(async () => {
      if (!shouldFail) return okJson('healthy')
      if (failMode === 'http') return { ok: false, status: 500, json: async () => ({}) }
      if (failMode === 'json') return { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json') } }
      throw new TypeError('offline')
    }, ALWAYS_VISIBLE, 60_000)
    assert.equal(await store.refresh(), true)
    assert.equal('stale' in store.getSnapshot(), false)

    shouldFail = true
    assert.equal(await store.refresh(), false)
    assert.equal(store.getSnapshot().ready, true)
    assert.equal(store.getSnapshot().view?.serverName, 'healthy')
    assert.equal(store.getSnapshot().stale, true)

    shouldFail = false
    assert.equal(await store.refresh(), true)
    assert.equal('stale' in store.getSnapshot(), false)
    assert.equal(store.getSnapshot().view?.serverName, 'healthy')
  }
})

test('R2 P1: slow 503 exceeding 15s poll cadence marks stale via bounded timeout and non-overlapping timer, then recovers', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10_000 })
  const { createRemoteStatusStore } = await importStore()

  // A: default bounded timeout (10s < 15s poll) aborts slow 20s 503 and marks stale at 10s.
  {
    let mode = 'ok'
    let aborts = 0
    const store = createRemoteStatusStore(
      (_url, init) => {
        if (mode === 'ok') return Promise.resolve(okJson('up'))
        return new Promise((resolve) => {
          const timer = setTimeout(() => resolve({ ok: false, status: 503, json: async () => ({}) }), 20_000)
          init?.signal?.addEventListener?.('abort', () => {
            aborts += 1
            clearTimeout(timer)
            resolve({ ok: false, status: 503, json: async () => ({}) })
          })
        })
      },
      ALWAYS_VISIBLE,
      15_000,
    )
    const off = store.subscribe(() => {})
    try {
      await settle()
      assert.equal(store.getSnapshot().view?.serverName, 'up')
      mode = 'slow-503'
      t.mock.timers.tick(15_000)
      await settle()
      assert.equal('stale' in store.getSnapshot(), false)
      t.mock.timers.tick(10_000)
      await settle()
      assert.equal(store.getSnapshot().stale, true)
      assert.equal(aborts, 1)

      mode = 'ok'
      t.mock.timers.tick(5_000)
      await settle()
      assert.equal('stale' in store.getSnapshot(), false)
    } finally { off() }
  }

  // B: even with timeout disabled (Infinity), periodic poll skips while in-flight so 20s 503 still marks stale.
  {
    let mode = 'ok'
    let slowStarted = 0
    const store = createRemoteStatusStore(
      () => {
        if (mode === 'ok') return Promise.resolve(okJson('up-b'))
        slowStarted += 1
        return new Promise((resolve) => {
          setTimeout(() => resolve({ ok: false, status: 503, json: async () => ({}) }), 20_000)
        })
      },
      ALWAYS_VISIBLE,
      15_000,
      undefined,
      undefined,
      Number.POSITIVE_INFINITY,
    )
    const off = store.subscribe(() => {})
    try {
      await settle()
      mode = 'slow-503'
      t.mock.timers.tick(15_000) // starts slow 20s 503
      await settle()
      assert.equal(slowStarted, 1)
      t.mock.timers.tick(15_000) // tick at 30s sees active flight and does NOT supersede
      await settle()
      assert.equal(slowStarted, 1)
      t.mock.timers.tick(5_000) // at 35s the 20s 503 returns and marks stale
      await settle()
      assert.equal(store.getSnapshot().stale, true)

      mode = 'ok'
      t.mock.timers.tick(10_000) // tick at 45s retries and recovers
      await settle()
      assert.equal('stale' in store.getSnapshot(), false)
    } finally { off() }
  }
})

test('snapshot equality guard: 20 unchanged polls emit 0 redundant notifications, real changes & stale recovery notify', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: 10_000 })
  const { createRemoteStatusStore } = await importStore()

  let payload = {
    state: 'online',
    versionMismatch: false,
    serverName: 'Host A',
    closed: { 'zr~aaaa1111~s0': 'manual' },
    bridgedPlugins: ['dsh-better-sidebar'],
    capabilities: ['workspace/manage', 'directory-picker/browse'],
    hostPlatform: 'darwin',
    hostHome: '/Users/a',
    workspaceManage: true,
    peerMode: true,
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'Host A',
        bridgedPlugins: ['dsh-better-sidebar'],
        capabilities: ['workspace/manage'],
        hostPlatform: 'darwin',
        hostHome: '/Users/a',
      },
    },
  }
  let failNext = false
  const store = createRemoteStatusStore(async () => {
    if (failNext) return { ok: false, status: 503, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => structuredClone(payload) }
  }, ALWAYS_VISIBLE, 15_000)

  let notifications = 0
  const unsubs = Array.from({ length: 6 }, () => store.subscribe(() => { notifications += 1 }))
  try {
    await settle()
    assert.equal(notifications, 6, 'initial ready snapshot notifies all 6 subscribers once')
    assert.equal(store.getVerifiedSeq(), 1)
    const initialSnap = store.getSnapshot()

    // 20 consecutive unchanged polls: 0 redundant notifications, same snapshot reference, verifiedSeq advances.
    notifications = 0
    for (let i = 0; i < 20; i += 1) {
      t.mock.timers.tick(15_000)
      await settle()
    }
    assert.equal(notifications, 0, '20 unchanged polls must emit 0 redundant notifications')
    assert.equal(store.getSnapshot(), initialSnap, 'unchanged polls must preserve snapshot reference')
    assert.equal(store.getVerifiedSeq(), 21)

    // Real changes across top-level fields, closed, bridgedPlugins, capabilities, workspaceManage, peerMode, servers.
    const mutations = [
      () => { payload = { ...payload, state: 'offline' } },
      () => { payload = { ...payload, closed: { 'zr~aaaa1111~s0': 'idle' } } },
      () => { payload = { ...payload, bridgedPlugins: [] } },
      () => { payload = { ...payload, capabilities: ['workspace/manage'] } },
      () => { payload = { ...payload, workspaceManage: false } },
      () => { payload = { ...payload, peerMode: false } },
      () => {
        payload = {
          ...payload,
          servers: {
            ...payload.servers,
            aaaa1111: { ...payload.servers.aaaa1111, state: 'offline' },
          },
        }
      },
      () => {
        const { servers: _drop, ...legacy } = payload
        payload = legacy
      },
    ]
    let prevSnap = initialSnap
    for (const mutate of mutations) {
      mutate()
      notifications = 0
      assert.equal(await store.refresh(), true)
      assert.equal(notifications, 6, 'structural change must notify all 6 subscribers')
      assert.notEqual(store.getSnapshot(), prevSnap, 'structural change must produce a new snapshot reference')
      prevSnap = store.getSnapshot()
    }

    // Recovery from stale:true with the exact same payload must clear stale and notify subscribers.
    failNext = true
    notifications = 0
    assert.equal(await store.refresh(), false)
    assert.equal(store.getSnapshot().stale, true)
    assert.equal(notifications, 6)
    const staleSnap = store.getSnapshot()

    failNext = false
    notifications = 0
    const seqBeforeRecover = store.getVerifiedSeq()
    assert.equal(await store.refresh(), true)
    assert.equal('stale' in store.getSnapshot(), false)
    assert.notEqual(store.getSnapshot(), staleSnap)
    assert.equal(notifications, 6, 'recovering from stale:true must notify even when payload fields match')
    assert.equal(store.getVerifiedSeq(), seqBeforeRecover + 1)
  } finally {
    for (const off of unsubs) off()
  }
})

test('compat metadata in remote-status: parses dshVersion/localDshVersion/localPlugins/pluginBridge and preserves structural dedupe', async () => {
  const { createRemoteStatusStore } = await importStore()
  let payload = {
    state: 'online',
    versionMismatch: false,
    serverName: 'A',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    dshVersion: '0.3.0',
    localDshVersion: '0.2.3',
    localPlugins: [{ plugin: 'dsh-better-sidebar', version: '0.34.0' }],
    pluginBridge: [{
      plugin: 'dsh-better-sidebar',
      bridged: true,
      localVersion: '0.34.0',
      serverVersion: '0.35.1',
      compatibility: 'backend-identical',
    }],
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'A',
        bridgedPlugins: ['dsh-better-sidebar'],
        dshVersion: '0.3.0',
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.34.0',
          serverVersion: '0.35.1',
          compatibility: 'backend-identical',
        }],
      },
    },
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => structuredClone(payload) })
  const store = createRemoteStatusStore(fetchImpl, ALWAYS_VISIBLE, 60_000)
  let notifications = 0
  const off = store.subscribe(() => { notifications += 1 })
  try {
    await settle()
    const first = store.getSnapshot()
    assert.equal(first.view.dshVersion, '0.3.0')
    assert.equal(first.view.localDshVersion, '0.2.3')
    assert.deepEqual(first.view.localPlugins, [{ plugin: 'dsh-better-sidebar', version: '0.34.0' }])
    assert.equal(first.view.servers.aaaa1111.dshVersion, '0.3.0')
    assert.equal(first.view.servers.aaaa1111.pluginBridge[0].compatibility, 'backend-identical')
    assert.equal(first.view.servers.aaaa1111.pluginBridge[0].olderSide, 'local')

    notifications = 0
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 0)
    assert.equal(store.getSnapshot(), first)

    payload = {
      ...payload,
      servers: {
        aaaa1111: {
          ...payload.servers.aaaa1111,
          pluginBridge: [{
            plugin: 'dsh-better-sidebar',
            bridged: false,
            reason: 'version-mismatch',
            localVersion: '0.34.0',
            serverVersion: '0.36.0',
          }],
        },
      },
    }
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 1)
    assert.equal(store.getSnapshot().view.servers.aaaa1111.pluginBridge[0].stateKey, 'settings.bridge.stateVersionMismatch')
  } finally {
    off()
  }
})

test('parseRemoteStatusBody parses compatPolicy, evaluates bridge support against it, and remoteStatusViewEquals dedupes policy changes', async () => {
  const { createRemoteStatusStore, parseRemoteStatusBody } = await importStore()
  const { DEFAULT_COMPAT_POLICY } = require('../lib/compat-policy.js')
  const now = 1_700_000_000_000
  assert.equal(parseRemoteStatusBody({ state: 'online' }, now).compatPolicy, undefined)
  assert.equal(parseRemoteStatusBody({ state: 'online', compatPolicy: 'bad' }, now).compatPolicy, undefined)

  const customPolicy = {
    dsh: { minSupported: '0.3.0', sunsetBefore: '0.4.0', nextMinSupported: '0.4.0', nextMinTrigger: '0.6.0-rc' },
    adapters: {
      ...DEFAULT_COMPAT_POLICY.adapters,
      'dsh-better-sidebar': { plugin: 'dsh-better-sidebar', minSupported: '0.34.0', sunsetBefore: '0.36.0', nextMinSupported: '0.36.0', nextMinTrigger: '0.6.0-rc' },
    },
  }
  let payload = {
    state: 'online',
    versionMismatch: false,
    serverName: 'A',
    closed: {},
    bridgedPlugins: ['dsh-better-sidebar'],
    compatPolicy: customPolicy,
    pluginBridge: [{
      plugin: 'dsh-better-sidebar',
      bridged: true,
      localVersion: '0.35.0',
      serverVersion: '0.35.0',
    }],
    servers: {
      aaaa1111: {
        state: 'online',
        versionMismatch: false,
        serverName: 'A',
        bridgedPlugins: ['dsh-better-sidebar'],
        pluginBridge: [{
          plugin: 'dsh-better-sidebar',
          bridged: true,
          localVersion: '0.35.0',
          serverVersion: '0.35.0',
        }],
      },
    },
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => structuredClone(payload) })
  const store = createRemoteStatusStore(fetchImpl, ALWAYS_VISIBLE, 60_000)
  let notifications = 0
  const off = store.subscribe(() => { notifications += 1 })
  try {
    await settle()
    const first = store.getSnapshot()
    assert.deepEqual(first.view.compatPolicy, customPolicy)
    assert.equal(first.view.pluginBridge[0].localSupport, 'deprecated')
    assert.equal(first.view.servers.aaaa1111.pluginBridge[0].serverSupport, 'deprecated')

    notifications = 0
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 0, 'identical compatPolicy must not re-notify subscribers')
    assert.equal(store.getSnapshot(), first)

    payload = {
      ...payload,
      compatPolicy: {
        ...customPolicy,
        dsh: { ...customPolicy.dsh, nextMinTrigger: '0.7.0-rc' },
      },
    }
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 1, 'changed compatPolicy must notify subscribers')
    assert.equal(store.getSnapshot().view.compatPolicy.dsh.nextMinTrigger, '0.7.0-rc')
  } finally {
    off()
  }
})

test('remote-status store detects relayQuotaState.packTotalBytes changes', async () => {
  const { createRemoteStatusStore } = await importStore()
  let payload = {
    state: 'online',
    versionMismatch: false,
    serverName: 'A',
    closed: {},
    bridgedPlugins: [],
    servers: {},
    relayQuotaState: {
      level: 'warning',
      pct: 80,
      usedBytes: 1000,
      baseQuotaBytes: 1000,
      packRemainingBytes: 200,
      packTotalBytes: 1000,
      softThrottled: false,
      hardStopped: false,
    },
  }
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => structuredClone(payload) })
  const store = createRemoteStatusStore(fetchImpl, ALWAYS_VISIBLE, 60_000)
  let notifications = 0
  const off = store.subscribe(() => { notifications += 1 })
  try {
    await settle()
    const first = store.getSnapshot()
    assert.equal(first.view.relayQuotaState.packTotalBytes, 1000)

    notifications = 0
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 0, 'identical packTotalBytes does not re-notify subscribers')

    payload = {
      ...payload,
      relayQuotaState: {
        ...payload.relayQuotaState,
        packTotalBytes: 2000,
      },
    }
    assert.equal(await store.refresh(), true)
    assert.equal(notifications, 1, 'changed packTotalBytes notifies subscribers')
    assert.equal(store.getSnapshot().view.relayQuotaState.packTotalBytes, 2000)
  } finally {
    off()
  }
})
