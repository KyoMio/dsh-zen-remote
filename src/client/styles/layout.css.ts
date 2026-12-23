import { CONVERSATION_HEADER } from '../compat/conversation-header.ts'

// layout — split from the former mobile stylesheet (2026-08-16), order preserved.
// Do not reorder: styles/index.ts concatenates in this exact order.

export const LAYOUT_CSS = `/* ---------- mobile-only layout ---------- */

@media (max-width: 1023px) {
  /* --- Phone chrome ---
     The system status bar stays visible (no fullscreen). Two adjustments
     make it behave:
     - touch-action: manipulation kills double-tap-to-zoom (and the 300ms
       tap delay) while keeping pan and pinch zoom; the client also
       suppresses legacy-iOS gesturestart as a fallback.
     - The frame clears any top safe area the browser reports. With the
       standard viewport already below the status bar the inset is 0. */
  html,
  body {
    touch-action: manipulation !important;
  }

  /* AppFrame: the drawer takes the sidebar column out of grid flow, so the
     remaining in-flow items (center, details) land in tracks 1..2: give the
     center every pixel and keep the details track at zero. The top padding
     clears the status bar / notch for every in-flow surface (session header,
     messages, composer); the absolutely-positioned drawer is unaffected (its
     containing block is the frame's padding box, i.e. still the frame top). */
  /* box-sizing: border-box is load-bearing (S2.1, 2026-08-17). The official
     frame carries height: 100% with the default content-box, so the
     safe-area padding ADDED 54px to its height instead of taking 54px out
     of the content area: the frame grew past the viewport, the document
     became scrollable by exactly the inset, and the very first scroll put
     the header right back under the notch — measured with
     ?mobile-nav-inset=54 (frame 898px tall inside an 844px root, html at
     y=-54). Invisible on every desktop browser because the inset is 0
     there, which is how it shipped. */
  [data-mobile-nav="frame"] {
    position: relative !important;
    box-sizing: border-box !important;
    grid-template-columns: minmax(0, 1fr) 0 0 !important;
    padding-top: var(--mnav-sat) !important;
  }

  /* DSH 0.2.2-rc.1+: AppFrame pins centerCol to grid-area: 1/2 (column 2,
     which is 0px wide in our 1-column mobile grid) and inserts a
     [data-sidebar-mask] div before sidebarCol when viewport < 768. Pin
     centerCol to column 1 so it fills the 1fr track, hide the host mask
     (MobileNavOverlay renders its own backdrop on tablet, and MobileHome
     replaces the drawer on phone), and match sidebarCol by its stable class
     suffix alongside :first-child. */
  [data-mobile-nav="frame"] > [class$="_centerCol"] {
    grid-area: 1 / 1 !important;
  }
  [data-mobile-nav="frame"] > [data-sidebar-mask] {
    display: none !important;
  }

  /* The sidebar column (first grid child) becomes a left drawer. The drawer
     hugs the sidebar content exactly (the wide sidebar carries an inline
     width, ~280px): a fixed 92vw box would leave a white strip where the
     container background shows beside the content.
     Closed state: translateX(-110%) — more than -100% of the max-content
     width — guarantees the whole drawer (and its shadow, had it one) leaves
     the viewport. A mere -100% leaves a sliver on screen; -105% (as used
     before) left 14px of the drawer plus a long 32px-blur shadow gradient
     visible along the left edge of the main UI. No box-shadow at all: the
     dimmed backdrop already separates drawer from content. */
  [data-mobile-nav="frame"] > :first-child,
  [data-mobile-nav="frame"] > [class$="_sidebarCol"] {
    position: absolute !important;
    inset: 0 auto 0 0 !important;
    width: max-content !important;
    max-width: 92vw !important;
    z-index: 40 !important;
    transform: translateX(-110%);
    transition: transform .28s var(--ds-ease-in-out, ease-in-out);
    background: var(--dsw-alias-bg-base, #ffffff);
    /* Keep the drawer's own content below the status bar / notch: the drawer
       spans the full frame height (its absolute containing block is the
       frame's padding box, so the frame's own safe-area padding does NOT
       reach it). The drawer background paints the status-bar strip, which
       the client's theme-color meta matches, so the strip reads seamless. */
    padding-top: var(--mnav-sat) !important;
    /* Kill the official sidebarCol right border: with the backdrop the edge
       reads cleanly, and the settings dialog (width:100% of this box) stays
       pixel-flush with the drawer. */
    border-right: none !important;
  }

  /* The official right sidebar (DSH 0.1.5+) in its full-screen mode — the
     one the phone's header sidebar button opens (sidebar-panels.ts). The
     host promotes the panel to position:fixed; inset:0 there, so exactly
     like the drawer above it escapes the frame's safe-area padding and its
     tab strip + chrome buttons landed under the status bar (real-device
     report, 2026-09-21). Both insets: the status bar / notch on top, the
     home indicator at the bottom. Padding, no box-sizing change: fixed
     with both top and bottom set resolves its used height from the
     containing block minus padding (CSS 2.1 10.6.4), so the content box
     shrinks by itself — the same reasoning the legacy better-sidebar panel
     rule in compat.css.ts spells out. \`fullscreen\` is the host's own
     attribute value (\`push\` while docked, dsh-client-ui-sidebar-right), so
     the docked panel is untouched; a manual full-screen on desktop is
     outside this media block anyway. Verify with ?mobile-nav-inset=54,34 —
     env() is 0 in every desktop browser. */
  [data-sidebar-right-panel="fullscreen"] {
    padding-top: var(--mnav-sat) !important;
    padding-bottom: var(--mnav-sab) !important;
  }
  /* Right sidebar start/guide page (dsh-client-ui-sidebar-right GuideBody):
     the host sets .Dv5QdW_tabBody { height: 100%; overflow: hidden } and
     .F6Huca_guide { min-height: 100%; justify-content: center } with no
     overflow-y. When many tab entries are registered (e.g. better-sidebar +
     plugins), the centered flex column overflows equally out the top and
     bottom of the locked 100%-height box — clipping the leading entries
     ("文件", "Git") above y=0 with no way to scroll. Make the guide itself
     the scroll container and replace justify-content:center with auto
     margins on the first item and ::after so short lists stay centered
     while long lists start cleanly at the top and scroll end-to-end. */
  [data-sidebar-right-guide] {
    flex: 1 1 0 !important;
    min-height: 0 !important;
    justify-content: flex-start !important;
    overflow-y: auto !important;
    -webkit-overflow-scrolling: touch;
    padding-top: 24px !important;
    padding-bottom: 24px !important;
  }
  [data-sidebar-right-guide] > :first-child {
    margin-top: auto !important;
  }
  [data-sidebar-right-guide]::after {
    margin-bottom: auto !important;
  }

  /* Expanded state (frame without data-sidebar-collapsed) slides the drawer in.
     The open state must be transform:none — NOT translateX(0): an identity
     transform still makes the drawer the containing block for fixed-position
     descendants (the settings dialog's .VOzbGW_overlay is portaled into the
     sidebar DOM). With the identity transform the wide settings sheet
     (100vw-16) overflows the 280px drawer, the dialog's focus scrolls the
     overflow:hidden drawer to scrollLeft=102, and every static child (plus the
     fixed overlay) shifts 102px off-screen. With transform:none the overlay is
     viewport-anchored: it dims the full screen and the sheet sits at left:8. */
  [data-mobile-nav="frame"]:not([data-sidebar-collapsed]) > :first-child,
  [data-mobile-nav="frame"]:not([data-sidebar-collapsed]) > [class$="_sidebarCol"] {
    transform: none !important;
  }

  /* Drag handles are useless on touch and would float over the drawer. */
  [data-side="sidebar"],
  [data-side="details"],
  [data-width-handle] {
    display: none !important;
  }

  /* The desktop conversation root uses overflow:hidden, which still creates
     a programmatic scroll container on touch. Clip both axes so focus or a
     right-edge tap can never shift the active conversation off-screen. */
  [class$="_root"][data-phase="active"] {
    overflow: clip !important;
  }

  /* --- Conversation text on mobile ---
     The official message flow keeps desktop's 32px side gutters and 16px
     type. On a phone: shrink the type a notch and widen the lines by
     trimming the gutters (the sidebar drawer list keeps its size). The
     flow's scroll container is the only _scroll element holding markdown
     <p> paragraphs — the composer's own scroll (textarea) is excluded
     via :has(p). */
  /* The official main scroll body reserves scrollbar-gutter for desktop
     scrollbars (8px), which shoves every column off-center on a phone.
     Classic desktop scrollbars (Edge/Chrome) also occupy ~8-17px in a
     phone-sized viewport, shifting the column further. Mobile scrolling
     is touch/wheel, so remove the scrollbar entirely on phones: the
     column is then exactly centered in every browser. */
  [data-phase] [class$="_scrollBody"] {
    scrollbar-gutter: auto !important;
    scrollbar-width: none !important;
  }
  [data-phase] [class$="_scrollBody"]::-webkit-scrollbar {
    display: none !important;
    width: 0 !important;
    height: 0 !important;
  }
  /* Message action rows (copy / run-time badges) can overflow the right
     edge on narrow screens — keep them inside the message width. Exclude the
     presented-file subtree: its card owns an _actions slot inside
     [data-presented-file] and must keep the host layout. */
  [data-phase] [class$="_actions"]:not([data-presented-file] *) {
    overflow: hidden !important;
  }
  /* The 24h clock ("18:06" / "MM-DD 18:06") is a fixed-size item: it must
     never be the thing that shrinks. DSH 0.2.x wraps it with the usage
     button in an inline-flex _endInfo (min-width: 0), so a shrinkable
     time (the old flex: 0 1 auto + min-width: 0) got squeezed inside that
     non-wrapping box and "18:06" broke into two lines. flex: none pins its
     width; the turn-tail rules in content.css.ts let _endInfo wrap as a
     whole instead. */
  [data-phase] [class$="_actions"]:not([data-presented-file] *) [class$="_timeEnd"] {
    flex: none !important;
    white-space: nowrap !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
  }

  [data-phase] [class$="_scroll"]:has(p) {
    padding-left: 20px !important;
    padding-right: 20px !important;
    font-size: 15px !important;
  }
  /* The official markdown styles set an explicit 16px on paragraphs and
     list items, so the container's inherited 15px is not enough. User
     messages render their text in a div whose class carries _text_
     (16px too) — cover it as well. */
  [data-phase] [class$="_scroll"]:has(p) p,
  [data-phase] [class$="_scroll"]:has(p) li,
  [data-phase] [class$="_scroll"]:has(p) :is([class*="_text_"], [class$="_text"], [class*="_text "]) {
    font-size: 15px !important;
  }

  /* Markdown tables: the official table uses width:max-content, so on a phone
     it hugs the content and leaves dead space beside/inside the table. Force
     the table to fill the message column and let the table wrapper handle
     overflow if a cell is genuinely too wide. */
  [data-phase] table {
    width: 100% !important;
    max-width: 100% !important;
  }
  [data-phase] th,
  [data-phase] td {
    max-width: none !important;
    min-width: 0 !important;
  }

  /* User bubbles: the official stack is capped at min(525px, 82%), which on a
     phone leaves a large blank strip on the left and pushes the bubble high.
     On mobile let the user message fill the same full width as assistant
     messages (the bubble background then spans the whole message column). */
  [data-phase] [class$="_userStack"],
  [data-phase] [class$="_userStack"] [class$="_bubble"] {
    box-sizing: border-box !important;
    width: fit-content !important;
    max-width: 100% !important;
  }

  /* --- Session header on mobile ---
     Layout goal: [toggle] [session title] [mode badge] in a row, with the
     Session log capsule removed from the header (relocated to the drawer
     footer). The question composer also has a header and _headerActions
     under the same data-phase. Scope the reflow to the navigation slot. */
  ${CONVERSATION_HEADER} {
    padding-right: 12px !important;
  }
  /* Give the title row a lane clear of the absolutely-placed toggle, then
     balance the header: with header padding-right 12px, a 20px left
     padding puts the title's geometric center exactly on the viewport
     center (measured 195/195 at 390px). */
  ${CONVERSATION_HEADER} > :first-child {
    padding-left: 20px !important;
  }
  /* The directory toggle sits at the far left of the header (the header
     is position:relative; the data-slot wrappers are display:contents). */
  [data-mobile-nav="toggle"] {
    position: absolute !important;
    left: 8px !important;
    top: 12px !important;
    z-index: 2 !important;
  }
  /* The Files action stays in-flow inside headerActions. On mobile headerActions
     does not expand to fill the row: it is pushed to the right edge and keeps
     its content size, so [mode] [subagent/jobs] [files] sit close together
     with the normal 8px gaps — compact, no artificial blank columns. Explicit
     flex order keeps Files rightmost regardless of DOM order. */
  [data-mobile-nav="files"] {
    position: static !important;
    left: auto !important;
    right: auto !important;
    top: auto !important;
    z-index: auto !important;
  }
  ${CONVERSATION_HEADER} [class$="_headerActions"] {
    flex: 0 1 auto !important;
    min-width: 0 !important;
    margin-left: auto !important;
    justify-content: flex-end !important;
  }
  /* The session title/crumb must yield space on mobile so the mode label and
     subagent cluster are not squeezed to a single letter. Cap it at ~24vw and
     let it truncate with ellipsis. */
  ${CONVERSATION_HEADER} [class$="_crumbs"] {
    flex: 0 1 auto !important;
    min-width: 0 !important;
    max-width: 24vw !important;
  }
  /* Mode label (AgentPresetLabel): the official pill uses inline-flex, whose
     direct text node is only clipped — no ellipsis. Convert the pill to a
     block container, keep its icon absolutely positioned on the left, and let
     it size naturally up to 42vw so the mode name stays readable while the
     subagent/Files cluster still fits on a phone. */
  ${CONVERSATION_HEADER} [class$="_label"]:has(> svg) {
    order: 1 !important;
    flex: 0 1 auto !important;
    min-width: 0 !important;
    max-width: 42vw !important;
    display: block !important;
    position: relative !important;
    box-sizing: border-box !important;
    padding-left: 18px !important;
    padding-right: 2px !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
    white-space: nowrap !important;
  }
  ${CONVERSATION_HEADER} [class$="_label"]:has(> svg) > svg {
    position: absolute !important;
    left: 0 !important;
    top: 50% !important;
    transform: translateY(-50%) !important;
  }
  /* Subagent/jobs helpers: keep their triggers on one line and never let the
     row grow artificial empty space. */
  ${CONVERSATION_HEADER} [class$="_root"]:has(> button[class$="_trigger"]) {
    order: 2 !important;
    flex: 0 0 auto !important;
    min-width: max-content !important;
    max-width: none !important;
    white-space: nowrap !important;
    /* On mobile the popover is anchored to the header (viewport-width
       containing block) instead of the trigger, so a small left inset keeps it
       fully on screen and never clips the tree's status dots. */
    position: static !important;
  }
  ${CONVERSATION_HEADER} [class$="_root"]:has(> button[class$="_trigger"]) > button,
  ${CONVERSATION_HEADER} [class$="_root"]:has(> button[class$="_trigger"]) > button * {
    white-space: nowrap !important;
  }
  ${CONVERSATION_HEADER} [data-mobile-nav="files"] {
    order: 3 !important;
    flex: 0 0 auto !important;
  }
  /* Session log download: gone from the header row on mobile (the utilities
     seat holds only the session-log-export capsule). */
  ${CONVERSATION_HEADER} > :first-child > :last-child {
    display: none !important;
  }

  /* --- Header popovers on mobile (dsh-client-ui-jobs / dsh-client-ui-subagent) ---
     The official entries sit in the session header actions. Their popovers
     are anchored to the trigger's LEFT edge (left: 0), so from a right-edge
     trigger the 336px panel spills past the viewport. Re-anchor them to the
     trigger's right edge instead. The popover classes are hashed CSS-module
     names, so target them by the stable _menu suffix inside the header. */
  /* Header popovers on mobile: anchor to the left edge with a small inset and
     clamp the width, instead of right-aligning to a trigger near the right
     edge (which pushed the panel left off-screen and clipped the status dots).
     Also cap the height so the panel does not run into the composer/task bar. */
  ${CONVERSATION_HEADER} [class$="_menu"] {
    left: 8px !important;
    right: auto !important;
    width: min(336px, calc(100vw - 16px)) !important;
    max-width: none !important;
    max-height: min(420px, calc(100dvh - 120px)) !important;
  }
  /* --- Settings dialog on mobile ---
     Desktop: 800px two-column flex (188px nav + content). Mobile: a
     near-full-width sheet — nav tabs wrap into rows on top, option rows
     stay horizontal (title+description left, control right). Structural
     selectors are scoped to the unique aria-modal dialog; every
     settings-specific rule is gated with
     :has(> :first-child > :last-child > button) — the settings nav tab
     list holds <button> tabs, so the transient export dialog (the same
     primitives Modal, header(title+close)+description+body) keeps its
     official centered card layout. Requires :has() support
     (Chromium 105+, 2022).

     The directory picker (dsh-client-ui-directory-picker-browse) must be
     excluded too: its footer bar holds <button> children AND its breadcrumb
     trail (role="navigation") — which the role gate relies on to exclude
     it — is REPLACED by the path input in edit mode (pencil button), so
     without the ZuhsRW exclusion clicking the pencil would suddenly match
     this sheet rule: the dialog jumps to the top of the screen, the header
     (with the path input) is hidden by the > :first-child > :first-child
     display:none rule below, and the user can no longer type a path
     (issue #12, 2026-08-16). The picker family keeps the official layout
     on mobile in every mode. */
  /* DSH 0.2.1-rc.2 renders this dialog as a body PORTAL
     (body > overlay > panel), so the placement below must key off the nav
     list the panel owns, not off a guessed child depth: that is both the
     stable "this is the settings sheet" anchor and the reason the safe-area
     offset below still applies inside the portal (the constants live on
     :root, so they cross the portal boundary). The bottom inset is
     subtracted too — a tall panel must not run under the home indicator. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])):has([class$="_navList"]) {
    position: absolute !important;
    left: 8px !important;
    /* Fixed top (no translateY): a transform on the panel combined with the
       panel overflowing the max-content drawer shifts the fixed overlay's
       coordinate frame, dragging the whole sidebar content off-screen. The
       safe-area inset keeps the sheet below the status bar / notch. */
    top: calc(var(--mnav-sat) + var(--mnav-vvt, 0px) + 12px) !important;
    width: calc(100vw - 16px) !important;
    max-width: calc(100vw - 16px) !important;
    /* Height follows the content (no dead space under a short page); it
       caps at the visual viewport height minus margins and safe-area insets
       (falling back to 100dvh / 100vh) and the options area scrolls only then. */
    height: auto !important;
    max-height: min(800px, calc(100vh - 24px - var(--mnav-sat) - var(--mnav-sab))) !important;
    max-height: min(800px, calc(100dvh - 24px - var(--mnav-sat) - var(--mnav-sab))) !important;
    max-height: min(800px, calc(var(--mnav-vvh, 100dvh) - 24px - var(--mnav-sat) - var(--mnav-sab))) !important;
    flex-direction: column !important;
    border-radius: 14px !important;
    animation: dsh-mobile-nav-sheet-in .22s var(--ds-ease-out, ease-in-out);
  }
  /* The settings sheet's dimmed mask fades in with the panel (the mask is
     the first child of the overlay that directly contains the sheet). */
  :has(> [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"]))) > :first-child {
    animation: dsh-mobile-nav-fade .18s var(--ds-ease-out, ease-in-out);
  }
  @media (prefers-reduced-motion: reduce) {
    [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])),
    :has(> [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"]))) > :first-child {
      animation: none !important;
    }
  }
  /* The export dialog (not the settings sheet) must never overflow the
     viewport: the official centered card can be wider than 390px.
     :not([data-mobile-nav="info-sheet"]) (S4, 2026-08-17): the session-info
     sheet also carries role="dialog" aria-modal="true" (correct a11y
     semantics for a bottom sheet with a scrim) and has no button as its
     first-child's last-child, so without this exclusion it silently matched
     this generic selector too — measured 358px (100vw-32px) instead of the
     374px its own left:8px/right:8px margins specify. Same category of bug
     as the ZuhsRW directory-picker collision below; same fix shape.
     :not([data-mobile-nav="share-range-sheet"]) (share-image, 2026-09-10):
     the share range picker rides the same role="dialog" aria-modal bottom
     -sheet shape and the same margins, so it hit the identical clamp.
     :not([data-mobile-nav="home-sheet"]):not([data-mobile-nav="pwa-install-sheet"]):
     the phone workspace drawer and the PWA install guide are full-bleed
     bottom sheets too; the clamp shrank them to calc(100vw - 32px). */
  [aria-modal="true"]:not(:has(> :first-child > :last-child > button)):not([data-mobile-nav="info-sheet"]):not([data-mobile-nav="share-range-sheet"]):not([data-mobile-nav="home-sheet"]):not([data-mobile-nav="pwa-install-sheet"]):not([data-shortcut-modal="settings"]) {
    max-width: calc(100vw - 32px) !important;
  }
  /* Nav bar: hide the "Settings" caption (redundant on a full-width sheet)
     and wrap the tab list so every tab is visible — a horizontal scroll cut
     the last tab ("Plugins") off with no affordance to scroll. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) > :first-child {
    width: 100% !important;
    flex-direction: row !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 10px 12px 8px !important;
  }
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) > :first-child > :first-child {
    display: none !important;
  }
  /* The tab list scrolls in the space left by the toolbar: the toolbar
     (config file + close) is reparented INTO this nav row by a client
     effect (MobileNavOverlay), so the tab list must be anchored by its
     class, NOT by :last-child (the reparented toolbar becomes the nav's
     new last child).

     2026-10-21 (DSH 0.2.1-rc.2): this rule used to declare
     "flex-wrap: wrap; overflow: visible" on top of the flex/min-width/gap
     above. Because it is one class-anchored compound selector with a much
     higher specificity than compat.css.ts's portal-scoped navList rule, it
     silently won the tie and the tab list wrapped into two rows — with the
     reparented ✕ vertically centred across both of them. Measured on a
     phone shell: the list was 86px tall (two rows) instead of one 40px row,
     and it scrolled nowhere. The wrap was a 2026-08-16 trade-off (show every
     tab, no hidden scroll cut-off); with the thin scrollbar affordance now
     in compat.css.ts the single scrolling row is the better trade, so the
     two declarations live there and this rule no longer contradicts them. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) > :first-child [class$="_navList"] {
    flex: 1 1 auto !important;
    min-width: 0 !important;
    flex-direction: row !important;
    gap: 6px !important;
  }
  /* Content toolbar (Open configuration file + close): grouped flush to
     the right edge, and reparented INTO the nav row on mobile so it shares
     one line with the tabs (user feedback 2026-08-16 — the toolbar's own
     row left a full-width dead gap under the tabs). Anchored by class: the
     header leaves the content subtree, so :first-child/:last-child anchors
     would now hit the options area. Children carry official auto-margins
     that would defeat flex-end, so neutralize them. The close button gets
     a round tappable base so it reads as its own control, not part of the
     outline button. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) [class$="_header"] {
    flex: 0 0 auto !important;
    justify-content: flex-end !important;
    align-items: center !important;
    gap: 8px !important;
    padding: 0 0 0 4px !important;
    min-height: 40px !important;
  }
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) [class$="_header"] > * {
    margin-left: 0 !important;
    margin-right: 0 !important;
  }
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) [class$="_header"] > :last-child {
    width: 32px !important;
    height: 32px !important;
    border-radius: 50% !important;
    display: inline-flex !important;
    align-items: center !important;
    justify-content: center !important;
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06)) !important;
  }
  /* The host grid collapses to one column below 360px of card space.
     Keep three equal buttons and stack just the icons on narrow phones. */
  [data-shortcut-modal="settings"] [class$="_cubeRow"] {
    grid-template-columns: repeat(3, minmax(0, 1fr)) !important;
    gap: 6px !important;
  }
  [data-shortcut-modal="settings"] [class$="_cubeRow"] > * {
    flex: 1 1 0 !important;
    flex-direction: row !important;
    align-items: center !important;
    justify-content: center !important;
    gap: 4px !important;
    padding: 10px 3px !important;
    min-height: 0 !important;
  }
  @media (max-width: 374px) {
    [data-shortcut-modal="settings"] [class$="_cubeRow"] > * {
      flex-direction: column !important;
    }
    [data-shortcut-modal="settings"] [class$="_navIcon"]:has(+ [class$="_navLabel"]) {
      display: none !important;
    }
  }
  /* Content: the options scroll area gets bottom breathing room so the last
     row never sits flush against the sheet's rounded corner. */
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) > :last-child {
    flex: 1 1 auto !important;
    min-height: 0 !important;
  }
  [aria-modal="true"]:has(> :first-child > :last-child > button):not(:has([role="navigation"])):not(:has([class*="ZuhsRW"])) > :last-child > :last-child {
    padding: 0 12px 24px !important;
  }
`
