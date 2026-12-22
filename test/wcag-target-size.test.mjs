import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { BASE_CSS } from '../src/client/styles/base.css.ts'
import { COMPAT_CSS } from '../src/client/styles/compat.css.ts'
import { COMPOSER_CSS } from '../src/client/styles/composer.css.ts'
import { MOBILE_CSS } from '../src/client/styles/index.ts'
import { WIZARD_CSS } from '../src/client/wizard/wizard-css.ts'
import { SETTINGS_CSS } from '../src/client/settings/settings-css.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stripCssComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '')

function ruleBody(css, selector, label) {
  const clean = stripCssComments(css)
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(clean)
  assert.ok(match, `${label}: rule \`${selector}\` not found`)
  return match[1]
}

function assertCenteredHitArea(body, tokenPattern, label) {
  assert.match(body, /content:\s*['"]{2}\s*;/, `${label}: ::before must set content: ''`)
  assert.match(body, /position:\s*absolute\s*;/, `${label}: ::before must be position: absolute`)
  assert.match(body, /top:\s*50%\s*;/, `${label}: ::before must center vertically`)
  assert.match(body, /left:\s*50%\s*;/, `${label}: ::before must center horizontally`)
  assert.match(body, new RegExp(`min-width:\\s*${tokenPattern}`), `${label}: ::before must enforce 24px min-width`)
  assert.match(body, new RegExp(`min-height:\\s*${tokenPattern}`), `${label}: ::before must enforce 24px min-height`)
  assert.match(body, /transform:\s*translate\(-50%,\s*-50%\)\s*;/, `${label}: ::before must translate(-50%, -50%)`)
}

function findMediaParentsForSelector(css, targetSelector) {
  const clean = stripCssComments(css)
  const stack = []
  let chunk = ''
  const matches = []
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i]
    if (ch === '{') {
      const head = chunk.trim().replace(/\s+/g, ' ')
      stack.push({ head, start: i + 1 })
      chunk = ''
    } else if (ch === '}') {
      const block = stack.pop()
      if (block && !block.head.startsWith('@')) {
        const selectors = block.head.split(',').map((s) => s.trim())
        if (selectors.includes(targetSelector)) {
          matches.push(stack.map((b) => b.head))
        }
      }
      chunk = ''
    } else if (ch === ';') {
      chunk = ''
    } else {
      chunk += ch
    }
  }
  return matches
}

test('WCAG 2.5.8 shared 24px target tokens are defined in gateway global.css and client base.css.ts', () => {
  const gatewayCss = fs.readFileSync(path.join(root, 'gateway-server/src/web/styles/global.css'), 'utf8')
  const gatewayRoot = ruleBody(gatewayCss, ":root,\nhtml[data-theme='light']", 'gateway global.css')
  assert.match(gatewayRoot, /--target-min:\s*24px\s*;/)

  const clientRoot = ruleBody(BASE_CSS, ':root', 'client base.css.ts')
  assert.match(clientRoot, /--zr-target-min:\s*24px\s*;/)
})

test('WCAG 2.5.8 gateway console controls meet 24px minimum target size', () => {
  const gatewayCss = fs.readFileSync(path.join(root, 'gateway-server/src/web/styles/global.css'), 'utf8')

  const switchRule = ruleBody(gatewayCss, '.switch', 'gateway .switch')
  assert.match(switchRule, /position:\s*relative\s*;/)
  const switchBefore = ruleBody(gatewayCss, '.switch::before', 'gateway .switch::before')
  assertCenteredHitArea(switchBefore, 'var\\(--target-min\\)', 'gateway .switch::before')

  const backLink = ruleBody(gatewayCss, '.back-link', 'gateway .back-link')
  assert.match(backLink, /display:\s*inline-flex\s*;/)
  assert.match(backLink, /align-items:\s*center\s*;/)
  assert.match(backLink, /min-height:\s*var\(--target-min\)\s*;/)

  const inviteSummary = ruleBody(gatewayCss, '.invite-parts-summary', 'gateway .invite-parts-summary')
  assert.match(inviteSummary, /display:\s*inline-flex\s*;/)
  assert.match(inviteSummary, /align-items:\s*center\s*;/)
  assert.match(inviteSummary, /min-height:\s*var\(--target-min\)\s*;/)

  const radioRow = ruleBody(gatewayCss, '.radio-row', 'gateway .radio-row')
  assert.match(radioRow, /display:\s*flex\s*;/)
  assert.match(radioRow, /align-items:\s*center\s*;/)
  assert.match(radioRow, /min-height:\s*var\(--target-min\)\s*;/)

  const adminUsersGroups = fs.readFileSync(
    path.join(root, 'gateway-server/src/web/components/AdminUsersGroups.tsx'),
    'utf8',
  )
  assert.doesNotMatch(
    adminUsersGroups,
    /className="radio-row"\s+style=\{\{\s*padding:\s*0\s*\}\}/,
    'AdminUsersGroups.tsx must not zero out .radio-row padding',
  )
})

