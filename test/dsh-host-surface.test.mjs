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
  assert.equal(surface.dshVersion, snapshot.dshVersion);
  assert.deepEqual(Object.keys(surface.packages), [...HOST_PACKAGES].sort());
  assert.equal(HOST_PACKAGES.length, 31);
  assert.ok(HOST_PACKAGES.includes('dsh-session-log-export'));
  for (const [name, pkg] of Object.entries(surface.packages)) assertPackageShape(pkg, name);
  assert.deepEqual(surface, snapshot, 'checked-in snapshot must match the live app.asar surface');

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
      '`;',
      '',
    ].join('\n'),
  );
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
    "export const COMPOSER_INPUT_SELECTOR = ':is(textarea, [data-composer-input])';\n",
  );
  write(
    'DesktopOnboardingPill.tsx',
    "export const PLUGIN_DETAIL_OPEN_SELECTOR = '[data-plugin-detail=\"dsh-zen-remote\"]';\n",
  );
}

function seamIds(result) {
  return [...new Set(result.failures.map((failure) => failure.seamId))].sort();
}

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
    const surface = structuredClone(clean);
    surface.packages['dsh-client-ui-session-panel'].dataAttrs = surface.packages['dsh-client-ui-session-panel'].dataAttrs
      .filter((attr) => attr !== 'data-session-panel-toggle');
    surface.signals.sessionPanel.hasToggleAttr = false;
    const result = evaluateClientHostContracts(surface, fixtureRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['SP-TOGGLE']);
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-session-panel');
  });

  await t.test('mutation 2: permissionMenu usesDocumentPortal hits CMP-PERM-SHEET', () => {
    const surface = structuredClone(clean);
    surface.signals.permissionMenu.usesDocumentPortal = true;
    const result = evaluateClientHostContracts(surface, fixtureRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['CMP-PERM-SHEET']);
    assert.ok(result.failures.length >= 1);
  });

  await t.test('mutation 3: removing sidebar _settingsArea hits HOME-SETTINGS', () => {
    const surface = structuredClone(clean);
    surface.packages['dsh-client-ui-sidebar'].classSuffixes = surface.packages['dsh-client-ui-sidebar'].classSuffixes
      .filter((suffix) => suffix !== '_settingsArea');
    const result = evaluateClientHostContracts(surface, fixtureRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['HOME-SETTINGS']);
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-sidebar');
  });

  await t.test('mutation 4: overlayLayerZIndex 35 above MobileHome hits HOME-ZINDEX', () => {
    const surface = structuredClone(clean);
    surface.signals.appFrame.overlayLayerZIndex = 35;
    const result = evaluateClientHostContracts(surface, fixtureRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['HOME-ZINDEX']);
    assert.match(result.failures[0].message, /overlayLayer \(35\).*MobileHome \(30\).*status-bar-cap \(35\)/);
  });

  await t.test('mutation 5: deleting conversation data-composer-input hits CMP-INPUT', () => {
    const surface = structuredClone(clean);
    surface.packages['dsh-client-ui-conversation'].dataAttrs = surface.packages['dsh-client-ui-conversation'].dataAttrs
      .filter((attr) => attr !== 'data-composer-input');
    const result = evaluateClientHostContracts(surface, fixtureRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['CMP-INPUT']);
    assert.equal(result.failures[0].hostPackage, '@deepseek-ai/dsh-client-ui-conversation');
  });
});

function copyRealClientSource(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-host-surface-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(repoRoot, 'src', 'client'), join(root, 'src', 'client'), { recursive: true });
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
    const surfaceCopy = structuredClone(surface);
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
    const result = evaluateClientHostContracts(surfaceCopy, repoRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['CORE-SLOTS']);
  });

  await t.test('breaking contextMenu.rendersDataContextMenu hits REMOTE-EXPORT', () => {
    const surfaceCopy = structuredClone(surface);
    surfaceCopy.signals.contextMenu.rendersDataContextMenu = false;
    const result = evaluateClientHostContracts(surfaceCopy, repoRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-EXPORT']);
  });

  await t.test('breaking sessionLogExport.feedbackSeparatorBefore hits REMOTE-EXPORT', () => {
    const surfaceCopy = structuredClone(surface);
    surfaceCopy.signals.sessionLogExport.feedbackSeparatorBefore = false;
    const result = evaluateClientHostContracts(surfaceCopy, repoRoot);
    assert.equal(result.ok, false);
    assert.deepEqual(seamIds(result), ['REMOTE-EXPORT']);
  });
});
