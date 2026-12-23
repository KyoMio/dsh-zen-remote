import { useEffect, useState } from 'react'
import {
  IconChecklistOutlineRegular,
  IconCodeOutlineRegular,
  IconCordisPluginOutlineRegular,
  IconDataOutlineRegular,
  IconDownloadOutlineRegular,
  IconEllipsisOutlineRegular,
  IconPanelLeftOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type { MobileNavKey } from './locales.ts'
import { isChipEnabled, toggleChip, useChipsPrefs } from './chips-store.ts'
import { isPwaAuthLost } from './pwa-auth-lost.ts'
import { BETTER_TOGGLE } from './sidebar-panels.ts'
import { subscribeBodyMutations } from './effects/dom-observer-bus.ts'

type IconFC = (props: { size?: number }) => React.JSX.Element

/**
 * One home-screen chip's static registration (S5). `selector` is the
 * stable, non-hashed DOM anchor for the plugin's REAL entry button — the
 * chip never reimplements the target feature, it just "代点" (synthetic
 * `.click()`, bypasses hit-testing per the S2.1 precedent in AGENTS.md) the
 * button the plugin itself already renders elsewhere in the tree, exactly
 * like MobileSessionHeader's Chat/Trajectory tab click and the workbench
 * button's `[data-dsh-better-sidebar] button[class$="_toggleButton"]`.
 * `selector: null` marks the one chip (session log) whose availability and
 * action come from injected props instead of a DOM probe — it is a
 * first-party dsh-session-log-export service call, not a third-party
 * plugin's button.
 */
export interface ChipDef {
  id: string
  label: MobileNavKey
  Icon: IconFC
  selector: string | null
}

const TASKBOARD_SELECTOR = 'button[data-dsh-taskboard-entry]'
const SSH_SELECTOR = 'button[data-dsh-ssh-entry]'

const FILES_SELECTOR = BETTER_TOGGLE

const USAGE_SELECTOR = 'button[data-usage-stats-badge]'

/** Static chip registry (S5). Order here is the default row order. */
export const CHIP_DEFS: readonly ChipDef[] = [
  { id: 'taskboard', label: 'chipTaskboard', Icon: IconChecklistOutlineRegular, selector: TASKBOARD_SELECTOR },
  { id: 'ssh', label: 'chipSsh', Icon: IconCodeOutlineRegular, selector: SSH_SELECTOR },
  { id: 'files', label: 'files', Icon: IconPanelLeftOutlineRegular, selector: FILES_SELECTOR },
  { id: 'usage', label: 'chipUsage', Icon: IconDataOutlineRegular, selector: USAGE_SELECTOR },
  { id: 'sessionLog', label: 'sessionLog', Icon: IconDownloadOutlineRegular, selector: null },
]

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false
  for (const id of a) {
    if (!b.has(id)) return false
  }
  return true
}

function useDetectedIds(active = true): ReadonlySet<string> {
  const [detected, setDetected] = useState<ReadonlySet<string>>(() => new Set())
  useEffect(() => {
    if (!active) return
    const sync = (): void => {
      const next = new Set<string>()
      for (const def of CHIP_DEFS) {
        if (def.selector !== null && document.querySelector(def.selector) !== null) next.add(def.id)
      }
      setDetected((prev) => (sameStringSet(prev, next) ? prev : next))
    }
    sync()
    return subscribeBodyMutations({
      childList: true,
      onMutation: sync,
    })
  }, [active])
  return detected
}

const PANEL_LIST_SELECTOR = 'nav[class$="_panelList"]'
const FOOTER_ACTION_SLOT_SELECTOR = '[data-slot="sidebar.footer.action"]'

interface HarvestedChip {
  id: string
  kind: 'panel' | 'footer'
  name: string
  iconHtml: string
  el: HTMLElement | null
}

export const HARVESTED_CHIPS_STORAGE_KEY = 'dsh-mobile-nav.harvested-chips'
const MAX_CACHED_HARVESTED_CHIPS = 24
const MAX_CACHED_ICON_HTML_LENGTH = 16384
const HARVEST_SETTLE_MS = 3000

