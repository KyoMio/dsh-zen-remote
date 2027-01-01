import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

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
    documentElement: { getAttribute: () => null },
  }
  if (withSvg) {
    doc.createElementNS = (_ns, tag) => makeNode(tag)
  }
  return doc
}

function createQuotaPwaFixture(options = {}) {
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
  let elementQsCalls = 0
  const makeNode = (tag) => {
    const attrs = new Map()
    let _text = ''
    const node = {
      nodeType: 1,
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      className: '',
      type: '',
      style: {},
      children: [],
      parentNode: null,
      listeners: {},
      _rect: null,
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      get textContent() {
        if (this.children.length === 0) return _text
        return this.children.map((child) => child.textContent).join('')
      },
      set textContent(value) {
        _text = String(value)
        this.children = []
      },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null },
      removeAttribute(name) { attrs.delete(name) },
      hasAttribute(name) { return attrs.has(name) },
      contains(target) {
        let cur = target
        while (cur) {
          if (cur === this) return true
          cur = cur.parentNode || cur.parentElement || null
        }
        return false
      },
      appendChild(child) {
        child.parentNode = this
        this.children.push(child)
        return child
      },
      remove() {
        if (!this.parentNode) return
        const index = this.parentNode.children.indexOf(this)
        if (index >= 0) this.parentNode.children.splice(index, 1)
        this.parentNode = null
      },
      addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn) },
      removeEventListener(name, fn) {
        this.listeners[name] = (this.listeners[name] || []).filter((entry) => entry !== fn)
      },
      getBoundingClientRect() {
        if (this._rect !== null) return this._rect
        return { top: 0, bottom: 0, height: 0, width: 0, left: 0, right: 0 }
      },
      querySelector(selector) {
        elementQsCalls += 1
        return querySelectorIn(this, selector)
      },
    }
    return node
  }
  const matchesSingleSelector = (node, selector) => {
    if (selector === '[aria-modal="true"]') return node.getAttribute?.('aria-modal') === 'true'
    const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/.exec(selector)
    if (attrMatch) return node.getAttribute?.(attrMatch[1]) === attrMatch[2]
    const idMatch = /^#([A-Za-z0-9_-]+)$/.exec(selector)
    if (idMatch) return node.id === idMatch[1]
    return false
  }
  const matchesSelector = (node, selector) => {
    if (selector.includes(',')) {
      return selector.split(',').some((part) => matchesSingleSelector(node, part.trim()))
    }
    return matchesSingleSelector(node, selector.trim())
  }
  const querySelectorIn = (rootNode, selector) => {
    if (selector.includes(',')) {
      const parts = selector.split(',').map((part) => part.trim()).filter(Boolean)
      for (const child of rootNode.children) {
        for (const part of parts) {
          if (matchesSingleSelector(child, part)) return child
        }
        const nested = querySelectorIn(child, selector)
        if (nested) return nested
      }
      return null
    }
    const parts = selector.trim().split(/\s+/)
    if (parts.length === 2) {
      for (const child of rootNode.children) {
        if (matchesSelector(child, parts[0])) {
          const nested = querySelectorIn(child, parts[1])
          if (nested) return nested
        }
        const deep = querySelectorIn(child, selector)
        if (deep) return deep
      }
      return null
    }
    for (const child of rootNode.children) {
      if (matchesSelector(child, selector)) return child
      const nested = querySelectorIn(child, selector)
      if (nested) return nested
    }
    return null
  }
  const querySelectorAllIn = (rootNode, selector) => {
    const out = []
    const clauses = selector.split(',').map((part) => part.trim()).filter(Boolean)
    const walk = (node) => {
      for (const child of node.children) {
        for (const clause of clauses) {
          if (matchesSingleSelector(child, clause)) {
            if (!out.includes(child)) out.push(child)
            break
          }
        }
        walk(child)
      }
    }
    walk(rootNode)
    return out
  }
  const findById = (node, id) => {
    if (node.id === id) return node
    for (const child of node.children) {
      const hit = findById(child, id)
      if (hit) return hit
    }
    return null
  }
  const body = makeNode('body')
  const head = makeNode('head')
  const root = makeNode('div')
  root.id = 'root'
  body.appendChild(root)
  const rootStyleProps = new Map()
  const documentElement = {
    style: {
      setProperty(name, value) { rootStyleProps.set(name, String(value)) },
      getPropertyValue(name) { return rootStyleProps.get(name) ?? '' },
    },
    getAttribute: (name) => (name === 'data-lan-device' ? (options.lanDevice ?? null) : null),
  }
  const docListeners = {}
  let tabletMatches = options.tablet === true
  let desktopMatches = options.desktop === true
  const mediaQueries = []
  const doc = {
    readyState: options.readyState ?? 'loading',
    visibilityState: 'visible',
    hidden: false,
    documentElement,
    head,
    body,
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => findById(body, id) || findById(head, id),
    querySelector: (selector) => querySelectorIn(body, selector),
    ...(options.withQuerySelectorAll ? { querySelectorAll: (selector) => querySelectorAllIn(body, selector) } : {}),
    addEventListener: (name, fn) => { (docListeners[name] ||= []).push(fn) },
    removeEventListener: (name, fn) => {
      docListeners[name] = (docListeners[name] || []).filter((entry) => entry !== fn)
    },
  }
  const storageMap = new Map()
  const localStorage = {
    getItem: (key) => storageMap.get(key) ?? null,
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: (key) => { storageMap.delete(key) },
  }
  const winListeners = {}
  const matchMedia = (query) => {
    const entry = {
      media: query,
      listeners: new Set(),
      addEventListener(type, fn) { if (type === 'change') this.listeners.add(fn) },
      removeEventListener(type, fn) { if (type === 'change') this.listeners.delete(fn) },
      addListener(fn) { this.listeners.add(fn) },
      removeListener(fn) { this.listeners.delete(fn) },
      get matches() {
        if (query.includes('min-width: 768px') && query.includes('max-width: 1023px')) return tabletMatches
        if (query.includes('min-width: 1024px')) return desktopMatches
        if (query.includes('max-width: 1023px')) return !desktopMatches
        if (query.includes('768px')) return tabletMatches
        return false
      },
    }
    mediaQueries.push(entry)
    return entry
  }
  const navigations = []
  const swListeners = {}
  const sessionMap = new Map()
  const win = {
    location: {
      origin: options.origin ?? 'https://d.example',
      host: new URL(options.origin ?? 'https://d.example').host,
      pathname: '/',
      search: '',
      href: `${options.origin ?? 'https://d.example'}/`,
      replace(url) { navigations.push(String(url)) },
    },
    matchMedia,
    localStorage,
    sessionStorage: {
      getItem: (key) => sessionMap.get(key) ?? null,
      setItem: (key, value) => { sessionMap.set(key, String(value)) },
    },
    navigator: {
      language: 'zh-CN',
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      onLine: true,
      ...(options.withServiceWorker ? {
        serviceWorker: {
          addEventListener(name, fn) { (swListeners[name] ||= []).push(fn) },
          removeEventListener(name, fn) {
            swListeners[name] = (swListeners[name] || []).filter((entry) => entry !== fn)
          },
          register: () => Promise.resolve({ update: () => Promise.resolve() }),
          controller: { postMessage() {} },
        },
      } : {}),
    },
    addEventListener: (name, fn) => { (winListeners[name] ||= []).push(fn) },
    removeEventListener: (name, fn) => {
      winListeners[name] = (winListeners[name] || []).filter((entry) => entry !== fn)
    },
    dispatchEvent: (ev) => {
      const type = typeof ev === 'string' ? ev : ev.type
      for (const fn of [...(winListeners[type] || [])]) fn(ev)
      return true
    },
    __DSH_PWA__: { lang: options.lang ?? 'zh' },
  }
  const timers = []
  let nextTimerId = 1
  const pendingFetches = []
  let fetchHandler = null
  win.fetch = (url, init = {}) => {
    const record = { url: String(url), init }
    if (fetchHandler) return fetchHandler(record)
    return new Promise((resolve, reject) => {
      pendingFetches.push({ ...record, resolve, reject })
    })
  }
  const observers = []
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = []
      this.observations = []
      observers.push(this)
    }
    observe(target, opts = {}) {
      this.targets.push(target)
      this.observations.push({ target, options: opts || {} })
      this.disconnected = false
    }
    disconnect() { this.disconnected = true }
  }
  const resizeObservers = []
  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb
      this.disconnected = false
      this.targets = new Set()
      resizeObservers.push(this)
    }
    observe(target) { this.targets.add(target) }
    disconnect() { this.disconnected = true; this.targets.clear() }
  }
  const sandbox = {
    window: win,
    document: doc,
    location: win.location,
    navigator: win.navigator,
    localStorage,
    sessionStorage: win.sessionStorage,
    MutationObserver: FakeMutationObserver,
    ...(options.withoutResizeObserver ? {} : { ResizeObserver: FakeResizeObserver }),
    AbortController: globalThis.AbortController,
    CustomEvent: globalThis.CustomEvent,
    URL,
    Response,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: (fn, ms) => {
      const entry = { id: nextTimerId++, fn, ms, cleared: false }
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id) => {
      const entry = timers.find((timer) => timer.id === id)
      if (entry) entry.cleared = true
    },
    setInterval: () => 1,
    clearInterval: () => {},
    console,
  }
  const rafQueue = []
  const cancelledRafIds = []
  let nextRafId = 1
  if (options.withRaf) {
    sandbox.requestAnimationFrame = (fn) => {
      const id = nextRafId++
      rafQueue.push({ id, fn, cancelled: false })
      return id
    }
    sandbox.cancelAnimationFrame = (id) => {
      cancelledRafIds.push(id)
      const entry = rafQueue.find((item) => item.id === id)
      if (entry) entry.cancelled = true
    }
  }
  sandbox.fetch = (...args) => win.fetch(...args)
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  const flushAsync = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve))
  }
  const flushRaf = async () => {
    const batch = rafQueue.splice(0)
    for (const entry of batch) {
      if (!entry.cancelled) entry.fn()
    }
    await flushAsync()
  }
  const fireLoad = async () => {
    for (const fn of winListeners.load || []) fn()
    await flushAsync()
  }
  const fireReadyStateChange = async () => {
    doc.readyState = 'interactive'
    for (const fn of [...(docListeners.readystatechange || [])]) fn()
    await flushAsync()
  }
  const fireWindow = async (type) => {
    for (const fn of winListeners[type] || []) fn({ type })
    await flushAsync()
  }
  const fireVisibility = async (state) => {
    doc.visibilityState = state
    doc.hidden = state === 'hidden'
    for (const fn of docListeners.visibilitychange || []) fn()
    await flushAsync()
  }
  const recordMatchesObservation = (rec, obs) => {
    if (!rec || !obs || !obs.target) return false
    const inScope = rec.target === obs.target || (
      Boolean(obs.options.subtree) &&
      typeof obs.target.contains === 'function' &&
      obs.target.contains(rec.target)
    )
    if (!inScope) return false
    if (rec.type === 'attributes') {
      if (!obs.options.attributes) return false
      if (Array.isArray(obs.options.attributeFilter) && !obs.options.attributeFilter.includes(rec.attributeName)) {
        return false
      }
      return true
    }
    if (rec.type === 'childList') {
      return obs.options.childList === true
    }
    return false
  }
  const notifyObservers = async (records) => {
    for (const observer of observers) {
      if (observer.disconnected) continue
      if (records === undefined) {
        observer.cb()
      } else {
        const matched = records.filter((rec) => observer.observations.some((obs) => recordMatchesObservation(rec, obs)))
        if (matched.length > 0) observer.cb(matched)
      }
    }
    await flushAsync()
  }
  const emitSw = async (type, detail = {}) => {
    for (const fn of [...(swListeners.message || [])]) {
      fn({ data: { type, ...detail } })
    }
    await flushAsync()
  }
  const notifyResizeObservers = async () => {
    for (const observer of resizeObservers) {
      if (!observer.disconnected) observer.cb()
    }
    await flushAsync()
  }
  const runTimer = async (match) => {
    const entry = typeof match === 'function' ? timers.find((timer) => !timer.cleared && match(timer)) : timers.find((timer) => !timer.cleared)
    assert.ok(entry, 'expected a pending timer')
    entry.cleared = true
    entry.fn()
    await flushAsync()
    return entry
  }
  const respond = async (index, body, status = 200) => {
    const entry = pendingFetches.splice(index, 1)[0]
    assert.ok(entry, `expected pending fetch #${index}`)
    entry.resolve(new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }))
    await flushAsync()
  }
  const setDesktopMatchesOnly = (matches) => { desktopMatches = matches }
  const setDesktop = async (matches) => {
    desktopMatches = matches
    for (const mq of mediaQueries) {
      const minDesktop = mq.media.includes('min-width: 1024px')
      const narrow = mq.media.includes('max-width: 1023px') && !mq.media.includes('768px')
      if (!minDesktop && !narrow) continue
      for (const fn of [...mq.listeners]) fn({ matches: minDesktop ? matches : !matches })
    }
    await flushAsync()
  }
  const setTablet = (matches) => { tabletMatches = matches }
  return {
    win,
    doc,
    body,
    head,
    root,
    windowListeners: winListeners,
    docListeners,
    mediaQueries,
    observers,
    resizeObservers,
    pendingFetches,
    timers,
    rafQueue,
    getPendingRafs: () => rafQueue.filter((entry) => !entry.cancelled),
    cancelledRafIds,
    navigations,
    rootStyleProps,
    storageMap,
    makeNode,
    getElementQsCalls: () => elementQsCalls,
    resetElementQsCalls: () => { elementQsCalls = 0 },
    emitSw,
    flushAsync,
    flushRaf,
    fireLoad,
    fireReadyStateChange,
    fireWindow,
    fireVisibility,
    notifyObservers,
    notifyResizeObservers,
    runTimer,
    respond,
    setDesktopMatchesOnly,
    setDesktop,
    setTablet,
    setFetchHandler: (handler) => { fetchHandler = handler },
  }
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

  const mobileToastBlock = /@media\s+not\s+all\s+and\s*\(min-width:\s*1024px\)\s*\{\s*\.zr-u-toast\s*\{([^}]*)\}\s*\}/.exec(NOTIFICATION_CSS)
  assert.ok(
    mobileToastBlock,
    'NOTIFICATION_CSS must scope mobile .zr-u-toast geometry overrides to @media not all and (min-width: 1024px) to eliminate fractional 1023.x gaps',
  )
  assert.match(
    mobileToastBlock[1],
    /top:\s*calc\(var\(--mnav-sat,\s*env\(safe-area-inset-top,\s*0px\)\)\s*\+\s*var\(--mnav-vvt,\s*0px\)\s*\+\s*82px\s*\+\s*var\(--zr-quota-banner-offset,\s*0px\)\);/,
    'mobile .zr-u-toast must reuse --mnav-sat/--mnav-vvt and shift below a mounted quota banner',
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
    'mobile toast safe-area and visual-viewport rules must not leak outside @media not all and (min-width: 1024px)',
  )
})

