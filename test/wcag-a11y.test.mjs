/**
 * WCAG 2.2 Level A & AA accessibility contract and primitive tests for
 * client plugin UI and shell PWA assets.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8')

test('WCAG 2.2 (1) Modal focus trap, Escape dismissal, and dialog semantics across client & PWA', () => {
  const focusTrap = read('src/client/a11y/useFocusTrap.ts')
  assert.match(focusTrap, /export function useFocusTrap/)
  assert.match(focusTrap, /export function useSafeId/)
  assert.match(focusTrap, /event\.key === 'Escape'/)
  assert.match(focusTrap, /event\.key !== 'Tab'/)
  assert.match(focusTrap, /restoreTarget\.focus\(\)/)

  const modalDialog = read('src/client/a11y/ModalDialog.tsx')
  assert.match(modalDialog, /role="dialog"|role=\{/)
  assert.match(modalDialog, /aria-modal="true"/)
  assert.match(modalDialog, /useFocusTrap\(/)

  for (const file of [
    'src/client/wizard/WizardCard.tsx',
  ]) {
    const src = read(file)
    assert.match(src, /ModalDialog/, `${file} should use shared ModalDialog`)
  }

  for (const file of [
    'src/client/MobileSessionInfo.tsx',
    'src/client/share/share-sheet.tsx',
    'src/client/share/share-preview.tsx',
    'src/client/wizard/GatewayWizard.tsx',
    'src/client/settings/SettingsSection.tsx',
  ]) {
    const src = read(file)
    assert.match(src, /useFocusTrap\(|ModalDialog/, `${file} should bind focus trap to its dialogs`)
    assert.match(src, /aria-modal="true"|ModalDialog/, `${file} should mark dialogs aria-modal="true"`)
  }

  const navOverlay = read('src/client/MobileNavOverlay.tsx')
  assert.match(navOverlay, /aria-expanded/)
  assert.match(navOverlay, /Escape/)

  const inject = read('pwa/inject.js')
  assert.match(inject, /el\.setAttribute\('role', 'dialog'\)/)
  assert.match(inject, /el\.setAttribute\('aria-modal', 'true'\)/)
  assert.match(inject, /installNotifFocusTrap\(el\)/)
})

test('WCAG 2.2 (2) Persistent live regions and screen reader announcements', () => {
  const liveRegion = read('src/client/a11y/LiveRegion.tsx')
  assert.match(liveRegion, /export function FormError/)
  assert.match(liveRegion, /export function StatusNotice/)
  assert.match(liveRegion, /export function useAnnouncer/)
  assert.match(liveRegion, /role="alert"/)
  assert.match(liveRegion, /aria-live="polite"/)

  const offline = read('pwa/offline.html')
  assert.match(offline, /data-shadow-poll role="status" aria-live="polite" aria-atomic="true"/)
  assert.match(offline, /aria-busy/)

  const gestures = read('pwa/touch-gestures.js')
  assert.match(gestures, /rgba\(47,\s*85,\s*198,\s*0\.96\)/)
})

test('WCAG 2.2 (4) Target sizes >= 24px and focus/forced-colors tokens', () => {
  const tokens = read('src/client/styles/a11y-tokens.css.ts')
  assert.match(tokens, /--zr-target-min:\s*24px/)
  assert.match(tokens, /:focus-visible/)
  assert.match(tokens, /forced-colors:\s*active/)

  const indexTsx = read('src/client/index.tsx')
  assert.match(indexTsx, /A11Y_TOKENS_CSS/)

  const compatCss = read('src/client/styles/compat.css.ts')
  assert.match(compatCss, /min-width:\s*var\(--zr-target-min/)
  const composerCss = read('src/client/styles/composer.css.ts')
  assert.match(composerCss, /min-width:\s*var\(--zr-target-min/)
  const wizardCss = read('src/client/wizard/wizard-css.ts')
  assert.match(wizardCss, /min-width:\s*var\(--zr-target-min/)
})

test('WCAG 2.2 (5) Roving tabindex & keyboard ARIA for custom tabs and radio groups', () => {
  const roving = read('src/client/a11y/roving.tsx')
  assert.match(roving, /export function useRovingList/)
  assert.match(roving, /export function TabList/)
  assert.match(roving, /export function RadioGroup/)
  assert.match(roving, /'ArrowLeft'/)
  assert.match(roving, /'ArrowRight'/)
  assert.match(roving, /'Home'/)
  assert.match(roving, /'End'/)

  const wizard = read('src/client/wizard/GatewayWizard.tsx')
  assert.match(wizard, /role="radiogroup"/)
  assert.match(wizard, /role="radio"/)
  assert.match(wizard, /role="tablist"/)
  assert.match(wizard, /role="tab"/)
  assert.match(wizard, /role="tabpanel"/)

  const proxyCard = read('src/client/wizard/cards/ProxyCard.tsx')
  assert.match(proxyCard, /<TabList/)
  assert.match(proxyCard, /role="tabpanel"/)

  const peerAdv = read('src/client/wizard/PeerAdvancedJoin.tsx')
  assert.match(peerAdv, /<TabList/)
  assert.match(peerAdv, /role="tabpanel"/)
})

test('WCAG 2.2 (6) Programmatic form associations and accessible control names', () => {
  const formField = read('src/client/FormField.tsx')
  assert.match(formField, /aria-invalid/)
  assert.match(formField, /aria-describedby/)
  assert.match(formField, /role="alert"/)

  const mobileHeader = read('src/client/MobileSessionHeader.tsx')
  assert.match(mobileHeader, /aria-label=/)

  const navToggle = read('src/client/MobileNavToggle.tsx')
  assert.match(navToggle, /aria-expanded=/)
  assert.match(navToggle, /aria-label=/)

  const download = read('src/client/RemoteFileDownload.tsx')
  assert.match(download, /aria-label=/)

  const attach = read('src/client/MobileAttachButton.tsx')
  assert.match(attach, /aria-label=/)
})

test('WCAG 2.2 (7) Non-color status badges and focus-visible contrast', () => {
  const badgeIcon = read('src/client/RemoteBadgeIcon.tsx')
  assert.match(badgeIcon, /export function RemoteBadgeIcon/)
  assert.match(badgeIcon, /aria-hidden="true"/)
  assert.match(badgeIcon, /<circle/)
  assert.match(badgeIcon, /<path/)

  const statusIcon = read('src/client/RemoteStatusIcon.tsx')
  assert.match(statusIcon, /RemoteBadgeIcon/)

  const headerIcon = read('src/client/RemoteHeaderIcon.tsx')
  assert.match(headerIcon, /RemoteBadgeIcon/)
})
