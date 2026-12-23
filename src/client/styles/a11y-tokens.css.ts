/**
 * Shared WCAG 2.2 AA accessibility color tokens, badge-icon layout primitives,
 * and scoped focus-visible indicators for Zen Remote client surfaces.
 *
 * Host `--dsw-alias-*` custom properties always take precedence when present;
 * `--zr-*` tokens serve exclusively as verified light/dark fallbacks.
 * Focus-visible rules are scoped strictly to Zen Remote selectors so host app
 * elements on desktop (>=1024px) remain untouched.
 */

export const A11Y_LIGHT_COLORS = Object.freeze({
  accent: '#2f55c6',
  accentSolid: '#2f55c6',
  ok: '#1e7346',
  warn: '#8a5508',
  danger: '#c23b3b',
  dangerSolid: '#c23b3b',
  labelPrimary: '#111827',
  labelSecondary: '#4d5664',
  labelTertiary: '#595f6b',
  focusRing: '#2f55c6',
  surfaceKnockout: '#ffffff',
  surfaceBg: '#f5f6f8',
  surfaceCard: '#ffffff',
  warnBg: '#fbf5e8',
})

export const A11Y_DARK_COLORS = Object.freeze({
  accent: '#8fa9f2',
  accentSolid: '#3a60d0',
  ok: '#4fb37c',
  warn: '#d9a14a',
  danger: '#e06666',
  dangerSolid: '#b83333',
  labelPrimary: '#e7eaee',
  labelSecondary: '#b3bac4',
  labelTertiary: '#9aa3b2',
  focusRing: '#8fa9f2',
  surfaceKnockout: '#181b20',
  surfaceBg: '#1f232a',
  surfaceCard: '#181b20',
  warnBg: '#2a2416',
})

export const THEME_LIGHT_SURFACE_TOKENS = Object.freeze({
  homeLogoFilter: 'brightness(0)',
  homeSwipeShadow: '0 1px 3px rgba(0, 0, 0, .06), 0 4px 12px rgba(0, 0, 0, .05)',
  homeSwipeActiveShadow: '0 1px 2px rgba(0, 0, 0, .05)',
  homeRowShadowOuter: '0 1px 3px rgba(0, 0, 0, .06), 0 4px 12px rgba(0, 0, 0, .05)',
  homeRowActiveShadowOuter: '0 1px 2px rgba(0, 0, 0, .05)',
  homeRowInsetWidth: '0px',
  homeRowInsetBorder: 'rgba(255, 255, 255, .12)',
  installNoteBorder: 'rgba(61, 92, 255, .24)',
  installNoteBg: 'rgba(61, 92, 255, .08)',
  connBannerBorder: 'rgba(61, 92, 255, .24)',
  connBannerBg: 'rgba(61, 92, 255, .08)',
  connBannerWarnBorder: 'rgba(217, 119, 6, .34)',
  connBannerWarnBg: 'rgba(217, 119, 6, .12)',
  sessionConnBannerBorder: 'rgba(61, 92, 255, .28)',
  sessionConnBannerBgFallback: '#eef2ff',
  sessionConnBannerMixBase: '#ffffff',
  sessionConnBannerMixAccent: '#3D5CFF',
  sessionConnBannerWarnBgFallback: '#fef3c7',
  sessionConnBannerWarnMixAccent: '#d97706',
  warnPillBg: 'rgba(245, 158, 11, 0.1)',
  warnPillBorder: 'rgba(245, 158, 11, 0.35)',
  wsHostBg: 'rgba(0, 0, 0, 0.06)',
  wsHostBorder: 'rgba(0, 0, 0, 0.12)',
  wsSectionBorder: 'rgba(0, 0, 0, 0.08)',
  wsHoverBg: 'rgba(0, 0, 0, 0.05)',
  pulseOnline: 'rgba(22, 163, 74, 0.45)',
  pulseUnknown: 'rgba(217, 119, 6, 0.35)',
})

