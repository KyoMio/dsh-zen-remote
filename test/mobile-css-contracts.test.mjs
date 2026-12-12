import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { BASE_CSS } from '../src/client/styles/base.css.ts'
import { COMPAT_CSS } from '../src/client/styles/compat.css.ts'
import { COMPOSER_CSS } from '../src/client/styles/composer.css.ts'
import { CONTENT_CSS } from '../src/client/styles/content.css.ts'
import { HEADER_CSS } from '../src/client/styles/header.css.ts'
import { HOME_CSS } from '../src/client/styles/home.css.ts'
import { INFO_CSS } from '../src/client/styles/info.css.ts'
import { LAYOUT_CSS } from '../src/client/styles/layout.css.ts'
import { MISC_CSS } from '../src/client/styles/misc.css.ts'
import { en, zh } from '../src/client/locales.ts'

const ruleBody = (css, selector, label) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)
  assert.ok(match, `${label}: rule \`${selector}\` is gone`)
  return match[1].replace(/\/\*[\s\S]*?\*\//g, '')
}

test('tablet safe-area: >=1024px standalone rule and ungated :root variables', () => {
  const rule = /@media\s*\(min-width:\s*1024px\)\s*and\s*\(display-mode:\s*standalone\)\s*\{\s*:has\(\s*>\s*\[data-shell-overlay\]\)\s*\{([^}]*)\}\s*\}/.exec(MISC_CSS)
  assert.ok(rule, 'the >=1024px standalone safe-area rule is missing from MISC_CSS')
  const body = rule[1]
  assert.match(body, /box-sizing:\s*border-box\s*!important/)
  assert.match(body, /padding-top:\s*var\(--mnav-sat\)\s*!important/)
  assert.match(body, /padding-bottom:\s*var\(--mnav-sab\)\s*!important/)
  assert.ok(/min-width:\s*1024px/.test(rule[0]) && /display-mode:\s*standalone/.test(rule[0]))

  const rootVars = /:root\s*\{[^}]*--mnav-sat:\s*env\(safe-area-inset-top,\s*0px\)[^}]*--mnav-sab:\s*env\(safe-area-inset-bottom,\s*0px\)[^}]*\}/.exec(BASE_CSS)
  assert.ok(rootVars, '--mnav-sat/--mnav-sab must stay defined on :root in BASE_CSS')
  assert.ok(!/@media[^{]*\{[^@]*:root\s*\{[^}]*--mnav-sat/.test(BASE_CSS))
})

