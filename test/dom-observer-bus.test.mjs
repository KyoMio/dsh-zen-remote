import assert from 'node:assert/strict'
import test from 'node:test'
import {
  loadClientModule,
  makeJsxRuntime,
} from './helpers/client-bundle-harness.mjs'

function saveGlobals(t, names) {
  const saved = new Map()
  for (const name of names) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  }
  t.after(() => {
    for (const [name, desc] of saved) {
      if (desc === undefined) delete globalThis[name]
      else Object.defineProperty(globalThis, name, desc)
    }
  })
}

function makeRafHarness() {
  let nextId = 1
  const queue = new Map()
  const cancelled = []
  return {
    queue,
    cancelled,
    requestAnimationFrame(cb) {
      const id = nextId++
      queue.set(id, cb)
      return id
    },
    cancelAnimationFrame(id) {
      cancelled.push(id)
      queue.delete(id)
    },
    flush() {
      const entries = [...queue.entries()]
      queue.clear()
      for (const [, cb] of entries) cb(0)
    },
  }
}

function makeFakeObserverClass(observers) {
  return class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb
      this.observed = []
      this.disconnected = 0
      this.pendingQueue = []
      observers.push(this)
    }
    observe(target, opts) {
      this.observed.push({ target, opts })
    }
    takeRecords() {
      const drained = this.pendingQueue
      this.pendingQueue = []
      return drained
    }
    disconnect() {
      this.disconnected += 1
      this.pendingQueue = []
    }
  }
}

function makeMockEl(tag, attrs = {}, text = '') {
  const el = {
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    style: {},
    children: [],
    textContent: text,
    parentElement: null,
    isConnected: true,
    animations: 0,
    hasAttribute(k) { return k in this.attrs },
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
    setAttribute(k, v = '') { this.attrs[k] = String(v) },
    removeAttribute(k) { delete this.attrs[k] },
    appendChild(c) { c.parentElement = this; this.children.push(c); return c },
    cloneNode() { return makeMockEl(this.tagName, this.attrs, this.textContent) },
    animate() { this.animations += 1 },
    matches(sel) {
      return sel.split(',').map((s) => s.trim()).some((part) => {
        if (part === 'button, a[href]') return this.tagName === 'BUTTON' || (this.tagName === 'A' && 'href' in this.attrs)
        if (part === 'button') return this.tagName === 'BUTTON'
        if (part === 'a[href]') return this.tagName === 'A' && 'href' in this.attrs
        if (part === 'button[role="menuitem"]') return this.tagName === 'BUTTON' && this.attrs.role === 'menuitem'
        if (part === '[role="tab"]') return this.attrs.role === 'tab'
        if (part === '[data-aionui-preview-col]') return 'data-aionui-preview-col' in this.attrs
        if (part === '[data-aionui-explorer-col]') return 'data-aionui-explorer-col' in this.attrs
        if (part === '[data-mobile-nav="frame"]') return this.attrs['data-mobile-nav'] === 'frame'
        if (part === '[data-context-menu]') return 'data-context-menu' in this.attrs
        if (part === '[aria-modal="true"]') return this.attrs['aria-modal'] === 'true'
        if (part === '[data-view-tablist]') return 'data-view-tablist' in this.attrs
        return false
      })
    },
    closest(sel) {
      let cur = this
      while (cur !== null) {
        if (cur.matches(sel)) return cur
        cur = cur.parentElement
      }
      return null
    },
    querySelector(sel) {
      for (const c of this.children) {
        if (c.matches(sel)) return c
        const nested = c.querySelector(sel)
        if (nested !== null) return nested
      }
      return null
    },
    querySelectorAll(sel) {
      const out = []
      for (const c of this.children) {
        if (c.matches(sel)) out.push(c)
        out.push(...c.querySelectorAll(sel))
      }
      return out
    },
    get innerHTML() { return `<${this.tagName.toLowerCase()} />` },
  }
  return el
}

test('dom-observer-bus coalesces burst mutations into a single rAF dispatch and disconnects at zero subscribers', (t) => {
  saveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])
  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  globalThis.document = { body }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const bus = loadClientModule('./client/effects/dom-observer-bus.js')
  assert.equal(observers.length, 0, 'no observer should be created before the first subscriber')

  let childListCalls = 0
  let lastBatchLen = 0
  let attrCalls = 0

  const unsub1 = bus.subscribeBodyMutations({
    childList: true,
    onMutation: (records) => {
      childListCalls += 1
      lastBatchLen = records.length
    },
  })
  const unsub2 = bus.subscribeBodyMutations({
    childList: false,
    attributes: ['style'],
    filter: (records) => records.some((r) => r.target?.hasAttribute?.('data-aionui-preview-col')),
    onMutation: () => {
      attrCalls += 1
    },
  })

  assert.equal(observers.length, 1, 'multiple subscribers must share a single MutationObserver')

  const streamNode = makeMockEl('div', { class: 'chat-stream-chunk' })
  // Simulate 5 burst streaming mutations in the same animation frame.
  for (let i = 0; i < 5; i++) {
    observers[0].cb([{ type: 'childList', target: body, addedNodes: [streamNode], removedNodes: [] }])
  }
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: streamNode }])

  assert.equal(raf.queue.size, 1, 'burst mutations in one frame must schedule only one rAF')
  assert.equal(childListCalls, 0, 'callbacks must wait for rAF flush')

  raf.flush()
  assert.equal(childListCalls, 1, 'childList subscriber must be invoked once for the whole frame')
  assert.equal(lastBatchLen, 5, 'batched records from the frame must be coalesced')
  assert.equal(attrCalls, 0, 'filtered attribute subscriber must skip unrelated targets')

  // Relevant attribute mutation reaches sub2.
  const previewCol = makeMockEl('div', { 'data-aionui-preview-col': '' })
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  raf.flush()
  assert.equal(attrCalls, 1)

  // Queue another mutation, then unsubscribe all -> cancels pending rAF and disconnects observer.
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [streamNode], removedNodes: [] }])
  assert.equal(raf.queue.size, 1)
  unsub1()
  unsub2()
  assert.equal(raf.queue.size, 0, 'pending rAF must be cancelled when last subscriber leaves')
  assert.ok(observers[0].disconnected >= 1, 'shared observer must disconnect at zero subscribers')
})

