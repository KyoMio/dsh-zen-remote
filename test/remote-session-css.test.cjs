const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const css = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'client', 'styles', 'remote-session.css.ts'),
  'utf8',
)
// The template literal is the shipped stylesheet; slice past the module
// comment so assertion regexes can't match prose.
const start = css.indexOf('export const REMOTE_SESSION_CSS = `')
const sheet = css.slice(start)
assert.ok(sheet.length > 0, 'the template literal must exist')

const sidebarRuleSource = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'client', 'adapter-rules', 'dsh-better-sidebar.ts'),
  'utf8',
)
const sidebarStart = sidebarRuleSource.indexOf('export const DSH_BETTER_SIDEBAR_REMOTE_SESSION_CSS = `')
const sidebarSheet = sidebarRuleSource.slice(sidebarStart)
assert.ok(sidebarSheet.length > 0, 'the dsh-better-sidebar adapter stylesheet must exist')

test('adapter registry wires the sidebar stylesheet into CLIENT_ADAPTER_RULES at runtime', async () => {
  const { CLIENT_ADAPTER_RULES } = await import('../src/client/adapter-rules/index.ts')
  const { DSH_BETTER_SIDEBAR_REMOTE_SESSION_CSS } = await import('../src/client/adapter-rules/dsh-better-sidebar.ts')
  const entry = CLIENT_ADAPTER_RULES.find((rule) => rule.plugin === 'dsh-better-sidebar')
  assert.ok(entry !== undefined, 'dsh-better-sidebar rule must be registered in CLIENT_ADAPTER_RULES')
  assert.equal(entry.remoteSessionCss, DSH_BETTER_SIDEBAR_REMOTE_SESSION_CSS)
})

/*
 * The model-menu group rules (T52) and the native-option rule (T52-fix) both
 * key on attributes the COMPONENTS themselves write, so their shape is worth
 * pinning: a selector that stopped matching would degrade silently (the
 * interceptor's refusal messages are the backstop), and one that matched too
 * much would hide selectable rows in menus we never meant to touch.
 */

