import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { getRemoteStatusStore, type RemoteStatusSnapshot, type RemoteStatusStore } from '../../client-data/remote-status.ts'
import {
  dispatchOpenWorkspaceManage,
  listManageableRemoteServers,
} from '../../client-data/workspace-manage.ts'
import type { WorkspaceManageTranslator } from './CompactRemoteDirectoryBrowser.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'sidebar.workspaces.header.action': {
      kind: 'list'
      scope: 'root'
      owner: { readonly busy?: boolean }
    }
  }
}

const EMPTY_STATUS_SNAPSHOT: RemoteStatusSnapshot = Object.freeze({ ready: false, view: undefined })

export interface RemoteWorkspaceHeaderActionProps {
  readonly busy?: boolean | undefined
  readonly t: WorkspaceManageTranslator
  readonly statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> | undefined
  readonly probeRole?: ((refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>) | undefined
}

export function RemoteWorkspaceHeaderAction({
  busy,
  t,
  statusStore,
  probeRole = probeClientConfigRole,
}: RemoteWorkspaceHeaderActionProps): ReactNode {
  const [roleActive, setRoleActive] = useState(false)

  useEffect(() => {
    let disposed = false
    let generation = 0
    const syncRole = (refetch: boolean): void => {
      const current = ++generation
      void probeRole(refetch).then((role) => {
        if (disposed || current !== generation) return
        setRoleActive(role === 'client' || role === 'peer')
      })
    }
    syncRole(false)
    const onConfigChanged = (): void => { syncRole(true) }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
    }
    return () => {
      disposed = true
      generation += 1
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
    }
  }, [probeRole])

  const activeStore = roleActive ? (statusStore ?? getRemoteStatusStore()) : undefined
  const subscribe = useCallback(
    (listener: () => void) => (activeStore !== undefined ? activeStore.subscribe(listener) : () => {}),
    [activeStore],
  )
  const getSnapshot = useCallback(
    () => (activeStore !== undefined ? activeStore.getSnapshot() : EMPTY_STATUS_SNAPSHOT),
    [activeStore],
  )
  const snap = useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_STATUS_SNAPSHOT)

  if (!roleActive) return null
  const servers = listManageableRemoteServers(snap.view)
  if (servers.length === 0) return null

  const label = t('wsManage.addRemoteWorkspace')
  return (
    <button
      type="button"
      data-zen-remote="remote-ws-add-btn"
      aria-label={label}
      title={label}
      disabled={Boolean(busy)}
      onClick={() => dispatchOpenWorkspaceManage({ mode: 'create' })}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M1.75 4.25a1.25 1.25 0 0 1 1.25-1.25h3l1.35 1.5H13a1.25 1.25 0 0 1 1.25 1.25v2.25" />
        <path d="M8.5 12.75H3a1.25 1.25 0 0 1-1.25-1.25V4.25" />
        <path d="M11.75 9.25v5" />
        <path d="M9.25 11.75h5" />
      </svg>
    </button>
  )
}
