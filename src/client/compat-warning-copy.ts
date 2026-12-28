import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import { DEFAULT_COMPAT_POLICY, DSH_COMPAT_POLICY, getAdapterCompatPolicy } from '../compat-policy.ts'
import type { CompatWarningItem } from '../client-data/compat-warnings.ts'
import type { MobileNavKey } from './locales.ts'

export interface CompatWarningCopy {
  readonly title: string
  readonly detail: string
}

interface CompatWarningPresentation {
  readonly tone: 'danger' | 'caution' | 'neutral'
  readonly icon: 'danger' | 'caution' | 'reload' | 'info'
  readonly badgeKey: MobileNavKey
}

export function compatWarningPresentation(item: CompatWarningItem): CompatWarningPresentation {
  if (item.severity === 'hard') {
    return { tone: 'danger', icon: 'danger', badgeKey: 'compat.badge.unsupported' }
  }
  if (item.kind === 'plugin_reload_pending') {
    return { tone: 'caution', icon: 'reload', badgeKey: 'compat.badge.reloadPending' }
  }
  if (item.kind === 'plugin_bridge_blocked') {
    return { tone: 'caution', icon: 'caution', badgeKey: 'compat.badge.blocked' }
  }
  if (item.kind === 'plugin_bridge_drift') {
    return { tone: 'neutral', icon: 'info', badgeKey: 'compat.badge.drift' }
  }
  return { tone: 'neutral', icon: 'info', badgeKey: 'compat.badge.deprecated' }
}

