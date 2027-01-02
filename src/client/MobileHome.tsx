import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ReactNode, TouchEvent as ReactTouchEvent } from 'react'
import type { PropsLocale, PropsRuntime, PropsStore } from '@deepseek-ai/dsh-client-ui-slots'
import {
  IconChevronDownOutlineRegular,
  IconChevronLeftOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import { mainSessionIdOf } from './compat/types.ts'
import type { ConnectionStateLike, SessionId, UseConnectionState, UsePendingInteractions, WorkspaceId } from './compat/types.ts'
import {
  SETTINGS_AREA_SELECTOR,
  SETTINGS_MODAL_SELECTOR,
  findSettingsMenuItem,
  reportContractDegraded,
} from './compat/host-contracts.ts'
import { NS } from './locales.ts'
import { isPwaAuthLost, markPwaAuthLost } from './pwa-auth-lost.ts'
import { GO_HOME_EVENT, OPEN_SESSION_VIEW_EVENT, readSavedWorkspaceTitle, writeSavedWorkspaceTitle } from './nav-store.ts'
import { SESSION_LAYER, enterBaseLayer, hasLayer, popLayer, pushLayer } from './history-nav.ts'
import { isVirtual } from '../virtual-id.ts'

const PWA_INSTALL_LAYER = 'pwa-install-sheet'
const HOME_SHEET_LAYER = 'home-sheet'
import type { createNavStore } from './nav-store.ts'
import type { MobileNavKey } from './locales.ts'
import { dotState } from './session-dot.ts'
import { decideNewSessionAction } from '../client-data/new-session.ts'
import {
  deriveCompatWarnings,
  deriveCompatWarningsFromRemoteStatus,
  filterVisibleCompatWarnings,
  snoozeCompatWarnings7Days,
  snoozeCompatWarningsSession,
  type CompatWarningItem,
} from '../client-data/compat-warnings.ts'
import type { LocalPluginInfo } from '../client-data/plugin-bridge.ts'
import { compatPolicyEquals, type CompatPolicyBundle } from '../compat-policy.ts'
import { getRemoteStatusStore } from '../client-data/remote-status.ts'
import type { RemoteStatusSnapshot, RemoteStatusView } from '../client-data/remote-status.ts'
import { compatWarningPresentation, formatCompatPillLabel, formatCompatWarningCopy } from './compat-warning-copy.ts'
import { NoticeIcon } from './notifications/NoticeIcon.tsx'
import { useCopyFeedback } from './use-copy-feedback.ts'
import { setHostConnBannerVisible } from './notifications/banner-arbiter.ts'
import {
  canManageRemoteServer,
  dispatchOpenWorkspaceManage,
  listManageableRemoteServers,
} from '../client-data/workspace-manage.ts'
import {
  getPinnedVisibleRemoteWorkspaces,
  hiddenRemoteWorkspaceIds,
  subscribePinnedVisibleRemoteWorkspaces,
} from '../client-data/remote-workspace-visibility.ts'
import { normalizeSidebarLang } from '../client-data/remote-workspace-sidebar.ts'
import type { RemoteWorkspaceDisplay, SidebarLang } from '../client-data/remote-workspace-sidebar.ts'
import {
  buildMobileWorkspaceGroups,
  resolveMobileTopBarWorkspace,
  shouldSubscribeRemoteWorkspaceStatus,
} from './mobile-workspace-list.ts'
import type { MobileWorkspaceGroups, MobileWorkspaceRow } from './mobile-workspace-list.ts'
import { CLIENT_CONFIG_CHANGED_EVENT, clientConfig, refreshClientConfig, type ClientConfig } from './client-config.ts'
import { useFocusTrap } from './a11y/useFocusTrap.ts'
import { confirmDialog } from './ConfirmDialog.tsx'
import { MobileHomeChips, MobileHomeChipsSheetBody } from './MobileHomeChips.tsx'
import {
  filterCachedSessionRows,
  isLiveCatalogReady,
  MAX_CACHED_SESSION_ROWS,
  readCachedSessionRows,
  writeCachedSessionRows,
} from './session-list-cache.ts'
import type { CachedSessionRow, CatalogPhase } from './session-list-cache.ts'
import {
  detectPwaInstallPlatform,
  isPwaInstallGuideEligible,
  isPwaGatewayContext,
  isViaGatewayContext,
  isStandaloneDisplayMode,
  readPwaInstallSnooze,
  shouldOfferCopyLink,
  shouldShowPwaInstallGuide,
  writePwaInstallSnooze,
} from './pwa-install-guide.ts'
import type { StandaloneCheckWindow } from './pwa-install-guide.ts'

interface DeferredInstallPromptEvent {
  prompt: () => Promise<void>
  userChoice?: Promise<{ outcome: 'accepted' | 'dismissed' }>
}

interface DshPwaRuntime extends StandaloneCheckWindow {
  __DSH_PWA__?: {
    deferredInstallPrompt?: DeferredInstallPromptEvent | null
    revalidationStatus?: { status?: string; reason?: string } | null
    remindForeground?: (text?: string) => void
    pushFallback?: { active?: boolean; reason?: string } | null
    pushFailure?: { reason?: string } | null
  }
}

function localPluginsEqual(
  a: readonly LocalPluginInfo[] | undefined,
  b: readonly LocalPluginInfo[] | undefined,
): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    const ai = a[i]
    const bi = b[i]
    if (
      ai === undefined
      || bi === undefined
      || ai.plugin !== bi.plugin
      || ai.version !== bi.version
      || ai.stagedVersion !== bi.stagedVersion
      || ai.adapted !== bi.adapted
    ) {
      return false
    }
  }
  return true
}

export type MobileConnectionBannerState = 'offline' | 'disconnected' | 'connecting'

export interface ReconnectHostOptions {
  /** When false, a host without a live connection service must not reload the page. Default true. */
  allowReload?: boolean
}

export function resolveMobileConnectionBanner(input: {
  connectionState: ConnectionStateLike | undefined
  browserOffline: boolean
  revalidationUnreachable: boolean
  liveCatalogReady: boolean
}): MobileConnectionBannerState | null {
  if (input.browserOffline) return 'offline'
  if (input.connectionState === 'connected') return null
  if (input.connectionState === 'disconnected' || input.revalidationUnreachable) return 'disconnected'
  if (input.connectionState === 'connecting') return 'connecting'
  if (input.connectionState === undefined && !input.liveCatalogReady) return 'connecting'
  return null
}

const PWA_INSTALL_PROMPT_READY_EVENT = 'dsh-pwa:install-prompt-ready'
const PWA_APP_INSTALLED_EVENT = 'dsh-pwa:app-installed'
const EMPTY_SESSION_IDS: readonly string[] = []

export type MobileHomeProps =
  & PropsRuntime<'shell.overlay'>
  & PropsStore<ReturnType<typeof createNavStore>>
  & PropsLocale<typeof NS>
  & {
    openSession: (id: SessionId) => void
    startSession: (workspaceId?: WorkspaceId) => void
    downloadSessionLog: (id: SessionId) => void
    archiveSession: (id: SessionId) => Promise<void>
    useSessionPendingInteraction?: UsePendingInteractions
    useConnectionState?: UseConnectionState
    reconnectHost?: (opts?: ReconnectHostOptions) => void
    openSettingsDirect?: () => boolean
    openPluginsPanel?: () => void
  }

export const PHONE_QUERY = '(max-width: 767px)'
export const TABLET_QUERY = '(min-width: 768px) and (max-width: 1023px)'
export const ONLINE_RECONNECT_COOLDOWN_MS = 2000
export const NOTIFICATION_CLICK_EVENT = 'dsh-pwa:notification-click'

let pendingNotificationSession: string | null = null
let mountedMobileHomes = 0

export function setPendingNotificationSession(sessionId: string | null): void {
  pendingNotificationSession = typeof sessionId === 'string' && sessionId.trim() !== ''
    ? sessionId.trim()
    : null
}

export function consumePendingNotificationSession(): string | null {
  const sessionId = pendingNotificationSession
  pendingNotificationSession = null
  return sessionId
}

export function markMobileHomeMounted(): () => void {
  mountedMobileHomes += 1
  return () => {
    mountedMobileHomes = Math.max(0, mountedMobileHomes - 1)
  }
}

export function isMobileHomeMounted(): boolean {
  return mountedMobileHomes > 0
}

export function isPhoneViewport(): boolean {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
    return window.matchMedia(PHONE_QUERY).matches
  } catch {
    return false
  }
}

function matchLiveMobileShell(): boolean | undefined {
  try {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    return window.matchMedia(PHONE_QUERY).matches || window.matchMedia(TABLET_QUERY).matches
  } catch {
    return undefined
  }
}

/**
 * Peer cold start can deliver the local workspace baseline before the remote
 * workspace upsert arrives. A pinned remote id missing from a loaded catalog
 * waits this long before it is treated as deleted and reset to 'all'.
 */
export const REMOTE_WORKSPACE_ARRIVAL_GRACE_MS = 3000

const EMPTY_PENDING_MAP: ReadonlyMap<SessionId, unknown> = new Map()

const EMPTY_PENDING_HOOK: UsePendingInteractions =
  <S,>(sel: (m: ReadonlyMap<SessionId, unknown>) => S) => sel(EMPTY_PENDING_MAP)

const EMPTY_CONNECTION_HOOK: UseConnectionState =
  <S,>(sel: (state: ConnectionStateLike | undefined) => S) => sel(undefined)

const NOOP_REMOTE_STATUS_SUBSCRIBE = (): (() => void) => () => {}
const EMPTY_REMOTE_STATUS_SNAPSHOT: RemoteStatusSnapshot = Object.freeze({ ready: false, view: undefined })
const NOOP_REMOTE_STATUS_SNAPSHOT = (): RemoteStatusSnapshot => EMPTY_REMOTE_STATUS_SNAPSHOT

function readLocalStorage(): Storage | undefined {
  return typeof window !== 'undefined' && window.localStorage !== undefined
    ? window.localStorage
    : (typeof localStorage !== 'undefined' ? localStorage : undefined)
}

/**
 * Subscribe to the shared remote-status store only while the catalog
 * actually contains a `zr~` workspace or the filter sheet is open. A
 * local-only host (including one whose cached selection still names a remote
 * workspace) never calls `getRemoteStatusStore()`, so it never opens a
 * remote-status request.
 */
function useRemoteWorkspaceStatusSnapshot(enabled: boolean): RemoteStatusSnapshot {
  const store = useMemo(
    () => (enabled ? getRemoteStatusStore() : undefined),
    [enabled],
  )
  const subscribe = useMemo(
    () => (store === undefined ? NOOP_REMOTE_STATUS_SUBSCRIBE : store.subscribe),
    [store],
  )
  const getSnapshot = useMemo<() => RemoteStatusSnapshot>(
    () => (store === undefined ? NOOP_REMOTE_STATUS_SNAPSHOT : () => store.getSnapshot()),
    [store],
  )
  return useSyncExternalStore(subscribe, getSnapshot)
}

