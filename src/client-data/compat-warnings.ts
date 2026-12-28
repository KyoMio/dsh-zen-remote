import {
  DEFAULT_COMPAT_POLICY,
  compareVersionDirection,
  evaluateAdapterSupport,
  evaluateDshSupport,
  getAdapterCompatPolicy,
  type CompatPolicyBundle,
  type CompatWindowPolicy,
} from '../compat-policy.ts'
import { fromVirtual } from '../virtual-id.ts'
import type {
  LocalPluginInfo,
  PluginBridgeCompatibility,
  PluginBridgeStateKey,
  PluginBridgeStatusView,
  PluginOlderSide,
} from './plugin-bridge.ts'
import { resolveServerStatusView, type RemoteStatusView } from './remote-status.ts'

export type CompatWarningSeverity = 'hard' | 'soft'

export type CompatWarningKind =
  | 'dsh_unsupported'
  | 'dsh_deprecated'
  | 'remote_dsh_unsupported'
  | 'remote_dsh_deprecated'
  | 'plugin_reload_pending'
  | 'plugin_bridge_blocked'
  | 'plugin_bridge_drift'
  | 'plugin_deprecated'
  | 'remote_plugin_deprecated'

export interface CompatWarningItem {
  readonly id: string
  readonly fingerprint: string
  readonly severity: CompatWarningSeverity
  readonly kind: CompatWarningKind
  readonly plugin?: string
  readonly serverId?: string
  readonly serverName?: string
  readonly localVersion?: string
  readonly stagedVersion?: string
  readonly serverVersion?: string
  readonly olderSide?: PluginOlderSide
  readonly nextMinSupported?: string
  readonly nextMinTrigger?: string
  readonly reason?: string
  readonly compatibility?: PluginBridgeCompatibility
  readonly canOpenPlugins: boolean
}

export interface CompatServerInput {
  readonly serverId?: string | undefined
  readonly serverName?: string | undefined
  readonly state?: string | undefined
  readonly dshVersion?: string | undefined
  readonly pluginBridge?: readonly PluginBridgeStatusView[] | undefined
}

export interface DeriveCompatWarningsInput {
  readonly localDshVersion?: string | undefined
  readonly localPlugins?: readonly LocalPluginInfo[] | undefined
  readonly servers?: readonly CompatServerInput[] | undefined
  readonly compatPolicy?: CompatPolicyBundle | undefined
}

export interface CompatWarningStorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

export interface FilteredCompatWarnings {
  readonly all: readonly CompatWarningItem[]
  readonly visible: readonly CompatWarningItem[]
  readonly visibleHard: readonly CompatWarningItem[]
  readonly visibleSoft: readonly CompatWarningItem[]
}

export const COMPAT_WARN_SESSION_PREFIX = 'zr-compat-warn-session:'
export const COMPAT_WARN_7D_PREFIX = 'zr-compat-warn-7d:'
export const COMPAT_WARN_SNOOZE_7D_MS = 7 * 24 * 60 * 60 * 1000

const BLOCKED_BRIDGE_REASONS: Readonly<Partial<Record<PluginBridgeStateKey, string>>> = {
  'settings.bridge.stateVersionMismatch': 'version-mismatch',
  'settings.bridge.stateDeclarationMismatch': 'declaration-mismatch',
  'settings.bridge.stateUnlistedVersion': 'unlisted-version',
  'settings.bridge.stateServerTooOld': 'server-too-old',
}

const KIND_ORDER: Readonly<Record<CompatWarningKind, number>> = {
  dsh_unsupported: 0,
  remote_dsh_unsupported: 1,
  plugin_reload_pending: 2,
  plugin_bridge_blocked: 3,
  dsh_deprecated: 4,
  plugin_deprecated: 5,
  plugin_bridge_drift: 6,
  remote_dsh_deprecated: 7,
  remote_plugin_deprecated: 8,
}

function compareText(a: string, b: string): number {
  if (a === b) return 0
  return a < b ? -1 : 1
}

function canOpenPluginsForBlockedBridge(reason: string, olderSide: PluginOlderSide | undefined): boolean {
  if (reason === 'server-too-old') return false
  if (reason === 'version-mismatch') return olderSide === 'local'
  return true
}

