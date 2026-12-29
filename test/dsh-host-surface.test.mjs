import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  CORE_SLOTS,
  HOST_PACKAGES,
  evaluateClientHostContracts,
  extractDshHostSurface,
  resolveLocalDshAppAsar,
  scanSurfaceFromRoot,
} from '../scripts/extract-dsh-host-surface.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const snapshotPath = join(repoRoot, 'test', 'fixtures', 'dsh-host-surface.json');
const localAsar = resolveLocalDshAppAsar();

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function assertSortedStrings(value, label) {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  assert.ok(value.every((entry) => typeof entry === 'string'), `${label} must contain strings`);
  assert.deepEqual(value, sortedUnique(value), `${label} must be sorted and unique`);
}

function assertPackageShape(pkg, label) {
  assert.equal(typeof pkg.version, 'string', `${label}.version`);
  for (const field of ['slotsRegistered', 'slotsRendered', 'dataAttrs', 'ariaAttrs', 'classSuffixes']) {
    assertSortedStrings(pkg[field], `${label}.${field}`);
  }
  assert.equal(typeof pkg.usesDocumentPortal, 'boolean', `${label}.usesDocumentPortal`);
  assert.equal(typeof pkg.usesDirectBodyPortal, 'boolean', `${label}.usesDirectBodyPortal`);
  assert.equal(typeof pkg.dataAttrValues, 'object', `${label}.dataAttrValues`);
}

test('L1: local app.asar extraction completes under 3s with deterministic host signals', (t) => {
  if (localAsar === null) {
    t.skip('no local DSH app.asar available');
    return;
  }
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  const started = performance.now();
  const surface = extractDshHostSurface({ appAsarPath: localAsar, repoRoot });
  const elapsed = performance.now() - started;
  t.diagnostic(`app.asar extraction: ${elapsed.toFixed(1)}ms`);
  assert.ok(elapsed < 3000, `app.asar extraction took ${elapsed.toFixed(1)}ms, expected < 3000ms`);
  assert.equal(surface.source, 'app.asar');
  assert.deepEqual(Object.keys(surface.packages), [...HOST_PACKAGES].sort());
  assert.equal(HOST_PACKAGES.length, 31);
  assert.ok(HOST_PACKAGES.includes('dsh-session-log-export'));
  for (const [name, pkg] of Object.entries(surface.packages)) assertPackageShape(pkg, name);
  const liveResult = evaluateClientHostContracts(surface, repoRoot);
  assert.equal(
    liveResult.ok,
    true,
    `live app.asar (${surface.dshVersion}) must satisfy client host contracts:\n${liveResult.failures.map((f) => `${f.seamId}: ${f.message}`).join('\n')}`,
  );
  if (surface.dshVersion === snapshot.dshVersion) {
    assert.deepEqual(surface, snapshot, 'checked-in snapshot must match the live app.asar surface');
  } else {
    t.diagnostic(`local app.asar is ${surface.dshVersion}, checked-in snapshot is ${snapshot.dshVersion}; live contract check passed`);
  }

  const { signals } = surface;
  assert.equal(signals.sessionPanel.hasToggleAttr, true);
  assert.equal(signals.sessionPanel.toggleOnClickReact, true);
  assert.equal(signals.sessionPanel.hasAsideAttr, true);
  assert.deepEqual(signals.sessionPanel.sections, ['background-jobs', 'environment', 'subagents']);
  assert.ok(signals.sessionPanel.activityAttrs.includes('data-activity-row'));
  assert.ok(signals.subagentHeader.buttonClassSuffixes.includes('_switcherTrigger'));
  assert.equal(signals.subagentHeader.hasLegacyTrigger, false);
  assert.equal(signals.jobsHeader.hasLegacyHeaderAction, false);
  assert.equal(signals.modelMenu.usesDocumentPortal, true);
  assert.equal(signals.modelMenu.hasDataModelMenuAttr, true);
  assert.equal(signals.subagentPopover.usesDocumentPortal, true);
  assert.equal(signals.subagentPopover.hasDataSubagentPanelAttr, true);
  assert.equal(signals.permissionMenu.usesDocumentPortal, false);
  assert.equal(signals.permissionMenu.usesDirectBodyPortal, true);
  assert.equal(signals.contextMenu.triggerAttr, 'data-context-menu-trigger');
  assert.deepEqual(signals.contextMenu.buttonClassSuffixes, ['_row', '_toolbar']);
  assert.equal(signals.contextMenu.usesPortal, true);
  assert.equal(signals.contextMenu.rendersDataContextMenu, true);
  assert.equal(signals.contextMenu.rendersRoleSeparator, true);
  assert.deepEqual(signals.sessionLogExport, {
    hasCopyAction: true,
    hasDownloadAction: true,
    hasFeedbackAction: true,
    feedbackSeparatorBefore: true,
  });
  assert.equal(signals.renderer.slotItemValueMode, 'empty');
  assert.deepEqual(signals.welcomeNotice.titles, ['Preview Notice', '预览版说明']);
  assert.equal(signals.runningStatus.rootHasRoleStatus, false);
  assert.equal(signals.runningStatus.rootHasDataChatRunning, true);
  assert.equal(signals.appFrame.overlayLayerZIndex, 20);
  assert.deepEqual(signals.turnTail.hoverAttrs, ['data-actions-reveal']);
  assert.deepEqual(signals.pluginManager.rootDataAttrs, ['data-plugin-body', 'data-plugin-panel']);
  assert.equal(signals.pluginManager.cardAttr, 'data-plugin-package');
  assert.equal(signals.pluginManager.detailAttr, 'data-plugin-detail');
  assert.equal(signals.pluginManager.configAttr, 'data-plugin-config');

  assert.ok(surface.packages['dsh-client-ui-sidebar'].classSuffixes.includes('_settingsArea'));
  assert.ok(surface.packages['dsh-client-ui-settings-general'].dataAttrs.includes('data-shortcut-modal'));
  assert.deepEqual(
    surface.packages['dsh-client-ui-settings-general'].dataAttrValues['data-shortcut-modal'],
    ['settings'],
  );
  assert.ok(surface.packages['dsh-client-ui-conversation'].dataAttrs.includes('data-composer-input'));
  assert.ok(surface.packages['dsh-client-ui-context-menu'].classSuffixes.includes('_toolbar'));
  assert.ok(!surface.packages['dsh-client-ui-context-menu'].classSuffixes.includes('_moreButton'));
});

