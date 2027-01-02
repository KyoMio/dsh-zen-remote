import test from 'node:test'
import assert from 'node:assert/strict'

const BASE_HREF = 'https://app.test/'
const SESSION_A = 'zr~aaaa1111~s1'
const SESSION_B = 'zr~bbbb2222~s2'
const SESSION_LOCAL = 'local-session-1'

function createFakeDomHarness({
  initialSessionId = SESSION_A,
  remoteStatusBody = {
    state: 'online',
    closed: {},
    bridgedPlugins: ['builtin-mock'],
    servers: {
      aaaa1111: { state: 'online', bridgedPlugins: ['builtin-mock'] },
      bbbb2222: { state: 'online', bridgedPlugins: ['runtime-plugin-x'] },
    },
  },
} = {}) {
  const attrs = new Map()
  const styleProps = new Map()
  const appendedStyles = []
  const createdWs = []
  const root = {
    setAttribute: (name, value) => {
      attrs.set(name, String(value))
    },
    getAttribute: (name) => attrs.get(name) ?? null,
    hasAttribute: (name) => attrs.has(name),
    removeAttribute: (name) => {
      attrs.delete(name)
    },
    style: {
      setProperty: (name, value) => {
        styleProps.set(name, String(value))
      },
      removeProperty: (name) => {
        styleProps.delete(name)
      },
    },
  }

  class FakeWs extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url, protocols) {
      super()
      this.url = String(url)
      this.protocols = protocols
      createdWs.push(this.url)
    }
  }

  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevFetch = globalThis.fetch

  globalThis.document = {
    documentElement: root,
    body: null,
    head: {
      appendChild: (tag) => {
        appendedStyles.push(tag)
      },
    },
    createElement: () => ({
      dataset: {},
      textContent: '',
      remove() {
        const idx = appendedStyles.indexOf(this)
        if (idx >= 0) appendedStyles.splice(idx, 1)
      },
    }),
    querySelectorAll: () => [],
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    WebSocket: FakeWs,
    location: { href: BASE_HREF },
  }
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => remoteStatusBody,
  })

  const currentListeners = new Set()
  const uiSession = {
    current: {
      value: { key: initialSessionId },
      subscribe: (listener) => {
        currentListeners.add(listener)
        return () => {
          currentListeners.delete(listener)
        }
      },
    },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => {
      effects.set(label, producer)
    },
    get: (name) => (name === 'uiSession' ? uiSession : undefined),
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [SESSION_A]: { id: SESSION_A, retainedBy: { mainView: 1 } },
            [SESSION_B]: { id: SESSION_B, retainedBy: { mainView: 1 } },
            [SESSION_LOCAL]: { id: SESSION_LOCAL, retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
    },
  }

  const setCurrentSession = (sessionId) => {
    uiSession.current.value = { key: sessionId }
    for (const listener of [...currentListeners]) listener()
  }

  const disposes = []
  const mount = () => {
    for (const producer of effects.values()) disposes.push(producer())
  }
  const restore = () => {
    for (const dispose of disposes.splice(0)) dispose()
    globalThis.fetch = prevFetch
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
  }

  return {
    attrs,
    styleProps,
    appendedStyles,
    createdWs,
    FakeWs,
    ctx,
    setCurrentSession,
    mount,
    restore,
  }
}

function makeBuiltinRule(overrides = {}) {
  return {
    plugin: 'builtin-mock',
    fetchBlockRules: [
      {
        matchPath: (pathname) => pathname.startsWith('/builtin/local/'),
        refusalBody: () => JSON.stringify({ ok: false, error: { code: 'builtin-blocked' } }),
        status: 503,
        annotateLocalHeader: true,
      },
    ],
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-builtin-mock] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-builtin-mock-note',
      zh: 'builtin-mock 未桥接',
      en: 'builtin-mock not bridged',
    },
    ...overrides,
  }
}

function makeRuntimeRuleX(overrides = {}) {
  return {
    plugin: 'runtime-plugin-x',
    fetchBlockRules: [
      {
        matchPath: (pathname) => pathname.startsWith('/plugin-x/local/'),
        refusalBody: () => JSON.stringify({ ok: false, error: { code: 'plugin-x-blocked' } }),
        status: 503,
        annotateLocalHeader: true,
      },
    ],
    wsMatchPath: (pathname) => pathname.startsWith('/plugin-x/ws/'),
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-plugin-x] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-plugin-x-note',
      zh: 'runtime-plugin-x 未桥接',
      en: 'runtime-plugin-x not bridged',
    },
    ...overrides,
  }
}