function isBridgeBlockReloadCandidate(reason: string, olderSide: PluginOlderSide | undefined): boolean {
  if (reason === 'unlisted-version' || reason === 'declaration-mismatch') return true
  return reason === 'version-mismatch' && olderSide === 'local'
}

function isOnlineServerState(state: string | undefined): boolean {
  return state === 'online' || state === 'connected'
}

function policyWindowFingerprint(policy: CompatWindowPolicy): string {
  return `${policy.minSupported}:${policy.sunsetBefore}:${policy.nextMinSupported}:${policy.nextMinTrigger}`
}

export function deriveCompatWarnings(input: DeriveCompatWarningsInput): CompatWarningItem[] {
  const policy = input.compatPolicy ?? DEFAULT_COMPAT_POLICY
  const dshPolicy = policy.dsh
  const byId = new Map<string, CompatWarningItem>()
  const addItem = (item: CompatWarningItem): void => {
    const existing = byId.get(item.id)
    if (existing === undefined || (existing.severity === 'soft' && item.severity === 'hard')) {
      byId.set(item.id, item)
    }
  }

  const localDsh = typeof input.localDshVersion === 'string' && input.localDshVersion.trim() !== ''
    ? input.localDshVersion.trim()
    : undefined
  if (localDsh !== undefined) {
    const verdict = evaluateDshSupport(localDsh, dshPolicy)
    if (verdict === 'unsupported') {
      addItem({
        id: 'local:dsh',
        fingerprint: `local:dsh:unsupported:${localDsh}:${dshPolicy.minSupported}`,
        severity: 'hard',
        kind: 'dsh_unsupported',
        localVersion: localDsh,
        nextMinSupported: dshPolicy.minSupported,
        canOpenPlugins: false,
      })
    } else if (verdict === 'deprecated') {
      addItem({
        id: 'local:dsh',
        fingerprint: `local:dsh:deprecated:${localDsh}:${policyWindowFingerprint(dshPolicy)}`,
        severity: 'soft',
        kind: 'dsh_deprecated',
        localVersion: localDsh,
        nextMinSupported: dshPolicy.nextMinSupported,
        nextMinTrigger: dshPolicy.nextMinTrigger,
        canOpenPlugins: false,
      })
    }
  }

  const stagedByPlugin = new Map<string, { readonly localVersion: string; readonly stagedVersion: string }>()
  for (const localPlugin of input.localPlugins ?? []) {
    const version = localPlugin.version.trim()
    const stagedVersion = typeof localPlugin.stagedVersion === 'string' ? localPlugin.stagedVersion.trim() : ''
    if (
      localPlugin.plugin !== ''
      && version !== ''
      && stagedVersion !== ''
      && compareVersionDirection(version, stagedVersion) === 'local-older'
    ) {
      stagedByPlugin.set(localPlugin.plugin, { localVersion: version, stagedVersion })
    }
  }

  for (const localPlugin of input.localPlugins ?? []) {
    const adapterPolicy = getAdapterCompatPolicy(policy, localPlugin.plugin)
    if (adapterPolicy === undefined) continue
    const version = localPlugin.version.trim()
    if (version === '') continue
    const verdict = evaluateAdapterSupport(version, adapterPolicy)
    const staged = stagedByPlugin.get(localPlugin.plugin)
    if (
      (verdict === 'deprecated' || verdict === 'unsupported')
      && staged !== undefined
      && evaluateAdapterSupport(staged.stagedVersion, adapterPolicy) === 'supported'
    ) {
      addItem({
        id: `local:plugin:${localPlugin.plugin}`,
        fingerprint: `local:plugin:${localPlugin.plugin}:reload-pending:${version}:${staged.stagedVersion}`,
        severity: 'soft',
        kind: 'plugin_reload_pending',
        plugin: localPlugin.plugin,
        localVersion: version,
        stagedVersion: staged.stagedVersion,
        canOpenPlugins: false,
      })
      continue
    }
    if (verdict === 'unsupported') {
      addItem({
        id: `local:plugin:${localPlugin.plugin}`,
        fingerprint: `local:plugin:${localPlugin.plugin}:unsupported:${version}:${adapterPolicy.minSupported}`,
        severity: 'hard',
        kind: 'plugin_deprecated',
        plugin: localPlugin.plugin,
        localVersion: version,
        nextMinSupported: adapterPolicy.minSupported,
        reason: 'unsupported',
        canOpenPlugins: true,
      })
    } else if (verdict === 'deprecated') {
      addItem({
        id: `local:plugin:${localPlugin.plugin}`,
        fingerprint: `local:plugin:${localPlugin.plugin}:deprecated:${version}:${policyWindowFingerprint(adapterPolicy)}`,
        severity: 'soft',
        kind: 'plugin_deprecated',
        plugin: localPlugin.plugin,
        localVersion: version,
        nextMinSupported: adapterPolicy.nextMinSupported,
        nextMinTrigger: adapterPolicy.nextMinTrigger,
        canOpenPlugins: true,
      })
    }
  }

  for (const server of input.servers ?? []) {
    if (!isOnlineServerState(server.state)) continue
    const serverId = typeof server.serverId === 'string' && server.serverId.trim() !== ''
      ? server.serverId.trim()
      : undefined
    const serverName = typeof server.serverName === 'string' && server.serverName.trim() !== ''
      ? server.serverName.trim()
      : undefined
    const serverKey = serverId ?? serverName ?? 'default'

    const remoteDsh = typeof server.dshVersion === 'string' && server.dshVersion.trim() !== ''
      ? server.dshVersion.trim()
      : undefined
    if (remoteDsh !== undefined) {
      const verdict = evaluateDshSupport(remoteDsh, dshPolicy)
      if (verdict === 'unsupported') {
        addItem({
          id: `server:${serverKey}:dsh`,
          fingerprint: `server:${serverKey}:dsh:unsupported:${remoteDsh}:${dshPolicy.minSupported}`,
          severity: 'hard',
          kind: 'remote_dsh_unsupported',
          ...(serverId !== undefined ? { serverId } : {}),
          ...(serverName !== undefined ? { serverName } : {}),
          serverVersion: remoteDsh,
          nextMinSupported: dshPolicy.minSupported,
          canOpenPlugins: false,
        })
      } else if (verdict === 'deprecated') {
        addItem({
          id: `server:${serverKey}:dsh`,
          fingerprint: `server:${serverKey}:dsh:deprecated:${remoteDsh}:${policyWindowFingerprint(dshPolicy)}`,
          severity: 'soft',
          kind: 'remote_dsh_deprecated',
          ...(serverId !== undefined ? { serverId } : {}),
          ...(serverName !== undefined ? { serverName } : {}),
          serverVersion: remoteDsh,
          nextMinSupported: dshPolicy.nextMinSupported,
          nextMinTrigger: dshPolicy.nextMinTrigger,
          canOpenPlugins: false,
        })
      }
    }

    for (const row of server.pluginBridge ?? []) {
      const blockedReason = BLOCKED_BRIDGE_REASONS[row.stateKey]
      if (blockedReason !== undefined) {
        const staged = stagedByPlugin.get(row.plugin)
        if (staged !== undefined && isBridgeBlockReloadCandidate(blockedReason, row.olderSide)) {
          const localVer = row.localVersion !== '' ? row.localVersion : staged.localVersion
          addItem({
            id: `server:${serverKey}:plugin:${row.plugin}:bridge`,
            fingerprint: `server:${serverKey}:plugin:${row.plugin}:reload-pending:${localVer}:${staged.stagedVersion}:${row.serverVersion ?? ''}`,
            severity: 'soft',
            kind: 'plugin_reload_pending',
            plugin: row.plugin,
            ...(serverId !== undefined ? { serverId } : {}),
            ...(serverName !== undefined ? { serverName } : {}),
            localVersion: localVer,
            stagedVersion: staged.stagedVersion,
            ...(row.serverVersion !== undefined && row.serverVersion !== '' ? { serverVersion: row.serverVersion } : {}),
            reason: blockedReason,
            canOpenPlugins: false,
          })
          continue
        }
        addItem({
          id: `server:${serverKey}:plugin:${row.plugin}:bridge`,
          fingerprint: `server:${serverKey}:plugin:${row.plugin}:blocked:${blockedReason}:${row.localVersion}:${row.serverVersion ?? ''}`,
          severity: 'soft',
          kind: 'plugin_bridge_blocked',
          plugin: row.plugin,
          ...(serverId !== undefined ? { serverId } : {}),
          ...(serverName !== undefined ? { serverName } : {}),
          ...(row.localVersion !== '' ? { localVersion: row.localVersion } : {}),
          ...(row.serverVersion !== undefined && row.serverVersion !== '' ? { serverVersion: row.serverVersion } : {}),
          ...(row.olderSide !== undefined ? { olderSide: row.olderSide } : {}),
          reason: blockedReason,
          canOpenPlugins: canOpenPluginsForBlockedBridge(blockedReason, row.olderSide),
        })
        continue
      }

      if (
        row.stateKey === 'settings.bridge.stateBridged'
        && (row.compatibility === 'patch-drift' || row.compatibility === 'backend-identical')
      ) {
        addItem({
          id: `server:${serverKey}:plugin:${row.plugin}:drift`,
          fingerprint: `server:${serverKey}:plugin:${row.plugin}:drift:${row.compatibility}:${row.localVersion}:${row.serverVersion ?? ''}`,
          severity: 'soft',
          kind: 'plugin_bridge_drift',
          plugin: row.plugin,
          ...(serverId !== undefined ? { serverId } : {}),
          ...(serverName !== undefined ? { serverName } : {}),
          ...(row.localVersion !== '' ? { localVersion: row.localVersion } : {}),
          ...(row.serverVersion !== undefined && row.serverVersion !== '' ? { serverVersion: row.serverVersion } : {}),
          ...(row.olderSide !== undefined ? { olderSide: row.olderSide } : {}),
          compatibility: row.compatibility,
          canOpenPlugins: row.olderSide === 'local',
        })
      }

      const adapterPolicy = getAdapterCompatPolicy(policy, row.plugin)
      const effectiveServerSupport = adapterPolicy !== undefined
        && row.serverVersion !== undefined
        && row.serverVersion !== ''
        ? evaluateAdapterSupport(row.serverVersion, adapterPolicy)
        : row.serverSupport
      if (row.stateKey !== 'settings.bridge.stateOffline') {
        if (effectiveServerSupport === 'unsupported') {
          addItem({
            id: `server:${serverKey}:plugin:${row.plugin}:deprecated`,
            fingerprint: `server:${serverKey}:plugin:${row.plugin}:unsupported:${row.serverVersion ?? ''}:${adapterPolicy?.minSupported ?? ''}`,
            severity: 'hard',
            kind: 'remote_plugin_deprecated',
            plugin: row.plugin,
            ...(serverId !== undefined ? { serverId } : {}),
            ...(serverName !== undefined ? { serverName } : {}),
            ...(row.serverVersion !== undefined && row.serverVersion !== '' ? { serverVersion: row.serverVersion } : {}),
            ...(adapterPolicy !== undefined ? { nextMinSupported: adapterPolicy.minSupported } : {}),
            reason: 'unsupported',
            canOpenPlugins: false,
          })
        } else if (effectiveServerSupport === 'deprecated') {
          addItem({
            id: `server:${serverKey}:plugin:${row.plugin}:deprecated`,
            fingerprint: `server:${serverKey}:plugin:${row.plugin}:deprecated:${row.serverVersion ?? ''}:${adapterPolicy !== undefined ? policyWindowFingerprint(adapterPolicy) : ''}`,
            severity: 'soft',
            kind: 'remote_plugin_deprecated',
            plugin: row.plugin,
            ...(serverId !== undefined ? { serverId } : {}),
            ...(serverName !== undefined ? { serverName } : {}),
            ...(row.serverVersion !== undefined && row.serverVersion !== '' ? { serverVersion: row.serverVersion } : {}),
            ...(adapterPolicy !== undefined ? {
              nextMinSupported: adapterPolicy.nextMinSupported,
              nextMinTrigger: adapterPolicy.nextMinTrigger,
            } : {}),
            canOpenPlugins: false,
          })
        }
      }
    }
  }

  return [...byId.values()].sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'hard' ? -1 : 1
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind]
    if (kindDiff !== 0) return kindDiff
    const serverDiff = compareText(a.serverName ?? a.serverId ?? '', b.serverName ?? b.serverId ?? '')
    if (serverDiff !== 0) return serverDiff
    const pluginDiff = compareText(a.plugin ?? '', b.plugin ?? '')
    if (pluginDiff !== 0) return pluginDiff
    return compareText(a.id, b.id)
  })
}