test('L1: snapshot fallback loads appAsarPath=null and cross-checks node_modules', () => {
  const fallback = extractDshHostSurface({ appAsarPath: null, repoRoot });
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  assert.equal(fallback.source, 'snapshot+node_modules');
  assert.equal(fallback.dshVersion, snapshot.dshVersion);
  assert.deepEqual(fallback.packages, snapshot.packages);
  assert.deepEqual(fallback.signals, snapshot.signals);
  assert.equal(fallback.crossCheck.ok, true);
  assert.deepEqual(
    fallback.crossCheck.checks.map((check) => check.id),
    [
      'conversation-composer-input',
      'conversation-core-slots',
      'layout-classes',
      'layout-core-slots',
      'layout-overlay-z-index',
      'layout-slots',
      'renderer-slot-item-mode',
      'sidebar-core-slots',
      'sidebar-settings-area',
    ],
  );
  assert.ok(fallback.crossCheck.checkedPackages.includes('dsh-client-ui-layout'));
  assert.ok(fallback.crossCheck.checkedPackages.includes('dsh-client-ui-sidebar'));
  assert.ok(fallback.crossCheck.checkedPackages.includes('dsh-client-ui-conversation'));
  assert.ok(fallback.crossCheck.checkedPackages.includes('dsh-client-ui-renderer'));
  assert.ok(fallback.crossCheck.checkedPackages.includes('dsh-session-log-export'));
  assert.equal(fallback.crossCheck.checks.find((check) => check.id === 'layout-overlay-z-index').ok, true);
  assert.equal(fallback.crossCheck.checks.find((check) => check.id === 'layout-core-slots').ok, true);
  assert.equal(fallback.crossCheck.checks.find((check) => check.id === 'sidebar-core-slots').ok, true);
  assert.equal(fallback.crossCheck.checks.find((check) => check.id === 'conversation-core-slots').ok, true);
});

test('L1: package.json @deepseek-ai/dsh-* devDependencies match snapshot dshVersion', () => {
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(typeof snapshot.dshVersion, 'string', 'snapshot dshVersion must be a string');
  assert.ok(snapshot.dshVersion.length > 0, 'snapshot dshVersion must be non-empty');

  const dshDevDeps = Object.entries(pkg.devDependencies ?? {})
    .filter(([name]) => name.startsWith('@deepseek-ai/dsh-'))
    .sort(([a], [b]) => a.localeCompare(b));

  assert.ok(dshDevDeps.length > 0, 'package.json devDependencies must include @deepseek-ai/dsh-* packages');

  const mismatches = dshDevDeps
    .filter(([, version]) => version !== snapshot.dshVersion)
    .map(([name, version]) => `${name}: ${version} !== ${snapshot.dshVersion}`);

  assert.deepEqual(
    mismatches,
    [],
    `all @deepseek-ai/dsh-* devDependencies must match test/fixtures/dsh-host-surface.json dshVersion (${snapshot.dshVersion}):\n${mismatches.join('\n')}`,
  );
});

test('L1: requireAppAsar refuses the snapshot+node_modules fallback', () => {
  assert.throws(
    () => extractDshHostSurface({ requireAppAsar: true, appAsarPath: null, repoRoot }),
    /requireAppAsar|app\.asar/,
  );
  assert.throws(
    () => extractDshHostSurface({ requireAppAsar: true, appAsarPath: join(repoRoot, 'missing-app.asar'), repoRoot }),
    /app\.asar/,
  );
});

test('L1: snapshot cross-check flags an installed package that dropped a rendered core slot', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-surface-crosscheck-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkgDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-client-ui-layout');
  mkdirSync(join(pkgDir, 'lib'), { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-client-ui-layout', version: '0.3.0-rc.3' }),
    'utf8',
  );
  writeFileSync(join(pkgDir, 'lib', 'client.js'), 'export const empty = true;\n', 'utf8');
  assert.throws(
    () => extractDshHostSurface({
      appAsarPath: null,
      snapshotPath,
      nodeModulesDir: join(root, 'node_modules'),
      repoRoot,
    }),
    /layout-core-slots: snapshot misses rendered core slots: none; installed misses rendered core slots: shell\.overlay/,
  );
});

test('L1: real client source satisfies every extracted host UI contract', () => {
  const surface = extractDshHostSurface({ repoRoot });
  const result = evaluateClientHostContracts(surface, repoRoot);
  if (!result.ok) {
    const lines = result.failures.map(
      (failure) => `${failure.seamId} [${failure.severity}] (${failure.hostPackage}): ${failure.message}`,
    );
    console.error(`\n[L1 host contract failures]\n${lines.join('\n')}\n[L1 host contract failures end]\n`);
  }
  assert.equal(
    result.failures.length,
    0,
    `expected zero host contract failures, got ${result.failures.length}:\n${result.failures.map(
      (failure) => `${failure.seamId} (${failure.hostPackage}): ${failure.message}`,
    ).join('\n')}`,
  );
});

function packageEntry(overrides = {}) {
  return {
    version: '0.3.0-rc.3',
    slotsRegistered: [],
    slotsRendered: [],
    dataAttrs: [],
    ariaAttrs: [],
    classSuffixes: [],
    usesDocumentPortal: false,
    usesDirectBodyPortal: false,
    dataAttrValues: {},
    ...overrides,
  };
}

