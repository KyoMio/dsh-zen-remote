import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { A11Y_DARK_COLORS, A11Y_LIGHT_COLORS, A11Y_TOKENS_CSS } from '../src/client/styles/a11y-tokens.css.ts'
import { BASE_CSS } from '../src/client/styles/base.css.ts'
import { COMPAT_CSS } from '../src/client/styles/compat.css.ts'
import { COMPOSER_CSS } from '../src/client/styles/composer.css.ts'
import { CONTENT_CSS } from '../src/client/styles/content.css.ts'
import { HEADER_CSS } from '../src/client/styles/header.css.ts'
import { HOME_CSS } from '../src/client/styles/home.css.ts'
import { INFO_CSS } from '../src/client/styles/info.css.ts'
import { LAYOUT_CSS } from '../src/client/styles/layout.css.ts'
import { MISC_CSS } from '../src/client/styles/misc.css.ts'
import { MOBILE_CSS } from '../src/client/styles/index.ts'
import { WORKSPACE_DIALOGS_CSS } from '../src/client/styles/workspace-dialogs.css.ts'
import { WORKSPACE_MANAGE_CSS } from '../src/client/styles/workspace-manage.css.ts'
import { SETTINGS_CSS } from '../src/client/settings/settings-css.ts'
import { WIZARD_CSS } from '../src/client/wizard/wizard-css.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  AUTO_RESUME_CARD_SELECTOR,
  AUTO_RESUME_LEGACY_SELECTOR,
  AUTO_RESUME_PLUGIN_SELECTOR,
} from '../src/client/compat/host-contracts.ts'

const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