test('pwa/inject.js quota banner supports caution daily dismissal, escalation re-show, persistent danger, action safety, conn/update avoidance, and recovery removal', async () => {
  const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
  const makeNode = (tag) => {
    const attrs = new Map()
    const node = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      className: '',
      type: '',
      style: {},
      children: [],
      parentNode: null,
      listeners: {},
      _text: '',
      get textContent() {
        if (this.children.length === 0) return this._text
        return this.children.map((child) => child.textContent).join('')
      },
      set textContent(value) {
        this._text = String(value)
        this.children = []
      },
      setAttribute(name, value) { attrs.set(name, String(value)) },
      getAttribute(name) { return attrs.has(name) ? attrs.get(name) : null },
      removeAttribute(name) { attrs.delete(name) },
      hasAttribute(name) { return attrs.has(name) },
      appendChild(child) {
        child.parentNode = this
        this.children.push(child)
        return child
      },
      remove() {
        if (!this.parentNode) return
        const index = this.parentNode.children.indexOf(this)
        if (index >= 0) this.parentNode.children.splice(index, 1)
        this.parentNode = null
      },
      addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn) },
      querySelector(selector) {
        const attrMatch = /^\[([a-z0-9-]+)="([^"]+)"\]$/.exec(selector)
        if (!attrMatch) return null
        for (const child of this.children) {
          if (child.getAttribute(attrMatch[1]) === attrMatch[2]) return child
          const nested = child.querySelector(selector)
          if (nested) return nested
        }
        return null
      },
    }
    return node
  }
  const body = makeNode('body')
  const head = makeNode('head')
  const docListeners = {}
  const winListeners = {}
  const findById = (node, id) => {
    if (node.id === id) return node
    for (const child of node.children) {
      const hit = findById(child, id)
      if (hit) return hit
    }
    return null
  }
  const storageMap = new Map()
  const localStorage = {
    getItem: (key) => storageMap.get(key) ?? null,
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: (key) => { storageMap.delete(key) },
  }
  const timers = []
  let nextTimerId = 1
  const sandbox = {
    window: null,
    document: null,
  }
  const doc = {
    readyState: 'loading',
    visibilityState: 'visible',
    documentElement: { getAttribute: () => null },
    head,
    body,
    activeElement: body,
    createElement: (tag) => makeNode(tag),
    getElementById: (id) => findById(body, id) || findById(head, id),
    addEventListener: (name, fn) => { (docListeners[name] ||= []).push(fn) },
    removeEventListener: (name, fn) => {
      docListeners[name] = (docListeners[name] || []).filter((entry) => entry !== fn)
    },
    querySelector: (selector) => body.querySelector(selector),
  }
  let currentBody = {}
  const fetched = []
  const win = {
    location: { origin: 'https://d.example', pathname: '/', search: '', href: 'https://d.example/' },
    matchMedia: () => ({ matches: false }),
    fetch: async (url) => {
      fetched.push(String(url))
      return new Response(JSON.stringify(currentBody), { status: 200, headers: { 'Content-Type': 'application/json' } })
    },
    localStorage,
    sessionStorage: { getItem: () => null, setItem: () => {} },
    navigator: { language: 'zh-CN', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', onLine: true },
    addEventListener: (name, fn) => { (winListeners[name] ||= []).push(fn) },
    removeEventListener: (name, fn) => {
      winListeners[name] = (winListeners[name] || []).filter((entry) => entry !== fn)
    },
    dispatchEvent: () => true,
    __DSH_PWA__: { lang: 'zh' },
  }
  sandbox.window = win
  sandbox.document = doc
  sandbox.location = win.location
  sandbox.navigator = win.navigator
  sandbox.localStorage = localStorage
  sandbox.sessionStorage = win.sessionStorage
  sandbox.URL = URL
  sandbox.Response = Response
  sandbox.CustomEvent = globalThis.CustomEvent
  sandbox.Date = Date
  sandbox.Math = Math
  sandbox.Object = Object
  sandbox.JSON = JSON
  sandbox.Promise = Promise
  sandbox.setTimeout = (fn, ms) => {
    const id = nextTimerId++
    timers.push({ id, fn, ms, cleared: false })
    return id
  }
  sandbox.clearTimeout = (id) => {
    const entry = timers.find((timer) => timer.id === id)
    if (entry) entry.cleared = true
  }
  sandbox.setInterval = () => 1
  sandbox.clearInterval = () => {}
  sandbox.console = console
  sandbox.fetch = (...args) => win.fetch(...args)
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })

  const flushAsync = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
  }
  const runNextPoll = async () => {
    const timer = timers.find((entry) => !entry.cleared)
    assert.ok(timer, 'quota poll timer is scheduled')
    timer.cleared = true
    timer.fn()
    await flushAsync()
  }
  const fireLoad = async () => {
    for (const fn of winListeners.load || []) fn()
    await flushAsync()
  }
  const findDescendant = (el, pred) => {
    if (!el) return undefined
    for (const child of el.children || []) {
      if (pred(child)) return child
      const nested = findDescendant(child, pred)
      if (nested) return nested
    }
    return undefined
  }
  const banner = () => findById(body, 'dsh-zen-quota-banner')
  const findAction = (el) => findDescendant(el, (child) => child.tagName === 'A')
  const findSnooze7d = (el) => findDescendant(el, (child) => child.tagName === 'BUTTON' && child.getAttribute('data-act') === 'snooze-7d')
  const findClose = (el) => findDescendant(el, (child) => child.tagName === 'BUTTON' && child.getAttribute('data-act') === 'close')
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://d.example/topup',
    actionKind: 'topup',
  }

  currentBody = { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] }
  await fireLoad()
  assert.deepStrictEqual(fetched, ['/_dsh/zen-remote/client/remote-status'])
  const caution = banner()
  assert.ok(caution, 'warning renders the quota banner')
  assert.equal(caution.getAttribute('data-tone'), 'caution')
  assert.equal(caution.getAttribute('data-level'), 'warning')
  assert.match(caution.textContent, /82%/)
  const action = findAction(caution)
  assert.ok(action)
  assert.equal(action.getAttribute('href'), 'https://d.example/topup')
  assert.equal(action.getAttribute('target'), '_blank')
  assert.equal(action.getAttribute('rel'), 'noopener noreferrer')
  assert.equal(action.textContent, '流量包')
  assert.ok(findSnooze7d(caution), 'caution floating capsule offers 7-day snooze')
  assert.equal(findSnooze7d(caution).textContent, '7天不再提醒')
  assert.ok(findClose(caution), 'caution floating capsule offers close button')
  assert.equal(findClose(caution).textContent, '关闭')
  assert.ok(findById(head, 'dsh-zen-quota-banner-style'), 'quota banner injects its stylesheet')

  const conn = makeNode('div')
  conn.setAttribute('data-mobile-nav', 'session-conn-banner')
  conn.setAttribute('aria-hidden', 'false')
  body.appendChild(conn)
  const updateBanner = makeNode('div')
  updateBanner.id = 'dsh-zen-update-banner'
  body.appendChild(updateBanner)
  await runNextPoll()
  assert.equal(banner().getAttribute('data-avoid-conn'), '1', 'data-avoid-conn avoids the session connection banner')
  assert.equal(banner().getAttribute('data-avoid-update'), '1', 'quota banner stacks below the update banner')
  updateBanner.remove()
  await runNextPoll()
  assert.equal(banner().getAttribute('data-avoid-update'), null, 'update avoidance clears when the update banner leaves')

  findSnooze7d(banner()).listeners.click[0]()
  assert.equal(banner(), null, '7-day snooze removes the caution capsule')
  assert.ok([...storageMap.keys()].some((key) => key.includes('dsh-zen-quota-banner-snooze:https://d.example:warning')))
  const snoozeUntil = Number(storageMap.get('dsh-zen-quota-banner-snooze:https://d.example:warning'))
  assert.ok(snoozeUntil > Date.now() + 6 * 86_400_000, '7-day snooze stores a 7-day future expiry')
  await runNextPoll()
  assert.equal(banner(), null, 'snoozed warning stays hidden on subsequent polls')

  currentBody = {
    relayQuotaState: { ...warningState, level: 'critical', pct: 96, actionUrl: 'javascript:alert(1)' },
    relayQuotaActionOrigins: ['https://d.example'],
  }
  await runNextPoll()
  const escalated = banner()
  assert.ok(escalated, 'escalating warning to critical re-shows the capsule')
  assert.equal(escalated.getAttribute('data-level'), 'critical')
  assert.equal(findAction(escalated), undefined, 'javascript actionUrl hides the action link')

  currentBody = {
    relayQuotaState: { ...warningState, level: 'critical', pct: 96, actionUrl: 'https://d.example/topup' },
  }
  await runNextPoll()
  const originless = banner()
  assert.ok(originless)
  assert.equal(findAction(originless), undefined, 'served actionUrl without gateway/console allowed origins is hidden')

  currentBody = {
    relayQuotaState: {
      ...warningState,
      level: 'exhausted',
      pct: 100,
      softThrottled: true,
      hardStopped: false,
      softThrottleRateKbps: 128,
      actionUrl: 'https://d.example/plans',
      actionKind: 'upgrade',
    },
    relayQuotaActionOrigins: ['https://d.example'],
  }
  await runNextPoll()
  const soft = banner()
  assert.ok(soft)
  assert.equal(soft.getAttribute('data-tone'), 'danger')
  assert.equal(soft.getAttribute('data-level'), 'exhausted')
  assert.match(soft.textContent, /本月流量已达上限，升级套餐以恢复高速连接/)
  assert.doesNotMatch(soft.textContent, /低速兜底|软限速|加油包/)
  assert.ok(findSnooze7d(soft), 'exhausted floating capsule also offers 7-day snooze so users are never blocked')
  assert.ok(findClose(soft), 'exhausted floating capsule also offers session close button')
  assert.equal(findAction(soft).textContent, '查看套餐')
  await runNextPoll()
  assert.ok(banner(), 'danger capsule remains across polls until user closes or snoozes')

  currentBody = { relayQuotaExhausted: true }
  await runNextPoll()
  const legacy = banner()
  assert.ok(legacy)
  assert.equal(legacy.getAttribute('data-tone'), 'danger')
  assert.match(legacy.textContent, /中转已暂停/)
  assert.equal(findAction(legacy), undefined, 'legacy exhausted has no action button')
  assert.ok(findSnooze7d(legacy) && findClose(legacy), 'legacy exhausted capsule offers close and 7-day snooze')

  currentBody = {
    relayQuotaState: { ...warningState, level: 'exhausted', softThrottled: false, hardStopped: false },
    relayQuotaActionOrigins: ['https://d.example'],
  }
  await runNextPoll()
  const exhaustedNoSoft = banner()
  assert.equal(exhaustedNoSoft.getAttribute('data-level'), 'exhausted')
  assert.match(exhaustedNoSoft.textContent, /中转流量已耗尽/)
  assert.ok(findSnooze7d(exhaustedNoSoft) && findClose(exhaustedNoSoft))

  currentBody = {
    relayQuotaState: { ...warningState, level: 'warning', softThrottled: true, hardStopped: false },
    relayQuotaActionOrigins: ['https://d.example'],
  }
  await runNextPoll()
  const softFromFlag = banner()
  assert.equal(softFromFlag.getAttribute('data-level'), 'exhausted')
  assert.match(softFromFlag.textContent, /本月流量已达上限，购买流量包以恢复高速连接/)
  assert.doesNotMatch(softFromFlag.textContent, /低速兜底|软限速|加油包/)
  assert.equal(findAction(softFromFlag).textContent, '流量包')

  currentBody = {
    relayQuotaState: { ...warningState, level: 'warning', softThrottled: true, hardStopped: false },
    relayQuotaExhausted: true,
    relayQuotaActionOrigins: ['https://d.example'],
  }
  await runNextPoll()
  const exhaustedFlagWins = banner()
  assert.equal(exhaustedFlagWins.getAttribute('data-level'), 'exhausted')
  assert.match(exhaustedFlagWins.textContent, /中转流量已耗尽/)
  assert.ok(findSnooze7d(exhaustedFlagWins) && findClose(exhaustedFlagWins))

  // Closing an exhausted capsule hides it for the current session without writing a 7-day snooze key.
  findClose(exhaustedFlagWins).listeners.click[0]()
  assert.equal(banner(), null, 'close hides exhausted floating capsule immediately')
  assert.equal(storageMap.has('dsh-zen-quota-banner-snooze:https://d.example:exhausted'), false, 'close does not write 7-day localStorage snooze')
  await runNextPoll()
  assert.equal(banner(), null, 'closed exhausted capsule stays hidden on subsequent polls in the same session')

  currentBody = { relayQuotaState: { ...warningState, level: 'ok', pct: 0, usedBytes: 0 }, relayQuotaActionOrigins: ['https://d.example'] }
  await runNextPoll()
  assert.equal(banner(), null, 'level ok clears the banner')
})