test('iOS status-bar cap and sticky opaque top bars on phone', () => {
  const phoneStart = HEADER_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const globalPrefix = HEADER_CSS.slice(0, phoneStart)
  const phoneBlock = HEADER_CSS.slice(phoneStart)

  assert.match(globalPrefix, /\[data-mobile-nav="status-bar-cap"\][\s\S]*?\{\s*display:\s*none;\s*\}/)
  const capRule = ruleBody(phoneBlock, '[data-mobile-nav="status-bar-cap"]', 'HEADER_CSS phone')
  assert.match(capRule, /display:\s*block;/)
  assert.match(capRule, /position:\s*fixed;/)
  assert.match(capRule, /top:\s*0;/)
  assert.match(capRule, /height:\s*var\(--mnav-sat\);/)
  assert.match(capRule, /background:\s*var\(--dsw-alias-bg-base,\s*#ffffff\);/)
  assert.match(capRule, /pointer-events:\s*none;/)
  const capZ = Number(/z-index:\s*(\d+)/.exec(capRule)?.[1])

  const headerRule = ruleBody(phoneBlock, '[data-slot="conversation.header"] header', 'HEADER_CSS phone header')
  assert.match(headerRule, /position:\s*sticky;/)
  // The host's overflow-hidden conversation begins at the frame's padded edge.
  const frame = ruleBody(LAYOUT_CSS, '[data-mobile-nav="frame"]', 'LAYOUT_CSS frame')
  assert.match(frame, /padding-top:\s*var\(--mnav-sat\)/)
  assert.match(headerRule, /top:\s*0;/)
  assert.match(headerRule, /background:\s*var\(--dsw-alias-bg-base,\s*#ffffff\);/)

  const homePhoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(homePhoneStart > 0)
  // rc.3 let the previous session show through the top of the list.
  // Check against the installed host when the DSH dependency is updated.
  const appFrame = fs.readFileSync(new URL('../node_modules/@deepseek-ai/dsh-client-ui-layout/src/client/AppFrame.module.css', import.meta.url), 'utf8')
  const overlay = ruleBody(appFrame, '.overlayLayer', 'DSH AppFrame')
  const home = ruleBody(HOME_CSS.slice(homePhoneStart), '[data-mobile-nav="home"]', 'HOME_CSS phone')
  const overlayZ = Number(/z-index:\s*(\d+)/.exec(overlay)?.[1])
  const homeZ = Number(/z-index:\s*(\d+)/.exec(home)?.[1])
  assert.ok(overlayZ < homeZ && homeZ < capZ,
    `Check the top strip in AppFrame and keep overlayLayer (${overlayZ}) < home (${homeZ}) < status-bar-cap (${capZ})`)

  const homeTopRule = ruleBody(HOME_CSS.slice(homePhoneStart), '[data-mobile-nav="home-top"]', 'HOME_CSS phone home-top')
  assert.match(homeTopRule, /position:\s*sticky;/)
  assert.match(homeTopRule, /top:\s*var\(--mnav-sat\);/)
  assert.match(homeTopRule, /background:\s*var\(--dsw-alias-bg-base,\s*#ffffff\);/)
})

test('standalone phone keeps an opaque sample at the top even with zero safe-area inset', () => {
  const phone = HEADER_CSS.slice(HEADER_CSS.indexOf('@media (max-width: 767px)'))
  const standalone = /@media\s*\(display-mode:\s*standalone\)\s*\{\s*\[data-mobile-nav="status-bar-cap"\]\s*\{([^}]+)\}/.exec(phone)
  assert.ok(standalone, 'zero-inset standalone needs a nonempty fixed backing above the shell overlay')
  const height = Number(/min-height:\s*(\d+)px/.exec(standalone[1])?.[1])
  assert.ok(height >= 6 && height <= 8, 'cover WebKit’s 4–6px sample without covering the title')
})

test('the message fade belongs to the active session header', () => {
  const fade = ruleBody(HEADER_CSS, '[data-mobile-view="session"] [data-phase="active"] [data-slot="conversation.header"] header:not([class$="_headerBlank"])::after', 'active session fade')
  assert.match(fade, /content:\s*['"]{2}/)
  assert.match(fade, /position:\s*absolute/)
  assert.match(fade, /height:\s*20px\b/)
  assert.match(fade, /bottom:\s*auto/)
  assert.match(fade, /top:\s*100%/)
  assert.match(fade, /background:\s*linear-gradient\(/)
  assert.match(fade, /pointer-events:\s*none/)
})

test('composer bar bottom clearance in phone browser and standalone PWA', () => {
  const phoneStart = COMPOSER_CSS.indexOf('@media (max-width: 767px) {')
  const standaloneStart = COMPOSER_CSS.indexOf('@media (max-width: 767px) and (display-mode: standalone)')
  assert.ok(phoneStart !== -1 && standaloneStart > phoneStart)
  const phoneBlock = COMPOSER_CSS.slice(phoneStart, standaloneStart)
  const standaloneBlock = COMPOSER_CSS.slice(standaloneStart)

  const phoneBarRule = ruleBody(phoneBlock, '[data-slot="conversation.composer.bar"] > [class$="_root"]', 'COMPOSER_CSS phone bar')
  assert.match(phoneBarRule, /padding-bottom:\s*clamp\(12px,\s*var\(--mnav-sab\),\s*20px\)\s*!important;/)

  const standaloneBarRule = ruleBody(standaloneBlock, '[data-slot="conversation.composer.bar"] > [class$="_root"]', 'COMPOSER_CSS standalone bar')
  assert.match(standaloneBarRule, /padding-bottom:\s*clamp\(22px,\s*var\(--mnav-sab\),\s*28px\)\s*!important;/)
})

test('info-sheet stacking promotion and UI-1 turn-tail clock + info-card stat keys', () => {
  const HOST_COMPOSER_SEAT = 7
  const HOST_SCROLL_TO_BOTTOM = 8

  const promotion = /\[data-slot="conversation\.header"\]\s*header:has\(\[data-mobile-nav="info-layer"\]\)\s*\{([^}]*)\}/.exec(INFO_CSS)
  assert.ok(promotion, 'header-promotion rule missing in INFO_CSS')
  const z = Number(/z-index:\s*(\d+)/.exec(promotion[1])?.[1])
  assert.ok(Number.isFinite(z) && z > HOST_SCROLL_TO_BOTTOM && z > HOST_COMPOSER_SEAT)
  assert.ok(!/header:has\(>\s*\[data-mobile-nav="info-layer"\]\)/.test(INFO_CSS))

  const phone = /@media \(max-width: 767px\) \{/.exec(INFO_CSS)
  assert.ok(phone && promotion.index > phone.index)

  const tailTime = ruleBody(CONTENT_CSS, '[data-chat-flow-kind="turn-tail"] [class$="_actions"] [class$="_timeEnd"]', 'CONTENT_CSS')
  assert.ok(/white-space:\s*nowrap\s*!important/.test(tailTime))
  assert.ok(!/flex-basis:\s*100%/.test(tailTime))
  assert.ok(!/white-space:\s*normal/.test(tailTime))
  assert.ok(/flex:\s*none\s*!important/.test(tailTime))

  const rowTime = ruleBody(LAYOUT_CSS, '[data-phase] [class$="_actions"] [class$="_timeEnd"]', 'LAYOUT_CSS')
  assert.ok(/flex:\s*none\s*!important/.test(rowTime))
  assert.ok(!/min-width:\s*0/.test(rowTime) && !/flex:\s*0 1 auto/.test(rowTime))

  const endInfo = ruleBody(CONTENT_CSS, '[data-chat-flow-kind="turn-tail"] [class$="_actions"] [class$="_endInfo"]', 'CONTENT_CSS')
  assert.ok(/flex:\s*none/.test(endInfo))
  const tailRows = [...CONTENT_CSS.matchAll(/\n\s*\[data-chat-flow-kind="turn-tail"\] \[class\$="_actions"\]\s*\{([^}]*)\}/g)]
  const tailRow = tailRows.map((m) => m[1]).find((body) => /flex-wrap/.test(body))
  assert.ok(tailRow)
  assert.ok(/height:\s*auto\s*!important/.test(tailRow) && /overflow:\s*visible\s*!important/.test(tailRow))

  const contentPhone = /@media \(max-width: 767px\) \{/.exec(CONTENT_CSS)
  assert.ok(contentPhone && CONTENT_CSS.indexOf('[data-chat-flow-kind="turn-tail"]') > contentPhone.index)

  for (const [name, dict] of [['zh', zh], ['en', en]]) {
    for (const key of ['infoStatTurnsSteps', 'infoStatSpeed']) {
      assert.ok(typeof dict[key] === 'string' && dict[key].length > 0, `locales ${name} missing ${key}`)
    }
  }
})

test('dsh-market compat CSS: gated by exact package name, phone-only, close button survives', () => {
  const MARKET = '.dshm-ver[title="@ace-zone/dsh-market"]'
  const sliced = COMPAT_CSS.slice(COMPAT_CSS.indexOf('@ace-zone/dsh-market: modal header'))
  assert.ok(sliced.length > 0)
  const nextDivider = sliced.indexOf('/* ---------- ')
  const section = nextDivider === -1 ? sliced : sliced.slice(0, nextDivider)

  const media = section.match(/@media \(max-width: 767px\) \{([\s\S]*)\n  \}/)
  assert.ok(media)
  const selectors = media[1]
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.endsWith(',') || line.endsWith('{'))
    .filter((line) => !line.startsWith('/*') && !line.startsWith('*'))
  assert.ok(selectors.length >= 5)
  for (const selector of selectors) {
    assert.ok(selector.startsWith(`body:has(${MARKET})`), `ungated dsh-market selector: ${selector}`)
  }

  const hidden = section.match(/([\s\S]*?)\{\n      display: none !important/)
  assert.ok(hidden)
  assert.doesNotMatch(hidden[1], /dshm-close/)
  assert.doesNotMatch(hidden[1], /dshm-title/)
  assert.match(hidden[1], /> a\.dshm-viewbtn/)
  assert.match(section, /\.dshm-head > \.dshm-close \{[\s\S]*?flex: 0 0 auto !important/)
  assert.match(section, /\.dshm-head > \.dshm-title \{[\s\S]*?min-width: 0 !important/)
})

test('dsh-vision-router compat CSS: single eye icon, 28px round, phone-only, attribute-gated', () => {
  const sliced = COMPAT_CSS.slice(COMPAT_CSS.indexOf('dsh-vision-router: composer vision toggle'))
  assert.ok(sliced.length > 0)
  const nextDivider = sliced.indexOf('/* ---------- ', 10)
  const section = nextDivider === -1 ? sliced : sliced.slice(0, nextDivider)

  assert.match(section, /\[data-vision-router-mode-toggle\] > span \{\s*display: none !important;/)
  assert.match(section, /\[data-vision-router-mode-toggle\] > svg ~ svg \{\s*display: none !important;/)
  assert.match(section, /\[data-vision-router-mode-toggle\]:has\(svg\)::before \{\s*content: none !important;/)
  assert.match(section, /\[data-vision-router-mode-toggle\]::before \{\s*content: '';/)
  assert.match(section, /width: 28px !important;/)
  assert.match(section, /border-radius: 999px !important;/)
  assert.match(section, /@media \(max-width: 767px\) \{/)

  const selectors = section.match(/^\s{4}\[data-slot=.*$/gm) || []
  assert.ok(selectors.length > 0)
  for (const line of selectors) {
    assert.match(line, /\[data-vision-router-mode-toggle\]/, `ungated selector: ${line.trim()}`)
  }
})

test('T9: pwa/app.css gates input 16px floor and pre code scroll under max-width: 1023px and touch-gestures defers null body mount', () => {
  const appCss = fs.readFileSync(path.join(import.meta.dirname, '..', 'pwa', 'app.css'), 'utf8')
  const mediaBlocks = [...appCss.matchAll(/@media\s*\(max-width:\s*1023px\)\s*\{([\s\S]*?\n)\}/g)].map((m) => m[1])
  assert.ok(mediaBlocks.length >= 2, 'pwa/app.css must wrap mobile input and pre rules in @media (max-width: 1023px)')
  const combinedMedia = mediaBlocks.join('\n')
  assert.match(combinedMedia, /html:not\(\[data-lan-device="desktop"\]\)\s+input:not\(\[type="file"\]\)/)
  assert.match(combinedMedia, /html:not\(\[data-lan-device="desktop"\]\)\s+pre,/)

  const touchJs = fs.readFileSync(path.join(import.meta.dirname, '..', 'pwa', 'touch-gestures.js'), 'utf8')
  assert.match(touchJs, /DOMContentLoaded/)
})

/** Evaluate a `:is([class*="_x_"], [class$="_x"], [class*="_x "])` clause against a class attribute string. */
function matchesDualGenClassClause(clause, classAttr) {
  const inner = clause.match(/^:is\((.+)\)$/)?.[1]
  assert.ok(inner, `expected :is(...) clause, got: ${clause}`)
  const branches = inner.split(',').map((s) => s.trim())
  return branches.some((b) => {
    const contains = b.match(/^\[class\*="([^"]+)"\]$/)
    if (contains) return classAttr.includes(contains[1])
    const ends = b.match(/^\[class\$="([^"]+)"\]$/)
    if (ends) return classAttr.endsWith(ends[1])
    assert.fail(`unexpected selector branch: ${b}`)
  })
}

test('D23-4: ui-primitives dual-generation CSS Module selectors match _local_hash and hash_local without prefix collisions', () => {
  const cases = [
    { name: 'CONTENT_CSS markdown', css: CONTENT_CSS, local: 'markdown', occurrences: 3 },
    { name: 'CONTENT_CSS tableScroll', css: CONTENT_CSS, local: 'tableScroll', occurrences: 3 },
    { name: 'LAYOUT_CSS text', css: LAYOUT_CSS, local: 'text', occurrences: 1 },
    { name: 'COMPAT_CSS itemIcon', css: COMPAT_CSS, local: 'itemIcon', occurrences: 1 },
  ]

  for (const { name, css, local, occurrences } of cases) {
    // No bare legacy `[class*="_<local>_"]` outside `:is(...)` may remain.
    const bareLegacy = new RegExp(`(?<!:is\\()\\[class\\*="_${local}_"\\]`, 'g')
    assert.equal(css.match(bareLegacy), null, `${name}: bare legacy [class*="_${local}_"] must not remain`)

    const clauseRe = new RegExp(`:is\\(\\[class\\*="_${local}_"\\],\\s*\\[class\\$="_${local}"\\],\\s*\\[class\\*="_${local} "\\]\\)`, 'g')
    const matchedClauses = css.match(clauseRe) ?? []
    assert.equal(matchedClauses.length, occurrences, `${name}: expected ${occurrences} dual-gen clause(s)`)

    for (const clause of matchedClauses) {
      assert.equal(matchesDualGenClassClause(clause, `_${local}_8a3f2`), true, `${name}: old _local_hash`)
      assert.equal(matchesDualGenClassClause(clause, `foo _${local}_8a3f2 bar`), true, `${name}: old _local_hash multi-class`)
      assert.equal(matchesDualGenClassClause(clause, `8a3f2_${local}`), true, `${name}: new hash_local`)
      assert.equal(matchesDualGenClassClause(clause, `8a3f2_${local} extra`), true, `${name}: new hash_local first-of-many`)
      assert.equal(matchesDualGenClassClause(clause, `other 8a3f2_${local}`), true, `${name}: new hash_local last-of-many`)
      assert.equal(matchesDualGenClassClause(clause, `other 8a3f2_${local} extra`), true, `${name}: new hash_local middle`)
      assert.equal(matchesDualGenClassClause(clause, `8a3f2_${local}Compact`), false, `${name}: no suffix prefix collision`)
      assert.equal(matchesDualGenClassClause(clause, `_${local}Extra_8a3f2`), false, `${name}: no legacy prefix collision`)
    }
  }

  const menuRule = COMPAT_CSS.match(/button\[role="menuitem"\]:not\(:has\((:is\([^)]+\))\)\)::before/)
  assert.ok(menuRule, 'compat permission menu :not(:has(:is(...)))::before rule must exist')
  const iconClause = menuRule[1]
  for (const childClass of ['_itemIcon_8a3f2', '8a3f2_itemIcon', '8a3f2_itemIcon extra']) {
    const triggersFallbackBefore = !matchesDualGenClassClause(iconClause, childClass)
    assert.equal(triggersFallbackBefore, false, `item with child "${childClass}" must not trigger duplicate ::before icon`)
  }
  assert.equal(!matchesDualGenClassClause(iconClause, '8a3f2_itemIconExtra'), true, 'unrelated class still gets fallback icon')
})

test('phone hides floating better-sidebar dock-fallback and bottom-toggle buttons while keeping desktop untouched', () => {
  const phoneStart = HEADER_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const globalPrefix = HEADER_CSS.slice(0, phoneStart)
  const phoneBlock = HEADER_CSS.slice(phoneStart)

  assert.doesNotMatch(globalPrefix, /data-dsh-dock-fallback|data-dsh-bottom-toggle/)
  const dockRule = /\[data-dsh-dock-fallback\],\s*\[data-dsh-bottom-toggle\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(dockRule, 'phone header block must hide [data-dsh-dock-fallback] and [data-dsh-bottom-toggle]')
  assert.match(dockRule[1], /display:\s*none\s*!important;/)
})

test('mobile PWA hides only the inspector launcher in the shell overlay', () => {
  // rc.1 renders an empty data-slot-item. The plugin name and button class survive locale changes.
  const phoneStart = MISC_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const launcher = ruleBody(
    MISC_CSS.slice(0, phoneStart),
    'html:has(link[rel="manifest"]) [data-slot="shell.overlay"] [data-plugin="@deepseek-ai/dsh-experimental-inspector"] button[class$="_launcher"]',
    'MISC_CSS <=1023px PWA inspector launcher',
  )
  assert.match(launcher, /display:\s*none\s*!important;/)
  assert.doesNotMatch(MISC_CSS.slice(phoneStart), /dsh-experimental-inspector/)
})

test('alpha.4 cleanup: dead textarea rules removed; RecoveryCard, SessionPanelToggle, and phone Hero chips handled', () => {
  assert.doesNotMatch(LAYOUT_CSS, /:has\(textarea|textarea:placeholder-shown/)
  assert.doesNotMatch(MISC_CSS, /:has\(textarea|textarea:placeholder-shown/)

  // RecoveryCard: lives inside the leading @media (max-width: 1023px) block opened in LAYOUT_CSS.
  const phoneStart = MISC_CSS.indexOf('@media (max-width: 767px)')
  const tabletStart = MISC_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  const desktopStart = MISC_CSS.indexOf('@media (min-width: 1024px)')
  assert.ok(phoneStart > 0 && tabletStart > phoneStart && desktopStart > tabletStart)

  const mobile1023Prefix = MISC_CSS.slice(0, phoneStart)
  const phoneMiscBlock = MISC_CSS.slice(phoneStart, tabletStart)
  const tabletMiscBlock = MISC_CSS.slice(tabletStart, desktopStart)

  const recoveryHide = ruleBody(
    mobile1023Prefix,
    '[data-shell-overlay]:has([data-mobile-nav="home"]) [data-slot-item="session-auto-resume.card"]',
    'MISC_CSS <=1023px RecoveryCard home hide',
  )
  assert.match(recoveryHide, /display:\s*none\s*!important;/)

  const recoveryCard = ruleBody(
    mobile1023Prefix,
    '[data-slot-item="session-auto-resume.card"] > section',
    'MISC_CSS <=1023px RecoveryCard geometry',
  )
  assert.match(recoveryCard, /z-index:\s*25\s*!important;/)
  assert.match(recoveryCard, /var\(--mnav-sat,\s*0px\)/)
  assert.match(recoveryCard, /var\(--mnav-sab,\s*0px\)/)

  // Phone hides SessionPanelToggle completely (right sidebar remains entry point).
  const headerPhoneStart = HEADER_CSS.indexOf('@media (max-width: 767px)')
  assert.doesNotMatch(HEADER_CSS.slice(0, headerPhoneStart), /data-session-panel-toggle/)
  const phoneToggle = ruleBody(
    HEADER_CSS.slice(headerPhoneStart),
    '[data-slot="conversation.header"] header [data-session-panel-toggle]',
    'HEADER_CSS phone SessionPanelToggle',
  )
  assert.match(phoneToggle, /display:\s*none\s*!important;/)

  // Tablet hides only the redundant .title inside SessionPanelToggle (icon + count stay visible).
  const tabletToggleTitle = ruleBody(
    tabletMiscBlock,
    '[data-slot="conversation.header"] header [data-session-panel-toggle] :is([class*="_title_"], [class$="_title"], [class*="_title "])',
    'MISC_CSS tablet SessionPanelToggle title',
  )
  assert.match(tabletToggleTitle, /display:\s*none\s*!important;/)

  // Phone Hero chips wrap cleanly across dual-gen hashed class names without overflow.
  const heroRow = ruleBody(
    phoneMiscBlock,
    '[data-phase="hero"] :is([class*="_heroWorkspaceRow_"], [class$="_heroWorkspaceRow"], [class*="_heroWorkspaceRow "])',
    'MISC_CSS phone heroWorkspaceRow',
  )
  assert.match(heroRow, /flex-wrap:\s*wrap\s*!important;/)

  const heroOpts = ruleBody(
    phoneMiscBlock,
    '[data-phase="hero"] :is([class*="_heroOptions_"], [class$="_heroOptions"], [class*="_heroOptions "])',
    'MISC_CSS phone heroOptions',
  )
  assert.match(heroOpts, /flex-wrap:\s*wrap\s*!important;/)

  const envBtnMatch = /\[data-phase="hero"\] \[data-environment\] button,\s*\[data-phase="hero"\] \[data-exec-host\] button\s*\{([^}]*)\}/.exec(phoneMiscBlock)
  assert.ok(envBtnMatch, 'MISC_CSS phone: combined [data-environment]/[data-exec-host] button rule is missing')
  assert.match(envBtnMatch[1], /max-width:\s*min\(220px,\s*100%\)\s*!important;/)

  // 0.3.0-alpha.1: Hero [data-exec-host] and tablet .md-table-wide horizontal scroll.
  assert.match(phoneMiscBlock, /\[data-phase="hero"\] \[data-exec-host\] button\[data-selected\]/)
  const tabletWideTable = ruleBody(tabletMiscBlock, '[data-phase] .md-table-wide table', 'MISC_CSS tablet wide table')
  assert.match(tabletWideTable, /width:\s*max-content\s*!important;/)
  assert.match(tabletWideTable, /max-width:\s*max-content\s*!important;/)
  const tabletWideCells = ruleBody(tabletMiscBlock, '[data-phase] .md-table-wide th,\n  [data-phase] .md-table-wide td', 'MISC_CSS tablet wide cells')
  assert.match(tabletWideCells, /max-width:\s*min\(30vw,\s*320px\)\s*!important;/)
  assert.match(tabletWideCells, /min-width:\s*100px\s*!important;/)
  assert.doesNotMatch(phoneMiscBlock, /\.md-table-wide/)
  assert.doesNotMatch(MISC_CSS.slice(desktopStart), /\.md-table-wide/)
})

test('settings wrap the label without stretching switches, action buttons or device grids', () => {
  // RC.1 puts the 36px switch directly in the last slot. Its thumb only travels 16px.
  assert.doesNotMatch(COMPAT_CSS, /\[class\$="_row"\]\s*>\s*:last-child[^{]*\{[^}]*\swidth:\s*100%/)
  const settings = '[data-shortcut-modal="settings"]'
  const row = `${settings} [class$="_section"] :not(li)[class$="_row"]`
  const body = ruleBody(COMPAT_CSS, row, 'settings row')
  assert.match(body, /flex-wrap:\s*wrap/)
  assert.doesNotMatch(body, /flex-direction:\s*column|align-items:\s*stretch/)
  assert.doesNotMatch(COMPAT_CSS, /\[class\$="_section"\]\s+\[class\$="_row"\]/)

  const themes = ruleBody(LAYOUT_CSS, `${settings} [class$="_cubeRow"]`, 'settings appearance')
  assert.match(themes, /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/)
  // The selected tab appends a second CSS module class after _navCell.
  assert.match(COMPAT_CSS, /\[class\*="_navCell "\][^{]*\{[^}]*min-width:\s*0/)
  const header = ruleBody(COMPAT_CSS, `${settings} > [class$="_header"]`, 'settings toolbar')
  assert.match(header, /justify-content:\s*flex-end/)
})

test('phone home list avoids mass content-visibility and idle will-change GPU layers while resting transform: none', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const phoneBlock = HOME_CSS.slice(phoneStart)

  const homeRule = ruleBody(phoneBlock, '[data-mobile-nav="home"]', 'HOME_CSS phone home')
  assert.match(homeRule, /transform:\s*none;/)
  assert.doesNotMatch(homeRule, /transform:\s*translateX\(0\)/)

  const swipeRule = ruleBody(phoneBlock, '[data-mobile-nav="home-swipe"]', 'HOME_CSS phone home-swipe')
  assert.doesNotMatch(swipeRule, /content-visibility:\s*auto/)
  assert.doesNotMatch(swipeRule, /contain-intrinsic-size:/)

  const swipeCardRule = ruleBody(phoneBlock, '[data-mobile-nav="home-swipe-card"]', 'HOME_CSS phone home-swipe-card')
  assert.doesNotMatch(swipeCardRule, /will-change:\s*transform/)

  const archiveRule = ruleBody(phoneBlock, '[data-mobile-nav="home-archive"]', 'HOME_CSS phone home-archive')
  assert.doesNotMatch(archiveRule, /will-change:\s*transform/)
  assert.match(archiveRule, /visibility:\s*hidden;/)
  assert.match(archiveRule, /transform:\s*translateX\(88px\);/)

  assert.match(
    phoneBlock,
    /\[data-mobile-nav="home-swipe"\]\[data-swiping="1"\] \[data-mobile-nav="home-swipe-card"\],\s*\[data-mobile-nav="home-swipe"\]\[data-swiping="1"\] \[data-mobile-nav="home-archive"\]\s*\{\s*will-change:\s*transform;\s*\}/,
  )
  assert.match(
    phoneBlock,
    /\[data-mobile-nav="home-swipe"\]\[data-swiping="1"\] \[data-mobile-nav="home-archive"\]\s*\{\s*visibility:\s*visible;\s*\}/,
  )
})
