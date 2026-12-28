import { CONVERSATION_HEADER } from '../compat/conversation-header.ts'
import {
  AUTO_RESUME_LEGACY_SELECTOR,
  AUTO_RESUME_PLUGIN_SELECTOR,
} from '../compat/host-contracts.ts'

// misc — split from the former mobile stylesheet (2026-08-16), order preserved.
// Do not reorder: styles/index.ts concatenates in this exact order.

export const MISC_CSS = `  /* ---------- hero spacing on mobile ---------- */
  [data-phase="hero"] [class$="_headline"] {
    line-height: 1.15 !important;
    margin-bottom: 0 !important;
  }
  [data-phase="hero"] [class$="_stack"] {
    gap: 0 !important;
  }

  /* ---------- composer dock: swap git branch chip with the todo card ----------
     The git-graph branch chip (conversation.input.dock, order 100) floats
     alone at the bottom-left above the input card, with a dead zone to its
     right; the full-width todo card (order 0) sits above it. Swap them so
     the chip reads as the stack's top row and the todo card fills the row
     above the composer. The dock container itself is display:contents
     (inline style) — its children are direct flex items of the composer
     stack, so order on the children is what reorders them. Only the chip
     needs an order change: -1 puts it before the todo card (order 0) and
     before the input card (order 0, later in DOM). The todo card must KEEP
     its order 0 — raising it past the input card's order 0 would drop it
     below the composer entirely (2026-08-16 regression, fixed). The queue
     strip (order 20) keeps hugging the input card. Desktop untouched (this
     block lives inside the max-width: 1023px media query). */
  [data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor] {
    order: -1 !important;
  }
  /* Mobile tap target + feedback for the branch chip (git-graph, 24px
     desktop spec). Two real-world problems: ① the chip is tiny and sits
     right above the expandable todo card — mis-taps land on the todo card;
     ② opening the popover waits for the host's /git/branches round-trip
     (~700ms on device) with zero feedback, so users tap again and toggle
     the popover closed. Enlarge the target, kill double-tap zoom delay,
     and give an instant pressed state so a tap reads as registered. */
  [data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor] [data-gitgraph-chip] {
    touch-action: manipulation !important;
    min-height: 34px !important;
    padding: 0 12px !important;
    font-size: 13px !important;
  }
  [data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor] [data-gitgraph-chip]:active {
    transform: scale(.96) !important;
    transition: transform .12s !important;
  }
  html:has(link[rel="manifest"]) [data-slot="shell.overlay"] [data-plugin="@deepseek-ai/dsh-experimental-inspector"] button[class$="_launcher"] {
    display: none !important;
  }
  [data-shell-overlay]:has([data-mobile-nav="home"][data-view="home"]) ${AUTO_RESUME_PLUGIN_SELECTOR} {
    display: none !important;
  }
  [data-shell-overlay]:has([data-mobile-nav="home"][data-view="home"]) ${AUTO_RESUME_LEGACY_SELECTOR} {
    display: none !important;
  }
  ${AUTO_RESUME_PLUGIN_SELECTOR} > section {
    top: calc(var(--mnav-sat, 0px) + var(--dsh-frame-chrome-top, 0px) + 64px) !important;
    right: 12px !important;
    left: 12px !important;
    width: auto !important;
    max-width: 340px !important;
    margin-left: auto !important;
    max-height: calc(100% - var(--mnav-sat, 0px) - var(--mnav-sab, 0px) - var(--dsh-frame-chrome-top, 0px) - 80px) !important;
    z-index: 25 !important;
  }
  ${AUTO_RESUME_LEGACY_SELECTOR} > section {
    top: calc(var(--mnav-sat, 0px) + var(--dsh-frame-chrome-top, 0px) + 64px) !important;
    right: 12px !important;
    left: 12px !important;
    width: auto !important;
    max-width: 340px !important;
    margin-left: auto !important;
    max-height: calc(100% - var(--mnav-sat, 0px) - var(--mnav-sab, 0px) - var(--dsh-frame-chrome-top, 0px) - 80px) !important;
    z-index: 25 !important;
  }
}

/* ---------- phone (<768px): DSH 0.2.2+ full-viewport Settings safe-area inset + Hero chips ---------- */
@media (max-width: 767px) {
  [data-shortcut-modal="settings"]:has(> [class$="_navTitle"]) {
    box-sizing: border-box !important;
    width: 100% !important;
    max-width: none !important;
    height: 100% !important;
    padding-top: var(--mnav-sat) !important;
    padding-bottom: var(--mnav-sab) !important;
    padding-left: env(safe-area-inset-left, 0px) !important;
    padding-right: env(safe-area-inset-right, 0px) !important;
  }

  [data-phase="hero"] :is([class*="_heroWorkspaceRow_"], [class$="_heroWorkspaceRow"], [class*="_heroWorkspaceRow "]) {
    flex-wrap: wrap !important;
    row-gap: 6px !important;
    column-gap: 6px !important;
    padding: 0 12px !important;
    align-items: center !important;
  }
  [data-phase="hero"] :is([class*="_heroOptions_"], [class$="_heroOptions"], [class*="_heroOptions "]) {
    flex: 1 1 auto !important;
    flex-wrap: wrap !important;
    gap: 6px !important;
    margin-left: 0 !important;
    max-width: 100% !important;
  }
  [data-phase="hero"] [data-forge-worktree] {
    flex-direction: row !important;
    flex-wrap: wrap !important;
    align-items: center !important;
    justify-content: flex-start !important;
    gap: 4px 6px !important;
    max-width: 100% !important;
  }
  [data-phase="hero"] [data-forge-worktree] [data-forge-current-branch],
  [data-phase="hero"] [data-forge-worktree] [data-forge-base-branch] {
    box-sizing: border-box !important;
    max-width: min(200px, 100%) !important;
  }
  [data-phase="hero"] [data-environment],
  [data-phase="hero"] [data-exec-host] {
    flex: 0 1 auto !important;
    min-width: 0 !important;
    max-width: 100% !important;
  }
  [data-phase="hero"] [data-environment] button,
  [data-phase="hero"] [data-exec-host] button {
    max-width: min(220px, 100%) !important;
    box-sizing: border-box !important;
  }
  [data-phase="hero"] [data-environment] button[data-selected],
  [data-phase="hero"] [data-exec-host] button[data-selected] {
    max-width: min(260px, 100%) !important;
  }
}

/* ---------- tablet / wide mobile: keep sheets from becoming full-width ----------
   Below 768px the near-full-width sheets are the right call for a phone.
   On wider but still sub-desktop viewports (foldables, tablet portrait,
   desktop-mode tall windows) the same full-bleed sheet leaves content
   clustered at the left edge with a large dead zone on the right. Cap and
   center the modal sheets and the aionui bottom sheets instead. */
@media (min-width: 768px) and (max-width: 1023px) {
  /* All modal dialogs: centered, never edge-to-edge. The settings sheet has
     a higher-specificity full-width rule above, so repeat its selector here
     to win; the generic export/other-modal rule is covered by the second
     selector. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):has([class$="_navList"]),
  [aria-modal="true"]:not(:has(> :first-child > :last-child > button)):not([data-zen-remote="ws-manage-modal"]):not([data-zen-remote="compact-dir-browser"]) {
    left: 0 !important;
    right: 0 !important;
    margin-left: auto !important;
    margin-right: auto !important;
    width: min(calc(100vw - 32px), 720px) !important;
    max-width: min(calc(100vw - 32px), 720px) !important;
  }
  [data-shortcut-modal="settings"]:has(> [class$="_navTitle"]) {
    max-height: min(800px, calc(100dvh - 24px - var(--mnav-sat) - var(--mnav-sab))) !important;
  }

  /* The dsh-web-ui explorer / preview bottom sheets: same treatment — keep
     the mobile bottom-sheet behavior, but stop them spanning the full width. */
  [data-aionui-explorer-col],
  [data-aionui-preview-col] {
    left: 0 !important;
    right: 0 !important;
    width: min(calc(100vw - 32px), 720px) !important;
    margin-left: auto !important;
    margin-right: auto !important;
  }

  /* Settings sections (e.g. Agent presets) often carry a desktop max-width
     (720px) that leaves a dead strip on the right once the sheet is capped to
     the same width; let them fill the sheet body instead. */
  [aria-modal="true"] [class$="_section"] {
    width: 100% !important;
    max-width: none !important;
  }
  ${CONVERSATION_HEADER} [data-session-panel-toggle] :is([class*="_title_"], [class$="_title"], [class*="_title "]) {
    display: none !important;
  }
  [data-phase] .md-table-wide table {
    width: max-content !important;
    max-width: max-content !important;
  }
  [data-phase] .md-table-wide th,
  [data-phase] .md-table-wide td {
    max-width: min(30vw, 320px) !important;
    min-width: 100px !important;
  }
}

/* ---------- desktop: the mobile controls must never appear ---------- */

@media (min-width: 1024px) {
  [data-mobile-nav="toggle"],
  [data-mobile-nav="files"],
  [data-mobile-nav="fab"],
  [data-mobile-nav="backdrop"],
  [data-mobile-nav="session-log"],
  [data-mobile-nav="explorer"],
  [data-mobile-nav="drawer-actions"] {
    display: none !important;
  }
}

/* ---------- tablet standalone PWA: pay the safe area above 1023px ---------- */
/* An upstream viewport-fit=cover can extend the page under system bars.
   The frame marker and padding in layout.css apply only at <=1023px.
   A wide tablet's home-screen PWA — iPad landscape, the
   12.9"/13" iPad portrait at exactly 1024, Android tablets — therefore
   painted under the status bar with nothing paying the inset: the top row
   of controls sat in the system area and was hard to tap.

   Anchor: the official AppFrame (ui-layout AppFrame.tsx) is the direct
   parent of the [data-shell-overlay] layer — the same element
   MobileNavOverlay's findFrame() resolves — and the frame already pads
   ITSELF for the Windows titlebar (padding-top: --dsh-windows-titlebar-height
   in AppFrame.module.css), so padding the frame is the host's own pattern
   for system bars.

   Structural no-op everywhere else, by construction:
   - display-mode: standalone matches only an installed PWA; desktop
     browsers report browser.
   - The Electron app never receives this stylesheet at all (the
     isDesktopShell gate in client/index.tsx) and never gets cover.
   - env() insets are hard 0 in every desktop browser, so even a browser
     that somehow matched the media query computes 0px padding; on iPads
     the bottom inset is 0 too (no home indicator) — the bottom line only
     ever pays out on Android tablets with a gesture/nav bar.
   box-sizing is load-bearing (the S2.1 lesson, see the frame rule in
   layout.css): the official frame is height:100% content-box, and padding
   without border-box would grow it past the viewport instead of reserving
   the strip. Pinned by test/mobile-css-contracts.test.mjs. */
@media (min-width: 1024px) and (display-mode: standalone) {
  :has(> [data-shell-overlay]) {
    box-sizing: border-box !important;
    padding-top: var(--mnav-sat) !important;
    padding-bottom: var(--mnav-sab) !important;
  }
}
`