function RemoteWorkspaceMeta({ display }: { display: RemoteWorkspaceDisplay }) {
  const showExceptionDot = display.state !== 'online'
  return (
    <span data-mobile-nav="ws-remote-meta" data-zr-ws-state={display.state}>
      {display.hostName !== '' && (
        <span data-mobile-nav="ws-remote-host" title={display.hostName}>{display.hostName}</span>
      )}
      {showExceptionDot && (
        <span
          data-mobile-nav="ws-remote-status"
          data-zr-ws-state={display.state}
          role="img"
          aria-label={display.statusTooltip}
          title={display.statusTooltip}
        >
          <span data-mobile-nav="ws-remote-dot" aria-hidden="true" />
        </span>
      )}
    </span>
  )
}

/**
 * Workspace rows shared by the workspace-switcher drawer and the new-session
 * workspace drawer: remote section first (only when remote rows exist) with
 * clean name + host pill + status dot, followed by a non-collapsible local
 * section divider (only when both remote and local rows exist) and local rows.
 */
function MobileWorkspaceSheetRows({
  groups,
  selected,
  firstSection = false,
  onSelect,
  onManage,
  canManageRow,
  manageLabelFor,
  manageTitle,
  manageTitleFor,
}: {
  groups: MobileWorkspaceGroups<WorkspaceId>
  selected?: WorkspaceId | 'all'
  firstSection?: boolean
  onSelect: (row: MobileWorkspaceRow<WorkspaceId>) => void
  onManage?: (row: MobileWorkspaceRow<WorkspaceId>) => void
  canManageRow?: (row: MobileWorkspaceRow<WorkspaceId>) => boolean
  manageLabelFor?: (name: string) => string
  manageTitle?: string
  manageTitleFor?: (row: MobileWorkspaceRow<WorkspaceId>) => string
}) {
  const renderRow = (row: MobileWorkspaceRow<WorkspaceId>) => {
    const selectButton = row.kind === 'remote' ? (
      <button
        key={onManage ? undefined : row.workspaceId}
        type="button"
        data-mobile-nav="home-sheet-item"
        data-zr-ws-state={row.display.state}
        data-selected={selected === row.workspaceId ? '' : undefined}
        aria-current={selected === row.workspaceId ? 'true' : undefined}
        onClick={() => onSelect(row)}
      >
        <span data-mobile-nav="ws-item-name">{row.display.workspaceName}</span>
        <RemoteWorkspaceMeta display={row.display} />
      </button>
    ) : (
      <button
        key={onManage ? undefined : row.workspaceId}
        type="button"
        data-mobile-nav="home-sheet-item"
        data-selected={selected === row.workspaceId ? '' : undefined}
        aria-current={selected === row.workspaceId ? 'true' : undefined}
        onClick={() => onSelect(row)}
      >
        {row.title}
      </button>
    )
    if (onManage === undefined || (canManageRow !== undefined && !canManageRow(row))) {
      return selectButton
    }
    const rowName = row.kind === 'remote' ? (row.display.workspaceName || row.title) : row.title
    const ariaLabel = manageLabelFor !== undefined ? manageLabelFor(rowName) : rowName
    const title = manageTitleFor !== undefined ? manageTitleFor(row) : manageTitle
    return (
      <div key={row.workspaceId} data-mobile-nav="home-sheet-row">
        {selectButton}
        <button
          type="button"
          data-mobile-nav="ws-row-manage"
          aria-label={ariaLabel}
          title={title}
          onClick={() => onManage(row)}
        >
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.5 3.5a2.1 2.1 0 0 1 3 3L7 16l-4 1 1-4 9.5-9.5Z" />
          </svg>
        </button>
      </div>
    )
  }
  const remoteButtons = groups.remote.map(renderRow)
  const localButtons = groups.local.map(renderRow)
  return (
    <>
      {groups.remoteHeader !== undefined ? (
        <div role="group" aria-labelledby="zr-mws-section-remote">
          <div
            data-mobile-nav="home-sheet-section"
            data-zr-ws-section="remote"
            data-zr-ws-first={firstSection ? '1' : undefined}
            role="presentation"
          >
            <span id="zr-mws-section-remote" data-mobile-nav="home-sheet-section-title">
              {groups.remoteHeader.title}
            </span>
            <span data-mobile-nav="home-sheet-section-count">{groups.remoteHeader.count}</span>
          </div>
          {remoteButtons}
        </div>
      ) : remoteButtons}
      {groups.localHeader !== undefined ? (
        <div role="group" aria-labelledby="zr-mws-section-local">
          <div
            data-mobile-nav="home-sheet-section"
            data-zr-ws-section="local"
            role="presentation"
          >
            <span id="zr-mws-section-local" data-mobile-nav="home-sheet-section-title">
              {groups.localHeader.title}
            </span>
          </div>
          {localButtons}
        </div>
      ) : localButtons}
    </>
  )
}

/** Swipe geometry: reveal width of the archive action / settle threshold. */
const SWIPE_REVEAL = 88
const SWIPE_SETTLE = 44

/**
 * Direction-lock slop: total displacement before the gesture commits to
 * horizontal (card drag) or vertical (native scroll) — decided ONCE per
 * touch, the way native swipe rows do it. Before the lock nothing moves.
 */
const SWIPE_SLOP = 10
/** Horizontal wins only when clearly flatter than ~35° (|dx| > 1.4·|dy|). */
const SWIPE_SLOPE = 1.4

/**
 * One session row with swipe-left-to-archive (user request, 2026-08-25;
 * interaction redone after real-device feedback the same day).
 *
 * Native-pattern mechanics:
 * - **One-shot direction lock.** The first ~10px of displacement decides the
 *   whole gesture: clearly-flat movement (|dx| > 1.4·|dy|) locks to the card
 *   drag, anything else locks to native vertical scroll and the card never
 *   moves again for that touch. The first version re-judged every move
 *   sample, so a curvy upward scroll could flip mid-gesture into a drag.
 * - **Progressive reveal, iOS-mail style.** The wrapper clips (overflow:
 *   hidden) and the archive button is PARKED past the right edge, sliding in
 *   lock-step with the card (button shift = reveal + card shift). Nothing is
 *   pre-painted under the card, so a 1px drag shows a 1px slice of button
 *   edge — not a fully drawn button popping through a gap.
 * - At most one row open at a time (parent owns `open`); tapping an open or
 *   mid-drag card closes it instead of navigating.
 *
 * Touch-only by design — the list only exists on the phone breakpoint.
 */
function SwipeRow({ open, onOpenChange, onArchive, archiveLabel, children }: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onArchive: () => void
  archiveLabel: string
  children: (guardClick: (navigate: () => void) => void) => ReactNode
}) {
  const start = useRef<{ x: number, y: number } | null>(null)
  const lock = useRef<'h' | 'v' | null>(null)
  const [drag, setDrag] = useState<number | null>(null)
  // Ref mirror of `drag`: touchend must read the LATEST position even when
  // the browser delivers move+end in one task (coalesced touch events) —
  // the state value in this render's closure can be a frame stale.
  const dragRef = useRef<number | null>(null)
  const moveTo = (value: number | null): void => {
    dragRef.current = value
    setDrag(value)
  }

  const base = open ? -SWIPE_REVEAL : 0
  const shift = drag ?? base
  const dragging = drag !== null

  const onTouchStart = (e: ReactTouchEvent): void => {
    const t = e.touches[0]
    if (t === undefined) return
    start.current = { x: t.clientX, y: t.clientY }
    lock.current = null
  }
  const onTouchMove = (e: ReactTouchEvent): void => {
    const s = start.current
    const t = e.touches[0]
    if (s === null || t === undefined) return
    const dx = t.clientX - s.x
    const dy = t.clientY - s.y
    if (lock.current === null) {
      if (Math.hypot(dx, dy) < SWIPE_SLOP) return
      lock.current = Math.abs(dx) > SWIPE_SLOPE * Math.abs(dy) ? 'h' : 'v'
      if (lock.current === 'v') return
      start.current = { x: t.clientX, y: t.clientY }
      return
    }
    if (lock.current === 'v') return
    moveTo(Math.max(-SWIPE_REVEAL, Math.min(0, base + dx)))
  }
  const onTouchEnd = (): void => {
    start.current = null
    if (lock.current !== 'h') return
    const settled = (dragRef.current ?? base) < -SWIPE_SETTLE
    moveTo(null)
    onOpenChange(settled)
  }

  const guardClick = (navigate: () => void): void => {
    if (open || lock.current === 'h') onOpenChange(false)
    else navigate()
  }

  const motion = dragging ? { transition: 'none' as const } : {}
  const swiping = dragging || open
  return (
    <li
      data-mobile-nav="home-swipe"
      data-swiping={swiping ? '1' : undefined}
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
    >
      <button
        type="button"
        data-mobile-nav="home-archive"
        tabIndex={open ? 0 : -1}
        aria-hidden={!open}
        style={swiping ? { transform: `translateX(${SWIPE_REVEAL + shift}px)`, ...motion } : undefined}
        onClick={onArchive}
      >
        {archiveLabel}
      </button>
      <div
        data-mobile-nav="home-swipe-card"
        style={swiping ? { transform: `translateX(${shift}px)`, ...motion } : undefined}
      >
        {children(guardClick)}
      </div>
    </li>
  )
}

/** Live matchMedia hook for the phone breakpoint. */
function usePhone(): boolean {
  const [phone, setPhone] = useState(() => window.matchMedia(PHONE_QUERY).matches)
  useEffect(() => {
    const query = window.matchMedia(PHONE_QUERY)
    const onChange = (event: MediaQueryListEvent) => setPhone(event.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return phone
}

/** Live matchMedia hook for the tablet breakpoint (768px–1023px). */
function useTablet(): boolean {
  const [tablet, setTablet] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(TABLET_QUERY).matches
      : false,
  )
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const query = window.matchMedia(TABLET_QUERY)
    const onChange = (event: MediaQueryListEvent) => setTablet(event.matches)
    query.addEventListener?.('change', onChange)
    return () => query.removeEventListener?.('change', onChange)
  }, [])
  return tablet
}

/**
 * The site's own favicon, read at runtime from `document.head` (real-device
 * round 2 feedback: a home-screen logo, without shipping any trademarked
 * asset in this repo). A one-time lazy read is enough — the gateway/host
 * writes this `<link>` before the client bundle ever runs (same "first
 * frame" guarantee AGENTS.md documents for `viewport-fit=cover`), and
 * favicons do not change at runtime in practice, so there is no case here
 * that justifies a MutationObserver.
 */
export function resolveSiteIcon(
  raw: string | undefined,
  origin: string,
): { href: string | undefined; builtinBadge: boolean } {
  if (raw === undefined) return { href: undefined, builtinBadge: false }
  try {
    const parsed = new URL(raw, origin)
    if (parsed.pathname === '/pwa/icons/icon.svg' || parsed.pathname === '/pwa/icons/badge.svg') {
      parsed.pathname = '/pwa/icons/badge.svg'
      return { href: parsed.href, builtinBadge: true }
    }
  } catch {
    return { href: raw, builtinBadge: false }
  }
  return { href: raw, builtinBadge: false }
}

