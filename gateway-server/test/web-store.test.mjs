// PG-6a 控制台前端纯逻辑测试：中英词典 100% 键对称、「说人话」黑话扫描、
// SSE 快照合并只动 topology 切片（绝不碰 UI 本地交互状态：弹窗/下拉菜单/
// 行内二次确认/表单草稿）、REST 信封解包与 SSE 订阅解析。
// GC-7b 扩展：配额格式化 / 用量进度档位、配额到期展示、无头接入命令、
// GC-5/GC-6 认证自助与管理 API 客户端契约、公开策略/配额/管理切片的
// 状态转移与引用隔离。
// 与其余测试相同：.mjs 直接 import 编译产物 ../dist/。
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  LOCALES,
  LOCALE_STORAGE_KEY,
  pickLocale,
  resolveLocale,
  translate,
} from '../dist/web/i18n/locales.js';
import {
  buildHeadlessJoinCommand,
  buildNetworkSettingsPatch,
  classifyLinkPath,
  computeUsagePercent,
  derivePeerConnRow,
  effectiveNetworkMaxPeers,
  filterJoinedMembers,
  formatBytesQuota,
  formatDate,
  formatDateTime,
  formatInviteExpiry,
  formatLatencyRange,
  formatQuotaExpiry,
  formatRate,
  highestPluginVersion,
  inviteExpiryDelay,
  isInviteLinkExpired,
  isMemberPluginOutdated,
  isPermanentExpiry,
  isQuotaExceeded,
  maskInviteUri,
  memberStatusView,
  missingPluginVersionLabel,
  validNetworkSettingsDraft,
  validateNetworkSettingsDraft,
  quotaUsageLevel,
  resolveInviteLinkState,
  resolvePairLink,
  summarizeMemberConnections,
  summarizeNetworkPairs,
} from '../dist/web/format.js';
import { PeerRateLimiter } from '../dist/peer-hub/rate-limiter.js';
import { copyTextToClipboard } from '../dist/web/clipboard.js';
import {
  ConsoleApiError,
  ConsoleClient,
  ConsoleStore,
  DEFAULT_WEB_ADVANCED_TUNING,
  ManagedRefreshCycle,
  applyAdminGroups,
  applyAdminRuntime,
  applyNetworks,
  applyNetwork,
  applyPublicPolicy,
  buildAdvancedTuningPatch,
  createAdvancedTuningDraft,
  validateAdvancedTuningDraft,
  applyQuota,
  applySession,
  applySessionPayload,
  applyTopologySnapshot,
  createInitialState,
  deriveNetworkCounts,
  markAdminError,
  markAdminLoading,
  patchUiState,
  topologyMembershipKey,
  removeNetwork,
  setLoggedOut,
} from '../dist/web/store/console-store.js';

// ---------------------------------------------------------------- 夹具

describe('console settings and device copy', () => {
  const baseline = { name: 'Home', maxPeers: 8, peerDirectMaxRttMs: 300, admissionMode: 'manual' };
  const draft = { name: 'Home', maxPeers: '8', peerDirectMaxRttMs: '300', admissionMode: 'manual' };

  test('settings patches include only edits against the opening snapshot', () => {
    assert.deepEqual(buildNetworkSettingsPatch(baseline, draft, 64), {});
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, name: ' New name ' }, 64), { name: 'New name' });
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, admissionMode: 'both' }, 64), { admissionMode: 'both' });
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, maxPeers: '12', peerDirectMaxRttMs: '0' }, 64), { maxPeers: 12, peerDirectMaxRttMs: 0 });
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, name: ' Home ', maxPeers: '08' }, 64), {});
    assert.equal(baseline.maxPeers, 8);
  });

  test('untouched grandfathered fields do not block other edits after the live cap shrinks', () => {
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, name: 'Renamed' }, 4), { name: 'Renamed' });
    assert.equal(buildNetworkSettingsPatch(baseline, { ...draft, maxPeers: '7' }, 4), null);
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, maxPeers: '4' }, 4), { maxPeers: 4 });
    assert.deepEqual(buildNetworkSettingsPatch(baseline, { ...draft, maxPeers: '7' }, 8), { maxPeers: 7 });
    assert.equal(buildNetworkSettingsPatch(baseline, { ...draft, maxPeers: '9' }, 8), null);
  });

  test('changed settings still reject empty and invalid values', () => {
    for (const invalid of [
      { name: '' }, { name: ' '.repeat(4) }, { name: 'x'.repeat(33) },
      { maxPeers: '' }, { maxPeers: '1' }, { maxPeers: '65' }, { maxPeers: '2.5' },
      { peerDirectMaxRttMs: '' }, { peerDirectMaxRttMs: '-1' }, { peerDirectMaxRttMs: '10001' },
    ]) assert.equal(buildNetworkSettingsPatch(baseline, { ...draft, ...invalid }, 64), null);
    assert.equal(buildNetworkSettingsPatch({ ...baseline, peerDirectMaxRttMs: 0 }, { ...draft, peerDirectMaxRttMs: '' }, 64), null);
  });

  test('confirmed deletion removes cached data and invalidates pending refreshes and late PATCH results', () => {
    const store = new ConsoleStore();
    const home = makeNetworkView('home', 'Home');
    const work = makeNetworkView('work', 'Work');
    store.setNetworks([home, work]);
    store.applyTopologySnapshot(makeSnapshot('home'));
    store.applyTopologySnapshot(makeSnapshot('work'));
    const before = store.getState();
    const list = store.beginNetworkRefresh();
    const topology = store.beginTopologyRefresh('home');
    store.removeNetwork('home');
    store.applyNetworkRefresh(list, [home, work]);
    store.applyTopologyRefresh(topology, makeSnapshot('home'));
    store.updateNetwork(home);
    assert.deepEqual(store.getState().networks, [work]);
    assert.equal(store.getState().topology.home, undefined);
    assert.equal(store.getState().topology.work, before.topology.work);
    assert.equal(before.networks.length, 2);
    assert.deepEqual(removeNetwork(createInitialState(), 'missing').networks, []);
  });

  test('logout and anonymous session refresh invalidate pending network reads', () => {
    for (const logout of [store => store.logout(TEST_META), store => store.init({ authenticated: false })]) {
      const store = new ConsoleStore();
      store.setNetworks([makeNetworkView('home', 'Home')]);
      const list = store.beginNetworkRefresh();
      const topology = store.beginTopologyRefresh('home');
      logout(store);
      store.applyNetworkRefresh(list, [makeNetworkView('home', 'Stale')]);
      store.applyTopologyRefresh(topology, makeSnapshot('home'));
      assert.deepEqual(store.getState().networks, []);
      assert.deepEqual(store.getState().topology, {});
    }
  });

  test('only the latest-issued network refresh can replace the list', () => {
    const store = new ConsoleStore();
    const first = store.beginNetworkRefresh();
    const second = store.beginNetworkRefresh();
    store.applyNetworkRefresh(second, [makeNetworkView('home', 'B')]);
    const current = store.getState();
    store.applyNetworkRefresh(first, [makeNetworkView('home', 'A')]);
    assert.equal(store.getState(), current);
    const empty = store.beginNetworkRefresh();
    store.applyNetworkRefresh(empty, []);
    assert.deepEqual(store.getState().networks, []);
  });

  test('a failed latest refresh does not let an older response write the cache', () => {
    const store = new ConsoleStore();
    store.setNetworks([makeNetworkView('home', 'Cached')]);
    const old = store.beginNetworkRefresh();
    store.beginNetworkRefresh();
    store.applyNetworkRefresh(old, [makeNetworkView('home', 'Stale')]);
    assert.equal(store.getState().networks[0].name, 'Cached');
  });

  test('PATCH cache updates invalidate already-issued list and topology refreshes', () => {
    const store = new ConsoleStore();
    store.setNetworks([makeNetworkView('home', 'Old')]);
    const list = store.beginNetworkRefresh();
    const topology = store.beginTopologyRefresh('home');
    store.updateNetwork(makeNetworkView('home', 'Confirmed'));
    const current = store.getState();
    store.applyNetworkRefresh(list, [makeNetworkView('home', 'Stale')]);
    store.applyTopologyRefresh(topology, makeSnapshot('home'));
    assert.equal(store.getState(), current);
    const fresh = store.beginNetworkRefresh();
    store.applyNetworkRefresh(fresh, [makeNetworkView('home', 'Confirmed')]);
    assert.equal(store.getState().networks[0].name, 'Confirmed');
  });

  test('topology refresh ordering is independent per network and SSE invalidates old REST data', () => {
    const store = new ConsoleStore();
    const first = store.beginTopologyRefresh('home');
    const work = store.beginTopologyRefresh('work');
    const second = store.beginTopologyRefresh('home');
    const latest = makeSnapshot('home', { network: { id: 'home', name: 'B', maxPeers: 12 } });
    store.applyTopologyRefresh(second, latest);
    store.applyTopologyRefresh(first, makeSnapshot('home'));
    store.applyTopologyRefresh(work, makeSnapshot('work'));
    assert.equal(store.getState().topology.home, latest);
    assert.equal(store.getState().topology.work.network.id, 'work');
    const pending = store.beginTopologyRefresh('home');
    const pushed = makeSnapshot('home', { network: { id: 'home', name: 'Pushed', maxPeers: 16 } });
    store.applyTopologySnapshot(pushed);
    store.applyTopologyRefresh(pending, latest);
    assert.equal(store.getState().topology.home, pushed);
  });

  test('a confirmed PATCH replaces only its cached network without waiting for refresh', async () => {
    const original = makeNetworkView('home', 'Old');
    const other = makeNetworkView('work', 'Work');
    const store = new ConsoleStore();
    store.setNetworks([original, other]);
    const state = store.getState();
    const confirmed = { ...original, name: 'New', maxPeers: 12, peerDirectMaxRttMs: 500 };
    const client = new ConsoleClient({ fetchImpl: async (_url, init) => {
      if (init.method === 'PATCH') return { status: 200, json: async () => ({ ok: true, data: confirmed }) };
      throw new Error('Refresh unavailable');
    } });
    store.updateNetwork(await client.patchNetwork('home', { name: 'New', maxPeers: 12, peerDirectMaxRttMs: 500 }));
    await assert.rejects(client.listNetworks(), /Refresh unavailable/);
    assert.deepEqual(store.getState().networks[0], confirmed);
    assert.equal(store.getState().networks[1], other);
    assert.equal(store.getState().ui, state.ui);
    assert.equal(store.getState().topology, state.topology);
    assert.equal(state.networks[0], original);
    assert.equal(original.name, 'Old');
  });

  test('a confirmed update does not add missing or removed networks', () => {
    const state = createInitialState();
    assert.equal(applyNetwork(state, makeNetworkView('missing', 'New')), state);
    const populated = applyNetworks(state, [makeNetworkView('home', 'Home')]);
    assert.equal(applyNetwork(populated, makeNetworkView('missing', 'New')), populated);
  });

  test('settings drafts validate all fields together, including quota and RTT boundaries', () => {
    assert.equal(validNetworkSettingsDraft(' Home ', '8', '0', 8), true);
    assert.equal(validNetworkSettingsDraft('Home', '6', '10000', 12), true);
    for (const values of [
      ['', '8', '300', 8], ['   ', '8', '300', 8], ['x'.repeat(33), '8', '300', 8],
      ['Home', '', '300', 8], ['Home', '9', '300', 8], ['Home', '1', '300', 8],
      ['Home', '2.5', '300', 8], ['Home', '65', '300', 100],
      ['Home', '8', '', 8], ['Home', '8', '-1', 8], ['Home', '8', '10001', 8],
      ['Home', '8', 'NaN', 8], ['Home', '8', '0.5', 8],
    ]) assert.equal(validNetworkSettingsDraft(...values), false, JSON.stringify(values));
  });

  test('validateNetworkSettingsDraft exposes field-level error reasons and clamps cap at 64', () => {
    assert.deepEqual(validateNetworkSettingsDraft(' Home ', '8', '0', 12), {
      valid: true,
      maxPeersCap: 12,
      name: null,
      maxPeers: null,
      peerDirectMaxRttMs: null,
    });
    assert.deepEqual(validateNetworkSettingsDraft('   ', '1', '', 100), {
      valid: false,
      maxPeersCap: 64,
      name: 'empty',
      maxPeers: 'belowMin',
      peerDirectMaxRttMs: 'empty',
    });
    assert.deepEqual(validateNetworkSettingsDraft('x'.repeat(33), '9', '10001', 8), {
      valid: false,
      maxPeersCap: 8,
      name: 'tooLong',
      maxPeers: 'aboveCap',
      peerDirectMaxRttMs: 'outOfRange',
    });
    assert.deepEqual(validateNetworkSettingsDraft('Home', '2.5', '12.5', 8), {
      valid: false,
      maxPeersCap: 8,
      name: null,
      maxPeers: 'invalid',
      peerDirectMaxRttMs: 'invalid',
    });
    assert.deepEqual(validateNetworkSettingsDraft('Home', '', '-1', 8), {
      valid: false,
      maxPeersCap: 8,
      name: null,
      maxPeers: 'invalid',
      peerDirectMaxRttMs: 'outOfRange',
    });
    assert.deepEqual(validateNetworkSettingsDraft('Home', '65', '10000', 100), {
      valid: false,
      maxPeersCap: 64,
      name: null,
      maxPeers: 'aboveCap',
      peerDirectMaxRttMs: null,
    });
  });

  for (const locale of ['zh', 'en']) {
    const t = (key, vars) => translate(locale, key, vars);
    test(`${locale}: missing versions distinguish offline from online legacy clients`, () => {
      assert.equal(missingPluginVersionLabel({ online: false }, t), t('devices.pluginVersionOffline'));
      assert.equal(missingPluginVersionLabel({ online: true }, t), t('devices.pluginVersionUnknown'));
      assert.notEqual(t('devices.pluginVersionOffline'), t('devices.pluginVersionUnknown'));
      assert.equal(missingPluginVersionLabel({}, t), t('devices.pluginVersionUnavailable'));
      const member = { online: false };
      assert.equal(missingPluginVersionLabel(member, t), t('devices.pluginVersionOffline'));
      member.online = true;
      assert.equal(missingPluginVersionLabel(member, t), t('devices.pluginVersionUnknown'));
    });
    test(`${locale}: manual approval hint does not assume a desktop layout`, () => {
      assert.doesNotMatch(t('network.inviteHintManual'), /右侧|右边|on the right/i);
      assert.match(t('network.inviteHintManual'), /批准|approve/i);
    });
  }
});

function makeNetworkView(id, name, overrides = {}) {
  return {
    id,
    name,
    admissionMode: 'both',
    maxPeers: 8,
    createdAt: '2026-01-01T00:00:00.000Z',
    joinKey: 'a'.repeat(64),
    joinUri: `zr-net://gw.local/${id}#${'a'.repeat(64)}`,
    inviteExpiresAt: '2026-12-31T00:00:00.000Z',
    inviteMaxUses: 10,
    inviteUses: 0,
    inviteExpired: false,
    gatewayUrl: 'http://gw.local',
    onlineDevices: 1,
    totalDevices: 3,
    pendingCount: 0,
    ...overrides,
  };
}

function makeSnapshot(networkId, overrides = {}) {
  return {
    network: { id: networkId, name: `net-${networkId}`, admissionMode: 'both', maxPeers: 8 },
    summary: { onlineDevices: 1, pendingCount: 1, totalLiveRelayKbps: 12.5 },
    pending: [{ nodeId: 'deadbeef', name: '新设备', lastIp: '192.168.1.5' }],
    members: [
      {
        nodeId: 'deadbeef',
        name: '新设备',
        status: 'pending',
        natType: 'unknown',
        lastIp: '192.168.1.5',
        online: false,
        liveRelayKbps: 0,
        cumulativeRelayBytes: 0,
      },
    ],
    links: [],
    ...overrides,
  };
}

const TEST_USER = { id: 'u-1', email: 'owner@local', role: 'user' };
const TEST_META = { allowSignup: true, maxNetworksPerUser: 3 };

// ---- GC-7b 夹具：镜像后端 GC-5/GC-6a/GC-6b 真实返回形状 ----

/** GET /auth/me 登录态与 login/signup 响应里的配额视图 */
function makeQuota(overrides = {}) {
  return {
    groupId: 'grp_default',
    assignedGroupId: 'grp_default',
    groupCode: 'default',
    groupName: '默认用户组',
    groupExpiresAt: null,
    isExpiredFallback: false,
    maxNetworks: 3,
    maxPeersPerNetwork: 8,
    relayRateKbps: 512,
    monthlyRelayQuotaBytes: 1073741824,
    usedNetworks: 1,
    usedMonthlyRelayBytes: 2048,
    ...overrides,
  };
}

/** 登录/注册响应的公开策略段 */
function makePublicPolicy(overrides = {}) {
  return {
    allowSignup: true,
    requireEmailVerification: false,
    smtpConfigured: true,
    maxNetworksPerUser: 3,
    defaultMaxPeers: 8,
    ...overrides,
  };
}

/** GET /api/v1/admin/runtime 的运行态 */
function makeRuntimeStatus(overrides = {}) {
  return {
    listenPort: 19393,
    udpPort: 19394,
    udpAltPort: 19395,
    storageDriver: 'sqlite',
    secretSource: 'env',
    publicUrlEffective: 'https://gw.example.com',
    publicUrlSource: 'settings',
    smtpConfigured: true,
    tlsEnabled: false,
    onlineDevices: 3,
    totalLiveRelayKbps: 12.5,
    cumulativeRelayBytes: 1048576,
    securityWarnings: [],
    update: {
      currentVersion: '0.2.0',
      baseVersion: '0.2.0',
      activeSource: 'base',
      supervisorManaged: false,
      autoUpdateEnabled: true,
      updateAvailable: false,
      latestVersion: null,
      latestPluginVersion: null,
      compatibility: 'compatible',
      offlinePeerRecommendedVersion: null,
      rollbackReason: null,
    },
    ...overrides,
  };
}

/** GET/PATCH /api/v1/admin/settings 的完整脱敏视图 */
function makeAdminSettings(overrides = {}) {
  return {
    allowSignup: true,
    requireEmailVerification: false,
    maxNetworksPerUser: 3,
    defaultMaxPeers: 8,
    relayRateKbps: 512,
    publicUrl: null,
    sessionTtlDays: 7,
    autoUpdateEnabled: true,
    forceRelay: false,
    pwaTunnelEnabled: false,
    pwaBaseDomain: null,
    pwaAllowUserSubdomain: true,
    advancedTuning: {
      gateway: {
        defaultPeerDirectMaxRttMs: 300,
        wsMaxTargetBufferedKib: 4096,
        wsPingIntervalMs: 10000,
        wsPongTimeoutMs: 15000,
        controlRateMaxKbps: 512,
        maxPreAuthPerIp: 16,
        maxPreAuthSockets: 256,
        preAuthTimeoutMs: 15000,
        maxSseStreamsPerUser: 5,
      },
      peer: {
        p2pWindowMax: 512,
        p2pWindowInitial: 64,
        p2pWindowMin: 32,
        lanWindowMax: 512,
        relayWindowMax: 1024,
        relayWindowInitial: 256,
        sackCoalesceFrames: 8,
        directStallSuspectMs: 3500,
        relayHoldBaseMs: 30000,
        relayHoldMaxMs: 300000,
        directPromoteStreak: 2,
        directPromoteRatio: 0.7,
        wsReorderGraceMs: 2000,
      },
    },
    defaultGroupId: 'grp_default',
    smtp: {
      configured: false,
      host: '',
      port: 0,
      security: 'starttls',
      username: '',
      hasPassword: false,
      fromAddress: '',
      fromName: '',
      rejectUnauthorized: true,
    },
    adminApiKey: { configured: false, prefix: null, createdAt: null },
    ...overrides,
  };
}

/** GET /api/v1/admin/groups 的行（UserGroupRecord + userCount） */
function makeGroup(id, overrides = {}) {
  return {
    id,
    code: id.replace(/^grp_/, ''),
    name: `组-${id}`,
    description: '',
    isDefault: false,
    maxNetworks: 3,
    maxPeersPerNetwork: 8,
    relayRateKbps: 512,
    monthlyRelayQuotaBytes: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    userCount: 1,
    ...overrides,
  };
}

