// dsh-zen-remote · T72 the model sheet on 0.2.0-rc.2: the second pane as a
// bottom sheet, and the search box that must not pop the phone keyboard
// - the CSS half: composer.css.ts's MODEL_MENU body form accepts BOTH roles
//   (rc.1/0.1.5 portals role=menu; rc.2 re-roles the model pane to
//   role=group) with a `[class$="_menu"]` narrowing, the jump-to-latest
//   :has() gate spells the same shape, and everything sits inside the phone
//   media block;
// - the guard half (behavioral, fake DOM driving the REAL
//   installKeyboardGuard — the same seam permission-sheet.test.cjs uses):
//   a programmatic focus on the model sheet's search box is retracted by
//   moving focus INSIDE the menu (to the selected menuitemradio — the rc.2
//   root onBlur CLOSES the menu when focus leaves root and menu, so a plain
//   blur would slam the sheet shut), a tap on the field grants it until its
//   focus ends, the desktop width never attaches, and the composer's own
//   rules are untouched.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '..')

const cssFile = readFileSync(join(ROOT, 'src', 'client', 'styles', 'composer.css.ts'), 'utf8')
const css = cssFile.slice(cssFile.indexOf('export const COMPOSER_CSS'))

test('T72 css: the MODEL_MENU body form accepts role=menu AND role=group, narrowed to _menu classes', async () => {
  const { COMPOSER_CSS } = await import('../src/client/styles/composer.css.ts')
  assert.ok(
    COMPOSER_CSS.includes('body > [id$="-menu"][class$="_menu"]:is([role="menu"], [role="group"])'),
    'both roles, narrowed by the build-suffix class (rc.1 xevZdG_menu, rc.2 cl2Rlq_menu)',
  )
  assert.ok(cssFile.includes('MODEL_MENU_BODY_SELECTOR'), 'the body model-menu branch is wired in')
  assert.ok(cssFile.includes('MODEL_MENU_PORTAL_SELECTOR'), 'the 0.3.0 document-portal branch is wired in')
  assert.ok(
    css.includes('[data-document-portal]') && css.includes('[data-model-menu]'),
    'the 0.3.0 document-portal model menu is covered by the phone sheet rules',
  )
})

test('T72 css: the jump-to-latest :has() gate targets toBottomSlot and spares turnSpacer', () => {
  assert.ok(
    css.includes('body:has(> [id$="-menu"][class$="_menu"]:is([role="menu"], [role="group"])) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"])'),
    'the gate hides the jump button for the second pane without hiding data-chat-turn-spacer',
  )
  assert.ok(
    css.includes('body:has([data-document-portal] [data-model-menu]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"])'),
    'the 0.3.0 document-portal model menu hides _toBottomSlot without hiding data-chat-turn-spacer',
  )
})

test('T72 css: 0.3.0 document-portal model menu gets the full-width bottom sheet and 48px rows', async () => {
  const { COMPOSER_CSS } = await import('../src/client/styles/composer.css.ts')
  const phoneStart = COMPOSER_CSS.indexOf('@media (max-width: 767px)')
  const desktopStart = COMPOSER_CSS.indexOf('@media (min-width: 768px)')
  assert.ok(phoneStart !== -1 && desktopStart > phoneStart)
  const phoneBlock = COMPOSER_CSS.slice(phoneStart, desktopStart)
  const outsidePhone = COMPOSER_CSS.slice(0, phoneStart) + COMPOSER_CSS.slice(desktopStart)

  const sharedSheet = /body > div\[role="menu"\]\[data-zen-sheet="workspace"\],\s*body > \[id\$="-menu"\]\[class\$="_menu"\]:is\(\[role="menu"\], \[role="group"\]\)\s*\{([\s\S]*?)\n  \}/.exec(phoneBlock)
  assert.ok(sharedSheet, 'the shared mobile bottom sheet rule is missing')
  const portalSheet = /body > \[data-document-portal\] \[data-model-menu\]\[id\$="-menu"\]\s*\{([\s\S]*?)\n  \}/.exec(phoneBlock)
  assert.ok(portalSheet, 'the 0.3.0 portal model menu sheet rule is missing')

  for (const [label, body] of [['shared MODEL_MENU sheet', sharedSheet[1]], ['portal MODEL_MENU_PORTAL sheet', portalSheet[1]]]) {
    assert.match(body, /position:\s*fixed !important;/, `${label} must pin fixed`)
    assert.match(body, /position-area:\s*none !important;/, `${label} must reset position-area`)
    assert.match(body, /position-anchor:\s*auto !important;/, `${label} must reset position-anchor`)
    assert.match(body, /position-try-fallbacks:\s*none !important;/, `${label} must reset position-try-fallbacks`)
    assert.match(body, /margin:\s*0 !important;/, `${label} must reset margin`)
    assert.match(body, /bottom:\s*0 !important;/, `${label} must pin to bottom`)
    assert.match(body, /width:\s*100% !important;/, `${label} must span full width`)
  }

  assert.doesNotMatch(outsidePhone, /position-area:|position-anchor:|position-try-fallbacks:/, 'anchor positioning resets must stay phone-only')

  const portalRows = COMPOSER_CSS.slice(COMPOSER_CSS.indexOf('body > [data-document-portal] [data-model-menu][id$="-menu"] [role="menuitem"]'))
  assert.ok(portalRows.length > 0, 'portal menu rows must cover menuitem')
  assert.match(portalRows.slice(0, 400), /min-height:\s*48px !important;/)
})

