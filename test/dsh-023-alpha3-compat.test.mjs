import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { COMPAT_CSS } from '../src/client/styles/compat.css.ts'
import { COMPOSER_CSS } from '../src/client/styles/composer.css.ts'
import { HEADER_CSS } from '../src/client/styles/header.css.ts'
import { INFO_CSS } from '../src/client/styles/info.css.ts'

const ROOT = join(import.meta.dirname, '..')

test('D23-a3 manifest: peerDependencies.react admits React 18 and 19 and engines.dsh admits 0.3.0-alpha.1', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.match(pkg.peerDependencies.react, /\^18\.2\.0/)
  assert.match(pkg.peerDependencies.react, /\^19\.0\.0/)
  assert.equal(pkg.engines.dsh, '>=0.2.1-alpha.2 <0.4.0-0')
  assert.match(pkg.peerDependencies['@deepseek-ai/dsh-session'], /\^0\.3\.0-alpha\.1/)
})

test('D23-a3 module loader: lib/client.js registers via __ModuleLoader__.load and requires only platform externals', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const registrations = []
  const platformModules = new Set([
    'react',
    'react/jsx-runtime',
    'react-dom',
    'react-dom/client',
    '@deepseek-ai/cordis',
    'zod',
    '@tanstack/react-virtual',
    '@deepseek-ai/dsh-client-store',
    '@deepseek-ai/dsh-client-ui-slots',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-dockkit',
  ])

  const windowStub = {
    __ModuleLoader__: {
      load(reg) {
        registrations.push(reg)
      },
    },
  }
  const fn = new Function('window', bundle)
  fn(windowStub)

  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, 'dsh-zen-remote')
  assert.equal(typeof registrations[0].factory, 'function')

  const externals = [...new Set([...bundle.matchAll(/require\("([^"]+)"\)/g)].map((m) => m[1]).filter((x) => !x.startsWith('.')))]
  assert.ok(externals.length > 0)
  for (const spec of externals) {
    assert.ok(platformModules.has(spec), `external "${spec}" must be in DSH 0.2.3-alpha.3 PLATFORM_MODULES`)
  }
})

test('D23-a3 list-item roots: header, info, composer, and compat CSS cover [data-slot-item] without breaking legacy DOM', () => {
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.actions"\] > :not\(\[data-slot-item\]\)/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.actions"\] > \[data-slot-item\] > \*/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.utilities"\] > :not\(\[data-slot-item\]\)/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.utilities"\] > \[data-slot-item\] > \*/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.actions"\] \[data-team-action\]:has\(> button\[class\$="_trigger"\]\)/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.actions"\] \[data-mobile-nav="header-back"\]/)
  assert.match(HEADER_CSS, /\[data-slot="conversation\.session\.header\.utilities"\] \[data-mobile-nav="header-info"\]/)

  assert.match(INFO_CSS, /\[data-slot="conversation\.session\.header\.utilities"\] \[data-mobile-nav="info-layer"\]/)

  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.input\.right"\] > :not\(\[data-slot-item\]\)/)
  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.input\.right"\] > \[data-slot-item\] > \*/)
  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.input\.dock"\]:has\(\[data-queue-dock\], \[data-mobile-nav="attach-chips"\], \[data-testid="todo-panel"\], \[data-goal-bar\]\)/)
  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.input\.dock"\] \[data-queue-dock\] > \*/)
  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.composer\.dock"\] > \[data-slot-item\] > \[class\$="_root"\]/)
  assert.match(COMPOSER_CSS, /\[data-slot="conversation\.composer\.dock"\] > \[data-slot-item\] > \[data-composer-stat\]/)

  assert.match(COMPAT_CSS, /\[data-slot="conversation\.composer\.dock"\] :is\(\[data-composer-stat\], \[data-composer-stats\]\)/)
})

test('D23-a3 WizardCard: uses React 19 compatible useRef initializer', () => {
  const src = readFileSync(join(ROOT, 'src', 'client', 'wizard', 'WizardCard.tsx'), 'utf8')
  assert.doesNotMatch(src, /useRef<[^>]+>\(\s*\)/)
  assert.match(src, /useRef<ReturnType<typeof setTimeout> \| undefined>\(undefined\)/)
})

test('D23-a3 MobileHomeChips: scanHarvestFrom unwraps [data-slot-item] roots and skips dialog/self entries', async (t) => {
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedGetCS = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', savedDoc)
    if (savedGetCS === undefined) delete globalThis.getComputedStyle
    else Object.defineProperty(globalThis, 'getComputedStyle', savedGetCS)
  })

  const makeEl = (tag, attrs = {}, text = '') => {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children: [],
      textContent: text,
      parentElement: null,
      hasAttribute(k) { return k in this.attrs },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      removeAttribute(k) { delete this.attrs[k] },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c },
      cloneNode() { return makeEl(this.tagName, this.attrs, this.textContent) },
      matches(sel) {
        if (sel === 'button, a[href]') return this.tagName === 'BUTTON' || (this.tagName === 'A' && 'href' in this.attrs)
        return false
      },
      querySelector(sel) {
        for (const c of this.children) {
          if (sel === '[data-mobile-nav]' && 'data-mobile-nav' in c.attrs) return c
          if (sel === 'button, a[href]' && c.matches(sel)) return c
          if (sel === 'svg' && c.tagName === 'SVG') return c
          const nested = c.querySelector(sel)
          if (nested) return nested
        }
        return null
      },
      querySelectorAll: () => [],
      get innerHTML() { return `<${this.tagName.toLowerCase()} />` },
    }
    return el
  }

  globalThis.getComputedStyle = (el) => ({ position: el.attrs['data-fixed'] ? 'fixed' : 'static' })
  globalThis.document = {
    createElement: (tag) => makeEl(tag),
    querySelector: () => null,
  }

  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const stubs = {
    react: { useEffect() {}, useState: (init) => [typeof init === 'function' ? init() : init, () => {}] },
    'react/jsx-runtime': { jsx() {}, jsxs() {}, Fragment: Symbol('Fragment') },
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return __localRequire("./client/MobileHomeChips.js");',
  )
  let chipsMod
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        chipsMod = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })
  const { scanHarvestFrom } = chipsMod
  const slotContainer = makeEl('div', { 'data-slot': 'sidebar.footer.action' })

  // 1. Our own entry wrapped in [data-slot-item] — skipped
  const selfItem = makeEl('div', { 'data-slot-item': '' })
  selfItem.appendChild(makeEl('button', { 'data-mobile-nav': 'drawer-footer-log' }, 'Session log'))
  slotContainer.appendChild(selfItem)

  // 2. Third-party Fragment (button + fixed dialog) wrapped in [data-slot-item]
  const pluginItem = makeEl('div', { 'data-slot-item': '' })
  const pluginBtn = makeEl('button', {}, 'Schedules')
  pluginBtn.appendChild(makeEl('svg'))
  const pluginDialog = makeEl('div', { role: 'dialog', 'data-fixed': '1' })
  pluginDialog.appendChild(makeEl('button', {}, '+ New schedule'))
  pluginItem.appendChild(pluginBtn)
  pluginItem.appendChild(pluginDialog)
  slotContainer.appendChild(pluginItem)

  const harvested = scanHarvestFrom(slotContainer)
  assert.equal(harvested.length, 1)
  assert.equal(harvested[0].name, 'Schedules')
  assert.equal(harvested[0].el, pluginBtn)
})

