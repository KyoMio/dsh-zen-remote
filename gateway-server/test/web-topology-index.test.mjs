import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import { translate } from '../dist/web/i18n/locales.js';
import {
  buildTopologyLinkIndex,
  derivePeerConnRow,
  formatLatencyRange,
  resolvePairLink,
  summarizeMemberConnections,
  summarizeNetworkPairs,
} from '../dist/web/format.js';

const GATEWAY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB_ROOT = path.join(GATEWAY_ROOT, 'src', 'web');

const tZh = (key, vars) => translate('zh', key, vars);
const tEn = (key, vars) => translate('en', key, vars);

function makeMember(nodeId, overrides = {}) {
  return {
    networkId: 'net-1',
    nodeId,
    name: `Device ${nodeId}`,
    note: null,
    status: 'authorized',
    online: true,
    natType: 'cone',
    lastIp: '10.0.0.1',
    lastSeenAt: 1_700_000_000_000,
    liveRelayKbps: 0,
    cumulativeRelayBytes: 0,
    pluginVersion: '0.2.8',
    ...overrides,
  };
}

function makeLink(srcNodeId, peerNodeId, overrides = {}) {
  return {
    srcNodeId,
    peerNodeId,
    path: 'p2p',
    rttMs: 15,
    liveRelayKbps: 0,
    ...overrides,
  };
}

function makeFullMesh(n) {
  const members = [];
  for (let i = 0; i < n; i += 1) {
    members.push(makeMember(`node-${String(i).padStart(4, '0')}`));
  }
  const links = [];
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      links.push(
        makeLink(members[i].nodeId, members[j].nodeId, {
          path: 'p2p',
          rttMs: 12 + ((i + j) % 20),
          liveRelayKbps: 0,
        }),
      );
    }
  }
  return { members, links };
}

// Reference summaries deliberately scan the raw directed links. Both production
// summary helpers build an index even when the caller omits one.
function scanPairs(member, others, links) {
  return others
    .filter((other) => other.nodeId !== member.nodeId && links.some((link) =>
      (link.srcNodeId === member.nodeId && link.peerNodeId === other.nodeId) ||
      (link.srcNodeId === other.nodeId && link.peerNodeId === member.nodeId)))
    .map((other) => resolvePairLink(member, other, links))
    .filter((pair) => pair.state !== 'not-connected');
}

const isDirect = (pair) => pair.state === 'lan' || pair.state === 'direct';

function referenceNetwork(members, links) {
  const pairs = members.flatMap((member, i) => scanPairs(member, members.slice(i + 1), links));
  return { total: pairs.length, direct: pairs.filter(isDirect).length };
}

function referenceMember(member, members, links) {
  const pairs = member.online && member.status === 'authorized' ? scanPairs(member, members, links) : [];
  const direct = pairs.filter(isDirect);
  return {
    direct: direct.length,
    relay: pairs.filter((pair) => pair.state === 'relay').length,
    blocked: pairs.filter((pair) => pair.state === 'blocked').length,
    latency: formatLatencyRange(direct.flatMap((pair) => pair.rttMsValues)),
  };
}