test('T72 css: the two-role rule sits inside the phone media block', () => {
  const blockStart = css.indexOf('@media (max-width: 767px)')
  const blockEnd = css.indexOf('\n}\n', blockStart)
  // The rules reference the constant — count its USES inside the block.
  const at = css.indexOf('${MODEL_MENU}', blockStart)
  assert.ok(at !== -1 && at < blockEnd, 'inside the phone media block — desktop shells never load it, ≥768px never matches')
})

/** Fake globals + the real installKeyboardGuard, with the model menu tree
 * (search field → menu root → selected row) built on demand. Elements are
 * instances of the stubbed HTMLElement (the guard's `instanceof` check). */
async function bootGuard({
  phone,
  innerHeight = 844,
  safeTopPx = 0,
  visualViewport = null,
  existingTabIndex = null,
  existingEnterKeyHint = null,
  emptyOptions = false,
}) {
  const elementProto = class FakeHTMLElement {}.prototype
  function makeElement({ kind, role = null, tagName = 'DIV', attrs = {} }) {
    const attrMap = new Map(Object.entries(attrs))
    const styleMap = new Map()
    const focusCalls = []
    const el = {
      kind,
      role,
      tagName,
      isConnected: true,
      focused: 0,
      focusCalls,
      blurred: 0,
      closestSelectors: [],
      parent: null,
      style: {
        setProperty(name, value) { styleMap.set(name, value) },
        getPropertyValue(name) { return styleMap.get(name) ?? '' },
        removeProperty(name) { styleMap.delete(name) },
      },
      querySelector: () => null,
      focus(opts) {
        el.focused += 1
        focusCalls.push(opts)
        state.activeElement = el
      },
      blur() { el.blurred += 1 },
      hasAttribute(name) {
        if (name === 'role') return role !== null
        return attrMap.has(name)
      },
      getAttribute(name) {
        if (name === 'role') return role
        return attrMap.has(name) ? attrMap.get(name) : null
      },
      setAttribute(name, value) { attrMap.set(name, String(value)) },
      removeAttribute(name) { attrMap.delete(name) },
      closest(selectors) {
        el.closestSelectors.push(selectors)
        if (selectors.includes('conversation.composer.bar') || selectors.includes('data-composer-input')) {
          return kind === 'composer-field' ? el : null
        }
        if (selectors.includes('[role="searchbox"]')) return kind === 'search' ? el : null
        if (selectors.includes('body > [id$="-menu"]') || selectors.includes('[data-document-portal]') || selectors.includes('[data-model-menu]')) {
          return kind === 'search' ? el.parent : null
        }
        return null
      },
    }
    Object.setPrototypeOf(el, elementProto)
    return el
  }
  const state = {
    listeners: {},
    listenerOptions: {},
    addTypes: [],
    vvListeners: {},
    vvRemoved: [],
    observerCb: null,
    timers: [],
    activeElement: null,
    menu: null,
    selected: null,
    search: null,
    searchMounted: true,
  }
  const vv = visualViewport === null ? undefined : {
    height: visualViewport.height,
    offsetTop: visualViewport.offsetTop ?? 0,
    addEventListener(type, fn) { state.vvListeners[type] = fn },
    removeEventListener(type, fn) {
      if (state.vvListeners[type] === fn) delete state.vvListeners[type]
      state.vvRemoved.push(type)
    },
  }
  const docRoot = { id: 'html' }
  globalThis.HTMLElement = elementProto.constructor
  globalThis.getComputedStyle = (el) => ({
    getPropertyValue(name) {
      if (el === docRoot && name === '--mnav-sat') return safeTopPx > 0 ? `${safeTopPx}px` : '0px'
      return ''
    },
  })
  globalThis.window = {
    innerHeight,
    visualViewport: vv,
    matchMedia: () => ({ matches: phone, addEventListener: () => {}, removeEventListener: () => {} }),
    setTimeout: (fn) => {
      state.timers.push(fn)
      return state.timers.length
    },
    clearTimeout: () => {},
  }
  globalThis.document = {
    body: {},
    documentElement: docRoot,
    get activeElement() { return state.activeElement },
    set activeElement(value) { state.activeElement = value },
    querySelectorAll(selectors) {
      if (selectors.includes('[role="searchbox"]') && state.search !== null && state.searchMounted) {
        return [state.search]
      }
      return []
    },
    addEventListener: (type, fn, options) => {
      state.addTypes.push(type)
      state.listeners[type] = fn
      state.listenerOptions[type] = options
    },
    removeEventListener: (type) => { delete state.listeners[type] },
  }
  globalThis.MutationObserver = class {
    constructor(cb) { state.observerCb = cb }
    observe() {}
    disconnect() { state.observerCb = null }
  }

  const mod = await import('../src/client/effects/keyboard-guard.ts?' + Math.random())
  let stop
  mod.installKeyboardGuard({ effect: (fn) => { stop = fn() } })

  return {
    mod,
    addTypes: () => state.addTypes,
    listenerOptions: (type) => state.listenerOptions[type],
    vv: () => vv,
    vvListenerTypes: () => Object.keys(state.vvListeners),
    vvRemoved: () => state.vvRemoved,
    emitViewport(type) { state.vvListeners[type]?.() },
    triggerMutationAndFlush() {
      state.observerCb?.()
      while (state.timers.length > 0) {
        const fn = state.timers.shift()
        fn()
      }
    },
    makeComposerField() {
      const field = makeElement({ kind: 'composer-field', tagName: 'DIV' })
      state.activeElement = field
      return field
    },
    makeSearchField() {
      if (state.search === null) {
        state.selected = emptyOptions ? null : makeElement({ kind: 'selected', role: 'menuitemradio' })
        const menuAttrs = existingTabIndex === null ? {} : { tabindex: existingTabIndex }
        state.menu = makeElement({ kind: 'menu', role: 'group', attrs: menuAttrs })
        state.menu.querySelector = (selectors) => {
          if (selectors === '[role="searchbox"]') return state.searchMounted ? state.search : null
          if (selectors.includes('aria-checked="true"')) return state.selected
          if (selectors.includes('menuitemradio')) return state.selected
          return null
        }
        const searchAttrs = existingEnterKeyHint === null ? {} : { enterkeyhint: existingEnterKeyHint }
        state.search = makeElement({ kind: 'search', role: 'searchbox', attrs: searchAttrs })
        state.search.parent = state.menu
      }
      state.searchMounted = true
      state.activeElement = state.search
      return state.search
    },
    unmountSearchbox() {
      state.searchMounted = false
      if (state.activeElement === state.search) state.activeElement = null
    },
    menu() { return state.menu },
    selected() { return state.selected },
    search() { return state.search },
    focusIn(target) { state.listeners.focusin?.({ target }) },
    focusOut(target) { state.listeners.focusout?.({ target }) },
    pointerDown(target) { state.listeners.pointerdown?.({ target }) },
    keyDown(event) { state.listeners.keydown?.(event) },
    unmount() { stop() },
    cleanup() {
      delete globalThis.HTMLElement
      delete globalThis.getComputedStyle
      delete globalThis.window
      delete globalThis.document
      delete globalThis.MutationObserver
    },
  }
}