test('D23-a3 MobileAttachButton: findHostFileInput locates composer host file input and subagent delegates click when enabled', async (t) => {
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', savedDoc)
    if (savedMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', savedMo)
  })

  const makeEl = (tag, attrs = {}) => {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children: [],
      parentElement: null,
      disabled: Boolean(attrs.disabled),
      clicks: 0,
      click() { this.clicks += 1 },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c },
      closest(sel) {
        let cur = this
        while (cur !== null) {
          if (sel === '[data-slot="conversation.composer.bar"]' && cur.attrs['data-slot'] === 'conversation.composer.bar') return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(sel) {
        for (const c of this.children) {
          if (sel === '[class$="_tools"] > input[type="file"]' && (this.attrs.class ?? '').endsWith('_tools') && c.tagName === 'INPUT' && c.attrs.type === 'file') {
            return c
          }
          const nested = c.querySelector(sel)
          if (nested) return nested
        }
        return null
      },
    }
    return el
  }

  const bar = makeEl('div', { 'data-slot': 'conversation.composer.bar' })
  const tools = makeEl('div', { class: 'abc_tools' })
  const hostInput = makeEl('input', { type: 'file', accept: 'image/png,image/jpeg' })
  const leftSlot = makeEl('div', { 'data-slot': 'conversation.input.left' })
  const anchor = makeEl('span', { 'data-mobile-nav': 'attach-anchor' })
  tools.appendChild(hostInput)
  leftSlot.appendChild(anchor)
  tools.appendChild(leftSlot)
  bar.appendChild(tools)

  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return __localRequire("./client/MobileAttachButton.js");',
  )
  let attachMod
  const effects = []
  let stateReady = false
  let stateCall = 0
  const jsxNodes = []
  const stubs = {
    react: {
      useRef: (init) => ({ current: init === null ? anchor : init }),
      useState: (init) => {
        const idx = stateCall++
        return [
          idx === 2 ? stateReady : (typeof init === 'function' ? init() : init),
          (next) => { if (idx === 2 && typeof next === 'boolean') stateReady = next },
        ]
      },
      useEffect: (fn) => { effects.push(fn) },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => { const n = { type, props }; jsxNodes.push(n); return n },
      jsxs: (type, props) => { const n = { type, props }; jsxNodes.push(n); return n },
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': { IconPaperclipOutlineRegular: () => null },
  }
  globalThis.document = { body: bar }
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }

  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        attachMod = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })

  assert.equal(attachMod.findHostFileInput(anchor), hostInput)

  const renderSubagent = () => {
    jsxNodes.length = 0
    effects.length = 0
    stateCall = 0
    return attachMod.MobileAttachButton({
      t: (k) => k,
      sessionId: 'sub-1',
      useInput: (sel) => sel({ draft: '' }),
      inputActions: { setDraft() {} },
      useSessions: (sel) => sel({ byId: { 'sub-1': { origin: 'subagent' } } }),
    })
  }

  // First render runs effect: hostInput is enabled → stateReady becomes true.
  renderSubagent()
  const cleanup = effects[0]()
  assert.equal(stateReady, true)
  renderSubagent()
  const attachBtn = jsxNodes.find((n) => n.type === 'button' && n.props['data-mobile-nav'] === 'attach')
  assert.ok(attachBtn, 'continuable subagent renders attach button when host image input is enabled')
  attachBtn.props.onClick()
  assert.equal(hostInput.clicks, 1, 'clicking attach button delegates directly to host image picker')

  // Disabled host input (e.g. non-continuable subagent) hides the button.
  hostInput.disabled = true
  renderSubagent()
  effects[0]()
  assert.equal(stateReady, false)
  renderSubagent()
  const hiddenBtn = jsxNodes.find((n) => n.type === 'button' && n.props['data-mobile-nav'] === 'attach')
  assert.equal(hiddenBtn, undefined)
  cleanup?.()
})