export function readCachedHarvestedChips(): HarvestedChip[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(HARVESTED_CHIPS_STORAGE_KEY)
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: HarvestedChip[] = []
    for (const item of parsed) {
      if (out.length >= MAX_CACHED_HARVESTED_CHIPS) break
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      if (
        typeof rec.id !== 'string' || rec.id === '' ||
        (rec.kind !== 'panel' && rec.kind !== 'footer') ||
        typeof rec.name !== 'string' || rec.name === '' ||
        typeof rec.iconHtml !== 'string' || rec.iconHtml.length > MAX_CACHED_ICON_HTML_LENGTH
      ) continue
      out.push({ id: rec.id, kind: rec.kind, name: rec.name, iconHtml: rec.iconHtml, el: null })
    }
    return out
  } catch {
    return []
  }
}

let lastWrittenHarvestedChipsJson: string | null = null
let lastWrittenHarvestedChipsStorage: Storage | null = null

export function writeCachedHarvestedChips(chips: readonly HarvestedChip[]): void {
  if (typeof localStorage === 'undefined') return
  if (isPwaAuthLost()) {
    lastWrittenHarvestedChipsJson = null
    lastWrittenHarvestedChipsStorage = null
    return
  }
  try {
    const serializable = chips
      .slice(0, MAX_CACHED_HARVESTED_CHIPS)
      .filter((c) => c.iconHtml.length <= MAX_CACHED_ICON_HTML_LENGTH)
      .map((c) => ({ id: c.id, kind: c.kind, name: c.name, iconHtml: c.iconHtml }))
    const serialized = JSON.stringify(serializable)
    if (
      lastWrittenHarvestedChipsStorage === localStorage
      && lastWrittenHarvestedChipsJson === serialized
    ) {
      return
    }
    localStorage.setItem(HARVESTED_CHIPS_STORAGE_KEY, serialized)
    lastWrittenHarvestedChipsStorage = localStorage
    lastWrittenHarvestedChipsJson = serialized
  } catch {
    // Storage may be disabled in private browsing or restricted embeds.
  }
}

export function mergeHarvestedChips(
  live: readonly HarvestedChip[],
  cached: readonly HarvestedChip[],
): HarvestedChip[] {
  const seen = new Set(live.map((c) => c.id))
  const out = [...live]
  for (const c of cached) {
    if (!seen.has(c.id)) out.push(c)
  }
  return out
}

let pendingChipClick: { id: string; run: (el: HTMLElement) => void; expiresAt: number } | null = null

function triggerHarvestedChip(h: HarvestedChip, openPanel: (start: () => void) => void): void {
  const run = (el: HTMLElement): void => {
    if (h.kind === 'panel') openPanel(() => el.click())
    else el.click()
  }
  if (h.el !== null) {
    pendingChipClick = null
    run(h.el)
    return
  }
  pendingChipClick = { id: h.id, run, expiresAt: Date.now() + 8000 }
}

function harvestName(el: HTMLElement): string {
  const text = (el.textContent ?? '').trim()
  if (text !== '') return text
  const aria = el.getAttribute('aria-label')?.trim()
  if (aria !== undefined && aria !== '') return aria
  const title = el.getAttribute('title')?.trim()
  if (title !== undefined && title !== '') return title
  return ''
}

function cloneIconHtml(svg: SVGElement): string {
  const clone = svg.cloneNode(true) as SVGElement
  clone.removeAttribute('id')
  clone.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'))
  const wrap = document.createElement('div')
  wrap.appendChild(clone)
  return wrap.innerHTML
}

function clonePanelIconHtml(el: HTMLElement): string {
  const glyph = el.querySelector('[class$="_panelGlyph"]')
  if (glyph !== null) {
    const clone = glyph.cloneNode(true) as Element
    clone.removeAttribute('id')
    clone.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'))
    return clone.children.length > 0 || (clone.textContent ?? '').trim() !== '' ? clone.innerHTML : ''
  }
  const svg = el.querySelector('svg')
  return svg === null ? '' : cloneIconHtml(svg)
}