function createHookHarness(formatOverrides = {}) {
  const localReq = createRequire(path.join(GATEWAY_ROOT, 'package.json'));
  const cache = new Map();
  let hookStates = [];
  let hookIndex = 0;

  const createElement = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length <= 1 ? children[0] : children },
    key: props?.key ?? null,
  });

  const fakeReact = {
    createElement,
    Fragment: ({ children }) => children,
    useId: () => `id-${hookIndex++}`,
    useRef: (init) => {
      const idx = hookIndex++;
      if (hookStates[idx] === undefined) hookStates[idx] = { current: init };
      return hookStates[idx];
    },
    useState: (init) => {
      const idx = hookIndex++;
      if (hookStates[idx] === undefined) {
        hookStates[idx] = typeof init === 'function' ? init() : init;
      }
      const set = (updater) => {
        hookStates[idx] = typeof updater === 'function' ? updater(hookStates[idx]) : updater;
      };
      return [hookStates[idx], set];
    },
    useMemo: (fn, deps) => {
      const idx = hookIndex++;
      const prev = hookStates[idx];
      const changed =
        prev === undefined || deps === undefined || !deps.every((d, i) => Object.is(d, prev.deps[i]));
      if (changed) {
        const value = fn();
        hookStates[idx] = { value, deps };
        return value;
      }
      return prev.value;
    },
    useEffect: () => {
      hookIndex++;
    },
  };

  const formatAbsPath = path.join(WEB_ROOT, 'format.ts');
  const loadTsx = (absPath) => {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const mod = new Module(absPath);
    cache.set(absPath, mod);
    mod.require = (id) => {
      if (id === 'react') return fakeReact;
      if (id === 'react/jsx-runtime') {
        const jsx = (type, props, key) => ({ type, props: props ?? {}, key: key ?? null });
        return { Fragment: fakeReact.Fragment, jsx, jsxs: jsx };
      }
      if (id.startsWith('.')) {
        const resolved = path.resolve(path.dirname(absPath), id);
        for (const ext of ['.tsx', '.ts', '.js']) {
          const candidate = resolved + ext;
          if (fs.existsSync(candidate)) {
            const exports = loadTsx(candidate);
            if (candidate === formatAbsPath && Object.keys(formatOverrides).length > 0) {
              return { ...exports, ...formatOverrides };
            }
            return exports;
          }
        }
      }
      return localReq(id);
    };
    const source = fs.readFileSync(absPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: absPath,
    }).outputText;
    mod._compile(transpiled, absPath);
    return mod.exports;
  };

  return {
    loadTsx,
    render: (Component, props) => {
      hookIndex = 0;
      return Component(props);
    },
    reset: () => {
      hookStates = [];
      hookIndex = 0;
    },
  };
}