test('MobileHomeChips: scanPanelListFrom harvests panel rows, excludes More/unpin/trailing, falls back to aria-label, and orders panel chips first', async (t) => {
  const savedDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedGetCS = Object.getOwnPropertyDescriptor(globalThis, 'getComputedStyle')
  const savedMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  t.after(() => {
    if (savedDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', savedDoc)
    if (savedGetCS === undefined) delete globalThis.getComputedStyle
    else Object.defineProperty(globalThis, 'getComputedStyle', savedGetCS)
    if (savedMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', savedMo)
  })

  const matchesSelector = (el, sel) => {
    const cls = el.attrs.class ?? ''
    if (sel === 'button, a[href]') return el.tagName === 'BUTTON' || (el.tagName === 'A' && 'href' in el.attrs)
    if (sel === 'button[class$="_panelRow"]') {
      return el.tagName === 'BUTTON' && cls.split(/\s+/).some((c) => c.endsWith('_panelRow'))
    }
    if (sel === '[class$="_panelTitle"]') {
      return cls.endsWith('_panelTitle')
    }
    if (sel === ':is([class$="_panelTitle"], [class*="_panelTitle "])') {
      return cls.endsWith('_panelTitle') || cls.includes('_panelTitle ')
    }
    if (sel === '[class$="_panelGlyph"]') return cls.split(/\s+/).some((c) => c.endsWith('_panelGlyph'))
    if (sel === '[class$="_moreAnchor"]') return cls.split(/\s+/).some((c) => c.endsWith('_moreAnchor'))
    if (sel === '[data-mobile-nav]') return 'data-mobile-nav' in el.attrs
    if (sel === '[id]') return 'id' in el.attrs
    if (sel === 'svg') return el.tagName === 'SVG'
    return false
  }

  const serializeNode = (node) => {
    const tag = node.tagName.toLowerCase()
    const attrStr = Object.entries(node.attrs)
      .map(([k, v]) => ` ${k}="${String(v)}"`)
      .join('')
    return `<${tag}${attrStr}>${node.children.map(serializeNode).join('')}${node.textContent}</${tag}>`
  }

  const makeEl = (tag, attrs = {}, text = '') => {
    const el = {
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children: [],
      textContent: text,
      parentElement: null,
      clicks: 0,
      click() { this.clicks += 1 },
      hasAttribute(k) { return k in this.attrs },
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
      removeAttribute(k) { delete this.attrs[k] },
      appendChild(c) { c.parentElement = this; this.children.push(c); return c },
      cloneNode(deep = false) {
        const copy = makeEl(this.tagName, this.attrs, this.textContent)
        if (deep) {
          for (const c of this.children) copy.appendChild(c.cloneNode(true))
        }
        return copy
      },
      matches(sel) { return matchesSelector(this, sel) },
      closest(sel) {
        let cur = this
        while (cur !== null) {
          if (matchesSelector(cur, sel)) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(sel) {
        for (const c of this.children) {
          if (matchesSelector(c, sel)) return c
          const nested = c.querySelector(sel)
          if (nested) return nested
        }
        return null
      },
      querySelectorAll(sel) {
        const out = []
        const walk = (node) => {
          for (const c of node.children) {
            if (matchesSelector(c, sel)) out.push(c)
            walk(c)
          }
        }
        walk(this)
        return out
      },
      get innerHTML() {
        return this.children.map(serializeNode).join('') + this.textContent
      },
    }
    return el
  }

  const nav = makeEl('nav', { class: 'SidebarRoot_panelList' })

  const entry1 = makeEl('div', { class: 'SidebarRoot_panelEntry' })
  const pluginsBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': '插件' })
  const pluginsGlyph = makeEl('span', { class: 'SidebarRoot_panelGlyph', 'aria-hidden': 'true' })
  pluginsGlyph.appendChild(makeEl('svg', { id: 'plug-svg' }))
  pluginsBtn.appendChild(pluginsGlyph)
  pluginsBtn.appendChild(makeEl('span', { class: 'SidebarRoot_panelTitle' }, '插件'))
  const unpinBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelUnpin', 'aria-label': 'Unpin' })
  entry1.appendChild(pluginsBtn)
  entry1.appendChild(unpinBtn)
  nav.appendChild(entry1)

  const entrySkill = makeEl('div', { class: 'SidebarRoot_panelEntry' })
  const skillBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': 'Skill / MCP' })
  const skillGlyph = makeEl('span', { class: 'SidebarRoot_panelGlyph', id: 'glyph-id', 'aria-hidden': 'true' })
  skillGlyph.appendChild(makeEl('span', {
    id: 'skv-icon-id',
    class: 'SKV_panelIcon SKV_panelIconMerged',
    style: 'width: 16px; height: 16px',
  }))
  skillBtn.appendChild(skillGlyph)
  skillBtn.appendChild(makeEl('span', { class: 'SidebarRoot_panelTitle' }, 'Skill / MCP'))
  entrySkill.appendChild(skillBtn)
  nav.appendChild(entrySkill)

  // Empty _panelGlyph + trailing SVG/badge must NOT steal trailing icon.
  const entry2 = makeEl('div', { class: 'SidebarRoot_panelEntry' })
  const autoBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': '自动化任务' })
  autoBtn.appendChild(makeEl('span', { class: 'SidebarRoot_panelGlyph', 'aria-hidden': 'true' }))
  autoBtn.appendChild(makeEl('span', { class: 'SidebarRoot_panelTitle' }, '自动化任务'))
  const trailingSpan = makeEl('span', { class: 'SidebarRoot_panelTrailing' }, '3')
  trailingSpan.appendChild(makeEl('svg'))
  autoBtn.appendChild(trailingSpan)
  entry2.appendChild(autoBtn)
  nav.appendChild(entry2)

  // Collapsed rail entry without _panelGlyph: falls back to aria-label & direct svg.
  const entry3 = makeEl('div', { class: 'SidebarRoot_panelEntry' })
  const marketBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': '插件市场' })
  marketBtn.appendChild(makeEl('svg'))
  entry3.appendChild(marketBtn)
  nav.appendChild(entry3)

  // 0.3.0-alpha.1 multi-class panelTitle (`clsx(css.panelTitle, css.wide)`) without aria-label
  const entry4 = makeEl('div', { class: 'SidebarRoot_panelEntry' })
  const widePanelBtn = makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow' })
  const wideGlyph = makeEl('span', { class: 'SidebarRoot_panelGlyph', 'aria-hidden': 'true' })
  wideGlyph.appendChild(makeEl('svg'))
  widePanelBtn.appendChild(wideGlyph)
  widePanelBtn.appendChild(makeEl('span', { class: 'SidebarRoot_panelTitle SidebarRoot_wide' }, '工作台'))
  entry4.appendChild(widePanelBtn)
  nav.appendChild(entry4)

  // More menu anchor and bare aria-haspopup="menu" button must both be skipped.
  const moreAnchor = makeEl('div', { class: 'SidebarRoot_moreAnchor' })
  moreAnchor.appendChild(makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': '更多', 'aria-haspopup': 'menu' }))
  nav.appendChild(moreAnchor)
  nav.appendChild(makeEl('button', { type: 'button', class: 'SidebarRoot_panelRow', 'aria-label': 'More', 'aria-haspopup': 'menu' }))

  const footerSlot = makeEl('div', { 'data-slot': 'sidebar.footer.action' })
  const footerBtn = makeEl('button', {}, 'Schedules')
  footerBtn.appendChild(makeEl('svg'))
  footerSlot.appendChild(footerBtn)

  globalThis.getComputedStyle = () => ({ position: 'static' })
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  globalThis.document = {
    body: makeEl('body'),
    createElement: (tag) => makeEl(tag),
    querySelector(sel) {
      if (sel === 'nav[class$="_panelList"]') return nav
      if (sel === '[data-slot="sidebar.footer.action"]') return footerSlot
      return null
    },
  }

  let harvestedState = []
  const effects = []
  const jsxNodes = []
  const recordJsx = (type, props) => {
    const node = { type, props }
    jsxNodes.push(node)
    return node
  }
  const stubs = {
    react: {
      useEffect(fn) { effects.push(fn) },
      useSyncExternalStore(_sub, getSnap) { return getSnap() },
      useState(init) {
        const val = typeof init === 'function' ? init() : init
        // Distinguish detected (Set) vs harvested (Array) state cleanly.
        if (Array.isArray(val)) {
          return [harvestedState, (updater) => {
            harvestedState = typeof updater === 'function' ? updater(harvestedState) : updater
          }]
        }
        return [val, () => {}]
      },
    },
    'react/jsx-runtime': { jsx: recordJsx, jsxs: recordJsx, Fragment: Symbol('Fragment') },
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }

  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return __localRequire("./client/MobileHomeChips.js");',
  )
  let chipsMod
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        chipsMod = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })

  const panels = chipsMod.scanPanelListFrom(nav)
  assert.deepEqual(panels.map((p) => p.name), ['插件', 'Skill / MCP', '自动化任务', '插件市场', '工作台'])
  assert.deepEqual(panels.map((p) => p.id), ['panel:插件', 'panel:Skill / MCP', 'panel:自动化任务', 'panel:插件市场', 'panel:工作台'])
  assert.deepEqual(panels.map((p) => p.kind), ['panel', 'panel', 'panel', 'panel', 'panel'])
  assert.deepEqual(panels.map((p) => p.el), [pluginsBtn, skillBtn, autoBtn, marketBtn, widePanelBtn])

  assert.match(panels[0].iconHtml, /^<svg/)
  assert.doesNotMatch(panels[0].iconHtml, /\bid=/)
  assert.match(panels[1].iconHtml, /SKV_panelIconMerged/)
  assert.match(panels[1].iconHtml, /width: 16px; height: 16px/)
  assert.doesNotMatch(panels[1].iconHtml, /\bid=/)
  assert.equal(panels[2].iconHtml, '')
  assert.match(panels[3].iconHtml, /^<svg/)

  // Render MobileHomeChips, run effects to populate harvested panels + footer, then re-render.
  chipsMod.MobileHomeChips({ t: (k) => k, sessionId: undefined, downloadSessionLog() {}, onOpenPanel: (start) => start(), onCustomize() {} })
  for (const fx of effects) fx()
  jsxNodes.length = 0
  let openedViaWrapper = 0
  chipsMod.MobileHomeChips({
    t: (k) => k,
    sessionId: undefined,
    downloadSessionLog() {},
    onOpenPanel: (start) => { openedViaWrapper += 1; start() },
    onCustomize() {},
  })

  const renderedChips = jsxNodes.filter((n) => n.type === 'button' && n.props['data-mobile-nav'] === 'chip')
  const labels = renderedChips.map((btn) => {
    const children = Array.isArray(btn.props.children) ? btn.props.children : [btn.props.children]
    const span = children.find((c) => c && typeof c === 'object' && c.type === 'span')
    return span?.props?.children
  })
  assert.deepEqual(labels, ['插件', 'Skill / MCP', '自动化任务', '插件市场', '工作台', 'Schedules'])

  renderedChips[0].props.onClick()
  assert.equal(openedViaWrapper, 1)
  assert.equal(pluginsBtn.clicks, 1)

  const homeSource = readFileSync(join(ROOT, 'src', 'client', 'MobileHome.tsx'), 'utf8')
  assert.match(homeSource, /onOpenPanel=\{enter\}/)
  assert.match(homeSource, /data-mobile-nav="hero-back"[\s\S]*?GO_HOME_EVENT/)
})

test('Mobile Settings (DSH 0.2.2+): applies safe-area insets without squeezing width or reparenting _header', () => {
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return { LAYOUT_CSS: __localRequire("./client/styles/layout.css.js").LAYOUT_CSS, MISC_CSS: __localRequire("./client/styles/misc.css.js").MISC_CSS };',
  )
  let styles
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        styles = reg.factory(() => ({}))
      },
    },
  })

  assert.match(
    styles.LAYOUT_CSS,
    /\[aria-modal="true"\]:not\(:has\(> :first-child > :last-child > button\)\):not\(\[data-mobile-nav="info-sheet"\]\):not\(\[data-mobile-nav="share-range-sheet"\]\):not\(\[data-shortcut-modal="settings"\]\)/,
  )
  assert.match(
    styles.MISC_CSS,
    /@media \(max-width: 767px\),\s*\(min-width: 768px\) and \(max-width: 1023px\) and \(max-height: 500px\) and \(orientation: landscape\) and \(pointer: coarse\) \{\s*\[data-shortcut-modal="settings"\]:has\(> \[class\$="_navTitle"\]\) \{[^}]*box-sizing: border-box !important;[^}]*width: 100% !important;[^}]*max-width: none !important;[^}]*padding-top: var\(--mnav-sat\) !important;[^}]*padding-bottom: var\(--mnav-sab\) !important;[^}]*padding-left: var\(--mnav-sal\) !important;[^}]*padding-right: var\(--mnav-sar\) !important;/,
  )
  assert.match(
    styles.MISC_CSS,
    /@media \(min-width: 768px\) and \(max-width: 1023px\)[\s\S]*?\[data-shortcut-modal="settings"\]:has\(> \[class\$="_navTitle"\]\) \{\s*max-height: min\(800px, calc\(100dvh - 24px - var\(--mnav-sat\) - var\(--mnav-sab\)\)\) !important;/,
  )

  const overlaySrc = readFileSync(join(ROOT, 'src', 'client', 'MobileNavOverlay.tsx'), 'utf8')
  assert.match(overlaySrc, /if \(dialog\.querySelector\(':scope > \[class\$="_navTitle"\]'\) !== null\) return/)
})

