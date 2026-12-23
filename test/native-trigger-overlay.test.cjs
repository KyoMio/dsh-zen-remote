// UX-2 · the job/subagent header popovers on the phone PWA
//
// Three behaviors are pinned here, each against a measured root cause
// (2026-11-04, DSH 0.2.1):
//
// 1. The overlay's subagent selector must match ONLY the catalog trigger
//    (`button[class$="_trigger"][aria-haspopup="tree"]`). The bare
//    `button[aria-haspopup="tree"]` matched the breadcrumb's parent-session
//    switcher first (`…_switcherTrigger`, also a tree popup), so the pill
//    got the wrong button laid over it. The class-tail suffix is
//    case-sensitive and `_switcherTrigger` does not end in `_trigger`.
// 2. `place()` must pin the trigger AND its outer anchor container
//    (`trigger.parentElement` — the official `rootRef`) to the SAME viewport
//    rect: `useAnchoredPosition` measures the container, and header.css.ts
//    dissolves it with `display: contents`, which leaves its rect all zeros
//    and lands the panel at 12,12 inside the status bar. The inline
//    `display: block !important` beats the stylesheet's
//    `display: contents !important` (style attribute outranks selectors at
//    author-important), so the container regains a box to measure.
//    `release()` must clear both, fully.
// 3. header.css.ts's phone block must shed `container-type` on the titleRow
//    (`container-type: inline-size` = layout containment = the containing
//    block for every descendant `position: fixed`, which shifted every
//    viewport coordinate the overlay writes), hide the breadcrumb's
//    parent-session link and separators (the trigger container excepted),
//    and give the body-portalled `_menu` panels a safe-area + max-width
//    floor.
//
// The DOM half drives the REAL place/release through a fake tree with a
// minimal selector evaluator — just enough for the selectors the overlay
// actually uses (tag / [attr] / [attr="v"] / [attr$="v"] / :not([attr]),
// descendant combinators). If someone loosens the subagent selector back to
// the bare tree popup, the switcher decoy — placed EARLIER in document order
// — gets taken and test 1 fails loudly.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '..')
const TAKEN = 'data-zen-overlay'
const OVERLAID = 'data-zen-overlaid'
const PILL_RECT = { left: 300, top: 120, width: 60, height: 28 }

function matchesSingle(selector, el) {
  const parts = selector.trim().split(/\s+/)
  if (!matchesCompound(parts[parts.length - 1], el)) return false
  let node = el.parent
  for (let i = parts.length - 2; i >= 0; i--) {
    while (node !== null && !matchesCompound(parts[i], node)) node = node.parent
    if (node === null) return false
    node = node.parent
  }
  return true
}

/** Comma-separated selector lists of descendant chains — every selector the overlay uses. */
function matches(selector, el) {
  return selector.split(',').some((s) => matchesSingle(s, el))
}