test('T72 guard: a programmatic focus on the search box is retracted INTO the menu, not blurred away', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    assert.ok(sim.addTypes().includes('focusin'), 'the guard attached on the phone width')
    const search = sim.makeSearchField()
    sim.focusIn(search)
    assert.equal(sim.selected().focused, 1, 'focus moved to the selected menuitemradio')
    assert.equal(search.blurred, 0, 'never blurred — the rc.2 root onBlur would close the menu')
  } finally { sim.cleanup() }
})

test('T72 guard: 0.3.0 document-portal model menu search focus is retracted too', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    const search = sim.makeSearchField()
    sim.focusIn(search)
    assert.equal(sim.selected().focused, 1, 'focus moved to the selected menuitemradio inside the portal menu')
    assert.equal(search.blurred, 0)
    assert.ok(
      search.closestSelectors.some((selector) => selector.includes('[data-model-menu]') && selector.includes('[data-document-portal]')),
      'the guard resolves the 0.3.0 portal menu root',
    )
  } finally { sim.cleanup() }
})

test('T72 guard: a tap on the search field grants it until its focus ends', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    const search = sim.makeSearchField()
    // The user's own tap: the keyboard is wanted — typing filters models.
    sim.pointerDown(search)
    sim.focusIn(search)
    assert.equal(search.blurred, 0)
    assert.equal(sim.selected().focused, 0, 'granted — no retraction')
    // Later focusin events while still focused: no repeated retraction.
    sim.focusIn(search)
    assert.equal(sim.selected().focused, 0, 'the grant holds for subsequent sweeps')
    // The field blurs: the grant dies with it.
    sim.focusOut(search)
    sim.focusIn(search)
    assert.equal(sim.selected().focused, 1, 'a programmatic focus after blur is retracted again')
  } finally { sim.cleanup() }
})