test('MobileHomeChips pauses observation and skips localStorage writes in session view, rescans on return home, and deduplicates writes/state', (t) => {
  saveGlobals(t, ['document', 'window', 'localStorage', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  let setItemCount = 0
  const lsMap = new Map()
  const mockStorage = {
    getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
    setItem: (k, v) => {
      setItemCount += 1
      lsMap.set(k, String(v))
    },
    removeItem: (k) => { lsMap.delete(k) },
  }

  let getComputedStyleCalls = 0
  globalThis.getComputedStyle = (el) => {
    getComputedStyleCalls += 1
    return { position: el.attrs['data-fixed'] ? 'fixed' : 'static' }
  }

  const slotContainer = makeMockEl('div', { 'data-slot': 'sidebar.footer.action' })
  const pluginBtn = makeMockEl('button', {}, 'Schedules')
  slotContainer.appendChild(pluginBtn)
  const taskboardBtn = makeMockEl('button', { 'data-dsh-taskboard-entry': '' }, 'Tasks')
  let includeSecondPlugin = false

  globalThis.document = {
    body,
    createElement: (tag) => makeMockEl(tag),
    querySelector: (sel) => {
      if (sel === '[data-slot="sidebar.footer.action"]') return slotContainer
      if (sel === 'button[data-dsh-taskboard-entry]') return taskboardBtn
      if (sel === 'button[data-dsh-ssh-entry]') return includeSecondPlugin ? makeMockEl('button', { 'data-dsh-ssh-entry': '' }) : null
      return null
    },
  }
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  }
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true })
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  // Stateful minimal React hook runner supporting re-renders with active prop changes.
  let hookIdx = 0
  const stateSlots = []
  const effectSlots = []
  let detectedStateChanges = 0
  const reactStub = {
    useState(init) {
      const idx = hookIdx++
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof init === 'function' ? init() : init
      }
      const setState = (updater) => {
        const prev = stateSlots[idx]
        const next = typeof updater === 'function' ? updater(prev) : updater
        if (!Object.is(prev, next)) {
          if (idx === 0) detectedStateChanges += 1
          stateSlots[idx] = next
        }
      }
      return [stateSlots[idx], setState]
    },
    useEffect(fn, deps) {
      const idx = hookIdx++
      const prev = effectSlots[idx]
      const changed = prev === undefined
        || deps === undefined
        || prev.deps === undefined
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const cleanup = fn()
        effectSlots[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
    },
    useSyncExternalStore(_sub, getSnap) {
      return getSnap()
    },
  }

  const chipsMod = loadClientModule('./client/MobileHomeChips.js', {
    react: reactStub,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  })

  const renderChips = (active) => {
    hookIdx = 0
    chipsMod.MobileHomeChips({
      t: (k) => k,
      active,
      sessionId: undefined,
      downloadSessionLog() {},
      onCustomize() {},
    })
  }

  // 1. Mount in session view (active = false): zero observers, zero localStorage writes.
  renderChips(false)
  assert.equal(observers.length, 0, 'session view must not attach any MutationObserver for MobileHomeChips')
  assert.equal(setItemCount, 0, 'session view must not write localStorage')

  // 2. Switch to home view (active = true): immediate sync + single localStorage write.
  renderChips(true)
  assert.equal(observers.length, 1, 'home view attaches shared bus observer')
  assert.equal(setItemCount, 1, 'initial settled home scan writes harvested chips once')
  assert.equal(detectedStateChanges, 1, 'initial detected Set updates once')
  const firstDetectedRef = stateSlots[0]

  // 3. High-frequency streaming DOM mutations while chips are unchanged:
  //    no extra detected Set updates and no redundant localStorage.setItem writes.
  const msgNode = makeMockEl('p', {}, 'streaming token')
  for (let i = 0; i < 20; i++) {
    observers[0].cb([{ type: 'childList', target: body, addedNodes: [msgNode], removedNodes: [] }])
    raf.flush()
  }
  assert.equal(stateSlots[0], firstDetectedRef, 'unchanged detected chip set must keep same Set reference')
  assert.equal(detectedStateChanges, 1, 'unchanged chip set must not trigger extra setDetected updates')
  assert.equal(setItemCount, 1, 'unchanged harvested chips must not trigger redundant localStorage.setItem calls')

  // 4. Switch back to session view (active = false): observer disconnects, new mutations do nothing.
  renderChips(false)
  assert.ok(observers[0].disconnected >= 1, 'switching to session view must pause/disconnect observer')
  const secondPluginBtn = makeMockEl('button', {}, 'Analytics')
  slotContainer.appendChild(secondPluginBtn)
  includeSecondPlugin = true
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [secondPluginBtn], removedNodes: [] }])
  raf.flush()
  assert.equal(setItemCount, 1, 'session view must perform zero localStorage writes even when DOM mutates')
  assert.equal(stateSlots[0].has('ssh'), false, 'session view must not process mutations while paused')

  // 5. Return to home view (active = true): immediate synchronous rescan picks up newly mounted plugins.
  renderChips(true)
  assert.equal(stateSlots[0].has('ssh'), true, 'returning to home view must immediately detect newly mounted plugins')
  assert.equal(setItemCount, 2, 'changed harvested chips must write updated cache once')

  // 6. Verify hasDialogAncestor short-circuits on role="dialog" / aria-modal="true" without calling getComputedStyle.
  getComputedStyleCalls = 0
  const dialogSlot = makeMockEl('div', { 'data-slot': 'sidebar.footer.action' })
  const dialogWrap = makeMockEl('div', { role: 'dialog', 'aria-modal': 'true' })
  const dialogBtn = makeMockEl('button', {}, 'Close')
  dialogWrap.appendChild(dialogBtn)
  dialogSlot.appendChild(dialogWrap)
  const harvestedFromDialog = chipsMod.scanHarvestFrom(dialogSlot)
  assert.equal(harvestedFromDialog.length, 0)
  assert.equal(getComputedStyleCalls, 0, 'role="dialog" / aria-modal="true" must short-circuit without getComputedStyle')

  for (const slot of effectSlots) slot?.cleanup?.()
})