describe('TopologyLinkIndex functional equivalence', () => {
  test('duplicate directed links keep first-match semantics identical to Array.prototype.find', () => {
    const a = makeMember('node-a');
    const b = makeMember('node-b');
    const links = [
      makeLink('node-a', 'node-b', { path: 'lan', rttMs: 4, liveRelayKbps: 0 }),
      makeLink('node-a', 'node-b', { path: 'blocked', rttMs: 999, liveRelayKbps: 500 }),
      makeLink('node-b', 'node-a', { path: 'lan', rttMs: 6, liveRelayKbps: 0 }),
      makeLink('node-b', 'node-a', { path: 'relay', rttMs: null, liveRelayKbps: 200 }),
    ];
    const index = buildTopologyLinkIndex(links);

    assert.equal(index.get('node-a')?.get('node-b'), links[0]);
    assert.equal(index.get('node-b')?.get('node-a'), links[2]);
    assert.deepEqual(resolvePairLink(a, b, links, index), resolvePairLink(a, b, links));
    assert.deepEqual(resolvePairLink(a, b, links, index), {
      state: 'lan',
      rttMsValues: [4, 6],
      relayKbps: 0,
    });
    assert.deepEqual(derivePeerConnRow(tZh, a, b, links, index), derivePeerConnRow(tZh, a, b, links));
    assert.deepEqual(summarizeNetworkPairs([a, b], links, index), referenceNetwork([a, b], links));
    assert.deepEqual(
      summarizeMemberConnections(a, [a, b], links, index),
      referenceMember(a, [a, b], links),
    );
  });

  test('member gate priorities (mismatch, paused, offline, pending) match with and without index', () => {
    const members = [
      makeMember('auth-on', { status: 'authorized', online: true }),
      makeMember('auth-off', { status: 'authorized', online: false }),
      makeMember('paused-on', { status: 'paused', online: true }),
      makeMember('mismatch-off', { status: 'mismatch', online: false }),
      makeMember('pending-on', { status: 'pending', online: true }),
    ];
    const links = [];
    for (const src of members) {
      for (const dst of members) {
        if (src.nodeId === dst.nodeId) continue;
        links.push(makeLink(src.nodeId, dst.nodeId, { path: 'lan', rttMs: 3 }));
      }
    }
    const index = buildTopologyLinkIndex(links);

    for (const a of members) {
      for (const b of members) {
        if (a.nodeId === b.nodeId) continue;
        assert.deepEqual(resolvePairLink(a, b, links, index), resolvePairLink(a, b, links));
        assert.deepEqual(derivePeerConnRow(tZh, a, b, links, index), derivePeerConnRow(tZh, a, b, links));
        assert.deepEqual(derivePeerConnRow(tEn, a, b, links, index), derivePeerConnRow(tEn, a, b, links));
      }
      assert.deepEqual(
        summarizeMemberConnections(a, members, links, index),
        referenceMember(a, members, links),
      );
    }
    assert.deepEqual(summarizeNetworkPairs(members, links, index), referenceNetwork(members, links));
  });

  test('unidirectional and bidirectional lan/direct/relay/blocked/unknown merges match exactly', () => {
    const members = [
      makeMember('m0', { natType: 'cone' }),
      makeMember('m1', { natType: 'symmetric' }),
      makeMember('m2', { natType: 'public' }),
      makeMember('m3', { natType: 'unknown' }),
      makeMember('m4', { natType: 'cone' }),
      makeMember('m5', { natType: 'cone' }),
      makeMember('m6', { natType: 'cone' }),
    ];
    const links = [
      // m0 <-> m1: lan + lan -> lan
      makeLink('m0', 'm1', { path: 'lan', rttMs: 2 }),
      makeLink('m1', 'm0', { path: 'lan', rttMs: 3 }),
      // m0 <-> m2: lan + p2p -> direct
      makeLink('m0', 'm2', { path: 'lan', rttMs: 5 }),
      makeLink('m2', 'm0', { path: 'p2p', rttMs: 14 }),
      // m0 -> m3 only: one-sided direct -> relay
      makeLink('m0', 'm3', { path: 'p2p', rttMs: 11, liveRelayKbps: 24 }),
      // m1 <-> m2: relay + p2p -> relay with max liveRelayKbps
      makeLink('m1', 'm2', { path: 'relay', rttMs: null, liveRelayKbps: 80 }),
      makeLink('m2', 'm1', { path: 'p2p', rttMs: 19, liveRelayKbps: 120 }),
      // m2 <-> m3: blocked overrides lan
      makeLink('m2', 'm3', { path: 'blocked', rttMs: 0 }),
      makeLink('m3', 'm2', { path: 'lan', rttMs: 1 }),
      // m3 <-> m4: unknown only -> unknown
      makeLink('m3', 'm4', { path: 'mystery', rttMs: null }),
      // m4 <-> m5: relay + unknown -> relay
      makeLink('m4', 'm5', { path: 'relay', rttMs: null, liveRelayKbps: 15 }),
      makeLink('m5', 'm4', { path: 'mystery', rttMs: null, liveRelayKbps: 0 }),
      // m6 has no links -> idle
    ];
    const index = buildTopologyLinkIndex(links);

    for (const a of members) {
      for (const b of members) {
        if (a.nodeId === b.nodeId) continue;
        assert.deepEqual(resolvePairLink(a, b, links, index), resolvePairLink(a, b, links));
        assert.deepEqual(derivePeerConnRow(tZh, a, b, links, index), derivePeerConnRow(tZh, a, b, links));
      }
      assert.deepEqual(
        summarizeMemberConnections(a, members, links, index),
        referenceMember(a, members, links),
      );
    }
    assert.deepEqual(summarizeNetworkPairs(members, links, index), referenceNetwork(members, links));
  });

  test('empty inputs, self-loops, duplicate member nodeIds, and delimiter characters in nodeId', () => {
    const emptyIndex = buildTopologyLinkIndex([]);
    assert.deepEqual(summarizeNetworkPairs([], [], emptyIndex), { total: 0, direct: 0 });
    assert.deepEqual(summarizeNetworkPairs([makeMember('only')], [], emptyIndex), { total: 0, direct: 0 });

    // Nested Map avoids delimiter collision: ("a:b", "c") vs ("a", "b:c") and null-byte ids
    const ab = makeMember('a:b');
    const c = makeMember('c');
    const a = makeMember('a');
    const bc = makeMember('b:c');
    const nulA = makeMember('x\0y');
    const nulB = makeMember('z');
    const dupA = makeMember('a');

    const links = [
      makeLink('a:b', 'c', { path: 'lan', rttMs: 2 }),
      makeLink('c', 'a:b', { path: 'lan', rttMs: 3 }),
      // Self-loop should be ignored by summarize*
      makeLink('a:b', 'a:b', { path: 'blocked', rttMs: 0 }),
      makeLink('x\0y', 'z', { path: 'relay', rttMs: null, liveRelayKbps: 42 }),
    ];
    const index = buildTopologyLinkIndex(links);
    const members = [ab, c, a, bc, nulA, nulB, dupA];

    // Confirm ("a", "b:c") did NOT collide with ("a:b", "c")
    assert.deepEqual(resolvePairLink(a, bc, links, index), {
      state: 'not-connected',
      notConnectedReason: 'idle',
      rttMsValues: [],
      relayKbps: 0,
    });
    assert.deepEqual(resolvePairLink(ab, c, links, index), {
      state: 'lan',
      rttMsValues: [2, 3],
      relayKbps: 0,
    });
    assert.deepEqual(summarizeNetworkPairs(members, links, index), referenceNetwork(members, links));
    for (const m of members) {
      assert.deepEqual(
        summarizeMemberConnections(m, members, links, index),
        referenceMember(m, members, links),
      );
    }
  });
});