/** GET /api/v1/admin/users 的 19 键行 */
function makeAdminUserRow(id, overrides = {}) {
  return {
    id,
    email: `${id}@local`,
    role: 'user',
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    emailVerifiedAt: null,
    groupId: 'grp_default',
    groupCode: 'default',
    groupName: '默认用户组',
    effectiveGroupId: 'grp_default',
    effectiveGroupName: '默认用户组',
    groupExpiresAt: null,
    isExpiredFallback: false,
    maxNetworks: 3,
    networkCount: 1,
    onlineDevices: 0,
    relayKbps: 0,
    monthlyRelayBytes: 0,
    monthlyRelayQuotaBytes: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------- i18n 词典

describe('i18n 双语词典', () => {
  const zhKeys = Object.keys(LOCALES.zh).sort();
  const enKeys = Object.keys(LOCALES.en).sort();

  test('zh 与 en 键 100% 对称，值均为非空字符串', () => {
    assert.deepEqual(enKeys, zhKeys);
    assert.ok(zhKeys.length > 0);
    for (const key of zhKeys) {
      assert.equal(typeof LOCALES.zh[key], 'string', `zh['${key}'] 必须是字符串`);
      assert.equal(typeof LOCALES.en[key], 'string', `en['${key}'] 必须是字符串`);
      assert.ok(LOCALES.zh[key].length > 0, `zh['${key}'] 不能是空串`);
      assert.ok(LOCALES.en[key].length > 0, `en['${key}'] 不能是空串`);
    }
  });

  test('任务钉死的概览词条 zh 文案逐字一致', () => {
    const required = {
      'app.title': 'Zen Remote 网关',
      'nav.networks': '网络',
      'network.devices': '设备',
      'network.inviteLink': '邀请链接',
      'network.rotateInviteLink': '重置邀请链接',
      'network.joinRequests': '加入申请',
      'network.deviceLimit': '设备上限',
      'network.createNew': '新建网络…',
      'identity.verified': '身份已验证',
      'identity.mismatch': '身份异常 / 身份变了',
      'path.lan': '局域网直连',
      'path.direct': '直连',
      'path.relay': '经网关中转',
      'admin.allowSignup': '开放注册',
      'admin.perDeviceRelayLimit': '单台设备中转限速',
      'view.admin': '网关管理',
    };
    for (const [key, expected] of Object.entries(required)) {
      assert.ok(key in LOCALES.zh, `缺少词条 ${key}`);
      assert.equal(LOCALES.zh[key], expected, `zh['${key}'] 应为「${expected}」`);
    }
  });

  test('zh 词典全部值不含禁用技术缩写（说人话规范）', () => {
    const forbidden = [/lan/i, /p2p/i, /relay/i, /nat/i, /tofu/i, /e2ee/i, /ed25519/i, /joinkey/i];
    const offenders = [];
    for (const [key, value] of Object.entries(LOCALES.zh)) {
      for (const re of forbidden) {
        if (re.test(value)) offenders.push(`${key}: ${value} (matched ${re})`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('pickLocale：zh* 归 zh、en* 归 en、其余回落 zh', () => {
    assert.equal(pickLocale('zh-CN'), 'zh');
    assert.equal(pickLocale('zh'), 'zh');
    assert.equal(pickLocale('en-US'), 'en');
    assert.equal(pickLocale('en'), 'en');
    assert.equal(pickLocale('ja-JP'), 'zh');
    assert.equal(pickLocale(''), 'zh');
  });

  test('resolveLocale：持久化选择优先，未设置时按浏览器语言识别', () => {
    assert.equal(resolveLocale('en', 'zh-CN'), 'en');
    assert.equal(resolveLocale('zh', 'en-US'), 'zh');
    assert.equal(resolveLocale(null, 'en-US'), 'en');
    assert.equal(resolveLocale(null, 'zh-CN'), 'zh');
    assert.equal(resolveLocale('xx', 'zh-CN'), 'zh'); // 垃圾值当作未设置
  });

  test('translate 支持 {n} 插值，未知键直接抛错', () => {
    assert.equal(translate('zh', 'auth.signupQuotaHint', { n: 3 }), '注册后最多可以创建 3 个网络');
    assert.equal(translate('en', 'auth.signupQuotaHint', { n: 5 }), 'After signing up you can create up to 5 networks');
    assert.equal(translate('zh', 'app.title'), 'Zen Remote 网关');
    assert.throws(() => translate('zh', 'no.such.key'));
  });

  test('localStorage 键是稳定非空字符串', () => {
    assert.equal(typeof LOCALE_STORAGE_KEY, 'string');
    assert.ok(LOCALE_STORAGE_KEY.length > 0);
  });
});

// ---------------------------------------------------------------- SSE 快照合并

describe('console-store：SSE 快照合并只动 topology 切片', () => {
  test('初始状态干净', () => {
    const state = createInitialState();
    assert.equal(state.boot, 'loading');
    assert.equal(state.session, null);
    assert.deepEqual(state.networks, []);
    assert.deepEqual(state.topology, {});
    assert.equal(state.ui.networkSwitcherOpen, false);
    assert.equal(state.ui.accountMenuOpen, false);
    assert.equal(state.ui.loginMode, 'login');
    assert.equal(state.ui.loginEmail, '');
    assert.equal(state.ui.loginPassword, '');
    assert.equal(state.ui.confirmTarget, null);
    assert.equal(state.ui.dialog, null);
    assert.equal(state.ui.draftNetworkName, '');
  });

  test('topology-updated 合并不重置 networks / ui / session / meta 引用', () => {
    const s1 = applyNetworks(createInitialState(), [
      makeNetworkView('a'.repeat(16), '家里'),
      makeNetworkView('b'.repeat(16), '办公室'),
    ]);
    const s2 = patchUiState(s1, {
      networkSwitcherOpen: true,
      confirmTarget: `rotate-key:${'a'.repeat(16)}`,
      dialog: 'new-network',
      draftNetworkName: '出门用',
      loginEmail: 'owner@local',
      loginPassword: 'pw123456',
    });
    const snapA = makeSnapshot('a'.repeat(16));

    const s3 = applyTopologySnapshot(s2, snapA);
    assert.equal(s3.topology['a'.repeat(16)], snapA, 'topology 切片应存入本次快照');
    assert.equal(s3.networks, s2.networks, 'networks 引用必须原样保留');
    assert.equal(s3.ui, s2.ui, 'ui（菜单/弹窗/二次确认/草稿）引用必须原样保留');
    assert.equal(s3.session, s2.session);
    assert.equal(s3.meta, s2.meta);
    assert.equal(s3.topology['b'.repeat(16)], undefined);
    // 源状态不被原地修改
    assert.equal(s2.topology['a'.repeat(16)], undefined);
  });

  test('另一网络的快照到达时，已打开的 ui 与已有 topology 原样保留', () => {
    const netA = 'a'.repeat(16);
    const netB = 'b'.repeat(16);
    let state = applyNetworks(createInitialState(), [makeNetworkView(netA, '家里'), makeNetworkView(netB, '办公室')]);
    const snapA = makeSnapshot(netA);
    state = applyTopologySnapshot(state, snapA);
    state = patchUiState(state, { accountMenuOpen: true, dialog: 'new-network' });
    const before = state;

    const snapB = makeSnapshot(netB);
    const next = applyTopologySnapshot(state, snapB);
    assert.equal(next.topology[netA], snapA, '别的网络的 topology 切片原样保留');
    assert.equal(next.topology[netB], snapB);
    assert.equal(next.ui, before.ui);
    assert.notEqual(next.topology, before.topology);
  });

  test('同一网络连续推送：只替换该网络切片，其余一切不动', () => {
    const netA = 'a'.repeat(16);
    let state = applyNetworks(createInitialState(), [makeNetworkView(netA, '家里')]);
    state = patchUiState(state, { networkSwitcherOpen: true, confirmTarget: `remove:deadbeef` });
    const snapV1 = makeSnapshot(netA);
    const snapV2 = makeSnapshot(netA, { summary: { onlineDevices: 2, pendingCount: 0, totalLiveRelayKbps: 0 } });

    state = applyTopologySnapshot(state, snapV1);
    const before = state;
    state = applyTopologySnapshot(state, snapV2);
    assert.equal(state.topology[netA], snapV2);
    assert.equal(state.ui, before.ui, '连续推送下 ui 引用纹丝不动');
    assert.equal(state.networks, before.networks);
  });

  test('patchUiState 浅合并、不改源状态', () => {
    const s1 = createInitialState();
    const s2 = patchUiState(s1, { networkSwitcherOpen: true });
    assert.notEqual(s1.ui, s2.ui);
    assert.equal(s2.ui.networkSwitcherOpen, true);
    assert.equal(s2.ui.loginMode, 'login', '未提到的字段原样带过来');
    assert.equal(s1.ui.networkSwitcherOpen, false);
  });

  test('登录写入 session；退出清空数据切片但保留 ui（表单草稿不丢）', () => {
    const netA = 'a'.repeat(16);
    let state = applySession(createInitialState(), TEST_USER, TEST_META);
    assert.equal(state.session.user.email, TEST_USER.email);
    assert.deepEqual(state.meta, TEST_META);

    state = patchUiState(state, { loginEmail: 'owner@local', loginPassword: 'pw123456' });
    state = applyNetworks(state, [makeNetworkView(netA, '家里')]);
    state = applyTopologySnapshot(state, makeSnapshot(netA));
    const withData = state;

    const out = setLoggedOut(withData, TEST_META);
    assert.equal(out.session, null);
    assert.deepEqual(out.networks, []);
    assert.deepEqual(out.topology, {});
    assert.equal(out.ui, withData.ui, '退出登录不清表单草稿');
    assert.deepEqual(out.meta, TEST_META);
  });
});

describe('ConsoleStore（可订阅包装）', () => {
  const signedIn = { authenticated: true, user: TEST_USER, ...TEST_META };

  test('logout discards late auth/me, network list and topology responses together', () => {
    const store = new ConsoleStore();
    store.init(signedIn);
    const network = makeNetworkView('home', 'Home');
    const snapshot = makeSnapshot('home');
    store.setNetworks([network]);
    store.applyTopologySnapshot(snapshot);
    const session = store.beginSessionRefresh();
    const list = store.beginNetworkRefresh();
    const topology = store.beginTopologyRefresh('home');
    store.logout(TEST_META);
    const loggedOut = store.getState();
    assert.equal(store.applySessionRefresh(session, signedIn), false);
    store.applyNetworkRefresh(list, [network]);
    store.applyTopologyRefresh(topology, snapshot);
    assert.equal(store.getState(), loggedOut);
    assert.equal(loggedOut.session, null);
    assert.equal(loggedOut.quota, null);
    assert.deepEqual(loggedOut.networks, []);
    assert.deepEqual(loggedOut.topology, {});
  });

  test('session replacement invalidates session, network list and topology reads', () => {
    const user = { ...TEST_USER, id: 'replacement', email: 'replacement@local' };
    for (const replace of [
      store => store.setSession(user, TEST_META),
      store => store.applySessionPayload({ user, ...TEST_META }),
      store => store.init({ ...signedIn, user }),
    ]) {
      const store = new ConsoleStore();
      store.init(signedIn);
      const session = store.beginSessionRefresh();
      const list = store.beginNetworkRefresh();
      const topology = store.beginTopologyRefresh('home');
      replace(store);
      const current = store.getState();
      assert.equal(store.applySessionRefresh(session, signedIn), false);
      store.applyNetworkRefresh(list, [makeNetworkView('home', 'Old account')]);
      store.applyTopologyRefresh(topology, makeSnapshot('home'));
      assert.equal(store.getState(), current);
      assert.equal(current.session.user.id, user.id);
      assert.deepEqual(current.networks, []);
      assert.deepEqual(current.topology, {});
    }
  });

  test('only the latest auth/me request can apply session, policy and quota', () => {
    const store = new ConsoleStore();
    const initial = store.beginSessionRefresh();
    const newer = store.beginSessionRefresh();
    const before = store.getState();
    assert.equal(store.applySessionRefresh(initial, signedIn), false);
    assert.equal(store.getState(), before);
    const latest = { ...signedIn, user: { ...TEST_USER, email: 'updated@local' }, quota: makeQuota({ usedNetworks: 2 }), defaultMaxPeers: 16 };
    assert.equal(store.applySessionRefresh(newer, latest), true);
    const applied = store.getState();
    assert.equal(applied.session.user.email, 'updated@local');
    assert.equal(applied.quota.usedNetworks, 2);
    assert.equal(applied.publicPolicy.defaultMaxPeers, 16);
    assert.equal(store.applySessionRefresh(initial, { authenticated: false }), false);
    assert.equal(store.getState(), applied);
  });

  test('logout discards late signed-in responses without emitting or restoring data', () => {
    const store = new ConsoleStore();
    store.init(signedIn);
    store.setNetworks([makeNetworkView('home', 'Home')]);
    const pending = store.beginSessionRefresh();
    store.logout(TEST_META);
    const loggedOut = store.getState();
    let emissions = 0;
    const unsubscribe = store.subscribe(() => { emissions++; });
    assert.equal(store.applySessionRefresh(pending, signedIn), false);
    unsubscribe();
    assert.equal(store.getState(), loggedOut);
    assert.equal(loggedOut.session, null);
    assert.equal(loggedOut.quota, null);
    assert.deepEqual(loggedOut.networks, []);
    assert.equal(emissions, 0);
    const next = store.beginSessionRefresh();
    assert.equal(store.applySessionRefresh(next, { authenticated: false, allowSignup: true }), true);
    assert.equal(store.getState().session, null);
    assert.equal(store.getState().publicPolicy.allowSignup, true);
  });

  test('login and account replacement invalidate both signed-in and anonymous stale responses', () => {
    const replacement = { ...TEST_USER, id: 'u-2', email: 'other@local' };
    for (const replace of [
      store => store.setSession(replacement, TEST_META),
      store => store.applySessionPayload({ user: replacement, ...TEST_META }),
      store => store.init({ ...signedIn, user: replacement }),
    ]) {
      for (const stale of [signedIn, { authenticated: false }]) {
        const store = new ConsoleStore();
        const pending = store.beginSessionRefresh();
        replace(store);
        const current = store.getState();
        assert.equal(store.applySessionRefresh(pending, stale), false);
        assert.equal(store.getState(), current);
        assert.equal(current.session.user.id, replacement.id);
      }
    }
  });

  test('auth action start invalidates pending refreshes before the action completes', () => {
    const store = new ConsoleStore();
    store.init(signedIn);
    const pending = store.beginSessionRefresh();
    const before = store.getState();
    store.invalidateSessionRefreshes();
    assert.equal(store.isSessionRefreshCurrent(pending), false);
    assert.equal(store.applySessionRefresh(pending, { authenticated: false }), false);
    assert.equal(store.getState(), before);
  });

  test('a failed newer request does not permit an older response or boot fallback', () => {
    const store = new ConsoleStore();
    store.init(signedIn);
    const initial = store.beginSessionRefresh();
    const latest = store.beginSessionRefresh();
    const before = store.getState();
    assert.equal(store.isSessionRefreshCurrent(latest), true);
    assert.equal(store.isSessionRefreshCurrent(initial), false);
    assert.equal(store.applySessionRefresh(initial, { authenticated: false }), false);
    assert.equal(store.getState(), before);
    assert.equal(store.applySessionRefresh(latest, { authenticated: false }), true);
    assert.equal(store.getState().session, null);
  });

  test('init 按 /auth/me 结果就绪；每次变更只发一次通知', () => {
    const store = new ConsoleStore();
    assert.equal(store.getState().boot, 'loading');

    let emissions = 0;
    const unsubscribe = store.subscribe(() => {
      emissions += 1;
    });

    store.init({ authenticated: false, allowSignup: true, maxNetworksPerUser: 5 });
    assert.equal(emissions, 1);
    assert.equal(store.getState().boot, 'ready');
    assert.equal(store.getState().session, null);
    assert.deepEqual(store.getState().meta, { allowSignup: true, maxNetworksPerUser: 5 });

    store.init({ authenticated: true, user: TEST_USER, allowSignup: false, maxNetworksPerUser: 3 });
    assert.equal(emissions, 2);
    assert.equal(store.getState().session?.user.id, TEST_USER.id);

    unsubscribe();
    store.patchUi({ networkSwitcherOpen: true });
    assert.equal(emissions, 2, '退订后不再收到通知');
    assert.equal(store.getState().ui.networkSwitcherOpen, true, '状态仍正常更新');
  });

  test('applyTopologySnapshot 经由 store 合并后 ui 引用保持不变', () => {
    const store = new ConsoleStore();
    store.init({ authenticated: true, user: TEST_USER, allowSignup: false, maxNetworksPerUser: 3 });
    store.patchUi({ accountMenuOpen: true, loginEmail: 'a@b.c' });
    const before = store.getState();

    const snap = makeSnapshot('c'.repeat(16));
    store.applyTopologySnapshot(snap);
    const after = store.getState();
    assert.equal(after.ui, before.ui);
    assert.equal(after.networks, before.networks);
    assert.equal(after.topology['c'.repeat(16)], snap);
  });
});

// ---------------------------------------------------------------- ConsoleClient

function fakeFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init: init ?? {} });
    return handler(url, init ?? {});
  };
  return { calls, impl };
}

function jsonEnvelope(status, payload) {
  return { status, json: async () => payload };
}

describe('ConsoleClient：REST 信封', () => {
  test('login：POST 正确路径与 JSON 体，解开 {ok:true,data} 信封', async () => {
    const data = { user: TEST_USER, allowSignup: true, maxNetworksPerUser: 3 };
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data }));
    const client = new ConsoleClient({ fetchImpl: impl });

    const result = await client.login('Owner@Local ', 'pw123456');
    assert.deepEqual(result, data);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/auth/login');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'owner@local', password: 'pw123456' });
  });

  test('fetchMe 与 listNetworks 同样走信封解包', async () => {
    const { impl } = fakeFetch((url) =>
      jsonEnvelope(
        200,
        url === '/api/v1/auth/me'
          ? { ok: true, data: { authenticated: false, allowSignup: true, maxNetworksPerUser: 3 } }
          : { ok: true, data: [makeNetworkView('a'.repeat(16), '家里')] },
      ),
    );
    const client = new ConsoleClient({ fetchImpl: impl });

    const me = await client.fetchMe();
    assert.deepEqual(me, { authenticated: false, allowSignup: true, maxNetworksPerUser: 3 });
    const networks = await client.listNetworks();
    assert.equal(networks.length, 1);
    assert.equal(networks[0].name, '家里');
  });

  test('失败信封映射为 ConsoleApiError（code 与 status 保留）', async () => {
    const { impl } = fakeFetch(() =>
      jsonEnvelope(401, { ok: false, error: { code: 'INVALID_CREDENTIALS', message: 'invalid email or password' } }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });
    await assert.rejects(
      () => client.login('a@b.c', 'wrong-pass'),
      (err) => {
        assert.ok(err instanceof ConsoleApiError);
        assert.equal(err.status, 401);
        assert.equal(err.code, 'INVALID_CREDENTIALS');
        assert.equal(err.message, 'invalid email or password');
        return true;
      },
    );
  });
});

describe('ConsoleClient：SSE 订阅', () => {
  function fakeEventSource() {
    const listeners = new Map();
    let url = '';
    let closed = false;
    return {
      get url() {
        return url;
      },
      get closed() {
        return closed;
      },
      dispatch(type, event) {
        const l = listeners.get(type);
        if (l !== undefined) l(event);
      },
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      close() {
        closed = true;
      },
      factory(input) {
        url = input;
        return this;
      },
    };
  }

  test('订阅 topology-updated 与 snapshot，解析 data JSON 并回调', () => {
    const es = fakeEventSource();
    const client = new ConsoleClient({ eventSourceFactory: (url) => es.factory(url) });
    const got = [];
    const unsubscribe = client.subscribeTopology('net-9', (snapshot) => got.push(snapshot));

    assert.equal(es.url, '/api/v1/networks/net-9/events');

    const snap = makeSnapshot('net-9');
    es.dispatch('topology-updated', { data: JSON.stringify(snap) });
    assert.equal(got.length, 1);
    assert.deepEqual(got[0], snap); // JSON 传输边界只保证深相等，引用相等是进程内合并的事

    const snap2 = makeSnapshot('net-9', { summary: { onlineDevices: 0, pendingCount: 0, totalLiveRelayKbps: 0 } });
    es.dispatch('snapshot', { data: JSON.stringify(snap2) });
    assert.equal(got.length, 2);
    assert.deepEqual(got[1], snap2);

    unsubscribe();
    assert.equal(es.closed, true);
  });

  test('坏帧（非 JSON / 缺 data）静默忽略，不中断订阅', () => {
    const es = fakeEventSource();
    const client = new ConsoleClient({ eventSourceFactory: (url) => es.factory(url) });
    const got = [];
    const unsubscribe = client.subscribeTopology('net-9', (snapshot) => got.push(snapshot));

    es.dispatch('topology-updated', { data: 'not-json' });
    es.dispatch('topology-updated', {});
    assert.equal(got.length, 0);

    const snap = makeSnapshot('net-9');
    es.dispatch('topology-updated', { data: JSON.stringify(snap) });
    assert.equal(got.length, 1);
    unsubscribe();
  });
});

// ---------------------------------------------------------------- WebIDL this 接收器

// 真实浏览器的 window.fetch 带 WebIDL 品牌检查（brand check）：receiver 不是
// Window/globalThis 就抛 TypeError: Illegal invocation。Node 的 undici fetch
// 不校验 this，所以这两个回归用例专门模拟浏览器行为，钉住调用形态：
// defaultFetch() 必须 .bind(globalThis)，request()/subscribeTopology() 必须
// 以局部变量调用注入件，绝不把 ConsoleClient 实例当 receiver 传出去。
describe('ConsoleClient：WebIDL this 接收器（浏览器 Illegal invocation 回归）', () => {
  test('默认 globalThis.fetch：品牌检查替身要求 receiver 恰为 globalThis（bind 已生效）', async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    assert.ok(original, '运行环境必须有全局 fetch');
    const brandCheckedFetch = function (url, init) {
      // 严格模拟 Chromium：defaultFetch() 绑定 globalThis 后，绑定函数的
      // receiver 恒为 globalThis；若仍是方法属性调用（this = client 实例）
      // 或依赖隐式 undefined，都按浏览器语义抛 Illegal invocation。
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      return Promise.resolve(
        jsonEnvelope(200, { ok: true, data: { authenticated: false, allowSignup: true, maxNetworksPerUser: 3 } }),
      );
    };
    Object.defineProperty(globalThis, 'fetch', {
      value: brandCheckedFetch,
      writable: true,
      enumerable: original.enumerable,
      configurable: true,
    });
    try {
      // 不传 fetchImpl：走 defaultFetch() 全局路径（构造时读取 globalThis.fetch）
      const me = await new ConsoleClient().fetchMe();
      assert.deepEqual(me, { authenticated: false, allowSignup: true, maxNetworksPerUser: 3 });
    } finally {
      Object.defineProperty(globalThis, 'fetch', original);
    }
  });

  test('显式注入 fetchImpl / eventSourceFactory：不得以 ConsoleClient 实例为 this 调用', async () => {
    const seenFetchReceivers = [];
    const seenFactoryReceivers = [];
    const esStub = {
      addEventListener() {},
      close() {},
    };
    const customFetch = async function (url) {
      seenFetchReceivers.push(this);
      return jsonEnvelope(200, { ok: true, data: { authenticated: false, allowSignup: true, maxNetworksPerUser: 3 } });
    };
    const customEsFactory = function (url) {
      seenFactoryReceivers.push(this);
      return esStub;
    };
    const client = new ConsoleClient({ fetchImpl: customFetch, eventSourceFactory: customEsFactory });

    await client.fetchMe();
    const unsubscribe = client.subscribeTopology('net-9', () => {});
    unsubscribe();

    assert.equal(seenFetchReceivers.length, 1);
    assert.ok(
      !(seenFetchReceivers[0] instanceof ConsoleClient),
      'request() 不得把 ConsoleClient 实例当 this 传给注入的 fetch',
    );
    assert.equal(seenFactoryReceivers.length, 1);
    assert.ok(
      !(seenFactoryReceivers[0] instanceof ConsoleClient),
      'subscribeTopology() 不得把 ConsoleClient 实例当 this 传给注入的工厂',
    );
  });
});

// ---------------------------------------------------------------- PG-6c：纯逻辑与数据语义

const tZh = (key, vars) => translate('zh', key, vars);
const tEn = (key, vars) => translate('en', key, vars);

function makeMember(nodeId, status, overrides = {}) {
  return {
    nodeId,
    name: `dev-${nodeId}`,
    note: null,
    status,
    natType: 'cone',
    lastIp: null,
    online: true,
    liveRelayKbps: 0,
    cumulativeRelayBytes: 0,
    lastSeenAt: null,
    pluginVersion: null,
    ...overrides,
  };
}

describe('format：邀请链接掩码 maskInviteUri', () => {
  test('保留 # 之前的 zr-net:// 前缀，只把入网口令换成圆点', () => {
    assert.equal(
      maskInviteUri('zr-net://gw.local:19393/0123456789abcdef#secret'),
      'zr-net://gw.local:19393/0123456789abcdef#••••••••',
    );
  });

  test('不含 # 时原样返回', () => {
    assert.equal(maskInviteUri('zr-net://gw.local/0123456789abcdef'), 'zr-net://gw.local/0123456789abcdef');
  });

  test('第一个 # 之后的内容整体掩掉（口令里出现 # 也不泄露）', () => {
    assert.equal(maskInviteUri('zr-net://gw.local/0123456789abcdef#a#b'), 'zr-net://gw.local/0123456789abcdef#••••••••');
  });
});

describe('format：占席位成员过滤 filterJoinedMembers', () => {
  test('只保留 authorized / paused / mismatch，pending 与 revoked 不进设备表', () => {
    const members = [
      makeMember('a', 'authorized'),
      makeMember('b', 'pending'),
      makeMember('c', 'paused'),
      makeMember('d', 'mismatch'),
      makeMember('e', 'revoked'),
    ];
    assert.deepEqual(
      filterJoinedMembers(members).map((m) => m.nodeId),
      ['a', 'c', 'd'],
      'pending（只在加入申请格）与 revoked（已移除）必须被滤掉',
    );
  });

  test('空列表与全过滤后为空数组，顺序保持原样', () => {
    assert.deepEqual(filterJoinedMembers([]), []);
    const members = [makeMember('x', 'revoked'), makeMember('y', 'pending')];
    assert.deepEqual(filterJoinedMembers(members), []);
    const kept = [makeMember('m', 'mismatch'), makeMember('n', 'authorized')];
    assert.deepEqual(
      filterJoinedMembers(kept).map((m) => m.nodeId),
      ['m', 'n'],
    );
  });
});

