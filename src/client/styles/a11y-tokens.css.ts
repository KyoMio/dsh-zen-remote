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

export const A11Y_TOKENS_CSS = `
:root {
  --zr-accent: ${A11Y_LIGHT_COLORS.accent};
  --zr-accent-solid: ${A11Y_LIGHT_COLORS.accentSolid};
  --zr-ok: ${A11Y_LIGHT_COLORS.ok};
  --zr-warn: ${A11Y_LIGHT_COLORS.warn};
  --zr-danger: ${A11Y_LIGHT_COLORS.danger};
  --zr-danger-solid: ${A11Y_LIGHT_COLORS.dangerSolid};
  --zr-label-primary: ${A11Y_LIGHT_COLORS.labelPrimary};
  --zr-label-secondary: ${A11Y_LIGHT_COLORS.labelSecondary};
  --zr-label-tertiary: ${A11Y_LIGHT_COLORS.labelTertiary};
  --zr-focus-ring: ${A11Y_LIGHT_COLORS.focusRing};
  --zr-surface-knockout: ${A11Y_LIGHT_COLORS.surfaceKnockout};
  --zr-surface-bg: ${A11Y_LIGHT_COLORS.surfaceBg};
  --zr-surface-card: ${A11Y_LIGHT_COLORS.surfaceCard};
  --zr-warn-bg: ${A11Y_LIGHT_COLORS.warnBg};
}

body[data-ds-dark-theme],
html[data-ds-theme-source="dark"] {
  --zr-accent: ${A11Y_DARK_COLORS.accent};
  --zr-accent-solid: ${A11Y_DARK_COLORS.accentSolid};
  --zr-ok: ${A11Y_DARK_COLORS.ok};
  --zr-warn: ${A11Y_DARK_COLORS.warn};
  --zr-danger: ${A11Y_DARK_COLORS.danger};
  --zr-danger-solid: ${A11Y_DARK_COLORS.dangerSolid};
  --zr-label-primary: ${A11Y_DARK_COLORS.labelPrimary};
  --zr-label-secondary: ${A11Y_DARK_COLORS.labelSecondary};
  --zr-label-tertiary: ${A11Y_DARK_COLORS.labelTertiary};
  --zr-focus-ring: ${A11Y_DARK_COLORS.focusRing};
  --zr-surface-knockout: ${A11Y_DARK_COLORS.surfaceKnockout};
  --zr-surface-bg: ${A11Y_DARK_COLORS.surfaceBg};
  --zr-surface-card: ${A11Y_DARK_COLORS.surfaceCard};
  --zr-warn-bg: ${A11Y_DARK_COLORS.warnBg};
}

@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) {
    --zr-accent: ${A11Y_DARK_COLORS.accent};
    --zr-accent-solid: ${A11Y_DARK_COLORS.accentSolid};
    --zr-ok: ${A11Y_DARK_COLORS.ok};
    --zr-warn: ${A11Y_DARK_COLORS.warn};
    --zr-danger: ${A11Y_DARK_COLORS.danger};
    --zr-danger-solid: ${A11Y_DARK_COLORS.dangerSolid};
    --zr-label-primary: ${A11Y_DARK_COLORS.labelPrimary};
    --zr-label-secondary: ${A11Y_DARK_COLORS.labelSecondary};
    --zr-label-tertiary: ${A11Y_DARK_COLORS.labelTertiary};
    --zr-focus-ring: ${A11Y_DARK_COLORS.focusRing};
    --zr-surface-knockout: ${A11Y_DARK_COLORS.surfaceKnockout};
    --zr-surface-bg: ${A11Y_DARK_COLORS.surfaceBg};
    --zr-surface-card: ${A11Y_DARK_COLORS.surfaceCard};
    --zr-warn-bg: ${A11Y_DARK_COLORS.warnBg};
  }
}

html[data-ds-theme-source="light"] {
  --zr-accent: ${A11Y_LIGHT_COLORS.accent};
  --zr-accent-solid: ${A11Y_LIGHT_COLORS.accentSolid};
  --zr-ok: ${A11Y_LIGHT_COLORS.ok};
  --zr-warn: ${A11Y_LIGHT_COLORS.warn};
  --zr-danger: ${A11Y_LIGHT_COLORS.danger};
  --zr-danger-solid: ${A11Y_LIGHT_COLORS.dangerSolid};
  --zr-label-primary: ${A11Y_LIGHT_COLORS.labelPrimary};
  --zr-label-secondary: ${A11Y_LIGHT_COLORS.labelSecondary};
  --zr-label-tertiary: ${A11Y_LIGHT_COLORS.labelTertiary};
  --zr-focus-ring: ${A11Y_LIGHT_COLORS.focusRing};
  --zr-surface-knockout: ${A11Y_LIGHT_COLORS.surfaceKnockout};
  --zr-surface-bg: ${A11Y_LIGHT_COLORS.surfaceBg};
  --zr-surface-card: ${A11Y_LIGHT_COLORS.surfaceCard};
  --zr-warn-bg: ${A11Y_LIGHT_COLORS.warnBg};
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
