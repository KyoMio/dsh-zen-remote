// Runtime accessibility tests for the gateway web console:
// landmarks, heading hierarchy, explicit ARIA table roles, Safari-safe native
// row buttons + tbody pointer delegation, and mobile CSS .sr-only guardrails.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

import { translate } from '../dist/web/i18n/locales.js';
import { ConsoleClient, createInitialState } from '../dist/web/store/console-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_ROOT = path.resolve(__dirname, '..');
const WEB_ROOT = path.join(GATEWAY_ROOT, 'src', 'web');
const GLOBAL_CSS_PATH = path.join(WEB_ROOT, 'styles', 'global.css');

const t = (key, vars) => translate('en', key, vars);

function makeMember(nodeId, name, overrides = {}) {
  return {
    nodeId,
    name,
    note: 'Workstation',
    status: 'authorized',
    natType: 'cone',
    lastIp: '198.51.100.10',
    lastSeenAt: '2026-06-01T12:00:00.000Z',
    online: true,
    pluginVersion: '3.1.6',
    liveRelayKbps: 12.5,
    cumulativeRelayBytes: 4096,
    pwaSubdomain: 'mac',
    pwaUrl: 'https://mac.example.com',
    ...overrides,
  };
}

function makeTopology() {
  const m1 = makeMember('node-alpha', 'Alpha Mac');
  const m2 = makeMember('node-beta', 'Beta Linux', { note: null, pwaSubdomain: 'linux', pwaUrl: 'https://linux.example.com' });
  return {
    network: { id: '0123456789abcdef', name: 'Studio Mesh', admissionMode: 'both', maxPeers: 8 },
    summary: { onlineDevices: 2, pendingCount: 0, totalLiveRelayKbps: 12.5 },
    pending: [],
    members: [m1, m2],
    links: [
      {
        a: 'node-alpha',
        b: 'node-beta',
        path: 'lan',
        rttMs: 4,
        liveRelayKbps: 0,
      },
    ],
    pwaTunnel: {
      status: 'ready',
      tlsMode: 'native',
      baseDomain: 'example.com',
      allowUserSubdomain: true,
      tutorialUrl: 'https://example.com/docs',
    },
  };
}

function makeNetwork() {
  return {
    id: '0123456789abcdef',
    name: 'Studio Mesh',
    admissionMode: 'both',
    maxPeers: 8,
    peerDirectMaxRttMs: 300,
    createdAt: '2026-01-01T00:00:00.000Z',
    joinKey: 'a'.repeat(64),
    joinUri: `zr-net://gw.example.com/0123456789abcdef#${'a'.repeat(64)}`,
    inviteExpiresAt: '2026-12-31T00:00:00.000Z',
    inviteMaxUses: 10,
    inviteUses: 0,
    inviteExpired: false,
    gatewayUrl: 'https://gw.example.com',
    onlineDevices: 2,
    totalDevices: 2,
    pendingCount: 0,
  };
}

function makeAdminUser(id, email) {
  return {
    id,
    email,
    role: 'user',
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    emailVerifiedAt: '2026-01-02T00:00:00.000Z',
    groupId: 'grp_default',
    groupCode: 'default',
    groupName: 'Default',
    effectiveGroupId: 'grp_default',
    effectiveGroupName: 'Default',
    groupExpiresAt: null,
    isExpiredFallback: false,
    maxNetworks: 3,
    networkCount: 1,
    onlineDevices: 2,
    relayKbps: 12.5,
    monthlyRelayBytes: 1024,
    monthlyRelayQuotaBytes: 1048576,
  };
}