export const THEME_DARK_SURFACE_TOKENS = Object.freeze({
  homeLogoFilter: 'brightness(0) invert(1)',
  homeSwipeShadow: 'none',
  homeSwipeActiveShadow: 'none',
  homeRowShadowOuter: '0 0 0 0 transparent',
  homeRowActiveShadowOuter: '0 0 0 0 transparent',
  homeRowInsetWidth: '1px',
  homeRowInsetBorder: 'rgba(255, 255, 255, .12)',
  installNoteBorder: 'rgba(110, 139, 255, .28)',
  installNoteBg: 'rgba(110, 139, 255, .12)',
  connBannerBorder: 'rgba(110, 139, 255, .28)',
  connBannerBg: 'rgba(110, 139, 255, .14)',
  connBannerWarnBorder: 'rgba(245, 158, 11, .38)',
  connBannerWarnBg: 'rgba(245, 158, 11, .16)',
  sessionConnBannerBorder: 'rgba(110, 139, 255, .32)',
  sessionConnBannerBgFallback: '#1c1f26',
  sessionConnBannerMixBase: '#151517',
  sessionConnBannerMixAccent: '#8299ff',
  sessionConnBannerWarnBgFallback: '#3b2a12',
  sessionConnBannerWarnMixAccent: '#f59e0b',
  warnPillBg: 'rgba(245, 158, 11, 0.14)',
  warnPillBorder: 'rgba(245, 158, 11, 0.4)',
  wsHostBg: 'rgba(255, 255, 255, 0.08)',
  wsHostBorder: 'rgba(255, 255, 255, 0.16)',
  wsSectionBorder: 'rgba(255, 255, 255, 0.12)',
  wsHoverBg: 'rgba(255, 255, 255, 0.08)',
  pulseOnline: 'rgba(34, 197, 94, 0.4)',
  pulseUnknown: 'rgba(251, 191, 36, 0.35)',
})

function buildThemeDeclarations(
  colors: typeof A11Y_LIGHT_COLORS | typeof A11Y_DARK_COLORS,
  surfaces: typeof THEME_LIGHT_SURFACE_TOKENS | typeof THEME_DARK_SURFACE_TOKENS,
  indent: string,
): string {
  return [
    `--zr-accent: ${colors.accent};`,
    `--zr-accent-solid: ${colors.accentSolid};`,
    `--zr-ok: ${colors.ok};`,
    `--zr-warn: ${colors.warn};`,
    `--zr-danger: ${colors.danger};`,
    `--zr-danger-solid: ${colors.dangerSolid};`,
    `--zr-label-primary: ${colors.labelPrimary};`,
    `--zr-label-secondary: ${colors.labelSecondary};`,
    `--zr-label-tertiary: ${colors.labelTertiary};`,
    `--zr-focus-ring: ${colors.focusRing};`,
    `--zr-surface-knockout: ${colors.surfaceKnockout};`,
    `--zr-surface-bg: ${colors.surfaceBg};`,
    `--zr-surface-card: ${colors.surfaceCard};`,
    `--zr-warn-bg: ${colors.warnBg};`,
    `--zr-home-logo-filter: ${surfaces.homeLogoFilter};`,
    `--zr-home-swipe-shadow: ${surfaces.homeSwipeShadow};`,
    `--zr-home-swipe-active-shadow: ${surfaces.homeSwipeActiveShadow};`,
    `--zr-home-row-shadow-outer: ${surfaces.homeRowShadowOuter};`,
    `--zr-home-row-active-shadow-outer: ${surfaces.homeRowActiveShadowOuter};`,
    `--zr-home-row-inset-width: ${surfaces.homeRowInsetWidth};`,
    `--zr-home-row-inset-border: ${surfaces.homeRowInsetBorder};`,
    `--zr-install-note-border: ${surfaces.installNoteBorder};`,
    `--zr-install-note-bg: ${surfaces.installNoteBg};`,
    `--zr-conn-banner-border: ${surfaces.connBannerBorder};`,
    `--zr-conn-banner-bg: ${surfaces.connBannerBg};`,
    `--zr-conn-banner-warn-border: ${surfaces.connBannerWarnBorder};`,
    `--zr-conn-banner-warn-bg: ${surfaces.connBannerWarnBg};`,
    `--zr-session-conn-banner-border: ${surfaces.sessionConnBannerBorder};`,
    `--zr-session-conn-banner-bg-fallback: ${surfaces.sessionConnBannerBgFallback};`,
    `--zr-session-conn-banner-mix-base: ${surfaces.sessionConnBannerMixBase};`,
    `--zr-session-conn-banner-mix-accent: ${surfaces.sessionConnBannerMixAccent};`,
    `--zr-session-conn-banner-warn-bg-fallback: ${surfaces.sessionConnBannerWarnBgFallback};`,
    `--zr-session-conn-banner-warn-mix-accent: ${surfaces.sessionConnBannerWarnMixAccent};`,
    `--zr-warn-pill-bg: ${surfaces.warnPillBg};`,
    `--zr-warn-pill-border: ${surfaces.warnPillBorder};`,
    `--zr-ws-host-bg: ${surfaces.wsHostBg};`,
    `--zr-ws-host-border: ${surfaces.wsHostBorder};`,
    `--zr-ws-section-border: ${surfaces.wsSectionBorder};`,
    `--zr-ws-hover-bg: ${surfaces.wsHoverBg};`,
    `--zr-pulse-online: ${surfaces.pulseOnline};`,
    `--zr-pulse-unknown: ${surfaces.pulseUnknown};`,
  ].map((line) => `${indent}${line}`).join('\n')
}