test('T72 guard: the desktop width never attaches', async () => {
  const sim = await bootGuard({ phone: false })
  try {
    assert.equal(sim.addTypes().length, 0, 'no listeners registered — nothing can intercept focus')
    const search = sim.makeSearchField()
    assert.equal(sim.selected().focused, 0)
    assert.equal(search.blurred, 0)
  } finally { sim.cleanup() }
})

test('T72 guard: the composer rules are untouched', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    // Programmatic composer focus is blurred, as since S9.
    const field = sim.makeComposerField()
    sim.focusIn(field)
    assert.equal(field.blurred, 1, 'the composer autofocus is still retracted')
    assert.equal(sim.search()?.blurred ?? 0, 0, 'the composer path never touches the search field')

    // A tap on the composer field grants it.
    sim.pointerDown(field)
    sim.focusIn(field)
    assert.equal(field.blurred, 1, 'no second blur — the grant holds')
  } finally { sim.cleanup() }
})

test('model search css: search-active sheet pins near top and neutralizes auto-highlighted row fill on phones', () => {
  const blockStart = css.indexOf('@media (max-width: 767px)')
  const blockEnd = css.indexOf('\n}\n', blockStart)
  const phoneBlock = css.slice(blockStart, blockEnd)

  const activeAt = phoneBlock.indexOf('${MODEL_MENU}[data-zen-model-search="1"]')
  assert.ok(activeAt !== -1, 'search-active rule sits inside the phone media block')
  const activeRule = phoneBlock.slice(activeAt, activeAt + 420)
  assert.match(activeRule, /bottom:\s*auto !important;/)
  assert.match(activeRule, /height:\s*var\(--mnav-model-h,[^\n;]+!important;/)
  assert.match(activeRule, /top:\s*var\(--mnav-model-top,[^\n;]+!important;/)
  assert.ok(activeRule.includes('${MODEL_MENU_PORTAL}[data-zen-model-search="1"]'), 'covers 0.3.0 portal menu too')

  const highlightAt = phoneBlock.indexOf('[role="menuitemradio"][data-highlighted]:not(:focus-visible):not(:active)')
  assert.ok(highlightAt !== -1, 'highlighted row reset sits inside the phone media block')
  assert.match(phoneBlock.slice(highlightAt, highlightAt + 260), /background:\s*transparent !important;/)
})

test('model search guard: keydown is registered in capture phase and not passive', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    assert.deepEqual(sim.listenerOptions('keydown'), { capture: true })
    assert.notEqual(sim.listenerOptions('keydown')?.passive, true)
  } finally { sim.cleanup() }
})