test('pwa/inject.js quota banner stacks below the measured update banner, syncs conn banner in real time, avoids tablet compat cards, and clears root offset', async () => {
  const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://d.example' })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  await fx.fireLoad()
  assert.equal(fx.pendingFetches.length, 1)
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  const assertToastClearOfQuota = (expectedTop) => {
    const match = /\+ ([\d.]+)px\)$/.exec(banner.style.top)
    assert.ok(match, `quota banner top parses from ${banner.style.top}`)
    const quotaTop = Number(match[1])
    assert.equal(quotaTop, expectedTop)
    const rootOffset = Number.parseFloat(fx.rootStyleProps.get('--zr-quota-banner-offset'))
    const expectedRootOffset = Math.max(0, Math.round((expectedTop + 66 + 8 - 82) * 100) / 100)
    assert.equal(rootOffset, expectedRootOffset, 'root offset ensures toast clears the floating capsule bottom')
    const toastTop = 82 + rootOffset
    assert.ok(toastTop - (quotaTop + 66) >= 8, 'toast clears the quota capsule with at least the 8px stack gap')
  }
  await fx.notifyObservers()
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px')
  assertToastClearOfQuota(12)
  const quotaObserver = fx.observers.find((observer) => !observer.disconnected)
  assert.ok(quotaObserver, 'quota banner installs a DOM observer while mounted')

  const conn = fx.makeNode('div')
  conn.setAttribute('data-mobile-nav', 'session-conn-banner')
  conn.setAttribute('aria-hidden', 'false')
  fx.body.appendChild(conn)
  await fx.notifyObservers()
  assert.equal(banner.getAttribute('data-avoid-conn'), '1', 'conn banner appearance updates data-avoid-conn immediately')
  assertToastClearOfQuota(130)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '122px', 'conn banner push contributes to the toast offset')
  conn.setAttribute('aria-hidden', 'true')
  await fx.notifyObservers()
  assert.equal(banner.getAttribute('data-avoid-conn'), null, 'aria-hidden toggle clears data-avoid-conn immediately')
  assertToastClearOfQuota(12)
  conn.remove()
  await fx.notifyObservers()

  const update = fx.makeNode('div')
  update.id = 'dsh-zen-update-banner'
  update._rect = { top: 12, bottom: 52.6, height: 40.6, width: 320, left: 35, right: 355 }
  fx.body.appendChild(update)
  await fx.notifyObservers()
  assert.equal(banner.getAttribute('data-avoid-update'), '1')
  assertToastClearOfQuota(60.6)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '52.6px')
  const resizeObserver = fx.resizeObservers.find((observer) => !observer.disconnected)
  assert.ok(resizeObserver && resizeObserver.targets.has(update) && resizeObserver.targets.has(banner), 'ResizeObserver watches update and quota banners')
  update._rect = { top: 12, bottom: 70, height: 58, width: 320, left: 35, right: 355 }
  await fx.notifyResizeObservers()
  assertToastClearOfQuota(78)
  conn.setAttribute('aria-hidden', 'false')
  fx.body.appendChild(conn)
  await fx.notifyObservers()
  assertToastClearOfQuota(196)
  update.remove()
  conn.remove()
  await fx.notifyObservers()

  const compatWrap = fx.makeNode('div')
  compatWrap.setAttribute('data-mobile-nav', 'tablet-compat-wrap')
  const compatCard = fx.makeNode('div')
  compatCard.setAttribute('data-mobile-nav', 'compat-card')
  compatCard._rect = { top: 56, bottom: 180, height: 124, width: 340, left: 0, right: 340 }
  compatWrap.appendChild(compatCard)
  fx.body.appendChild(compatWrap)
  fx.setTablet(true)
  await fx.notifyObservers()
  assertToastClearOfQuota(188)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '180px')
  const compatResizeObserver = fx.resizeObservers.find((observer) => !observer.disconnected)
  assert.ok(compatResizeObserver && compatResizeObserver.targets.has(compatWrap), 'ResizeObserver watches the tablet compat wrapper')
  compatWrap._rect = { top: 56, bottom: 250, height: 194, width: 340, left: 0, right: 340 }
  await fx.notifyResizeObservers()
  assertToastClearOfQuota(258)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '250px', 'wrapper resize alone recomputes top and toast offset')
  compatWrap.remove()
  fx.setTablet(false)
  await fx.notifyObservers()
  assertToastClearOfQuota(12)

  await fx.runTimer((timer) => timer.ms === 30000)
  await fx.respond(0, {
    relayQuotaState: { ...warningState, level: 'ok', pct: 0, usedBytes: 0 },
    relayQuotaActionOrigins: ['https://d.example'],
  })
  assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '0px')
  assert.equal(quotaObserver.disconnected, true, 'unmount disconnects the quota observer')
})

test('pwa/inject.js quota polling handles concurrency, out-of-order responses, timeouts, pagehide/hidden discard, and breakpoint round-trips', async () => {
  const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://d.example' })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  const criticalState = { ...warningState, level: 'critical', pct: 96 }
  const bodyOf = (quotaState) => ({ relayQuotaState: quotaState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = () => fx.doc.getElementById('dsh-zen-quota-banner')

  await fx.fireLoad()
  assert.ok(fx.mediaQueries.some((mq) => mq.media.includes('1024px') && mq.listeners.size > 0), 'desktop launch still installs the breakpoint watcher')
  assert.equal(fx.pendingFetches.length, 0, 'desktop launch performs no quota fetch')
  assert.equal(fx.timers.filter((timer) => !timer.cleared).length, 0)

  await fx.setDesktop(false)
  assert.equal(fx.pendingFetches.length, 1, 'rotating below 1024px starts an immediate refresh')
  await fx.fireWindow('online')
  await fx.fireVisibility('visible')
  assert.equal(fx.pendingFetches.length, 1, 'concurrent online/visibility triggers coalesce into one in-flight request')
  await fx.respond(0, bodyOf(warningState))
  assert.ok(banner())
  assert.ok(fx.timers.some((timer) => !timer.cleared && timer.ms === 30000))

  await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
  assert.equal(fx.pendingFetches.length, 1)
  const hiddenSignal = fx.pendingFetches[0].init.signal
  await fx.fireVisibility('hidden')
  assert.equal(hiddenSignal.aborted, true, 'hiding cancels the in-flight request')
  assert.equal(fx.timers.filter((timer) => !timer.cleared).length, 0)
  await fx.fireVisibility('visible')
  assert.equal(fx.pendingFetches.length, 2)
  await fx.respond(1, bodyOf(warningState))
  await fx.respond(0, bodyOf(criticalState))
  assert.equal(banner().getAttribute('data-level'), 'warning', 'late response from the hidden-generation request is discarded')

  await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
  const timedOutSignal = fx.pendingFetches[0].init.signal
  await fx.runTimer((timer) => !timer.cleared && timer.ms === 8000)
  assert.equal(timedOutSignal.aborted, true, 'request timeout aborts the fetch')
  assert.ok(fx.timers.some((timer) => !timer.cleared && timer.ms === 30000), 'timeout resumes the poll loop')
  await fx.respond(0, bodyOf(criticalState))
  assert.equal(banner().getAttribute('data-level'), 'warning', 'response arriving after timeout is discarded')

  await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
  const pageHideSignal = fx.pendingFetches[0].init.signal
  await fx.fireWindow('pagehide')
  assert.equal(pageHideSignal.aborted, true, 'pagehide cancels the in-flight request')
  assert.equal(fx.timers.filter((timer) => !timer.cleared).length, 0, 'pagehide leaves no timer to revive the poll loop')
  await fx.respond(0, bodyOf(criticalState))
  assert.equal(banner().getAttribute('data-level'), 'warning', 'pagehide discards late responses')
  await fx.fireWindow('pageshow')
  assert.equal(fx.pendingFetches.length, 1, 'pageshow refreshes immediately')
  await fx.respond(0, bodyOf(warningState))
  assert.ok(fx.timers.some((timer) => !timer.cleared && timer.ms === 30000))

  await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
  const breakpointSignal = fx.pendingFetches[0].init.signal
  await fx.setDesktop(true)
  assert.equal(breakpointSignal.aborted, true, 'crossing to >=1024px aborts in-flight requests')
  assert.equal(banner(), null, 'crossing to >=1024px hides the quota banner')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '0px')
  assert.equal(fx.timers.filter((timer) => !timer.cleared).length, 0, 'desktop width clears all poll timers')

  await fx.setDesktop(false)
  assert.equal(fx.pendingFetches.length, 2)
  await fx.respond(1, bodyOf(warningState))
  await fx.respond(0, bodyOf(criticalState))
  assert.ok(banner(), 'returning below 1024px restores polling and rendering')
  assert.equal(banner().getAttribute('data-level'), 'warning')

  fx.setDesktopMatchesOnly(true)
  await fx.fireWindow('resize')
  assert.equal(banner(), null, 'resize fallback also catches breakpoint transitions')
  fx.setDesktopMatchesOnly(false)
  await fx.fireWindow('resize')
  assert.equal(fx.pendingFetches.length, 1, 'resize fallback restarts polling on narrow viewport')
  await fx.respond(0, bodyOf(warningState))
  assert.ok(banner())
})

test('pwa/inject.js quota dismissal succeeds in memory when localStorage.setItem throws QuotaExceededError', async () => {
  const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://d.example' })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  const originalGetItem = fx.win.localStorage.getItem
  let getCalls = 0
  fx.win.localStorage.getItem = (key) => {
    getCalls += 1
    return originalGetItem(key)
  }
  const quotaError = new Error('quota exceeded')
  quotaError.name = 'QuotaExceededError'
  fx.win.localStorage.setItem = () => { throw quotaError }
  fx.setFetchHandler(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      relayQuotaState: warningState,
      relayQuotaActionOrigins: ['https://d.example'],
    }),
  }))
  await fx.fireLoad()
  const banner = () => fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner())
  assert.ok(getCalls > 0, 'storage remains readable during the initial dismissal check')
  const findDeep = (el, pred) => {
    for (const child of el?.children || []) {
      if (pred(child)) return child
      const hit = findDeep(child, pred)
      if (hit) return hit
    }
    return undefined
  }
  const dismiss = findDeep(banner(), (child) => child.tagName === 'BUTTON' && child.getAttribute('data-act') === 'snooze-7d')
  assert.ok(dismiss)
  dismiss.listeners.click[0]()
  assert.equal(banner(), null, '7-day snooze hides immediately even though storage write threw')
  assert.equal(fx.storageMap.size, 0, 'throwing storage left no persisted key behind')
  await fx.runTimer((timer) => timer.ms === 30000)
  assert.equal(banner(), null, 'in-memory 7-day snooze keeps the warning hidden on the next poll')
})

test('pwa/inject.js floating capsule stays at top +12px above home-top/chip-row while avoiding floating overlays', async () => {
  const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://d.example' })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  await fx.notifyObservers()
  assert.match(banner.style.top, /\+ 12px\)$/)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px')

  const home = fx.makeNode('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'false')
  fx.body.appendChild(home)
  const homeTop = fx.makeNode('div')
  homeTop.setAttribute('data-mobile-nav', 'home-top')
  homeTop._rect = { top: 0, bottom: 52, height: 52, width: 390, left: 0, right: 390 }
  home.appendChild(homeTop)
  const chipRow = fx.makeNode('div')
  chipRow.setAttribute('data-mobile-nav', 'chip-row')
  chipRow._rect = { top: 56, bottom: 96, height: 40, width: 390, left: 0, right: 390 }
  home.appendChild(chipRow)
  await fx.notifyObservers()
  assert.match(banner.style.top, /\+ 12px\)$/, 'floating capsule stays at top +12px instead of being pushed down by home-top/chip-row')

  const conn = fx.makeNode('div')
  conn.setAttribute('data-mobile-nav', 'conn-banner')
  conn._rect = { top: 12, bottom: 48, height: 36, width: 220, left: 85, right: 305 }
  home.appendChild(conn)
  await fx.notifyObservers()
  assert.match(banner.style.top, /\+ 56px\)$/, 'home floating conn-banner bottom plus gap pushes the quota capsule cleanly below it')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '48px')

  const softWrap = fx.makeNode('div')
  softWrap.setAttribute('data-mobile-nav', 'compat-soft-wrap')
  home.appendChild(softWrap)
  const pill = fx.makeNode('button')
  pill.setAttribute('data-mobile-nav', 'compat-pill')
  pill._rect = { top: 56, bottom: 96, height: 40, width: 220, left: 85, right: 305 }
  softWrap.appendChild(pill)
  await fx.notifyObservers()
  assert.match(banner.style.top, /\+ 104px\)$/, 'compat pill bottom composes into the floating overlay avoidance offset')
  const homeResizeObserver = fx.resizeObservers.find((observer) => !observer.disconnected)
  assert.ok(homeResizeObserver)
  assert.ok(homeResizeObserver.targets.has(pill), 'ResizeObserver watches the phone-home compat pill')
  assert.ok(homeResizeObserver.targets.has(softWrap), 'ResizeObserver watches the phone-home compat wrapper')

  pill._rect = { top: 56, bottom: 136, height: 80, width: 220, left: 85, right: 305 }
  await fx.notifyResizeObservers()
  assert.match(banner.style.top, /\+ 144px\)$/, 'compat overlay resize recomputes the quota capsule top')

  home.setAttribute('aria-hidden', 'true')
  await fx.notifyObservers()
  assert.match(banner.style.top, /\+ 12px\)$/, 'hidden phone home restores base +12px top')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px')
})

test('pwa/inject.js leaves quota ownership to the composer when data-lan-device=desktop', async () => {
  const fx = createQuotaPwaFixture({ desktop: false, lanDevice: 'desktop', origin: 'https://pwa.example.test' })
  let fetches = 0
  fx.setFetchHandler(async () => {
    fetches += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({
        relayQuotaState: {
          level: 'warning',
          pct: 82,
          usedBytes: 8200,
          baseQuotaBytes: 10000,
          packRemainingBytes: 0,
          softThrottled: false,
          hardStopped: false,
        },
        relayQuotaActionOrigins: ['https://pwa.example.test'],
      }),
    }
  })
  await fx.fireLoad()
  assert.equal(fetches, 0, 'desktop-device marker refuses to start the injected quota watcher')
  assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
})

