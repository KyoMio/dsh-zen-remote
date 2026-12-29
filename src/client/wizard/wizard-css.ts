/**
 * Wizard-page CSS (GW-10), scoped end to end under the block's own
 * `data-zen-remote` attributes — the desktop no-op rule in its CSS form:
 * nothing here may reach a selector the wizard does not own, so the
 * Plugins detail page at ≥1024px renders byte-identically whether or not
 * the component mounts. Same transcription discipline as settings-css.ts
 * (host design tokens only, no literal colors).
 */

export const WIZARD_CSS = `
[data-plugin-detail="dsh-zen-remote"] section[data-plugin-config]:empty {
  display: none;
}

[data-zen-remote="wizard"],
[data-zen-remote="wizard-card"],
[data-zen-remote="wizard-modal"] {
  --zr-success-fg: color-mix(in srgb, var(--dsw-alias-state-success-primary, #15803d) 72%, var(--dsw-alias-label-primary, #0f172a));
  --zr-success-border: color-mix(in srgb, var(--zr-success-fg) 52%, transparent);
  --zr-success-bg: color-mix(in srgb, var(--dsw-alias-state-success-primary, #16a34a) 10%, transparent);
  --zr-success-solid: color-mix(in srgb, var(--dsw-alias-state-success-primary, #15803d) 82%, var(--dsw-alias-label-primary, #0f172a));
}

[data-zen-remote="wizard"] {
  display: flex;
  flex-direction: column;
  gap: 16px;
  width: 100%;
  box-sizing: border-box;
  margin-inline: auto;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  padding: 18px 20px;
}

[data-zen-remote="wizard"] .zr-wizard-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard"] .zr-wizard-headerText {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-subtitle {
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
  line-height: 1.45;
}
[data-zen-remote="wizard"] .zr-wizard-statusBadge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  white-space: nowrap;
}
[data-zen-remote="wizard"] .zr-wizard-statusBadge[data-state="pass"] {
  color: var(--dsw-alias-label-primary);
}

[data-zen-remote="wizard"] .zr-wizard-notice {
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 9px 12px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  line-height: 1.45;
}
[data-zen-remote="wizard"] .zr-wizard-notice[data-tone="error"] {
  border-color: var(--zr-n-danger-border, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  background: var(--zr-n-danger-bg, var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform)));
  color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
}
[data-zen-remote="wizard"] .zr-wizard-notice[data-tone="ok"] {
  border-color: var(--zr-success-border);
  color: var(--zr-success-fg);
}

[data-zen-remote="wizard"] .zr-wizard-degradedBanner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--zr-warn-border, rgba(217, 119, 6, 0.35));
  background: var(--zr-warn-bg, rgba(217, 119, 6, 0.08));
  color: var(--dsw-alias-label-primary);
  font-size: 12.5px;
  line-height: 1.45;
}
[data-zen-remote="wizard"] .zr-wizard-degradedBody {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
[data-zen-remote="wizard"] .zr-wizard-overviewGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-overviewGrid[data-degraded="true"] {
  opacity: 0.78;
}
@media (max-width: 560px) {
  [data-zen-remote="wizard"] .zr-wizard-overviewGrid {
    grid-template-columns: 1fr;
  }
}
[data-zen-remote="wizard"] .zr-wizard-overviewItem {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 12px 16px;
  background: transparent;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-overviewItem:nth-child(odd) {
  padding-left: 0;
  border-right: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-overviewItem:nth-child(even) {
  padding-right: 0;
}
[data-zen-remote="wizard"] .zr-wizard-overviewItem:nth-child(n + 3) {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-metaRow {
  display: inline-flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 12px;
}
[data-zen-remote="wizard"] .zr-wizard-monoId {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard"] .zr-wizard-overviewHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-overviewLabel {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-overviewValue {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
  line-height: 1.45;
  overflow-wrap: anywhere;
  word-break: break-word;
}
[data-zen-remote="wizard"] .zr-wizard-overviewSub {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  line-height: 1.45;
  overflow-wrap: anywhere;
  word-break: break-word;
}
/* MS-8: the pool cap's loud form — the 已配对服务端 cell's value and sub
   wear data-limit="true" at 8/8 and turn bold red (the same loudness the
   settings page's limit alert uses). */
[data-zen-remote="wizard"] .zr-wizard-overviewValue[data-limit="true"] {
  color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  font-weight: 700;
}
[data-zen-remote="wizard"] .zr-wizard-overviewSub[data-limit="true"],
[data-zen-remote="wizard-modal"] .zr-wizard-subtitle[data-limit="true"] {
  color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  font-weight: 600;
}
[data-zen-remote="wizard"] .zr-wizard-emptyBanner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px dashed var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-emptyText {
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  line-height: 1.5;
  margin: 0;
  flex: 1;
  min-width: 220px;
}

/* Wizard Modal Dialog (above app chrome, below helper sub-cards) */
[data-zen-remote="wizard-modal"] {
  position: fixed;
  inset: 0;
  z-index: 950;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(2px);
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog {
  width: min(680px, calc(100vw - 32px));
  max-height: min(88vh, 760px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  box-shadow: 0 20px 48px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 16px 22px 14px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalTitle {
  font-size: 15.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalBody {
  padding: 18px 22px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 16px;
  flex: 1;
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalFooter {
  padding: 14px 22px;
  border-top: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalFooter > .zr-wizard-row:last-child {
  margin-left: auto;
}

/* Non-clickable 3-step visual progress indicator */
[data-zen-remote="wizard"] .zr-wizard-stepper {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 22px;
  margin: 0;
  list-style: none;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  border-top: 1px solid var(--dsw-alias-border-l2);
  border-bottom: 1px solid var(--dsw-alias-border-l2);
  user-select: none;
  pointer-events: none;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-stepCircle {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 600;
  border: 1.5px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-tertiary);
  flex: none;
  transition: background-color 160ms ease, border-color 160ms ease, color 160ms ease, box-shadow 160ms ease;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="current"] .zr-wizard-stepCircle {
  background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-bg-layer-2, #fff);
  box-shadow: 0 0 0 3px var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="done"] .zr-wizard-stepCircle {
  background: var(--zr-success-solid);
  border-color: var(--zr-success-solid);
  color: #fff;
}
[data-zen-remote="wizard"] .zr-wizard-stepText {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-stepTag {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
  line-height: 1.2;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="current"] .zr-wizard-stepTag {
  color: var(--dsw-alias-label-secondary);
  font-weight: 500;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="done"] .zr-wizard-stepTag {
  color: var(--zr-success-fg);
}
[data-zen-remote="wizard"] .zr-wizard-stepName {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="current"] .zr-wizard-stepName {
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
[data-zen-remote="wizard"] .zr-wizard-stepItem[data-state="done"] .zr-wizard-stepName {
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard"] .zr-wizard-stepConnector {
  flex: 1;
  height: 2px;
  min-width: 18px;
  border-radius: 2px;
  background: var(--dsw-alias-border-l2);
  transition: background-color 200ms ease;
}
[data-zen-remote="wizard"] .zr-wizard-stepConnector[data-done="true"] {
  background: var(--zr-success-solid);
}
[data-zen-remote="wizard"] .zr-wizard-stepIntro {
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  line-height: 1.45;
}

[data-zen-remote="wizard"] .zr-wizard-body {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

/* Step 1: 3-column path cards */
[data-zen-remote="wizard"] .zr-wizard-paths {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px;
  margin: 0;
  padding: 0;
  border: none;
}
[data-zen-remote="wizard"] .zr-wizard-path {
  display: flex;
  flex-direction: column;
  gap: 6px;
  text-align: left;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 12px 14px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  cursor: pointer;
  font: inherit;
  color: inherit;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
[data-zen-remote="wizard"] .zr-wizard-path:hover:not(:disabled) {
  border-color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard"] .zr-wizard-path[data-selected="true"] {
  border-color: var(--dsw-alias-label-primary);
  box-shadow: 0 0 0 1px var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-path:disabled {
  cursor: not-allowed;
  opacity: 0.55;
}
[data-zen-remote="wizard"] .zr-wizard-pathHead {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-pathRadio {
  width: 14px;
  height: 14px;
  border-radius: 50%;
  border: 1.5px solid var(--dsw-alias-label-tertiary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
}
[data-zen-remote="wizard"] .zr-wizard-pathRadio[data-selected="true"] {
  border-color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-label-primary);
  box-shadow: inset 0 0 0 2.5px var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-pathName {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-pathDesc {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
  line-height: 1.45;
}
[data-zen-remote="wizard"] .zr-wizard-sectionTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-roleGrid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
}
[data-zen-remote="wizard"] .zr-wizard-checkRow {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  user-select: none;
}
[data-zen-remote="wizard"] .zr-wizard-checkRow input[type="checkbox"] {
  margin: 0;
  cursor: pointer;
}

/* Step 2: form controls */
[data-zen-remote="wizard"] .zr-wizard-selectedBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-selectedLabel {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard"] .zr-wizard-formStack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
[data-zen-remote="wizard"] .zr-wizard-formGrid {
  display: grid;
  grid-template-columns: 1fr 120px;
  gap: 12px;
  align-items: start;
}
[data-zen-remote="wizard"] .zr-wizard-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
[data-zen-remote="wizard"] .zr-wizard-labelRow {
  display: flex;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-savedTag {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--zr-success-fg);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-hint {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
  line-height: 1.4;
}
[data-zen-remote="wizard"] .zr-wizard-input {
  height: 34px;
  font: inherit;
  font-size: 13px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  width: 100%;
  box-sizing: border-box;
}
[data-zen-remote="wizard"] code.zr-wizard-input {
  display: flex;
  align-items: center;
  min-height: 36px;
  height: auto;
  padding: 6px 12px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  line-height: 1.4;
  overflow-wrap: anywhere;
  word-break: break-all;
}
[data-zen-remote="wizard"] code.zr-wizard-deviceCommand {
  display: block !important;
  white-space: normal;
  word-break: normal;
}
[data-zen-remote="wizard"] .zr-wizard-input:focus {
  border-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard"] .zr-wizard-input:focus-visible {
  outline: 2px solid var(--zr-focus-ring, #2f55c6);
  outline-offset: 2px;
}
@media (forced-colors: active) {
  [data-zen-remote="wizard"] .zr-wizard-input:focus-visible {
    outline: 2px solid Highlight;
  }
}
[data-zen-remote="wizard"] .zr-wizard-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard"] .zr-wizard-link {
  position: relative;
  background: none;
  border: none;
  padding: 0;
  font: inherit;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  text-decoration: underline;
}
[data-zen-remote="wizard"] .zr-wizard-link::before {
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
[data-zen-remote="wizard"] .zr-wizard-link:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard"] .zr-wizard-linkBtn {
  font: inherit;
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
[data-zen-remote="wizard"] .zr-wizard-linkBtn:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-secondary);
}

/* Primary & Secondary action buttons + Footer */
[data-zen-remote="wizard"] .zr-wizard-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
@media (max-width: 1023px) {
  [data-zen-remote="wizard"] > .zr-wizard-footer,
  [data-zen-remote="wizard"] .zr-wizard-overviewHead {
    flex-wrap: wrap;
    gap: 8px;
  }
  [data-zen-remote="wizard"] > .zr-wizard-footer {
    justify-content: flex-start;
  }
  [data-zen-remote="wizard"] > .zr-wizard-footer > .zr-wizard-row {
    display: contents;
  }
  [data-zen-remote="wizard"] > .zr-wizard-footer .zr-wizard-btn,
  [data-zen-remote="wizard"] > .zr-wizard-phoneSection .zr-wizard-btn,
  [data-zen-remote="wizard"] .zr-wizard-overviewHead .zr-wizard-linkBtn {
    box-sizing: border-box;
    flex: none;
    width: max-content;
    max-width: 100%;
    height: auto;
    min-height: 34px;
    padding: 6px 10px;
    line-height: 1.4;
  }
  [data-zen-remote="wizard"] .zr-wizard-statusBadge {
    box-sizing: border-box;
    max-width: 100%;
    white-space: normal;
    overflow-wrap: anywhere;
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewHead .zr-wizard-linkBtn:disabled {
    opacity: .5;
    cursor: default;
  }
  [data-zen-remote="wizard"] > .zr-wizard-phoneSection .zr-wizard-lightName {
    min-width: 0;
    overflow-wrap: anywhere;
  }
}
@media (max-width: 560px) {
  [data-zen-remote="wizard"] {
    padding: 14px;
    gap: 12px;
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewGrid {
    gap: 0;
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewItem {
    padding: 10px 0;
    gap: 4px;
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewItem:nth-child(odd) {
    border-right: none;
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewItem + .zr-wizard-overviewItem {
    border-top: 1px solid var(--dsw-alias-border-l2);
  }
  [data-zen-remote="wizard"] .zr-wizard-overviewValue {
    text-wrap: balance;
  }
  [data-zen-remote="wizard"] .zr-wizard-emptyText {
    min-width: 0;
    flex-basis: 100%;
  }
}
/* The peer page's lower PWA section — the same visual separation
   the footer uses, so the two halves read as distinct panels. */
[data-zen-remote="wizard"] .zr-wizard-phoneSection {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 4px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-bridgeSection {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 6px;
  padding-top: 12px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-bridgeHead {
  display: flex;
  flex-direction: column;
  gap: 3px;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeList {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeMeta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeName {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  overflow-wrap: anywhere;
  line-height: 1.35;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeDesc {
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary);
  line-height: 1.35;
}
[data-zen-remote="wizard"] .zr-wizard-bridgeRow [role="switch"] {
  flex: none;
}
[data-zen-remote="wizard"] .zr-wizard-footerHint {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard"] .zr-wizard-btn,
[data-zen-remote="wizard-card"] .zr-wizard-btn {
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  height: 32px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
[data-zen-remote="wizard"] .zr-wizard-btn:hover:not(:disabled),
[data-zen-remote="wizard-card"] .zr-wizard-btn:hover:not(:disabled) {
  border-color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard"] .zr-wizard-btnPrimary,
[data-zen-remote="wizard-card"] .zr-wizard-btnPrimary {
  background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
  color: var(--dsw-alias-bg-layer-2, #fff);
}
[data-zen-remote="wizard"] .zr-wizard-btnPrimary:hover:not(:disabled),
[data-zen-remote="wizard-card"] .zr-wizard-btnPrimary:hover:not(:disabled) {
  opacity: 0.9;
}
[data-zen-remote="wizard"] .zr-wizard-btnDanger,
[data-zen-remote="wizard-card"] .zr-wizard-btnDanger {
  color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  border-color: var(--zr-n-danger-border, color-mix(in srgb, var(--dsw-alias-state-error-primary, #c23b3b) 42%, transparent));
  background: var(--zr-n-danger-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary, #c23b3b) 8%, transparent));
}
[data-zen-remote="wizard"] .zr-wizard-btnDanger:hover:not(:disabled),
[data-zen-remote="wizard-card"] .zr-wizard-btnDanger:hover:not(:disabled) {
  border-color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
}
[data-zen-remote="wizard"] .zr-wizard-footerDangerGroup {
  margin-left: auto;
}
[data-zen-remote="wizard"] .zr-wizard-btn:disabled,
[data-zen-remote="wizard-card"] .zr-wizard-btn:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

/* Step 3: service control bar, 3-column lights, and QR pairing panel */
[data-zen-remote="wizard"] .zr-wizard-serviceBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-serviceInfo {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard"] .zr-wizard-lights {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 8px;
  margin: 0;
  padding: 0;
  list-style: none;
}
[data-zen-remote="wizard"] .zr-wizard-light {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  font-size: 12.5px;
}
[data-zen-remote="wizard"] .zr-wizard-lightMain {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-lightName {
  font-size: 13px;
  line-height: 1.4;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
[data-zen-remote="wizard"] .zr-wizard-lightState {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard"] .zr-wizard-lightState[data-state="pass"] {
  color: var(--zr-success-fg);
}
[data-zen-remote="wizard"] .zr-wizard-lightState[data-state="fail"] {
  color: var(--dsw-alias-state-error-primary, #d5304f);
}

[data-zen-remote="wizard"] .zr-wizard-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--dsw-alias-label-tertiary);
  flex: none;
}
[data-zen-remote="wizard"] .zr-wizard-dot[data-state="pass"] {
  background: var(--zr-success-solid);
}
[data-zen-remote="wizard"] .zr-wizard-dot[data-state="fail"] {
  background: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
}
[data-zen-remote="wizard"] .zr-wizard-dot[data-state="pending"] {
  background: var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508));
}

[data-zen-remote="wizard"] .zr-wizard-pairPanel {
  display: flex;
  align-items: center;
  gap: 18px;
  flex-wrap: wrap;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-pairMeta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
  min-width: 180px;
}
[data-zen-remote="wizard"] .zr-wizard-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 24px;
  letter-spacing: 4px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 2px 0;
}
[data-zen-remote="wizard"] .zr-wizard-countdown {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-qr {
  width: 156px;
  height: 156px;
  image-rendering: pixelated;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: #fff;
  display: block;
  flex: none;
}
[data-zen-remote="wizard"] .zr-wizard-qr[data-usable="false"] {
  display: none;
}
[data-zen-remote="wizard"] .zr-wizard-targetTabs {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 6px;
  padding: 4px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-targetTab {
  font: inherit;
  font-size: 12.5px;
  font-weight: 500;
  padding: 7px 12px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
  text-align: center;
}
[data-zen-remote="wizard"] .zr-wizard-targetTab[data-selected="true"] {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  border-color: var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
[data-zen-remote="wizard"] .zr-wizard-desktopBox,
[data-zen-remote="wizard"] .zr-wizard-clientBox {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard"] .zr-wizard-deviceList {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin: 0;
  padding: 0;
  list-style: none;
}
[data-zen-remote="wizard"] .zr-wizard-deviceItem {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  font-size: 12.5px;
}
[data-zen-remote="wizard"] .zr-wizard-deviceHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard"] .zr-wizard-deviceTitleRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
[data-zen-remote="wizard"] .zr-wizard-deviceBadge {
  font-size: 11px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
}
/* MS-8: the servers-modal state badge tones — green online, amber offline,
   red for a verdict only a re-pair or an upgrade fixes. */
[data-zen-remote="wizard"] .zr-wizard-deviceBadge[data-tone="live"] {
  color: var(--zr-success-fg);
}
[data-zen-remote="wizard"] .zr-wizard-deviceBadge[data-tone="warn"] {
  color: var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508));
}
[data-zen-remote="wizard"] .zr-wizard-deviceBadge[data-tone="invalid"] {
  color: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
}
[data-zen-remote="wizard"] .zr-wizard-deviceActions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard"] .zr-wizard-select {
  height: 30px;
  font: inherit;
  font-size: 12px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
}

/* The modal card: a body-level overlay, above the app chrome. */
[data-zen-remote="wizard-card"] {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.45);
}
[data-zen-remote="wizard-card"] .zr-wizard-cardPanel {
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  width: min(560px, calc(100vw - 32px));
  max-height: min(82vh, 660px);
  overflow: auto;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTitle {
  font-size: 15px;
  font-weight: 600;
  margin: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-cardCloseIcon,
[data-zen-remote="wizard-card"] .zr-wizard-cardCloseIcon {
  position: relative;
  border: none;
  background: none;
  color: var(--dsw-alias-label-secondary);
  font-size: 18px;
  line-height: 1;
  padding: 2px 6px;
  border-radius: 6px;
  cursor: pointer;
}
[data-zen-remote="wizard-modal"] .zr-wizard-cardCloseIcon::before,
[data-zen-remote="wizard-card"] .zr-wizard-cardCloseIcon::before {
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
[data-zen-remote="wizard-modal"] .zr-wizard-cardCloseIcon:hover,
[data-zen-remote="wizard-card"] .zr-wizard-cardCloseIcon:hover {
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-card"] .zr-wizard-cardBody {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardSteps {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardSubhead {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 4px 0 0;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTable {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  overflow: hidden;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTable td {
  padding: 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTable tr:last-child td {
  border-bottom: none;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardPerm {
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
  white-space: nowrap;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardWhy {
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTabs,
[data-zen-remote="wizard-modal"] .zr-wizard-cardTabs {
  display: flex;
  gap: 6px;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTab,
[data-zen-remote="wizard-modal"] .zr-wizard-cardTab {
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  cursor: pointer;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardTab[data-selected="true"],
[data-zen-remote="wizard-modal"] .zr-wizard-cardTab[data-selected="true"] {
  color: var(--dsw-alias-bg-layer-2, #fff);
  background: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-inlineHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-inlineTitle {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardStep {
  font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  line-height: 1.45;
}
[data-zen-remote="wizard-card"] .zr-wizard-cardCode {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  white-space: pre;
  background: var(--dsw-alias-bg-layer-3, rgba(127, 127, 127, 0.12));
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 10px 12px;
  overflow: auto;
  max-height: 260px;
  margin: 0;
}
[data-zen-remote="wizard-card"] .zr-wizard-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
[data-zen-remote="wizard-card"] .zr-wizard-label {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-card"] .zr-wizard-input,
[data-zen-remote="wizard-card"] .zr-wizard-select {
  height: 34px;
  font: inherit;
  font-size: 13px;
  padding: 0 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  width: 100%;
  box-sizing: border-box;
}
[data-zen-remote="wizard-card"] .zr-wizard-formStack {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
[data-zen-remote="wizard-card"] .zr-wizard-fieldGrid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
[data-zen-remote="wizard-card"] .zr-wizard-hint {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
  line-height: 1.4;
}
[data-zen-remote="wizard-card"] .zr-wizard-notice {
  font-size: 12.5px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 9px 12px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  margin: 0;
  line-height: 1.45;
}
[data-zen-remote="wizard-card"] .zr-wizard-notice[data-tone="error"] {
  border-color: var(--zr-n-danger-border, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  background: var(--zr-n-danger-bg, var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform)));
  color: var(--zr-n-danger-accent, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
}
[data-zen-remote="wizard-card"] .zr-wizard-cardActions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 8px;
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard"] .zr-wizard-versionStack {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-versionPill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.4;
  color: var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508));
  background: var(--zr-warn-pill-bg, rgba(245, 158, 11, 0.1));
  border: 1px solid var(--zr-warn-pill-border, rgba(245, 158, 11, 0.35));
}
[data-zen-remote="wizard-modal"] .zr-wizard-modalDialog[data-peer-flow="true"] {
  width: min(740px, calc(100vw - 24px));
  max-height: calc(100dvh - 24px);
}
[data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-stepName {
  white-space: normal;
  overflow-wrap: anywhere;
}
[data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-roleGrid,
[data-zen-remote="wizard-modal"] .zr-wizard-networkGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard,
[data-zen-remote="wizard-modal"] .zr-wizard-networkCard,
[data-zen-remote="wizard-modal"] .zr-wizard-statusCard {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px;
  padding: clamp(12px, 2.2vw, 18px);
  min-width: 0;
  overflow-wrap: anywhere;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard h2,
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard h3,
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard p {
  margin: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit {
  --zr-peer-split-motion: 420ms cubic-bezier(0.22, 1, 0.36, 1);
  --zr-peer-layer-motion: opacity 240ms ease, transform 300ms cubic-bezier(0.22, 1, 0.36, 1);
  --zr-peer-divider: 88%;
  container-type: inline-size;
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 88fr) minmax(48px, 12fr);
  transition: grid-template-columns var(--zr-peer-split-motion);
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"] {
  block-size: 232px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"] .zr-wizard-peerFull {
  height: 100%;
  overflow-y: auto;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"]:has([data-zen-remote="official-gateway-block"]) {
  block-size: auto;
  min-block-size: 232px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"]:has([data-zen-remote="official-gateway-block"]) .zr-wizard-peerFull {
  height: auto;
  overflow-y: visible;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-self-hosted="true"] {
  --zr-peer-divider: 12%;
  grid-template-columns: minmax(48px, 12fr) minmax(0, 88fr);
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="true"] {
  display: block;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard.zr-wizard-peerSplitCard {
  flex: none;
  border: 1px solid var(--dsw-alias-border-l2);
  padding: 0;
  overflow: hidden;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard.zr-wizard-peerSplitCard:hover {
  border-color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCard.zr-wizard-peerSplitCard[data-selected="true"] {
  border-color: var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerPane {
  --zr-peer-layer-shift: -8px;
  display: grid;
  position: relative;
  min-width: 0;
  overflow: clip;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerPane[data-side="self-hosted"] {
  --zr-peer-layer-shift: 8px;
  justify-content: end;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerPane[hidden] {
  display: none !important;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerDivider {
  position: absolute;
  z-index: 1;
  inset-block: 0;
  left: var(--zr-peer-divider);
  width: 1px;
  background: var(--dsw-alias-border-l2);
  transition: left var(--zr-peer-split-motion);
  pointer-events: none;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerFull,
[data-zen-remote="wizard-modal"] .zr-wizard-peerStrip {
  opacity: 1;
  transform: translateX(0);
  transition: var(--zr-peer-layer-motion);
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerFull[data-active="false"],
[data-zen-remote="wizard-modal"] .zr-wizard-peerStrip[data-active="false"] {
  opacity: 0;
  transform: translateX(var(--zr-peer-layer-shift));
  pointer-events: none;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerFull {
  box-sizing: border-box;
  position: absolute;
  inset-block-start: 0;
  width: 88cqi;
  padding: clamp(14px, 2.4vw, 18px);
}
[data-zen-remote="wizard-modal"] [data-side="official"] .zr-wizard-peerFull {
  left: 0;
}
[data-zen-remote="wizard-modal"] [data-side="self-hosted"] .zr-wizard-peerFull {
  right: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerFull[data-active="true"] {
  position: relative;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="true"] .zr-wizard-peerFull {
  width: 100cqi;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStrip {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 10px 6px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  border: 0;
  cursor: pointer;
  font: inherit;
  font-size: 12px;
  line-height: 1.25;
  text-align: center;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStrip:hover:not(:disabled) {
  color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStrip:focus-visible {
  outline: 2px solid var(--dsw-alias-label-primary);
  outline-offset: -3px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerChevron {
  box-sizing: border-box;
  display: grid;
  place-items: center;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  flex: none;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStripLabel {
  font-weight: 600;
  white-space: normal;
  overflow-wrap: break-word;
  text-align: center;
  line-height: 1.25;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStripLabelShort {
  display: none;
  font-weight: 600;
  white-space: nowrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerStripCaption {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard-modal"] [data-side="self-hosted"] .zr-wizard-peerStripCaption {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerCardHead {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerTitleGroup {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerTitleGroup h2 {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  margin: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerBadge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-miniSteps {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-miniStep {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-tertiary);
  background: transparent;
}
[data-zen-remote="wizard-modal"] .zr-wizard-miniStep[data-active="true"] {
  color: var(--dsw-alias-label-primary);
  border-color: var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  font-weight: 600;
}
[data-zen-remote="wizard-modal"] .zr-wizard-miniStep[data-done="true"] {
  color: var(--zr-success-fg);
  border-color: var(--zr-success-border);
  background: var(--zr-success-bg);
}
[data-zen-remote="wizard-modal"] .zr-wizard-textarea {
  height: auto;
  min-height: 58px;
  padding: 8px 10px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.45;
  resize: vertical;
}
[data-zen-remote="wizard-modal"] .zr-wizard-manualGrid {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-fieldGrid2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-inlineLinks {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  font-size: 12px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-inlineLinks a {
  color: var(--dsw-alias-state-info-primary, #2563eb);
  text-decoration: none;
  font-weight: 500;
}
[data-zen-remote="wizard-modal"] .zr-wizard-inlineLinks a:hover {
  text-decoration: underline;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerPane .zr-wizard-btn {
  white-space: normal;
  max-width: 100%;
}
[data-zen-remote="wizard-modal"] a.zr-wizard-btn {
  text-decoration: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerPane .zr-wizard-row {
  flex-wrap: wrap;
}
@keyframes zr-wizard-spin {
  to { transform: rotate(360deg); }
}
[data-zen-remote="wizard-modal"] .zr-wizard-spinner {
  box-sizing: border-box;
  width: 13px;
  height: 13px;
  border-radius: 9999px;
  border: 1.5px solid color-mix(in srgb, currentColor 28%, transparent);
  border-top-color: currentColor;
  display: inline-block;
  flex: none;
  animation: zr-wizard-spin 700ms linear infinite;
}
[data-zen-remote="wizard-modal"] .zr-wizard-codeBlock {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 18px;
  font-weight: 700;
  letter-spacing: 0.14em;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-accountBar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  font-size: 12.5px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-accountInfo {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  color: var(--dsw-alias-label-primary);
  font-weight: 500;
}
[data-zen-remote="wizard-modal"] .zr-wizard-liveDot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--zr-success-solid);
  flex: none;
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkHeader {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkHeader h3 {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-createPanel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  cursor: pointer;
  transition: border-color 120ms ease, box-shadow 120ms ease;
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkCard:hover {
  border-color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkCard[data-selected="true"] {
  border: 2px solid var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkCardHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkNameBtn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  background: none;
  border: 0;
  padding: 0;
  font: inherit;
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  text-align: left;
  cursor: pointer;
}
[data-zen-remote="wizard-modal"] .zr-wizard-networkMeta {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary);
  padding-left: 22px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-probeBox {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-probeHead {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-probeTitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-probeSummary {
  font-size: 12px;
  color: var(--zr-success-fg);
  font-weight: 600;
}
[data-zen-remote="wizard-modal"] .zr-wizard-probeNote {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  list-style: none;
  margin: 0;
  padding: 0;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChips li {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChips[data-interactive="true"] li {
  padding: 0;
  border: 0;
  background: transparent;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-secondary);
  font: inherit;
  font-size: 12px;
  line-height: 1.25;
  cursor: pointer;
  transition: border-color 120ms ease, color 120ms ease, background 120ms ease;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn:hover:not(:disabled) {
  border-color: var(--dsw-alias-label-secondary);
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn:focus-visible {
  outline: 2px solid var(--dsw-alias-label-primary);
  outline-offset: 1px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn[data-recommended="true"] {
  border-color: var(--zr-success-border);
  color: var(--zr-success-fg);
  background: var(--zr-success-bg);
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn[data-selected="true"] {
  border: 2px solid var(--dsw-alias-label-primary);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn[data-selected="true"][data-recommended="true"] {
  border-color: var(--zr-success-solid);
  color: var(--zr-success-fg);
  background: var(--zr-success-bg);
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChipBtn:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
[data-zen-remote="wizard-modal"] .zr-wizard-relayChips li[data-recommended="true"] {
  border-color: var(--zr-success-border);
  color: var(--zr-success-fg);
  background: var(--zr-success-bg);
  font-weight: 600;
}
[data-zen-remote="wizard-modal"] .zr-wizard-monoInput {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerSuccess {
  display: flex;
  align-items: center;
  gap: 8px;
  border: 1px solid var(--zr-success-border);
  color: var(--zr-success-fg);
  background: var(--zr-success-bg);
  border-radius: 8px;
  padding: 10px 12px;
  font-size: 13px;
  font-weight: 600;
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusCards {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusCard {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusLabel {
  font-size: 11px;
  font-weight: 500;
  color: var(--dsw-alias-label-tertiary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusValue {
  font-size: 13px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
  font-variant-numeric: tabular-nums;
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusDetails {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 8px;
  padding: 8px 12px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusDetails summary {
  cursor: pointer;
  font-weight: 500;
  color: var(--dsw-alias-label-primary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusDetailsBody {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-statusDetailsBody code {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
  color: var(--dsw-alias-label-primary);
}
@media (max-width: 560px) {
  [data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"] {
    block-size: auto;
    min-block-size: 210px;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-focused="false"] .zr-wizard-peerFull {
    height: auto;
    overflow-y: visible;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerSplit {
    grid-template-columns: minmax(0, 1fr) 52px;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerSplit[data-self-hosted="true"] {
    grid-template-columns: 52px minmax(0, 1fr);
  }
}
@media (max-width: 480px) {
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-stepItem {
    flex-direction: column;
    gap: 4px;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerStripLabel,
  [data-zen-remote="wizard-modal"] [data-side="official"] .zr-wizard-peerStripCaption {
    display: none;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerStripLabelShort,
  [data-zen-remote="wizard-modal"] .zr-wizard-peerStripCaption {
    display: block;
    max-width: 100%;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerStrip {
    padding-inline: 2px;
    font-size: 10px;
  }
  [data-zen-remote="wizard-modal"] [data-side="official"] .zr-wizard-peerStripLabelShort {
    font-size: 9px;
    white-space: nowrap;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-networkGrid,
  [data-zen-remote="wizard-modal"] .zr-wizard-fieldGrid2,
  [data-zen-remote="wizard-modal"] .zr-wizard-statusCards {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-zen-remote="wizard-modal"] .zr-wizard-peerSplit,
  [data-zen-remote="wizard-modal"] .zr-wizard-peerDivider,
  [data-zen-remote="wizard-modal"] .zr-wizard-peerFull,
  [data-zen-remote="wizard-modal"] .zr-wizard-peerStrip {
    transition: none;
  }
}
[data-zen-remote="wizard"] .zr-wizard-pendingList {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 4px 0;
  padding: 0;
  list-style: none;
}
[data-zen-remote="wizard"] .zr-wizard-pendingItem {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--zr-warn-border, rgba(217, 119, 6, 0.35));
  background: var(--zr-warn-bg, rgba(217, 119, 6, 0.08));
}
[data-zen-remote="wizard"] .zr-wizard-guidance {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
[data-zen-remote="wizard"] .zr-wizard-inlineCard {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
}
[data-zen-remote="wizard"] .zr-wizard-switchRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-top: 4px;
}
[data-zen-remote="wizard"] .zr-wizard-switchRow [role="switch"] {
  flex: none;
}
[data-zen-remote="wizard"] .zr-wizard-switchTitleRow {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-switchCard {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-switchCard[data-disabled="true"] {
  opacity: 0.65;
}
[data-zen-remote="wizard-modal"] .zr-wizard-bridgeSection {
  margin-top: 0;
  padding-top: 14px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advGroup {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advGroupHead {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advGroupTitle {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-secondary);
  margin: 0;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advGroupCard {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
  overflow: hidden;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advItem {
  padding: 11px 14px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advItem + .zr-wizard-advItem {
  border-top: 1px solid var(--dsw-alias-border-l2);
}
[data-zen-remote="wizard-modal"] .zr-wizard-advItem[data-disabled="true"] {
  opacity: 0.6;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advSwitchRow {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advSwitchRow [role="switch"] {
  flex: none;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advControlRow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advInput {
  width: 140px;
  max-width: 100%;
  font-variant-numeric: tabular-nums;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-advInput[data-invalid="true"] {
  border-color: var(--dsw-alias-state-error-primary, #d5304f);
}
[data-zen-remote="wizard-modal"] .zr-wizard-advSelect {
  height: 32px;
  font: inherit;
  font-size: 13px;
  padding: 0 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: var(--dsw-alias-label-primary);
  width: auto;
  min-width: 160px;
  max-width: 100%;
  box-sizing: border-box;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advError {
  font-size: 11.5px;
  color: var(--dsw-alias-state-error-primary, #d5304f);
  margin: 0;
  line-height: 1.4;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advEmpty {
  padding: 12px 14px;
  font-size: 12.5px;
  color: var(--dsw-alias-label-tertiary);
  margin: 0;
}
[data-zen-remote="wizard"] .zr-wizard-urlChip {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  color: var(--dsw-alias-label-primary);
  word-break: break-all;
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalCard {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  min-width: 0;
  transition: border-color 140ms ease, background 140ms ease;
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalCard:hover:not(:disabled) {
  border-color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalCard[data-selected="true"] {
  border: 2px solid var(--dsw-alias-label-primary);
  background: var(--dsw-alias-bg-layer-3, var(--dsw-alias-bg-module-platform));
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalCard:disabled {
  opacity: 0.6;
  cursor: not-allowed;
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalBadge {
  margin-left: auto;
  font-size: 11px;
  font-weight: 600;
  line-height: 16px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--dsw-alias-bg-layer-3, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-goalBadge[data-tone="primary"] {
  background: rgba(47, 85, 198, 0.14);
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)) 14%, transparent);
  color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)) 68%, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
}
[data-zen-remote="wizard-modal"] .zr-wizard-advancedDetails {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-layer-2, transparent);
}
[data-zen-remote="wizard-modal"] .zr-wizard-advancedDetails summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-label-secondary);
}
[data-zen-remote="wizard-modal"] .zr-wizard-advancedDetails[open] summary {
  color: var(--dsw-alias-label-primary);
  margin-bottom: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-advancedBody {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerHero {
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 10px;
  padding: 14px;
  background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-module-platform));
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-zen-remote="wizard"] .zr-wizard-peerHero .zr-wizard-pairPanel,
[data-zen-remote="wizard-modal"] .zr-wizard-peerHero .zr-wizard-pairPanel {
  padding: 0;
  border: none;
  border-radius: 0;
  background: transparent;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerHeroHead {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
[data-zen-remote="wizard-modal"] .zr-wizard-peerHeroTitle {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary);
}
@media (max-width: 560px) {
  [data-zen-remote="wizard-modal"] .zr-wizard-goalGrid {
    grid-template-columns: minmax(0, 1fr);
  }
}
@media (max-width: 767px) {
  [data-zen-remote="wizard-modal"],
  [data-zen-remote="wizard-card"] {
    box-sizing: border-box;
    padding: 16px;
    padding-top: calc(16px + var(--mnav-vvt, 0px));
    padding-bottom: calc(16px + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-modalDialog,
  [data-zen-remote="wizard-card"] .zr-wizard-cardPanel {
    box-sizing: border-box;
    max-height: calc(var(--mnav-vvh, 100dvh) - 32px);
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-modalDialog[data-peer-flow="true"] {
    max-height: calc(var(--mnav-vvh, 100dvh) - 32px);
  }
}
@media (max-height: 480px) and (orientation: landscape) {
  [data-zen-remote="wizard-modal"][data-peer-flow="true"] {
    padding: 6px;
    padding-top: calc(6px + var(--mnav-vvt, 0px));
    padding-bottom: calc(6px + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-modalDialog[data-peer-flow="true"] {
    max-height: calc(var(--mnav-vvh, 100dvh) - 12px);
  }
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-modalHeader,
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-stepper,
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-modalBody,
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-modalFooter {
    padding: 6px 12px;
  }
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-peerCard {
    padding: 8px 12px;
  }
  [data-zen-remote="wizard-modal"] [data-peer-flow="true"] .zr-wizard-peerSplitCard {
    padding: 0;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerFull {
    padding: 8px 12px;
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-peerCard .zr-wizard-formStack {
    gap: 6px;
  }
}
@media (max-width: 1023px) and (max-height: 480px) and (orientation: landscape) {
  [data-zen-remote="wizard-modal"] {
    box-sizing: border-box;
    padding: 6px;
    padding-top: calc(6px + var(--mnav-vvt, 0px));
    padding-bottom: calc(6px + max(0px, calc(100dvh - var(--mnav-vvt, 0px) - var(--mnav-vvh, 100dvh))));
  }
  [data-zen-remote="wizard-modal"] .zr-wizard-modalDialog {
    max-height: calc(var(--mnav-vvh, 100dvh) - 12px);
    overflow-y: auto;
  }
}
`
