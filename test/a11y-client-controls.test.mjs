import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const BUNDLE_PATH = join(ROOT, 'lib', 'client.js')

function loadClientModule(entry, stubs = {}, winExtras = {}) {
  const bundle = readFileSync(BUNDLE_PATH, 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    `return __localRequire(${JSON.stringify(entry)});`,
  )
  let mod
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        mod = reg.factory((id) => stubs[id] ?? {})
      },
    },
    ...winExtras,
  })
  return mod
}

function collectNodes(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out)
    return out
  }
  if (typeof node.type === 'function' && node.type.name === 'FormField') {
    return collectNodes(node.type(node.props), predicate, out)
  }
  if (predicate(node)) out.push(node)
  if (node.props?.children !== undefined) collectNodes(node.props.children, predicate, out)
  return out
}

function makeJsxRuntime() {
  return {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
    Fragment: Symbol('Fragment'),
  }
}

test('client FormField links label, hint, error, external describedBy, and headClassName', () => {
  let idCounter = 0
  const mod = loadClientModule('./client/FormField.js', {
    react: {
      useId: () => `:r${idCounter++}:`,
    },
    'react/jsx-runtime': makeJsxRuntime(),
  })

  // 1. Explicit id + hint + error + external describedBy
  const treeWithError = mod.FormField({
    id: 'zr-wizard-idleHours',
    className: 'zr-wizard-advField',
    label: 'Idle hours',
    hint: 'Leave blank for default',
    error: 'Must be positive',
    describedBy: 'ext-note',
    children: (controlProps) => ({ type: 'input', props: { ...controlProps, type: 'number' } }),
  })

  const label = collectNodes(treeWithError, (n) => n.type === 'label')[0]
  const input = collectNodes(treeWithError, (n) => n.type === 'input')[0]
  const alert = collectNodes(treeWithError, (n) => n.props?.role === 'alert')[0]
  const hint = collectNodes(treeWithError, (n) => n.props?.id === 'zr-wizard-idleHours-hint')[0]

  assert.equal(label.props.htmlFor, 'zr-wizard-idleHours')
  assert.equal(input.props.id, 'zr-wizard-idleHours')
  assert.equal(input.props['aria-invalid'], true)
  assert.equal(
    input.props['aria-describedby'],
    'zr-wizard-idleHours-error zr-wizard-idleHours-hint ext-note',
  )
  assert.equal(alert.props.id, 'zr-wizard-idleHours-error')
  assert.ok(hint, 'expected hint element with matching id')

  // 2. Fallback useId + headClassName preserves .zr-settings-head > label structure without error
  const treeWithHead = mod.FormField({
    headClassName: 'zr-settings-head',
    label: 'Gateway URL',
    invalid: false,
    children: (controlProps) => ({ type: 'input', props: { ...controlProps, type: 'text' } }),
  })
  const head = collectNodes(treeWithHead, (n) => n.props?.className === 'zr-settings-head')[0]
  const headLabel = collectNodes(head, (n) => n.type === 'label')[0]
  const headInput = collectNodes(treeWithHead, (n) => n.type === 'input')[0]
  assert.ok(head, 'expected headClassName wrapper')
  assert.equal(headLabel.props.htmlFor, headInput.props.id)
  assert.equal(headInput.props['aria-invalid'], undefined)
  assert.equal(headInput.props['aria-describedby'], undefined)
})