test('useViewTabs keeps the same array reference on unrelated streaming DOM mutations when tabs do not change', (t) => {
  saveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  const tab1 = makeMockEl('button', { role: 'tab', 'aria-selected': 'true' }, 'Chat')
  const tab2 = makeMockEl('button', { role: 'tab', 'aria-selected': 'false' }, 'Trajectory')
  const tablist = makeMockEl('div', { 'data-view-tablist': '' })
  tablist.appendChild(tab1)
  tablist.appendChild(tab2)

  let queryCount = 0
  globalThis.document = {
    body,
    querySelector: (sel) => {
      if (sel.includes('tablist')) {
        queryCount += 1
        return tablist
      }
      return null
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  let tabsState = []
  let setTabsTransitions = 0
  const cleanups = []
  const headerMod = loadClientModule('./client/MobileSessionHeader.js', {
    react: {
      useState(init) {
        tabsState = typeof init === 'function' ? init() : init
        return [
          tabsState,
          (updater) => {
            const next = typeof updater === 'function' ? updater(tabsState) : updater
            if (!Object.is(tabsState, next)) {
              setTabsTransitions += 1
              tabsState = next
            }
          },
        ]
      },
      useEffect(fn) {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      },
      useRef: (v) => ({ current: v }),
    },
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  })

  headerMod.useViewTabs()
  assert.equal(tabsState.length, 2)
  assert.equal(setTabsTransitions, 1)
  const initialTabsRef = tabsState
  const initialQueries = queryCount

  // Streaming message insertions unrelated to the tablist: filtered out completely.
  const streamChunk = makeMockEl('div', { class: 'message-chunk' }, 'hello world')
  for (let i = 0; i < 10; i++) {
    observers[0].cb([{ type: 'childList', target: body, addedNodes: [streamChunk], removedNodes: [] }])
  }
  raf.flush()
  assert.equal(queryCount, initialQueries, 'unrelated streaming mutations must be filtered out before readViewTabs')
  assert.equal(tabsState, initialTabsRef, 'tabs array reference must stay unchanged')
  assert.equal(setTabsTransitions, 1)

  // Even a synthetic unfiltered flush with identical tabs must preserve the array reference.
  observers[0].cb([])
  raf.flush()
  assert.equal(tabsState, initialTabsRef, 'sameViewTabs must preserve reference when tabs are identical')
  assert.equal(setTabsTransitions, 1)

  // Real aria-selected mutation updates tabs.
  tab1.setAttribute('aria-selected', 'false')
  tab2.setAttribute('aria-selected', 'true')
  observers[0].cb([{ type: 'attributes', attributeName: 'aria-selected', target: tab2 }])
  raf.flush()
  assert.notEqual(tabsState, initialTabsRef, 'real tab selection change must produce updated tabs array')
  assert.equal(tabsState[1].active, true)
  assert.equal(setTabsTransitions, 2)

  for (const c of cleanups) c()
})

test('aionui-compat skips getComputedStyle on unrelated style/class mutations and stays no-op on desktop', (t) => {
  saveGlobals(t, ['document', 'window', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'getComputedStyle'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')
  const frame = makeMockEl('div', { 'data-mobile-nav': 'frame', 'data-aionui-preview-open': '' })
  const previewCol = makeMockEl('div', { 'data-aionui-preview-col': '' })
  const explorerCol = makeMockEl('div', { 'data-aionui-explorer-col': '' })
  previewCol.style.visibility = 'hidden'
  explorerCol.style.visibility = 'hidden'

  let computedVisibility = 'hidden'
  let getComputedStyleCalls = 0
  globalThis.getComputedStyle = () => {
    getComputedStyleCalls += 1
    return { visibility: computedVisibility }
  }
  globalThis.document = {
    body,
    addEventListener() {},
    removeEventListener() {},
    querySelector: (sel) => {
      if (sel === '[data-mobile-nav="frame"]') return frame
      if (sel === '[data-aionui-preview-col]') return previewCol
      if (sel === '[data-aionui-explorer-col]') return explorerCol
      return null
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const makeMedia = (initialMatches) => {
    let matches = initialMatches
    const listeners = new Set()
    return {
      mql: {
        get matches() { return matches },
        addEventListener(_type, fn) { listeners.add(fn) },
        removeEventListener(_type, fn) { listeners.delete(fn) },
      },
      setMatches(next) {
        matches = next
        for (const fn of [...listeners]) fn({ matches })
      },
    }
  }

  let currentMq = makeMedia(false)
  const aionuiMod = loadClientModule(
    './client/effects/aionui-compat.js',
    {},
    { matchMedia: () => currentMq.mql },
  )

  // 1. Desktop (>=1024px): zero observers, zero getComputedStyle calls.
  const desktopCleanups = []
  aionuiMod.installAionuiCompat({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') desktopCleanups.push(c)
    },
  })
  assert.equal(observers.length, 0, 'desktop must attach zero aionui-compat MutationObservers')
  assert.equal(getComputedStyleCalls, 0, 'desktop must not call getComputedStyle')
  for (const c of desktopCleanups) c()

  // 2. Mobile (<1024px): single synchronous merged observer, unrelated style/class mutations skip getComputedStyle.
  currentMq = makeMedia(true)
  const mobileCleanups = []
  aionuiMod.installAionuiCompat({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') mobileCleanups.push(c)
    },
  })
  assert.equal(observers.length, 1, 'merged aionui-compat must use one observer')
  const callsAfterMount = getComputedStyleCalls

  const unrelatedNode = makeMockEl('span', { class: 'streaming-cursor' })
  for (let i = 0; i < 10; i++) {
    observers[0].cb([
      { type: 'attributes', attributeName: 'style', target: unrelatedNode },
      { type: 'attributes', attributeName: 'class', target: unrelatedNode },
    ])
  }
  assert.equal(raf.queue.size, 0, 'aionui-compat must not defer through requestAnimationFrame')
  assert.equal(getComputedStyleCalls, callsAfterMount, 'unrelated style/class mutations must not invoke getComputedStyle')

  // Relevant preview-col mutation runs visibility sync and rise animation synchronously before rAF.
  computedVisibility = 'visible'
  previewCol.style.visibility = 'visible'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(raf.queue.size, 0, 'rise animation must run synchronously without waiting for rAF')
  assert.ok(getComputedStyleCalls > callsAfterMount, 'relevant preview-col mutation must check computed visibility')
  assert.equal(previewCol.animations, 1, 'preview-col turning visible must replay rise animation synchronously')

  // Preview-col turning hidden clears preview-open marker synchronously on the first frame.
  computedVisibility = 'hidden'
  previewCol.style.visibility = 'hidden'
  frame.setAttribute('data-aionui-preview-open', '')
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(raf.queue.size, 0, 'preview hiding must run synchronously without waiting for rAF')
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), false, 'hidden preview-col must clear data-aionui-preview-open synchronously')

  for (const c of mobileCleanups) c()
})

test('remote-session hides export menu items synchronously in the MutationObserver microtask without rAF delay', async (t) => {
  saveGlobals(t, ['document', 'window', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')
  const head = makeMockEl('head')
  const docEl = makeMockEl('html')

  let menuQueryCount = 0
  const menus = []

  globalThis.document = {
    body,
    head,
    documentElement: docEl,
    createElement: (tag) => {
      const el = makeMockEl(tag)
      el.dataset = {}
      el.remove = () => {}
      return el
    },
    querySelectorAll: (sel) => {
      if (sel === '[data-context-menu]') {
        menuQueryCount += 1
        return menus
      }
      return []
    },
  }
  globalThis.window = { location: { pathname: '/', search: '' } }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const remoteSession = await import('../src/client/effects/remote-session.ts')

  const cleanups = []
  remoteSession.installRemoteSessionGuard({
    sessions: {
      list: {
        getSnapshot: () => ({ byId: {} }),
        subscribe: () => () => {},
      },
    },
    get: () => undefined,
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
  })

  assert.equal(observers.length, 1, 'remote-session should register its own synchronous MutationObserver')
  const queriesAfterMount = menuQueryCount

  // Unrelated streaming mutation should skip scanning context menus.
  const streamChunk = makeMockEl('p', {}, 'streaming token')
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [streamChunk], removedNodes: [] }])
  assert.equal(menuQueryCount, queriesAfterMount, 'unrelated streaming mutations must not scan context menus')
  assert.equal(raf.queue.size, 0, 'remote-session must not schedule rAF')

  // Mounting a context menu with an export button must stamp data-zen-remote-export-item synchronously.
  const menu = makeMockEl('div', { 'data-context-menu': '' })
  const wrapper = makeMockEl('div')
  const exportBtn = makeMockEl('button', { role: 'menuitem' })
  const exportIcon = makeMockEl('span', {
    'data-slot': 'contextMenu.icon',
    'data-plugin': '@deepseek-ai/dsh-session-log-export',
  })
  exportBtn.querySelector = (sel) => (sel === remoteSession.REMOTE_EXPORT_ICON_SELECTOR ? exportIcon : null)
  wrapper.appendChild(exportBtn)
  menu.appendChild(wrapper)
  menus.push(menu)

  observers[0].cb([{ type: 'childList', target: body, addedNodes: [menu], removedNodes: [] }])

  assert.equal(raf.queue.size, 0, 'remote-session must not defer hiding to requestAnimationFrame')
  assert.equal(
    exportBtn.hasAttribute(remoteSession.REMOTE_EXPORT_ITEM_ATTR),
    true,
    'export menu item must be marked synchronously inside the MutationObserver callback before rAF',
  )

  for (const c of cleanups) c()
  assert.equal(observers[0].disconnected, 1)
})

test('dom-observer-bus bounds pending records while document.hidden is true and over MAX_PENDING_RECORDS', (t) => {
  saveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')
  const docListeners = new Map()
  let hidden = true

  globalThis.document = {
    body,
    get hidden() { return hidden },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const bus = loadClientModule('./client/effects/dom-observer-bus.js')
  const receivedBatches = []
  const unsub = bus.subscribeBodyMutations({
    childList: true,
    onMutation: (records) => {
      receivedBatches.push(records.length)
    },
  })

  // 1. Background tab (document.hidden === true): thousands of mutations collapse to 0 retained records & 1 rAF.
  for (let i = 0; i < 1000; i++) {
    observers[0].cb([{ type: 'childList', target: body, addedNodes: [makeMockEl('div')], removedNodes: [] }])
  }
  assert.equal(raf.queue.size, 1, 'background mutations must schedule at most one rAF')
  hidden = false
  raf.flush()
  assert.deepEqual(receivedBatches, [0], 'background burst must flush once as a collapsed empty-batch resync')

  // 2. Foreground mutations queued, then tab becomes hidden via visibilitychange -> queued records released.
  for (let i = 0; i < 10; i++) {
    observers[0].cb([{ type: 'childList', target: body, addedNodes: [makeMockEl('span')], removedNodes: [] }])
  }
  hidden = true
  for (const fn of docListeners.get('visibilitychange') ?? []) fn()
  hidden = false
  raf.flush()
  assert.deepEqual(receivedBatches, [0, 0], 'visibilitychange to hidden must discard retained records into a collapsed resync')

  // 3. Foreground burst exceeding MAX_PENDING_RECORDS collapses instead of accumulating unbounded records.
  const hugeBatch = []
  for (let i = 0; i <= bus.MAX_PENDING_RECORDS; i++) {
    hugeBatch.push({ type: 'childList', target: body, addedNodes: [makeMockEl('p')], removedNodes: [] })
  }
  observers[0].cb(hugeBatch)
  raf.flush()
  assert.deepEqual(receivedBatches, [0, 0, 0], 'bursts over MAX_PENDING_RECORDS must collapse instead of retaining all records')

  unsub()
  assert.equal(docListeners.get('visibilitychange')?.size ?? 0, 0, 'visibilitychange listener must be removed at zero subscribers')
})

test('dom-observer-bus drains takeRecords() before disconnecting on observer reconfiguration', (t) => {
  saveGlobals(t, ['document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  globalThis.document = { body }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const bus = loadClientModule('./client/effects/dom-observer-bus.js')

  const received = []
  const unsubModal = bus.subscribeBodyMutations({
    childList: true,
    onMutation: (records) => {
      received.push(records)
    },
  })
  const unsubAria = bus.subscribeBodyMutations({
    childList: false,
    attributes: ['aria-label'],
    onMutation: () => {},
  })

  assert.equal(observers.length, 1)

  // Queue an undelivered modal insertion in the same turn, then unsubscribe the
  // aria-label subscriber so syncObserver() reconfigures the shared observer.
  const modalNode = makeMockEl('div', { 'aria-modal': 'true' })
  observers[0].pendingQueue.push({
    type: 'childList',
    target: body,
    addedNodes: [modalNode],
    removedNodes: [],
  })

  unsubAria()
  assert.equal(raf.queue.size, 1, 'drained records from reconfiguration must schedule a flush')
  raf.flush()
  assert.equal(received.length, 1, 'undelivered modal mutation must not be lost across unsubscribe reconfiguration')
  assert.equal(received[0].length, 1)
  assert.equal(received[0][0].addedNodes[0], modalNode)

  // Also verify adding a subscriber that widens the observer config preserves undelivered mutations.
  const secondNode = makeMockEl('div', { 'aria-modal': 'true' })
  observers[0].pendingQueue.push({
    type: 'childList',
    target: body,
    addedNodes: [secondNode],
    removedNodes: [],
  })
  const unsubTab = bus.subscribeBodyMutations({
    childList: false,
    attributes: ['aria-selected'],
    onMutation: () => {},
  })
  raf.flush()
  assert.equal(received.length, 2, 'undelivered mutation must survive subscribe reconfiguration')
  assert.equal(received[1][0].addedNodes[0], secondNode)

  unsubTab()
  unsubModal()
})

test('modal-back handles same-frame modal replacement without closing newly opened busy modal and stays no-op on desktop', async (t) => {
  saveGlobals(t, ['document', 'window', 'history', 'location', 'KeyboardEvent', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  const popstateListeners = new Set()
  const historyStack = [{ dshNav: 0 }]
  let historyIdx = 0
  const historyCalls = { pushState: 0, back: 0, go: [] }

  const dispatchPopstate = () => {
    const state = historyStack[historyIdx] ?? null
    for (const fn of [...popstateListeners]) fn({ state })
  }

  globalThis.location = { href: 'http://localhost/' }
  globalThis.history = {
    pushState(state) {
      historyCalls.pushState += 1
      historyStack.splice(historyIdx + 1)
      historyStack.push(state)
      historyIdx = historyStack.length - 1
    },
    back() {
      historyCalls.back += 1
      if (historyIdx > 0) historyIdx -= 1
      dispatchPopstate()
    },
    go(delta) {
      historyCalls.go.push(delta)
      historyIdx = Math.max(0, Math.min(historyStack.length - 1, historyIdx + delta))
      dispatchPopstate()
    },
  }
  globalThis.KeyboardEvent = class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type
      Object.assign(this, init)
    }
  }

  let openModals = []
  let queryCount = 0
  globalThis.document = {
    body,
    querySelectorAll: (sel) => {
      if (sel.includes('aria-modal')) {
        queryCount += 1
        return openModals
      }
      return []
    },
  }

  const makeMedia = (initialMatches) => {
    let matches = initialMatches
    const listeners = new Set()
    return {
      mql: {
        get matches() { return matches },
        addEventListener(_type, fn) { listeners.add(fn) },
        removeEventListener(_type, fn) { listeners.delete(fn) },
      },
    }
  }

  let currentMq = makeMedia(false)
  globalThis.window = {
    matchMedia: () => currentMq.mql,
    addEventListener(type, fn) {
      if (type === 'popstate') popstateListeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'popstate') popstateListeners.delete(fn)
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const historyNav = await import('../src/client/history-nav.ts')
  const modalBack = await import('../src/client/effects/modal-back.ts')
  historyNav.resetLayers()

  // 1. Desktop (>=768px): zero observers attached.
  const desktopCleanups = []
  modalBack.installModalBack({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') desktopCleanups.push(c)
    },
  })
  assert.equal(observers.length, 0, 'desktop must attach zero modal-back MutationObservers')
  for (const c of desktopCleanups) c()

  // 2. Phone (<768px): synchronous observer with replacement-safe stack reconciliation.
  currentMq = makeMedia(true)
  const makeModalEl = (attrs) => {
    const el = makeMockEl('div', attrs)
    el.dispatched = []
    el.dispatchEvent = (ev) => {
      el.dispatched.push(ev)
      return true
    }
    return el
  }

  const modalA = makeModalEl({ 'aria-modal': 'true' })
  openModals = [modalA]

  const phoneCleanups = []
  modalBack.installModalBack({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') phoneCleanups.push(c)
    },
  })

  assert.equal(observers.length, 1, 'phone must attach a synchronous modal-back MutationObserver')
  assert.equal(historyNav.layerDepth(), 1)
  assert.equal(historyCalls.pushState, 1)

  // Unrelated streaming mutation skips querySelectorAll and schedules no rAF.
  const queriesBeforeStream = queryCount
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [makeMockEl('p')], removedNodes: [] }])
  assert.equal(queryCount, queriesBeforeStream, 'unrelated streaming mutations must skip modal query')
  assert.equal(raf.queue.size, 0, 'modal-back must not defer through requestAnimationFrame')

  // Same-frame replacement: modal A closes and busy modal B opens together.
  modalA.isConnected = false
  const modalB = makeModalEl({ 'aria-modal': 'true', 'aria-busy': 'true' })
  openModals = [modalB]
  observers[0].cb([
    { type: 'childList', target: body, addedNodes: [modalB], removedNodes: [modalA] },
  ])

  assert.equal(raf.queue.size, 0, 'modal replacement must reconcile synchronously without rAF')
  assert.deepEqual(historyCalls.go, [], 'same-frame modal replacement must not call history.go(-2)')
  assert.equal(historyCalls.back, 0, 'same-frame modal replacement must not call history.back()')
  assert.equal(historyCalls.pushState, 1, 'same-frame modal replacement must reuse existing history layer in place')
  assert.equal(historyNav.layerDepth(), 1, 'history stack depth must stay 1 for the replacement modal')
  assert.equal(modalB.dispatched.length, 0, 'newly opened busy modal B must not receive Escape')

  // Subsequent Android back gesture closes modal B via Escape.
  history.back()
  assert.equal(historyNav.layerDepth(), 0)
  assert.equal(modalB.dispatched.length, 2, 'back gesture must send Escape keydown+keyup to modal B')
  assert.equal(modalB.dispatched[0].key, 'Escape')

  for (const c of phoneCleanups) c()
  historyNav.resetLayers()
})