function makeCleanSurface() {
  const packages = Object.fromEntries(HOST_PACKAGES.map((name) => [name, packageEntry()]));
  Object.assign(packages['dsh-client-ui-session-panel'], {
    dataAttrs: ['data-session-panel-toggle', 'data-session-panel'],
    classSuffixes: ['_panel'],
  });
  Object.assign(packages['dsh-client-ui-subagent'], {
    slotsRegistered: ['conversation.session.header.lineage'],
    usesDocumentPortal: true,
    dataAttrs: ['data-subagent-panel'],
    classSuffixes: ['_switcherTrigger'],
  });
  Object.assign(packages['dsh-client-ui-jobs'], {
    slotsRegistered: ['conversation.session.panel.activity.icon'],
  });
  Object.assign(packages['dsh-client-ui-conversation'], {
    slotsRegistered: ['conversation.session.header'],
    slotsRendered: [
      'conversation.session.header.actions',
      'conversation.session.header.utilities',
      'conversation.input.left',
      'conversation.input.dock',
    ],
    dataAttrs: ['data-composer-input', 'data-conversation-session'],
  });
  Object.assign(packages['dsh-client-ui-layout'], {
    slotsRendered: ['shell.overlay'],
    dataAttrs: ['data-shell-overlay'],
  });
  Object.assign(packages['dsh-client-ui-sidebar'], {
    slotsRendered: ['sidebar.footer.action'],
    classSuffixes: ['_root', '_settingsArea'],
  });
  Object.assign(packages['dsh-client-ui-sidebar-documentpreview'], {
    slotsRendered: ['sidebar.right.tab.document.actions'],
  });
  Object.assign(packages['dsh-client-ui-deliverables'], {
    slotsRendered: ['deliverables.file.actions'],
  });
  Object.assign(packages['dsh-client-ui-workspace'], {
    slotsRendered: ['sidebar.workspaces.session.menu.item'],
    dataAttrs: ['data-project-folder'],
  });
  Object.assign(packages['dsh-client-ui-plugin-manager'], {
    slotsRendered: ['plugins.row.config', 'plugins.bundle.config'],
    dataAttrs: ['data-plugin-panel', 'data-plugin-body', 'data-plugin-package', 'data-plugin-detail', 'data-plugin-config'],
    classSuffixes: ['_card'],
  });
  Object.assign(packages['dsh-client-ui-model-selection'], {
    usesDocumentPortal: true,
    dataAttrs: ['data-model-menu'],
  });
  Object.assign(packages['dsh-client-ui-permission-presets'], {
    usesDocumentPortal: false,
    usesDirectBodyPortal: true,
  });
  Object.assign(packages['dsh-client-ui-context-menu'], {
    dataAttrs: ['data-context-menu-trigger'],
    classSuffixes: ['_row', '_toolbar'],
    usesDirectBodyPortal: true,
  });
  Object.assign(packages['dsh-client-ui-primitives'], {
    dataAttrs: ['data-submenu-layout'],
  });
  Object.assign(packages['dsh-client-ui-settings-general'], {
    dataAttrs: ['data-shortcut-modal'],
    dataAttrValues: { 'data-shortcut-modal': ['settings'] },
  });
  Object.assign(packages['dsh-client-ui-chat'], {
    dataAttrs: ['data-chat-running', 'data-actions-reveal'],
  });
  return {
    source: 'synthetic',
    dshVersion: '0.3.0-rc.3',
    packages,
    signals: {
      sessionPanel: {
        hasToggleAttr: true,
        toggleOnClickReact: true,
        hasAsideAttr: true,
        sections: ['background-jobs', 'environment', 'subagents'],
        activityAttrs: ['data-activity-row'],
        callsCheckResources: true,
        callsUiWorkspaceEditProject: true,
      },
      subagentHeader: {
        slotsRegistered: ['conversation.session.header.lineage'],
        buttonClassSuffixes: ['_switcherTrigger'],
        hasLegacyTrigger: false,
      },
      jobsHeader: {
        slotsRegistered: ['conversation.session.panel.activity.icon'],
        hasLegacyHeaderAction: false,
      },
      modelMenu: { usesDocumentPortal: true, hasDataModelMenuAttr: true },
      subagentPopover: { usesDocumentPortal: true, hasDataSubagentPanelAttr: true },
      permissionMenu: { usesDocumentPortal: false, usesDirectBodyPortal: true },
      contextMenu: {
        triggerAttr: 'data-context-menu-trigger',
        buttonClassSuffixes: ['_row', '_toolbar'],
        usesPortal: true,
        rendersDataContextMenu: true,
        rendersRoleSeparator: true,
        hasActiveTargetStore: true,
        hasSubmenuLayoutAttr: true,
      },
      openInApp: {
        hasFloatIcon: true,
        hasRevealIcon: true,
        hasCopyIcon: true,
        hasApplicationIcon: true,
        fileFloatBeforeReveal: true,
      },
      workspace: {
        hasUiWorkspaceEditProject: true,
        hasWorkspaceMenuIcons: true,
        hasProjectFolderAttr: true,
        callsCheckResources: true,
      },
      sessionLogExport: {
        hasCopyAction: true,
        hasDownloadAction: true,
        hasFeedbackAction: true,
        feedbackSeparatorBefore: true,
      },
      renderer: { slotItemValueMode: 'empty' },
      welcomeNotice: { titles: ['Preview Notice', '预览版说明'] },
      runningStatus: { rootHasRoleStatus: false, rootHasDataChatRunning: true },
      appFrame: { overlayLayerZIndex: 20 },
      turnTail: { hoverAttrs: ['data-actions-reveal'] },
      pluginManager: {
        rootDataAttrs: ['data-plugin-body', 'data-plugin-panel'],
        cardAttr: 'data-plugin-package',
        detailAttr: 'data-plugin-detail',
        configAttr: 'data-plugin-config',
      },
    },
  };
}

