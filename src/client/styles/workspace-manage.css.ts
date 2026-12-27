import { A11Y_LIGHT_COLORS } from './a11y-tokens.css.ts'

export const WORKSPACE_MANAGE_CSS = `
[data-zen-remote="remote-ws-add-btn"] {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  cursor: pointer;
  flex-shrink: 0;
}
[data-zen-remote="remote-ws-add-btn"]:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
}
[data-zen-remote="remote-ws-add-btn"]:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
[data-zen-remote="remote-ws-add-btn"]:focus-visible {
  outline: 2px solid var(--zr-focus-ring, ${A11Y_LIGHT_COLORS.focusRing});
  outline-offset: 2px;
}
button[data-zen-remote="remote-ws-add-btn"][data-split="chevron"] {
  width: 24px;
  min-width: 24px;
  height: 28px;
  min-height: 24px;
  padding: 0;
  border-radius: 6px;
}
button[data-zen-remote="remote-ws-add-btn"][data-split="chevron"][aria-expanded="true"] {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
}
[data-zen-remote="remote-ws-add-menu"] {
  position: fixed;
  z-index: 1040;
  min-width: 210px;
  max-width: min(300px, calc(100vw - 16px));
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  box-sizing: border-box;
  padding: 6px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.2);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuHeader {
  padding: 6px 10px 4px;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-height: 36px;
  padding: 7px 10px;
  box-sizing: border-box;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  font-size: 13px;
  font-weight: 500;
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuItem:hover,
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuItem:focus-visible {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.06)));
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuItem:focus-visible {
  outline: 2px solid var(--zr-focus-ring, ${A11Y_LIGHT_COLORS.focusRing});
  outline-offset: -2px;
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuTitle {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuMeta {
  flex-shrink: 0;
  max-width: 140px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
  font-weight: 500;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--zr-ws-host-bg, rgba(0, 0, 0, 0.05));
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
}
body[data-ds-dark-theme] [data-zen-remote="remote-ws-add-menu"],
html[data-ds-theme-source="dark"] [data-zen-remote="remote-ws-add-menu"] {
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.46);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) [data-zen-remote="remote-ws-add-menu"] {
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.46);
  }
}
html[data-ds-theme-source="light"] [data-zen-remote="remote-ws-add-menu"] {
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.2);
}

[data-zen-remote="ws-manage-backdrop"],
[data-zen-remote="compact-dir-browser-backdrop"] {
  position: fixed;
  inset: 0;
  z-index: 1050;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
  background: rgba(0, 0, 0, 0.48);
}
[data-zen-remote="compact-dir-browser-backdrop"] {
  z-index: 1070;
}

[data-zen-remote="ws-manage-modal"],
[data-zen-remote="compact-dir-browser"] {
  --zr-ws-primary-hover: #2342a6;
  --zr-ws-danger-hover: #9f2c2c;
  --zr-ws-primary-badge-bg: #2f55c6;
  --zr-ws-primary-badge-fg: #ffffff;
  --zr-ws-danger-text: #b91c1c;
  width: min(520px, 100%);
  max-height: min(680px, calc(100vh - 32px));
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, ${A11Y_LIGHT_COLORS.surfaceCard}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  box-shadow: 0 20px 56px rgba(0, 0, 0, 0.28);
  overflow: hidden;
  font-size: 13px;
  line-height: 1.45;
}
body[data-ds-dark-theme] [data-zen-remote="ws-manage-modal"],
body[data-ds-dark-theme] [data-zen-remote="compact-dir-browser"],
html[data-ds-theme-source="dark"] [data-zen-remote="ws-manage-modal"],
html[data-ds-theme-source="dark"] [data-zen-remote="compact-dir-browser"] {
  --zr-ws-primary-hover: #2e50bf;
  --zr-ws-danger-hover: #a12b2b;
  --zr-ws-primary-badge-bg: #2e50bf;
  --zr-ws-primary-badge-fg: #ffffff;
  --zr-ws-danger-text: #fca5a5;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-ds-theme-source="light"]) [data-zen-remote="ws-manage-modal"],
  :root:not([data-ds-theme-source="light"]) [data-zen-remote="compact-dir-browser"] {
    --zr-ws-primary-hover: #2e50bf;
    --zr-ws-danger-hover: #a12b2b;
    --zr-ws-primary-badge-bg: #2e50bf;
    --zr-ws-primary-badge-fg: #ffffff;
    --zr-ws-danger-text: #fca5a5;
  }
}
html[data-ds-theme-source="light"] [data-zen-remote="ws-manage-modal"],
html[data-ds-theme-source="light"] [data-zen-remote="compact-dir-browser"] {
  --zr-ws-primary-hover: #2342a6;
  --zr-ws-danger-hover: #9f2c2c;
  --zr-ws-primary-badge-bg: #2f55c6;
  --zr-ws-primary-badge-fg: #ffffff;
  --zr-ws-danger-text: #b91c1c;
}
[data-zen-remote="compact-dir-browser"] {
  width: min(560px, 100%);
  height: min(560px, calc(100vh - 32px));
}

[data-zen-remote="ws-manage-modal"] .zr-ws-head,
[data-zen-remote="compact-dir-browser"] .zr-dir-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-title,
[data-zen-remote="compact-dir-browser"] .zr-dir-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-close,
[data-zen-remote="compact-dir-browser"] .zr-dir-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 36px;
  min-height: 36px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  cursor: pointer;
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-close:hover:not(:disabled),
[data-zen-remote="compact-dir-browser"] .zr-dir-close:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
}

[data-zen-remote="ws-manage-modal"] .zr-ws-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  gap: 14px;
  padding: 16px 18px;
  overflow-y: auto;
  overscroll-behavior: contain;
  min-height: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
}
[data-zen-remote="ws-manage-modal"] .zr-ws-hostBadge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  align-self: flex-start;
  flex-shrink: 0;
  box-sizing: border-box;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--zr-ws-host-border, rgba(0, 0, 0, 0.12));
  background: var(--zr-ws-host-bg, rgba(0, 0, 0, 0.06));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-input,
[data-zen-remote="ws-manage-modal"] .zr-ws-select,
[data-zen-remote="compact-dir-browser"] .zr-dir-input {
  width: 100%;
  min-height: 36px;
  padding: 7px 10px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  font-size: 14px;
  line-height: 1.4;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-pathRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-pathValue {
  flex: 1 1 180px;
  min-width: 0;
  min-height: 36px;
  padding: 8px 10px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  display: block;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.4;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-pathValue[data-empty="true"] {
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  font-family: inherit;
}

[data-zen-remote="ws-manage-modal"] .zr-ws-folderList {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 0;
  padding: 0;
  list-style: none;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-folderRow {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-folderRow[data-unavailable="true"] {
  border-color: var(--zr-ws-danger-text, #b91c1c);
}
[data-zen-remote="ws-manage-modal"] .zr-ws-folderMeta {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-folderPath {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12.5px;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-word;
  line-height: 1.4;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-badges {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-badge {
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
}
[data-zen-remote="ws-manage-modal"] .zr-ws-badge[data-tone="primary"] {
  border-color: var(--zr-ws-primary-badge-bg, #2f55c6);
  background: var(--zr-ws-primary-badge-bg, #2f55c6);
  color: var(--zr-ws-primary-badge-fg, #ffffff);
}
[data-zen-remote="ws-manage-modal"] .zr-ws-badge[data-tone="danger"] {
  border-color: var(--zr-ws-danger-text, #b91c1c);
  color: var(--zr-ws-danger-text, #b91c1c);
}
[data-zen-remote="ws-manage-modal"] .zr-ws-folderActions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

[data-zen-remote="ws-manage-modal"] .zr-ws-notice,
[data-zen-remote="compact-dir-browser"] .zr-dir-notice {
  margin: 0;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  font-size: 12.5px;
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-notice[data-tone="error"],
[data-zen-remote="compact-dir-browser"] .zr-dir-notice[data-tone="error"] {
  border-color: var(--zr-ws-danger-text, #b91c1c);
  color: var(--zr-ws-danger-text, #b91c1c);
}
[data-zen-remote="ws-manage-modal"] .zr-ws-notice[data-tone="warn"],
[data-zen-remote="compact-dir-browser"] .zr-dir-notice[data-tone="warn"] {
  border-color: var(--dsw-alias-state-warning-primary, var(--zr-warn, ${A11Y_LIGHT_COLORS.warn}));
  background: var(--dsw-alias-state-warn-bg, var(--zr-warn-bg, ${A11Y_LIGHT_COLORS.warnBg}));
  color: var(--dsw-alias-state-warning-primary, var(--zr-warn, ${A11Y_LIGHT_COLORS.warn}));
}
[data-zen-remote="ws-manage-modal"] .zr-ws-activeList {
  margin: 6px 0 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-deleteText {
  margin: 0;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  flex-shrink: 0;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-deleteHint {
  margin: 0;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  flex-shrink: 0;
}

[data-zen-remote="ws-manage-modal"] .zr-ws-foot,
[data-zen-remote="compact-dir-browser"] .zr-dir-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 18px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2));
  flex-shrink: 0;
  flex-wrap: wrap;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-footLeft {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-right: auto;
  flex-wrap: wrap;
}

[data-zen-remote="ws-manage-modal"] .zr-ws-btn,
[data-zen-remote="compact-dir-browser"] .zr-dir-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, ${A11Y_LIGHT_COLORS.surfaceBg}));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn:not([data-variant="primary"]):not([data-variant="danger"]):hover:not(:disabled),
[data-zen-remote="compact-dir-browser"] .zr-dir-btn:not([data-variant="primary"]):not([data-variant="danger"]):hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="primary"],
[data-zen-remote="compact-dir-browser"] .zr-dir-btn[data-variant="primary"] {
  border-color: var(--zr-accent-solid, ${A11Y_LIGHT_COLORS.accentSolid});
  background: var(--zr-accent-solid, ${A11Y_LIGHT_COLORS.accentSolid});
  color: #ffffff;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="primary"]:hover:not(:disabled),
[data-zen-remote="compact-dir-browser"] .zr-dir-btn[data-variant="primary"]:hover:not(:disabled) {
  border-color: var(--zr-ws-primary-hover, #2342a6);
  background: var(--zr-ws-primary-hover, #2342a6);
  color: #ffffff;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="danger"] {
  border-color: var(--zr-danger-solid, ${A11Y_LIGHT_COLORS.dangerSolid});
  background: var(--zr-danger-solid, ${A11Y_LIGHT_COLORS.dangerSolid});
  color: #ffffff;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="danger"]:hover:not(:disabled) {
  border-color: var(--zr-ws-danger-hover, #9f2c2c);
  background: var(--zr-ws-danger-hover, #9f2c2c);
  color: #ffffff;
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="danger-text"] {
  margin-right: auto;
  border-color: transparent;
  background: transparent;
  color: var(--zr-ws-danger-text, #b91c1c);
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="danger-text"]:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
}
[data-zen-remote="ws-manage-modal"] .zr-ws-btn:disabled,
[data-zen-remote="compact-dir-browser"] .zr-dir-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

[data-zen-remote="compact-dir-browser"] .zr-dir-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  flex-shrink: 0;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-crumbs {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  overflow-x: auto;
  white-space: nowrap;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-crumb {
  min-height: 28px;
  padding: 2px 6px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  font-size: 12.5px;
  cursor: pointer;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-crumb:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-ws-hover-bg, rgba(0, 0, 0, 0.05)));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, ${A11Y_LIGHT_COLORS.labelPrimary}));
}
[data-zen-remote="compact-dir-browser"] .zr-dir-sep {
  color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, ${A11Y_LIGHT_COLORS.labelTertiary}));
  font-size: 12px;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-pathForm {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding: 10px 18px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-entry {
  display: flex;
  align-items: center;
  gap: 6px;
  border-radius: 8px;
  border: 1px solid transparent;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-entry[data-selected="true"] {
  border-color: var(--dsw-alias-state-business-primary, var(--zr-accent, ${A11Y_LIGHT_COLORS.accent}));
  background: var(--zr-install-note-bg, rgba(61, 92, 255, 0.08));
}
[data-zen-remote="compact-dir-browser"] .zr-dir-entryMain {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 36px;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 4px 10px;
  border: none;
  background: transparent;
  color: inherit;
  text-align: left;
  cursor: pointer;
  font-size: 13px;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-entryName {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-entryEnter {
  min-width: 36px;
  min-height: 36px;
  padding: 0 8px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  cursor: pointer;
  flex-shrink: 0;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-mkdir {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 18px;
  border-top: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.16));
  flex-shrink: 0;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-mkdirRow {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="compact-dir-browser"] .zr-dir-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, ${A11Y_LIGHT_COLORS.labelSecondary}));
  cursor: pointer;
  min-height: 32px;
}

[data-zen-remote="ws-manage-toast"] {
  position: fixed;
  left: 50%;
  transform: translateX(-50%);
  bottom: calc(env(safe-area-inset-bottom, 0px) + 32px);
  z-index: 2147483000;
  max-width: min(460px, 90vw);
  padding: 10px 16px;
  border-radius: 10px;
  background: rgba(0, 0, 0, 0.86);
  color: #ffffff;
  font-size: 13px;
  line-height: 1.5;
  text-align: center;
  pointer-events: none;
}

[data-zen-remote="ws-manage-modal"] button:focus-visible,
[data-zen-remote="ws-manage-modal"] input:focus-visible,
[data-zen-remote="ws-manage-modal"] select:focus-visible,
[data-zen-remote="compact-dir-browser"] button:focus-visible,
[data-zen-remote="compact-dir-browser"] input:focus-visible {
  outline: 2px solid var(--zr-focus-ring, ${A11Y_LIGHT_COLORS.focusRing});
  outline-offset: 2px;
}

@media (max-width: 767px) {
  [data-zen-remote="ws-manage-backdrop"],
  [data-zen-remote="compact-dir-browser-backdrop"] {
    padding: 12px;
    padding-top: calc(12px + var(--mnav-sat, 0px) + var(--mnav-vvt, 0px));
    padding-bottom: calc(12px + var(--mnav-sab, 0px) + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="ws-manage-modal"],
  [data-zen-remote="compact-dir-browser"] {
    max-height: min(680px, calc(var(--mnav-vvh, 100dvh) - 24px - var(--mnav-sat, 0px) - var(--mnav-sab, 0px)));
    overflow-y: auto;
  }
  [data-zen-remote="compact-dir-browser"] {
    height: min(560px, calc(var(--mnav-vvh, 100dvh) - 24px - var(--mnav-sat, 0px) - var(--mnav-sab, 0px)));
  }
  [data-zen-remote="compact-dir-browser"] .zr-dir-head,
  [data-zen-remote="compact-dir-browser"] .zr-dir-nav,
  [data-zen-remote="compact-dir-browser"] .zr-dir-mkdir,
  [data-zen-remote="compact-dir-browser"] .zr-dir-foot {
    padding: 8px 14px;
  }
  [data-zen-remote="compact-dir-browser"] .zr-dir-body {
    padding: 6px 14px;
    min-height: 72px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-input,
  [data-zen-remote="ws-manage-modal"] .zr-ws-select,
  [data-zen-remote="compact-dir-browser"] .zr-dir-input {
    min-height: 44px;
    font-size: 16px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-close,
  [data-zen-remote="ws-manage-modal"] .zr-ws-btn,
  [data-zen-remote="compact-dir-browser"] .zr-dir-close,
  [data-zen-remote="compact-dir-browser"] .zr-dir-btn,
  [data-zen-remote="compact-dir-browser"] .zr-dir-entryMain,
  [data-zen-remote="compact-dir-browser"] .zr-dir-entryEnter,
  [data-zen-remote="compact-dir-browser"] .zr-dir-crumb,
  [data-zen-remote="compact-dir-browser"] .zr-dir-toggle {
    min-height: 44px;
    font-size: 15px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-close,
  [data-zen-remote="compact-dir-browser"] .zr-dir-close,
  [data-zen-remote="compact-dir-browser"] .zr-dir-entryEnter {
    min-width: 44px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-head {
    padding: 6px 6px 6px 16px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-title {
    font-size: 16px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-close {
    font-size: 22px;
    line-height: 1;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-body {
    padding: 14px 16px;
    gap: 12px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-foldersHead {
    min-height: 28px;
    align-items: center;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-action="add-folder"] {
    min-height: 44px;
    padding: 0 8px;
    margin: -8px -8px -8px 0;
    border-color: transparent;
    background: transparent;
    color: var(--zr-accent, ${A11Y_LIGHT_COLORS.accent});
    font-size: 13.5px;
    font-weight: 600;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderList {
    gap: 8px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderRow {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    column-gap: 8px;
    row-gap: 8px;
    padding: 10px 12px;
    border-radius: 10px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderMeta {
    display: contents;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderPath {
    flex: 1 0 100%;
    width: 100%;
    min-width: 0;
    font-size: 13px;
    line-height: 1.45;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-badges {
    flex: 0 1 auto;
    margin-right: auto;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderActions {
    margin-left: auto;
    justify-content: flex-end;
    flex-wrap: wrap;
    gap: 8px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderActions .zr-ws-btn {
    position: relative;
    min-height: 32px;
    padding: 0 10px;
    border-radius: 7px;
    font-size: 13px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-folderActions .zr-ws-btn::after {
    content: "";
    position: absolute;
    inset: -6px 0;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-foot {
    padding: 10px 16px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-foot .zr-ws-btn {
    font-size: 14px;
    padding: 0 14px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-foot .zr-ws-btn[data-variant="danger-text"] {
    padding: 0 8px;
    margin-left: -8px;
  }
}

@media (max-width: 1023px) and (max-height: 480px) and (orientation: landscape) {
  [data-zen-remote="ws-manage-backdrop"],
  [data-zen-remote="compact-dir-browser-backdrop"] {
    padding: 6px;
    padding-top: calc(6px + var(--mnav-sat, 0px) + var(--mnav-vvt, 0px));
    padding-bottom: calc(6px + var(--mnav-sab, 0px) + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="ws-manage-modal"],
  [data-zen-remote="compact-dir-browser"] {
    max-height: calc(var(--mnav-vvh, 100dvh) - 12px - var(--mnav-sat, 0px) - var(--mnav-sab, 0px));
    overflow-y: auto;
  }
  [data-zen-remote="compact-dir-browser"] {
    height: calc(var(--mnav-vvh, 100dvh) - 12px - var(--mnav-sat, 0px) - var(--mnav-sab, 0px));
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-head,
  [data-zen-remote="ws-manage-modal"] .zr-ws-foot {
    padding: 8px 14px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-body {
    padding: 10px 14px;
    gap: 10px;
  }
  [data-zen-remote="compact-dir-browser"] .zr-dir-head,
  [data-zen-remote="compact-dir-browser"] .zr-dir-nav,
  [data-zen-remote="compact-dir-browser"] .zr-dir-mkdir,
  [data-zen-remote="compact-dir-browser"] .zr-dir-foot {
    padding: 8px 14px;
  }
  [data-zen-remote="compact-dir-browser"] .zr-dir-body {
    padding: 6px 14px;
    min-height: 72px;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-input,
  [data-zen-remote="ws-manage-modal"] .zr-ws-select,
  [data-zen-remote="compact-dir-browser"] .zr-dir-input {
    min-height: 44px;
    font-size: 16px;
  }
}

@media (forced-colors: active) {
  [data-zen-remote="remote-ws-add-btn"]:focus-visible,
  [data-zen-remote="remote-ws-add-menu"] .zr-ws-addMenuItem:focus-visible,
  [data-zen-remote="ws-manage-modal"] button:focus-visible,
  [data-zen-remote="ws-manage-modal"] input:focus-visible,
  [data-zen-remote="ws-manage-modal"] select:focus-visible,
  [data-zen-remote="compact-dir-browser"] button:focus-visible,
  [data-zen-remote="compact-dir-browser"] input:focus-visible {
    outline: 2px solid Highlight;
  }
  [data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="primary"],
  [data-zen-remote="ws-manage-modal"] .zr-ws-btn[data-variant="danger"],
  [data-zen-remote="compact-dir-browser"] .zr-dir-btn[data-variant="primary"] {
    border: 2px solid Highlight;
  }
}
`