test('aionui-compat preserves data-aionui-preview-open across delayed host reveal and clears it on hide transition', (t) => {
  saveGlobals(t, ['document', 'window', 'MutationObserver', 'getComputedStyle'])

  const observers = []
  const body = makeMockEl('body')
  const frame = makeMockEl('div', { 'data-mobile-nav': 'frame' })
  const previewCol = makeMockEl('div', { 'data-aionui-preview-col': '' })
  const explorerCol = makeMockEl('div', { 'data-aionui-explorer-col': '' })
  previewCol.style.visibility = 'hidden'
  explorerCol.style.visibility = 'visible'

  let computedPreviewVisibility = 'hidden'
  globalThis.getComputedStyle = (el) => ({
    visibility: el === previewCol ? computedPreviewVisibility : 'visible',
  })

  const clickListeners = []
  globalThis.document = {
    body,
    addEventListener(type, fn) {
      if (type === 'click') clickListeners.push(fn)
    },
    removeEventListener(type, fn) {
      const idx = clickListeners.indexOf(fn)
      if (idx >= 0) clickListeners.splice(idx, 1)
    },
    querySelector: (sel) => {
      if (sel === '[data-mobile-nav="frame"]') return frame
      if (sel === '[data-aionui-preview-col]') return previewCol
      if (sel === '[data-aionui-explorer-col]') return explorerCol
      return null
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)

  const aionuiMod = loadClientModule(
    './client/effects/aionui-compat.js',
    {},
    {
      matchMedia: () => ({
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      }),
    },
  )

  const cleanups = []
  aionuiMod.installAionuiCompat({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
  })
  assert.equal(observers.length, 1)

  // User taps a file row while previewCol still has inline visibility: hidden.
  const fileRow = {
    closest: (sel) => (sel === '[data-aionui-explorer-col] [class*="_treeRow"]' ? fileRow : null),
    querySelector: () => null,
  }
  for (const fn of clickListeners) fn({ target: fileRow })
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), true, 'file tap must set data-aionui-preview-open')

  // Observer fires on its own attribute write before host flips previewCol.style.visibility.
  observers[0].cb([{ type: 'attributes', attributeName: 'data-aionui-preview-open', target: frame }])
  assert.equal(
    frame.hasAttribute('data-aionui-preview-open'),
    true,
    'observer firing on data-aionui-preview-open must not clear marker before host reveals preview',
  )

  // Intermediate style update on previewCol while still hidden must also not clear marker.
  previewCol.style.width = '100%'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(
    frame.hasAttribute('data-aionui-preview-open'),
    true,
    'non-transition style update while still hidden must preserve data-aionui-preview-open',
  )

  // Delayed host reveal: host flips inline visibility to visible.
  previewCol.style.visibility = 'visible'
  computedPreviewVisibility = 'visible'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), true, 'revealed preview must keep open marker')
  assert.equal(previewCol.animations, 1, 'delayed host reveal must play rise animation')

  // Host later transitions previewCol back to hidden -> marker is cleared synchronously.
  previewCol.style.visibility = 'hidden'
  computedPreviewVisibility = 'hidden'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(
    frame.hasAttribute('data-aionui-preview-open'),
    false,
    'actual transition to hidden must clear data-aionui-preview-open synchronously',
  )

  for (const c of cleanups) c()
})