const ruleBody = (css, selector, label) => {
  const clean = stripCssComments(css)
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(clean)
  assert.ok(match, `${label}: rule \`${selector}\` is gone`)
  return match[1]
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

test('KMN-12 mobile attachment optimization stays strictly inside @media (max-width: 767px)', () => {
  const phoneStart = COMPOSER_CSS.indexOf('@media (max-width: 767px) {')
  const desktopStart = COMPOSER_CSS.indexOf('@media (min-width: 768px)')
  assert.ok(phoneStart > 0 && desktopStart > phoneStart)
  const phoneBlock = COMPOSER_CSS.slice(phoneStart, desktopStart)
  const outsideBlock = COMPOSER_CSS.slice(0, phoneStart) + COMPOSER_CSS.slice(desktopStart)

  const chips = /\[data-slot="conversation\.input\.dock"\] > \[data-mobile-nav="attach-chips"\],\s*\[data-slot="conversation\.input\.dock"\] > \[data-slot-item\] > \[data-mobile-nav="attach-chips"\] \{([^}]*)\}/.exec(phoneBlock)
  assert.ok(chips, 'attach-chips dock rule missing from phone block')
  assert.match(chips[1], /flex: 1 0 100% !important;/)
  assert.match(chips[1], /order: 4 !important;/)
  assert.match(chips[1], /flex-wrap: nowrap !important;/)
  assert.match(chips[1], /overflow-x: auto !important;/)
  assert.match(chips[1], /overflow-y: hidden !important;/)
  assert.match(chips[1], /scrollbar-width: none !important;/)
  assert.match(phoneBlock, /\[data-mobile-nav="attach-chips"\]::-webkit-scrollbar \{\s*display: none !important;/)

  assert.match(ruleBody(phoneBlock, '[data-mobile-nav="attach-chip"]', 'KMN-12 attach-chip'), /max-width:\s*44vw;/)
  const image = ruleBody(phoneBlock, '[data-mobile-nav="attach-chip"][data-kind="image"]', 'KMN-12 image chip')
  assert.match(image, /width:\s*36px;/)
  assert.match(image, /height:\s*36px;/)
  assert.match(image, /border-radius:\s*8px;/)
  const imageRemove = ruleBody(phoneBlock, '[data-kind="image"] > [data-mobile-nav="attach-chip-remove"]', 'KMN-12 image remove')
  assert.match(imageRemove, /top:\s*1px;/)
  assert.match(imageRemove, /right:\s*1px;/)
  assert.match(imageRemove, /width:\s*16px;/)
  assert.match(imageRemove, /height:\s*16px;/)
  assert.match(ruleBody(phoneBlock, '[data-mobile-nav="attach-chip-name"]', 'KMN-12 chip name'), /text-overflow:\s*ellipsis;/)

  const mirror = ruleBody(phoneBlock, '[data-slot="conversation.composer.bar"] [class$="_card"] [class$="_mirror"]', 'KMN-12 mirror')
  assert.match(mirror, /min-height:\s*52px\s*!important;/)
  const input = ruleBody(phoneBlock, '[data-slot="conversation.composer.bar"] [data-composer-input]', 'KMN-12 input')
  assert.match(input, /min-height:\s*44px\s*!important;/)
  const seat = ruleBody(phoneBlock, '[class$="_composerSeat"]', 'KMN-12 composer seat')
  assert.match(seat, /--dsh-composer-text-max-height:\s*clamp\(112px,\s*28dvh,\s*156px\)\s*!important;/)

  // Desktop / tablet: only the pre-existing hide rule; no KMN-12 geometry leaks.
  for (const needle of [
    'data-mobile-nav="attach-chip"',
    'flex-wrap: nowrap !important;',
    'overflow-x: auto !important;',
    '44vw',
    'width: 36px;',
    'min-height: 44px !important;',
    'clamp(112px, 28dvh, 156px)',
    '--dsh-composer-text-max-height',
  ]) {
    assert.ok(!outsideBlock.includes(needle), `KMN-12 rule leaked outside phone block: ${needle}`)
  }
  const desktop = COMPOSER_CSS.slice(desktopStart)
  assert.match(desktop, /@media \(min-width: 768px\) \{\s*\[data-mobile-nav="attach"\],\s*\[data-mobile-nav="attach-chips"\] \{\s*display: none !important;/)
  assert.doesNotMatch(desktop, /@media \(min-width: 1024px\)/)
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

  const tailTime = ruleBody(CONTENT_CSS, '[data-chat-flow-kind="turn-tail"] [class$="_actions"]:not([data-presented-file] *) [class$="_timeEnd"]', 'CONTENT_CSS')
  assert.ok(/white-space:\s*nowrap\s*!important/.test(tailTime))
  assert.ok(!/flex-basis:\s*100%/.test(tailTime))
  assert.ok(!/white-space:\s*normal/.test(tailTime))
  assert.ok(/flex:\s*none\s*!important/.test(tailTime))

  const rowTime = ruleBody(LAYOUT_CSS, '[data-phase] [class$="_actions"]:not([data-presented-file] *) [class$="_timeEnd"]', 'LAYOUT_CSS')
  assert.ok(/flex:\s*none\s*!important/.test(rowTime))
  assert.ok(!/min-width:\s*0/.test(rowTime) && !/flex:\s*0 1 auto/.test(rowTime))

  const endInfo = ruleBody(CONTENT_CSS, '[data-chat-flow-kind="turn-tail"] [class$="_actions"]:not([data-presented-file] *) [class$="_endInfo"]', 'CONTENT_CSS')
  assert.ok(/flex:\s*none/.test(endInfo))
  const tailRows = [...CONTENT_CSS.matchAll(/\n\s*\[data-chat-flow-kind="turn-tail"\] \[class\$="_actions"\]:not\(\[data-presented-file\] \*\)\s*\{([^}]*)\}/g)]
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
    `[data-shell-overlay]:has([data-mobile-nav="home"][data-view="home"]) ${AUTO_RESUME_PLUGIN_SELECTOR}`,
    'MISC_CSS <=1023px RecoveryCard home hide (0.3.0 plugin wrapper)',
  )
  assert.match(recoveryHide, /display:\s*none\s*!important;/)
  const recoveryLegacyHide = ruleBody(
    mobile1023Prefix,
    `[data-shell-overlay]:has([data-mobile-nav="home"][data-view="home"]) ${AUTO_RESUME_LEGACY_SELECTOR}`,
    'MISC_CSS <=1023px RecoveryCard home hide (legacy slot-item)',
  )
  assert.match(recoveryLegacyHide, /display:\s*none\s*!important;/)
  assert.ok(AUTO_RESUME_CARD_SELECTOR.includes('[data-plugin="@deepseek-ai/dsh-session-auto-resume"]'))
  assert.ok(AUTO_RESUME_CARD_SELECTOR.includes('[data-slot-item="session-auto-resume.card"]'))

  const recoveryCard = ruleBody(
    mobile1023Prefix,
    `${AUTO_RESUME_PLUGIN_SELECTOR} > section`,
    'MISC_CSS <=1023px RecoveryCard geometry (0.3.0 plugin wrapper)',
  )
  assert.match(recoveryCard, /z-index:\s*25\s*!important;/)
  assert.match(recoveryCard, /var\(--mnav-sat,\s*0px\)/)
  assert.match(recoveryCard, /var\(--mnav-sab,\s*0px\)/)
  const recoveryLegacyCard = ruleBody(
    mobile1023Prefix,
    `${AUTO_RESUME_LEGACY_SELECTOR} > section`,
    'MISC_CSS <=1023px RecoveryCard geometry (legacy slot-item)',
  )
  assert.match(recoveryLegacyCard, /z-index:\s*25\s*!important;/)
  assert.match(CONTENT_CSS, /\[data-actions-reveal="hover"\] \[class\$="_timeEnd"\]/)
  assert.match(CONTENT_CSS, /\[data-actions-reveal="hover"\] \[class\$="_timeStart"\]/)
  assert.match(CONTENT_CSS, /\[data-actions-reveal="hover"\] \[class\$="_actions"\]:not\(\[data-presented-file\] \*\)/)
  assert.match(
    HEADER_CSS.slice(HEADER_CSS.indexOf('@media (max-width: 767px)')),
    /\[data-session-panel\] \[data-session-panel-section\]\[data-zen-section-focus="1"\]/,
  )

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

test('phone hero worktree toggle stays horizontal and left-aligned inside wrapped heroOptions', () => {
  const phoneStart = MISC_CSS.indexOf('@media (max-width: 767px)')
  const tabletStart = MISC_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  assert.ok(phoneStart > 0 && tabletStart > phoneStart)
  const phoneMiscBlock = MISC_CSS.slice(phoneStart, tabletStart)
  const outsidePhone = MISC_CSS.slice(0, phoneStart) + MISC_CSS.slice(tabletStart)

  const worktree = ruleBody(phoneMiscBlock, '[data-phase="hero"] [data-forge-worktree]', 'MISC_CSS phone hero worktree')
  assert.match(worktree, /flex-direction:\s*row\s*!important;/)
  assert.match(worktree, /flex-wrap:\s*wrap\s*!important;/)
  assert.match(worktree, /align-items:\s*center\s*!important;/)
  assert.match(worktree, /justify-content:\s*flex-start\s*!important;/)

  const branchBtn = /\[data-phase="hero"\] \[data-forge-worktree\] \[data-forge-current-branch\],\s*\[data-phase="hero"\] \[data-forge-worktree\] \[data-forge-base-branch\]\s*\{([^}]*)\}/.exec(phoneMiscBlock)
  assert.ok(branchBtn, 'MISC_CSS phone hero worktree branch button max-width rule is missing')
  assert.match(branchBtn[1], /box-sizing:\s*border-box\s*!important;/)
  assert.match(branchBtn[1], /max-width:\s*min\(200px,\s*100%\)\s*!important;/)
  assert.doesNotMatch(outsidePhone, /data-forge-worktree|data-forge-current-branch|data-forge-base-branch/)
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

test('KMN-17 dsh-better-sidebar mobile settings & popups polish keeps desktop (>=1024px) untouched', () => {
  const marker = 'dsh-better-sidebar: mobile settings & popups polish (KMN-17)'
  const start = COMPAT_CSS.indexOf(marker)
  assert.ok(start > 0, 'KMN-17 compat CSS section is missing')
  const nextDivider = COMPAT_CSS.indexOf('/* ---------- ', start)
  const section = nextDivider === -1 ? COMPAT_CSS.slice(start) : COMPAT_CSS.slice(start, nextDivider)

  // Verify the entire section sits inside the @media (max-width: 1023px) envelope opened in LAYOUT_CSS and closed in MISC_CSS.
  const openMobileIdx = MOBILE_CSS.indexOf('@media (max-width: 1023px) {')
  const sectionInMobileIdx = MOBILE_CSS.indexOf(marker)
  const closeMobileIdx = MOBILE_CSS.indexOf(MISC_CSS) + MISC_CSS.indexOf('\n}')
  assert.ok(openMobileIdx >= 0 && openMobileIdx < sectionInMobileIdx && sectionInMobileIdx < closeMobileIdx,
    'KMN-17 rules must live inside the @media (max-width: 1023px) envelope')
  let braceDepth = 0
  for (const ch of MOBILE_CSS.slice(openMobileIdx, sectionInMobileIdx)) {
    if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
  }
  assert.equal(braceDepth, 1, 'KMN-17 section must sit at depth 1 inside @media (max-width: 1023px)')
  const desktopIdx = MOBILE_CSS.indexOf('@media (min-width: 1024px)')
  assert.ok(desktopIdx > sectionInMobileIdx)
  assert.doesNotMatch(MOBILE_CSS.slice(desktopIdx), /_rowText|_popupRow|_openWithEditorRow|_patternsChipRemove|_cardSettings|_pluginEntryHead/)

  const phoneStart = section.indexOf('@media (max-width: 767px) {')
  const mobile480Start = section.indexOf('@media (max-width: 480px) {')
  const narrowStart = section.indexOf('@media (max-width: 380px) {')
  assert.ok(
    phoneStart > 0 && mobile480Start > phoneStart && narrowStart > mobile480Start,
    'expected 767px block, 480px block, then 380px override block',
  )
  const tabletAndPhonePrefix = section.slice(0, phoneStart)
  const phoneBlock = section.slice(phoneStart, mobile480Start)
  const mobile480Block = section.slice(mobile480Start, narrowStart)
  const portalPopupBlock = section.slice(phoneStart, narrowStart)
  const narrowBlock = section.slice(narrowStart)

  // 1. Span rowText inside main settings section (<=1023px).
  const mainRowText = ruleBody(
    tabletAndPhonePrefix,
    '[data-shortcut-modal="settings"] [class$="_section"] :not(li)[class$="_row"] [class$="_rowText"]',
    'KMN-17 main rowText',
  )
  assert.match(mainRowText, /flex:\s*1 1 8rem;/)
  assert.match(mainRowText, /min-width:\s*0;/)
  assert.match(mainRowText, /overflow-wrap:\s*anywhere;/)

  // 2. Phone <=767px main settings group, grid, and card chrome.
  const groupBody = ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [class$="_section"] [class$="_group"]', 'KMN-17 group')
  assert.match(groupBody, /padding:\s*12px 14px;/)
  assert.match(groupBody, /border-radius:\s*12px;/)

  const gridBody = ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [class$="_section"] [class$="_grid"]', 'KMN-17 grid 767px')
  assert.match(gridBody, /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(min\(148px,\s*100%\),\s*1fr\)\);/)
  assert.match(gridBody, /gap:\s*10px;/)

  const cardBody = ruleBody(
    phoneBlock,
    '[data-shortcut-modal="settings"] [class$="_section"] :is([class$="_card"], [class*="_card "])',
    'KMN-17 card',
  )
  assert.match(cardBody, /min-width:\s*0;/)

  const cardDescBody = ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [class$="_section"] [class$="_cardDesc"]', 'KMN-17 cardDesc')
  assert.match(cardDescBody, /display:\s*-webkit-box;/)
  assert.match(cardDescBody, /-webkit-line-clamp:\s*2;/)
  assert.match(cardDescBody, /-webkit-box-orient:\s*vertical;/)
  assert.match(cardDescBody, /white-space:\s*normal;/)
  assert.match(cardDescBody, /overflow:\s*hidden;/)

  const cardSettingsBody = ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [class$="_section"] [class$="_cardSettings"]', 'KMN-17 cardSettings')
  assert.match(cardSettingsBody, /min-height:\s*36px;/)
  assert.match(cardSettingsBody, /padding:\s*8px 12px;/)

  // 3. Portal popups gated on html:has([data-mobile-nav="frame"]).
  const gate = 'html:has([data-mobile-nav="frame"])'
  const modalGate = `${gate} [aria-modal="true"]`
  for (const line of phoneBlock.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('html:has('))) {
    assert.ok(
      line.startsWith(modalGate) || line.startsWith(`${gate} :is([aria-modal="true"], [role="menu"])`),
      `unexpected portal popup gate: ${line}`,
    )
  }

  const popupRowsBody = ruleBody(phoneBlock, `${modalGate} [class$="_popupRows"]`, 'KMN-17 popupRows')
  assert.match(popupRowsBody, /max-height:\s*min\(62dvh,\s*520px\);/)
  assert.match(popupRowsBody, /padding-right:\s*0;/)

  const popupRowBody = ruleBody(phoneBlock, `${modalGate} [class$="_popupRow"]`, 'KMN-17 popupRow')
  assert.match(popupRowBody, /flex-wrap:\s*wrap;/)
  assert.match(popupRowBody, /gap:\s*10px 12px;/)
  assert.match(popupRowBody, /padding:\s*12px;/)

  const popupRowTextBody = ruleBody(phoneBlock, `${modalGate} [class$="_popupRow"] [class$="_rowText"]`, 'KMN-17 popup rowText')
  assert.match(popupRowTextBody, /flex:\s*1 1 8rem;/)
  assert.match(popupRowTextBody, /min-width:\s*0;/)
  assert.match(popupRowTextBody, /overflow-wrap:\s*anywhere;/)

  const typedInputBody = ruleBody(phoneBlock, `${modalGate} [class$="_popupRow"] [class$="_typedInput"]`, 'KMN-17 typedInput')
  assert.match(typedInputBody, /flex:\s*1 1 100%;/)
  assert.match(typedInputBody, /width:\s*100%;/)
  assert.match(typedInputBody, /max-width:\s*100%;/)
  assert.match(typedInputBody, /min-width:\s*0;/)
  assert.match(typedInputBody, /box-sizing:\s*border-box;/)

  const controlBody = ruleBody(phoneBlock, `${modalGate} [class$="_popupRow"] [class$="_control"]`, 'KMN-17 control')
  assert.match(controlBody, /max-width:\s*100%;/)
  assert.match(controlBody, /min-width:\s*0;/)

  const typedControlBody = ruleBody(
    phoneBlock,
    `${modalGate} [class$="_popupRow"] [class$="_control"]:has([class$="_typedInput"])`,
    'KMN-17 control with typedInput',
  )
  assert.match(typedControlBody, /flex:\s*1 1 100%;/)

  const selectAnchorBody = ruleBody(phoneBlock, `${modalGate} [class$="_selectAnchor"]`, 'KMN-17 selectAnchor')
  assert.match(selectAnchorBody, /max-width:\s*100%;/)
  assert.match(selectAnchorBody, /min-width:\s*0;/)
  assert.match(selectAnchorBody, /flex:\s*1 1 100%;/)
  assert.match(ruleBody(phoneBlock, `${modalGate} [class$="_selectAnchorText"]`, 'KMN-17 selectAnchorText'), /min-width:\s*0;/)
  assert.match(ruleBody(phoneBlock, `${modalGate} [class$="_selectAnchor"] > svg`, 'KMN-17 selectAnchor chevron'), /flex:\s*none;/)

  const selectOptionBody = ruleBody(
    phoneBlock,
    `${gate} :is([aria-modal="true"], [role="menu"]) [class$="_selectOption"]`,
    'KMN-17 selectOption',
  )
  assert.match(selectOptionBody, /min-width:\s*0;/)
  assert.match(selectOptionBody, /max-width:\s*100%;/)

  const openWithRowBody = ruleBody(phoneBlock, `${modalGate} [class$="_openWithEditorRow"]`, 'KMN-17 openWithEditorRow')
  assert.match(openWithRowBody, /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/)
  const openWithInputsMatch = new RegExp(
    `${modalGate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\[class\\$="_openWithEditorInput"\\],\\s*`
    + `${modalGate.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\[class\\$="_openWithEditorTemplate"\\]\\s*\\{([^}]*)\\}`,
  ).exec(phoneBlock)
  assert.ok(openWithInputsMatch, 'KMN-17 openWithEditorInput/Template rule missing')
  assert.match(openWithInputsMatch[1], /grid-column:\s*1\s*\/\s*-1;/)
  assert.match(openWithInputsMatch[1], /min-width:\s*0;/)
  assert.match(ruleBody(phoneBlock, `${modalGate} [class$="_openWithFamily"]`, 'KMN-17 openWithFamily'), /min-width:\s*0;/)
  const removeBody = ruleBody(phoneBlock, `${modalGate} [class$="_openWithRemove"]`, 'KMN-17 openWithRemove')
  assert.match(removeBody, /min-width:\s*32px;/)
  assert.match(removeBody, /min-height:\s*32px;/)

  const patternsChipBody = ruleBody(phoneBlock, `${modalGate} [class$="_patternsChip"]`, 'KMN-17 patternsChip')
  assert.match(patternsChipBody, /max-width:\s*100%;/)
  assert.match(patternsChipBody, /min-width:\s*0;/)
  const patternsRemoveBody = ruleBody(phoneBlock, `${modalGate} [class$="_patternsChipRemove"]`, 'KMN-17 patternsChipRemove')
  assert.match(patternsRemoveBody, /min-width:\s*24px;/)
  assert.match(patternsRemoveBody, /min-height:\s*24px;/)

  const pluginHeadBody = ruleBody(phoneBlock, `${modalGate} [class$="_pluginEntryHead"]`, 'KMN-17 pluginEntryHead')
  assert.match(pluginHeadBody, /flex-wrap:\s*wrap;/)
  assert.match(pluginHeadBody, /gap:\s*8px;/)
  const pluginNameBody = ruleBody(phoneBlock, `${modalGate} :is([class$="_pluginName"], [class*="_pluginName "])`, 'KMN-17 pluginName')
  assert.match(pluginNameBody, /white-space:\s*normal;/)
  assert.match(pluginNameBody, /overflow-wrap:\s*anywhere;/)
  const pluginEntriesBody = ruleBody(phoneBlock, `${modalGate} [class$="_pluginEntries"]`, 'KMN-17 pluginEntries')
  assert.match(pluginEntriesBody, /max-height:\s*min\(56dvh,\s*460px\);/)

  // 3b. All 7 better-sidebar dropdown sections (常规 / 标签页 / 开始页 / 划选操作 / 文件预览 / 线索来源 / 外观).
  const sidebarGroupBody = ruleBody(
    phoneBlock,
    '[data-shortcut-modal="settings"] [class$="_section"][data-sidebar-settings] [class$="_group"]',
    'KMN-17 sidebar double group padding reset',
  )
  assert.match(sidebarGroupBody, /padding:\s*0;/)
  assert.match(sidebarGroupBody, /border-radius:\s*0;/)

  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] :is([class$="_hostToggle"], [class*="_hostToggle "])', 'KMN-17 hostToggle'),
    /width:\s*100%;/,
  )
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] [class$="_count"]', 'KMN-17 count'),
    /flex:\s*none;/,
  )
  const segmentedBody = ruleBody(
    phoneBlock,
    '[data-shortcut-modal="settings"] [data-sidebar-settings] :is([class$="_segmented"], [class$="_surfaceSegmented"])',
    'KMN-17 segmented/surfaceSegmented',
  )
  assert.match(segmentedBody, /max-width:\s*100%;/)
  assert.match(segmentedBody, /flex-wrap:\s*wrap;/)
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] :is([class$="_orderRow"], [class*="_orderRow "])', 'KMN-17 orderRow'),
    /flex-wrap:\s*wrap;/,
  )
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] [class$="_orderText"]', 'KMN-17 orderText'),
    /min-width:\s*0;/,
  )
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] :is([class$="_orderTitle"], [class$="_orderDesc"])', 'KMN-17 orderTitle/orderDesc'),
    /overflow-wrap:\s*anywhere;/,
  )
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] :is([class$="_smallButton"], [class*="_smallButton "])', 'KMN-17 smallButton'),
    /height:\s*auto;/,
  )
  assert.match(
    ruleBody(phoneBlock, '[data-shortcut-modal="settings"] [data-sidebar-settings] [class$="_sourceControls"]', 'KMN-17 sourceControls'),
    /flex-wrap:\s*wrap;/,
  )
  const appearanceSelectionInputs = ruleBody(
    phoneBlock,
    '[data-shortcut-modal="settings"] [data-sidebar-settings] [class$="_cssTextArea"],\n    [data-shortcut-modal="settings"] [data-selection-settings] input,\n    [data-shortcut-modal="settings"] [data-selection-settings] textarea',
    'KMN-17 cssTextArea and selection-settings inputs',
  )
  assert.match(appearanceSelectionInputs, /width:\s*100%;/)
  assert.match(appearanceSelectionInputs, /max-width:\s*100%;/)

  // 3c. @media (max-width: 480px) column-mode SettingRow flex-basis reset (must not run above 480px).
  assert.doesNotMatch(phoneBlock, /_settingRow/)
  assert.match(
    ruleBody(
      mobile480Block,
      '[data-shortcut-modal="settings"] [class$="_section"][data-sidebar-settings] :is([class$="_settingRow"], [class*="_settingRow "]) > div:first-child:not(:only-child)',
      'KMN-17 480px settingRow label reset',
    ),
    /flex:\s*0 0 auto;\s*width:\s*100%;/,
  )
  assert.match(
    ruleBody(
      mobile480Block,
      '[data-shortcut-modal="settings"] [class$="_section"][data-sidebar-settings] :is([class$="_settingRow"], [class*="_settingRow "]) > :last-child:not(:only-child)',
      'KMN-17 480px settingRow control margin reset',
    ),
    /margin-inline-start:\s*0;/,
  )
  assert.match(
    ruleBody(
      mobile480Block,
      '[data-shortcut-modal="settings"] [class$="_section"][data-sidebar-settings] [class$="_settingControl"]',
      'KMN-17 480px settingControl',
    ),
    /width:\s*100%;/,
  )
  assert.ok(portalPopupBlock.length > 0)

  // 4. Ultra-narrow <=380px single-column grid override.
  const narrowGridBody = ruleBody(narrowBlock, '[data-shortcut-modal="settings"] [class$="_section"] [class$="_grid"]', 'KMN-17 grid 380px')
  assert.match(narrowGridBody, /grid-template-columns:\s*minmax\(0,\s*1fr\);/)
})

test('KMN-35 non-standalone mobile viewport, 360px overflow guards, and install guide copy styles', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const phoneBlock = HOME_CSS.slice(phoneStart)

  const rootRule = ruleBody(
    phoneBlock,
    'html:not([data-lan-device="desktop"]),\n  html:not([data-lan-device="desktop"]) body,\n  html:not([data-lan-device="desktop"]) #root,\n  html:not([data-lan-device="desktop"]) [data-mobile-nav="frame"]',
    'HOME_CSS non-standalone root viewport',
  )
  assert.match(rootRule, /height:\s*100%;/)
  assert.match(rootRule, /height:\s*100dvh;/)
  assert.match(rootRule, /max-width:\s*100%;/)
  assert.match(rootRule, /overflow-x:\s*hidden;/)

  const questionRule = ruleBody(phoneBlock, '[data-question-key]', 'HOME_CSS approval question card')
  assert.match(questionRule, /box-sizing:\s*border-box;/)
  assert.match(questionRule, /max-width:\s*100%;/)
  assert.match(questionRule, /min-width:\s*0;/)
  const questionButton = ruleBody(phoneBlock, '[data-question-key] button', 'HOME_CSS approval buttons')
  assert.match(questionButton, /max-width:\s*100%;/)
  assert.match(questionButton, /white-space:\s*normal;/)

  const composerGuard = ruleBody(
    phoneBlock,
    '[data-slot="conversation.composer.bar"] > [class$="_root"],\n  [data-slot="conversation.input.dock"]',
    'HOME_CSS composer 360px guard',
  )
  assert.match(composerGuard, /box-sizing:\s*border-box;/)
  assert.match(composerGuard, /max-width:\s*100%;/)
  assert.match(composerGuard, /min-width:\s*0;/)

  const listRule = ruleBody(phoneBlock, '[data-mobile-nav="home-list"]', 'HOME_CSS home-list 360px guard')
  assert.match(listRule, /max-width:\s*100%;/)
  assert.match(listRule, /box-sizing:\s*border-box;/)

  const copyBtn = ruleBody(phoneBlock, '[data-mobile-nav="pwa-install-copy"]', 'HOME_CSS install copy button')
  assert.match(copyBtn, /width:\s*100%;/)
  assert.match(copyBtn, /min-height:\s*44px;/)
  const urlInput = ruleBody(phoneBlock, '[data-mobile-nav="pwa-install-url"]', 'HOME_CSS install copy URL')
  assert.match(urlInput, /box-sizing:\s*border-box;/)
  assert.match(urlInput, /width:\s*100%;/)
})

