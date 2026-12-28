import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  deriveCompatWarnings,
  deriveCompatWarningsFromRemoteStatus,
  filterVisibleCompatWarnings,
  snoozeCompatWarnings7Days,
  snoozeCompatWarningsSession,
  type CompatServerInput,
  type CompatWarningItem,
} from '../client-data/compat-warnings.ts'
import {
  DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY,
  DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY,
  OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY,
  ONBOARDING_REFRESH_EVENT,
  OPEN_WIZARD_EVENT,
  consumePendingOpenWizardFocus,
  deriveDesktopOnboardingState,
  readOnboardingFlag,
  setPendingOpenWizardFocus,
  writeOnboardingFlag,
  type OpenWizardFocus,
} from '../client-data/desktop-onboarding.ts'
import { parseLocalPlugins } from '../client-data/plugin-bridge.ts'
import { parseCompatPolicyBundle } from '../compat-policy.ts'
import { isPlainObject } from '../plain-object.ts'
import { REMOTE_STATUS_ROUTE, parseRemoteStatusBody } from '../client-data/remote-status.ts'
import {
  ADMIN_STATUS_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_STATUS_ROUTE,
  deriveClientStatusView,
  derivePeerStatusView,
  type AdminStatusBody,
  type ClientConnectionView,
  type ClientStatusBody,
  type PeerStatusView,
} from '../client-data/settings-form.ts'
import { compatWarningPresentation, formatCompatWarningCopy } from './compat-warning-copy.ts'
import { isViaGatewayContext } from './pwa-install-guide.ts'
import { getFocusableElements } from './a11y/useFocusTrap.ts'
import { NoticeIcon } from './notifications/NoticeIcon.tsx'
import { useVisibilityPolling } from './visibility-polling.ts'
import { NS } from './locales.ts'