describe('format：成员状态圆点 memberStatusView', () => {
  test('paused 用中性圆点（Warn 只留给中转连接点与加入申请），词不变', () => {
    assert.deepEqual(memberStatusView('paused', false, tZh), { dot: 'muted', word: '已暂停' });
    assert.deepEqual(memberStatusView('paused', true, tZh), { dot: 'muted', word: '已暂停' });
    assert.deepEqual(memberStatusView('paused', true, tEn), { dot: 'muted', word: 'Paused' });
  });

  test('其余四档圆点档位保持钉住', () => {
    assert.deepEqual(memberStatusView('authorized', true, tZh), { dot: 'ok', word: '在线' });
    assert.deepEqual(memberStatusView('authorized', false, tZh), { dot: 'muted', word: '离线' });
    assert.deepEqual(memberStatusView('pending', false, tZh), { dot: 'warn', word: '待审批' });
    assert.deepEqual(memberStatusView('mismatch', false, tZh), { dot: 'danger', word: '身份变了' });
    assert.deepEqual(memberStatusView('revoked', false, tZh), { dot: 'muted', word: '已移除' });
  });
});

describe('format：设备间连接行 derivePeerConnRow', () => {
  const linksOf = (...links) => links;

  test('身份异常（self 或任一方 mismatch）→ danger 阻断文案，不再漏判成「设备当前离线」', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const expectedZh = { dot: 'danger', kindWord: '已阻断', reason: '身份异常，连接已阻断', latency: '—' };
    assert.deepEqual(derivePeerConnRow(tZh, { ...self, status: 'mismatch' }, other, []), expectedZh);
    assert.deepEqual(derivePeerConnRow(tZh, self, { ...other, status: 'mismatch' }, []), expectedZh);
    // mismatch 优先于对方暂停与链路存在
    const lanLink = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: 12, liveRelayKbps: 0 };
    assert.deepEqual(derivePeerConnRow(tZh, self, { ...other, status: 'mismatch' }, linksOf(lanLink)), expectedZh);
  });

  test('英文阻断文案对齐 ui-ux-spec §3.5', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'mismatch');
    assert.deepEqual(derivePeerConnRow(tEn, self, other, []), {
      dot: 'danger',
      kindWord: 'Blocked',
      reason: 'Identity changed, connection blocked',
      latency: '—',
    });
  });

  test('对方暂停 → muted 未连接 + 「对方已暂停」；自己暂停 → muted 未连接 + 本机暂停原因', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    assert.deepEqual(derivePeerConnRow(tZh, self, { ...other, status: 'paused' }, []), {
      dot: 'muted',
      kindWord: '未连接',
      reason: '对方已暂停',
      latency: '—',
    });
    assert.deepEqual(derivePeerConnRow(tZh, { ...self, status: 'paused' }, other, []), {
      dot: 'muted',
      kindWord: '未连接',
      reason: '设备已被暂停，连接已断开',
      latency: '—',
    });
    assert.equal(translate('en', 'device.reasonPeerPaused'), 'The other device is paused');
  });

  test('任一方离线 → muted + 分清本端/对端/双方离线，优先于已存在的链路', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const otherOffline = makeMember('other', 'authorized', { online: false });
    const selfOffline = { ...self, online: false };
    assert.deepEqual(derivePeerConnRow(tZh, self, otherOffline, []), {
      dot: 'muted',
      kindWord: '未连接',
      reason: '对方设备当前离线',
      latency: '—',
    });
    const lanLink = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: 12, liveRelayKbps: 0 };
    assert.equal(derivePeerConnRow(tZh, self, otherOffline, linksOf(lanLink)).reason, '对方设备当前离线');
    assert.equal(derivePeerConnRow(tZh, selfOffline, other, []).reason, '当前查看的设备离线，无法建立连接');
    assert.equal(derivePeerConnRow(tZh, selfOffline, otherOffline, []).reason, '双方设备当前均离线');
  });

  test('双向局域网直连 → ok / 局域网直连 / 双向延迟区间；单侧直连过渡态 → 经网关中转 / —', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const forward = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: 12, liveRelayKbps: 0 };
    const backward = { srcNodeId: 'other', peerNodeId: 'self', path: 'lan', rttMs: 18, liveRelayKbps: 0 };
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(forward, backward)), {
      dot: 'ok',
      kindWord: '局域网直连',
      reason: '在同一个局域网内',
      latency: '12–18 ms',
    });
    // 仅单侧上报 lan（对侧未报或报 relay）→ 过渡态统一归中转且延迟强制 —
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(forward)), {
      dot: 'warn',
      kindWord: '经网关中转',
      reason: '当前按网关中转显示 · 0 KB/s',
      latency: '—',
    });
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(backward)), {
      dot: 'warn',
      kindWord: '经网关中转',
      reason: '当前按网关中转显示 · 0 KB/s',
      latency: '—',
    });
  });

  test('双向直连 → ok / 直连 / 已打通直连，不经过网关（含一侧 lan + 一侧 p2p）', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    for (const path of ['p2p', 'direct']) {
      const fwd = { srcNodeId: 'self', peerNodeId: 'other', path, rttMs: 5, liveRelayKbps: 0 };
      const bwd = { srcNodeId: 'other', peerNodeId: 'self', path, rttMs: 9, liveRelayKbps: 0 };
      assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(fwd, bwd)), {
        dot: 'ok',
        kindWord: '直连',
        reason: '已打通直连，不经过网关',
        latency: '5–9 ms',
      });
    }
    const lanFwd = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: 4, liveRelayKbps: 0 };
    const p2pBwd = { srcNodeId: 'other', peerNodeId: 'self', path: 'p2p', rttMs: 11, liveRelayKbps: 0 };
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(lanFwd, p2pBwd)), {
      dot: 'ok',
      kindWord: '直连',
      reason: '已打通直连，不经过网关',
      latency: '4–11 ms',
    });
  });

  test('中转按对称型网络区分原因：本机对称 / 对方对称 / 普通中转', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    // PC16a 契约：中继没有测速协议，relay 链路的 rttMs 恒为 null（未知）
    const link = { srcNodeId: 'self', peerNodeId: 'other', path: 'relay', rttMs: null, liveRelayKbps: 8 };

    assert.deepEqual(derivePeerConnRow(tZh, { ...self, natType: 'symmetric' }, other, linksOf(link)), {
      dot: 'warn',
      kindWord: '经网关中转',
      reason: '这台设备的网络不支持直连，已自动中转 · 8 KB/s',
      latency: '—',
    });
    assert.deepEqual(derivePeerConnRow(tZh, self, { ...other, natType: 'symmetric' }, linksOf(link)), {
      dot: 'warn',
      kindWord: '经网关中转',
      reason: '对方网络不支持直连，已自动中转 · 8 KB/s',
      latency: '—',
    });
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(link)), {
      dot: 'warn',
      kindWord: '经网关中转',
      reason: '当前按网关中转显示 · 8 KB/s',
      latency: '—',
    });
    // 双方都对称时优先说本机的原因
    assert.equal(
      derivePeerConnRow(tZh, { ...self, natType: 'symmetric' }, { ...other, natType: 'symmetric' }, linksOf(link)).reason,
      '这台设备的网络不支持直连，已自动中转 · 8 KB/s',
    );
  });

  test('双方在线且已授权但无链路 → muted「还没有建立连接」', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    assert.deepEqual(derivePeerConnRow(tZh, self, other, []), {
      dot: 'muted',
      kindWord: '未连接',
      reason: '还没有建立连接',
      latency: '—',
    });
  });
});

// ---------------------------------------------------------------- PC-16b：blocked 与未知延迟的展示派生

describe('PC-16b：classifyLinkPath 白名单分类', () => {
  test('blocked 独立成类，不再默认归 relay', () => {
    assert.equal(classifyLinkPath('blocked'), 'blocked');
    assert.notEqual(classifyLinkPath('blocked'), 'relay');
  });

  test('正常 lan / p2p / direct / relay 分类保持不变', () => {
    assert.equal(classifyLinkPath('lan'), 'lan');
    assert.equal(classifyLinkPath('p2p'), 'direct');
    assert.equal(classifyLinkPath('direct'), 'direct');
    assert.equal(classifyLinkPath('relay'), 'relay');
  });

  test('白名单外的未知路径归 unknown，不伪装 relay', () => {
    assert.equal(classifyLinkPath('future-path'), 'unknown');
    assert.equal(classifyLinkPath(''), 'unknown');
    assert.notEqual(classifyLinkPath('future-path'), 'relay');
  });
});

describe('PC-16b：formatLatencyRange 未知与实测 0', () => {
  test('null（未知）显示 —，绝不强转成 0 ms', () => {
    assert.equal(formatLatencyRange([null]), '—');
    assert.equal(formatLatencyRange([null, null]), '—');
  });

  test('实测 0 保持真实 0 ms，混合 null 与 0 也不吞掉实测值', () => {
    assert.equal(formatLatencyRange([0]), '0 ms');
    assert.equal(formatLatencyRange([null, 0]), '0 ms');
  });

  test('已知值区间与空列表行为保持', () => {
    assert.equal(formatLatencyRange([]), '—');
    assert.equal(formatLatencyRange([12]), '12 ms');
    assert.equal(formatLatencyRange([12, 30]), '12–30 ms');
    assert.equal(formatLatencyRange([null, 20]), '20 ms', '混合未知与实测时只对实测值取区间');
  });
});

describe('PC-17：速率单位全链（meter → API 字段 → formatter 文案）', () => {
  const linksOf = (...links) => links;

  test('5120 字节 / 5 秒滑窗：meter 读数 1 → liveRelayKbps 字段 → 界面「1 KB/s」', () => {
    const clock = { now: 1_000_000 };
    const lim = new PeerRateLimiter({ now: () => clock.now });
    lim.tryRelay({ networkId: 'n', nodeId: 'self', peerNodeId: 'other' }, 5120, 64);
    // ws-hub 把 limiter 读数原样写进 link.liveRelayKbps（字段名不变，数值单位 KB/s）
    const apiValue = lim.liveRelayKbpsPair('n', 'self', 'other');
    assert.ok(Math.abs(apiValue - 1) < 1e-9, `API 字段值应为 1 KB/s，实际 ${apiValue}`);
    assert.equal(formatRate(apiValue), '1 KB/s');
    const link = { srcNodeId: 'self', peerNodeId: 'other', path: 'relay', rttMs: null, liveRelayKbps: apiValue };
    const row = derivePeerConnRow(tZh, makeMember('self', 'authorized'), makeMember('other', 'authorized'), linksOf(link));
    assert.equal(row.dot, 'warn');
    assert.equal(row.reason, '当前按网关中转显示 · 1 KB/s');
  });

  test('该读数经 formatRate 的量级换算不变：值就是 KB/s，不被再乘或除 8', () => {
    // 2.4 KB/s（(8192+4096)/5/1024）必须原样显示，不得出现 19.2（×8）或 0.3（÷8）
    assert.equal(formatRate(2.4), '2 KB/s');
    assert.equal(formatRate(19.2), '19 KB/s');
    // 与配置同单位对照：relayRateKbps=512 → 管理页直显 512 KB/s，formatter 对同值同词
    assert.equal(formatRate(512), '512 KB/s');
  });
});

describe('PC-16b：derivePeerConnRow 阻断与未知路径', () => {
  const linksOf = (...links) => links;

  test('节点本机 TOFU 阻断（双方在网关侧都是正常成员）→ danger 已阻断 + 平实原因 + 延迟 —', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const blockedFwd = { srcNodeId: 'self', peerNodeId: 'other', path: 'blocked', rttMs: null, liveRelayKbps: 0 };
    const expectedZh = { dot: 'danger', kindWord: '已阻断', reason: '至少一端未认可对方身份，连接已阻断', latency: '—' };
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(blockedFwd)), expectedZh);
    assert.equal(derivePeerConnRow(tEn, self, other, linksOf(blockedFwd)).kindWord, 'Blocked');
    assert.equal(derivePeerConnRow(tEn, self, other, linksOf(blockedFwd)).latency, '—');
  });

  test('阻断行的延迟一律 —：链路带着旧 RTT 也不冒充当前阻断路径延迟', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const blockedStale = { srcNodeId: 'self', peerNodeId: 'other', path: 'blocked', rttMs: 42, liveRelayKbps: 0 };
    assert.equal(derivePeerConnRow(tZh, self, other, linksOf(blockedStale)).latency, '—');
    // 反向登记的 blocked 同样算数（findLink 式只看本机自报会漏掉「对方阻断了我」）
    const blockedBack = { srcNodeId: 'other', peerNodeId: 'self', path: 'blocked', rttMs: null, liveRelayKbps: 0 };
    assert.equal(derivePeerConnRow(tZh, self, other, linksOf(blockedBack)).dot, 'danger');
    assert.equal(derivePeerConnRow(tZh, self, other, linksOf(blockedBack)).kindWord, '已阻断');
  });

  test('单向 blocked + 反向 p2p 正常：不能被「优选直连」合并掩盖，阻断优先呈现', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const blockedFwd = { srcNodeId: 'self', peerNodeId: 'other', path: 'blocked', rttMs: null, liveRelayKbps: 0 };
    const p2pBack = { srcNodeId: 'other', peerNodeId: 'self', path: 'p2p', rttMs: 5, liveRelayKbps: 0 };
    const row = derivePeerConnRow(tZh, self, other, linksOf(blockedFwd, p2pBack));
    assert.deepEqual(row, { dot: 'danger', kindWord: '已阻断', reason: '至少一端未认可对方身份，连接已阻断', latency: '—' });
    // 反向的 p2p 观测不冒充阻断行的延迟（正常方向事实保留在数据里，不臆造双向正常）
    assert.notEqual(row.latency, '5 ms');
    // 方向互换：blocked 在反向、p2p 在正向，同样阻断优先
    const rowFlipped = derivePeerConnRow(tZh, self, other, linksOf(p2pBack, blockedFwd));
    assert.equal(rowFlipped.dot, 'danger');
    assert.equal(rowFlipped.kindWord, '已阻断');
  });

  test('未知路径（白名单外）→ muted「未知」行，不伪装 relay/直连，延迟 —', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const weird = { srcNodeId: 'self', peerNodeId: 'other', path: 'future-path', rttMs: 7, liveRelayKbps: 0 };
    const expectedZh = { dot: 'muted', kindWord: '未知', reason: '上报了无法识别的连接方式，暂时无法判定', latency: '—' };
    assert.deepEqual(derivePeerConnRow(tZh, self, other, linksOf(weird)), expectedZh);
    assert.equal(derivePeerConnRow(tEn, self, other, linksOf(weird)).kindWord, 'Unknown');
  });

  test('DB mismatch（成员状态身份异常）仍优先于链路 blocked，文案不变', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const blockedFwd = { srcNodeId: 'self', peerNodeId: 'other', path: 'blocked', rttMs: null, liveRelayKbps: 0 };
    const expected = { dot: 'danger', kindWord: '已阻断', reason: '身份异常，连接已阻断', latency: '—' };
    assert.deepEqual(derivePeerConnRow(tZh, { ...self, status: 'mismatch' }, other, linksOf(blockedFwd)), expected);
    assert.deepEqual(derivePeerConnRow(tZh, self, { ...other, status: 'mismatch' }, linksOf(blockedFwd)), expected);
  });

  test('正常呈现保持：lan 实测 0 显示 0 ms，relay（rttMs null）显示 —，负延迟视作未知', () => {
    const self = makeMember('self', 'authorized');
    const other = makeMember('other', 'authorized');
    const lan0A = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: 0, liveRelayKbps: 0 };
    const lan0B = { srcNodeId: 'other', peerNodeId: 'self', path: 'lan', rttMs: 0, liveRelayKbps: 0 };
    const rowLan = derivePeerConnRow(tZh, self, other, linksOf(lan0A, lan0B));
    assert.deepEqual(rowLan, { dot: 'ok', kindWord: '局域网直连', reason: '在同一个局域网内', latency: '0 ms' });
    const relayNull = { srcNodeId: 'self', peerNodeId: 'other', path: 'relay', rttMs: null, liveRelayKbps: 8 };
    const rowRelay = derivePeerConnRow(tZh, self, other, linksOf(relayNull));
    assert.equal(rowRelay.dot, 'warn');
    assert.equal(rowRelay.kindWord, '经网关中转');
    assert.equal(rowRelay.latency, '—');
    const junkRttA = { srcNodeId: 'self', peerNodeId: 'other', path: 'lan', rttMs: -3, liveRelayKbps: 0 };
    const junkRttB = { srcNodeId: 'other', peerNodeId: 'self', path: 'lan', rttMs: -1, liveRelayKbps: 0 };
    assert.equal(derivePeerConnRow(tZh, self, other, linksOf(junkRttA, junkRttB)).latency, '—', '契约外 junk 值按未知处理，不当 0');
  });
});

describe('PC-16b：新增双语词条', () => {
  test('阻断原因 / 未知路径 / 阻断计数词条中英成对', () => {
    assert.equal(LOCALES.zh['device.reasonNodeBlocked'], '至少一端未认可对方身份，连接已阻断');
    assert.equal(LOCALES.en['device.reasonNodeBlocked'], 'At least one end rejected the other\u2019s identity; connection blocked');
    assert.equal(LOCALES.zh['path.unknown'], '未知');
    assert.equal(LOCALES.en['path.unknown'], 'Unknown');
    assert.equal(LOCALES.zh['device.reasonUnknownPath'], '上报了无法识别的连接方式，暂时无法判定');
    assert.equal(LOCALES.en['device.reasonUnknownPath'], 'The device reported an unrecognized connection type; cannot classify it yet');
    assert.equal(translate('zh', 'devices.blockedCount', { n: 2 }), '阻断 2');
    assert.equal(translate('en', 'devices.blockedCount', { n: 2 }), 'Blocked 2');
  });
});

describe('PG-6c 新增双语词条', () => {
  test('席位计数改为 占席位数 / 上限（{count} / {max}）', () => {
    assert.equal(LOCALES.zh['network.deviceCount'], '{count} / {max} 台设备');
    assert.equal(LOCALES.en['network.deviceCount'], '{count} / {max} devices');
    assert.equal(LOCALES.en['network.capacityFull'], '· Full');
    assert.equal(translate('zh', 'network.deviceCount', { count: 2, max: 8 }), '2 / 8 台设备');
  });

  test('设备间连接固定原因词条（中英对照）', () => {
    assert.equal(LOCALES.zh['device.reasonMismatchBlocked'], '身份异常，连接已阻断');
    assert.equal(LOCALES.en['device.reasonMismatchBlocked'], 'Identity changed, connection blocked');
    assert.equal(LOCALES.zh['device.reasonPeerPaused'], '对方已暂停');
    assert.equal(LOCALES.en['device.reasonPeerPaused'], 'The other device is paused');
    assert.equal(LOCALES.zh['device.reasonRelaySelf'], '这台设备的网络不支持直连，已自动中转 · {rate}');
    assert.equal(LOCALES.zh['device.reasonRelayPeer'], '对方网络不支持直连，已自动中转 · {rate}');
  });

  test('设备列表引导、空态、危险区说明与管理页停用标记词条', () => {
    assert.equal(LOCALES.zh['devices.clickHint'], '点按设备，查看它和其他设备怎么连接');
    assert.equal(LOCALES.zh['devices.empty'], '还没有设备加入');
    assert.equal(LOCALES.zh['devices.emptyBody'], '在装了 dsh-zen-remote 的电脑上，把角色设为「节点端」，粘贴上面的邀请链接。');
    assert.equal(LOCALES.zh['network.rotateHint'], '旧链接立即失效，已加入的设备不受影响');
    assert.equal(LOCALES.zh['network.deleteHint'], '所有设备会立即断开，无法恢复');
    assert.equal(LOCALES.zh['admin.disabledTag'], '已停用');
    assert.equal(LOCALES.en['admin.disabledTag'], 'Disabled');
    assert.equal(LOCALES.en['devices.clickHint'], 'Select a device to see how it connects to others');
    assert.equal(LOCALES.zh['nav.goHome'], '返回默认网络');
    assert.equal(LOCALES.en['nav.goHome'], 'Back to primary network');
    assert.equal(LOCALES.zh['common.copied'], '已复制');
    assert.equal(LOCALES.en['common.copied'], 'Copied');
    assert.equal(typeof LOCALES.zh['common.secretCopied'], 'string');
    assert.equal(typeof LOCALES.zh['common.secretCopyFailed'], 'string');
  });
});

describe('clipboard：非安全上下文 HTTP 与 <dialog>.showModal() 剪贴板回退（回归修复）', () => {
  function makeMockDoc(execResult = true) {
    const appended = [];
    const removed = [];
    let restoredFocus = false;
    let copiedValue = null;
    const doc = {
      activeElement: {
        focus() {
          restoredFocus = true;
        },
      },
      body: {
        appendChild(node) {
          appended.push(node);
          return node;
        },
        removeChild(node) {
          removed.push(node);
          return node;
        },
      },
      createElement(tag) {
        assert.equal(tag, 'textarea');
        return {
          value: '',
          readOnly: false,
          style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
          setAttribute() {},
          focus() {},
          select() {
            copiedValue = this.value;
          },
          setSelectionRange() {},
        };
      },
      execCommand(cmd) {
        assert.equal(cmd, 'copy');
        return execResult;
      },
    };
    return { doc, getCopied: () => copiedValue, appended, removed, isFocusRestored: () => restoredFocus };
  }

  test('HTTP 部署下 navigator.clipboard 为 undefined 时，不抛 TypeError 并自动走 execCommand("copy")', async () => {
    const mock = makeMockDoc(true);
    const ok = await copyTextToClipboard('zr-net://203.0.113.10:19393/0123456789abcdef?tls=0#secret', {
      navigator: {}, // 非安全上下文：navigator.clipboard === undefined
      document: mock.doc,
    });
    assert.equal(ok, true);
    assert.equal(mock.getCopied(), 'zr-net://203.0.113.10:19393/0123456789abcdef?tls=0#secret');
    assert.equal(mock.appended.length, 1);
    assert.equal(mock.removed.length, 1);
    assert.equal(mock.isFocusRestored(), true);
  });

  test('<dialog>.showModal() 打开时 document.body 处于 inert：textarea 必须挂进 dialog[open] 才能复制', async () => {
    const dialogAppended = [];
    const dialogRemoved = [];
    const bodyAppended = [];
    let activeTextareaInsideDialog = false;
    let selectedValue = null;
    const dialogEl = {
      appendChild(node) {
        dialogAppended.push(node);
        activeTextareaInsideDialog = true;
        return node;
      },
      removeChild(node) {
        dialogRemoved.push(node);
        activeTextareaInsideDialog = false;
        return node;
      },
    };
    const doc = {
      activeElement: {
        focus() {},
        closest(selector) {
          return selector === 'dialog[open]' ? dialogEl : null;
        },
      },
      body: {
        appendChild(node) {
          bodyAppended.push(node);
          activeTextareaInsideDialog = false;
          return node;
        },
        removeChild() {},
      },
      createElement() {
        return {
          value: '',
          readOnly: false,
          style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
          setAttribute() {},
          focus() {},
          select() {
            // 模拟真实浏览器：只有挂载在非 inert 的 dialog 内的节点才允许成为选区
            if (activeTextareaInsideDialog) selectedValue = this.value;
          },
          setSelectionRange() {},
        };
      },
      execCommand() {
        return activeTextareaInsideDialog;
      },
    };
    const ok = await copyTextToClipboard('GenPass_16Chars!', {
      isSecureContext: false,
      navigator: {},
      document: doc,
    });
    assert.equal(ok, true);
    assert.equal(selectedValue, 'GenPass_16Chars!');
    assert.equal(dialogAppended.length, 1);
    assert.equal(dialogRemoved.length, 1);
    assert.equal(bodyAppended.length, 0);
  });

  test('activeElement 不在弹窗内但存在打开的 dialog[open] 时，回退查最后一个 dialog[open]', async () => {
    const dialogAppended = [];
    const dialogRemoved = [];
    const dialogEl = {
      appendChild(node) {
        dialogAppended.push(node);
        return node;
      },
      removeChild(node) {
        dialogRemoved.push(node);
        return node;
      },
    };
    const ok = await copyTextToClipboard('ResetPass_16Ch!', {
      isSecureContext: false,
      navigator: {},
      document: {
        activeElement: null,
        querySelectorAll(selector) {
          assert.equal(selector, 'dialog[open]');
          return [dialogEl];
        },
        body: { appendChild() {}, removeChild() {} },
        createElement() {
          return {
            value: '',
            readOnly: false,
            style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
            setAttribute() {},
            focus() {},
            select() {},
          };
        },
        execCommand() {
          return dialogAppended.length === 1;
        },
      },
    });
    assert.equal(ok, true);
    assert.equal(dialogAppended.length, 1);
    assert.equal(dialogRemoved.length, 1);
  });

  test('isSecureContext === false 时跳过 navigator.clipboard.writeText 直接同步走 execCommand', async () => {
    let clipboardCalled = false;
    const mock = makeMockDoc(true);
    const ok = await copyTextToClipboard('TempPass_Sync!', {
      isSecureContext: false,
      navigator: {
        clipboard: {
          async writeText() {
            clipboardCalled = true;
          },
        },
      },
      document: mock.doc,
    });
    assert.equal(ok, true);
    assert.equal(clipboardCalled, false);
    assert.equal(mock.getCopied(), 'TempPass_Sync!');
  });

  test('标准 navigator.clipboard.writeText 被权限拒绝时，继续回落 execCommand("copy")', async () => {
    const mock = makeMockDoc(true);
    const ok = await copyTextToClipboard('zr-net://127.0.0.1:19393/0123456789abcdef#k', {
      navigator: {
        clipboard: {
          async writeText() {
            throw new Error('NotAllowedError');
          },
        },
      },
      document: mock.doc,
    });
    assert.equal(ok, true);
    assert.equal(mock.getCopied(), 'zr-net://127.0.0.1:19393/0123456789abcdef#k');
  });

  test('标准 API 与 DOM 均不可用时返回 false，绝不抛未捕获异常', async () => {
    const ok = await copyTextToClipboard('test', { navigator: {} });
    assert.equal(ok, false);
  });
});

