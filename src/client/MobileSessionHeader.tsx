import {
  LEGACY_JOBS_TRIGGER,
  LEGACY_SUBAGENT_TRIGGER,
  SESSION_PANEL_TOGGLE,
  VIEW_TABLIST_SELECTOR,
  findLegacyTrigger,
  reportContractDegraded,
  type SessionPanelSectionId,
} from './compat/host-contracts.ts'
import { createSessionPanelBridge, type SessionPanelBridge } from './effects/session-panel-bridge.ts'
import { mutationTouchesSelector, subscribeBodyMutations } from './effects/dom-observer-bus.ts'
import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconChevronLeftOutlineRegular, IconInfoOutlineRegular, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId, UseJobs } from './compat/types.ts'
import { NS } from './locales.ts'
import { GO_HOME_EVENT, SESSION_INFO_EVENT } from './nav-store.ts'
import { BETTER_TOGGLE, betterSidebarOpen, officialSidebarOpen, readSidebarTarget, toggleSidebarTarget } from './sidebar-panels.ts'
import type { SidebarTarget } from './sidebar-panels.ts'

/*
 * The ⓘ button used to render a hand-built info glyph because the
 * primitives family had no info-circle icon (grepped 2026-08-17: 71
 * icons). DSH 0.1.7 ships IconInfoOutlineRegular, so the hand-built twin
 * is retired in favour of the official one — same 16x16 box the rest of
 * the header icon family uses.
 */

/**
 * Two hand-built 14px glyphs: the primitives family still has no subagent
 * or background-task icon (re-checked against the 0.1.7-rc.2 exports).
 * Drawn on the same 16-box with the same stroke so the activity chip
 * reads as part of the header icon family.
 */
function IconSubagentGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="8" cy="3.2" r="2" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="3.4" cy="12.6" r="2" stroke="currentColor" strokeWidth="1.3" />
      <circle cx="12.6" cy="12.6" r="2" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 5.4v2.2M8 7.6H3.4v3M8 7.6h4.6v3" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function IconTaskGlyph({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <circle cx="8" cy="8" r="6.1" stroke="currentColor" strokeWidth="1.3" />
      <path d="M8 4.4V8l2.5 1.7" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

type ActivityState = 'running' | 'done' | 'warning'

/**
 * The official controls our pills stand in for.
 *
 * DSH 0.3.0-rc.3 ships the Session Panel: its header utilities toggle opens
 * the official aside panel carrying the `subagents` and `background-jobs`
 * sections, so a pill opens that panel and focusses its own section. On
 * 0.2.x hosts (no `[data-session-panel-toggle]`) the legacy per-entry
 * triggers stay invisible anchors overlaid by effects/native-trigger-overlay.ts.
 *
 * Legacy selectors are scoped to the HEADER and exclude the utilities slot,
 * `[data-context-menu-trigger]`, and team actions so other `_trigger` buttons
 * (liveshare etc.) can never be mistaken for the subagent/job controls.
 */
const SECTION_OF_KIND: Readonly<Record<'subagent' | 'job', SessionPanelSectionId>> = {
  subagent: 'subagents',
  job: 'background-jobs',
}

function useSessionPanelExpanded(): boolean | null {
  const [expanded, setExpanded] = useState<boolean | null>(() => {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return null
    const toggle = document.querySelector(SESSION_PANEL_TOGGLE)
    return toggle === null ? null : toggle.getAttribute('aria-expanded') === 'true'
  })
  useEffect(() => {
    let toggle: Element | null = null
    let attributeObserver: MutationObserver | null = null
    const read = (): void => {
      setExpanded(toggle === null ? null : toggle.getAttribute('aria-expanded') === 'true')
    }
    const bind = (): void => {
      const next = document.querySelector(SESSION_PANEL_TOGGLE)
      if (next === toggle) {
        read()
        return
      }
      attributeObserver?.disconnect()
      attributeObserver = null
      toggle = next
      if (toggle !== null && typeof MutationObserver === 'function') {
        attributeObserver = new MutationObserver(read)
        attributeObserver.observe(toggle, { attributes: true, attributeFilter: ['aria-expanded'] })
      }
      read()
    }
    bind()
    const unsubscribe = subscribeBodyMutations({
      childList: true,
      filter: (records) =>
        (toggle !== null && toggle.isConnected === false)
        || mutationTouchesSelector(records, SESSION_PANEL_TOGGLE, { checkAncestors: true }),
      onMutation: bind,
    })
    return () => {
      unsubscribe()
      attributeObserver?.disconnect()
    }
  }, [])
  return expanded
}

