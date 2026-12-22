import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ZenRemoteSettingsForm } from '../src/client-data/settings-form.ts'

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

function createHookHarness(t, entry, opts = {}) {
  const states = []
  const refs = []
  const effects = []
  const callbacks = []
  const memos = []
  const cleanups = []
  let hookIdx = 0
  let idSeq = 0
  let dirty = false
  let tree = null
  let mod
  const depsChanged = (prev, next) =>
    prev === undefined || next === undefined || prev.length !== next.length ||
    next.some((value, i) => !Object.is(value, prev[i]))
  function resetHooks() {
    hookIdx = 0
    idSeq = 0
    dirty = false
  }
  function runEffects() {
    for (let i = 0; i < effects.length; i++) {
      if (effects[i]?.shouldRun) {
        effects[i].shouldRun = false
        cleanups[i]?.()
        cleanups[i] = effects[i].fn()
      }
    }
  }
  const ButtonStub = (props) => ({ type: 'ButtonStub', props })
  const SwitchStub = (props) => ({ type: 'SwitchStub', props })
  const SettingsValueFieldStub = (props) => ({ type: 'SettingsValueFieldStub', props })
  const SettingsFormStub = (props) => ({ type: 'SettingsFormStub', props })
  const stubs = {
    react: {
      useId: () => `:r${idSeq++}:`,
      useState(init) {
        const i = hookIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        const setState = (next) => {
          const value = typeof next === 'function' ? next(states[i]) : next
          if (!Object.is(value, states[i])) {
            states[i] = value
            dirty = true
          }
        }
        return [states[i], setState]
      },
      useRef(init) {
        const i = hookIdx++
        if (!(i in refs)) refs[i] = { current: init }
        return refs[i]
      },
      useCallback(fn, deps) {
        const i = hookIdx++
        const prev = callbacks[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) callbacks[i] = { fn, deps }
        return callbacks[i].fn
      },
      useMemo(fn, deps) {
        const i = hookIdx++
        const prev = memos[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) memos[i] = { value: fn(), deps }
        return memos[i].value
      },
      useEffect(fn, deps) {
        const i = hookIdx++
        const prev = effects[i]
        const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
        effects[i] = { fn, deps, shouldRun }
      },
      useSyncExternalStore(_sub, getSnapshot) {
        return getSnapshot()
      },
    },
    ...opts.extraStubs,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: ButtonStub,
      Switch: SwitchStub,
      SettingsValueField: SettingsValueFieldStub,
      SettingsForm: SettingsFormStub,
      ...opts.primitives,
    },
  }
  const bundle = readFileSync(BUNDLE_PATH, 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    `return __localRequire(${JSON.stringify(entry)});`,
  )
  const win = {
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (id) => globalThis.clearInterval(id),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    confirm: () => true,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { reload() {} },
    addEventListener() {},
    removeEventListener() {},
    ...opts.window,
  }
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        mod = reg.factory((id) => stubs[id] ?? {})
      },
    },
    ...win,
  })
  const api = {
    ButtonStub,
    SwitchStub,
    render() {
      resetHooks()
      tree = opts.render(mod)
      runEffects()
      return tree
    },
    async settle(checks = 8) {
      for (let i = 0; i < checks; i++) {
        api.render()
        await new Promise((resolve) => setTimeout(resolve, 10))
        if (!dirty) break
      }
      api.render()
    },
    getTree: () => tree,
    isDirty: () => dirty,
    resetDirty: () => { dirty = false },
    dispose() {
      for (const cleanup of cleanups) cleanup?.()
    },
  }
  t.after(() => api.dispose())
  return api
}

function textOfNode(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOfNode).join('')
  if (node !== null && typeof node === 'object' && typeof node.type === 'function' && node.type.name === 'FormField') {
    return textOfNode(node.type(node.props))
  }
  if (node !== null && typeof node === 'object' && node.props?.children !== undefined) {
    return textOfNode(node.props.children)
  }
  return ''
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
  const mobileStates = [false, { label: 'Upload failed', detail: 'File exceeds limit' }, true, true]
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
  const errorText = collectNodes(errorStatus, (n) => n.props?.['data-mobile-nav'] === 'attach-error-text')[0]
  assert.ok(errorText, 'expected attach-error-text element')
  assert.equal(errorText.props.children, 'Upload failed')
  const dismissBtn = collectNodes(errorStatus, (n) => n.props?.['data-mobile-nav'] === 'attach-error-dismiss')[0]
  assert.equal(dismissBtn.type, 'button')
  assert.ok(typeof dismissBtn.props['aria-label'] === 'string' && dismissBtn.props['aria-label'].length > 0)
  dismissBtn.props.onClick()
  assert.equal(clearedError, true, 'dismiss button should clear attach error')
})