function compatServersFromRemoteStatusView(
  view: RemoteStatusView | undefined | null,
): CompatServerInput[] {
  if (view === undefined || view === null) return []
  const entries = Object.entries(view.servers ?? {})
  if (view.hasServersMap || entries.length > 0) {
    return entries.map(([serverId, entry]) => ({
      serverId,
      serverName: entry.serverName,
      state: entry.state,
      dshVersion: entry.dshVersion,
      pluginBridge: entry.pluginBridge,
    }))
  }
  return [{
    serverName: view.serverName,
    state: view.state,
    dshVersion: view.dshVersion,
    pluginBridge: view.pluginBridge,
  }]
}

export function deriveCompatWarningsFromRemoteStatus(
  view: RemoteStatusView | undefined | null,
): CompatWarningItem[] {
  if (view === undefined || view === null) return []
  return deriveCompatWarnings({
    localDshVersion: view.localDshVersion,
    localPlugins: view.localPlugins,
    servers: compatServersFromRemoteStatusView(view),
    compatPolicy: view.compatPolicy,
  })
}

export function isCompatWarningSnoozed(
  item: CompatWarningItem,
  now: number,
  sessionStore?: CompatWarningStorageLike | null,
  localStore?: CompatWarningStorageLike | null,
): boolean {
  if (item.severity === 'hard') return false
  if (sessionStore !== undefined && sessionStore !== null) {
    try {
      if (sessionStore.getItem(`${COMPAT_WARN_SESSION_PREFIX}${item.fingerprint}`) === '1') {
        return true
      }
    } catch {
    }
  }
  if (localStore !== undefined && localStore !== null) {
    try {
      const raw = localStore.getItem(`${COMPAT_WARN_7D_PREFIX}${item.fingerprint}`)
      if (raw !== null && raw !== '') {
        const until = Number(raw)
        if (Number.isFinite(until) && now < until) return true
      }
    } catch {
    }
  }
  return false
}

