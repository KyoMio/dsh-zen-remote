// Remote-session entry hiding (T41b). Separate from MOBILE_CSS on purpose:
// the phone stylesheet is injected behind apply's desktop gate, while these
// rules must hold on every sub-client surface (phone browser, desktop-width
// browser, desktop app) — they are keyed on the html-level remote-session
// attribute, which only a virtual (relay) session ever sets, so a host-role
// deployment never matches any of them. Plugin-specific remote-session rules
// live in src/client/adapter-rules/ and are injected alongside this core sheet.

export const REMOTE_SESSION_CSS = `/* ---------- remote session: hide the open-on-the-server-machine entries ----------
   A remote session's files live on the relay SERVER; every "open" control here
   would act on the machine the DSH process runs on, not the one the browser is
   on. Hidden while the current session is remote (html[data-zr-remote-session]):
   - [data-open-target] is dsh-client-ui-open-in-app's own mount marker (RT
     dsh-client-ui-open-in-app lib/client.js ~325: the split-button anchor
     React renders with data-open-target={kind}) — one selector covers the
     session-header "Open In..." button, the document-preview actions, AND the
     "Open / Show in Finder / Choose an application" buttons of the changes
     panel and the deliverable cards (RT dsh-client-ui-deliverables
     lib/client.js ~1702, ~1963: those cards render the open-in-app package's
     FileRouteAction through the deliverables.file.actions and
     deliverables.review.file.actions slots, the same OpenTargetButton anchor).
     The attribute is the component's own contract, not a generated class. */
html[data-zr-remote-session="1"] [data-open-target] {
  display: none !important;
}

/* ---------- via-gateway browser: hide host-machine actions ----------
   A browser reaching DSH through the gateway sits on another device, so host
   controls that open paths or the host settings document act on the wrong
   machine even for a local session. The marker is written from
   isPwaGatewayContext; local direct pages never carry it.
   - [data-open-target]: the same open-in-app anchor as above.
   - settings.action's general item: the "open settings document" button.
   - marked context-menu rows: disabled open-in-app host items tagged by
     syncViaGatewayMenuItems (reveal / open with application), leaving
     sidebar, float, copy path and download enabled and visible. */
html[data-zr-via-gateway="1"] [data-open-target] {
  display: none !important;
}
html[data-zr-via-gateway="1"] [data-slot="settings.action"] [data-slot-item][data-plugin="@deepseek-ai/dsh-client-ui-settings-general"] {
  display: none !important;
}
html[data-zr-via-gateway="1"] [data-context-menu] button[role="menuitem"][data-zr-via-gateway-host-item] {
  display: none !important;
}

/* ---------- T52/T74: model-menu groups follow the session's side ----------
   The model catalog is GLOBAL (one shared load per page), so the merged
   catalog shows the server's groups everywhere; but a selection is only
   runnable on the side the open session lives on — the interceptor refuses
   the other side with a clear message. Hide what cannot run.

   What changed and why the mechanism is a STAMP now (T74): through 0.1.7
   each menu group rendered aria-labelledby="<useId>-<group.id>" (RT017
   dsh-client-ui-model-selection lib/client.js ~824-830) — the group id was
   IN the attribute, and rules could key on a virtual group's "zr~" prefix
   directly. 0.2.0 renders the groups with the primitives' MenuGroup
   instead (RT dsh-client-ui-primitives lib/index.js ~4283-4304): the
   section's aria-labelledby carries ONLY the useId, the heading is a child
   div[data-menu-group-heading], and the menu container is a div whose id
   ends in "-models" with role="menu" (RT dsh-client-ui-model-selection
   lib/client.js ~974-980). Two consequences killed the old rules: a group
   section no longer says anywhere in its markup which group it is, and the
   same MenuGroup renders OTHER menus' groups too — the old
   [role="menu"] section[role="group"] scope alone was too wide and would
   have hidden every unmarked group of every menu in a remote session
   (leaving just the search box), while missing the server's groups in
   local ones.

   The new keys on what EVERY version actually renders, the heading text:
   each virtual group's name is prefixed with the invisible WORD JOINER
   (VIRTUAL_GROUP_NAME_MARK, virtual-id.ts; written by mergeModelCatalogs).
   The browser effect (effects/model-group-side.ts) reads each group's
   heading and stamps data-zr-group="remote|local" on the section — but
   only inside a CONTAINER (the sections' shared parent element) that holds
   at least one marked heading. That container rule is what scopes these
   rules to the model menu alone WITHOUT assuming menu structure: an
   unpaired client's model menu, every other menu, and the whole rest of
   the page hold no marked heading, receive no stamp, and match neither
   rule. And since the merged catalog only ever APPENDS virtual groups to
   the local list, within a decided container the unmarked groups are
   exactly the local ones — mixed containers (the norm) decide each group
   separately. The menu is a portal under <body>, but <html> is still its
   ancestor, so the html-level session attribute scopes both rules. If the
   effect is not running (uninstalled, or a host-role page that never had
   it), no stamp exists and both rules go inert — nothing stays hidden.

   KNOWN BOUNDARY (accepted, not fixed): in a remote session, searching the
   model menu and pressing Enter can commit a HIDDEN local model — the
   interceptor refuses it with its usual message.

   MS-4, several paired servers: each remote group heading also carries its
   server id (zero-width bits after the mark, virtual-id.ts
   encodeServerIdZeroWidth), and the effect reads the open session's server
   off html[data-zr-remote-server] (effects/remote-session.ts). A remote
   group of a DIFFERENT server is stamped "remote-other": hidden inside a
   remote session (only the open session's own server's models can run
   there) and, like every remote group, outside one. */
html[data-zr-remote-session="1"] section[role="group"][data-zr-group="local"] {
  display: none !important;
}
html[data-zr-remote-session="1"] section[role="group"][data-zr-group="remote-other"] {
  display: none !important;
}
html:not([data-zr-remote-session]) section[role="group"][data-zr-group="remote"] {
  display: none !important;
}
html:not([data-zr-remote-session]) section[role="group"][data-zr-group="remote-other"] {
  display: none !important;
}

/* ---------- T52-fix: hide the virtual groups in NATIVE <option> pickers ----
   The model menu above is React DOM, but dsh-vision-router's settings render
   its vision-backend picker as a native <select> of <option value={group.id}>
   rows, and its filter (dsh-vision-router lib/client.js:661-670
   filterVisionBackendGroups) drops only vision-http / vision-chain / *-vision
   — a merged virtual group ("zr~<id>~…") survives into that picker even
   though a server model can never be a LOCAL vision backend (the router calls
   providers from the machine it runs on). Native <option> rows honor
   display:none in the dropdown list, so this hides them wherever they appear:
   - no scoping attribute on purpose: a virtual group is not a runnable
     backend in ANY local context, and the option element itself carries the
     value — no host-depth assumption, no :has();
   - when the vision router (or any other <option>-rendering surface) is not
     installed, nothing matches — dead rule, zero cost;
   - zen-remote's own surfaces are checked: our settings forms render fixed
     enum options ("web" / "desktop-client" / role kinds /
     configForm enum strings, src/client/settings/SettingsSection.tsx:641,690-701)
     and none can start with "zr~" (virtual group ids only ever exist inside
     model-catalog payloads and model-selection arguments). */
option[value^="zr~"] {
  display: none !important;
}

/* ---------- remote session: hide the session-export menu item (T51, T51-fix) ----------
   A remote session's log lives on the relay server and the backend refuses
   /api/session.export for a virtual id with 403 remote-unsupported
   (fetch-route-intercept.ts) — the item would only ever end in the "Export
   failed" modal, so it is hidden IN THE MENU (T51-fix: the anchor button
   stays, because it also opens the 反馈 entry, which a remote session can
   still use). The DOM, verified against RT:
   - the Menu renders its anchor and its list as SIBLINGS inside its own
     span root (RT dsh-client-ui-primitives lib/index.js ~4265-4273:
     children = [anchor, portal ? createPortal(list) : list]), and the
     export Menu passes no portal flag (default false, ~3923) — so the list
     is the anchor's next sibling, matched by the general-sibling
     combinator below;
   - the list surface carries role="menu" (Menu passes it at ~4243;
     MenuSurface spreads ...props onto its root div, ~3778-3795) and the
     items viewport inside it is div[role="presentation"] (~4249-4252);
   - every data item is ONE div (the itemWrap wrapper, ~4143), so
     :first-child of the viewport is the FIRST item — and the export
     package puts 下载/导出 first by construction (RT dsh-session-log-export
     lib/client.js 202-206, the optional feedback entry appended after at
     207-211).
   The anchor button class suffix is matched the way compat.css.ts matches
   module classes (the hash prefix is build-local, "_moreButton" is the
   source name; unique in this slot — the only other moreButton in the RT
   tree, dsh-client-ui-sidebar-documentpreview lib/client.excel.js, lives in
   the sidebar, never under conversation.session.header.utilities).
   Known costs, accepted: with the feedback UI absent the menu's only item
   is the export, so the opened menu is EMPTY; and keyboard navigation still
   steps into the hidden item (focusable but invisible) until activated or
   escaped — it cannot be triggered through the visibility, only tabbed
   past blindly. */
html[data-zr-remote-session="1"] [data-slot="conversation.session.header.utilities"] [class$="_moreButton"] ~ [role="menu"] > [role="presentation"] > :first-child {
  display: none !important;
}
/* DSH 0.3.0-rc.3: the session header ⋯ is a context-menu trigger whose
   portal renders the export actions as role=menuitem buttons. The observer in
   effects/remote-session.ts marks only the export rows (never feedback, never
   workspace or local-session menus), and this rule hides those rows while
   the session is remote. */
html[data-zr-remote-session="1"] [data-context-menu] button[role="menuitem"][data-zen-remote-export-item] {
  display: none !important;
}

/* ---------- remote session: the "save to this machine" action (2.2.6) ----------
   One class, owned by this plugin (no host module class, no hash): the
   deliverable-card entry renders it in the card's own actions cell, the
   document-preview entry in the preview header where open-in-app's control
   sits (that one is hidden remotely by the [data-open-target] rule above,
   so this is the only action left there). Both entries only MOUNT for a
   virtual session, so the html attribute gate is belt-and-braces, not the
   decision.
   The palette variables are the host's own (label-secondary / border-l1 /
   interactive-bg-hover / state-error), which keeps light/dark identical to
   the cards around it without copying a theme. */
html[data-zr-remote-session="1"] .zr-download-action,
html[data-zr-via-gateway="1"] .zr-download-action {
  box-sizing: border-box;
  flex: none;
  font: inherit;
  font-size: 12px;
  line-height: 18px;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
  background: transparent;
  border: 0.5px solid var(--dsw-alias-border-l1, #d9dde3);
  border-radius: var(--dsw-radius-sm, 4px);
  padding: 1px 8px;
  cursor: pointer;
  white-space: nowrap;
}
html[data-zr-remote-session="1"] .zr-file-actions,
html[data-zr-via-gateway="1"] .zr-file-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
html[data-zr-remote-session="1"] .zr-download-action.zr-file-action-compact,
html[data-zr-via-gateway="1"] .zr-download-action.zr-file-action-compact {
  padding: 1px 6px;
  font-size: 11px;
  line-height: 16px;
}
html[data-zr-remote-session="1"] .zr-download-action:focus:not(:focus-visible),
html[data-zr-via-gateway="1"] .zr-download-action:focus:not(:focus-visible) {
  outline: none;
}
html[data-zr-remote-session="1"] .zr-download-action:focus-visible,
html[data-zr-via-gateway="1"] .zr-download-action:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, var(--zr-focus-ring, #2f55c6)));
  outline-offset: 1px;
}
html[data-zr-remote-session="1"] .zr-download-action[data-phase="busy"],
html[data-zr-via-gateway="1"] .zr-download-action[data-phase="busy"] {
  cursor: progress;
  opacity: 0.7;
}
html[data-zr-remote-session="1"] .zr-download-action[data-phase="error"],
html[data-zr-via-gateway="1"] .zr-download-action[data-phase="error"] {
  color: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 68%, var(--dsw-alias-label-primary, var(--zr-label-primary, #111827)));
  border-color: var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b));
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 3%, transparent);
}
html[data-zr-remote-session="1"] .zr-download-action[data-phase="ready"],
html[data-zr-via-gateway="1"] .zr-download-action[data-phase="ready"] {
  color: var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6));
  background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)) 10%, transparent);
  border-color: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)) 40%, transparent);
  font-weight: 500;
}
@media (hover: hover) {
  html[data-zr-remote-session="1"] .zr-download-action:hover,
  html[data-zr-via-gateway="1"] .zr-download-action:hover {
    color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
    background: var(--dsw-alias-interactive-bg-hover, rgba(0, 0, 0, 0.05));
  }
  html[data-zr-remote-session="1"] .zr-download-action[data-phase="ready"]:hover,
  html[data-zr-via-gateway="1"] .zr-download-action[data-phase="ready"]:hover {
    color: var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6));
    background: color-mix(in srgb, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)) 16%, transparent);
  }
}

/* ---------- hide inactive remote workspaces in the sidebar tree ----------
   Only targets sidebar [role="tree"] workspace rows stamped by
   effects/remote-workspace-visibility.ts; never touches New Session
   workspace pickers (role="menu") or local workspaces. */
[role="tree"] [role="treeitem"][data-row-key^="workspace:zr~"][data-zr-hidden-ws="1"] {
  display: none !important;
}

[data-context-menu] button[role="menuitem"][data-zr-remote-hide-item="1"] {
  display: none !important;
}

[data-submenu-layout] button[role="menuitem"][data-zr-remote-hide-item="1"] {
  display: none !important;
}
`