function hasDialogAncestor(el: HTMLElement, boundary: Element): boolean {
  const chain: Element[] = []
  let node: Element | null = el
  while (node !== null) {
    const role = node.getAttribute('role')
    if (
      role === 'dialog'
      || role === 'alertdialog'
      || node.getAttribute('aria-modal') === 'true'
      || node.tagName === 'DIALOG'
      || (node as HTMLElement).style?.position === 'fixed'
    ) {
      return true
    }
    chain.push(node)
    if (node === boundary) break
    node = node.parentElement
  }
  if (typeof getComputedStyle !== 'function') return false
  for (const candidate of chain) {
    if (getComputedStyle(candidate).position === 'fixed') return true
  }
  return false
}

/**
 * The harvest scan (S5.1, stability fix S5.2 2026-08-17). Walks the DIRECT
 * children of the footer-action slot root. The "one child = one plugin's
 * entire output" assumption from S5.1 only holds when the plugin's
 * component returns a single root element — it does NOT hold when a
 * component returns a Fragment with multiple top-level nodes (e.g. a
 * trigger button plus a conditionally-rendered dialog): the slot renderer
 * has no per-entry wrapper, so a Fragment's second root node lands as its
 * OWN direct child of the slot container the moment it mounts. Real-device
 * report (2026-08-17): the "定时任务" (scheduled-tasks) plugin does exactly
 * this — clicking its trigger inserts a NEW direct sibling child
 * (`position: fixed` overlay + dialog) carrying several of its own buttons
 * (close, "+ 新建任务", …), and the old querySelectorAll-everything scan
 * harvested every one of them as a brand new chip on the next
 * MutationObserver tick, while the dialog itself stayed invisible (nested
 * under the <768px sidebar's `display: none` root — same class of bug
 * chips.css.ts already portal-fixes for settings/usage-stats, see below).
 *
 * Three exclusions, in order:
 * 1. **Self**: any child that IS or CONTAINS a `[data-mobile-nav]` node —
 *    every element this plugin itself renders carries that attribute
 *    (AGENTS.md Conventions), so this one check keeps the harvest from
 *    re-discovering our own Files/Session-log buttons as "new" chips.
 * 2. **Dialog/overlay children**: a child that IS, or whose first clickable
 *    sits inside, a dialog-like element ({@link hasDialogAncestor}) is
 *    skipped ENTIRELY — such children are the transient expanded content of
 *    an entry this scan already harvested elsewhere (or will, from its own
 *    always-present trigger), not a new plugin's persistent entry point.
 * 3. **Already precisely wired**: a harvested button that is the SAME DOM
 *    node a {@link CHIP_DEFS} selector already resolves to (dsh-usage-stats'
 *    badge is both — verified live) is dropped, so the precise entry (better
 *    icon/label) always wins and the row never shows the plugin twice.
 *
 * Identity is bound to the CHILD, not to individual buttons: at most one
 * candidate — the first clickable in DOM order (`querySelector`, not
 * `querySelectorAll`) — is taken per direct child. A child that later grows
 * MORE buttons in its own subtree (an inline, non-dialog expansion) keeps
 * resolving to the same first button on every rescan, so it never mints
 * additional chips either.
 */
function unwrapSlotItems(container: Element): HTMLElement[] {
  const roots: HTMLElement[] = []
  for (const raw of Array.from(container.children)) {
    const el = raw as HTMLElement
    if (el.hasAttribute('data-slot-item')) {
      for (const inner of Array.from(el.children)) roots.push(inner as HTMLElement)
    } else {
      roots.push(el)
    }
  }
  return roots
}

function harvestPanelName(el: HTMLElement): string {
  const title = el.querySelector(':is([class$="_panelTitle"], [class*="_panelTitle "])')?.textContent?.trim() ?? ''
  if (title !== '') return title
  const label = (el.getAttribute('aria-label') ?? '').trim()
  if (label !== '') return label
  return harvestName(el)
}