test('computeModelSheetGeometry handles normal, keyboard-shrunk, iOS offset, safe top, and missing visualViewport', async () => {
  const { computeModelSheetGeometry } = await import('../src/client/effects/keyboard-guard.ts?' + Math.random())
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 844, vvHeight: 844, vvOffsetTop: 0, safeTopPx: 47 }),
    { topPx: 47, heightPx: 797 },
  )
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 844, vvHeight: 500, vvOffsetTop: 0, safeTopPx: 47 }),
    { topPx: 47, heightPx: 453 },
  )
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 844, vvHeight: 460, vvOffsetTop: 120, safeTopPx: 47 }),
    { topPx: 167, heightPx: 413 },
  )
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 800, vvHeight: 0, vvOffsetTop: -10, safeTopPx: 0 }),
    { topPx: 12, heightPx: 788 },
  )
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 0, vvHeight: 0, vvOffsetTop: 0, safeTopPx: Number.NaN }),
    { topPx: 12, heightPx: 0 },
  )
  assert.deepEqual(
    computeModelSheetGeometry({ innerHeight: 800, vvHeight: 90, vvOffsetTop: 0, safeTopPx: 47 }),
    { topPx: 47, heightPx: 120 },
  )
})

test('model search guard: pins sheet on tap+focus, follows visualViewport, releases height on Enter and focusout while keeping focus in menu, re-pins on next tap', async () => {
  const sim = await bootGuard({
    phone: true,
    innerHeight: 844,
    safeTopPx: 47,
    visualViewport: { height: 844, offsetTop: 0, width: 390 },
  })
  try {
    const search = sim.makeSearchField()
    sim.pointerDown(search)
    sim.vv().height = 500
    sim.vv().offsetTop = 12
    sim.focusIn(search)

    assert.equal(search.getAttribute('enterkeyhint'), 'done')
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '59px')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '453px')
    assert.deepEqual(sim.vvListenerTypes().sort(), ['resize', 'scroll'])

    sim.vv().offsetTop = 20
    sim.vv().height = 520
    sim.emitViewport('scroll')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '67px')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '473px')

    // OS keyboard dismiss button expands visualViewport back to full height while search stays focused.
    sim.vv().height = 844
    sim.vv().offsetTop = 0
    sim.emitViewport('resize')
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), null, 'OS keyboard dismiss drops height lock')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '')
    assert.equal(sim.vvListenerTypes().length, 0)
    assert.equal(document.activeElement, sim.menu(), 'focus moves to menu so sheet stays open and next tap re-pins')
    assert.equal(sim.menu().getAttribute('tabindex'), '-1')

    // Re-tap search with keyboard up again to test Enter path.
    document.activeElement = null
    sim.focusOut(sim.menu())
    sim.vv().height = 500
    sim.vv().offsetTop = 12
    document.activeElement = search
    sim.pointerDown(search)
    sim.focusIn(search)
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '59px')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '453px')

    let prevented = 0
    let stopped = 0
    sim.keyDown({
      target: search,
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() { prevented += 1 },
      stopPropagation() { stopped += 1 },
    })
    assert.equal(prevented, 1)
    assert.equal(stopped, 1)
    assert.equal(search.blurred, 0, 'never blurs straight out — upstream onBlur would close the sheet')
    assert.equal(sim.menu().focused, 2, 'once for OS keyboard dismiss, once for Enter')
    assert.deepEqual(sim.menu().focusCalls, [{ preventScroll: true }, { preventScroll: true }])
    assert.equal(document.activeElement, sim.menu())
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), null, 'height lock released on Enter')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '')
    assert.equal(sim.vvListenerTypes().length, 0)
    assert.deepEqual(sim.vvRemoved().sort(), ['resize', 'resize', 'scroll', 'scroll'])
    assert.equal(sim.menu().getAttribute('tabindex'), '-1', 'temp tabindex stays while menu holds focus')
    assert.equal(sim.menu().getAttribute('data-zen-temp-tabindex'), '1')

    sim.focusOut(search)
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), null)
    assert.equal(sim.menu().getAttribute('tabindex'), '-1', 'temp tabindex stays across search focusout')
    assert.equal(sim.menu().getAttribute('data-zen-temp-tabindex'), '1')

    // Real Chromium fires focusout synchronously during menu.focus() while activeElement is still BODY.
    const prevMenuFocus = sim.menu().focus
    sim.menu().focus = (opts) => {
      document.activeElement = null
      sim.focusOut(search)
      assert.equal(sim.menu().getAttribute('tabindex'), '-1', 'temp tabindex must survive synchronous focusout while activeElement is BODY')
      prevMenuFocus(opts)
    }
    document.activeElement = search
    sim.pointerDown(search)
    sim.focusIn(search)
    sim.keyDown({
      target: search,
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopPropagation() {},
    })
    assert.equal(document.activeElement, sim.menu())
    assert.equal(sim.menu().getAttribute('tabindex'), '-1')
    sim.menu().focus = prevMenuFocus

    document.activeElement = null
    sim.focusOut(sim.menu())
    assert.equal(sim.menu().getAttribute('tabindex'), null, 'temp tabindex removed once focus leaves menu')
    assert.equal(sim.menu().getAttribute('data-zen-temp-tabindex'), null)

    sim.vv().height = 500
    sim.vv().offsetTop = 12
    document.activeElement = search
    sim.pointerDown(search)
    sim.focusIn(search)
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), '1', 'tapping search again re-pins the sheet')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '59px')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '453px')
    assert.deepEqual(sim.vvListenerTypes().sort(), ['resize', 'scroll'])

    sim.focusOut(search)
    assert.equal(sim.menu().getAttribute(sim.mod.MODEL_SEARCH_ACTIVE_ATTR), null, 'focusout on search without Enter also releases height lock')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_TOP_VAR), '')
    assert.equal(sim.menu().style.getPropertyValue(sim.mod.MODEL_HEIGHT_VAR), '')
    assert.equal(sim.vvListenerTypes().length, 0)

    document.activeElement = search
    sim.pointerDown(search)
    sim.focusIn(search)
    sim.keyDown({
      target: search,
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() {},
      stopPropagation() {},
    })
    assert.equal(sim.menu().getAttribute('tabindex'), '-1')
    sim.unmountSearchbox()
    sim.triggerMutationAndFlush()
    assert.equal(sim.menu().getAttribute('tabindex'), null, 'dead menu clears temp tabindex even if still focused')
    assert.equal(sim.menu().getAttribute('data-zen-temp-tabindex'), null)

    sim.unmount()
    assert.equal(search.getAttribute('enterkeyhint'), null)
  } finally { sim.cleanup() }
})