test('modal-back coordinates async popstate across two observer deliveries and multi-layer collapse while preserving isBusy', async (t) => {
  saveGlobals(t, ['document', 'window', 'history', 'location', 'KeyboardEvent', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame'])

  const observers = []
  const raf = makeRafHarness()
  const body = makeMockEl('body')

  const popstateListeners = new Set()
  const historyStack = [{ dshNav: 0 }]
  let historyIdx = 0
  const pendingNavs = []
  const historyCalls = { pushState: 0, back: 0, go: [] }

  const flushPopstates = () => {
    while (pendingNavs.length > 0) {
      const delta = pendingNavs.shift()
      historyIdx = Math.max(0, Math.min(historyStack.length - 1, historyIdx + delta))
      const state = historyStack[historyIdx] ?? null
      for (const fn of [...popstateListeners]) fn({ state })
    }
  }

  globalThis.location = { href: 'http://localhost/' }
  globalThis.history = {
    pushState(state) {
      historyCalls.pushState += 1
      historyStack.splice(historyIdx + 1)
      historyStack.push(state)
      historyIdx = historyStack.length - 1
    },
    back() {
      historyCalls.back += 1
      pendingNavs.push(-1)
    },
    go(delta) {
      historyCalls.go.push(delta)
      pendingNavs.push(delta)
    },
  }
  globalThis.KeyboardEvent = class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type
      Object.assign(this, init)
    }
  }

  let openModals = []
  globalThis.document = {
    body,
    querySelectorAll: (sel) => (sel.includes('aria-modal') ? openModals : []),
  }
  globalThis.window = {
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener(type, fn) {
      if (type === 'popstate') popstateListeners.add(fn)
    },
    removeEventListener(type, fn) {
      if (type === 'popstate') popstateListeners.delete(fn)
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)
  globalThis.requestAnimationFrame = raf.requestAnimationFrame
  globalThis.cancelAnimationFrame = raf.cancelAnimationFrame

  const historyNav = await import('../src/client/history-nav.ts')
  const modalBack = await import('../src/client/effects/modal-back.ts')
  historyNav.resetLayers()

  const makeModalEl = (attrs) => {
    const el = makeMockEl('div', attrs)
    el.dispatched = []
    el.dispatchEvent = (ev) => {
      el.dispatched.push(ev)
      return true
    }
    return el
  }

  const modalA = makeModalEl({ 'aria-modal': 'true' })
  openModals = [modalA]

  const cleanups = []
  modalBack.installModalBack({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
  })
  assert.equal(historyNav.layerDepth(), 1)

  // 1. Two separate observer deliveries before async popstate settles:
  // Notification 1: modal A removed -> popLayer(A) queues async history.back().
  modalA.isConnected = false
  openModals = []
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [], removedNodes: [modalA] }])
  assert.equal(historyCalls.back, 1)
  assert.equal(pendingNavs.length, 1)

  // Notification 2 (before popstate arrives): busy modal B mounts -> pushLayer(B).
  const modalB = makeModalEl({ 'aria-modal': 'true', 'aria-busy': 'true' })
  openModals = [modalB]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalB], removedNodes: [] }])

  // Stale popstate from Notification 1 arrives -> must NOT send Escape to busy modal B.
  flushPopstates()
  assert.equal(modalB.dispatched.length, 0, 'stale async popstate must not close newly mounted busy modal B')
  assert.equal(historyNav.layerDepth(), 1, 'busy modal B must retain its history layer after stale popstate settles')
  assert.equal(historyIdx, 1, 'browser history must have a layer entry for modal B')

  // 2. Multi-layer stack collapsing into a single replacement busy modal across
  //    two observer deliveries (M1 + M2 removed -> busy M3 mounted before popstate).
  const modalC = makeModalEl({ 'aria-modal': 'true' })
  openModals = [modalB, modalC]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalC], removedNodes: [] }])
  assert.equal(historyNav.layerDepth(), 2)

  modalB.isConnected = false
  modalC.isConnected = false
  openModals = []
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [], removedNodes: [modalB, modalC] }])
  const modalD = makeModalEl({ 'aria-modal': 'true', 'aria-busy': 'true' })
  openModals = [modalD]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalD], removedNodes: [] }])

  flushPopstates()
  assert.equal(modalD.dispatched.length, 0, 'stale multi-layer popstate must not close replacement busy modal D')
  assert.equal(historyNav.layerDepth(), 1)
  assert.equal(historyIdx, 1)

  // 3. Same-turn multi-layer collapse after an earlier in-place replacement
  //    reordered the tracked Map relative to stack order.
  const modalE = makeModalEl({ 'aria-modal': 'true' })
  openModals = [modalD, modalE]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalE], removedNodes: [] }])
  assert.equal(historyNav.layerDepth(), 2)

  // Replace bottom modal D in place with D2 -> tracked order is now [E, D2] while stack is [D2, E].
  modalD.isConnected = false
  const modalD2 = makeModalEl({ 'aria-modal': 'true' })
  openModals = [modalD2, modalE]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalD2], removedNodes: [modalD] }])
  assert.equal(historyNav.layerDepth(), 2)

  // Collapse both D2 and E into a single busy replacement modal F in the same turn.
  modalD2.isConnected = false
  modalE.isConnected = false
  const modalF = makeModalEl({ 'aria-modal': 'true', 'aria-busy': 'true' })
  openModals = [modalF]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalF], removedNodes: [modalD2, modalE] }])
  flushPopstates()
  assert.equal(modalF.dispatched.length, 0, 'same-turn multi-layer collapse must reuse lowest stack index and keep modal F open')
  assert.equal(historyNav.layerDepth(), 1)
  assert.equal(historyIdx, 1)

  // Real browser/system back closes modal F via Escape.
  history.back()
  flushPopstates()
  assert.equal(historyNav.layerDepth(), 0)
  assert.equal(modalF.dispatched.length, 2, 'real back gesture must close modal F with Escape keydown+keyup')
  assert.equal(modalF.dispatched[0].key, 'Escape')

  for (const c of cleanups) c()
  flushPopstates()
  historyNav.resetLayers()
})

