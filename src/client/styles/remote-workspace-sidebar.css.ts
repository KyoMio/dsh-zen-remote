// Desktop sidebar enhancements for remote workspaces (KMN-38 option A).
// Injected by `effects/remote-workspace-sidebar.ts` only while at least one
// remote `workspace:zr~` row exists, so a host page (local sessions only)
// carries no stylesheet and stays pixel-identical. Every selector anchors on
// this plugin's own `data-zr-*` markers; nothing guesses host DOM depth.
// Colors use DSH theme tokens with light/dark fallbacks.

export const REMOTE_WORKSPACE_SIDEBAR_CSS = `/* ---------- remote workspace row title slot + inline host pill & status indicator ---------- */
[data-zr-ws-row="1"] [data-zr-ws-title-slot="1"] {
  flex: 0 1 auto;
  min-width: 0;
}
[data-zr-ws-decor="meta"] {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  margin-left: 0;
  margin-right: auto;
  flex: 0 0 auto;
  padding-left: 0;
  min-width: 0;
  overflow: visible;
  pointer-events: none;
  --zr-ws-online-dot: var(--dsw-alias-state-success-primary, #16a34a);
  --zr-ws-offline-dot: var(--dsw-alias-label-tertiary, #9ca3af);
  --zr-ws-unknown-dot: var(--dsw-alias-state-warn-primary, #d97706);
  --zr-ws-error-dot: var(--dsw-alias-state-error-primary, #dc2626);
  --zr-ws-online-pulse: rgba(22, 163, 74, 0.45);
  --zr-ws-unknown-pulse: rgba(217, 119, 6, 0.35);
}
[data-zr-ws-meta="1"],
[data-zr-ws-status="1"] {
  overflow: visible;
}
[data-zr-ws-decor="host"] {
  display: inline-block;
  vertical-align: middle;
  max-width: 96px;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 16px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary, #4b5563);
  background: var(--dsw-alias-bg-module-platform, rgba(0, 0, 0, 0.06));
  border: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.12));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zr-ws-decor="status"] {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  overflow: visible;
  pointer-events: auto;
}
[data-zr-ws-decor="dot"] {
  display: inline-block;
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--zr-ws-offline-dot);
}
[data-zr-ws-decor="status"][data-zr-ws-state="online"] [data-zr-ws-decor="dot"] {
  background: var(--zr-ws-online-dot);
  animation: zr-ws-pulse-online 2.4s ease-out infinite;
}
[data-zr-ws-decor="status"][data-zr-ws-state="mismatch"] [data-zr-ws-decor="dot"] {
  background: var(--zr-ws-unknown-dot);
}
[data-zr-ws-decor="status"][data-zr-ws-state="offline"] [data-zr-ws-decor="dot"] {
  background: var(--zr-ws-offline-dot);
}
[data-zr-ws-decor="status"][data-zr-ws-state="unknown"] [data-zr-ws-decor="dot"] {
  background: var(--zr-ws-unknown-dot);
  animation: zr-ws-pulse-unknown 2.2s ease-in-out infinite;
}
[data-zr-ws-decor="status"][data-zr-ws-state="revoked"] [data-zr-ws-decor="dot"],
[data-zr-ws-decor="status"][data-zr-ws-state="unpaired"] [data-zr-ws-decor="dot"] {
  background: var(--zr-ws-error-dot);
}
@keyframes zr-ws-pulse-online {
  0% {
    box-shadow: 0 0 0 0 var(--zr-ws-online-pulse);
  }
  100% {
    box-shadow: 0 0 0 4px transparent;
  }
}
@keyframes zr-ws-pulse-unknown {
  0%, 100% {
    box-shadow: 0 0 0 0 transparent;
  }
  50% {
    box-shadow: 0 0 0 3px var(--zr-ws-unknown-pulse);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-zr-ws-decor="status"][data-zr-ws-state="online"] [data-zr-ws-decor="dot"],
  [data-zr-ws-decor="status"][data-zr-ws-state="unknown"] [data-zr-ws-decor="dot"] {
    animation: none;
  }
}

/* ---------- remote workspace row state dimming ---------- */
[role="tree"] [role="treeitem"][data-row-key^="workspace:zr~"][data-zr-ws-state="offline"],
[role="tree"] [role="treeitem"][data-row-key^="workspace:zr~"][data-zr-ws-state="revoked"],
[role="tree"] [role="treeitem"][data-row-key^="workspace:zr~"][data-zr-ws-state="unpaired"] {
  opacity: 0.72;
}

/* ---------- remote and local workspace section headers ---------- */
[data-zr-remote-ws-header="1"],
[data-zr-local-ws-header="1"] {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 8px 8px 4px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, 0.08));
  font-size: 11px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #6b7280);
  user-select: none;
}
[data-zr-remote-ws-header="1"] {
  padding: 4px 0 2px;
}
[data-zr-local-ws-header="1"] {
  padding: 6px 4px 2px;
}
[data-zr-remote-ws-header="1"][data-zr-ws-header-first="1"] {
  margin-top: 2px;
  padding-top: 0;
  border-top: none;
}
[data-zr-local-ws-header="1"][data-zr-ws-header-first="1"] {
  margin-top: 2px;
  padding-top: 2px;
  border-top: none;
}
[data-zr-ws-header-toggle="1"] {
  display: flex;
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 2px 4px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: inherit;
  font: inherit;
  line-height: inherit;
  text-align: left;
  cursor: pointer;
}
[data-zr-ws-header-toggle="1"]:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05));
  color: var(--dsw-alias-label-secondary, #4b5563);
}
[data-zr-ws-header-toggle="1"]:focus-visible {
  outline: 1.5px solid var(--dsw-alias-border-l3, rgba(0, 0, 0, 0.28));
  outline-offset: 1px;
}
[data-zr-ws-header-title="1"] {
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
}
[data-zr-ws-header-meta="1"] {
  display: inline-flex;
  flex-direction: row;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
}
[data-zr-ws-header-count="1"] {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  opacity: 0.9;
}
[data-zr-ws-header-meta="1"] svg {
  flex: 0 0 auto;
  opacity: 0.8;
  transform: rotate(0deg);
  transition: transform 140ms ease;
}
[data-zr-ws-header-toggle="1"][aria-expanded="false"] svg {
  transform: rotate(-90deg);
}
[role="tree"] [data-zr-ws-collapsed="1"] {
  display: none !important;
}
@media (prefers-reduced-motion: reduce) {
  [data-zr-ws-header-meta="1"] svg {
    transition: none;
  }
}

/* ---------- remote session row relative timestamp ---------- */
[data-zr-sess-decor="time"] {
  margin-left: auto;
  flex: 0 0 auto;
  padding-left: 6px;
  font-size: 10px;
  line-height: 16px;
  color: var(--dsw-alias-label-tertiary, #9ca3af);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  opacity: 0.85;
}

/* ---------- dark theme fallbacks ---------- */
html[data-ds-theme-source="dark"] [data-zr-ws-decor="host"],
body[data-ds-dark-theme] [data-zr-ws-decor="host"] {
  color: var(--dsw-alias-label-secondary, #d1d5db);
  background: var(--dsw-alias-bg-module-platform, rgba(255, 255, 255, 0.08));
  border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.16));
}
html[data-ds-theme-source="dark"] [data-zr-ws-decor="status"],
body[data-ds-dark-theme] [data-zr-ws-decor="status"] {
  color: var(--dsw-alias-label-tertiary, #9ca3af);
}
html[data-ds-theme-source="dark"] [data-zr-ws-decor="meta"],
body[data-ds-dark-theme] [data-zr-ws-decor="meta"] {
  --zr-ws-online-dot: var(--dsw-alias-state-success-primary, #22c55e);
  --zr-ws-unknown-dot: var(--dsw-alias-state-warn-primary, #fbbf24);
  --zr-ws-error-dot: var(--dsw-alias-state-error-primary, #f87171);
  --zr-ws-online-pulse: rgba(34, 197, 94, 0.4);
  --zr-ws-unknown-pulse: rgba(251, 191, 36, 0.35);
}
html[data-ds-theme-source="dark"] [data-zr-remote-ws-header="1"],
body[data-ds-dark-theme] [data-zr-remote-ws-header="1"],
html[data-ds-theme-source="dark"] [data-zr-local-ws-header="1"],
body[data-ds-dark-theme] [data-zr-local-ws-header="1"] {
  color: var(--dsw-alias-label-tertiary, #9ca3af);
  border-top-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
}
html[data-ds-theme-source="dark"] [data-zr-ws-header-toggle="1"]:hover,
body[data-ds-dark-theme] [data-zr-ws-header-toggle="1"]:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
  color: var(--dsw-alias-label-secondary, #d1d5db);
}
html[data-ds-theme-source="dark"] [data-zr-ws-header-toggle="1"]:focus-visible,
body[data-ds-dark-theme] [data-zr-ws-header-toggle="1"]:focus-visible {
  outline-color: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.32));
}
html[data-ds-theme-source="dark"] [data-zr-sess-decor="time"],
body[data-ds-dark-theme] [data-zr-sess-decor="time"] {
  color: var(--dsw-alias-label-tertiary, #6b7280);
}
@media (prefers-color-scheme: dark) {
  html[data-ds-theme-source="system"] [data-zr-ws-decor="host"] {
    color: var(--dsw-alias-label-secondary, #d1d5db);
    background: var(--dsw-alias-bg-module-platform, rgba(255, 255, 255, 0.08));
    border-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.16));
  }
  html[data-ds-theme-source="system"] [data-zr-ws-decor="meta"] {
    --zr-ws-online-dot: var(--dsw-alias-state-success-primary, #22c55e);
    --zr-ws-unknown-dot: var(--dsw-alias-state-warn-primary, #fbbf24);
    --zr-ws-error-dot: var(--dsw-alias-state-error-primary, #f87171);
    --zr-ws-online-pulse: rgba(34, 197, 94, 0.4);
    --zr-ws-unknown-pulse: rgba(251, 191, 36, 0.35);
  }
  html[data-ds-theme-source="system"] [data-zr-remote-ws-header="1"],
  html[data-ds-theme-source="system"] [data-zr-local-ws-header="1"] {
    color: var(--dsw-alias-label-tertiary, #9ca3af);
    border-top-color: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.12));
  }
  html[data-ds-theme-source="system"] [data-zr-ws-header-toggle="1"]:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(255, 255, 255, 0.08));
    color: var(--dsw-alias-label-secondary, #d1d5db);
  }
  html[data-ds-theme-source="system"] [data-zr-ws-header-toggle="1"]:focus-visible {
    outline-color: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.32));
  }
  html[data-ds-theme-source="system"] [data-zr-sess-decor="time"] {
    color: var(--dsw-alias-label-tertiary, #6b7280);
  }
}
`