// ---------------------------------------------------------------- PC-20：顶栏 SSE 计数派生与管理页刷新循环

describe('PC-20：顶栏计数沿当前网络 SSE 快照派生', () => {
  test('快照在场按快照口径计数（占席=authorized+paused+mismatch）；无快照或串网快照回落 REST 值', () => {
    const netA = 'a'.repeat(16);
    const view = makeNetworkView(netA, '家里', { onlineDevices: 1, totalDevices: 3, pendingCount: 0 });
    // 未订阅/未首推：保持 REST 拉到的值（没订阅的网络不假称实时）
    assert.deepEqual(deriveNetworkCounts(view, undefined), { totalDevices: 3, onlineDevices: 1, pendingCount: 0 });

    const snap = makeSnapshot(netA, {
      summary: { onlineDevices: 2, pendingCount: 1, totalLiveRelayKbps: 4 },
      members: [
        makeMember('m1', 'authorized'),
        makeMember('m2', 'paused', { online: false }),
        makeMember('m3', 'mismatch', { online: false }),
        makeMember('m4', 'pending'),
        makeMember('m5', 'revoked', { online: false }),
      ],
    });
    // 与 REST NetworkView 字段同口径：占席 3（pending/revoked 不占席）、在线 2、待审批 1
    assert.deepEqual(deriveNetworkCounts(view, snap), { totalDevices: 3, onlineDevices: 2, pendingCount: 1 });

    // 串网防护：别的网络的快照塞给本网视图 → 不采信，回落 REST
    const snapB = makeSnapshot('b'.repeat(16), {
      summary: { onlineDevices: 99, pendingCount: 99, totalLiveRelayKbps: 0 },
      members: [],
    });
    assert.deepEqual(deriveNetworkCounts(view, snapB), { totalDevices: 3, onlineDevices: 1, pendingCount: 0 });
  });

  test('切网后旧流迟到：旧网快照只进旧网切片，新网的派生计数不被串改', () => {
    const netA = 'a'.repeat(16);
    const netB = 'b'.repeat(16);
    let state = applyNetworks(createInitialState(), [makeNetworkView(netA, '家里'), makeNetworkView(netB, '办公室')]);
    state = applyTopologySnapshot(state, makeSnapshot(netA));
    const snapB = makeSnapshot(netB, { summary: { onlineDevices: 5, pendingCount: 0, totalLiveRelayKbps: 0 }, members: [] });
    state = applyTopologySnapshot(state, snapB);
    const viewB = state.networks.find((n) => n.id === netB);
    const beforeB = deriveNetworkCounts(viewB, state.topology[netB]);
    assert.deepEqual(beforeB, { totalDevices: 0, onlineDevices: 5, pendingCount: 0 });

    // 已切到 B 后 A 的旧事件迟到：只改 A 自己的切片
    const lateA = makeSnapshot(netA, { summary: { onlineDevices: 42, pendingCount: 42, totalLiveRelayKbps: 0 } });
    const next = applyTopologySnapshot(state, lateA);
    assert.equal(next.topology[netB], snapB, 'B 的切片引用不变');
    assert.deepEqual(
      deriveNetworkCounts(next.networks.find((n) => n.id === netB), next.topology[netB]),
      beforeB,
      'B 的顶栏派生计数不被旧网迟到事件串改',
    );
    assert.equal(
      deriveNetworkCounts(next.networks.find((n) => n.id === netA), next.topology[netA]).onlineDevices,
      42,
      'A 的事实照常进 A 自己的切片',
    );
  });
});

describe('PC-20 fix1：管理页刷新循环（固定节拍、在途取消）', () => {
  /** 假定时器：固定节拍用原生 interval 语义，记录注册、手动触发；cancel 即摘除 */
  function fakeRefreshTimers() {
    const intervals = new Map();
    let nextHandle = 1;
    return {
      interval(handler, ms) {
        const handle = nextHandle;
        nextHandle += 1;
        intervals.set(handle, { handler, ms });
        return handle;
      },
      cancel(handle) {
        intervals.delete(handle);
      },
      get intervalCount() {
        return intervals.size;
      },
      soleIntervalMs() {
        assert.equal(intervals.size, 1, `应恰好一张挂起 interval，实际 ${intervals.size}`);
        return [...intervals.values()][0].ms;
      },
      fireInterval() {
        assert.equal(intervals.size, 1, `应恰好一张挂起 interval，实际 ${intervals.size}`);
        [...intervals.values()][0].handler();
      },
    };
  }

  /** 放完所有挂起的微任务，让挂起拍的后半段（isCurrent 核对 / settle）跑完 */
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  test('start 立即拉一次并注册固定 3s interval；收拍不排下一拍（固定格点驱动）；忙碌格点跳过不叠加；stop 清 interval', async () => {
    const timers = fakeRefreshTimers();
    const tickets = [];
    let releaseFirst;
    const cycle = new ManagedRefreshCycle({
      intervalMs: 3000,
      timers,
      load: async (ticket) => {
        tickets.push(ticket);
        if (tickets.length === 1) await new Promise((resolve) => { releaseFirst = resolve; }); // 首拍挂起，模拟 2s 慢响应
        ticket.settle();
      },
    });

    cycle.start();
    assert.equal(tickets.length, 1, 'start 立即拉一次');
    assert.equal(timers.intervalCount, 1, '整个运行期恰好一张 interval');
    assert.equal(timers.soleIntervalMs(), 3000);
    cycle.start();
    assert.equal(tickets.length, 1, '已在跑的循环重复 start 不叠加立即拍');

    // 首拍挂起期间的第 3 秒格点：忙碌跳过，不叠加请求
    timers.fireInterval();
    assert.equal(tickets.length, 1, '在途未收拍时格点拍必须跳过（慢响应不叠加）');

    // 慢响应收拍：不得触发下一拍——固定 3s 格点是唯一驱动（fix1 R3）
    releaseFirst();
    await flush();
    assert.equal(tickets.length, 1, '收拍不得立刻排下一拍（否则节拍变成 响应耗时+3s）');
    assert.equal(timers.intervalCount, 1, '收拍不得重排/新增 interval');

    // 下一个 3s 格点照常起拍：节拍不因响应耗时漂移
    timers.fireInterval();
    assert.equal(tickets.length, 2, '下一格点起拍');
    assert.equal(tickets[1].signal.aborted, false, '新拍的取消信号未触发');

    cycle.stop();
    assert.equal(timers.intervalCount, 0, 'stop 清掉 interval');
  });

  test('stop abort 在途 signal、其迟到结果不落库；重开新信号立即拍；反复停开不累积活动请求', async () => {
    const timers = fakeRefreshTimers();
    const tickets = [];
    const applied = [];
    const gates = [];
    const cycle = new ManagedRefreshCycle({
      intervalMs: 3000,
      timers,
      load: async (ticket) => {
        tickets.push(ticket);
        if (gates.length > 0) await new Promise((resolve) => gates.shift()(resolve));
        if (ticket.isCurrent()) applied.push(tickets.length);
        ticket.settled = true; // 测试标记：settle 过的拍不再「在途」
        ticket.settle();
      },
    });

    // 第一拍挂起
    let releaseFirst;
    gates.push((resolve) => {
      releaseFirst = resolve;
    });
    cycle.start();
    assert.equal(tickets[0].signal.aborted, false, '运行中的拍不该被取消');

    // stop：清 interval + abort 在途请求（fix1 R2：只作废结果不够，旧请求不能永久留在后台）
    cycle.stop();
    assert.equal(tickets[0].signal.aborted, true, 'stop 必须 abort 在途请求');
    assert.equal(timers.intervalCount, 0, 'stop 清掉 interval');

    // 被取消拍若仍迟到（不可取消的底层兜底场景）：世代守卫挡住，不落库
    releaseFirst();
    await flush();
    assert.deepEqual(applied, [], '被取消世代的迟到结果不得落库');

    // 重开：立即新拍、新 signal 未取消
    cycle.start();
    assert.equal(tickets.length, 2, '重开立即拉新的一拍');
    assert.equal(timers.intervalCount, 1, '重开重新注册 interval');
    assert.equal(tickets[1].signal.aborted, false, '新世代用新 signal');
    assert.deepEqual(applied, [2], '新世代结果落库');

    // 反复停开：旧信号全部 aborted，任意时刻至多一个未取消的活动请求
    let releaseThird;
    gates.push((resolve) => {
      releaseThird = resolve;
    });
    timers.fireInterval();
    assert.equal(tickets.length, 3, '格点拍拉第三拍');
    cycle.stop();
    cycle.start();
    assert.equal(tickets.length, 4, '旧世代在途不挡新一代立即拍');
    assert.equal(tickets[2].signal.aborted, true, '第三拍被 stop 取消');
    assert.equal(tickets[3].signal.aborted, false);
    releaseThird();
    await flush();
    assert.deepEqual(applied, [2, 4], '第三拍（旧世代）不落库，第四拍（当前世代）落库');
    // R2 累积防护：被 stop 终止的世代其在途 signal 都已 abort（底层请求会被取消，
    // 不永久留在后台）；不存在既未收拍又未取消的悬挂请求
    assert.equal(tickets[0].signal.aborted, true, '第一拍被第一次 stop 取消');
    assert.equal(tickets[2].signal.aborted, true, '第三拍被第二次 stop 取消');
    assert.deepEqual(tickets.filter((t) => !t.settled && !t.signal.aborted), [], '不得存在既未收拍又未取消的悬挂请求');
    cycle.stop();
    // 第四拍已在 start#3 同步收拍（无东西可取消，signal 保持未取消是正确行为）；
    // 在途拍被 stop 取消已由第一/第三拍断言覆盖
    assert.deepEqual(tickets.filter((t) => !t.settled && !t.signal.aborted), [], '收尾后无悬挂请求');
  });
});

describe('PC-20 fix1：ConsoleClient 把 AbortSignal 透传给底层 fetch', () => {
  test('adminListUsers(signal) 原样透传；不传时保持旧行为', async () => {
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data: [] }));
    const client = new ConsoleClient({ fetchImpl: impl });
    const controller = new AbortController();

    await client.adminListUsers(controller.signal);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/admin/users');
    assert.equal(calls[0].init.signal, controller.signal, 'signal 必须原样传给底层 fetch（停表时真取消）');

    await client.adminListUsers();
    assert.equal(calls[1].init.signal, undefined, '不传 signal 保持旧行为');
  });
});

// ---------------------------------------------------------------- GC-7b：配额格式化与用量档位

describe('GC-7b：formatBytesQuota 配额字节', () => {
  test('null（不限额）→ 固定双语「不限 / Unlimited」，不随 locale 变', () => {
    assert.equal(formatBytesQuota(null, 'zh'), '不限 / Unlimited');
    assert.equal(formatBytesQuota(null, 'en'), '不限 / Unlimited');
  });

  test('0 与契约外垃圾值（负数 / NaN）→ 0 KB，绝不出 B 档或负数', () => {
    assert.equal(formatBytesQuota(0, 'zh'), '0 KB');
    assert.equal(formatBytesQuota(-5, 'zh'), '0 KB');
    assert.equal(formatBytesQuota(Number.NaN, 'en'), '0 KB');
  });

  test('整数字节按 KB / MB / GB / TB 升单位，不足 1 KB 显示 <1 KB', () => {
    assert.equal(formatBytesQuota(512, 'zh'), '<1 KB');
    assert.equal(formatBytesQuota(1024, 'zh'), '1 KB');
    assert.equal(formatBytesQuota(2048, 'zh'), '2 KB');
    assert.equal(formatBytesQuota(1024 * 1024 * 1.5, 'zh'), '1.5 MB');
    assert.equal(formatBytesQuota(100 * 1024 * 1024, 'zh'), '100 MB');
    assert.equal(formatBytesQuota(1024 * 1024 * 1024 * 1.5, 'zh'), '1.5 GB');
    assert.equal(formatBytesQuota(1024 ** 4, 'zh'), '1 TB');
    assert.equal(formatBytesQuota(1024 ** 4 * 2.5, 'zh'), '2.5 TB');
  });

  test('数字与单位刻意语言无关：zh / en 输出一致', () => {
    assert.equal(formatBytesQuota(2048, 'zh'), formatBytesQuota(2048, 'en'));
    assert.equal(formatBytesQuota(1024 ** 4 * 2.5, 'en'), '2.5 TB');
  });
});

describe('GC-7b：computeUsagePercent 钳位百分比', () => {
  test('0 / 80% / 100% / 超限钳位', () => {
    assert.equal(computeUsagePercent(0, 100), 0);
    assert.equal(computeUsagePercent(80, 100), 80);
    assert.equal(computeUsagePercent(8, 10), 80, '浮点毛刺被一位小数四舍五入吸收');
    assert.equal(computeUsagePercent(100, 100), 100);
    assert.equal(computeUsagePercent(150, 100), 100, '超限钳位到 100，超限事实由 isQuotaExceeded 表达');
    assert.equal(computeUsagePercent(24, 25), 96);
  });

  test('null 上限（不限额）或 limit <= 0 → null，调用方据此不渲染进度条', () => {
    assert.equal(computeUsagePercent(50, null), null);
    assert.equal(computeUsagePercent(0, null), null);
    assert.equal(computeUsagePercent(50, 0), null);
    assert.equal(computeUsagePercent(50, -1), null);
  });

  test('用量侧垃圾值（负数 / NaN）按 0 处理，不产生负百分比', () => {
    assert.equal(computeUsagePercent(-5, 100), 0);
    assert.equal(computeUsagePercent(Number.NaN, 100), 0);
  });
});

describe('GC-7b：quotaUsageLevel / isQuotaExceeded', () => {
  test('进度条档位阈值：>=100% danger、>=80% warn、否则 ok', () => {
    assert.equal(quotaUsageLevel(0, 100), 'ok');
    assert.equal(quotaUsageLevel(79, 100), 'ok');
    assert.equal(quotaUsageLevel(80, 100), 'warn');
    assert.equal(quotaUsageLevel(99, 100), 'warn');
    assert.equal(quotaUsageLevel(100, 100), 'danger');
    assert.equal(quotaUsageLevel(500, 100), 'danger');
  });

  test('不限额（null）或无效上限永远 ok——不限额没有「快用完」', () => {
    assert.equal(quotaUsageLevel(999, null), 'ok');
    assert.equal(quotaUsageLevel(999, 0), 'ok');
    assert.equal(quotaUsageLevel(999, -1), 'ok');
  });

  test('超限判定与钳位分工：percent 封顶 100，exceeded 独立报真', () => {
    assert.equal(isQuotaExceeded(99, 100), false);
    assert.equal(isQuotaExceeded(100, 100), true);
    assert.equal(isQuotaExceeded(150, 100), true);
    assert.equal(isQuotaExceeded(150, null), false, '不限额永不超限');
    assert.equal(isQuotaExceeded(150, 0), false, '无效上限不算超限');
  });
});

describe('topology membership refresh key', () => {
  test('tracks admissions and pending transitions, not telemetry or ordering', () => {
    const snapshot = { members: [{ nodeId: 'b', status: 'authorized', online: true }, { nodeId: 'a', status: 'paused' }], pending: [{ nodeId: 'c' }] };
    const key = topologyMembershipKey(snapshot);
    assert.equal(topologyMembershipKey({ ...snapshot, members: [...snapshot.members].reverse().map(m => ({ ...m, online: false, liveRelayKbps: 42 })) }), key);
    assert.notEqual(topologyMembershipKey({ ...snapshot, members: [...snapshot.members, { nodeId: 'd', status: 'authorized' }] }), key);
    assert.notEqual(topologyMembershipKey({ ...snapshot, members: snapshot.members.map(m => ({ ...m, status: 'authorized' })), pending: [] }), key);
    assert.equal(topologyMembershipKey({ members: [], pending: [] }), '[[],[]]');
  });
});

describe('invite expiry localization', () => {
  test('schedules expiry at the boundary and clamps long timer delays', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const expiry = new Date(now + 1000).toISOString();
    assert.equal(inviteExpiryDelay(expiry, now), 1000);
    assert.equal(inviteExpiryDelay(expiry, now + 999), 1);
    assert.equal(inviteExpiryDelay(expiry, now + 1000), 0);
    assert.equal(inviteExpiryDelay(expiry, now + 2000), 0);
    const longExpiry = new Date(now + 30 * 24 * 60 * 60 * 1000).toISOString();
    assert.equal(inviteExpiryDelay(longExpiry, now), 2_147_483_647);
    assert.equal(inviteExpiryDelay(longExpiry, now + 2_147_483_647), 444_516_353);
    assert.equal(inviteExpiryDelay(null, now), 0);
    assert.equal(inviteExpiryDelay('', now), 0);
    assert.equal(inviteExpiryDelay('invalid', now), 0);
  });

  test('treats manual admission mode as always ready and classifies key/both links across ungenerated, active, and expired states', () => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    const past = new Date(now - 1000).toISOString();
    const future = new Date(now + 60_000).toISOString();
    const key = 'a'.repeat(64);
    const uri = `zr-net://gw.local/0123456789abcdef#${key}`;

    assert.equal(isInviteLinkExpired({ admissionMode: 'manual', inviteExpired: true, inviteExpiresAt: past }, now), false);
    assert.equal(isInviteLinkExpired({ admissionMode: 'manual', inviteExpired: false, inviteExpiresAt: past }, now), false);
    assert.equal(isInviteLinkExpired({ admissionMode: 'both', inviteExpired: false, inviteExpiresAt: past }, now), true);
    assert.equal(isInviteLinkExpired({ admissionMode: 'both', inviteExpired: true, inviteExpiresAt: future }, now), true);
    assert.equal(isInviteLinkExpired({ admissionMode: 'both', inviteExpired: false, inviteExpiresAt: future }, now), false);
    assert.equal(isInviteLinkExpired({ admissionMode: 'key', inviteExpired: true, inviteExpiresAt: past }, now), true);

    assert.equal(resolveInviteLinkState({ admissionMode: 'manual', joinKey: null, joinUri: 'zr-net://gw.local/0123456789abcdef', inviteExpired: false, inviteExpiresAt: null }, now), 'manual');
    assert.equal(resolveInviteLinkState({ admissionMode: 'both', joinKey: null, joinUri: null, inviteExpired: false, inviteExpiresAt: null }, now), 'inactive');
    assert.equal(resolveInviteLinkState({ admissionMode: 'both', joinKey: key, joinUri: uri, inviteExpired: false, inviteExpiresAt: future }, now), 'active');
    assert.equal(resolveInviteLinkState({ admissionMode: 'both', joinKey: key, joinUri: uri, inviteExpired: false, inviteExpiresAt: past }, now), 'inactive');
    assert.equal(resolveInviteLinkState({ admissionMode: 'both', joinKey: key, joinUri: uri, inviteExpired: true, inviteExpiresAt: future }, now), 'inactive');
    assert.equal(resolveInviteLinkState({ admissionMode: 'key', joinKey: null, joinUri: null, inviteExpired: true, inviteExpiresAt: past }, now), 'inactive');
  });

  test('formats dates and timestamps uniformly as YYYY-MM-DD / YYYY-MM-DD HH:mm across locales', () => {
    const date = new Date(2026, 10, 29, 6, 0, 58);
    assert.equal(formatDateTime(date.toISOString()), '2026-11-29 06:00');
    assert.equal(formatInviteExpiry(date.toISOString(), 'zh'), '2026-11-29 06:00');
    assert.equal(formatInviteExpiry(date.toISOString(), 'en'), '2026-11-29 06:00');
    assert.equal(formatInviteExpiry(null, 'zh'), '—');
    assert.equal(formatInviteExpiry('', 'en'), '—');
    assert.equal(formatInviteExpiry('invalid', 'zh'), '—');
    assert.equal(formatDate('2026-06-01T15:30:00.000Z'), '2026-06-01');
    assert.equal(formatDate(null), '—');
    assert.equal(formatDate('invalid'), '—');
  });
});

describe('GC-7b：formatQuotaExpiry 配额到期展示', () => {
  const future = '2026-06-01T00:00:00.000Z';
  const sentinel = '9999-12-31T00:00:00.000Z';
  const before = Date.parse('2026-01-15T00:00:00.000Z');
  const after = Date.parse('2026-07-01T00:00:00.000Z');

  test('null 或 >= 9999 哨兵年 → 永久有效 / No expiry（按 locale 取词）', () => {
    assert.equal(isPermanentExpiry(null), true);
    assert.equal(isPermanentExpiry(sentinel), true);
    assert.equal(isPermanentExpiry(future), false);
    assert.equal(isPermanentExpiry('not-a-date'), false);
    assert.equal(formatQuotaExpiry(null, 'zh', before), '永久有效');
    assert.equal(formatQuotaExpiry(null, 'en', before), 'No expiry');
    assert.equal(formatQuotaExpiry(sentinel, 'zh', before), '永久有效');
    assert.equal(formatQuotaExpiry(sentinel, 'en', before), 'No expiry');
  });

  test('未到期 → UTC 年月日；到期（含同刻）→ 尾缀到期标记', () => {
    assert.equal(formatQuotaExpiry(future, 'zh', before), '2026-06-01');
    assert.equal(formatQuotaExpiry(future, 'en', before), '2026-06-01');
    assert.equal(formatQuotaExpiry(future, 'zh', after), '2026-06-01（已到期）');
    assert.equal(formatQuotaExpiry(future, 'en', after), '2026-06-01 (expired)');
    assert.equal(formatQuotaExpiry(future, 'zh', Date.parse(future)), '2026-06-01（已到期）', '到期当刻即算已到期');
  });

  test('无法解析的 ISO → —，绝不抛错或显示 Invalid Date', () => {
    assert.equal(formatQuotaExpiry('not-a-date', 'zh', before), '—');
  });

  test('账号设置入口无省略号，网络保存与删除操作使用明确动词', () => {
    assert.doesNotMatch(LOCALES.zh['account.settings'], /[…\.]/);
    assert.doesNotMatch(LOCALES.en['account.settings'], /[…\.]/);
    assert.equal(LOCALES.zh['network.saveSettings'], '保存网络设置');
    assert.equal(LOCALES.en['network.saveSettings'], 'Save network settings');
    assert.equal(LOCALES.zh['network.deleteNetwork'], '删除网络');
    assert.equal(LOCALES.en['network.deleteNetwork'], 'Delete network');
    assert.equal(LOCALES.zh['accountSettings.changePasswordTitle'], '修改密码');
    assert.equal(LOCALES.en['accountSettings.changePasswordTitle'], 'Change password');
  });
});

