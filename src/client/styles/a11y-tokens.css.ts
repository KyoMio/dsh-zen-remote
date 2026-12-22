/**
 * Shared client accessibility tokens, focus-visible ring rules, and visually
 * hidden utilities. Injected once before the desktop gate in src/client/index.tsx
 * so desktop and mobile surfaces share one verified light/dark palette.
 *
 * Host --dsw-alias-* tokens always take precedence when present; --zr-* tokens
 * serve as WCAG 2.2 AA-verified fallbacks.
 */

export const A11Y_LIGHT_COLORS = {
  accent: '#2f55c6',
  accentSolid: '#2f55c6',
  ok: '#1e7346',
  warn: '#8a5508',
  danger: '#c23b3b',
  dangerSolid: '#c23b3b',
  labelTertiary: '#595f6b',
  focusRing: '#2f55c6',
} as const

export const A11Y_DARK_COLORS = {
  accent: '#8fa9f2',
  accentSolid: '#3a60d0',
  ok: '#4fb37c',
  warn: '#d9a14a',
  danger: '#e06666',
  dangerSolid: '#b83333',
  labelTertiary: '#9aa3b2',
  focusRing: '#8fa9f2',
} as const

export const A11Y_TOKENS_CSS = `
:root {
  --zr-accent: ${A11Y_LIGHT_COLORS.accent};
  --zr-accent-solid: ${A11Y_LIGHT_COLORS.accentSolid};
  --zr-ok: ${A11Y_LIGHT_COLORS.ok};
  --zr-warn: ${A11Y_LIGHT_COLORS.warn};
  --zr-danger: ${A11Y_LIGHT_COLORS.danger};
  --zr-danger-solid: ${A11Y_LIGHT_COLORS.dangerSolid};
  --zr-label-tertiary: ${A11Y_LIGHT_COLORS.labelTertiary};
  --zr-focus-ring: ${A11Y_LIGHT_COLORS.focusRing};
  --zr-target-min: 24px;
}

body[data-ds-dark-theme] {
  --zr-accent: ${A11Y_DARK_COLORS.accent};
  --zr-accent-solid: ${A11Y_DARK_COLORS.accentSolid};
  --zr-ok: ${A11Y_DARK_COLORS.ok};
  --zr-warn: ${A11Y_DARK_COLORS.warn};
  --zr-danger: ${A11Y_DARK_COLORS.danger};
  --zr-danger-solid: ${A11Y_DARK_COLORS.dangerSolid};
  --zr-label-tertiary: ${A11Y_DARK_COLORS.labelTertiary};
  --zr-focus-ring: ${A11Y_DARK_COLORS.focusRing};
}

.zr-badge-icon {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
}

.zr-badge-overlay {
  position: absolute;
  inset: 0;
  width: 16px;
  height: 16px;
  pointer-events: none;
}

.zr-sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

[data-zen-remote] :is(button, a, input, select, textarea, [tabindex]):focus-visible,
[data-mobile-nav] :is(button, a, input, select, textarea, [tabindex]):focus-visible {
  outline: 2px solid var(--zr-focus-ring, #2f55c6);
  outline-offset: 2px;
}

@media (forced-colors: active) {
  [data-zen-remote] :is(button, a, input, select, textarea, [tabindex]):focus-visible,
  [data-mobile-nav] :is(button, a, input, select, textarea, [tabindex]):focus-visible {
    outline: 2px solid Highlight;
    outline-offset: 2px;
  }
}
`