test('WCAG 2.5.8 client compact controls expand hit areas without clipping and text buttons meet 24px height', () => {
  const attachRemove = ruleBody(COMPOSER_CSS, '[data-mobile-nav="attach-chip-remove"]', 'composer attach-chip-remove')
  assert.match(attachRemove, /position:\s*relative\s*;/)
  const attachRemoveBefore = ruleBody(
    COMPOSER_CSS,
    '[data-mobile-nav="attach-chip-remove"]::before',
    'composer attach-chip-remove::before',
  )
  assertCenteredHitArea(attachRemoveBefore, 'var\\(--zr-target-min,\\s*24px\\)', 'attach-chip-remove::before')

  const imageRemoveBefore = ruleBody(
    COMPOSER_CSS,
    '[data-kind="image"] > [data-mobile-nav="attach-chip-remove"]::before',
    'image attach-chip-remove::before',
  )
  assert.match(imageRemoveBefore, /top:\s*-1px\s*;/)
  assert.match(imageRemoveBefore, /right:\s*-1px\s*;/)
  assert.match(imageRemoveBefore, /left:\s*auto\s*;/)
  assert.match(imageRemoveBefore, /transform:\s*none\s*;/)

  const previewToggle = ruleBody(COMPAT_CSS, '[data-mobile-nav="preview-full-toggle"]', 'compat preview-full-toggle')
  assert.match(previewToggle, /position:\s*absolute\s*!important\s*;/)
  const previewToggleBefore = ruleBody(
    COMPAT_CSS,
    '[data-mobile-nav="preview-full-toggle"]::before',
    'compat preview-full-toggle::before',
  )
  assertCenteredHitArea(previewToggleBefore, 'var\\(--zr-target-min,\\s*24px\\)', 'preview-full-toggle::before')

  const onboardingSrc = fs.readFileSync(path.join(root, 'src/client/DesktopOnboardingPill.tsx'), 'utf8')
  const onboardingCssMatch = /export const DESKTOP_ONBOARDING_CSS = `([\s\S]*?)`/.exec(onboardingSrc)
  assert.ok(onboardingCssMatch, 'DESKTOP_ONBOARDING_CSS missing in DesktopOnboardingPill.tsx')
  const onboardingCss = onboardingCssMatch[1]

  const onboardingClose = ruleBody(
    onboardingCss,
    '[data-zen-remote="desktop-onboarding"] .zr-onboarding-close',
    'onboarding close',
  )
  assert.match(onboardingClose, /position:\s*relative\s*;/)
  const onboardingCloseBefore = ruleBody(
    onboardingCss,
    '[data-zen-remote="desktop-onboarding"] .zr-onboarding-close::before',
    'onboarding close::before',
  )
  assertCenteredHitArea(onboardingCloseBefore, 'var\\(--zr-target-min,\\s*24px\\)', 'onboarding close::before')

  const wizardClose = ruleBody(
    WIZARD_CSS,
    '[data-zen-remote="wizard-modal"] .zr-wizard-cardCloseIcon,\n[data-zen-remote="wizard-card"] .zr-wizard-cardCloseIcon',
    'wizard close',
  )
  assert.match(wizardClose, /position:\s*relative\s*;/)
  const wizardCloseBefore = ruleBody(
    WIZARD_CSS,
    '[data-zen-remote="wizard-modal"] .zr-wizard-cardCloseIcon::before,\n[data-zen-remote="wizard-card"] .zr-wizard-cardCloseIcon::before',
    'wizard close::before',
  )
  assertCenteredHitArea(wizardCloseBefore, 'var\\(--zr-target-min,\\s*24px\\)', 'wizard close::before')

  const wizardLink = ruleBody(WIZARD_CSS, '[data-zen-remote="wizard"] .zr-wizard-link', 'wizard link')
  assert.match(wizardLink, /display:\s*inline-flex\s*;/)
  assert.match(wizardLink, /align-items:\s*center\s*;/)
  assert.match(wizardLink, /min-height:\s*var\(--zr-target-min,\s*24px\)\s*;/)

  const settingsReset = ruleBody(SETTINGS_CSS, '[data-zen-remote="settings"] .zr-settings-reset', 'settings reset')
  assert.match(settingsReset, /display:\s*inline-flex\s*;/)
  assert.match(settingsReset, /align-items:\s*center\s*;/)
  assert.match(settingsReset, /min-height:\s*var\(--zr-target-min,\s*24px\)\s*;/)

  const sharePreview = fs.readFileSync(path.join(root, 'src/client/share/share-preview.tsx'), 'utf8')
  const closeStyle = /const CLOSE_STYLE:\s*CSSProperties\s*=\s*\{([^}]*)\}/.exec(sharePreview)
  const exportStyle = /const EXPORT_STYLE:\s*CSSProperties\s*=\s*\{([^}]*)\}/.exec(sharePreview)
  assert.ok(closeStyle, 'CLOSE_STYLE missing in share-preview.tsx')
  assert.ok(exportStyle, 'EXPORT_STYLE missing in share-preview.tsx')
  for (const [name, match] of [['CLOSE_STYLE', closeStyle], ['EXPORT_STYLE', exportStyle]]) {
    assert.match(match[1], /display:\s*'inline-flex'/, `${name} must use inline-flex`)
    assert.match(match[1], /alignItems:\s*'center'/, `${name} must center items vertically`)
    assert.match(match[1], /minHeight:\s*'var\(--zr-target-min,\s*24px\)'/, `${name} must set 24px minHeight`)
    assert.match(match[1], /minWidth:\s*'var\(--zr-target-min,\s*24px\)'/, `${name} must set 24px minWidth`)
  }
})