test('MobileAttachButton gates its subagent MutationObserver behind phoneViewport and still attaches on mobile', (t) => {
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

  function runSubagentEffect(phoneViewport) {
    const effects = []
    const observers = []
    let stateIdx = 0
    const states = [false, null, false, phoneViewport]
    globalThis.document = { body: {} }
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
    globalThis.window = {
      matchMedia: (q) => ({
        matches: q === '(max-width: 767px)' ? phoneViewport : false,
        addEventListener() {},
        removeEventListener() {},
      }),
    }
    const mod = loadClientModule('./client/MobileAttachButton.js', {
      react: {
        useRef: (init) => ({ current: init }),
        useState: () => [states[stateIdx++], () => {}],
        useEffect: (fn) => {
          effects.push(fn)
        },
      },
      'react/jsx-runtime': makeJsxRuntime(),
      '@deepseek-ai/dsh-client-ui-primitives': { IconPaperclipOutlineRegular: () => null },
    })
    const tree = mod.MobileAttachButton({
      t: (k) => k,
      sessionId: 's1',
      useInput: () => '',
      inputActions: {},
      useSessions: () => ({ origin: 'subagent' }),
    })
    return { tree, effects, observers }
  }

  // Desktop viewport (phoneViewport = false) with subagent row: no observer, returns null.
  {
    const { tree, effects, observers } = runSubagentEffect(false)
    assert.equal(observers.length, 0, 'effect setup must not construct a MutationObserver before the gate')
    const cleanup = effects[0]()
    assert.equal(cleanup, undefined, 'gated effect must return undefined')
    assert.equal(observers.length, 0, 'desktop subagent must create no MutationObserver')
    assert.equal(tree, null, 'desktop viewport still returns null')
  }

  // Mobile viewport (phoneViewport = true) with subagent row: observer attaches and disconnects on cleanup.
  {
    const { effects, observers } = runSubagentEffect(true)
    const cleanup = effects[0]()
    assert.equal(observers.length, 1, 'mobile subagent must attach one MutationObserver')
    assert.equal(observers[0].observed.length, 1)
    assert.equal(observers[0].observed[0].target, globalThis.document.body)
    cleanup()
    assert.equal(observers[0].disconnected, 1)
  }
})