test('MobileHome: inline Zen badge resolution, cached harvested chips hydration, and workspace filter persistence', () => {
  const lsData = new Map()
  const mockStorage = {
    getItem: (k) => (lsData.has(k) ? lsData.get(k) : null),
    setItem: (k, v) => { lsData.set(k, String(v)) },
    removeItem: (k) => { lsData.delete(k) },
  }
  const origLs = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', { value: mockStorage, configurable: true })
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  globalThis.document = {
    body: {},
    querySelector: () => null,
  }
  const effects = []
  let chipState = []
  const stubs = {
    react: {
      useEffect(fn) { effects.push(fn) },
      useLayoutEffect() {},
      useMemo: (fn) => fn(),
      useRef: (v) => ({ current: v }),
      useState(init) {
        const val = typeof init === 'function' ? init() : init
        if (Array.isArray(val)) {
          chipState = val
          return [chipState, (u) => { chipState = typeof u === 'function' ? u(chipState) : u }]
        }
        return [val, () => {}]
      },
      useSyncExternalStore(_sub, getSnap) { return getSnap() },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  }

  try {
    const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
    const patched = bundle.replace(
      '__modules["client/index.js"](__localRequire, module, module.exports);',
      'return { home: __localRequire("./client/MobileHome.js"), chips: __localRequire("./client/MobileHomeChips.js"), nav: __localRequire("./client/nav-store.js"), cache: __localRequire("./client/session-list-cache.js") };',
    )
    let mods
    new Function('window', patched)({
      __ModuleLoader__: {
        load(reg) {
          mods = reg.factory((id) => stubs[id] ?? {})
        },
      },
    })

    // 1. Inline Zen badge SVG resolution
    assert.deepEqual(mods.home.resolveSiteIcon('/pwa/icons/icon.svg', 'https://example.com'), {
      href: 'https://example.com/pwa/icons/badge.svg',
      builtinBadge: true,
    })
    assert.deepEqual(mods.home.resolveSiteIcon('/custom-favicon.png', 'https://example.com'), {
      href: '/custom-favicon.png',
      builtinBadge: false,
    })

    // 2. Cached harvested chips hydrate before DOM panels mount and merge cleanly
    mods.chips.writeCachedHarvestedChips([
      { id: 'panel:插件', kind: 'panel', name: '插件', iconHtml: '<svg><path/></svg>', el: null },
    ])
    const cached = mods.chips.readCachedHarvestedChips()
    assert.equal(cached.length, 1)
    assert.equal(cached[0].el, null)
    assert.equal(cached[0].iconHtml, '<svg><path/></svg>')
    mods.chips.MobileHomeChips({ t: (k) => k, sessionId: undefined, downloadSessionLog() {}, onCustomize() {} })
    assert.equal(chipState.length, 1, 'cached chip renders on initial frame before MutationObserver runs')
    assert.equal(chipState[0].name, '插件')

    // 3. Workspace selection persists across store re-creation and clears title on 'all'
    assert.equal(mods.nav.readSavedWorkspace(), null)
    mods.nav.writeSavedWorkspace('ws-42')
    mods.nav.writeSavedWorkspaceTitle('Zen Repo')
    assert.equal(mods.nav.readSavedWorkspace(), 'ws-42')
    assert.equal(mods.nav.readSavedWorkspaceTitle(), 'Zen Repo')
    mods.nav.writeSavedWorkspace('all')
    assert.equal(mods.nav.readSavedWorkspace(), 'all')
    assert.equal(mods.nav.readSavedWorkspaceTitle(), undefined)

    // 4. SWR session-list cache persists up to MAX_CACHED_SESSION_ROWS and filters by workspace
    const oversized = Array.from({ length: 95 }, (_, idx) => ({
      id: `s-${idx}`,
      displayTitle: `Session ${idx}`,
      updatedAt: 1000 + idx,
      workspaceIds: idx % 2 === 0 ? ['ws-even'] : ['ws-odd'],
      ...(idx === 0 ? { dot: 'done', statusText: 'Done' } : {}),
    }))
    mods.cache.writeCachedSessionRows(oversized)
    const cachedSessions = mods.cache.readCachedSessionRows()
    assert.equal(cachedSessions.length, mods.cache.MAX_CACHED_SESSION_ROWS)
    assert.equal(cachedSessions[0].dot, 'done')
    assert.equal(cachedSessions[0].statusText, 'Done')
    assert.equal(mods.cache.filterCachedSessionRows(cachedSessions, 'ws-even').length, 40)
    mockStorage.setItem(mods.cache.SESSION_LIST_CACHE_KEY, JSON.stringify([
      { id: 'ok', displayTitle: 'Valid', updatedAt: 123, workspaceIds: ['ws-1', 99] },
      { id: '', displayTitle: 'Bad id', updatedAt: 1, workspaceIds: [] },
      { bad: true },
    ]))
    const sanitized = mods.cache.readCachedSessionRows()
    assert.equal(sanitized.length, 1)
    assert.deepEqual(sanitized[0].workspaceIds, ['ws-1'])

    // 5. Catalog readiness requires authoritative phase === 'ready' for both stores
    assert.equal(mods.cache.isLiveCatalogReady({
      sessionsPhase: 'pending',
      workspacesPhase: 'ready',
      sessionCount: 3,
      workspaceCount: 12,
    }), false, 'partial pending session/control frames must not evict cached list')
    assert.equal(mods.cache.isLiveCatalogReady({
      sessionsPhase: 'ready',
      workspacesPhase: 'pending',
      sessionCount: 185,
      workspaceCount: 12,
    }), false, 'partial pending workspace frames must not evict cached list')
    assert.equal(mods.cache.isLiveCatalogReady({
      sessionsPhase: 'ready',
      workspacesPhase: 'ready',
      sessionCount: 0,
      workspaceCount: 1,
    }), true, 'empty ready catalog transitions cleanly')
    assert.equal(mods.cache.isLiveCatalogReady({
      sessionsPhase: undefined,
      workspacesPhase: undefined,
      sessionCount: 2,
      workspaceCount: 1,
    }), true, 'legacy hosts without phase fall back to non-empty counts')
  } finally {
    if (origLs === undefined) delete globalThis.localStorage
    else Object.defineProperty(globalThis, 'localStorage', { value: origLs, configurable: true })
  }
})

test('inject.js: speculative t=0 /api/session/list prefetch rewrites rpcId once and bypasses filtered requests', async () => {
  const vm = await import('node:vm')
  const injectSrc = readFileSync(join(ROOT, 'pwa', 'inject.js'), 'utf8')
  const networkCalls = []
  let nextRespOk = true
  const fakeFetch = async (url, init) => {
    networkCalls.push({ url, method: init?.method, body: init?.body })
    if (!nextRespOk) return new Response('nope', { status: 500 })
    return new Response(JSON.stringify({
      type: 'server-response',
      rpcId: 'dsh-boot-prefetch-session-list',
      result: { ok: true, value: { items: [{ sessionId: 's-1' }] } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }
  const win = {
    location: { origin: 'https://d.example', pathname: '/' },
    fetch: fakeFetch,
    Response,
    URL,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    Notification: { permission: 'default' },
    navigator: { language: 'zh-CN' },
    document: {
      readyState: 'loading',
      documentElement: { getAttribute: () => null },
      head: { appendChild() {} },
      createElement: () => ({}),
      addEventListener() {},
      getElementById: () => null,
    },
    addEventListener() {},
    __DSH_PWA__: { lang: 'zh' },
  }
  const sandbox = { window: win, document: win.document, navigator: win.navigator, localStorage: win.localStorage, Response, URL, Date, Math, Object, JSON, Promise, setTimeout, clearTimeout, console }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })

  assert.equal(networkCalls.length, 1, 'boot immediately dispatches speculative POST /api/session/list')
  assert.equal(networkCalls[0].url, '/api/session/list')

  // Filtered request must not consume the prefetch
  const filteredRes = await win.fetch('/api/session/list', {
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'r-filtered', method: 'session/list', payload: { args: { _request: { limit: 5 } } } }),
  })
  assert.equal(networkCalls.length, 2, 'filtered query bypasses prefetch and hits network')
  assert.equal((await filteredRes.json()).rpcId, 'dsh-boot-prefetch-session-list')

  // Unfiltered startup query consumes prefetch once and rewrites rpcId
  const fastRes = await win.fetch('/api/session/list', {
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'dsh-real-rpc-99', method: 'session/list', payload: { args: { _request: {} } } }),
  })
  assert.equal(networkCalls.length, 2, 'consumed prefetched response without a new network call')
  const fastJson = await fastRes.json()
  assert.equal(fastJson.rpcId, 'dsh-real-rpc-99')
  assert.equal(fastJson.result.value.items[0].sessionId, 's-1')

  // Subsequent refresh after consumption goes to network normally
  await win.fetch('/api/session/list', {
    method: 'POST',
    body: JSON.stringify({ type: 'client-request', rpcId: 'dsh-real-rpc-100', method: 'session/list', payload: { args: { _request: {} } } }),
  })
  assert.equal(networkCalls.length, 3, 'second unfiltered request hits network after prefetch is consumed')
})