function useSiteIcon(): { href: string | undefined; builtinBadge: boolean } {
  const [siteIcon] = useState(() =>
    resolveSiteIcon(document.querySelector<HTMLLinkElement>('link[rel~="icon"]')?.href, window.location.origin),
  )
  return siteIcon
}

// Timestamps use the browser's own locale data — no dictionary keys, correct
// plurals everywhere. Deliberately NOT `document.documentElement.lang`: the
// shell stamps zh-CN there while the UI copy follows the browser languages
// (measured 2026-08-17), so the html attribute would print Chinese times in
// an English UI.
const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'numeric', day: 'numeric' })

/**
 * Relative timestamp for a session row.
 * @param at - epoch milliseconds.
 * @returns "now" / "3 minutes ago" / "5/12", localized.
 */
function relativeTime(at: number): string {
  const elapsed = Date.now() - at
  if (elapsed < 60_000) return relative.format(0, 'second')
  if (elapsed < 3_600_000) return relative.format(-Math.floor(elapsed / 60_000), 'minute')
  if (elapsed < 86_400_000) return relative.format(-Math.floor(elapsed / 3_600_000), 'hour')
  if (elapsed < 604_800_000) return relative.format(-Math.floor(elapsed / 86_400_000), 'day')
  return shortDate.format(at)
}

function statusLine(dot: StateDotState | undefined, t: (key: MobileNavKey) => string): string | undefined {
  return dot === 'ongoing' ? t('homeStatusOngoing')
    : dot === 'warning' ? t('homeStatusWarning')
    : dot === 'done' ? t('homeStatusDone')
    : undefined
}

/**
 * Phone home screen: the full-screen session list that owns the first level
 * of the page stack. Renders nothing at or above 768px — the tablet drawer
 * and the desktop layout stay exactly as they were.
 *
 * All data comes from the standard kit (`useSessions` / `useWorkspaces`) and
 * all navigation from the injected official actions; nothing here reads the
 * official DOM.
 */