test('composer CSS gives [data-mobile-nav="attach-error-dismiss"] a >=24x24px touch target inside the phone media query', async (t) => {
  const { COMPOSER_CSS } = await import('../src/client/styles/composer.css.ts')
  const phoneStart = COMPOSER_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart >= 0, 'expected @media (max-width: 767px) block in composer.css')
  let depth = 0
  let end = -1
  for (let i = COMPOSER_CSS.indexOf('{', phoneStart); i < COMPOSER_CSS.length; i++) {
    if (COMPOSER_CSS[i] === '{') depth++
    else if (COMPOSER_CSS[i] === '}') {
      depth--
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }
  assert.ok(end > phoneStart, 'expected closed phone media block')
  const phoneBlock = COMPOSER_CSS.slice(phoneStart, end)
  assert.doesNotMatch(COMPOSER_CSS.slice(0, phoneStart), /\[data-mobile-nav="attach-error-dismiss"\]/)
  const rule = /\[data-mobile-nav="attach-error-dismiss"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(rule, 'attach-error-dismiss rule must live inside the phone media query')
  const body = rule[1]
  const minWidth = Number(/min-width:\s*(\d+(?:\.\d+)?)px/.exec(body)?.[1])
  const minHeight = Number(/min-height:\s*(\d+(?:\.\d+)?)px/.exec(body)?.[1])
  assert.ok(minWidth >= 24, `attach-error-dismiss min-width must be >=24px, got ${minWidth}`)
  assert.ok(minHeight >= 24, `attach-error-dismiss min-height must be >=24px, got ${minHeight}`)
  assert.match(body, /display:\s*inline-flex;/)
  assert.match(body, /align-items:\s*center;/)
  assert.match(body, /justify-content:\s*center;/)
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
  const mockExplorerCol = {}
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
    querySelector: (sel) => (
      sel === '[data-mobile-nav="frame"]'
        ? mockFrame
        : sel === '[data-aionui-explorer-col]'
          ? mockExplorerCol
          : null
    ),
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
  assert.equal(filesBtn.props['aria-expanded'], false, 'open drawer hides the explorer sheet')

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

test('SettingsSection keeps form-level peer join failures off input aria-invalid and marks only field-level offenders', async (t) => {
  const savedDocument = globalThis.document
  const savedFetch = globalThis.fetch
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedFetch === undefined) delete globalThis.fetch
    else globalThis.fetch = savedFetch
  })

  let joinError = { status: 429, code: 'rate-limited' }
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
    body: {},
  }
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/peer/join')) {
      return new Response(JSON.stringify({ ok: false, error: { code: joinError.code } }), { status: joinError.status })
    }
    if (target.endsWith('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        gateway: { devices: [] },
        config: { values: { role: 'peer' }, sources: {} },
      }), { status: 200 })
    }
    if (target.endsWith('/admin/plugin-bridge')) {
      return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
    }
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({ configured: false }), { status: 200 })
    }
    if (target.endsWith('/client/telemetry-preview')) {
      return new Response(JSON.stringify({ ok: false }), { status: 403 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const rowValue = { role: 'peer' }
  const form = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const h = createHookHarness(t, './client/settings/SettingsSection.js', {
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })

  const peerFields = () => {
    const tree = h.getTree()
    return {
      input: collectNodes(tree, (n) => n.props?.id === 'zr-settings-peer-input')[0],
      email: collectNodes(tree, (n) => n.props?.id === 'zr-settings-peer-email')[0],
      password: collectNodes(tree, (n) => n.props?.id === 'zr-settings-peer-password')[0],
    }
  }
  const alertText = () => textOfNode(
    collectNodes(
      h.getTree(),
      (n) => n.props?.id !== undefined && (
        n.props?.role === 'alert' || (typeof n.type === 'function' && n.type.name === 'FormError')
      ),
    ),
  )
  const joinButton = () => collectNodes(
    h.getTree(),
    (n) => n.type === h.ButtonStub && textOfNode(n).includes('wizard.peer.requestJoin'),
  )[0]

  await h.settle()
  // Switch to gateway mode and fill all three fields so validation passes client-side.
  const gatewayRadio = collectNodes(h.getTree(), (n) => n.type === 'input' && n.props?.type === 'radio')[1]
  gatewayRadio.props.onChange()
  await h.settle()
  collectNodes(h.getTree(), (n) => n.props?.id === 'zr-settings-peer-input')[0]
    .props.onChange({ currentTarget: { value: 'http://192.168.1.10:19393' } })
  await h.settle()
  collectNodes(h.getTree(), (n) => n.props?.id === 'zr-settings-peer-email')[0]
    .props.onChange({ currentTarget: { value: 'owner@example.com' } })
  await h.settle()
  collectNodes(h.getTree(), (n) => n.props?.id === 'zr-settings-peer-password')[0]
    .props.onChange({ currentTarget: { value: 'secret' } })
  await h.settle()

  // Form-level failure: alert speaks, no input is marked invalid.
  joinError = { status: 429, code: 'rate-limited' }
  joinButton().props.onClick()
  await h.settle()
  assert.match(alertText(), /wizard\.peer\.joinRateLimited/)
  {
    const fields = peerFields()
    assert.equal(fields.input.props['aria-invalid'], undefined, 'rate-limited must not mark input invalid')
    assert.equal(fields.email.props['aria-invalid'], undefined, 'rate-limited must not mark email invalid')
    assert.equal(fields.password.props['aria-invalid'], undefined, 'rate-limited must not mark password invalid')
  }

  // Gateway URL validation failure: only the URL input is invalid.
  joinError = { status: 400, code: 'invalid-invite' }
  joinButton().props.onClick()
  await h.settle()
  assert.match(alertText(), /wizard\.peer\.joinGatewayInvalid/)
  {
    const fields = peerFields()
    assert.equal(fields.input.props['aria-invalid'], true, 'invalid gateway URL marks only the URL input')
    assert.equal(fields.email.props['aria-invalid'], undefined)
    assert.equal(fields.password.props['aria-invalid'], undefined)
  }

  // Credential failure: email + password are invalid, URL stays valid.
  joinError = { status: 401, code: 'auth-failed' }
  joinButton().props.onClick()
  await h.settle()
  assert.match(alertText(), /wizard\.peer\.joinAuthFailed/)
  {
    const fields = peerFields()
    assert.equal(fields.input.props['aria-invalid'], undefined)
    assert.equal(fields.email.props['aria-invalid'], true)
    assert.equal(fields.password.props['aria-invalid'], true)
  }
})

test('MobileNavOverlay preview-full toggle re-syncs aria-expanded when the host removes data-mobile-preview-full without childList changes', (t) => {
  const savedWindow = globalThis.window
  const savedDocument = globalThis.document
  const savedMutationObserver = globalThis.MutationObserver
  const savedRAF = globalThis.requestAnimationFrame
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
    if (savedMutationObserver === undefined) delete globalThis.MutationObserver
    else globalThis.MutationObserver = savedMutationObserver
    if (savedRAF === undefined) delete globalThis.requestAnimationFrame
    else globalThis.requestAnimationFrame = savedRAF
  })

  function runPreviewToggleEffect({ mobile }) {
    const frameAttrs = new Set()
    const frame = {
      hasAttribute: (name) => frameAttrs.has(name),
      toggleAttribute(name) {
        if (frameAttrs.has(name)) {
          frameAttrs.delete(name)
          return false
        }
        frameAttrs.add(name)
        return true
      },
      removeAttribute: (name) => frameAttrs.delete(name),
      setAttribute: (name) => frameAttrs.add(name),
    }
    const buttons = []
    const col = {
      children: [],
      appendChild(el) {
        el.parentElement = col
        col.children.push(el)
      },
    }
    const observers = []
    const effects = []
    let stateIdx = 0
    globalThis.document = {
      body: { tagName: 'BODY' },
      documentElement: { dataset: {} },
      querySelector: (sel) => {
        if (sel === '[data-shell-overlay]') return { parentElement: frame }
        if (sel === '[data-aionui-preview-col]') return col
        return null
      },
      createElement: (tag) => {
        const attrs = new Map()
        const listeners = new Map()
        const el = {
          tag,
          dataset: {},
          innerHTML: '',
          parentElement: null,
          setAttribute(name, value) { attrs.set(name, String(value)) },
          getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
          hasAttribute: (name) => attrs.has(name),
          addEventListener(type, fn) { listeners.set(type, fn) },
          click() { listeners.get('click')?.() },
          remove() { this.removed = true },
        }
        buttons.push(el)
        return el
      },
      addEventListener() {},
      removeEventListener() {},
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
    globalThis.requestAnimationFrame = (cb) => {
      cb(0)
      return 1
    }
    const matchMedia = (q) => ({
      matches: q === '(min-width: 768px) and (max-width: 1023px)'
        ? false
        : q === '(max-width: 1023px)'
          ? mobile
          : false,
      addEventListener() {},
      removeEventListener() {},
    })
    globalThis.window = {
      matchMedia,
      addEventListener() {},
      removeEventListener() {},
    }
    const states = [mobile, false, false, false, false]
    const mod = loadClientModule(
      './client/MobileNavOverlay.js',
      {
        react: {
          useState: () => [states[stateIdx++], () => {}],
          useEffect: (fn) => { effects.push(fn) },
          useLayoutEffect: () => {},
          useRef: (init) => ({ current: init }),
        },
        'react/jsx-runtime': makeJsxRuntime(),
        '@deepseek-ai/dsh-client-ui-primitives': { IconPanelLeftOutlineRegular: () => null },
      },
      { matchMedia },
    )
    mod.MobileNavOverlay({ toggleSidebar: () => {}, t: (k) => k })
    const cleanups = effects.map((fn) => fn())
    return { frameAttrs, frame, buttons, observers, cleanups }
  }

  // Mobile: observing preview-full attribute changes and re-syncing on external collapse.
  {
    const { frameAttrs, frame, buttons, observers, cleanups } = runPreviewToggleEffect({ mobile: true })
    const previewObserver = observers.find((o) =>
      o.observed.some((entry) => entry.opts?.attributeFilter?.includes('data-mobile-preview-full')),
    )
    assert.ok(previewObserver, 'preview toggle must observe data-mobile-preview-full attribute changes')
    assert.ok(buttons.length > 0, 'preview fullscreen toggle button should be created')
    const button = buttons[0]
    assert.equal(button.parentElement, globalThis.document.querySelector('[data-aionui-preview-col]'))
    assert.equal(button.getAttribute('aria-expanded'), 'false')

    // Open fullscreen via the button, then simulate the host collapsing
    // fullscreen by only removing the attribute (no childList mutation).
    button.click()
    assert.equal(frameAttrs.has('data-mobile-preview-full'), true)
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    frame.removeAttribute('data-mobile-preview-full')
    previewObserver.cb([{ type: 'attributes', attributeName: 'data-mobile-preview-full', target: frame }])
    assert.equal(button.getAttribute('aria-expanded'), 'false', 'external collapse must reset aria-expanded')

    // Re-open reuses the same button node and reports true again.
    frame.setAttribute('data-mobile-preview-full')
    previewObserver.cb([{ type: 'attributes', attributeName: 'data-mobile-preview-full', target: frame }])
    assert.equal(button.getAttribute('aria-expanded'), 'true')
    for (const cleanup of cleanups) cleanup?.()
  }

  // Desktop (>=1024px): no observer is attached at all.
  {
    const { observers } = runPreviewToggleEffect({ mobile: false })
    assert.equal(observers.length, 0, 'desktop must attach zero preview MutationObservers')
  }
})

