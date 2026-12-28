import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  findAll,
  loadClientBundleInContext,
  makeJsxRuntime,
  renderTree,
} from './helpers/client-bundle-harness.mjs'

import {
  A11Y_DARK_COLORS,
  A11Y_LIGHT_COLORS,
  A11Y_TOKENS_CSS,
  THEME_DARK_SURFACE_TOKENS,
  THEME_LIGHT_SURFACE_TOKENS,
} from '../src/client/styles/a11y-tokens.css.ts'
import { HEADER_CSS } from '../src/client/styles/header.css.ts'
import { HOME_CSS } from '../src/client/styles/home.css.ts'
import { INFO_CSS } from '../src/client/styles/info.css.ts'
import { REMOTE_SESSION_CSS } from '../src/client/styles/remote-session.css.ts'
import { REMOTE_WORKSPACE_SIDEBAR_CSS } from '../src/client/styles/remote-workspace-sidebar.css.ts'
import { SETTINGS_CSS } from '../src/client/settings/settings-css.ts'
import { REMOTE_STATUS_CSS } from '../src/client/remote-status-css.ts'
import { REMOTE_SHARE_CSS } from '../src/client/remote-share-css.ts'
import { WIZARD_CSS } from '../src/client/wizard/wizard-css.ts'
import { NOTIFICATION_CSS } from '../src/client/notifications/notification-css.ts'
import { readNoteTheme } from '../src/client/share/rasterize.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

function parseHex(hex) {
  const clean = hex.replace('#', '').trim()
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean
  assert.equal(full.length, 6, `invalid hex color: ${hex}`)
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ]
}

function compositeOver(rgba, bgHex) {
  const [bgR, bgG, bgB] = parseHex(bgHex)
  const a = rgba[3]
  return [
    rgba[0] * a + bgR * (1 - a),
    rgba[1] * a + bgG * (1 - a),
    rgba[2] * a + bgB * (1 - a),
  ]
}

function relativeLuminance([r, g, b]) {
  const toLinear = (c) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b)
}

function contrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA)
  const l2 = relativeLuminance(rgbB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return (lighter + 0.05) / (darker + 0.05)
}

function loadClientBundleModules() {
  const jsxRuntime = makeJsxRuntime({ defaultProps: {} })
  return loadClientBundleInContext({
    sandbox: {
      window: {
        matchMedia: () => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }),
      },
      location: { search: '' },
    },
    stubs: {
      react: {
        useCallback: (fn) => fn,
        useEffect: () => {},
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useSyncExternalStore: (_sub, getSnap) => getSnap(),
      },
      'react/jsx-runtime': jsxRuntime,
      '@deepseek-ai/dsh-client-ui-primitives': {
        IconGlobeOutlineRegular: (props) => jsxRuntime.jsx('svg', { 'data-icon': 'globe', ...props }),
      },
    },
  })
}