export function MobileHome({
  useSessions,
  useWorkspaces,
  useSessionPendingInteraction,
  useConnectionState,
  reconnectHost,
  openSettingsDirect,
  openPluginsPanel,
  useStore,
  actions,
  openSession,
  startSession,
  downloadSessionLog,
  archiveSession,
  t,
}: MobileHomeProps) {
  const phone = usePhone()
  const tablet = useTablet()
  const siteIcon = useSiteIcon()
  const [iconBroken, setIconBroken] = useState(false)
  const view = useStore((s) => s.view)
  const pinned = useStore((s) => s.workspace)
  const sessions = useSessions((s) => s)
  const workspaces = useWorkspaces((s) => s)
  const connectionHook = useConnectionState ?? EMPTY_CONNECTION_HOOK
  const connectionState = connectionHook((s) => s)
  const [browserOffline, setBrowserOffline] = useState(() =>
    typeof navigator !== 'undefined' && navigator.onLine === false,
  )
  const [revalidationUnreachable, setRevalidationUnreachable] = useState(() =>
    typeof window !== 'undefined'
    && (window as DshPwaRuntime).__DSH_PWA__?.revalidationStatus?.status === 'unreachable',
  )
  const [sheet, setSheet] = useState<'filter' | 'chips' | 'new-session' | null>(null)
  const [wsManageMode, setWsManageMode] = useState(false)
  const [installGuideOpen, setInstallGuideOpen] = useState(false)
  const pwaInstallUrlInputRef = useRef<HTMLInputElement | null>(null)
  const suppressNextPwaUrlFocusSelectRef = useRef(false)
  const selectPwaInstallUrlInput = useCallback((input: HTMLInputElement | null, focusInput = false): void => {
    if (input === null || input.isConnected === false) return
    try {
      if (focusInput) {
        suppressNextPwaUrlFocusSelectRef.current = true
        input.focus?.()
      }
      input.select?.()
    } catch {
      // Ignore selection errors in restricted WebViews.
    } finally {
      if (focusInput) {
        suppressNextPwaUrlFocusSelectRef.current = false
      }
    }
  }, [])
  const linkCopy = useCopyFeedback({
    resetMs: 2000,
    onCopyFailed: () => {
      selectPwaInstallUrlInput(pwaInstallUrlInputRef.current, true)
    },
  })
  const [hideInactiveRemote, setHideInactiveRemote] = useState(true)
  const [localCompatConfig, setLocalCompatConfig] = useState<{
    readonly localDshVersion?: string
    readonly localPlugins?: readonly LocalPluginInfo[]
    readonly compatPolicy?: CompatPolicyBundle
  }>({})
  const [pinnedWsVersion, setPinnedWsVersion] = useState(0)
  const [standalonePwa, setStandalonePwa] = useState(() =>
    isStandaloneDisplayMode(
      typeof window !== 'undefined' ? (window as DshPwaRuntime) : undefined,
      typeof document !== 'undefined' ? document : undefined,
    ),
  )
  const [hasDeferredInstallPrompt, setHasDeferredInstallPrompt] = useState(() =>
    typeof window !== 'undefined'
      ? Boolean((window as DshPwaRuntime).__DSH_PWA__?.deferredInstallPrompt)
      : false,
  )
  const [installSnoozedUntil, setInstallSnoozedUntil] = useState(() =>
    readPwaInstallSnooze(typeof localStorage !== 'undefined' ? localStorage : null),
  )
  const [compatExpanded, setCompatExpanded] = useState(false)
  const [compatSnoozeTick, setCompatSnoozeTick] = useState(0)
  const [remoteGraceExpiredFor, setRemoteGraceExpiredFor] = useState<WorkspaceId | null>(null)
  const runningIdsRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (typeof window === 'undefined') return
    const win = window as DshPwaRuntime
    const refreshStandalone = (): void => {
      const nextStandalone = isStandaloneDisplayMode(win, typeof document !== 'undefined' ? document : undefined)
      setStandalonePwa(nextStandalone)
      if (nextStandalone) setInstallGuideOpen(false)
    }
    const onPromptReady = (): void => {
      setHasDeferredInstallPrompt(Boolean(win.__DSH_PWA__?.deferredInstallPrompt))
    }
    const onInstalled = (): void => {
      setHasDeferredInstallPrompt(false)
      setStandalonePwa(true)
      setInstallGuideOpen(false)
    }
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(display-mode: standalone)') : null
    mq?.addEventListener?.('change', refreshStandalone)
    window.addEventListener(PWA_INSTALL_PROMPT_READY_EVENT, onPromptReady)
    window.addEventListener(PWA_APP_INSTALLED_EVENT, onInstalled)
    return () => {
      mq?.removeEventListener?.('change', refreshStandalone)
      window.removeEventListener(PWA_INSTALL_PROMPT_READY_EVENT, onPromptReady)
      window.removeEventListener(PWA_APP_INSTALLED_EVENT, onInstalled)
    }
  }, [])
  const onlineReconnectStateRef = useRef({
    active: phone || tablet,
    connectionState,
    revalidationUnreachable,
    reconnectHost,
  })
  onlineReconnectStateRef.current = {
    active: phone || tablet,
    connectionState,
    revalidationUnreachable,
    reconnectHost,
  }
  const lastOnlineReconnectAtRef = useRef<number | null>(null)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const onOnline = (): void => {
      setBrowserOffline(false)
      if (isPwaAuthLost()) return
      const current = onlineReconnectStateRef.current
      const active = matchLiveMobileShell() ?? current.active
      if (!active) return
      if (current.connectionState === 'disconnected' || current.revalidationUnreachable) {
        if (typeof current.reconnectHost !== 'function') return
        const now = Date.now()
        if (
          lastOnlineReconnectAtRef.current !== null
          && now - lastOnlineReconnectAtRef.current < ONLINE_RECONNECT_COOLDOWN_MS
        ) {
          return
        }
        lastOnlineReconnectAtRef.current = now
        current.reconnectHost({ allowReload: false })
      }
    }
    const onOffline = (): void => setBrowserOffline(true)
    const onRevalidation = (ev: Event): void => {
      const detail = (ev as CustomEvent<{ status?: string }>).detail
      setRevalidationUnreachable(detail?.status === 'unreachable')
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('dsh-pwa:revalidation-status', onRevalidation)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('dsh-pwa:revalidation-status', onRevalidation)
    }
  }, [])
  useEffect(() => {
    if (connectionState === 'connected') setRevalidationUnreachable(false)
  }, [connectionState])
  useEffect(() => {
    if (standalonePwa) setInstallGuideOpen(false)
  }, [standalonePwa])
  useEffect(() => {
    const prev = runningIdsRef.current
    const next = new Set<string>()
    for (const id of sessions.ids) {
      const row = sessions.byId[id]
      if (row === undefined) continue
      if (row.running) next.add(id)
      else if (prev.has(id)) {
        const pwa = typeof window !== 'undefined' ? (window as DshPwaRuntime).__DSH_PWA__ : undefined
        pwa?.remindForeground?.()
      }
    }
    runningIdsRef.current = next
  }, [sessions.ids, sessions.byId])

  const configMountedRef = useRef(true)
  const configSeqRef = useRef(0)
  const appliedConfigSeqRef = useRef(0)
  const applyClientConfigRef = useRef((cfg: ClientConfig): void => {
    setHideInactiveRemote(cfg.hideInactiveRemoteWorkspaces)
    setLocalCompatConfig((prev) => {
      const next = {
        ...(cfg.localDshVersion !== undefined ? { localDshVersion: cfg.localDshVersion } : {}),
        ...(cfg.localPlugins !== undefined ? { localPlugins: cfg.localPlugins } : {}),
        ...(cfg.compatPolicy !== undefined ? { compatPolicy: cfg.compatPolicy } : {}),
      }
      if (
        prev.localDshVersion === next.localDshVersion
        && compatPolicyEquals(prev.compatPolicy, next.compatPolicy)
        && localPluginsEqual(prev.localPlugins, next.localPlugins)
      ) {
        return prev
      }
      return next
    })
  })

  useEffect(() => {
    configMountedRef.current = true
    const applyOrdered = (token: number, cfg: ClientConfig | undefined): void => {
      if (!configMountedRef.current || cfg === undefined || token < appliedConfigSeqRef.current) return
      appliedConfigSeqRef.current = token
      applyClientConfigRef.current(cfg)
    }
    const load = (): void => {
      const token = ++configSeqRef.current
      appliedConfigSeqRef.current = token
      void clientConfig().then((cfg) => applyOrdered(token, cfg))
    }
    const refresh = (): void => {
      const token = ++configSeqRef.current
      void refreshClientConfig().then((cfg) => applyOrdered(token, cfg))
    }
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refresh()
      }
    }
    load()
    window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, load)
    window.addEventListener('focus', refresh)
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      configMountedRef.current = false
      window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, load)
      window.removeEventListener('focus', refresh)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [])
  const hasConnectedRef = useRef(connectionState === 'connected')
  const prevConnectionStateRef = useRef(connectionState)
  useEffect(() => {
    const prev = prevConnectionStateRef.current
    prevConnectionStateRef.current = connectionState
    if (connectionState !== 'connected') return
    if (!hasConnectedRef.current) {
      hasConnectedRef.current = true
      return
    }
    if (prev === 'connected') return
    const token = ++configSeqRef.current
    void refreshClientConfig().then((cfg) => {
      if (!configMountedRef.current || cfg === undefined || token < appliedConfigSeqRef.current) return
      appliedConfigSeqRef.current = token
      applyClientConfigRef.current(cfg)
    })
  }, [connectionState])
  /** The one row whose archive action is swiped open (null = none). */
  const [swipeOpen, setSwipeOpen] = useState<SessionId | null>(null)
  const pendingHook = useSessionPendingInteraction ?? EMPTY_PENDING_HOOK
  const pending = pendingHook((m) => m)

  const onArchiveRow = (id: SessionId): void => {
    setSwipeOpen(null)
    void confirmDialog({
      title: t('infoArchive'),
      body: t('infoArchiveConfirm'),
      confirmLabel: t('infoArchive'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    }).then((confirmed) => {
      if (!confirmed) return
      void archiveSession(id)
    })
  }

  // 0.1.7: SessionListState.current is gone — the main-view session derives
  // from the catalog rows (mainSessionIdOf = official uiSession.publishMain's
  // pick). One read shared by the filter default, the highlight row, and the
  // two page-stack props below.
  const current = mainSessionIdOf(sessions.byId)
  const sessionsPhase: CatalogPhase = sessions.phase
  const workspacesPhase: CatalogPhase = workspaces.phase
  const workspacesLoaded = workspacesPhase === 'ready'
  const selectedWorkspace = pinned === null || pinned === 'all'
    ? undefined
    : workspaces.items.find((item) => item.workspaceId === pinned)
  const pinnedIsRemote = pinned !== null && pinned !== 'all' && isVirtual(pinned)
  const selectedWorkspaceMissing = pinned !== null && pinned !== 'all' && workspacesLoaded && selectedWorkspace === undefined
  const missingSavedWorkspace = selectedWorkspaceMissing
    && (!pinnedIsRemote || (pinned !== null && remoteGraceExpiredFor === pinned))
  const awaitingRemoteWorkspace = pinnedIsRemote && selectedWorkspaceMissing && !missingSavedWorkspace
  const selected: WorkspaceId | 'all' = missingSavedWorkspace ? 'all' : (pinned ?? 'all')
  const viaGatewayContext = isViaGatewayContext(
    typeof window !== 'undefined' ? (window as DshPwaRuntime) : undefined,
    typeof document !== 'undefined' ? document : undefined,
  )
  const needsRemoteWorkspaceStatus = shouldSubscribeRemoteWorkspaceStatus(workspaces.items)
  const remoteStatusSnap = useRemoteWorkspaceStatusSnapshot(
    (phone || tablet) && (needsRemoteWorkspaceStatus || viaGatewayContext || sheet === 'filter'),
  )
  const remoteStatusView = remoteStatusSnap.view
  const compatState = useMemo(() => {
    void compatSnoozeTick
    let items: readonly CompatWarningItem[] = []
    if (remoteStatusSnap.ready && remoteStatusSnap.view !== undefined) {
      const mergedView: RemoteStatusView = {
        ...remoteStatusSnap.view,
        ...(remoteStatusSnap.view.localDshVersion === undefined && localCompatConfig.localDshVersion !== undefined
          ? { localDshVersion: localCompatConfig.localDshVersion }
          : {}),
        ...(remoteStatusSnap.view.localPlugins === undefined && localCompatConfig.localPlugins !== undefined
          ? { localPlugins: localCompatConfig.localPlugins }
          : {}),
        ...(remoteStatusSnap.view.compatPolicy === undefined && localCompatConfig.compatPolicy !== undefined
          ? { compatPolicy: localCompatConfig.compatPolicy }
          : {}),
      }
      items = deriveCompatWarningsFromRemoteStatus(mergedView)
    } else if (
      localCompatConfig.localDshVersion !== undefined
      || localCompatConfig.localPlugins !== undefined
    ) {
      items = deriveCompatWarnings({
        localDshVersion: localCompatConfig.localDshVersion,
        localPlugins: localCompatConfig.localPlugins,
        compatPolicy: localCompatConfig.compatPolicy,
        servers: [],
      })
    }
    if (items.length === 0) {
      return {
        all: [] as readonly CompatWarningItem[],
        visible: [] as readonly CompatWarningItem[],
        visibleHard: [] as readonly CompatWarningItem[],
        visibleSoft: [] as readonly CompatWarningItem[],
      }
    }
    const sessionStore = typeof window !== 'undefined' ? window.sessionStorage : undefined
    return filterVisibleCompatWarnings(items, Date.now(), sessionStore, readLocalStorage())
  }, [remoteStatusSnap.ready, remoteStatusSnap.view, localCompatConfig, compatSnoozeTick])
  const [filterStatusFresh, setFilterStatusFresh] = useState(false)
  const filterRefreshSeqRef = useRef(0)
  const filterBaselineRef = useRef<{ active: boolean; view: RemoteStatusView | undefined } | null>(null)
  const filterGatewayActive = phone && viaGatewayContext && sheet === 'filter'
  if (filterGatewayActive) {
    if (filterBaselineRef.current === null || !filterBaselineRef.current.active) {
      filterBaselineRef.current = {
        active: true,
        view: remoteStatusSnap.view,
      }
    }
  } else {
    filterBaselineRef.current = null
  }
  const filterOpenedView = filterBaselineRef.current?.view
  useEffect(() => {
    const seq = ++filterRefreshSeqRef.current
    if (!filterGatewayActive) {
      setFilterStatusFresh(false)
      return
    }
    setFilterStatusFresh(false)
    void getRemoteStatusStore().refresh().then(
      (ok) => {
        if (seq !== filterRefreshSeqRef.current) return
        setFilterStatusFresh(ok)
      },
      () => {
        if (seq !== filterRefreshSeqRef.current) return
        setFilterStatusFresh(false)
      },
    )
  }, [filterGatewayActive])

  useEffect(() => {
    if (!phone) {
      consumePendingNotificationSession()
      return
    }
    if (!selectedWorkspaceMissing) {
      if (remoteGraceExpiredFor !== null) setRemoteGraceExpiredFor(null)
      return
    }
    if (pinned === null || pinned === 'all' || !isVirtual(pinned)) return
    if (remoteGraceExpiredFor === pinned) return
    const remoteId = pinned
    const timer = setTimeout(() => setRemoteGraceExpiredFor(remoteId), REMOTE_WORKSPACE_ARRIVAL_GRACE_MS)
    ;(timer as { unref?: () => void }).unref?.()
    return () => clearTimeout(timer)
  }, [phone, selectedWorkspaceMissing, pinned, remoteGraceExpiredFor])

  useEffect(() => {
    if (!phone) return
    if (selectedWorkspace !== undefined) {
      writeSavedWorkspaceTitle(selectedWorkspace.title)
    } else if (missingSavedWorkspace) {
      actions.filter('all')
    }
  }, [phone, selectedWorkspace, missingSavedWorkspace, actions])

  useEffect(() => subscribePinnedVisibleRemoteWorkspaces(() => setPinnedWsVersion((v) => v + 1)), [])

  const rawDeletingSessionIds = (workspaces as { readonly deletingSessionIds?: readonly string[] }).deletingSessionIds
  const deletingSessionIds = Array.isArray(rawDeletingSessionIds) ? rawDeletingSessionIds : EMPTY_SESSION_IDS

  const hiddenFilterWorkspaceIds = useMemo(() => {
    if (!hideInactiveRemote) return new Set<string>()
    return hiddenRemoteWorkspaceIds(workspaces.items, {
      archivedIds: workspaces.archivedSessionIds,
      deletingIds: deletingSessionIds,
      sessionsById: sessions.byId,
      currentSessionId: current,
      pinnedWorkspaceIds: getPinnedVisibleRemoteWorkspaces(),
    })
  }, [hideInactiveRemote, workspaces.items, workspaces.archivedSessionIds, deletingSessionIds, sessions.byId, current, pinnedWsVersion])

  const filterWorkspaces = useMemo(
    () => workspaces.items.filter((item) => !hiddenFilterWorkspaceIds.has(item.workspaceId) || selected === item.workspaceId),
    [workspaces.items, hiddenFilterWorkspaceIds, selected],
  )

  const allVisibleRows = useMemo(() => {
    const archived = new Set(workspaces.archivedSessionIds)
    const deleting = new Set(deletingSessionIds)
    return sessions.ids
      .flatMap((id) => {
        const row = sessions.byId[id]
        return row === undefined ? [] : [row]
      })
      // Blank sessions are the New Session placeholders the official sidebar
      // hides too; subagents belong to their parent's session view, excluded
      // by their durable origin. Fork children also carry parentId but no
      // origin — they must stay listed, so parentage is never a filter here
      // (issue #9: forked branches were invisible on the phone).
      .filter((row) => !row.blank && row.origin !== 'subagent')
      .filter((row) => !archived.has(row.id) && !deleting.has(row.id))
      // A session that never completed a single turn is not established yet —
      // creating one from the FAB and backing out leaves these behind, and
      // they pile up as basename-titled rows (user report, 2026-08-25). The
      // host's sessionStats projection rides every list row; `turns` counts
      // turns with at least one CLOSED step, and cancelled steps count too,
      // so an interrupted first reply still shows. Keep when: it is the
      // current session (highlight row), it is running (first reply in
      // flight), it earned a title, or the projection is absent (no signal —
      // show rather than silently hide).
      .filter((row) => {
        if (row.id === current || row.running || row.title !== undefined) return true
        const stats = (row.projectionValues as { sessionStats?: { turns?: number } } | undefined)?.sessionStats
        return stats?.turns === undefined || stats.turns > 0
      })
      .sort((a, b) => b.updatedAt - a.updatedAt)
  }, [sessions.ids, sessions.byId, current, workspaces.archivedSessionIds, deletingSessionIds])

  const rows = useMemo(() => {
    if (selectedWorkspace === undefined) return selected === 'all' ? allVisibleRows : []
    const scope = new Set(selectedWorkspace.sessionIds)
    return allVisibleRows.filter((row) => scope.has(row.id))
  }, [allVisibleRows, selected, selectedWorkspace])

  const cachedAll = useMemo(() => readCachedSessionRows(), [])
  const liveCatalogReady = isLiveCatalogReady({
    sessionsPhase,
    workspacesPhase,
  })
  const useCached = !liveCatalogReady && cachedAll.length > 0

  const lastCacheDigestRef = useRef<string>('')
  useEffect(() => {
    if (!liveCatalogReady || awaitingRemoteWorkspace) return
    const wsBySession = new Map<SessionId, string[]>()
    for (const ws of workspaces.items) {
      for (const sid of ws.sessionIds) {
        const list = wsBySession.get(sid)
        if (list !== undefined) list.push(ws.workspaceId)
        else wsBySession.set(sid, [ws.workspaceId])
      }
    }
    const snapshot: CachedSessionRow[] = []
    for (const row of allVisibleRows.slice(0, MAX_CACHED_SESSION_ROWS)) {
      const dot = dotState(row, pending.has(row.id))
      const status = statusLine(dot, t)
      const entry: CachedSessionRow = {
        id: row.id,
        displayTitle: row.displayTitle,
        updatedAt: row.updatedAt,
        workspaceIds: wsBySession.get(row.id) ?? [],
      }
      if (status !== undefined) entry.statusText = status
      if (dot !== undefined) entry.dot = dot
      snapshot.push(entry)
    }
    const digest = snapshot
      .map((s) => `${s.id}:${s.updatedAt}:${s.displayTitle}:${s.dot ?? ''}:${s.statusText ?? ''}:${s.workspaceIds.join(',')}`)
      .join('\n')
    if (digest === lastCacheDigestRef.current) return
    lastCacheDigestRef.current = digest
    writeCachedSessionRows(snapshot)
  }, [liveCatalogReady, awaitingRemoteWorkspace, workspaces.items, allVisibleRows, pending, t])

  const showCachedRows = useCached || (awaitingRemoteWorkspace && cachedAll.length > 0)
  const displayRows = useMemo(() => {
    if (showCachedRows) {
      const deleting = new Set(deletingSessionIds)
      return filterCachedSessionRows(cachedAll, selected)
        .filter((c) => !deleting.has(c.id))
        .map((c) => {
          const out: {
            id: SessionId
            displayTitle: string
            updatedAt: number
            dot?: StateDotState
            status?: string
          } = {
            id: c.id,
            displayTitle: c.displayTitle,
            updatedAt: c.updatedAt,
          }
          if (c.dot !== undefined) out.dot = c.dot
          if (c.statusText !== undefined) out.status = c.statusText
          return out
        })
    }
    return rows.map((row) => {
      const dot = dotState(row, pending.has(row.id))
      const status = statusLine(dot, t)
      const out: {
        id: SessionId
        displayTitle: string
        updatedAt: number
        dot?: StateDotState
        status?: string
      } = {
        id: row.id,
        displayTitle: row.displayTitle,
        updatedAt: row.updatedAt,
      }
      if (dot !== undefined) out.dot = dot
      if (status !== undefined) out.status = status
      return out
    })
  }, [showCachedRows, cachedAll, selected, deletingSessionIds, rows, pending, t])

  // The session header's back button (session scope) cannot hold this
  // store directly — a handle mounts under exactly one scope, and this one
  // is already root-scoped here (see nav-store.ts) — so it dispatches
  // GO_HOME_EVENT instead and this, the store's actual owner, applies it.
  //
  // Both directions go through the history layer (history-nav.ts) so
  // Android's system back gesture lands on the session→list step instead of
  // exiting the PWA. GO_HOME_EVENT rewinds rather than setting the store: the
  // store is only ever moved home by the layer's own close callback, so the
  // history stack and the page stack cannot drift apart. The direct
  // `show('home')` fallback covers a session view that was somehow entered
  // without a layer (a restored session, a host that blocks pushState).
  useEffect(() => {
    if (!phone) return
    const showSessionView = (): void => {
      if (!phone || !isPhoneViewport() || isPwaAuthLost()) return
      pendingAfterSheetCloseRef.current = null
      setSheet(null)
      actions.show('session')
      enterBaseLayer({ id: SESSION_LAYER, close: () => actions.show('home') })
    }
    const pendingSessionId = isPhoneViewport() && !isPwaAuthLost() ? consumePendingNotificationSession() : null
    if (pendingSessionId !== null) showSessionView()
    const onGoHome = (): void => {
      if (hasLayer(SESSION_LAYER)) popLayer(SESSION_LAYER)
      else {
        popLayer(SESSION_LAYER)
        actions.show('home')
      }
    }
    const onNotificationClick = (event: Event): void => {
      if (!phone || !isPhoneViewport() || isPwaAuthLost()) return
      const detail = (event as CustomEvent<{ sessionId?: string | null }>).detail
      const sessionId = typeof detail?.sessionId === 'string' ? detail.sessionId.trim() : ''
      if (!sessionId) return
      consumePendingNotificationSession()
      showSessionView()
    }
    window.addEventListener(GO_HOME_EVENT, onGoHome)
    window.addEventListener(OPEN_SESSION_VIEW_EVENT, showSessionView)
    window.addEventListener(NOTIFICATION_CLICK_EVENT, onNotificationClick)
    const releaseMounted = markMobileHomeMounted()
    return () => {
      releaseMounted()
      window.removeEventListener(GO_HOME_EVENT, onGoHome)
      window.removeEventListener(OPEN_SESSION_VIEW_EVENT, showSessionView)
      window.removeEventListener(NOTIFICATION_CLICK_EVENT, onNotificationClick)
    }
  }, [actions, phone])

  useEffect(() => {
    const onAuthLost = (): void => {
      markPwaAuthLost()
      consumePendingNotificationSession()
    }
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('dsh-pwa:auth-lost', onAuthLost)
    }
    return () => {
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('dsh-pwa:auth-lost', onAuthLost)
      }
    }
  }, [])

  // Mirror the current phone view onto the AppFrame element itself so CSS inside
  // the main column (session header hide + fade strip gate) can key off a direct
  // ancestor attribute instead of relying solely on cross-subtree body:has(...)
  // invalidation on iOS WebKit (especially across installViewportHeal's display
  // toggle on standalone PWA launch).
  useLayoutEffect(() => {
    const frame = document.querySelector<HTMLElement>('[data-mobile-nav="frame"]')
      ?? document.querySelector('[data-shell-overlay]')?.parentElement
      ?? null
    if (!phone || frame === null) {
      frame?.removeAttribute('data-mobile-view')
      return
    }
    frame.setAttribute('data-mobile-view', view)
    // DSH 0.2.2-rc.1+ puts `inert=""` on `[class$="_sidebarCol"]` while
    // `drawer && sidebarCollapsed` (< 768px). Because home.css.ts already
    // hides sidebarCol with `display: none !important`, `inert` is redundant
    // for accessibility/tab order, but per HTML spec an `inert` ancestor
    // suppresses synthetic `.click()` (breaking openSettings and harvested
    // sidebar-footer chips) and blocks pointer events inside non-portal
    // sidebar dialogs. Strip it and keep it stripped while the phone shell
    // owns the viewport.
    const sidebarCol = frame.querySelector<HTMLElement>(':scope > [class$="_sidebarCol"]')
    const clearInert = (): void => {
      if (sidebarCol?.hasAttribute('inert')) sidebarCol.removeAttribute('inert')
    }
    clearInert()
    const observer = sidebarCol ? new MutationObserver(clearInert) : null
    observer?.observe(sidebarCol!, { attributes: true, attributeFilter: ['inert'] })
    return () => {
      observer?.disconnect()
      frame.removeAttribute('data-mobile-view')
    }
  }, [phone, view])

  const enter = (start: () => void): void => {
    start()
    pendingAfterSheetCloseRef.current = null
    setSheet(null)
    actions.show('session')
    enterBaseLayer({ id: SESSION_LAYER, close: () => actions.show('home') })
  }

  // Opens the OFFICIAL settings modal (dsh-client-ui-settings-general's
  // SettingsRoot) by clicking its real trigger — its "open" state is
  // component-local React state with no public setter, same reasoning as
  // MobileSessionHeader's Chat/Trajectory tab click. The trigger lives in the
  // sidebar's `sidebar.settings` footer slot (`[class$="_settingsArea"]`, the
  // sidebar shell's stable class suffix — see dsh-client-ui-sidebar's
  // SidebarRoot), which is display:none on the phone breakpoint
  // (home.css.ts): `.click()` still dispatches (bypasses hit-testing, S2.1
  // precedent) and flips `open`.
  //
  // DSH 0.2.1-rc.2 moved the entry: that slot now holds only the ACCOUNT
  // launcher (aria-haspopup="menu"), and Settings is an item inside its menu
  // — the `button[aria-haspopup="dialog"]` this used to forward to is gone
  // (and the resulting dialog is a body portal now, so the chips.css.ts
  // ancestor un-hide below no longer has anything to reveal). Hence the
  // menu fallback; both paths keep the label-free, structure-free
  // "dispatch a click on the official control" approach.
  const settingsProbeCleanupRef = useRef<(() => void) | null>(null)
  const clearSettingsProbe = useCallback((): void => {
    const stop = settingsProbeCleanupRef.current
    settingsProbeCleanupRef.current = null
    stop?.()
  }, [])
  useEffect(() => clearSettingsProbe, [clearSettingsProbe])

  const openSettings = (): void => {
    clearSettingsProbe()
    const verifyModalOpened = (detail: string): void => {
      if (document.querySelector(SETTINGS_MODAL_SELECTOR) !== null) return
      if (typeof MutationObserver !== 'function' || document.body === null) return
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const stop = (): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        observer.disconnect()
        if (settingsProbeCleanupRef.current === stop) settingsProbeCleanupRef.current = null
      }
      const done = (ok: boolean): void => {
        if (settled) return
        stop()
        if (!ok) reportContractDegraded('HOME-SETTINGS', detail)
      }
      const observer = new MutationObserver(() => {
        if (document.querySelector(SETTINGS_MODAL_SELECTOR) !== null) done(true)
      })
      observer.observe(document.body, { childList: true, subtree: true })
      settingsProbeCleanupRef.current = stop
      timer = setTimeout(() => done(document.querySelector(SETTINGS_MODAL_SELECTOR) !== null), 1000)
    }

    if (openSettingsDirect?.() === true) {
      verifyModalOpened('settings-modal-did-not-open')
      return
    }

    const area = document.querySelector<HTMLElement>(SETTINGS_AREA_SELECTOR)
    const direct = area?.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]')
    if (direct) {
      direct.click()
      verifyModalOpened('settings-modal-did-not-open')
      return
    }
    const launcher = area?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"], button')
    if (!launcher) {
      reportContractDegraded('HOME-SETTINGS', 'missing-settings-launcher')
      return
    }
    const before = new Set<Element>(document.querySelectorAll('[role="menu"]'))
    launcher.click()
    const pick = (): 'clicked' | 'missing' | 'pending' => {
      const menu = [...document.querySelectorAll<HTMLElement>('[role="menu"]')].find((el) => !before.has(el))
      if (!menu) return 'pending'
      const item = findSettingsMenuItem(menu)
      if (item !== null) {
        item.click()
        verifyModalOpened('settings-modal-did-not-open')
        return 'clicked'
      }
      if (menu.querySelector('button[role="menuitem"]') !== null) {
        if (launcher.getAttribute('aria-expanded') === 'true') launcher.click()
        return 'missing'
      }
      return 'pending'
    }
    const immediate = pick()
    if (immediate === 'clicked') return
    if (immediate === 'missing') {
      reportContractDegraded('HOME-SETTINGS', 'missing-settings-menu-item')
      return
    }
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const stop = (): void => {
      if (settled) return
      settled = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      observer.disconnect()
      if (settingsProbeCleanupRef.current === stop) settingsProbeCleanupRef.current = null
    }
    const finish = (outcome: 'clicked' | 'missing' | 'timeout'): void => {
      if (settled) return
      stop()
      if (outcome === 'missing') reportContractDegraded('HOME-SETTINGS', 'missing-settings-menu-item')
      else if (outcome === 'timeout') reportContractDegraded('HOME-SETTINGS', 'missing-settings-menu')
    }
    const observer = new MutationObserver(() => {
      const state = pick()
      if (state !== 'pending') finish(state)
    })
    observer.observe(document.body, { childList: true, subtree: true })
    settingsProbeCleanupRef.current = stop
    timer = setTimeout(() => finish('timeout'), 1000)
  }

  const connectionBanner = resolveMobileConnectionBanner({
    connectionState,
    browserOffline,
    revalidationUnreachable,
    liveCatalogReady,
  })
  const waitingForConnection = (phone || tablet) && connectionBanner !== null
  const [showConnection, setShowConnection] = useState(false)
  useEffect(() => {
    if (!waitingForConnection) {
      setShowConnection(false)
      return
    }
    // A reconnect cycles through several phases. Keep one grace period.
    const timer = setTimeout(() => setShowConnection(true), 3000)
    return () => clearTimeout(timer)
  }, [waitingForConnection])

  const homeSheetRef = useRef<HTMLDivElement>(null)
  const pwaInstallSheetRef = useRef<HTMLDivElement>(null)
  const pendingAfterSheetCloseRef = useRef<(() => void) | null>(null)
  useEffect(() => () => {
    pendingAfterSheetCloseRef.current = null
    if (hasLayer(HOME_SHEET_LAYER)) popLayer(HOME_SHEET_LAYER)
  }, [])

  const lanDeviceAttr = typeof document !== 'undefined' ? document.documentElement?.dataset?.lanDevice : undefined
  const pwaContext = isPwaGatewayContext(
    typeof window !== 'undefined' ? (window as DshPwaRuntime) : undefined,
    typeof document !== 'undefined' ? document : undefined,
  )
  const installGuideEligible = isPwaInstallGuideEligible({
    phone,
    desktopShell: false,
    lanDevice: lanDeviceAttr,
    standalone: standalonePwa,
    pwaContext,
    view,
  })
  const showPwaInstallGuide = phone && sheet === null && shouldShowPwaInstallGuide({
    phone,
    desktopShell: false,
    lanDevice: lanDeviceAttr,
    standalone: standalonePwa,
    pwaContext,
    view,
    snoozedUntil: installSnoozedUntil,
    now: Date.now(),
    manualOpen: installGuideOpen,
  })
  const closePwaInstallState = useCallback((): void => {
    linkCopy.reset()
    setInstallGuideOpen(false)
    setInstallSnoozedUntil(writePwaInstallSnooze(Date.now(), typeof localStorage !== 'undefined' ? localStorage : null))
  }, [linkCopy.reset])
  const dismissPwaInstall = useCallback((): void => {
    linkCopy.reset()
    if (hasLayer(PWA_INSTALL_LAYER)) {
      popLayer(PWA_INSTALL_LAYER)
      return
    }
    closePwaInstallState()
  }, [closePwaInstallState, linkCopy.reset])
  useEffect(() => {
    if (showPwaInstallGuide && !hasLayer(SESSION_LAYER) && !isPwaAuthLost()) {
      pushLayer({
        id: PWA_INSTALL_LAYER,
        close: closePwaInstallState,
        isBusy: () => document.querySelector('[data-mobile-nav="pwa-install-sheet"]')?.getAttribute('aria-busy') === 'true',
      })
      return
    }
    if (view === 'home' && hasLayer(PWA_INSTALL_LAYER) && !hasLayer(SESSION_LAYER)) {
      popLayer(PWA_INSTALL_LAYER)
    }
  }, [showPwaInstallGuide, view, closePwaInstallState])

  const showHomeSheet = phone && view === 'home' && sheet !== null
  const closeHomeSheetState = useCallback((): void => {
    setSheet(null)
    setWsManageMode(false)
    const afterClose = pendingAfterSheetCloseRef.current
    pendingAfterSheetCloseRef.current = null
    afterClose?.()
  }, [])
  const dismissHomeSheet = useCallback((afterClose?: () => void): void => {
    pendingAfterSheetCloseRef.current = afterClose ?? null
    if (hasLayer(HOME_SHEET_LAYER)) {
      popLayer(HOME_SHEET_LAYER)
      return
    }
    closeHomeSheetState()
  }, [closeHomeSheetState])
  useEffect(() => {
    if (showHomeSheet && !hasLayer(SESSION_LAYER) && !isPwaAuthLost()) {
      pushLayer({
        id: HOME_SHEET_LAYER,
        ephemeral: true,
        close: closeHomeSheetState,
        isBusy: () => document.querySelector('[data-mobile-nav="home-sheet"]')?.getAttribute('aria-busy') === 'true',
      })
      return
    }
    if (view === 'home' && hasLayer(HOME_SHEET_LAYER) && !hasLayer(SESSION_LAYER)) {
      popLayer(HOME_SHEET_LAYER)
    }
  }, [showHomeSheet, view, closeHomeSheetState])

  useFocusTrap(homeSheetRef, {
    active: phone && sheet !== null,
    onEscape: () => dismissHomeSheet(),
  })
  useFocusTrap(pwaInstallSheetRef, {
    active: showPwaInstallGuide,
    onEscape: dismissPwaInstall,
  })

  const handleOpenPlugins = (): void => {
    if (typeof openPluginsPanel === 'function') {
      if (phone) enter(() => openPluginsPanel())
      else openPluginsPanel()
      return
    }
    openSettings()
  }

  const renderCompatList = (items: readonly CompatWarningItem[]): ReactNode => (
    <div data-mobile-nav="compat-list">
      {items.map((item) => {
        const copy = formatCompatWarningCopy(item, t)
        const pres = compatWarningPresentation(item)
        return (
          <div key={item.id} data-mobile-nav="compat-item" data-severity={item.severity} data-tone={pres.tone}>
            <div data-mobile-nav="compat-item-head">
              <NoticeIcon kind={pres.icon} className="zr-compat-mobileIcon" />
              <span data-mobile-nav="compat-item-title">{copy.title}</span>
              <span data-mobile-nav="compat-item-badge">{t(pres.badgeKey)}</span>
            </div>
            <span data-mobile-nav="compat-item-detail">{copy.detail}</span>
          </div>
        )
      })}
    </div>
  )

  const renderCompatNotice = (): ReactNode => {
    if (compatState.visible.length === 0) return null
    const sessionStore = typeof window !== 'undefined' ? window.sessionStorage : undefined
    if (compatState.visibleHard.length > 0) {
      const items = compatState.visible
      const softItems = compatState.visibleSoft
      const canOpen = items.some((item) => item.canOpenPlugins)
      const actionsNode = canOpen || softItems.length > 0 ? (
        <div data-mobile-nav="compat-actions">
          {canOpen ? (
            <button type="button" data-mobile-nav="compat-action-primary" onClick={handleOpenPlugins}>
              {t('compat.action.openPlugins')}
            </button>
          ) : null}
          {softItems.length > 0 ? (
            <>
              <button
                type="button"
                data-mobile-nav="compat-action-btn"
                onClick={() => {
                  snoozeCompatWarningsSession(softItems, sessionStore)
                  setCompatSnoozeTick((n) => n + 1)
                }}
              >
                {t('compat.action.snoozeSession')}
              </button>
              <button
                type="button"
                data-mobile-nav="compat-action-subtle"
                onClick={() => {
                  snoozeCompatWarnings7Days(softItems, Date.now(), readLocalStorage())
                  setCompatSnoozeTick((n) => n + 1)
                }}
              >
                {t('compat.action.snooze7d')}
              </button>
            </>
          ) : null}
        </div>
      ) : null
      const hardPillLabel = formatCompatPillLabel('hard', items.length, t)
      return (
        <div data-mobile-nav="compat-hard-wrap">
          <button
            type="button"
            data-mobile-nav="compat-pill"
            data-severity="hard"
            data-tone="danger"
            data-expanded={compatExpanded ? '1' : undefined}
            aria-expanded={compatExpanded}
            onClick={() => setCompatExpanded((open) => !open)}
          >
            <span data-mobile-nav="compat-dot" aria-hidden="true" />
            <span data-mobile-nav="compat-pill-text">{hardPillLabel}</span>
            <span data-mobile-nav="compat-pill-chevron" aria-hidden="true">
              <IconChevronDownOutlineRegular size={14} />
            </span>
          </button>
          {compatExpanded ? (
            <div data-mobile-nav="compat-card" data-severity="hard" role="status">
              <div data-mobile-nav="compat-head">
                <span data-mobile-nav="compat-dot" aria-hidden="true" />
                <span data-mobile-nav="compat-title">{t('compat.popover.hardTitle')}</span>
              </div>
              {renderCompatList(items)}
              {actionsNode}
            </div>
          ) : null}
        </div>
      )
    }
    if (compatState.visibleSoft.length === 0) return null
    const softItems = compatState.visibleSoft
    const canOpen = softItems.some((item) => item.canOpenPlugins)
    const pillLabel = formatCompatPillLabel('soft', softItems.length, t)
    const softTone = softItems.some((item) => item.kind === 'plugin_reload_pending' || item.kind === 'plugin_bridge_blocked')
      ? 'caution'
      : 'info'
    return (
      <div data-mobile-nav="compat-soft-wrap">
        <button
          type="button"
          data-mobile-nav="compat-pill"
          data-severity="soft"
          data-tone={softTone}
          data-expanded={compatExpanded ? '1' : undefined}
          aria-expanded={compatExpanded}
          onClick={() => setCompatExpanded((open) => !open)}
        >
          <span data-mobile-nav="compat-dot" aria-hidden="true" />
          <span data-mobile-nav="compat-pill-text">{pillLabel}</span>
          <span data-mobile-nav="compat-pill-chevron" aria-hidden="true">
            <IconChevronDownOutlineRegular size={14} />
          </span>
        </button>
        {compatExpanded ? (
          <div data-mobile-nav="compat-card" data-severity="soft" role="status">
            {renderCompatList(softItems)}
            <div data-mobile-nav="compat-actions">
              {canOpen ? (
                <button type="button" data-mobile-nav="compat-action-primary" onClick={handleOpenPlugins}>
                  {t('compat.action.openPlugins')}
                </button>
              ) : null}
              <button
                type="button"
                data-mobile-nav="compat-action-btn"
                onClick={() => {
                  snoozeCompatWarningsSession(softItems, sessionStore)
                  setCompatExpanded(false)
                  setCompatSnoozeTick((n) => n + 1)
                }}
              >
                {t('compat.action.snoozeSession')}
              </button>
              <button
                type="button"
                data-mobile-nav="compat-action-subtle"
                onClick={() => {
                  snoozeCompatWarnings7Days(softItems, Date.now(), readLocalStorage())
                  setCompatExpanded(false)
                  setCompatSnoozeTick((n) => n + 1)
                }}
              >
                {t('compat.action.snooze7d')}
              </button>
            </div>
          </div>
        ) : null}
      </div>
    )
  }

  const bannerState = showConnection ? connectionBanner : null
  const bannerText = bannerState === 'offline'
    ? t('connOffline')
    : bannerState === 'disconnected'
      ? t('connReconnecting')
      : bannerState === 'connecting'
        ? t('connConnecting')
        : null

  const hostConnBannerVisible = ((phone && view === 'session') || (!phone && tablet))
    && bannerState !== null
    && bannerText !== null
  useEffect(() => {
    setHostConnBannerVisible(hostConnBannerVisible)
    return () => {
      if (hostConnBannerVisible) setHostConnBannerVisible(false)
    }
  }, [hostConnBannerVisible])

  const installPlatform = showPwaInstallGuide
    ? detectPwaInstallPlatform(
        typeof navigator !== 'undefined' ? navigator.userAgent : '',
        hasDeferredInstallPrompt,
        typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0,
      )
    : 'other-mobile'
  const offerCopyLink = showPwaInstallGuide && shouldOfferCopyLink(installPlatform)
  useEffect(() => {
    if (!offerCopyLink) linkCopy.reset()
  }, [offerCopyLink, linkCopy.reset])

  if (!phone) {
    if (tablet) {
      const tabletConn = bannerState !== null && bannerText !== null ? (
        <div data-mobile-nav="session-conn-banner" data-state={bannerState} role="status" aria-live="polite">
          <span data-mobile-nav="conn-banner-dot" aria-hidden="true" />
          <span data-mobile-nav="conn-banner-text">{bannerText}</span>
          {(bannerState === 'disconnected' || bannerState === 'offline') && (
            <button type="button" data-mobile-nav="conn-banner-retry" onClick={() => reconnectHost?.()}>
              {t('connRetry')}
            </button>
          )}
        </div>
      ) : null
      const tabletCompat = renderCompatNotice()
      if (tabletConn === null && tabletCompat === null) return null
      if (tabletCompat === null) return tabletConn
      return (
        <>
          {tabletConn}
          <div data-mobile-nav="tablet-compat-wrap">{tabletCompat}</div>
        </>
      )
    }
    return null
  }

  // Only the initial launch observes this flag. A cached catalog uses the
  // same interactive rows as a live one, including the workspace filter.
  const waitingForRows = (!liveCatalogReady && !(useCached && displayRows.length > 0))
    || (awaitingRemoteWorkspace && displayRows.length === 0)
  const lang: SidebarLang = normalizeSidebarLang(t('allWorkspaces') === 'All' ? 'en' : 'zh')
  const topBarWorkspace = resolveMobileTopBarWorkspace({
    selected,
    selectedWorkspace,
    savedTitle: readSavedWorkspaceTitle(),
    allTitle: t('allWorkspaces'),
    statusView: remoteStatusView,
    lang,
  })
  const filterGroups = sheet === 'filter'
    ? buildMobileWorkspaceGroups({ items: filterWorkspaces, statusView: remoteStatusView, lang })
    : undefined
  const newSessionGroups = sheet === 'new-session'
    ? buildMobileWorkspaceGroups({ items: workspaces.items, statusView: remoteStatusView, lang })
    : undefined
  const effectiveFilterFresh = !viaGatewayContext
    || (remoteStatusSnap.stale !== true && (
      filterStatusFresh
      || (remoteStatusSnap.ready && remoteStatusSnap.view !== undefined && remoteStatusSnap.view !== filterOpenedView)
    ))
  const gatewayAllowsManage = !viaGatewayContext || (effectiveFilterFresh && remoteStatusView?.workspaceManage === true)
  const canManageLocal = gatewayAllowsManage
  const manageableRemoteServers = gatewayAllowsManage ? listManageableRemoteServers(remoteStatusView) : []
  const canCreateWorkspace = canManageLocal || manageableRemoteServers.length > 0
  const canManageRow = (row: MobileWorkspaceRow<WorkspaceId>): boolean => {
    if (row.kind === 'local') return canManageLocal
    return gatewayAllowsManage
      && row.display.serverId !== undefined
      && canManageRemoteServer(remoteStatusView, row.display.serverId)
  }

  const currentUrl = typeof window !== 'undefined' ? window.location.href : ''
  const copyCurrentLink = async (): Promise<void> => {
    const url = currentUrl
    if (!url) return
    await linkCopy.copy(url)
  }
  const triggerNativeInstall = async (): Promise<void> => {
    if (typeof window === 'undefined') return
    const pwa = (window as DshPwaRuntime).__DSH_PWA__
    const promptEvent = pwa?.deferredInstallPrompt
    if (!promptEvent || typeof promptEvent.prompt !== 'function') {
      setHasDeferredInstallPrompt(false)
      return
    }
    try {
      await promptEvent.prompt()
      const choice = promptEvent.userChoice ? await promptEvent.userChoice : undefined
      if (pwa) pwa.deferredInstallPrompt = null
      setHasDeferredInstallPrompt(false)
      if (choice?.outcome === 'accepted') {
        setInstallGuideOpen(false)
        setStandalonePwa(true)
      }
      else dismissPwaInstall()
    } catch (err) {
      void err
      setHasDeferredInstallPrompt(false)
    }
  }

  return (
    <>
      {view === 'session' && (
        <button
          type="button"
          data-mobile-nav="hero-back"
          aria-label={t('backToList')}
          onClick={() => window.dispatchEvent(new CustomEvent(GO_HOME_EVENT))}
        >
          <IconChevronLeftOutlineRegular size={20} />
        </button>
      )}
      {view === 'session' && bannerState !== null && bannerText !== null && (
        <div data-mobile-nav="session-conn-banner" data-state={bannerState} role="status" aria-live="polite">
          <span data-mobile-nav="conn-banner-dot" aria-hidden="true" />
          <span data-mobile-nav="conn-banner-text">{bannerText}</span>
          {(bannerState === 'disconnected' || bannerState === 'offline') && (
            <button type="button" data-mobile-nav="conn-banner-retry" onClick={() => reconnectHost?.()}>
              {t('connRetry')}
            </button>
          )}
        </div>
      )}
    <div data-mobile-nav="home" data-view={view} aria-hidden={view === 'session'} aria-busy={waitingForRows}>
      <div data-mobile-nav="home-top">
        {siteIcon.builtinBadge ? (
          <svg
            viewBox="0 0 256 256"
            fill="currentColor"
            aria-hidden="true"
            data-mobile-nav="home-logo"
          >
            <path d="M74 35 H182 L236 128 L224 149 H136 L181 71 H53 Z" />
            <path d="M182 221 H74 L20 128 L32 107 H120 L75 185 H203 Z" />
          </svg>
        ) : (
          siteIcon.href !== undefined && !iconBroken && (
            <img
              src={siteIcon.href}
              alt=""
              aria-hidden="true"
              data-mobile-nav="home-logo"
              onError={() => setIconBroken(true)}
            />
          )
        )}
        <button
          type="button"
          data-mobile-nav="ws-switch"
          aria-haspopup="dialog"
          onClick={() => setSheet('filter')}
        >
          {topBarWorkspace.remote !== undefined ? (
            <>
              <span data-mobile-nav="ws-switch-name">{topBarWorkspace.title}</span>
              <RemoteWorkspaceMeta display={topBarWorkspace.remote} />
            </>
          ) : (
            <span>{topBarWorkspace.title}</span>
          )}
          <IconChevronDownOutlineRegular size={14} />
        </button>
        {installGuideEligible && (
          <button
            type="button"
            data-mobile-nav="home-install"
            aria-label={t('pwaInstallEntry')}
            title={t('pwaInstallEntry')}
            onClick={() => {
              linkCopy.reset()
              setInstallGuideOpen(true)
            }}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M10 3v9m0 0-3-3m3 3 3-3" />
              <path d="M4 13.5v1.5A1.5 1.5 0 0 0 5.5 16.5h9a1.5 1.5 0 0 0 1.5-1.5v-1.5" />
            </svg>
          </button>
        )}
        <button
          type="button"
          data-mobile-nav="home-settings"
          aria-label={t('settings')}
          title={t('settings')}
          onClick={openSettings}
        >
          <IconSettingsOutlineRegular size={18} />
        </button>
      </div>

      {view === 'home' && bannerState !== null && bannerText !== null && (
        <div data-mobile-nav="conn-banner" data-state={bannerState} role="status" aria-live="polite">
          <span data-mobile-nav="conn-banner-dot" aria-hidden="true" />
          <span data-mobile-nav="conn-banner-text">{bannerText}</span>
          {(bannerState === 'disconnected' || bannerState === 'offline') && (
            <button type="button" data-mobile-nav="conn-banner-retry" onClick={() => reconnectHost?.()}>
              {t('connRetry')}
            </button>
          )}
        </div>
      )}

      {view === 'home' && !waitingForRows && renderCompatNotice()}

      <MobileHomeChips
        t={t}
        active={view === 'home'}
        sessionId={current}
        downloadSessionLog={(id) => downloadSessionLog(id as SessionId)}
        onOpenPanel={enter}
        onCustomize={() => setSheet('chips')}
      />

      <ul data-mobile-nav="home-list" aria-label={waitingForRows ? t('loadingSessions') : undefined}>
        {displayRows.map((row) => {
          const initial = row.displayTitle.trim().charAt(0).toUpperCase()
          return (
            <SwipeRow
              key={row.id}
              open={swipeOpen === row.id}
              onOpenChange={(open) => setSwipeOpen(open ? row.id : null)}
              onArchive={() => onArchiveRow(row.id)}
              archiveLabel={t('infoArchive')}
            >
              {(guardClick) => (
                <button
                  type="button"
                  data-mobile-nav="home-row"
                  data-current={row.id === current ? '' : undefined}
                  onClick={() => guardClick(() => enter(() => openSession(row.id)))}
                >
                  <span data-mobile-nav="home-row-avatar" aria-hidden="true">
                    {row.dot !== undefined ? <StateDot state={row.dot} size={10} /> : initial}
                  </span>
                  <span data-mobile-nav="home-row-body">
                    <span data-mobile-nav="home-row-head">
                      <span data-mobile-nav="home-row-title">{row.displayTitle}</span>
                      <time data-mobile-nav="home-row-time" dateTime={new Date(row.updatedAt).toISOString()}>
                        {relativeTime(row.updatedAt)}
                      </time>
                    </span>
                    {row.status !== undefined && (
                      <span data-mobile-nav="home-row-status">{row.status}</span>
                    )}
                  </span>
                </button>
              )}
            </SwipeRow>
          )
        })}
        {displayRows.length === 0 && !waitingForRows && (
          <li data-mobile-nav="home-empty">{t('noSessions')}</li>
        )}
      </ul>

      <button
        type="button"
        data-mobile-nav="home-fab"
        aria-label={t('newSession')}
        title={t('newSession')}
        onClick={() => {
          if (awaitingRemoteWorkspace) {
            setSheet('new-session')
            return
          }
          const action = decideNewSessionAction(
            selectedWorkspace?.workspaceId,
            workspaces.items.map((item) => item.workspaceId),
          )
          if (action.kind === 'start') enter(() => startSession(action.workspaceId))
          else setSheet('new-session')
        }}
      >
        <IconPlusOutlineRegular size={18} />
        <span>{t('newSession')}</span>
      </button>

      {sheet !== null && (
        <div data-mobile-nav="home-sheet-layer">
          <div
            data-mobile-nav="home-sheet-mask"
            role="button"
            tabIndex={-1}
            aria-label={t('close')}
            onClick={() => dismissHomeSheet()}
          />
          <div
            ref={homeSheetRef}
            data-mobile-nav="home-sheet"
            role="dialog"
            aria-modal="true"
            aria-label={sheet === 'filter' ? t('switchWorkspace') : sheet === 'new-session' ? t('pickWorkspaceNew') : t('chipCustomize')}
            tabIndex={-1}
          >
            {sheet === 'filter' && (() => {
              const hasManageableRows = filterGroups !== undefined
                && (filterGroups.remote.some((row) => canManageRow(row)) || filterGroups.local.some((row) => canManageRow(row)))
              const activeManageMode = wsManageMode && hasManageableRows
              return (
              <>
                <div data-mobile-nav="home-sheet-head">
                  <div data-mobile-nav="home-sheet-title">{t('switchWorkspace')}</div>
                  {(hasManageableRows || canCreateWorkspace) && (
                    <div data-mobile-nav="home-sheet-head-actions">
                      {hasManageableRows && (
                        <button
                          type="button"
                          data-mobile-nav="ws-manage-toggle"
                          aria-pressed={activeManageMode}
                          onClick={() => setWsManageMode((prev) => !prev)}
                        >
                          {activeManageMode ? t('wsManage.done') : t('wsManage.manage')}
                        </button>
                      )}
                      {canCreateWorkspace && (
                        <button
                          type="button"
                          data-mobile-nav="ws-create-btn"
                          onClick={() => {
                            const createReq = canManageLocal && manageableRemoteServers.length > 0
                              ? { mode: 'create' as const, allowLocal: true }
                              : canManageLocal
                                ? { mode: 'create' as const, target: 'local' as const }
                                : (() => {
                                    const first = manageableRemoteServers[0]
                                    return {
                                      mode: 'create' as const,
                                      target: 'remote' as const,
                                      ...(first !== undefined ? { serverId: first.serverId } : {}),
                                    }
                                  })()
                            dismissHomeSheet(() => dispatchOpenWorkspaceManage(createReq))
                          }}
                        >
                          <IconPlusOutlineRegular size={14} />
                          <span>{t('wsManage.newWorkspaceShort')}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  data-mobile-nav="home-sheet-item"
                  data-selected={selected === 'all' ? '' : undefined}
                  aria-current={selected === 'all' ? 'true' : undefined}
                  onClick={() => {
                    actions.filter('all')
                    dismissHomeSheet()
                  }}
                >
                  {t('allWorkspaces')}
                </button>
                {filterGroups !== undefined && (
                  <MobileWorkspaceSheetRows
                    groups={filterGroups}
                    selected={selected}
                    onSelect={(row) => {
                      writeSavedWorkspaceTitle(row.title)
                      actions.filter(row.workspaceId)
                      dismissHomeSheet()
                    }}
                    canManageRow={canManageRow}
                    manageLabelFor={(name) => t('wsManage.manageWorkspaceAria', { name })}
                    manageTitleFor={(row) => t(row.kind === 'local' ? 'wsManage.localEditTitle' : 'wsManage.editTitle')}
                    {...(activeManageMode ? {
                      onManage: (row: MobileWorkspaceRow<WorkspaceId>) => {
                        if (!canManageRow(row)) return
                        dismissHomeSheet(() => dispatchOpenWorkspaceManage({
                          mode: 'edit',
                          target: row.kind,
                          workspaceId: row.workspaceId,
                          ...(row.kind === 'remote' && row.display.serverId !== undefined
                            ? { serverId: row.display.serverId }
                            : {}),
                        }))
                      },
                    } : {})}
                  />
                )}
              </>
              )
            })()}
            {sheet === 'new-session' && (
              <>
                <div data-mobile-nav="home-sheet-title">{t('pickWorkspaceNew')}</div>
                {newSessionGroups !== undefined && (
                  <MobileWorkspaceSheetRows
                    groups={newSessionGroups}
                    firstSection
                    onSelect={(row) => {
                      writeSavedWorkspaceTitle(row.title)
                      actions.filter(row.workspaceId)
                      enter(() => startSession(row.workspaceId))
                    }}
                  />
                )}
              </>
            )}
            {sheet === 'chips' && <MobileHomeChipsSheetBody t={t} />}
          </div>
        </div>
      )}

      {showPwaInstallGuide && (
        <div data-mobile-nav="pwa-install-layer">
          <div
            data-mobile-nav="pwa-install-mask"
            role="button"
            tabIndex={-1}
            aria-label={t('pwaInstallDismissAria')}
            onClick={dismissPwaInstall}
          />
          <div
            ref={pwaInstallSheetRef}
            data-mobile-nav="pwa-install-sheet"
            role="dialog"
            aria-modal="true"
            aria-labelledby="dsh-pwa-install-title"
            tabIndex={-1}
          >
            <div data-mobile-nav="pwa-install-head">
              <div data-mobile-nav="pwa-install-badge" aria-hidden="true">
                <svg viewBox="0 0 256 256" fill="currentColor">
                  <path d="M74 35 H182 L236 128 L224 149 H136 L181 71 H53 Z" />
                  <path d="M182 221 H74 L20 128 L32 107 H120 L75 185 H203 Z" />
                </svg>
              </div>
              <div id="dsh-pwa-install-title" data-mobile-nav="pwa-install-title">
                {t('pwaInstallTitle')}
              </div>
              <button
                type="button"
                data-mobile-nav="pwa-install-close"
                aria-label={t('pwaInstallDismissAria')}
                onClick={dismissPwaInstall}
              >
                <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" aria-hidden="true">
                  <path d="M5 5L15 15M15 5L5 15" />
                </svg>
              </button>
            </div>
            <p data-mobile-nav="pwa-install-desc">{t('pwaInstallDesc')}</p>
            {installPlatform === 'in-app-webview' && (
              <>
                <div data-mobile-nav="pwa-install-box">{t('pwaInstallWebviewHint')}</div>
                <ol data-mobile-nav="pwa-install-steps">
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                    <span>{t('pwaInstallWebviewStep1')}</span>
                  </li>
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                    <span>{t('pwaInstallWebviewStep2')}</span>
                  </li>
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">3</span>
                    <span>{t('pwaInstallWebviewStep3')}</span>
                  </li>
                </ol>
              </>
            )}
            {installPlatform === 'ios-safari' && (
              <ol data-mobile-nav="pwa-install-steps">
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                  <span>
                    {t('pwaInstallIosStep1')}
                    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" data-mobile-nav="pwa-install-share-ico" aria-hidden="true">
                      <path d="M10 12V3M10 3L6.5 6.5M10 3L13.5 6.5" />
                      <path d="M5 9.5H4a1.5 1.5 0 0 0-1.5 1.5v5.5A1.5 1.5 0 0 0 4 18h12a1.5 1.5 0 0 0 1.5-1.5V11A1.5 1.5 0 0 0 16 9.5h-1" />
                    </svg>
                  </span>
                </li>
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                  <span>{t('pwaInstallIosStep2')}</span>
                </li>
              </ol>
            )}
            {installPlatform === 'ios-alt-browser' && (
              <>
                <div data-mobile-nav="pwa-install-box">{t('pwaInstallIosSafariHint')}</div>
                <ol data-mobile-nav="pwa-install-steps">
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                    <span>{t('pwaInstallIosAltStep1')}</span>
                  </li>
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                    <span>{t('pwaInstallIosAltStep2')}</span>
                  </li>
                </ol>
              </>
            )}
            {installPlatform === 'android-firefox' && (
              <ol data-mobile-nav="pwa-install-steps">
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                  <span>{t('pwaInstallFirefoxStep1')}</span>
                </li>
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                  <span>{t('pwaInstallFirefoxStep2')}</span>
                </li>
              </ol>
            )}
            {installPlatform === 'android-cn-vendor' && (
              <>
                <div data-mobile-nav="pwa-install-box">{t('pwaInstallCnVendorHint')}</div>
                <ol data-mobile-nav="pwa-install-steps">
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                    <span>{t('pwaInstallCnVendorStep1')}</span>
                  </li>
                  <li>
                    <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                    <span>{t('pwaInstallCnVendorStep2')}</span>
                  </li>
                </ol>
              </>
            )}
            {installPlatform === 'other-mobile' && (
              <ol data-mobile-nav="pwa-install-steps">
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">1</span>
                  <span>{t('pwaInstallOtherStep1')}</span>
                </li>
                <li>
                  <span data-mobile-nav="pwa-install-step-num" aria-hidden="true">2</span>
                  <span>{t('pwaInstallOtherStep2')}</span>
                </li>
              </ol>
            )}
            {offerCopyLink && (
              <div data-mobile-nav="pwa-install-switch">
                <input
                  ref={pwaInstallUrlInputRef}
                  data-mobile-nav="pwa-install-url"
                  readOnly
                  value={currentUrl}
                  aria-label={t('pwaInstallBrowserLabel')}
                  onFocus={(event) => {
                    if (suppressNextPwaUrlFocusSelectRef.current) return
                    selectPwaInstallUrlInput(event.currentTarget, false)
                  }}
                />
                <button
                  type="button"
                  data-mobile-nav="pwa-install-copy"
                  onClick={() => void copyCurrentLink()}
                >
                  {linkCopy.copied ? t('pwaInstallCopied') : t('pwaInstallCopyLink')}
                </button>
                <p
                  data-mobile-nav="pwa-install-copy-hint"
                  data-tone={linkCopy.failed ? 'error' : undefined}
                  role={linkCopy.failed ? 'alert' : undefined}
                >
                  {linkCopy.failed ? t('pwaInstallCopyFailed') : t('pwaInstallCopyHint')}
                </p>
              </div>
            )}
            <div data-mobile-nav="pwa-install-actions">
              {installPlatform === 'native-prompt' && (
                <button
                  type="button"
                  data-mobile-nav="pwa-install-primary"
                  onClick={() => void triggerNativeInstall()}
                >
                  {t('pwaInstallAction')}
                </button>
              )}
              <button
                type="button"
                data-mobile-nav="pwa-install-secondary"
                onClick={dismissPwaInstall}
              >
                {t('pwaInstallContinue')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </>
  )
}
