import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { isViaGatewayContext } from '../pwa-install-guide.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { getRemoteStatusStore, type RemoteStatusSnapshot, type RemoteStatusStore } from '../../client-data/remote-status.ts'
import {
  canManageViaGateway,
  dispatchCloseWorkspaceHeaderMenu,
  dispatchToggleWorkspaceHeaderMenu,
  getWorkspaceHeaderMenuOpen,
  listManageableRemoteServers,
  subscribeWorkspaceHeaderMenuOpen,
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
  readonly viaGateway?: boolean | undefined
}

export function RemoteWorkspaceHeaderAction({
  busy,
  t,
  statusStore,
  probeRole = probeClientConfigRole,
  viaGateway = typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined),
}: RemoteWorkspaceHeaderActionProps): ReactNode {
  const [roleActive, setRoleActive] = useState(false)
  const buttonRef = useRef<HTMLButtonElement | null>(null)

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

  const subscribeMenuOpen = useCallback(
    (listener: () => void) => (roleActive ? subscribeWorkspaceHeaderMenuOpen(listener) : () => {}),
    [roleActive],
  )
  const getMenuOpen = useCallback(
    () => (roleActive ? getWorkspaceHeaderMenuOpen() : false),
    [roleActive],
  )
  const menuOpen = useSyncExternalStore(subscribeMenuOpen, getMenuOpen, () => false)

  const servers = listManageableRemoteServers(snap.view)
  const triggerVisible = roleActive
    && canManageViaGateway(snap.view, { viaGateway, stale: snap.stale })
    && servers.length > 0
  const wasTriggerVisibleRef = useRef(false)

  useEffect(() => {
    const wasVisible = wasTriggerVisibleRef.current
    wasTriggerVisibleRef.current = triggerVisible
    if (wasVisible && !triggerVisible) {
      dispatchCloseWorkspaceHeaderMenu()
    }
  }, [triggerVisible])

  useEffect(() => () => {
    if (wasTriggerVisibleRef.current) {
      wasTriggerVisibleRef.current = false
      dispatchCloseWorkspaceHeaderMenu()
    }
  }, [])

  if (!triggerVisible) return null

  const toggleMenu = (): void => {
    const rect = buttonRef.current?.getBoundingClientRect?.()
    dispatchToggleWorkspaceHeaderMenu({
      left: rect?.left ?? 0,
      top: rect?.top ?? 0,
      right: rect?.right ?? 0,
      bottom: rect?.bottom ?? 0,
    })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>): void => {
    if (event.key !== 'ArrowDown') return
    event.preventDefault()
    toggleMenu()
  }

  const label = t('wsManage.addMenuTrigger')
  return (
    <button
      ref={buttonRef}
      type="button"
      data-zen-remote="remote-ws-add-btn"
      data-split="chevron"
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      aria-controls="zr-remote-ws-add-menu"
      aria-label={label}
      title={label}
      disabled={Boolean(busy)}
      onClick={toggleMenu}
      onKeyDown={handleKeyDown}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 12 12"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M2.5 4.5 6 8l3.5-3.5" />
      </svg>
    </button>
  )
}
