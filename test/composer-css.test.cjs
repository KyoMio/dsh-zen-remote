'use strict'
const assert = require('node:assert/strict')
const test = require('node:test')

const strip = (block) => block.replace(/\/\*[\s\S]*?\*\//g, '')

const ROW = '[data-slot="conversation.composer.bar"] [class$="_card"] > [class$="_row"]'
const ROOT = '[data-slot="conversation.composer.bar"] > [class$="_root"]'
const TRAILING = ':is([class$="_trailing"], [class*="_trailing "])'
const STD = `${ROW} > ${TRAILING} > [class$="_standardControls"]`
const MODEL = `${STD} [data-slot="conversation.input.model"] > *:not([data-mobile-nav])`
const MODEL_TRIGGER = ':is([class$="_trigger"], [class*="_trigger "])'
const ESC = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

let sheet
const getCss = async () => {
  if (sheet === undefined) {
    sheet = (await import('../src/client/styles/composer.css.ts')).COMPOSER_CSS
  }
  return sheet
}

test('composer dock lines: every full-width entry claims order 1..4 and gates flex-wrap', async () => {
  const composer = await getCss()
  const FULL_WIDTH = [
    ['[data-testid="todo-panel"]', 1],
    ['[data-goal-bar]', 2],
    ['.timeline-dock', 2],
    ['[data-queue-dock]', 3],
    ['[data-mobile-nav="attach-chips"]', 4],
  ]

  for (const [marker, order] of FULL_WIDTH) {
    const legacySel = `[data-slot="conversation.input.dock"] > ${marker}`
    const itemSel = `[data-slot="conversation.input.dock"] > [data-slot-item] > ${marker}`
    const head = `${legacySel},\n  ${itemSel} {`
    const at = composer.indexOf(head)
    assert.ok(at !== -1, `the dual-gen dock rule for ${marker} must exist`)
    const body = composer.slice(at + head.length)
    const decls = strip(body.slice(0, body.indexOf('\n  }')))
    assert.match(decls, /flex: 1 0 100% !important;/)
    assert.match(decls, new RegExp(`order: ${order} !important;`))
  }

  assert.match(
    strip(composer),
    /\[data-slot="conversation\.input\.dock"\] > :where\(:not\(\[data-slot-item\]\)\),\s*\[data-slot="conversation\.input\.dock"\] > :where\(\[data-slot-item\]\) > \*/,
    'dock pill cage must wrap [data-slot-item] in :where() so specificity stays (0,1,0)',
  )

  const gate = /\[data-slot="conversation\.input\.dock"\]:has\(([^)]*)\) \{\s*flex-wrap: wrap/.exec(composer)
  assert.ok(gate, 'the wrap gate must exist')
  assert.ok(gate[1].includes('[data-zen-remote="remote-banner"]'), 'wrap gate missing [data-zen-remote="remote-banner"]')
  for (const [marker] of FULL_WIDTH) {
    assert.ok(gate[1].includes(marker), `wrap gate missing ${marker}`)
  }

  const bannerHead = '[data-slot="conversation.input.dock"] > [data-zen-remote="remote-banner"],\n  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-zen-remote="remote-banner"] {'
  const bannerAt = composer.indexOf(bannerHead)
  assert.ok(bannerAt !== -1, 'the dual-gen dock rule for [data-zen-remote="remote-banner"] must exist')
  const bannerDecls = strip(composer.slice(bannerAt + bannerHead.length, composer.indexOf('\n  }', bannerAt + bannerHead.length)))
  assert.match(bannerDecls, /flex: 1 0 100% !important;/)
  assert.match(bannerDecls, /order: 0 !important;/)

  assert.match(
    strip(composer),
    /\[data-slot="conversation\.input\.dock"\] > \.timeline-dock,\s*\[data-slot="conversation\.input\.dock"\] > \[data-slot-item\] > \.timeline-dock \{[^}]*min-height: 0 !important;[^}]*max-height: none !important;[^}]*overflow: visible !important;/,
    '.timeline-dock must opt out of the 26px pill cage without clipping its 36px bar',
  )
  assert.match(
    strip(composer),
    /\[data-slot="conversation\.input\.dock"\] \.timeline-dock-bar \{[^}]*width: 100% !important;[^}]*max-width: none !important;/,
    '.timeline-dock-bar must span the full mobile dock width',
  )
})