function writeCleanSourceFixture(root) {
  const write = (relPath, content) => {
    const full = join(root, 'src', 'client', relPath);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };
  write(
    'MobileSessionHeader.tsx',
    [
      "const SESSION_PANEL_TOGGLE = '[data-session-panel-toggle]';",
      'const bridgeOf = () => ({ openSessionPanelSection: () => true });',
      'const openSessionPanelSection = (sectionId) => bridgeOf().openSessionPanelSection(sectionId);',
      "export function activatePill(kind) { if (openSessionPanelSection(kind)) return; return SESSION_PANEL_TOGGLE; }",
      '',
    ].join('\n'),
  );
  write('effects/native-trigger-overlay.ts', "export const ACTIVITY_TRIGGER = '[data-session-panel-toggle]';\n");
  write(
    'effects/session-panel-bridge.ts',
    [
      "const TOKENS = '[data-session-panel-toggle] [data-session-panel] [data-session-panel-section] [data-section-collapse]';",
      "export function report() { reportContractDegraded('SP-TOGGLE', 'missing'); return TOKENS; }",
      '',
    ].join('\n'),
  );
  write(
    'styles/composer.css.ts',
    [
      'export const COMPOSER_CSS = `',
      'body > [data-document-portal] [data-model-menu] { position: fixed; }',
      'body:has([data-document-portal] [data-model-menu]) :is([data-chat-flow] + div:not([data-chat-turn-spacer]), [class$="_toBottomSlot"]) { position: fixed; }',
      'body > div[role="menu"][data-zen-sheet="perm"] { position: fixed; }',
      '`;',
      '',
    ].join('\n'),
  );
  write('effects/permission-sheet.ts', "export const PORTAL_MENU_SELECTOR = 'body > div[role=\"menu\"]';\n");
  write(
    'styles/header.css.ts',
    [
      'export const HEADER_CSS = `',
      'body > [data-document-portal] [data-subagent-panel] { position: fixed; }',
      '[data-mobile-nav="status-bar-cap"] { z-index: 35; }',
      '`;',
      '',
    ].join('\n'),
  );
  write('effects/keyboard-guard.ts', "export const MODEL_MENU_ROOT = 'body > [data-document-portal] [data-model-menu]';\n");
  write(
    'styles/remote-session.css.ts',
    [
      'export const REMOTE_CSS = `',
      '[data-zr-remote-session="1"] [data-context-menu] button[role="menuitem"][data-zen-remote-export-item] { display: none !important; }',
      '[data-context-menu] button[role="menuitem"][data-zr-remote-hide-item="1"] { display: none !important; }',
      '[data-submenu-layout] button[role="menuitem"][data-zr-remote-hide-item="1"] { display: none !important; }',
      '`;',
      '',
    ].join('\n'),
  );
  write(
    'effects/remote-workspace-guard.ts',
    [
      "const REMOTE_WS_HIDDEN_ITEM_ATTR = 'data-zr-remote-hide-item';",
      "const SUBMENU_PANEL_SELECTOR = '[data-submenu-layout]';",
      "const ICON_SLOT = '[data-slot=\"contextMenu.icon\"][data-plugin]';",
      "export function installRemoteWorkspaceGuard(ctx) { const active = ctx.get('contextMenus').active; const ws = ctx.get('uiWorkspace'); ws.editProject('w'); return [REMOTE_WS_HIDDEN_ITEM_ATTR, SUBMENU_PANEL_SELECTOR, ICON_SLOT, 'data-icon', active]; }",
      '',
    ].join('\n'),
  );
  write(
    '../client-data/remote-workspace-guard.ts',
    [
      "const OPEN_IN_APP = '@deepseek-ai/dsh-client-ui-open-in-app';",
      "const WORKSPACE = '@deepseek-ai/dsh-client-ui-workspace';",
      "const TARGETS = ['workspace', 'directory', 'file', 'image', 'session', 'sessionHeader', 'url'];",
      "const ICONS = ['dsw-icon-folder-open-outline', 'dsw-icon-copy-outline', 'dsw-icon-right-up-outline', 'dsw-icon-edit-outline', 'dsw-icon-trash-outline', 'dsw-icon-archive-outline'];",
      'export function classify(meta) { return [OPEN_IN_APP, WORKSPACE, TARGETS, ICONS, meta.hasImageIcon, meta.seenRevealBefore]; }',
      '',
    ].join('\n'),
  );
  write(
    'effects/remote-check-resources.ts',
    [
      'export function installRemoteCheckResources(ws) {',
      "  if (document.querySelector('[data-project-folder]') !== null) return;",
      '  const modelObj = ws.model;',
      '  const proxiedRemote = new Proxy(ws.model.remote, {});',
      '  modelObj.remote = proxiedRemote;',
      "  modelObj['checkResources'] = async () => ({});",
      "  if (typeof ws.checkResources === 'function') ws.checkResources = async () => undefined;",
      '}',
      '',
    ].join('\n'),
  );
  write('index.tsx', 'export function apply(ctx) { installRemoteWorkspaceGuard(ctx); installRemoteCheckResources(ctx); }\n');
  write(
    'effects/remote-session.ts',
    [
      "const REMOTE_EXPORT_ICON_SELECTOR = '[data-slot=\"contextMenu.icon\"][data-plugin=\"@deepseek-ai/dsh-session-log-export\"]';",
      "const REMOTE_EXPORT_ITEM_ATTR = 'data-zen-remote-export-item';",
      "export function syncRemoteExportMenuItems(doc) { for (const menu of doc.querySelectorAll('[data-context-menu]')) { menu.querySelector('[role=\"separator\"]'); menu.querySelector(`[${REMOTE_EXPORT_ITEM_ATTR}]`); menu.querySelector(REMOTE_EXPORT_ICON_SELECTOR); } }",
      '',
    ].join('\n'),
  );
  write('effects/welcome-notice.ts', "const NOTICE_LABELS = ['Preview Notice', '预览版说明'];\nexport { NOTICE_LABELS };\n");
  write(
    'effects/turn-fold.ts',
    "export const RUNNING = ':scope > [role=\"status\"], :scope > [data-chat-running]:not([data-holding]), [data-slot=\"conversation.chat.flow\"]';\n",
  );
  write(
    'styles/misc.css.ts',
    [
      'export const MISC_CSS = `',
      '[data-shell-overlay]:has([data-mobile-nav="home"][data-view="home"]) [data-plugin="@deepseek-ai/dsh-session-auto-resume"] { display: none; }',
      '`;',
      '',
    ].join('\n'),
  );
  write(
    'styles/content.css.ts',
    "export const CONTENT_CSS = `\n[data-chat-flow-kind=\"turn-tail\"] [data-actions-reveal] [class$=\"_actions\"] { opacity: 1; }\n`;\n",
  );
  write(
    'MobileHome.tsx',
    [
      "const settingsArea = '[class$=\"_settingsArea\"]';",
      "const settingsModal = '[data-shortcut-modal=\"settings\"]';",
      "export function openSettings() { reportContractDegraded('HOME-SETTINGS', 'missing'); return [settingsArea, settingsModal]; }",
      '',
    ].join('\n'),
  );
  write(
    'styles/home.css.ts',
    "export const HOME_CSS = `\n[data-mobile-nav=\"home\"] { position: absolute; z-index: 30; }\n`;\n",
  );
  write(
    'compat/composer-input.ts',
    "export const COMPOSER_INPUT_SELECTOR = '[data-composer-input]';\n",
  );
  write(
    'DesktopOnboardingPill.tsx',
    "export const PLUGIN_DETAIL_OPEN_SELECTOR = '[data-plugin-detail=\"dsh-zen-remote\"]';\n",
  );
}

