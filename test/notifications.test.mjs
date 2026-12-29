import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { clearZenToast, showZenToast } from '../src/client/notifications/toast-bus.ts'
import { NOTIFICATION_CSS } from '../src/client/notifications/notification-css.ts'
import { REMOTE_STATUS_CSS } from '../src/client/remote-status-css.ts'
import { parseLocalPlugins } from '../src/client-data/plugin-bridge.ts'
import { parseRemoteStatusBody } from '../src/client-data/remote-status.ts'
import { en } from '../src/client/locales.ts'
import { createHookRuntime, findAll, findOne, makeJsxRuntime, textOf } from './helpers/client-bundle-harness.mjs'

const require = createRequire(import.meta.url)
const ts = require('typescript')
const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

function loadSrcTsModule(relFromSrc, extraMocks = {}) {
  const cache = new Map()
  const load = (rel) => {
    const full = path.join(SRC_ROOT, rel)
    if (cache.has(full)) return cache.get(full).exports
    const mod = { exports: {} }
    cache.set(full, mod)
    const source = readFileSync(full, 'utf8')
    const { outputText } = ts.transpileModule(source, {
      fileName: full,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
    })
    const factory = new Function('require', 'module', 'exports', outputText)
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(extraMocks, spec)) return extraMocks[spec]
      if (spec.startsWith('.')) {
        const resolved = path.relative(SRC_ROOT, path.resolve(path.dirname(full), spec))
        return load(resolved)
      }
      return require(spec)
    }
    factory(localRequire, mod, mod.exports)
    return mod.exports
  }
  return load(relFromSrc)
}

function createMockDocument({ withSvg = false } = {}) {
  function makeNode(tag) {
    const attrs = new Map()
    const dataset = {}
    const node = {
      tagName: String(tag).toUpperCase(),
      className: '',
      dataset,
      children: [],
      parentElement: null,
      _text: '',
      get textContent() {
        if (this.children.length === 0) return this._text
        return this.children.map((c) => c.textContent).join('')
      },
      set textContent(v) {
        this._text = String(v)
        this.children = []
      },
      setAttribute(name, value) {
        attrs.set(name, String(value))
      },
      getAttribute(name) {
        if (name === 'data-zen-remote' && dataset.zenRemote !== undefined) return dataset.zenRemote
        if (name === 'data-tone' && dataset.tone !== undefined) return dataset.tone
        return attrs.has(name) ? attrs.get(name) : null
      },
      appendChild(child) {
        child.parentElement = this
        this.children.push(child)
        return child
      },
      remove() {
        if (!this.parentElement) return
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      },
    }
    return node
  }

  const body = makeNode('body')
  const doc = {
    body,
    createElement: (tag) => makeNode(tag),
  }
  if (withSvg) {
    doc.createElementNS = (_ns, tag) => makeNode(tag)
  }
  return doc
}

test('toast-bus enforces single-queue replacement, accessible attributes, source-scoped clear, and timer cleanup', async () => {
  for (const withSvg of [false, true]) {
    const doc = createMockDocument({ withSvg })

    const disposeFirst = showZenToast({
      message: 'First message',
      tone: 'info',
      source: 'src-a',
      durationMs: 60_000,
      doc,
    })
    assert.equal(doc.body.children.length, 1)
    const first = doc.body.children[0]
    assert.equal(first.className, 'zr-u-toast')
    assert.equal(first.dataset.zenRemote, 'src-a')
    assert.equal(first.dataset.tone, 'info')
    assert.equal(first.getAttribute('role'), 'status')
    assert.equal(first.getAttribute('aria-live'), 'polite')
    assert.equal(first.textContent, 'First message')
    if (withSvg) {
      assert.equal(first.children.length, 2)
      assert.equal(first.children[0].className, 'zr-u-toast-icon')
      assert.equal(first.children[1].className, 'zr-u-toast-text')
    }

    const disposeSecond = showZenToast({
      message: 'Second message',
      tone: 'caution',
      source: 'src-b',
      durationMs: 60_000,
      doc,
    })
    assert.equal(doc.body.children.length, 1)
    const second = doc.body.children[0]
    assert.equal(second.dataset.zenRemote, 'src-b')
    assert.equal(second.dataset.tone, 'caution')
    assert.equal(second.textContent, 'Second message')

    disposeFirst()
    clearZenToast('src-a', doc)
    assert.equal(doc.body.children.length, 1)

    clearZenToast('src-b', doc)
    assert.equal(doc.body.children.length, 0)
    disposeSecond()

    showZenToast({
      message: 'Auto expire',
      tone: 'positive',
      source: 'src-c',
      durationMs: 25,
      doc,
    })
    assert.equal(doc.body.children.length, 1)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(doc.body.children.length, 0)
  }
})