export function scanPanelListFrom(nav: Element | null): HarvestedChip[] {
  if (nav === null) return []
  const result: HarvestedChip[] = []
  const seen = new Set<string>()
  for (const el of nav.querySelectorAll<HTMLElement>('button[class$="_panelRow"]')) {
    if (el.hasAttribute('data-mobile-nav') || el.querySelector('[data-mobile-nav]') !== null) continue
    if (el.getAttribute('aria-haspopup') === 'menu' || el.closest('[class$="_moreAnchor"]') !== null) continue
    if (hasDialogAncestor(el, nav)) continue
    const name = harvestPanelName(el)
    if (name === '') continue
    const id = `panel:${name}`
    if (seen.has(id)) continue
    seen.add(id)
    result.push({ id, kind: 'panel', name, iconHtml: clonePanelIconHtml(el), el })
  }
  return result
}

export function scanHarvestFrom(container: Element | null): HarvestedChip[] {
  if (container === null) return []
  const result: HarvestedChip[] = []
  for (const child of unwrapSlotItems(container)) {
    if (child.hasAttribute('data-mobile-nav') || child.querySelector('[data-mobile-nav]') !== null) continue
    const el: HTMLElement | null = child.matches('button, a[href]') ? child : child.querySelector('button, a[href]')
    if (el === null) continue
    if (hasDialogAncestor(el, child)) continue
    if (CHIP_DEFS.some((def) => def.selector !== null && document.querySelector(def.selector) === el)) continue
    const name = harvestName(el)
    if (name === '') continue
    const svg = el.querySelector('svg')
    result.push({ id: `harvest:${name}`, kind: 'footer', name, iconHtml: svg === null ? '' : cloneIconHtml(svg), el })
  }
  return result
}

function scanHarvest(): HarvestedChip[] {
  return [
    ...scanPanelListFrom(document.querySelector(PANEL_LIST_SELECTOR)),
    ...scanHarvestFrom(document.querySelector(FOOTER_ACTION_SLOT_SELECTOR)),
  ]
}

/**
 * Live harvested-chip list, refreshed on every DOM mutation — same
 * MutationObserver shape as {@link useDetectedIds} right above (plugins
 * mount their footer entries asynchronously; removing a plugin removes its
 * entry the same way). Kept as a second, independent observer rather than
 * folded into `useDetectedIds`: the two scans answer unrelated questions
 * (is a KNOWN selector present vs. what's UNKNOWN in the slot) and this
 * keeps each hook's diff small and easy to reason about on its own.
 */
function sameHarvested(a: readonly HarvestedChip[], b: readonly HarvestedChip[]): boolean {
  return (
    a.length === b.length &&
    a.every((x, i) => {
      const other = b[i]
      return other !== undefined && x.id === other.id && x.el === other.el && x.iconHtml === other.iconHtml
    })
  )
}

