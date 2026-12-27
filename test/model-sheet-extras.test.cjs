'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8')
const strip = (block) => block.replace(/\/\*[\s\S]*?\*\//g, '')

let composerCss
const getCss = async () => {
  if (composerCss === undefined) {
    composerCss = (await import('../src/client/styles/composer.css.ts')).COMPOSER_CSS
  }
  return composerCss
}

test('4a/4b CSS contracts: opt-in hide, 26px scroller strip, fixed menu z-index 60..70, phone-only, jump-to-bottom hide', async () => {
  const composer = await getCss()
  const section = composer.slice(
    composer.indexOf('--- 4a. third-party composer entries'),
    composer.indexOf('--- 4b.'),
  )
  assert.ok(section.length > 0)
  const decls = strip(section)

  assert.match(
    decls,
    /\[data-slot="conversation\.input\.right"\]\[data-zen-sheet-extras\],\s*\[data-zen-composer-extra\]:not\(\[data-zen-composer-extra="open"\]\)\s*\{\s*display: none !important;/,
  )
  assert.doesNotMatch(decls, /:not\(\[data-zen-sheet-extras\]\)/)

  const stripRule = /\[data-slot="conversation\.input\.dock"\] > \[data-mobile-nav="composer-chips"\] \{([\s\S]*?)\n  \}/.exec(section)
  assert.ok(stripRule)
  const stripDecls = strip(stripRule[1])
  assert.match(stripDecls, /flex-flow: row nowrap !important;/)
  assert.match(stripDecls, /overflow-x: auto !important;/)
  assert.match(stripDecls, /order: 0 !important;/)
  assert.match(stripDecls, /max-height: 26px !important;/)
  assert.match(stripDecls, /flex: 0 1 auto !important;/)
  assert.match(stripDecls, /min-width: 0 !important;/)

  assert.match(decls, /\[data-mobile-nav="composer-chips"\] button \{[^}]*height: 26px !important;/)
  assert.match(decls, /\[data-mobile-nav="composer-chips"\] button \{[^}]*border-radius: 999px !important;/)

  const menuRule = /\[data-zen-sheet-extras\] \[role="menu"\] \{([\s\S]*?)\n  \}/.exec(section)
  assert.ok(menuRule)
  const menuDecls = strip(menuRule[1])
  assert.match(menuDecls, /position: fixed !important;/)
  const z = Number(/z-index:\s*(\d+)/.exec(menuDecls)?.[1])
  assert.ok(z > 60 && z < 70)
  assert.match(decls, /\[class\$="_composerSeat"\]:has\(\[data-zen-sheet-extras\] \[role="menu"\]\)/)

  const phone = composer.indexOf('@media (max-width: 767px) {')
  const tablet = composer.indexOf('@media (min-width: 768px) {')
  const start = composer.indexOf('--- 4a. third-party composer entries')
  assert.ok(phone !== -1 && tablet !== -1 && start > phone && start < tablet)

  const section4b = composer.slice(composer.indexOf('--- 4b.'), composer.indexOf('--- 5.'))
  assert.ok(section4b.length > 0)
  assert.match(strip(section4b), /body:has\(\[data-zen-sheet-extras\] \[role="menu"\]\) :is\(\[data-chat-flow\] \+ div:not\(\[data-chat-turn-spacer\]\), \[class\$="_toBottomSlot"\]\)/)

  const gate = /\[data-slot="conversation\.input\.dock"\]:has\(([^)]*)\) \{\s*flex-wrap: wrap/.exec(composer)
  assert.ok(gate && !gate[1].includes('composer-chips'))

  assert.match(read('src', 'client', 'index.tsx'), /^\s*installModelSheetExtras\(ctx\)/m)
})

test('installModelSheetExtras behavior: relocates extras, spares lone vision toggle, restores via Comment anchor on desktop/unmount', async (t) => {
  class FakeNode {
    constructor(tag = 'DIV', attrs = {}) {
      this.tagName = tag
      this.attrs = { ...attrs }
      this.children = []
      this.parentNode = null
      this.parentElement = null
    }
    get isConnected() {
      let cur = this
      while (cur !== null) {
        if (cur._isRoot) return true
        cur = cur.parentNode
      }
      return false
    }
    setAttribute(k, v) { this.attrs[k] = String(v) }
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null }
    hasAttribute(k) { return k in this.attrs }
    removeAttribute(k) { delete this.attrs[k] }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      child.parentElement = this
      this.children.push(child)
      return child
    }
    prepend(child) {
      if (child.parentNode) child.parentNode.removeChild(child)
      child.parentNode = this
      child.parentElement = this
      this.children.unshift(child)
    }
    insertBefore(newNode, refNode) {
      if (newNode.parentNode) newNode.parentNode.removeChild(newNode)
      newNode.parentNode = this
      newNode.parentElement = this
      const idx = refNode ? this.children.indexOf(refNode) : -1
      if (idx === -1) this.children.push(newNode)
      else this.children.splice(idx, 0, newNode)
      return newNode
    }
    removeChild(child) {
      const idx = this.children.indexOf(child)
      if (idx !== -1) this.children.splice(idx, 1)
      child.parentNode = null
      child.parentElement = null
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this)
    }
    matches(sel) {
      if (sel === '[data-vision-router-mode-toggle]') return 'data-vision-router-mode-toggle' in this.attrs
      return false
    }
    querySelector(sel) {
      for (const c of this.children) {
        if (matchesSimple(c, sel)) return c
        const nested = c.querySelector(sel)
        if (nested) return nested
      }
      return null
    }
    querySelectorAll(sel) {
      const out = []
      const walk = (node) => {
        for (const c of node.children) {
          if (matchesSimple(c, sel)) out.push(c)
          walk(c)
        }
      }
      walk(this)
      return out
    }
  }

  function matchesSimple(el, sel) {
    if (el.tagName === '#comment') return false
    if (sel === '[data-vision-router-mode-toggle]') return 'data-vision-router-mode-toggle' in el.attrs
    if (sel === '[data-mobile-nav="composer-chips"]') return el.attrs['data-mobile-nav'] === 'composer-chips'
    if (sel === '[data-zen-composer-extra]') return 'data-zen-composer-extra' in el.attrs
    if (sel === '[data-slot="conversation.input.right"]') return el.attrs['data-slot'] === 'conversation.input.right'
    if (sel === '[data-slot="conversation.input.model"], [data-slot="conversation.input.right"]') {
      return el.attrs['data-slot'] === 'conversation.input.model' || el.attrs['data-slot'] === 'conversation.input.right'
    }
    if (sel === '[data-slot="conversation.input.dock"]:not([data-zen-synthetic-dock])') {
      return el.attrs['data-slot'] === 'conversation.input.dock' && !('data-zen-synthetic-dock' in el.attrs)
    }
    if (sel === '[data-slot="conversation.composer.bar"]') return el.attrs['data-slot'] === 'conversation.composer.bar'
    if (sel.includes('[data-slot="conversation.input.right"] > *:not([data-mobile-nav]):not([data-slot-item])')) {
      const parentClass = el.parentElement?.attrs.class ?? ''
      const elClass = el.attrs.class ?? ''
      const parentSlot = el.parentElement?.attrs['data-slot']
      const grandSlot = el.parentElement?.parentElement?.attrs['data-slot']
      const inItem = 'data-slot-item' in (el.parentElement?.attrs ?? {})
      const isRightDirect = parentSlot === 'conversation.input.right' && !('data-mobile-nav' in el.attrs) && !('data-slot-item' in el.attrs)
      const isRightWrapped = inItem && grandSlot === 'conversation.input.right' && !('data-mobile-nav' in el.attrs)
      const isLeftDirect = parentSlot === 'conversation.input.left' && !('data-mobile-nav' in el.attrs) && !('data-slot-item' in el.attrs)
      const isLeftWrapped = inItem && grandSlot === 'conversation.input.left' && !('data-mobile-nav' in el.attrs)
      const excludesModelSuffix = sel.includes(':not([class$="_model"])')
      const excludesModelPrefix = sel.includes(':not([class*="_model "])')
      const isModelWrapper =
        (excludesModelSuffix && elClass.endsWith('_model')) ||
        (excludesModelPrefix && elClass.includes('_model '))
      const isStandardControlsExtra =
        parentClass.endsWith('_standardControls') &&
        el.attrs['data-slot'] !== 'conversation.input.model' &&
        el.attrs['data-slot'] !== 'conversation.input.right' &&
        !isModelWrapper &&
        !('data-mobile-nav' in el.attrs)
      const isTrailingContainer = elClass.endsWith('_trailing') || elClass.includes('_trailing ')
      const isTrailingParent = parentClass.endsWith('_trailing') || parentClass.includes('_trailing ')
      const isRowExtra =
        parentClass.endsWith('_row') &&
        !elClass.endsWith('_tools') &&
        !isTrailingContainer &&
        !('data-mobile-nav' in el.attrs)
      const isTrailingExtra =
        isTrailingParent &&
        !elClass.endsWith('_standardControls') &&
        !elClass.endsWith('_activity') &&
        !elClass.endsWith('_activityExpanded') &&
        !elClass.endsWith('_primary') &&
        !('data-mobile-nav' in el.attrs)
      return isRightDirect || isRightWrapped || isLeftDirect || isLeftWrapped || isStandardControlsExtra || isRowExtra || isTrailingExtra
    }
    return false
  }

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevMo = Object.getOwnPropertyDescriptor(globalThis, 'MutationObserver')
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevMo === undefined) delete globalThis.MutationObserver
    else Object.defineProperty(globalThis, 'MutationObserver', prevMo)
  })

  const root = new FakeNode('DIV')
  root._isRoot = true
  const seat = new FakeNode('DIV')
  const bar = new FakeNode('DIV', { 'data-slot': 'conversation.composer.bar' })
  const rightSlot = new FakeNode('DIV', { 'data-slot': 'conversation.input.right' })
  bar.appendChild(rightSlot)
  seat.appendChild(bar)
  root.appendChild(seat)

  const vision = new FakeNode('BUTTON', { 'data-vision-router-mode-toggle': '' })
  rightSlot.appendChild(vision)

  let phoneMatches = true
  const mqListeners = []
  let moCallback = null

  globalThis.window = {
    matchMedia: () => ({
      get matches() { return phoneMatches },
      addEventListener: (_t, fn) => mqListeners.push(fn),
      removeEventListener: (_t, fn) => {
        const idx = mqListeners.indexOf(fn)
        if (idx !== -1) mqListeners.splice(idx, 1)
      },
    }),
  }
  globalThis.MutationObserver = class {
    constructor(cb) { moCallback = cb }
    observe() {}
    disconnect() {}
  }
  globalThis.document = {
    body: root,
    createElement: (tag) => new FakeNode(tag.toUpperCase()),
    createComment: (text) => new FakeNode('#comment', { text }),
    querySelector: (sel) => root.querySelector(sel),
    querySelectorAll: (sel) => root.querySelectorAll(sel),
  }

  const { installModelSheetExtras } = await import('../src/client/effects/model-sheet-extras.ts?' + Math.random())
  let stop
  installModelSheetExtras({ effect: (fn) => { stop = fn() } })

  assert.equal(vision.parentElement, rightSlot)
  assert.equal(vision.hasAttribute('data-zen-composer-extra'), false)
  assert.equal(root.querySelector('[data-mobile-nav="composer-chips"]'), null)

  const speed = new FakeNode('BUTTON', { 'data-speed-chip': '1' })
  rightSlot.appendChild(speed)
  moCallback()
  const strip = root.querySelector('[data-mobile-nav="composer-chips"]')
  assert.ok(strip !== null, 'strip created when worthMoving is true')
  assert.equal(vision.parentElement, strip)
  assert.equal(speed.parentElement, strip)
  assert.equal(vision.getAttribute('data-zen-composer-extra'), 'open')
  assert.equal(speed.getAttribute('data-zen-composer-extra'), 'open')
  assert.equal(rightSlot.getAttribute('data-zen-sheet-extras'), '')

  phoneMatches = false
  for (const fn of [...mqListeners]) fn()
  assert.equal(vision.parentElement, rightSlot)
  assert.equal(speed.parentElement, rightSlot)
  assert.equal(vision.hasAttribute('data-zen-composer-extra'), false)
  assert.equal(rightSlot.hasAttribute('data-zen-sheet-extras'), false)
  assert.equal(root.querySelector('[data-mobile-nav="composer-chips"]'), null)

  phoneMatches = true
  for (const fn of [...mqListeners]) fn()
  assert.equal(speed.parentElement.getAttribute('data-mobile-nav'), 'composer-chips')
  stop()
  assert.equal(speed.parentElement, rightSlot)
  assert.equal(root.querySelector('[data-mobile-nav="composer-chips"]'), null)

  // DSH 0.2.3-alpha.3 list-item roots: entries wrapped in [data-slot-item]
  const leftSlot = new FakeNode('DIV', { 'data-slot': 'conversation.input.left' })
  bar.appendChild(leftSlot)
  const leftItem = new FakeNode('DIV', { 'data-slot-item': '' })
  const attachBtn = new FakeNode('BUTTON', { 'data-mobile-nav': 'attach' })
  const attachPicker = new FakeNode('INPUT', { 'data-mobile-nav': 'attach-picker' })
  leftItem.appendChild(attachBtn)
  leftItem.appendChild(attachPicker)
  leftSlot.appendChild(leftItem)

  rightSlot.children.length = 0
  const emptyItem = new FakeNode('DIV', { 'data-slot-item': '' })
  const visionItem = new FakeNode('DIV', { 'data-slot-item': '' })
  const speedItem = new FakeNode('DIV', { 'data-slot-item': '' })
  rightSlot.appendChild(emptyItem)
  visionItem.appendChild(vision)
  speedItem.appendChild(speed)
  rightSlot.appendChild(visionItem)
  rightSlot.appendChild(speedItem)

  let stop2
  installModelSheetExtras({ effect: (fn) => { stop2 = fn() } })
  assert.equal(attachBtn.parentElement, leftItem)
  assert.equal(attachPicker.parentElement, leftItem)
  const strip2 = root.querySelector('[data-mobile-nav="composer-chips"]')
  assert.ok(strip2 !== null, 'strip created for [data-slot-item]-wrapped extras')
  assert.equal(vision.parentElement, strip2)
  assert.equal(speed.parentElement, strip2)
  assert.equal(rightSlot.getAttribute('data-zen-sheet-extras'), '')

  // Empty [data-slot-item] alone must not trigger MANAGED or create strip
  speedItem.removeChild(speed)
  speed.remove()
  visionItem.removeChild(vision)
  vision.remove()
  moCallback()
  assert.equal(root.querySelector('[data-mobile-nav="composer-chips"]'), null)
  assert.equal(rightSlot.hasAttribute('data-zen-sheet-extras'), false)

  // Voice activity wrappers (_activity and _activityExpanded) in _trailing must never be relocated,
  // including when active recording appends `_trailingActive` to the _trailing container class.
  const extrasSrc = read('src', 'client', 'effects', 'model-sheet-extras.ts')
  assert.ok(extrasSrc.includes('[class*="_trailing "] > *'), 'EXTRAS_SELECTOR must match _trailing _trailingActive children')
  assert.ok(extrasSrc.includes(':not([class*="_trailing "])'), 'EXTRAS_SELECTOR must spare _trailing _trailingActive from _row > *')
  assert.ok(extrasSrc.includes(':not([class$="_model"]):not([class*="_model "])'), 'EXTRAS_SELECTOR must exclude _model wrapper inside _standardControls')

  const row = new FakeNode('DIV', { class: 'abc_row' })
  const trailing = new FakeNode('DIV', { class: 'abc_trailing' })
  const activityIdle = new FakeNode('DIV', { class: 'abc_activity' })
  const activityExpanded = new FakeNode('DIV', { class: 'abc_activityExpanded' })
  const primary = new FakeNode('BUTTON', { class: 'abc_primary' })
  trailing.appendChild(activityIdle)
  trailing.appendChild(activityExpanded)
  trailing.appendChild(primary)
  row.appendChild(trailing)
  bar.appendChild(row)
  moCallback()
  assert.equal(activityIdle.parentElement, trailing)
  assert.equal(activityExpanded.parentElement, trailing)
  assert.equal(primary.parentElement, trailing)
  assert.equal(trailing.parentElement, row)
  assert.equal(root.querySelector('[data-mobile-nav="composer-chips"]'), null)

  // Active voice recording: _trailing gains `_trailingActive` while a chip sits in input.right.
  trailing.setAttribute('class', 'abc_trailing abc_trailingActive')
  const extraInRight = new FakeNode('BUTTON', { 'data-speed-chip': 'voice-test' })
  rightSlot.appendChild(extraInRight)
  moCallback()
  assert.equal(trailing.parentElement, row, '_trailing _trailingActive stays inside _row')
  assert.equal(activityExpanded.parentElement, trailing, '_activityExpanded stays inside _trailing')
  assert.equal(primary.parentElement, trailing, '_primary stays inside _trailing')
  assert.equal(extraInRight.parentElement?.getAttribute('data-mobile-nav'), 'composer-chips')
  extraInRight.remove()
  trailing.setAttribute('class', 'abc_trailing')
  moCallback()
  row.remove()

  // Restore into original [data-slot-item] parents on unmount
  visionItem.appendChild(vision)
  speedItem.appendChild(speed)
  moCallback()
  assert.equal(vision.parentElement?.getAttribute('data-mobile-nav'), 'composer-chips')
  assert.equal(speed.parentElement?.getAttribute('data-mobile-nav'), 'composer-chips')
  stop2()
  assert.equal(vision.parentElement, visionItem)
  assert.equal(speed.parentElement, speedItem)
  assert.equal(rightSlot.hasAttribute('data-zen-sheet-extras'), false)

  // D23-a3 /side: two simultaneous composer bars (main + sidechat) manage their own docks independently
  const sideRoot = new FakeNode('DIV', { 'data-sidechat': '' })
  const sideBar = new FakeNode('DIV', { 'data-slot': 'conversation.composer.bar' })
  const sideRight = new FakeNode('DIV', { 'data-slot': 'conversation.input.right' })
  const sideSpeed = new FakeNode('BUTTON', { 'data-speed-chip': 'side' })
  sideRight.appendChild(sideSpeed)
  sideBar.appendChild(sideRight)
  sideRoot.appendChild(sideBar)
  root.appendChild(sideRoot)

  let stopDual
  installModelSheetExtras({ effect: (fn) => { stopDual = fn() } })
  const mainStrip = seat.querySelector('[data-mobile-nav="composer-chips"]')
  const sideStrip = sideRoot.querySelector('[data-mobile-nav="composer-chips"]')
  assert.ok(mainStrip !== null && sideStrip !== null && mainStrip !== sideStrip, 'each composer owns its own strip')
  assert.equal(speed.parentElement, mainStrip)
  assert.equal(sideSpeed.parentElement, sideStrip)

  // Closing the /side tab removes sideRoot; sideStrip leaves the document while main bar keeps its own strip intact
  sideRoot.remove()
  moCallback()
  assert.equal(speed.parentElement, mainStrip)
  assert.equal(sideStrip.isConnected, false)

  // Reopening /side and tearing down the effect restores both connected bars independently
  root.appendChild(sideRoot)
  moCallback()
  assert.equal(sideSpeed.parentElement?.getAttribute('data-mobile-nav'), 'composer-chips')
  stopDual()
  assert.equal(speed.parentElement, speedItem)
  assert.equal(sideSpeed.parentElement, sideRight)

  // DSH 0.4.0-rc.1: _standardControls wraps conversation.input.model in <div class="..._model">
  // (and future hosts may rename that wrapper). Neither wrapper may be relocated into composer-chips,
  // while genuine third-party controls inside input.right or directly inside _standardControls still relocate.
  const rc1Seat = new FakeNode('DIV')
  const rc1Bar = new FakeNode('DIV', { 'data-slot': 'conversation.composer.bar' })
  const rc1Row = new FakeNode('DIV', { class: 'abc_row' })
  const rc1Trailing = new FakeNode('DIV', { class: 'abc_trailing' })
  const rc1Std = new FakeNode('DIV', { class: 'abc_standardControls' })
  const rc1Right = new FakeNode('DIV', { 'data-slot': 'conversation.input.right' })
  const rc1Speed = new FakeNode('BUTTON', { 'data-speed-chip': 'rc1' })
  const rc1ModelWrap = new FakeNode('DIV', { class: 'abc_model' })
  const rc1ModelSlot = new FakeNode('DIV', { 'data-slot': 'conversation.input.model' })
  const rc1ModelRoot = new FakeNode('DIV', { class: 'm_root' })
  const rc1ModelBtn = new FakeNode('BUTTON', { class: 'm_trigger' })
  const rc1EmptyModelWrap = new FakeNode('DIV', { class: 'abc_model abc_compact' })

  rc1ModelRoot.appendChild(rc1ModelBtn)
  rc1ModelSlot.appendChild(rc1ModelRoot)
  rc1ModelWrap.appendChild(rc1ModelSlot)
  rc1Right.appendChild(rc1Speed)
  rc1Std.appendChild(rc1Right)
  rc1Std.appendChild(rc1ModelWrap)
  rc1Std.appendChild(rc1EmptyModelWrap)
  rc1Trailing.appendChild(rc1Std)
  rc1Row.appendChild(rc1Trailing)
  rc1Bar.appendChild(rc1Row)
  rc1Seat.appendChild(rc1Bar)
  root.appendChild(rc1Seat)

  let stopRc1
  installModelSheetExtras({ effect: (fn) => { stopRc1 = fn() } })

  const rc1Strip = rc1Seat.querySelector('[data-mobile-nav="composer-chips"]')
  assert.ok(rc1Strip !== null, 'rc1 speed chip creates composer-chips strip')
  assert.equal(rc1Speed.parentElement, rc1Strip, 'third-party speed chip relocates into strip')
  assert.equal(rc1ModelWrap.parentElement, rc1Std, 'DSH 0.4.0-rc.1 _model wrapper stays in _standardControls')
  assert.equal(rc1ModelSlot.parentElement, rc1ModelWrap, 'official conversation.input.model slot stays inside _model')
  assert.equal(rc1ModelWrap.hasAttribute('data-zen-composer-extra'), false)
  assert.equal(rc1EmptyModelWrap.parentElement, rc1Std, 'multi-class _model wrapper spared by selector even when empty')
  assert.equal(rc1EmptyModelWrap.hasAttribute('data-zen-composer-extra'), false)

  // Hypothetical renamed wrapper containing conversation.input.model is spared by the JS structural guard,
  // while a genuine third-party button directly inside _standardControls still relocates.
  const futureWrap = new FakeNode('DIV', { class: 'abc_futureWrap' })
  const futureModelSlot = new FakeNode('DIV', { 'data-slot': 'conversation.input.model' })
  futureWrap.appendChild(futureModelSlot)
  const thirdPartyDirectBtn = new FakeNode('BUTTON', { 'data-third-party-std': '1' })
  rc1Std.appendChild(futureWrap)
  rc1Std.appendChild(thirdPartyDirectBtn)
  moCallback()

  assert.equal(futureWrap.parentElement, rc1Std, 'renamed wrapper containing official model slot stays in _standardControls')
  assert.equal(futureWrap.hasAttribute('data-zen-composer-extra'), false)
  assert.equal(thirdPartyDirectBtn.parentElement, rc1Strip, 'genuine third-party button directly inside _standardControls relocates')
  assert.equal(thirdPartyDirectBtn.getAttribute('data-zen-composer-extra'), 'open')

  // If an initially empty renamed wrapper is parked and later mounts an official slot, sync unparks it back.
  const lateSlotWrap = new FakeNode('DIV', { class: 'abc_lateWrap' })
  rc1Std.appendChild(lateSlotWrap)
  moCallback()
  assert.equal(lateSlotWrap.parentElement, rc1Strip)
  lateSlotWrap.appendChild(new FakeNode('DIV', { 'data-slot': 'conversation.input.model' }))
  moCallback()
  assert.equal(lateSlotWrap.parentElement, rc1Std, 'parked wrapper that later gains an official slot is restored immediately')
  assert.equal(lateSlotWrap.hasAttribute('data-zen-composer-extra'), false)

  stopRc1()
  assert.equal(rc1Speed.parentElement, rc1Right)
  assert.equal(thirdPartyDirectBtn.parentElement, rc1Std)
  assert.equal(rc1ModelWrap.parentElement, rc1Std)
  assert.equal(futureWrap.parentElement, rc1Std)
  rc1Seat.remove()
})