test('MobileHome: the connection banner follows catalog readiness and connectivity', async () => {
  const { en, zh } = await import('../src/client/locales.ts')

  assert.equal(typeof zh.connConnecting, 'string')
  assert.equal(typeof en.connConnecting, 'string')
  assert.ok(zh.loadingSessions && en.loadingSessions)

  // Verify resolveMobileConnectionBanner pure helper compiled into lib/client.js.
  const bundle = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return { home: __localRequire("./client/MobileHome.js") };',
  )
  let mods
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        mods = reg.factory(() => new Proxy({}, { get: () => () => null }))
      },
    },
  })
  assert.equal(typeof mods.home.resolveMobileConnectionBanner, 'function', 'MobileHome must export resolveMobileConnectionBanner')
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: 'connected', browserOffline: false, revalidationUnreachable: false, liveCatalogReady: true }), null)
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: 'connected', browserOffline: false, revalidationUnreachable: true, liveCatalogReady: true }), null)
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: 'connecting', browserOffline: false, revalidationUnreachable: false, liveCatalogReady: false }), 'connecting')
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: undefined, browserOffline: false, revalidationUnreachable: false, liveCatalogReady: false }), 'connecting')
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: 'disconnected', browserOffline: false, revalidationUnreachable: false, liveCatalogReady: true }), 'disconnected')
  assert.equal(mods.home.resolveMobileConnectionBanner({ connectionState: 'connected', browserOffline: true, revalidationUnreachable: false, liveCatalogReady: true }), 'offline')
})

