import { CONVERSATION_HEADER } from '../compat/conversation-header.ts'
import {
  SESSION_PANEL_ASIDE,
  SUBAGENT_POPOVER_PORTAL_SELECTOR,
} from '../compat/host-contracts.ts'

// header — session-page header five-piece reflow (S2, 2026-08-17). Scoped
// entirely to (max-width: 767px) and appended LAST (after home.css.ts) so
// its rules win ties against the shared <=1023px block in layout.css.ts —
// same reasoning as home.css.ts: 768-1023px keeps the v1.0.0 drawer header
// untouched, >=1024px is a strict no-op.
//
// DOM this reflows (dsh-client-ui-conversation lib/client.js:6949-7009,
// verified live 2026-08-17 at 375px — class names below are the CURRENT
// hashed values, always targeted by suffix):
//   header                    ConversationSessionHeader root
//     div.titleRow
//       div.titleCluster        (official: a flex cluster; we flatten it)
//         nav.crumbs             breadcrumb chain, last segment = the title
//         div.headerActions      [data-slot="conversation.session.header.actions"]
//       div.headerUtilities    [data-slot="conversation.session.header.utilities"]
//       div.headerCorner       [data-conversation-header-corner]
//                               [data-slot="conversation.session.header.corner"]
//                               (DSH 0.1.5: the right sidebar's ExpandButton —
//                               hidden below, our workbench button routes to
//                               its controls instead)
//     div.tabs[role="tablist"]  Chat/Trajectory, only when there is >1 view
//                               (DSH <= 0.2.1-rc.2)
//     div.tabs                  DSH 0.2.1-rc.3: the row lost its role and
//       div.viewTabs[role="tablist"][data-conversation-tabs]
//       div.viewsMoreAnchor     "More conversation views" (…) menu launcher,
//                               present while conversation.session.header.
//                               views.actions has registrations (the web app
//                               ships dsh-client-ui-entry-customization)