describe('TopologyLinkIndex performance regression (N=64 full mesh)', () => {
  test('N=64 (L=4032) summaries reuse a single pass over the raw links', () => {
    const mesh = makeFullMesh(64);
    const members = mesh.members;
    let reads = 0;
    const links = new Proxy(mesh.links, {
      get(target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          assert.ok(++reads <= target.length, 'summaries must reuse the prebuilt index');
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const index = buildTopologyLinkIndex(links);
    const pairSummary = summarizeNetworkPairs(members, links, index);
    let directSum = 0;
    for (const member of members) {
      const summary = summarizeMemberConnections(member, members, links, index);
      assert.equal(summary.direct, 63);
      assert.equal(summary.relay, 0);
      assert.equal(summary.blocked, 0);
      directSum += summary.direct;
    }
    assert.equal(reads, mesh.links.length);

    assert.deepEqual(pairSummary, { total: 2016, direct: 2016 });
    assert.equal(directSum, 4032);
  });
});

describe('Component useMemo isolation', () => {
  test('NetworkView does not recompute link index or summaries on unrelated UI state changes', () => {
    let indexCalls = 0;
    let pairCalls = 0;
    let memberConnCalls = 0;
    const harness = createHookHarness({
      buildTopologyLinkIndex: (links) => {
        indexCalls += 1;
        return buildTopologyLinkIndex(links);
      },
      summarizeNetworkPairs: (members, links, linkIndex) => {
        pairCalls += 1;
        return summarizeNetworkPairs(members, links, linkIndex);
      },
      summarizeMemberConnections: (member, allMembers, links, linkIndex) => {
        memberConnCalls += 1;
        return summarizeMemberConnections(member, allMembers, links, linkIndex);
      },
    });
    const { NetworkView } = harness.loadTsx(path.join(WEB_ROOT, 'components', 'NetworkView.tsx'));

    const members = [makeMember('a'), makeMember('b'), makeMember('c')];
    const links = [
      makeLink('a', 'b', { path: 'lan', rttMs: 2 }),
      makeLink('b', 'a', { path: 'lan', rttMs: 3 }),
    ];
    const topology = {
      network: { id: 'net-1', name: 'Home', admissionMode: 'both', maxPeers: 8, peerDirectMaxRttMs: 300 },
      summary: { onlineDevices: 3, pendingCount: 0, totalLiveRelayKbps: 0 },
      pending: [],
      members,
      links,
    };
    const baseProps = {
      t: tZh,
      network: {
        id: 'net-1',
        name: 'Home',
        admissionMode: 'both',
        maxPeers: 8,
        peerDirectMaxRttMs: 300,
        onlineDevices: 3,
        totalDevices: 3,
        pendingCount: 0,
        joinUri: null,
        joinKeyExpiresAt: null,
      },
      topology,
      ui: { dialog: null, confirmTarget: null, inviteMenuOpen: false },
      onUi: () => {},
      busy: false,
      onCopyInvite: () => {},
      onPatchNetwork: async () => true,
      onDeleteNetwork: async () => {},
      onRotateInviteKey: async () => {},
      onMemberAction: () => {},
      onRemoveMember: () => {},
    };

    harness.render(NetworkView, baseProps);
    assert.equal(indexCalls, 1);
    assert.equal(pairCalls, 1);
    assert.equal(memberConnCalls, 3);

    // Re-render with unrelated UI state updates (dialog opened, confirmTarget set)
    harness.render(NetworkView, {
      ...baseProps,
      ui: { dialog: 'network-settings', confirmTarget: 'delete-network', inviteMenuOpen: true },
    });
    assert.equal(indexCalls, 1, 'linkIndex should stay memoized on UI-only updates');
    assert.equal(pairCalls, 1, 'pairSummary should stay memoized on UI-only updates');
    assert.equal(memberConnCalls, 3, 'member summaries should stay memoized on UI-only updates');
  });

  test('DeviceDetail does not recompute link index or peer rows on unrelated UI state changes', () => {
    let indexCalls = 0;
    let deriveCalls = 0;
    const harness = createHookHarness({
      buildTopologyLinkIndex: (links) => {
        indexCalls += 1;
        return buildTopologyLinkIndex(links);
      },
      derivePeerConnRow: (t, self, other, links, linkIndex) => {
        deriveCalls += 1;
        return derivePeerConnRow(t, self, other, links, linkIndex);
      },
    });
    const { DeviceDetail } = harness.loadTsx(path.join(WEB_ROOT, 'components', 'DeviceDetail.tsx'));

    const self = makeMember('a');
    const peerB = makeMember('b');
    const peerC = makeMember('c');
    const topology = {
      network: { id: 'net-1', name: 'Home', admissionMode: 'both', maxPeers: 8, peerDirectMaxRttMs: 300 },
      summary: { onlineDevices: 3, pendingCount: 0, totalLiveRelayKbps: 0 },
      pending: [],
      members: [self, peerB, peerC],
      links: [makeLink('a', 'b', { path: 'lan', rttMs: 2 }), makeLink('b', 'a', { path: 'lan', rttMs: 3 })],
    };
    const baseProps = {
      t: tZh,
      topology,
      member: self,
      ui: { dialog: null, confirmTarget: null, inviteMenuOpen: false },
      onUi: () => {},
      busy: false,
      onBack: () => {},
      onSelectDevice: () => {},
      onMemberAction: () => {},
      onRemoveMember: () => {},
    };

    harness.render(DeviceDetail, baseProps);
    assert.equal(indexCalls, 1);
    assert.equal(deriveCalls, 2);

    // Re-render with remove confirmation toggled and busy flipped
    harness.render(DeviceDetail, {
      ...baseProps,
      busy: true,
      ui: { dialog: null, confirmTarget: 'remove-member:a', inviteMenuOpen: false },
    });
    assert.equal(indexCalls, 1, 'DeviceDetail linkIndex should stay memoized on UI-only updates');
    assert.equal(deriveCalls, 2, 'DeviceDetail rows should stay memoized on UI-only updates');
  });
});