async function launchFixture(standalone = false, overrides = {}) {
  const vm = await import('node:vm')
  const injectSrc = readFileSync(join(ROOT, 'pwa', 'inject.js'), 'utf8')
  const makeEl = (tag) => {
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      textContent: '',
      innerHTML: '',
      style: { cssText: '' },
      children: [],
      parentNode: null,
      attributes: {},
      listeners: {},
      get childElementCount() { return this.children.length },
      get firstElementChild() { return this.children[0] || null },
      appendChild(child) { child.parentNode = this; this.children.push(child); return child },
      remove() {
        if (!this.parentNode) return
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this)
        this.parentNode = null
      },
      setAttribute(k, v) { this.attributes[k] = String(v) },
      removeAttribute(k) { delete this.attributes[k] },
      getAttribute(k) { return this.attributes[k] ?? null },
      hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attributes, k) },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn) },
      querySelector(sel) {
        if (sel === '[data-mobile-nav="home"]') return this._findByAttr('data-mobile-nav', 'home')
        if (sel === '[data-mobile-nav="home-row"]') return this._findByAttr('data-mobile-nav', 'home-row')
        if (sel === '[data-mobile-nav="home-empty"]') return this._findByAttr('data-mobile-nav', 'home-empty')
        if (sel === '[data-mobile-nav="home-loading"]') return this._findByAttr('data-mobile-nav', 'home-loading')
        if (sel === '[data-dsh-boot]') return this.children.find((c) => c.hasAttribute('data-dsh-boot')) || null
        if (sel === '[data-act="retry"]') return this._findByAttr('data-act', 'retry')
        return null
      },
      _findByAttr(k, v) {
        for (const c of this.children) {
          if (c.getAttribute(k) === v) return c
          const nested = c._findByAttr?.(k, v)
          if (nested) return nested
        }
        return null
      },
    }
    return el
  }

  const body = makeEl('body')
  const boot = makeEl('div'); boot.id = 'dsh-zen-boot'
  const bootMsg = boot.appendChild(makeEl('div'))
  bootMsg.id = 'dsh-zen-boot-msg'
  bootMsg.textContent = 'Starting…'
  const retry = boot.appendChild(makeEl('button'))
  retry.setAttribute('data-act', 'retry')
  retry.hidden = true
  const root = makeEl('div'); root.id = 'root'
  body.appendChild(boot)
  body.appendChild(root)

  const findById = (node, id) => {
    if (node.id === id) return node
    for (const c of node.children) {
      const hit = findById(c, id)
      if (hit) return hit
    }
    return null
  }

  const winListeners = {}
  const swListeners = {}
  const timers = []
  const intervals = []
  const navigations = []
  const sessionStore = new Map()
  const win = {
    location: { origin: 'https://d.example', pathname: '/', replace: (url) => navigations.push(url) },
    matchMedia: (query) => ({ matches: query.includes('767px') }),
    fetch: async () => Response.json({
      type: 'server-response',
      result: { ok: true, value: { items: [
        { sessionId: 'allowed' }, { sessionId: 'other' }, { sessionId: 'child', origin: 'subagent' },
      ] } },
    }),
    Response,
    URL,
    localStorage: {
      getItem: (key) => key === 'dsh-mobile-nav.workspace' ? 'pinned' :
        JSON.stringify(['missing', 'allowed', 'child', 'other'].map((id) => ({
          id, displayTitle: '<b>' + id, workspaceIds: [id === 'other' ? 'second' : 'pinned'],
        }))),
      removeItem() {},
    },
    sessionStorage: {
      getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
      setItem: (k, v) => { sessionStore.set(k, String(v)) },
    },
    Notification: { permission: 'default' },
    navigator: {
      language: 'zh-CN',
      standalone,
      serviceWorker: {
        addEventListener: (t, fn) => { (swListeners[t] ||= []).push(fn) },
        register: async () => ({}),
        ready: Promise.resolve({}),
      },
    },
    document: {
      readyState: 'loading',
      documentElement: { getAttribute: () => null },
      head: makeEl('head'),
      body,
      createElement: (tag) => makeEl(tag),
      addEventListener(type, fn) { if (type === 'readystatechange') this.interactive = fn },
      getElementById: (id) => findById(body, id),
    },
    addEventListener: (t, fn) => { (winListeners[t] ||= []).push(fn) },
    removeEventListener: (t, fn) => { winListeners[t] = (winListeners[t] || []).filter((listener) => listener !== fn) },
    dispatchEvent: (ev) => { for (const fn of winListeners[ev.type] || []) fn(ev); return true },
    __DSH_PWA__: { lang: 'en', hosted: { routeId: 'r1' } },
    ...overrides,
  }

  const sandbox = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    localStorage: win.localStorage,
    sessionStorage: win.sessionStorage,
    location: win.location,
    CustomEvent: globalThis.CustomEvent,
    Response,
    URL,
    Date,
    Math,
    Object,
    JSON,
    Promise,
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return timers.length },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].cleared = true },
    setInterval: (fn, ms) => { const entry = { fn, ms, cleared: false }; intervals.push(entry); return intervals.length },
    clearInterval: (id) => { if (intervals[id - 1]) intervals[id - 1].cleared = true },
    console,
  }
  vm.runInNewContext(injectSrc, sandbox, { filename: 'inject.js' })
  win.__DSH_PWA__.startBootShell(boot)
  win.document.interactive()
  const transport = (phase) => win.dispatchEvent(new CustomEvent('dsh-pwa:connection-state', { detail: { phase } }))
  const revalidate = (status, reason) => {
    for (const fn of swListeners.message) fn({ data: { type: 'dsh-pwa-revalidation-status', status, reason } })
  }
  const advanceTo = (ms) => {
    for (const t of timers) {
      if (!t.cleared && t.ms <= ms) {
        t.cleared = true
        t.fn()
      }
    }
  }

  return { boot, bootMsg, retry, win, advanceTo, transport, revalidate, findById, body, root, navigations, swListeners, intervals, makeEl }
}