function matchesCompound(compound, el) {
  const tokens = compound.match(/^[a-zA-Z][\w-]*|\[[^\]]+\]|:not\(\[[^\]]+\]\)/g) || []
  for (const tok of tokens) {
    if (tok.startsWith(':not(')) {
      const inner = tok.slice(5, -1)
      if (inner.startsWith('[') && inner.slice(1, -1) in el.attrs) return false
    } else if (tok.startsWith('[')) {
      const inner = tok.slice(1, -1)
      if (inner.includes('$=')) {
        const i = inner.indexOf('$=')
        const v = el.attrs[inner.slice(0, i)]
        if (v === undefined || !v.endsWith(inner.slice(i + 2).replace(/"/g, ''))) return false
      } else if (inner.includes('=')) {
        const i = inner.indexOf('=')
        if (el.attrs[inner.slice(0, i)] !== inner.slice(i + 1).replace(/"/g, '')) return false
      } else if (!(inner in el.attrs)) return false
    } else if (tok !== '*' && el.tagName.toLowerCase() !== tok.toLowerCase()) {
      return false
    }
  }
  return true
}

function makeStyle() {
  const store = new Map()
  return {
    setProperty(p, v, important) { store.set(p, important === 'important' ? `${v} !important` : v) },
    removeProperty(p) { store.delete(p) },
    get cssText() { return [...store].map(([p, v]) => `${p}: ${v}`).join('; ') },
    set cssText(_) { store.clear() },
    props: store,
  }
}

const selectorsLog = []
const walkSubtree = function* (n) {
  for (const c of n.children) {
    yield c
    yield* walkSubtree(c)
  }
}

function makeEl(tag, attrs = {}, parent = null) {
  const el = {
    tagName: tag.toUpperCase(),
    attrs,
    parent,
    parentElement: parent,
    children: [],
    style: makeStyle(),
    clicked: 0,
    scrollCalls: [],
    getBoundingClientRect: () => ({ ...PILL_RECT, right: 0, bottom: 0 }),
    click() { el.clicked += 1; el.onClick?.() },
    scrollIntoView(options) { el.scrollCalls.push(options) },
    setAttribute(name, value) { el.attrs[name] = value ?? '' },
    getAttribute(name) { return name in el.attrs ? el.attrs[name] : null },
    hasAttribute(name) { return name in el.attrs },
    removeAttribute(name) { delete el.attrs[name] },
    querySelector(selector) {
      selectorsLog.push(selector)
      for (const n of walkSubtree(el)) if (matches(selector, n)) return n
      return null
    },
    querySelectorAll(selector) {
      selectorsLog.push(selector)
      return [...walkSubtree(el)].filter((n) => matches(selector, n))
    },
    closest(selectors) {
      let node = el
      while (node !== null) {
        if (matches(selectors, node)) return node
        node = node.parent
      }
      return null
    },
  }
  if (parent !== null) parent.children.push(el)
  return el
}

/** The header tree, with the switcher decoy FIRST in document order — the
 * exact shape that made the bare tree-popup selector grab the wrong button. */
function buildTree({
  subagentPopup = 'tree',
  includeSessionPanelToggle = false,
  includeLegacySubagent = true,
  includeLegacyJob = true,
  includeTeamAction = false,
  includeScheduleEntry = false,
} = {}) {
  const body = makeEl('body')
  const phase = makeEl('div', { 'data-phase': 'active' }, body)
  const slot = makeEl('div', { 'data-slot': 'conversation.header' }, phase)
  const header = makeEl('header', {}, slot)
  const titleRow = makeEl('div', { class: 'KiGsTW_titleRow' }, header)
  const crumbs = makeEl('nav', { class: 'KiGsTW_crumbs' }, titleRow)
  const parentSeg = makeEl('div', { class: 'KiGsTW_crumbSeg' }, crumbs)
  const switcher = makeEl('button', { class: 'KiGsTW_switcherTrigger', 'aria-haspopup': subagentPopup }, parentSeg)
  const currentSeg = makeEl('div', { class: 'KiGsTW_crumbSeg' }, crumbs)
  let catalogRoot = null
  let catalogTrigger = null
  if (includeLegacySubagent) {
    catalogRoot = makeEl('div', { class: 'ZxQ7_root' }, currentSeg)
    catalogTrigger = makeEl('button', { class: 'ZxQ7_trigger', 'aria-haspopup': subagentPopup }, catalogRoot)
    catalogTrigger.style.setProperty('anchor-name', '--dsh-subagents-1')
  }
  const actionsSlot = makeEl('div', { 'data-slot': 'conversation.session.header.actions' }, titleRow)
  const teamAction = includeTeamAction
    ? makeEl('button', { class: 'Tm1_trigger', 'data-team-action': '', 'aria-haspopup': 'dialog' }, actionsSlot)
    : null
  const scheduleEntry = includeScheduleEntry
    ? makeEl('button', { class: 'Sch1_trigger', 'data-schedule-reminder-entry': '' }, actionsSlot)
    : null
  let jobRoot = null
  let jobTrigger = null
  if (includeLegacyJob) {
    jobRoot = makeEl('div', { class: 'Jb3_root' }, actionsSlot)
    jobRoot.style.setProperty('anchor-name', '--dsh-jobs-1')
    jobTrigger = makeEl('button', { class: 'Jb3_trigger' }, jobRoot)
  }
  const utilitiesSlot = makeEl('div', { 'data-slot': 'conversation.session.header.utilities' }, titleRow)
  const sessionPanelToggle = includeSessionPanelToggle
    ? makeEl('button', { class: 'Sp1_trigger', 'data-session-panel-toggle': '' }, utilitiesSlot)
    : null
  const pillbox = makeEl('div', {}, body)
  const subPill = makeEl('button', { 'data-activity-kind': 'subagent' }, pillbox)
  const jobPill = makeEl('button', { 'data-activity-kind': 'job' }, pillbox)
  return {
    body, phase, header, titleRow, crumbs, switcher, catalogRoot, catalogTrigger, actionsSlot,
    utilitiesSlot, teamAction, scheduleEntry, jobRoot, jobTrigger, sessionPanelToggle, subPill, jobPill,
  }
}

async function bootOverlay({ phone, ...treeOpts }) {
  selectorsLog.length = 0
  const tree = buildTree(treeOpts)
  const rafCbs = []
  const listeners = {}
  let observedOptions = null
  let moCallback = null
  const walk = function* (n) { yield n; for (const c of n.children) yield* walk(c) }
  /* The module captures the media object once — flip `.matches` to simulate
     a width change instead of swapping matchMedia out. */
  const mq = { matches: phone, addEventListener: () => {}, removeEventListener: () => {} }

  globalThis.window = {
    matchMedia: () => mq,
    addEventListener: (type, fn) => { listeners[type] = fn },
    removeEventListener: (type) => { delete listeners[type] },
  }
  globalThis.requestAnimationFrame = (cb) => { rafCbs.push(cb); return rafCbs.length }
  globalThis.cancelAnimationFrame = () => {}
  globalThis.MutationObserver = class {
    constructor(cb) { moCallback = cb }
    observe(_target, opts) { observedOptions = opts }
    disconnect() {}
  }
  globalThis.document = {
    body: tree.body,
    querySelector: (s) => { selectorsLog.push(s); for (const n of walk(tree.body)) if (matches(s, n)) return n; return null },
    querySelectorAll: (s) => { selectorsLog.push(s); return [...walk(tree.body)].filter((n) => matches(s, n)) },
  }

  const mod = await import('../src/client/effects/native-trigger-overlay.ts?' + Math.random())
  let stop
  mod.installNativeTriggerOverlay({ effect: (fn) => { stop = fn() } })
  /* A resize re-arms the module's own schedule() path (the rAF callback
     self-clears, so a second sync needs a fresh schedule first). */
  const raf = () => { listeners.resize?.(); for (const cb of rafCbs.splice(0)) cb() }
  const flushRaf = () => { for (const cb of rafCbs.splice(0)) cb() }

  return {
    ...tree,
    mq,
    raf,
    flushRaf,
    mutate: () => { moCallback?.(); flushRaf() },
    observedOptions: () => observedOptions,
    selectors: () => selectorsLog,
    unmount() { stop() },
    cleanup() {
      delete globalThis.window
      delete globalThis.document
      delete globalThis.requestAnimationFrame
      delete globalThis.cancelAnimationFrame
      delete globalThis.MutationObserver
    },
  }
}

const OVERLAY_SRC = readFileSync(join(ROOT, 'src', 'client', 'effects', 'native-trigger-overlay.ts'), 'utf8')
const HEADER_TSX = readFileSync(join(ROOT, 'src', 'client', 'MobileSessionHeader.tsx'), 'utf8')
const { HEADER_CSS } = require('../src/client/styles/header.css.ts')
const { LAYOUT_CSS } = require('../src/client/styles/layout.css.ts')
const phone = HEADER_CSS.slice(HEADER_CSS.indexOf('@media (max-width: 767px)'))

test('overlay and pill fallback share the tightened host-contract selectors', async () => {
  const contracts = await import('../src/client/compat/host-contracts.ts')
  assert.match(contracts.LEGACY_SUBAGENT_TRIGGER, /aria-haspopup="tree"/)
  assert.match(contracts.LEGACY_SUBAGENT_TRIGGER, /aria-haspopup="dialog"/)
  assert.match(contracts.LEGACY_SUBAGENT_TRIGGER, /:not\(\[data-context-menu-trigger\]\)/)
  assert.match(contracts.LEGACY_JOBS_TRIGGER, /:not\(\[data-session-panel-toggle\]\)/)
  assert.match(contracts.LEGACY_JOBS_TRIGGER, /:not\(\[data-schedule-reminder-entry\]\)/)
  assert.match(contracts.LEGACY_JOBS_TRIGGER, /:not\(\[data-context-menu-trigger\]\)/)
  assert.ok(contracts.LEGACY_TRIGGER_EXCLUDED_ANCESTOR.includes('conversation.session.header.utilities'))
  assert.ok(OVERLAY_SRC.includes('LEGACY_SUBAGENT_TRIGGER'), 'overlay uses the subagent contract selector')
  assert.ok(OVERLAY_SRC.includes('LEGACY_JOBS_TRIGGER'), 'overlay uses the jobs contract selector')
  assert.ok(OVERLAY_SRC.includes('isLegacyTriggerExcluded'), 'overlay shares the excluded-trigger helper')
  assert.ok(OVERLAY_SRC.includes('SESSION_PANEL_TOGGLE'), 'overlay checks the Session Panel toggle')
  assert.ok(HEADER_TSX.includes('findLegacyTrigger'), 'pill fallback uses the shared trigger lookup')
  assert.ok(HEADER_TSX.includes('SESSION_PANEL_TOGGLE'), 'pill bridge uses the Session Panel toggle contract')
  assert.ok(HEADER_TSX.includes('HDR-SUBAGENT-TRIGGER') && HEADER_TSX.includes('HDR-JOBS-TRIGGER'))
  assert.ok(HEADER_TSX.includes('reportContractDegraded'), 'missing both triggers reports degradation before fallback')
  assert.ok(HEADER_TSX.includes('openSessionPanelSection'))
})

test('header CSS keeps unpinned subagent/job triggers hidden and only un-hides [data-team-action]', () => {
  assert.doesNotMatch(
    phone,
    /\[data-slot="conversation\.header"\] header \[data-slot="conversation\.session\.header\.actions"\] :not\(\[data-slot-item\]\):has\(> button\[class\$="_trigger"\]\)/,
    'unpinned subagent/job triggers in header.actions must stay hidden instead of blanket display:contents',
  )
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[data-slot="conversation\.session\.header\.actions"\] \[data-team-action\]:has\(> button\[class\$="_trigger"\]\)\s*\{\s*display: contents !important;/,
    'only [data-team-action] stays unhidden via display:contents',
  )
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[data-slot="conversation\.session\.header\.lineage"\] > \*:has\(> button\[class\$="_trigger"\]\)\s*\{\s*display: none !important;/,
    'unpinned subagent triggers in header.lineage stay hidden until place() sets inline display:block !important',
  )
})

test('re-syncs on data-mobile-view/data-view transitions, skips team/schedule triggers, and overlays multiple headers independently', async () => {
  const sim = await bootOverlay({
    phone: true,
    subagentPopup: 'dialog',
    includeTeamAction: true,
    includeScheduleEntry: true,
  })
  try {
    const filter = sim.observedOptions()?.attributeFilter ?? []
    assert.ok(filter.includes('data-mobile-view'), 'observer must watch data-mobile-view for home -> session switches')
    assert.ok(filter.includes('data-view'), 'observer must watch data-view for mobile home visibility changes')

    // Start with header hidden on Home (pill measures 0x0): triggers must stay unpinned
    sim.subPill.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 })
    sim.raf()
    assert.equal(sim.catalogTrigger.hasAttribute(TAKEN), false, '0x0 hidden pill leaves catalogTrigger hidden/unpinned')
    assert.equal(sim.subPill.hasAttribute(OVERLAID), false)
    assert.equal(sim.teamAction.hasAttribute(TAKEN), false, 'team action ahead in DOM is excluded')
    assert.equal(sim.scheduleEntry.hasAttribute(TAKEN), false, 'schedule entry ahead in DOM is excluded')
    assert.ok(sim.jobTrigger.hasAttribute(TAKEN), 'real jobTrigger after excluded controls is still overlay-pinned')

    // Transition to session view without mutating header children: pill now measures non-zero
    sim.subPill.getBoundingClientRect = () => ({ ...PILL_RECT, right: 0, bottom: 0 })
    sim.mutate()
    assert.ok(sim.catalogTrigger.hasAttribute(TAKEN), 'view-switch mutation syncs catalogTrigger onto pill')
    assert.ok(sim.subPill.hasAttribute(OVERLAID))

    // Back to Home (0x0 again): previously pinned catalogTrigger is released back to hidden
    sim.subPill.getBoundingClientRect = () => ({ left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 })
    sim.mutate()
    assertUnpinned(sim.catalogTrigger, 'catalogTrigger on return to home')
    assert.equal(sim.subPill.hasAttribute(OVERLAID), false)
  } finally { sim.cleanup() }

  // Multi-header DOM (e.g. main header + /side header): each header maps its own pill & trigger
  const multi = await bootOverlay({ phone: true, subagentPopup: 'dialog' })
  try {
    const oldPillParent = multi.subPill.parent
    oldPillParent.children = oldPillParent.children.filter((c) => c !== multi.subPill)
    multi.actionsSlot.children.push(multi.subPill)
    multi.subPill.parent = multi.actionsSlot
    multi.subPill.parentElement = multi.actionsSlot

    const sidePhase = makeEl('div', { 'data-phase': 'active' }, multi.body)
    const sideSlot = makeEl('div', { 'data-slot': 'conversation.header' }, sidePhase)
    const sideHeader = makeEl('header', {}, sideSlot)
    const sideRoot = makeEl('div', { class: 'ZxQ7_root' }, sideHeader)
    const sideTrig = makeEl('button', { class: 'ZxQ7_trigger', 'aria-haspopup': 'dialog' }, sideRoot)
    const sidePill = makeEl('button', { 'data-activity-kind': 'subagent' }, sideHeader)

    multi.raf()
    assert.ok(multi.catalogTrigger.hasAttribute(TAKEN), 'first header trigger pinned')
    assert.ok(sideTrig.hasAttribute(TAKEN), 'second header trigger also pinned')
    assert.ok(multi.subPill.hasAttribute(OVERLAID))
    assert.ok(sidePill.hasAttribute(OVERLAID))
  } finally { multi.cleanup() }
})

test('a question header alongside the session header leaves activity pill targeting intact', async () => {
  const sim = await bootOverlay({ phone: true })
  try {
    const composer = makeEl('div', { 'data-question-key': 'q' }, sim.phase)
    const question = makeEl('header', {}, composer)
    const button = makeEl('button', { class: 'Q_trigger' }, question)
    sim.raf()
    assert.ok(sim.jobTrigger.hasAttribute(TAKEN))
    assertUnpinned(button, 'question action')
  } finally { sim.cleanup() }
})

test('the overlay takes dialog subagent triggers too (0.2.2-rc.5) and ignores SessionPanelToggle (0.2.3-a3)', async () => {
  const simDialog = await bootOverlay({ phone: true, subagentPopup: 'dialog' })
  try {
    simDialog.raf()
    assert.ok(simDialog.catalogTrigger.hasAttribute(TAKEN), 'the 0.2.2 dialog catalog trigger is pinned over the pill')
    assert.ok(simDialog.subPill.hasAttribute(OVERLAID), 'subPill marked overlaid when dialog trigger is pinned')
    assert.equal(simDialog.switcher.hasAttribute(TAKEN), false, 'the dialog switcher stays untouched')
  } finally { simDialog.cleanup() }

  const simPanel = await bootOverlay({
    phone: true,
    subagentPopup: 'dialog',
    includeLegacySubagent: false,
    includeLegacyJob: false,
    includeSessionPanelToggle: true,
  })
  try {
    simPanel.raf()
    assert.equal(simPanel.sessionPanelToggle.hasAttribute(TAKEN), false, 'SessionPanelToggle must never be grabbed as JOBS_TRIGGER')
    assert.equal(simPanel.subPill.hasAttribute(OVERLAID), false, 'unmatched subPill keeps pointer-events for fallback click')
    assert.equal(simPanel.jobPill.hasAttribute(OVERLAID), false, 'unmatched jobPill keeps pointer-events for fallback click')
  } finally { simPanel.cleanup() }
})

test('header CSS hides non-slot _headerUtilities children (more menu) and gates activity-pill pointer-events on data-zen-overlaid', () => {
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[class\$="_headerUtilities"\] > :not\(\[data-slot="conversation\.session\.header\.utilities"\]\)\s*\{\s*display: none !important;/,
    'contextMenu.button sibling inside _headerUtilities must be hidden on phone',
  )
  assert.match(
    phone,
    /\[data-mobile-nav="activity-pill"\]\s*\{[^}]*pointer-events: auto;/,
    'activity-pill accepts taps by default so fallback works when no trigger overlays it',
  )
  assert.match(
    phone,
    /\[data-mobile-nav="activity-pill"\]\[data-zen-overlaid\]\s*\{\s*pointer-events: none;/,
    'overlaid activity-pill disables pointer-events so taps reach the overlaid trigger above it',
  )
})

test('the overlay takes the catalog trigger, never the breadcrumb switcher', async () => {
  const sim = await bootOverlay({ phone: true })
  try {
    sim.raf()
    assert.ok(sim.catalogTrigger.hasAttribute(TAKEN), 'the catalog trigger is pinned over the pill')
    assert.equal(sim.switcher.hasAttribute(TAKEN), false, 'the parent-session switcher (also tree, earlier in DOM) stays untouched')
    assert.equal(sim.switcher.style.cssText, '', 'the switcher was never styled')
    assert.ok(sim.jobTrigger.hasAttribute(TAKEN), 'the jobs trigger is still paired by its no-popup selector')
    assert.ok(
      sim.selectors().some((s) => s.includes('[class$="_trigger"]') && s.includes('[aria-haspopup="tree"]')),
      'the subagent query was narrowed by the trigger class tail',
    )
  } finally { sim.cleanup() }
})

function assertPinned(el, label) {
  const s = el.style.props
  assert.equal(s.get('position'), 'fixed !important', `${label} position`)
  assert.equal(s.get('left'), `${PILL_RECT.left}px !important`, `${label} left`)
  assert.equal(s.get('top'), `${PILL_RECT.top}px !important`, `${label} top`)
  assert.equal(s.get('width'), `${PILL_RECT.width}px !important`, `${label} width`)
  assert.equal(s.get('height'), `${PILL_RECT.height}px !important`, `${label} height`)
}

test('place() pins trigger AND anchor container to the pill rect', async () => {
  const sim = await bootOverlay({ phone: true })
  try {
    sim.raf()
    for (const [trigger, anchor] of [[sim.catalogTrigger, sim.catalogRoot], [sim.jobTrigger, sim.jobRoot]]) {
      assert.equal(trigger.parentElement, anchor, `${trigger.attrs.class} rootRef is the parent div`)
      assertPinned(trigger, trigger.attrs.class)
      assertPinned(anchor, `${anchor.attrs.class} (anchor)`)
      assert.equal(anchor.style.props.get('display'), 'block !important', 'anchor display beats the stylesheet contents dissolve')
      assert.equal(anchor.style.props.get('z-index'), '3 !important', 'anchor fixed stacking context must sit above header-activity (z-index: 1)')
      assert.equal(trigger.style.props.get('opacity'), '0 !important', 'trigger stays invisible')
      assert.equal(anchor.style.props.get('opacity'), undefined, 'the anchor needs no own opacity — its content is the hidden trigger')
    }
  } finally { sim.cleanup() }
})

const PINNED_PROPS = [
  'position', 'left', 'top', 'width', 'height', 'margin', 'padding', 'border',
  'display', 'opacity', 'overflow', 'pointer-events', 'z-index',
]

function assertUnpinned(el, label) {
  for (const prop of PINNED_PROPS) {
    assert.equal(el.style.props.has(prop), false, `${label} cleared ${prop}`)
  }
  assert.equal(el.hasAttribute(TAKEN), false, `${label} unmarked`)
}

test('release() clears both the trigger and the anchor container while preserving anchor-name', async () => {
  const sim = await bootOverlay({ phone: true })
  try {
    sim.raf()
    // The real release path: the width gate goes desktop (or the pill is
    // gone) and sync hands the elements back untouched.
    sim.mq.matches = false
    sim.raf()
    for (const el of [sim.catalogTrigger, sim.catalogRoot, sim.jobTrigger, sim.jobRoot]) {
      assertUnpinned(el, el.attrs.class)
    }
    assert.equal(sim.catalogTrigger.style.props.get('anchor-name'), '--dsh-subagents-1', 'subagent anchor-name survives release')
    assert.equal(sim.jobRoot.style.props.get('anchor-name'), '--dsh-jobs-1', 'jobs anchor-name survives release')
    assert.equal(sim.subPill.hasAttribute(OVERLAID), false, 'subPill overlay marker cleared on desktop')
    assert.equal(sim.jobPill.hasAttribute(OVERLAID), false, 'jobPill overlay marker cleared on desktop')
    assert.equal(sim.switcher.style.cssText, '', 'the switcher was never touched in the first place')
  } finally { sim.cleanup() }
})

test('unmount releases everything the overlay marked while preserving anchor-name', async () => {
  const sim = await bootOverlay({ phone: true })
  try {
    sim.raf()
    sim.unmount()
    for (const el of [sim.catalogTrigger, sim.catalogRoot, sim.jobTrigger, sim.jobRoot]) {
      assertUnpinned(el, el.attrs.class)
    }
    assert.equal(sim.catalogTrigger.style.props.get('anchor-name'), '--dsh-subagents-1', 'subagent anchor-name survives unmount')
    assert.equal(sim.jobRoot.style.props.get('anchor-name'), '--dsh-jobs-1', 'jobs anchor-name survives unmount')
    assert.equal(sim.subPill.hasAttribute(OVERLAID), false)
    assert.equal(sim.jobPill.hasAttribute(OVERLAID), false)
  } finally { sim.cleanup() }
})

test('the desktop width never pins anything', async () => {
  const sim = await bootOverlay({ phone: false })
  try {
    sim.raf()
    for (const el of [sim.catalogTrigger, sim.catalogRoot, sim.jobTrigger, sim.jobRoot]) {
      assertUnpinned(el, el.attrs.class)
    }
    assert.equal(sim.catalogTrigger.style.props.get('anchor-name'), '--dsh-subagents-1')
    assert.equal(sim.jobRoot.style.props.get('anchor-name'), '--dsh-jobs-1')
  } finally { sim.cleanup() }
})

test('the titleRow sheds container-type inside the phone block', () => {
  assert.ok(phone.length > 0, 'header.css.ts lost its phone media query')
  const rules = [...phone.matchAll(/\[data-slot="conversation\.header"\] header \[class\$="_titleRow"\]\s*\{([^}]*)\}/g)]
  assert.ok(
    rules.some(([, body]) => /container-type:\s*normal\s*!important/.test(body)),
    'container-type: inline-size makes titleRow the containing block for every descendant position:fixed',
  )
})

test('the breadcrumb parent link and separators hide; the trigger container stays', () => {
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[class\$="_crumbSeg"\]:not\(:last-child\)\s*\{[^}]*display:\s*none\s*!important/,
    'every crumb seg but the current one is hidden (0.2.1 parent crumbs own a tree popup)',
  )
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[class\$="_crumbSep"\]\s*\{[^}]*display:\s*none\s*!important/,
    'the dangling separator before the current title is hidden',
  )
})