test('model search guard: Enter works with zero options, preserves pre-existing tabindex/enterkeyhint, ignores IME and other keys/targets', async () => {
  const sim = await bootGuard({
    phone: true,
    emptyOptions: true,
    existingTabIndex: '0',
    existingEnterKeyHint: 'search',
  })
  try {
    const search = sim.makeSearchField()
    sim.pointerDown(search)
    sim.focusIn(search)
    assert.equal(search.getAttribute('enterkeyhint'), 'search', 'does not overwrite upstream enterkeyhint')

    for (const event of [
      { target: search, key: 'Enter', isComposing: true, keyCode: 13 },
      { target: search, key: 'Enter', isComposing: false, keyCode: 229 },
      { target: search, key: 'ArrowDown', isComposing: false, keyCode: 40 },
      { target: search, key: 'ArrowUp', isComposing: false, keyCode: 38 },
      { target: search, key: 'Tab', isComposing: false, keyCode: 9 },
      { target: search, key: 'Escape', isComposing: false, keyCode: 27 },
    ]) {
      let prevented = 0
      let stopped = 0
      sim.keyDown({ ...event, preventDefault() { prevented += 1 }, stopPropagation() { stopped += 1 } })
      assert.equal(prevented, 0)
      assert.equal(stopped, 0)
    }
    assert.equal(sim.menu().focused, 0)

    let prevented = 0
    let stopped = 0
    sim.keyDown({
      target: search,
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() { prevented += 1 },
      stopPropagation() { stopped += 1 },
    })
    assert.equal(prevented, 1)
    assert.equal(stopped, 1)
    assert.equal(sim.menu().focused, 1, 'focus moves onto menu even with zero options')
    assert.equal(sim.menu().getAttribute('tabindex'), '0')

    sim.unmount()
    assert.equal(sim.menu().getAttribute('tabindex'), '0', 'does not remove upstream tabindex')
    assert.equal(search.getAttribute('enterkeyhint'), 'search', 'does not remove upstream enterkeyhint')
  } finally { sim.cleanup() }
})