test('WCAG 2.2 AA contrast ratios pass for all light/dark accessibility tokens and static fallbacks', () => {
  const white = parseHex('#ffffff')
  const darkSurface = parseHex('#181b20')
  const codeBg = parseHex('#f9fafb')
  const lightTintAmber = compositeOver([217, 119, 6, 0.12], '#ffffff')
  const lightLayer3 = compositeOver([0, 0, 0, 0.03], '#ffffff')
  const lightOkTint = compositeOver([30, 115, 70, 0.1], '#ffffff')

  // Light tokens
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), codeBg) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accentSolid), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.ok), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.ok), lightOkTint) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), lightTintAmber) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.danger), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.dangerSolid), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelTertiary), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelTertiary), lightLayer3) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelTertiary), codeBg) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.focusRing), white) >= 3.0)

  // Dark tokens
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accent), darkSurface) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accentSolid), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.ok), darkSurface) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), darkSurface) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.danger), darkSurface) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.dangerSolid), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.labelTertiary), darkSurface) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.focusRing), darkSurface) >= 3.0)

  // PWA touch-gestures reset button: rgba(47, 85, 198, 0.96) with #fff text on light and dark pages
  const touchGestures = readFileSync(join(root, 'pwa', 'touch-gestures.js'), 'utf8')
  const bgMatch = touchGestures.match(/background:\s*rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)/)
  assert.ok(bgMatch, 'pwa/touch-gestures.js must declare rgba background on reset button')
  const rgba = [Number(bgMatch[1]), Number(bgMatch[2]), Number(bgMatch[3]), Number(bgMatch[4])]
  assert.ok(contrastRatio(compositeOver(rgba, '#ffffff'), white) >= 4.5)
  assert.ok(contrastRatio(compositeOver(rgba, '#151517'), white) >= 4.5)
  // Guardrail: native two-finger pinch-zoom must remain intercepted
  assert.match(touchGestures, /if \(e\.touches\.length !== 2 \|\| pinchStartDist == null\) return\s+e\.preventDefault\(\)/)

  // PWA offline.html light and dark --zb-muted
  const offlineHtml = readFileSync(join(root, 'pwa', 'offline.html'), 'utf8')
  const mutedMatches = [...offlineHtml.matchAll(/--zb-muted:\s*(#[0-9a-fA-F]{3,6})/g)].map((m) => m[1])
  assert.equal(mutedMatches.length, 2, 'offline.html should define light and dark --zb-muted')
  assert.ok(contrastRatio(parseHex(mutedMatches[0]), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(mutedMatches[1]), parseHex('#151517')) >= 4.5)

  // Gateway --control-border on --surface (light and dark >= 3.0:1 non-text contrast)
  const gatewayCss = readFileSync(join(root, 'gateway-server', 'src', 'web', 'styles', 'global.css'), 'utf8')
  const controlBorders = [...gatewayCss.matchAll(/--control-border:\s*(#[0-9a-fA-F]{6})/g)].map((m) => m[1])
  assert.equal(controlBorders.length, 2)
  assert.ok(contrastRatio(parseHex(controlBorders[0]), white) >= 3.0)
  assert.ok(contrastRatio(parseHex(controlBorders[1]), darkSurface) >= 3.0)
  assert.match(gatewayCss, /\.preset-chip\s*\{[^}]*border:\s*1px solid var\(--control-border\)/)
  assert.match(gatewayCss, /\.tls-file-input::file-selector-button\s*\{[^}]*border:\s*1px solid var\(--control-border\)/)

  // Client stylesheets route fallbacks through --zr-* tokens
  const onboardingSrc = readFileSync(join(root, 'src', 'client', 'DesktopOnboardingPill.tsx'), 'utf8')
  assert.match(onboardingSrc, /var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent-solid,\s*#2f55c6\)\)/)
  assert.match(HOME_CSS, /var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger-solid,\s*#c23b3b\)\)/)
  assert.match(INFO_CSS, /var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(INFO_CSS, /var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(SETTINGS_CSS, /var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(SETTINGS_CSS, /var\(--dsw-alias-state-success-primary,\s*var\(--zr-ok,\s*#1e7346\)\)/)
  assert.match(REMOTE_STATUS_CSS, /var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)/)
  assert.match(REMOTE_STATUS_CSS, /var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(REMOTE_SHARE_CSS, /var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)/)
  assert.match(NOTIFICATION_CSS, /--dsw-alias-state-warn-primary/)
  assert.match(NOTIFICATION_CSS, /--dsw-alias-state-warn-tertiary/)
  assert.doesNotMatch(NOTIFICATION_CSS, /--dsw-alias-state-warning-primary|--dsw-alias-state-warn-bg/)
})

test('compiled client bundle: RemoteStatusIcon, RemoteHeaderIcon, and DEFAULT_SHARE_THEME render distinct badge shapes, aria-pressed, and accessible colors', () => {
  const { localRequire } = loadClientBundleModules()
  const { RemoteStatusIcon } = localRequire('./client/RemoteStatusIcon.js')
  const { RemoteHeaderIcon } = localRequire('./client/RemoteHeaderIcon.js')
  const { ShareCard, DEFAULT_SHARE_THEME } = localRequire('./client/share/share-card.js')

  // share-card DEFAULT_SHARE_THEME uses verified light tokens without duplicating hex literals
  assert.equal(DEFAULT_SHARE_THEME.textTertiary, A11Y_LIGHT_COLORS.labelTertiary)
  assert.equal(DEFAULT_SHARE_THEME.accent, A11Y_LIGHT_COLORS.accent)

  const t = (key, params) => (params && params.count !== undefined ? `${key}:${params.count}` : key)
  const virtualId = 'zr~abcd1234~sess1'
  const statusCases = [
    { state: 'online', versionMismatch: false, expectedState: 'online', expectedShape: 'dot', expectedTag: 'circle' },
    { state: 'offline', versionMismatch: false, expectedState: 'offline', expectedShape: 'slash', expectedTag: 'line' },
    { state: 'revoked', versionMismatch: false, expectedState: 'revoked', expectedShape: 'slash', expectedTag: 'line' },
    { state: 'unpaired', versionMismatch: false, expectedState: 'unpaired', expectedShape: 'slash', expectedTag: 'line' },
    { state: 'online', versionMismatch: true, expectedState: 'mismatch', expectedShape: 'warning', expectedTag: 'path' },
  ]
  for (const { state, versionMismatch, expectedState, expectedShape, expectedTag } of statusCases) {
    const serverEntry = { state, versionMismatch, serverName: 'srv1', bridgedPlugins: [] }
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => ({
        ready: true,
        view: {
          state,
          versionMismatch,
          serverName: 'srv1',
          closed: {},
          bridgedPlugins: [],
          servers: { abcd1234: serverEntry },
          hasServersMap: true,
          asOf: Date.now(),
        },
      }),
      unshare: async () => ({ ok: true }),
    }
    const tree = renderTree(RemoteStatusIcon({ sessionId: virtualId, status: store, t }))
    assert.equal(tree.type, 'button')
    assert.equal(tree.props['data-state'], expectedState)
    const badgeSvgs = findAll(tree, (n) => n.type === 'svg' && n.props['data-badge-shape'] !== undefined)
    assert.equal(badgeSvgs.length, 1, `status ${expectedState} must render one badge SVG`)
    assert.equal(badgeSvgs[0].props['data-badge-shape'], expectedShape)
    assert.equal(badgeSvgs[0].props['aria-hidden'], 'true')
    const primitives = findAll(badgeSvgs[0], (n) => n.type === expectedTag && n.props.className !== 'zr-badge-knockout')
    assert.ok(primitives.length >= 1, `status ${expectedState} badge must include <${expectedTag}>`)
  }

  const shareCases = [
    { entry: undefined, expectedState: 'off', expectedPressed: false, expectedShape: null },
    { entry: { sessionId: 'local-1', viewers: 0, busy: false, remainingMs: 7_200_000, asOf: Date.now() }, expectedState: 'on', expectedPressed: true, expectedShape: 'check' },
    { entry: { sessionId: 'local-1', viewers: 2, busy: false, remainingMs: 7_200_000, asOf: Date.now() }, expectedState: 'watched', expectedPressed: true, expectedShape: 'dot' },
  ]
  const shareButtonProps = []
  for (const { entry, expectedState, expectedPressed, expectedShape } of shareCases) {
    const shares = {
      subscribe: () => () => {},
      getSnapshot: () => ({
        ready: true,
        role: 'host',
        entries: entry ? [entry] : [],
      }),
      share: async () => ({ ok: true }),
      unshare: async () => ({ ok: true }),
    }
    const tree = renderTree(
      RemoteHeaderIcon({
        sessionId: 'local-1',
        shares,
        useSessions: (selector) => selector({ byId: { 'local-1': { origin: 'user' } } }),
        t,
      }),
    )
    assert.equal(tree.type, 'button')
    assert.equal(tree.props['data-state'], expectedState)
    assert.equal(tree.props['aria-pressed'], expectedPressed)
    assert.equal(tree.props['aria-label'], 'infoRemoteAccess', 'toggle button keeps a stable functional name')
    assert.equal(tree.props['title'], tree.props['aria-description'], 'dynamic countdown/status is exposed via aria-description and title')
    assert.ok(tree.props['aria-description'] !== 'infoRemoteAccess')
    if (expectedState === 'watched') {
      assert.ok(tree.props['title'].includes('settings.shareViewers:2'), 'watched detail names the viewer count')
    } else {
      assert.ok(!tree.props['title'].includes('settings.shareViewers'), 'non-watched detail omits viewer count')
    }
    shareButtonProps.push({ state: expectedState, label: tree.props['aria-label'], detail: tree.props['aria-description'] })
    const badgeSvgs = findAll(tree, (n) => n.type === 'svg' && n.props['data-badge-shape'] !== undefined)
    if (expectedShape === null) {
      assert.equal(badgeSvgs.length, 0, 'off state must render unbadged globe')
    } else {
      assert.equal(badgeSvgs.length, 1, `share state ${expectedState} must render one badge SVG`)
      assert.equal(badgeSvgs[0].props['data-badge-shape'], expectedShape)
      assert.equal(badgeSvgs[0].props['aria-hidden'], 'true')
      if (expectedState === 'watched') {
        assert.equal(badgeSvgs[0].props['data-tone'], 'ok')
      }
    }
  }
  const onProps = shareButtonProps.find((p) => p.state === 'on')
  const watchedProps = shareButtonProps.find((p) => p.state === 'watched')
  assert.equal(onProps.label, watchedProps.label, 'on and watched expose the same stable accessible name')
  assert.notEqual(onProps.detail, watchedProps.detail, 'watched must differ from on in title/aria-description')

  // M1: user-bubble list markers and image placeholder use bubbleText (white on dark bubble),
  // while the light page footer keeps textTertiary.
  const card = renderTree(ShareCard({
    title: 'Card',
    turns: [
      { role: 'user', seq: 1, blocks: [{ kind: 'text', text: '1. first item' }, { kind: 'image' }] },
      { role: 'assistant', seq: 2, blocks: [{ kind: 'text', text: '- assistant item' }] },
    ],
    copy: { turnsLabel: () => '1 turn', generatedBy: 'generated', image: 'image' },
  }))
  const userTurn = findAll(card, (n) => n.type === 'div' && n.props['data-share-role'] === 'user')[0]
  assert.ok(userTurn, 'share card must render the user turn')
  const userColored = findAll(userTurn, (n) => typeof n.props?.style?.color === 'string').map((n) => n.props.style.color)
  assert.ok(userColored.length >= 2, 'user bubble must color its list marker and image placeholder')
  assert.ok(userColored.includes('#ffffff'), 'user list/image placeholder must use bubbleText')
  assert.ok(!userColored.includes(A11Y_LIGHT_COLORS.labelTertiary), 'user bubble must not use light-page textTertiary')
  const footer = findAll(card, (n) => n.type === 'div' && n.props['data-share-footer'] !== undefined)[0]
  const footerColored = findAll(footer, (n) => typeof n.props?.style?.color === 'string').map((n) => n.props.style.color)
  assert.ok(footerColored.includes(A11Y_LIGHT_COLORS.labelTertiary), 'light page footer keeps textTertiary')
  const assistantTurn = findAll(card, (n) => n.type === 'div' && n.props['data-share-role'] === 'assistant')[0]
  const assistantColored = findAll(assistantTurn, (n) => typeof n.props?.style?.color === 'string').map((n) => n.props.style.color)
  assert.ok(assistantColored.includes(A11Y_LIGHT_COLORS.labelTertiary), 'assistant list markers keep textTertiary')
})

test('M2/M3: three-state dark-theme tokens and paired dark surface fallbacks meet contrast requirements', () => {
  const white = parseHex('#ffffff')
  const lightBg = parseHex(A11Y_LIGHT_COLORS.surfaceBg)
  const lightCard = parseHex(A11Y_LIGHT_COLORS.surfaceCard)
  const lightWarnBg = parseHex(A11Y_LIGHT_COLORS.warnBg)
  const darkBg = parseHex(A11Y_DARK_COLORS.surfaceBg)
  const darkCard = parseHex(A11Y_DARK_COLORS.surfaceCard)
  const darkWarnBg = parseHex(A11Y_DARK_COLORS.warnBg)

  // M2: dark detection covers body marker, html source=dark, system prefers-color-scheme,
  // and explicit html source=light restores light tokens last.
  assert.match(A11Y_TOKENS_CSS, /body\[data-ds-dark-theme\],\s*\nhtml\[data-ds-theme-source="dark"\]\s*\{[\s\S]*--zr-label-primary:\s*#e7eaee/)
  assert.match(A11Y_TOKENS_CSS, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root:not\(\[data-ds-theme-source="light"\]\)\s*\{[\s\S]*--zr-label-primary:\s*#e7eaee/)
  const lightRuleIndex = A11Y_TOKENS_CSS.indexOf('html[data-ds-theme-source="light"] {')
  const darkRuleIndex = A11Y_TOKENS_CSS.indexOf('html[data-ds-theme-source="dark"]')
  const mediaIndex = A11Y_TOKENS_CSS.indexOf('@media (prefers-color-scheme: dark)')
  assert.ok(lightRuleIndex > mediaIndex && lightRuleIndex > darkRuleIndex, 'explicit light token rule must come last')
  assert.match(A11Y_TOKENS_CSS.slice(lightRuleIndex), /--zr-label-primary:\s*#111827/)

  // Centralized surface/status tokens stay in sync across all four theme blocks.
  const rootBlock = /:root\s*\{([^}]*)\}/.exec(A11Y_TOKENS_CSS)?.[1] ?? ''
  const darkBlock = /body\[data-ds-dark-theme\],\s*\nhtml\[data-ds-theme-source="dark"\]\s*\{([^}]*)\}/.exec(A11Y_TOKENS_CSS)?.[1] ?? ''
  const systemDarkBlock = /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-ds-theme-source="light"\]\)\s*\{([^}]*)\}\s*\}/.exec(A11Y_TOKENS_CSS)?.[1] ?? ''
  const explicitLightBlock = /html\[data-ds-theme-source="light"\]\s*\{([^}]*)\}/.exec(A11Y_TOKENS_CSS)?.[1] ?? ''
  const surfaceTokenKeys = [
    ['--zr-home-logo-filter', 'homeLogoFilter'],
    ['--zr-home-swipe-shadow', 'homeSwipeShadow'],
    ['--zr-home-swipe-active-shadow', 'homeSwipeActiveShadow'],
    ['--zr-home-row-shadow-outer', 'homeRowShadowOuter'],
    ['--zr-home-row-active-shadow-outer', 'homeRowActiveShadowOuter'],
    ['--zr-home-row-inset-width', 'homeRowInsetWidth'],
    ['--zr-home-row-inset-border', 'homeRowInsetBorder'],
    ['--zr-install-note-border', 'installNoteBorder'],
    ['--zr-install-note-bg', 'installNoteBg'],
    ['--zr-conn-banner-border', 'connBannerBorder'],
    ['--zr-conn-banner-bg', 'connBannerBg'],
    ['--zr-conn-banner-warn-border', 'connBannerWarnBorder'],
    ['--zr-conn-banner-warn-bg', 'connBannerWarnBg'],
    ['--zr-session-conn-banner-border', 'sessionConnBannerBorder'],
    ['--zr-session-conn-banner-bg-fallback', 'sessionConnBannerBgFallback'],
    ['--zr-session-conn-banner-mix-base', 'sessionConnBannerMixBase'],
    ['--zr-session-conn-banner-mix-accent', 'sessionConnBannerMixAccent'],
    ['--zr-session-conn-banner-warn-bg-fallback', 'sessionConnBannerWarnBgFallback'],
    ['--zr-session-conn-banner-warn-mix-accent', 'sessionConnBannerWarnMixAccent'],
    ['--zr-warn-pill-bg', 'warnPillBg'],
    ['--zr-warn-pill-border', 'warnPillBorder'],
    ['--zr-ws-host-bg', 'wsHostBg'],
    ['--zr-ws-host-border', 'wsHostBorder'],
    ['--zr-ws-section-border', 'wsSectionBorder'],
    ['--zr-ws-hover-bg', 'wsHoverBg'],
    ['--zr-pulse-online', 'pulseOnline'],
    ['--zr-pulse-unknown', 'pulseUnknown'],
  ]
  for (const [cssVar, key] of surfaceTokenKeys) {
    assert.ok(rootBlock.includes(`${cssVar}: ${THEME_LIGHT_SURFACE_TOKENS[key]};`), `:root missing ${cssVar}`)
    assert.ok(explicitLightBlock.includes(`${cssVar}: ${THEME_LIGHT_SURFACE_TOKENS[key]};`), `explicit light missing ${cssVar}`)
    assert.ok(darkBlock.includes(`${cssVar}: ${THEME_DARK_SURFACE_TOKENS[key]};`), `pinned dark missing ${cssVar}`)
    assert.ok(systemDarkBlock.includes(`${cssVar}: ${THEME_DARK_SURFACE_TOKENS[key]};`), `system dark missing ${cssVar}`)
  }

  // M3: paired foreground/background tokens pass AA in both themes.
  for (const [fg, bg, label] of [
    [A11Y_LIGHT_COLORS.labelPrimary, A11Y_LIGHT_COLORS.surfaceCard, 'light primary/card'],
    [A11Y_LIGHT_COLORS.labelSecondary, A11Y_LIGHT_COLORS.surfaceBg, 'light secondary/bg'],
    [A11Y_LIGHT_COLORS.labelTertiary, A11Y_LIGHT_COLORS.surfaceBg, 'light tertiary/bg'],
    [A11Y_LIGHT_COLORS.labelTertiary, A11Y_LIGHT_COLORS.surfaceCard, 'light tertiary/card'],
    [A11Y_LIGHT_COLORS.warn, A11Y_LIGHT_COLORS.warnBg, 'light warn/warn-bg'],
    [A11Y_DARK_COLORS.labelPrimary, A11Y_DARK_COLORS.surfaceCard, 'dark primary/card'],
    [A11Y_DARK_COLORS.labelSecondary, A11Y_DARK_COLORS.surfaceBg, 'dark secondary/bg'],
    [A11Y_DARK_COLORS.labelTertiary, A11Y_DARK_COLORS.surfaceBg, 'dark tertiary/bg'],
    [A11Y_DARK_COLORS.labelTertiary, A11Y_DARK_COLORS.surfaceCard, 'dark tertiary/card'],
    [A11Y_DARK_COLORS.warn, A11Y_DARK_COLORS.warnBg, 'dark warn/warn-bg'],
  ]) {
    assert.ok(contrastRatio(parseHex(fg), parseHex(bg)) >= 4.5, `${label} must be >= 4.5:1`)
  }
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.focusRing), parseHex(A11Y_DARK_COLORS.surfaceBg)) >= 3.0)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.focusRing), lightCard) >= 3.0)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelTertiary), white) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelSecondary), lightBg) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.labelSecondary), darkBg) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), lightWarnBg) >= 4.5)
  assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), darkWarnBg) >= 4.5)

  // M3 wiring: info sheet and onboarding fallbacks route through paired tokens.
  for (const token of ['--zr-surface-card', '--zr-surface-bg', '--zr-warn-bg', '--zr-label-primary', '--zr-label-secondary']) {
    assert.ok(INFO_CSS.includes(`var(${token}`), `INFO_CSS must route fallback through ${token}`)
    assert.ok(gatewayOnboardingCss().includes(`var(${token}`), `onboarding CSS must route fallback through ${token}`)
  }
  const noticeRule = INFO_CSS.slice(INFO_CSS.indexOf('[data-mobile-nav="info-notice"]'))
  assert.match(noticeRule, /\[data-mobile-nav="info-notice"\]\s*\{[^}]*var\(--zr-surface-bg,/)
  assert.match(noticeRule, /\[data-mobile-nav="info-notice"\]\s*\{[^}]*var\(--zr-label-secondary,/)
  assert.doesNotMatch(INFO_CSS, /\[data-mobile-nav="info-notice"\]\s*\{[^}]*rgba\(0, 0, 0/)
  assert.doesNotMatch(INFO_CSS, /background:\s*var\(--dsw-alias-bg-layer-2,\s*#ffffff\)/)
  assert.doesNotMatch(INFO_CSS, /background:\s*var\(--dsw-alias-state-warn-bg,\s*rgba\(/)
})

function gatewayOnboardingCss() {
  return readFileSync(join(root, 'src', 'client', 'DesktopOnboardingPill.tsx'), 'utf8')
}

test('share rasterizer truncation-note fallback uses A11Y_LIGHT_COLORS.labelTertiary when no footer caption exists', () => {
  const rasterizeSrc = readFileSync(join(root, 'src', 'client', 'share', 'rasterize.ts'), 'utf8')
  assert.doesNotMatch(rasterizeSrc, /#81858c/i)
  assert.match(rasterizeSrc, /import \{ A11Y_LIGHT_COLORS \} from '\.\.\/styles\/a11y-tokens\.css\.ts'/)
  assert.match(rasterizeSrc, /let tertiary: string = A11Y_LIGHT_COLORS\.labelTertiary/)

  const previousGetComputedStyle = globalThis.getComputedStyle
  globalThis.getComputedStyle = () => ({ fontFamily: 'Inter' })
  try {
    const theme = readNoteTheme({ querySelector: () => null })
    assert.equal(theme.tertiary, A11Y_LIGHT_COLORS.labelTertiary)
    assert.equal(theme.border, 'rgba(0, 0, 0, 0.1)')
    assert.equal(theme.fontFamily, 'Inter')
    assert.ok(contrastRatio(parseHex(theme.tertiary), parseHex('#ffffff')) >= 4.5)
  } finally {
    if (previousGetComputedStyle === undefined) delete globalThis.getComputedStyle
    else globalThis.getComputedStyle = previousGetComputedStyle
  }
})

test('focus-visible rules are strictly scoped to Zen Remote selectors and forced-colors + modal tabIndex invariants hold', () => {
  // A11Y_TOKENS_CSS must NEVER define a global :focus-visible selector that overrides host desktop focus rings
  const focusSelectors = [...A11Y_TOKENS_CSS.matchAll(/([^{}@]+:focus-visible[^{}]*)\{/g)]
    .flatMap((m) => m[1].split(','))
    .map((s) => s.trim())
    .filter(Boolean)
  assert.ok(focusSelectors.length > 0, 'A11Y_TOKENS_CSS must include scoped :focus-visible rules')
  for (const sel of focusSelectors) {
    assert.ok(
      sel.includes('.zr-') || sel.includes('[data-zen-remote'),
      `A11Y_TOKENS_CSS focus-visible selector must be scoped to Zen Remote elements, got: ${sel}`,
    )
  }
  assert.match(A11Y_TOKENS_CSS, /@media\s*\(forced-colors:\s*active\)[\s\S]*outline:\s*2px solid Highlight/)

  // wizard-css.ts must not suppress focus with bare outline: none on .zr-wizard-input:focus
  const wizardFocusBlock = WIZARD_CSS.match(/\[data-zen-remote="wizard"\]\s*\.zr-wizard-input:focus\s*\{([^}]*)\}/)
  assert.ok(wizardFocusBlock)
  assert.doesNotMatch(wizardFocusBlock[1], /outline:\s*none/)
  const wizardFocusVisibleBlock = WIZARD_CSS.match(/\[data-zen-remote="wizard"\]\s*\.zr-wizard-input:focus-visible\s*\{([^}]*)\}/)
  assert.ok(wizardFocusVisibleBlock)
  assert.match(wizardFocusVisibleBlock[1], /outline:\s*2px solid var\(--zr-focus-ring,\s*#2f55c6\)/)
  assert.match(wizardFocusVisibleBlock[1], /outline-offset:\s*2px/)
  assert.doesNotMatch(wizardFocusVisibleBlock[1], /box-shadow/)
  assert.match(WIZARD_CSS, /@media\s*\(forced-colors:\s*active\)[\s\S]*\.zr-wizard-input:focus-visible[\s\S]*outline:\s*2px solid Highlight/)

  // gateway global.css .modal must not have outline: none and must provide :focus-visible + forced-colors
  const gatewayCss = readFileSync(join(root, 'gateway-server', 'src', 'web', 'styles', 'global.css'), 'utf8')
  const modalBlock = gatewayCss.match(/\.modal\s*\{([^}]*)\}/)
  assert.ok(modalBlock)
  assert.doesNotMatch(modalBlock[1], /outline:\s*none/)
  assert.match(gatewayCss, /\.modal:focus-visible,\s*\n\.modal-title:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--accent\);[^}]*outline-offset:\s*-3px/)
  assert.match(gatewayCss, /@media\s*\(forced-colors:\s*active\)\s*\{[\s\S]*\.brand-home:focus-visible,\s*\n\s*\.menu-item:focus-visible,\s*\n\s*\.modal:focus-visible,\s*\n\s*\.modal-title:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;[^}]*outline-offset:\s*-2px/)

  // gateway Modal.tsx focuses the in-dialog title, never puts tabIndex on <dialog>
  const modalTsx = readFileSync(join(root, 'gateway-server', 'src', 'web', 'components', 'Modal.tsx'), 'utf8')
  const dialogOpenTag = modalTsx.match(/<dialog\b[\s\S]*?>/)
  assert.ok(dialogOpenTag)
  assert.doesNotMatch(dialogOpenTag[0], /tabIndex=/)
  assert.match(modalTsx, /<h2[\s\S]*tabIndex=\{-1\}/)
  assert.match(modalTsx, /if \(!dialog\.contains\(document\.activeElement\)\)\s*\{\s*titleRef\.current\?\.focus\(\)/)
})

test('M7: forced-colors keeps badge glyph shapes distinguishable with system colors', () => {
  const forcedBlock = A11Y_TOKENS_CSS.slice(A11Y_TOKENS_CSS.indexOf('@media (forced-colors: active)'))
  assert.match(forcedBlock, /\.zr-badge-icon-glyph,\s*\n\s*\.zr-badge-icon-glyph\[data-tone="ok"\]\s*\{[^}]*forced-color-adjust:\s*none;[^}]*color:\s*ButtonText/)
  assert.match(forcedBlock, /\.zr-badge-icon-glyph \.zr-badge-knockout\s*\{[^}]*fill:\s*ButtonFace;[^}]*stroke:\s*ButtonFace/)
})

test('six client stylesheets use the tested fallback palette and focus indicators', () => {
  const mixHexOverSurface = (fgHex, alpha, surfaceHex) => {
    const [r, g, b] = parseHex(fgHex)
    return compositeOver([r, g, b, alpha], surfaceHex)
  }

  // 1. remote-session.css.ts: .zr-download-action default, focus-visible, error, ready, hover
  const downloadSection = REMOTE_SESSION_CSS.slice(REMOTE_SESSION_CSS.indexOf('.zr-download-action'))
  assert.match(downloadSection, /color:\s*var\(--dsw-alias-label-secondary,\s*var\(--zr-label-secondary,\s*#4d5664\)\)/)
  assert.match(downloadSection, /outline:\s*2px solid var\(--dsw-focus-ring-color,\s*var\(--dsw-alias-state-business-primary,\s*var\(--zr-focus-ring,\s*#2f55c6\)\)\)/)
  assert.match(downloadSection, /color:\s*color-mix\(in srgb, var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\) 68%, var\(--dsw-alias-label-primary,/)
  const errorTint = downloadSection.match(/background:\s*color-mix\(in srgb,\s*var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\)\s*(\d+)%,\s*transparent\)/)
  assert.ok(errorTint, 'download error background must use the error color token')
  const errorAlpha = Number(errorTint[1]) / 100
  assert.match(downloadSection, /color:\s*var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)/)
  assert.match(downloadSection, /background:\s*color-mix\(in srgb,\s*var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)\s*10%,\s*transparent\)/)
  assert.match(downloadSection, /background:\s*color-mix\(in srgb,\s*var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)\s*16%,\s*transparent\)/)
  assert.match(downloadSection, /color:\s*var\(--dsw-alias-label-primary,\s*var\(--zr-label-primary,\s*#111827\)\)/)
  assert.doesNotMatch(downloadSection, /#6b7280|#dc2626|#4f6ef7/i)

  // 2. wizard-css.ts: deviceBadge (warn/invalid), goalBadge[data-tone="primary"], and versionPill
  assert.match(WIZARD_CSS, /\.zr-wizard-deviceBadge\[data-tone="warn"\]\s*\{[^}]*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(WIZARD_CSS, /\.zr-wizard-deviceBadge\[data-tone="invalid"\]\s*\{[^}]*var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\)/)
  const versionPillMatch = WIZARD_CSS.match(/\[data-zen-remote="wizard"\] \.zr-wizard-versionPill\s*\{([^}]*)\}/)
  assert.ok(versionPillMatch, '.zr-wizard-versionPill rule must exist')
  assert.match(versionPillMatch[1], /color:\s*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\);/)
  assert.match(versionPillMatch[1], /background:\s*var\(--zr-warn-pill-bg,\s*rgba\(245, 158, 11, 0\.1\)\);/)
  assert.match(versionPillMatch[1], /border:\s*1px solid var\(--zr-warn-pill-border,\s*rgba\(245, 158, 11, 0\.35\)\);/)
  assert.doesNotMatch(WIZARD_CSS, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, 'WIZARD_CSS must consume shared --zr-* tokens instead of scattered dark selectors')
  const goalBadgeMatch = WIZARD_CSS.match(/\.zr-wizard-goalBadge\[data-tone="primary"\]\s*\{([^}]*)\}/)
  assert.ok(goalBadgeMatch, 'goalBadge[data-tone="primary"] rule must exist')
  assert.match(goalBadgeMatch[1], /background:\s*color-mix\(in srgb,\s*var\(--dsw-alias-state-business-primary,\s*var\(--zr-accent,\s*#2f55c6\)\)\s*14%,\s*transparent\)/)
  const goalMix = goalBadgeMatch[1].match(/color:\s*color-mix\(in srgb, var\(--dsw-alias-state-business-primary, var\(--zr-accent, #2f55c6\)\) (\d+)%, var\(--dsw-alias-label-primary,/)
  assert.ok(goalMix)
  for (const [accent, label, card] of [
    ['#4176e6', '#0f1115', '#ffffff'],
    ['#7aaaff', '#f9fafb', '#353638'],
  ]) {
    const fg = mixHexOverSurface(accent, Number(goalMix[1]) / 100, label)
    assert.ok(contrastRatio(fg, mixHexOverSurface(accent, 0.14, card)) >= 4.5, `goal badge on ${card}`)
  }
  assert.doesNotMatch(goalBadgeMatch[1], /#4f6ef7|rgba\(79,\s*110,\s*247/i)

  // 3. settings-css.ts: error/warn/ok fallbacks use --zr-* and no body[data-ds-dark-theme]-only overrides remain
  assert.match(SETTINGS_CSS, /\.zr-settings-hint\[data-invalid="true"\]\s*\{[^}]*color:\s*var\(--zr-settings-error-text\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-status-line\[data-down="true"\]\s*\{[^}]*color:\s*var\(--zr-settings-error-text\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-badge\[data-invalid="true"\]\s*\{[^}]*color:\s*var\(--zr-settings-error-text\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-limit-alert\[data-invalid="true"\]\s*\{[^}]*color:\s*var\(--zr-settings-error-text\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-version-pill\s*\{[^}]*color:\s*var\(--zr-settings-warning-text\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-push-badge\[data-live="true"\]\s*\{[^}]*var\(--dsw-alias-state-success-primary,\s*var\(--zr-ok,\s*#1e7346\)\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-push-badge\[data-warn="true"\]\s*\{[^}]*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-push-status\[data-tone="positive"\]\s*\{[^}]*var\(--dsw-alias-state-success-primary,\s*var\(--zr-ok,\s*#1e7346\)\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-push-status\[data-tone="warn"\]\s*\{[^}]*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(SETTINGS_CSS, /\.zr-settings-push-status\[data-tone="warn"\] \.zr-settings-push-status-title\s*\{[^}]*color:\s*var\(--zr-settings-warning-text\)/)
  assert.doesNotMatch(SETTINGS_CSS, /#d5304f|#b45309|#16a34a|#4ade80|#fbbf24/i)
  assert.doesNotMatch(SETTINGS_CSS, /body\[data-ds-dark-theme\]\s+\[data-zen-remote="settings"\]/)

  // 4. home.css.ts & header.css.ts: no low-contrast rgba(0, 0, 0, .5/.4) label fallbacks
  for (const attr of ['home-row-status', 'home-empty', 'home-sheet-title', 'pwa-install-close']) {
    assert.match(
      HOME_CSS,
      new RegExp(`\\[data-mobile-nav="${attr}"\\]\\s*\\{[^}]*var\\(--dsw-alias-label-secondary,\\s*var\\(--zr-label-secondary,\\s*#4d5664\\)\\)`),
      `HOME_CSS ${attr} must route through --zr-label-secondary`,
    )
  }
  assert.match(HOME_CSS, /\[data-mobile-nav="home-row-time"\]\s*\{[^}]*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.doesNotMatch(HOME_CSS, /rgba\(0,\s*0,\s*0,\s*\.?[45]\)/)
  assert.doesNotMatch(HOME_CSS, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, 'HOME_CSS must consume shared --zr-* tokens instead of scattered dark selectors')

  for (const attr of ['header-activity', 'header-viewrow']) {
    assert.match(
      HEADER_CSS,
      new RegExp(`\\[data-mobile-nav="${attr}"\\]\\s*\\{[^}]*var\\(--dsw-alias-label-secondary,\\s*var\\(--zr-label-secondary,\\s*#4d5664\\)\\)`),
      `HEADER_CSS ${attr} must route through --zr-label-secondary`,
    )
  }
  assert.doesNotMatch(HEADER_CSS, /rgba\(0,\s*0,\s*0,\s*\.?[45]\)/)

  // 5. remote-workspace-sidebar.css.ts: dot tokens + focus-visible + forced-colors
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-online-dot:\s*var\(--dsw-alias-state-success-primary,\s*var\(--zr-ok,\s*#1e7346\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-offline-dot:\s*var\(--dsw-alias-label-tertiary,\s*var\(--zr-label-tertiary,\s*#595f6b\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-unknown-dot:\s*var\(--dsw-alias-state-warn-primary,\s*var\(--zr-warn,\s*#8a5508\)\)/)
  assert.match(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-error-dot:\s*var\(--dsw-alias-state-error-primary,\s*var\(--zr-danger,\s*#c23b3b\)\)/)
  assert.match(
    REMOTE_WORKSPACE_SIDEBAR_CSS,
    /\[data-zr-ws-header-toggle="1"\]:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--zr-focus-ring,\s*#2f55c6\);[^}]*outline-offset:\s*2px;/,
  )
  assert.match(
    REMOTE_WORKSPACE_SIDEBAR_CSS,
    /@media\s*\(forced-colors:\s*active\)\s*\{[^}]*\[data-zr-ws-header-toggle="1"\]:focus-visible\s*\{[^}]*outline:\s*2px solid Highlight;/,
  )
  assert.doesNotMatch(REMOTE_WORKSPACE_SIDEBAR_CSS, /rgba\(0,\s*0,\s*0,\s*0\.28\)|rgba\(255,\s*255,\s*255,\s*0\.32\)/)
  assert.doesNotMatch(REMOTE_WORKSPACE_SIDEBAR_CSS, /--zr-ws-offline-dot:[^;]*#9ca3af/i)
  assert.doesNotMatch(REMOTE_WORKSPACE_SIDEBAR_CSS, /body\[data-ds-dark-theme\]|html\[data-ds-theme-source=/, 'REMOTE_WORKSPACE_SIDEBAR_CSS must consume shared --zr-* tokens instead of scattered dark selectors')

  // 6. Contrast verification across light (#ffffff, #f5f5f5, #f5f6f8) and dark (#181b20, #1f232a) surfaces
  const lightSurfaces = ['#ffffff', '#f5f5f5', '#f5f6f8']
  const darkSurfaces = ['#181b20', '#1f232a']

  for (const surface of lightSurfaces) {
    const bg = parseHex(surface)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelSecondary), bg) >= 4.5, `light labelSecondary on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.labelTertiary), bg) >= 4.5, `light labelTertiary on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.danger), bg) >= 4.5, `light danger on ${surface}`)
    assert.ok(
      contrastRatio(parseHex(A11Y_LIGHT_COLORS.danger), mixHexOverSurface(A11Y_LIGHT_COLORS.danger, errorAlpha, surface)) >= 4.5,
      `light download error on tinted ${surface}`,
    )
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), bg) >= 4.5, `light warn on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.ok), bg) >= 4.5, `light ok on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), bg) >= 4.5, `light accent on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), mixHexOverSurface(A11Y_LIGHT_COLORS.accent, 0.1, surface)) >= 4.5, `light accent 10% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), mixHexOverSurface(A11Y_LIGHT_COLORS.accent, 0.14, surface)) >= 4.5, `light accent 14% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.accent), mixHexOverSurface(A11Y_LIGHT_COLORS.accent, 0.16, surface)) >= 4.5, `light accent 16% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), mixHexOverSurface(A11Y_LIGHT_COLORS.warn, 0.12, surface)) >= 4.5, `light warn 12% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.warn), compositeOver([245, 158, 11, 0.1], surface)) >= 4.5, `light version-pill warn on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_LIGHT_COLORS.ok), mixHexOverSurface(A11Y_LIGHT_COLORS.ok, 0.1, surface)) >= 4.5, `light ok 10% mix on ${surface}`)

    // Offline dot composited at opacity: 0.72 must meet SC 1.4.11 (>= 3.0:1)
    assert.ok(
      contrastRatio(mixHexOverSurface(A11Y_LIGHT_COLORS.labelTertiary, 0.72, surface), bg) >= 3.0,
      `light offline dot at 0.72 opacity on ${surface} must be >= 3.0:1`,
    )
  }
  for (const surface of [A11Y_LIGHT_COLORS.surfaceCard, A11Y_LIGHT_COLORS.surfaceBg]) {
    assert.ok(
      contrastRatio(parseHex(A11Y_LIGHT_COLORS.focusRing), parseHex(surface)) >= 6.0,
      `light focusRing on ${surface} must be >= 6.0:1`,
    )
  }

  for (const surface of darkSurfaces) {
    const bg = parseHex(surface)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.labelSecondary), bg) >= 4.5, `dark labelSecondary on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.labelTertiary), bg) >= 4.5, `dark labelTertiary on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.danger), bg) >= 4.5, `dark danger on ${surface}`)
    assert.ok(
      contrastRatio(parseHex(A11Y_DARK_COLORS.danger), mixHexOverSurface(A11Y_DARK_COLORS.danger, errorAlpha, surface)) >= 4.5,
      `dark download error on tinted ${surface}`,
    )
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), bg) >= 4.5, `dark warn on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.ok), bg) >= 4.5, `dark ok on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accent), bg) >= 4.5, `dark accent on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accent), mixHexOverSurface(A11Y_DARK_COLORS.accent, 0.1, surface)) >= 4.5, `dark accent 10% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accent), mixHexOverSurface(A11Y_DARK_COLORS.accent, 0.14, surface)) >= 4.5, `dark accent 14% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.accent), mixHexOverSurface(A11Y_DARK_COLORS.accent, 0.16, surface)) >= 4.5, `dark accent 16% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), mixHexOverSurface(A11Y_DARK_COLORS.warn, 0.12, surface)) >= 4.5, `dark warn 12% mix on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), compositeOver([245, 158, 11, 0.1], surface)) >= 4.5, `dark version-pill warn on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.warn), compositeOver([245, 158, 11, 0.14], surface)) >= 4.5, `dark version-pill warn 0.14 on ${surface}`)
    assert.ok(contrastRatio(parseHex(A11Y_DARK_COLORS.ok), mixHexOverSurface(A11Y_DARK_COLORS.ok, 0.1, surface)) >= 4.5, `dark ok 10% mix on ${surface}`)

    // Offline dot composited at opacity: 0.72 must meet SC 1.4.11 (>= 3.0:1)
    assert.ok(
      contrastRatio(mixHexOverSurface(A11Y_DARK_COLORS.labelTertiary, 0.72, surface), bg) >= 3.0,
      `dark offline dot at 0.72 opacity on ${surface} must be >= 3.0:1`,
    )
    // Sidebar focus-visible ring must exceed 6.0:1 in dark mode
    assert.ok(
      contrastRatio(parseHex(A11Y_DARK_COLORS.focusRing), bg) >= 6.0,
      `dark focusRing on ${surface} must be >= 6.0:1`,
    )
  }
})

test('settings status text remains legible on the light and dark DSH push cards', () => {
  const weight = (name) => {
    const declaration = SETTINGS_CSS.split(`--zr-settings-${name}-text:`)[1].split(';')[0]
    assert.ok(declaration.includes(`color-mix(in srgb, var(--dsw-alias-state-${name}-primary,`))
    assert.ok(declaration.includes('var(--dsw-alias-label-primary,'))
    return Number(declaration.match(/(\d+)%/)[1]) / 100
  }
  const tint = SETTINGS_CSS.split('.zr-settings-push-badge[data-live="true"]')[1].split('}')[0]
  const alpha = Number(tint.match(/background:[^;]*?([0-9]+)%,/)[1]) / 100
  assert.match(SETTINGS_CSS, /\.zr-settings-badge\[data-live="true"\]\s*\{[^}]*color:\s*var\(--zr-settings-success-text\)/)
  for (const [card, label, error] of [
    ['#f5f6f7', '#0f1115', '#ec1313'],
    ['#353638', '#f9fafb', '#f25a5a'],
  ]) {
    const success = parseHex('#22c55e')
    const badge = compositeOver([...success, alpha], card)
    const foreground = compositeOver([...success, weight('success')], label)
    const hint = compositeOver([...parseHex(error), weight('error')], label)
    assert.ok(contrastRatio(foreground, badge) >= 4.5, `configured badge on ${card}`)
    assert.ok(contrastRatio(hint, parseHex(card)) >= 4.5, `invalid hint on ${card}`)
  }
})