test('body-portalled header menus get a safe-area + max-width floor', () => {
  assert.match(
    phone,
    /:root\s*\{[^}]*--dsh-frame-overlay-top:\s*calc\(var\(--mnav-sat\) \+ 12px\)/,
    'phone block must publish --dsh-frame-overlay-top for DSH overlays',
  )
  const rule = /\bbody > \[class\$="_menu"\]:not\(\[id\$="-menu"\]\):not\(\[role="menu"\]\):not\(\[role="listbox"\]\)\s*\{([^}]*)\}/.exec(phone)
  assert.ok(rule, 'the safe-area panel floor rule is missing from the phone block')
  assert.match(rule[1], /position:\s*fixed\s*!important/)
  assert.match(rule[1], /position-try-fallbacks:\s*none\s*!important/)
  assert.match(rule[1], /top:\s*calc\(var\(--mnav-sat\) \+ 82px\)\s*!important/)
  assert.match(rule[1], /bottom:\s*auto\s*!important/)
  assert.match(rule[1], /left:\s*12px\s*!important/)
  assert.match(rule[1], /right:\s*12px\s*!important/)
  assert.match(rule[1], /width:\s*calc\(100vw - 24px\)\s*!important/)
  assert.match(rule[1], /max-width:\s*calc\(100vw - 24px\)\s*!important/, 'narrow phones must not clip the panel')
  assert.match(rule[1], /max-height:\s*calc\(100dvh - var\(--mnav-sat\) - var\(--mnav-sab\) - 94px\)\s*!important/, 'the panel must stay inside top and bottom safe areas')

  const portalRule = /\bbody > \[data-document-portal\] \[data-subagent-panel\]\[class\$="_menu"\]:not\(\[data-model-menu\]\):not\(\[role="menu"\]\):not\(\[role="listbox"\]\)\s*\{([^}]*)\}/.exec(phone)
  assert.ok(portalRule, 'the 0.3.0 document-portal subagent popover floor rule is missing')
  assert.match(portalRule[1], /position:\s*fixed\s*!important/)
  assert.match(portalRule[1], /width:\s*calc\(100vw - 24px\)\s*!important/)
  assert.match(portalRule[0], /:not\(\[data-model-menu\]\)/)
  assert.match(portalRule[0], /:not\(\[role="menu"\]\)/)
  assert.match(portalRule[0], /:not\(\[role="listbox"\]\)/)
})