// ---------------------------------------------------------------- GC-7b：邀请链接掩码（?tls 契约）与无头命令

describe('GC-7b：maskInviteUri 保留统一链接查询串', () => {
  test('?tls=0|1 查询串在 # 之前原样保留，# 之后掩码', () => {
    assert.equal(
      maskInviteUri('zr-net://gw.local:19393/0123456789abcdef?tls=0#secret'),
      'zr-net://gw.local:19393/0123456789abcdef?tls=0#••••••••',
    );
    assert.equal(
      maskInviteUri('zr-net://gw.local:19393/0123456789abcdef?tls=1#secret'),
      'zr-net://gw.local:19393/0123456789abcdef?tls=1#••••••••',
    );
  });

  test('老格式输入（无 ?tls、口令里还有 #）依旧只认第一个 #', () => {
    assert.equal(maskInviteUri('zr-net://gw.local/0123456789abcdef#a#b'), 'zr-net://gw.local/0123456789abcdef#••••••••');
    assert.equal(maskInviteUri('zr-net://203.0.113.10:19393/netid?tls=0#a#b'), 'zr-net://203.0.113.10:19393/netid?tls=0#••••••••');
  });
});

describe('GC-7b：buildHeadlessJoinCommand 无头接入命令', () => {
  test('普通统一链接原样包进双引号', () => {
    assert.equal(
      buildHeadlessJoinCommand('zr-net://gw.local:19393/0123456789abcdef?tls=0#secret'),
      'dsh-zen-remote setup --role peer --invite "zr-net://gw.local:19393/0123456789abcdef?tls=0#secret"',
    );
  });

  test('双引号 / 反斜杠 / $ / 反引号统一前置反斜杠转义，命令不被截断或展开', () => {
    assert.equal(
      buildHeadlessJoinCommand('zr-net://gw.local/n#se"cret'),
      'dsh-zen-remote setup --role peer --invite "zr-net://gw.local/n#se\\"cret"',
    );
    assert.equal(
      buildHeadlessJoinCommand('zr-net://gw.local/n#x$y`z'),
      'dsh-zen-remote setup --role peer --invite "zr-net://gw.local/n#x\\$y\\`z"',
    );
    assert.equal(
      buildHeadlessJoinCommand('zr-net://gw.local/n#a\\b'),
      'dsh-zen-remote setup --role peer --invite "zr-net://gw.local/n#a\\\\b"',
    );
  });
});

// ---------------------------------------------------------------- GC-7b：locales 错误码与管理文案完整性

describe('GC-7b：GC-5/GC-6 管理文案插值', () => {
  test('关键管理/错误/提示词条插值正常', () => {
    assert.equal(translate('zh', 'admin.smtpTestFailed', { message: '超时' }), '发送失败：超时');
    assert.equal(translate('zh', 'common.usedOfLimit', { used: 2, limit: 3 }), '已用 2 / 3');
    assert.equal(translate('en', 'common.usedOfLimit', { used: 2, limit: 3 }), 'Used 2 / 3');
    assert.equal(translate('zh', 'auth.passwordMinHint', { min: 10 }), '至少 10 位，避免常见、重复或连续字符及邮箱用户名');
    assert.equal(translate('en', 'auth.passwordMinHint', { min: 10 }), 'At least 10 characters; avoid common, repetitive or consecutive passwords and your email name');
    assert.ok(translate('en', 'error.signupFailed').includes('Could not create account'));
    assert.ok(translate('en', 'error.weakPassword').includes('10 characters'));
    assert.equal(translate('en', 'network.inviteUses', { used: 2, max: 10 }), 'Used 2 / 10');
    assert.equal(translate('en', 'network.generateInviteLink'), 'Generate invite link');
    assert.equal(translate('zh', 'admin.kpiAccountsSub', { users: 3, groups: 2 }), '3 位用户 · 2 个用户组');
    assert.equal(translate('en', 'admin.kpiAccountsSub', { users: 3, groups: 2 }), '3 users · 2 groups');
    assert.equal(LOCALES.zh['network.admissionBoth'], '有邀请链接就自动加入，否则需要手动批准');
    assert.equal(LOCALES.zh['network.admissionManual'], '所有设备都需要我批准');
    assert.ok('network.admissionLegacyKeyHint' in LOCALES.zh && 'network.admissionLegacyKeyHint' in LOCALES.en);
  });

  test('effectiveNetworkMaxPeers：组上限收紧时与网络上限取较小值，管理员不封顶', () => {
    assert.equal(effectiveNetworkMaxPeers(8, null), 8);
    assert.equal(effectiveNetworkMaxPeers(8, makeQuota({ maxNetworks: 1, maxPeersPerNetwork: 3 })), 3);
    assert.equal(effectiveNetworkMaxPeers(4, makeQuota({ maxNetworks: 1, maxPeersPerNetwork: 8 })), 4);
    assert.equal(effectiveNetworkMaxPeers(8, makeQuota({ maxNetworks: null, maxPeersPerNetwork: 64 })), 8);
  });
});

// ---------------------------------------------------------------- GC-7b：ConsoleClient 新方法契约

describe('GC-7b：ConsoleClient 认证自助方法（路径 / 方法 / 体）', () => {
  test('sendOtp：POST /auth/send-otp，邮箱归一化，purpose 与 locale 透传', async () => {
    const data = { sent: true, cooldownSec: 60 };
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data }));
    const client = new ConsoleClient({ fetchImpl: impl });

    const result = await client.sendOtp({ email: ' Owner@Local ', purpose: 'signup', locale: 'en' });
    assert.deepEqual(result, data);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/v1/auth/send-otp');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'owner@local', purpose: 'signup', locale: 'en' });

    await client.sendOtp({ email: 'a@b.c', purpose: 'reset_password' });
    assert.deepEqual(JSON.parse(calls[1].init.body), { email: 'a@b.c', purpose: 'reset_password' }, 'locale 省略时不占键');
  });

  test('signup：带 otpCode 与不带两种形态；返回完整 SessionPayload 信封数据', async () => {
    const data = {
      user: { ...TEST_USER, emailVerifiedAt: null },
      quota: makeQuota(),
      allowSignup: true,
      requireEmailVerification: true,
      smtpConfigured: true,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    };
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data }));
    const client = new ConsoleClient({ fetchImpl: impl });

    const withOtp = await client.signup('Owner@Local ', 'pw123456', '123456');
    assert.deepEqual(withOtp, data);
    assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'owner@local', password: 'pw123456', otpCode: '123456' });

    const withoutOtp = await client.signup('owner@local', 'pw123456');
    assert.deepEqual(withoutOtp, data);
    const body = JSON.parse(calls[1].init.body);
    assert.equal('otpCode' in body, false, '未传验证码时不得发空 otpCode 键');
  });

  test('resetPassword / changeMyPassword：路径与体逐字段核对', async () => {
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data: { reset: true } }));
    const client = new ConsoleClient({ fetchImpl: impl });

    await client.resetPassword({ email: ' Owner@Local ', otpCode: '654321', newPassword: 'newpass123' });
    assert.equal(calls[0].url, '/api/v1/auth/reset-password');
    assert.equal(calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'owner@local', otpCode: '654321', newPassword: 'newpass123' });

    await client.changeMyPassword({ currentPassword: 'old-pass-1', newPassword: 'newpass123' });
    assert.equal(calls[1].url, '/api/v1/auth/account/password');
    assert.equal(calls[1].init.method, 'PATCH');
    assert.deepEqual(JSON.parse(calls[1].init.body), { currentPassword: 'old-pass-1', newPassword: 'newpass123' });
  });

  test('换绑邮箱两步：request 返回 otpRequired 形态；confirm 未传 otpCode 不占键', async () => {
    const { calls, impl } = fakeFetch((url) =>
      jsonEnvelope(200, {
        ok: true,
        data: url === '/api/v1/auth/account/email/request' ? { otpRequired: false, cooldownSec: 0 } : { user: { ...TEST_USER, emailVerifiedAt: null } },
      }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });

    const requested = await client.requestEmailChange({ currentPassword: 'pw123456', newEmail: ' New@Local ', locale: 'zh' });
    assert.deepEqual(requested, { otpRequired: false, cooldownSec: 0 }, 'SMTP 未配置时后端放行直改');
    assert.equal(calls[0].url, '/api/v1/auth/account/email/request');
    assert.deepEqual(JSON.parse(calls[0].init.body), { currentPassword: 'pw123456', newEmail: 'new@local', locale: 'zh' });

    await client.confirmEmailChange({ currentPassword: 'pw123456', newEmail: 'new@local' });
    assert.equal(calls[1].url, '/api/v1/auth/account/email');
    const body = JSON.parse(calls[1].init.body);
    assert.equal('otpCode' in body, false, 'SMTP 未配置路径不发验证码键');
  });
});

describe('GC-7b：ConsoleClient 管理 API 方法（路径 / 方法 / 体）', () => {
  test('运行态与设置：GET /admin/runtime、GET/PATCH /admin/settings', async () => {
    const settings = makeAdminSettings({ publicUrl: 'https://gw.example.com' });
    const { calls, impl } = fakeFetch((url) =>
      jsonEnvelope(200, { ok: true, data: url === '/api/v1/admin/runtime' ? makeRuntimeStatus() : settings }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });

    const runtime = await client.getAdminRuntime();
    assert.deepEqual(runtime, makeRuntimeStatus());
    assert.equal(calls[0].url, '/api/v1/admin/runtime');
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.body, undefined);

    const got = await client.getAdminSettings();
    assert.deepEqual(got, settings);
    assert.equal(calls[1].url, '/api/v1/admin/settings');

    const patched = await client.updateAdminSettings({
      allowSignup: false,
      publicUrl: null,
      sessionTtlDays: 30,
      smtp: { host: 'smtp.local', port: 465, security: 'tls', fromAddress: 'from@x.y' },
    });
    assert.deepEqual(patched, settings);
    assert.equal(calls[2].init.method, 'PATCH');
    assert.deepEqual(JSON.parse(calls[2].init.body), {
      allowSignup: false,
      publicUrl: null,
      sessionTtlDays: 30,
      smtp: { host: 'smtp.local', port: 465, security: 'tls', fromAddress: 'from@x.y' },
    });
  });

  test('smtp-test / api-key：测试发信草稿透传；rotate 返回一次性明文', async () => {
    const draft = { host: 'smtp.local', port: 587, security: 'starttls', fromAddress: 'from@x.y' };
    const { calls, impl } = fakeFetch((url) =>
      jsonEnvelope(200, {
        ok: true,
        data:
          url === '/api/v1/admin/settings/api-key'
            ? { apiKey: 'zr_adm_secret', prefix: 'zr_adm_secret', createdAt: '2026-01-01T00:00:00.000Z' }
            : { sent: true },
      }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });

    const sent = await client.sendSmtpTest({ toEmail: 'me@x.y', locale: 'en', smtp: draft });
    assert.deepEqual(sent, { sent: true });
    assert.equal(calls[0].url, '/api/v1/admin/settings/smtp-test');
    assert.deepEqual(JSON.parse(calls[0].init.body), { toEmail: 'me@x.y', locale: 'en', smtp: draft });

    const rotated = await client.rotateAdminApiKey();
    assert.deepEqual(rotated, { apiKey: 'zr_adm_secret', prefix: 'zr_adm_secret', createdAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(calls[1].url, '/api/v1/admin/settings/api-key');
    assert.equal(calls[1].init.method, 'POST');
    assert.equal(calls[1].init.body, undefined);

    await client.revokeAdminApiKey();
    assert.equal(calls[2].init.method, 'DELETE');
    assert.equal(calls[2].init.body, undefined);
  });

  test('用户组 CRUD：list/create/update/delete 路径与方法', async () => {
    const groups = [makeGroup('grp_default', { isDefault: true })];
    const { calls, impl } = fakeFetch((url, init) =>
      jsonEnvelope(200, {
        ok: true,
        data:
          init.method === 'GET'
            ? groups
            : init.method === 'DELETE'
              ? { deleted: true }
              : groups[0],
      }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });

    assert.deepEqual(await client.listGroups(), groups);
    assert.equal(calls[0].url, '/api/v1/admin/groups');

    const created = await client.createGroup({
      code: 'vip',
      name: 'VIP 组',
      maxNetworks: 10,
      maxPeersPerNetwork: 16,
      relayRateKbps: 1024,
      monthlyRelayQuotaBytes: null,
    });
    assert.deepEqual(created, groups[0]);
    assert.equal(calls[1].init.method, 'POST');
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      code: 'vip',
      name: 'VIP 组',
      maxNetworks: 10,
      maxPeersPerNetwork: 16,
      relayRateKbps: 1024,
      monthlyRelayQuotaBytes: null,
    });

    await client.updateGroup('g-1', { isDefault: true, monthlyRelayQuotaBytes: 5368709120 });
    assert.equal(calls[2].url, '/api/v1/admin/groups/g-1');
    assert.equal(calls[2].init.method, 'PATCH');
    assert.deepEqual(JSON.parse(calls[2].init.body), { isDefault: true, monthlyRelayQuotaBytes: 5368709120 });

    await client.deleteGroup('g-1');
    assert.equal(calls[3].url, '/api/v1/admin/groups/g-1');
    assert.equal(calls[3].init.method, 'DELETE');
    assert.equal(calls[3].init.body, undefined);
  });

  test('用户管理 CRUD：邮箱归一化、generatedPassword 只在响应出现、id 走路径编码', async () => {
    const row = makeAdminUserRow('u-9');
    const { calls, impl } = fakeFetch((url, init) => {
      let data = [row];
      if (init.method === 'DELETE') data = { deleted: true };
      if (url.endsWith('/reset-password')) data = JSON.parse(init.body).newPassword === undefined ? { reset: true, generatedPassword: 'gen-pass-16' } : { reset: true };
      if (init.method === 'POST' && url === '/api/v1/admin/users') data = { ...row, generatedPassword: 'gen-pass-16' };
      if (init.method === 'PATCH') data = row;
      return jsonEnvelope(200, { ok: true, data });
    });
    const client = new ConsoleClient({ fetchImpl: impl });

    const listed = await client.listAdminUsers();
    assert.deepEqual(listed, [row]);
    assert.equal(calls[0].url, '/api/v1/admin/users');

    const created = await client.createAdminUser({ email: ' New@Local ', role: 'user', groupCode: 'default' });
    assert.equal(created.generatedPassword, 'gen-pass-16');
    assert.deepEqual(JSON.parse(calls[1].init.body), { email: 'new@local', role: 'user', groupCode: 'default' });

    await client.updateAdminUser('u/1', { active: false, groupId: null });
    assert.equal(calls[2].url, '/api/v1/admin/users/u%2F1', '路径 id 必须编码');
    assert.deepEqual(JSON.parse(calls[2].init.body), { active: false, groupId: null });

    await client.deleteAdminUser('u-9');
    assert.equal(calls[3].url, '/api/v1/admin/users/u-9');
    assert.equal(calls[3].init.method, 'DELETE');

    const explicit = await client.resetAdminUserPassword('u-9', 'brandnew123');
    assert.deepEqual(explicit, { reset: true }, '显式密码不返回 generatedPassword');
    assert.deepEqual(JSON.parse(calls[4].init.body), { newPassword: 'brandnew123' });

    const generated = await client.resetAdminUserPassword('u-9');
    assert.deepEqual(generated, { reset: true, generatedPassword: 'gen-pass-16' });
    assert.deepEqual(JSON.parse(calls[5].init.body), {}, '未传密码发空对象，后端按生成路径处理');
  });

  test('AbortSignal 透传：getAdminRuntime / listGroups 与既有 adminListUsers 一致', async () => {
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data: [] }));
    const client = new ConsoleClient({ fetchImpl: impl });
    const controller = new AbortController();

    await client.getAdminRuntime(controller.signal);
    assert.equal(calls[0].init.signal, controller.signal);
    await client.listGroups(controller.signal);
    assert.equal(calls[1].init.signal, controller.signal);
    await client.listAdminUsers(controller.signal);
    assert.equal(calls[2].init.signal, controller.signal);
    await client.getAdminSettings();
    assert.equal(calls[3].init.signal, undefined, '不传 signal 保持旧行为');
  });
});

describe('GC-7b：ConsoleClient 新错误码映射', () => {
  async function expectCode(run, status, code) {
    const { impl } = fakeFetch(() => jsonEnvelope(status, { ok: false, error: { code, message: 'boom' } }));
    const client = new ConsoleClient({ fetchImpl: impl });
    await assert.rejects(
      () => run(client),
      (err) => {
        assert.ok(err instanceof ConsoleApiError);
        assert.equal(err.status, status);
        assert.equal(err.code, code);
        return true;
      },
    );
  }

  test('发码限流 / 注册关闭 / API Key 无效 / 测试发信失败 / 原密码错误', async () => {
    await expectCode((c) => c.sendOtp({ email: 'a@b.c', purpose: 'signup' }), 429, 'OTP_COOLDOWN');
    await expectCode((c) => c.signup('a@b.c', 'pw123456'), 403, 'SIGNUP_DISABLED');
    await expectCode((c) => c.getAdminRuntime(), 401, 'INVALID_API_KEY');
    await expectCode((c) => c.sendSmtpTest({ toEmail: 'a@b.c' }), 502, 'SMTP_SEND_FAILED');
    await expectCode((c) => c.changeMyPassword({ currentPassword: 'x', newPassword: 'y' }), 401, 'INVALID_CREDENTIALS');
  });
});

// ---------------------------------------------------------------- GC-7b：ConsoleStore 公开策略 / 配额 / 管理切片

describe('GC-7b：ConsoleStore 公开策略与配额切片', () => {
  test('init 未登录：publicPolicy 同步写入（含验证 / SMTP 策略），quota 为空', () => {
    const store = new ConsoleStore();
    store.init({
      authenticated: false,
      allowSignup: true,
      requireEmailVerification: true,
      smtpConfigured: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 16,
    });
    const s = store.getState();
    assert.equal(s.boot, 'ready');
    assert.equal(s.session, null);
    assert.deepEqual(s.publicPolicy, {
      allowSignup: true,
      requireEmailVerification: true,
      smtpConfigured: false,
      maxNetworksPerUser: 5,
      defaultMaxPeers: 16,
    });
    assert.equal(s.quota, null);
  });

  test('init 登录态：session、quota、publicPolicy 三切片同步写入', () => {
    const store = new ConsoleStore();
    const quota = makeQuota({ usedNetworks: 2 });
    store.init({
      authenticated: true,
      user: TEST_USER,
      quota,
      allowSignup: false,
      requireEmailVerification: false,
      smtpConfigured: true,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    });
    const s = store.getState();
    assert.equal(s.session?.user.id, TEST_USER.id);
    assert.equal(s.quota, quota, 'quota 切片按引用存入');
    assert.deepEqual(s.publicPolicy, {
      allowSignup: false,
      requireEmailVerification: false,
      smtpConfigured: true,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    });
  });

  test('init 缺省字段兜底（启动降级路径只带旧两键）：关闸 + 内置默认 8 台', () => {
    const store = new ConsoleStore();
    store.init({ authenticated: false, allowSignup: false, maxNetworksPerUser: 3 });
    assert.deepEqual(store.getState().publicPolicy, {
      allowSignup: false,
      requireEmailVerification: false,
      smtpConfigured: false,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    });
  });

  test('applySessionPayload（登录/注册响应体）一次写入 session / meta / quota / publicPolicy', () => {
    const store = new ConsoleStore();
    store.init({ authenticated: false, allowSignup: true, requireEmailVerification: true, smtpConfigured: true, maxNetworksPerUser: 5, defaultMaxPeers: 16 });
    const payload = {
      user: TEST_USER,
      quota: makeQuota({ usedNetworks: 2 }),
      ...makePublicPolicy({ allowSignup: true, requireEmailVerification: false, smtpConfigured: true, maxNetworksPerUser: 9, defaultMaxPeers: 32 }),
    };
    store.applySessionPayload(payload);
    const s = store.getState();
    assert.equal(s.session?.user.id, TEST_USER.id);
    assert.deepEqual(s.meta, { allowSignup: true, maxNetworksPerUser: 9 }, 'meta 沿旧两键契约同步');
    assert.equal(s.quota?.usedNetworks, 2);
    assert.equal(s.publicPolicy.requireEmailVerification, false, '登录成功后策略覆盖旧值');
    assert.equal(s.publicPolicy.maxNetworksPerUser, 9);
    assert.equal(s.publicPolicy.defaultMaxPeers, 32);
  });

  test('applyPublicPolicy / applyQuota 独立刷新且不改源对象', () => {
    const state = createInitialState();
    const policy = makePublicPolicy({ maxNetworksPerUser: 7 });
    const withPolicy = applyPublicPolicy(state, policy);
    assert.equal(withPolicy.publicPolicy, policy);
    assert.deepEqual(state.publicPolicy, createInitialState().publicPolicy, '源状态不被原地修改');

    const quota = makeQuota();
    const withQuota = applyQuota(withPolicy, quota);
    assert.equal(withQuota.quota, quota);
    assert.equal(withQuota.publicPolicy, withPolicy.publicPolicy, '配额刷新不碰策略引用');

    const cleared = applyQuota(withQuota, null);
    assert.equal(cleared.quota, null);
    assert.equal(cleared.publicPolicy, withPolicy.publicPolicy);
  });
});