export const HEADER_CSS = `/* ---------- session header five-piece reflow (< 768px) ---------- */

/* New elements render unconditionally (React does not know about media
   queries); default them to hidden so 768px+ never sees them, then
   re-enable inside the phone block below. Belt-and-braces alongside the
   scoped rules — mirrors the existing [data-mobile-nav="*"] desktop no-op
   list in misc.css.ts. */
[data-mobile-nav="header-back"],
[data-mobile-nav="header-subrow"],
[data-mobile-nav="header-viewrow"],
[data-mobile-nav="header-activity"],
[data-mobile-nav="header-info"],
[data-mobile-nav="header-workbench"],
[data-mobile-nav="status-bar-cap"],
/* The workbench close pill's default-hidden used to live in compat.css.ts —
   but EVERYTHING in layout/compat/misc sits inside one shared
   (max-width: 1023px) block (opened at the top of layout, closed at the end
   of misc), so that "top-level" rule silently never applied at >=1024 and
   the pill rendered as an unstyled button on desktop (2026-08-17 report).
   This file is appended after the shared block closes, so here it is truly
   global; the <=767px :has() show rule in compat overrides it with
   !important. */
[data-mobile-nav="better-sidebar-close"] {
  display: none;
}

@media (max-width: 767px) {
  :root {
    --mnav-header-height: 76px;
    --dsh-frame-overlay-top: calc(var(--mnav-sat) + 12px);
  }

  /* In standalone auto-fit the inset can be zero. WebKit samples a 2px
     band 4px from the edge, where the transparent shell overlay can cover
     the sticky bar. Keep that band solid without adding layout padding. */
  [data-mobile-nav="status-bar-cap"] {
    display: block;
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    height: var(--mnav-sat);
    background: var(--dsw-alias-bg-base, #ffffff);
    pointer-events: none;
    z-index: 35;
  }

  @media (display-mode: standalone) {
    [data-mobile-nav="status-bar-cap"] {
      min-height: 6px;
    }
  }

  /* The Files action targeted the dsh-web-ui-all (aionui) explorer sheet —
     a different, unrelated suite from the workbench entry this slice adds
     (dsh-better-sidebar). Hidden here only; 768-1023px keeps it exactly as
     v1.0.0 shipped it. */
  [data-mobile-nav="files"] {
    display: none !important;
  }

  /* --- three-column header: [back 92px] [title, truly centered] [utilities 92px] --- */
  /* The bottom padding is the view-switch row's seat: that row is
     position:absolute (see the bottom of this file — it renders two levels
     deep inside headerActions and can never be a grid item of titleRow), so
     without a reserve it would hang over the message list. 28px = its
     height. Unconditional rather than header:has([data-mobile-nav=
     "header-viewrow"]) on purpose: :has() is silently dropped by pre-105
     WebViews (see AGENTS.md) and a 28px overlap on the first message is a
     worse failure than 28px of empty band in the (never observed in
     practice) single-view session. Total header chrome: 48 + 28 = 76px.
     Left/right 8px (S2.1 report leftover, fixed in S4): the official header
     had zero horizontal padding, so the utilities button cluster's right
     edge sat flush against the screen edge (x=390 at 390px width, no
     margin). The 92px grid columns absorb this fine — they're fixed track
     widths, only the center 1fr column shrinks by 16px.
     AppFrame already insets the conversation's overflow-hidden root.
     A second inset here shifts the bar over the first messages. */
  ${CONVERSATION_HEADER} {
    position: sticky;
    top: 0;
    /* Above the scroller's plain and relative-positioned message content, so
       the ::after fade strip below actually paints over the messages sliding
       under it (positioned z-auto boxes otherwise win by DOM order — the
       scroller comes after the header). Deliberately tiny: the seat (7),
       scroll-to-bottom (8) and every overlay this plugin owns (30+) stay
       above. */
    z-index: 2;
    padding: 0 8px 28px !important;
    border-bottom: none !important;
    background: var(--dsw-alias-bg-base, #ffffff);
  }
  /* The conversation can stay active behind Home. Wait for the session
     view and anchor the fade to the navigation slot. The question card
     owns a separate header in the same phase. Mixing the base color down
     to zero alpha avoids a grey fringe in WebKit. */
  [data-mobile-view="session"] [data-phase="active"] ${CONVERSATION_HEADER}:not([class$="_headerBlank"])::after {
    content: '';
    position: absolute;
    left: 0;
    right: 0;
    top: 100% !important;
    bottom: auto !important;
    height: 20px !important;
    pointer-events: none;
    background: linear-gradient(to bottom, var(--dsw-alias-bg-base), color-mix(in srgb, var(--dsw-alias-bg-base) 0%, transparent)) !important;
  }
  /* grid-row: 1 on every item is load-bearing, not decoration (S2.1 fix for
     the "标题被挤下去" report). The three items are placed with explicit
     grid-column but arrive in DOM order crumbs(2) → headerActions(1) →
     headerUtilities(3): sparse auto-placement never moves its cursor
     backwards, so headerActions and headerUtilities were pushed onto an
     implicit SECOND row. Measured at 390px: row1 = crumbs 28px, row2 =
     back button 44px, titleRow = 72px with the title stuck at the top
     instead of centered. Pinning the row makes it one 48px band again. */
  ${CONVERSATION_HEADER} [class$="_titleRow"] {
    position: relative;
    /* UX-2 (2026-11-04): the host gives this row container-type: inline-size,
       which implies layout containment — making the row the containing block
       for every descendant position:fixed. That shifted every viewport
       coordinate effects/native-trigger-overlay.ts writes by the safe-area
       top and the row's horizontal padding. normal hands fixed descendants
       back to the viewport; the phone block owns this layout, so nothing
       scoped container queries against the row here. */
    container-type: normal !important;
    display: grid;
    grid-template-columns: 92px 1fr 92px;
    grid-template-rows: minmax(48px, auto);
    align-items: center;
    min-height: 48px;
    padding: 0 !important;
  }
  /* Flatten the official cluster so its two children (crumbs, headerActions)
     become direct grid items of titleRow instead of a nested flex box. */
  ${CONVERSATION_HEADER} [class$="_titleCluster"] {
    display: contents;
  }
  /* margin-left: 0 cancels layout.css.ts's shared <=1023px
     "margin-left: auto !important" on this exact selector (it pushed the
     Files button to the row's right edge in the old non-grid header;
     inside our grid column it instead shoves the back button 48px right of
     the column's start — the auto margin absorbs the leftover space
     between the button's content width and the 92px column). */
  ${CONVERSATION_HEADER} [class$="_headerActions"] {
    grid-column: 1;
    grid-row: 1;
    justify-self: start;
    margin-left: 0 !important;
    display: flex;
    align-items: center;
    min-width: 0;
  }
  /* layout.css.ts's shared <=1023px block hides this element outright
     (header > :first-child > :last-child { display: none !important },
     specificity (0,3,1) — v1.0.0 relocated the desktop Session-log capsule
     to the drawer footer on every narrow width). That selector is repeated
     here at equal specificity so the later source order wins the display
     property; the class-suffix selector alone (0,2,1) would silently lose. */
  ${CONVERSATION_HEADER} [class$="_headerUtilities"],
  ${CONVERSATION_HEADER} > :first-child > :last-child {
    grid-column: 3;
    grid-row: 1;
    justify-self: end;
    display: flex !important;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  /* justify-self: stretch (the grid default) so this fills the whole 1fr
     column as a definite-width box — center/center-content happens inside
     it. justify-self: center (tried first) sizes the item to its content
     with no automatic column cap, and the obvious fix — max-width: 100% —
     resolves against the WRONG box here (measured 93.6px at 390px, where
     the column is ~206px): the item's DOM parent (titleCluster) is
     display:contents, and percentage max-width does not reliably resolve
     through a boxless ancestor to the grid track. Stretching sidesteps the
     percentage entirely — but layout.css.ts's shared <=1023px block ALSO
     caps this exact selector at max-width: 24vw !important (93.6px at
     390px — the value this rule used to silently inherit once its own
     max-width was dropped in favor of stretch), so that must be reset to
     none here too. */
  ${CONVERSATION_HEADER} [class$="_crumbs"] {
    grid-column: 2;
    grid-row: 1;
    justify-self: stretch;
    max-width: none !important;
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 0;
    overflow: hidden;
  }
  /* Subagent sessions hide every ancestor crumb (UX-2, 2026-11-04 —
     supersedes the 2026-08-18 "keep ONE ancestor" rule). DSH 0.2.1 turned
     the parent crumb into a session-TREE popup trigger
     (…_switcherTrigger[aria-haspopup="tree"]) instead of a direct
     switch-back tap, and that popup is desktop geometry on the phone; the
     back button and the home stack stay the way back. Main sessions render
     a single span with no segs at all, so :not(:last-child) never matches
     there. */
  ${CONVERSATION_HEADER} [class$="_crumbSeg"]:not(:last-child) {
    display: none !important;
  }
  /* With the parent seg gone, the current seg's own leading "/" would
     dangle before the title; the dissolved trigger container's stray
     separator is covered by this same rule (its slot rules below hide it
     too). One blanket rule instead of per-segment cases. */
  ${CONVERSATION_HEADER} [class$="_crumbSep"] {
    display: none !important;
  }
  ${CONVERSATION_HEADER} [class$="_crumbSeg"]:last-child {
    display: flex;
    align-items: center;
    min-width: 0;
    max-width: 100%;
  }
  /* BOTH selectors are required: [class$=] matches the whole class
     ATTRIBUTE's suffix, and the current-session title button's attribute is
     "wSkVaW_crumb wSkVaW_crumbCurrent" — it ends in _crumbCurrent, so the _crumb
     suffix selector alone silently missed the one element that matters
     (measured live: the title stayed 14px while the rule sat in the bundle,
     2026-08-17). */
  ${CONVERSATION_HEADER} [class$="_crumb"],
  ${CONVERSATION_HEADER} [class$="_crumbCurrent"] {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
    max-width: 100%;
    /* Real-device feedback (2026-08-17): the session title read too small
       next to the enlarged header icons — 19px sits just under the home
       screen's 22px workspace title, keeping the two-level hierarchy. */
    font-size: 19px;
    font-weight: 600;
  }

  /* Running-status dot: no official element to reposition (the header
     renders only the crumb title, the two action slots, and the tablist —
     no status indicator), so this is the plan's documented fallback —
     read the data ourselves and draw it (effects/header-status.ts stamps
     data-mobile-nav-dot on the frame). A ::after on the title crumb keeps
     it truly inline with the (centered, truncated) text instead of a
     separately positioned box that would fight the centering math. */
  ${CONVERSATION_HEADER} [class$="_crumbCurrent"]::after {
    content: '';
    display: none;
    width: 6px;
    height: 6px;
    margin-left: 6px;
    border-radius: 50%;
    vertical-align: middle;
  }
  [data-mobile-nav="frame"][data-mobile-nav-dot] ${CONVERSATION_HEADER} [class$="_crumbCurrent"]::after {
    display: inline-block;
  }
  [data-mobile-nav="frame"][data-mobile-nav-dot="ongoing"] ${CONVERSATION_HEADER} [class$="_crumbCurrent"]::after {
    background: var(--dsw-alias-state-business-primary, #4f6ef7);
  }
  [data-mobile-nav="frame"][data-mobile-nav-dot="warning"] ${CONVERSATION_HEADER} [class$="_crumbCurrent"]::after {
    background: var(--dsw-alias-state-warn-primary, #d97706);
  }
  [data-mobile-nav="frame"][data-mobile-nav-dot="done"] ${CONVERSATION_HEADER} [class$="_crumbCurrent"]::after {
    background: var(--dsw-alias-state-success-primary, #16a34a);
  }

  /* Everything else the official header puts in these two list slots — the
     agent-preset mode badge, the jobs/subagent trigger, the desktop
     Session-log download capsule, and this plugin's own legacy directory
     toggle — is the "不常驻" set the design defers to the S4 info card.
     Scoped by the slots' own [data-slot] wrapper (a stable, non-hashed
     contract marker) rather than enumerating each registrant, so a future
     third-party header action is hidden by default too. */
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] > :not([data-slot-item]),
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] > [data-slot-item] > *,
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.utilities"] > :not([data-slot-item]),
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.utilities"] > [data-slot-item] > *,
  ${CONVERSATION_HEADER} [class$="_headerUtilities"] > :not([data-slot="conversation.session.header.utilities"]) {
    display: none !important;
  }
  /* DSH 0.1.5's third titleRow child: the right sidebar's ExpandButton
     (dsh-client-ui-sidebar-right, slot conversation.session.header.corner
     inside div.headerCorner). Left alone it auto-placed into an implicit
     4th grid column at the screen's top-right corner — a second panel-left
     icon next to our Workbench button, reading as "the hidden official
     sidebar toggle is back" (reported 2026-09-11). The button itself is the
     one our sidebar control forwards to whenever the host has this panel
     (sidebar-panels.ts, official first since 2026-09-21 — better-sidebar
     0.19+ puts all its tabs in here), and a display:none button still
     receives synthetic .click() (the tablist precedent), so hiding it costs
     nothing. better-sidebar 0.19's own bottom-workbench toggle
     (\`[data-dsh-bottom-toggle]\`) registers into the utilities slot and is
     caught by the blanket hide above — intended: that surface is not for
     the phone.
     Anchors, in the specificity order they NEED (measured live, 2026-09-11):
     the corner div must be beaten with (0,3,1) — the utilities un-hide rule
     above spells header > :first-child > :last-child at exactly that
     weight, and with 0.1.5's third titleRow child the corner IS that
     :last-child now, so its flex !important outranks any lighter hide (a
     single-attribute hide loses at (0,2,1) — both spellings were tried
     live). Chaining BOTH of the corner's own anchors on one selector — the
     host's data-conversation-header-corner contract attribute AND the
     class suffix — reaches the tie, and the later source order here wins
     it. The slot wrapper rule below needs no help: nothing !important
     fights it, so its (0,2,1) settles the button. */
  ${CONVERSATION_HEADER} [data-conversation-header-corner][class$="_headerCorner"],
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.corner"],
  [data-dsh-dock-fallback],
  [data-dsh-bottom-toggle] {
    display: none !important;
  }
  ${CONVERSATION_HEADER} [data-session-panel-toggle] {
    display: none !important;
  }
  /* Native background-task / subagent entries (rewritten for DSH 0.1.1,
     2026-08-21). Three upstream changes killed the old "park the root as a
     zero-width anchor, hide the trigger, forward the tap" design at once:

     - the subagent entry moved out of header.actions into the new
       conversation.session.header.lineage slot (inside the breadcrumb);
     - its root's class attribute is now "ZKlsPq_root " — with a TRAILING
       SPACE — so a [class$="_root"] anchor matches nothing at all;
     - the trigger only reacts to TRUSTED input: .click() and synthetic
       pointer/mouse events leave aria-expanded untouched (measured on device
       with every plugin override stripped), so forwarding a tap in JS can
       never open it again.

     The trigger's geometry is therefore owned at runtime by
     effects/native-trigger-overlay.ts, which lays the REAL button
     transparently over the activity pill — a genuine finger tap lands on the
     official element. Nothing in this stylesheet may size, hide, or set
     pointer-events on the trigger: that is exactly what would take the tap
     target away again.

     CSS keeps only the resting dissolve: the root's box (and its stray
     separator, hidden below) stops occupying the breadcrumb until the
     overlay pins it. The measurement chore moved to the overlay (UX-2,
     2026-11-04): the 0.1.1+ popover portals to <body> as position:fixed
     and sizes itself from the OUTER anchor container (the official
     rootRef, the trigger's parent div) — a display:contents root has no
     box, so rootRef.getBoundingClientRect() was all zeros and the panel
     landed at 12,12 inside the status bar. effects/
     native-trigger-overlay.ts now pins container + trigger to the pill's
     rect together (its inline display beats this rule's !important, style
     attribute outranks selectors at author-important). */
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [data-team-action]:has(> button[class$="_trigger"]) {
    display: contents !important;
  }
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.lineage"] > *:has(> button[class$="_trigger"]) {
    display: none !important;
  }
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [class$="_separator"],
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.lineage"] [class$="_separator"] {
    display: none !important;
  }
  /* The popovers themselves portal to <body> as position:fixed layers
     (class suffix _menu, z-index 100) and place themselves from the pill's
     viewport rect with margin 12 — the overlay above is what makes that
     rect correct. This is only a floor: the panels' 336px width overflows
     320px-class phones, and a tall list must not run under the notch or
     the home indicator. [id$="-menu"] keeps the composer's model menu out
     of it — composer.css.ts owns that surface, and this file sits before
     it in styles/index.ts so its own rules still win the tie. */
  body > [class$="_menu"]:not([id$="-menu"]):not([role="menu"]):not([role="listbox"]) {
    position: fixed !important;
    position-try-fallbacks: none !important;
    top: calc(var(--mnav-sat) + 82px) !important;
    bottom: auto !important;
    left: 12px !important;
    right: 12px !important;
    width: calc(100vw - 24px) !important;
    max-width: calc(100vw - 24px) !important;
    max-height: calc(100dvh - var(--mnav-sat) - var(--mnav-sab) - 94px) !important;
    margin: 0 !important;
  }
  /* DSH 0.3.0 wraps body portals in [data-document-portal]; the subagent
     tree popover carries [data-subagent-panel], so this floor covers it
     without touching the model menu or generic role=menu surfaces. */
  ${SUBAGENT_POPOVER_PORTAL_SELECTOR} {
    position: fixed !important;
    position-try-fallbacks: none !important;
    top: calc(var(--mnav-sat) + 82px) !important;
    bottom: auto !important;
    left: 12px !important;
    right: 12px !important;
    width: calc(100vw - 24px) !important;
    max-width: calc(100vw - 24px) !important;
    max-height: calc(100dvh - var(--mnav-sat) - var(--mnav-sab) - 94px) !important;
    margin: 0 !important;
  }
  /* The agent-preset mode badge specifically survives the blanket hide
     above: layout.css.ts's shared <=1023px block targets it directly
     (header [class$="_label"]:has(> svg) { display: block !important }),
     specificity (0,3,1), higher than the [data-slot] wrapper rule (0,2,1) —
     display wins on specificity before source order, so a same-selector
     override is needed here too. */
  ${CONVERSATION_HEADER} [class$="_label"]:has(> svg) {
    display: none !important;
  }
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [data-mobile-nav="header-back"] {
    display: inline-flex !important;
  }
  /* header-subrow is position:absolute and hosts header-viewrow + header-activity
     as flex siblings, so its re-shown display value must match its flex layout. */
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [data-mobile-nav="header-subrow"] {
    display: flex !important;
  }
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [data-mobile-nav="header-viewrow"] {
    display: flex !important;
  }
  /* Our own chip lives in the same slot, so the blanket hide above swallows
     it unless it is named here too (it was, on the first build: the chip
     rendered with the right counts and painted nothing). */
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.actions"] [data-mobile-nav="header-activity"] {
    display: inline-flex !important;
  }
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.utilities"] [data-mobile-nav="header-info"],
  ${CONVERSATION_HEADER} [data-slot="conversation.session.header.utilities"] [data-mobile-nav="header-workbench"] {
    display: inline-flex !important;
  }

  /* Back button: 44pt touch target, leftmost column.
     order: -1 keeps it to the left of @deepseek-ai/dsh-experimental-client-ui-agent-team's
     TeamAction ([data-team-action], registered into header.actions at order -20 with
     default flex order 0). */
  [data-mobile-nav="header-back"] {
    order: -1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 44px;
    height: 44px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--dsw-alias-label-primary, inherit);
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="header-back"]:active {
    opacity: .6;
  }
  /* TeamAction's own stylesheet hides .XdyUwa_triggerLabel via
     @container (width<=480px) against _titleRow's container-type: inline-size.
     Shedding container-type on _titleRow above (UX-2) disabled that container
     query, so hide the label explicitly on phone and keep only the icon. */
  ${CONVERSATION_HEADER} [data-team-action] [class$="_triggerLabel"] {
    display: none !important;
  }

  /* Info + workbench utility buttons, rightmost column. */
  [data-mobile-nav="header-info"],
  [data-mobile-nav="header-workbench"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    color: var(--dsw-alias-label-secondary, inherit);
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="header-info"]:active,
  [data-mobile-nav="header-workbench"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  /* Icon family unification (real-device round 2, 2026-08-17): the ⓘ text
     glyph is gone (MobileSessionHeader.tsx renders the official
     IconInfoOutlineRegular since DSH 0.1.7) and the workbench button's
     IconPanelLeftOutlineRegular is mirrored into a panel-RIGHT glyph —
     there's no panel-RIGHT glyph in primitives (re-checked against the
     0.1.7-rc.2 exports), and the plugin's own right-side panel semantics
     are exactly the left icon flipped. Both buttons carry a same-size
     (16px) icon. */
  [data-mobile-nav="header-workbench"] svg {
    transform: scaleX(-1);
  }

  /* Official Chat/Trajectory tablist: removed from layout entirely (S2.1 —
     visibility:hidden still held a 27px row, so the header carried the
     view-switch row's band TWICE: 72 + 27 + gap = 104px measured at 390px,
     and a real iPhone added ~54px of notch on top of that). The header's own
     padding-bottom above is now the row's seat.
     display:none does NOT break the view switch: HTMLElement.click()
     dispatches synthetically and fires React's handler regardless of
     rendering — only real pointer hit-testing needs a box, and this plugin
     never relies on it (MobileSessionHeader always calls .click()). */
  ${CONVERSATION_HEADER} [class$="_tabs"][role="tablist"] {
    display: none;
  }
  /* DSH 0.2.1-rc.3 split the row: div._tabs (no role) now wraps the
     tablist (div._viewTabs[role=tablist][data-conversation-tabs]) and the
     new "More conversation views" launcher, so the rule above matches
     nothing there and the official row — plus a stray (…) More button —
     came back under our view-switch band. It cannot simply be display:none
     either: while the More menu has registrations the header folds every
     View past floor((row.clientWidth - 48) / 120) into More, and a
     display:none row measures 0, which would leave only Chat as a
     [role=tab] for readViewTabs() (MobileSessionHeader.tsx) to mirror.
     So the row keeps a wide layout box that paints nothing: absolute (out
     of the header's flow, no band), 2048px wide (room for 16 tabs before
     anything folds), scale(0) so it adds no scrollable overflow (clientWidth
     ignores transforms), visibility:hidden + pointer-events:none so it is
     never seen or hit. Its tabs still take the synthetic .click() the view
     switcher sends — the same reasoning as the display:none rule above. */
  ${CONVERSATION_HEADER} [class$="_tabs"]:has(> [data-conversation-tabs]) {
    position: absolute !important;
    top: 0;
    left: 0;
    width: 2048px !important;
    max-width: none !important;
    height: 0 !important;
    margin: 0 !important;
    overflow: hidden !important;
    transform: scale(0);
    transform-origin: 0 0;
    visibility: hidden !important;
    pointer-events: none !important;
  }

  /* Shared second-row band under titleRow (28px, total header 48 + 28 = 76px).
     titleRow's position:relative makes it the containing block across
     display:contents on titleCluster, while flex flow keeps header-viewrow
     and header-activity disjoint on narrow screens and enlarged font sizes. */
  [data-mobile-nav="header-subrow"] {
    position: absolute;
    left: 0;
    right: 0;
    top: 100%;
    display: flex;
    align-items: center;
    gap: 6px;
    height: 28px;
    min-width: 0;
  }
  /* Activity chip (subagents / background tasks) rides the right end of the
     shared subrow. z-index: 1 stays below overlaid native triggers (z-index: 3)
     while margin-left: auto keeps it right-aligned when header-viewrow is absent. */
  [data-mobile-nav="header-activity"] {
    pointer-events: none;
    position: relative;
    flex: 0 0 auto;
    margin-left: auto;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    gap: 9px;
    height: 28px;
    padding: 0 2px;
    border: none;
    background: transparent;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-family: inherit;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  /* Overlaid triggers sit above the pill (z-index: 3) and own the tap when
     matched; without a matching trigger the pill accepts clicks directly
     for its fallback action instead of letting taps hit header-viewrow. */
  [data-mobile-nav="activity-pill"] {
    pointer-events: auto;
    display: inline-flex;
    align-items: center;
    gap: 3px;
    height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font-family: inherit;
    font-size: 12px;
    line-height: 18px;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="activity-pill"][data-zen-overlaid] {
    pointer-events: none;
  }
  [data-mobile-nav="activity-pill"]:active {
    opacity: .55;
  }
  [data-mobile-nav="activity-count"] {
    font-variant-numeric: tabular-nums;
  }
  /* Steady green = everything settled. */
  [data-mobile-nav="activity-dot"] {
    display: block;
    width: 6px;
    height: 6px;
    margin-left: 1px;
    border-radius: 50%;
    background: var(--dsw-alias-state-success-primary, #16a34a);
  }
  /* A job that failed or was killed is not a success — never paint it green. */
  [data-activity-state="warning"] [data-mobile-nav="activity-dot"] {
    background: var(--dsw-alias-state-warn-primary, #d97706);
  }
  /* Pulsing blue = still running. Same state palette as the session dot. */
  [data-activity-state="running"] [data-mobile-nav="activity-dot"] {
    background: var(--dsw-alias-state-business-primary, #4f6ef7);
    animation: dsh-zen-activity-pulse 1.4s ease-in-out infinite;
  }
  @keyframes dsh-zen-activity-pulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: .45; transform: scale(.72); }
  }
  @media (prefers-reduced-motion: reduce) {
    [data-activity-state="running"] [data-mobile-nav="activity-dot"] {
      animation: none;
    }
  }

  [data-mobile-nav="header-viewrow"] {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 28px;
    padding: 0;
    border: none;
    background: transparent;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-family: inherit;
    font-size: 13px;
    line-height: 18px;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="header-viewrow-label"] {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="header-viewrow-dots"] {
    flex-shrink: 0;
    display: inline-flex;
    align-items: center;
    gap: 3px;
  }
  [data-mobile-nav="header-viewrow-dots"] > i {
    display: block;
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: currentColor;
    opacity: .35;
    font-style: normal;
  }
  [data-mobile-nav="header-viewrow-dots"] > i[data-active] {
    opacity: 1;
  }
  /* Pill bridge focus cue for the official Session Panel section a pill
     opened. Brief, shallow, and removed by the bridge on the next tap/900ms. */
  ${SESSION_PANEL_ASIDE} [data-session-panel-section][data-zen-section-focus="1"] {
    border-radius: 10px;
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f6ef7) 9%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4f6ef7) 35%, transparent);
    transition: background-color .18s ease, box-shadow .18s ease;
  }
  @media (prefers-reduced-motion: reduce) {
    ${SESSION_PANEL_ASIDE} [data-session-panel-section][data-zen-section-focus="1"] {
      transition: none;
    }
  }
}
`