function seamIds(result) {
  return [...new Set(result.failures.map((failure) => failure.seamId))].sort();
}

function assertSingleSeamMutation(baseSurface, mutateFn, expectedSeamId, clientRoot = repoRoot) {
  const baseline = evaluateClientHostContracts(baseSurface, clientRoot);
  assert.equal(
    baseline.ok,
    true,
    `mutation precondition failed: base surface must pass evaluateClientHostContracts before mutating (unexpected failures: ${seamIds(baseline).join(', ')})`,
  );
  const mutated = structuredClone(baseSurface);
  mutateFn(mutated);
  const result = evaluateClientHostContracts(mutated, clientRoot);
  const expected = Array.isArray(expectedSeamId) ? [...expectedSeamId].sort() : [expectedSeamId];
  assert.equal(result.ok, false, `expected mutation to fail on ${expected.join(', ')}`);
  assert.deepEqual(seamIds(result), expected);
  return result;
}

test('L1: assertSingleSeamMutation rejects unseeded 0.4.0 snapshot precondition (pre-fc7efbac regression)', () => {
  const unseeded040 = structuredClone(extractDshHostSurface({ appAsarPath: null, repoRoot }));
  unseeded040.dshVersion = '0.4.0-rc.1';
  unseeded040.signals.contextMenu.hasActiveTargetStore = false;
  assert.throws(
    () => assertSingleSeamMutation(
      unseeded040,
      (surfaceCopy) => { surfaceCopy.signals.contextMenu.hasActiveTargetStore = false; },
      'REMOTE-WS-MEDIATION',
      repoRoot,
    ),
    /mutation precondition failed/,
    'unseeded 0.4.0 snapshot must fail the precondition gate before mutating',
  );
});

test('L1: five upstream-breakage mutations are each caught on their exact seamId', async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-fixture-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  writeCleanSourceFixture(fixtureRoot);
  const clean = makeCleanSurface();

  const cleanResult = evaluateClientHostContracts(clean, fixtureRoot);
  assert.equal(
    cleanResult.failures.length,
    0,
    `clean synthetic surface must pass:\n${cleanResult.failures.map((failure) => `${failure.seamId}: ${failure.message}`).join('\n')}`,
  );
  assert.deepEqual(CORE_SLOTS.length, 11);

  await t.test('mutation 1: deleting data-session-panel-toggle hits SP-TOGGLE', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => {
        surface.packages['dsh-client-ui-session-panel'].dataAttrs = surface.packages['dsh-client-ui-session-panel'].dataAttrs
          .filter((attr) => attr !== 'data-session-panel-toggle');
        surface.signals.sessionPanel.hasToggleAttr = false;
      },
      'SP-TOGGLE',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-session-panel');
  });

  await t.test('mutation 2: permissionMenu usesDocumentPortal hits CMP-PERM-SHEET', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => { surface.signals.permissionMenu.usesDocumentPortal = true; },
      'CMP-PERM-SHEET',
      fixtureRoot,
    );
    assert.ok(result.failures.length >= 1);
  });

  await t.test('mutation 3: removing sidebar _settingsArea hits HOME-SETTINGS', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => {
        surface.packages['dsh-client-ui-sidebar'].classSuffixes = surface.packages['dsh-client-ui-sidebar'].classSuffixes
          .filter((suffix) => suffix !== '_settingsArea');
      },
      'HOME-SETTINGS',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-sidebar');
  });

  await t.test('mutation 4: overlayLayerZIndex 35 above MobileHome hits HOME-ZINDEX', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => { surface.signals.appFrame.overlayLayerZIndex = 35; },
      'HOME-ZINDEX',
      fixtureRoot,
    );
    assert.match(result.failures[0].message, /overlayLayer \(35\).*MobileHome \(30\).*status-bar-cap \(35\)/);
  });

  await t.test('mutation 5: deleting conversation data-composer-input hits CMP-INPUT', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => {
        surface.packages['dsh-client-ui-conversation'].dataAttrs = surface.packages['dsh-client-ui-conversation'].dataAttrs
          .filter((attr) => attr !== 'data-composer-input');
      },
      'CMP-INPUT',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-conversation');
  });
});

test('L1: checked-in snapshot passes and 0.4.0 upstream drift is caught', async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-kmn71-'));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));
  writeCleanSourceFixture(fixtureRoot);
  const clean = makeCleanSurface();

  const snapshotFallback = extractDshHostSurface({ appAsarPath: null, repoRoot });
  const snapshotResult = evaluateClientHostContracts(snapshotFallback, repoRoot);
  assert.equal(
    snapshotResult.failures.length,
    0,
    `checked-in ${snapshotFallback.dshVersion} snapshot must pass:\n${snapshotResult.failures.map((failure) => `${failure.seamId}: ${failure.message}`).join('\n')}`,
  );

  await t.test('open-in-app losing fileFloatBeforeReveal hits REMOTE-WS-MEDIATION', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => { surface.signals.openInApp.fileFloatBeforeReveal = false; },
      'REMOTE-WS-MEDIATION',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-open-in-app');
  });

  await t.test('open-in-app losing hasRevealIcon hits REMOTE-WS-MEDIATION', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => { surface.signals.openInApp.hasRevealIcon = false; },
      'REMOTE-WS-MEDIATION',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-open-in-app');
  });

  await t.test('EditProjectDialog dropping data-project-folder hits REMOTE-CHECK-RESOURCES', () => {
    const result = assertSingleSeamMutation(
      clean,
      (surface) => { surface.signals.workspace.hasProjectFolderAttr = false; },
      'REMOTE-CHECK-RESOURCES',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-workspace');
  });

  await t.test('0.4.0-rc.1 contextMenu losing hasActiveTargetStore hits REMOTE-WS-MEDIATION', () => {
    const base040 = structuredClone(clean);
    base040.dshVersion = '0.4.0-rc.1';
    const result = assertSingleSeamMutation(
      base040,
      (surface) => { surface.signals.contextMenu.hasActiveTargetStore = false; },
      'REMOTE-WS-MEDIATION',
      fixtureRoot,
    );
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-context-menu');
  });
});