test('composer row gap: model seat drops margin-right:auto, trailing/ring owns the gap, ContextMeter lifts to dock', async () => {
  const composer = await getCss()
  const section = strip(composer.slice(
    composer.indexOf('--- 2. the running order'),
    composer.indexOf('--- 3. permission as icon-only'),
  ))

  const modelMatch = new RegExp(`${ESC(MODEL)} \\{([\\s\\S]*?)\\n  \\}`).exec(section)
  assert.ok(modelMatch)
  assert.doesNotMatch(modelMatch[1], /margin-right: auto/)

  assert.match(section, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_primary"\\] \\{\\s*margin-left: auto !important;`))
  assert.match(section, /\[class\$="_row"\]::before \{\s*content: '';\s*order: 6;\s*flex: 0 0 30px;\s*margin-left: auto;/)
  assert.match(section, new RegExp(`${ESC(ROOT)}:has\\(> \\[class\\$="_dock"\\] button\\) > \\[class\\$="_card"\\] > \\[class\\$="_row"\\] > ${ESC(TRAILING)} > \\[class\\$="_primary"\\] \\{\\s*margin-left: 0 !important;`))
  assert.match(section, new RegExp(`${ESC(ROOT)} > \\[class\\$="_dock"\\] \\{\\s*grid-area: 1 / 1 !important;\\s*align-self: end !important;\\s*justify-self: end !important;`))
  assert.doesNotMatch(section, /_dock"\] \{\s*position: absolute/)
  assert.match(section, /_dock"\] button\[class\$="_trigger"\] > span \{\s*display: none !important;/)
})

test('composer row shrink: modes does not shrink, model seat matches any plugin root and truncates', async () => {
  const composer = await getCss()
  const section = composer.slice(composer.indexOf('--- 1. flatten the two official groups'))
  assert.ok(section.length > 0)

  const modesRule = new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\] > \\[class\\$="_modes"\\] \\{([\\s\\S]*?)\\n  \\}`).exec(section)
  assert.ok(modesRule)
  const modes = strip(modesRule[1])
  assert.match(modes, /flex: 0 0 auto !important;/)
  assert.doesNotMatch(modes, /flex: 0 1/)
  assert.doesNotMatch(modes, /min-width: 0/)

  const modelRule = new RegExp(`${ESC(MODEL)} \\{([\\s\\S]*?)\\n  \\}`).exec(section)
  assert.ok(modelRule)
  const model = strip(modelRule[1])
  assert.match(model, /flex: 0 1 /)
  assert.match(model, /min-width: 0 !important;/)

  assert.match(composer, /\[data-slot="conversation\.input\.model"\] > \*/)
  assert.doesNotMatch(composer, /\[data-slot="conversation\.input\.model"\] > \[class\$="_root"\]/)
  assert.doesNotMatch(composer, /> \[data-slot="conversation\.input\.model"\]/)
  assert.match(composer, new RegExp(`${ESC(MODEL)} > button \\{[^}]*text-overflow: ellipsis !important;`))
  assert.match(composer, new RegExp(`${ESC(MODEL)} > ${ESC(MODEL_TRIGGER)},\\s*${ESC(MODEL)} > button \\{`))
  assert.match(composer, new RegExp(`${ESC(MODEL)} > ${ESC(MODEL_TRIGGER)} > \\[class\\$="_triggerLabel"\\] \\{[^}]*text-overflow: ellipsis !important;[^}]*white-space: nowrap !important;`))
  assert.match(composer, new RegExp(`${ESC(MODEL)} > ${ESC(MODEL_TRIGGER)} > :is\\(\\[class\\$="_triggerEffort"\\], \\[class\\$="_triggerCaption"\\]\\) \\{[^}]*flex: none !important;[^}]*white-space: nowrap !important;`))
  assert.match(section, /flex-wrap: nowrap !important;/)
})

test('voice input activity: respects [hidden] on _tools/_standardControls, orders _activity, and expands _activityExpanded cleanly', async () => {
  const composer = await getCss()
  const phoneStart = composer.indexOf('@media (max-width: 767px)')
  const phoneEnd = composer.indexOf('@media (min-width: 768px)')
  const phone = strip(composer.slice(phoneStart, phoneEnd))

  assert.match(phone, new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\]:not\\(\\[hidden\\]\\)`))
  assert.match(phone, new RegExp(`${ESC(STD)}:not\\(\\[hidden\\]\\)`))
  assert.match(phone, new RegExp(`${ESC(STD)} > :is\\(\\[class\\$="_model"\\], \\[class\\*="_model "\\]\\):not\\(\\[hidden\\]\\)\\s*\\{\\s*display: contents !important;`))
  assert.doesNotMatch(phone, new RegExp(`${ESC(ROW)} > \\[class\\$="_tools"\\],`))
  assert.doesNotMatch(phone, new RegExp(`${ESC(STD)}\\s*\\{`))

  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)},`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activity"\\]:empty\\s*\\{\\s*display: none !important;`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activity"\\]\\s*\\{[^}]*order: 5 !important;`))
  assert.match(phone, new RegExp(`${ESC(ROW)} > ${ESC(TRAILING)} > \\[class\\$="_activityExpanded"\\]\\s*\\{[^}]*order: 1 !important;[^}]*flex: 1 1 auto !important;`))
  assert.match(phone, new RegExp(`${ESC(ROOT)}:has\\(\\[class\\$="_activityExpanded"\\]\\) > \\[class\\$="_dock"\\]\\s*\\{\\s*display: none !important;`))
  assert.match(phone, new RegExp(`${ESC(ROOT)}:has\\(\\[class\\$="_activityExpanded"\\]\\) > \\[class\\$="_card"\\] > \\[class\\$="_row"\\]::before\\s*\\{\\s*display: none !important;`))
  assert.match(phone, new RegExp(`${ESC(ROOT)}:has\\(\\[class\\$="_activityExpanded"\\]\\) > \\[class\\$="_card"\\] > \\[class\\$="_row"\\] > ${ESC(TRAILING)} > \\[class\\$="_primary"\\]\\s*\\{\\s*margin-left: 0 !important;`))
})

