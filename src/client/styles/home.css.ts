import { CONVERSATION_HEADER } from '../compat/conversation-header.ts'

// home — phone-only app shell (S1, 2026-08-17): the full-screen session list
// and the two-level page stack. Appended LAST so its rules win the ties
// against the shared <=1023px block in layout/compat/misc.
//
// Everything lives inside (max-width: 767px): the tablet range keeps the
// v1.0.0 drawer and the desktop stays a strict no-op.

export const HOME_CSS = `/* ---------- compat notices (<= 1023px) ---------- */

@media (max-width: 1023px) {
  [data-mobile-nav="compat-soft-wrap"],
  [data-mobile-nav="compat-hard-wrap"] {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  [data-mobile-nav="compat-pill"] {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    width: fit-content;
    max-width: 100%;
    min-height: 32px;
    padding: 5px 12px;
    border-radius: 999px;
    border: none;
    box-shadow: none;
    background: var(--zr-n-info-bg, var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8)));
    color: var(--zr-n-info-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
    font-family: inherit;
    font-size: 12px;
    line-height: 18px;
    font-weight: 500;
    cursor: pointer;
    pointer-events: auto;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="compat-pill"][data-tone="caution"] {
    background: var(--zr-n-caution-bg, var(--dsw-alias-state-warn-tertiary, var(--zr-warn-bg, #fbf5e8)));
    color: var(--zr-n-caution-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  }
  [data-mobile-nav="compat-pill"][data-severity="hard"] {
    background: var(--zr-n-danger-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 10%, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8))));
    color: var(--zr-n-danger-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  }
  [data-mobile-nav="compat-pill-text"] {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="compat-pill-chevron"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    transition: transform .18s ease;
  }
  [data-mobile-nav="compat-pill"][data-expanded="1"] [data-mobile-nav="compat-pill-chevron"] {
    transform: rotate(180deg);
  }
  [data-mobile-nav="compat-card"] {
    display: flex;
    flex-direction: column;
    gap: 8px;
    box-sizing: border-box;
    width: 100%;
    border-radius: 16px;
    border: none;
    background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, #ffffff));
    color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
    box-shadow: var(--zr-n-card-shadow, 0 8px 28px rgba(15, 17, 21, 0.12), 0 2px 8px rgba(15, 17, 21, 0.06));
    padding: 12px;
    flex: 0 0 auto;
    max-height: 45vh;
    min-height: 0;
    pointer-events: auto;
  }
  [data-mobile-nav="compat-head"] {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    flex: 0 0 auto;
  }
  [data-mobile-nav="compat-title"] {
    font-size: 13px;
    line-height: 18px;
    font-weight: 600;
  }
  [data-mobile-nav="compat-dot"] {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--zr-n-info-icon, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)));
  }
  [data-tone="caution"] [data-mobile-nav="compat-dot"] {
    background: var(--zr-n-caution-icon, var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508)));
  }
  [data-mobile-nav="compat-head"] [data-mobile-nav="compat-dot"] {
    margin-top: 6px;
  }
  [data-severity="hard"] [data-mobile-nav="compat-dot"] {
    background: var(--zr-n-danger-icon, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
  }
  [data-mobile-nav="compat-list"] {
    display: flex;
    flex-direction: column;
    gap: 6px;
    flex: 0 1 auto;
    max-height: min(260px, 34vh);
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
    min-height: 0;
  }
  [data-mobile-nav="compat-item"] {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 8px 10px;
    border-radius: var(--dsw-radius-sm, 8px);
    border: none;
    box-shadow: none;
    background: var(--zr-n-neutral-bg, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8)));
    flex: 0 0 auto;
  }
  [data-mobile-nav="compat-item"][data-tone="caution"] {
    background: var(--zr-n-caution-bg, var(--dsw-alias-state-warn-tertiary, var(--zr-warn-bg, #fbf5e8)));
  }
  [data-mobile-nav="compat-item"][data-severity="hard"],
  [data-mobile-nav="compat-item"][data-tone="danger"] {
    background: var(--zr-n-danger-bg);
  }
  [data-mobile-nav="compat-item-head"] {
    display: flex;
    align-items: flex-start;
    gap: 6px;
    min-width: 0;
  }
  [data-mobile-nav="compat-item-head"] .zr-compat-mobileIcon {
    margin-top: 2px;
    color: var(--zr-n-neutral-icon);
  }
  [data-mobile-nav="compat-item"][data-tone="caution"] .zr-compat-mobileIcon {
    color: var(--zr-n-caution-icon);
  }
  [data-mobile-nav="compat-item"][data-tone="danger"] .zr-compat-mobileIcon {
    color: var(--zr-n-danger-icon);
  }
  [data-mobile-nav="compat-item-title"] {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 12px;
    line-height: 17px;
    font-weight: 600;
    color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
  }
  [data-mobile-nav="compat-item-badge"] {
    flex: none;
    padding: 0 6px;
    border-radius: 999px;
    border: none;
    background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
    font-size: 10.5px;
    line-height: 17px;
    font-weight: 600;
    color: var(--zr-n-neutral-accent);
  }
  [data-mobile-nav="compat-item"][data-tone="caution"] [data-mobile-nav="compat-item-badge"] {
    color: var(--zr-n-caution-accent);
  }
  [data-mobile-nav="compat-item"][data-tone="danger"] [data-mobile-nav="compat-item-badge"] {
    color: var(--zr-n-danger-accent);
  }
  [data-mobile-nav="compat-item-detail"] {
    padding-left: 20px;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
  }
  [data-mobile-nav="compat-actions"] {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    flex: 0 0 auto;
  }
  [data-mobile-nav="compat-action-primary"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 28px;
    border: none;
    border-radius: 999px;
    padding: 0 12px;
    font-family: inherit;
    font-size: 12px;
    line-height: 1;
    font-weight: 600;
    cursor: pointer;
    background: var(--zr-n-btn-primary-bg, #3D5CFF);
    color: var(--zr-n-btn-primary-fg, #ffffff);
    touch-action: manipulation;
  }
  [data-mobile-nav="compat-action-btn"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 28px;
    border: none;
    border-radius: 999px;
    padding: 0 12px;
    font-family: inherit;
    font-size: 12px;
    line-height: 1;
    font-weight: 500;
    cursor: pointer;
    background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
    color: var(--zr-n-btn-secondary-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
    touch-action: manipulation;
  }
  [data-mobile-nav="compat-action-subtle"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 28px;
    border: none;
    border-radius: 999px;
    padding: 0 8px;
    font-family: inherit;
    font-size: 12px;
    line-height: 1;
    font-weight: 500;
    cursor: pointer;
    background: transparent;
    color: var(--zr-n-btn-subtle-fg, var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b)));
    touch-action: manipulation;
  }
}

/* ---------- phone app shell (< 768px) ---------- */

@media (max-width: 767px) {
  /* --- the document never scrolls (S1.1, 2026-08-17) ---
     Real-device symptom: the workspace title bar, the session header, the
     composer and the FAB all slid with the finger — every fixed surface
     "followed the drag". They are not misplaced; the whole DOCUMENT was
     rubber-banding under them (they are absolute/in-flow inside the frame,
     so a document-level bounce moves them all as one).

     After the S2.1 box-sizing fix the document has no overflow at all
     (scrollHeight === clientHeight, measured with ?mobile-nav-inset=54), so
     this is not scrolling — it is iOS's elastic overscroll, which happens on
     an unscrollable document too, and which an inner scroller chains into as
     soon as it hits its own end.

     overscroll-behavior: none on the viewport kills both halves at once: the
     document itself gets no bounce, and overscroll chained up from the
     message flow / session list is absorbed without moving anything.
     overflow: hidden then hard-locks the document scroller so future content
     can never reintroduce a real scroll. Set on html AND body: the spec
     propagates the viewport's value from html, but engines have historically
     read body, and neither is a scroll container we ever want.

     Deliberately NOT position: fixed on body — the app shell does not need
     it, and it is the variant that strands iOS's fixed elements behind the
     on-screen keyboard. With plain overflow: hidden, iOS still pans the
     visual viewport to reveal a focused textarea, so the composer stays
     visible while typing without any visualViewport JS. */
  html,
  body {
    overflow: hidden !important;
    overscroll-behavior: none !important;
  }
  /* Non-standalone mobile browsers shrink and grow the visible viewport with
     the address bar. Pin the document and app frame to the dynamic viewport
     so the composer and list bottom track the visible edge, and clip stray
     horizontal overflow at the root on 360px-wide phones. */
  html:not([data-lan-device="desktop"]),
  html:not([data-lan-device="desktop"]) body,
  html:not([data-lan-device="desktop"]) #root,
  html:not([data-lan-device="desktop"]) [data-mobile-nav="frame"] {
    height: 100%;
    height: 100dvh;
    max-width: 100%;
    overflow-x: hidden;
  }

  /* The message flow is the one scroller that regularly hits its end under a
     finger. Root-level \`none\` already absorbs the chain, but declaring it
     at the source keeps the guarantee if the root rule is ever weakened
     (the home list and both sheets already declare it).

     \`none\`, NOT \`contain\` (S4.1 fix, 2026-08-17). The two differ in exactly
     the way that bit us: \`contain\` stops overscroll from CHAINING OUT to the
     document but deliberately KEEPS this element's own local elastic bounce,
     while \`none\` suppresses that local bounce too. S1.1 only reasoned about
     the chain, so it picked \`contain\` — and the composer went on twitching
     upward on every drag-past-the-end while the header and FAB stayed put.

     Why only the composer moved: the official composer seat
     (\`[class$="_composerSeat"]\`) is \`position: sticky; bottom: 0\` and lives
     INSIDE this scroller (measured 2026-08-17: seat 0,710 390x134 inside
     _scrollBody 0,131 390x713, contains() === true). A sticky box is laid out
     against its scroll container's content, so the container's own rubber-band
     drags it along. The header/FAB are absolute on the frame, outside this
     scroller entirely — which is precisely why S1.1's document-level fix
     pinned them and left this one surface behind.

     Deliberately NOT re-pinning the seat with position: fixed: sticky inside
     the scroller is what keeps the focused textarea visible when iOS pans the
     visual viewport for the keyboard, and fixed is the variant that strands
     it behind the keyboard (same trap as the body rule above). Kill the
     bounce, keep the sticky. */
  [data-phase] [class$="_scrollBody"] {
    overscroll-behavior: none !important;
  }

  /* The official sidebar is no longer a drawer on a phone — the home screen
     replaced it. Hidden outright (not translated off-screen) so it cannot
     capture taps or hold layout. DSH 0.2.2-rc.1+ inserts [data-sidebar-mask]
     before [class$="_sidebarCol"] and mounts [data-shell-leading] (the host's
     own floating drawer opener) on < 768px; hide all three. */
  [data-mobile-nav="frame"] > :first-child,
  [data-mobile-nav="frame"] > [class$="_sidebarCol"],
  [data-mobile-nav="frame"] > [data-shell-leading] {
    display: none !important;
  }
  /* The header's drawer toggle opened that sidebar; with it gone the button
     has nothing to open. (S2 owns the rest of the header layout —
     styles/header.css.ts — including the Files button's replacement.) */
  [data-mobile-nav="toggle"] {
    display: none !important;
  }

  /* --- level 1: the session list ---
     Renders inside the shell overlay layer (absolute, pointer-events: none),
     so the page re-enables pointer events for itself. The layer's containing
     block is the frame's padding box, which still starts under the status
     bar — hence the safe-area padding here. */
  [data-mobile-nav="home"] {
    position: absolute;
    inset: 0;
    /* rc.3 raise (real-device report 2026-10-25 "top strip leaking the
       conversation through"): this shell layer mounts INSIDE the host's
       PIRFFq_overlayLayer (z-index:20, new in rc.3 — the conversation
       content itself moved under it too), so the old z:5 let host session
       content (STRONG/CODE rows measured at viewport y=4) paint over the
       shell's top bar on BOTH pages, reading as a faint fixed strip at the
       window top. z:30 puts the whole shell above everything the host
       stacks inside that layer; the shell's own transparent middle and
       pointer-events passthrough keep the conversation visible and tappable
       (verified live via console injection before landing). */
    z-index: 30;
    display: flex;
    flex-direction: column;
    pointer-events: auto;
    /* dsw-specific-sidebar-fill, not an alias bg-layer-* token (real-device
       round 2 follow-up, 2026-08-17): fetched and diffed the live theme
       CSS (both light/dark blocks in /assets/index-*.css) because computed
       values, not source-read guesses, are what actually matter here —
       --dsw-alias-bg-base/-layer-1/-layer-2 all resolve to the exact same
       color in the LIGHT theme (neutral-bluish-00, i.e. plain white); they
       only diverge in dark mode.

       2026-08-20: the page and the CARDS swapped tokens. This surface used
       to be --dsw-specific-sidebar-fill, which made the list page a
       different shade from the session page — measured on-device in dark
       theme, rgb(27,27,28) here against rgb(21,21,23) there, a visible step
       every time you opened a session. The page now takes bg-base, the same
       token the session page and <body> resolve to, so the two screens are
       literally the same colour; the cards took sidebar-fill in exchange, so
       the contrast that separates a row from the page is preserved — it
       just runs the other way (raised card on a base page, the more
       conventional reading of the two anyway). */
    background: var(--dsw-alias-bg-base, #ffffff);
    color: var(--dsw-alias-label-primary, inherit);
    padding-top: var(--mnav-sat);
    transform: none;
    opacity: 1;
    transition:
      transform .3s var(--ds-ease-in-out, ease-in-out),
      opacity .3s var(--ds-ease-in-out, ease-in-out);
  }
  /* Push transition: the list slides out to the left as the session takes
     the screen, and comes back from the left. It stays mounted (visibility,
     not display) so the slide has something to animate; the delayed
     visibility keeps it non-interactive the moment the transition ends. */
  [data-mobile-nav="home"][data-view="session"] {
    transform: translateX(-100%);
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition:
      transform .3s var(--ds-ease-in-out, ease-in-out),
      opacity .3s var(--ds-ease-in-out, ease-in-out),
      visibility 0s .3s;
  }
  /* The host's SESSION header must not sit on top of this list page.
     Real-device report (2026-10-22, DSH 0.2.0-rc.2, dsh-web-mobile 3.2.1,
     360x792 phone): on the list page the top strip showed the LAST SESSION's
     header — its title plus the session's tab row — and the workspace switcher
     underneath was neither visible nor tappable, so "switch workspace" did
     nothing at all. Measured with elementFromPoint(150,30) on the phone
     viewport: span.wSkVaW_crumbCurrent, i.e. the host header's crumb, while
     our own workspace button sat at [46,8,208,44] underneath it.

     Why z-index is not the fix: this page is position:absolute; z-index:5
     inside the shell overlay layer, and the host header carries its own
     stacking context, so raising us above its z-index:30 changed nothing
     (measured: the crumb still won the hit test). The session header has to
     leave the hit tree while the list page is up — the list page draws its
     own top bar (home-top, with the workspace switcher).

     The gate is this page's own marker: data-view="session" means a session
     is open, so the rule lapses exactly when the host header is wanted again
     (verified: entering a session restores display:grid, the back button in
     that header stays tappable, and going back hides it once more).
     The conversation.header slot excludes the question card, which also
     has a header with the _header class suffix. */
  [data-mobile-nav="frame"]:not([data-mobile-view="session"]) ${CONVERSATION_HEADER},
  body:has([data-mobile-nav="home"]:not([data-view="session"])) [data-mobile-nav="frame"] ${CONVERSATION_HEADER} {
    display: none !important;
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="home"],
    [data-mobile-nav="home"][data-view="session"] {
      transition: none !important;
    }
  }

  /* Title bar: the workspace name IS the switcher. */
  [data-mobile-nav="home-top"] {
    position: sticky;
    top: var(--mnav-sat);
    z-index: 1;
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    min-height: 52px;
    padding: 4px 16px 6px;
    background: var(--dsw-alias-bg-base, #ffffff);
  }
  /* Site logo (real-device round 2, 2026-08-17): rendered only when
     document.head actually has a <link rel="icon"> (MobileHome.tsx never
     ships a placeholder box), so this rule only ever needs to size the
     image, not reserve space for its absence. */
  [data-mobile-nav="home-logo"] {
    width: 24px;
    height: 24px;
    margin-right: 6px;
    flex: none;
    border-radius: 6px;
    object-fit: contain;
    /* rc.3 fix (2026-10-25, Safari real-device report "logo 不显示"): the
       host now ships TWO media-scoped favicons and the first in DOM order
       is the DARK one — a WHITE whale (fill #fff). useSiteIconHref picks
       the first link unconditionally, so on a light page the logo arrived
       white-on-light and vanished. brightness(0) collapses ANY source (the
       old single black favicon or the new white one) to a black silhouette,
       making light mode correct for both hosts; the dark-theme rules below
       re-invert it to white. */
    /* Theme-aware silhouette filter driven by --zr-home-logo-filter in
       a11y-tokens.css.ts (black in light theme, white in all dark paths). */
    filter: var(--zr-home-logo-filter, brightness(0));
  }
  [data-mobile-nav="ws-switch"] {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
    min-height: 44px;
    max-width: 100%;
    overflow: hidden;
    padding: 0 6px 0 0;
    border: none;
    background: transparent;
    color: inherit;
    font-family: inherit;
    font-size: 22px;
    font-weight: 600;
    line-height: 1.2;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="ws-switch"] > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="ws-switch"] > svg {
    flex: none;
    opacity: .55;
  }
  [data-mobile-nav="ws-switch"]:active {
    opacity: .6;
  }
  /* Remote workspace switcher (phone parity with the
     desktop sidebar): clean workspace name, host pill and pulsing status dot
     only for zr~ virtual workspaces; all/local titles keep the plain span. */
  [data-mobile-nav="ws-switch"] > [data-mobile-nav="ws-switch-name"] {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="ws-remote-meta"] {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-right: auto;
    flex: 0 0 auto;
    overflow: visible;
    --zr-mws-offline-dot: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
    --zr-mws-unknown-dot: var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508));
    --zr-mws-error-dot: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
    --zr-mws-unknown-pulse: var(--zr-pulse-unknown, rgba(217, 119, 6, 0.35));
  }
  [data-mobile-nav="ws-switch"] > [data-mobile-nav="ws-remote-meta"] {
    overflow: visible;
  }
  [data-mobile-nav="ws-remote-host"] {
    display: inline-block;
    vertical-align: middle;
    max-width: 112px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    line-height: 16px;
    font-weight: 500;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    background: var(--dsw-alias-bg-module-platform, var(--zr-ws-host-bg, rgba(0, 0, 0, 0.06)));
    border: 0.5px solid var(--dsw-alias-border-l2, var(--zr-ws-host-border, rgba(0, 0, 0, 0.12)));
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="ws-switch"] [data-mobile-nav="ws-remote-host"] {
    max-width: 88px;
  }
  [data-mobile-nav="ws-remote-status"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    padding: 2px;
    overflow: visible;
  }
  [data-mobile-nav="ws-remote-dot"] {
    display: inline-block;
    width: 6px;
    height: 6px;
    flex: 0 0 auto;
    border-radius: 50%;
    background: var(--zr-mws-offline-dot);
  }
  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="mismatch"] [data-mobile-nav="ws-remote-dot"] {
    background: var(--zr-mws-unknown-dot);
  }
  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="offline"] [data-mobile-nav="ws-remote-dot"] {
    background: var(--zr-mws-offline-dot);
  }
  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="unknown"] [data-mobile-nav="ws-remote-dot"] {
    background: var(--zr-mws-unknown-dot);
    animation: zr-mws-pulse-unknown 2.2s ease-in-out infinite;
  }
  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="revoked"] [data-mobile-nav="ws-remote-dot"],
  [data-mobile-nav="ws-remote-status"][data-zr-ws-state="unpaired"] [data-mobile-nav="ws-remote-dot"] {
    background: var(--zr-mws-error-dot);
  }
  @keyframes zr-mws-pulse-unknown {
    0%, 100% {
      box-shadow: 0 0 0 0 transparent;
    }
    50% {
      box-shadow: 0 0 0 3px var(--zr-mws-unknown-pulse);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="ws-remote-status"][data-zr-ws-state="unknown"] [data-mobile-nav="ws-remote-dot"] {
      animation: none;
    }
  }

  /* Session list: rounded cards, not bordered rows (real-device round 2
     follow-up, 2026-08-17 — reference: Claude Code mobile app's session
     list). \`gap\` on the flex column IS the inter-card spacing; no
     per-row margin bookkeeping. */
  [data-mobile-nav="home-list"] {
    flex: 1 1 auto;
    min-height: 0;
    max-width: 100%;
    box-sizing: border-box;
    margin: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
    padding: 12px 16px calc(var(--mnav-sab) + 96px);
    list-style: none;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }
  /* Swipe-to-archive wrapper (redone 2026-08-25, real-device round): iOS-mail
     mechanics. The wrapper CLIPS (overflow hidden, same 22px radius as the
     card) and the archive button is parked past the right edge, sliding in
     lock-step with the card — a 1px drag reveals a 1px slice, never a
     fully-drawn button behind a gap. Clipping would eat the card's cast
     shadow, so the light-theme shadow moves up to this wrapper (identical
     values; the dark theme's INSET hairline on the card survives clipping
     untouched). pan-y keeps vertical list scrolling native; the direction
     lock in MobileHome.tsx decides horizontal-vs-vertical once per touch. */
  [data-mobile-nav="home-swipe"] {
    position: relative;
    overflow: hidden;
    border-radius: 22px;
    /* The list is a flex column: without this, an overflowing list SHRINKS
       every row and the clip above slices the squashed card's bottom edge
       flat (real-device report, 2026-08-25). Rows keep natural height; the
       list scrolls. */
    flex: 0 0 auto;
    touch-action: pan-y;
    box-shadow: var(--zr-home-swipe-shadow, 0 1px 3px rgba(0, 0, 0, .06), 0 4px 12px rgba(0, 0, 0, .05));
  }
  /* Press = settle toward the page (mirrors the card's own :active swap,
     which the clip made invisible at wrapper level). */
  [data-mobile-nav="home-swipe"]:has([data-mobile-nav="home-row"]:active) {
    box-shadow: var(--zr-home-swipe-active-shadow, 0 1px 2px rgba(0, 0, 0, .05));
  }
  [data-mobile-nav="home-swipe-card"] {
    position: relative;
    z-index: 1;
    transition: transform .22s var(--ds-ease-out, ease-out);
  }
  /* Inset pill, not a full-bleed slab (real-device feedback: hard edges).
     5px breathing room on three sides inside the 88px reveal; its own
     radius echoes the card family. It still slides in lock-step from past
     the right edge (transform driven from MobileHome.tsx). */
  [data-mobile-nav="home-archive"] {
    position: absolute;
    z-index: 0;
    top: 5px;
    bottom: 5px;
    right: 5px;
    width: 78px;
    border: none;
    border-radius: 17px;
    background: var(--dsw-alias-state-error-primary, var(--zr-danger-solid, #c23b3b));
    color: #fff;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
    -webkit-tap-highlight-color: transparent;
    visibility: hidden;
    transform: translateX(88px);
    transition: transform .22s var(--ds-ease-out, ease-out);
  }
  [data-mobile-nav="home-swipe"][data-swiping="1"] [data-mobile-nav="home-swipe-card"],
  [data-mobile-nav="home-swipe"][data-swiping="1"] [data-mobile-nav="home-archive"] {
    will-change: transform;
  }
  [data-mobile-nav="home-swipe"][data-swiping="1"] [data-mobile-nav="home-archive"] {
    visibility: visible;
  }
  [data-mobile-nav="home-archive"]:active {
    filter: brightness(.9);
  }

  [data-mobile-nav="home-row"] {
    display: flex;
    align-items: center;
    gap: 12px;
    box-sizing: border-box;
    width: 100%;
    min-height: 60px;
    padding: 14px 16px;
    border: none;
    border-radius: 22px;
    /* The page's old colour (see the swap note on [data-mobile-nav="home"]):
       differs from bg-base in BOTH themes, and is the token
       dsh-better-sidebar's panel already uses for a secondary surface. */
    background: var(--dsw-specific-sidebar-fill, #f5f5f5);
    color: inherit;
    font-family: inherit;
    text-align: left;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
    /* Card edge definition: light theme casts two subtle shadows; dark theme
       swaps to a 1px inset hairline via --zr-home-row-inset-width while
       preserving host --dsw-alias-border-l2 precedence at the row element. */
    box-shadow: var(--zr-home-row-shadow-outer, 0 1px 3px rgba(0, 0, 0, .06), 0 4px 12px rgba(0, 0, 0, .05)),
                inset 0 0 0 var(--zr-home-row-inset-width, 0px) var(--dsw-alias-border-l2, var(--zr-home-row-inset-border, rgba(255, 255, 255, .12)));
  }
  [data-mobile-nav="home-row"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
    /* Press = settle toward the page in light theme; keep the 1px inset
       hairline in dark theme. */
    box-shadow: var(--zr-home-row-active-shadow-outer, 0 1px 2px rgba(0, 0, 0, .05)),
                inset 0 0 0 var(--zr-home-row-inset-width, 0px) var(--dsw-alias-border-l2, var(--zr-home-row-inset-border, rgba(255, 255, 255, .12)));
  }
  [data-mobile-nav="home-row"][data-current] [data-mobile-nav="home-row-title"] {
    font-weight: 600;
  }
  /* Avatar: a running/warning/done session shows its existing StateDot
     (same component, same semantics as the old inline dot — just bigger
     and re-homed); otherwise the title's own first character stands in
     for it, so every row has a mark even when idle. interactive-bg-hover,
     not a bg-layer-* token: same reason as the page background above —
     bg-layer-2 is IDENTICAL to the card's own bg-base in light theme
     (verified against the live theme CSS), so it would render invisible
     there. interactive-bg-hover is a translucent rgba tint rather than a
     solid layer color, so it always reads as "a shade over the card" in
     both themes regardless of what the card's base color resolves to. */
  [data-mobile-nav="home-row-avatar"] {
    flex: none;
    display: grid;
    place-items: center;
    width: 40px;
    height: 40px;
    border-radius: 12px;
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
    color: var(--dsw-alias-label-secondary, rgba(0, 0, 0, .55));
    font-size: 16px;
    font-weight: 600;
  }
  [data-mobile-nav="home-row-body"] {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  [data-mobile-nav="home-row-head"] {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  [data-mobile-nav="home-row-title"] {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 16px;
    line-height: 21px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="home-row-status"] {
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-size: 12.5px;
    line-height: 17px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="home-row-time"] {
    flex: none;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
    color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
    font-size: 12.5px;
    line-height: 18px;
  }
  [data-mobile-nav="home-empty"] {
    box-sizing: border-box;
    margin: 12px 16px;
    padding: 48px 24px;
    border-radius: 22px;
    /* Stands in for the rows, so it carries the rows' surface. */
    background: var(--dsw-specific-sidebar-fill, #f5f5f5);
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-size: 15px;
    text-align: center;
  }

  /* New-session FAB: a labeled pill (real-device round 2 follow-up), not a
     bare circle — tap starts in the shown workspace, long press picks
     one. Inverted-surface tokens (not a hardcoded accent color): the same
     pair the official git-commit button in dsh-better-sidebar uses for
     its own solid CTA. */
  [data-mobile-nav="home-fab"] {
    position: absolute;
    right: 18px;
    bottom: calc(var(--mnav-sab) + 22px);
    z-index: 6;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 48px;
    padding: 0 20px 0 16px;
    border: none;
    border-radius: 999px;
    background: var(--dsw-alias-button-primary-fill, #1a1a1a);
    color: var(--dsw-alias-label-primary-inverted, #ffffff);
    font-family: inherit;
    font-size: 15px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 6px 20px rgba(0, 0, 0, .24);
    touch-action: manipulation;
    user-select: none;
    -webkit-user-select: none;
    -webkit-touch-callout: none;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="home-fab"]:active {
    transform: scale(.96);
  }

  /* Workspace sheet (switcher and long-press New Session share it). */
  [data-mobile-nav="home-sheet-layer"] {
    position: absolute;
    inset: 0;
    z-index: 7;
  }
  [data-mobile-nav="home-sheet-mask"] {
    position: absolute;
    inset: 0;
    background: var(--dsw-alias-bg-mask-3, rgba(0, 0, 0, .45));
    border: none;
    animation: dsh-mobile-nav-fade .18s var(--ds-ease-out, ease-in-out);
  }
  /* Docked to the screen edge, matching the composer's permission/model
     sheets (styles/composer.css.ts section 4) rather than floating.

     It used to sit at \`bottom: calc(var(--mnav-sab) + 8px)\` with all four
     corners rounded, which left a 42px strip of bare mask under it at
     sab: 34 (measured). Docking removes the strip instead of dimming it, and
     the safe area moves INSIDE the card as bottom padding — so the white
     card body runs all the way to the physical screen edge and the last row
     still clears the home indicator. Same reason the corners go top-only:
     a rounded bottom corner on a card flush with the screen edge reads as a
     rendering mistake. */
  [data-mobile-nav="home-sheet"] {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    max-height: 70%;
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    padding: 6px 6px calc(var(--mnav-sab) + 14px);
    border-radius: 20px 20px 0 0;
    /* layer-2, not bg-base: in dark mode the sheet must lift off a page that
       shares bg-base, or only the shadow separates them. */
    background: var(--dsw-alias-bg-layer-2, #ffffff);
    box-shadow: 0 -8px 32px rgba(0, 0, 0, .28);
    animation: dsh-mobile-nav-sheet-up .22s var(--ds-ease-out, ease-in-out);
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="home-sheet-mask"],
    [data-mobile-nav="home-sheet"] {
      animation: none !important;
    }
  }
  [data-mobile-nav="home-sheet-head"] {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-right: 4px;
  }
  [data-mobile-nav="home-sheet-title"] {
    padding: 10px 12px 6px;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-size: 13px;
    min-width: 0;
  }
  [data-mobile-nav="home-sheet-head-actions"] {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
  }
  [data-mobile-nav="ws-manage-toggle"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
    min-height: 44px;
    padding: 0 10px;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 500;
    white-space: nowrap;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="ws-manage-toggle"][aria-pressed="true"] {
    color: var(--zr-accent, #2f55c6);
    font-weight: 600;
  }
  [data-mobile-nav="ws-manage-toggle"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  [data-mobile-nav="ws-create-btn"] {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    flex: 0 0 auto;
    min-height: 44px;
    padding: 0 12px;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--zr-accent, #2f55c6);
    font-family: inherit;
    font-size: 13.5px;
    font-weight: 600;
    white-space: nowrap;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="ws-create-btn"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  [data-mobile-nav="home-sheet-row"] {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
  }
  [data-mobile-nav="home-sheet-row"] [data-mobile-nav="home-sheet-item"] {
    flex: 1 1 auto;
    min-width: 0;
    width: auto;
  }
  [data-mobile-nav="ws-row-manage"] {
    flex: 0 0 44px;
    width: 44px;
    height: 44px;
    min-width: 44px;
    min-height: 44px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: 10px;
    background: transparent;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="ws-row-manage"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  [data-mobile-nav="ws-manage-toggle"]:focus-visible,
  [data-mobile-nav="ws-create-btn"]:focus-visible,
  [data-mobile-nav="ws-row-manage"]:focus-visible {
    outline: 2px solid var(--zr-focus-ring, #2f55c6);
    outline-offset: 2px;
  }
  [data-mobile-nav="home-sheet-item"] {
    display: flex;
    align-items: center;
    box-sizing: border-box;
    width: 100%;
    min-height: 48px;
    padding: 0 12px;
    border: none;
    border-radius: 12px;
    background: transparent;
    color: inherit;
    font-family: inherit;
    font-size: 16px;
    text-align: left;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="home-sheet-item"][data-selected] {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
    font-weight: 600;
  }
  [data-mobile-nav="home-sheet-item"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  /* Remote workspace rows in both phone drawers: clean name followed by the
     host pill and pulsing status dot, with offline-like rows lightly dimmed
     (the selected row stays readable). */
  [data-mobile-nav="home-sheet-section"] {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin: 8px 8px 4px;
    padding: 6px 4px 2px;
    border-top: 0.5px solid var(--dsw-alias-border-l2, var(--zr-ws-section-border, rgba(0, 0, 0, 0.08)));
    color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
    font-size: 11px;
    line-height: 16px;
    user-select: none;
  }
  [data-mobile-nav="home-sheet-section"][data-zr-ws-first="1"] {
    margin-top: 2px;
    padding-top: 2px;
    border-top: none;
  }
  [data-mobile-nav="home-sheet-section-title"] {
    font-weight: 600;
    letter-spacing: 0.02em;
    white-space: nowrap;
  }
  [data-mobile-nav="home-sheet-section-count"] {
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    opacity: 0.9;
  }
  [data-mobile-nav="home-sheet-item"] [data-mobile-nav="ws-item-name"] {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="home-sheet-item"] [data-mobile-nav="ws-remote-meta"] {
    margin-left: 6px;
  }
  [data-mobile-nav="home-sheet-item"][data-zr-ws-state="offline"],
  [data-mobile-nav="home-sheet-item"][data-zr-ws-state="revoked"],
  [data-mobile-nav="home-sheet-item"][data-zr-ws-state="unpaired"] {
    opacity: 0.72;
  }
  [data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="offline"],
  [data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="revoked"],
  [data-mobile-nav="home-sheet-item"][data-selected][data-zr-ws-state="unpaired"] {
    opacity: 0.9;
  }

  /* --- hero fallback back button ---
     The hero (new blank session) page renders no conversation.session.header,
     so the header-slot back button (S2) does not exist there. This floating
     fallback covers that page and hides itself as soon as the real header
     back mounts. */
  [data-mobile-nav="hero-back"] {
    position: absolute;
    top: calc(var(--mnav-sat) + 8px);
    left: 8px;
    z-index: 6;
    width: 44px;
    height: 44px;
    display: grid;
    place-items: center;
    border: none;
    border-radius: 14px;
    background: transparent;
    color: var(--dsw-alias-label-secondary, inherit);
    pointer-events: auto;
  }
  [data-mobile-nav="hero-back"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  [data-mobile-nav="frame"]:has([data-mobile-nav="header-back"]) ~ [data-mobile-nav="hero-back"],
  body:has([data-mobile-nav="header-back"]) [data-mobile-nav="hero-back"] {
    display: none;
  }

  /* --- first-screen mobile PWA install sheet (phone browser non-standalone only) --- */
  [data-mobile-nav="pwa-install-layer"] {
    position: absolute;
    inset: 0;
    z-index: 8;
  }
  [data-mobile-nav="pwa-install-mask"] {
    position: absolute;
    inset: 0;
    background: var(--dsw-alias-bg-mask-3, rgba(0, 0, 0, .45));
    animation: dsh-mobile-nav-fade .18s var(--ds-ease-out, ease-in-out);
  }
  [data-mobile-nav="pwa-install-sheet"] {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    max-width: none;
    max-height: 78%;
    overflow-y: auto;
    overscroll-behavior: contain;
    box-sizing: border-box;
    padding: 18px 18px calc(var(--mnav-sab) + 18px);
    border-radius: 22px 22px 0 0;
    background: var(--dsw-alias-bg-layer-2, #ffffff);
    color: inherit;
    box-shadow: 0 -10px 36px rgba(0, 0, 0, .28);
    animation: dsh-mobile-nav-sheet-up .22s var(--ds-ease-out, ease-in-out);
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="pwa-install-mask"],
    [data-mobile-nav="pwa-install-sheet"] {
      animation: none !important;
    }
  }
  [data-mobile-nav="pwa-install-head"] {
    display: flex;
    align-items: center;
    gap: 12px;
    margin-bottom: 10px;
  }
  [data-mobile-nav="pwa-install-badge"] {
    flex: none;
    width: 38px;
    height: 38px;
    border-radius: 11px;
    display: grid;
    place-items: center;
    background: #3D5CFF;
    color: #ffffff;
  }
  [data-mobile-nav="pwa-install-badge"] svg {
    width: 22px;
    height: 22px;
    display: block;
  }
  [data-mobile-nav="pwa-install-title"] {
    flex: 1 1 auto;
    min-width: 0;
    font-size: 16px;
    font-weight: 700;
    line-height: 1.3;
  }
  [data-mobile-nav="pwa-install-close"] {
    flex: none;
    width: 34px;
    height: 34px;
    border: none;
    border-radius: 10px;
    display: grid;
    place-items: center;
    background: transparent;
    color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="pwa-install-close"] svg {
    width: 18px;
    height: 18px;
  }
  [data-mobile-nav="pwa-install-close"]:active {
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .06));
  }
  [data-mobile-nav="pwa-install-desc"] {
    margin: 0 0 12px;
    font-size: 13.5px;
    line-height: 1.55;
    color: var(--dsw-alias-label-secondary, rgba(0, 0, 0, .62));
  }
  [data-mobile-nav="pwa-install-steps"] {
    margin: 0 0 12px;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  [data-mobile-nav="pwa-install-steps"] li {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--dsw-specific-sidebar-fill, rgba(0, 0, 0, .04));
    font-size: 13.5px;
    line-height: 1.45;
  }
  [data-mobile-nav="pwa-install-step-num"] {
    flex: none;
    width: 22px;
    height: 22px;
    border-radius: 999px;
    display: grid;
    place-items: center;
    background: #3D5CFF;
    color: #ffffff;
    font-size: 12px;
    font-weight: 700;
  }
  [data-mobile-nav="pwa-install-share-ico"] {
    width: 15px;
    height: 15px;
    display: inline-block;
    vertical-align: -3px;
    margin-left: 5px;
    color: #3D5CFF;
  }
  [data-mobile-nav="pwa-install-box"] {
    margin: 0 0 12px;
    padding: 11px 12px;
    border-radius: 12px;
    background: var(--dsw-specific-sidebar-fill, rgba(0, 0, 0, .04));
    font-size: 13px;
    line-height: 1.5;
  }
  [data-mobile-nav="pwa-install-switch"] {
    margin: 0 0 12px;
  }
  [data-mobile-nav="pwa-install-url"] {
    display: block;
    box-sizing: border-box;
    width: 100%;
    margin: 0 0 8px;
    padding: 9px 11px;
    border: 1px solid var(--dsw-alias-border-l2, rgba(0, 0, 0, .14));
    border-radius: 10px;
    background: transparent;
    color: var(--dsw-alias-label-secondary, rgba(0, 0, 0, .62));
    font-family: ui-monospace, Consolas, monospace;
    font-size: 11.5px;
    line-height: 1.4;
    text-overflow: ellipsis;
  }
  [data-mobile-nav="pwa-install-copy"] {
    display: block;
    width: 100%;
    min-height: 44px;
    padding: 0 16px;
    border: none;
    border-radius: 12px;
    background: var(--dsw-alias-button-primary-fill, #1a1a1a);
    color: var(--dsw-alias-label-primary-inverted, #ffffff);
    font-family: inherit;
    font-size: 14.5px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="pwa-install-copy-hint"] {
    margin: 6px 0 0;
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--dsw-alias-label-secondary, rgba(0, 0, 0, .55));
  }
  [data-mobile-nav="pwa-install-copy-hint"][data-tone="error"] {
    color: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
    font-weight: 500;
  }
  [data-mobile-nav="pwa-install-actions"] {
    display: flex;
    gap: 10px;
  }
  [data-mobile-nav="pwa-install-primary"] {
    flex: 1 1 auto;
    min-height: 44px;
    padding: 0 16px;
    border: none;
    border-radius: 12px;
    background: var(--dsw-alias-button-primary-fill, #1a1a1a);
    color: var(--dsw-alias-label-primary-inverted, #ffffff);
    font-family: inherit;
    font-size: 14.5px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="pwa-install-secondary"] {
    flex: 1 1 auto;
    min-height: 44px;
    padding: 0 16px;
    border: none;
    border-radius: 12px;
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, .07));
    color: inherit;
    font-family: inherit;
    font-size: 14.5px;
    font-weight: 600;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }

  [data-mobile-nav="conn-banner"] {
    position: fixed;
    top: calc(var(--mnav-sat) + var(--mnav-vvt, 0px) + 12px);
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    transform: translateX(-50%);
    z-index: 35;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: fit-content;
    max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    margin: 0;
    padding: 6px 12px;
    border-radius: 999px;
    border: none;
    box-shadow: none;
    background: var(--zr-n-info-bg);
    color: var(--zr-n-info-fg);
    font-size: 12px;
    line-height: 1.3;
    pointer-events: auto;
  }
  [data-mobile-nav="session-conn-banner"] {
    position: fixed;
    top: calc(var(--mnav-overlay-top) + var(--mnav-vvt, 0px));
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    transform: translateX(-50%);
    z-index: 25;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: fit-content;
    max-width: calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    padding: 6px 12px;
    border-radius: 999px;
    border: none;
    box-shadow: none;
    background: var(--zr-n-info-bg);
    color: var(--zr-n-info-fg);
    font-size: 12px;
    line-height: 1.3;
    pointer-events: auto;
  }
  [data-mobile-nav="conn-banner"][data-state="disconnected"],
  [data-mobile-nav="conn-banner"][data-state="offline"] {
    background: var(--zr-n-caution-bg);
    color: var(--zr-n-caution-fg);
  }
  [data-mobile-nav="session-conn-banner"][data-state="disconnected"],
  [data-mobile-nav="session-conn-banner"][data-state="offline"] {
    background: var(--zr-n-caution-bg);
    color: var(--zr-n-caution-fg);
  }
  [data-mobile-nav="conn-banner-dot"] {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 999px;
    background: var(--zr-n-info-icon);
    animation: dsh-conn-pulse 1.4s ease-in-out infinite;
  }
  [data-state="disconnected"] [data-mobile-nav="conn-banner-dot"],
  [data-state="offline"] [data-mobile-nav="conn-banner-dot"] {
    background: var(--zr-n-caution-icon);
    animation: none;
  }
  [data-mobile-nav="conn-banner-text"] {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="conn-banner-retry"] {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 26px;
    min-width: var(--zr-target-min, 24px);
    padding: 0 10px;
    border: none;
    border-radius: 999px;
    background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
    color: var(--zr-n-btn-secondary-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
    font-family: inherit;
    font-size: 11.5px;
    line-height: 1;
    font-weight: 500;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="compat-soft-wrap"],
  [data-mobile-nav="compat-hard-wrap"] {
    position: fixed;
    top: calc(var(--mnav-sat) + var(--mnav-vvt, 0px) + 12px);
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    transform: translateX(-50%);
    z-index: 35;
    align-items: center;
    width: min(340px, calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)));
    max-height: calc(100dvh - var(--mnav-sat) - var(--mnav-sab, 0px) - 32px);
    margin: 0;
    min-width: 0;
    pointer-events: none;
  }
  [data-mobile-nav="conn-banner"] + [data-mobile-nav="compat-soft-wrap"],
  [data-mobile-nav="conn-banner"] + [data-mobile-nav="compat-hard-wrap"] {
    top: calc(var(--mnav-sat) + var(--mnav-vvt, 0px) + 56px);
  }
  [data-mobile-nav="compat-pill"] {
    display: inline-flex;
    box-sizing: border-box;
    width: fit-content;
    max-width: 100%;
    min-height: 32px;
    gap: 7px;
    padding: 5px 12px;
    border-radius: 999px;
    pointer-events: auto;
  }
  [data-mobile-nav="compat-pill-text"] {
    flex: 0 1 auto;
    min-width: 0;
    text-align: left;
  }
  /* Non-standalone browser safety: approval cards and the composer must stay
     inside the 360px phone column without overlapping the home list. */
  [data-question-key] {
    box-sizing: border-box;
    max-width: 100%;
    min-width: 0;
  }
  [data-question-key] button {
    max-width: 100%;
    white-space: normal;
  }
  [data-slot="conversation.composer.bar"] > [class$="_root"],
  [data-slot="conversation.input.dock"] {
    box-sizing: border-box;
    max-width: 100%;
    min-width: 0;
  }
  [data-mobile-nav="home-top"] {
    min-width: 0;
    max-width: 100%;
    box-sizing: border-box;
  }
  @keyframes dsh-conn-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: .35; }
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="conn-banner-dot"] {
      animation: none;
    }
  }
}

@media (min-width: 768px) and (max-width: 1023px) {
  [data-mobile-nav="session-conn-banner"] {
    position: fixed;
    top: calc(var(--mnav-overlay-top) + var(--mnav-vvt, 0px));
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    transform: translateX(-50%);
    z-index: 25;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    width: fit-content;
    max-width: calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
    padding: 6px 12px;
    border-radius: 999px;
    border: none;
    box-shadow: none;
    background: var(--zr-n-info-bg);
    color: var(--zr-n-info-fg);
    font-size: 12px;
    line-height: 1.3;
    pointer-events: auto;
  }
  [data-mobile-nav="session-conn-banner"][data-state="disconnected"],
  [data-mobile-nav="session-conn-banner"][data-state="offline"] {
    background: var(--zr-n-caution-bg);
    color: var(--zr-n-caution-fg);
  }
  [data-mobile-nav="conn-banner-dot"] {
    width: 7px;
    height: 7px;
    flex: none;
    border-radius: 999px;
    background: var(--zr-n-info-icon);
    animation: dsh-conn-pulse 1.4s ease-in-out infinite;
  }
  [data-state="disconnected"] [data-mobile-nav="conn-banner-dot"],
  [data-state="offline"] [data-mobile-nav="conn-banner-dot"] {
    background: var(--zr-n-caution-icon);
    animation: none;
  }
  [data-mobile-nav="conn-banner-text"] {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  [data-mobile-nav="conn-banner-retry"] {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-height: 26px;
    min-width: var(--zr-target-min, 24px);
    padding: 0 10px;
    border: none;
    border-radius: 999px;
    background: var(--zr-n-btn-secondary-bg, rgba(15, 17, 21, 0.08));
    color: var(--zr-n-btn-secondary-fg, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
    font-family: inherit;
    font-size: 11.5px;
    line-height: 1;
    font-weight: 500;
    cursor: pointer;
    touch-action: manipulation;
    -webkit-tap-highlight-color: transparent;
  }
  [data-mobile-nav="tablet-compat-wrap"] {
    position: fixed;
    top: calc(var(--mnav-sat, 0px) + 56px);
    right: 16px;
    bottom: auto;
    z-index: 25;
    width: min(340px, calc(100vw - 32px));
    max-height: calc(100vh - 96px);
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    pointer-events: none;
  }
  [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-soft-wrap"],
  [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-hard-wrap"] {
    align-items: flex-end;
    width: 100%;
    min-height: 0;
    pointer-events: none;
  }
  [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-pill"] {
    box-shadow: none;
    pointer-events: auto;
  }
  [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-card"] {
    width: 100%;
    max-height: calc(100vh - 140px);
    box-shadow: var(--zr-n-card-shadow, 0 8px 28px rgba(15, 17, 21, 0.12), 0 2px 8px rgba(15, 17, 21, 0.06));
    pointer-events: auto;
  }
  [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-list"] {
    max-height: min(280px, calc(100vh - 220px));
  }
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] {
    top: calc(var(--mnav-overlay-top) + var(--mnav-vvt, 0px) + 46px);
    max-height: calc(var(--mnav-vvh, 100dvh) - var(--mnav-overlay-top) - var(--mnav-sab, 0px) - 62px);
  }
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-soft-wrap"],
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-hard-wrap"] {
    flex: 0 1 auto;
    min-height: 0;
  }
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-pill"] {
    flex: 0 0 auto;
  }
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-card"] {
    flex: 0 1 auto;
    max-height: none;
    overflow-y: auto;
    overscroll-behavior: contain;
    -webkit-overflow-scrolling: touch;
  }
  [data-mobile-nav="session-conn-banner"] + [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-list"] {
    flex: 0 0 auto;
    max-height: none;
    overflow-y: visible;
  }
  @keyframes dsh-conn-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: .35; }
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="conn-banner-dot"] {
      animation: none;
    }
  }
}
`