function ActivityPill(
  { kind, count, state, label, expanded, onActivate, Icon }: {
    kind: string
    count: number
    state: ActivityState
    label: string
    expanded: boolean | null
    onActivate: () => void
    Icon: (props: { size?: number }) => ReactElement
  },
) {
  if (count === 0) return null
  return (
    <button
      type="button"
      data-mobile-nav="activity-pill"
      data-activity-kind={kind}
      data-activity-state={state}
      aria-label={label}
      title={label}
      aria-expanded={expanded ?? undefined}
      onPointerDown={(event) => {
        if (expanded === true) event.nativeEvent.stopPropagation()
      }}
      onClick={onActivate}
    >
      <Icon />
      <span data-mobile-nav="activity-count">{count}</span>
      <i data-mobile-nav="activity-dot" aria-hidden="true" />
    </button>
  )
}

export type MobileHeaderActionsProps =
  & Omit<PropsRuntime<'conversation.session.header.actions'>, 'useSessionStatus'>
  & PropsLocale<typeof NS>
  & {
    useJobs: UseJobs
    watchRows: (sessionId: SessionId) => () => void
    /**
     * Per-session UI status map hook — a ≤0.2.2 global standard prop, moved in
     * dsh 0.2.3-alpha.4 to `@deepseek-ai/dsh-client-ui-session-status` (not
     * required as a compile-time dependency here). Optional so the reader works
     * with or without that plugin loaded, falling back to `byId[id].running`.
     */
    useSessionStatus?: (<Selected>(selector: (m: ReadonlyMap<SessionId, { running?: boolean | undefined }>) => Selected) => Selected) | undefined
  }

export interface ViewTabInfo {
  label: string
  active: boolean
  el: HTMLButtonElement
}