test('KMN-12 phone attach chips: single-row nowrap scroll strip, compact image tile, 44vw file cap', async () => {
  const composer = await getCss()
  const phoneStart = composer.indexOf('@media (max-width: 767px)')
  const desktopStart = composer.indexOf('@media (min-width: 768px)')
  assert.ok(phoneStart !== -1 && desktopStart > phoneStart)
  const phone = strip(composer.slice(phoneStart, desktopStart))
  const outside = strip(composer.slice(0, phoneStart)) + strip(composer.slice(desktopStart))

  const chipsRule = /\[data-slot="conversation\.input\.dock"\] > \[data-mobile-nav="attach-chips"\],\s*\[data-slot="conversation\.input\.dock"\] > \[data-slot-item\] > \[data-mobile-nav="attach-chips"\] \{([^}]*)\}/.exec(phone)
  assert.ok(chipsRule, 'dual-gen attach-chips rule must live in the phone block')
  assert.match(chipsRule[1], /flex: 1 0 100% !important;/)
  assert.match(chipsRule[1], /order: 4 !important;/)
  assert.match(chipsRule[1], /flex-wrap: nowrap !important;/)
  assert.match(chipsRule[1], /overflow-x: auto !important;/)
  assert.match(chipsRule[1], /overflow-y: hidden !important;/)
  assert.match(chipsRule[1], /scrollbar-width: none !important;/)
  assert.match(chipsRule[1], /-webkit-overflow-scrolling: touch;/)
  assert.match(chipsRule[1], /margin-bottom: 0;/)
  assert.doesNotMatch(chipsRule[1], /margin-bottom:\s*-/)
  assert.doesNotMatch(chipsRule[1], /flex-wrap: wrap/)
  assert.doesNotMatch(chipsRule[1], /overflow: visible/)

  const scrollbar = /\[data-mobile-nav="attach-chips"\]::-webkit-scrollbar \{([^}]*)\}/.exec(phone)
  assert.ok(scrollbar, 'attach-chips scrollbar hide rule must live in the phone block')
  assert.match(scrollbar[1], /display: none !important;/)

  const chip = /\[data-mobile-nav="attach-chip"\] \{([^}]*)\}/.exec(phone)
  assert.ok(chip)
  assert.match(chip[1], /max-width: 44vw;/)

  const fileChip = /\[data-mobile-nav="attach-chip"\]\[data-kind="file"\] \{([^}]*)\}/.exec(phone)
  assert.ok(fileChip)
  assert.match(fileChip[1], /height: 26px;/)
  assert.match(fileChip[1], /border-radius: 999px;/)

  const imageChip = /\[data-mobile-nav="attach-chip"\]\[data-kind="image"\] \{([^}]*)\}/.exec(phone)
  assert.ok(imageChip)
  assert.match(imageChip[1], /width: 36px;/)
  assert.match(imageChip[1], /height: 36px;/)
  assert.match(imageChip[1], /border-radius: 8px;/)
  assert.doesNotMatch(imageChip[1], /overflow: hidden;/)

  const chipArt = /\n\s*\[data-mobile-nav="attach-chip-art"\] \{([^}]*)\}/.exec(phone)
  assert.ok(chipArt)
  assert.match(chipArt[1], /overflow: hidden;/)

  const imageChipArt = /\n\s*\[data-kind="image"\] > \[data-mobile-nav="attach-chip-art"\] \{([^}]*)\}/.exec(phone)
  assert.ok(imageChipArt)
  assert.match(imageChipArt[1], /border-radius: 8px;/)

  const imageRemove = /\[data-kind="image"\] > \[data-mobile-nav="attach-chip-remove"\] \{([^}]*)\}/.exec(phone)
  assert.ok(imageRemove)
  assert.match(imageRemove[1], /top: 1px;/)
  assert.match(imageRemove[1], /right: 1px;/)
  assert.match(imageRemove[1], /width: 16px;/)
  assert.match(imageRemove[1], /height: 16px;/)

  const removeActive = /\[data-mobile-nav="attach-chip-remove"\]:active svg \{([^}]*)\}/.exec(phone)
  assert.ok(removeActive, 'press feedback must scale the remove icon, not the hit area')
  assert.match(removeActive[1], /transform: scale\(\.9\);/)
  assert.doesNotMatch(phone, /\[data-mobile-nav="attach-chip-remove"\]:active\s*\{/)

  const chipName = /\[data-mobile-nav="attach-chip-name"\] \{([^}]*)\}/.exec(phone)
  assert.ok(chipName)
  assert.match(chipName[1], /overflow: hidden;/)
  assert.match(chipName[1], /white-space: nowrap;/)
  assert.match(chipName[1], /text-overflow: ellipsis;/)

  // No chip-shaping rule leaks into the global prefix or the >=768px desktop block.
  assert.doesNotMatch(outside, /data-mobile-nav="attach-chip"/)
  assert.doesNotMatch(outside, /attach-chips"\]::-webkit-scrollbar/)
  assert.doesNotMatch(outside, /44vw/)
  assert.doesNotMatch(outside, /width: 36px/)
})