test('phone startup diagnostics omit page error text', async () => {
  const diagnostics = []
  const { win } = await launchFixture(true, {
    fetch: async (url, init) => {
      if (url === '/pwa/diag') diagnostics.push(JSON.parse(init.body))
      return Response.json({})
    },
  })
  win.dispatchEvent({ type: 'error', message: 'private workspace name' })
  assert.equal(diagnostics.find((item) => item.ev === 'pageerror')?.detail, 'error')
  assert.doesNotMatch(JSON.stringify(diagnostics), /private workspace name/)
})

test('standalone startup keeps one splash, without a second workspace stream or provisional list', async () => {
  for (const warm of [false, true]) {
    let reads = 0
    let sockets = 0
    const { boot, bootMsg, win, body, root, makeEl, intervals, advanceTo, retry } = await launchFixture(true, {
      localStorage: {
        getItem: (key) => warm && key === 'dsh-mobile-nav.session-list'
          ? JSON.stringify([{ id: 'allowed', displayTitle: 'Example', workspaceIds: [] }]) : null,
        removeItem() {},
      },
      WebSocket: class { constructor() { sockets++ } },
      fetch: async (url) => {
        if (url === '/api/session/list') reads++
        return Response.json({ type: 'server-response', result: { ok: true, value: { items: [{ sessionId: 'allowed' }] } } })
      },
    })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(reads, 1, 'session prefetch still runs')
    assert.equal(sockets, 0)
    assert.equal(win.__DSH_PWA__.launchList, undefined)
    assert.equal(boot.children.some((el) => el.className === 'zb-list'), false)
    assert.equal(bootMsg.textContent, 'Starting…')

    const check = () => { for (const iv of intervals) if (!iv.cleared) iv.fn() }
    const home = root.appendChild(makeEl('div'))
    home.setAttribute('data-mobile-nav', 'home')
    home.setAttribute('aria-hidden', 'false')
    home.setAttribute('aria-busy', 'true')
    check()
    assert.equal(boot.parentNode, body, 'mounting the home frame alone does not expose an unfinished list')
    advanceTo(12000)
    assert.equal(retry.hidden, false, 'a stalled catalog still offers a retry')
    const row = home.appendChild(makeEl(warm ? 'button' : 'li'))
    row.setAttribute('data-mobile-nav', warm ? 'home-row' : 'home-empty')
    home.setAttribute('aria-busy', 'false')
    check()
    assert.equal(boot.parentNode, null, 'both a real row and a confirmed empty state can release the splash')
    home.setAttribute('aria-busy', 'true')
    check()
    assert.equal(boot.parentNode, null, 'refreshes do not cover an already usable home')
  }
})