export const A11Y_TOKENS_CSS = `
:root {
${buildThemeDeclarations(A11Y_LIGHT_COLORS, THEME_LIGHT_SURFACE_TOKENS, '  ')}
}

body[data-ds-dark-theme],
html[data-ds-theme-source="dark"] {
${buildThemeDeclarations(A11Y_DARK_COLORS, THEME_DARK_SURFACE_TOKENS, '  ')}
}

@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) {
${buildThemeDeclarations(A11Y_DARK_COLORS, THEME_DARK_SURFACE_TOKENS, '    ')}
  }
}

html[data-ds-theme-source="light"] {
${buildThemeDeclarations(A11Y_LIGHT_COLORS, THEME_LIGHT_SURFACE_TOKENS, '  ')}
}

.zr-badge-icon {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  line-height: 0;
}

.zr-badge-icon-glyph {
  position: absolute;
  right: -3px;
  bottom: -3px;
  width: 10px;
  height: 10px;
  overflow: visible;
  pointer-events: none;
}

.zr-badge-icon-glyph[data-tone="ok"] {
  color: var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_LIGHT_COLORS.ok}));
}

.zr-badge-icon-glyph .zr-badge-knockout {
  fill: var(--dsw-alias-bg-base, var(--zr-surface-knockout, ${A11Y_LIGHT_COLORS.surfaceKnockout}));
  stroke: var(--dsw-alias-bg-base, var(--zr-surface-knockout, ${A11Y_LIGHT_COLORS.surfaceKnockout}));
}

button.zr-remote-status[data-zen-remote="remote-status"]:focus-visible,
button.zr-remote-toggle[data-zen-remote="remote-toggle"]:focus-visible,
[data-zen-remote="desktop-onboarding"] button:focus-visible,
[data-zen-remote="settings"] button:focus-visible,
[data-zen-remote="settings"] input:focus-visible,
[data-zen-remote="settings"] select:focus-visible,
[data-zen-remote="wizard"] button:focus-visible,
[data-zen-remote="wizard-modal"] button:focus-visible {
  outline: 2px solid var(--zr-focus-ring, ${A11Y_LIGHT_COLORS.focusRing});
  outline-offset: 2px;
}

@media (forced-colors: active) {
  .zr-badge-icon-glyph,
  .zr-badge-icon-glyph[data-tone="ok"] {
    forced-color-adjust: none;
    color: ButtonText;
  }
  .zr-badge-icon-glyph .zr-badge-knockout {
    fill: ButtonFace;
    stroke: ButtonFace;
  }
  button.zr-remote-status[data-zen-remote="remote-status"]:focus-visible,
  button.zr-remote-toggle[data-zen-remote="remote-toggle"]:focus-visible,
  [data-zen-remote="desktop-onboarding"] button:focus-visible,
  [data-zen-remote="settings"] button:focus-visible,
  [data-zen-remote="settings"] input:focus-visible,
  [data-zen-remote="settings"] select:focus-visible,
  [data-zen-remote="wizard"] button:focus-visible,
  [data-zen-remote="wizard-modal"] button:focus-visible {
    outline: 2px solid Highlight;
  }
}
`