test('MobileNavToggle Files button reports false when the explorer column is missing or covered by the preview sheet', (t) => {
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

  function mountToggle({ attrs, hasExplorerCol }) {
    const frameAttrs = new Set(attrs)
    const frame = { hasAttribute: (name) => frameAttrs.has(name) }
    const queue = []
    globalThis.requestAnimationFrame = (cb) => {
      queue.push(cb)
      return queue.length
    }
    globalThis.cancelAnimationFrame = () => {}
    const observers = []
    globalThis.MutationObserver = class {
      constructor(cb) {
        this.cb = cb
        this.observed = []
        observers.push(this)
      }
      observe(target, opts) {
        this.observed.push({ target, opts })
      }
      disconnect() {}
    }
    const matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    globalThis.window = { matchMedia }
    globalThis.document = {
      body: {},
      querySelector: (sel) => {
        if (sel === '[data-mobile-nav="frame"]') return frame
        if (sel === '[data-aionui-explorer-col]') return hasExplorerCol ? {} : null
        return null
      },
    }
    let state
    const effects = []
    const mod = loadClientModule(
      './client/MobileNavToggle.js',
      {
        react: {
          useState: (init) => {
            state = typeof init === 'function' ? init() : init
            return [state, (next) => { state = typeof next === 'function' ? next(state) : next }]
          },
          useEffect: (fn) => { effects.push(fn) },
        },
        'react/jsx-runtime': makeJsxRuntime(),
        '@deepseek-ai/dsh-client-ui-primitives': {
          IconFolderOpenOutlineRegular: () => null,
          IconPanelLeftOutlineRegular: () => null,
        },
      },
      { matchMedia },
    )
    mod.MobileNavToggle({ toggleSidebar: () => {}, t: (k) => k })
    for (const fn of effects) fn()
    const tree = mod.MobileNavToggle({ toggleSidebar: () => {}, t: (k) => k })
    const filesBtn = collectNodes(tree, (n) => n.props?.['data-mobile-nav'] === 'files')[0]
    return {
      observers,
      flush() {
        const entries = queue.splice(0)
        for (const cb of entries) cb(0)
      },
      filesExpanded: () => filesBtn.props['aria-expanded'],
      getState: () => state,
    }
  }

  // 1. Host never mounted the explorer column: marker alone must not report true.
  {
    const h = mountToggle({ attrs: ['data-sidebar-collapsed', 'data-aionui-explorer-open'], hasExplorerCol: false })
    assert.equal(h.filesExpanded(), false, 'missing [data-aionui-explorer-col] must report aria-expanded=false')
  }

  // 2. Explorer column present and open while drawer stays collapsed -> true.
  {
    const h = mountToggle({ attrs: ['data-sidebar-collapsed', 'data-aionui-explorer-open'], hasExplorerCol: true })
    assert.equal(h.filesExpanded(), true)
    assert.ok(
      h.observers[0].observed[0].opts.attributeFilter.includes('data-aionui-preview-open'),
      'toggle observer must watch data-aionui-preview-open so preview-cover updates aria-expanded',
    )
  }

  // 3. Preview sheet covers the explorer column -> false, and mutation sync keeps it false.
  {
    const h = mountToggle({
      attrs: ['data-sidebar-collapsed', 'data-aionui-explorer-open', 'data-aionui-preview-open'],
      hasExplorerCol: true,
    })
    assert.equal(h.filesExpanded(), false, 'preview-open hides the explorer sheet and must report false')
    h.observers[0].cb([])
    h.flush()
    assert.equal(h.getState().explorerOpen, false)
  }

  // 4. Drawer open hides both sheets (compat.css) -> false.
  {
    const h = mountToggle({
      attrs: ['data-aionui-explorer-open'],
      hasExplorerCol: true,
    })
    assert.equal(h.filesExpanded(), false, 'open drawer yields the explorer sheet and must report false')
  }
})