test('real PeerNetworkRecord -> WS -> Engine -> client-routes -> hosted PWA renders console-origin quota action', async (t) => {
  const { createClientHandler } = require('../lib/client-routes.js')
  const { createPeerEngine } = require('../lib/peer/engine.js')
  const { ensurePeerIdentity, readPeerNetwork, writePeerNetwork } = require('../lib/state-store.js')
  const { createCleanupStack } = require('./helpers/cleanup.cjs')
  const { waitFor } = require('./helpers/wait.cjs')
  const { createHash } = require('node:crypto')
  const { mkdtempSync } = require('node:fs')
  const { tmpdir } = require('node:os')
  const stateDir = mkdtempSync(path.join(tmpdir(), 'zr-pwa-cross-origin-'))
  const stateFile = path.join(stateDir, 'state.json')
  const cleanup = createCleanupStack(t)
  cleanup.rmTempDir(stateDir)
  let engine
  const wsFrame = (value) => {
    const body = Buffer.from(JSON.stringify(value))
    if (body.length < 126) return Buffer.concat([Buffer.from([0x81, body.length]), body])
    const header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(body.length, 2)
    return Buffer.concat([header, body])
  }
  let upstream = null
  const wsSockets = new Set()
  const wsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  wsServer.on('connection', (socket) => {
    wsSockets.add(socket)
    socket.on('error', () => {})
    socket.on('close', () => wsSockets.delete(socket))
  })
  wsServer.on('upgrade', (req, socket) => {
    upstream = socket
    socket.on('data', () => {})
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(wsFrame({
      type: 'welcome',
      status: 'authorized',
      maxPeers: 8,
      relayQuotaExhausted: false,
      quotaState: {
        level: 'critical',
        pct: 96,
        usedBytes: 9600,
        baseQuotaBytes: 10000,
        packRemainingBytes: 0,
        softThrottled: false,
        hardStopped: false,
        actionUrl: 'https://console.example.test/plans',
        actionKind: 'upgrade',
      },
      peers: [],
    }))
  })
  await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve))
  cleanup.add(async () => {
    for (const socket of wsSockets) socket.destroy()
    await new Promise((resolve) => wsServer.close(resolve))
  })
  const identity = ensurePeerIdentity(stateFile)
  writePeerNetwork(stateFile, {
    gatewayWsUrl: `ws://127.0.0.1:${wsServer.address().port}`,
    gatewayHttpOrigin: 'https://gw.example.test',
    gatewayConsoleOrigin: 'https://console.example.test/ignored-path?x=1',
    networkId: '0123456789abcdef',
    joinedAt: 1,
  })
  const peerNet = readPeerNetwork(stateFile)
  assert.equal(peerNet.gatewayConsoleOrigin, 'https://console.example.test', 'persisted console origin is sanitized')
  const fakePool = {
    mounted: [],
    maxServers: () => 8,
    mountVirtual(entry) {
      this.mounted.push(entry.entryId)
      return { displayName: entry.serverName }
    },
    unmountVirtual(entryId) {
      this.mounted = this.mounted.filter((id) => id !== entryId)
    },
    updateVirtualName() { return true },
  }
  engine = createPeerEngine({
    stateFile,
    identity,
    relayPool: fakePool,
    relayHandler: () => undefined,
    relaySecret: () => 'test-only',
    serverName: () => 'cross-origin-peer',
    udpProbe: null,
  })
  cleanup.add(() => { engine?.stop() })
  engine.resumeFromState()
  await waitFor(
    () => engine.status().gatewayState === 'authorized' && engine.status().relayQuotaState?.actionUrl === 'https://console.example.test/plans',
    { timeoutMs: 4000, label: 'engine receives welcome quota through the real WS normalization path' },
  )
  const handler = createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({}),
    pool: { entries: () => [] },
    getPeerEngine: () => engine,
    getPeerNetwork: () => readPeerNetwork(stateFile),
  })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  })
  const port = server.address().port
  const res = await fetch(`http://127.0.0.1:${port}/_dsh/zen-remote/client/remote-status`)
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.relayQuotaState.actionUrl, 'https://console.example.test/plans')
  assert.deepEqual(body.relayQuotaActionOrigins, ['https://gw.example.test', 'https://console.example.test'])

  upstream.write(wsFrame({
    type: 'relay-quota-status',
    exhausted: false,
    gatewayOrigin: 'https://evil.example',
    gatewayConsoleUrl: 'https://evil.example',
    relayQuotaActionOrigins: ['https://evil.example'],
    quotaState: {
      level: 'critical',
      pct: 96,
      usedBytes: 9600,
      baseQuotaBytes: 10000,
      packRemainingBytes: 0,
      softThrottled: false,
      hardStopped: false,
      actionUrl: 'https://unconfigured-third-party.example/plans',
      actionKind: 'upgrade',
    },
  }))
  await waitFor(
    () => engine.status().relayQuotaState !== undefined && engine.status().relayQuotaState.actionUrl === undefined,
    { timeoutMs: 4000, label: 'engine strips untrusted WS-reported action origin and URL' },
  )
  const rejected = await fetch(`http://127.0.0.1:${port}/_dsh/zen-remote/client/remote-status`)
  const rejectedBody = await rejected.json()
  assert.equal(rejectedBody.relayQuotaState.actionUrl, undefined, 'unconfigured third-party action origin is stripped by the real route')

  const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://d-route.pwa.example.test' })
  fx.setFetchHandler(async () => ({
    ok: true,
    status: 200,
    json: async () => body,
  }))
  await fx.fireLoad()
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  const findDeepAction = (el) => {
    for (const child of el?.children || []) {
      if (child.tagName === 'A') return child
      const hit = findDeepAction(child)
      if (hit) return hit
    }
    return undefined
  }
  const action = findDeepAction(banner)
  assert.ok(action, 'console-origin action renders even though the hosted PWA origin differs')
  assert.equal(action.getAttribute('href'), 'https://console.example.test/plans')
  assert.equal(action.textContent, '查看套餐')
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

test('RemoteComposerBanner keeps non-session-specific quota and compat warnings out of conversation windows and never blocks composer on quota', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
  })
  globalThis.document = createMockDocument()
  globalThis.window = {
    location: { origin: 'https://d.example', href: 'https://d.example/' },
  }
  const runtime = createHookRuntime()
  const { RemoteComposerBanner } = loadSrcTsModule('client/RemoteComposerBanner.tsx', {
    react: {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    },
    'react/jsx-runtime': makeJsxRuntime(),
    './notifications/banner-arbiter.ts': {
      isHostConnBannerVisible: () => false,
      subscribeHostConnBanner: () => () => {},
    },
  })
  const translate = (key, params) => {
    let text = en[key] ?? String(key)
    if (params) {
      for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v))
    }
    return text
  }
  const quotaState = {
    level: 'warning',
    pct: 84,
    usedBytes: 8400,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://gw.example.com/topup',
    actionKind: 'topup',
  }
  const bodyWith = (extra) => parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'Box',
    closed: {},
    bridgedPlugins: [],
    peerMode: true,
    ...extra,
  }, 1_700_000_000_000)
  let currentView = bodyWith({
    relayQuotaState: quotaState,
    relayQuotaActionOrigins: ['https://gw.example.com'],
  })
  const store = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, view: currentView }),
  }
  const blockedValues = []
  const setComposerBlock = (blocked) => { blockedValues.push(Boolean(blocked)) }
  try {
    assert.equal(runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    }), null, 'account-level quota warning must not intrude into conversation composer')
    assert.deepEqual(blockedValues, [])

    currentView = bodyWith({
      relayQuotaState: {
        ...quotaState,
        level: 'exhausted',
        pct: 100,
        softThrottled: true,
        hardStopped: false,
        softThrottleRateKbps: 256,
      },
      relayQuotaActionOrigins: ['https://gw.example.com'],
    })
    assert.equal(runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    }), null, 'soft-throttled quota must not intrude into conversation composer')
    assert.deepEqual(blockedValues, [])

    currentView = bodyWith({ relayQuotaExhausted: true })
    assert.equal(runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: store,
      t: translate,
      setComposerBlock,
    }), null, 'legacy exhausted quota must not intrude into conversation composer')
    assert.deepEqual(blockedValues, [])

    currentView = bodyWith({ state: 'offline', relayQuotaState: quotaState })
    const offlinePriority = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~bbbb2222~s2',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.ok(offlinePriority)
    assert.equal(offlinePriority.props['data-banner-kind'], 'offline', 'session-specific disconnect banner stays in composer')
  } finally {
    runtime.cleanup()
  }
})

test('RemoteComposerBanner skips quota on narrow injected PWA, keeps disconnect banner, and tolerates throwing localStorage getter', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
  })
  globalThis.document = createMockDocument()
  let lanDeviceAttr = null
  globalThis.document.documentElement = {
    getAttribute: (name) => (name === 'data-lan-device' ? lanDeviceAttr : null),
  }
  const runtime = createHookRuntime()
  const { RemoteComposerBanner } = loadSrcTsModule('client/RemoteComposerBanner.tsx', {
    react: {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    },
    'react/jsx-runtime': makeJsxRuntime(),
    './notifications/banner-arbiter.ts': {
      isHostConnBannerVisible: () => false,
      subscribeHostConnBanner: () => () => {},
    },
  })
  const translate = (key) => en[key] ?? String(key)
  const quotaBody = (extra = {}) => parseRemoteStatusBody({
    state: 'online',
    versionMismatch: false,
    serverName: 'Box',
    closed: {},
    bridgedPlugins: [],
    peerMode: true,
    relayQuotaState: {
      level: 'warning',
      pct: 84,
      usedBytes: 8400,
      baseQuotaBytes: 10000,
      packRemainingBytes: 0,
      softThrottled: false,
      hardStopped: false,
    },
    ...extra,
  }, 1_700_000_000_000)
  const makeWindow = ({ injected, desktop, origin, pwaBannerMounted = false }) => {
    let desktopMatches = desktop
    const mediaListeners = new Set()
    const winListeners = {}
    const desktopMedia = {
      media: '(min-width: 1024px)',
      get matches() { return desktopMatches },
      addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn) },
      removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn) },
      addListener(fn) { mediaListeners.add(fn) },
      removeListener(fn) { mediaListeners.delete(fn) },
    }
    const win = {
      location: { origin, href: `${origin}/` },
      matchMedia: (query) => {
        if (query.includes('min-width: 1024px')) return desktopMedia
        return {
          get matches() { return query.includes('max-width: 1023px') ? !desktopMatches : false },
          addEventListener() {},
          removeEventListener() {},
          addListener() {},
          removeListener() {},
        }
      },
      addEventListener(type, fn) { (winListeners[type] ||= []).push(fn) },
      removeEventListener(type, fn) {
        winListeners[type] = (winListeners[type] || []).filter((entry) => entry !== fn)
      },
      dispatchEvent(ev) {
        const type = typeof ev === 'string' ? ev : ev.type
        for (const fn of [...(winListeners[type] || [])]) fn(ev)
        return true
      },
      setDesktop(next, notify = true) {
        desktopMatches = next
        if (notify) {
          for (const fn of [...mediaListeners]) fn({ matches: next })
        }
      },
      setPwaBannerMounted(mounted) {
        if (win.__DSH_PWA__) {
          win.__DSH_PWA__.quotaBannerMounted = mounted
          win.__DSH_PWA__.quotaBannerOwned = mounted
          win.dispatchEvent(new CustomEvent('dsh-zen-quota-banner-change', { detail: { mounted } }))
        }
      },
      fireResize() {
        for (const fn of [...(winListeners.resize || [])]) fn({ type: 'resize' })
      },
    }
    if (injected) win.__DSH_PWA__ = { quotaBannerMounted: pwaBannerMounted, quotaBannerOwned: pwaBannerMounted }
    Object.defineProperty(win, 'localStorage', {
      get() { throw new Error('SecurityError') },
      configurable: true,
    })
    return win
  }
  const blockedValues = []
  const setComposerBlock = (blocked) => { blockedValues.push(Boolean(blocked)) }
  try {
    const injectedPwa = createQuotaPwaFixture({ desktop: false, origin: 'https://pwa.example.test' })
    injectedPwa.setFetchHandler(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        relayQuotaState: {
          level: 'warning',
          pct: 84,
          usedBytes: 8400,
          baseQuotaBytes: 10000,
          packRemainingBytes: 0,
          softThrottled: false,
          hardStopped: false,
        },
        relayQuotaActionOrigins: ['https://pwa.example.test'],
      }),
    }))
    await injectedPwa.fireLoad()
    assert.ok(injectedPwa.doc.getElementById('dsh-zen-quota-banner'), 'injected PWA renders the top quota banner')
    globalThis.window = injectedPwa.win
    const injectedPwaView = quotaBody()
    const injectedPwaStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({ ready: true, view: injectedPwaView }),
    }
    const injectedPwaQuota = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: injectedPwaStore,
      t: translate,
      setComposerBlock,
    })
    assert.equal(injectedPwaQuota, null, 'narrow injected PWA leaves quota display to the top banner')
    assert.deepEqual(blockedValues, [])

    // Global quota warnings never invade conversation windows across narrow PWA, desktop, or plain viewports;
    // per-session disconnect banners stay intact and throwing localStorage getters are never touched.
    const unmountedNarrowWin = makeWindow({ injected: true, desktop: false, origin: 'https://pwa.example.test', pwaBannerMounted: false })
    globalThis.window = unmountedNarrowWin
    const pwaView = quotaBody()
    const pwaStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({ ready: true, view: pwaView }),
    }
    assert.doesNotThrow(() => {
      assert.equal(runtime.render(RemoteComposerBanner, {
        sessionId: 'zr~aaaa1111~s1',
        status: pwaStore,
        t: translate,
        setComposerBlock,
      }), null, 'narrow injected PWA never renders quota inside conversation composer')
    })
    assert.deepEqual(blockedValues, [])

    const pwaOfflineStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({ ready: true, view: quotaBody({ state: 'offline' }) }),
    }
    const pwaOffline = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~bbbb2222~s2',
      status: pwaOfflineStore,
      t: translate,
      setComposerBlock,
    })
    assert.ok(pwaOffline, 'per-session disconnect banner is preserved on narrow PWA')
    assert.equal(pwaOffline.props['data-banner-kind'], 'offline')

    // Desktop (>=1024px) keeps quota strictly in DesktopOnboardingPill sidebar; composer stays clean.
    globalThis.window = makeWindow({ injected: true, desktop: true, origin: 'https://desktop.example.test' })
    const desktopStore = {
      subscribe: () => () => {},
      getSnapshot: () => ({ ready: true, view: pwaView }),
    }
    assert.doesNotThrow(() => {
      assert.equal(runtime.render(RemoteComposerBanner, {
        sessionId: 'zr~aaaa1111~s1',
        status: desktopStore,
        t: translate,
        setComposerBlock,
      }), null, 'desktop composer never renders global quota banner')
    })

    // Narrow non-PWA also keeps conversation window free of global quota notices.
    globalThis.window = makeWindow({ injected: false, desktop: false, origin: 'https://plain.example.test' })
    assert.equal(runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~aaaa1111~s1',
      status: desktopStore,
      t: translate,
      setComposerBlock,
    }), null, 'non-injected narrow view never renders global quota inside composer')
    assert.equal(blockedValues.at(-1), false, 'quota-only views never leave the composer blocked')
  } finally {
    runtime.cleanup()
  }
})

