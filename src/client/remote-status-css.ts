export const REMOTE_STATUS_CSS = `
button.zr-remote-status[data-zen-remote="remote-status"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
  cursor: pointer;
}
button.zr-remote-status[data-zen-remote="remote-status"]:hover {
  background: var(--dsw-alias-interactive-bg-hover);
}
button.zr-remote-status[data-zen-remote="remote-status"][data-state="online"] {
  color: var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6));
}
button.zr-remote-status[data-zen-remote="remote-status"][data-state="offline"],
button.zr-remote-status[data-zen-remote="remote-status"][data-state="revoked"],
button.zr-remote-status[data-zen-remote="remote-status"][data-state="unpaired"] {
  color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
  opacity: 0.75;
}
button.zr-remote-status[data-zen-remote="remote-status"][data-state="mismatch"] {
  color: var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508));
}

.zr-remote-banner[data-zen-remote="remote-banner"] {
  box-sizing: border-box;
  display: flex;
  align-items: center;
  gap: 10px;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 2 * var(--dsh-composer-dock-inset, 8px));
  max-width: calc(var(--dsh-composer-card-max-width, 912px) - 2 * var(--dsh-composer-dock-inset, 8px));
  margin: 0 auto 8px;
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md, 12px);
  border: none;
  box-shadow: none;
  background: var(--zr-n-neutral-bg, var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8)));
  color: var(--zr-n-neutral-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  font-size: 12.5px;
  line-height: 18px;
}

.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="info"] {
  background: var(--zr-n-info-bg);
  color: var(--zr-n-info-fg);
}
.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="caution"] {
  background: var(--zr-n-caution-bg);
  color: var(--zr-n-caution-fg);
}
.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="danger"] {
  background: var(--zr-n-danger-bg);
  color: var(--zr-n-danger-fg);
}

.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerIcon {
  flex: none;
  color: var(--zr-n-neutral-icon);
}
.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="info"] .zr-remote-bannerIcon {
  color: var(--zr-n-info-icon);
}
.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="caution"] .zr-remote-bannerIcon {
  color: var(--zr-n-caution-icon);
}
.zr-remote-banner[data-zen-remote="remote-banner"][data-tone="danger"] .zr-remote-bannerIcon {
  color: var(--zr-n-danger-icon);
}

.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerText {
  flex: 1 1 auto;
  min-width: 0;
  overflow-wrap: anywhere;
}
.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerAction {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  border: none;
  background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
  color: var(--zr-n-btn-secondary-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
}
.zr-remote-banner[data-zen-remote="remote-banner"] a.zr-remote-bannerAction {
  text-decoration: none;
}
.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerAction:hover:not(:disabled) {
  background: var(--zr-n-btn-secondary-hover, rgba(15, 17, 21, 0.13));
}
.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerAction:disabled {
  opacity: 0.6;
  cursor: default;
}
.zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerAction:focus-visible {
  outline: 2px solid var(--zr-focus-ring, #2f55c6);
  outline-offset: 2px;
}

@media (max-width: 767px) {
  .zr-remote-banner[data-zen-remote="remote-banner"] {
    width: auto;
    max-width: none;
    margin: 0;
  }
}

@media (forced-colors: active) {
  .zr-remote-banner[data-zen-remote="remote-banner"] {
    border: 1px solid CanvasText;
  }
  .zr-remote-banner[data-zen-remote="remote-banner"] .zr-remote-bannerAction:focus-visible {
    outline: 2px solid Highlight;
  }
}
`