test('KMN-12 phone composer input: mirror 52px, input 44px floor, viewport-scaled max-height clamp', async () => {
  const composer = await getCss()
  const phoneStart = composer.indexOf('@media (max-width: 767px)')
  const desktopStart = composer.indexOf('@media (min-width: 768px)')
  const phone = strip(composer.slice(phoneStart, desktopStart))
  const outside = strip(composer.slice(0, phoneStart)) + strip(composer.slice(desktopStart))

  const mirror = /\[data-slot="conversation\.composer\.bar"\] \[class\$="_card"\] \[class\$="_mirror"\] \{([^}]*)\}/.exec(phone)
  assert.ok(mirror)
  assert.match(mirror[1], /min-height: 52px !important;/)

  const input = /\[data-slot="conversation\.composer\.bar"\] \[data-composer-input\] \{([^}]*)\}/.exec(phone)
  assert.ok(input)
  assert.match(input[1], /padding-left: 12px !important;/)
  assert.match(input[1], /min-height: 44px !important;/)

  const seat = /\[class\$="_composerSeat"\] \{([^}]*)\}/.exec(phone)
  assert.ok(seat)
  assert.match(seat[1], /--dsh-composer-text-max-height: clamp\(112px, 28dvh, 156px\) !important;/)
  assert.doesNotMatch(phone, /--dsh-composer-text-max-height: 124px/)

  assert.doesNotMatch(outside, /--dsh-composer-text-max-height/)
  assert.doesNotMatch(outside, /min-height: 44px !important;/)
  assert.doesNotMatch(outside, /\[class\$="_mirror"\] \{/)
})