/** Collect every rule head from a flattened mobile stylesheet (comments removed). */
function cssRuleHeads(css) {
  const clean = stripCssComments(css)
  const heads = []
  let chunk = ''
  for (const ch of clean) {
    if (ch === '{') {
      const head = chunk.trim()
      if (head !== '' && !head.startsWith('@')) heads.push(head)
      chunk = ''
    } else if (ch === '}') {
      chunk = ''
    } else {
      chunk += ch
    }
  }
  return heads
}

/** Return every complete block whose head matches the given @media condition regex source, by brace depth. */
function mediaBlocks(css, conditionSource) {
  const clean = stripCssComments(css)
  const blocks = []
  const re = new RegExp(`@media\\s*\\(\\s*${conditionSource}\\s*\\)\\s*\\{`, 'g')
  for (const match of clean.matchAll(re)) {
    const open = match.index + match[0].length - 1
    let depth = 0
    let close = -1
    for (let i = open; i < clean.length; i += 1) {
      const ch = clean[i]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          close = i
          break
        }
      }
    }
    assert.ok(close > open, `unterminated @media (${conditionSource}) block`)
    blocks.push({ start: open, end: close, body: clean.slice(open + 1, close) })
  }
  return blocks
}

function outsideMediaBlocks(css, blocks) {
  const clean = stripCssComments(css)
  let out = ''
  let cursor = 0
  for (const block of blocks) {
    out += clean.slice(cursor, block.start)
    cursor = block.end + 1
  }
  return out + clean.slice(cursor)
}

test('KMN-59 turn-tail and phase _actions/_root rules exclude presented file cards', () => {
  const sheets = [
    ['CONTENT_CSS', CONTENT_CSS],
    ['LAYOUT_CSS', LAYOUT_CSS],
    ['COMPAT_CSS', COMPAT_CSS],
    ['MISC_CSS', MISC_CSS],
    ['HOME_CSS', HOME_CSS],
    ['HEADER_CSS', HEADER_CSS],
    ['COMPOSER_CSS', COMPOSER_CSS],
    ['INFO_CSS', INFO_CSS],
  ]

  // Every _actions selector in the turn-tail / data-phase chrome rules carries
  // the presented-file lower bound, so the delivery card's own _actions slot
  // never gets width:100%, flex-wrap or the message-row overflow clamp.
  for (const [name, css] of [['CONTENT_CSS', CONTENT_CSS], ['LAYOUT_CSS', LAYOUT_CSS]]) {
    for (const head of cssRuleHeads(css)) {
      for (const selector of head.split(',').map((part) => part.trim()).filter(Boolean)) {
        if (selector.includes('[class$="_actions"]')) {
          assert.ok(
            selector.includes(':not([data-presented-file] *)'),
            `${name}: _actions selector can leak into [data-presented-file]: ${selector}`,
          )
        }
        if (name === 'CONTENT_CSS' && selector.includes('[class$="_root"]')) {
          assert.ok(
            selector.includes('[data-chat-flow-kind="turn-tail"]') && selector.includes('[data-turn-tail]'),
            `CONTENT_CSS: turn-tail _root selector must anchor on the tail owner marker: ${selector}`,
          )
        }
      }
    }
  }

  const tailWidth = ruleBody(
    CONTENT_CSS,
    '[data-chat-flow-kind="turn-tail"] [data-turn-tail][class$="_root"],\n  [data-chat-flow-kind="turn-tail"] [class$="_actions"]:not([data-presented-file] *)',
    'CONTENT_CSS turn-tail width',
  )
  assert.match(tailWidth, /width:\s*100%;/)
  const tailWrap = [...CONTENT_CSS.matchAll(
    /\n\s*\[data-chat-flow-kind="turn-tail"\] \[class\$="_actions"\]:not\(\[data-presented-file\] \*\)\s*\{([^}]*)\}/g,
  )].map((match) => match[1]).find((body) => /flex-wrap/.test(body))
  assert.ok(tailWrap, 'CONTENT_CSS turn-tail actions rule is missing')
  assert.match(tailWrap, /flex-wrap:\s*wrap;/)
  assert.match(tailWrap, /overflow:\s*visible\s*!important;/)
  const phaseActions = ruleBody(
    LAYOUT_CSS,
    '[data-phase] [class$="_actions"]:not([data-presented-file] *)',
    'LAYOUT_CSS phase actions',
  )
  assert.match(phaseActions, /overflow:\s*hidden\s*!important;/)

  // These rules stay inside their complete mobile media envelopes so
  // >=1024px stays a pixel no-op, and no plugin stylesheet fights the host
  // card internals. Parse the full block by brace depth: an `indexOf` check
  // would also accept a rule that landed after the block closed.
  const contentPhoneBlocks = mediaBlocks(CONTENT_CSS, 'max-width:\\s*767px')
  assert.ok(contentPhoneBlocks.length > 0, 'CONTENT_CSS has no complete @media (max-width: 767px) block')
  const turnTailSelector = '[data-chat-flow-kind="turn-tail"] [class$="_actions"]:not([data-presented-file] *)'
  assert.ok(contentPhoneBlocks.some((block) => block.body.includes(turnTailSelector)),
    'CONTENT_CSS turn-tail actions rules must live inside @media (max-width: 767px)')
  assert.ok(!outsideMediaBlocks(CONTENT_CSS, contentPhoneBlocks).includes(turnTailSelector),
    'CONTENT_CSS turn-tail actions rules leaked outside @media (max-width: 767px)')

  const layoutTabletBlocks = mediaBlocks(MOBILE_CSS, 'max-width:\\s*1023px')
  assert.ok(layoutTabletBlocks.length >= 1, 'MOBILE_CSS must carry at least one complete @media (max-width: 1023px) block')
  assert.equal(
    mediaBlocks(`${LAYOUT_CSS}\n${COMPAT_CSS}\n${MISC_CSS}`, 'max-width:\\s*1023px').length,
    1,
    'LAYOUT_CSS..MISC_CSS must carry one unbroken @media (max-width: 1023px) envelope',
  )
  const phaseActionsSelector = '[data-phase] [class$="_actions"]:not([data-presented-file] *)'
  assert.ok(layoutTabletBlocks[0].body.includes(phaseActionsSelector),
    'LAYOUT_CSS phase actions rules must live inside @media (max-width: 1023px)')
  assert.ok(!outsideMediaBlocks(MOBILE_CSS, layoutTabletBlocks).includes(phaseActionsSelector),
    'LAYOUT_CSS phase actions rules leaked outside @media (max-width: 1023px)')
  for (const [name, css] of sheets) {
    assert.doesNotMatch(
      css,
      /\[class\$="_details"\]|\[class\$="_fileName"\]/,
      `${name} must not target the delivery card's _details / _fileName internals`,
    )
  }
})

test('mobile conversation root clips overflow and hides desktop width handles inside <=1023px', () => {
  const layoutTabletBlocks = mediaBlocks(MOBILE_CSS, 'max-width:\\s*1023px')
  assert.ok(layoutTabletBlocks.length >= 1, 'MOBILE_CSS must carry at least one complete @media (max-width: 1023px) block')
  assert.equal(
    mediaBlocks(`${LAYOUT_CSS}\n${COMPAT_CSS}\n${MISC_CSS}`, 'max-width:\\s*1023px').length,
    1,
    'LAYOUT_CSS..MISC_CSS must carry one unbroken @media (max-width: 1023px) envelope',
  )
  const body = layoutTabletBlocks[0].body
  const outside = outsideMediaBlocks(MOBILE_CSS, layoutTabletBlocks)
  const desktopBlocks = mediaBlocks(MOBILE_CSS, 'min-width:\\s*1024px')
  assert.ok(desktopBlocks.length > 0, 'MOBILE_CSS must still carry its desktop media rules')

  const handleRule = /\[data-side="sidebar"\],\s*\[data-side="details"\],\s*\[data-width-handle\]\s*\{([^}]*)\}/.exec(body)
  assert.ok(handleRule, 'the mobile drag-handle rule must hide sidebar, details, and width handles')
  assert.match(handleRule[1], /display:\s*none\s*!important;/)
  assert.ok(!outside.includes('[data-width-handle]'), 'the width-handle hide rule must not leak outside @media (max-width: 1023px)')
  for (const block of desktopBlocks) {
    assert.ok(!block.body.includes('[data-width-handle]'), 'the width-handle hide rule must not leak into a desktop media block')
  }

  const activeRootRule = /\[class\$="_root"\]\[data-phase="active"\]\s*\{([^}]*)\}/.exec(body)
  assert.ok(activeRootRule, 'the mobile active conversation root overflow rule is missing')
  assert.match(activeRootRule[1], /overflow:\s*clip\s*!important;/)
  assert.ok(
    !outside.includes('[class$="_root"][data-phase="active"]'),
    'the active conversation root overflow rule must not leak outside @media (max-width: 1023px)',
  )
  for (const block of desktopBlocks) {
    assert.ok(
      !block.body.includes('[class$="_root"][data-phase="active"]'),
      'the active conversation root overflow rule must not leak into a desktop media block',
    )
  }
})