test('dynamic registerRule mounts and removes <style> tag without touching built-in <style> tag', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const harness = createFakeDomHarness()
  t.after(() => harness.restore())

  const builtin = makeBuiltinRule()
  const runtimeX = makeRuntimeRuleX()
  const registry = createClientRuleRegistry([builtin])

  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()

  assert.equal(harness.appendedStyles.length, 2, 'core stylesheet plus built-in adapter stylesheet')
  const builtinStyleTag = harness.appendedStyles.find(
    (tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-builtin-mock.css',
  )
  assert.ok(builtinStyleTag !== undefined)
  assert.equal(builtinStyleTag.textContent, builtin.remoteSessionCss)

  const disposeX = registry.registerRule(runtimeX)
  assert.equal(harness.appendedStyles.length, 3, 'runtime adapter stylesheet mounted dynamically')
  const runtimeStyleTag = harness.appendedStyles.find(
    (tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-runtime-plugin-x.css',
  )
  assert.ok(runtimeStyleTag !== undefined)
  assert.equal(runtimeStyleTag.textContent, runtimeX.remoteSessionCss)
  assert.equal(
    harness.appendedStyles.find((tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-builtin-mock.css'),
    builtinStyleTag,
    'built-in <style> element stays untouched (same DOM reference)',
  )

  disposeX()
  assert.equal(harness.appendedStyles.length, 2, 'runtime adapter stylesheet removed cleanly on dispose')
  assert.equal(
    harness.appendedStyles.find((tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-runtime-plugin-x.css'),
    undefined,
  )
  assert.equal(
    harness.appendedStyles.find((tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-builtin-mock.css'),
    builtinStyleTag,
    'built-in <style> element remains intact after runtime rule disposal',
  )
})

test('dynamic registerRule applies fetch block and local annotation rules live and restores on dispose', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const {
    installRemoteApiFetch,
    setRemoteSessionProbeForTests,
    PANEL_SESSION_HEADER,
  } = await import('../src/client/remote-fetch.ts?' + Math.random())

  const builtin = makeBuiltinRule()
  const runtimeX = makeRuntimeRuleX()
  const registry = createClientRuleRegistry([builtin])

  let remoteNow = true
  setRemoteSessionProbeForTests(() => remoteNow)

  const originalCalls = []
  const fetchHost = {
    location: { href: BASE_HREF },
    fetch: async (input, init) => {
      originalCalls.push({ input: String(input), init })
      return new Response(JSON.stringify({ ok: true, forwarded: String(input) }), { status: 200 })
    },
  }

  const staticExtraRule = {
    matchPath: (pathname) => pathname === '/static/extra',
    refusalBody: () => JSON.stringify({ ok: false, error: { code: 'static-extra-blocked' } }),
    status: 503,
  }

  const uninstallFetch = installRemoteApiFetch(fetchHost, {
    blockRules: [staticExtraRule],
    getAdapterRules: () => registry.getRules(),
    shouldAnnotateLocal: () => true,
  })
  t.after(() => {
    uninstallFetch()
    setRemoteSessionProbeForTests(undefined)
  })

  // Before registration: runtime-plugin-x route passes through even while remote;
  // static and built-in rules block.
  const beforeRes = await fetchHost.fetch('/plugin-x/local/items')
  assert.equal(beforeRes.status, 200)
  assert.equal(originalCalls.length, 1)

  const staticBlocked = await fetchHost.fetch('/static/extra')
  assert.equal(staticBlocked.status, 503)
  assert.equal((await staticBlocked.json()).error.code, 'static-extra-blocked')

  const builtinBlocked = await fetchHost.fetch('/builtin/local/items')
  assert.equal(builtinBlocked.status, 503)
  assert.equal((await builtinBlocked.json()).error.code, 'builtin-blocked')
  assert.equal(originalCalls.length, 1)

  // Register runtime rule: remote calls block immediately; local calls carry panel header.
  const disposeX = registry.registerRule(runtimeX)
  const runtimeBlocked = await fetchHost.fetch('/plugin-x/local/items')
  assert.equal(runtimeBlocked.status, 503)
  assert.equal((await runtimeBlocked.json()).error.code, 'plugin-x-blocked')
  assert.equal(originalCalls.length, 1)

  remoteNow = false
  await fetchHost.fetch('/plugin-x/local/items', { headers: { 'X-Custom': 'yes' } })
  assert.equal(originalCalls.length, 2)
  assert.equal(originalCalls[1].init.headers[PANEL_SESSION_HEADER], 'local')
  assert.equal(originalCalls[1].init.headers['x-custom'], 'yes')

  // Dispose runtime rule: remote calls stop blocking and local calls stop annotating;
  // built-in rule stays active.
  disposeX()
  remoteNow = true
  const afterDisposeRemote = await fetchHost.fetch('/plugin-x/local/items')
  assert.equal(afterDisposeRemote.status, 200)
  assert.equal(originalCalls.length, 3)

  const builtinStillBlocked = await fetchHost.fetch('/builtin/local/items')
  assert.equal(builtinStillBlocked.status, 503)
  assert.equal(originalCalls.length, 3)

  remoteNow = false
  await fetchHost.fetch('/plugin-x/local/items')
  assert.equal(originalCalls.length, 4)
  assert.equal(originalCalls[3].init, undefined)
})

test('dynamic WS guard wraps WebSocket lazily, enforces per-plugin bridge state, and unwraps cleanly when empty', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')
  const harness = createFakeDomHarness()
  t.after(() => harness.restore())

  // Built-in rule has NO wsMatchPath, so WebSocket must remain untouched at boot.
  const builtin = makeBuiltinRule()
  const runtimeX = makeRuntimeRuleX()
  const runtimeY = {
    plugin: 'runtime-plugin-y',
    wsMatchPath: (pathname) => pathname.startsWith('/plugin-y/ws/'),
  }
  const registry = createClientRuleRegistry([builtin])

  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()
  await getRemoteStatusStore().refresh()

  assert.equal(globalThis.window.WebSocket, harness.FakeWs, 'WebSocket stays unwrapped with zero WS rules')

  // Register runtime-plugin-x: WebSocket wraps lazily.
  const disposeX = registry.registerRule(runtimeX)
  assert.notEqual(globalThis.window.WebSocket, harness.FakeWs, 'WebSocket wraps once a WS rule is registered')

  // On Server A, runtime-plugin-x is unbridged -> blocked; unrelated WS connects.
  const blockedSocket = new globalThis.window.WebSocket(`wss://app.test/plugin-x/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(harness.createdWs.length, 0, 'unbridged remote plugin-x WS is blocked')
  await new Promise((resolve) => queueMicrotask(resolve))
  assert.equal(blockedSocket.readyState, 3, 'blocked socket transitions to CLOSED')

  new globalThis.window.WebSocket(`wss://app.test/unrelated/ws?sessionId=${SESSION_A}`)
  assert.equal(harness.createdWs.length, 1, 'unrelated WS passes through')

  // On Server B, runtime-plugin-x IS bridged -> connects.
  harness.setCurrentSession(SESSION_B)
  new globalThis.window.WebSocket(`wss://app.test/plugin-x/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(harness.createdWs.length, 2, 'bridged remote plugin-x WS connects')

  // Register runtime-plugin-y (unbridged on Server B), then dispose runtime-plugin-x:
  // guard must stay wrapped for runtime-plugin-y while plugin-x WS stops being guarded.
  const disposeY = registry.registerRule(runtimeY)
  new globalThis.window.WebSocket(`wss://app.test/plugin-y/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(harness.createdWs.length, 2, 'unbridged remote plugin-y WS is blocked')

  disposeX()
  assert.notEqual(globalThis.window.WebSocket, harness.FakeWs, 'WebSocket stays wrapped while another WS rule exists')
  harness.setCurrentSession(SESSION_A)
  new globalThis.window.WebSocket(`wss://app.test/plugin-x/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(harness.createdWs.length, 3, 'disposed plugin-x WS is no longer intercepted')
  new globalThis.window.WebSocket(`wss://app.test/plugin-y/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(harness.createdWs.length, 3, 'remaining plugin-y WS stays blocked')

  // Dispose last WS rule: WebSocket unwraps back to FakeWs cleanly.
  disposeY()
  assert.equal(globalThis.window.WebSocket, harness.FakeWs, 'WebSocket restores cleanly when no WS rules remain')

  // Re-registering a WS rule later re-activates the guard cleanly.
  const disposeXAgain = registry.registerRule(runtimeX)
  assert.notEqual(globalThis.window.WebSocket, harness.FakeWs)
  new globalThis.window.WebSocket(`wss://app.test/plugin-x/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(harness.createdWs.length, 3, 're-registered WS rule blocks unbridged remote socket again')
  disposeXAgain()
  assert.equal(globalThis.window.WebSocket, harness.FakeWs)
})

test('dynamic registerRule applies and cleans up bridge stamps and unbridgedNote cssVars without disturbing built-in rules', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')
  const harness = createFakeDomHarness({ initialSessionId: SESSION_A })
  t.after(() => harness.restore())

  const builtin = makeBuiltinRule()
  const runtimeX = makeRuntimeRuleX()
  const runtimeY = {
    plugin: 'runtime-plugin-y',
    unbridgedNote: {
      cssVar: '--zr-plugin-y-note',
      zh: 'plugin-y 未桥接',
      en: 'plugin-y not bridged',
    },
  }
  const registry = createClientRuleRegistry([builtin])

  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()
  await getRemoteStatusStore().refresh()

  const builtinAttr = bridgeStampAttribute(builtin.plugin)
  const runtimeXAttr = bridgeStampAttribute(runtimeX.plugin)
  const runtimeYAttr = bridgeStampAttribute(runtimeY.plugin)

  // Server A bridges builtin-mock only.
  assert.equal(harness.attrs.get(builtinAttr), '1')
  assert.equal(harness.styleProps.has('--zr-builtin-mock-note'), false)

  // Register runtime-plugin-x while already in remote session A (unbridged on A).
  const disposeX = registry.registerRule(runtimeX)
  assert.equal(harness.attrs.has(runtimeXAttr), false)
  assert.equal(harness.styleProps.has('--zr-plugin-x-note'), true)
  assert.equal(harness.attrs.get(builtinAttr), '1', 'built-in stamp untouched')

  // Switch to Server B: runtime-plugin-x becomes bridged, builtin-mock becomes unbridged.
  harness.setCurrentSession(SESSION_B)
  assert.equal(harness.attrs.get(runtimeXAttr), '1')
  assert.equal(harness.styleProps.has('--zr-plugin-x-note'), false)
  assert.equal(harness.attrs.has(builtinAttr), false)
  assert.equal(harness.styleProps.has('--zr-builtin-mock-note'), true)

  // Dispose runtime-plugin-x while bridged: its stamp vanishes immediately, built-in note stays.
  disposeX()
  assert.equal(harness.attrs.has(runtimeXAttr), false)
  assert.equal(harness.styleProps.has('--zr-plugin-x-note'), false)
  assert.equal(harness.styleProps.has('--zr-builtin-mock-note'), true, 'built-in note untouched')

  // Register runtime-plugin-y (unbridged on Server B), then dispose while unbridged: its cssVar vanishes immediately.
  const disposeY = registry.registerRule(runtimeY)
  assert.equal(harness.attrs.has(runtimeYAttr), false)
  assert.equal(harness.styleProps.has('--zr-plugin-y-note'), true)
  disposeY()
  assert.equal(harness.attrs.has(runtimeYAttr), false)
  assert.equal(harness.styleProps.has('--zr-plugin-y-note'), false, 'disposed unbridged note cssVar is cleaned up')
  assert.equal(harness.styleProps.has('--zr-builtin-mock-note'), true, 'built-in note still untouched')
})

test('empty registry subscribes lazily when a dynamic rule is added during an active remote session', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')
  const harness = createFakeDomHarness({ initialSessionId: SESSION_B })
  t.after(() => harness.restore())

  const registry = createClientRuleRegistry([])
  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()
  await getRemoteStatusStore().refresh()

  assert.deepEqual([...harness.attrs.keys()].filter((k) => k.startsWith('data-zr-bridge-')), [])
  assert.equal(harness.styleProps.size, 0)

  const runtimeX = makeRuntimeRuleX()
  const disposeX = registry.registerRule(runtimeX)
  assert.equal(harness.attrs.get(bridgeStampAttribute(runtimeX.plugin)), '1')
  assert.equal(harness.styleProps.has('--zr-plugin-x-note'), false)

  disposeX()
  assert.equal(harness.attrs.has(bridgeStampAttribute(runtimeX.plugin)), false)
  assert.equal(harness.styleProps.size, 0)
})

test('conflict rejection throws at registerRule without mutating active state or notifying listeners', async () => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())

  const builtin = makeBuiltinRule()
  const runtimeX = makeRuntimeRuleX()
  const registry = createClientRuleRegistry([builtin])
  let notifications = 0
  registry.subscribe(() => {
    notifications += 1
  })

  registry.registerRule(runtimeX)
  assert.equal(notifications, 1)
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock', 'runtime-plugin-x'])

  // 1) Duplicate plugin name against built-in rule.
  assert.throws(
    () => registry.registerRule({ plugin: 'builtin-mock' }),
    /duplicate plugin "builtin-mock"/,
  )
  // 2) Duplicate plugin name against an earlier dynamic rule.
  assert.throws(
    () => registry.registerRule({ plugin: 'runtime-plugin-x' }),
    /duplicate plugin "runtime-plugin-x"/,
  )
  // 3) Colliding unbridgedNote.cssVar against built-in rule and dynamic rule.
  assert.throws(
    () => registry.registerRule({
      plugin: 'runtime-plugin-dup-var-1',
      unbridgedNote: { cssVar: '--zr-builtin-mock-note', zh: 'x', en: 'x' },
    }),
    /both write --zr-builtin-mock-note/,
  )
  assert.throws(
    () => registry.registerRule({
      plugin: 'runtime-plugin-dup-var-2',
      unbridgedNote: { cssVar: '--zr-plugin-x-note', zh: 'x', en: 'x' },
    }),
    /both write --zr-plugin-x-note/,
  )
  // 4) Malformed plugin name or cssVar.
  assert.throws(() => registry.registerRule({ plugin: '' }), /non-empty string plugin/)
  assert.throws(() => registry.registerRule({ plugin: '  padded  ' }), /non-empty string plugin/)
  assert.throws(
    () => registry.registerRule({ plugin: 'bad-var', unbridgedNote: { cssVar: 'not-a-var', zh: 'x', en: 'x' } }),
    /CSS custom property/,
  )

  // State and notification count must remain completely unchanged.
  assert.equal(notifications, 1)
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock', 'runtime-plugin-x'])

  // 5) Colliding bridgeStampAttribute via injected stamp function.
  const collidingRegistry = createClientRuleRegistry(
    [{ plugin: 'alpha' }],
    () => 'data-zr-bridge-shared',
  )
  let stampNotifications = 0
  collidingRegistry.subscribe(() => {
    stampNotifications += 1
  })
  assert.throws(
    () => collidingRegistry.registerRule({ plugin: 'beta' }),
    /both stamp data-zr-bridge-shared/,
  )
  assert.equal(stampNotifications, 0)
  assert.deepEqual(collidingRegistry.getRules().map((r) => r.plugin), ['alpha'])
})

test('double-dispose is idempotent and never removes a re-registered rule for the same plugin', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const harness = createFakeDomHarness()
  t.after(() => harness.restore())

  const registry = createClientRuleRegistry([makeBuiltinRule()])
  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()

  let notifications = 0
  registry.subscribe(() => {
    notifications += 1
  })

  const dispose1 = registry.registerRule(makeRuntimeRuleX({ remoteSessionCss: '.v1 { display: none; }' }))
  assert.equal(notifications, 1)
  dispose1()
  assert.equal(notifications, 2)
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock'])

  // Re-register the same plugin name with updated CSS.
  const dispose2 = registry.registerRule(makeRuntimeRuleX({ remoteSessionCss: '.v2 { display: none; }' }))
  assert.equal(notifications, 3)
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock', 'runtime-plugin-x'])

  // Calling the stale disposer a second time must be a complete no-op.
  dispose1()
  assert.equal(notifications, 3, 'stale double-dispose emits no notification')
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock', 'runtime-plugin-x'])
  const styleTag = harness.appendedStyles.find(
    (tag) => tag.dataset.pluginCss === 'dsh-zen-remote/adapter-runtime-plugin-x.css',
  )
  assert.ok(styleTag !== undefined)
  assert.equal(styleTag.textContent, '.v2 { display: none; }')

  // Disposing the active registration removes it cleanly; repeating is also a no-op.
  dispose2()
  assert.equal(notifications, 4)
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock'])
  dispose2()
  assert.equal(notifications, 4)
})

test('registry dispose cleans up mounted dynamic styles, stamps, notes, and WS guard and isolates subscriber errors', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')
  const harness = createFakeDomHarness({ initialSessionId: SESSION_B })
  t.after(() => harness.restore())

  const registry = createClientRuleRegistry([makeBuiltinRule()])
  registry.subscribe(() => {
    throw new Error('bad listener must not break registry fan-out')
  })

  installRemoteSessionGuard(harness.ctx, registry)
  harness.mount()
  await getRemoteStatusStore().refresh()

  const runtimeX = makeRuntimeRuleX()
  registry.registerRule(runtimeX)
  assert.equal(harness.appendedStyles.length, 3)
  assert.equal(harness.attrs.get(bridgeStampAttribute(runtimeX.plugin)), '1')
  assert.notEqual(globalThis.window.WebSocket, harness.FakeWs)

  registry.dispose()
  assert.deepEqual(registry.getRules().map((r) => r.plugin), ['builtin-mock'])
  assert.equal(harness.appendedStyles.length, 2, 'dynamic stylesheet removed on registry.dispose()')
  assert.equal(harness.attrs.has(bridgeStampAttribute(runtimeX.plugin)), false, 'dynamic bridge stamp removed')
  assert.equal(harness.styleProps.has('--zr-plugin-x-note'), false, 'dynamic note cssVar removed')
  assert.equal(globalThis.window.WebSocket, harness.FakeWs, 'WS guard unwrapped on registry.dispose()')

  // Repeated dispose is a no-op; registering after dispose fails cleanly.
  registry.dispose()
  assert.throws(() => registry.registerRule(runtimeX), /disposed/)
})

test('registerRule validates invalid shapes with domain errors and freezes cloned fetchBlockRules against post-registration mutation', async (t) => {
  const { createClientRuleRegistry } = await import('../src/client/client-rule-registry.ts?' + Math.random())
  const { installRemoteApiFetch, setRemoteSessionProbeForTests } = await import('../src/client/remote-fetch.ts?' + Math.random())

  const registry = createClientRuleRegistry([])
  assert.throws(() => registry.registerRule(null), /client adapter rules: every rule must be an object/)
  assert.throws(
    () => registry.registerRule({ plugin: 'bad-block-type', fetchBlockRules: 123 }),
    /client adapter rules: "bad-block-type" fetchBlockRules must be an array/,
  )
  assert.throws(
    () => registry.registerRule({ plugin: 'bad-block-entry', fetchBlockRules: [null] }),
    /client adapter rules: "bad-block-entry" fetchBlockRules entries need matchPath and refusalBody functions/,
  )

  const callerRule = makeRuntimeRuleX()
  const dispose = registry.registerRule(callerRule)
  t.after(() => {
    dispose()
    setRemoteSessionProbeForTests(undefined)
  })

  // Mutating caller-owned rule, fetchBlockRules entry, and unbridgedNote must not affect stored rule.
  callerRule.fetchBlockRules[0].matchPath = () => false
  callerRule.fetchBlockRules.push({
    matchPath: () => true,
    refusalBody: () => '{}',
  })
  callerRule.unbridgedNote.cssVar = '--zr-hijacked'

  const stored = registry.getRules().find((r) => r.plugin === 'runtime-plugin-x')
  assert.ok(stored !== undefined)
  assert.equal(Object.isFrozen(stored), true)
  assert.equal(Object.isFrozen(stored.fetchBlockRules), true)
  assert.equal(Object.isFrozen(stored.fetchBlockRules[0]), true)
  assert.equal(Object.isFrozen(stored.unbridgedNote), true)
  assert.equal(stored.fetchBlockRules.length, 1)
  assert.equal(stored.unbridgedNote.cssVar, '--zr-plugin-x-note')

  setRemoteSessionProbeForTests(() => true)
  let forwarded = 0
  const fetchHost = {
    location: { href: BASE_HREF },
    fetch: async () => {
      forwarded += 1
      return new Response('ok', { status: 200 })
    },
  }
  const uninstall = installRemoteApiFetch(fetchHost, {
    getAdapterRules: () => registry.getRules(),
    shouldAnnotateLocal: () => true,
  })
  t.after(() => uninstall())

  const blocked = await fetchHost.fetch('/plugin-x/local/secret')
  assert.equal(blocked.status, 503)
  assert.equal(forwarded, 0, 'post-registration mutation of caller fetchBlockRules[0].matchPath must not bypass blocking')
})