test('PWA floating pills never reserve internal page layout space (--zr-home-quota-reserve removed) and stay borderless', async () => {
  const { HOME_CSS } = await import('../src/client/styles/home.css.ts')
  assert.doesNotMatch(
    HOME_CSS,
    /--zr-home-quota-reserve/,
    'HOME_CSS must not reserve internal home-list padding for floating PWA pills',
  )
  assert.match(
    HOME_CSS,
    /\[data-mobile-nav="conn-banner"\][\s\S]*?position:\s*fixed;[\s\S]*?border-radius:\s*999px;[\s\S]*?border:\s*none;/,
    'phone home conn-banner must render as a borderless floating pill',
  )
  assert.match(
    HOME_CSS,
    /\[data-mobile-nav="compat-soft-wrap"\],\s*\[data-mobile-nav="compat-hard-wrap"\][\s\S]*?position:\s*fixed;[\s\S]*?pointer-events:\s*none;/,
    'phone home compat warnings must float over the page without occupying internal layout space',
  )

  const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://d.example' })
  const exhaustedState = {
    level: 'exhausted',
    pct: 100,
    usedBytes: 10000,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: true,
    hardStopped: false,
    softThrottleRateKbps: 128,
    actionUrl: 'https://d.example/topup',
    actionKind: 'topup',
  }

  const home = fx.makeNode('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('data-view', 'home')
  home.setAttribute('aria-hidden', 'false')
  fx.body.appendChild(home)
  const homeTop = fx.makeNode('div')
  homeTop.setAttribute('data-mobile-nav', 'home-top')
  homeTop._rect = { top: 0, bottom: 52, height: 52, width: 390, left: 0, right: 390 }
  home.appendChild(homeTop)
  const homeList = fx.makeNode('ul')
  homeList.setAttribute('data-mobile-nav', 'home-list')
  homeList._rect = { top: 52, bottom: 844, height: 792, width: 390, left: 0, right: 390 }
  home.appendChild(homeList)

  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: exhaustedState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner, 'exhausted floating quota pill mounts on 390px phone home')
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  await fx.notifyResizeObservers()
  assert.equal(fx.rootStyleProps.get('--zr-home-quota-reserve'), undefined, 'floating pill never writes internal list reserve')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px', 'toast offset still avoids the floating pill')

  await fx.setDesktop(true)
  assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '0px')
})