test('back button orders before agent-team trigger and agent-team label stays hidden on phone', () => {
  const backRule = /(?:^|\n)\s*\[data-mobile-nav="header-back"\]\s*\{([^}]*)\}/.exec(phone)
  assert.ok(backRule, 'header-back rule missing in phone block')
  assert.match(backRule[1], /order:\s*-1\b/, 'header-back must sit to the left of [data-team-action]')
  assert.match(
    phone,
    /\[data-slot="conversation\.header"\] header \[data-team-action\] \[class\$="_triggerLabel"\]\s*\{[^}]*display:\s*none\s*!important/,
    'shedding container-type on _titleRow disables the host container query, so hide _triggerLabel explicitly',
  )
})

test('right sidebar guide page scrolls vertically without clipping leading entries', () => {
  const guideRule = /\[data-sidebar-right-guide\]\s*\{([^}]*)\}/.exec(LAYOUT_CSS)
  assert.ok(guideRule, 'missing [data-sidebar-right-guide] rule in layout.css.ts')
  assert.match(guideRule[1], /overflow-y:\s*auto\s*!important/, 'guide must scroll when tab entries overflow')
  assert.match(guideRule[1], /justify-content:\s*flex-start\s*!important/, 'replace center alignment so top entries are not pushed above y=0')
  assert.match(LAYOUT_CSS, /\[data-sidebar-right-guide\] > :first-child\s*\{[^}]*margin-top:\s*auto\s*!important/, 'short guide lists stay centered via auto margins')
})

