import { MODEL_MENU_PORTAL_SELECTOR } from '../compat/host-contracts.ts'

//

/** The composer input card's bottom control row (the only `_row` that is a direct card child — the ContextMeter panel also has `_row` descendants). */
const ROW = '[data-slot="conversation.composer.bar"] [class$="_card"] > [class$="_row"]'
/** The composer's outer column: `_card` on top, 0.1.7's `_dock` (ContextMeter + stats slot) below it. */
const ROOT = '[data-slot="conversation.composer.bar"] > [class$="_root"]'
/** Trailing flex wrapper; active voice recording appends `_trailingActive`, so match with or without a trailing token. */
const TRAILING = ':is([class$="_trailing"], [class*="_trailing "])'
const RING_W = '30px'
/** DSH 0.1.7's wrapper around input.right + input.model inside `_trailing`. */
const STD = `${ROW} > ${TRAILING} > [class$="_standardControls"]`
/**
 * The model seat's content, whichever plugin owns it: officially ModelSelect's
 * `_root`, but a third party can replace the whole `conversation.input.model`
 * slot (…codex-ui mounts its own selector there), and a subagent session has
 * nothing matching `_root` at all. Spelled `*:not(…)` rather than bare `> *`
 * on purpose: `:not([data-mobile-nav])` carries the same (0,1,0) the old
 * `[class$="_root"]` did, keeping every rule below a full attribute CLASS
 * ahead of the ≤1023px pill rules in layout.css.ts — their `[data-phase] …
 * :has(…)` forms measure (0,6,1) on the trigger and (0,7,1) on the label
 * with `!important`, so a bare `> *` would leave the phone winning by
 * exactly one class on every MODEL-derived rule, one upstream attr away
 * from losing. The :not() also keeps this plugin's own nodes from ever
 * reading as the model seat, should one ever be mounted there.
 */
const MODEL = `${STD} > [data-slot="conversation.input.model"] > *:not([data-mobile-nav])`
/** Model selector trigger button; Agent Team mode appends `_teamMode`, so match with or without a trailing token. */
const MODEL_TRIGGER = ':is([class$="_trigger"], [class*="_trigger "])'
const PERM = `${ROW} > [class$="_tools"] > [class$="_modes"]`
/**
 * ModelSelect's popup, wherever the host renders it: inline under the pill
 * (≤ 0.1.2) or portaled to document.body (0.1.5+: `createPortal(..., body)`,
 * id `${useId()}-menu` — the only body-level menu that carries such an id;
 * the Menu primitive's menus have none). `:is()` takes the specificity of
 * its heaviest argument, so the body form inherits the long inline path's
 * weight instead of needing its own.
 *
 * T72: the portaled body form accepts BOTH roles. 0.1.5–rc.1 rendered the
 * whole popup as one `role=menu`; rc.2 re-roles the portaled div by pane —
 * `role=menu` on the root/effort pane, `role=group` on the model pane (the
 * one with the search row and the `menuitemradio` options) — and only the
 * `role=menu` spelling stopped matching there, dropping the bottom sheet on
 * the second layer. The `[class$="_menu"]` narrowing (rc.1 `xevZdG_menu`,
 * rc.2 `cl2Rlq_menu` — both end in `_menu`) keeps a hypothetical unrelated
 * body-level `-menu` id from ever matching. The one place this cannot be
 * used is the body:has() gate below — a relative selector inside :has()
 * cannot start at body — which spells the body form out.
 */
const MODEL_MENU = `:is(${MODEL} > [class$="_menu"], body > [id$="-menu"][class$="_menu"]:is([role="menu"], [role="group"]))`
/** DSH 0.3.0-rc.3 document portal wrapper carrying [data-model-menu]; kept as its own branch so the deep legacy :is() allowlist stays stable. */
const MODEL_MENU_PORTAL = MODEL_MENU_PORTAL_SELECTOR