export function snoozeCompatWarningsSession(
  items: readonly CompatWarningItem[],
  sessionStore?: CompatWarningStorageLike | null,
): void {
  if (sessionStore === undefined || sessionStore === null) return
  for (const item of items) {
    if (item.severity !== 'soft') continue
    try {
      sessionStore.setItem(`${COMPAT_WARN_SESSION_PREFIX}${item.fingerprint}`, '1')
    } catch {
    }
  }
}

export function snoozeCompatWarnings7Days(
  items: readonly CompatWarningItem[],
  now: number,
  localStore?: CompatWarningStorageLike | null,
): void {
  if (localStore === undefined || localStore === null) return
  const until = String(now + COMPAT_WARN_SNOOZE_7D_MS)
  for (const item of items) {
    if (item.severity !== 'soft') continue
    try {
      localStore.setItem(`${COMPAT_WARN_7D_PREFIX}${item.fingerprint}`, until)
    } catch {
    }
  }
}

export function filterVisibleCompatWarnings(
  items: readonly CompatWarningItem[],
  now: number,
  sessionStore?: CompatWarningStorageLike | null,
  localStore?: CompatWarningStorageLike | null,
): FilteredCompatWarnings {
  const visible: CompatWarningItem[] = []
  const visibleHard: CompatWarningItem[] = []
  const visibleSoft: CompatWarningItem[] = []
  for (const item of items) {
    if (isCompatWarningSnoozed(item, now, sessionStore, localStore)) continue
    visible.push(item)
    if (item.severity === 'hard') visibleHard.push(item)
    else visibleSoft.push(item)
  }
  return { all: items, visible, visibleHard, visibleSoft }
}

export function deriveSessionHardCompatBanner(
  view: RemoteStatusView | undefined | null,
  sessionId: string,
): CompatWarningItem | undefined {
  if (view === undefined || view === null || sessionId === '') return undefined
  const parts = fromVirtual(sessionId)
  if (parts === undefined) return undefined
  const server = resolveServerStatusView(view, sessionId)
  if (server === undefined || server.state !== 'online') return undefined
  const warnings = deriveCompatWarnings({
    compatPolicy: view.compatPolicy,
    servers: [{
      serverId: parts.serverId,
      serverName: server.serverName,
      state: server.state,
      dshVersion: server.dshVersion,
      pluginBridge: server.pluginBridge,
    }],
  })
  return warnings.find(
    (item) => item.severity === 'hard' && item.kind === 'remote_dsh_unsupported',
  )
}
