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