test('MF-06: same-window wide->narrow handoff between DesktopOnboardingPill and PWA floating pill prevents blackout across 8s timeout and keeps fractional 1023.5px gap-free', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  const savedFetch = globalThis.fetch
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://pwa.example.test' })
  fx.win.__DSH_PWA__.viaGateway = true
  globalThis.document = fx.doc
  globalThis.window = fx.win
  const quotaPayload = {
    level: 'critical',
    pct: 96,
    usedBytes: 9600,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://pwa.example.test/topup',
    actionKind: 'topup',
  }
  globalThis.fetch = async () => new Response(JSON.stringify({
    state: 'online',
    versionMismatch: false,
    serverName: 'Box',
    closed: {},
    bridgedPlugins: [],
    peerMode: true,
    relayQuotaState: quotaPayload,
    relayQuotaActionOrigins: ['https://pwa.example.test'],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })

  const runtime = createHookRuntime()
  const { DesktopOnboardingPill } = loadSrcTsModule('client/DesktopOnboardingPill.tsx', {
    react: {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    },
    'react/jsx-runtime': makeJsxRuntime(),
  })
  const props = {
    t: (key) => en[key] ?? String(key),
    openPluginsPanel: () => {},
  }
  const countVisible = async () => {
    const pill = await runtime.settle(() => runtime.render(DesktopOnboardingPill, props))
    const pwa = fx.doc.getElementById('dsh-zen-quota-banner')
    return {
      sidebar: pill !== null && pill.props['data-kind'] === 'relay_quota',
      pwa: pwa !== null,
      total: (pill !== null && pill.props['data-kind'] === 'relay_quota' ? 1 : 0) + (pwa !== null ? 1 : 0),
    }
  }

  try {
    await fx.fireLoad()
    assert.deepEqual(await countVisible(), { sidebar: true, pwa: false, total: 1 })
    assert.equal(fx.pendingFetches.length, 0)

    fx.win.innerWidth = 1023.5
    await fx.setDesktop(false)
    assert.equal(fx.pendingFetches.length, 1, 'narrowing starts background PWA quota revalidation')
    assert.equal(fx.win.__DSH_PWA__.quotaBannerMounted, true)
    assert.deepEqual(await countVisible(), { sidebar: false, pwa: true, total: 1 })

    await fx.runTimer((timer) => !timer.cleared && timer.ms === 8000)
    assert.equal(fx.win.__DSH_PWA__.quotaBannerMounted, true)
    assert.deepEqual(await countVisible(), { sidebar: false, pwa: true, total: 1 })

    await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
    assert.equal(fx.pendingFetches.length, 2)
    await fx.respond(1, { relayQuotaState: quotaPayload, relayQuotaActionOrigins: ['https://pwa.example.test'] })
    assert.deepEqual(await countVisible(), { sidebar: false, pwa: true, total: 1 })

    fx.win.innerWidth = 1024
    await fx.setDesktop(true)
    assert.equal(fx.win.__DSH_PWA__.quotaBannerMounted, false)
    assert.deepEqual(await countVisible(), { sidebar: true, pwa: false, total: 1 })

    fx.win.innerWidth = 1023.5
    await fx.setDesktop(false)
    assert.equal(fx.win.__DSH_PWA__.quotaBannerMounted, true)
    assert.deepEqual(await countVisible(), { sidebar: false, pwa: true, total: 1 })

    const injectSrc = readFileSync(new URL('../pwa/inject.js', import.meta.url), 'utf8')
    assert.match(NOTIFICATION_CSS, /@media\s+not\s+all\s+and\s*\(min-width:\s*1024px\)/)
    assert.match(injectSrc, /@media\s*\(min-width:768px\)\s*and\s*\(max-width:1023\.98px\)\{#dsh-zen-quota-banner/)
  } finally {
    runtime.cleanup()
  }
})

test('MF-06 & MF-13 real RemoteStatusStore cross-poller sync: 390px phone-home zero blackout, zero stale downgrade on round-trip, and zero bounce-back after dismiss or ok recovery', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  const savedFetch = globalThis.fetch
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  const makeRemoteBody = (quotaState) => ({
    state: 'online',
    versionMismatch: false,
    serverName: 'Box',
    closed: {},
    bridgedPlugins: [],
    peerMode: true,
    relayQuotaState: quotaState,
    relayQuotaActionOrigins: ['https://sync-r4.example.test'],
  })
  const warningState = {
    level: 'warning',
    pct: 84,
    usedBytes: 8400,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://sync-r4.example.test/topup',
    actionKind: 'topup',
  }
  const criticalState = { ...warningState, level: 'critical', pct: 96 }
  const exhaustedState = {
    ...warningState,
    level: 'exhausted',
    pct: 100,
    usedBytes: 10000,
    softThrottled: true,
    hardStopped: false,
    softThrottleRateKbps: 128,
  }
  const okState = { ...warningState, level: 'ok', pct: 0, usedBytes: 0 }
  const alwaysVisible = { visible: () => true, subscribe: () => () => {} }
  const loadModules = (runtime) => {
    const quotaSync = loadSrcTsModule('client-data/quota-sync.ts')
    const remoteStatus = loadSrcTsModule('client-data/remote-status.ts', {
      './quota-sync.ts': quotaSync,
    })
    const reactMock = {
      ...runtime.react,
      useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
    }
    const jsxRuntime = makeJsxRuntime()
    const { DesktopOnboardingPill } = loadSrcTsModule('client/DesktopOnboardingPill.tsx', {
      react: reactMock,
      'react/jsx-runtime': jsxRuntime,
      '../client-data/quota-sync.ts': quotaSync,
      '../client-data/remote-status.ts': remoteStatus,
    })
    return { createRemoteStatusStore: remoteStatus.createRemoteStatusStore, DesktopOnboardingPill }
  }
  const makeStoreFetch = () => {
    const queue = []
    const fetchImpl = () => new Promise((resolve) => { queue.push(resolve) })
    const respond = async (index, body) => {
      const resolve = queue.splice(index, 1)[0]
      assert.ok(resolve, `expected pending store fetch #${index}`)
      resolve(new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }))
      for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r))
    }
    return { queue, fetchImpl, respond }
  }

  // Scenario 1: Wide start -> store confirms exhausted -> shrink to 390px phone home ->
  // PWA mounts floating pill immediately with 0ms blackout across 8s timeout and zero list reserve.
  {
    const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://sync-r4.example.test' })
    globalThis.document = fx.doc
    globalThis.window = fx.win
    const home = fx.makeNode('div')
    home.setAttribute('data-mobile-nav', 'home')
    home.setAttribute('data-view', 'home')
    home.setAttribute('aria-hidden', 'false')
    fx.body.appendChild(home)

    const runtime = createHookRuntime()
    const { createRemoteStatusStore } = loadModules(runtime)
    const storeNet = makeStoreFetch()
    const store = createRemoteStatusStore(storeNet.fetchImpl, alwaysVisible, 60_000)
    let unsub = () => {}
    try {
      await fx.fireLoad()
      unsub = store.subscribe(() => {})
      await storeNet.respond(0, makeRemoteBody(exhaustedState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)

      fx.win.innerWidth = 390
      await fx.setDesktop(false)
      const pwaBanner = fx.doc.getElementById('dsh-zen-quota-banner')
      assert.ok(pwaBanner, '390px phone home synchronously mounts floating quota pill with 0ms blackout')
      assert.equal(pwaBanner.getAttribute('data-level'), 'exhausted')
      assert.equal(pwaBanner.getAttribute('data-tone'), 'danger')
      assert.equal(fx.rootStyleProps.get('--zr-home-quota-reserve'), undefined)

      await fx.runTimer((timer) => !timer.cleared && timer.ms === 8000)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted')
    } finally {
      unsub()
      runtime.cleanup()
    }
  }

  // Scenario 2: Narrow caches warning -> widen -> real store upgrades to exhausted ->
  // shrink back to 900px (PWA fetch times out) -> PWA NEVER downgrades to warning; out-of-order store cannot downgrade PWA.
  {
    const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://sync-r4.example.test' })
    globalThis.document = fx.doc
    globalThis.window = fx.win
    const runtime = createHookRuntime()
    const { createRemoteStatusStore } = loadModules(runtime)
    const storeNet = makeStoreFetch()
    const store = createRemoteStatusStore(storeNet.fetchImpl, alwaysVisible, 60_000)
    let unsub = () => {}
    try {
      await fx.fireLoad()
      await fx.respond(0, makeRemoteBody(warningState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'warning')

      await fx.setDesktop(true)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
      unsub = store.subscribe(() => {})
      await storeNet.respond(0, makeRemoteBody(exhaustedState))

      await fx.setDesktop(false)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted')

      await fx.runTimer((timer) => !timer.cleared && timer.ms === 8000)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted')

      void store.refresh()
      await storeNet.respond(0, makeRemoteBody(exhaustedState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted')

      void store.refresh()
      await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
      await fx.respond(1, makeRemoteBody(criticalState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'critical')
      await storeNet.respond(0, makeRemoteBody(warningState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'critical', 'older store response cannot downgrade newer PWA state')
    } finally {
      unsub()
      runtime.cleanup()
    }
  }

  // Scenario 3: Stale desktop pill never bounces back when PWA dismisses newer critical under QuotaExceededError or receives ok recovery.
  {
    const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://sync-r4.example.test' })
    fx.win.__DSH_PWA__.viaGateway = true
    const quotaError = new Error('quota exceeded')
    quotaError.name = 'QuotaExceededError'
    fx.win.localStorage.setItem = () => { throw quotaError }
    globalThis.document = fx.doc
    globalThis.window = fx.win
    globalThis.fetch = async () => new Response(JSON.stringify(makeRemoteBody(warningState)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const runtime = createHookRuntime()
    const { DesktopOnboardingPill } = loadModules(runtime)
    const pillProps = { t: (key) => en[key] ?? String(key), openPluginsPanel: () => {} }
    try {
      await fx.fireLoad()
      const widePill = await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps))
      assert.equal(widePill?.props['data-kind'], 'relay_quota')

      await fx.setDesktop(false)
      await fx.respond(0, makeRemoteBody(criticalState))
      const pwaCrit = fx.doc.getElementById('dsh-zen-quota-banner')
      assert.equal(pwaCrit?.getAttribute('data-level'), 'critical')
      const findDeepBtn = (el, act) => {
        for (const child of el?.children || []) {
          if (child.tagName === 'BUTTON' && child.getAttribute('data-act') === act) return child
          const hit = findDeepBtn(child, act)
          if (hit) return hit
        }
        return undefined
      }
      const dismissBtn = findDeepBtn(pwaCrit, 'snooze-7d')
      assert.ok(dismissBtn)
      dismissBtn.listeners.click[0]()
      assert.equal(fx.storageMap.size, 0, 'QuotaExceededError left no localStorage entry')
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)

      await fx.setDesktop(true)
      const afterWiden = await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps))
      assert.equal(afterWiden, null, 'desktop sidebar pill respects PWA in-memory dismissal without bouncing back')

      await fx.setDesktop(false)
      await fx.respond(0, makeRemoteBody(okState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
      await fx.setDesktop(true)
      assert.equal(await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps)), null, 'ok recovery stays cleared on desktop pill')
    } finally {
      runtime.cleanup()
    }
  }

  // Scenario 4 (MF-R4-01 & MF-R4-04): viaGateway DesktopOnboardingPill publishes shared quota for 390px/900px handoff,
  // and malformed/truncated peer/status JSON never clears previously confirmed shared quota.
  {
    const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://sync-r4.example.test' })
    fx.win.__DSH_PWA__.viaGateway = true
    globalThis.document = fx.doc
    globalThis.window = fx.win
    globalThis.fetch = async () => new Response(JSON.stringify(makeRemoteBody(exhaustedState)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const runtime = createHookRuntime()
    const { DesktopOnboardingPill } = loadModules(runtime)
    const pillProps = { t: (key) => en[key] ?? String(key), openPluginsPanel: () => {} }
    try {
      await fx.fireLoad()
      const widePill = await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps))
      assert.equal(widePill?.props['data-kind'], 'relay_quota')
      assert.equal(widePill?.props['data-tone'], 'danger')

      fx.win.innerWidth = 390
      await fx.setDesktop(false)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted', 'viaGateway pill seeds 390px PWA immediately')
      await fx.runTimer((timer) => !timer.cleared && timer.ms === 8000)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted', 'viaGateway seeded banner survives 8s timeout')
    } finally {
      runtime.cleanup()
    }

    const fxRound = createQuotaPwaFixture({ desktop: false, origin: 'https://sync-r4.example.test' })
    fxRound.win.__DSH_PWA__.viaGateway = true
    globalThis.document = fxRound.doc
    globalThis.window = fxRound.win
    globalThis.fetch = async () => new Response(JSON.stringify(makeRemoteBody(exhaustedState)), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    const runtimeRound = createHookRuntime()
    const { DesktopOnboardingPill: RoundPill } = loadModules(runtimeRound)
    try {
      await fxRound.fireLoad()
      await fxRound.respond(0, makeRemoteBody(warningState))
      assert.equal(fxRound.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'warning')

      await fxRound.setDesktop(true)
      const upgradedPill = await runtimeRound.settle(() => runtimeRound.render(RoundPill, pillProps))
      assert.equal(upgradedPill?.props['data-tone'], 'danger')

      await fxRound.setDesktop(false)
      assert.equal(fxRound.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted', 'viaGateway pill upgrade overrides stale narrow warning cache')
    } finally {
      runtimeRound.cleanup()
    }

    const fxTrunc = createQuotaPwaFixture({ desktop: true, origin: 'https://sync-r4.example.test' })
    fxTrunc.win.__DSH_PWA__.viaGateway = false
    globalThis.document = fxTrunc.doc
    globalThis.window = fxTrunc.win
    const runtimeTrunc = createHookRuntime()
    const { createRemoteStatusStore: makeStoreTrunc, DesktopOnboardingPill: PeerPill } = loadModules(runtimeTrunc)
    const truncStoreNet = makeStoreFetch()
    const truncStore = makeStoreTrunc(truncStoreNet.fetchImpl, alwaysVisible, 60_000)
    let peerStatusCalls = 0
    globalThis.fetch = async (url) => {
      const u = String(url)
      if (u.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          ingressMode: 'off',
          config: { values: { role: 'peer' } },
          gateway: { devices: [] },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (u.endsWith('/client/peer/status')) {
        peerStatusCalls += 1
        return new Response('{"configured":true,"relayQuotaState":', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ state: 'online', servers: [] }), { status: 200 })
    }
    let unsubTrunc = () => {}
    try {
      unsubTrunc = truncStore.subscribe(() => {})
      await truncStoreNet.respond(0, makeRemoteBody(exhaustedState))
      const renderedPill = await runtimeTrunc.settle(() => runtimeTrunc.render(PeerPill, pillProps))
      assert.ok(peerStatusCalls >= 1, 'peer pill actually fetched /client/peer/status')
      assert.equal(renderedPill?.props['data-kind'], 'relay_quota', 'truncated peer/status JSON must not wipe previously confirmed shared quota')
      assert.equal(renderedPill?.props['data-tone'], 'danger')
    } finally {
      unsubTrunc()
      runtimeTrunc.cleanup()
    }
  }

  // Scenario 5 (MF-R4-02): Foreground resume (visibilitychange & pageshow) replays shared quota snapshot before refresh.
  {
    const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://sync-r4.example.test' })
    globalThis.document = fx.doc
    globalThis.window = fx.win
    const runtime = createHookRuntime()
    const { createRemoteStatusStore } = loadModules(runtime)
    const storeNet = makeStoreFetch()
    const store = createRemoteStatusStore(storeNet.fetchImpl, alwaysVisible, 60_000)
    let unsub = () => {}
    try {
      await fx.fireLoad()
      await fx.respond(0, makeRemoteBody(warningState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'warning')

      await fx.fireVisibility('hidden')
      unsub = store.subscribe(() => {})
      await storeNet.respond(0, makeRemoteBody(exhaustedState))
      await fx.fireVisibility('visible')
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted', 'visibilitychange replays newer shared exhausted immediately')

      await fx.setDesktop(true)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
      await fx.fireVisibility('hidden')
      await fx.setDesktop(false)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null, 'hidden tab stays unmounted until foreground')
      fx.doc.visibilityState = 'visible'
      fx.doc.hidden = false
      await fx.fireWindow('pageshow')
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted', 'pageshow replays shared exhausted after hidden wide->narrow resize')

      await fx.fireVisibility('hidden')
      void store.refresh()
      await storeNet.respond(0, makeRemoteBody(okState))
      await fx.fireVisibility('visible')
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null, 'visibilitychange replays shared ok and unmounts stale banner immediately')
    } finally {
      unsub()
      runtime.cleanup()
    }
  }

  // Scenario 6 (MF-R4-03): 401/403 respects monotonic reqId ordering.
  {
    const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://sync-r4.example.test' })
    globalThis.document = fx.doc
    globalThis.window = fx.win
    const runtime = createHookRuntime()
    const { createRemoteStatusStore } = loadModules(runtime)
    const storeNet = makeStoreFetch()
    const store = createRemoteStatusStore(storeNet.fetchImpl, alwaysVisible, 60_000)
    let unsub = () => {}
    try {
      await fx.fireLoad()
      unsub = store.subscribe(() => {})
      await storeNet.respond(0, makeRemoteBody(exhaustedState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'), 'exhausted')

      await fx.respond(0, { error: 'forbidden' }, 403)
      assert.equal(
        fx.doc.getElementById('dsh-zen-quota-banner')?.getAttribute('data-level'),
        'exhausted',
        'stale 403 from older PWA request cannot clear newer store-confirmed exhausted banner',
      )

      await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
      await fx.respond(0, makeRemoteBody(okState))
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)

      await fx.runTimer((timer) => !timer.cleared && timer.ms === 30000)
      await fx.respond(0, { error: 'forbidden' }, 403)
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
    } finally {
      unsub()
      runtime.cleanup()
    }
  }
})

test('MF-13: QuotaExceededError daily dismissal stays synchronized across desktop DesktopOnboardingPill and mobile pwa/inject.js in both directions', async (t) => {
  const savedDoc = globalThis.document
  const savedWin = globalThis.window
  const savedFetch = globalThis.fetch
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else globalThis.document = savedDoc
    if (savedWin === undefined) delete globalThis.window
    else globalThis.window = savedWin
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  const warningPayload = {
    level: 'warning',
    pct: 85,
    usedBytes: 8500,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
    actionUrl: 'https://sync.example.test/topup',
    actionKind: 'topup',
  }
  const pillProps = { t: (key) => en[key] ?? String(key), openPluginsPanel: () => {} }

  // Direction A: Desktop sidebar pill dismisses under QuotaExceededError -> shrink to mobile PWA -> stays dismissed.
  {
    const fx = createQuotaPwaFixture({ desktop: true, origin: 'https://sync.example.test' })
    fx.win.__DSH_PWA__.viaGateway = true
    const quotaError = new Error('quota exceeded')
    quotaError.name = 'QuotaExceededError'
    fx.win.localStorage.setItem = () => { throw quotaError }
    globalThis.document = fx.doc
    globalThis.window = fx.win
    globalThis.fetch = async () => new Response(JSON.stringify({
      state: 'online',
      versionMismatch: false,
      serverName: 'Box',
      closed: {},
      bridgedPlugins: [],
      peerMode: true,
      relayQuotaState: warningPayload,
      relayQuotaActionOrigins: ['https://sync.example.test'],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const runtime = createHookRuntime()
    const { DesktopOnboardingPill } = loadSrcTsModule('client/DesktopOnboardingPill.tsx', {
      react: {
        ...runtime.react,
        useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
      },
      'react/jsx-runtime': makeJsxRuntime(),
    })
    try {
      await fx.fireLoad()
      const wideTree = await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps))
      assert.ok(wideTree && wideTree.props['data-kind'] === 'relay_quota')
      const pillBtn = findOne(wideTree, (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-onboarding-pill'))
      pillBtn.props.onClick()
      const openTree = await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps))
      const dismissBtn = findOne(openTree, (n) => n.type === 'button' && n.props?.['data-act'] === 'quota-dismiss')
      assert.ok(dismissBtn)
      dismissBtn.props.onClick()
      assert.equal(fx.storageMap.size, 0, 'QuotaExceededError prevented localStorage persistence')
      assert.equal(await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps)), null)

      await fx.setDesktop(false)
      assert.equal(fx.pendingFetches.length, 1)
      await fx.respond(0, { relayQuotaState: warningPayload, relayQuotaActionOrigins: ['https://sync.example.test'] })
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null, 'mobile PWA respects desktop sidebar in-memory dismissal')
    } finally {
      runtime.cleanup()
    }
  }

  // Direction B: Mobile PWA dismisses under QuotaExceededError -> widen to desktop sidebar pill -> stays dismissed.
  {
    const fx = createQuotaPwaFixture({ desktop: false, origin: 'https://sync-b.example.test' })
    fx.win.__DSH_PWA__.viaGateway = true
    const quotaError = new Error('quota exceeded')
    quotaError.name = 'QuotaExceededError'
    fx.win.localStorage.setItem = () => { throw quotaError }
    globalThis.document = fx.doc
    globalThis.window = fx.win
    globalThis.fetch = async () => new Response(JSON.stringify({
      state: 'online',
      versionMismatch: false,
      serverName: 'Box',
      closed: {},
      bridgedPlugins: [],
      peerMode: true,
      relayQuotaState: { ...warningPayload, actionUrl: 'https://sync-b.example.test/topup' },
      relayQuotaActionOrigins: ['https://sync-b.example.test'],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const runtime = createHookRuntime()
    const { DesktopOnboardingPill } = loadSrcTsModule('client/DesktopOnboardingPill.tsx', {
      react: {
        ...runtime.react,
        useLayoutEffect: (fn, deps) => runtime.react.useEffect(fn, deps),
      },
      'react/jsx-runtime': makeJsxRuntime(),
    })
    try {
      await fx.fireLoad()
      await fx.respond(0, {
        relayQuotaState: { ...warningPayload, actionUrl: 'https://sync-b.example.test/topup' },
        relayQuotaActionOrigins: ['https://sync-b.example.test'],
      })
      const pwaBanner = fx.doc.getElementById('dsh-zen-quota-banner')
      assert.ok(pwaBanner)

      const findDeepBtn = (el, act) => {
        for (const child of el?.children || []) {
          if (child.tagName === 'BUTTON' && child.getAttribute('data-act') === act) return child
          const hit = findDeepBtn(child, act)
          if (hit) return hit
        }
        return undefined
      }
      const dismissBtn = findDeepBtn(pwaBanner, 'snooze-7d')
      assert.ok(dismissBtn)
      dismissBtn.listeners.click[0]()
      assert.equal(fx.storageMap.size, 0, 'QuotaExceededError prevented localStorage persistence')
      assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)

      await fx.setDesktop(true)
      assert.equal(await runtime.settle(() => runtime.render(DesktopOnboardingPill, pillProps)), null, 'widening to desktop keeps PWA in-memory dismissal')
    } finally {
      runtime.cleanup()
    }
  }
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

    const hiddenHardCompat = runtime.render(RemoteComposerBanner, {
      sessionId: 'zr~eeee5555~s5',
      status: store,
      t: translate,
      setComposerBlock,
    })
    assert.equal(hiddenHardCompat, null, 'remote_dsh_unsupported stays out of conversation composer')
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

test('pwa/inject.js floating quota capsule switches copy and signature on base -> pack transition (zh and en)', async () => {
  const fxZh = createQuotaPwaFixture({ desktop: false, origin: 'https://pack.example', lang: 'zh' })
  await fxZh.fireLoad()
  // Base warning at 82%
  await fxZh.respond(0, {
    relayQuotaState: {
      level: 'warning',
      pct: 82,
      usedBytes: 8200,
      baseQuotaBytes: 10000,
      packRemainingBytes: 0,
      softThrottled: false,
      hardStopped: false,
    },
    relayQuotaActionOrigins: ['https://pack.example'],
  })
  let el = fxZh.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(el)
  assert.equal(el.getAttribute('data-tone'), 'caution')
  assert.equal(el.getAttribute('data-level'), 'warning')
  assert.equal(el.getAttribute('data-pool'), 'base')
  assert.match(el.textContent, /本月中转流量已用 82%/)

  // Live transition to pack warning at the exact same level (warning) and pct (82)
  await fxZh.runTimer((timer) => timer.ms === 30_000)
  await fxZh.respond(0, {
    relayQuotaState: {
      level: 'warning',
      pct: 82,
      usedBytes: 10000,
      baseQuotaBytes: 10000,
      packRemainingBytes: 1800,
      packTotalBytes: 10000,
      softThrottled: false,
      hardStopped: false,
    },
    relayQuotaActionOrigins: ['https://pack.example'],
  })
  el = fxZh.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(el)
  assert.equal(el.getAttribute('data-tone'), 'caution')
  assert.equal(el.getAttribute('data-level'), 'warning')
  assert.equal(el.getAttribute('data-pool'), 'pack')
  assert.match(el.textContent, /高速流量包已用 82%/)

  // Escalate to pack critical without packTotalBytes (older gateway backward-compat)
  await fxZh.runTimer((timer) => timer.ms === 30_000)
  await fxZh.respond(0, {
    relayQuotaState: {
      level: 'critical',
      pct: 95,
      usedBytes: 12000,
      baseQuotaBytes: 10000,
      packRemainingBytes: 500,
      softThrottled: false,
      hardStopped: false,
    },
    relayQuotaActionOrigins: ['https://pack.example'],
  })
  el = fxZh.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(el)
  assert.equal(el.getAttribute('data-level'), 'critical')
  assert.equal(el.getAttribute('data-pool'), 'pack')
  assert.match(el.textContent, /高速流量包即将用尽（95%）/)

  // English pack warning + critical + invalid packTotalBytes still accepted cleanly
  const fxEn = createQuotaPwaFixture({ desktop: false, origin: 'https://pack-en.example', lang: 'en' })
  await fxEn.fireLoad()
  await fxEn.respond(0, {
    relayQuotaState: {
      level: 'warning',
      pct: 84,
      usedBytes: 10000,
      baseQuotaBytes: 10000,
      packRemainingBytes: 1600,
      packTotalBytes: -5,
      softThrottled: false,
      hardStopped: false,
    },
    relayQuotaActionOrigins: ['https://pack-en.example'],
  })
  let enEl = fxEn.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(enEl)
  assert.equal(enEl.getAttribute('data-pool'), 'pack')
  assert.match(enEl.textContent, /Traffic pack 84% used/)

  await fxEn.runTimer((timer) => timer.ms === 30_000)
  await fxEn.respond(0, {
    relayQuotaState: {
      level: 'critical',
      pct: 96,
      usedBytes: 10000,
      baseQuotaBytes: 10000,
      packRemainingBytes: 400,
      packTotalBytes: 10000,
      softThrottled: false,
      hardStopped: false,
    },
    relayQuotaActionOrigins: ['https://pack-en.example'],
  })
  enEl = fxEn.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(enEl)
  assert.equal(enEl.getAttribute('data-pool'), 'pack')
  assert.match(enEl.textContent, /Traffic pack almost used up \(96%\)/)
})

test('pwa/inject.js quota observer filters 500 unrelated streaming childList mutations with zero queries, style writes, or root offset writes', async () => {
  const fx = createQuotaPwaFixture({
    desktop: false,
    origin: 'https://d.example',
    withQuerySelectorAll: true,
    withRaf: true,
  })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  await fx.notifyObservers()
  await fx.flushRaf()

  let qsaCalls = 0
  let qsCalls = 0
  let topWrites = 0
  let rootOffsetWrites = 0
  let bannerRectReads = 0
  const origQsa = fx.doc.querySelectorAll
  const origQs = fx.doc.querySelector
  const origSetProp = fx.doc.documentElement.style.setProperty
  const origBannerRect = banner.getBoundingClientRect.bind(banner)
  let currentTop = banner.style.top
  fx.doc.querySelectorAll = (selector) => {
    qsaCalls += 1
    return origQsa(selector)
  }
  fx.doc.querySelector = (selector) => {
    qsCalls += 1
    return origQs(selector)
  }
  fx.doc.documentElement.style.setProperty = (name, value) => {
    if (name === '--zr-quota-banner-offset') rootOffsetWrites += 1
    return origSetProp(name, value)
  }
  Object.defineProperty(banner.style, 'top', {
    configurable: true,
    enumerable: true,
    get: () => currentTop,
    set: (value) => {
      topWrites += 1
      currentTop = value
    },
  })
  banner.getBoundingClientRect = () => {
    bannerRectReads += 1
    return origBannerRect()
  }

  const chatFeed = fx.makeNode('div')
  chatFeed.className = 'chat-messages'
  fx.root.appendChild(chatFeed)
  fx.resetElementQsCalls()
  for (let i = 0; i < 500; i += 1) {
    const token = i % 2 === 0 ? { nodeType: 3, textContent: `chunk-${i}` } : fx.makeNode('span')
    if (token.nodeType === 1) {
      token.textContent = `chunk-${i}`
      chatFeed.appendChild(token)
    }
    await fx.notifyObservers([
      { type: 'childList', target: chatFeed, addedNodes: [token], removedNodes: [] },
    ])
  }
  await fx.notifyObservers([
    { type: 'attributes', target: chatFeed, attributeName: 'data-state' },
  ])

  assert.equal(fx.rafQueue.length, 0, 'unrelated streaming mutations never schedule a layout frame')
  assert.equal(qsaCalls, 0, 'unrelated streaming mutations trigger zero document querySelectorAll scans')
  assert.equal(qsCalls, 0, 'unrelated streaming mutations trigger zero document querySelector scans')
  assert.equal(fx.getElementQsCalls(), 0, 'unrelated streaming and attribute mutations trigger zero element-level subtree querySelector scans')
  assert.equal(topWrites, 0, 'unrelated streaming mutations trigger zero style.top writes')
  assert.equal(rootOffsetWrites, 0, 'unrelated streaming mutations trigger zero root offset writes')
  assert.equal(bannerRectReads, 0, 'unrelated streaming mutations trigger zero getBoundingClientRect reads')
})

test('pwa/inject.js quota observer coalesces same-frame mutations via rAF, uses one 6-selector querySelectorAll, measures each avoid element once, and cancels pending rAF on unmount', async () => {
  const fx = createQuotaPwaFixture({
    desktop: false,
    origin: 'https://d.example',
    withQuerySelectorAll: true,
    withRaf: true,
  })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  await fx.notifyObservers()
  await fx.flushRaf()

  const qsaSelectors = []
  const origQsa = fx.doc.querySelectorAll
  fx.doc.querySelectorAll = (selector) => {
    qsaSelectors.push(selector)
    return origQsa(selector)
  }

  const compatWrap = fx.makeNode('div')
  compatWrap.setAttribute('data-mobile-nav', 'tablet-compat-wrap')
  const compatCard = fx.makeNode('div')
  compatCard.setAttribute('data-mobile-nav', 'compat-card')
  compatCard._rect = { top: 56, bottom: 180, height: 124, width: 340, left: 0, right: 340 }
  let compatCardRectCalls = 0
  const origCompatCardRect = compatCard.getBoundingClientRect.bind(compatCard)
  compatCard.getBoundingClientRect = () => {
    compatCardRectCalls += 1
    return origCompatCardRect()
  }
  compatWrap.appendChild(compatCard)
  fx.body.appendChild(compatWrap)

  const connBanner = fx.makeNode('div')
  connBanner.setAttribute('data-mobile-nav', 'conn-banner')
  connBanner._rect = { top: 12, bottom: 48, height: 36, width: 220, left: 85, right: 305 }
  let connBannerRectCalls = 0
  const origConnBannerRect = connBanner.getBoundingClientRect.bind(connBanner)
  connBanner.getBoundingClientRect = () => {
    connBannerRectCalls += 1
    return origConnBannerRect()
  }
  fx.body.appendChild(connBanner)

  // Multiple relevant mutations + resize notifications in the same frame coalesce to one rAF
  await fx.notifyObservers([
    { type: 'childList', target: fx.body, addedNodes: [compatWrap], removedNodes: [] },
  ])
  await fx.notifyObservers([
    { type: 'childList', target: fx.body, addedNodes: [connBanner], removedNodes: [] },
  ])
  await fx.notifyResizeObservers()
  await fx.notifyResizeObservers()

  assert.equal(fx.getPendingRafs().length, 1, 'same-frame relevant mutations and resize callbacks coalesce into one rAF')
  assert.equal(qsaSelectors.length, 0, 'layout sync waits until the animation frame fires')

  await fx.flushRaf()

  assert.equal(qsaSelectors.length, 1, 'single combined querySelectorAll call per layout sync')
  assert.equal(qsaSelectors[0].split(',').length, 6, 'combined avoid selector contains exactly 6 deduplicated base selectors')
  assert.equal(qsaSelectors[0].includes('tablet-compat-wrap"] ['), false, 'redundant descendant selectors are removed')
  assert.equal(connBannerRectCalls, 1, 'each visible avoid element is measured once via getBoundingClientRect')
  assert.equal(compatCardRectCalls, 1, 'compat card is measured once via getBoundingClientRect')
  assert.match(banner.style.top, /\+ 188px\)$/)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '180px')

  // Unmounting before a scheduled rAF fires cancels the pending frame and preserves 0px root offset
  compatCard._rect = { top: 56, bottom: 220, height: 164, width: 340, left: 0, right: 340 }
  await fx.notifyResizeObservers()
  assert.equal(fx.getPendingRafs().length, 1, 'resize schedules a pending rAF')
  const scheduledId = fx.getPendingRafs()[0].id
  await fx.setDesktop(true)
  assert.equal(fx.doc.getElementById('dsh-zen-quota-banner'), null)
  assert.ok(fx.cancelledRafIds.includes(scheduledId), 'hideQuotaBanner cancels pending rAF handle')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '0px')

  await fx.flushRaf()
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '0px', 'cancelled rAF never overwrites root offset after unmount')
})

test('pwa/inject.js syncQuotaBannerLayout reads getBoundingClientRect before writing style.top, deduplicates unchanged writes, and reacts to attribute-only container visibility toggles', async () => {
  const fx = createQuotaPwaFixture({
    desktop: false,
    origin: 'https://d.example',
    withQuerySelectorAll: true,
    withRaf: true,
  })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }
  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }
  await fx.notifyObservers()
  await fx.flushRaf()

  const events = []
  let currentTop = banner.style.top
  const origBannerRect = banner.getBoundingClientRect.bind(banner)
  const origSetAttr = banner.setAttribute.bind(banner)
  const origRemoveAttr = banner.removeAttribute.bind(banner)
  const origSetProp = fx.doc.documentElement.style.setProperty
  banner.getBoundingClientRect = () => {
    events.push('read:banner-rect')
    return origBannerRect()
  }
  Object.defineProperty(banner.style, 'top', {
    configurable: true,
    enumerable: true,
    get: () => currentTop,
    set: (value) => {
      events.push('write:style-top')
      currentTop = value
    },
  })
  banner.setAttribute = (name, value) => {
    if (name === 'data-avoid-conn' || name === 'data-avoid-update') events.push(`write:${name}`)
    return origSetAttr(name, value)
  }
  banner.removeAttribute = (name) => {
    if (name === 'data-avoid-conn' || name === 'data-avoid-update') events.push(`write:${name}`)
    return origRemoveAttr(name)
  }
  fx.doc.documentElement.style.setProperty = (name, value) => {
    if (name === '--zr-quota-banner-offset') events.push('write:root-offset')
    return origSetProp(name, value)
  }

  // Trigger a real layout change and verify read-before-write ordering
  const sessionConn = fx.makeNode('div')
  sessionConn.setAttribute('data-mobile-nav', 'session-conn-banner')
  sessionConn.setAttribute('aria-hidden', 'false')
  fx.body.appendChild(sessionConn)
  await fx.notifyObservers([
    { type: 'childList', target: fx.body, addedNodes: [sessionConn], removedNodes: [] },
  ])
  await fx.flushRaf()

  const readIdx = events.indexOf('read:banner-rect')
  const topWriteIdx = events.indexOf('write:style-top')
  const attrWriteIdx = events.indexOf('write:data-avoid-conn')
  const rootWriteIdx = events.indexOf('write:root-offset')
  assert.ok(readIdx >= 0, 'banner getBoundingClientRect is read')
  assert.ok(topWriteIdx > readIdx, 'getBoundingClientRect is read strictly before style.top is written')
  assert.ok(attrWriteIdx > readIdx, 'getBoundingClientRect is read strictly before data-avoid-conn is written')
  assert.ok(rootWriteIdx > readIdx, 'getBoundingClientRect is read strictly before --zr-quota-banner-offset is written')
  assert.match(banner.style.top, /\+ 130px\)$/)
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '122px')

  // Repeated sync with unchanged geometry executes layout reads and skips redundant style/attribute/root writes
  events.length = 0
  let dedupQsaCalls = 0
  const origDedupQsa = fx.doc.querySelectorAll
  fx.doc.querySelectorAll = (selector) => {
    dedupQsaCalls += 1
    return origDedupQsa(selector)
  }
  await fx.notifyObservers([
    { type: 'attributes', target: sessionConn, attributeName: 'data-state' },
  ])
  assert.equal(fx.getPendingRafs().length, 1, 'relevant data-state mutation schedules a layout frame')
  await fx.flushRaf()
  fx.doc.querySelectorAll = origDedupQsa
  assert.equal(dedupQsaCalls, 1, 'deduplication test proves syncQuotaBannerLayout actually queried avoid elements')
  assert.ok(events.includes('read:banner-rect'), 'deduplication test proves syncQuotaBannerLayout actually read banner geometry')
  assert.deepEqual(
    events.filter((ev) => ev.startsWith('write:')),
    [],
    'unchanged layout values skip redundant style.top, data-avoid-*, and --zr-quota-banner-offset writes',
  )

  // Attribute-only visibility toggles on home and external ancestor containers restore baseline position
  sessionConn.remove()
  const home = fx.makeNode('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'false')
  const homeConn = fx.makeNode('div')
  homeConn.setAttribute('data-mobile-nav', 'conn-banner')
  homeConn._rect = { top: 12, bottom: 52, height: 40, width: 220, left: 85, right: 305 }
  home.appendChild(homeConn)
  fx.body.appendChild(home)
  await fx.notifyObservers([
    { type: 'childList', target: fx.body, addedNodes: [home], removedNodes: [sessionConn] },
  ])
  await fx.flushRaf()
  assert.match(banner.style.top, /\+ 60px\)$/)

  home.setAttribute('aria-hidden', 'true')
  await fx.notifyObservers([
    { type: 'attributes', target: home, attributeName: 'aria-hidden' },
  ])
  await fx.flushRaf()
  assert.match(banner.style.top, /\+ 12px\)$/, 'attribute-only aria-hidden toggle on home restores base +12px top')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px')

  const extWrap = fx.makeNode('div')
  const pill = fx.makeNode('button')
  pill.setAttribute('data-mobile-nav', 'compat-pill')
  pill._rect = { top: 56, bottom: 96, height: 40, width: 220, left: 85, right: 305 }
  extWrap.appendChild(pill)
  fx.body.appendChild(extWrap)
  await fx.notifyObservers([
    { type: 'childList', target: fx.body, addedNodes: [extWrap], removedNodes: [] },
  ])
  await fx.flushRaf()
  assert.match(banner.style.top, /\+ 104px\)$/)

  extWrap.setAttribute('hidden', '')
  await fx.notifyObservers([
    { type: 'attributes', target: extWrap, attributeName: 'hidden' },
  ])
  await fx.flushRaf()
  assert.match(banner.style.top, /\+ 12px\)$/, 'attribute-only hidden toggle on external ancestor restores base +12px top')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '4px')
})