function useHarvestedChips(active = true): readonly HarvestedChip[] {
  const [harvested, setHarvested] = useState<readonly HarvestedChip[]>(() => readCachedHarvestedChips())
  useEffect(() => {
    if (!active) return
    const initialCached = readCachedHarvestedChips()
    let settled = initialCached.length === 0 || isPwaAuthLost()
    let settleTimer: ReturnType<typeof setTimeout> | null = null
    const sync = (): void => {
      const live = scanHarvest()
      if (pendingChipClick !== null) {
        if (Date.now() > pendingChipClick.expiresAt) {
          pendingChipClick = null
        } else {
          const hit = live.find((c) => c.id === pendingChipClick!.id)
          if (hit !== undefined && hit.el !== null) {
            const pending = pendingChipClick
            pendingChipClick = null
            pending.run(hit.el)
          }
        }
      }
      if (live.length === 0) return
      if (!settled) {
        const liveIds = new Set(live.map((c) => c.id))
        if (initialCached.every((c) => liveIds.has(c.id))) {
          settled = true
          if (settleTimer !== null) {
            clearTimeout(settleTimer)
            settleTimer = null
          }
        }
      }
      const next = settled ? live : mergeHarvestedChips(live, initialCached)
      setHarvested((prev) => (sameHarvested(prev, next) ? prev : next))
      if (settled) writeCachedHarvestedChips(live)
    }
    sync()
    if (!settled) {
      settleTimer = setTimeout(() => {
        settleTimer = null
        settled = true
        const latest = scanHarvest()
        setHarvested((prev) => (sameHarvested(prev, latest) ? prev : latest))
        if (latest.length > 0) writeCachedHarvestedChips(latest)
      }, HARVEST_SETTLE_MS)
      ;(settleTimer as { unref?: () => void }).unref?.()
    }
    const unsubscribe = subscribeBodyMutations({
      childList: true,
      attributes: ['aria-label'],
      onMutation: sync,
    })
    const onAuthLost = (): void => {
      lastWrittenHarvestedChipsJson = null
      lastWrittenHarvestedChipsStorage = null
      if (settleTimer !== null) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('dsh-pwa:auth-lost', onAuthLost)
    }
    return () => {
      unsubscribe()
      if (settleTimer !== null) clearTimeout(settleTimer)
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('dsh-pwa:auth-lost', onAuthLost)
      }
    }
  }, [active])
  return harvested
}

function HarvestIcon({ html }: { html: string }) {
  if (html === '') return <IconCordisPluginOutlineRegular size={16} />
  return <span data-mobile-nav="chip-harvest-icon" dangerouslySetInnerHTML={{ __html: html }} />
}

function activate(def: ChipDef, sessionId: string | undefined, downloadSessionLog: (id: string) => void): void {
  if (def.id === 'sessionLog') {
    if (sessionId !== undefined) downloadSessionLog(sessionId)
    return
  }
  if (def.selector !== null) document.querySelector<HTMLButtonElement>(def.selector)?.click()
}

/** Full props for the chip row. */
export interface MobileHomeChipsProps {
  t: Translate<MobileNavKey>
  active?: boolean
  sessionId: string | undefined
  downloadSessionLog: (id: string) => void
  onOpenPanel?: (start: () => void) => void
  onCustomize: () => void
}

/**
 * Plugin-entry chips row (S5): a horizontally-scrolling line of 34px pills
 * between the workspace title and the session list, plus a trailing "···"
 * that opens the customize sheet (MobileHomeChipsSheetBody below, rendered
 * by MobileHome inside its existing home-sheet chrome). Every chip renders
 * only when both true: the user has not hidden it (useChipsPrefs) AND its
 * target actually exists right now (useDetectedIds / sessionId) — an
 * uninstalled plugin's chip never appears, matching the plan's "按用户实装
 * 插件逐个接入口". Chips beyond {@link CHIP_DEFS} (S5.1: any OTHER plugin's
 * own sidebar-footer-action entry) are auto-discovered by
 * {@link useHarvestedChips} and appended after the hand-registered ones —
 * "装了新插件、chips 行零代码长出对应入口".
 */