test('WCAG 2.5.8 desktop >=1024px isolation: mobile hit-area rules stay strictly inside <=1023px media queries', () => {
  const attachParents = findMediaParentsForSelector(MOBILE_CSS, '[data-mobile-nav="attach-chip-remove"]::before')
  assert.equal(attachParents.length, 1, 'expected exactly one attach-chip-remove::before rule in MOBILE_CSS')
  assert.ok(
    attachParents[0].some((p) => /^@media\s*\(\s*max-width:\s*(?:767|1023)px\s*\)$/.test(p)),
    `attach-chip-remove::before must be gated by max-width <= 1023px, got: ${JSON.stringify(attachParents[0])}`,
  )

  const imageAttachParents = findMediaParentsForSelector(
    MOBILE_CSS,
    '[data-kind="image"] > [data-mobile-nav="attach-chip-remove"]::before',
  )
  assert.equal(imageAttachParents.length, 1, 'expected exactly one image attach-chip-remove::before rule in MOBILE_CSS')
  assert.ok(
    imageAttachParents[0].some((p) => /^@media\s*\(\s*max-width:\s*(?:767|1023)px\s*\)$/.test(p)),
    `image attach-chip-remove::before must be gated by max-width <= 1023px, got: ${JSON.stringify(imageAttachParents[0])}`,
  )

  const previewParents = findMediaParentsForSelector(MOBILE_CSS, '[data-mobile-nav="preview-full-toggle"]::before')
  assert.equal(previewParents.length, 1, 'expected exactly one preview-full-toggle::before rule in MOBILE_CSS')
  assert.ok(
    previewParents[0].some((p) => /^@media\s*\(\s*max-width:\s*(?:767|1023)px\s*\)$/.test(p)),
    `preview-full-toggle::before must be gated by max-width <= 1023px, got: ${JSON.stringify(previewParents[0])}`,
  )
})
