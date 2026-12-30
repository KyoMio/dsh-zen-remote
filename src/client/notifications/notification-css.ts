import { A11Y_DARK_COLORS, A11Y_LIGHT_COLORS } from '../styles/a11y-tokens.css.ts'

function buildLightNotificationTokens(indent: string): string {
  return [
    `--zr-n-neutral-bg: var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));`,
    `--zr-n-neutral-border: var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));`,
    `--zr-n-neutral-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-neutral-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-neutral-accent: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-neutral-icon: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-info-bg: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_LIGHT_COLORS.accent})) 9%, var(--dsw-alias-bg-base, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard})));`,
    `--zr-n-info-border: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_LIGHT_COLORS.accent})) 30%, var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12)));`,
    `--zr-n-info-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-info-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-info-accent: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_LIGHT_COLORS.accent})) 65%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-info-icon: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_LIGHT_COLORS.accent})) 85%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-caution-bg: var(--dsw-alias-state-warn-tertiary, var(--zr-warn-bg, ${A11Y_LIGHT_COLORS.warnBg}));`,
    `--zr-n-caution-border: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_LIGHT_COLORS.warn})) 36%, var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12)));`,
    `--zr-n-caution-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-caution-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-caution-accent: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_LIGHT_COLORS.warn})) 45%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-caution-icon: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_LIGHT_COLORS.warn})) 65%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-danger-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_LIGHT_COLORS.danger})) 8%, var(--dsw-alias-bg-base, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard})));`,
    `--zr-n-danger-border: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_LIGHT_COLORS.danger})) 34%, var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12)));`,
    `--zr-n-danger-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-danger-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-danger-accent: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_LIGHT_COLORS.danger})) 68%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-danger-icon: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_LIGHT_COLORS.danger})) 86%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-positive-bg: var(--dsw-alias-state-success-tertiary, color-mix(in srgb, var(--zr-ok, ${A11Y_LIGHT_COLORS.ok}) 10%, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard})));`,
    `--zr-n-positive-border: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_LIGHT_COLORS.ok})) 34%, var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12)));`,
    `--zr-n-positive-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-positive-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));`,
    `--zr-n-positive-accent: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_LIGHT_COLORS.ok})) 46%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-positive-icon: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_LIGHT_COLORS.ok})) 60%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary})));`,
    `--zr-n-card-shadow: 0 8px 28px rgba(15, 17, 21, 0.12), 0 2px 8px rgba(15, 17, 21, 0.06);`,
    `--zr-n-card-shadow-sm: 0 2px 10px rgba(15, 17, 21, 0.08), 0 1px 3px rgba(15, 17, 21, 0.05);`,
    `--zr-n-btn-primary-bg: #3D5CFF;`,
    `--zr-n-btn-primary-fg: #ffffff;`,
    `--zr-n-btn-secondary-bg: rgba(15, 17, 21, 0.08);`,
    `--zr-n-btn-secondary-hover: rgba(15, 17, 21, 0.13);`,
    `--zr-n-btn-secondary-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));`,
    `--zr-n-btn-subtle-fg: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, ${A11Y_LIGHT_COLORS.labelTertiary}));`,
    `--zr-n-btn-subtle-hover: rgba(15, 17, 21, 0.06);`,
    `--zr-n-toast-bg: #18191c;`,
    `--zr-n-toast-fg: #f9fafb;`,
    `--zr-n-toast-border: rgba(255, 255, 255, 0.12);`,
    `--zr-n-toast-shadow: var(--dsw-shadow-lv3, 0 12px 32px rgba(0, 0, 0, 0.24));`,
  ].map((line) => `${indent}${line}`).join('\n')
}