describe('GC-7b：ConsoleStore 管理员切片与引用隔离', () => {
  const netA = 'a'.repeat(16);

  function makeStore() {
    const store = new ConsoleStore();
    store.init({
      authenticated: true,
      user: { ...TEST_USER, role: 'admin' },
      quota: makeQuota(),
      allowSignup: true,
      requireEmailVerification: false,
      smtpConfigured: true,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    });
    store.patchUi({ accountMenuOpen: true, loginEmail: 'a@b.c' });
    store.setNetworks([makeNetworkView(netA, '家里')]);
    const snap = makeSnapshot(netA);
    store.applyTopologySnapshot(snap);
    return { store, snap };
  }

  test('applyAdminRuntime / applyAdminGroups 刷新数据并把 phase 推到 ready，绝不污染 ui/topology/session 引用', () => {
    const { store, snap } = makeStore();
    const before = store.getState();

    store.markAdminLoading('runtime');
    let s = store.getState();
    assert.equal(s.adminLoad.runtime, 'loading');
    assert.equal(s.ui, before.ui, 'loading 标记也不碰 ui 引用');

    const runtime = makeRuntimeStatus();
    store.applyAdminRuntime(runtime);
    s = store.getState();
    assert.equal(s.adminRuntime, runtime);
    assert.equal(s.adminLoad.runtime, 'ready');
    assert.equal(s.adminError.runtime, null);
    assert.equal(s.ui, before.ui);
    assert.equal(s.topology[netA], snap, 'topology 切片引用不变');
    assert.equal(s.networks, before.networks);
    assert.equal(s.session, before.session);
    assert.equal(s.quota, before.quota);

    store.markAdminError('groups', 'boom');
    s = store.getState();
    assert.equal(s.adminLoad.groups, 'error');
    assert.equal(s.adminError.groups, 'boom');

    const groups = [makeGroup('grp_default', { isDefault: true })];
    store.applyAdminGroups(groups);
    s = store.getState();
    assert.equal(s.adminGroups, groups);
    assert.equal(s.adminLoad.groups, 'ready', '成功覆盖旧错误态');
    assert.equal(s.adminError.groups, null);
    assert.equal(s.ui, before.ui);
    assert.equal(s.topology[netA], snap);
  });

  test('applyAdminSettings / applyAdminUsers 写入新形状（含 smtp 与 adminApiKey）并推 ready', () => {
    const { store } = makeStore();
    const settings = makeAdminSettings({
      publicUrl: 'https://gw.example.com',
      smtp: { configured: true, host: 'smtp.local', port: 465, security: 'tls', username: 'mailer', hasPassword: true, fromAddress: 'from@x.y', fromName: 'Mailer', rejectUnauthorized: true },
      adminApiKey: { configured: true, prefix: 'zr_adm_4f9a', createdAt: '2026-01-01T00:00:00.000Z' },
    });
    const users = [makeAdminUserRow('u-9'), makeAdminUserRow('u-10', { role: 'admin' })];
    store.applyAdminSettings(settings);
    store.applyAdminUsers(users);
    const s = store.getState();
    assert.equal(s.adminSettings, settings);
    assert.equal(s.adminSettings.smtp.configured, true);
    assert.equal(s.adminSettings.adminApiKey.prefix, 'zr_adm_4f9a');
    assert.equal(s.adminLoad.settings, 'ready');
    assert.equal(s.adminUsers, users);
    assert.equal(s.adminLoad.users, 'ready');
    assert.equal(s.adminError.users, null);
  });

  test('纯函数 applyAdminRuntime / applyAdminGroups 不改源状态（新增对象返回）', () => {
    const state = createInitialState();
    const runtime = makeRuntimeStatus();
    const withRuntime = applyAdminRuntime(state, runtime);
    assert.equal(state.adminRuntime, null, '源状态不被原地修改');
    assert.equal(withRuntime.adminRuntime, runtime);
    const groups = [makeGroup('g-1')];
    const withGroups = applyAdminGroups(withRuntime, groups);
    assert.deepEqual(withRuntime.adminGroups, [], '中间状态不被原地修改');
    assert.equal(withGroups.adminGroups, groups);
  });

  test('logout 清 quota 与管理员四切片（含加载/错误态）；publicPolicy 与 ui 保留', () => {
    const { store } = makeStore();
    store.applyAdminRuntime(makeRuntimeStatus());
    store.applyAdminGroups([makeGroup('g-1')]);
    store.applyAdminSettings(makeAdminSettings());
    store.applyAdminUsers([makeAdminUserRow('u-9')]);
    const before = store.getState();

    store.logout({ allowSignup: false, maxNetworksPerUser: 3 });
    const s = store.getState();
    assert.equal(s.session, null);
    assert.equal(s.quota, null, '配额是会话数据，登出即清');
    assert.equal(s.adminRuntime, null);
    assert.equal(s.adminSettings, null);
    assert.deepEqual(s.adminGroups, []);
    assert.deepEqual(s.adminUsers, []);
    assert.equal(s.adminTls, null);
    assert.deepEqual(s.adminLoad, { runtime: 'idle', settings: 'idle', groups: 'idle', users: 'idle', tls: 'idle' });
    assert.deepEqual(s.adminError, { runtime: null, settings: null, groups: null, users: null, tls: null });
    assert.equal(s.ui, before.ui, '表单草稿保留（既有契约）');
    assert.deepEqual(s.publicPolicy, before.publicPolicy, '公开策略匿名可见，登出不删');
    assert.deepEqual(s.networks, []);
    assert.deepEqual(s.topology, {});
    assert.deepEqual(s.meta, { allowSignup: false, maxNetworksPerUser: 3 });
  });

  test('clearAdminSlices（切出管理页 / 401）：只清管理切片，session/quota/ui/topology 原样', () => {
    const { store, snap } = makeStore();
    store.applyAdminRuntime(makeRuntimeStatus());
    store.applyAdminGroups([makeGroup('g-1')]);
    store.applyAdminSettings(makeAdminSettings());
    store.applyAdminUsers([makeAdminUserRow('u-9')]);
    store.markAdminError('runtime', 'boom');
    const before = store.getState();

    store.clearAdminSlices();
    const s = store.getState();
    assert.equal(s.adminRuntime, null);
    assert.equal(s.adminSettings, null);
    assert.deepEqual(s.adminGroups, []);
    assert.deepEqual(s.adminUsers, []);
    assert.equal(s.adminTls, null);
    assert.deepEqual(s.adminLoad, { runtime: 'idle', settings: 'idle', groups: 'idle', users: 'idle', tls: 'idle' });
    assert.deepEqual(s.adminError, { runtime: null, settings: null, groups: null, users: null, tls: null });
    assert.equal(s.session, before.session, '会话不动');
    assert.equal(s.quota, before.quota, '配额不动');
    assert.equal(s.ui, before.ui);
    assert.equal(s.topology[netA], snap);
    assert.equal(s.networks, before.networks);
  });

  test('markAdminError 保留旧数据兜底：数据切片不动、错误消息独立记录', () => {
    const { store } = makeStore();
    const users = [makeAdminUserRow('u-9')];
    store.applyAdminUsers(users);

    store.markAdminLoading('users');
    let s = store.getState();
    assert.equal(s.adminLoad.users, 'loading');
    assert.equal(s.adminUsers, users, 'loading 不清数据');

    store.markAdminError('users', 'net down');
    s = store.getState();
    assert.equal(s.adminLoad.users, 'error');
    assert.equal(s.adminError.users, 'net down');
    assert.equal(s.adminUsers, users, '失败保留旧数据供展示兜底');
  });
});

// ---------------------------------------------------------------- GC-10b：grandfathered 词条上移与管理四切片 App 接线后的状态流转

describe('GC-10b：grandfathered 词条与四切片独立失败 / 彻底清理', () => {
  const netA = 'a'.repeat(16);

  /** 管理员会话 + 业务数据已就绪的 store（镜像 GC-7b makeStore） */
  function makeAdminStore() {
    const store = new ConsoleStore();
    store.init({
      authenticated: true,
      user: { ...TEST_USER, role: 'admin' },
      quota: makeQuota(),
      allowSignup: true,
      requireEmailVerification: false,
      smtpConfigured: true,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
    });
    store.patchUi({ accountMenuOpen: true, loginEmail: 'a@b.c' });
    store.setNetworks([makeNetworkView(netA, '家里')]);
    const snap = makeSnapshot(netA);
    store.applyTopologySnapshot(snap);
    return store;
  }

  test('network.grandfatheredPeerCap 中英双语词条齐备（组件内联双语上移词典）', () => {
    assert.ok('network.grandfatheredPeerCap' in LOCALES.zh, 'zh 缺少 network.grandfatheredPeerCap');
    assert.ok('network.grandfatheredPeerCap' in LOCALES.en, 'en 缺少 network.grandfatheredPeerCap');
    assert.equal(
      LOCALES.zh['network.grandfatheredPeerCap'],
      '当前上限来自历史配置，可保持不变或调低，但不能上调超过当前账号上限',
    );
    assert.equal(
      LOCALES.en['network.grandfatheredPeerCap'],
      'This limit comes from an earlier configuration — keep it unchanged or lower it, but it cannot be raised past your account limit',
    );
    assert.ok(translate('zh', 'network.grandfatheredPeerCap').length > 0);
    assert.ok(translate('en', 'network.grandfatheredPeerCap').length > 0);
  });

  test('admin.sliceError 词条中英齐备（四切片刷新失败的非阻塞提示）', () => {
    assert.ok('admin.sliceError' in LOCALES.zh, 'zh 缺少 admin.sliceError');
    assert.ok('admin.sliceError' in LOCALES.en, 'en 缺少 admin.sliceError');
    assert.ok(LOCALES.zh['admin.sliceError'].length > 0);
    assert.ok(LOCALES.en['admin.sliceError'].length > 0);
  });

  test('四张管理切片独立失败：各自 phase=error 且保留旧数据，互不拖累；单张恢复不影响其余错误态', () => {
    const store = makeAdminStore();
    const runtime = makeRuntimeStatus();
    const settings = makeAdminSettings();
    const groups = [makeGroup('grp_default', { isDefault: true })];
    const users = [makeAdminUserRow('u-9')];
    store.applyAdminRuntime(runtime);
    store.applyAdminSettings(settings);
    store.applyAdminGroups(groups);
    store.applyAdminUsers(users);
    const before = store.getState();

    // 四张切片相继失败：数据切片全部保留旧值，加载/错误态各自独立记录
    store.markAdminError('runtime', 'rt-down');
    store.markAdminError('settings', 'st-down');
    store.markAdminError('groups', 'gr-down');
    store.markAdminError('users', 'us-down');
    store.markAdminError('tls', 'tls-down');
    let s = store.getState();
    assert.equal(s.adminRuntime, runtime, 'runtime 失败保留旧数据');
    assert.equal(s.adminSettings, settings, 'settings 失败保留旧数据');
    assert.equal(s.adminGroups, groups, 'groups 失败保留旧数据');
    assert.equal(s.adminUsers, users, 'users 失败保留旧数据');
    assert.deepEqual(s.adminLoad, { runtime: 'error', settings: 'error', groups: 'error', users: 'error', tls: 'error' });
    assert.deepEqual(s.adminError, { runtime: 'rt-down', settings: 'st-down', groups: 'gr-down', users: 'us-down', tls: 'tls-down' });
    assert.equal(s.ui, before.ui, '错误态不碰 ui 引用');
    assert.equal(s.networks, before.networks, '错误态不碰 networks 引用');

    // 单张恢复（面板补拍成功）：只推自己回 ready 并清错误，其余切片错误态保留
    const groups2 = [makeGroup('grp_vip')];
    store.applyAdminGroups(groups2);
    s = store.getState();
    assert.equal(s.adminGroups, groups2);
    assert.equal(s.adminLoad.groups, 'ready', '恢复的切片推回 ready');
    assert.equal(s.adminError.groups, null);
    assert.equal(s.adminLoad.users, 'error', '其余切片错误态不受影响');
    assert.equal(s.adminError.users, 'us-down');
    assert.equal(s.adminUsers, users, '其余切片数据不受影响');
  });

  test('clearAdminSlices 在四切片全失败态下彻底清空管理态，session/quota/ui/networks/topology 原样', () => {
    const store = makeAdminStore();
    store.applyAdminRuntime(makeRuntimeStatus());
    store.applyAdminSettings(makeAdminSettings());
    store.applyAdminGroups([makeGroup('grp_default', { isDefault: true })]);
    store.applyAdminUsers([makeAdminUserRow('u-9')]);
    store.markAdminError('runtime', 'rt-down');
    store.markAdminError('settings', 'st-down');
    store.markAdminError('groups', 'gr-down');
    store.markAdminError('users', 'us-down');
    store.markAdminError('tls', 'tls-down');
    const before = store.getState();

    // App 侧切出管理视图 / 任一管理请求 401 的统一清场路径
    store.clearAdminSlices();
    const s = store.getState();
    assert.equal(s.adminRuntime, null);
    assert.equal(s.adminSettings, null);
    assert.deepEqual(s.adminGroups, []);
    assert.deepEqual(s.adminUsers, []);
    assert.equal(s.adminTls, null);
    assert.deepEqual(s.adminLoad, { runtime: 'idle', settings: 'idle', groups: 'idle', users: 'idle', tls: 'idle' });
    assert.deepEqual(s.adminError, { runtime: null, settings: null, groups: null, users: null, tls: null });
    assert.equal(s.session, before.session, '会话不动');
    assert.equal(s.quota, before.quota, '配额不动');
    assert.equal(s.ui, before.ui, 'ui（菜单/弹窗/草稿）引用原样');
    assert.equal(s.networks, before.networks, 'networks 引用原样');
    assert.ok(s.topology[netA] !== undefined, 'topology 切片原样');
  });
});

// ---------------------------------------------------------------- GT-4：原生 TLS 词典、Store 切片与 ConsoleClient 方法

function makeAdminTlsView(overrides = {}) {
  return {
    enabled: true,
    tlsActive: true,
    certDirConfigured: true,
    certDirWritable: true,
    certFile: 'fullchain.pem',
    keyFile: 'privkey.pem',
    availableFiles: [
      { name: 'fullchain.pem', kind: 'cert', sizeBytes: 1200, updatedAt: '2026-11-15T00:00:00.000Z' },
      { name: 'privkey.pem', kind: 'key', sizeBytes: 1700, updatedAt: '2026-11-15T00:00:00.000Z' },
    ],
    activeCert: {
      subject: 'CN=gw.example.com',
      issuer: 'CN=Let’s Encrypt',
      san: ['gw.example.com'],
      validFrom: '2026-11-01T00:00:00.000Z',
      validTo: '2027-02-01T00:00:00.000Z',
      fingerprint256: 'AA:BB:CC:DD',
      expired: false,
      expiringSoon: false,
    },
    lastReloadAt: '2026-11-15T00:00:00.000Z',
    lastReloadError: null,
    ...overrides,
  };
}

describe('GT-4：TLS 词典、Store 状态隔离与 ConsoleClient 方法', () => {
  test('TLS 词条与 error.tls* 中英双语齐备且带 {n} 插值', () => {
    const keys = [
      'admin.tlsStatus',
      'admin.tlsStateOn',
      'admin.tlsStateOff',
      'admin.advisoryTlsCertExpiringSoon',
      'admin.advisoryTlsCertExpired',
      'admin.advisoryTlsReloadFailed',
      'admin.tlsSectionTitle',
      'admin.tlsSelectFormTitle',
      'admin.tlsUploadFormTitle',
      'admin.tlsSwitchHttpsBanner',
      'admin.tlsSwitchHttpsCta',
      'error.tlsInvalidFilename',
      'error.tlsCertDirReadonly',
      'error.tlsCertMissing',
      'error.tlsKeyMissing',
      'error.tlsCertInvalid',
      'error.tlsKeyEncrypted',
      'error.tlsCertKeyMismatch',
    ];
    for (const k of keys) {
      assert.ok(k in LOCALES.zh && LOCALES.zh[k].length > 0, `zh 缺少 ${k}`);
      assert.ok(k in LOCALES.en && LOCALES.en[k].length > 0, `en 缺少 ${k}`);
    }
    assert.match(translate('zh', 'admin.tlsDaysLeft', { n: 7 }), /7/);
    assert.match(translate('en', 'admin.tlsDaysLeft', { n: 7 }), /7/);
  });

  test('applyAdminTls 与 runtime TLS 警告保持引用隔离并随 logout/clearAdminSlices 清空', () => {
    const store = new ConsoleStore();
    store.init({
      authenticated: true,
      allowSignup: false,
      requireEmailVerification: false,
      smtpConfigured: false,
      maxNetworksPerUser: 3,
      defaultMaxPeers: 8,
      user: { id: 'admin-1', email: 'admin@local', role: 'admin', emailVerifiedAt: null },
      quota: {
        groupId: 'grp_default',
        assignedGroupId: 'grp_default',
        groupCode: 'default',
        groupName: 'Default',
        groupExpiresAt: null,
        isExpiredFallback: false,
        maxNetworks: null,
        maxPeersPerNetwork: 8,
        relayRateKbps: 4096,
        monthlyRelayQuotaBytes: null,
        usedNetworks: 0,
        usedMonthlyRelayBytes: 0,
      },
    });
    const before = store.getState();

    const rt = makeRuntimeStatus({
      tlsEnabled: true,
      securityWarnings: ['TLS_CERT_EXPIRING_SOON', 'TLS_RELOAD_FAILED'],
    });
    const tlsView = makeAdminTlsView();
    store.applyAdminRuntime(rt);
    store.applyAdminTls(tlsView);

    const s = store.getState();
    assert.equal(s.adminRuntime.tlsEnabled, true);
    assert.deepEqual(s.adminRuntime.securityWarnings, ['TLS_CERT_EXPIRING_SOON', 'TLS_RELOAD_FAILED']);
    assert.equal(s.adminTls, tlsView);
    assert.equal(s.adminLoad.tls, 'ready');
    assert.equal(s.adminError.tls, null);
    assert.equal(s.ui, before.ui, 'applyAdminTls 不污染 ui 引用');
    assert.equal(s.networks, before.networks, 'applyAdminTls 不污染 networks 引用');
    assert.equal(s.topology, before.topology, 'applyAdminTls 不污染 topology 引用');

    store.clearAdminSlices();
    assert.equal(store.getState().adminTls, null);
    assert.equal(store.getState().adminLoad.tls, 'idle');

    store.applyAdminTls(tlsView);
    store.logout({ allowSignup: false, maxNetworksPerUser: 3 });
    assert.equal(store.getState().adminTls, null);
    assert.equal(store.getState().adminLoad.tls, 'idle');
  });

  test('ConsoleClient 四个 TLS 方法与 TLS_* 错误码解包', async () => {
    const calls = [];
    const tlsView = makeAdminTlsView();
    const customFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body) : undefined });
      if (url.endsWith('/api/v1/admin/tls/certificate') && calls.length === 2) {
        return jsonEnvelope(400, { ok: false, error: { code: 'TLS_KEY_ENCRYPTED', message: 'encrypted' } });
      }
      return jsonEnvelope(200, {
        ok: true,
        data: { ...tlsView, suggestedHttpsUrl: 'https://gw.example.com:19393/' },
      });
    };

    const client = new ConsoleClient({ fetchImpl: customFetch });
    const status = await client.getAdminTls();
    assert.equal(status.certFile, 'fullchain.pem');

    await assert.rejects(
      () => client.uploadAdminTlsCertificate({ certPem: 'C', keyPem: 'K', enableTls: true }),
      (err) => err instanceof ConsoleApiError && err.code === 'TLS_KEY_ENCRYPTED',
    );

    const patched = await client.updateAdminTls({ enabled: true, certFile: 'alt.pem', keyFile: 'alt.key' });
    assert.equal(patched.suggestedHttpsUrl, 'https://gw.example.com:19393/');
    const reloaded = await client.reloadAdminTls();
    assert.equal(reloaded.tlsActive, true);

    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].url, '/api/v1/admin/tls');
    assert.equal(calls[1].method, 'PUT');
    assert.equal(calls[1].url, '/api/v1/admin/tls/certificate');
    assert.deepEqual(calls[1].body, { certPem: 'C', keyPem: 'K', enableTls: true });
    assert.equal(calls[2].method, 'PATCH');
    assert.equal(calls[2].url, '/api/v1/admin/tls');
    assert.deepEqual(calls[2].body, { enabled: true, certFile: 'alt.pem', keyFile: 'alt.key' });
    assert.equal(calls[3].method, 'POST');
    assert.equal(calls[3].url, '/api/v1/admin/tls/reload');
  });
});

describe('PAS-2：manual 无口令格式化', () => {
  test('maskInviteUri 与 buildHeadlessJoinCommand 对 manual 无 # 链接不加多余掩码后缀', () => {
    const manualUri = 'zr-net://gw.local:19393/0123456789abcdef';
    assert.equal(maskInviteUri(manualUri), manualUri);
    assert.equal(buildHeadlessJoinCommand(manualUri), `dsh-zen-remote setup --role peer --invite "${manualUri}"`);
  });
});

describe('T5：双向直连归并（resolvePairLink / summarizeNetworkPairs / summarizeMemberConnections）', () => {
  test('resolvePairLink：一侧直连 + 对侧中转/未报 → relay 且延迟清空；blocked 最高优先', () => {
    const a = makeMember('aaaa', 'authorized');
    const b = makeMember('bbbb', 'authorized');

    const oneSided = resolvePairLink(a, b, [{ srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 5, liveRelayKbps: 12 }]);
    assert.equal(oneSided.state, 'relay');
    assert.deepEqual(oneSided.rttMsValues, []);
    assert.equal(oneSided.relayKbps, 12);

    const asymmetric = resolvePairLink(a, b, [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'p2p', rttMs: 30, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'relay', rttMs: null, liveRelayKbps: 20 },
    ]);
    assert.equal(asymmetric.state, 'relay');
    assert.deepEqual(asymmetric.rttMsValues, []);
    assert.equal(asymmetric.relayKbps, 20);

    const biLan = resolvePairLink(a, b, [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 10, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'lan', rttMs: 14, liveRelayKbps: 0 },
    ]);
    assert.equal(biLan.state, 'lan');
    assert.deepEqual(biLan.rttMsValues, [10, 14]);

    const mixedDirect = resolvePairLink(a, b, [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 10, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'p2p', rttMs: 42, liveRelayKbps: 0 },
    ]);
    assert.equal(mixedDirect.state, 'direct');
    assert.deepEqual(mixedDirect.rttMsValues, [10, 42]);

    const blockedOverLan = resolvePairLink(a, b, [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 5, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'blocked', rttMs: null, liveRelayKbps: 0 },
    ]);
    assert.equal(blockedOverLan.state, 'blocked');
    assert.deepEqual(blockedOverLan.rttMsValues, []);
  });

  test('summarizeNetworkPairs 与 summarizeMemberConnections：全直连残留 liveRelayKbps>0 不出中转；单侧直连两边一致计中转', () => {
    const a = makeMember('aaaa', 'authorized', { liveRelayKbps: 18 }); // 5s 滑窗残余速率
    const b = makeMember('bbbb', 'authorized', { liveRelayKbps: 12 });
    const c = makeMember('cccc', 'authorized', { online: false });

    // 1. 全双向直连：liveRelayKbps>0 残余时 relay 必须为 0
    const directLinks = [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 10, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'p2p', rttMs: 15, liveRelayKbps: 0 },
      { srcNodeId: 'aaaa', peerNodeId: 'cccc', path: 'relay', rttMs: null, liveRelayKbps: 0 }, // c 离线：不计入
    ];
    assert.deepEqual(summarizeNetworkPairs([a, b, c], directLinks), { total: 1, direct: 1 });
    assert.deepEqual(summarizeMemberConnections(a, [a, b, c], directLinks), {
      direct: 1,
      relay: 0,
      blocked: 0,
      latency: '10–15 ms',
    });
    assert.deepEqual(summarizeMemberConnections(c, [a, b, c], directLinks), {
      direct: 0,
      relay: 0,
      blocked: 0,
      latency: '—',
    });

    // 2. 单侧直连 + 对侧中转：概览 direct=0，双端设备行都显示 relay=1、latency='—'
    const splitLinks = [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'p2p', rttMs: 25, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'relay', rttMs: null, liveRelayKbps: 16 },
    ];
    assert.deepEqual(summarizeNetworkPairs([a, b], splitLinks), { total: 1, direct: 0 });
    assert.deepEqual(summarizeMemberConnections(a, [a, b], splitLinks), {
      direct: 0,
      relay: 1,
      blocked: 0,
      latency: '—',
    });
    assert.deepEqual(summarizeMemberConnections(b, [a, b], splitLinks), {
      direct: 0,
      relay: 1,
      blocked: 0,
      latency: '—',
    });

    // 3. blocked 最高优先
    const blockedLinks = [
      { srcNodeId: 'aaaa', peerNodeId: 'bbbb', path: 'lan', rttMs: 8, liveRelayKbps: 0 },
      { srcNodeId: 'bbbb', peerNodeId: 'aaaa', path: 'blocked', rttMs: null, liveRelayKbps: 0 },
    ];
    assert.deepEqual(summarizeNetworkPairs([a, b], blockedLinks), { total: 1, direct: 0 });
    assert.deepEqual(summarizeMemberConnections(a, [a, b], blockedLinks), {
      direct: 0,
      relay: 0,
      blocked: 1,
      latency: '—',
    });
  });
});