test('MobileAttachButton returns null on desktop (>=1024px) and renders non-nested attach error + dismiss on mobile', (t) => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedMutationObserver = globalThis.MutationObserver
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedMutationObserver === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = savedMutationObserver
  })

  globalThis.document = { body: {} }
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  // Case 1: Desktop viewport (1280px -> max-width: 767px is false) MUST return null
  globalThis.window = {
    matchMedia: (q) => ({
      matches: q === '(max-width: 767px)' ? false : false,
      addEventListener() {},
      removeEventListener() {},
    }),
  }

  let stateIdx = 0
  const desktopStates = [false, null, true, false]
  const desktopMod = loadClientModule('./client/MobileAttachButton.js', {
    react: {
      useRef: (init) => ({ current: init }),
      useState: (init) => {
        const idx = stateIdx++
        return [desktopStates[idx] ?? (typeof init === 'function' ? init() : init), () => {}]
      },
      useEffect: () => {},
    },
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': { IconPaperclipOutlineRegular: () => null },
  })
  const attachProps = {
    t: (k) => k,
    useInput: () => ({ addFiles: () => {}, files: [] }),
    useSessions: () => ({ currentSessionId: 's1' }),
    isActive: true,
  }
  const desktopRendered = desktopMod.MobileAttachButton(attachProps)
  assert.equal(desktopRendered, null, 'desktop >=1024px must render null with no wrapper div')

  // Case 2: Mobile viewport (<768px) with active error renders sibling status + dismiss button (no nested interactive)
  globalThis.window = {
    matchMedia: (q) => ({
      matches: q === '(max-width: 767px)',
      addEventListener() {},
      removeEventListener() {},
    }),
  }

  let mobileIdx = 0
  let clearedError = false
  // state order: [0]=busy, [1]=error, [2]=hostPickerReady, [3]=phoneViewport
  const mobileStates = [false, 'Upload failed', true, true]
  const mobileMod = loadClientModule('./client/MobileAttachButton.js', {
    react: {
      useRef: (init) => ({ current: init }),
      useState: () => {
        const idx = mobileIdx++
        return [
          mobileStates[idx],
          (next) => {
            if (idx === 1 && next === null) clearedError = true
          },
        ]
      },
      useEffect: () => {},
    },
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': { IconPaperclipOutlineRegular: () => ({ type: 'svg', props: {} }) },
  })

  const mobileTree = mobileMod.MobileAttachButton(attachProps)
  assert.ok(mobileTree, 'mobile viewport should render attach wrapper')
  const attachWrap = collectNodes(mobileTree, (n) => n.props?.['data-mobile-nav'] === 'attach-wrap')[0]
  assert.ok(attachWrap, 'expected attach-wrap container on mobile viewport')

  const attachBtn = collectNodes(mobileTree, (n) => n.props?.['data-mobile-nav'] === 'attach')[0]
  assert.equal(attachBtn.type, 'button')
  const nestedInteractive = collectNodes(
    attachBtn.props.children,
    (n) => n.type === 'button' || n.props?.role === 'button' || n.props?.role === 'status',
  )
  assert.equal(nestedInteractive.length, 0, 'attach button must not contain nested interactive or status elements')

  const errorStatus = collectNodes(mobileTree, (n) => n.props?.['data-mobile-nav'] === 'attach-error')[0]
  assert.equal(errorStatus.props.role, 'status')
  const dismissBtn = collectNodes(errorStatus, (n) => n.props?.['data-mobile-nav'] === 'attach-error-dismiss')[0]
  assert.equal(dismissBtn.type, 'button')
  assert.ok(typeof dismissBtn.props['aria-label'] === 'string' && dismissBtn.props['aria-label'].length > 0)
  dismissBtn.props.onClick()
  assert.equal(clearedError, true, 'dismiss button should clear attach error')
})