test('pwa/inject.js updates quota banner in the same frame when compat-card subtree mutates (render-phase order and without ResizeObserver)', async () => {
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }

  for (const withoutResizeObserver of [false, true]) {
    const fx = createQuotaPwaFixture({
      desktop: false,
      origin: 'https://d.example',
      withQuerySelectorAll: true,
      withRaf: true,
      withoutResizeObserver,
    })
    await fx.fireLoad()
    await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
    const banner = fx.doc.getElementById('dsh-zen-quota-banner')
    assert.ok(banner)
    banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }

    const compatWrap = fx.makeNode('div')
    compatWrap.setAttribute('data-mobile-nav', 'compat-soft-wrap')
    const compatCard = fx.makeNode('div')
    compatCard.setAttribute('data-mobile-nav', 'compat-card')
    compatCard._rect = { top: 56, bottom: 180, height: 124, width: 340, left: 0, right: 340 }
    const compatList = fx.makeNode('div')
    compatList.setAttribute('data-mobile-nav', 'compat-list')
    const item1 = fx.makeNode('div')
    item1.setAttribute('data-mobile-nav', 'compat-item')
    compatList.appendChild(item1)
    compatCard.appendChild(compatList)
    compatWrap.appendChild(compatCard)
    fx.root.appendChild(compatWrap)

    await fx.notifyObservers([
      { type: 'childList', target: fx.root, addedNodes: [compatWrap], removedNodes: [] },
    ])
    await fx.flushRaf()
    assert.match(banner.style.top, /\+ 188px\)$/)
    assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '180px')

    // Real render-phase order: DOM mutation -> MutationObserver microtask -> rAF (before ResizeObserver)
    const item2 = fx.makeNode('div')
    item2.setAttribute('data-mobile-nav', 'compat-item')
    compatList.appendChild(item2)
    compatCard._rect = { top: 56, bottom: 220, height: 164, width: 340, left: 0, right: 340 }

    await fx.notifyObservers([
      { type: 'childList', target: compatList, addedNodes: [item2], removedNodes: [] },
    ])
    assert.equal(
      fx.getPendingRafs().length,
      1,
      `compat-list childList schedules rAF in microtask (withoutResizeObserver=${withoutResizeObserver})`,
    )

    // Flush rAF BEFORE any ResizeObserver delivery
    await fx.flushRaf()
    assert.match(
      banner.style.top,
      /\+ 228px\)$/,
      `quota banner repositions in the same frame before ResizeObserver (withoutResizeObserver=${withoutResizeObserver})`,
    )
    assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '220px')

    if (!withoutResizeObserver) {
      // ResizeObserver fires after rAF; its follow-up frame sees unchanged geometry and performs zero writes
      let topWrites = 0
      let currentTop = banner.style.top
      Object.defineProperty(banner.style, 'top', {
        configurable: true,
        enumerable: true,
        get: () => currentTop,
        set: (value) => {
          topWrites += 1
          currentTop = value
        },
      })
      await fx.notifyResizeObservers()
      assert.equal(fx.getPendingRafs().length, 1)
      await fx.flushRaf()
      assert.equal(topWrites, 0, 'post-rAF ResizeObserver frame skips redundant style.top writes')
    }

    // Removing compat-item shrinks card back in the same frame without relying on ResizeObserver
    item2.remove()
    compatCard._rect = { top: 56, bottom: 180, height: 124, width: 340, left: 0, right: 340 }
    await fx.notifyObservers([
      { type: 'childList', target: compatList, addedNodes: [], removedNodes: [item2] },
    ])
    assert.equal(fx.getPendingRafs().length, 1)
    await fx.flushRaf()
    assert.match(banner.style.top, /\+ 188px\)$/)
    assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '180px')

    // Unrelated chat feed mutations remain completely filtered in the same fixture
    const chatFeed = fx.makeNode('div')
    fx.root.appendChild(chatFeed)
    let docQsa = 0
    let docQs = 0
    const origQsa = fx.doc.querySelectorAll
    const origQs = fx.doc.querySelector
    fx.doc.querySelectorAll = (sel) => { docQsa += 1; return origQsa(sel) }
    fx.doc.querySelector = (sel) => { docQs += 1; return origQs(sel) }
    fx.resetElementQsCalls()
    const chunk = fx.makeNode('span')
    chunk.textContent = 'stream-token'
    chatFeed.appendChild(chunk)
    await fx.notifyObservers([
      { type: 'childList', target: chatFeed, addedNodes: [chunk], removedNodes: [] },
    ])
    assert.equal(fx.rafQueue.length, 0)
    assert.equal(docQsa, 0)
    assert.equal(docQs, 0)
    assert.equal(fx.getElementQsCalls(), 0)
    fx.doc.querySelectorAll = origQsa
    fx.doc.querySelector = origQs
  }
})