test('PWA boot shell and overlay CSS support legacy body[data-ds-dark-theme]; manifest keeps light launch colors', () => {
  const repoRoot = path.join(import.meta.dirname, '..')

  // 1. BOOT_SHELL_CSS in lan-gate-server.cjs
  const lanGateSrc = fs.readFileSync(path.join(repoRoot, 'lan-gate-server.cjs'), 'utf8')
  const bootCssMatch = /const BOOT_SHELL_CSS\s*=\s*\[([\s\S]*?)\]\.join/.exec(lanGateSrc)
  assert.ok(bootCssMatch, 'BOOT_SHELL_CSS array is missing in lan-gate-server.cjs')
  const bootCss = bootCssMatch[1]
  const bootMediaIdx = bootCss.indexOf('@media (prefers-color-scheme:dark){#dsh-zen-boot{')
  const bootLegacyIdx = bootCss.indexOf('body[data-ds-dark-theme] #dsh-zen-boot{--zb-bg:#151517;')
  const bootLightIdx = bootCss.indexOf('html[data-ds-theme-source="light"] #dsh-zen-boot{')
  const bootDarkIdx = bootCss.indexOf('html[data-ds-theme-source="dark"] #dsh-zen-boot{')
  assert.ok(bootMediaIdx >= 0, 'BOOT_SHELL_CSS missing prefers-color-scheme:dark rule')
  assert.ok(bootLegacyIdx > bootMediaIdx, 'BOOT_SHELL_CSS missing body[data-ds-dark-theme] rule after prefers-color-scheme')
  assert.ok(bootLightIdx > bootLegacyIdx, 'BOOT_SHELL_CSS html[data-ds-theme-source="light"] must follow body[data-ds-dark-theme] to keep precedence')
  assert.ok(bootDarkIdx > bootLightIdx, 'BOOT_SHELL_CSS missing html[data-ds-theme-source="dark"] rule')

  // 2. UPDATE_BANNER_CSS and NOTIF_HINT_CSS in pwa/inject.js
  const injectSrc = fs.readFileSync(path.join(repoRoot, 'pwa', 'inject.js'), 'utf8')
  const updateCssMatch = /var UPDATE_BANNER_CSS\s*=\s*([\s\S]*?)\n\s*var NOTIF_BELL_SVG\s*=/.exec(injectSrc)
  assert.ok(updateCssMatch, 'UPDATE_BANNER_CSS definition is missing in pwa/inject.js')
  const updateBannerCss = Array.from(updateCssMatch[1].matchAll(/'([^']*)'/g), (m) => m[1]).join('')
  assert.ok(updateBannerCss.length > 0, 'UPDATE_BANNER_CSS must not be empty')

  const parseBannerCssRules = (css, media = null, out = []) => {
    let i = 0
    while (i < css.length) {
      while (i < css.length && /\s/.test(css[i])) i++
      if (i >= css.length) break
      if (css.startsWith('@media', i)) {
        const openIdx = css.indexOf('{', i)
        if (openIdx === -1) break
        const cond = css.slice(i + 6, openIdx).trim().replace(/\s+/g, ' ')
        let depth = 1
        let j = openIdx + 1
        while (j < css.length && depth > 0) {
          if (css[j] === '{') depth++
          else if (css[j] === '}') depth--
          j++
        }
        parseBannerCssRules(css.slice(openIdx + 1, j - 1), cond, out)
        i = j
        continue
      }
      const openIdx = css.indexOf('{', i)
      if (openIdx === -1) break
      const closeIdx = css.indexOf('}', openIdx + 1)
      if (closeIdx === -1) break
      const rawSelector = css.slice(i, openIdx).trim()
      const body = css.slice(openIdx + 1, closeIdx)
      const decls = []
      for (const part of body.split(';')) {
        const trimmed = part.trim()
        if (!trimmed) continue
        const colon = trimmed.indexOf(':')
        if (colon === -1) continue
        decls.push({ prop: trimmed.slice(0, colon).trim().toLowerCase(), value: trimmed.slice(colon + 1).trim() })
      }
      const selectors = rawSelector.split(',').map((s) => s.trim().replace(/\s+/g, ' '))
      out.push({ media, rawSelector, selectors, decls, order: out.length })
      i = closeIdx + 1
    }
    return out
  }
  const effectiveBannerDecl = (rules, media, selector, prop) => {
    let value = null
    let lastOrder = -1
    for (const r of rules) {
      if (r.media !== media || !r.selectors.includes(selector)) continue
      for (const d of r.decls) {
        if (d.prop === prop) {
          value = d.value
          lastOrder = r.order
        }
      }
    }
    return { value, lastOrder }
  }

  const bannerRules = parseBannerCssRules(updateBannerCss)
  // Base positioning: exact effective `position` and `top` (catches margin-top or trailing top:0 overrides).
  const basePos = effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner', 'position')
  const baseTop = effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner', 'top')
  assert.equal(basePos.value, 'fixed', 'UPDATE_BANNER_CSS base rule must set position:fixed')
  assert.equal(
    baseTop.value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'UPDATE_BANNER_CSS floats near the top edge and aligns with --mnav-sat / --mnav-vvt',
  )
  // Coexistence with session-conn-banner (84-122px) via both JS attribute and CSS :has().
  const avoidAttrTop = effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner[data-avoid-conn="1"]', 'top')
  const avoidHasTop = effectiveBannerDecl(
    bannerRules,
    null,
    'body:has([data-mobile-nav="session-conn-banner"]:not([aria-hidden="true"])) #dsh-zen-update-banner',
    'top',
  )
  assert.equal(
    avoidAttrTop.value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'UPDATE_BANNER_CSS stays cleanly floated above session-conn-banner at +12px',
  )
  assert.equal(
    avoidHasTop.value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'UPDATE_BANNER_CSS :has(session-conn-banner) keeps top floating placement',
  )
  assert.ok(avoidAttrTop.lastOrder > baseTop.lastOrder, 'UPDATE_BANNER_CSS session-conn-banner avoidance rule must follow base rule')
  // Floating pill styling (borderless, pill radius, shadow on white update pill) + 768-1023.98px tablet max-width + >=1024px desktop hide.
  assert.equal(effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner', 'border').value, 'none')
  assert.equal(effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner', 'border-radius').value, '999px')
  assert.ok(effectiveBannerDecl(bannerRules, null, '#dsh-zen-update-banner', 'box-shadow').value, 'white update pill uses shadow for separation')
  const tabletMaxWidth = effectiveBannerDecl(bannerRules, '(min-width:768px) and (max-width:1023.98px)', '#dsh-zen-update-banner', 'max-width')
  const desktopDisplay = effectiveBannerDecl(bannerRules, '(min-width:1024px)', '#dsh-zen-update-banner', 'display')
  assert.ok(tabletMaxWidth.value && tabletMaxWidth.value.includes('520px'), 'UPDATE_BANNER_CSS 768-1023.98px tablet pill caps max-width at 520px')
  assert.equal(desktopDisplay.value, 'none!important', 'UPDATE_BANNER_CSS >=1024px desktop rule must keep display:none!important')
  assert.ok(desktopDisplay.lastOrder > tabletMaxWidth.lastOrder, 'UPDATE_BANNER_CSS >=1024px hide rule must follow 768-1023.98px rule')

  // All 5 theme blocks: verify exact cascade order and non-empty effective background/color declarations
  // on banner, primary button, and secondary button[data-act="dismiss"].
  const themeExpectations = [
    {
      label: 'default light',
      media: null,
      prefix: '',
      bannerBg: 'rgba(255,255,255,.94)',
      bannerColor: '#111318',
      primaryBg: '#3D5CFF',
      primaryColor: '#fff',
      dismissBg: 'rgba(15,17,21,.08)',
      dismissColor: '#111318',
    },
    {
      label: '@media (prefers-color-scheme:dark)',
      media: '(prefers-color-scheme:dark)',
      prefix: '',
      bannerBg: 'rgba(28,31,38,.94)',
      bannerColor: '#f4f5f7',
      primaryBg: '#8299ff',
      primaryColor: '#151517',
      dismissBg: 'rgba(255,255,255,.12)',
      dismissColor: '#f4f5f7',
    },
    {
      label: 'legacy body[data-ds-dark-theme]',
      media: null,
      prefix: 'body[data-ds-dark-theme] ',
      bannerBg: 'rgba(28,31,38,.94)',
      bannerColor: '#f4f5f7',
      primaryBg: '#8299ff',
      primaryColor: '#151517',
      dismissBg: 'rgba(255,255,255,.12)',
      dismissColor: '#f4f5f7',
    },
    {
      label: 'explicit html[data-ds-theme-source="light"]',
      media: null,
      prefix: 'html[data-ds-theme-source="light"] ',
      bannerBg: 'rgba(255,255,255,.94)',
      bannerColor: '#111318',
      primaryBg: '#3D5CFF',
      primaryColor: '#fff',
      dismissBg: 'rgba(15,17,21,.08)',
      dismissColor: '#111318',
    },
    {
      label: 'explicit html[data-ds-theme-source="dark"]',
      media: null,
      prefix: 'html[data-ds-theme-source="dark"] ',
      bannerBg: 'rgba(28,31,38,.94)',
      bannerColor: '#f4f5f7',
      primaryBg: '#8299ff',
      primaryColor: '#151517',
      dismissBg: 'rgba(255,255,255,.12)',
      dismissColor: '#f4f5f7',
    },
  ]
  let prevThemeLastOrder = -1
  for (const spec of themeExpectations) {
    const selBanner = `${spec.prefix}#dsh-zen-update-banner`
    const selBtn = `${spec.prefix}#dsh-zen-update-banner button`
    const selDismiss = `${spec.prefix}#dsh-zen-update-banner button[data-act="dismiss"]`
    const bBg = effectiveBannerDecl(bannerRules, spec.media, selBanner, 'background')
    const bColor = effectiveBannerDecl(bannerRules, spec.media, selBanner, 'color')
    const pBg = effectiveBannerDecl(bannerRules, spec.media, selBtn, 'background')
    const pColor = effectiveBannerDecl(bannerRules, spec.media, selBtn, 'color')
    const dBg = effectiveBannerDecl(bannerRules, spec.media, selDismiss, 'background')
    const dColor = effectiveBannerDecl(bannerRules, spec.media, selDismiss, 'color')
    assert.equal(bBg.value, spec.bannerBg, `UPDATE_BANNER_CSS ${spec.label} banner background`)
    assert.equal(bColor.value, spec.bannerColor, `UPDATE_BANNER_CSS ${spec.label} banner color`)
    assert.equal(pBg.value, spec.primaryBg, `UPDATE_BANNER_CSS ${spec.label} primary button background`)
    assert.equal(pColor.value, spec.primaryColor, `UPDATE_BANNER_CSS ${spec.label} primary button color`)
    assert.equal(dBg.value, spec.dismissBg, `UPDATE_BANNER_CSS ${spec.label} dismiss button background`)
    assert.equal(dColor.value, spec.dismissColor, `UPDATE_BANNER_CSS ${spec.label} dismiss button color`)
    assert.ok(bBg.lastOrder > prevThemeLastOrder, `UPDATE_BANNER_CSS ${spec.label} must follow previous theme block`)
    assert.ok(pBg.lastOrder > bBg.lastOrder, `UPDATE_BANNER_CSS ${spec.label} primary button must follow banner rule`)
    assert.ok(dBg.lastOrder > pBg.lastOrder, `UPDATE_BANNER_CSS ${spec.label} dismiss button must follow primary button rule`)
    assert.ok(dColor.lastOrder > pColor.lastOrder, `UPDATE_BANNER_CSS ${spec.label} dismiss button color must follow primary button`)
    prevThemeLastOrder = dBg.lastOrder
  }

  const quotaCssMatch = /var QUOTA_BANNER_CSS\s*=\s*([\s\S]*?)\n\s*var NOTIF_THEME_LIGHT\s*=/.exec(injectSrc)
  assert.ok(quotaCssMatch, 'QUOTA_BANNER_CSS definition is missing in pwa/inject.js')
  const quotaBannerCss = Array.from(quotaCssMatch[1].matchAll(/'([^']*)'/g), (m) => m[1]).join('')
  assert.ok(quotaBannerCss.length > 0, 'QUOTA_BANNER_CSS must not be empty')
  const quotaRules = parseBannerCssRules(quotaBannerCss)
  const quotaBaseTop = effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'top')
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'position').value, 'fixed')
  assert.equal(
    quotaBaseTop.value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 12px)',
    'quota floating capsule top floats at +12px and honors --mnav-sat and --mnav-vvt',
  )
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'pointer-events').value, 'none')
  assert.equal(
    effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner[data-avoid-conn="1"]', 'top').value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 130px)',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, null, 'body:has([data-mobile-nav="session-conn-banner"]:not([aria-hidden="true"])) #dsh-zen-quota-banner', 'top').value,
    'calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 130px)',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'z-index').value,
    '2147482990',
    'quota banner sits below the toast stack so toasts never paint underneath it',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner[data-avoid-update="1"]', 'top').value,
    null,
    'quota banner update avoidance must be computed dynamically rather than hardcoded',
  )
  for (const sel of ['#dsh-zen-quota-banner a', '#dsh-zen-quota-banner button']) {
    assert.equal(effectiveBannerDecl(quotaRules, null, sel, 'pointer-events').value, 'auto', `${sel} re-enables pointer events`)
  }
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'border').value, 'none')
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner', 'border-radius').value, '22px')
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner[data-tone="caution"]', 'box-shadow').value, 'none')
  assert.equal(effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner[data-tone="danger"]', 'box-shadow').value, 'none')
  assert.equal(
    effectiveBannerDecl(quotaRules, null, '#dsh-zen-quota-banner[data-tone="caution"]', 'background').value,
    'rgba(255,245,222,.92)',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, '(prefers-color-scheme:dark)', '#dsh-zen-quota-banner[data-tone="caution"]', 'background').value,
    'rgba(56,42,16,.90)',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, null, 'html[data-ds-theme-source="light"] #dsh-zen-quota-banner[data-tone="danger"]', 'background').value,
    'rgba(255,236,236,.92)',
  )
  assert.equal(
    effectiveBannerDecl(quotaRules, null, 'html[data-ds-theme-source="dark"] #dsh-zen-quota-banner[data-tone="danger"]', 'background').value,
    'rgba(62,22,25,.90)',
  )
  const quotaTabletMaxWidth = effectiveBannerDecl(quotaRules, '(min-width:768px) and (max-width:1023.98px)', '#dsh-zen-quota-banner', 'max-width')
  assert.ok(quotaTabletMaxWidth.value && quotaTabletMaxWidth.value.includes('520px'))
  const quotaDesktopDisplay = effectiveBannerDecl(quotaRules, '(min-width:1024px)', '#dsh-zen-quota-banner', 'display')
  assert.equal(quotaDesktopDisplay.value, 'none!important')
  assert.ok(quotaDesktopDisplay.lastOrder > quotaBaseTop.lastOrder)

  const notifMediaIdx = injectSrc.indexOf('@media (prefers-color-scheme:dark){#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{')
  const notifLegacyIdx = injectSrc.indexOf('@media (max-width:1023px){body[data-ds-dark-theme] #dsh-pwa-notif-hint,body[data-ds-dark-theme] #dsh-pwa-foreground-reminder{')
  const notifLightIdx = injectSrc.indexOf('html[data-ds-theme-source="light"] #dsh-pwa-notif-hint,html[data-ds-theme-source="light"] #dsh-pwa-foreground-reminder{')
  const notifDarkIdx = injectSrc.indexOf('html[data-ds-theme-source="dark"] #dsh-pwa-notif-hint,html[data-ds-theme-source="dark"] #dsh-pwa-foreground-reminder{')
  assert.ok(notifMediaIdx >= 0, 'NOTIF_HINT_CSS missing prefers-color-scheme:dark rule')
  assert.ok(notifLegacyIdx > notifMediaIdx, 'NOTIF_HINT_CSS legacy body[data-ds-dark-theme] rule must sit inside @media (max-width:1023px) after prefers-color-scheme')
  assert.ok(notifLightIdx > notifLegacyIdx, 'NOTIF_HINT_CSS html[data-ds-theme-source="light"] must follow body[data-ds-dark-theme]')
  assert.ok(notifDarkIdx > notifLightIdx, 'NOTIF_HINT_CSS missing html[data-ds-theme-source="dark"] rule')

  // 3. pwa/manifest.json keeps light launch colors so iOS does not flash black on launch
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'pwa', 'manifest.json'), 'utf8'))
  assert.equal(manifest.background_color, '#ffffff', 'manifest background_color must stay #ffffff for iOS light launch')
  assert.equal(manifest.theme_color, '#ffffff', 'manifest theme_color must stay #ffffff for iOS light launch')
})