test('modal-back bindModalLayer preserves isBusy for both new and reused layers', async (t) => {
  saveGlobals(t, ['document', 'window', 'MutationObserver'])

  const fs = await import('node:fs')
  const path = await import('node:path')
  const { createRequire } = await import('node:module')
  const ts = createRequire(import.meta.url)('typescript')
  const busMod = await import('../src/client/effects/dom-observer-bus.ts')

  const observers = []
  const body = makeMockEl('body')
  const pushedLayers = []
  let openModals = []

  globalThis.document = {
    body,
    querySelectorAll: (sel) => (sel.includes('aria-modal') ? openModals : []),
  }
  globalThis.window = {
    matchMedia: () => ({
      matches: true,
      addEventListener() {},
      removeEventListener() {},
    }),
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)

  const activeIds = new Map()
  const historyNavStub = {
    pushLayer(layer) {
      pushedLayers.push(layer)
      if (!activeIds.has(layer.id)) activeIds.set(layer.id, activeIds.size)
    },
    popLayer(id) {
      activeIds.delete(id)
    },
    hasLayer(id) {
      return activeIds.has(id)
    },
    layerIndex(id) {
      return activeIds.has(id) ? activeIds.get(id) : -1
    },
  }

  const src = fs.readFileSync(path.resolve('src/client/effects/modal-back.ts'), 'utf8')
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const mod = { exports: {} }
  const fn = new Function('require', 'module', 'exports', outputText)
  fn((spec) => {
    if (spec === '../history-nav.ts') return historyNavStub
    if (spec === './dom-observer-bus.ts') return busMod
    throw new Error(`Unexpected import: ${spec}`)
  }, mod, mod.exports)
  const modalBack = mod.exports

  const modalA = makeMockEl('div', { 'aria-modal': 'true' })
  openModals = [modalA]

  const cleanups = []
  modalBack.installModalBack({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
  })

  assert.equal(pushedLayers.length, 1)
  assert.equal(typeof pushedLayers[0].isBusy, 'function', 'new modal layer must provide isBusy')
  assert.equal(pushedLayers[0].isBusy(), false)
  modalA.setAttribute('aria-busy', 'true')
  assert.equal(pushedLayers[0].isBusy(), true, 'new modal layer isBusy must reflect aria-busy="true"')

  // Same-turn replacement reuses modalA layer ID and binds isBusy to modalB.
  modalA.isConnected = false
  const modalB = makeMockEl('div', { 'aria-modal': 'true', 'aria-busy': 'true' })
  openModals = [modalB]
  observers[0].cb([{ type: 'childList', target: body, addedNodes: [modalB], removedNodes: [modalA] }])

  assert.equal(pushedLayers.length, 2)
  assert.equal(pushedLayers[1].id, pushedLayers[0].id, 'replacement must reuse layer ID')
  assert.equal(typeof pushedLayers[1].isBusy, 'function', 'reused modal layer must preserve isBusy')
  assert.equal(pushedLayers[1].isBusy(), true, 'reused modal layer isBusy must read aria-busy from replacement modal')
  modalB.removeAttribute('aria-busy')
  assert.equal(pushedLayers[1].isBusy(), false)

  for (const c of cleanups) c()
})

