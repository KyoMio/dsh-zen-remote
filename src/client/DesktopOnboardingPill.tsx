import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import {
  DESKTOP_ONBOARDING_DISMISS_STORAGE_KEY,
  DESKTOP_ONBOARDING_SNOOZE_SESSION_KEY,
  OFFICIAL_MIGRATION_SNOOZE_SESSION_KEY,
  ONBOARDING_REFRESH_EVENT,
  OPEN_WIZARD_EVENT,
  deriveDesktopOnboardingState,
  readOnboardingFlag,
  setPendingOpenWizardFocus,
  writeOnboardingFlag,
  type OpenWizardFocus,
} from '../client-data/desktop-onboarding.ts'
import {
  ADMIN_STATUS_ROUTE,
  CLIENT_PEER_STATUS_ROUTE,
  CLIENT_STATUS_ROUTE,
  derivePeerStatusView,
  type AdminStatusBody,
  type PeerStatusView,
} from '../client-data/settings-form.ts'
import { isPwaGatewayContext } from './pwa-install-guide.ts'
import { getFocusableElements } from './a11y/useFocusTrap.ts'
import { isDocumentVisible, useSingleFlight, useVisibilityPolling } from './visibility-polling.ts'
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
  gap: 6px;
  max-width: 100%;
  min-width: 0;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.25));
  background: var(--dsw-alias-bg-layer-3, var(--zr-surface-bg, #f5f6f8));
  color: var(--dsw-alias-label-primary, var(--zr-label-primary, #111827));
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
}
[data-zen-remote="desktop-onboarding"][data-kind="official_invite_migration"] .zr-onboarding-pill {
  border-color: var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508));
  background: var(--dsw-alias-state-warn-bg, var(--zr-warn-bg, #fbf5e8));
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-pillText {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
[data-zen-remote="desktop-onboarding"] .zr-onboarding-dot {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  flex-shrink: 0;
  background: var(--dsw-alias-state-business-primary, var(--zr-accent, #2f55c6));
}
[data-zen-remote="desktop-onboarding"][data-kind="first_run_unconfigured"] .zr-onboarding-dot {
  animation: zrOnboardingPulse 2.2s ease-in-out infinite;
}
[data-zen-remote="desktop-onboarding"][data-kind="official_invite_migration"] .zr-onboarding-dot {
  background: var(--dsw-alias-state-warning-primary, var(--zr-warn, #8a5508));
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
}

const INITIAL_PROBE: ProbeSnapshot = {
  loaded: false,
  role: 'host',
  ingressMode: undefined,
  authorizedDevicesCount: 0,
  clientPaired: false,
  peerView: undefined,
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
  const viaGateway = typeof window !== 'undefined' && isPwaGatewayContext(window)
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

  const loadSnapshot = useCallback(async (): Promise<void> => {
    if (viaGateway || !isDesktopViewport) return
    try {
      const adminRes = await fetch(ADMIN_STATUS_ROUTE)
      if (!adminRes.ok) return
      const adminBody = (await adminRes.json().catch(() => undefined)) as AdminStatusBody | undefined
      if (!adminBody || adminBody.ok !== true) return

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
      if (role === 'client') {
        const clientRes = await fetch(CLIENT_STATUS_ROUTE)
        if (clientRes.ok) {
          const clientBody = (await clientRes.json().catch(() => undefined)) as { state?: unknown; servers?: unknown[] } | undefined
          if (clientBody !== undefined) {
            if (Array.isArray(clientBody.servers)) {
              clientPaired = clientBody.servers.length > 0 || clientPaired
            } else if (typeof clientBody.state === 'string' && clientBody.state !== 'unpaired') {
              clientPaired = true
            }
          }
        }
      }

      let peerView: PeerStatusView | undefined
      if (role === 'peer') {
        const peerRes = await fetch(CLIENT_PEER_STATUS_ROUTE)
        if (peerRes.ok) {
          const peerBody = await peerRes.json().catch(() => undefined)
          peerView = derivePeerStatusView(peerBody)
        }
      }

      setSnapshot({
        loaded: true,
        role,
        ingressMode,
        authorizedDevicesCount,
        clientPaired,
        peerView,
      })
    } catch {
    }
  }, [viaGateway, isDesktopViewport])

  const runSnapshot = useSingleFlight(loadSnapshot)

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
  })

  const pollingActive = !viaGateway && isDesktopViewport && !(snapshot.loaded && state.kind === 'hidden')
  useVisibilityPolling(runSnapshot, 15_000, {
    enabled: pollingActive,
    immediate: true,
  })

  useEffect(() => {
    if (!pollingActive) return
    const onFocus = (): void => {
      if (isDocumentVisible()) void runSnapshot()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', onFocus)
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('focus', onFocus)
      }
    }
  }, [pollingActive, runSnapshot])

  useEffect(() => {
    if (viaGateway || !isDesktopViewport) return
    const onRefresh = (): void => { void runSnapshot() }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(ONBOARDING_REFRESH_EVENT, onRefresh)
    }
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(ONBOARDING_REFRESH_EVENT, onRefresh)
      }
    }
  }, [viaGateway, isDesktopViewport, runSnapshot])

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

  const openWizard = (focus: OpenWizardFocus): void => {
    setPopoverOpen(false)
    setPendingOpenWizardFocus(focus)
    if (retryTimerRef.current !== undefined) {
      clearTimeout(retryTimerRef.current)
      retryTimerRef.current = undefined
    }
    openPluginsPanel()
    if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
      window.dispatchEvent(new CustomEvent(OPEN_WIZARD_EVENT, { detail: { focus } }))
    }
    let attempts = 0
    const clickedTargets = new WeakSet<Element>()
    const tryNavigateDetail = (): void => {
      if (clickPluginDetailEntry(clickedTargets)) {
        retryTimerRef.current = undefined
        if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
          window.dispatchEvent(new CustomEvent(OPEN_WIZARD_EVENT, { detail: { focus } }))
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

  if (state.kind === 'hidden') return null

  const isMigration = state.kind === 'official_invite_migration'
  const pillLabel = t(isMigration ? 'onboarding.pill.migration' : 'onboarding.pill.setup')

  return (
    <div ref={rootRef} className="zr-onboarding-wrap" data-zen-remote="desktop-onboarding" data-kind={state.kind}>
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
      </button>

      {popoverOpen ? (
        <div
          ref={popoverRef}
          className="zr-onboarding-popover"
          role="dialog"
          aria-label={t(isMigration ? 'onboarding.popover.migrationTitle' : 'onboarding.popover.setupTitle')}
          tabIndex={-1}
          style={{ left: `${popoverAnchor.left}px`, bottom: `${popoverAnchor.bottom}px` }}
        >
          <div className="zr-onboarding-popoverHead">
            <p className="zr-onboarding-popoverTitle">
              {t(isMigration ? 'onboarding.popover.migrationTitle' : 'onboarding.popover.setupTitle')}
            </p>
            <button
              type="button"
              className="zr-onboarding-close"
              aria-label={t('onboarding.popover.closeAria')}
              onClick={() => setPopoverOpen(false)}
            >
              ×
            </button>
          </div>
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
        </div>
      ) : null}
    </div>
  )
}