test('pwa/inject.js pending shell watcher does not bypass quota filtering during streaming (update banner visible and after dismiss) while preserving auto-reload', async () => {
  const fx = createQuotaPwaFixture({
    desktop: false,
    origin: 'https://d.example',
    withQuerySelectorAll: true,
    withRaf: true,
    withServiceWorker: true,
  })
  const warningState = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: false,
  }

  // Mount real UI in active session (home hidden) so pending update shows banner instead of reloading
  const home = fx.makeNode('div')
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'true')
  const homeRow = fx.makeNode('div')
  homeRow.setAttribute('data-mobile-nav', 'home-row')
  home.appendChild(homeRow)
  const chatFeed = fx.makeNode('div')
  chatFeed.className = 'chat-messages'
  fx.root.appendChild(home)
  fx.root.appendChild(chatFeed)

  await fx.fireLoad()
  await fx.respond(0, { relayQuotaState: warningState, relayQuotaActionOrigins: ['https://d.example'] })
  await fx.fireReadyStateChange()
  const banner = fx.doc.getElementById('dsh-zen-quota-banner')
  assert.ok(banner)
  banner._rect = { top: 12, bottom: 78, height: 66, width: 300, left: 45, right: 345 }

  // Trigger pending shell update -> mounts #dsh-zen-update-banner and starts #root pending shell observer
  await fx.emitSw('dsh-pwa-shell-updated', { etag: 'W/"v-next"' })
  const updateBanner = fx.doc.getElementById('dsh-zen-update-banner')
  assert.ok(updateBanner, 'pending shell update mounts #dsh-zen-update-banner in active session')
  updateBanner._rect = { top: 12, bottom: 52, height: 40, width: 280, left: 55, right: 335 }
  await fx.notifyObservers()
  await fx.flushRaf()
  assert.equal(banner.getAttribute('data-avoid-update'), '1')
  assert.match(banner.style.top, /\+ 60px\)$/)

  let qsaCalls = 0
  let qsCalls = 0
  let topWrites = 0
  let rootOffsetWrites = 0
  let bannerRectReads = 0
  const origQsa = fx.doc.querySelectorAll
  const origQs = fx.doc.querySelector
  const origSetProp = fx.doc.documentElement.style.setProperty
  const origBannerRect = banner.getBoundingClientRect.bind(banner)
  let currentTop = banner.style.top
  fx.doc.querySelectorAll = (selector) => { qsaCalls += 1; return origQsa(selector) }
  fx.doc.querySelector = (selector) => { qsCalls += 1; return origQs(selector) }
  fx.doc.documentElement.style.setProperty = (name, value) => {
    if (name === '--zr-quota-banner-offset') rootOffsetWrites += 1
    return origSetProp(name, value)
  }
  Object.defineProperty(banner.style, 'top', {
    configurable: true,
    enumerable: true,
    get: () => currentTop,
    set: (value) => { topWrites += 1; currentTop = value },
  })
  banner.getBoundingClientRect = () => {
    bannerRectReads += 1
    return origBannerRect()
  }

  const runStreamingBurst = async (phase) => {
    qsaCalls = 0
    qsCalls = 0
    topWrites = 0
    rootOffsetWrites = 0
    bannerRectReads = 0
    fx.resetElementQsCalls()
    for (let i = 0; i < 500; i += 1) {
      const token = i % 2 === 0 ? { nodeType: 3, textContent: `${phase}-${i}` } : fx.makeNode('span')
      if (token.nodeType === 1) {
        token.textContent = `${phase}-${i}`
        chatFeed.appendChild(token)
      }
      await fx.notifyObservers([
        { type: 'childList', target: chatFeed, addedNodes: [token], removedNodes: [] },
      ])
    }
    await fx.notifyObservers([
      { type: 'attributes', target: chatFeed, attributeName: 'data-state' },
    ])
    assert.equal(fx.rafQueue.length, 0, `${phase}: zero scheduled rAFs`)
    assert.equal(qsaCalls, 0, `${phase}: zero document querySelectorAll calls`)
    assert.equal(qsCalls, 0, `${phase}: zero document querySelector calls`)
    assert.equal(fx.getElementQsCalls(), 0, `${phase}: zero element-level subtree querySelector calls`)
    assert.equal(topWrites, 0, `${phase}: zero style.top writes`)
    assert.equal(rootOffsetWrites, 0, `${phase}: zero root offset writes`)
    assert.equal(bannerRectReads, 0, `${phase}: zero getBoundingClientRect reads`)
  }

  // Phase 1: while update banner is visible
  await runStreamingBurst('update-banner-visible')

  // Relevant session-conn-banner change still updates updateBanner and schedules quota layout
  qsaCalls = 0
  qsCalls = 0
  topWrites = 0
  rootOffsetWrites = 0
  bannerRectReads = 0
  fx.resetElementQsCalls()
  const sessionConn = fx.makeNode('div')
  sessionConn.setAttribute('data-mobile-nav', 'session-conn-banner')
  fx.root.appendChild(sessionConn)
  await fx.notifyObservers([
    { type: 'childList', target: fx.root, addedNodes: [sessionConn], removedNodes: [] },
  ])
  assert.equal(updateBanner.getAttribute('data-avoid-conn'), '1', 'update banner still avoids session-conn-banner')
  assert.equal(
    fx.getPendingRafs().length,
    1,
    'quota banner keeps one uncancelled rAF for session-conn-banner without synchronous bypass',
  )
  assert.equal(qsaCalls, 0, 'pre-rAF: zero full-document avoid querySelectorAll calls')
  assert.equal(bannerRectReads, 0, 'pre-rAF: zero quota banner geometry reads')
  assert.equal(topWrites, 0, 'pre-rAF: zero quota banner style.top writes')
  assert.equal(rootOffsetWrites, 0, 'pre-rAF: zero root offset writes')
  await fx.flushRaf()
  assert.equal(qsaCalls, 1, 'post-rAF: single full-document avoid querySelectorAll call')
  assert.equal(bannerRectReads, 1, 'post-rAF: quota banner geometry read executed in rAF')
  assert.equal(banner.getAttribute('data-avoid-conn'), '1', 'post-rAF: quota banner avoids session-conn-banner')
  assert.match(banner.style.top, /\+ 178px\)$/, 'post-rAF: quota banner top shifts to 178px with session-conn-banner + update banner')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '170px', 'post-rAF: root offset shifts to 170px')

  qsaCalls = 0
  qsCalls = 0
  topWrites = 0
  rootOffsetWrites = 0
  bannerRectReads = 0
  fx.resetElementQsCalls()
  sessionConn.remove()
  await fx.notifyObservers([
    { type: 'childList', target: fx.root, addedNodes: [], removedNodes: [sessionConn] },
  ])
  assert.equal(updateBanner.getAttribute('data-avoid-conn'), null)
  assert.equal(
    fx.getPendingRafs().length,
    1,
    'quota banner keeps one uncancelled rAF when session-conn-banner is removed',
  )
  assert.equal(qsaCalls, 0, 'pre-rAF removal: zero full-document avoid querySelectorAll calls')
  assert.equal(bannerRectReads, 0, 'pre-rAF removal: zero quota banner geometry reads')
  assert.equal(topWrites, 0, 'pre-rAF removal: zero quota banner style.top writes')
  assert.equal(rootOffsetWrites, 0, 'pre-rAF removal: zero root offset writes')
  await fx.flushRaf()
  assert.equal(qsaCalls, 1, 'post-rAF removal: single full-document avoid querySelectorAll call')
  assert.equal(bannerRectReads, 1, 'post-rAF removal: quota banner geometry read executed in rAF')
  assert.equal(banner.getAttribute('data-avoid-conn'), null, 'post-rAF removal: quota banner clears data-avoid-conn')
  assert.match(banner.style.top, /\+ 60px\)$/, 'post-rAF removal: quota banner top restores to 60px')
  assert.equal(fx.rootStyleProps.get('--zr-quota-banner-offset'), '52px', 'post-rAF removal: root offset restores to 52px')

  // Phase 2: click "Later" ("稍后") -> banner hides, pending shell observer stays alive, streaming still 0 queries
  const dismissBtn = updateBanner.children.find((child) => child.getAttribute('data-act') === 'dismiss')
  assert.ok(dismissBtn)
  dismissBtn.listeners.click[0]()
  assert.equal(fx.doc.getElementById('dsh-zen-update-banner'), null, 'dismiss removes update banner immediately')
  assert.equal(banner.getAttribute('data-avoid-update'), null, 'dismiss updates quota banner immediately')
  assert.equal(fx.observers.some((obs) => !obs.disconnected && obs.targets.includes(fx.root)), true, 'pending shell observer stays active after dismiss')

  await runStreamingBurst('update-banner-dismissed')

  // Returning to idle Home after dismiss still triggers auto-reload
  home.setAttribute('aria-hidden', 'false')
  await fx.notifyObservers([
    { type: 'attributes', target: home, attributeName: 'aria-hidden' },
  ])
  assert.deepEqual(fx.navigations, ['/?__dsh_pwa_retry=1'], 'pending shell watcher still auto-reloads on idle Home')
})