function buildDarkNotificationTokens(indent: string): string {
  return [
    `--zr-n-neutral-bg: var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, ${A11Y_DARK_COLORS.surfaceBg}));`,
    `--zr-n-neutral-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));`,
    `--zr-n-neutral-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-neutral-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-neutral-accent: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-neutral-icon: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-info-bg: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_DARK_COLORS.accent})) 16%, var(--dsw-alias-bg-base, var(--zr-surface-card, ${A11Y_DARK_COLORS.surfaceCard})));`,
    `--zr-n-info-border: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_DARK_COLORS.accent})) 34%, var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)));`,
    `--zr-n-info-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-info-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-info-accent: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_DARK_COLORS.accent})) 78%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary})));`,
    `--zr-n-info-icon: var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_DARK_COLORS.accent}));`,
    `--zr-n-caution-bg: var(--dsw-alias-state-warn-tertiary, var(--zr-warn-bg, ${A11Y_DARK_COLORS.warnBg}));`,
    `--zr-n-caution-border: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_DARK_COLORS.warn})) 38%, var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)));`,
    `--zr-n-caution-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-caution-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-caution-accent: color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_DARK_COLORS.warn})) 70%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary})));`,
    `--zr-n-caution-icon: var(--dsw-alias-state-warn-primary, var(--zr-warn, ${A11Y_DARK_COLORS.warn}));`,
    `--zr-n-danger-bg: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_DARK_COLORS.danger})) 16%, var(--dsw-alias-bg-base, var(--zr-surface-card, ${A11Y_DARK_COLORS.surfaceCard})));`,
    `--zr-n-danger-border: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_DARK_COLORS.danger})) 38%, var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)));`,
    `--zr-n-danger-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-danger-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-danger-accent: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_DARK_COLORS.danger})) 82%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary})));`,
    `--zr-n-danger-icon: var(--dsw-alias-state-error-primary, var(--zr-danger, ${A11Y_DARK_COLORS.danger}));`,
    `--zr-n-positive-bg: var(--dsw-alias-state-success-tertiary, color-mix(in srgb, var(--zr-ok, ${A11Y_DARK_COLORS.ok}) 16%, var(--zr-surface-card, ${A11Y_DARK_COLORS.surfaceCard})));`,
    `--zr-n-positive-border: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_DARK_COLORS.ok})) 36%, var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12)));`,
    `--zr-n-positive-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-positive-muted: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_DARK_COLORS.labelSecondary}));`,
    `--zr-n-positive-accent: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_DARK_COLORS.ok})) 72%, var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary})));`,
    `--zr-n-positive-icon: var(--dsw-alias-state-success-primary, var(--zr-ok, ${A11Y_DARK_COLORS.ok}));`,
    `--zr-n-card-shadow: 0 12px 34px rgba(0, 0, 0, 0.48), 0 2px 10px rgba(0, 0, 0, 0.28);`,
    `--zr-n-card-shadow-sm: 0 4px 16px rgba(0, 0, 0, 0.36);`,
    `--zr-n-btn-primary-bg: #8299ff;`,
    `--zr-n-btn-primary-fg: #151517;`,
    `--zr-n-btn-secondary-bg: rgba(255, 255, 255, 0.12);`,
    `--zr-n-btn-secondary-hover: rgba(255, 255, 255, 0.18);`,
    `--zr-n-btn-secondary-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-btn-subtle-fg: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, ${A11Y_DARK_COLORS.labelTertiary}));`,
    `--zr-n-btn-subtle-hover: rgba(255, 255, 255, 0.08);`,
    `--zr-n-toast-bg: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, #2c2c2e));`,
    `--zr-n-toast-fg: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_DARK_COLORS.labelPrimary}));`,
    `--zr-n-toast-border: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.16));`,
    `--zr-n-toast-shadow: var(--dsw-shadow-lv3, 0 12px 32px rgba(0, 0, 0, 0.48));`,
  ].map((line) => `${indent}${line}`).join('\n')
}