export function MobileHomeChips({
  t,
  active = true,
  sessionId,
  downloadSessionLog,
  onOpenPanel,
  onCustomize,
}: MobileHomeChipsProps) {
  const detected = useDetectedIds(active)
  const harvested = useHarvestedChips(active)
  const prefs = useChipsPrefs()
  const visible = CHIP_DEFS.filter((def) => {
    if (!isChipEnabled(prefs, def.id)) return false
    return def.id === 'sessionLog' ? sessionId !== undefined : detected.has(def.id)
  })
  const visibleHarvested = harvested.filter((h) => isChipEnabled(prefs, h.id))
  const visiblePanels = visibleHarvested.filter((h) => h.kind === 'panel')
  const visibleFooter = visibleHarvested.filter((h) => h.kind === 'footer')
  const openPanel = onOpenPanel ?? ((start: () => void) => start())
  return (
    <div data-mobile-nav="chip-row">
      {visiblePanels.map((h) => (
        <button key={h.id} type="button" data-mobile-nav="chip" onClick={() => triggerHarvestedChip(h, openPanel)}>
          <HarvestIcon html={h.iconHtml} />
          <span>{h.name}</span>
        </button>
      ))}
      {visible.map((def) => (
        <button
          key={def.id}
          type="button"
          data-mobile-nav="chip"
          onClick={() => activate(def, sessionId, downloadSessionLog)}
        >
          <def.Icon size={16} />
          <span>{t(def.label)}</span>
        </button>
      ))}
      {visibleFooter.map((h) => (
        <button key={h.id} type="button" data-mobile-nav="chip" onClick={() => triggerHarvestedChip(h, openPanel)}>
          <HarvestIcon html={h.iconHtml} />
          <span>{h.name}</span>
        </button>
      ))}
      <button
        type="button"
        data-mobile-nav="chip-more"
        aria-label={t('chipCustomize')}
        title={t('chipCustomize')}
        onClick={onCustomize}
      >
        <IconEllipsisOutlineRegular size={16} />
      </button>
    </div>
  )
}

/**
 * Customize-sheet body (S5, existence filter added 2026-08-17 real-device
 * follow-up): one toggle row per chip whose target actually exists —
 * `useDetectedIds()`, the SAME live probe `MobileHomeChips` uses for the row
 * itself. Originally listed every `CHIP_DEFS` entry unconditionally, on the
 * theory that a not-yet-installed plugin's toggle should still be
 * pre-settable; real-device feedback was that this instead surfaces dead
 * switches for plugins the user never installed (taskboard/ssh). Detection
 * is a live MutationObserver subscription, so installing the plugin later
 * still makes its toggle appear with no reload needed — "将来装了自动出现"
 * survives the change, it just also stops showing before that. `sessionLog`
 * (selector: null) is exempt: its existence is a runtime session-scope
 * question, not a plugin-install question, so it always lists regardless of
 * whether a session happens to be open right now. Stale prefs entries for a
 * chip that no longer renders (e.g. an uninstalled plugin's old toggle
 * value) are simply never read — `isChipEnabled`/`toggleChip`
 * (chips-store.ts) key off `CHIP_DEFS` ids already, so leftover keys in the
 * persisted object are inert, not an error. Rendered by MobileHome inside
 * the SAME home-sheet-layer/mask/sheet chrome the workspace switcher uses
 * (S6's drag-to-close and mask-click-close already bind generically to
 * `[data-mobile-nav="home-sheet"]`, so this second use needs no new gesture
 * wiring — see styles/chips.css.ts).
 */
export function MobileHomeChipsSheetBody({ t }: { t: Translate<MobileNavKey> }) {
  const prefs = useChipsPrefs()
  const detected = useDetectedIds()
  const harvested = useHarvestedChips()
  const listed = CHIP_DEFS.filter((def) => def.selector === null || detected.has(def.id))
  return (
    <>
      <div data-mobile-nav="home-sheet-title">{t('chipCustomize')}</div>
      {listed.map((def) => {
        const enabled = isChipEnabled(prefs, def.id)
        return (
          <div key={def.id} data-mobile-nav="chip-toggle-row">
            <def.Icon size={16} />
            <span data-mobile-nav="chip-toggle-label">{t(def.label)}</span>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={t(def.label)}
              data-mobile-nav="chip-toggle"
              onClick={() => toggleChip(def.id)}
            />
          </div>
        )
      })}
      {harvested.map((h) => {
        const enabled = isChipEnabled(prefs, h.id)
        return (
          <div key={h.id} data-mobile-nav="chip-toggle-row">
            <HarvestIcon html={h.iconHtml} />
            <span data-mobile-nav="chip-toggle-label">{h.name}</span>
            <button
              type="button"
              role="switch"
              aria-checked={enabled}
              aria-label={h.name}
              data-mobile-nav="chip-toggle"
              onClick={() => toggleChip(h.id)}
            />
          </div>
        )
      })}
    </>
  )
}