test('a previously cached mobile client cannot flash its placeholder rows before the real list', async () => {
  const { body, root, boot, intervals, makeEl } = await launchFixture(true)
  const home = root.appendChild(makeEl('div'))
  home.setAttribute('data-mobile-nav', 'home')
  home.setAttribute('aria-hidden', 'false')
  const placeholders = home.appendChild(makeEl('li'))
  placeholders.setAttribute('data-mobile-nav', 'home-loading')
  const check = () => { for (const iv of intervals) if (!iv.cleared) iv.fn() }
  check()
  assert.equal(boot.parentNode, body)
  home.setAttribute('aria-hidden', 'true')
  check()
  assert.equal(boot.parentNode, null, 'a hidden home does not block the session page')
})

test('inject.js: one startup status and action follow elapsed time and explicit failures', async () => {
  const { boot, bootMsg, retry, win, advanceTo, transport, revalidate, findById, body, root, navigations, swListeners, intervals, makeEl } = await launchFixture()
  for (const phase of ['road-b', 'direct', 'reconnecting']) transport(phase)
  advanceTo(7999)
  assert.equal(bootMsg.textContent, 'Starting…')
  assert.equal(retry.hidden, true)
  advanceTo(8000)
  assert.match(bootMsg.textContent, /Preparing/)
  assert.equal(retry.hidden, true, 'preparation has no action')

  win.navigator.onLine = false
  win.dispatchEvent(new CustomEvent('offline'))
  assert.match(bootMsg.textContent, /offline/)
  assert.equal(retry.hidden, false)
  win.navigator.onLine = true
  win.dispatchEvent(new CustomEvent('online'))
  assert.match(bootMsg.textContent, /Preparing/)
  advanceTo(11999)
  assert.equal(retry.hidden, true)
  advanceTo(12000)
  assert.match(bootMsg.textContent, /longer than usual/)
  assert.equal(retry.hidden, false)
  assert.deepEqual(navigations, [], 'a slow startup never retries by itself')

  boot.remove()
  revalidate('unreachable', 'desktop_offline')
  assert.equal(findById(body, 'dsh-zen-boot'), boot, 'a missing shell is restored in place')
  assert.match(bootMsg.textContent, /computer is offline/)
  assert.equal(retry.hidden, false)
  revalidate('unreachable', 'entitlement_paused')
  transport('direct')
  advanceTo(30000)
  assert.match(bootMsg.textContent, /paused/, 'an explicit issue stays actionable past the CSS fallback deadline')
  assert.equal(boot.getAttribute('data-state'), 'issue')
  assert.equal(retry.hidden, false)
  revalidate('reachable')
  assert.match(bootMsg.textContent, /longer than usual/, 'recovery resumes the current wait phase')
  assert.equal(boot.getAttribute('data-state'), 'slow')
  assert.equal(body.children.length, 2, 'only the root and original shell are attached')
  retry.listeners.click[0]()
  assert.deepEqual(navigations, ['/?__dsh_pwa_retry=1'])
  navigations.length = 0

  // Shell updated before real UI mounts triggers a single guarded reload
  for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-shell-updated' } })
  for (const fn of swListeners.message || []) fn({ data: { type: 'dsh-pwa-shell-updated' } })
  assert.deepEqual(navigations, ['/?__dsh_pwa_retry=1'], 'shell update bypasses cached HTML exactly once')

  const placeholder = root.appendChild(makeEl('div'))
  placeholder.setAttribute('data-dsh-boot', '')
  for (const iv of intervals) { if (!iv.cleared) iv.fn() }
  assert.equal(findById(body, 'dsh-zen-boot'), boot)
  placeholder.remove()
  const frame = root.appendChild(makeEl('div'))
  for (const iv of intervals) { if (!iv.cleared) iv.fn() }
  assert.equal(findById(body, 'dsh-zen-boot'), boot, 'a bare React frame is not a usable phone home')
  frame.setAttribute('data-mobile-nav', 'home')
  for (const iv of intervals) { if (!iv.cleared) iv.fn() }
  assert.equal(findById(body, 'dsh-zen-boot'), boot, 'no rows and no empty state yet')
  frame.appendChild(makeEl('button')).setAttribute('data-mobile-nav', 'home-row')
  for (const iv of intervals) { if (!iv.cleared) iv.fn() }
  assert.equal(findById(body, 'dsh-zen-boot'), null, 'real UI dismisses the shell even without MutationObserver')
  revalidate('unreachable', 'edge_outage')
  assert.equal(body.children.length, 1, 'a connection event never covers mounted UI')
})