test('aionui-compat clears data-aionui-preview-open on first hide for lazy-mounted preview column and preserves delayed reveal for lazy-mounted hidden column', (t) => {
  saveGlobals(t, ['document', 'window', 'MutationObserver', 'getComputedStyle'])

  const observers = []
  const body = makeMockEl('body')
  const frame = makeMockEl('div', { 'data-mobile-nav': 'frame' })
  const explorerCol = makeMockEl('div', { 'data-aionui-explorer-col': '' })
  explorerCol.style.visibility = 'visible'

  let previewCol = null
  let computedPreviewVisibility = 'visible'
  globalThis.getComputedStyle = (el) => ({
    visibility: el === previewCol ? computedPreviewVisibility : 'visible',
  })

  const clickListeners = []
  globalThis.document = {
    body,
    addEventListener(type, fn) {
      if (type === 'click') clickListeners.push(fn)
    },
    removeEventListener(type, fn) {
      const idx = clickListeners.indexOf(fn)
      if (idx >= 0) clickListeners.splice(idx, 1)
    },
    querySelector: (sel) => {
      if (sel === '[data-mobile-nav="frame"]') return frame
      if (sel === '[data-aionui-preview-col]') return previewCol
      if (sel === '[data-aionui-explorer-col]') return explorerCol
      return null
    },
  }
  globalThis.MutationObserver = makeFakeObserverClass(observers)

  const aionuiMod = loadClientModule(
    './client/effects/aionui-compat.js',
    {},
    {
      matchMedia: () => ({
        matches: true,
        addEventListener() {},
        removeEventListener() {},
      }),
    },
  )

  const cleanups = []
  // Mount while NO preview column exists yet.
  aionuiMod.installAionuiCompat({
    effect(fn) {
      const c = fn()
      if (typeof c === 'function') cleanups.push(c)
    },
  })
  assert.equal(observers.length, 1)

  const fileRow = {
    closest: (sel) => (sel === '[data-aionui-explorer-col] [class*="_treeRow"]' ? fileRow : null),
    querySelector: () => null,
  }

  // Case 1: User taps a file -> host lazily mounts an already-visible preview column ->
  // first observed style mutation hides it. Marker MUST be cleared synchronously.
  for (const fn of clickListeners) fn({ target: fileRow })
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), true)

  previewCol = makeMockEl('div', { 'data-aionui-preview-col': '' })
  previewCol.style.visibility = 'visible'
  computedPreviewVisibility = 'visible'

  // First observed style mutation hides the lazy-mounted column.
  previewCol.style.visibility = 'hidden'
  computedPreviewVisibility = 'hidden'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(
    frame.hasAttribute('data-aionui-preview-open'),
    false,
    'lazy-mounted preview column must clear data-aionui-preview-open on its first hide mutation',
  )

  // Case 2: A new lazy-mounted preview column mounts already hidden BEFORE tap,
  // then user taps a file -> intermediate style writes preserve marker until reveal and subsequent hide.
  previewCol = makeMockEl('div', { 'data-aionui-preview-col': '' })
  previewCol.style.visibility = 'hidden'
  computedPreviewVisibility = 'hidden'

  for (const fn of clickListeners) fn({ target: fileRow })
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), true)

  // Intermediate style update while still hidden must preserve marker.
  previewCol.style.width = '100%'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(
    frame.hasAttribute('data-aionui-preview-open'),
    true,
    'lazy-mounted hidden column waiting for delayed reveal must keep open marker across non-transition style updates',
  )

  // Delayed reveal then hide clears marker.
  previewCol.style.visibility = 'visible'
  computedPreviewVisibility = 'visible'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), true)

  previewCol.style.visibility = 'hidden'
  computedPreviewVisibility = 'hidden'
  observers[0].cb([{ type: 'attributes', attributeName: 'style', target: previewCol }])
  assert.equal(frame.hasAttribute('data-aionui-preview-open'), false)

  for (const c of cleanups) c()
})