test('MobileSessionHeader, MobileNavToggle, MobileNavOverlay, and SharePreview expose required accessible names and aria-expanded states', (t) => {
  const savedDocument = globalThis.document
  const savedMutationObserver = globalThis.MutationObserver
  const savedWindow = globalThis.window
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedMutationObserver === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = savedMutationObserver
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
  })

  const frameAttrs = new Set(['data-aionui-explorer-open'])
  const mockFrame = {
    hasAttribute: (name) => frameAttrs.has(name),
  }
  globalThis.document = {
    documentElement: {
      classList: {
        contains: () => false,
        toggle: () => false,
        remove() {},
        add() {},
      },
      lang: 'en',
    },
    body: {
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    querySelector: (sel) => (sel === '[data-mobile-nav="frame"]' ? mockFrame : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    location: { pathname: '/workspace/1', search: '' },
    matchMedia: (q) => ({
      matches: q.includes('max-width: 1023px'),
      addEventListener() {},
      removeEventListener() {},
    }),
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  // 1. MobileNavToggle: toggle & files buttons expose aria-expanded
  const toggleMod = loadClientModule('./client/MobileNavToggle.js', {
    react: {
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
    },
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      IconFolderOpenOutlineRegular: () => null,
      IconPanelLeftOutlineRegular: () => null,
    },
  })
  const toggleTree = toggleMod.MobileNavToggle({ toggleSidebar: () => {}, t: (k) => k })
  const drawerBtn = collectNodes(toggleTree, (n) => n.props?.['data-mobile-nav'] === 'toggle')[0]
  const filesBtn = collectNodes(toggleTree, (n) => n.props?.['data-mobile-nav'] === 'files')[0]
  assert.equal(drawerBtn.props['aria-expanded'], true)
  assert.equal(filesBtn.props['aria-expanded'], true)

  // 2. MobileNavOverlay: fab exposes aria-expanded when visible on tablet
  let overlayStateIdx = 0
  // useMedia(MOBILE)=true, useMedia(TABLET)=true, useMedia(LANDSCAPE)=false, open=false, fabVisible=true
  const overlayStates = [true, true, false, false, true]
  const overlayMod = loadClientModule('./client/MobileNavOverlay.js', {
    react: {
      useState: () => [overlayStates[overlayStateIdx++], () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useRef: (init) => ({ current: init }),
    },
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      IconPanelLeftOutlineRegular: () => null,
    },
  })
  const overlayTree = overlayMod.MobileNavOverlay({ toggleSidebar: () => {}, t: (k) => k })
  const fabBtn = collectNodes(overlayTree, (n) => n.props?.['data-mobile-nav'] === 'fab')[0]
  assert.equal(fabBtn.props['aria-expanded'], false)

  // 3. SharePreview close button has aria-label and aria-hidden decorative glyph
  const shareSrc = readFileSync(join(ROOT, 'src', 'client', 'share', 'share-preview.tsx'), 'utf8')
  assert.match(shareSrc, /aria-label=\{t\('sharePreviewClose'\)\}/)
  assert.match(shareSrc, /<span aria-hidden="true">✕<\/span>/)

  // 4. MobileSessionHeader viewrow label starts with visible active.label (Label in Name) and info/workbench expose aria-expanded
  const headerSrc = readFileSync(join(ROOT, 'src', 'client', 'MobileSessionHeader.tsx'), 'utf8')
  assert.match(headerSrc, /aria-label=\{\`\$\{active\.label\} - \$\{t\('switchView'\)\}\`\}/)
  assert.match(headerSrc, /data-mobile-nav="header-info"[\s\S]*?aria-expanded=\{infoOpen\}/)
  assert.match(headerSrc, /data-mobile-nav="header-workbench"[\s\S]*?aria-expanded=\{sidebarOpen\}/)

  // 5. SettingsSection peer inputs use FormField with headClassName="zr-settings-head" and link peerJoinErrorId
  const settingsSrc = readFileSync(join(ROOT, 'src', 'client', 'settings', 'SettingsSection.tsx'), 'utf8')
  assert.match(settingsSrc, /id="zr-settings-peer-input"[\s\S]*?headClassName="zr-settings-head"/)
  assert.match(settingsSrc, /id="zr-settings-peer-email"[\s\S]*?headClassName="zr-settings-head"/)
  assert.match(settingsSrc, /id="zr-settings-peer-password"[\s\S]*?headClassName="zr-settings-head"/)
  assert.match(settingsSrc, /id="zr-settings-peer-net"[\s\S]*?headClassName="zr-settings-head"/)
  assert.match(settingsSrc, /id=\{peerJoinErrorId\}[\s\S]*?role="alert"/)
})

test('MobileNavToggle and MobileHeaderUtilities attach no document.body MutationObserver on desktop (>=1024px) and gate/coalesce on mobile (<1024px)', (t) => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedMutationObserver = globalThis.MutationObserver
  const savedRAF = globalThis.requestAnimationFrame
  const savedCAF = globalThis.cancelAnimationFrame
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedMutationObserver === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = savedMutationObserver
    if (savedRAF === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = savedRAF
    if (savedCAF === undefined) delete globalThis.cancelAnimationFrame
    else globalThis.cancelAnimationFrame = savedCAF
  })

  function createMediaQueryHarness(initialMatches) {
    const listeners = new Set()
    const mql = {
      matches: initialMatches,
      addEventListener(type, fn) {
        if (type === 'change') listeners.add(fn)
      },
      removeEventListener(type, fn) {
        if (type === 'change') listeners.delete(fn)
      },
    }
    return {
      mql,
      listeners,
      setMatches(next) {
        mql.matches = next
        for (const fn of [...listeners]) fn({ matches: next })
      },
    }
  }

  function createRafHarness() {
    let nextId = 1
    const queue = new Map()
    const cancelled = []
    globalThis.requestAnimationFrame = (cb) => {
      const id = nextId++
      queue.set(id, cb)
      return id
    }
    globalThis.cancelAnimationFrame = (id) => {
      cancelled.push(id)
      queue.delete(id)
    }
    return {
      queue,
      cancelled,
      flush() {
        const entries = [...queue.entries()]
        queue.clear()
        for (const [, cb] of entries) cb(0)
      },
    }
  }

  // 1. MobileNavToggle: desktop (>=1024px) attaches zero observers; resize to <1024px connects, coalesces via rAF, and resize back disconnects
  {
    const mq = createMediaQueryHarness(false)
    const raf = createRafHarness()
    const observers = []
    const frameAttrs = new Set(['data-sidebar-collapsed'])
    const mockFrame = { hasAttribute: (name) => frameAttrs.has(name) }
    const mockBody = { tagName: 'BODY' }

    globalThis.window = {
      matchMedia: (q) => {
        assert.equal(q, '(max-width: 1023px)')
        return mq.mql
      },
    }
    globalThis.document = {
      body: mockBody,
      querySelector: (sel) => (sel === '[data-mobile-nav="frame"]' ? mockFrame : null),
    }
    globalThis.MutationObserver = class {
      constructor(cb) {
        this.cb = cb
        this.observed = []
        this.disconnected = 0
        observers.push(this)
      }
      observe(target, opts) {
        this.observed.push({ target, opts })
      }
      disconnect() {
        this.disconnected++
      }
    }

    const effects = []
    let state = { drawerOpen: false, explorerOpen: false }
    let updates = 0
    const toggleMod = loadClientModule(
      './client/MobileNavToggle.js',
      {
        react: {
          useState: (init) => {
            state = typeof init === 'function' ? init() : init
            return [
              state,
              (next) => {
                const resolved = typeof next === 'function' ? next(state) : next
                if (resolved !== state) {
                  state = resolved
                  updates++
                }
              },
            ]
          },
          useEffect: (fn) => {
            effects.push(fn)
          },
        },
        'react/jsx-runtime': makeJsxRuntime(),
        '@deepseek-ai/dsh-client-ui-primitives': {
          IconFolderOpenOutlineRegular: () => null,
          IconPanelLeftOutlineRegular: () => null,
        },
      },
      {
        matchMedia: (q) => {
          assert.equal(q, '(max-width: 1023px)')
          return mq.mql
        },
      },
    )

    toggleMod.MobileNavToggle({ toggleSidebar: () => {}, t: (k) => k })
    assert.equal(effects.length, 1)
    const cleanup = effects[0]()
    assert.equal(observers.length, 0, 'MobileNavToggle must not attach any document.body MutationObserver on desktop (>=1024px)')
    assert.equal(mq.listeners.size, 1, 'MobileNavToggle should listen for matchMedia change events')

    // Transition to mobile (<1024px) -> observer attaches
    mq.setMatches(true)
    assert.equal(observers.length, 1)
    assert.equal(observers[0].observed.length, 1)
    assert.equal(observers[0].observed[0].target, mockBody)

    // Multiple mutations coalesce into a single rAF callback
    frameAttrs.delete('data-sidebar-collapsed')
    observers[0].cb([])
    observers[0].cb([])
    observers[0].cb([])
    assert.equal(raf.queue.size, 1, 'burst mutations must coalesce into one requestAnimationFrame')
    raf.flush()
    assert.equal(state.drawerOpen, true)
    assert.equal(updates, 1)

    // Schedule another frame, then resize back to desktop -> disconnects and cancels pending rAF
    observers[0].cb([])
    assert.equal(raf.queue.size, 1)
    mq.setMatches(false)
    assert.equal(observers[0].disconnected, 1)
    assert.equal(raf.queue.size, 0, 'pending rAF must be cancelled when leaving mobile viewport')
    assert.equal(raf.cancelled.length, 1)

    cleanup()
    assert.equal(mq.listeners.size, 0, 'unmount must remove matchMedia change listener')
  }

  // 2. MobileHeaderUtilities: desktop (>=1024px) attaches zero aria-expanded observers; resize to <1024px connects, coalesces via rAF, and resize back disconnects
  {
    const mq = createMediaQueryHarness(false)
    const raf = createRafHarness()
    const observers = []
    let infoSheetPresent = false
    const mockBody = {
      tagName: 'BODY',
      appendChild() {},
    }

    globalThis.window = {
      matchMedia: (q) => {
        assert.equal(q, '(max-width: 1023px)')
        return mq.mql
      },
    }
    globalThis.document = {
      body: mockBody,
      querySelector: (sel) => (sel === '[data-mobile-nav="info-sheet"]' && infoSheetPresent ? {} : null),
      createElement: () => ({
        type: '',
        dataset: {},
        innerHTML: '',
        textContent: '',
        title: '',
        setAttribute() {},
        appendChild() {},
        addEventListener() {},
        removeEventListener() {},
        remove() {},
      }),
    }
    globalThis.MutationObserver = class {
      constructor(cb) {
        this.cb = cb
        this.observed = []
        this.disconnected = 0
        observers.push(this)
      }
      observe(target, opts) {
        this.observed.push({ target, opts })
      }
      disconnect() {
        this.disconnected++
      }
    }

    const effects = []
    const states = []
    let stateIdx = 0
    const headerMod = loadClientModule(
      './client/MobileSessionHeader.js',
      {
        react: {
          useState: (init) => {
            const idx = stateIdx++
            states[idx] = typeof init === 'function' ? init() : init
            return [
              states[idx],
              (next) => {
                states[idx] = typeof next === 'function' ? next(states[idx]) : next
              },
            ]
          },
          useEffect: (fn) => {
            effects.push(fn)
          },
          useRef: (init) => ({ current: init }),
        },
        'react/jsx-runtime': makeJsxRuntime(),
        '@deepseek-ai/dsh-client-ui-primitives': {
          IconChevronLeftOutlineRegular: () => null,
          IconInfoOutlineRegular: () => null,
          IconPanelLeftOutlineRegular: () => null,
        },
      },
      {
        matchMedia: (q) => {
          assert.equal(q, '(max-width: 1023px)')
          return mq.mql
        },
      },
    )

    headerMod.MobileHeaderUtilities({ t: (k) => k })
    // Effect order in MobileHeaderUtilities: [0]=useSidebarTarget, [1]=legacy better-sidebar-close, [2]=aria-expanded sync
    assert.equal(effects.length, 3)
    const cleanup = effects[2]()
    assert.equal(observers.length, 0, 'MobileHeaderUtilities must not attach any document.body MutationObserver on desktop (>=1024px)')
    assert.equal(mq.listeners.size, 1)

    // Transition to mobile (<1024px) -> observer attaches
    mq.setMatches(true)
    assert.equal(observers.length, 1)
    assert.equal(observers[0].observed.length, 1)
    assert.equal(observers[0].observed[0].target, mockBody)

    // Coalesce burst mutations into one rAF
    infoSheetPresent = true
    observers[0].cb([])
    observers[0].cb([])
    assert.equal(raf.queue.size, 1, 'burst mutations must coalesce into one requestAnimationFrame')
    raf.flush()
    assert.equal(states[1], true, 'infoOpen state should update after rAF flushes')

    // Resize back to desktop (>=1024px) -> observer disconnects and pending rAF cancels
    observers[0].cb([])
    assert.equal(raf.queue.size, 1)
    mq.setMatches(false)
    assert.equal(observers[0].disconnected, 1)
    assert.equal(raf.queue.size, 0)
    assert.equal(raf.cancelled.length, 1)

    cleanup()
    assert.equal(mq.listeners.size, 0)
  }
})