export const DESKTOP_ONBOARDING_CSS = `
[data-zen-remote="desktop-onboarding"] {
  position: relative;
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  min-width: 0;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  max-width: 100%;
  min-width: 0;
  height: 28px;
  min-height: 28px;
  box-sizing: border-box;
  padding: 0 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8));
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
  font-size: 12px;
  line-height: 18px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-pill:hover {
  background: var(--dsw-alias-interactive-bg-hover, var(--zr-surface-bg, #f5f6f8));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"][data-kind="official_invite_migration"] .zr-onboarding-pill {
  border-color: var(--zr-n-caution-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508)) 36%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))));
  background: var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"][data-kind="compat_soft"] .zr-onboarding-pill {
  border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-module-platform, var(--zr-surface-bg, #f5f6f8));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"][data-kind="compat_hard"] .zr-onboarding-pill {
  border-color: var(--zr-n-danger-border, color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 48%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25))));
  background: var(--zr-n-danger-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 8%, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8))));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-pillText {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-count {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.14));
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
  font-size: 11px;
  line-height: 16px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--zr-n-info-icon, var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6)));
}
[data-zen-remote="desktop-onboarding"][data-kind="first_run_unconfigured"] .zr-onboarding-dot {
  animation: zrOnboardingPulse 2.2s ease-in-out infinite;
}
[data-zen-remote="desktop-onboarding"][data-kind="official_invite_migration"] .zr-onboarding-dot,
[data-zen-remote="desktop-onboarding"][data-tone="caution"] .zr-onboarding-dot {
  background: var(--zr-n-caution-icon, var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508)));
}
[data-zen-remote="desktop-onboarding"][data-kind="compat_hard"] .zr-onboarding-dot {
  background: var(--zr-n-danger-icon, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
}
@keyframes zrOnboardingPulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.85); }
}
@media (prefers-reduced-motion: reduce) {
  [data-zen-remote="desktop-onboarding"][data-kind="first_run_unconfigured"] .zr-onboarding-dot {
    animation: none;
  }
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-popover {
  position: fixed;
  z-index: 1000;
  width: min(320px, calc(100vw - 24px));
  box-sizing: border-box;
  border-radius: 12px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-2, var(--zr-surface-card, #ffffff));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.18);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-popoverHead {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-popoverTitle {
  margin: 0;
  font-size: 13px;
  line-height: 18px;
  font-weight: 600;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-close {
  position: relative;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
  cursor: pointer;
  padding: 2px 4px;
  border-radius: 6px;
  font-size: 14px;
  line-height: 1;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-close::before {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: 100%;
  min-width: var(--zr-target-min, 24px);
  min-height: var(--zr-target-min, 24px);
  transform: translate(-50%, -50%);
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-popoverBody {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-popoverActions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-btnPrimary {
  border: none;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  background: var(--dsw-alias-state-business-primary, var(--zr-accent-solid, #2f55c6));
  color: #ffffff;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-btn {
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-btnSubtle {
  border: none;
  padding: 4px 6px;
  font-size: 12px;
  cursor: pointer;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, var(--zr-label-tertiary, #595f6b));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-height: min(320px, calc(100vh - 180px));
  overflow-y: auto;
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm, 8px);
  border: 1px solid var(--zr-n-neutral-border, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25)));
  background: var(--zr-n-neutral-bg, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="caution"] {
  border-color: var(--zr-n-caution-border, color-mix(in srgb, var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508)) 28%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2))));
  background: var(--zr-n-caution-bg, var(--dsw-alias-state-warn-tertiary, var(--zr-warn-bg, #fbf5e8)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-severity="hard"],
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="danger"] {
  border-color: var(--zr-n-danger-border, color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 34%, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.2))));
  background: var(--zr-n-danger-bg, color-mix(in srgb, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)) 9%, var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8))));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-itemHead {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  line-height: 17px;
  font-weight: 600;
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-itemIcon {
  margin-top: 2px;
  color: var(--zr-n-neutral-icon, var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="caution"] .zr-compat-itemIcon {
  color: var(--zr-n-caution-icon, var(--dsw-alias-state-warn-primary, var(--zr-warn, #8a5508)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="danger"] .zr-compat-itemIcon {
  color: var(--zr-n-danger-icon, var(--dsw-alias-state-error-primary, var(--zr-danger, #c23b3b)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-itemTitle {
  flex: 1 1 auto;
  min-width: 0;
}
[data-zen-remote="desktop-onboarding"] .zr-compat-badge {
  flex: none;
  padding: 0 6px;
  border-radius: 999px;
  border: 1px solid var(--zr-n-neutral-border, var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25)));
  font-size: 10.5px;
  line-height: 17px;
  font-weight: 600;
  color: var(--zr-n-neutral-accent, var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664)));
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="caution"] .zr-compat-badge {
  border-color: var(--zr-n-caution-border);
  color: var(--zr-n-caution-accent);
}
[data-zen-remote="desktop-onboarding"] .zr-compat-item[data-tone="danger"] .zr-compat-badge {
  border-color: var(--zr-n-danger-border);
  color: var(--zr-n-danger-accent);
}
[data-zen-remote="desktop-onboarding"] .zr-compat-itemMeta {
  margin: 0;
  padding-left: 20px;
  font-size: 11.5px;
  line-height: 1.45;
  color: var(--dsw-alias-label-secondary, var(--zr-label-secondary, #4d5664));
}
@media (max-width: 1023px) {
  [data-zen-remote="desktop-onboarding"] {
    display: none !important;
  }
}
`

export interface DesktopOnboardingPillProps extends PropsRuntime<'sidebar.footer.action'>, PropsLocale<typeof NS> {
  openPluginsPanel: () => void
}

interface ProbeSnapshot {
  loaded: boolean
  role: 'host' | 'client' | 'peer'
  ingressMode: string | undefined
  authorizedDevicesCount: number
  clientPaired: boolean
  peerView: PeerStatusView | undefined
  compatWarnings: readonly CompatWarningItem[]
}

