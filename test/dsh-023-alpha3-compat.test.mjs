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
    /@media \(max-width: 767px\) \{\s*\[data-shortcut-modal="settings"\]:has\(> \[class\$="_navTitle"\]\) \{[^}]*box-sizing: border-box !important;[^}]*width: 100% !important;[^}]*max-width: none !important;[^}]*padding-top: var\(--mnav-sat\) !important;[^}]*padding-bottom: var\(--mnav-sab\) !important;/,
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