export const NOTIFICATION_CSS = `
/* Host dark --dsw-alias-* tokens live on body[data-ds-dark-theme], so derived
   notification tokens must evaluate at body scope rather than :root. */
body {
${buildLightNotificationTokens('  ')}
}

body[data-ds-dark-theme],
html[data-ds-theme-source="dark"] body {
${buildDarkNotificationTokens('  ')}
}

@media (prefers-color-scheme: dark) {
  html:not([data-ds-theme-source="light"]) body {
${buildDarkNotificationTokens('    ')}
  }
}

html[data-ds-theme-source="light"] body {
${buildLightNotificationTokens('  ')}
}

.zr-u-ico {
  width: 14px;
  height: 14px;
  flex: none;
  display: inline-block;
  vertical-align: middle;
}

@keyframes zrNoticeSpin {
  to {
    transform: rotate(360deg);
  }
}

.zr-u-spin {
  animation: zrNoticeSpin 1.1s linear infinite;
}

.zr-u-toast {
  position: fixed;
  top: calc(env(safe-area-inset-top, 0px) + 82px);
  left: 50%;
  transform: translateX(-50%);
  z-index: 2147483000;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  max-width: min(460px, calc(100vw - 32px));
  padding: 8px 14px;
  border-radius: 999px;
  border: none;
  background: var(--zr-n-toast-bg, #18191c);
  color: var(--zr-n-toast-fg, #f9fafb);
  box-shadow: var(--zr-n-toast-shadow, 0 12px 32px rgba(0, 0, 0, 0.24));
  font: 12.5px/18px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  pointer-events: none;
  animation: zrToastIn 0.16s ease-out;
}

@media not all and (min-width: 1024px) {
  .zr-u-toast {
    top: calc(var(--mnav-sat, env(safe-area-inset-top, 0px)) + var(--mnav-vvt, 0px) + 82px + var(--zr-quota-banner-offset, 0px));
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    max-width: min(460px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
  }
}

.zr-u-toast-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 14px;
  height: 14px;
  color: rgba(249, 250, 251, 0.78);
}

.zr-u-toast[data-tone="info"] .zr-u-toast-icon {
  color: #93c5fd;
}

.zr-u-toast[data-tone="caution"] .zr-u-toast-icon {
  color: #fbbf24;
}

.zr-u-toast[data-tone="danger"] .zr-u-toast-icon {
  color: #f87171;
}

.zr-u-toast[data-tone="positive"] .zr-u-toast-icon {
  color: #4ade80;
}

.zr-u-toast-text {
  min-width: 0;
  overflow-wrap: anywhere;
}

@keyframes zrToastIn {
  from {
    opacity: 0;
    transform: translate(-50%, -6px);
  }
  to {
    opacity: 1;
    transform: translate(-50%, 0);
  }
}

.zr-u-notice {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: none;
  box-shadow: none;
  background: var(--zr-n-neutral-bg);
  color: var(--zr-n-neutral-fg);
  font-size: 12.5px;
  line-height: 18px;
}

.zr-u-notice[data-tone="info"] {
  background: var(--zr-n-info-bg);
  color: var(--zr-n-info-fg);
}

.zr-u-notice[data-tone="caution"] {
  background: var(--zr-n-caution-bg);
  color: var(--zr-n-caution-fg);
}

.zr-u-notice[data-tone="danger"] {
  background: var(--zr-n-danger-bg);
  color: var(--zr-n-danger-fg);
}

.zr-u-notice[data-tone="positive"] {
  background: var(--zr-n-positive-bg);
  color: var(--zr-n-positive-fg);
}

dialog[data-zen-remote="legacy-gateway-modal"],
dialog.zr-u-dialog[data-zen-remote] {
  max-width: min(460px, calc(100vw - 32px));
  box-sizing: border-box;
  padding: 20px 22px;
  border: none;
  border-radius: var(--dsw-radius-lg, 16px);
  background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  box-shadow: var(--zr-n-card-shadow, 0 20px 48px rgba(0, 0, 0, 0.24));
  font-family: inherit;
}

dialog[data-zen-remote="legacy-gateway-modal"]::backdrop,
dialog.zr-u-dialog[data-zen-remote]::backdrop {
  background: rgba(0, 0, 0, 0.48);
}

dialog[data-zen-remote="legacy-gateway-modal"] button:focus-visible,
dialog[data-zen-remote="legacy-gateway-modal"] a:focus-visible,
dialog.zr-u-dialog[data-zen-remote] button:focus-visible,
dialog.zr-u-dialog[data-zen-remote] a:focus-visible {
  outline: 2px solid var(--zr-focus-ring, ${A11Y_LIGHT_COLORS.focusRing});
  outline-offset: 2px;
}

@media (prefers-reduced-motion: reduce) {
  .zr-u-spin,
  .zr-u-toast {
    animation: none;
  }
}

@media (forced-colors: active) {
  .zr-u-toast {
    border: 1px solid CanvasText;
    background: Canvas;
    color: CanvasText;
  }
  .zr-u-toast-icon {
    color: CanvasText;
  }
  .zr-u-notice {
    border: 1px solid CanvasText;
  }
  dialog[data-zen-remote="legacy-gateway-modal"],
  dialog.zr-u-dialog[data-zen-remote] {
    border: 1px solid CanvasText;
  }
  dialog[data-zen-remote="legacy-gateway-modal"] button:focus-visible,
  dialog[data-zen-remote="legacy-gateway-modal"] a:focus-visible,
  dialog.zr-u-dialog[data-zen-remote] button:focus-visible,
  dialog.zr-u-dialog[data-zen-remote] a:focus-visible {
    outline: 2px solid Highlight;
  }
}
`