const INITIAL_PROBE: ProbeSnapshot = {
  loaded: false,
  role: 'host',
  ingressMode: undefined,
  authorizedDevicesCount: 0,
  clientPaired: false,
  peerView: undefined,
  compatWarnings: [],
}

function compatServersFromClientView(view: ClientConnectionView): CompatServerInput[] {
  if (view.servers.length > 0) {
    return view.servers.map((server) => ({
      serverId: server.serverId || server.entryId,
      serverName: server.displayName || server.serverName || server.serverUrl,
      state: server.state,
      dshVersion: server.dshVersion,
      pluginBridge: server.pluginBridge,
    }))
  }
  if (view.state === 'connected') {
    return [{
      serverName: view.serverName || view.serverUrl,
      state: view.state,
      dshVersion: view.dshVersion,
      pluginBridge: view.pluginBridge,
    }]
  }
  return []
}

function isDesktopViewportNow(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia('(min-width: 1024px)').matches
  }
  return window.innerWidth >= 1024
}

const PLUGIN_DETAIL_OPEN_SELECTOR = '[data-plugin-detail="dsh-zen-remote"], [data-zen-remote="wizard"]'
const PLUGIN_CARD_SELECTOR =
  '[data-plugin-package="dsh-zen-remote"], [data-plugin-id="dsh-zen-remote"], [data-package="dsh-zen-remote"]'
const PLUGIN_LIST_SCOPE_SELECTOR = '[data-panel="plugins"], [data-plugins-list], [data-plugin-panel], main, [role="main"]'
const PLUGIN_TRIGGER_SELECTOR = 'button:not([role="switch"]), a, [role="button"]:not([role="switch"])'
const PLUGIN_FALLBACK_TRIGGER_SELECTOR = 'button:not([role="switch"]), [role="button"]:not([role="switch"])'
const CONTENT_ANCESTOR_SELECTOR = '[data-chat-flow-kind], [data-message-id], article, pre, code'
const NON_INTERACTIVE_TAGS = new Set(['STYLE', 'SCRIPT', 'LINK', 'META', 'TITLE'])
const OWN_OR_SIDEBAR_SELECTOR = '[data-zen-remote], [data-mobile-nav], [data-slot="sidebar"]'
const EXACT_PLUGIN_TRIGGER_LABELS = new Set([
  'dsh-zen-remote',
  'zen remote',
  '查看 dsh-zen-remote',
  'view dsh-zen-remote',
  '查看 zen remote',
  'view zen remote',
])
const MAX_PLUGIN_DETAIL_ATTEMPTS = 40
const PLUGIN_DETAIL_RETRY_MS = 75

function isOwnOrSidebarElement(el: Element): boolean {
  return typeof el.closest === 'function' && el.closest(OWN_OR_SIDEBAR_SELECTOR) !== null
}

function isDisallowedContentLink(el: Element): boolean {
  if (el.tagName === 'A') return true
  if (typeof el.hasAttribute === 'function' && el.hasAttribute('href')) return true
  if (typeof el.closest === 'function' && el.closest(CONTENT_ANCESTOR_SELECTOR) !== null) return true
  return false
}