describe('gateway web console accessibility semantics', () => {
  let viteServer;
  let hadWindow = false;
  let prevWindow;

  before(async () => {
    hadWindow = 'window' in globalThis;
    prevWindow = globalThis.window;
    globalThis.window = {
      location: { search: '', pathname: '/', hash: '', protocol: 'https:' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      getSelection: () => ({ toString: () => '' }),
    };
    viteServer = await createServer({
      root: GATEWAY_ROOT,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
  });

  after(async () => {
    if (viteServer) await viteServer.close();
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  });

  test('App boot-splash renders a <main> landmark, visually hidden <h1>, and status text', async () => {
    const { App } = await viteServer.ssrLoadModule('/src/web/App.tsx');
    const html = renderToStaticMarkup(React.createElement(App));
    assert.match(html, /<main[^>]*class="boot-splash"[^>]*aria-busy="true"/);
    assert.match(html, /<h1 class="sr-only">[^<]+<\/h1>/);
    assert.match(html, /<span class="sr-only" role="status" aria-live="polite">[^<]+<\/span>/);
  });

  test('LoginView renders a <main> landmark, single <h1>, and no p.section-title', async () => {
    const { LoginView } = await viteServer.ssrLoadModule('/src/web/components/LoginView.tsx');
    const state = createInitialState();
    const html = renderToStaticMarkup(
      React.createElement(LoginView, {
        t,
        meta: state.meta,
        policy: state.publicPolicy,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        errorKey: null,
        onDismissError: () => {},
        onSubmit: async () => {},
        onSendOtp: async () => ({ cooldownSec: 60 }),
        theme: 'light',
        locale: 'en',
        onToggleTheme: () => {},
        onToggleLocale: () => {},
      }),
    );
    assert.match(html, /^<main class="login-view">/);
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    assert.match(html, /<h1 class="login-brand-title">[^<]+<\/h1>/);
    assert.doesNotMatch(html, /<p[^>]*class="[^"]*section-title/);
  });

  test('TopBar keeps user email inside .account-button for screen readers on mobile', async () => {
    const { TopBar } = await viteServer.ssrLoadModule('/src/web/components/TopBar.tsx');
    const state = createInitialState();
    const html = renderToStaticMarkup(
      React.createElement(TopBar, {
        t,
        user: { id: 'u-1', email: 'alice@example.com', role: 'user' },
        quota: null,
        networks: [makeNetwork()],
        topology: {},
        selectedNetworkId: '0123456789abcdef',
        onSelectNetwork: () => {},
        onCreateNetwork: () => {},
        onGoHome: () => {},
        view: 'networks',
        onChangeView: () => {},
        theme: 'light',
        onToggleTheme: () => {},
        onToggleLocale: () => {},
        onLogout: () => {},
        onOpenAccountSettings: () => {},
        ui: state.ui,
        onUi: () => {},
      }),
    );
    assert.match(
      html,
      /<button[^>]*class="account-button"[^>]*>[\s\S]*?<span class="avatar" aria-hidden="true">A<\/span><span class="account-email">alice@example\.com<\/span>/,
    );
  });

  test('NetworkView renders ARIA table roles, native row buttons, data-labels, and no clickable <tr>', async () => {
    const { NetworkView } = await viteServer.ssrLoadModule('/src/web/components/NetworkView.tsx');
    const state = createInitialState();
    const html = renderToStaticMarkup(
      React.createElement(NetworkView, {
        t,
        network: makeNetwork(),
        topology: makeTopology(),
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onCopyInvite: () => {},
        locale: 'en',
        onPatchNetwork: async () => {},
        onDeleteNetwork: async () => {},
        onRotateInviteKey: async () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    assert.match(html, /<table role="table" class="device-table">/);
    assert.match(html, /<thead role="rowgroup">/);
    assert.match(html, /<tbody role="rowgroup">/);
    assert.match(html, /<th role="columnheader" scope="col">/);
    assert.match(html, /<tr role="row" data-device-id="node-alpha" class="device-row">/);
    assert.doesNotMatch(html, /<tr[^>]*tabindex=/i);
    assert.match(html, /<td role="cell" class="device-cell-name" data-label="[^"]+"><button type="button" class="row-trigger-btn"/);
    assert.match(html, /<td role="cell" class="device-cell-status" data-label="[^"]+">/);
    assert.match(html, /<td role="cell" class="device-cell-conn" data-label="[^"]+">/);
    assert.match(html, /<td role="cell" class="device-cell-latency mono" data-label="[^"]+">/);
  });

  test('DeviceDetail renders <h1>, <h2> sections, ARIA conn-table roles, native row buttons, and data-labels', async () => {
    const { DeviceDetail } = await viteServer.ssrLoadModule('/src/web/components/DeviceDetail.tsx');
    const state = createInitialState();
    const topology = makeTopology();
    const html = renderToStaticMarkup(
      React.createElement(DeviceDetail, {
        t,
        locale: 'en',
        topology,
        member: topology.members[0],
        isAdmin: true,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onBack: () => {},
        onSelectDevice: () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    assert.match(html, /<h1 class="detail-name">Alpha Mac<\/h1>/);
    assert.equal((html.match(/<h2 class="section-title"/g) ?? []).length, 2);
    assert.match(html, /<table role="table" class="device-table conn-table">/);
    assert.match(html, /<tr role="row" data-device-id="node-beta" class="device-row">/);
    assert.doesNotMatch(html, /<tr[^>]*tabindex=/i);
    assert.match(html, /<td role="cell" class="device-cell-name" data-label="[^"]+"><button type="button" class="row-trigger-btn"/);
    assert.match(html, /<td role="cell" class="conn-kind-cell" data-label="[^"]+">/);
    assert.match(html, /<td role="cell" class="conn-reason" data-label="[^"]+">/);
    assert.match(html, /<td role="cell" class="device-cell-latency mono" data-label="[^"]+">/);
  });

  test('AdminUsersGroups renders <h3> headings and ARIA data-table roles', async () => {
    const { AdminUsersGroups } = await viteServer.ssrLoadModule('/src/web/components/AdminUsersGroups.tsx');
    const state = createInitialState();
    const client = new ConsoleClient({ fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, data: {} }) }) });
    const usersHtml = renderToStaticMarkup(
      React.createElement(AdminUsersGroups, {
        t,
        mode: 'users',
        client,
        users: [makeAdminUser('u-1', 'alice@example.com')],
        currentUserId: 'u-admin',
        groups: [],
        ui: state.ui,
        onUi: () => {},
        onSetUserActive: () => {},
        onRefreshUsers: async () => {},
        onRefreshGroups: async () => {},
      }),
    );
    assert.match(usersHtml, /<h3 class="section-title"/);
    assert.doesNotMatch(usersHtml, /<p[^>]*class="[^"]*section-title/);
    assert.match(usersHtml, /<table role="table" class="data-table">/);
    assert.match(usersHtml, /<thead role="rowgroup">/);
    assert.match(usersHtml, /<tbody role="rowgroup">/);
    assert.match(usersHtml, /<th role="columnheader" scope="col">/);
    assert.match(usersHtml, /<td role="cell" data-label="[^"]+">/);
  });

  test('handleTableRowPointerClick delegates non-interactive cell clicks and ignores buttons and text selection', async () => {
    const { handleTableRowPointerClick } = await viteServer.ssrLoadModule('/src/web/components/AccessibleTable.tsx');
    const calls = [];
    const fakeRow = { getAttribute: (name) => (name === 'data-device-id' ? 'node-42' : null) };

    const cellTarget = {
      closest: (selector) => (selector === 'tr[data-device-id]' ? fakeRow : null),
    };
    handleTableRowPointerClick({ target: cellTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);

    const buttonTarget = {
      closest: (selector) => (selector.includes('button') ? {} : fakeRow),
    };
    handleTableRowPointerClick({ target: buttonTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);

    handleTableRowPointerClick({ target: cellTarget }, (id) => calls.push(id), () => 'selected text');
    assert.deepEqual(calls, ['node-42']);

    const outsideTarget = { closest: () => null };
    handleTableRowPointerClick({ target: outsideTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);
  });

  test('global.css enforces .sr-only top/left guardrails, visually hidden thead, and no Safari-unsafe tr::after', () => {
    const css = fs.readFileSync(GLOBAL_CSS_PATH, 'utf8');

    // Every rule block with position: absolute and clip: must specify top: 0 and left: 0.
    const ruleBlocks = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    const clipBlocks = ruleBlocks.filter(([, , body]) => /position:\s*absolute/.test(body) && /clip:\s*rect\(/.test(body));
    assert.ok(clipBlocks.length >= 4, 'expected .sr-only, .table-wrapper thead, .account-email, and .device-table thead clip rules');
    for (const [, selector, body] of clipBlocks) {
      assert.match(body, /top:\s*0\s*;/, `${selector.trim()} must set top: 0;`);
      assert.match(body, /left:\s*0\s*;/, `${selector.trim()} must set left: 0;`);
    }

    // No display: none on mobile account email or table headers.
    assert.doesNotMatch(css, /\.account-button\s+\.account-email\s*\{[^}]*display:\s*none/);
    assert.doesNotMatch(css, /\.table-wrapper\s+thead\s*\{[^}]*display:\s*none/);
    assert.doesNotMatch(css, /\.device-table\s+thead\s*\{[^}]*display:\s*none/);

    // No Safari-unsafe stretched ::after hit-target on device rows or row buttons.
    assert.doesNotMatch(css, /tr\.device-row\s*::?after/);
    assert.doesNotMatch(css, /\.row-trigger-btn\s*::?after/);

    // Promoted h1 resets default margins.
    assert.match(css, /\.login-brand-title\s*\{[^}]*margin:\s*0\s*;/);
  });

  test('source components contain zero p.section-title and zero interactive attributes on <tr> in device tables', () => {
    const compDir = path.join(WEB_ROOT, 'components');
    for (const file of fs.readdirSync(compDir)) {
      if (!file.endsWith('.tsx')) continue;
      const src = fs.readFileSync(path.join(compDir, file), 'utf8');
      assert.doesNotMatch(src, /<p[^>]*className="[^"]*section-title/, `${file} must not use <p className="section-title">`);
    }
    for (const file of ['NetworkView.tsx', 'DeviceDetail.tsx']) {
      const src = fs.readFileSync(path.join(compDir, file), 'utf8');
      const trTags = [...src.matchAll(/<(?:tr|AccessibleTr)\b([^>]*)>/gs)];
      assert.ok(trTags.length > 0, `${file} should render table rows`);
      for (const [, attrs] of trTags) {
        assert.doesNotMatch(attrs, /\b(tabIndex|onClick|onKeyDown)\s*=/, `${file} row must not attach interactive handlers directly to <tr>`);
      }
    }
  });
});