test('NOTIFICATION_CSS declares body-scoped light/dark tokens, real DSH warn tokens, and scoped focus-visible rules', () => {
  assert.doesNotMatch(NOTIFICATION_CSS, /:root\s*\{/, 'derived --zr-n-* tokens must never live on :root')
  assert.match(NOTIFICATION_CSS, /\nbody\s*\{[\s\S]*--zr-n-caution-bg:\s*var\(--dsw-alias-state-warn-tertiary,/)
  assert.match(NOTIFICATION_CSS, /body\[data-ds-dark-theme\],\s*\nhtml\[data-ds-theme-source="dark"\] body\s*\{[\s\S]*--zr-n-toast-bg:\s*var\(--dsw-alias-bg-layer-2,/)
  assert.match(NOTIFICATION_CSS, /@media \(prefers-color-scheme: dark\)\s*\{\s*html:not\(\[data-ds-theme-source="light"\]\) body\s*\{[\s\S]*--zr-n-caution-bg:/)
  const lightIdx = NOTIFICATION_CSS.indexOf('html[data-ds-theme-source="light"] body {')
  const darkIdx = NOTIFICATION_CSS.indexOf('body[data-ds-dark-theme],')
  const mediaIdx = NOTIFICATION_CSS.indexOf('@media (prefers-color-scheme: dark)')
  assert.ok(lightIdx > darkIdx && lightIdx > mediaIdx, 'explicit light body block must override system and dark blocks last')

  assert.match(NOTIFICATION_CSS, /--dsw-alias-state-warn-primary/)
  assert.match(NOTIFICATION_CSS, /--dsw-alias-state-warn-tertiary/)
  assert.doesNotMatch(NOTIFICATION_CSS, /--dsw-alias-state-warning-primary|--dsw-alias-state-warn-bg/)

  const focusSelectors = [...NOTIFICATION_CSS.matchAll(/([^{}@]+:focus-visible[^{}]*)\{/g)]
    .flatMap((m) => m[1].split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  assert.ok(focusSelectors.length > 0)
  for (const sel of focusSelectors) {
    assert.ok(
      sel.includes('.zr-') || sel.includes('[data-zen-remote'),
      `NOTIFICATION_CSS :focus-visible selector must be scoped to Zen Remote, got: ${sel}`,
    )
  }
  assert.match(NOTIFICATION_CSS, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(NOTIFICATION_CSS, /@media \(forced-colors: active\)/)

  const toastRule = /\.zr-u-toast\s*\{([^}]*)\}/.exec(NOTIFICATION_CSS)
  assert.ok(toastRule, 'NOTIFICATION_CSS must define global .zr-u-toast')
  assert.match(
    toastRule[1],
    /top:\s*calc\(env\(safe-area-inset-top,\s*0px\)\s*\+\s*82px\);/,
    'global .zr-u-toast must preserve desktop top geometry',
  )
  assert.match(
    toastRule[1],
    /left:\s*50%;/,
    'global .zr-u-toast must preserve desktop left: 50% geometry',
  )
  assert.match(
    toastRule[1],
    /max-width:\s*min\(460px,\s*calc\(100vw\s*-\s*32px\)\);/,
    'global .zr-u-toast must preserve desktop max-width geometry',
  )
  assert.doesNotMatch(
    toastRule[1],
    /--mnav-sat|--mnav-vvt|safe-area-inset-left|safe-area-inset-right/,
    'global .zr-u-toast must not apply mobile safe-area or visual-viewport overrides on desktop >=1024px',
  )

  const mobileToastBlock = /@media\s*\(max-width:\s*1023px\)\s*\{\s*\.zr-u-toast\s*\{([^}]*)\}\s*\}/.exec(NOTIFICATION_CSS)
  assert.ok(mobileToastBlock, 'NOTIFICATION_CSS must scope mobile .zr-u-toast geometry overrides to @media (max-width: 1023px)')
  assert.match(
    mobileToastBlock[1],
    /top:\s*calc\(var\(--mnav-sat,\s*env\(safe-area-inset-top,\s*0px\)\)\s*\+\s*var\(--mnav-vvt,\s*0px\)\s*\+\s*82px\);/,
    'mobile .zr-u-toast must reuse --mnav-sat and add --mnav-vvt visual viewport offset',
  )
  assert.match(
    mobileToastBlock[1],
    /left:\s*calc\(50%\s*\+\s*\(env\(safe-area-inset-left,\s*0px\)\s*-\s*env\(safe-area-inset-right,\s*0px\)\)\s*\/\s*2\);/,
    'mobile .zr-u-toast must center within asymmetric horizontal safe-area insets',
  )
  assert.match(
    mobileToastBlock[1],
    /max-width:\s*min\(460px,\s*calc\(100vw\s*-\s*32px\s*-\s*env\(safe-area-inset-left,\s*0px\)\s*-\s*env\(safe-area-inset-right,\s*0px\)\)\);/,
    'mobile .zr-u-toast max-width must subtract left and right safe-area insets',
  )

  const outsideMobileToast = NOTIFICATION_CSS.replace(mobileToastBlock[0], '')
  assert.doesNotMatch(
    outsideMobileToast,
    /--mnav-sat|--mnav-vvt|safe-area-inset-left|safe-area-inset-right/,
    'mobile toast safe-area and visual-viewport rules must not leak outside @media (max-width: 1023px)',
  )
})

test('REMOTE_STATUS_CSS aligns composer-card geometry and uses real DSH warn tokens without display-none suppression hacks', () => {
  assert.match(REMOTE_STATUS_CSS, /var\(--dsh-composer-card-max-width,\s*912px\)/)
  assert.match(REMOTE_STATUS_CSS, /var\(--dsh-composer-dock-inset,\s*8px\)/)
  assert.match(REMOTE_STATUS_CSS, /var\(--dsh-composer-side-clearance,\s*16px\)/)
  assert.equal(REMOTE_STATUS_CSS.includes('width: 100%'), false)
  assert.equal(REMOTE_STATUS_CSS.includes('data-zr-host-conn-banner'), false)
  assert.match(REMOTE_STATUS_CSS, /--dsw-alias-state-warn-primary/)
  assert.doesNotMatch(REMOTE_STATUS_CSS, /--dsw-alias-state-warning-primary/)
})

test('parseLocalPlugins preserves trimmed stagedVersion and omits blank values', () => {
  const parsed = parseLocalPlugins([
    { plugin: 'dsh-better-sidebar', version: '0.33.0', stagedVersion: ' 0.36.0 ', adapted: true },
    { plugin: 'other-plugin', version: '1.0.0', stagedVersion: '   ' },
    { plugin: 'plain-plugin', version: '2.0.0' },
  ])
  assert.deepEqual(parsed, [
    { plugin: 'dsh-better-sidebar', version: '0.33.0', stagedVersion: '0.36.0', adapted: true },
    { plugin: 'other-plugin', version: '1.0.0' },
    { plugin: 'plain-plugin', version: '2.0.0' },
  ])
})

test('RemoteComposerBanner renders tone/icon, inline reconnect with serverId, Single-Banner arbitration, viaGateway gating, and 1.5s hysteresis', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  const savedFetch = globalThis.fetch
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const doc = createMockDocument()
  const scheduled = new Map()
  let nextTimerId = 1
  const fakeSetTimeout = (fn, delay) => {
    const id = nextTimerId++
    scheduled.set(id, { fn, delay })
    return id
  }
  const fakeClearTimeout = (id) => {
    scheduled.delete(id)
  }

  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  globalThis.document = doc
  globalThis.window = { location: { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/' } }

  const posted = []
  let reconnectStatus = 200
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body ?? '{}')) })
    if (reconnectStatus === 409) {
      return { ok: false, status: 409, json: async () => ({ ok: false, error: { code: 'not-offline' } }) }
    }
    if (reconnectStatus >= 400) {
      return { ok: false, status: reconnectStatus, json: async () => ({ ok: false }) }
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) }
  }

  let hostBannerVisible = false
  const hostBannerListeners = new Set()
  const mockBannerArbiter = {
    isHostConnBannerVisible: () => hostBannerVisible,
    subscribeHostConnBanner: (fn) => {
      hostBannerListeners.add(fn)
      return () => { hostBannerListeners.delete(fn) }
    },
    setHostConnBannerVisible: (next) => {
      hostBannerVisible = next
      for (const fn of [...hostBannerListeners]) fn()
    },
  }

  const runtime = createHookRuntime()
  const { RemoteComposerBanner } = loadSrcTsModule('client/RemoteComposerBanner.tsx', {
    react: {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    },
    'react/jsx-runtime': makeJsxRuntime(),
    './notifications/banner-arbiter.ts': mockBannerArbiter,
  })

  const translate = (key, params) => {
    let text = en[key] ?? String(key)
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
    }
    return text
  }

  const now = 1_700_000_000_000
  let currentView = parseRemoteStatusBody({
    state: 'offline',
    versionMismatch: false,
    serverName: 'Studio',
    closed: { 'zr~dddd4444~s4': 'stopped' },
    bridgedPlugins: [],
    servers: {
      aaaa1111: { state: 'offline', versionMismatch: false, serverName: 'Studio', bridgedPlugins: [], dshVersion: '0.3.0' },
      bbbb2222: { state: 'online', versionMismatch: false, serverName: 'OnlineBox', bridgedPlugins: [], dshVersion: '0.3.0' },
      cccc3333: { state: 'revoked', versionMismatch: false, serverName: 'RevokedBox', bridgedPlugins: [], dshVersion: '0.3.0' },
      dddd4444: { state: 'online', versionMismatch: false, serverName: 'ClosedBox', bridgedPlugins: [], dshVersion: '0.3.0' },
      eeee5555: { state: 'online', versionMismatch: false, serverName: 'OldDsh', bridgedPlugins: [], dshVersion: '0.1.0' },
    },
  }, now)
  let refreshCount = 0
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, view: currentView }),
    refresh: async () => { refreshCount += 1; return true },
  }
  const blockCalls = []
  const setComposerBlock = (reason) => { blockCalls.push(reason) }

  try {
    const offlineTree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(offlineTree)
    assert.equal(offlineTree.props['data-tone'], 'caution')
    assert.equal(offlineTree.props['data-banner-kind'], 'offline')
    const reconnectBtn = findOne(offlineTree, (n) => n.type === 'button' && n.props?.className === 'zr-remote-bannerAction')
    assert.equal(textOf(reconnectBtn), en.remoteBannerReconnect)

    reconnectBtn.props.onClick()
    await new Promise((r) => savedSetTimeout(r, 15))
    assert.deepEqual(posted[0], {
      url: '/_dsh/zen-remote/client/reconnect',
      method: 'POST',
      body: { serverId: 'aaaa1111' },
    })
    assert.equal(refreshCount, 1)
    assert.equal(doc.body.children.length, 0, 'successful reconnect emits no error toast')

    reconnectStatus = 409
    const after409Tree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    })
    const retry409Btn = findOne(after409Tree, (n) => n.type === 'button' && n.props?.className === 'zr-remote-bannerAction')
    retry409Btn.props.onClick()
    await new Promise((r) => savedSetTimeout(r, 15))
    assert.equal(doc.body.children.length, 0, '409 not-offline must not emit an error toast')

    reconnectStatus = 503
    const afterSuccessTree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    })
    const retryBtn = findOne(afterSuccessTree, (n) => n.type === 'button' && n.props?.className === 'zr-remote-bannerAction')
    retryBtn.props.onClick()
    await new Promise((r) => savedSetTimeout(r, 15))
    assert.equal(doc.body.children.length, 1)
    assert.equal(doc.body.children[0].dataset.zenRemote, 'remote-banner-reconnect-toast')
    assert.equal(doc.body.children[0].dataset.tone, 'danger')
    clearZenToast(undefined, doc)

    mockBannerArbiter.setHostConnBannerVisible(true)
    const suppressedOffline = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.equal(suppressedOffline, null, 'host connection banner suppresses duplicate offline strip')
    assert.equal(blockCalls.at(-1), en.remoteBannerOffline, 'composer block stays raised when offline strip is suppressed')

    const visibleClosed = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~dddd4444~s4',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(visibleClosed, 'host connection banner must not hide non-transport closed banner')
    assert.equal(visibleClosed.props['data-banner-kind'], 'closed')

    const visibleHardCompat = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~eeee5555~s5',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(visibleHardCompat, 'host connection banner must not hide remote_dsh_unsupported banner')
    assert.equal(visibleHardCompat.props['data-compat-severity'], 'hard')
    mockBannerArbiter.setHostConnBannerVisible(false)

    globalThis.window = { __DSH_PWA__: { viaGateway: true }, location: { origin: 'https://pwa.example.com', href: 'https://pwa.example.com/' } }
    const viaTree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(viaTree)
    assert.equal(findAll(viaTree, (n) => n.type === 'button').length, 0, 'viaGateway hides inline reconnect button')
    globalThis.window = { location: { origin: 'http://127.0.0.1:3080', href: 'http://127.0.0.1:3080/' } }

    globalThis.setTimeout = fakeSetTimeout
    globalThis.clearTimeout = fakeClearTimeout

    const onlineTree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~bbbb2222~s2',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.equal(onlineTree, null)

    currentView = parseRemoteStatusBody({
      state: 'offline',
      versionMismatch: false,
      serverName: 'OnlineBox',
      closed: {},
      bridgedPlugins: [],
      servers: {
        bbbb2222: { state: 'offline', versionMismatch: false, serverName: 'OnlineBox', bridgedPlugins: [], dshVersion: '0.3.0' },
        cccc3333: { state: 'revoked', versionMismatch: false, serverName: 'RevokedBox', bridgedPlugins: [], dshVersion: '0.3.0' },
      },
    }, now)
    const duringGrace = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~bbbb2222~s2',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.equal(duringGrace, null, 'sub-1.5s offline blip stays visually hidden during pending window')
    assert.equal(blockCalls.at(-1), en.remoteBannerOffline, 'composer block stays active during pending window')
    const hysteresisTimers = [...scheduled.values()].filter((entry) => entry.delay === 1500)
    assert.equal(hysteresisTimers.length, 1, 'one 1500ms pending hysteresis timer is scheduled')

    hysteresisTimers[0].fn()
    const afterGrace = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~bbbb2222~s2',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(afterGrace, 'offline banner appears once 1.5s pending hysteresis expires')
    assert.equal(afterGrace.props['data-tone'], 'caution')

    const revokedTree = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~cccc3333~s3',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(revokedTree)
    assert.equal(revokedTree.props['data-tone'], 'danger')
    assert.equal(findAll(revokedTree, (n) => n.type === 'button').length, 0)
  } finally {
    runtime.cleanup()
  }
})