function normalizeTriggerLabel(value: string | null | undefined): string {
  return (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
}

function isExactPluginDetailTrigger(el: Element): boolean {
  const ariaLabel = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : null
  if (EXACT_PLUGIN_TRIGGER_LABELS.has(normalizeTriggerLabel(ariaLabel))) return true
  return EXACT_PLUGIN_TRIGGER_LABELS.has(normalizeTriggerLabel(el.textContent))
}

function clickPluginDetailEntry(clickedTargets?: WeakSet<Element>): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector(PLUGIN_DETAIL_OPEN_SELECTOR) !== null) return true
  const scope = document.body ?? document
  for (const el of Array.from(scope.querySelectorAll<HTMLElement>(PLUGIN_CARD_SELECTOR))) {
    if (NON_INTERACTIVE_TAGS.has(el.tagName) || isOwnOrSidebarElement(el)) continue
    const target = el.matches(PLUGIN_TRIGGER_SELECTOR)
      ? el
      : el.querySelector<HTMLElement>(PLUGIN_TRIGGER_SELECTOR)
    if (target !== null && !isOwnOrSidebarElement(target)) {
      if (clickedTargets !== undefined && clickedTargets.has(target)) return true
      clickedTargets?.add(target)
      target.click()
      return true
    }
  }
  const candidates = Array.from(scope.querySelectorAll<HTMLElement>(PLUGIN_FALLBACK_TRIGGER_SELECTOR))
  for (const el of candidates) {
    if (isOwnOrSidebarElement(el) || isDisallowedContentLink(el)) continue
    if (el.getAttribute('role') === 'switch') continue
    if (typeof el.closest !== 'function' || el.closest(PLUGIN_LIST_SCOPE_SELECTOR) === null) continue
    if (clickedTargets !== undefined && clickedTargets.has(el)) continue
    if (isExactPluginDetailTrigger(el)) {
      clickedTargets?.add(el)
      el.click()
      return false
    }
  }
  return false
}