test('DSH 0.2.2-rc.1 AppFrame: centerCol is pinned to column 1 and drawerMask/leadingSeat are handled', () => {
  const { HOME_CSS } = require('../src/client/styles/home.css.ts')
  const { CHIPS_CSS } = require('../src/client/styles/chips.css.ts')
  assert.match(
    LAYOUT_CSS,
    /\[data-mobile-nav="frame"\] > \[class\$="_centerCol"\]\s*\{[^}]*grid-area:\s*1\s*\/\s*1\s*!important/,
    '0.2.2-rc.1 sets .centerCol { grid-area: 1/2 }, which lands in our 0px 2nd track unless overridden to 1/1',
  )
  assert.match(
    LAYOUT_CSS,
    /\[data-mobile-nav="frame"\] > \[data-sidebar-mask\]\s*\{[^}]*display:\s*none\s*!important/,
    '0.2.2-rc.1 inserts [data-sidebar-mask] before sidebarCol when < 768px',
  )
  assert.match(
    HOME_CSS,
    /\[data-mobile-nav="frame"\] > \[class\$="_sidebarCol"\][\s\S]*?\[data-mobile-nav="frame"\] > \[data-shell-leading\]\s*\{[^}]*display:\s*none\s*!important/,
    'phone shell must hide [class$="_sidebarCol"] and [data-shell-leading] even when [data-sidebar-mask] is :first-child',
  )
  assert.match(
    CHIPS_CSS,
    /\[data-mobile-nav="frame"\] > \[class\$="_sidebarCol"\]:has\(\[aria-modal="true"\][\s\S]*?visibility:\s*visible\s*!important/,
    'chips portal fix must match [class$="_sidebarCol"] and override 0.2.2-rc.1 visibility:hidden',
  )
})

test('activity dot pulses when running, warns on failure, rests green, and respects prefers-reduced-motion', () => {
  assert.match(HEADER_CSS, /\[data-activity-state="running"\][\s\S]*?animation: dsh-zen-activity-pulse/)
  assert.match(HEADER_CSS, /\[data-activity-state="warning"\][\s\S]*?--dsw-alias-state-warn-primary/)
  assert.match(HEADER_CSS, /\[data-mobile-nav="activity-dot"\]\s*\{[^}]*--dsw-alias-state-success-primary/)
  assert.match(HEADER_CSS, /prefers-reduced-motion: reduce\)\s*\{\s*\[data-activity-state="running"\][^}]*\{\s*animation: none/)
})

test('0.3.0 Session Panel toggle makes the legacy overlay stand down and releases any stale overlay', async () => {
  const present = await bootOverlay({ phone: true, includeSessionPanelToggle: true })
  try {
    present.raf()
    assert.equal(present.catalogTrigger.hasAttribute(TAKEN), false, 'legacy subagent trigger stays untouched when the panel toggle exists')
    assert.equal(present.jobTrigger.hasAttribute(TAKEN), false, 'legacy jobs trigger stays untouched when the panel toggle exists')
    assert.equal(present.subPill.hasAttribute(OVERLAID), false)
    assert.equal(present.jobPill.hasAttribute(OVERLAID), false)
  } finally { present.cleanup() }

  const late = await bootOverlay({ phone: true })
  try {
    late.raf()
    assert.ok(late.catalogTrigger.hasAttribute(TAKEN), 'legacy host still receives the old overlay')
    assert.ok(late.subPill.hasAttribute(OVERLAID))
    const lateToggle = makeEl('button', { 'data-session-panel-toggle': '' }, late.utilitiesSlot)
    late.mutate()
    assertUnpinned(late.catalogTrigger, 'catalogTrigger after toggle mounts')
    assertUnpinned(late.catalogRoot, 'catalogRoot after toggle mounts')
    assertUnpinned(late.jobTrigger, 'jobTrigger after toggle mounts')
    assertUnpinned(late.jobRoot, 'jobRoot after toggle mounts')
    assert.equal(lateToggle.hasAttribute(TAKEN), false)
    assert.equal(late.subPill.hasAttribute(OVERLAID), false)
    assert.equal(late.jobPill.hasAttribute(OVERLAID), false)
  } finally { late.cleanup() }
})

test('legacy trigger helper excludes utilities-slot and context-menu triggers', async () => {
  const { findLegacyTrigger } = await import('../src/client/compat/host-contracts.ts')
  const body = makeEl('body')
  const phase = makeEl('div', { 'data-phase': 'active' }, body)
  const slot = makeEl('div', { 'data-slot': 'conversation.header' }, phase)
  const header = makeEl('header', {}, slot)
  const utilities = makeEl('div', { 'data-slot': 'conversation.session.header.utilities' }, header)
  makeEl('button', { class: 'Live_trigger' }, utilities)
  const actions = makeEl('div', { 'data-slot': 'conversation.session.header.actions' }, header)
  makeEl('button', { class: 'Ctx_trigger', 'data-context-menu-trigger': '' }, actions)
  const real = makeEl('button', { class: 'Jobs_trigger' }, actions)
  const { LEGACY_JOBS_TRIGGER } = await import('../src/client/compat/host-contracts.ts')
  assert.equal(findLegacyTrigger(LEGACY_JOBS_TRIGGER, body), real)
})

function bootSessionPanelBridge() {
  const saved = {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    MutationObserver: globalThis.MutationObserver,
    document: globalThis.document,
  }
  const timers = []
  let nextTimer = 1
  globalThis.setTimeout = (cb, ms) => {
    const id = nextTimer++
    timers.push({ id, cb, ms, cleared: false })
    return id
  }
  globalThis.clearTimeout = (id) => {
    const timer = timers.find((entry) => entry.id === id)
    if (timer) timer.cleared = true
  }
  const observers = []
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; this.observed = false; this.disconnected = false; observers.push(this) }
    observe() { this.observed = true }
    disconnect() { this.disconnected = true; this.observed = false }
  }
  const body = makeEl('body')
  const phase = makeEl('div', { 'data-phase': 'active' }, body)
  const slot = makeEl('div', { 'data-slot': 'conversation.header' }, phase)
  const header = makeEl('header', {}, slot)
  const utilities = makeEl('div', { 'data-slot': 'conversation.session.header.utilities' }, header)
  const toggle = makeEl('button', { 'data-session-panel-toggle': '', 'aria-expanded': 'false' }, utilities)
  let panel = null
  let sections = {}
  const calls = { toggle: 0 }
  const removePanel = () => {
    if (panel === null) return
    body.children = body.children.filter((child) => child !== panel)
    panel.parent = null
    panel.parentElement = null
    panel = null
    sections = {}
  }
  toggle.onClick = () => {
    calls.toggle += 1
    const next = toggle.getAttribute('aria-expanded') !== 'true'
    toggle.setAttribute('aria-expanded', String(next))
    if (!next) removePanel()
  }
  const mountPanel = ({ collapsed = ['subagents', 'background-jobs'] } = {}) => {
    panel = makeEl('aside', { 'data-session-panel': 'overlay' }, body)
    sections = {}
    for (const id of ['subagents', 'background-jobs']) {
      const attrs = { 'data-session-panel-section': id }
      if (collapsed.includes(id)) attrs['data-section-collapsed'] = ''
      const sec = makeEl('section', attrs, panel)
      const collapse = makeEl('button', { 'data-section-collapse': '' }, sec)
      collapse.onClick = () => sec.removeAttribute('data-section-collapsed')
      sections[id] = { sec, collapse }
    }
    return sections
  }
  const walk = function* (n) { for (const child of n.children) { yield child; yield* walk(child) } }
  const doc = {
    body,
    documentElement: body,
    querySelector(selector) {
      for (const node of walk(body)) if (matches(selector, node)) return node
      return null
    },
    querySelectorAll(selector) {
      return [...walk(body)].filter((node) => matches(selector, node))
    },
  }
  globalThis.document = doc
  const notify = () => {
    for (const observer of observers) {
      if (observer.observed && !observer.disconnected) observer.cb([])
    }
  }
  const runTimer = (ms) => {
    const timer = timers.find((entry) => !entry.cleared && entry.ms === ms)
    if (!timer) return false
    timer.cleared = true
    timer.cb()
    return true
  }
  return {
    doc,
    toggle,
    calls,
    observers,
    timers,
    mountPanel,
    notify,
    runTimer,
    sections: () => sections,
    cleanup() {
      globalThis.setTimeout = saved.setTimeout
      globalThis.clearTimeout = saved.clearTimeout
      globalThis.MutationObserver = saved.MutationObserver
      if (saved.document === undefined) delete globalThis.document
      else globalThis.document = saved.document
    },
  }
}