test('T74: the model-menu group rules key on the data-zr-group stamp and the html-level session attribute', () => {
  // A remote session hides the groups the effect stamped LOCAL…
  assert.match(
    sheet,
    /html\[data-zr-remote-session="1"\] section\[role="group"\]\[data-zr-group="local"\] \{\s*display: none !important;/,
  )
  // …every other context hides the stamped-REMOTE ones.
  assert.match(
    sheet,
    /html:not\(\[data-zr-remote-session\]\) section\[role="group"\]\[data-zr-group="remote"\] \{\s*display: none !important;/,
  )
  // The 0.1.7-era rules that keyed on the group id inside aria-labelledby
  // must be GONE: 0.2.0's MenuGroup carries only a useId there (the group id
  // is nowhere in the markup), and the same component renders other menus'
  // groups — a surviving attribute-prefix rule would misfire in BOTH
  // directions (hide everything in a remote session's model menu, miss the
  // server's groups in local ones).
  assert.ok(!sheet.includes('aria-labelledby*="zr~"'), 'the aria-prefix group rules must not survive')
  // No [role="menu"] scoping on the stamp rules: the container rule of the
  // classifier is what scopes them, not a structural guess about menus.
  assert.ok(
    !/\[role="menu"\] section\[role="group"\]\[data-zr-group/.test(sheet),
    'the stamp rules carry no menu-structure scope',
  )
})

test('MS-4: another paired server\'s groups (remote-other) hide in a remote session AND outside one', () => {
  // A remote session on server A shows only A's groups: B's are stamped
  // remote-other by the effect and hidden here…
  assert.match(
    sheet,
    /html\[data-zr-remote-session="1"\] section\[role="group"\]\[data-zr-group="remote-other"\] \{\s*display: none !important;/,
  )
  // …and a local session hides every remote group, remote-other included.
  assert.match(
    sheet,
    /html:not\(\[data-zr-remote-session\]\) section\[role="group"\]\[data-zr-group="remote-other"\] \{\s*display: none !important;/,
  )
  // The plain-remote stamp must NOT be hidden inside a remote session —
  // those are the open session's own server's groups.
  assert.ok(
    !/html\[data-zr-remote-session="1"\] section\[role="group"\]\[data-zr-group="remote"\]/.test(sheet),
    'the session\'s own server groups stay visible',
  )
})

test('T52-fix: native <option> rows with a virtual group value are hidden unconditionally', () => {
  // dsh-vision-router's settings render its vision-backend picker as
  // <option value={group.id}> and its filter keeps zr~ groups; a virtual
  // group is never a runnable LOCAL backend, so the rule carries no session
  // scoping — the value prefix on the option element is the whole gate.
  assert.match(sheet, /option\[value\^="zr~"\] \{\s*display: none !important;/)
  // The gate is anchored at the START of the value: a group id that merely
  // CONTAINS "zr~" must not be caught.
  assert.ok(!/option\[value\*="zr~"\]/.test(sheet), 'no contains-match on the option value')
})

test('T51: the export menu-item rule is gated on the session attribute and locked to the FIRST item', () => {
  // The exact selector, character for character: the html-level remote-
  // session gate, the utilities-slot anchor, the anchor's sibling menu
  // surface, its items viewport, and `> :first-child`. The first item is
  // the export by construction (the feedback entry is appended AFTER it),
  // so anything wider — `*`, or a rule without the session gate — would
  // hide entries a remote session must keep, or fire on local sessions.
  assert.match(
    sheet,
    /html\[data-zr-remote-session="1"\] \[data-slot="conversation\.session\.header\.utilities"\] \[class\$="_moreButton"\] ~ \[role="menu"\] > \[role="presentation"\] > :first-child \{\s*display: none !important;/,
  )
  // No weaker shape may exist alongside: the child must not be the
  // universal selector, and the anchor chain must never appear WITHOUT the
  // html-level gate in front.
  assert.ok(
    !sheet.includes('[role="presentation"] > *'),
    'the export item is pinned to :first-child, not matched by `>` + universal',
  )
  assert.ok(
    !/\[data-slot="conversation\.session\.header\.utilities"\] \[class\$="_moreButton"\]/.test(
      sheet.replace(/html\[data-zr-remote-session="1"\] \[data-slot="conversation\.session\.header\.utilities"\] \[class\$="_moreButton"\]/g, ''),
    ),
    'every use of the utilities-slot anchor chain sits behind the session gate',
  )
  assert.match(
    sheet,
    /html\[data-zr-remote-session="1"\] \[data-context-menu\] button\[role="menuitem"\]\[data-zen-remote-export-item\] \{\s*display: none !important;/,
    'the 0.3.0 context-menu portal export rows are hidden behind the session gate',
  )
})

test('0.3.0 export menu: the observer marks only export rows (copy/download), keeping feedback and other menus', async () => {
  const { syncRemoteExportMenuItems, REMOTE_EXPORT_ITEM_ATTR, REMOTE_EXPORT_ICON_SELECTOR } =
    await import('../src/client/effects/remote-session.ts')
  const makeButton = ({ iconMatch = false, separator = false, siblingSeparator = false, marked = false }) => {
    const attrs = new Map()
    if (marked) attrs.set(REMOTE_EXPORT_ITEM_ATTR, '')
    const wrapper = {
      querySelector: (sel) => (sel === '[role="separator"]' && separator ? {} : null),
      previousElementSibling: siblingSeparator ? { getAttribute: (name) => (name === 'role' ? 'separator' : null) } : null,
    }
    const button = {
      attrs,
      parentElement: wrapper,
      querySelector: (sel) => (sel === REMOTE_EXPORT_ICON_SELECTOR && iconMatch ? {} : null),
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      setAttribute: (name, value) => attrs.set(name, String(value)),
      hasAttribute: (name) => attrs.has(name),
      removeAttribute: (name) => attrs.delete(name),
    }
    return button
  }
  const copy = makeButton({ iconMatch: true })
  const download = makeButton({ iconMatch: true })
  const feedback = makeButton({ iconMatch: true, separator: true })
  const feedbackSibling = makeButton({ iconMatch: true, siblingSeparator: true })
  const stale = makeButton({ iconMatch: false, marked: true })
  const headerMenu = { querySelectorAll: (sel) => (sel === 'button[role="menuitem"]' ? [copy, download, feedback, feedbackSibling, stale] : []) }
  const otherItem = makeButton({ iconMatch: false })
  const otherMenu = { querySelectorAll: (sel) => (sel === 'button[role="menuitem"]' ? [otherItem] : []) }
  const doc = { querySelectorAll: (sel) => (sel === '[data-context-menu]' ? [headerMenu, otherMenu] : []) }
  syncRemoteExportMenuItems(doc)
  assert.equal(copy.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), true, 'copy Markdown row is marked')
  assert.equal(download.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), true, 'download row is marked')
  assert.equal(feedback.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), false, 'feedback row (nested separator) stays visible')
  assert.equal(feedbackSibling.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), false, 'feedback row (0.3.0 sibling separator) stays visible')
  assert.equal(stale.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), false, 'non-export row is not marked and stale marks are cleared')
  assert.equal(otherItem.hasAttribute(REMOTE_EXPORT_ITEM_ATTR), false, 'workspace/local menu rows are untouched')
})

/** Every T53 target the hiding applies to while better-sidebar is NOT
 * bridged. The four display regimes follow from the selector shape alone:
 *  - LOCAL SESSION / NO ATTRIBUTE — no `data-zr-remote-session` on <html>,
 *    so not one rule matches (every selector is pinned to it first);
 *  - REMOTE + UNBRIDGED — the remote attribute matches, the bridge stamp
 *    is absent, the `:not()` passes → the rule FIRES;
 *  - REMOTE + BRIDGED — the stamp is present, the `:not()` fails → the
 *    rule never fires and the panels stay visible (the adapter serves the
 *    server's data). */
const T53_TARGETS = [
  '[data-dsh-bottom-toggle]',
  '[data-dsh-panel-host]',
  '[data-dsh-native-tab-host] > *',
  '[data-dsh-native-tab-host]::before',
  '[data-dockkit-tab]:has([class$="_chipIcon"])',
  '[data-floating-window]:has([data-window-body])',
  '[data-sidebar-right-guide-entry="git"]',
  '[data-sidebar-right-guide-entry="subagent"]',
  '[data-sidebar-right-guide-entry="files"]:not([aria-keyshortcuts])',
  '[data-dsh-dock-fallback]',
  '[data-dsh-guide-grid="true"] [class$="_moreSlot"]:has([data-guide-more="true"])',
  '[data-dsh-guide-grid="true"] [data-guide-more="true"]',
]

test('PB-14: every T53 rule sits behind the bridge stamp and fires only while unbridged', () => {
  for (const target of T53_TARGETS) {
    assert.ok(
      sidebarSheet.includes(`html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) ${target}`),
      `the ${target} rule must sit behind the bridge stamp`,
    )
  }
  assert.match(
    sidebarSheet,
    /html\[data-zr-remote-session="1"\]:not\(\[data-zr-bridge-dsh-better-sidebar="1"\]\) \{\s*--dsh-sidebar-height: 0px !important;/,
  )
  // The UNBRIDGED-ONLY shape must be the only shape: a bare
  // `html[data-zr-remote-session="1"] <T53 target>` rule would hide the
  // panels even when bridged. Every legacy occurrence has to carry the
  // :not gate.
  const sheetWithoutGated = sidebarSheet.replaceAll(
    'html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"])',
    'GATED',
  )
  for (const target of T53_TARGETS) {
    assert.ok(
      !sheetWithoutGated.includes(`html[data-zr-remote-session="1"] ${target} {`),
      `a bare (ungated) ${target} rule must not survive`,
    )
  }
  assert.equal(
    sidebarSheet.includes('[data-sidebar-right-guide-entry="sidechat"]'),
    false,
    'sidechat is an official plugin in DSH 0.2.3-alpha.4 and must not be suppressed under remote-session',
  )
})

test('PB-14: the unbridged tab body spends the note variable as its ::before', () => {
  assert.match(
    sidebarSheet,
    /html\[data-zr-remote-session="1"\]:not\(\[data-zr-bridge-dsh-better-sidebar="1"\]\) \[data-dsh-native-tab-host\] > \* \{\s*display: none !important;/,
  )
  assert.match(
    sidebarSheet,
    /html\[data-zr-remote-session="1"\]:not\(\[data-zr-bridge-dsh-better-sidebar="1"\]\) \[data-dsh-native-tab-host\]::before \{\s*content: var\(--zr-bridge-note\);/,
  )
  // Unset variable (the effect not running) must render NOTHING: the
  // content declaration is the only source of the ::before.
  assert.ok(
    !/content:\s*["'].*better-sidebar[^"']*["']/.test(sidebarSheet),
    'the note copy must live in the effect (per-locale), never inline in the sheet',
  )
})

// ---- PB-27 finding 4: the clue hiding is UNGATED on the bridge stamp --------

test('PB-27 / BS34-4: every clue rule keys on the remote-session attribute ALONE — bridged or not, outer floating windows and detail views stay hidden in a remote session', () => {
  const CLUE_WINDOW_MARKERS = [
    '[data-clue-share-window]',
    '[data-clue-scope-window]',
    '[data-clue-pack-window]',
    '[data-clue-detail-view]',
    '[data-clue-detail-toolbar]',
  ]
  const CLUE_TARGETS = [
    '[data-clue-tab]',
    '[data-dockkit-tab]:has([class$="_clues"])',
    '[data-sidebar-right-guide-entry="clues"]',
    ...CLUE_WINDOW_MARKERS.map((m) => `[data-floating-window]:has(${m})`),
    ...CLUE_WINDOW_MARKERS,
    '[data-dsh-better-sidebar-clue-notice]',
  ]
  for (const target of CLUE_TARGETS) {
    assert.ok(
      sidebarSheet.includes(`html[data-zr-remote-session="1"] ${target}`),
      `the ${target} rule keys on the remote-session attribute`,
    )
    // The whole point of finding 4's fix: unlike the T53 surfaces, the clue
    // hiding does NOT lift when the plugin is bridged — the library is the
    // local machine's either way. No clue selector may carry the bridge
    // stamp's :not() gate.
    assert.ok(
      !sidebarSheet.includes(`html[data-zr-remote-session="1"]:not([data-zr-bridge-dsh-better-sidebar="1"]) ${target}`),
      `the ${target} rule must not be gated on the bridge stamp`,
    )
  }
  // Never match a bare [data-floating-window] without :has(...) — non-clue
  // floating windows must stay visible when bridged.
  assert.ok(
    !/html\[data-zr-remote-session="1"\] \[data-floating-window\](?!:has\()/.test(sidebarSheet),
    'must not hide bare [data-floating-window] without :has(...)',
  )
  // Each target hides, none styles.
  for (const target of ['[data-clue-tab]', '[data-sidebar-right-guide-entry="clues"]', '[data-dsh-better-sidebar-clue-notice]']) {
    const ruleIndex = sidebarSheet.indexOf(`html[data-zr-remote-session="1"] ${target} {`)
    assert.ok(ruleIndex >= 0, `${target} has a rule`)
    assert.ok(sidebarSheet.slice(ruleIndex, ruleIndex + 200).includes('display: none !important'), `${target} hides`)
  }
  const windowRuleIndex = sidebarSheet.indexOf(`html[data-zr-remote-session="1"] [data-floating-window]:has(${CLUE_WINDOW_MARKERS[0]})`)
  assert.ok(windowRuleIndex >= 0, 'clue floating-window rule exists')
  const windowRuleEnd = sidebarSheet.indexOf('}', windowRuleIndex)
  assert.ok(windowRuleEnd > windowRuleIndex)
  assert.ok(sidebarSheet.slice(windowRuleIndex, windowRuleEnd + 1).includes('display: none !important'), 'clue floating-window block hides')
  // The chip rule discriminates on the clues glyph suffix — it must not be
  // the broad _chipIcon one (that would hide the bridged files/changes/tasks
  // chips too).
  assert.match(
    sidebarSheet,
    /html\[data-zr-remote-session="1"\] \[data-dockkit-tab\]:has\(\[class\$="_clues"\]\) \{\s*display: none !important;/,
  )
  // The chip suffix is the plural clues glyph's — never the singular or a
  // contains-match that could catch an unrelated class.
  assert.ok(!sidebarSheet.includes('[class*="_clues"]'), 'no contains-match on the clues glyph class')
  assert.ok(!sidebarSheet.includes('[class$="_clue"]'), 'no singular clue suffix')
})

test('via-gateway marker hides host open targets, the settings document action, and marked context-menu items', () => {
  assert.match(
    sheet,
    /html\[data-zr-via-gateway="1"\] \[data-open-target\] \{\s*display: none !important;/,
  )
  assert.match(
    sheet,
    /html\[data-zr-via-gateway="1"\] \[data-slot="settings\.action"\] \[data-slot-item\]\[data-plugin="@deepseek-ai\/dsh-client-ui-settings-general"\] \{\s*display: none !important;/,
  )
  assert.match(
    sheet,
    /html\[data-zr-via-gateway="1"\] \[data-context-menu\] button\[role="menuitem"\]\[data-zr-via-gateway-host-item\] \{\s*display: none !important;/,
  )
})

test('syncViaGatewayMenuItems marks only disabled open-in-app host rows while the via-gateway marker is set', async () => {
  const {
    syncViaGatewayMenuItems,
    VIA_GATEWAY_ATTR,
    VIA_GATEWAY_HOST_ITEM_ATTR,
    VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR,
  } = await import('../src/client/effects/remote-session.ts')
  const makeButton = ({ hostIcon = false, disabled = false, ariaDisabled = false, marked = false } = {}) => {
    const attrs = new Map()
    if (ariaDisabled) attrs.set('aria-disabled', 'true')
    if (marked) attrs.set(VIA_GATEWAY_HOST_ITEM_ATTR, '')
    return {
      disabled,
      attrs,
      querySelector: (sel) => (sel === VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR && hostIcon ? {} : null),
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      setAttribute: (name, value) => attrs.set(name, String(value)),
      hasAttribute: (name) => attrs.has(name),
      removeAttribute: (name) => attrs.delete(name),
    }
  }
  const reveal = makeButton({ hostIcon: true, disabled: true })
  const openWithApp = makeButton({ hostIcon: true, ariaDisabled: true })
  const copyPath = makeButton({ hostIcon: true })
  const sidebar = makeButton({ hostIcon: true })
  const stale = makeButton({ hostIcon: true, marked: true })
  const exportDisabled = makeButton({ hostIcon: false, disabled: true })
  const menu = {
    querySelectorAll: (sel) => (sel === 'button[role="menuitem"]'
      ? [reveal, openWithApp, copyPath, sidebar, stale, exportDisabled]
      : []),
  }
  let via = '1'
  const doc = {
    documentElement: { getAttribute: (name) => (name === VIA_GATEWAY_ATTR ? via : null) },
    querySelectorAll: (sel) => (sel === '[data-context-menu]' ? [menu] : []),
  }

  syncViaGatewayMenuItems(doc)
  assert.equal(reveal.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), true, 'disabled reveal row is marked')
  assert.equal(openWithApp.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), true, 'aria-disabled host row is marked')
  assert.equal(copyPath.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'enabled copy-path row stays visible')
  assert.equal(sidebar.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'enabled sidebar/float rows stay visible')
  assert.equal(stale.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'stale mark on an enabled row is cleared')
  assert.equal(exportDisabled.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'non-open-in-app disabled rows stay untouched')

  via = null
  syncViaGatewayMenuItems(doc)
  assert.equal(reveal.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'marks clear when the via-gateway marker is absent')
  assert.equal(openWithApp.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, 'aria-disabled mark clears with the marker')
})

test('syncViaGatewayMenuItems keeps disabled sidebar/float rows visible while hiding only host actions in all languages', async () => {
  const {
    syncViaGatewayMenuItems,
    VIA_GATEWAY_ATTR,
    VIA_GATEWAY_HOST_ITEM_ATTR,
    VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR,
  } = await import('../src/client/effects/remote-session.ts')
  const labelsByLanguage = [
    ['在侧边栏打开', '在浮窗中打开', '在文件夹显示', '使用默认应用打开'],
    ['Open in sidebar', 'Open in floating panel', 'Show in folder', 'Open in default application'],
    ['サイドバーで開く', 'フローティングパネルで開く', 'フォルダーに表示', '既定のアプリで開く'],
    ['Abrir en la barra lateral', 'Abrir en un panel flotante', 'Mostrar en la carpeta', 'Abrir en la aplicación predeterminada'],
    ['Ouvrir dans la barre latérale', 'Ouvrir dans un panneau flottant', 'Afficher dans le dossier', 'Ouvrir dans l’application par défaut'],
    ['In der Seitenleiste öffnen', 'In schwebendem Panel öffnen', 'Im Ordner anzeigen', 'In der Standardanwendung öffnen'],
    ['Открыть на боковой панели', 'Открыть на плавающей панели', 'Показать в папке', 'Открыть в приложении по умолчанию'],
    ['Abrir na barra lateral', 'Abrir em painel flutuante', 'Mostrar na pasta', 'Abrir no aplicativo padrão'],
  ]
  const makeDisabledRow = (label) => {
    const attrs = new Map([['disabled', '']])
    return {
      disabled: true,
      textContent: label,
      querySelector: (sel) => (sel === VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR ? {} : null),
      getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
      setAttribute: (name, value) => attrs.set(name, String(value)),
      hasAttribute: (name) => attrs.has(name),
      removeAttribute: (name) => attrs.delete(name),
    }
  }
  for (const [sidebarLabel, floatLabel, revealLabel, defaultAppLabel] of labelsByLanguage) {
    const sidebar = makeDisabledRow(sidebarLabel)
    const float = makeDisabledRow(floatLabel)
    const reveal = makeDisabledRow(revealLabel)
    const defaultApp = makeDisabledRow(defaultAppLabel)
    const menu = {
      querySelectorAll: (sel) => (sel === 'button[role="menuitem"]' ? [sidebar, float, reveal, defaultApp] : []),
    }
    const doc = {
      documentElement: { getAttribute: (name) => (name === VIA_GATEWAY_ATTR ? '1' : null) },
      querySelectorAll: (sel) => (sel === '[data-context-menu]' ? [menu] : []),
    }
    syncViaGatewayMenuItems(doc)
    assert.equal(sidebar.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, `${sidebarLabel} must stay visible`)
    assert.equal(float.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), false, `${floatLabel} must stay visible`)
    assert.equal(reveal.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), true, `${revealLabel} must be hidden`)
    assert.equal(defaultApp.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR), true, `${defaultAppLabel} must be hidden`)
  }
})

test('remote file action ready state uses business accent tokens and hover is gated on hover-capable pointers', () => {
  const readyRule = /html\[data-zr-remote-session="1"\] \.zr-download-action\[data-phase="ready"\],\s*html\[data-zr-via-gateway="1"\] \.zr-download-action\[data-phase="ready"\] \{([^}]*)\}/.exec(sheet)
  assert.ok(readyRule, 'ready-state rule is missing')
  assert.match(readyRule[1], /color:\s*var\(--dsw-alias-state-business-primary, var\(--zr-accent, #2f55c6\)\);/)
  assert.match(readyRule[1], /background:\s*color-mix\(in srgb, var\(--dsw-alias-state-business-primary, var\(--zr-accent, #2f55c6\)\) 10%, transparent\);/)
  assert.match(readyRule[1], /border-color:\s*color-mix\(in srgb, var\(--dsw-alias-state-business-primary, var\(--zr-accent, #2f55c6\)\) 40%, transparent\);/)
  assert.match(readyRule[1], /font-weight:\s*500;/)

  const hoverStart = sheet.indexOf('@media (hover: hover) {')
  assert.ok(hoverStart > readyRule.index, 'the hover rules must follow the ready-state rule')
  let depth = 0
  let hoverEnd = -1
  for (let i = hoverStart; i < sheet.length; i += 1) {
    if (sheet[i] === '{') depth += 1
    else if (sheet[i] === '}') {
      depth -= 1
      if (depth === 0) {
        hoverEnd = i
        break
      }
    }
  }
  assert.ok(hoverEnd > hoverStart, 'unterminated @media (hover: hover) block')
  const hoverBlock = sheet.slice(hoverStart, hoverEnd + 1)
  assert.match(hoverBlock, /\.zr-download-action:hover\b/)
  assert.match(hoverBlock, /\.zr-download-action\[data-phase="ready"\]:hover\b/)
  assert.ok(!/\.zr-download-action:hover\b/.test(sheet.slice(0, hoverStart)), 'base hover must not exist outside @media (hover: hover)')
})