export function DesktopOnboardingPill({ t, openPluginsPanel }: DesktopOnboardingPillProps) {
  const viaGateway = typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined)
  const [isDesktopViewport, setIsDesktopViewport] = useState<boolean>(isDesktopViewportNow)
  const [snapshot, setSnapshot] = useState<ProbeSnapshot>(INITIAL_PROBE)
  const [firstRunDismissed, setFirstRunDismissed] = useState<boolean>(() =>
    readOnboardingFlag(typeof window !== 'undefined' ? window.localStorage : undefined, DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY),
  )
  const [firstRunSnoozed, setFirstRunSnoozed] = useState<boolean>(() =>
    readOnboardingFlag(typeof window !== 'undefined' ? window.sessionStorage : undefined, DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY),
  )
  const [migrationSnoozed, setMigrationSnoozed] = useState<boolean>(() =>
    readOnboardingFlag(typeof window !== 'undefined' ? window.sessionStorage : undefined, OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY),
  )
  const [compatSnoozeTick, setCompatSnoozeTick] = useState(0)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const [popoverAnchor, setPopoverAnchor] = useState<{ left: number; bottom: number }>({ left: 12, bottom: 56 })
  const rootRef = useRef<HTMLDivElement | null>(null)
  const pillRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const popoverWasOpenRef = useRef(false)
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia('(min-width: 1024px)')
    const onChange = (): void => setIsDesktopViewport(mq.matches)
    onChange()
    if (typeof mq.addEventListener !== 'function') return
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  const loadSnapshot = useCallback(async ({ signal }: { signal: AbortSignal }): Promise<void> => {
    if (!isDesktopViewport) return
    try {
      if (viaGateway) {
        const remoteRes = await fetch(REMOTE_STATUS_ROUTE, { signal })
        if (!remoteRes.ok) return
        const remoteBody = (await remoteRes.json().catch(() => undefined)) as unknown
        if (signal.aborted || remoteBody === undefined || remoteBody === null || typeof remoteBody !== 'object') return
        const remoteView = parseRemoteStatusBody(remoteBody, Date.now())
        setSnapshot({
          loaded: true,
          role: 'host',
          ingressMode: 'off',
          authorizedDevicesCount: 0,
          clientPaired: false,
          peerView: undefined,
          compatWarnings: deriveCompatWarningsFromRemoteStatus(remoteView),
        })
        return
      }

      const adminRes = await fetch(ADMIN_STATUS_ROUTE, { signal })
      if (adminRes.status === 404) {
        const clientRes = await fetch(CLIENT_STATUS_ROUTE, { signal })
        if (!clientRes.ok) return
        const clientBody = (await clientRes.json().catch(() => undefined)) as ClientStatusBody | undefined
        if (signal.aborted || clientBody === undefined) return
        const clientView = deriveClientStatusView(clientBody)
        setSnapshot({
          loaded: true,
          role: 'client',
          ingressMode: 'off',
          authorizedDevicesCount: 0,
          clientPaired: clientView.servers.length > 0 || clientView.state !== 'unpaired',
          peerView: undefined,
          compatWarnings: deriveCompatWarnings({
            localDshVersion: clientView.localDshVersion,
            localPlugins: clientView.localPlugins,
            servers: compatServersFromClientView(clientView),
            compatPolicy: clientView.compatPolicy,
          }),
        })
        return
      }
      if (!adminRes.ok) return
      const adminBody = (await adminRes.json().catch(() => undefined)) as AdminStatusBody | undefined
      if (signal.aborted || !adminBody || adminBody.ok !== true) return

      const rawRole = adminBody.config?.values?.role
      const role: 'host' | 'client' | 'peer' = rawRole === 'client' || rawRole === 'peer' ? rawRole : 'host'
      const rawIngressMode = (adminBody.gateway as { ingress?: { mode?: unknown } } | null)?.ingress?.mode
      const ingressMode = typeof adminBody.ingressMode === 'string'
        ? adminBody.ingressMode
        : typeof rawIngressMode === 'string'
          ? rawIngressMode
          : typeof adminBody.config?.values?.ingressMode === 'string'
            ? adminBody.config.values.ingressMode
            : 'off'
      const rawDevices = adminBody.gateway?.devices
      const authorizedDevicesCount = Array.isArray(rawDevices) ? rawDevices.length : 0

      let clientPaired = adminBody.config?.values?.deviceToken === '[configured]'
      let clientView: ClientConnectionView | undefined
      if (role === 'client' || role === 'peer') {
        const clientRes = await fetch(CLIENT_STATUS_ROUTE, { signal })
        if (clientRes.ok) {
          const clientBody = (await clientRes.json().catch(() => undefined)) as ClientStatusBody | undefined
          if (clientBody !== undefined) {
            clientView = deriveClientStatusView(clientBody)
            if (role === 'client') {
              if (Array.isArray(clientBody.servers)) {
                clientPaired = clientBody.servers.length > 0 || clientPaired
              } else if (typeof clientBody.state === 'string' && clientBody.state !== 'unpaired') {
                clientPaired = true
              }
            }
          }
        }
      }

      let peerView: PeerStatusView | undefined
      if (role === 'peer') {
        const peerRes = await fetch(CLIENT_PEER_STATUS_ROUTE, { signal })
        if (peerRes.ok) {
          const peerBody = await peerRes.json().catch(() => undefined)
          peerView = derivePeerStatusView(peerBody)
        }
      }

      if (signal.aborted) return
      const localDshVersion = typeof adminBody.dshVersion === 'string' && adminBody.dshVersion !== ''
        ? adminBody.dshVersion
        : clientView?.localDshVersion
      const localPlugins = parseLocalPlugins(adminBody.localPlugins) ?? clientView?.localPlugins
      const adminCompatPolicy = adminBody.compatPolicy !== undefined && isPlainObject(adminBody.compatPolicy)
        ? parseCompatPolicyBundle(adminBody.compatPolicy)
        : undefined
      const compatPolicy = adminCompatPolicy ?? clientView?.compatPolicy
      const compatWarnings = deriveCompatWarnings({
        localDshVersion,
        localPlugins,
        servers: clientView !== undefined ? compatServersFromClientView(clientView) : undefined,
        compatPolicy,
      })

      setSnapshot({
        loaded: true,
        role,
        ingressMode,
        authorizedDevicesCount,
        clientPaired,
        peerView,
        compatWarnings,
      })
    } catch {
    }
  }, [viaGateway, isDesktopViewport])

  const filteredCompat = useMemo(() => {
    void compatSnoozeTick
    const sessionStore = typeof window !== 'undefined' ? window.sessionStorage : undefined
    const localStore = typeof window !== 'undefined' ? window.localStorage : undefined
    return filterVisibleCompatWarnings(snapshot.compatWarnings, Date.now(), sessionStore, localStore)
  }, [snapshot.compatWarnings, compatSnoozeTick])

  const state = deriveDesktopOnboardingState({
    viaGateway,
    isDesktopViewport,
    loaded: snapshot.loaded,
    role: snapshot.role,
    ingressMode: snapshot.ingressMode,
    authorizedDevicesCount: snapshot.authorizedDevicesCount,
    clientPaired: snapshot.clientPaired,
    peerView: snapshot.peerView,
    firstRunDismissed,
    firstRunSnoozed,
    migrationSnoozed,
    compatHardItems: filteredCompat.visibleHard,
    compatSoftItems: filteredCompat.visibleSoft,
  })

  const active = isDesktopViewport
  const pollInterval = snapshot.loaded && state.kind === 'hidden'
    ? (viaGateway || snapshot.role !== 'host' ? 30_000 : null)
    : 15_000
  const runSnapshot = useVisibilityPolling(loadSnapshot, pollInterval, {
    enabled: active,
  })

  useEffect(() => {
    if (!active || typeof window === 'undefined') return
    window.addEventListener?.('focus', runSnapshot)
    window.addEventListener?.(ONBOARDING_REFRESH_EVENT, runSnapshot)
    return () => {
      window.removeEventListener?.('focus', runSnapshot)
      window.removeEventListener?.(ONBOARDING_REFRESH_EVENT, runSnapshot)
    }
  }, [active, runSnapshot])

  useEffect(() => () => {
    if (retryTimerRef.current !== undefined) clearTimeout(retryTimerRef.current)
  }, [])

  const updatePopoverAnchor = useCallback((): void => {
    if (typeof window === 'undefined' || pillRef.current === null) return
    const rect = pillRef.current.getBoundingClientRect()
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - 332))
    const bottom = Math.max(12, window.innerHeight - rect.top + 8)
    setPopoverAnchor({ left, bottom })
  }, [])

  useEffect(() => {
    if (!popoverOpen) return
    updatePopoverAnchor()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setPopoverOpen(false)
    }
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (rootRef.current !== null && target !== null && !rootRef.current.contains(target)) {
        setPopoverOpen(false)
      }
    }
    const onResize = (): void => updatePopoverAnchor()
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('keydown', onKeyDown)
      document.addEventListener('pointerdown', onPointerDown)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', onResize)
    }
    return () => {
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown)
        document.removeEventListener('pointerdown', onPointerDown)
      }
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('resize', onResize)
      }
    }
  }, [popoverOpen, updatePopoverAnchor])

  useEffect(() => {
    if (popoverOpen) {
      popoverWasOpenRef.current = true
      const popover = popoverRef.current
      if (popover !== null) {
        const first = getFocusableElements(popover)[0]
        if (first !== undefined) {
          first.focus()
        } else if (typeof popover.focus === 'function') {
          popover.focus()
        }
      }
    } else if (popoverWasOpenRef.current) {
      popoverWasOpenRef.current = false
      const pill = pillRef.current
      if (pill !== null && pill.isConnected !== false && typeof pill.focus === 'function') {
        pill.focus()
      }
    }
  }, [popoverOpen])

  const openPluginDetail = (wizardFocus?: OpenWizardFocus): void => {
    setPopoverOpen(false)
    if (wizardFocus !== undefined) {
      setPendingOpenWizardFocus(wizardFocus)
    } else {
      consumePendingOpenWizardFocus()
    }
    if (retryTimerRef.current !== undefined) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = undefined
    }
    openPluginsPanel()
    if (wizardFocus !== undefined && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(OPEN_WIZARD_EVENT, { detail: { focus: wizardFocus } }))
    }
    let attempts = 0
    const clickedTargets = new WeakSet<Element>()
    const tryNavigateDetail = (): void => {
      if (clickPluginDetailEntry(clickedTargets)) {
        retryTimerRef.current = undefined
        if (wizardFocus !== undefined && typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(OPEN_WIZARD_EVENT, { detail: { focus: wizardFocus } }))
        }
        return
      }
      attempts += 1
      if (attempts < MAX_PLUGIN_DETAIL_ATTEMPTS) {
        retryTimerRef.current = setTimeout(tryNavigateDetail, PLUGIN_DETAIL_RETRY_MS)
      } else {
        retryTimerRef.current = undefined
      }
    }
    retryTimerRef.current = setTimeout(tryNavigateDetail, 0)
  }

  const openWizard = (focus: OpenWizardFocus): void => {
    openPluginDetail(focus)
  }

  if (state.kind === 'hidden') return null

  const isCompat = state.kind === 'compat_hard' || state.kind === 'compat_soft'
  const softCompatItems = isCompat ? state.items.filter((item) => item.severity === 'soft') : []
  const isMigration = state.kind === 'official_invite_migration'
  const pillLabel = isCompat
    ? t(state.kind === 'compat_hard' ? 'compat.pill.hardSingle' : 'compat.pill.softSingle')
    : t(isMigration ? 'onboarding.pill.migration' : 'onboarding.pill.setup')
  const pillTone = state.kind === 'compat_hard'
    ? 'danger'
    : state.kind === 'compat_soft'
      ? (state.items.some((item) => item.kind === 'plugin_reload_pending' || item.kind === 'plugin_bridge_blocked') ? 'caution' : 'info')
      : isMigration
        ? 'caution'
        : 'info'
  const dialogTitle = isCompat
    ? t(state.kind === 'compat_hard' ? 'compat.popover.hardTitle' : 'compat.popover.softTitle')
    : t(isMigration ? 'onboarding.popover.migrationTitle' : 'onboarding.popover.setupTitle')
  const compatCanOpenPlugins = isCompat && state.items.some((item) => item.canOpenPlugins)
  const compatHasRemoteDiag = isCompat && !viaGateway && (
    state.kind === 'compat_hard'
    || state.items.some((item) =>
      item.serverId !== undefined
      || item.kind === 'plugin_bridge_blocked'
      || item.kind === 'plugin_bridge_drift'
      || item.kind === 'remote_dsh_unsupported'
      || item.kind === 'remote_dsh_deprecated'
      || item.kind === 'remote_plugin_deprecated',
    )
  )

  return (
    <div
      ref={rootRef}
      className="zr-onboarding-wrap"
      data-zen-remote="desktop-onboarding"
      data-kind={state.kind}
      data-tone={pillTone}
    >
      <button
        ref={pillRef}
        type="button"
        className="zr-onboarding-pill"
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        onClick={() => {
          updatePopoverAnchor()
          setPopoverOpen((open) => !open)
        }}
      >
        <span className="zr-onboarding-dot" aria-hidden="true" />
        <span className="zr-onboarding-pillText">{pillLabel}</span>
        {isCompat ? <span className="zr-onboarding-count">{state.items.length}</span> : null}
      </button>

      {popoverOpen ? (
        <div
          ref={popoverRef}
          className="zr-onboarding-popover"
          role="dialog"
          aria-label={dialogTitle}
          tabIndex={-1}
          style={{ left: `${popoverAnchor.left}px`, bottom: `${popoverAnchor.bottom}px` }}
        >
          <div className="zr-onboarding-popoverHead">
            <p className="zr-onboarding-popoverTitle">{dialogTitle}</p>
            <button
              type="button"
              className="zr-onboarding-close"
              aria-label={t('onboarding.popover.closeAria')}
              onClick={() => setPopoverOpen(false)}
            >
              ×
            </button>
          </div>
          {isCompat ? (
            <>
              <div className="zr-compat-list">
                {state.items.map((item) => {
                  const copy = formatCompatWarningCopy(item, t)
                  const pres = compatWarningPresentation(item)
                  return (
                    <div key={item.id} className="zr-compat-item" data-severity={item.severity} data-tone={pres.tone}>
                      <div className="zr-compat-itemHead">
                        <NoticeIcon kind={pres.icon} className="zr-compat-itemIcon" />
                        <span className="zr-compat-itemTitle">{copy.title}</span>
                        <span className="zr-compat-badge">{t(pres.badgeKey)}</span>
                      </div>
                      <p className="zr-compat-itemMeta">{copy.detail}</p>
                    </div>
                  )
                })}
              </div>
              <div className="zr-onboarding-popoverActions">
                {compatCanOpenPlugins ? (
                  <button
                    type="button"
                    className="zr-onboarding-btnPrimary"
                    onClick={() => {
                      setPopoverOpen(false)
                      openPluginsPanel()
                    }}
                  >
                    {t('compat.action.openPlugins')}
                  </button>
                ) : compatHasRemoteDiag ? (
                  <button
                    type="button"
                    className="zr-onboarding-btnPrimary"
                    onClick={() => openPluginDetail()}
                  >
                    {t('compat.action.openDiagnostics')}
                  </button>
                ) : null}
                {softCompatItems.length > 0 ? (
                  <>
                    <button
                      type="button"
                      className="zr-onboarding-btn"
                      onClick={() => {
                        snoozeCompatWarningsSession(
                          softCompatItems,
                          typeof window !== 'undefined' ? window.sessionStorage : undefined,
                        )
                        setCompatSnoozeTick((n) => n + 1)
                        if (state.kind === 'compat_soft') setPopoverOpen(false)
                      }}
                    >
                      {t('compat.action.snoozeSession')}
                    </button>
                    <button
                      type="button"
                      className="zr-onboarding-btnSubtle"
                      onClick={() => {
                        snoozeCompatWarnings7Days(
                          softCompatItems,
                          Date.now(),
                          typeof window !== 'undefined' ? window.localStorage : undefined,
                        )
                        setCompatSnoozeTick((n) => n + 1)
                        if (state.kind === 'compat_soft') setPopoverOpen(false)
                      }}
                    >
                      {t('compat.action.snooze7d')}
                    </button>
                  </>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <p className="zr-onboarding-popoverBody">
                {isMigration
                  ? t('onboarding.popover.migrationBody')
                  : t('onboarding.popover.setupBody')}
              </p>
              <div className="zr-onboarding-popoverActions">
                <button
                  type="button"
                  className="zr-onboarding-btnPrimary"
                  onClick={() => openWizard(isMigration ? 'official_oauth' : 'default')}
                >
                  {t(isMigration ? 'onboarding.popover.migrationAction' : 'onboarding.popover.setupAction')}
                </button>
                {isMigration ? (
                  <button
                    type="button"
                    className="zr-onboarding-btn"
                    onClick={() => {
                      writeOnboardingFlag(typeof window !== 'undefined' ? window.sessionStorage : undefined, OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY)
                      setMigrationSnoozed(true)
                      setPopoverOpen(false)
                    }}
                  >
                    {t('onboarding.popover.migrationLater')}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="zr-onboarding-btn"
                      onClick={() => {
                        writeOnboardingFlag(typeof window !== 'undefined' ? window.sessionStorage : undefined, DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY)
                        setFirstRunSnoozed(true)
                        setPopoverOpen(false)
                      }}
                    >
                      {t('onboarding.popover.later')}
                    </button>
                    <button
                      type="button"
                      className="zr-onboarding-btnSubtle"
                      onClick={() => {
                        writeOnboardingFlag(typeof window !== 'undefined' ? window.localStorage : undefined, DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY)
                        setFirstRunDismissed(true)
                        setPopoverOpen(false)
                      }}
                    >
                      {t('onboarding.popover.dismiss')}
                    </button>
                  </>
                )}
              </div>
            </>
          )}
        </div>
      ) : null}
    </div>
  )
}