test('model search guard: Enter on composer field or non-search element is not intercepted', async () => {
  const sim = await bootGuard({ phone: true })
  try {
    const composer = sim.makeComposerField()
    let prevented = 0
    let stopped = 0
    sim.keyDown({
      target: composer,
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
      preventDefault() { prevented += 1 },
      stopPropagation() { stopped += 1 },
    })
    assert.equal(prevented, 0)
    assert.equal(stopped, 0)
    sim.focusIn(composer)
    assert.equal(composer.blurred, 0, 'composer keydown still grants composer focus')
  } finally { sim.cleanup() }
})

test('model search guard: handles resizes-content keyboard dismiss, invisible IME stability, and rotation rebase', async () => {
  // resizes-content: innerHeight and visualViewport.height shrink and restore together.
  const rc = await bootGuard({
    phone: true,
    innerHeight: 844,
    safeTopPx: 47,
    visualViewport: { height: 844, offsetTop: 0, width: 390 },
  })
  try {
    const search = rc.makeSearchField()
    rc.pointerDown(search)
    rc.focusIn(search)
    assert.equal(rc.menu().getAttribute(rc.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')

    globalThis.window.innerHeight = 500
    rc.vv().height = 500
    rc.emitViewport('resize')
    assert.equal(rc.menu().getAttribute(rc.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')
    assert.equal(rc.menu().style.getPropertyValue(rc.mod.MODEL_HEIGHT_VAR), '453px')

    globalThis.window.innerHeight = 844
    rc.vv().height = 844
    rc.emitViewport('resize')
    assert.equal(rc.menu().getAttribute(rc.mod.MODEL_SEARCH_ACTIVE_ATTR), null, 'dismiss releases lock even under resizes-content')
    assert.equal(document.activeElement, rc.menu())
  } finally { rc.cleanup() }

  // Invisible IME: visualViewport never shrinks, so sheet stays pinned until Enter or focusout.
  const dumb = await bootGuard({
    phone: true,
    innerHeight: 844,
    safeTopPx: 47,
    visualViewport: { height: 844, offsetTop: 0, width: 390 },
  })
  try {
    const search = dumb.makeSearchField()
    dumb.pointerDown(search)
    dumb.focusIn(search)
    dumb.emitViewport('resize')
    assert.equal(dumb.menu().getAttribute(dumb.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')
    assert.equal(document.activeElement, search)
  } finally { dumb.cleanup() }

  // Orientation change (width jumps > 50px) rebases instead of falsely treating full height as keyboard dismiss.
  const rot = await bootGuard({
    phone: true,
    innerHeight: 844,
    safeTopPx: 47,
    visualViewport: { height: 500, offsetTop: 0, width: 390 },
  })
  try {
    const search = rot.makeSearchField()
    rot.pointerDown(search)
    rot.focusIn(search)
    assert.equal(rot.menu().getAttribute(rot.mod.MODEL_SEARCH_ACTIVE_ATTR), '1')
    globalThis.window.innerHeight = 390
    rot.vv().width = 844
    rot.vv().height = 390
    rot.emitViewport('resize')
    assert.equal(rot.menu().getAttribute(rot.mod.MODEL_SEARCH_ACTIVE_ATTR), '1', 'rotation keeps sheet pinned and rebases')
    assert.equal(rot.menu().style.getPropertyValue(rot.mod.MODEL_HEIGHT_VAR), '343px')
  } finally { rot.cleanup() }
})
