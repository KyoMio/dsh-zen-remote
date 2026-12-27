// DSH renders the navigation button outside the feature's own slot.
// Match its language-independent icon and also cover direct section opens.
export const PWA_REMOTE_CONNECTION_CSS = `
[data-shortcut-modal="settings"] nav button:has([data-icon^="dsw-icon-remote-connection-"]),
[data-plugin="@deepseek-ai/dsh-client-remote-connection"],
[data-slot="settings.remoteConnection.content"],
[data-slot="settings.remoteConnection.extensions"] {
  display: none !important;
}
`

export const SETTINGS_CSS = `
[data-zen-remote="settings"] {
  /* Small labels share their hue with the badge tint. Blend toward host text for legibility. */
  --zr-settings-error-text: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 68%, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  --zr-settings-success-text: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, #1e7346)) 50%, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  --zr-settings-warning-text: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 50%, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 760px;
}
[data-zen-remote="settings"] .zr-settings-summary {
  font-size: 13px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-notice {
  font-size: 13px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 8px 12px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-compat {
  display: flex;
  flex-direction: column;
  gap: 8px;
  border-radius: 12px;
  border: 1px solid color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 36%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25)));
  background: var(--dsw-alias-state-warn-bg, var(--zr-warn-bg, #fbf5e8));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
  padding: 12px 14px;
}
[data-zen-remote="settings"] .zr-settings-compat[data-severity="hard"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 40%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25)));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 9%, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8)));
}
[data-zen-remote="settings"] .zr-settings-compat-head {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}
[data-zen-remote="settings"] .zr-settings-compat-dot {
  width: 7px;
  height: 7px;
  margin-top: 5px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508));
}
[data-zen-remote="settings"] .zr-settings-compat[data-severity="hard"] .zr-settings-compat-dot {
  background: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
}
[data-zen-remote="settings"] .zr-settings-compat-title {
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
}
[data-zen-remote="settings"] .zr-settings-compat-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding-left: 13px;
}
[data-zen-remote="settings"] .zr-settings-compat-item-title {
  margin: 0;
  font-size: 12px;
  line-height: 17px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="settings"] .zr-settings-compat-item-detail {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
}
[data-zen-remote="settings"] .zr-settings-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2);
  padding: 4px 16px;
}
[data-zen-remote="settings"] .zr-settings-card-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 12px 0 0;
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-field-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
[data-zen-remote="settings"] .zr-settings-field + .zr-settings-field {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-field[data-disabled="true"] {
  opacity: 0.5;
}
[data-zen-remote="settings"] .zr-settings-head {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* The head's title text: real labels (they name the select/checkbox below)
   and the two .zr-settings-head-title spans whose text names no form control
   (the pairing code readout, the push-test button) share the look. */
[data-zen-remote="settings"] .zr-settings-head label,
[data-zen-remote="settings"] .zr-settings-head .zr-settings-head-title {
  flex: 1;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-badge {
  font-size: 11px;
  border-radius: 999px;
  padding: 2px 8px;
  background: var(--dsw-alias-bg-module-platform);
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="settings"] .zr-settings-badge[data-warn="true"] {
  color: var(--zr-settings-warning-text);
}
[data-zen-remote="settings"] .zr-settings-reset {
  position: relative;
  font-size: 12px;
  border: none;
  background: none;
  padding: 0;
  cursor: pointer;
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="settings"] .zr-settings-reset::before {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: 100%;
  min-width: var(--zr-target-min, 24px);
  min-height: var(--zr-target-min, 24px);
  transform: translate(-50%, -50%);
}
[data-zen-remote="settings"] .zr-settings-reset:hover {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] input.zr-settings-input,
[data-zen-remote="settings"] select.zr-settings-input,
[data-zen-remote="settings"] textarea.zr-settings-input {
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  padding: 0 10px;
}
[data-zen-remote="settings"] textarea.zr-settings-input.zr-settings-textarea {
  height: auto;
  min-height: 68px;
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  line-height: 1.45;
  resize: vertical;
  box-sizing: border-box;
  width: 100%;
}
[data-zen-remote="settings"] select.zr-settings-input {
  max-width: 260px;
}
[data-zen-remote="settings"] .zr-settings-hint {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="settings"] .zr-settings-hint[data-invalid="true"] {
  color: var(--zr-settings-error-text);
}
[data-zen-remote="settings"] .zr-settings-link {
  color: var(--dsw-alias-label-secondary);
  text-decoration: underline;
}
[data-zen-remote="settings"] .zr-settings-link:hover {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-check-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-check-row input[type="checkbox"] {
  width: 16px;
  height: 16px;
  accent-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-row {
  display: flex;
  gap: 8px;
  align-items: center;
}
[data-zen-remote="settings"] .zr-settings-status-line {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  padding: 10px 0 12px;
}
[data-zen-remote="settings"] .zr-settings-status-line[data-down="true"] {
  color: var(--zr-settings-error-text);
}
[data-zen-remote="settings"] .zr-settings-role-cards {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-role-card {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  cursor: pointer;
  background: none;
  text-align: left;
  font: inherit;
  color: inherit;
}
[data-zen-remote="settings"] .zr-settings-role-card[data-active="true"] {
  border-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-role-card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-role-card-title input[type="radio"] {
  width: 15px;
  height: 15px;
  accent-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-code-input {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  letter-spacing: 4px;
  text-transform: uppercase;
  max-width: 220px;
}
[data-zen-remote="settings"] .zr-settings-pair-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 28px;
  letter-spacing: 4px;
  color: var(--dsw-alias-label-primary);
  margin: 4px 0 0;
}
[data-zen-remote="settings"] .zr-settings-device {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-device + .zr-settings-device {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-device-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="settings"] .zr-settings-device-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-device-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
[data-zen-remote="settings"] .zr-settings-device-actions select.zr-settings-input {
  height: 28px;
  max-width: 170px;
}
[data-zen-remote="settings"] .zr-settings-share-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 0;
}
[data-zen-remote="settings"] .zr-settings-share-row + .zr-settings-share-row {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-share-row .zr-settings-device-head {
  flex: 1;
  min-width: 0;
}
[data-zen-remote="settings"] .zr-settings-badge[data-live="true"] {
  color: var(--zr-settings-success-text);
}
[data-zen-remote="settings"] .zr-settings-badge[data-invalid="true"] {
  color: var(--zr-settings-error-text);
}
/* MS-7: the full-pool alert must be impossible to miss — red, bold, framed. */
[data-zen-remote="settings"] .zr-settings-limit-alert,
[data-zen-remote="settings"] .zr-settings-limit-alert[data-invalid="true"] {
  font-size: 13px;
  font-weight: 700;
  line-height: 1.5;
  color: var(--zr-settings-error-text);
  border: 1px solid var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
  border-radius: 8px;
  padding: 8px 12px;
  margin: 8px 0 4px;
}
[data-zen-remote="settings"] .zr-settings-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px 0;
}
[data-zen-remote="settings"] .zr-settings-version-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  line-height: 1.4;
  color: var(--zr-settings-warning-text);
  background: rgba(245, 158, 11, 0.1);
  border: 1px solid rgba(245, 158, 11, 0.35);
}
[data-zen-remote="settings"] .zr-settings-version-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
[data-zen-remote="settings"] .zr-settings-version-link {
  font-size: 12px;
  font-weight: 500;
  color: inherit;
  text-decoration: underline;
}
[data-zen-remote="settings"] .zr-settings-ticket {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 8px;
  padding-top: 8px;
}
[data-zen-remote="settings"] .zr-settings-modalBackdrop {
  position: fixed;
  inset: 0;
  z-index: 1200;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
}
[data-zen-remote="settings"] .zr-settings-modal {
  width: 680px;
  max-width: 100%;
  max-height: 82vh;
  overflow: auto;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  padding: 18px 20px;
  box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
[data-zen-remote="settings"] .zr-settings-modalHead {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="settings"] .zr-settings-pre {
  margin: 4px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1, rgba(0, 0, 0, 0.14));
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  line-height: 1.45;
  overflow-x: auto;
  white-space: pre;
}
[data-zen-remote="settings"] .zr-settings-push-card {
  margin: 12px 0 4px;
  padding: 2px 14px 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-module-platform);
}
[data-zen-remote="settings"] .zr-settings-push-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 12px 0 8px;
}
[data-zen-remote="settings"] .zr-settings-push-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
  flex: 1 1 200px;
  min-width: 0;
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-card-title {
  margin: 0;
  font-size: 14px;
  line-height: 1.4;
}
[data-zen-remote="settings"] .zr-settings-push-subtitle {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="settings"] .zr-settings-push-badge {
  flex: none;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2);
  line-height: 1.5;
  white-space: nowrap;
}
[data-zen-remote="settings"] .zr-settings-push-badge[data-live="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, #1e7346)) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, #1e7346)) 10%, transparent);
}
[data-zen-remote="settings"] .zr-settings-push-badge[data-warn="true"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 40%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 12%, transparent);
}
[data-zen-remote="settings"] .zr-settings-push-status {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0 0 8px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="settings"] .zr-settings-push-status[data-tone="positive"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, #1e7346)) 38%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-success-primary, var(--zr-ok, #1e7346)) 9%, transparent);
}
[data-zen-remote="settings"] .zr-settings-push-status[data-tone="warn"] {
  border-color: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 42%, transparent);
  background: color-mix(in srgb, var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508)) 11%, transparent);
}
[data-zen-remote="settings"] .zr-settings-push-status-title {
  font-size: 13px;
  font-weight: 600;
  line-height: 1.45;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-push-status[data-tone="positive"] .zr-settings-push-status-title {
  color: var(--zr-settings-success-text);
}
[data-zen-remote="settings"] .zr-settings-push-status[data-tone="warn"] .zr-settings-push-status-title {
  color: var(--zr-settings-warning-text);
}
[data-zen-remote="settings"] .zr-settings-push-status-detail {
  font-size: 12px;
  line-height: 1.55;
  color: var(--dsw-alias-label-secondary);
  overflow-wrap: anywhere;
}
[data-zen-remote="settings"] .zr-settings-push-status-action {
  align-self: flex-start;
  margin-top: 2px;
  padding: 4px 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
[data-zen-remote="settings"] .zr-settings-push-status-action:hover {
  border-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-field {
  gap: 6px;
  min-width: 0;
  padding: 10px 0;
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-field + .zr-settings-field {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-field > div {
  min-width: 0;
  padding-top: 0;
  padding-bottom: 0;
  border-top: 0;
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-head {
  justify-content: space-between;
  min-width: 0;
}
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-head label,
[data-zen-remote="settings"] .zr-settings-push-card .zr-settings-head .zr-settings-head-title {
  min-width: 0;
}
[data-zen-remote="settings"] .zr-settings-push-test {
  padding-bottom: 8px;
}
@media (max-width: 767px) {
  [data-zen-remote="settings"] .zr-settings-modalBackdrop {
    box-sizing: border-box;
    padding-top: calc(16px + var(--mnav-vvt, 0px));
    padding-bottom: calc(16px + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="settings"] .zr-settings-modal {
    box-sizing: border-box;
    max-height: calc(var(--mnav-vvh, 100dvh) - 32px);
  }
  [data-zen-remote="settings"] .zr-settings-push-card {
    margin: 10px 0 4px;
    padding: 2px 12px 6px;
  }
  [data-zen-remote="settings"] .zr-settings-push-head {
    padding-top: 10px;
  }
  [data-zen-remote="settings"] .zr-settings-push-card .zr-settings-head {
    flex-wrap: wrap;
  }
  [data-zen-remote="settings"] .zr-settings-push-card .zr-settings-input {
    width: 100%;
    box-sizing: border-box;
  }
  [data-zen-remote="settings"] .zr-settings-push-card select.zr-settings-input {
    max-width: 100%;
  }
}
@media (max-width: 1023px) and (max-height: 480px) and (orientation: landscape) {
  [data-zen-remote="settings"] .zr-settings-modalBackdrop {
    box-sizing: border-box;
    padding: 6px;
    padding-top: calc(6px + var(--mnav-vvt, 0px));
    padding-bottom: calc(6px + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="settings"] .zr-settings-modal {
    box-sizing: border-box;
    max-height: calc(var(--mnav-vvh, 100dvh) - 12px);
    overflow-y: auto;
  }
}
`