function copyRealClientSource(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-surface-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(repoRoot, 'src', 'client'), join(root, 'src', 'client'), { recursive: true });
  mkdirSync(join(root, 'src', 'client-data'), { recursive: true });
  cpSync(
    join(repoRoot, 'src', 'client-data', 'remote-workspace-guard.ts'),
    join(root, 'src', 'client-data', 'remote-workspace-guard.ts'),
  );
  return root;
}

function mutateRealClientFile(root, relPath, mutator) {
  const file = join(root, 'src', 'client', relPath);
  const original = readFileSync(file, 'utf8');
  const mutated = mutator(original);
  assert.notEqual(mutated, original, `${relPath} mutation must change source`);
  writeFileSync(file, mutated, 'utf8');
}

test('L1: real client source mutations each fail on their exact seamId', async (t) => {
  const surface = extractDshHostSurface({ repoRoot });
  const make040Surface = () => {
    const clean040 = makeCleanSurface();
    const copy = structuredClone(surface);
    copy.dshVersion = '0.4.0-rc.1';
    copy.signals.sessionPanel = { ...copy.signals.sessionPanel, ...clean040.signals.sessionPanel };
    copy.signals.contextMenu = { ...copy.signals.contextMenu, ...clean040.signals.contextMenu };
    copy.signals.openInApp = { ...copy.signals.openInApp, ...clean040.signals.openInApp };
    copy.signals.workspace = { ...copy.signals.workspace, ...clean040.signals.workspace };
    return copy;
  };
  const cleanRoot = copyRealClientSource(t);
  const cleanResult = evaluateClientHostContracts(surface, cleanRoot);
  assert.equal(
    cleanResult.failures.length,
    0,
    `real src/client must satisfy real host surface:\n${cleanResult.failures.map((failure) => `${failure.seamId}: ${failure.message}`).join('\n')}`,
  );

  await t.test('removing MobileSessionHeader openSessionPanelSection call hits SP-TOGGLE and HDR-ACTIVITY-BRIDGE', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'MobileSessionHeader.tsx', (source) => {
      const next = source.replace(/\n\s*if \(openSessionPanelSection\(SECTION_OF_KIND\[kind\]\)\) return\n/, '\n');
      return next;
    });
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['HDR-ACTIVITY-BRIDGE', 'SP-TOGGLE']);
  });

  await t.test('keyboard-guard reverted to body > [id$="-menu"] with unused import hits CMP-MODEL-MENU', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'effects/keyboard-guard.ts', (source) => {
      assert.match(source, /import \{[^}]*\bMODEL_MENU_SELECTORS\b[^}]*\} from '\.\.\/compat\/host-contracts\.ts'/);
      return source.replace(/^const MODEL_MENU_ROOT = .*$/m, "const MODEL_MENU_ROOT = 'body > [id$=\"-menu\"]'");
    });
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['CMP-MODEL-MENU']);
  });

  await t.test('dropping SUBAGENT_POPOVER_PORTAL_SELECTOR use with unused import hits HDR-POPOVER', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'styles/header.css.ts', (source) => {
      assert.match(source, /import \{[^}]*\bSUBAGENT_POPOVER_PORTAL_SELECTOR\b[^}]*\} from '\.\.\/compat\/host-contracts\.ts'/);
      return source.replace(/\$\{SUBAGENT_POPOVER_PORTAL_SELECTOR\}/g, 'body > [class$="_menu"]');
    });
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['HDR-POPOVER']);
  });

  await t.test('removing shell.overlay from slotsRendered (still in slotsRegistered) hits CORE-SLOTS', () => {
    assertSingleSeamMutation(
      surface,
      (surfaceCopy) => {
        let removed = 0;
        let stillRegistered = 0;
        for (const pkg of Object.values(surfaceCopy.packages)) {
          if (Array.isArray(pkg.slotsRendered) && pkg.slotsRendered.includes('shell.overlay')) {
            pkg.slotsRendered = pkg.slotsRendered.filter((slot) => slot !== 'shell.overlay');
            removed += 1;
          }
          if (Array.isArray(pkg.slotsRegistered) && pkg.slotsRegistered.includes('shell.overlay')) {
            stillRegistered += 1;
          }
        }
        assert.ok(removed > 0, 'real surface must render shell.overlay somewhere');
        assert.ok(stillRegistered > 0, 'shell.overlay must remain in some slotsRegistered');
      },
      'CORE-SLOTS',
    );
  });

  await t.test('breaking contextMenu.rendersDataContextMenu hits REMOTE-EXPORT', () => {
    assertSingleSeamMutation(
      surface,
      (surfaceCopy) => { surfaceCopy.signals.contextMenu.rendersDataContextMenu = false; },
      'REMOTE-EXPORT',
    );
  });

  await t.test('breaking sessionLogExport.feedbackSeparatorBefore hits REMOTE-EXPORT', () => {
    assertSingleSeamMutation(
      surface,
      (surfaceCopy) => { surfaceCopy.signals.sessionLogExport.feedbackSeparatorBefore = false; },
      'REMOTE-EXPORT',
    );
  });

  await t.test('removing data-zr-remote-hide-item CSS rule hits REMOTE-WS-MEDIATION', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'styles/remote-session.css.ts', (source) =>
      source.replace(
        /\[data-context-menu\] button\[role="menuitem"\]\[data-zr-remote-hide-item="1"\]\s*\{[^}]*\}/,
        '',
      ));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-WS-MEDIATION']);
  });

  await t.test('removing data-project-folder guard hits REMOTE-CHECK-RESOURCES', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'effects/remote-check-resources.ts', (source) =>
      source.replace(/\[data-project-folder\]/g, '[data-unrelated-folder]'));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-CHECK-RESOURCES']);
  });

  await t.test('MF-14: deleting installRemoteWorkspaceGuard(ctx) from index.tsx hits REMOTE-WS-MEDIATION', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'index.tsx', (source) =>
      source.replace(/\n\s*installRemoteWorkspaceGuard\(ctx\)\n/, '\n'));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-WS-MEDIATION']);
  });

  await t.test('MF-14: deleting installRemoteCheckResources(ctx) from index.tsx hits REMOTE-CHECK-RESOURCES', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'index.tsx', (source) =>
      source.replace(/\n\s*installRemoteCheckResources\(ctx\)\n/, '\n'));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-CHECK-RESOURCES']);
  });

  await t.test('MF-14: deleting remote = proxiedRemote assignment hits REMOTE-CHECK-RESOURCES', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'effects/remote-check-resources.ts', (source) =>
      source.replace(/\n\s*;\(modelObj as \{ remote: unknown \}\)\.remote = proxiedRemote\n/, '\n'));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-CHECK-RESOURCES']);
  });

  await t.test('MF-14: deleting data-submenu-layout from guard or CSS hits REMOTE-WS-MEDIATION', (st) => {
    const rootGuard = copyRealClientSource(st);
    mutateRealClientFile(rootGuard, 'effects/remote-workspace-guard.ts', (source) =>
      source.replace(/\[data-submenu-layout\]/g, '[data-other-submenu]'));
    const guardResult = evaluateClientHostContracts(surface, rootGuard);
    assert.equal(guardResult.ok, false);
    assert.deepEqual(seamIds(guardResult), ['REMOTE-WS-MEDIATION']);

    const rootCss = copyRealClientSource(st);
    mutateRealClientFile(rootCss, 'styles/remote-session.css.ts', (source) =>
      source.replace(
        /\[data-submenu-layout\] button\[role="menuitem"\]\[data-zr-remote-hide-item="1"\]\s*\{[^}]*\}/,
        '',
      ));
    const cssResult = evaluateClientHostContracts(surface, rootCss);
    assert.equal(cssResult.ok, false);
    assert.deepEqual(seamIds(cssResult), ['REMOTE-WS-MEDIATION']);
  });

  await t.test('MF-14: mutating host active: targetSource to active: opener sets hasActiveTargetStore false and hits REMOTE-WS-MEDIATION', (st) => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-ctxmenu-'));
    st.after(() => rmSync(fakeRoot, { recursive: true, force: true }));
    const ctxSrcDir = join(fakeRoot, 'dsh-client-ui-context-menu', 'src', 'client');
    mkdirSync(ctxSrcDir, { recursive: true });
    const ctxMenuSource = [
      'export function apply(ctx) {',
      '  const targetSource = createSnapshotStore<ContextMenuTarget | null>(null);',
      '  const opener = createSnapshotStore<string | null>(null);',
      '  const cancel = () => { targetSource.set(null); opener.set(null); };',
      '  const contextMenus: ContextMenus = {',
      '    active: targetSource,',
      '    opener,',
      '    close: cancel,',
      '  };',
      '  function show(target) { targetSource.set(target); opener.set("btn"); }',
      '  ctx.provide("contextMenus", contextMenus);',
      '  return show;',
      '}',
      '',
    ].join('\n');

    writeFileSync(join(ctxSrcDir, 'index.ts'), ctxMenuSource, 'utf8');
    const cleanScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-context-menu'], 'app.asar', '0.4.0-rc.1');
    assert.equal(cleanScan.signals.contextMenu.hasActiveTargetStore, true);

    const driftedSource = ctxMenuSource.replace('active: targetSource,', 'active: opener,');
    assert.notEqual(driftedSource, ctxMenuSource);
    writeFileSync(join(ctxSrcDir, 'index.ts'), driftedSource, 'utf8');
    const driftedScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-context-menu'], 'app.asar', '0.4.0-rc.1');
    assert.equal(driftedScan.signals.contextMenu.hasActiveTargetStore, false);

    assertSingleSeamMutation(
      make040Surface(),
      (surfaceCopy) => {
        surfaceCopy.signals.contextMenu.hasActiveTargetStore = driftedScan.signals.contextMenu.hasActiveTargetStore;
      },
      'REMOTE-WS-MEDIATION',
    );
  });

  await t.test('R2-08a: deleting modelObj[checkResources] = wrappedModelCheck hits REMOTE-CHECK-RESOURCES', (st) => {
    const root = copyRealClientSource(st);
    mutateRealClientFile(root, 'effects/remote-check-resources.ts', (source) =>
      source.replace(/\n\s*modelObj\['checkResources'\] = wrappedModelCheck\n/, '\n'));
    const result = evaluateClientHostContracts(surface, root);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-CHECK-RESOURCES']);
  });

  await t.test('R2-08b: mutating open-in-app.float icon from IconRightUpOutlineRegular hits REMOTE-WS-MEDIATION', (st) => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-openinapp-'));
    st.after(() => rmSync(fakeRoot, { recursive: true, force: true }));
    const srcDir = join(fakeRoot, 'dsh-client-ui-open-in-app', 'src', 'client');
    mkdirSync(srcDir, { recursive: true });
    const indexSource = [
      'const icons = {',
      "  'open-in-app.float': IconRightUpOutlineRegular,",
      "  'open-in-app.reveal': IconFolderOpenOutlineRegular,",
      "  'open-in-app.copy': IconCopyOutlineRegular,",
      '};',
      "export const app = { key: 'open-in-app.application' };",
      'export { icons };',
      '',
    ].join('\n');
    const menuSource = [
      "const fileMenu = ['open-in-app.float', 'open-in-app.reveal', 'open-in-app.application'];",
      'export const view = () => <><img alt="" /><IconRightUpOutlineRegular />{fileMenu}</>;',
      '',
    ].join('\n');
    writeFileSync(join(srcDir, 'index.ts'), indexSource, 'utf8');
    writeFileSync(join(srcDir, 'context-menus.tsx'), menuSource, 'utf8');

    const cleanScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-open-in-app'], 'app.asar', '0.4.0-rc.1');
    assert.equal(cleanScan.signals.openInApp.hasFloatIcon, true);

    const driftedIndex = indexSource.replace(
      "'open-in-app.float': IconRightUpOutlineRegular,",
      "'open-in-app.float': IconFolderOpenOutlineRegular,",
    );
    assert.notEqual(driftedIndex, indexSource);
    writeFileSync(join(srcDir, 'index.ts'), driftedIndex, 'utf8');
    const driftedScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-open-in-app'], 'app.asar', '0.4.0-rc.1');
    assert.equal(driftedScan.signals.openInApp.hasFloatIcon, false);

    assertSingleSeamMutation(
      make040Surface(),
      (surfaceCopy) => { surfaceCopy.signals.openInApp = driftedScan.signals.openInApp; },
      'REMOTE-WS-MEDIATION',
    );
  });

  await t.test('R2-08c: removing rendered data-submenu-layout prop while keeping CSS/querySelector hits REMOTE-WS-MEDIATION', (st) => {
    const fakeRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-submenu-'));
    st.after(() => rmSync(fakeRoot, { recursive: true, force: true }));
    const libDir = join(fakeRoot, 'dsh-client-ui-primitives', 'lib');
    mkdirSync(libDir, { recursive: true });
    const compiled = [
      'const layout = panel.getAttribute("data-submenu-layout");',
      'panel.removeAttribute("data-submenu-layout");',
      'if (layout !== null) panel.setAttribute("data-submenu-layout", layout);',
      'const css = ".submenu[data-submenu-layout=side]{top:0}";',
      'export function SubmenuPanel(submenu) { return { "data-submenu-layout": submenu.measured ? "side" : undefined, css }; }',
      '',
    ].join('\n');
    writeFileSync(join(libDir, 'client.js'), compiled, 'utf8');

    const cleanScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-primitives'], 'app.asar', '0.4.0-rc.1');
    assert.equal(cleanScan.signals.contextMenu.hasSubmenuLayoutAttr, true);

    const driftedCompiled = compiled.replace('"data-submenu-layout": submenu.measured ? "side" : undefined, ', '');
    assert.notEqual(driftedCompiled, compiled);
    writeFileSync(join(libDir, 'client.js'), driftedCompiled, 'utf8');
    const driftedScan = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-primitives'], 'app.asar', '0.4.0-rc.1');
    assert.equal(driftedScan.signals.contextMenu.hasSubmenuLayoutAttr, false);

    assertSingleSeamMutation(
      make040Surface(),
      (surfaceCopy) => {
        surfaceCopy.signals.contextMenu.hasSubmenuLayoutAttr = driftedScan.signals.contextMenu.hasSubmenuLayoutAttr;
      },
      'REMOTE-WS-MEDIATION',
    );
  });

  await t.test('R3-05: quoted CSS selectors and querySelector calls for data-submenu-layout without rendered prop hit REMOTE-WS-MEDIATION', (st) => {
    const cases = [
      {
        label: 'unquoted CSS selector',
        body: 'const css = ".submenu[data-submenu-layout=side]{top:0}"; export const view = css;',
      },
      {
        label: 'single-quoted CSS selector',
        body: 'const css = ".submenu[data-submenu-layout=\'side\']{top:0}"; export const view = css;',
      },
      {
        label: 'double-quoted CSS selector',
        body: 'const css = `.submenu[data-submenu-layout="side"]{top:0}`; export const view = css;',
      },
      {
        label: 'querySelector calls',
        body: [
          'const a = panel.querySelector("[data-submenu-layout=\'side\']");',
          'const b = panel.querySelector(\'[data-submenu-layout="page"]\');',
          'export const found = [a, b];',
        ].join('\n'),
      },
    ];

    for (const item of cases) {
      const fakeRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-r305-'));
      st.after(() => rmSync(fakeRoot, { recursive: true, force: true }));
      const libDir = join(fakeRoot, 'dsh-client-ui-primitives', 'lib');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, 'client.js'), item.body, 'utf8');

      const scanned = scanSurfaceFromRoot(fakeRoot, ['dsh-client-ui-primitives'], 'app.asar', '0.4.0-rc.1');
      assert.equal(
        scanned.signals.contextMenu.hasSubmenuLayoutAttr,
        false,
        `${item.label} in compiled JS must not satisfy hasSubmenuLayoutAttr`,
      );

      assertSingleSeamMutation(
        make040Surface(),
        (surfaceCopy) => {
          surfaceCopy.signals.contextMenu.hasSubmenuLayoutAttr = scanned.signals.contextMenu.hasSubmenuLayoutAttr;
        },
        'REMOTE-WS-MEDIATION',
      );
    }

    const fakeTsxRoot = mkdtempSync(join(tmpdir(), 'dsh-host-surface-r305-tsx-'));
    st.after(() => rmSync(fakeTsxRoot, { recursive: true, force: true }));
    const srcDir = join(fakeTsxRoot, 'dsh-client-ui-primitives', 'src');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(
      join(srcDir, 'Submenu.tsx'),
      [
        'const css = ".submenu[data-submenu-layout=\'side\']{top:0}";',
        'const el = document.querySelector("[data-submenu-layout=\'side\']");',
        'const el2 = document.querySelector(\'[data-submenu-layout="page"]\');',
        'export const Submenu = () => <div className={css}>{el}{el2}</div>;',
        '',
      ].join('\n'),
      'utf8',
    );
    const tsxNegative = scanSurfaceFromRoot(fakeTsxRoot, ['dsh-client-ui-primitives'], 'app.asar', '0.4.0-rc.1');
    assert.equal(tsxNegative.signals.contextMenu.hasSubmenuLayoutAttr, false);

    writeFileSync(
      join(srcDir, 'Submenu.tsx'),
      'export const Submenu = ({ layout }: { layout?: string }) => <div data-submenu-layout={layout} />;\n',
      'utf8',
    );
    const tsxPositive = scanSurfaceFromRoot(fakeTsxRoot, ['dsh-client-ui-primitives'], 'app.asar', '0.4.0-rc.1');
    assert.equal(tsxPositive.signals.contextMenu.hasSubmenuLayoutAttr, true);
  });
});