test('0.3.0 Session Panel bridge opens the panel, waits via MutationObserver, expands the collapsed section, scrolls and highlights, then clears on timer', async () => {
  const sim = bootSessionPanelBridge()
  const { createSessionPanelBridge } = await import('../src/client/effects/session-panel-bridge.ts')
  const bridge = createSessionPanelBridge(sim.doc)
  try {
    assert.equal(bridge.openSessionPanelSection('subagents'), true)
    assert.equal(sim.calls.toggle, 1, 'the host toggle is clicked')
    assert.equal(sim.toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(sim.observers.length, 1, 'waits for the panel to mount via MutationObserver')
    assert.ok(sim.timers.some((entry) => entry.ms === 800 && !entry.cleared), 'wait observer has an 800ms timeout')
    const sections = sim.mountPanel()
    sim.notify()
    const sub = sections.subagents
    assert.equal(sub.sec.hasAttribute('data-section-collapsed'), false, 'collapsed subagents section is expanded')
    assert.equal(sub.collapse.clicked, 1)
    assert.deepEqual(sub.sec.scrollCalls, [{ block: 'nearest' }])
    assert.equal(sub.sec.getAttribute('data-zen-section-focus'), '1')
    assert.equal(sim.observers[0].disconnected, true, 'wait observer disconnects once the section is ready')
    const waitTimeout = sim.timers.find((entry) => entry.ms === 800)
    assert.equal(waitTimeout.cleared, true, 'the 800ms timeout is cancelled after success')
    assert.equal(sim.runTimer(900), true)
    assert.equal(sub.sec.hasAttribute('data-zen-section-focus'), false, 'focus cue clears after 900ms')
  } finally {
    bridge.dispose()
    sim.cleanup()
  }

  const quiet = bootSessionPanelBridge()
  const quietBridge = createSessionPanelBridge(quiet.doc)
  try {
    quietBridge.openSessionPanelSection('subagents')
    assert.equal(quiet.runTimer(800), true, 'timeout fires when the panel never mounts')
    assert.equal(quiet.observers[0].disconnected, true, 'timed-out wait observer disconnects')
    assert.equal(quietBridge.lastSectionId, null, 'timed-out wait resets lastSectionId')
    assert.match(quiet.doc.documentElement.getAttribute('data-zen-contract-degraded') ?? '', /SP-TOGGLE/)
  } finally {
    quietBridge.dispose()
    quiet.cleanup()
  }

  const race = bootSessionPanelBridge()
  const raceBridge = createSessionPanelBridge(race.doc)
  try {
    raceBridge.openSessionPanelSection('subagents')
    const firstObserver = race.observers[0]
    const sections = race.mountPanel({ collapsed: [], ids: ['background-jobs'] })
    raceBridge.openSessionPanelSection('background-jobs')
    assert.equal(firstObserver.disconnected, true, 'switching pills cancels the previous wait observer')
    assert.equal(sections['background-jobs'].sec.getAttribute('data-zen-section-focus'), '1')
    const lateSub = makeEl('section', { 'data-session-panel-section': 'subagents' }, sections.aside)
    race.notify()
    assert.equal(lateSub.hasAttribute('data-zen-section-focus'), false, 'late subagent section must not steal focus')
    assert.equal(sections['background-jobs'].sec.getAttribute('data-zen-section-focus'), '1')
  } finally {
    raceBridge.dispose()
    race.cleanup()
  }
})

test('0.3.0 Session Panel bridge: same pill closes, other pill switches section, dispose cleans pending state', async () => {
  const sim = bootSessionPanelBridge()
  const { createSessionPanelBridge } = await import('../src/client/effects/session-panel-bridge.ts')
  const bridge = createSessionPanelBridge(sim.doc)
  try {
    bridge.openSessionPanelSection('subagents')
    const sections = sim.mountPanel({ collapsed: [] })
    sim.notify()
    assert.equal(sections.subagents.sec.getAttribute('data-zen-section-focus'), '1')

    bridge.openSessionPanelSection('background-jobs')
    assert.equal(sim.calls.toggle, 1, 'switching sections keeps the panel open (no second toggle click)')
    assert.equal(sections.subagents.sec.hasAttribute('data-zen-section-focus'), false, 'previous section cue cleared')
    assert.equal(sections['background-jobs'].sec.getAttribute('data-zen-section-focus'), '1')
    assert.deepEqual(sections['background-jobs'].sec.scrollCalls, [{ block: 'nearest' }])
    assert.equal(bridge.lastSectionId, 'background-jobs')

    bridge.openSessionPanelSection('background-jobs')
    assert.equal(sim.calls.toggle, 2, 'tapping the same pill closes the open panel')
    assert.equal(bridge.lastSectionId, null)
    assert.equal(sections['background-jobs'].sec.hasAttribute('data-zen-section-focus'), false, 'closing clears the cue')
    assert.equal(sim.toggle.getAttribute('aria-expanded'), 'false')
  } finally {
    bridge.dispose()
    sim.cleanup()
  }

  const disposal = bootSessionPanelBridge()
  const disposalBridge = createSessionPanelBridge(disposal.doc)
  try {
    disposalBridge.openSessionPanelSection('subagents')
    disposalBridge.dispose()
    assert.equal(disposal.observers[0].disconnected, true)
    assert.equal(disposal.timers.find((entry) => entry.ms === 800)?.cleared, true)
  } finally {
    disposal.cleanup()
  }
})

test('contract degradation signal deduplicates seams, caps the log, and dispatches the event', async () => {
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    CustomEvent: globalThis.CustomEvent,
  }
  const attrs = new Map()
  const events = []
  const doc = {
    documentElement: {
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      setAttribute: (name, value) => { attrs.set(name, String(value)) },
    },
  }
  const win = {
    dispatchEvent(event) { events.push(event); return true },
  }
  globalThis.document = doc
  globalThis.window = win
  try {
    const { CONTRACT_DEGRADED_ATTR, reportContractDegraded } = await import('../src/client/compat/host-contracts.ts')
    reportContractDegraded('SEAM-A', 'one')
    reportContractDegraded('SEAM-A', 'again')
    reportContractDegraded('SEAM-B')
    assert.equal(attrs.get(CONTRACT_DEGRADED_ATTR), 'SEAM-A,SEAM-B')
    assert.equal(win.__DSH_ZEN_CONTRACT_DEGRADED__.length, 3)
    assert.equal(win.__DSH_ZEN_CONTRACT_DEGRADED__[0].detail, 'one')
    assert.equal(win.__DSH_ZEN_CONTRACT_DEGRADED__[2].seamId, 'SEAM-B')
    assert.equal(typeof win.__DSH_ZEN_CONTRACT_DEGRADED__[0].at, 'number')
    assert.equal(events.length, 3)
    assert.equal(events[0].type, 'dsh-zen:contract-degraded')
    assert.equal(events[0].detail.seamId, 'SEAM-A')
    for (let i = 0; i < 60; i += 1) reportContractDegraded(`BULK-${i}`)
    assert.equal(win.__DSH_ZEN_CONTRACT_DEGRADED__.length, 50, 'log is capped at 50 entries')
  } finally {
    if (saved.document === undefined) delete globalThis.document
    else globalThis.document = saved.document
    if (saved.window === undefined) delete globalThis.window
    else globalThis.window = saved.window
    if (saved.CustomEvent === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = saved.CustomEvent
  }
})