export const COMPOSER_CSS = `/* ---------- phone composer (< 768px) ---------- */

/* The file picker the attachment button drives (S7) — hidden at EVERY width,
   deliberately OUTSIDE the phone media block below. A bare <input type="file">
   renders as a native "Choose Files" control, and the slot wrapper around it is
   \`display: contents\`, so an un-hidden one becomes a flex item of the official
   tool row. Scoping this to < 768px once put that control in the DESKTOP
   composer (caught on a live deploy, 2026-08-17): the button that drives it is
   phone-only, but the input it drives is in the DOM at all widths. */
[data-mobile-nav="attach-picker"],
[data-mobile-nav="attach-anchor"] {
  display: none !important;
}
/* The composer-chips strip (effects/model-sheet-extras.ts) — same
   every-width default as the picker above: the phone block re-shows it
   inside the dock rail; the desktop shell keeps none. */
[data-mobile-nav="composer-chips"] {
  display: none !important;
}

@media (max-width: 767px) {
  /* --- 1. flatten the two official groups ---
     \`_tools\` and \`_trailing\` only exist to cluster controls left/right.
     display:contents dissolves them into \`_row\`, so the six leaf controls
     become siblings in one flex line and \`order\` alone drives the layout:
     [attach · + · permission · model] …elastic gap… [context ring · send]. */
  ${ROW} {
    justify-content: flex-start !important;
    gap: 5px !important;
    padding: 2px 8px 8px !important;
    /* One line, always: the model pill is the only shrinkable item (its
       label ellipsizes), so wrapping would only ever push the send button
       to a second row (real-device report, 2026-08-25). */
    flex-wrap: nowrap !important;
  }
  ${ROW} > [class$="_tools"]:not([hidden]),
  ${ROW} > ${TRAILING},
  ${STD}:not([hidden]) {
    display: contents !important;
  }

  /* --- 2. the running order ---
     The attachment button (S3 placeholder, S7 wires it up) sits leftmost and
     is a PERMANENT resident now (#31): on DSH 0.2.x the standalone paperclip
     moved into the "+" command menu while its hidden <input type="file">
     stayed in _tools, so the old host-attach stand-down probe matched on
     every host and the phone composer was left with no attach affordance at
     all. The official "+" command menu keeps its seat right next to it, where
     the two "insert something" affordances read as one cluster. */
  ${ROW} [data-mobile-nav="attach-wrap"],
  ${ROW} [data-mobile-nav="attach"] {
    order: 1 !important;
  }
  ${ROW} > [class$="_tools"] > [class$="_add"] {
    order: 2 !important;
  }
  /* DSH ≤ 0.1.5 still renders that second _add button (the standalone
     paperclip) as a direct _tools child; hide it below 768px so the row
     keeps exactly one attach control — ours, which uploads into the session
     workspace the phone can actually reach. On 0.2.x the only button in
     _tools is the first of its type, so this never matches. */
  ${ROW} > [class$="_tools"] > button[class$="_add"]:nth-of-type(2) {
    display: none !important;
  }
  ${ROW} > [class$="_tools"] > [class$="_modes"] {
    order: 3 !important;
    /* Rigid on purpose. This seat holds the permission chip, whose own
       wrapper (the plugin's element inside _modes) is \`flex: 0 0 auto\` and
       will NOT follow the seat down — so a shrinkable seat does not make the
       chip narrower, it just slices the seat out from under a chip that
       stays 44px wide, and the overflow lands on top of the model pill.
       Measured 2026-09-04 on DSH 0.1.2 at 390px: seat 90-120 (29.7px) with
       the chip still 90-134, model starting at 125 — a 9px overlap, exactly
       the "the two chips touch" report. With the seat rigid: seat 90-134,
       model 139-246, overlap 0; and at 320px the model pill shrinks to 52px
       and still nothing overlaps.
       This also restores what section 1 says out loud — the model pill is
       the ONLY shrinkable item in the row. \`min-width: 0\` is gone with the
       shrink: it only ever mattered as the companion of \`flex: 0 1\`. */
    flex: 0 0 auto !important;
    gap: 6px !important;
  }
  /* The elastic gap used to live here as \`margin-right: auto\`, which broke
     the moment a session had no model pill: a subagent session has none, so
     the gap vanished and the stop / send buttons bunched up in the middle of
     the row instead of sitting at the right edge (reported 2026-09-06). The
     gap belongs to the RIGHT group, not to the last item of the left one —
     see the two rules below the order list. */
  ${MODEL} {
    order: 4 !important;
    /* A definite flex-basis (not auto) breaks the circular sizing between
       this seat and the trigger's max-width:100%: the seat's width comes
       from flex resolution, the trigger fills up to it, the label
       ellipsizes inside. Under nowrap pressure this is the only
       min-width:0 seat, so it absorbs all shrink. */
    flex: 0 1 min(48vw, 200px) !important;
    min-width: 0 !important;
    max-width: min(48vw, 200px) !important;
  }
  /* Third-party input.right entries park next to the ring rather than
     landing at order 0 (= far left) once the groups are flattened. */
  ${STD} > [data-slot="conversation.input.right"] > :not([data-slot-item]),
  ${STD} > [data-slot="conversation.input.right"] > [data-slot-item] > * {
    order: 5 !important;
  }
  ${ROW} > ${TRAILING} > [class$="_activity"]:empty {
    display: none !important;
  }
  ${ROW} > ${TRAILING} > [class$="_activity"] {
    order: 5 !important;
    flex: 0 0 auto !important;
    display: flex !important;
    align-items: center !important;
  }
  ${ROW} > ${TRAILING} > [class$="_activityExpanded"] {
    order: 1 !important;
    flex: 1 1 auto !important;
    min-width: 0 !important;
    display: flex !important;
    align-items: center !important;
  }
  /* ContextMeter. 0.1.7 moved it out of the row into ROOT's \`_dock\`, a
     line UNDER the card — on the phone that dropped the ring to the very
     bottom of the screen (user report, 2026-09-28). Lifted back beside send
     without moving any official node: ROOT becomes a one-cell grid and the
     dock shares the card's cell, pinned to the card's bottom-right corner,
     over a placeholder the row reserves in front of send (row::before at
     order 6, below). Anchoring to the card — not to ROOT's bottom edge —
     matters: ROOT's bottom padding follows the safe-area inset, so an
     absolute \`bottom\` offset measured in the emulator sat low on a real
     iPhone (user screenshot, 2026-09-29). Vertical: the row's 8px bottom
     pad, 34px tall = the send button's box. Horizontal: row pad 8 + send 34
     + gap 5. The percentage is dropped on the phone (user call): ring only. */
  ${ROOT}:has(> [class$="_dock"] button) {
    display: grid !important;
    grid-template-columns: minmax(0, 1fr) !important;
    justify-items: center !important;
  }
  ${ROOT}:has(> [class$="_dock"] button) > [class$="_card"] {
    grid-area: 1 / 1 !important;
  }
  ${ROOT} > [class$="_dock"] {
    grid-area: 1 / 1 !important;
    align-self: end !important;
    justify-self: end !important;
    position: relative !important;
    z-index: 1;
    height: 34px !important;
    margin: 0 47px 8px 0 !important;
    padding: 0 !important;
    gap: 0 !important;
  }
  ${ROOT} > [class$="_dock"] button[class$="_trigger"] {
    padding: 8px !important;
    gap: 0 !important;
  }
  ${ROOT} > [class$="_dock"] button[class$="_trigger"] > span {
    display: none !important;
  }
  ${ROOT}:has(> [class$="_dock"] button) > [class$="_card"] > [class$="_row"]::before {
    content: '';
    order: 6;
    flex: 0 0 ${RING_W};
    margin-left: auto;
  }
  ${ROW} > ${TRAILING} > [class$="_primary"] {
    order: 7 !important;
  }
  /* The elastic gap. It sits in front of whichever of the two right-hand
     items comes first, so the group hugs the right edge no matter what the
     left side happens to contain — with a model pill, without one (subagent
     sessions), with or without the third-party entries at order 5.
     Send carries \`margin-left: auto\` on its own; when the lifted ring's
     placeholder (row::before, above) precedes it, the placeholder carries
     the auto margin instead and the rule below takes it back off send —
     two auto margins would SHARE the free space and open a second gap
     between the ring and send. */
  ${ROW} > ${TRAILING} > [class$="_primary"] {
    margin-left: auto !important;
  }
  ${ROOT}:has(> [class$="_dock"] button) > [class$="_card"] > [class$="_row"] > ${TRAILING} > [class$="_primary"] {
    margin-left: 0 !important;
  }
  /* Expanded voice activity replaces the toolbar row; hide the lifted ring
     and its spacer so the waveform stretches cleanly up to the primary button. */
  ${ROOT}:has([class$="_activityExpanded"]) > [class$="_dock"] {
    display: none !important;
  }
  ${ROOT}:has([class$="_activityExpanded"]) > [class$="_card"] > [class$="_row"]::before {
    display: none !important;
  }
  ${ROOT}:has([class$="_activityExpanded"]) > [class$="_card"] > [class$="_row"] > ${TRAILING} > [class$="_primary"] {
    margin-left: 0 !important;
  }

  /* --- 3. permission as icon-only pill; model as name+effort pill ---
     (real-device round 2, 2026-08-17; model pill reworked 2026-08-25:
     the user wants to SEE which model/effort is active, so only the
     permission trigger stays icon-only — its label is hidden and it
     collapses to a plain ~44x30 icon button. This AGREES with (rather than fights) the official
     container query (\`@container (width <= 460px) { .trigger:has(.triggerIcon)
     .triggerLabel { display: none } }\`) that S3 had to override — no need
     to override it back. Accessible name is unaffected: both official
     triggers already ship a descriptive aria-label independent of the
     visible text (PermissionSelect: t('input.accessMode', {name}); the
     model trigger: t('trigger.aria'/'trigger.ariaEffort')) — verified live
     in dsh-client-ui-conversation / dsh-client-ui-model-selection lib/
     client.js, 2026-08-17 — so hiding the label costs nothing for screen
     readers. The permission trigger only renders an icon for the
     "read-only" / "workspace-write" presets (permissionGlyphs in
     dsh-client-ui-conversation) — "Full access" and any host-configured
     preset name fall back to chevron-only, a known gap in the official
     markup this plugin cannot fill without inventing new icon meaning.
     The model trigger never renders an icon at all (only label + optional
     effort text + chevron), so its ::before below draws one from a
     primitives icon path (Sparkle — the closest existing "model" glyph) as
     a CSS-only pseudo-element: it survives React re-renders for free
     (unlike a DOM-injected node, which would need a MutationObserver, see
     the preview-full-toggle pitfall in AGENTS.md) and does not touch
     accessible-name computation (empty generated content). S3's
     rtl-ellipsis trick on the model label is simply inert under
     display:none now; left alone rather than unpicked. */
  ${PERM} [class$="_triggerLabel"] {
    display: none !important;
  }
  ${PERM} button[class$="_trigger"] {
    background: var(--dsw-specific-selector, rgba(127, 127, 127, .12)) !important;
    width: 44px !important;
    height: 30px !important;
    max-width: none !important;
    min-width: 0 !important;
    padding: 0 !important;
    gap: 2px !important;
    justify-content: center !important;
    border-radius: 999px !important;
    touch-action: manipulation !important;
  }
  /* Model trigger: name + effort pill (2026-08-25 user request — the
     icon-only form hid which model was active). The effort text must stay
     whole; the model NAME is the elastic part and ellipsizes. max-width
     caps the pill so the row's elastic gap survives extreme model ids;
     the label rules below override the <=1023px grow rules in
     layout.css.ts (flex 1 1 auto) that would otherwise pad the pill. */
  ${MODEL} > ${MODEL_TRIGGER},
  ${MODEL} > button {
    background: var(--dsw-specific-selector, rgba(127, 127, 127, .12)) !important;
    height: 30px !important;
    width: auto !important;
    max-width: 100% !important;
    min-width: 0 !important;
    padding: 0 10px !important;
    gap: 4px !important;
    justify-content: flex-start !important;
    border-radius: 999px !important;
    touch-action: manipulation !important;
    font-size: 12px !important;
  }
  ${MODEL} > ${MODEL_TRIGGER} > [class$="_triggerLabel"] {
    display: block !important;
    flex: 0 1 auto !important;
    min-width: 0 !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
    white-space: nowrap !important;
  }
  ${MODEL} > ${MODEL_TRIGGER} > :is([class$="_triggerEffort"], [class$="_triggerCaption"]) {
    display: block !important;
    flex: none !important;
    white-space: nowrap !important;
  }
  /* Third-party model selectors (…codex-ui) render a bare <button> with no
     _trigger classes and text straight inside it; give that button the same
     shrink+truncate contract the official label gets, so a long model id
     ellipsizes instead of stretching the row. The official trigger also
     matches this (harmless: it already ellipsizes its own label). */
  ${MODEL} > button {
    max-width: 100% !important;
    min-width: 0 !important;
    overflow: hidden !important;
    text-overflow: ellipsis !important;
    white-space: nowrap !important;
  }
  /* PermissionSelect wraps its trigger in the Menu primitive's root span,
     which must shrink to the icon button's fixed width. */
  ${PERM} > span:has(> button[class$="_trigger"]) {
    flex: 0 0 auto !important;
    min-width: 0 !important;
  }
  /* (2026-08-25) The model trigger's CSS-only Sparkle ::before icon is gone:
     the pill now shows the model name + effort text itself, so an icon would
     just eat label width. */

  /* --- 4. both menus become bottom sheets ---
     The permission menu is the Menu primitive (role=menu, absolute, side=top)
     and the model menu is ModelSelect's own \`_menu\` (absolute, bottom+right
     under the pill on ≤ 0.1.2; a body portal on 0.1.5+ — see MODEL_MENU).
     Neither has a transformed ancestor between it and the viewport, so
     position:fixed re-anchors both to the screen edge. Only the shell moves —
     the items, the two-level model panes and every selection handler stay
     official. */
  ${PERM} [role="menu"],
  /* T70: the SAME permission menu, portaled to body on DSH 0.2.0 — the
     descendant selector above cannot reach it there. The marker is written
     by effects/permission-sheet.ts: the trigger's click arms a short window
     and the first body-level menu to land inside it is ours — the host has
     many other portal Menus (preset pickers, preference rows, the sidebar's
     …, open-in-app, deliverables, …), and none opens through this trigger
     while no marked menu is up. */
  body > div[role="menu"][data-zen-sheet="perm"],
  /* UX-3: the hero page's workspace menu, marked by the same effect through
     its own two triggers (the WorkspaceChip and the placeholder card) with
     the workspace value — a distinct marker so the pick that starts the
     workspace switch (effects/permission-sheet.ts) can key on THIS sheet
     without ever touching permission options. */
  body > div[role="menu"][data-zen-sheet="workspace"],
  ${MODEL_MENU} {
    position: fixed !important;
    position-area: none !important;
    position-anchor: auto !important;
    position-try-fallbacks: none !important;
    left: 0 !important;
    right: 0 !important;
    bottom: 0 !important;
    top: auto !important;
    margin: 0 !important;
    transform: none !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: none !important;
    max-height: min(70dvh, 520px) !important;
    box-sizing: border-box !important;
    border-radius: 16px 16px 0 0 !important;
    border-bottom: none !important;
    padding: 8px 8px calc(8px + var(--mnav-sab)) !important;
    /* 60 for the body-portaled menu too: the host gives it 1100 for desktop
       stacking, but nothing of ours or the host's sits between 60 and the
       sheet on a phone (hit-tested at four points on 0.1.5-rc.2, 2026-09-21),
       and 60 keeps it under the session-info sheet's 70 like the PERM one. */
    z-index: 60 !important;
    box-shadow: 0 -8px 32px rgba(0, 0, 0, .18) !important;
  }
  ${MODEL_MENU_PORTAL} {
    position: fixed !important;
    position-area: none !important;
    position-anchor: auto !important;
    position-try-fallbacks: none !important;
    left: 0 !important;
    right: 0 !important;
    bottom: 0 !important;
    top: auto !important;
    margin: 0 !important;
    transform: none !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: none !important;
    max-height: min(70dvh, 520px) !important;
    box-sizing: border-box !important;
    border-radius: 16px 16px 0 0 !important;
    border-bottom: none !important;
    padding: 8px 8px calc(8px + var(--mnav-sab)) !important;
    z-index: 60 !important;
    box-shadow: 0 -8px 32px rgba(0, 0, 0, .18) !important;
  }
  /* 44pt+ rows in both sheets (Menu items, model options, and the model
     sheet's two root cells that drill into the model / effort panes).
     The model panes are matched by ROLE too: on DSH 0.2.0 the selected
     option's class list ends in \`_selected\` (\`…_option …_selected\`), so the
     class-suffix selector missed exactly the checked row — it fell back to
     the host's 34px pill while its siblings got 48px. The root cells are
     role=menuitem, the options role=menuitemradio; the class forms stay for
     older hosts. */
  ${PERM} [role="menu"] [role="menuitem"],
  body > div[role="menu"][data-zen-sheet="perm"] [role="menuitem"],
  body > div[role="menu"][data-zen-sheet="workspace"] [role="menuitem"],
  ${MODEL_MENU} [role="menuitem"],
  ${MODEL_MENU} [role="menuitemradio"],
  ${MODEL_MENU} [class$="_option"],
  ${MODEL_MENU} [class$="_cell"] {
    min-height: 48px !important;
    border-radius: 12px !important;
    font-size: 15px !important;
  }
  ${MODEL_MENU_PORTAL} [role="menuitem"],
  ${MODEL_MENU_PORTAL} [role="menuitemradio"],
  ${MODEL_MENU_PORTAL} [class$="_option"],
  ${MODEL_MENU_PORTAL} [class$="_cell"] {
    min-height: 48px !important;
    border-radius: 12px !important;
    font-size: 15px !important;
  }
  ${MODEL_MENU}[data-zen-model-search="1"],
  ${MODEL_MENU_PORTAL}[data-zen-model-search="1"] {
    top: var(--mnav-model-top, max(12px, var(--mnav-sat, 0px))) !important;
    bottom: auto !important;
    height: var(--mnav-model-h, calc(100dvh - max(12px, var(--mnav-sat, 0px)))) !important;
    max-height: var(--mnav-model-h, calc(100dvh - max(12px, var(--mnav-sat, 0px)))) !important;
  }
  ${MODEL_MENU} [role="menuitemradio"][data-highlighted]:not(:focus-visible):not(:active),
  ${MODEL_MENU_PORTAL} [role="menuitemradio"][data-highlighted]:not(:focus-visible):not(:active) {
    background: transparent !important;
  }
  /* --- 4a. third-party composer entries live in the dock's chip strip ---
     effects/model-sheet-extras.ts collects the composer's secondary controls
     (input.right, input.left, and anything a third party parks directly into
     _tools / _standardControls / _trailing / _row) and moves the REAL nodes
     into [data-mobile-nav="composer-chips"] — a 26px horizontally
     scrollable strip the effect mounts at the head of the dock rail above
     the card. Always visible, one tap, no sheet in between.

     In the row: hidden, but ONLY once the effect has marked them. Two opt-in
     markers, both written by the effect: the input.right CONTAINER gets
     data-zen-sheet-extras (so an emptied wrapper leaves no flex gap), and
     every collected node gets data-zen-composer-extra. Visibility comes back
     the moment a node is parked (="open") or the effect releases it (marker
     removed) — a version of the effect that declines to act, or never runs
     at all, leaves every control exactly where the host put it; nothing can
     end up hidden from both places at once (the 2026-09-06 review's rule). */
  [data-slot="conversation.input.right"][data-zen-sheet-extras],
  [data-zen-composer-extra]:not([data-zen-composer-extra="open"]) {
    display: none !important;
  }
  /* The strip itself: one 26px line at the rail's head (order 0, document
     order first via the effect's prepend), scrolling sideways when the
     collected controls overflow. Scoped to the dock CHILD — the generic
     marker also sits on the emptied input.right container in the row, where
     nothing but the opt-in hide above may touch it. This specificity (0,2,0)
     is what beats the section 7 \`> *\` cage wherever they overlap (overflow,
     max-width, radius are all !important there too). */
  [data-slot="conversation.input.dock"] > [data-mobile-nav="composer-chips"] {
    display: flex !important;
    flex-flow: row nowrap !important;
    align-items: center !important;
    gap: 6px !important;
    order: 0 !important;
    flex: 0 1 auto !important;
    min-width: 0 !important;
    max-width: 100% !important;
    min-height: 26px !important;
    max-height: 26px !important;
    border-radius: 0 !important;
    overflow-x: auto !important;
    overflow-y: hidden !important;
    scrollbar-width: none !important;
  }
  [data-slot="conversation.input.dock"] > [data-mobile-nav="composer-chips"]::-webkit-scrollbar {
    display: none !important;
  }
  /* Parked controls shrink from whatever the row allowed them to the rail's
     26px pill scale: auto width again (no full-width rows here), tight
     height, and the chip font the rest of the rail uses. */
  [data-mobile-nav="composer-chips"] > * {
    flex: 0 0 auto !important;
    order: 0 !important;
    display: inline-flex !important;
    align-items: center !important;
    min-height: 26px !important;
    max-height: 26px !important;
    width: auto !important;
    max-width: none !important;
  }
  [data-mobile-nav="composer-chips"] button {
    box-sizing: border-box !important;
    height: 26px !important;
    min-height: 26px !important;
    max-height: 26px !important;
    width: auto !important;
    padding: 0 10px !important;
    gap: 5px !important;
    border-radius: 999px !important;
    font-size: 11.5px !important;
    line-height: 18px !important;
    white-space: nowrap !important;
  }
  /* The vision toggle is squeezed to a 28px icon-only button in the row
     (compat.css.ts); in the strip it is a 14px icon + text pill, so its
     label comes back. */
  [data-mobile-nav="composer-chips"] [data-vision-router-mode-toggle] > span {
    display: inline !important;
  }
  [data-mobile-nav="composer-chips"] [data-vision-router-mode-toggle] > svg:first-of-type {
    width: 14px !important;
    height: 14px !important;
  }
  /* The speed chip opens a menu of its own, anchored \`bottom: 100%\` to its
     trigger. Inside the strip — which is \`overflow-x: auto\`, so its content
     clips at the strip's box — that menu would be cut off. Same escape
     section 4 uses for the host's two menus: position: fixed leaves the clip
     behind and it lands as its own bottom sheet over the composer. */
  [class$="_composerSeat"]:has([data-zen-sheet-extras] [role="menu"]) {
    z-index: 60 !important;
  }
  [data-zen-sheet-extras] [role="menu"] {
    position: fixed !important;
    left: 0 !important;
    right: 0 !important;
    bottom: 0 !important;
    top: auto !important;
    margin: 0 !important;
    width: 100% !important;
    min-width: 0 !important;
    max-width: none !important;
    max-height: min(70dvh, 520px) !important;
    box-sizing: border-box !important;
    border-radius: 16px 16px 0 0 !important;
    border-bottom: none !important;
    padding: 8px 8px calc(8px + var(--mnav-sab)) !important;
    /* Above the page content behind the seat (the seat is raised to 60 by
       the rule above while a parked menu is open), below the session-info
       sheet's 70 (info.css.ts). */
    z-index: 61 !important;
    box-shadow: 0 -8px 32px rgba(0, 0, 0, .18) !important;
  }
  [data-zen-sheet-extras] [role="menu"] [role="menuitemradio"] {
    min-height: 48px !important;
    border-radius: 12px !important;
    font-size: 15px !important;
  }

  /* --- 4b. the official scroll-to-bottom button must not poke through the
     sheet (real-device follow-up, 2026-08-17) ---
     ChatView's own "jump to latest" button (aria-label t("chat.toBottom"))
     is \`position: sticky; z-index: 8\` inside the message column, not
     \`position: fixed\` — it never escapes to the same top-level stacking
     context our sheets get promoted to, so raising the sheet's z-index
     further does nothing (measured live: it still rendered on top at
     z-index 60 vs 8). Rather than chase engine-specific stacking-context
     semantics (Chromium and WebKit do not always agree here — see AGENTS.md
     CDP/document.hidden lesson for another instance of that), this hides
     the button outright while either sheet is open and lets it reappear on
     close: a plain \`display: none\` behind a live \`:has()\` read is correct
     regardless of which stacking rules the engine happens to apply.
     Selector: no hashed classes (dsh-client-ui-conversation lib/client.js,
     verified 2026-08-17) — \`data-chat-flow\` is the one stable attribute on
     the message column, and the button's wrapper is its only sibling
     (ChatView only ever renders the column and, conditionally, this one
     slot), so the adjacent-sibling combinator pins it precisely. */
  body:has(${PERM} [role="menu"]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  body:has(${MODEL} > [class$="_menu"]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  body:has(> [id$="-menu"][class$="_menu"]:is([role="menu"], [role="group"])) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  /* DSH 0.3.0-rc.3 document portal wrapper for the model menu. */
  body:has([data-document-portal] [data-model-menu]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  /* T70: the portaled permission menu (marked by effects/permission-sheet.ts). */
  body:has(> div[role="menu"][data-zen-sheet="perm"]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  /* UX-3: the portaled hero workspace menu, same treatment. */
  body:has(> div[role="menu"][data-zen-sheet="workspace"]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]),
  /* T-issue30: an inline menu a parked chip opened (escaped to a fixed
     sheet by 4a). */
  body:has([data-zen-sheet-extras] [role="menu"]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]) {
    display: none !important;
  }
  /* --- 4c. UX-3: the workspace switch lock ---
     Between picking a workspace in the hero sheet and the new blank session
     landing (selectWorkspace → POST /api/session/create → replaceMain
     remounts the conversation), the composer still belongs to the OLD blank
     session: a message sent in that window lands there and is then wiped by
     the remount, bouncing the UI back to the "choose a workspace" state.
     effects/permission-sheet.ts stamps data-zen-ws-switching on <html> for
     exactly that window — the lock releases when the conversation root's
     data-conversation-session has moved and the placeholder card is gone,
     with a 1.5 s cap — and the dim (not just pointer-events) makes the
     freeze visible instead of reading as a dead input. */
  html[data-zen-ws-switching] [data-slot="conversation.composer.bar"] {
    pointer-events: none !important;
    opacity: .6 !important;
  }
  /* --- 5. input box: two lines minimum, viewport-scaled maximum ---
     The official autosizer drives the box off the hidden mirror's height, so
     a min-height on the mirror IS the min-height of the field; the scroll cap
     rides the official custom property. 52px = 2 x 24px line box + 4px pad;
     the editing host keeps a 44px touch floor of its own. The max height
     scales with the dynamic viewport (112px..156px, 28dvh target) so a phone
     keyboard leaves room for the message list. The hero card keeps its own
     one-line collapse (misc.css pins _scroll/_grow while the placeholder
     shows). */
  [data-slot="conversation.composer.bar"] [class$="_card"] [class$="_mirror"] {
    min-height: 52px !important;
  }
  /* !important because our stylesheet loads earlier (index 8) than the host's
     ConversationRoot.module.css (index 112); both its hashed composerSeat
     class and [class$="_composerSeat"] have specificity (0,1,0), so without
     it the host's 336px declaration wins the cascade. */
  [class$="_composerSeat"] {
    --dsh-composer-text-max-height: clamp(112px, 28dvh, 156px) !important;
  }
  /* Pull the text in from the card's left border. Upstream insets the editing
     host by 16px while the control row below it starts 8px in (row padding,
     section 1), so the placeholder sat noticeably further out than the
     buttons under it and the field read as over-padded on a phone (reported
     2026-09-06). 12px squares it with the 12px of clear space on the right,
     giving the text a symmetric box, and closes most of the gap with the
     button row. Anchored on the editing host's own contract attribute rather
     than a hashed class. */
  [data-slot="conversation.composer.bar"] [data-composer-input] {
    padding-left: 12px !important;
    min-height: 44px !important;
  }

  /* --- 6. no divider above OR below the message list ---
     Instead of a rule the messages butt against, they fade near both edges.
     This used to be ONE mask-image on the message scroller; iOS WebKit
     turned that into fog over the header (user report 2026-08-23): a mask
     on a scroll container is applied in CONTENT coordinates there (the fade
     bands scroll away with the messages) and, worse, it breaks the
     container's own overflow clipping — content scrolled out of view keeps
     painting, straight over the header and status bar. Engine bug with no
     iOS escape hatch (every iOS browser is WebKit), so the fades moved off
     the scroller entirely:

     - fade-IN under the header: the header's own ::after, restyled into a
       20px gradient strip — styles/header.css.ts ("no header bottom line").
     - fade-OUT above the composer: nothing of ours. The official composer
       seat already carries \`background: linear-gradient(transparent 0,
       bg 36px)\` on its sticky self (dsh-client-ui-conversation lib/
       client.js .wSkVaW_composerSeat) and that is the entire visible
       effect; the mask's own bottom band landed inside the safe-area
       padding below the card and painted nothing. If the bottom edge ever
       reads harsh, hang a ::before strip off the seat the same way the
       header does — do NOT put a mask back on the scroller.

     Painted strips instead of a mask is a fair trade only because the page
     background is one flat color — which it is (--dsw-alias-bg-base). */
  [class$="_composerSeat"],
  [class$="_composerStack"] {
    border-top: none !important;
  }

  /* --- 7. dock entries become mini chips above the input card ---
     conversation.input.dock is display:contents (inline style), so its
     entries are stacked rows of the composer column. Forcing the slot itself
     to flex turns them into ONE scrollable chip line outside and above the
     card. Written against the slot, not against any particular plugin's chip
     (the git branch chip and the todo panel are third-party and may not be
     installed at all). */
  [data-slot="conversation.input.dock"] {
    display: flex !important;
    flex-flow: row nowrap !important;
    align-items: center !important;
    gap: 6px !important;
    min-width: 0 !important;
    margin: 0 16px !important;
    overflow-x: auto !important;
    overflow-y: hidden !important;
    scrollbar-width: none !important;
    /* The dock is itself a flex ITEM of the composer stack, and the
       new-session hero pins that stack to a fixed height. overflow-x:auto
       above makes this a scroll container, which drops a flex item's
       automatic minimum size to 0 — so the hero squeezed the dock to ~5px
       and the attachment chips slid under the card drawn after it (only the
       top sliver of a thumbnail showed; reported from a real phone,
       2026-08-26). Refuse the squeeze: natural height, the stack centers a
       few px lower instead. In-chat the column is not height-pinned and this
       is a no-op. */
    flex-shrink: 0 !important;
  }
  [data-slot="conversation.input.dock"]::-webkit-scrollbar {
    display: none !important;
  }
  [data-slot="conversation.input.dock"] > :where(:not([data-slot-item])),
  [data-slot="conversation.input.dock"] > :where([data-slot-item]) > * {
    flex: 0 0 auto !important;
    max-width: 70% !important;
    min-height: 26px !important;
    max-height: 26px !important;
    border-radius: 999px !important;
    font-size: 11.5px !important;
    line-height: 18px !important;
    overflow: hidden !important;
  }
  /* The git-graph chip carries a 34px tablet target from misc.css; that
     selector is more specific, so restate it at the phone breakpoint. */
  [data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor] [data-gitgraph-chip] {
    min-height: 26px !important;
    padding: 0 10px !important;
    font-size: 11.5px !important;
  }
  /* --- 7a. the native to-do card opts OUT of the 26px pill cage ---
     conversation.input.dock is not only a chip rail: DSH's own TodoPanel
     (dsh-client-ui-conversation) registers here, and it is an expandable
     card, not a pill — tapping its header renders the to-do list INSIDE
     itself. The cage's max-height:26px + overflow:hidden left that list
     rendered but clipped to nothing, so on a phone the bar looked dead:
     aria-expanded flipped, 8 rows mounted at 216px, and the card still
     painted 26px tall (measured live, 2026-08-20). Give it the official
     geometry back — full row, natural height, 12px radius. Its list caps
     itself at 180px with its own scroller, so this cannot run into the
     composer. Anchored on the official data-testid, a stable contract
     marker rather than a hashed class name. */
  [data-slot="conversation.input.dock"] > [data-testid="todo-panel"],
  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-testid="todo-panel"] {
    /* A whole line to itself. It shared line 0 with the pills until the goal
       bar turned up (2026-09-06): two full-width things on one nowrap line
       meant the to-do header shrank to a stub and the goal bar ran off the
       right edge. Both are status strips you read at a glance, so they stack
       — see the line policy in 7c. */
    flex: 1 0 100% !important;
    order: 1 !important;
    min-width: 0 !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    overflow: visible !important;
    border-radius: 12px !important;
    /* The cage shrinks dock text to 11.5px/18px; the card's rows inherit it
       and turn cramped. Restore the official 13px body scale. */
    font-size: 13px !important;
    line-height: normal !important;
  }

  /* --- 7b. attachment chips (S7.1) ---
     Our own dock entry opts OUT of the 26px pill cage above: an image chip is
     a 36px tile. The row sits tight under the card's top edge, so the chips
     read as part of the composer rather than as a floating strip.

     It also takes the LAST line of its own (line policy in 7c): a tile beside
     the to-do chip on one nowrap line squeezed that chip down to an
     unreadable stub, with a long file name pushing the rest off-screen
     (reported 2026-08-22). The chips stay on ONE line and scroll sideways
     instead of stacking, so the composer never grows taller as attachments
     pile up. */
  [data-slot="conversation.input.dock"] > [data-mobile-nav="attach-chips"],
  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-mobile-nav="attach-chips"] {
    display: flex !important;
    flex: 1 0 100% !important;
    flex-wrap: nowrap !important;
    order: 4 !important;
    align-items: center !important;
    gap: 6px !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    border-radius: 0 !important;
    overflow-x: auto !important;
    overflow-y: hidden !important;
    scrollbar-width: none !important;
    -webkit-overflow-scrolling: touch;
    margin-bottom: 0;
  }
  [data-mobile-nav="attach-chips"]::-webkit-scrollbar {
    display: none !important;
  }

  /* --- 7b2. the T34 remote-status banner opts OUT of the cage ---
     Same class of entry as the to-do card (7a): a full-width status strip,
     not a pill. dsh-zen-remote's remote banner registers into this dock at
     order 15 when a remote session is offline or closed (T34) — the 26px
     cage would clip the copy to one unreadable sliver. A whole line of its
     own, natural height. */
  [data-slot="conversation.input.dock"] > [data-zen-remote="remote-banner"],
  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-zen-remote="remote-banner"] {
    flex: 1 0 100% !important;
    order: 2 !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    overflow: visible !important;
    border-radius: 12px !important;
    font-size: 12px !important;
    line-height: 18px !important;
  }

  /* --- 7c. the queue strip opts OUT of the cage, on a line of its own ---
     Third entry that is not a pill. conversation.input.dock is a \`list\` slot
     and DSH's own QueueDock registers into it at order 20 (id \`queue\`,
     dsh-client-ui-conversation) — a 36px row per queued message, or a
     collapsible "N 条排队消息" header once there is more than one. The 26px
     cage above clipped it to a sliver: on a phone a queued message showed as
     a grey stub poking out from behind the input card, unreadable and with
     its edit / delete / send buttons cut off (reported 2026-08-22, same
     failure the to-do card hit in 7a).

     Two things are restored. Geometry: the official row height back, and the
     dock's own composer-column sizing dropped — its width/max-width are
     calc()s over the composer card variables and its bottom margin is
     negative by design (upstream tucks the strip UNDER the card), none of
     which survives being a flex item of our chip rail.

     Layout — the line policy for the whole rail, now that three things want
     room on it. The pills (the to-do card, a branch chip, whatever else
     registers) keep order 0 and share the top line, still scrolling
     horizontally. The queue takes the next line (order 1). The attachment
     chips take the last one (order 2, 7b), so what the user is about to send
     sits closest to the input it will be sent from. The rail only wraps
     while one of the two full-width entries exists, so a session with
     neither keeps the original single scrolling chip line. */
  [data-slot="conversation.input.dock"]:has([data-queue-dock], [data-mobile-nav="attach-chips"], [data-testid="todo-panel"], [data-goal-bar], .timeline-dock) {
    flex-wrap: wrap !important;
  }
  [data-slot="conversation.input.dock"] > [data-queue-dock],
  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-queue-dock] {
    flex: 1 0 100% !important;
    order: 3 !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    margin: 0 !important;
    padding: 0 !important;
    border-radius: 0 !important;
    overflow: visible !important;
    font-size: 13px !important;
    line-height: normal !important;
  }
  /* dsh-client-ui-goal's status strip (its own \`data-goal-bar\` marker; it
     registers into this dock at order 10). Fourth thing here that is not a
     pill: a row carrying the objective text plus pause / edit / delete
     buttons, so the 26px cage clipped its buttons off the right edge and the
     nowrap line pushed what was left off screen (reported 2026-09-06). Same
     treatment the queue gets — a line of its own, official geometry back. */
  [data-slot="conversation.input.dock"] > [data-goal-bar],
  [data-slot="conversation.input.dock"] > [data-slot-item] > [data-goal-bar] {
    flex: 1 0 100% !important;
    order: 2 !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    border-radius: 12px !important;
    overflow: visible !important;
    font-size: 13px !important;
    line-height: normal !important;
  }
  /* dsh-timeline's task-tree progress strip (.timeline-dock) renders a 36px
     flex bar (.timeline-dock-bar) with title, progress track, percentage, and
     expand button. The 26px pill cage clipped its bottom 10px via
     max-height:26px + overflow:hidden, pushing the centered text toward the
     bottom edge and capping its width at 70%. Opt it out onto its own full-
     width line with natural height so every child aligns on the bar's true
     vertical center. */
  [data-slot="conversation.input.dock"] > .timeline-dock,
  [data-slot="conversation.input.dock"] > [data-slot-item] > .timeline-dock {
    flex: 1 0 100% !important;
    order: 2 !important;
    min-width: 0 !important;
    max-width: none !important;
    min-height: 0 !important;
    max-height: none !important;
    margin: 0 !important;
    border-radius: var(--dsw-radius-md, 12px) !important;
    overflow: visible !important;
    font-size: 13px !important;
    line-height: 20px !important;
  }
  [data-slot="conversation.input.dock"] .timeline-dock-bar {
    width: 100% !important;
    max-width: none !important;
  }
  [data-slot="conversation.input.dock"] .timeline-dock-percent {
    text-box: trim-both cap alphabetic;
  }

  /* The panel is the dock's only child; upstream rounds its top corners only
     and drops the bottom border, because there it is half-hidden behind the
     card. On its own line it is a free-standing strip, so close it up. */
  [data-slot="conversation.input.dock"] [data-queue-dock] > * {
    border-radius: 12px !important;
  }
  [data-slot="conversation.input.dock"] [data-queue-dock] > *::after {
    border-bottom: 1px solid var(--dsw-alias-border-l1) !important;
  }

  [data-mobile-nav="attach-chip"] {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: 0 0 auto;
    max-width: 44vw;
    background: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, .12));
    color: var(--dsw-alias-label-primary, inherit);
  }
  [data-mobile-nav="attach-chip"][data-kind="file"] {
    height: 26px;
    padding: 0 4px 0 8px;
    border-radius: 999px;
    font-size: 11.5px;
    line-height: 18px;
  }
  /* An image chip is the thumbnail: no name line, the filename lives in the
     title attribute (and in the draft text right below). */
  [data-mobile-nav="attach-chip"][data-kind="image"] {
    width: 36px;
    height: 36px;
    padding: 0;
    border-radius: 8px;
  }
  [data-mobile-nav="attach-chip-art"] {
    position: relative;
    display: grid;
    place-items: center;
    flex: none;
    overflow: hidden;
  }
  [data-kind="file"] > [data-mobile-nav="attach-chip-art"] {
    width: 16px;
    height: 16px;
    opacity: .7;
  }
  [data-kind="image"] > [data-mobile-nav="attach-chip-art"] {
    width: 100%;
    height: 100%;
    border-radius: 8px;
  }
  /* The <img> is stacked over the paperclip, not swapped for it: a format the
     engine cannot decode (HEIC outside WebKit) simply paints nothing and the
     icon shows through — no onError state to carry. */
  [data-mobile-nav="attach-chip-art"] img {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    object-fit: cover;
    background: var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, .18));
  }
  [data-mobile-nav="attach-chip-name"] {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  [data-mobile-nav="attach-chip-remove"] {
    position: relative;
    display: grid;
    place-items: center;
    flex: none;
    width: 18px;
    height: 18px;
    padding: 0;
    border: none;
    border-radius: 999px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    touch-action: manipulation;
  }
  [data-mobile-nav="attach-chip-remove"]::before {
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
  /* On a tile the × floats in the corner over the picture, so it needs its own
     ground to stay legible against an arbitrary photo. */
  [data-kind="image"] > [data-mobile-nav="attach-chip-remove"] {
    position: absolute;
    top: 1px;
    right: 1px;
    width: 16px;
    height: 16px;
    background: rgba(0, 0, 0, .55);
    color: #fff;
  }
  [data-kind="image"] > [data-mobile-nav="attach-chip-remove"]::before {
    top: -1px;
    right: -1px;
    left: auto;
    transform: none;
  }
  [data-mobile-nav="attach-chip-remove"]:active svg {
    transform: scale(.9);
    transform-origin: center;
  }

  /* --- 8. the official stats strip leaves the composer ---
     Its data moves into the session info card (S4). The row is the composer
     dock's own \`_root\` entry; the slot itself stays live for later entries. */
  [data-slot="conversation.composer.dock"] > [class$="_root"],
  [data-slot="conversation.composer.dock"] > [data-slot-item] > [class$="_root"],
  [data-slot="conversation.composer.dock"] > [data-composer-stat],
  [data-slot="conversation.composer.dock"] > [data-slot-item] > [data-composer-stat] {
    display: none !important;
  }

  /* --- 9. the attachment button (S7; its file input is hidden at the top of
     this file, at every width) --- */
  [data-mobile-nav="attach-wrap"] {
    position: relative;
    flex: none !important;
    display: inline-flex !important;
    align-items: center !important;
  }
  [data-mobile-nav="attach"] {
    position: relative;
    width: 28px !important;
    height: 28px !important;
    flex: none !important;
    display: grid !important;
    place-items: center !important;
    padding: 0 !important;
    border: none !important;
    border-radius: 999px !important;
    background: var(--dsw-specific-selector, rgba(127, 127, 127, .12));
    color: var(--dsw-alias-label-primary, inherit);
    cursor: pointer;
    touch-action: manipulation;
  }
  [data-mobile-nav="attach"]:active {
    transform: scale(.94);
    transition: transform .12s;
  }
  /* Busy: a ring sweeps around the paperclip. Drawn with a conic gradient in
     a pseudo-element rather than a spinner node, so the official React tree
     around us has nothing extra to re-render (same reasoning as the model
     pill's mask icon, S3.1). */
  [data-mobile-nav="attach"][data-busy]::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: 999px;
    background: conic-gradient(from 0deg, transparent 0 65%, currentColor 100%);
    mask: radial-gradient(closest-side, transparent calc(100% - 2px), #000 calc(100% - 2px));
    -webkit-mask: radial-gradient(closest-side, transparent calc(100% - 2px), #000 calc(100% - 2px));
    animation: mnav-attach-spin .9s linear infinite;
    pointer-events: none;
  }
  @keyframes mnav-attach-spin {
    to { transform: rotate(1turn); }
  }
  @media (prefers-reduced-motion: reduce) {
    [data-mobile-nav="attach"][data-busy]::after {
      animation-duration: 3s;
    }
  }
  /* Failure note: one line above the button, tap-to-dismiss. Sits on the
     composer card (z 2) rather than in an overlay layer — nothing here needs
     to clear the permission/model sheets. */
  [data-mobile-nav="attach-error"] {
    position: absolute;
    bottom: calc(100% + 6px);
    left: 0;
    z-index: 2;
    max-width: 62vw;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    border-radius: 8px;
    font-size: 12px;
    line-height: 1.3;
    background: var(--dsw-alias-bg-layer-2, rgba(0, 0, 0, .82));
    color: var(--dsw-alias-label-primary, #fff);
    box-shadow: 0 2px 8px rgba(0, 0, 0, .24);
  }
  [data-mobile-nav="attach-error-text"] {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  [data-mobile-nav="attach-error-dismiss"] {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 24px;
    min-height: 24px;
    border: none;
    background: transparent;
    color: inherit;
    padding: 0;
    font-size: 12px;
    line-height: 1;
    cursor: pointer;
    touch-action: manipulation;
  }

  /* --- 9. home-indicator clearance (S4.1, 2026-08-17) ---
     Applied on the box-generating _root child rather than the display:contents
     slot wrapper, reading --mnav-sab so ?mobile-nav-inset=54,34 can regress
     it off-device. Use 12px..20px in mobile browser tabs, and 22px..28px in
     installed standalone PWAs (see media rule below) so the composer keeps
     comfortable bottom breathing room even under auto viewport-fit where
     env(safe-area-inset-bottom) reports 0px. */
  [data-slot="conversation.composer.bar"] > [class$="_root"] {
    padding-bottom: clamp(12px, var(--mnav-sab), 20px) !important;
  }

  /* S10 keyboard avoid: effects/keyboard-avoid.ts mirrors the band of the
     layout viewport hidden behind the software keyboard into --mnav-kb-lift
     and stamps the html attribute while (and only while) it is non-zero —
     a resting transform, even translateY(0), would silently become the
     containing block for any fixed-position descendant of the bar. In every
     environment where the browser's own focus-reveal works the attribute is
     simply never set.
     The target is the slot's _root CHILD, not the slot wrapper: the wrapper
     is display:contents — it generates no box, so a transform on it is a
     silent no-op (found live on-device via CDP, 2026-08-21; the variable and
     attribute were set and nothing moved). */
  html[data-mnav-kb] [data-slot="conversation.composer.bar"] > [class$="_root"] {
    transform: translateY(calc(-1 * var(--mnav-kb-lift, 0px)));
  }
}

@media (max-width: 767px) and (display-mode: standalone) {
  [data-slot="conversation.composer.bar"] > [class$="_root"] {
    padding-bottom: clamp(22px, var(--mnav-sab), 28px) !important;
  }
}

/* The attachment button and its preview row only exist for the phone shell.
   Both render at every width (the slots are not breakpoint-aware), so both
   need hiding here — the dock-row rules that shape the chips live in the
   < 768px block and would otherwise leave a bare, unstyled chip line in the
   desktop composer. */
@media (min-width: 768px) {
  [data-mobile-nav="attach"],
  [data-mobile-nav="attach-chips"] {
    display: none !important;
  }
  [data-mobile-nav="attach-wrap"] {
    display: none !important;
  }
}
`