export function formatCompatWarningCopy(
  item: CompatWarningItem,
  t: Translate<MobileNavKey>,
): CompatWarningCopy {
  const server = item.serverName && item.serverName !== ''
    ? item.serverName
    : item.serverId && item.serverId !== ''
      ? item.serverId
      : t('compat.remoteFallback')
  const plugin = item.plugin && item.plugin !== '' ? item.plugin : t('compat.pluginFallback')
  const fallbackAdapterPolicy = getAdapterCompatPolicy(DEFAULT_COMPAT_POLICY, item.plugin)
  const local = item.localVersion ?? '?'
  const remote = item.serverVersion ?? '?'

  switch (item.kind) {
    case 'dsh_unsupported':
      return {
        title: t('compat.item.dshUnsupportedTitle', { version: local }),
        detail: t('compat.item.dshUnsupportedDetail', {
          min: item.nextMinSupported ?? DSH_COMPAT_POLICY.minSupported,
        }),
      }
    case 'dsh_deprecated':
      return {
        title: t('compat.item.dshDeprecatedTitle', { version: local }),
        detail: t('compat.item.dshDeprecatedDetail', {
          nextMin: item.nextMinSupported ?? DSH_COMPAT_POLICY.nextMinSupported,
          trigger: item.nextMinTrigger ?? DSH_COMPAT_POLICY.nextMinTrigger,
        }),
      }
    case 'remote_dsh_unsupported':
      return {
        title: t('compat.item.remoteDshUnsupportedTitle', { server, version: remote }),
        detail: t('compat.item.remoteDshUnsupportedDetail', {
          min: item.nextMinSupported ?? DSH_COMPAT_POLICY.minSupported,
        }),
      }
    case 'remote_dsh_deprecated':
      return {
        title: t('compat.item.remoteDshDeprecatedTitle', { server, version: remote }),
        detail: t('compat.item.remoteDshDeprecatedDetail', {
          nextMin: item.nextMinSupported ?? DSH_COMPAT_POLICY.nextMinSupported,
          trigger: item.nextMinTrigger ?? DSH_COMPAT_POLICY.nextMinTrigger,
        }),
      }
    case 'plugin_deprecated':
      if (item.severity === 'hard') {
        return {
          title: t('compat.item.pluginUnsupportedTitle', { plugin, version: local }),
          detail: t('compat.item.pluginUnsupportedDetail', {
            plugin,
            min: item.nextMinSupported ?? fallbackAdapterPolicy?.minSupported ?? '?',
          }),
        }
      }
      return {
        title: t('compat.item.pluginDeprecatedTitle', { plugin, version: local }),
        detail: t('compat.item.pluginDeprecatedDetail', {
          plugin,
          nextMin: item.nextMinSupported ?? fallbackAdapterPolicy?.nextMinSupported ?? '?',
          trigger: item.nextMinTrigger ?? fallbackAdapterPolicy?.nextMinTrigger ?? '?',
        }),
      }
    case 'remote_plugin_deprecated':
      if (item.severity === 'hard') {
        return {
          title: t('compat.item.remotePluginUnsupportedTitle', { server, plugin, version: remote }),
          detail: t('compat.item.remotePluginUnsupportedDetail', {
            plugin,
            min: item.nextMinSupported ?? fallbackAdapterPolicy?.minSupported ?? '?',
          }),
        }
      }
      return {
        title: t('compat.item.remotePluginDeprecatedTitle', { server, plugin, version: remote }),
        detail: t('compat.item.remotePluginDeprecatedDetail', {
          plugin,
          nextMin: item.nextMinSupported ?? fallbackAdapterPolicy?.nextMinSupported ?? '?',
          trigger: item.nextMinTrigger ?? fallbackAdapterPolicy?.nextMinTrigger ?? '?',
        }),
      }
    case 'plugin_reload_pending': {
      const staged = item.stagedVersion ?? '?'
      const title = t('compat.item.pluginReloadPendingTitle', { plugin, staged })
      if (item.serverId !== undefined || item.serverName !== undefined) {
        const detail = item.serverVersion !== undefined && item.serverVersion !== ''
          ? t('compat.item.pluginReloadPendingBridgeDetail', {
              local,
              staged,
              server,
              serverVersion: remote,
            })
          : t('compat.item.pluginReloadPendingBridgeNoRemoteDetail', {
              local,
              staged,
              server,
            })
        return { title, detail }
      }
      return {
        title,
        detail: t('compat.item.pluginReloadPendingLocalDetail', { local, staged }),
      }
    }
    case 'plugin_bridge_blocked': {
      const title = t('compat.item.bridgeBlockedTitle', { server, plugin })
      if (item.reason === 'version-mismatch') {
        const detail = item.olderSide === 'local'
          ? t('compat.item.bridgeVersionOlderLocal', { plugin, local, server: remote })
          : item.olderSide === 'server'
            ? t('compat.item.bridgeVersionOlderServer', { plugin, local, server: remote })
            : t('compat.item.bridgeVersionMismatchUnknown', { plugin, local, server: remote })
        return { title, detail }
      }
      if (item.reason === 'declaration-mismatch') {
        return { title, detail: t('compat.item.bridgeDeclarationMismatch', { plugin }) }
      }
      if (item.reason === 'not-on-server') {
        return { title, detail: t('compat.item.bridgeNotOnServer', { plugin }) }
      }
      if (item.reason === 'unlisted-version') {
        return { title, detail: t('compat.item.bridgeUnlistedVersion', { plugin, local }) }
      }
      return { title, detail: t('compat.item.bridgeServerTooOld') }
    }
    case 'plugin_bridge_drift': {
      const title = t('compat.item.bridgeDriftTitle', { server, plugin })
      const detail = item.olderSide === 'local'
        ? t('compat.item.bridgeDriftOlderLocal', { local, server: remote })
        : item.olderSide === 'server'
          ? t('compat.item.bridgeDriftOlderServer', { local, server: remote })
          : t('compat.item.bridgeDriftUnknown', { local, server: remote })
      return { title, detail }
    }
  }
}

export function formatCompatPillLabel(
  severity: 'hard' | 'soft',
  count: number,
  t: Translate<MobileNavKey>,
): string {
  if (severity === 'hard') {
    return count <= 1 ? t('compat.pill.hardSingle') : t('compat.pill.hard', { count })
  }
  return count <= 1 ? t('compat.pill.softSingle') : t('compat.pill.soft', { count })
}