export function readViewTabs(): ViewTabInfo[] {
  const list = document.querySelector(VIEW_TABLIST_SELECTOR)
  if (list === null) return []
  return [...list.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map((el) => ({
    label: el.textContent ?? '',
    active: el.getAttribute('aria-selected') === 'true',
    el,
  }))
}

function sameViewTabs(a: readonly ViewTabInfo[], b: readonly ViewTabInfo[]): boolean {
  return (
    a.length === b.length &&
    a.every((tab, index) => {
      const other = b[index]
      return other !== undefined && tab.label === other.label && tab.active === other.active && tab.el === other.el
    })
  )
}

export function useViewTabs(): ViewTabInfo[] {
  const [tabs, setTabs] = useState<ViewTabInfo[]>(() => [])
  useEffect(() => {
    const sync = (): void => {
      const next = readViewTabs()
      setTabs((prev) => (sameViewTabs(prev, next) ? prev : next))
    }
    sync()
    return subscribeBodyMutations({
      childList: true,
      attributes: ['aria-selected'],
      filter: (records) =>
        records.some((record) =>
          record.type === 'attributes'
          || mutationTouchesSelector([record], `${VIEW_TABLIST_SELECTOR}, [role="tab"]`, { checkAncestors: true }),
        ),
      onMutation: sync,
    })
  }, [])
  return tabs
}

export function MobileHeaderActions({
  sessionId,
  useSessions,
  useSessionStatus,
  useJobs,
  watchRows,
  t,
}: MobileHeaderActionsProps) {
  const tabs = useViewTabs()
  const active = tabs.find((tab) => tab.active) ?? tabs[0]

  /* At-a-glance activity, right end of the view-switch row. The native
     header entries these replace were hidden on phone: both are ~103px wide
     and the header's left grid column is 92px, so they overflowed straight
     across the centred session title. Reading the counts from the sessions
     snapshot instead of re-homing the official DOM keeps React's ownership
     of its own nodes intact — the detail lives one tap away in the info
     card, which this chip opens.
     0.1.7 sources (0.1.5's per-parent subagent / per-session job snapshots
     are deleted): the catalog is read straight off the explicit-read
     projection store — no refresh from here, exactly like the official
     SubagentHeaderLineage (every projection refresh call registers a
     session the controller re-reads on each reconnect); job rows come from
     the `jobs` service the renderer exposes as the useJobs hook prop, with
     a fixed empty source substituted when the service is absent. */
  useEffect(() => watchRows(sessionId), [sessionId, watchRows])
  const subagents = useSessions((s) => s.projectionsBySession[sessionId]?.values.subagentCatalog) ?? []
  const jobs = useJobs((s) => s.rows[sessionId]) ?? []
  const statuses = useSessionStatus === undefined ? undefined : useSessionStatus((m) => m)
  const byId = useSessions((s) => s.byId)
  const runningOf = (id: SessionId): boolean | undefined =>
    statuses?.get(id)?.running ?? byId[id]?.running
  const subagentRunning = subagents.some((e) => runningOf(e.id) === true)
  const jobRunning = jobs.some((j) => j.status === 'running' || j.status === 'stopping')
  const jobBad = jobs.some((j) => j.status === 'failed' || j.status === 'killed')
  const subagentState: ActivityState = subagentRunning ? 'running' : 'done'
  const jobState: ActivityState = jobRunning ? 'running' : jobBad ? 'warning' : 'done'
  const hasActivity = subagents.length > 0 || jobs.length > 0
  const openInfoCard = (): void => { window.dispatchEvent(new CustomEvent(SESSION_INFO_EVENT)) }
  const panelExpanded = useSessionPanelExpanded()
  const bridgeRef = useRef<SessionPanelBridge | null>(null)
  const bridgeOf = (): SessionPanelBridge => {
    if (bridgeRef.current === null) bridgeRef.current = createSessionPanelBridge()
    return bridgeRef.current
  }
  useEffect(() => () => {
    bridgeRef.current?.dispose()
    bridgeRef.current = null
  }, [])
  const openSessionPanelSection = (sectionId: SessionPanelSectionId): boolean =>
    bridgeOf().openSessionPanelSection(sectionId)
  const activatePill = (kind: 'subagent' | 'job'): void => {
    if (openSessionPanelSection(SECTION_OF_KIND[kind])) return
    const legacy = kind === 'subagent' ? LEGACY_SUBAGENT_TRIGGER : LEGACY_JOBS_TRIGGER
    if (findLegacyTrigger(legacy) !== null) return
    reportContractDegraded(
      kind === 'subagent' ? 'HDR-SUBAGENT-TRIGGER' : 'HDR-JOBS-TRIGGER',
      'missing-host-trigger',
    )
    openInfoCard()
  }

  const hasViewRow = tabs.length > 1 && active !== undefined

  return (
    <>
      <button
        type="button"
        data-mobile-nav="header-back"
        aria-label={t('backToList')}
        title={t('backToList')}
        onClick={() => window.dispatchEvent(new CustomEvent(GO_HOME_EVENT))}
      >
        <IconChevronLeftOutlineRegular size={20} />
      </button>
      {(hasViewRow || hasActivity) && (
        <div data-mobile-nav="header-subrow">
          {tabs.length > 1 && active !== undefined && (
            <button
              type="button"
              data-mobile-nav="header-viewrow"
              aria-label={`${active.label} - ${t('switchView')}`}
              onClick={() => tabs.find((tab) => !tab.active)?.el.click()}
            >
              <span data-mobile-nav="header-viewrow-label">{active.label}</span>
              <span data-mobile-nav="header-viewrow-dots" aria-hidden="true">
                {tabs.map((tab, index) => (
                  <i key={index} data-active={tab.active ? '' : undefined} />
                ))}
              </span>
            </button>
          )}
          {hasActivity && (
            <div data-mobile-nav="header-activity">
              <ActivityPill
                kind="subagent"
                count={subagents.length}
                state={subagentState}
                label={t('infoSubagents', { count: subagents.length })}
                expanded={panelExpanded}
                onActivate={() => activatePill('subagent')}
                Icon={IconSubagentGlyph}
              />
              <ActivityPill
                kind="job"
                count={jobs.length}
                state={jobState}
                label={t('infoJobs', { count: jobs.length })}
                expanded={panelExpanded}
                onActivate={() => activatePill('job')}
                Icon={IconTaskGlyph}
              />
            </div>
          )}
        </div>
      )}
    </>
  )
}

export type MobileHeaderUtilitiesProps =
  & PropsRuntime<'conversation.session.header.utilities'>
  & PropsLocale<typeof NS>

/**
 * Where the header's sidebar button routes — three ways, resolved at runtime
 * (user decision 2026-09-11 after DSH 0.1.5 grew an official right sidebar;
 * priority flipped 2026-09-21, issue #11 / PR #12, once dsh-better-sidebar
 * 0.19 retired its own right panel):
 *
 * - `'official'` — the host ships the right sidebar (0.1.5+): the button
 *   drives the official controls. This is the phone's one entry to every
 *   better-sidebar tab too (0.19+ registers them all into the native panel,
 *   which the host takes full screen on a phone), so it wins whenever the
 *   panel exists, better-sidebar installed or not.
 * - `'better'` — no official panel but dsh-better-sidebar ≤ 0.18 is drawing
 *   its own right panel (DSH < 0.1.5): the original design, the button
 *   clicks the plugin's own (CSS-hidden) toggle.
 * - `null` — neither: the button does not render at all.
 *
 * In every case the OTHER sidebar buttons (the official corner ExpandButton,
 * better-sidebar's own toggle) stay hidden on the phone — this button is the
 * one visible affordance. Anchors, detection and the click-through live in
 * sidebar-panels.ts, shared with the edge swipe-back and the @-reference
 * auto-close: stable, non-hashed DOM markers, never locale.
 */
/** Live mirror of {@link readSidebarTarget} — same observer pattern as the
 * old workbench presence gate it replaces (plugins load after us; the right
 * panel mounts with the frame). */
function useSidebarTarget(): SidebarTarget {
  const [target, setTarget] = useState<SidebarTarget>(readSidebarTarget)
  useEffect(() => {
    const check = (): void => setTarget(readSidebarTarget())
    check()
    return subscribeBodyMutations({
      childList: true,
      onMutation: check,
    })
  }, [])
  return target
}

/**
 * Session header, right lane: the session-info entry (S4 owns the actual
 * sheet — this fires a hook event for it to pick up) and the sidebar entry.
 * The sidebar button routes per {@link SidebarTarget}: the official right
 * sidebar's controls, else legacy better-sidebar's own toggle (no public
 * "open the panel" API — BetterSidebarService.openTab only auto-expands for
 * a content open, not a bare type-only open, so it clicks the plugin's real
 * toggle through its root marker plus the `_toggleButton` class suffix,
 * verified live on 0.15.0, 2026-08-17), or nothing when neither exists.
 */
export function MobileHeaderUtilities({ t }: MobileHeaderUtilitiesProps) {
  // LEGACY better-sidebar (≤ 0.18, own right panel) phone close button
  // (S3.1 follow-up, 2026-08-17). On 0.19+ / DSH 0.1.5 the phone opens the
  // host's full-screen native panel instead, which carries its own collapse
  // control, and this pill's CSS gate below matches nothing (the 0.19 panel
  // class is `_bottomPanel`) — it stays for the older combination only.
  // The panel's own top-right toggle cluster is hidden below 768px
  // (styles/compat.css.ts) because it duplicates the workbench button
  // below — but that cluster is also the panel's ONLY close control, so
  // hiding it blindly leaves an open panel with no way out. This button is
  // appended straight to document.body, mirroring the existing
  // preview-full-toggle pattern in MobileNavOverlay.tsx (raw DOM, not a
  // React portal — react-dom is not among this plugin's platform-module
  // imports, see AGENTS.md "client import purity"): never inside the
  // panel's own subtree (the third party's React re-renders would wipe
  // it) and never under any transformed/backdrop-filter ancestor (the S4
  // info-card WebKit lesson in AGENTS.md — position:fixed would re-anchor
  // to that ancestor instead of the viewport). It clicks the SAME hidden
  // official toggle the workbench button below uses. Visibility is pure
  // CSS (styles/compat.css.ts: `body:has([data-dsh-better-sidebar]
  // [class$="_panel"])` — the panel's class ends in "_panel" only while
  // open, "_panelHidden" is appended once closed), so this effect only
  // has to guarantee the node exists — no MutationObserver needed to
  // track open/closed state. Icon paths copied verbatim from
  // IconCloseOutlineRegular (primitives) for the same reason the subagent
  // and task glyphs above are hand-built: this button lives outside the
  // React tree, so it cannot render a primitives component directly.
  useEffect(() => {
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.mobileNav = 'better-sidebar-close'
    button.setAttribute('aria-label', t('workbenchClose'))
    button.title = t('workbenchClose')
    // Bottom-center labeled pill (real-device follow-up, 2026-08-17): the
    // icon markup is a static trusted string (safe as innerHTML), but the
    // locale label is untrusted-shaped text — built as a real text node via
    // textContent, not string-concatenated into the same innerHTML, so a
    // translation can never be parsed as markup.
    button.innerHTML = '<svg viewBox="0 0 16 16" fill="none" aria-hidden="true">'
      + '<path d="M14.1168 13.197L13.197 14.1167L1.8833 2.80303L2.80309 1.88324L14.1168 13.197Z" fill="currentColor"/>'
      + '<path d="M13.197 1.88326L14.1168 2.80305L2.80309 14.1168L1.8833 13.197L13.197 1.88326Z" fill="currentColor"/>'
      + '</svg>'
    const label = document.createElement('span')
    label.textContent = t('workbenchClose')
    button.appendChild(label)
    const onClick = (): void => {
      document.querySelector<HTMLButtonElement>(BETTER_TOGGLE)?.click()
    }
    button.addEventListener('click', onClick)
    document.body.appendChild(button)
    return () => {
      button.removeEventListener('click', onClick)
      button.remove()
    }
  }, [t])

  // Sidebar routing: the official right sidebar (DSH 0.1.5+) when the host
  // has one; else legacy better-sidebar's toggle; else the button stays
  // hidden — it used to be a dead control without the plugin (2026-08-17
  // user question), and the same must hold for a host with no right sidebar
  // either. The close pill above keeps its own better-sidebar CSS :has()
  // gate, unchanged.
  const sidebar = useSidebarTarget()
  const [infoOpen, setInfoOpen] = useState(() =>
    typeof document !== 'undefined' && typeof document.querySelector === 'function'
      ? document.querySelector('[data-mobile-nav="info-sheet"]') !== null
      : false,
  )
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    sidebar === 'official' ? officialSidebarOpen() : sidebar === 'better' ? betterSidebarOpen() : false,
  )

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
    const narrow = window.matchMedia('(max-width: 1023px)')
    let observer: MutationObserver | null = null
    let rafId: number | null = null
    const sync = (): void => {
      setInfoOpen(document.querySelector('[data-mobile-nav="info-sheet"]') !== null)
      setSidebarOpen(
        sidebar === 'official' ? officialSidebarOpen() : sidebar === 'better' ? betterSidebarOpen() : false,
      )
    }
    const cancelScheduled = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }
    const scheduleSync = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        sync()
        return
      }
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        sync()
      })
    }
    const disconnect = (): void => {
      observer?.disconnect()
      observer = null
      cancelScheduled()
    }
    const apply = (): void => {
      disconnect()
      if (!narrow.matches) return
      sync()
      if (typeof MutationObserver !== 'function' || document.body === null || document.body === undefined) return
      observer = new MutationObserver(scheduleSync)
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-sidebar-right-open', 'class'],
      })
    }
    apply()
    narrow.addEventListener('change', apply)
    return () => {
      narrow.removeEventListener('change', apply)
      disconnect()
    }
  }, [sidebar])

  return (
    <>
      <button
        type="button"
        data-mobile-nav="header-info"
        aria-label={t('sessionInfo')}
        aria-expanded={infoOpen}
        title={t('sessionInfo')}
        onClick={() => window.dispatchEvent(new CustomEvent(SESSION_INFO_EVENT))}
      >
        <IconInfoOutlineRegular size={20} />
      </button>
      {sidebar !== null && <button
        type="button"
        data-mobile-nav="header-workbench"
        data-sidebar-target={sidebar}
        aria-label={t(sidebar === 'better' ? 'workbench' : 'sidebar')}
        aria-expanded={sidebarOpen}
        title={t(sidebar === 'better' ? 'workbench' : 'sidebar')}
        onClick={() => { toggleSidebarTarget(sidebar) }}
      >
        {/* No panel-RIGHT glyph in primitives (re-checked against the
            0.1.7-rc.2 exports) — mirrored via CSS (styles/header.css.ts)
            instead of hand-drawing a new glyph. The panel icon's "left
            column" reads as "right column" flipped, which is exactly the
            workbench's own right-side-panel semantics. */}
        <IconPanelLeftOutlineRegular size={20} />
      </button>}
    </>
  )
}