describe('T5 ConsoleClient 更新接口与插件版本提示判定', () => {
  test('ConsoleClient getAdminUpdate / checkAdminUpdate / applyAdminUpdate / dismissUpdateRollback', async () => {
    const view = {
      currentVersion: '0.2.0',
      baseVersion: '0.2.0',
      activeSource: 'base',
      supervisorManaged: true,
      autoUpdateEnabled: true,
      updateAvailable: true,
      latestVersion: '0.3.0',
      latestPluginVersion: '2.6.0',
      compatibility: 'compatible',
      offlinePeerRecommendedVersion: null,
      rollbackReason: null,
      lastCheckedAt: '2026-11-18T00:00:00.000Z',
      lastCheckError: null,
      incompatibilityReason: null,
      notesSummary: 'fix',
      hasOfficialDigest: true,
      lastRollback: null,
      upgradeCommand: 'docker compose pull && docker compose up -d',
    };
    const { calls, impl } = fakeFetch((url) =>
      jsonEnvelope(200, {
        ok: true,
        data: url === '/api/v1/admin/update/apply' ? { accepted: true, status: 'restarting', version: '0.3.0' } : view,
      }),
    );
    const client = new ConsoleClient({ fetchImpl: impl });
    assert.deepEqual(await client.getAdminUpdate(), view);
    assert.deepEqual(await client.checkAdminUpdate(), view);
    assert.deepEqual(await client.applyAdminUpdate(), { accepted: true, status: 'restarting', version: '0.3.0' });
    assert.deepEqual(await client.dismissUpdateRollback(), view);
    assert.deepEqual(
      calls.map((c) => `${c.init.method} ${c.url}`),
      [
        'GET /api/v1/admin/update',
        'POST /api/v1/admin/update/check',
        'POST /api/v1/admin/update/apply',
        'POST /api/v1/admin/update/dismiss-rollback',
      ],
    );
  });

  test('highestPluginVersion 与 isMemberPluginOutdated 判定旧版插件温和提示徽标', () => {
    const m1 = makeMember('aaaa', 'authorized', { pluginVersion: '2.5.0' });
    const m2 = makeMember('bbbb', 'authorized', { pluginVersion: '2.6.0' });
    const mLegacy = makeMember('cccc', 'authorized', { pluginVersion: null });
    assert.equal(highestPluginVersion([m1, m2, mLegacy]), '2.6.0');
    assert.equal(highestPluginVersion([m1, mLegacy], '2.7.0'), '2.7.0');
    assert.equal(highestPluginVersion([mLegacy]), null);
    assert.equal(isMemberPluginOutdated(m1.pluginVersion, '2.6.0'), true);
    assert.equal(isMemberPluginOutdated(m2.pluginVersion, '2.6.0'), false);
    assert.equal(isMemberPluginOutdated(mLegacy.pluginVersion, '2.6.0'), false);
    assert.equal(isMemberPluginOutdated('2.7.0-beta.1', '2.7.0'), true);
  });

  test('Slice 2 ConsoleClient updateAdminSettings supports forceRelay and locales expose admin.forceRelay', async () => {
    assert.ok('admin.forceRelay' in LOCALES.zh, 'zh locale must include admin.forceRelay');
    assert.ok('admin.forceRelay' in LOCALES.en, 'en locale must include admin.forceRelay');
    assert.ok('admin.forceRelayHint' in LOCALES.zh, 'zh locale must include admin.forceRelayHint');
    assert.ok('admin.forceRelayHint' in LOCALES.en, 'en locale must include admin.forceRelayHint');
    const patchedView = makeAdminSettings({ forceRelay: true });
    const { calls, impl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data: patchedView }));
    const client = new ConsoleClient({ fetchImpl: impl });
    const res = await client.updateAdminSettings({ forceRelay: true });
    assert.equal(res.forceRelay, true);
    assert.equal(JSON.parse(calls[0].init.body).forceRelay, true);
  });

  test('Slice 3 AdminAdvancedSettings helpers, ConsoleClient fallback, and i18n keys', async () => {
    const requiredKeys = [
      'admin.tabAdvanced',
      'admin.advSectionGateway',
      'admin.advSectionWindow',
      'admin.advSectionSwitch',
      'admin.advResetDefaults',
      'admin.advResetConfirm',
      'admin.advErrPongGtPing',
      'admin.advErrP2pWindowOrder',
      'admin.advErrRelayWindowOrder',
      'admin.advErrHoldOrder',
    ];
    for (const k of requiredKeys) {
      assert.ok(k in LOCALES.zh, `zh missing ${k}`);
      assert.ok(k in LOCALES.en, `en missing ${k}`);
    }
    for (const field of [
      ...Object.keys(DEFAULT_WEB_ADVANCED_TUNING.gateway),
      ...Object.keys(DEFAULT_WEB_ADVANCED_TUNING.peer),
    ]) {
      assert.ok(`admin.adv.${field}.label` in LOCALES.zh, `zh missing label for ${field}`);
      assert.ok(`admin.adv.${field}.hint` in LOCALES.zh, `zh missing hint for ${field}`);
      assert.ok(`admin.adv.${field}.label` in LOCALES.en, `en missing label for ${field}`);
      assert.ok(`admin.adv.${field}.hint` in LOCALES.en, `en missing hint for ${field}`);
    }

    // Legacy server omitting advancedTuning falls back cleanly to defaults
    const legacyPayload = makeAdminSettings();
    delete legacyPayload.advancedTuning;
    const { impl: legacyImpl } = fakeFetch(() => jsonEnvelope(200, { ok: true, data: legacyPayload }));
    const legacyClient = new ConsoleClient({ fetchImpl: legacyImpl });
    const loaded = await legacyClient.getAdminSettings();
    assert.deepEqual(loaded.advancedTuning, DEFAULT_WEB_ADVANCED_TUNING);

    // Draft validation & dirty-diff builder
    const baseline = makeAdminSettings();
    const draft = createAdvancedTuningDraft(baseline);
    assert.deepEqual(buildAdvancedTuningPatch(baseline, draft), { ok: true, patch: null });

    const dirty = {
      ...draft,
      forceRelay: true,
      gateway: { ...draft.gateway, maxPreAuthPerIp: '24' },
      peer: { ...draft.peer, directPromoteRatio: '0.725' },
    };
    const patchRes = buildAdvancedTuningPatch(baseline, dirty);
    assert.deepEqual(patchRes, {
      ok: true,
      patch: {
        forceRelay: true,
        advancedTuning: {
          gateway: { maxPreAuthPerIp: 24 },
          peer: { directPromoteRatio: 0.73 },
        },
      },
    });

    // Invalid range & cross-field validations
    const badRange = validateAdvancedTuningDraft({
      ...draft,
      gateway: { ...draft.gateway, maxSseStreamsPerUser: '99' },
    });
    assert.equal(badRange.ok, false);
    assert.equal(badRange.errorKey, 'admin.advErrInvalidInt');

    const badPing = validateAdvancedTuningDraft({
      ...draft,
      gateway: { ...draft.gateway, wsPingIntervalMs: '15000', wsPongTimeoutMs: '15000' },
    });
    assert.equal(badPing.ok, false);
    assert.equal(badPing.errorKey, 'admin.advErrPongGtPing');

    const badP2p = validateAdvancedTuningDraft({
      ...draft,
      peer: { ...draft.peer, p2pWindowMin: '80' },
    });
    assert.equal(badP2p.ok, false);
    assert.equal(badP2p.errorKey, 'admin.advErrP2pWindowOrder');

    const badRelayWin = validateAdvancedTuningDraft({
      ...draft,
      peer: { ...draft.peer, relayWindowMax: '128' },
    });
    assert.equal(badRelayWin.ok, false);
    assert.equal(badRelayWin.errorKey, 'admin.advErrRelayWindowOrder');

    const badHold = validateAdvancedTuningDraft({
      ...draft,
      peer: { ...draft.peer, relayHoldBaseMs: '60000', relayHoldMaxMs: '40000' },
    });
    assert.equal(badHold.ok, false);
    assert.equal(badHold.errorKey, 'admin.advErrHoldOrder');
  });
});

// ---------------------------------------------------------------- UX 门禁：失效邀请提示与隐藏用户组/限速