test('HOME_CSS adds tablet-scoped (768px–1023px) session-conn-banner styles without relaxing 767px phone shell', () => {
  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  const tabletStart = HOME_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  assert.ok(phoneStart >= 0, 'HOME_CSS keeps @media (max-width: 767px) phone block')
  assert.ok(tabletStart > phoneStart, 'HOME_CSS adds tablet-scoped @media (min-width: 768px) and (max-width: 1023px) block')

  const tabletBlock = HOME_CSS.slice(tabletStart)
  assert.doesNotMatch(tabletBlock, /@media\s*\(min-width:\s*1024px\)/, 'tablet block must not target >=1024px')
  assert.doesNotMatch(tabletBlock, /\[data-mobile-nav="home"\]/, 'tablet block must not include phone home shell rules')
  assert.doesNotMatch(tabletBlock, /\[data-mobile-nav="home-top"\]/, 'tablet block must not include phone home-top rules')

  const bannerRule = ruleBody(tabletBlock, '[data-mobile-nav="session-conn-banner"]', 'HOME_CSS tablet session-conn-banner')
  assert.match(bannerRule, /position:\s*fixed;/)
  assert.match(bannerRule, /z-index:\s*25;/)
  assert.match(bannerRule, /pointer-events:\s*auto;/)

  const dotRule = ruleBody(tabletBlock, '[data-mobile-nav="conn-banner-dot"]', 'HOME_CSS tablet conn-banner-dot')
  assert.match(dotRule, /border-radius:\s*999px;/)

  const textRule = ruleBody(tabletBlock, '[data-mobile-nav="conn-banner-text"]', 'HOME_CSS tablet conn-banner-text')
  assert.match(textRule, /text-overflow:\s*ellipsis;/)

  const retryRule = ruleBody(tabletBlock, '[data-mobile-nav="conn-banner-retry"]', 'HOME_CSS tablet conn-banner-retry')
  assert.match(retryRule, /cursor:\s*pointer;/)

  const phoneBlock = HOME_CSS.slice(phoneStart, tabletStart)
  for (const [label, block] of [['phone', phoneBlock], ['tablet', tabletBlock]]) {
    const session = ruleBody(block, '[data-mobile-nav="session-conn-banner"]', `HOME_CSS ${label} session-conn-banner`)
    assert.match(session, /border:\s*none;/)
    assert.match(session, /box-shadow:\s*none;/)
    assert.match(session, /background:\s*var\(--zr-n-info-bg\);/)
    assert.match(session, /color:\s*var\(--zr-n-info-fg\);/)
    assert.doesNotMatch(session, /background:\s*rgba\(/, `${label} floating banner must not use a translucent background`)
    assert.doesNotMatch(session, /#3D5CFF|#d97706/i, `${label} floating banner must use unified --zr-n-* tokens`)

    const sessionState = /\[data-mobile-nav="session-conn-banner"\]\[data-state="disconnected"\],\s*\[data-mobile-nav="session-conn-banner"\]\[data-state="offline"\]\s*\{([^}]*)\}/.exec(block)
    assert.ok(sessionState, `HOME_CSS ${label} session-conn-banner disconnected/offline rule is present`)
    assert.match(sessionState[1], /background:\s*var\(--zr-n-caution-bg\);/)
    assert.match(sessionState[1], /color:\s*var\(--zr-n-caution-fg\);/)
    assert.doesNotMatch(sessionState[1], /background:\s*rgba\(/)
    assert.doesNotMatch(sessionState[1], /#d97706/i)

    const dot = ruleBody(block, '[data-mobile-nav="conn-banner-dot"]', `HOME_CSS ${label} conn-banner-dot`)
    assert.match(dot, /background:\s*var\(--zr-n-info-icon\);/)
    assert.doesNotMatch(dot, /#3D5CFF/i)

    assert.doesNotMatch(block, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, `HOME_CSS ${label} block must not duplicate dark-theme selectors`)

    const retry = ruleBody(block, '[data-mobile-nav="conn-banner-retry"]', `HOME_CSS ${label} conn-banner-retry`)
    assert.match(retry, /min-height:\s*(?:26px|var\(--zr-target-min, 24px\));/)
    assert.match(retry, /min-width:\s*var\(--zr-target-min, 24px\);/)
    assert.match(retry, /border:\s*none;/)
  }

  // Phone-only rules consume unified --zr-n-* tokens instead of hardcoded colors or scattered dark selectors.
  const connBanner = ruleBody(phoneBlock, '[data-mobile-nav="conn-banner"]', 'HOME_CSS phone conn-banner')
  assert.match(connBanner, /position:\s*fixed;/)
  assert.match(connBanner, /border:\s*none;/)
  assert.match(connBanner, /box-shadow:\s*none;/)
  assert.match(connBanner, /background:\s*var\(--zr-n-info-bg\);/)
  const connBannerWarn = /\[data-mobile-nav="conn-banner"\]\[data-state="disconnected"\],\s*\[data-mobile-nav="conn-banner"\]\[data-state="offline"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(connBannerWarn, 'HOME_CSS phone conn-banner disconnected/offline rule is present')
  assert.match(connBannerWarn[1], /background:\s*var\(--zr-n-caution-bg\);/)
  assert.match(connBannerWarn[1], /color:\s*var\(--zr-n-caution-fg\);/)
  assert.doesNotMatch(connBanner, /#3D5CFF|#d97706/i)
  assert.doesNotMatch(connBannerWarn[1], /#3D5CFF|#d97706/i)

  assert.doesNotMatch(phoneBlock, /\[data-mobile-nav="pwa-install-note"\]/, 'removed stacked blue callout note CSS rule')

  const homeSwipe = ruleBody(phoneBlock, '[data-mobile-nav="home-swipe"]', 'HOME_CSS phone home-swipe')
  assert.match(homeSwipe, /box-shadow:\s*var\(--zr-home-swipe-shadow,/)
  const homeSwipeActive = ruleBody(phoneBlock, '[data-mobile-nav="home-swipe"]:has([data-mobile-nav="home-row"]:active)', 'HOME_CSS phone home-swipe active')
  assert.match(homeSwipeActive, /box-shadow:\s*var\(--zr-home-swipe-active-shadow,/)
  const homeRow = ruleBody(phoneBlock, '[data-mobile-nav="home-row"]', 'HOME_CSS phone home-row')
  assert.match(homeRow, /box-shadow:\s*var\(--zr-home-row-shadow-outer,[\s\S]*inset 0 0 0 var\(--zr-home-row-inset-width, 0px\) var\(--dsw-alias-border-l2, var\(--zr-home-row-inset-border,/)
  const homeRowActive = ruleBody(phoneBlock, '[data-mobile-nav="home-row"]:active', 'HOME_CSS phone home-row active')
  assert.match(homeRowActive, /box-shadow:\s*var\(--zr-home-row-active-shadow-outer,[\s\S]*inset 0 0 0 var\(--zr-home-row-inset-width, 0px\) var\(--dsw-alias-border-l2, var\(--zr-home-row-inset-border,/)

  // Centralized token layer preserves light/dark opaque fallbacks and color-mix endpoints across all 4 theme blocks.
  const darkBlockMatch = /body\[data-ds-dark-theme\],\s*\nhtml\[data-ds-theme-source="dark"\]\s*\{([^}]*)\}/.exec(A11Y_TOKENS_CSS)
  const systemDarkMatch = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-ds-theme-source="light"\]\)\s*\{([^}]*)\}\s*\}/.exec(A11Y_TOKENS_CSS)
  const lightBlockMatch = /html\[data-ds-theme-source="light"\]\s*\{([^}]*)\}/.exec(A11Y_TOKENS_CSS)
  assert.ok(darkBlockMatch && systemDarkMatch && lightBlockMatch, 'A11Y_TOKENS_CSS must declare pinned dark, system dark, and explicit light blocks')
  for (const [label, body] of [['dark', darkBlockMatch[1]], ['system-dark', systemDarkMatch[1]]]) {
    assert.match(body, /--zr-session-conn-banner-bg-fallback:\s*#1c1f26;/, `${label} opaque connecting fallback`)
    assert.match(body, /--zr-session-conn-banner-mix-base:\s*#151517;/, `${label} opaque mix base`)
    assert.match(body, /--zr-session-conn-banner-mix-accent:\s*#8299ff;/, `${label} connecting mix accent`)
    assert.match(body, /--zr-session-conn-banner-warn-bg-fallback:\s*#3b2a12;/, `${label} opaque warn fallback`)
    assert.match(body, /--zr-session-conn-banner-warn-mix-accent:\s*#f59e0b;/, `${label} warn mix accent`)
    assert.doesNotMatch(body, /--zr-session-conn-banner-(?:warn-)?bg-fallback:\s*rgba\(/, `${label} floating banner fallback must stay opaque`)
  }
  assert.match(lightBlockMatch[1], /--zr-session-conn-banner-bg-fallback:\s*#eef2ff;/)
  assert.match(lightBlockMatch[1], /--zr-session-conn-banner-mix-base:\s*#ffffff;/)
  assert.match(lightBlockMatch[1], /--zr-session-conn-banner-mix-accent:\s*#3D5CFF;/)
  assert.match(lightBlockMatch[1], /--zr-session-conn-banner-warn-bg-fallback:\s*#fef3c7;/)
  assert.match(lightBlockMatch[1], /--zr-session-conn-banner-warn-mix-accent:\s*#d97706;/)
})

test('mobile --mnav-vvh/--mnav-vvt visual-viewport modal sizing in Settings and Wizard CSS', () => {
  // 1. Settings CSS: <=767px --mnav-vvh modal height and backdrop bottom padding
  const settingsPhoneBlocks = mediaBlocks(SETTINGS_CSS, 'max-width:\\s*767px')
  assert.ok(settingsPhoneBlocks.length >= 1, 'SETTINGS_CSS must have a @media (max-width: 767px) block')
  const settingsPhoneBody = settingsPhoneBlocks.map((b) => b.body).join('\n')
  const settingsBackdrop = ruleBody(
    settingsPhoneBody,
    '[data-zen-remote="settings"] .zr-settings-modalBackdrop',
    'SETTINGS_CSS <=767px modalBackdrop',
  )
  assert.match(settingsBackdrop, /padding-top:\s*calc\(16px\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/)
  assert.match(
    settingsBackdrop,
    /padding-bottom:\s*calc\(16px\s*\+\s*max\(0px,\s*calc\(100dvh\s*-\s*var\(--mnav-vvt,\s*0px\)\s*-\s*var\(--mnav-vvh,\s*100dvh\)\)\)\);/,
  )
  const settingsModal = ruleBody(
    settingsPhoneBody,
    '[data-zen-remote="settings"] .zr-settings-modal',
    'SETTINGS_CSS <=767px modal',
  )
  assert.match(settingsModal, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*32px\);/)

  // 1b. Settings CSS: <=1023px short landscape keeps settings modals scrollable inside the viewport
  const settingsShortLandscapeBlocks = mediaBlocks(
    SETTINGS_CSS,
    'max-width:\\s*1023px\\s*\\)\\s*and\\s*\\(max-height:\\s*480px\\s*\\)\\s*and\\s*\\(orientation:\\s*landscape',
  )
  assert.equal(
    settingsShortLandscapeBlocks.length,
    1,
    'SETTINGS_CSS must gate short-landscape modal scroll to <=1023px',
  )
  const settingsShortLandscape = settingsShortLandscapeBlocks[0]
  assert.ok(
    settingsShortLandscape.start > settingsPhoneBlocks[0].end,
    'SETTINGS_CSS short-landscape block must come after @media (max-width: 767px)',
  )
  const settingsShortBackdrop = ruleBody(
    settingsShortLandscape.body,
    '[data-zen-remote="settings"] .zr-settings-modalBackdrop',
    'SETTINGS_CSS short-landscape modalBackdrop',
  )
  assert.match(settingsShortBackdrop, /box-sizing:\s*border-box;/)
  assert.match(settingsShortBackdrop, /padding:\s*6px;/)
  assert.match(settingsShortBackdrop, /padding-top:\s*calc\(6px\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/)
  assert.match(
    settingsShortBackdrop,
    /padding-bottom:\s*calc\(6px\s*\+\s*max\(0px,\s*calc\(100dvh\s*-\s*var\(--mnav-vvt,\s*0px\)\s*-\s*var\(--mnav-vvh,\s*100dvh\)\)\)\);/,
  )
  const settingsShortModal = ruleBody(
    settingsShortLandscape.body,
    '[data-zen-remote="settings"] .zr-settings-modal',
    'SETTINGS_CSS short-landscape modal',
  )
  assert.match(settingsShortModal, /box-sizing:\s*border-box;/)
  assert.match(settingsShortModal, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*12px\);/)
  assert.match(settingsShortModal, /overflow-y:\s*auto;/)

  const settingsOutside = outsideMediaBlocks(SETTINGS_CSS, [...settingsPhoneBlocks, settingsShortLandscape])
  assert.ok(!settingsOutside.includes('--mnav-vvh') && !settingsOutside.includes('--mnav-vvt'),
    'SETTINGS_CSS --mnav-vvh/--mnav-vvt rules must stay inside the phone and short-landscape blocks')

  // 1c. Layout CSS: <=1023px host settings modal consumes --mnav-vvt and --mnav-vvh with 100vh/100dvh fallbacks
  const layoutMobileBlocks = mediaBlocks(MOBILE_CSS, 'max-width:\\s*1023px')
  assert.ok(layoutMobileBlocks.length >= 1, 'MOBILE_CSS must have a @media (max-width: 1023px) block')
  const layoutMobileBody = layoutMobileBlocks.map((b) => b.body).join('\n')
  const hostSettingsSelector = '[aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):has([class$="_navList"])'
  assert.ok(
    LAYOUT_CSS.indexOf('@media (max-width: 1023px)') >= 0
      && LAYOUT_CSS.indexOf(hostSettingsSelector) > LAYOUT_CSS.indexOf('@media (max-width: 1023px)'),
    'LAYOUT_CSS host settings modal rule must live inside @media (max-width: 1023px)',
  )
  const hostSettingsRule = ruleBody(layoutMobileBody, hostSettingsSelector, 'LAYOUT_CSS <=1023px host settings modal')
  assert.match(
    hostSettingsRule,
    /top:\s*calc\(var\(--mnav-sat\)\s*\+\s*var\(--mnav-vvt,\s*0px\)\s*\+\s*12px\)\s*!important;/,
  )
  assert.match(
    hostSettingsRule,
    /max-height:\s*min\(800px,\s*calc\(100vh\s*-\s*24px\s*-\s*var\(--mnav-sat\)\s*-\s*var\(--mnav-sab\)\)\)\s*!important;/,
  )
  assert.match(
    hostSettingsRule,
    /max-height:\s*min\(800px,\s*calc\(100dvh\s*-\s*24px\s*-\s*var\(--mnav-sat\)\s*-\s*var\(--mnav-sab\)\)\)\s*!important;/,
  )
  assert.match(
    hostSettingsRule,
    /max-height:\s*min\(800px,\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*24px\s*-\s*var\(--mnav-sat\)\s*-\s*var\(--mnav-sab\)\)\)\s*!important;/,
  )
  const layoutBeforeMedia = LAYOUT_CSS.slice(0, LAYOUT_CSS.indexOf('@media (max-width: 1023px)'))
  assert.ok(
    !layoutBeforeMedia.includes('--mnav-vvh') && !layoutBeforeMedia.includes('--mnav-vvt'),
    'LAYOUT_CSS --mnav-vvh/--mnav-vvt rules must stay inside @media (max-width: 1023px)',
  )

  // 1d. ShareRangeSheet: constrains height to visual viewport + safe areas and enables vertical scroll
  const shareSheetSource = fs.readFileSync(new URL('../src/client/share/share-sheet.tsx', import.meta.url), 'utf8')
  const sheetStyleMatch = /const SHEET_STYLE:\s*CSSProperties\s*=\s*\{([\s\S]*?)\n\}/.exec(shareSheetSource)
  assert.ok(sheetStyleMatch, 'share-sheet.tsx must define SHEET_STYLE')
  const sheetStyleBody = sheetStyleMatch[1]
  assert.match(
    sheetStyleBody,
    /maxHeight:\s*['"]calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*var\(--mnav-sat,\s*0px\)\s*-\s*var\(--mnav-sab,\s*0px\)\s*-\s*16px\)['"]/,
  )
  assert.match(sheetStyleBody, /overflowY:\s*['"]auto['"]/)
  assert.match(sheetStyleBody, /overscrollBehavior:\s*['"]contain['"]/)

  // 2. Wizard CSS: <=767px --mnav-vvh modal height and backdrop bottom padding
  const wizardPhoneBlocks = mediaBlocks(WIZARD_CSS, 'max-width:\\s*767px')
  assert.ok(wizardPhoneBlocks.length >= 1, 'WIZARD_CSS must have a @media (max-width: 767px) block')
  const wizardPhoneBody = wizardPhoneBlocks.map((b) => b.body).join('\n')
  const wizardBackdrops = ruleBody(
    wizardPhoneBody,
    '[data-zen-remote="wizard-modal"],\n  [data-zen-remote="wizard-card"]',
    'WIZARD_CSS <=767px modal/card backdrops',
  )
  assert.match(wizardBackdrops, /padding-top:\s*calc\(16px\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/)
  assert.match(
    wizardBackdrops,
    /padding-bottom:\s*calc\(16px\s*\+\s*max\(0px,\s*calc\(100dvh\s*-\s*var\(--mnav-vvt,\s*0px\)\s*-\s*var\(--mnav-vvh,\s*100dvh\)\)\)\);/,
  )
  const wizardDialogs = ruleBody(
    wizardPhoneBody,
    '[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog,\n  [data-zen-remote="wizard-card"] .zr-wizard-cardPanel',
    'WIZARD_CSS <=767px modalDialog/cardPanel',
  )
  assert.match(wizardDialogs, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*32px\);/)
  const wizardPeerFlow = ruleBody(
    wizardPhoneBody,
    '[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog[data-peer-flow="true"]',
    'WIZARD_CSS <=767px peer-flow modalDialog',
  )
  assert.match(wizardPeerFlow, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*32px\);/)

  // 5. Wizard CSS: landscape phone block follows <=767px and keeps vvh keyboard compensation
  const wizardLandscapeBlocks = mediaBlocks(
    WIZARD_CSS,
    'max-height:\\s*480px\\s*\\)\\s*and\\s*\\(orientation:\\s*landscape',
  )
  assert.equal(wizardLandscapeBlocks.length, 1, 'WIZARD_CSS must carry exactly one landscape phone block')
  const wizardLandscape = wizardLandscapeBlocks[0]
  assert.ok(
    wizardLandscape.start > wizardPhoneBlocks[0].end,
    'WIZARD_CSS landscape block must come after @media (max-width: 767px) so its dialog max-height wins',
  )
  const wizardLandscapeBackdrop = ruleBody(
    wizardLandscape.body,
    '[data-zen-remote="wizard-modal"][data-peer-flow="true"]',
    'WIZARD_CSS landscape peer-flow backdrop',
  )
  assert.match(wizardLandscapeBackdrop, /padding:\s*6px;/)
  assert.match(wizardLandscapeBackdrop, /padding-top:\s*calc\(6px\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/)
  assert.match(
    wizardLandscapeBackdrop,
    /padding-bottom:\s*calc\(6px\s*\+\s*max\(0px,\s*calc\(100dvh\s*-\s*var\(--mnav-vvt,\s*0px\)\s*-\s*var\(--mnav-vvh,\s*100dvh\)\)\)\);/,
  )
  const wizardLandscapeDialog = ruleBody(
    wizardLandscape.body,
    '[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog[data-peer-flow="true"]',
    'WIZARD_CSS landscape peer-flow modalDialog',
  )
  assert.match(wizardLandscapeDialog, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*12px\);/)

  // 6. Wizard CSS: <=1023px short landscape keeps non-peer dialogs scrollable inside the viewport
  const wizardShortLandscapeBlocks = mediaBlocks(
    WIZARD_CSS,
    'max-width:\\s*1023px\\s*\\)\\s*and\\s*\\(max-height:\\s*480px\\s*\\)\\s*and\\s*\\(orientation:\\s*landscape',
  )
  assert.equal(wizardShortLandscapeBlocks.length, 1, 'WIZARD_CSS must gate short-landscape dialog scroll to <=1023px')
  const wizardShortLandscape = wizardShortLandscapeBlocks[0]
  assert.ok(
    wizardShortLandscape.start > wizardLandscape.start,
    'WIZARD_CSS short-landscape non-peer rules must follow the peer landscape block',
  )
  const wizardShortBackdrop = ruleBody(
    wizardShortLandscape.body,
    '[data-zen-remote="wizard-modal"]',
    'WIZARD_CSS short-landscape modal backdrop',
  )
  assert.match(wizardShortBackdrop, /padding:\s*6px;/)
  assert.match(wizardShortBackdrop, /padding-top:\s*calc\(6px\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/)
  assert.match(
    wizardShortBackdrop,
    /padding-bottom:\s*calc\(6px\s*\+\s*max\(0px,\s*calc\(100dvh\s*-\s*var\(--mnav-vvt,\s*0px\)\s*-\s*var\(--mnav-vvh,\s*100dvh\)\)\)\);/,
  )
  const wizardShortDialog = ruleBody(
    wizardShortLandscape.body,
    '[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog',
    'WIZARD_CSS short-landscape any modalDialog',
  )
  assert.match(wizardShortDialog, /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*12px\);/)
  assert.match(wizardShortDialog, /overflow-y:\s*auto;/)

  const wizardVarsOutside = outsideMediaBlocks(
    WIZARD_CSS,
    [...wizardPhoneBlocks, wizardLandscape, wizardShortLandscape],
  )
  assert.ok(
    !wizardVarsOutside.includes('--mnav-vvh') && !wizardVarsOutside.includes('--mnav-vvt'),
    'WIZARD_CSS --mnav-vvh/--mnav-vvt rules must stay inside the phone and landscape blocks',
  )
})

test('info-sheet badges use block display and border-box for narrow-screen ellipsis without overflow', () => {
  const infoPhoneBlocks = mediaBlocks(INFO_CSS, 'max-width:\\s*767px')
  assert.ok(infoPhoneBlocks.length >= 1, 'INFO_CSS must have a @media (max-width: 767px) block')
  const infoPhoneBody = infoPhoneBlocks.map((b) => b.body).join('\n')

  const badgeRule = ruleBody(
    infoPhoneBody,
    '[data-mobile-nav="info-badge"],\n  [data-mobile-nav="info-badge-cwd"]',
    'INFO_CSS <=767px info badges',
  )
  assert.match(badgeRule, /display:\s*block;/)
  assert.doesNotMatch(badgeRule, /display:\s*(?:inline-)?flex\b/)
  assert.match(badgeRule, /box-sizing:\s*border-box;/)
  assert.match(badgeRule, /min-width:\s*0;/)
  assert.match(badgeRule, /max-width:\s*100%;/)
  assert.match(badgeRule, /overflow:\s*hidden;/)
  assert.match(badgeRule, /text-overflow:\s*ellipsis;/)
  assert.match(badgeRule, /white-space:\s*nowrap;/)
})

test('unified header-height and overlay-top clearance tokens align session-conn-banner and agent-teams', () => {
  const rootVars = /:root\s*\{([^}]*)\}/.exec(stripCssComments(BASE_CSS))
  assert.ok(rootVars, 'BASE_CSS must define :root custom properties')
  assert.match(rootVars[1], /--mnav-sat:\s*env\(safe-area-inset-top,\s*0px\);/)
  assert.match(rootVars[1], /--mnav-sab:\s*env\(safe-area-inset-bottom,\s*0px\);/)
  assert.match(rootVars[1], /--mnav-header-height:\s*48px;/)
  assert.match(rootVars[1], /--mnav-overlay-top:\s*calc\(var\(--mnav-sat\)\s*\+\s*var\(--mnav-header-height\)\s*\+\s*8px\);/)

  const headerPhone = HEADER_CSS.slice(HEADER_CSS.indexOf('@media (max-width: 767px)'))
  const headerRoot = ruleBody(headerPhone, ':root', 'HEADER_CSS phone :root')
  assert.match(headerRoot, /--mnav-header-height:\s*76px;/)

  const phoneStart = HOME_CSS.indexOf('@media (max-width: 767px)')
  const tabletStart = HOME_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  const phoneBanner = ruleBody(HOME_CSS.slice(phoneStart, tabletStart), '[data-mobile-nav="session-conn-banner"]', 'HOME_CSS phone session-conn-banner')
  const tabletBanner = ruleBody(HOME_CSS.slice(tabletStart), '[data-mobile-nav="session-conn-banner"]', 'HOME_CSS tablet session-conn-banner')
  for (const [label, rule] of [['phone', phoneBanner], ['tablet', tabletBanner]]) {
    assert.match(
      rule,
      /top:\s*calc\(var\(--mnav-overlay-top\)\s*\+\s*var\(--mnav-vvt,\s*0px\)\);/,
      `${label} session-conn-banner must use --mnav-overlay-top + --mnav-vvt`,
    )
    assert.match(
      rule,
      /left:\s*calc\(50%\s*\+\s*\(env\(safe-area-inset-left,\s*0px\)\s*-\s*env\(safe-area-inset-right,\s*0px\)\)\s*\/\s*2\);/,
      `${label} session-conn-banner must center within asymmetric horizontal safe-area insets`,
    )
    assert.match(
      rule,
      /max-width:\s*calc\(100vw\s*-\s*32px\s*-\s*env\(safe-area-inset-left,\s*0px\)\s*-\s*env\(safe-area-inset-right,\s*0px\)\);/,
      `${label} session-conn-banner max-width must subtract left and right safe-area insets`,
    )
    assert.match(rule, /box-sizing:\s*border-box;/, `${label} session-conn-banner must declare box-sizing: border-box`)
  }

  const tabletBlock = HOME_CSS.slice(tabletStart)
  const tabletCompatCoexist = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"]',
    'HOME_CSS tablet session-conn-banner + tablet-compat-wrap',
  )
  assert.match(
    tabletCompatCoexist,
    /top:\s*calc\(var\(--mnav-overlay-top\)\s*\+\s*var\(--mnav-vvt,\s*0px\)\s*\+\s*46px\);/,
    'tablet-compat-wrap must offset below session-conn-banner and follow --mnav-vvt when both coexist',
  )
  assert.match(
    tabletCompatCoexist,
    /max-height:\s*calc\(var\(--mnav-vvh,\s*100dvh\)\s*-\s*var\(--mnav-overlay-top\)\s*-\s*var\(--mnav-sab,\s*0px\)\s*-\s*62px\);/,
    'tablet-compat-wrap must bound max-height by visual viewport height, top occupancy, and bottom safe area when coexisting',
  )
  const tabletCompatCoexistPill = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-pill"]',
    'HOME_CSS tablet coexistence compat-pill',
  )
  assert.match(tabletCompatCoexistPill, /flex:\s*0 0 auto;/, 'coexistence compat-pill must not shrink')
  const tabletCompatCoexistCard = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-card"]',
    'HOME_CSS tablet coexistence compat-card',
  )
  assert.match(tabletCompatCoexistCard, /flex:\s*0 1 auto;/, 'coexistence compat-card must allow shrinking inside bounded wrapper')
  assert.match(tabletCompatCoexistCard, /max-height:\s*none;/, 'coexistence compat-card must defer height cap to bounded wrapper')
  assert.match(tabletCompatCoexistCard, /overflow-y:\s*auto;/, 'coexistence compat-card must own single-layer vertical scrolling')
  assert.match(tabletCompatCoexistCard, /overscroll-behavior:\s*contain;/, 'coexistence compat-card must contain scroll chaining')
  assert.match(tabletCompatCoexistCard, /-webkit-overflow-scrolling:\s*touch;/, 'coexistence compat-card must keep momentum touch scrolling')
  const tabletCompatCoexistList = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-list"]',
    'HOME_CSS tablet coexistence compat-list',
  )
  assert.match(tabletCompatCoexistList, /flex:\s*0 0 auto;/, 'coexistence compat-list must not shrink to 0px under keyboard compression')
  assert.match(tabletCompatCoexistList, /max-height:\s*none;/, 'coexistence compat-list must expand naturally inside single-layer scrolling compat-card')
  assert.match(tabletCompatCoexistList, /overflow-y:\s*visible;/, 'coexistence compat-list must delegate scrolling to compat-card without nested scroll trap')

  const agentTeamsFloater = ruleBody(
    COMPAT_CSS,
    '[data-agent-teams-host] [class$="_badge"],\n    [data-agent-teams-host] [class$="_panel"]',
    'COMPAT_CSS agent-teams floater',
  )
  assert.match(agentTeamsFloater, /top:\s*var\(--mnav-overlay-top\)\s*!important;/)
  const afterFloater = COMPAT_CSS.slice(COMPAT_CSS.indexOf(agentTeamsFloater) + agentTeamsFloater.length)
  const agentTeamsPanel = ruleBody(afterFloater, '[data-agent-teams-host] [class$="_panel"]', 'COMPAT_CSS agent-teams panel')
  assert.match(agentTeamsPanel, /max-height:\s*calc\(100dvh\s*-\s*var\(--mnav-overlay-top\)\s*-\s*var\(--mnav-sab\)\s*-\s*76px\)\s*!important;/)
})

test('tablet coexistence compat-card preserves readable list body and actions under landscape keyboard compression (vvh=180px / vvh=220px)', () => {
  const tabletStart = HOME_CSS.indexOf('@media (min-width: 768px) and (max-width: 1023px)')
  assert.ok(tabletStart > 0)
  const sharedBlock = HOME_CSS.slice(0, tabletStart)
  const tabletBlock = HOME_CSS.slice(tabletStart)

  const baseCard = ruleBody(sharedBlock, '[data-mobile-nav="compat-card"]', 'HOME_CSS base compat-card')
  const baseHead = ruleBody(sharedBlock, '[data-mobile-nav="compat-head"]', 'HOME_CSS base compat-head')
  const baseActions = ruleBody(sharedBlock, '[data-mobile-nav="compat-actions"]', 'HOME_CSS base compat-actions')
  const coexistWrap = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"]',
    'HOME_CSS tablet coexist wrap',
  )
  const coexistCard = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-card"]',
    'HOME_CSS tablet coexist compat-card',
  )
  const coexistList = ruleBody(
    tabletBlock,
    '[data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-list"]',
    'HOME_CSS tablet coexist compat-list',
  )

  // Extract the exact height budget constants from CSS:
  // wrap max-height = vvh - overlayTop - sab - 62px; card padding = 12px * 2, borderless (0px).
  const wrapOffset = Number(/-\s*(\d+)px\);/.exec(coexistWrap)?.[1])
  const cardPadding = Number(/padding:\s*(\d+)px;/.exec(baseCard)?.[1])
  assert.match(baseCard, /border:\s*none;/)
  const cardBorder = 0
  assert.equal(wrapOffset, 62)
  assert.equal(cardPadding, 12)

  // Base head and actions are non-shrinking (flex: 0 0 auto); compat-list MUST also be non-shrinking
  // with overflow-y: visible so compat-card owns a single scroll layer and never collapses the list to 0px.
  assert.match(baseHead, /flex:\s*0 0 auto;/)
  assert.match(baseActions, /flex:\s*0 0 auto;/)
  assert.match(coexistCard, /flex:\s*0 1 auto;/)
  assert.match(coexistCard, /overflow-y:\s*auto;/)
  assert.match(coexistList, /flex:\s*0 0 auto;/)
  assert.match(coexistList, /max-height:\s*none;/)
  assert.match(coexistList, /overflow-y:\s*visible;/)

  const listFlexShrink = Number(/flex:\s*\d+\s+(\d+)\s+auto;/.exec(coexistList)?.[1])
  assert.equal(listFlexShrink, 0, 'coexistence compat-list must have flex-shrink: 0 so flex layout never shrinks it to 0px')

  // Simulate 844x390 landscape with soft keyboard open (vvt=96px, overlayTop=56px, sab=0px):
  // - vvh=180px: wrap=62px, pill+gap=36px -> cardOuter=26px, cardInnerContent=0px, scrollport=24px.
  // - vvh=220px: wrap=102px, pill+gap=36px -> cardOuter=66px, cardInnerContent=40px (hard head+gaps+actions=62px > 40px).
  // In both cases, because listFlexShrink === 0 and compat-card has overflow-y: auto,
  // compat-list keeps its full natural height (> 0px) and both list items and compat-actions
  // remain reachable via compat-card.scrollTop.
  const overlayTop = 56
  const sab = 0
  const pillPlusGap = 28 + 8
  const naturalListHeight = 149 // 2 items with plugin title + version detail
  const naturalActionsHeight = 26
  const naturalHeadHeight = 18
  const gap = 8

  for (const scenario of [
    { vvh: 180, vvt: 96, hard: true },
    { vvh: 180, vvt: 96, hard: false },
    { vvh: 220, vvt: 96, hard: true },
    { vvh: 220, vvt: 96, hard: false },
  ]) {
    const wrapTop = overlayTop + scenario.vvt + 46
    const wrapMaxHeight = scenario.vvh - overlayTop - sab - wrapOffset
    const cardOuterHeight = wrapMaxHeight - pillPlusGap
    const cardScrollportHeight = cardOuterHeight - cardBorder * 2
    const cardInnerContentBudget = cardOuterHeight - (cardPadding + cardBorder) * 2
    const nonListContentHeight = (scenario.hard ? naturalHeadHeight + gap : 0) + gap + naturalActionsHeight

    // Confirm these scenarios really exhaust the inner content budget (would collapse a flex-shrink: 1 list to 0px)
    if (scenario.vvh === 180 || scenario.hard) {
      assert.ok(
        cardInnerContentBudget - nonListContentHeight <= 0,
        `expected vvh=${scenario.vvh} hard=${scenario.hard} to exhaust inner flex budget`,
      )
    }

    // Wrap stays within the visual viewport [vvt, vvt + vvh]
    assert.ok(wrapTop >= scenario.vvt && wrapTop + wrapMaxHeight <= scenario.vvt + scenario.vvh)
    // Card has a positive scrollport height (padding box) for single-layer scrolling
    assert.ok(cardScrollportHeight >= 24, `expected positive card scrollport height at vvh=${scenario.vvh}`)

    // With flex-shrink: 0 on compat-list, its rendered height stays equal to naturalListHeight (never 0px)
    const renderedListHeight = listFlexShrink === 0 ? naturalListHeight : Math.max(0, cardInnerContentBudget - nonListContentHeight)
    assert.equal(renderedListHeight, naturalListHeight, `compat-list must not shrink at vvh=${scenario.vvh} hard=${scenario.hard}`)

    // Total scroll height inside compat-card covers padding + head (if hard) + list + actions
    const totalScrollHeight = cardPadding * 2 + nonListContentHeight + renderedListHeight
    const maxScrollTop = Math.max(0, totalScrollHeight - cardScrollportHeight)
    assert.ok(maxScrollTop > 0, `compat-card must be scrollable at vvh=${scenario.vvh} hard=${scenario.hard}`)
    // Scrolling compat-card reaches both the list body and the bottom actions row
    const listTopInCard = cardPadding + (scenario.hard ? naturalHeadHeight + gap : 0)
    const actionsBottomInCard = totalScrollHeight - cardPadding
    assert.ok(listTopInCard <= maxScrollTop + cardScrollportHeight, 'list body must be reachable by scrolling compat-card')
    assert.ok(actionsBottomInCard <= maxScrollTop + cardScrollportHeight, 'actions row must be reachable by scrolling compat-card')
  }
})

test('aionui explorer, preview drawer, and fullscreen preview reserve --mnav-sab bottom safe area', () => {
  const explorer = ruleBody(COMPAT_CSS, '[data-aionui-explorer-col]', 'COMPAT_CSS explorer col')
  assert.match(explorer, /bottom:\s*calc\(var\(--mnav-sab\)\s*\+\s*36px\)\s*!important;/)
  assert.match(explorer, /max-height:\s*calc\(100dvh\s*-\s*var\(--mnav-sat\)\s*-\s*var\(--mnav-sab\)\s*-\s*44px\)\s*!important;/)

  const afterExplorer = COMPAT_CSS.slice(COMPAT_CSS.indexOf(explorer) + explorer.length)
  const preview = ruleBody(afterExplorer, '[data-aionui-preview-col]', 'COMPAT_CSS preview col')
  assert.match(preview, /bottom:\s*calc\(var\(--mnav-sab\)\s*\+\s*40px\)\s*!important;/)
  assert.match(preview, /max-height:\s*calc\(100dvh\s*-\s*var\(--mnav-sat\)\s*-\s*var\(--mnav-sab\)\s*-\s*48px\)\s*!important;/)
  assert.match(preview, /padding-top\s+\.24s\s+var\(--ds-ease-out,\s*ease-in-out\),\s*padding-bottom\s+\.24s\s+var\(--ds-ease-out,\s*ease-in-out\)\s*!important;/)

  const fullscreen = ruleBody(
    COMPAT_CSS,
    '[data-mobile-nav="frame"][data-aionui-preview-open][data-mobile-preview-full] [data-aionui-preview-col]',
    'COMPAT_CSS fullscreen preview',
  )
  assert.match(fullscreen, /padding-top:\s*var\(--mnav-sat\)\s*!important;/)
  assert.match(fullscreen, /padding-bottom:\s*var\(--mnav-sab\)\s*!important;/)
})

test('mobile session header wraps viewrow and activity pills in a shared flex header-subrow without overlap', () => {
  const headerSrc = fs.readFileSync(
    path.join(import.meta.dirname, '..', 'src', 'client', 'MobileSessionHeader.tsx'),
    'utf8',
  )
  assert.match(
    headerSrc,
    /<div\s+data-mobile-nav="header-subrow">[\s\S]*?data-mobile-nav="header-viewrow"[\s\S]*?data-mobile-nav="header-activity"[\s\S]*?<\/div>/,
    'MobileSessionHeader must wrap header-viewrow and header-activity in header-subrow',
  )

  const phoneStart = HEADER_CSS.indexOf('@media (max-width: 767px)')
  assert.ok(phoneStart > 0)
  const globalPrefix = HEADER_CSS.slice(0, phoneStart)
  const phoneBlock = HEADER_CSS.slice(phoneStart)

  assert.match(
    globalPrefix,
    /\[data-mobile-nav="header-subrow"\][\s\S]*?\{\s*display:\s*none;\s*\}/,
    'header-subrow must stay hidden on desktop/tablet',
  )

  const slotReshow = ruleBody(
    phoneBlock,
    '[data-slot="conversation.header"] header [data-slot="conversation.session.header.actions"] [data-mobile-nav="header-subrow"]',
    'HEADER_CSS <=767px header-subrow slot re-show',
  )
  assert.match(slotReshow, /display:\s*flex\s*!important;/)

  const subrow = ruleBody(phoneBlock, '[data-mobile-nav="header-subrow"]', 'HEADER_CSS <=767px header-subrow')
  assert.match(subrow, /position:\s*absolute;/)
  assert.match(subrow, /left:\s*0;/)
  assert.match(subrow, /right:\s*0;/)
  assert.match(subrow, /top:\s*100%;/)
  assert.match(subrow, /display:\s*flex;/)
  assert.match(subrow, /align-items:\s*center;/)
  assert.match(subrow, /gap:\s*6px;/)
  assert.match(subrow, /height:\s*28px;/)
  assert.match(subrow, /min-width:\s*0;/)
  assert.doesNotMatch(subrow, /z-index:/)

  const viewrow = ruleBody(phoneBlock, '[data-mobile-nav="header-viewrow"]', 'HEADER_CSS <=767px header-viewrow')
  assert.doesNotMatch(viewrow, /position:\s*absolute/)
  assert.match(viewrow, /flex:\s*1 1 auto;/)
  assert.match(viewrow, /min-width:\s*0;/)
  assert.match(viewrow, /justify-content:\s*center;/)
  assert.match(viewrow, /height:\s*28px;/)

  const viewrowLabel = ruleBody(
    phoneBlock,
    '[data-mobile-nav="header-viewrow-label"]',
    'HEADER_CSS <=767px header-viewrow-label',
  )
  assert.match(viewrowLabel, /min-width:\s*0;/)
  assert.match(viewrowLabel, /overflow:\s*hidden;/)
  assert.match(viewrowLabel, /text-overflow:\s*ellipsis;/)
  assert.match(viewrowLabel, /white-space:\s*nowrap;/)

  const viewrowDots = ruleBody(
    phoneBlock,
    '[data-mobile-nav="header-viewrow-dots"]',
    'HEADER_CSS <=767px header-viewrow-dots',
  )
  assert.match(viewrowDots, /flex-shrink:\s*0;/)

  const activity = ruleBody(phoneBlock, '[data-mobile-nav="header-activity"]', 'HEADER_CSS <=767px header-activity')
  assert.match(activity, /position:\s*relative;/)
  assert.match(activity, /flex:\s*0 0 auto;/)
  assert.match(activity, /margin-left:\s*auto;/)
  assert.match(activity, /z-index:\s*1;/)
  assert.doesNotMatch(activity, /position:\s*absolute/)
})

test('info-sheet stats and actions grids use minmax(0, 1fr), min-width: 0, and wrapping constraints', () => {
  const infoPhoneBlocks = mediaBlocks(INFO_CSS, 'max-width:\\s*767px')
  assert.ok(infoPhoneBlocks.length >= 1, 'INFO_CSS must have a @media (max-width: 767px) block')
  const infoPhoneBody = infoPhoneBlocks.map((b) => b.body).join('\n')

  const stats = ruleBody(infoPhoneBody, '[data-mobile-nav="info-stats"]', 'INFO_CSS <=767px info-stats')
  assert.match(stats, /grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\);/)

  const stat = ruleBody(infoPhoneBody, '[data-mobile-nav="info-stat"]', 'INFO_CSS <=767px info-stat')
  assert.match(stat, /min-width:\s*0;/)

  for (const name of ['info-stat-value', 'info-stat-label', 'info-stat-sub']) {
    const rule = ruleBody(infoPhoneBody, `[data-mobile-nav="${name}"]`, `INFO_CSS <=767px ${name}`)
    assert.match(rule, /max-width:\s*100%;/)
    assert.match(rule, /overflow-wrap:\s*anywhere;/)
  }

  const actions = ruleBody(infoPhoneBody, '[data-mobile-nav="info-actions"]', 'INFO_CSS <=767px info-actions')
  assert.match(actions, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\);/)

  const action = ruleBody(infoPhoneBody, '[data-mobile-nav="info-action"]', 'INFO_CSS <=767px info-action')
  assert.match(action, /min-width:\s*0;/)
  assert.match(action, /text-align:\s*center;/)
  assert.match(action, /overflow-wrap:\s*anywhere;/)

  const actionSvg = ruleBody(infoPhoneBody, '[data-mobile-nav="info-action"] svg', 'INFO_CSS <=767px info-action svg')
  assert.match(actionSvg, /flex-shrink:\s*0;/)

  const actionSpan = ruleBody(infoPhoneBody, '[data-mobile-nav="info-action"] span', 'INFO_CSS <=767px info-action span')
  assert.match(actionSpan, /min-width:\s*0;/)
})

test('MF-07 & MF-08: workspace-dialogs touch targets and ws-create-btn WCAG 2.2 AA contrast', () => {
  const stripped = stripCssComments(WORKSPACE_DIALOGS_CSS).trim()
  assert.match(stripped, /^@media \(max-width: 767px\) \{[\s\S]*\}$/)
  assert.equal(stripped.includes(':has('), false)
  assert.equal(stripped.includes('>'), false, 'workspace-dialogs CSS must use zero > combinators')

  assert.match(
    stripped,
    /\[class\$="_millerRow"\] button\[class\*="_row "\],\s*\[class\$="_millerRow"\] button\[class\$="_row"\],\s*\[class\$="_millerRow"\] \[class\$="_rowSelected"\]\s*\{[^}]*min-height:\s*44px;[^}]*height:\s*auto;[^}]*padding:\s*8px 10px;/,
  )
  assert.match(
    stripped,
    /\[class\$="_footerBar"\] \[class\$="_showHiddenToggle"\],\s*\[class\$="_footerBar"\] \[class\$="_showHiddenToggleActive"\]\s*\{[^}]*min-height:\s*44px;[^}]*padding:\s*0 6px;/,
  )
  assert.match(stripped, /\[class\$="_footerBar"\] button\s*\{[^}]*min-height:\s*44px;/)
  assert.match(
    stripped,
    /\[class\$="_folderList"\] \[class\$="_folderRow"\] button\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/,
  )
  assert.match(stripped, /\[class\$="_dialog"\] \[class\$="_close"\]\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/)
  assert.match(stripped, /\[class\$="_crumbBar"\] \[class\$="_crumbEditZone"\]\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;[^}]*height:\s*44px;/)
  assert.match(stripped, /\[class\$="_crumbBar"\] \[class\$="_pathInput"\]\s*\{[^}]*width:\s*100%;[^}]*min-height:\s*44px;[^}]*height:\s*44px;[^}]*font-size:\s*16px;/)

  // Every host-settings modal rule in MOBILE_CSS that matches the generic
  // `:has(> :first-child > :last-child > button)` shape MUST also require
  // `:has([class$="_navList"])`. Otherwise DirectoryBrowser in path-edit mode
  // (where `<span role="navigation">` is replaced by `.pathInput` and modern
  // DSH versions no longer emit the legacy `ZuhsRW` hash) matches the
  // `> :first-child > :first-child { display: none !important }` rule and
  // hides the entire top header + path input on mobile.
  const positiveSettingsMatches = [...stripCssComments(MOBILE_CSS).matchAll(
    /\[aria-modal="true"\]:has\(> :first-child > :last-child > button\)[^,{]*/g,
  )]
  assert.ok(positiveSettingsMatches.length >= 10, `expected >=10 host settings modal selectors, found ${positiveSettingsMatches.length}`)
  for (const [sel] of positiveSettingsMatches) {
    assert.ok(
      sel.includes(':has([class$="_navList"])'),
      `host settings modal selector missing :has([class$="_navList"]) gate (will hide DirectoryBrowser path input in edit mode): ${sel}`,
    )
  }

  const createBtn = ruleBody(HOME_CSS, '[data-mobile-nav="ws-create-btn"]', 'HOME_CSS ws-create-btn')
  assert.match(createBtn, /color:\s*var\(--zr-accent,\s*#2f55c6\);/)
  assert.doesNotMatch(createBtn, /--dsw-alias-state-business-primary/)

  const luminance = (hex) => {
    const clean = hex.replace('#', '')
    const ch = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
  }
  const contrast = (a, b) => {
    const l1 = luminance(a)
    const l2 = luminance(b)
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
  }
  assert.ok(contrast(A11Y_LIGHT_COLORS.accent, '#ffffff') >= 4.5, 'light accent contrast on #ffffff must be >= 4.5:1')
  assert.ok(contrast(A11Y_DARK_COLORS.accent, '#181b20') >= 4.5, 'dark accent contrast on #181b20 must be >= 4.5:1')
})

test('workspace-manage mobile CSS binds visual viewport/safe-area, 16px inputs, and stacked folder rows without altering desktop base rules', () => {
  const clean = stripCssComments(WORKSPACE_MANAGE_CSS)
  const phoneStart = clean.indexOf('@media (max-width: 767px)')
  const landscapeStart = clean.indexOf('@media (max-width: 1023px) and (max-height: 480px) and (orientation: landscape)')
  const forcedStart = clean.indexOf('@media (forced-colors: active)')
  assert.ok(phoneStart > 0 && landscapeStart > phoneStart && forcedStart > landscapeStart)

  const desktopBase = clean.slice(0, phoneStart)
  const phoneBlock = clean.slice(phoneStart, landscapeStart)
  const landscapeBlock = clean.slice(landscapeStart, forcedStart)

  // Desktop base rules stay untouched (no mobile visual-viewport vars or vertical folder stacking).
  assert.doesNotMatch(desktopBase, /--mnav-vvh|--mnav-vvt|--mnav-sat|--mnav-sab/)
  const baseBody = ruleBody(desktopBase, '[data-zen-remote="ws-manage-modal"] .zr-ws-body', 'desktop body')
  assert.match(baseBody, /flex:\s*1 1 auto;/)
  assert.match(baseBody, /overscroll-behavior:\s*contain;/)
  const baseField = ruleBody(desktopBase, '[data-zen-remote="ws-manage-modal"] .zr-ws-field', 'desktop field')
  assert.match(baseField, /flex-shrink:\s*0;/)
  const baseHostBadge = ruleBody(desktopBase, '[data-zen-remote="ws-manage-modal"] .zr-ws-hostBadge', 'desktop hostBadge')
  assert.match(baseHostBadge, /flex-shrink:\s*0;/)
  const baseFolderRow = ruleBody(desktopBase, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderRow', 'desktop folderRow')
  assert.doesNotMatch(baseFolderRow, /flex-direction:\s*column/)
  assert.doesNotMatch(baseFolderRow, /flex-wrap:\s*wrap/)
  assert.match(baseFolderRow, /flex-shrink:\s*0;/)
  const baseNotice = ruleBody(
    desktopBase,
    '[data-zen-remote="ws-manage-modal"] .zr-ws-notice,\n[data-zen-remote="compact-dir-browser"] .zr-dir-notice',
    'desktop notice',
  )
  assert.match(baseNotice, /flex-shrink:\s*0;/)

  // Phone (<768px): visual viewport + safe-area insets on backdrops and modals.
  const phoneBackdrop = ruleBody(
    phoneBlock,
    '[data-zen-remote="ws-manage-backdrop"],\n  [data-zen-remote="compact-dir-browser-backdrop"]',
    'phone ws-manage backdrop',
  )
  assert.match(phoneBackdrop, /padding-top:\s*calc\(12px \+ var\(--mnav-sat, 0px\) \+ var\(--mnav-vvt, 0px\)\);/)
  assert.match(phoneBackdrop, /padding-bottom:\s*calc\(12px \+ var\(--mnav-sab, 0px\) \+ max\(0px, calc\(100dvh - var\(--mnav-vvt, 0px\) - var\(--mnav-vvh, 100dvh\)\)\)\);/)

  const phoneModal = ruleBody(
    phoneBlock,
    '[data-zen-remote="ws-manage-modal"],\n  [data-zen-remote="compact-dir-browser"]',
    'phone ws-manage modal',
  )
  assert.match(phoneModal, /max-height:\s*min\(680px,\s*calc\(var\(--mnav-vvh, 100dvh\) - 24px - var\(--mnav-sat, 0px\) - var\(--mnav-sab, 0px\)\)\);/)
  assert.match(phoneModal, /overflow-y:\s*auto;/)
  const phoneDir = /\}\s*\[data-zen-remote="compact-dir-browser"\]\s*\{([^}]*)\}/.exec(phoneBlock)
  assert.ok(phoneDir, 'phone compact-dir-browser height rule missing')
  assert.match(phoneDir[1], /height:\s*min\(560px,\s*calc\(var\(--mnav-vvh, 100dvh\) - 24px - var\(--mnav-sat, 0px\) - var\(--mnav-sab, 0px\)\)\);/)
  const phoneDirBody = ruleBody(phoneBlock, '[data-zen-remote="compact-dir-browser"] .zr-dir-body', 'phone dir body')
  assert.match(phoneDirBody, /min-height:\s*72px;/)

  // Phone (<768px): 16px font-size on inputs/selects to prevent iOS auto-zoom.
  const phoneInputs = ruleBody(
    phoneBlock,
    '[data-zen-remote="ws-manage-modal"] .zr-ws-input,\n  [data-zen-remote="ws-manage-modal"] .zr-ws-select,\n  [data-zen-remote="compact-dir-browser"] .zr-dir-input',
    'phone 16px inputs',
  )
  assert.match(phoneInputs, /min-height:\s*44px;/)
  assert.match(phoneInputs, /font-size:\s*16px;/)

  // Phone (<768px): compact header/footer optical alignment, lightweight add-folder action, and shared badge/action folder card row.
  const phoneHead = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-head', 'phone head')
  assert.match(phoneHead, /padding:\s*6px 6px 6px 16px;/)
  const phoneAddFolder = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-action="add-folder"]', 'phone addFolder')
  assert.match(phoneAddFolder, /min-height:\s*44px;/)
  assert.match(phoneAddFolder, /background:\s*transparent;/)
  assert.match(phoneAddFolder, /color:\s*var\(--zr-accent,\s*#2f55c6\);/)
  const phoneFolderRow = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderRow', 'phone folderRow')
  assert.match(phoneFolderRow, /flex-direction:\s*row;/)
  assert.match(phoneFolderRow, /flex-wrap:\s*wrap;/)
  assert.match(phoneFolderRow, /align-items:\s*center;/)
  const phoneFolderMeta = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderMeta', 'phone folderMeta')
  assert.match(phoneFolderMeta, /display:\s*contents;/)
  const phoneFolderPath = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderPath', 'phone folderPath')
  assert.match(phoneFolderPath, /flex:\s*1 0 100%;/)
  assert.match(phoneFolderPath, /width:\s*100%;/)
  const phoneBadges = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-badges', 'phone badges')
  assert.match(phoneBadges, /margin-right:\s*auto;/)
  const phoneFolderActions = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderActions', 'phone folderActions')
  assert.match(phoneFolderActions, /margin-left:\s*auto;/)
  assert.match(phoneFolderActions, /justify-content:\s*flex-end;/)
  assert.match(phoneFolderActions, /flex-wrap:\s*wrap;/)
  const phoneFolderBtn = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderActions .zr-ws-btn', 'phone folderActionBtn')
  assert.match(phoneFolderBtn, /position:\s*relative;/)
  assert.match(phoneFolderBtn, /min-height:\s*32px;/)
  const phoneFolderBtnHit = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-folderActions .zr-ws-btn::after', 'phone folderActionBtnHit')
  assert.match(phoneFolderBtnHit, /inset:\s*-6px 0;/)
  const phoneDangerText = ruleBody(phoneBlock, '[data-zen-remote="ws-manage-modal"] .zr-ws-foot .zr-ws-btn[data-variant="danger-text"]', 'phone dangerText')
  assert.match(phoneDangerText, /margin-left:\s*-8px;/)

  // Tablet (768-1023px): generic modal stretch in MISC_CSS excludes ws-manage modals so they retain their own max-width.
  const tabletMisc = stripCssComments(MISC_CSS)
  assert.match(
    tabletMisc,
    /\[aria-modal="true"\]:not\(:has\(> :first-child > :last-child > button\)\):not\(\[data-zen-remote="ws-manage-modal"\]\):not\(\[data-zen-remote="compact-dir-browser"\]\)/,
  )

  // Short landscape (<=1023px): visual viewport + safe-area compact sizing, overflow fallback, and 16px/44px inputs.
  assert.match(landscapeBlock, /var\(--mnav-sat, 0px\)/)
  assert.match(landscapeBlock, /var\(--mnav-sab, 0px\)/)
  assert.match(landscapeBlock, /var\(--mnav-vvt, 0px\)/)
  assert.match(landscapeBlock, /var\(--mnav-vvh, 100dvh\)/)
  const landscapeModal = ruleBody(
    landscapeBlock,
    '[data-zen-remote="ws-manage-modal"],\n  [data-zen-remote="compact-dir-browser"]',
    'landscape ws-manage modal',
  )
  assert.match(landscapeModal, /overflow-y:\s*auto;/)
  const landscapeDirBody = ruleBody(landscapeBlock, '[data-zen-remote="compact-dir-browser"] .zr-dir-body', 'landscape dir body')
  assert.match(landscapeDirBody, /min-height:\s*72px;/)
  const landscapeInputs = ruleBody(
    landscapeBlock,
    '[data-zen-remote="ws-manage-modal"] .zr-ws-input,\n  [data-zen-remote="ws-manage-modal"] .zr-ws-select,\n  [data-zen-remote="compact-dir-browser"] .zr-dir-input',
    'landscape 16px inputs',
  )
  assert.match(landscapeInputs, /min-height:\s*44px;/)
  assert.match(landscapeInputs, /font-size:\s*16px;/)
})