describe('UX invariants: on-demand short-lived invite & hidden user-group/speed-limit exposures', () => {
  const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  function stripComments(_filePath, source) {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, source);
    const chars = source.split('');
    let token = scanner.scan();
    while (token !== ts.SyntaxKind.EndOfFileToken) {
      if (token === ts.SyntaxKind.SingleLineCommentTrivia || token === ts.SyntaxKind.MultiLineCommentTrivia) {
        for (let i = scanner.getTokenStart(); i < scanner.getTokenEnd(); i++) {
          if (chars[i] !== '\n') chars[i] = ' ';
        }
      }
      token = scanner.scan();
    }
    return chars.join('');
  }

  test('on-demand invite locale keys exist in both zh and en and are non-empty', () => {
    const keys = [
      'network.inviteEmpty',
      'network.inviteEmptyHint',
      'network.generateInviteLink',
      'network.generatingInviteLink',
      'network.regenerateInviteLink',
      'toast.inviteGenerated',
    ];
    for (const key of keys) {
      assert.equal(typeof LOCALES.zh[key], 'string', `zh missing ${key}`);
      assert.equal(typeof LOCALES.en[key], 'string', `en missing ${key}`);
      assert.ok(LOCALES.zh[key].trim().length > 0, `zh['${key}'] must be non-empty`);
      assert.ok(LOCALES.en[key].trim().length > 0, `en['${key}'] must be non-empty`);
    }
  });

  test('no user-group or speed-limit wording in user-facing locales', () => {
    const adminOnlyErrorKeys = new Set([
      'error.cannotDeleteDefaultGroup',
      'error.groupInUse',
      'error.duplicateGroupCode',
    ]);
    const forbiddenPattern = /用户组|默认组|限速|user group|default group|group limit|your group|group's|speed limit|relay limit/i;
    const offenders = [];

    for (const [localeName, dict] of Object.entries(LOCALES)) {
      for (const [key, value] of Object.entries(dict)) {
        if (key.startsWith('admin.') || adminOnlyErrorKeys.has(key)) continue;
        if (forbiddenPattern.test(value)) {
          offenders.push(`${localeName}.${key}: ${value}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('no user-group or speed-limit rendering in user-facing components', () => {
    const userFacingFiles = [
      'src/web/components/AccountSettingsModal.tsx',
      'src/web/components/NetworkView.tsx',
      'src/web/components/TopBar.tsx',
      'src/web/components/DeviceDetail.tsx',
      'src/web/components/LoginView.tsx',
      'src/web/App.tsx',
    ];
    const forbiddenSymbols = [
      'QuotaSummarySection',
      'groupName',
      'relayRateKbps',
      'groupRateCap',
      'perDeviceRelayLimit',
      'account.groupLabel',
      'accountSettings.myGroup',
    ];
    const offenders = [];

    for (const rel of userFacingFiles) {
      const abs = path.join(gatewayRoot, rel);
      const code = stripComments(abs, fs.readFileSync(abs, 'utf8'));
      for (const sym of forbiddenSymbols) {
        if (code.includes(sym)) {
          offenders.push(`${rel} contains ${sym}`);
        }
      }
    }
    assert.deepEqual(offenders, []);
  });

  test('NetworkView keeps expired/empty invite calm (no alert chrome) and disables copy and split-copy when inactive', () => {
    const abs = path.join(gatewayRoot, 'src/web/components/NetworkView.tsx');
    const code = stripComments(abs, fs.readFileSync(abs, 'utf8'));
    assert.ok(!code.includes('invite-expired-alert'), 'must not render .invite-expired-alert banner');
    assert.ok(!code.includes('role="alert"'), 'must not render role="alert" for expired invites');
    assert.ok(code.includes('resolveInviteLinkState'), 'NetworkView must derive invite state from resolveInviteLinkState');
    assert.ok(code.includes('handleGenerateInvite'), 'missing in-place generate invite handler');
    assert.ok(code.includes('onGenerateInvite ?? onRotateInviteKey'), 'generate handler must call onGenerateInvite or onRotateInviteKey');
    assert.ok(code.includes('invite-parts-summary is-disabled'), 'split-copy trigger must render disabled state when inactive');
    assert.ok(code.includes('<span className="invite-placeholder">'), 'inactive invite box must show neutral placeholder');
    assert.ok(
      !code.includes("dialog: 'network-settings', confirmTarget: 'rotate-key'"),
      'invite generation must not redirect to settings confirm modal',
    );
  });

  test('TopBar and LoginView runtime ARIA & keyboard navigation (Tab close, Home/End, roving tabIndex, menuitemcheckbox, zero dangling aria-controls)', async () => {
    const reactPkg = await import('react');
    const React = reactPkg.default ?? reactPkg;
    const jsxRuntime = await import('react/jsx-runtime');
    const { renderToStaticMarkup } = await import('react-dom/server');

    const loadWebComponent = (relPath, overrides = {}) => {
      const abs = path.join(gatewayRoot, relPath);
      const source = fs.readFileSync(abs, 'utf8');
      const transpiled = ts.transpileModule(source, {
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
        fileName: abs,
      }).outputText;

      const cache = new Map();
      const localRequire = (spec) => {
        if (spec === 'react') return overrides.react ?? React;
        if (spec === 'react/jsx-runtime') return overrides.jsxRuntime ?? jsxRuntime;
        if (spec in overrides) return overrides[spec];
        if (spec.startsWith('.')) {
          const resolvedDir = path.dirname(abs);
          const candidateTsx = path.resolve(resolvedDir, `${spec}.tsx`);
          const candidateTs = path.resolve(resolvedDir, `${spec}.ts`);
          const target = fs.existsSync(candidateTsx) ? candidateTsx : candidateTs;
          if (cache.has(target)) return cache.get(target);
          const mod = loadWebComponent(path.relative(gatewayRoot, target), overrides);
          cache.set(target, mod);
          return mod;
        }
        throw new Error(`Unexpected import in web component test: ${spec}`);
      };

      const mod = { exports: {} };
      new Function('require', 'module', 'exports', transpiled)(localRequire, mod, mod.exports);
      return mod.exports;
    };

    const assertNoDanglingAriaControlsHtml = (html, label) => {
      const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
      const controls = [...html.matchAll(/\baria-controls="([^"]+)"/g)].map((m) => m[1]);
      for (const target of controls) {
        assert.ok(ids.has(target), `${label}: dangling aria-controls="${target}"`);
      }
      return { ids, controls };
    };

    const t = (key, vars) => translate('en', key, vars);

    // 1. LoginView: zero dangling aria-controls in both login and signup modes
    const { LoginView } = loadWebComponent('src/web/components/LoginView.tsx');
    const makeLoginProps = (loginMode) => ({
      t,
      locale: 'en',
      theme: 'light',
      onToggleLocale: () => {},
      onToggleTheme: () => {},
      meta: { allowSignup: true, maxNetworksPerUser: 4 },
      policy: { allowSignup: true, requireEmailVerification: false, smtpConfigured: false },
      busy: false,
      errorKey: null,
      ui: {
        loginMode,
        loginEmail: 'user@example.com',
        loginPassword: '',
        networkSwitcherOpen: false,
        accountMenuOpen: false,
        dialog: null,
      },
      onUi: () => {},
      onSubmit: async () => true,
      onSendOtp: async () => null,
      onDismissError: () => {},
    });

    const prevWindow = globalThis.window;
    globalThis.window = { location: { search: '' } };
    let loginHtml;
    let signupHtml;
    try {
      loginHtml = renderToStaticMarkup(React.createElement(LoginView, makeLoginProps('login')));
      signupHtml = renderToStaticMarkup(React.createElement(LoginView, makeLoginProps('signup')));
    } finally {
      globalThis.window = prevWindow;
    }
    const loginCheck = assertNoDanglingAriaControlsHtml(loginHtml, 'LoginView login mode');
    assert.deepEqual(loginCheck.controls, ['login-panel-login']);
    assert.ok(loginHtml.includes('id="login-panel-login"'));
    assert.ok(!loginHtml.includes('aria-controls="login-panel-signup"'));

    const signupCheck = assertNoDanglingAriaControlsHtml(signupHtml, 'LoginView signup mode');
    assert.deepEqual(signupCheck.controls, ['login-panel-signup']);
    assert.ok(signupHtml.includes('id="login-panel-signup"'));
    assert.ok(!signupHtml.includes('aria-controls="login-panel-login"'));

    // 2. TopBar markup checks (closed, network menu open, account menu open)
    const { TopBar } = loadWebComponent('src/web/components/TopBar.tsx');
    const baseTopBarProps = {
      t,
      user: { id: 'u1', email: 'admin@example.com', role: 'admin', disabled: false, createdAt: 0 },
      quota: { usedNetworks: 1, maxNetworks: 1, maxPeersPerNetwork: 8, isExpiredFallback: false },
      networks: [
        { id: 'n1', name: 'Home', maxPeers: 8, admissionMode: 'manual', peerCount: 2, onlineCount: 1, pendingCount: 0 },
        { id: 'n2', name: 'Office', maxPeers: 8, admissionMode: 'both', peerCount: 3, onlineCount: 2, pendingCount: 0 },
      ],
      topology: {},
      selectedNetworkId: 'n1',
      onSelectNetwork: () => {},
      onCreateNetwork: () => {},
      onGoHome: () => {},
      view: 'networks',
      onChangeView: () => {},
      theme: 'dark',
      onToggleTheme: () => {},
      onToggleLocale: () => {},
      onLogout: () => {},
      onOpenAccountSettings: () => {},
      ui: {
        loginMode: 'login',
        loginEmail: '',
        loginPassword: '',
        networkSwitcherOpen: false,
        accountMenuOpen: false,
        dialog: null,
      },
      onUi: () => {},
    };

    const closedHtml = renderToStaticMarkup(React.createElement(TopBar, baseTopBarProps));
    const closedCheck = assertNoDanglingAriaControlsHtml(closedHtml, 'TopBar closed');
    assert.deepEqual(closedCheck.controls, [], 'closed TopBar triggers must not emit dangling aria-controls');

    const switcherHtml = renderToStaticMarkup(
      React.createElement(TopBar, {
        ...baseTopBarProps,
        ui: { ...baseTopBarProps.ui, networkSwitcherOpen: true },
      }),
    );
    const switcherCheck = assertNoDanglingAriaControlsHtml(switcherHtml, 'TopBar switcher open');
    assert.deepEqual(switcherCheck.controls, ['topbar-network-menu']);
    assert.ok(switcherHtml.includes('id="topbar-network-menu"'));
    assert.ok(switcherHtml.includes('aria-label="Switch network"'));
    assert.ok(switcherHtml.includes('class="menu-sep" role="separator"'));
    assert.ok(!switcherHtml.includes('class="menu-sep" aria-hidden="true"'));
    const switcherMenuItems = [...switcherHtml.matchAll(/<button[^>]*data-menu-item[^>]*>/g)].map((m) => m[0]);
    assert.equal(switcherMenuItems.length, 3);
    for (const btn of switcherMenuItems) {
      assert.ok(btn.includes('tabindex="-1"'), `expected roving tabIndex=-1 on menu item: ${btn}`);
    }

    const accountHtml = renderToStaticMarkup(
      React.createElement(TopBar, {
        ...baseTopBarProps,
        ui: { ...baseTopBarProps.ui, accountMenuOpen: true },
      }),
    );
    const accountCheck = assertNoDanglingAriaControlsHtml(accountHtml, 'TopBar account open');
    assert.deepEqual(accountCheck.controls, ['topbar-account-menu']);
    assert.ok(accountHtml.includes('id="topbar-account-menu"'));
    assert.ok(accountHtml.includes('aria-label="Account menu"'));
    assert.ok(accountHtml.includes('class="account-identity" role="presentation"'));
    assert.ok(accountHtml.includes('role="menuitemcheckbox" aria-checked="true" tabindex="-1"'));
    assert.ok(!accountHtml.includes('class="menu-sep" aria-hidden="true"'));

    // 3. TopBar runtime keyboard behavior: ArrowDown/ArrowUp/Home/End (skipping disabled), Escape, Tab/Shift+Tab.
    // The hook stub executes effect callbacks so the open-menu initial focus effect (and every
    // close path) is exercised for real instead of being swallowed.
    const prevDocument = globalThis.document;
    const prevHTMLElement = globalThis.HTMLElement;
    class FakeHTMLElement {
      constructor(name, disabled = false) {
        this.name = name;
        this.disabled = disabled;
        this.focusedCount = 0;
      }
      focus() {
        this.focusedCount += 1;
        globalThis.document.activeElement = this;
      }
    }
    const triggerEl = new FakeHTMLElement('trigger');
    const item0 = new FakeHTMLElement('Home');
    const item1 = new FakeHTMLElement('Office');
    const item2Disabled = new FakeHTMLElement('Create', true);
    const fakeMenuEl = {
      querySelectorAll(sel) {
        assert.equal(sel, '[data-menu-item]:not([disabled])');
        return [item0, item1, item2Disabled].filter((el) => !el.disabled);
      },
    };
    let activeHooks = null;
    const hookReact = {
      useRef(init) { return activeHooks.useRef(init); },
      useCallback(fn) { return activeHooks.useCallback(fn); },
      useEffect(fn, deps) { return activeHooks.useEffect(fn, deps); },
    };
    const { TopBar: TopBarInteractive } = loadWebComponent('src/web/components/TopBar.tsx', {
      react: hookReact,
      jsxRuntime: {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props }),
        Fragment: Symbol('Fragment'),
      },
    });
    const collect = (node, pred, out = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return out;
      if (Array.isArray(node)) {
        for (const c of node) collect(c, pred, out);
        return out;
      }
      if (pred(node)) out.push(node);
      if (node.props?.children !== undefined) collect(node.props.children, pred, out);
      return out;
    };
    const createHooks = () => {
      const slots = [];
      let cursor = 0;
      let pendingEffects = [];
      return {
        begin() {
          cursor = 0;
          pendingEffects = [];
        },
        useRef(init) {
          const i = cursor++;
          if (slots[i] === undefined) slots[i] = { current: init };
          return slots[i];
        },
        useCallback(fn) {
          cursor += 1;
          return fn;
        },
        useEffect(fn, deps) {
          const i = cursor++;
          const prev = slots[i];
          if (
            prev !== undefined
            && prev.deps !== undefined
            && prev.deps.length === deps.length
            && deps.every((value, index) => Object.is(value, prev.deps[index]))
          ) return;
          slots[i] = { deps };
          pendingEffects.push(fn);
        },
        flushEffects() {
          const run = pendingEffects;
          pendingEffects = [];
          for (const fn of run) fn();
        },
      };
    };
    const makeKey = (key, shiftKey = false) => {
      let prevented = false;
      return { key, shiftKey, preventDefault() { prevented = true; }, get prevented() { return prevented; } };
    };
    const mountSwitcher = (open) => {
      const hooks = createHooks();
      activeHooks = hooks;
      const patches = [];
      const render = (openState) => {
        hooks.begin();
        const tree = TopBarInteractive({
          ...baseTopBarProps,
          user: { ...baseTopBarProps.user, role: 'user' },
          ui: { ...baseTopBarProps.ui, networkSwitcherOpen: openState },
          onUi: (patch) => patches.push(patch),
        });
        return tree;
      };
      let tree = render(open);
      let trigger = collect(tree, (n) => n.type === 'button' && n.props?.className === 'net-switcher')[0];
      assert.ok(trigger);
      trigger.props.ref.current = triggerEl;
      hooks.flushEffects();
      let menu = null;
      if (open) {
        menu = collect(tree, (n) => n.props?.id === 'topbar-network-menu')[0];
        assert.ok(menu);
        menu.props.ref.current = fakeMenuEl;
        hooks.flushEffects();
      }
      return {
        patches,
        get tree() { return tree; },
        get trigger() { return trigger; },
        get menu() { return menu; },
        // Applies a store patch the way the console store would: re-renders,
        // reattaches refs, and runs effects. Does not count as a new callback.
        applyPatch(patch) {
          tree = render(patch.networkSwitcherOpen === true);
          trigger = collect(tree, (n) => n.type === 'button' && n.props?.className === 'net-switcher')[0];
          trigger.props.ref.current = triggerEl;
          if (patch.networkSwitcherOpen === true) {
            menu = collect(tree, (n) => n.props?.id === 'topbar-network-menu')[0];
            menu.props.ref.current = fakeMenuEl;
          } else {
            menu = null;
          }
          hooks.flushEffects();
        },
      };
    };
    const openViaKeyboard = () => {
      globalThis.document = {
        activeElement: triggerEl,
        addEventListener() {},
        removeEventListener() {},
      };
      const view = mountSwitcher(false);
      const evOpen = makeKey('ArrowDown');
      view.trigger.props.onKeyDown(evOpen);
      assert.equal(evOpen.prevented, true, 'ArrowDown on trigger opens the menu');
      assert.deepEqual(view.patches, [{ networkSwitcherOpen: true, accountMenuOpen: false }], 'ArrowDown requests the menu open');
      view.applyPatch({ networkSwitcherOpen: true, accountMenuOpen: false });
      assert.ok(view.menu, 'open patch renders the network menu');
      return view;
    };

    globalThis.HTMLElement = FakeHTMLElement;
    try {
      // 3a. Keyboard open runs the real initial focus effect: focus lands on the first enabled item.
      {
        const focusBefore = item0.focusedCount;
        const view = openViaKeyboard();
        assert.equal(item0.focusedCount, focusBefore + 1, 'opening by keyboard moves initial focus to the first enabled item');
        assert.equal(globalThis.document.activeElement, item0, 'first enabled item is active after keyboard open');

        const evDown = makeKey('ArrowDown');
        view.menu.props.onKeyDown(evDown);
        assert.equal(evDown.prevented, true);
        assert.equal(globalThis.document.activeElement, item1, 'ArrowDown moves to Office');

        const evWrap = makeKey('ArrowDown');
        view.menu.props.onKeyDown(evWrap);
        assert.equal(globalThis.document.activeElement, item0, 'ArrowDown skips disabled Create and wraps to Home');

        const evEnd = makeKey('End');
        view.menu.props.onKeyDown(evEnd);
        assert.equal(evEnd.prevented, true);
        assert.equal(globalThis.document.activeElement, item1, 'End focuses last enabled item (skipping disabled)');

        const evHome = makeKey('Home');
        view.menu.props.onKeyDown(evHome);
        assert.equal(evHome.prevented, true);
        assert.equal(globalThis.document.activeElement, item0, 'Home focuses first enabled item');
      }

      // 3b. Tab on the open menu closes it exactly once and leaves focus movement to the browser.
      {
        const view = openViaKeyboard();
        const before = view.patches.length;
        const evTab = makeKey('Tab');
        view.menu.props.onKeyDown(evTab);
        assert.equal(evTab.prevented, false, 'Tab does not prevent default focus movement');
        assert.equal(view.patches.length, before + 1, 'Tab close callback fires exactly once');
        assert.deepEqual(view.patches.at(-1), { networkSwitcherOpen: false }, 'Tab closes menu');
        assert.equal(globalThis.document.activeElement, item0, 'Tab close does not yank focus back to the trigger');
      }

      // 3c. Shift+Tab inside the open menu closes it exactly once and does not prevent default.
      {
        const view = openViaKeyboard();
        assert.equal(globalThis.document.activeElement, item0, 'focus starts on a menu item after keyboard open');
        const before = view.patches.length;
        const evShiftTabInMenu = makeKey('Tab', true);
        view.menu.props.onKeyDown(evShiftTabInMenu);
        assert.equal(evShiftTabInMenu.prevented, false, 'Shift+Tab in the menu does not prevent default');
        assert.equal(view.patches.length, before + 1, 'menu Shift+Tab close callback fires exactly once');
        assert.deepEqual(view.patches.at(-1), { networkSwitcherOpen: false }, 'menu Shift+Tab closes the menu');
        assert.equal(globalThis.document.activeElement, item0, 'menu Shift+Tab close leaves focus to the browser');
      }

      // 3d. Shift+Tab on the open trigger closes it exactly once and does not prevent default.
      {
        const view = openViaKeyboard();
        globalThis.document.activeElement = triggerEl;
        assert.equal(globalThis.document.activeElement, triggerEl, 'focus is on the trigger before Shift+Tab');
        const before = view.patches.length;
        const evShiftTab = makeKey('Tab', true);
        view.trigger.props.onKeyDown(evShiftTab);
        assert.equal(evShiftTab.prevented, false, 'Shift+Tab on open trigger does not prevent default');
        assert.equal(view.patches.length, before + 1, 'Shift+Tab close callback fires exactly once');
        assert.deepEqual(view.patches.at(-1), { networkSwitcherOpen: false }, 'Shift+Tab closes menu');
        assert.equal(globalThis.document.activeElement, triggerEl, 'Shift+Tab close leaves focus where the browser puts it');
      }

      // 3e. Escape on the open menu closes it exactly once and restores focus to the trigger.
      {
        const view = openViaKeyboard();
        const before = view.patches.length;
        const triggerFocusBefore = triggerEl.focusedCount;
        const evEsc = makeKey('Escape');
        view.menu.props.onKeyDown(evEsc);
        assert.equal(evEsc.prevented, true);
        assert.equal(view.patches.length, before + 1, 'Escape close callback fires exactly once');
        assert.deepEqual(view.patches.at(-1), { networkSwitcherOpen: false }, 'Escape closes menu');
        assert.equal(triggerEl.focusedCount, triggerFocusBefore + 1, 'Escape focuses the trigger');
        assert.equal(globalThis.document.activeElement, triggerEl, 'Escape restores focus to trigger');
      }
    } finally {
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
    }
  });
});

describe('OTP row wrapping and login toolbar document flow', () => {
  const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  test('auth.resendCooldown uses compact symmetric copy in zh and en', () => {
    assert.equal(LOCALES.zh['auth.resendCooldown'], '{n}s 后重发');
    assert.equal(LOCALES.en['auth.resendCooldown'], 'Resend ({n}s)');
    assert.equal(translate('zh', 'auth.resendCooldown', { n: 60 }), '60s 后重发');
    assert.equal(translate('en', 'auth.resendCooldown', { n: 60 }), 'Resend (60s)');
  });

  test('global.css defines wrapping .otp-row with protected input width and document-flow .login-toolbar', () => {
    const css = fs.readFileSync(path.join(gatewayRoot, 'src/web/styles/global.css'), 'utf8');
    const ruleBody = (selector) => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      assert.ok(match, `expected CSS rule for ${selector}`);
      return match[1];
    };

    const otpRow = ruleBody('.otp-row');
    assert.match(otpRow, /display:\s*flex\b/);
    assert.match(otpRow, /flex-wrap:\s*wrap\b/);
    assert.match(otpRow, /gap:\s*8px\b/);

    const otpInput = ruleBody('.otp-row .input');
    assert.match(otpInput, /flex:\s*1\s+1\s+130px\b/);
    assert.match(otpInput, /min-width:\s*130px\b/);

    const otpBtn = ruleBody('.otp-row .btn');
    assert.match(otpBtn, /flex:\s*0\s+0\s+auto\b/);
    assert.match(otpBtn, /white-space:\s*nowrap\b/);

    const loginView = ruleBody('.login-view');
    assert.match(loginView, /display:\s*flex\b/);
    assert.match(loginView, /flex-direction:\s*column\b/);
    assert.match(loginView, /align-items:\s*center\b/);
    assert.match(loginView, /padding:\s*16px\s+24px\s+24px\b/);

    const loginToolbar = ruleBody('.login-toolbar');
    assert.match(loginToolbar, /align-self:\s*flex-end\b/);
    assert.match(loginToolbar, /display:\s*flex\b/);
    assert.match(loginToolbar, /gap:\s*8px\b/);
    assert.match(loginToolbar, /margin-bottom:\s*16px\b/);
    assert.doesNotMatch(loginToolbar, /position:\s*fixed\b/);

    const loginCard = ruleBody('.login-card');
    assert.match(loginCard, /margin:\s*auto\s+0\b/);
  });

  test('LoginView and AccountSettingsModal reuse .otp-row and LoginView uses .login-toolbar in flow', () => {
    const loginViewSrc = fs.readFileSync(path.join(gatewayRoot, 'src/web/components/LoginView.tsx'), 'utf8');
    const accountModalSrc = fs.readFileSync(path.join(gatewayRoot, 'src/web/components/AccountSettingsModal.tsx'), 'utf8');

    assert.match(loginViewSrc, /className="otp-row"/);
    assert.doesNotMatch(loginViewSrc, /flex:\s*'none'/);
    assert.match(loginViewSrc, /className="login-toolbar"/);
    assert.doesNotMatch(loginViewSrc, /position:\s*'fixed'/);

    assert.match(accountModalSrc, /className="otp-row"/);
    assert.doesNotMatch(accountModalSrc, /flex:\s*'none'/);
  });
});

describe('AdminView and AdminGatewaySettings upgrade command copy failure feedback', () => {
  const gatewayRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

  test('admin.updateCommandCopyFailed is symmetric in zh/en and neutral (does not claim selection succeeded)', () => {
    assert.ok(LOCALES.zh['admin.updateCommandCopyFailed'].length > 0);
    assert.ok(LOCALES.en['admin.updateCommandCopyFailed'].length > 0);
    assert.doesNotMatch(LOCALES.zh['admin.updateCommandCopyFailed'], /已为你选中/);
    assert.doesNotMatch(LOCALES.en['admin.updateCommandCopyFailed'], /\btext selected\b/i);
  });

  test('AdminView and AdminGatewaySettings render neutral error alert, select command code via addRange on real failure, suppress stale attempts, and clear on retry', async (t) => {
    const savedWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const savedIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext');
    t.after(() => {
      const restore = (key, desc) => {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else delete globalThis[key];
      };
      restore('window', savedWindow);
      restore('document', savedDocument);
      restore('navigator', savedNavigator);
      restore('isSecureContext', savedIsSecureContext);
    });

    const pendingWrites = [];
    let execCommandCalls = 0;
    let removeAllRangesCalls = 0;
    let addRangeCalls = 0;
    const selectedNodes = [];
    const docStub = {
      body: { appendChild(n) { return n; }, removeChild(n) { return n; } },
      activeElement: null,
      querySelectorAll: () => [],
      createElement(tag) {
        if (tag === 'textarea') {
          return {
            value: '',
            readOnly: false,
            style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
            setAttribute() {},
            focus() {},
            select() {},
            setSelectionRange() {},
          };
        }
        return { style: {}, setAttribute() {} };
      },
      createRange() {
        return {
          node: null,
          selectNodeContents(node) { this.node = node; },
        };
      },
      execCommand(cmd) {
        if (cmd === 'copy') execCommandCalls += 1;
        return false;
      },
    };
    const windowStub = {
      getSelection: () => ({
        removeAllRanges() { removeAllRangesCalls += 1; },
        addRange(range) { addRangeCalls += 1; selectedNodes.push(range.node); },
      }),
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (id) => globalThis.clearTimeout(id),
      setInterval: (...args) => globalThis.setInterval(...args),
      clearInterval: (id) => globalThis.clearInterval(id),
      addEventListener() {},
      removeEventListener() {},
    };
    Object.defineProperty(globalThis, 'window', { value: windowStub, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        clipboard: {
          writeText: (text) => new Promise((resolve, reject) => {
            pendingWrites.push({ text, resolve, reject });
          }),
        },
      },
      configurable: true,
      writable: true,
    });

    const createHarness = () => {
      let states = [];
      let hookIdx = 0;
      let effects = [];
      let pendingEffects = [];
      let cleanups = [];
      let currentComp = null;
      let currentProps = null;
      let lastTree = null;

      const fakeReact = {
        Fragment: Symbol.for('react.fragment'),
        useState(init) {
          const i = hookIdx++;
          if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
          const set = (next) => {
            states[i] = typeof next === 'function' ? next(states[i]) : next;
          };
          return [states[i], set];
        },
        useRef(init) {
          const i = hookIdx++;
          if (!(i in states)) states[i] = { current: init };
          return states[i];
        },
        useMemo(fn, deps) {
          const i = hookIdx++;
          const prev = states[i];
          if (!prev || !deps || !prev.deps || !deps.every((d, k) => Object.is(d, prev.deps[k]))) {
            states[i] = { value: fn(), deps };
          }
          return states[i].value;
        },
        useCallback(fn, deps) {
          const i = hookIdx++;
          const prev = states[i];
          if (!prev || !deps || !prev.deps || !deps.every((d, k) => Object.is(d, prev.deps[k]))) {
            states[i] = { value: fn, deps };
          }
          return states[i].value;
        },
        useId() {
          const i = hookIdx++;
          if (!(i in states)) states[i] = `id-${i}`;
          return states[i];
        },
        useEffect(fn, deps) {
          const i = hookIdx++;
          const prev = effects[i];
          const changed = prev === undefined || deps === undefined || !deps.every((d, k) => Object.is(d, prev.deps[k]));
          if (changed) pendingEffects.push({ i, fn, deps });
        },
      };

      const localReq = createRequire(import.meta.url);
      const cache = new Map();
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
            const bases = resolved.endsWith('.js') ? [resolved.slice(0, -3), resolved] : [resolved];
            for (const base of bases) {
              for (const ext of ['.tsx', '.ts', '.js']) {
                if (fs.existsSync(base + ext)) return loadTsx(base + ext);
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

      const render = (comp = currentComp, props = currentProps) => {
        currentComp = comp;
        currentProps = props;
        hookIdx = 0;
        pendingEffects = [];
        lastTree = comp(props);
        for (const eff of pendingEffects) {
          if (typeof cleanups[eff.i] === 'function') cleanups[eff.i]();
          effects[eff.i] = { deps: eff.deps };
          cleanups[eff.i] = eff.fn();
        }
        return lastTree;
      };
      const unmount = () => {
        for (const fn of cleanups) {
          if (typeof fn === 'function') fn();
        }
        cleanups = [];
      };
      const findNodes = (node, pred, out = []) => {
        if (!node || typeof node !== 'object') return out;
        if (Array.isArray(node)) {
          for (const item of node) findNodes(item, pred, out);
          return out;
        }
        if (pred(node)) out.push(node);
        if (node.props?.children !== undefined) findNodes(node.props.children, pred, out);
        return out;
      };
      const textOf = (node) => {
        if (node === null || node === undefined || typeof node === 'boolean') return '';
        if (typeof node === 'string' || typeof node === 'number') return String(node);
        if (Array.isArray(node)) return node.map(textOf).join('');
        if (typeof node === 'object' && node.props) return textOf(node.props.children);
        return '';
      };
      return { loadTsx, render, unmount, findNodes, textOf };
    };

    const pullRequiredUpdate = {
      currentVersion: '0.2.11',
      baseVersion: '0.2.11',
      latestVersion: '0.2.12',
      updateAvailable: true,
      compatibility: 'pull-required',
      supervisorManaged: false,
      activeSource: 'base',
      upgradeCommand: 'docker compose pull && docker compose up -d',
      rolledBackFrom: null,
      lastCheckAt: Date.now(),
    };

    // 1) AdminView runtime test
    const hAdmin = createHarness();
    t.after(() => hAdmin.unmount());
    const { AdminView } = hAdmin.loadTsx(path.join(gatewayRoot, 'src/web/components/AdminView.tsx'));
    const adminProps = {
      t: (k) => LOCALES.zh[k] ?? k,
      client: { getAdminUpdate: () => Promise.resolve(pullRequiredUpdate), getAdminRuntime: () => Promise.resolve(null) },
      runtime: { update: pullRequiredUpdate, securityWarnings: [], smtpConfigured: false },
      settings: null,
      groups: [],
      users: [],
      tls: null,
      adminLoad: { runtime: 'idle', settings: 'idle', groups: 'idle', users: 'idle', tls: 'idle' },
      adminError: { runtime: null, settings: null, groups: null, users: null, tls: null },
      currentUserId: 'admin-1',
      ui: { dialog: null, confirmTarget: null },
      onUi: () => {},
      onPatchSettings: () => {},
      onSetUserActive: () => {},
      onRefreshUsers: async () => {},
      onRefreshGroups: async () => {},
      onRefreshRuntime: async () => {},
      onSettingsChanged: () => {},
      onTlsChanged: () => {},
    };
    const adminCodeNode = { tagName: 'CODE', isConnected: true };
    const flushAdmin = async () => {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        const tree = hAdmin.render(AdminView, adminProps);
        const codeEl = hAdmin.findNodes(tree, (n) => n.type === 'code' && n.props?.className === 'mono')[0];
        if (codeEl?.props?.ref) codeEl.props.ref.current = adminCodeNode;
      }
      return hAdmin.render(AdminView, adminProps);
    };
    let adminTree = await flushAdmin();
    const adminCopyBtn = () => hAdmin.findNodes(
      adminTree,
      (n) => n.type === 'button' && (hAdmin.textOf(n) === LOCALES.zh['admin.updateCopyCommand'] || hAdmin.textOf(n) === LOCALES.zh['admin.updateCommandCopied']),
    )[0];
    const adminErrors = () => hAdmin.findNodes(
      adminTree,
      (n) => n.type === 'p' && n.props?.className === 'form-error' && n.props?.role === 'alert' && hAdmin.textOf(n) === LOCALES.zh['admin.updateCommandCopyFailed'],
    );
    assert.ok(adminCopyBtn(), 'AdminView renders upgrade command copy button');

    // Real failure: renders neutral error alert and selects code node via selection.addRange.
    adminCopyBtn().props.onClick();
    assert.equal(pendingWrites.length, 1);
    pendingWrites[0].reject(new Error('denied'));
    adminTree = await flushAdmin();
    assert.equal(execCommandCalls, 1);
    assert.equal(adminErrors().length, 1, 'AdminView renders neutral error alert on copy failure');
    assert.equal(removeAllRangesCalls, 1);
    assert.equal(addRangeCalls, 1, 'AdminView selects command code via selection.addRange');
    assert.equal(selectedNodes[0], adminCodeNode);

    // Out-of-order stale attempt: click #2 succeeds first, then click #1 settles -> must NOT re-select or flip error (M1).
    adminCopyBtn().props.onClick();
    adminCopyBtn().props.onClick();
    assert.equal(pendingWrites.length, 3);
    pendingWrites[2].resolve();
    adminTree = await flushAdmin();
    assert.equal(adminErrors().length, 0, 'successful retry clears AdminView error alert');
    assert.equal(hAdmin.textOf(adminCopyBtn()), LOCALES.zh['admin.updateCommandCopied']);
    const rangesBeforeStale = addRangeCalls;
    pendingWrites[1].resolve();
    adminTree = await flushAdmin();
    assert.equal(addRangeCalls, rangesBeforeStale, 'stale AdminView attempt must not touch selection');
    assert.equal(adminErrors().length, 0);

    // 2) AdminGatewaySettings (UpdateSettingsSection) runtime test
    const hGwSettings = createHarness();
    t.after(() => hGwSettings.unmount());
    const { UpdateSettingsSection } = hGwSettings.loadTsx(path.join(gatewayRoot, 'src/web/components/AdminGatewaySettings.tsx'));
    const gwSettingsProps = {
      t: (k) => LOCALES.zh[k] ?? k,
      client: { checkAdminUpdate: () => Promise.resolve(pullRequiredUpdate), getAdminUpdate: () => Promise.resolve(pullRequiredUpdate) },
      runtime: { update: pullRequiredUpdate, securityWarnings: [], smtpConfigured: false, pwaTunnel: null },
      settings: {
        allowSignup: false,
        autoUpdateEnabled: false,
        defaultMaxPeers: 5,
        defaultMaxNetworks: 2,
        defaultMonthlyRelayBytes: 0,
        pwaTunnelEnabled: false,
        pwaDomain: '',
        pwaPublicPort: 443,
        smtp: { configured: false, host: '', port: 587, secure: false, user: '', from: '' },
      },
      updateView: pullRequiredUpdate,
      applyingUpdate: false,
      restartingVersion: null,
      restartTimedOut: false,
      onUpdateViewChanged: () => {},
      onSettingsChanged: () => {},
      onApplyUpdate: async () => {},
    };
    const gwCodeNode = { tagName: 'CODE', isConnected: true };
    const flushGwSettings = async () => {
      let tree = null;
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
        tree = hGwSettings.render(UpdateSettingsSection, gwSettingsProps);
        const codeEl = hGwSettings.findNodes(tree, (n) => n.type === 'code' && n.props?.className === 'invite-key mono')[0];
        if (codeEl?.props?.ref) codeEl.props.ref.current = gwCodeNode;
      }
      return tree;
    };
    let gwTree = await flushGwSettings();
    const gwCopyBtn = () => hGwSettings.findNodes(
      gwTree,
      (n) => n.type === 'button' && (hGwSettings.textOf(n) === LOCALES.zh['admin.updateCopyCommand'] || hGwSettings.textOf(n) === LOCALES.zh['admin.updateCommandCopied']),
    )[0];
    const gwErrors = () => hGwSettings.findNodes(
      gwTree,
      (n) => n.type === 'p' && n.props?.className === 'form-error' && n.props?.role === 'alert' && hGwSettings.textOf(n) === LOCALES.zh['admin.updateCommandCopyFailed'],
    );
    assert.ok(gwCopyBtn(), 'AdminGatewaySettings renders upgrade command copy button');

    const addRangeBeforeGw = addRangeCalls;
    gwCopyBtn().props.onClick();
    pendingWrites.at(-1).reject(new Error('denied'));
    gwTree = await flushGwSettings();
    assert.equal(gwErrors().length, 1, 'AdminGatewaySettings renders neutral error alert on copy failure');
    assert.equal(addRangeCalls, addRangeBeforeGw + 1, 'AdminGatewaySettings selects command code via selection.addRange');
    assert.equal(selectedNodes.at(-1), gwCodeNode);

    // Out-of-order stale attempt in AdminGatewaySettings must NOT touch selection (M1).
    gwCopyBtn().props.onClick();
    const staleWrite = pendingWrites.at(-1);
    gwCopyBtn().props.onClick();
    const freshWrite = pendingWrites.at(-1);
    freshWrite.resolve();
    gwTree = await flushGwSettings();
    assert.equal(gwErrors().length, 0, 'successful retry clears AdminGatewaySettings error alert');
    assert.equal(hGwSettings.textOf(gwCopyBtn()), LOCALES.zh['admin.updateCommandCopied']);
    const addRangeBeforeGwStale = addRangeCalls;
    staleWrite.resolve();
    gwTree = await flushGwSettings();
    assert.equal(addRangeCalls, addRangeBeforeGwStale, 'stale AdminGatewaySettings attempt must not touch selection');
    assert.equal(gwErrors().length, 0);
  });
});

