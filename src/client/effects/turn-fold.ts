import type { ClientContext } from '../compat/types.ts'
import { CHAT_FLOW_SLOT_SELECTOR, CHAT_RUNNING_SELECTOR } from '../compat/host-contracts.ts'
import { clientConfig } from '../client-config.ts'
import { NS } from '../locales.ts'
import { recordTouchesSelector, subscribeBodyMutations } from './dom-observer-hub.ts'

const PHONE_QUERY = '(max-width: 767px)'

const DESKTOP_KEY = 'dsh-mobile-nav.turn-fold-desktop'
const DESKTOP_PARAM = 'mobile-nav-turn-fold'
const DESKTOP_CACHE_KEY = 'dsh-mobile-nav.turn-fold-desktop-seen'
const DESKTOP_ATTR = 'data-mnav-desktop-fold'

function desktopOptIn(): boolean {
  const param = new URLSearchParams(location.search).get(DESKTOP_PARAM)
  if (param === '1') localStorage.setItem(DESKTOP_KEY, '1')
  else if (param === '0') localStorage.removeItem(DESKTOP_KEY)
  return localStorage.getItem(DESKTOP_KEY) === '1'
}

async function desktopConfigured(): Promise<boolean> {
  return (await clientConfig()).turnFoldDesktop
}

const FLOW = '[data-phase] [data-chat-flow]'
const SIDECHAT = '[data-sidechat], [data-sidebar-chat]'

/** DSH 0.1.7's official process-group root (ChatGroupSeat). A group nests
 * its OWN `data-chat-flow` layer whose rows BORN_FOLDED would hide by kind,
 * while {@link groupsOf} only walks the outer column — so a folded tool call
 * inside a group would vanish with no chip to recover it. While the page has
 * any official group the whole fold steps aside (rules too: the stylesheet
 * keys its born-folded block on {@link ACTIVE_ATTR}, which the suppress path
 * removes), and returns when the last group leaves the DOM. */
const OFFICIAL_GROUP = '[data-chat-group-key]'

export function foldSuppressionTransition(
  officialGroupPresent: boolean,
  suppressed: boolean,
): 'enter' | 'exit' | 'hold' {
  if (officialGroupPresent) return suppressed ? 'hold' : 'enter'
  return suppressed ? 'exit' : 'hold'
}

const CHIP = 'turn-fold'
const CHIP_SELECTOR = '[data-mobile-nav="turn-fold"]'

/** Whole-row node kinds that are turn *process*, not conversation content.
 * Keys are ChatNodeSeat's own `data-chat-flow-kind` dispatch values
 * (registerChatNodeRenderers, lib/client.js:9322): tool calls, injected
 * context rows, and slash-command rows. Everything else stays visible —
 * `user`/`steering` (the question), `assistant-step` (the prose, folded
 * per-block below), `turn-tail` (the footer with its actions), and the
 * error notices `turn-error` / `turn-max-tokens` / `model-retry`, which are
 * exactly what a reader must not have to hunt for. */
export const PROCESS_KINDS = ['context', 'tool-call', 'command'] as const
const PROCESS_KIND_SET: ReadonlySet<string> = new Set(PROCESS_KINDS)

const TURN_HEAD_KINDS = new Set(['user', 'steering'])

export const THINK = '[data-variant="think"]'

const FOLD = 'data-mnav-fold'
export const OPEN = 'data-mnav-fold-open'
const ACTIVE_ATTR = 'data-mnav-fold-on'

const STEP_SELECTOR = '[data-chat-flow-kind="assistant-step"]'

const SELF_VISIBLE = new Set([
  'AUDIO', 'CANVAS', 'EMBED', 'HR', 'IFRAME', 'IMG', 'INPUT', 'OBJECT',
  'PICTURE', 'SELECT', 'SVG', 'TEXTAREA', 'VIDEO',
])

export interface ContentNode {
  readonly nodeType: number
  readonly textContent: string | null
  readonly childNodes: ArrayLike<ContentNode>
  readonly tagName?: string
  matches?(selector: string): boolean
}

/**
 * True when `node` renders anything a reader could see outside the subtrees
 * that match `skip`: a non-blank text node, or a {@link SELF_VISIBLE} element.
 * Structural, no class names — same discipline as the rest of this effect.
 */
export function hasContentOutside(node: ContentNode, skip: string | null): boolean {
  if (node.nodeType === 3) return (node.textContent ?? '').trim() !== ''
  if (node.nodeType !== 1) return false
  if (skip !== null && node.matches?.(skip) === true) return false
  if (SELF_VISIBLE.has((node.tagName ?? '').toUpperCase())) return true
  const children = node.childNodes
  for (let i = 0; i < children.length; i++) {
    const child = children[i]
    if (child !== undefined && hasContentOutside(child, skip)) return true
  }
  return false
}

/**
 * True when the reasoning rows are the ONLY thing this row renders, so the
 * whole flow item has to go: the flow column is `display: flex` with
 * `gap: 16px`, and an emptied-out flex item still claims its gap — the
 * reader would see the folded steps as a column of blank bands.
 * Structural test, no class names: outside the reasoning rows the row holds
 * nothing visible — only wrappers. Each reasoning block sits in its own
 * ProcessReasoning wrapper, and since DSH 0.2.1-rc.5 a block whose display
 * text is empty once a leading `<signature>…</signature>` is stripped renders
 * its ReasoningRow as null and leaves that wrapper empty; an empty wrapper
 * beside a Think must not keep the row unfolded.
 */
export function foldsWholeRow(row: ContentNode, thinks: readonly unknown[]): boolean {
  if (thinks.length === 0) return false
  return !hasContentOutside(row, THINK)
}

/**
 * True for an assistant-step row that renders nothing at all — no Think, no
 * prose, no image, no notice. DSH 0.2.1-rc.5 produces one for a step whose
 * only reasoning is a `<signature>…</signature>` (ReasoningRow hides itself,
 * the wrappers stay). It is not process to count in the chip, and it is not
 * content either: left alone it is a blank band in the flow (the gap again),
 * so it is hidden on its own marker ({@link BLANK}) that the chip's open
 * override never releases. On 0.2.1-rc.2, which renders such a block as an
 * ordinary Think, the row is not blank and folds exactly as before.
 */
export function isBlankStep(row: ContentNode): boolean {
  return !hasContentOutside(row, null)
}

export const BLANK = 'data-mnav-blank'

function markBlank(row: Element, thinks: readonly Element[]): void {
  if (thinks.length === 0 && isBlankStep(row)) row.setAttribute(BLANK, '')
  else row.removeAttribute(BLANK)
}

function processItems(row: Element): { readonly items: readonly Element[], readonly steps: number } {
  const kind = row.getAttribute('data-chat-flow-kind')
  if (kind === null) return { items: [], steps: 0 }
  if (PROCESS_KIND_SET.has(kind)) return { items: [row], steps: 1 }
  if (kind !== 'assistant-step') return { items: [], steps: 0 }
  const thinks = [...row.querySelectorAll(THINK)]
  markBlank(row, thinks)
  if (thinks.length === 0) return { items: [], steps: 0 }
  return { items: foldsWholeRow(row, thinks) ? [row] : thinks, steps: thinks.length }
}

function chipBefore(anchor: Element): HTMLElement | null {
  const previous = anchor.previousElementSibling
  if (previous instanceof HTMLElement && previous.dataset['mobileNav'] === CHIP) return previous
  const parent = anchor.parentElement
  if (parent === null) return null
  const chip = document.createElement('button')
  chip.type = 'button'
  chip.dataset['mobileNav'] = CHIP
  parent.insertBefore(chip, anchor)
  return chip
}

interface Group {
  readonly key: string
  readonly items: Element[]
  steps: number
}

export function flowRowsContainer(flow: Element): Element {
  for (const child of flow.children) {
    if (child.getAttribute('data-slot') === 'conversation.chat.flow') return child
  }
  return flow
}

export function isFlowRowParent(parent: Element | null): boolean {
  if (parent === null) return false
  if (parent.matches(FLOW)) return true
  return parent.matches(CHAT_FLOW_SLOT_SELECTOR)
    && parent.parentElement !== null
    && parent.parentElement.matches(FLOW)
}

function groupsOf(flow: Element): readonly Group[] {
  const groups: Group[] = []
  let current: Group | undefined
  for (const row of flowRowsContainer(flow).children) {
    const kind = row.getAttribute('data-chat-flow-kind')
    if (kind === null) continue
    if (current === undefined || TURN_HEAD_KINDS.has(kind)) {
      current = { key: row.getAttribute('data-chat-flow-key') ?? `pos${groups.length}`, items: [], steps: 0 }
      groups.push(current)
    }
    const { items, steps } = processItems(row)
    current.items.push(...items)
    current.steps += steps
  }
  return groups
}

export function installTurnFold(ctx: ClientContext): void {
  ctx.effect(() => {
    const narrow = window.matchMedia(PHONE_QUERY)
    const t = ctx.locale.bind(NS)
    const expanded = new Set<string>()
    let unsubscribe: (() => void) | null = null
    let frame = 0
    let suppressed = false

    const label = (chip: HTMLElement, count: number, running: boolean): void => {
      const next = running ? t('turnFoldRunning', { count }) : t('turnFold', { count })
      if (chip.textContent !== next) chip.textContent = next
    }

    const scan = (): void => {
      const flow = document.querySelector(FLOW)
      if (flow === null || flow.closest(SIDECHAT) !== null) return
      const transition = foldSuppressionTransition(
        document.querySelector(OFFICIAL_GROUP) !== null,
        suppressed,
      )
      if (transition === 'enter') {
        suppressed = true
        document.documentElement.removeAttribute(ACTIVE_ATTR)
        clear()
        return
      }
      if (transition === 'exit') {
        suppressed = false
        document.documentElement.setAttribute(ACTIVE_ATTR, '')
      }
      const running = flow.querySelector(CHAT_RUNNING_SELECTOR) !== null
      const groups = groupsOf(flow)
      const live = new Set<string>()
      const liveItems = new Set<Element>()

      groups.forEach((group, index) => {
        if (group.items.length === 0) return
        const open = expanded.has(group.key)
        for (const item of group.items) {
          liveItems.add(item)
          item.setAttribute(FOLD, '')
          if (open) item.setAttribute(OPEN, '')
          else item.removeAttribute(OPEN)
        }
        const first = group.items[0]
        if (first === undefined) return
        const anchor = first.closest('[data-chat-flow-key]') ?? first
        const chip = chipBefore(anchor)
        if (chip === null) return
        chip.dataset['foldGroup'] = group.key
        chip.setAttribute('aria-expanded', open ? 'true' : 'false')
        if (open) chip.dataset['open'] = ''
        else delete chip.dataset['open']
        const groupRunning = running && index === groups.length - 1
        if (groupRunning) chip.dataset['running'] = ''
        else delete chip.dataset['running']
        label(chip, group.steps, groupRunning)
        live.add(group.key)
      })

      for (const chip of flow.querySelectorAll<HTMLElement>(CHIP_SELECTOR)) {
        const key = chip.dataset['foldGroup']
        if (key === undefined || !live.has(key)) chip.remove()
      }

      for (const stale of flow.querySelectorAll(`[${FOLD}], [${OPEN}]`)) {
        if (liveItems.has(stale)) continue
        stale.removeAttribute(FOLD)
        stale.removeAttribute(OPEN)
      }
      const rowRoot = flowRowsContainer(flow)
      for (const stale of flow.querySelectorAll(`[${BLANK}]`)) {
        if ((stale.parentElement !== flow && stale.parentElement !== rowRoot) || !stale.matches(STEP_SELECTOR)) {
          stale.removeAttribute(BLANK)
        }
      }
    }

    const markWholeRows = (records: readonly MutationRecord[]): void => {
      if (suppressed) return
      const rows = new Set<Element>()
      for (const record of records) {
        const target = record.target
        if (target instanceof Element) {
          const row = target.closest(STEP_SELECTOR)
          if (row !== null) rows.add(row)
        }
        for (const node of record.addedNodes) {
          if (!(node instanceof Element)) continue
          if (node.matches(STEP_SELECTOR)) rows.add(node)
          for (const nested of node.querySelectorAll(STEP_SELECTOR)) rows.add(nested)
        }
      }
      for (const row of rows) {
        const parent = row.parentElement
        if (!isFlowRowParent(parent)) continue
        if (row.closest(OFFICIAL_GROUP) !== null) continue
        if (row.closest(SIDECHAT) !== null) continue
        const thinks = [...row.querySelectorAll(THINK)]
        if (thinks.length > 0 && foldsWholeRow(row, thinks)) row.setAttribute(FOLD, '')
        else row.removeAttribute(FOLD)
        markBlank(row, thinks)
      }
    }

    const schedule = (): void => {
      if (unsubscribe === null) return
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        scan()
      })
    }

    const onClick = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      const chip = target.closest<HTMLElement>(CHIP_SELECTOR)
      const key = chip?.dataset['foldGroup']
      if (key === undefined) return
      if (expanded.has(key)) expanded.delete(key)
      else expanded.add(key)
      scan()
    }

    const clear = (): void => {
      for (const chip of document.querySelectorAll(CHIP_SELECTOR)) chip.remove()
      for (const item of document.querySelectorAll(`[${FOLD}], [${OPEN}]`)) {
        item.removeAttribute(FOLD)
        item.removeAttribute(OPEN)
      }
      for (const item of document.querySelectorAll(`[${BLANK}]`)) item.removeAttribute(BLANK)
    }

    const attach = (): void => {
      if (unsubscribe !== null) return
      document.documentElement.setAttribute(ACTIVE_ATTR, '')
      unsubscribe = subscribeBodyMutations({
        match: (record) =>
          recordTouchesSelector(record, FLOW)
          || recordTouchesSelector(record, OFFICIAL_GROUP)
          || recordTouchesSelector(record, STEP_SELECTOR),
        onImmediate: (records) => {
          markWholeRows(records)
        },
        onMutations: () => {
          schedule()
        },
      })
      document.addEventListener('click', onClick)
      scan()
    }
    const detach = (): void => {
      document.documentElement.removeAttribute(ACTIVE_ATTR)
      unsubscribe?.()
      unsubscribe = null
      document.removeEventListener('click', onClick)
      if (frame !== 0) cancelAnimationFrame(frame)
      frame = 0
      expanded.clear()
      suppressed = false
      clear()
    }

    const onChange = (event: MediaQueryListEvent): void => (event.matches ? attach() : detach())
    let disposed = false
    let desktop = false
    const enableDesktop = (): void => {
      if (desktop || disposed) return
      desktop = true
      document.documentElement.setAttribute(DESKTOP_ATTR, '')
      narrow.removeEventListener('change', onChange)
      attach()
    }

    if (narrow.matches) attach()
    narrow.addEventListener('change', onChange)
    if (desktopOptIn() || localStorage.getItem(DESKTOP_CACHE_KEY) === '1') enableDesktop()
    void desktopConfigured().then((on) => {
      if (on) { localStorage.setItem(DESKTOP_CACHE_KEY, '1'); enableDesktop() }
      else localStorage.removeItem(DESKTOP_CACHE_KEY)
    })
    const stopLocale = ctx.locale.subscribe(schedule)
    return () => {
      disposed = true
      document.documentElement.removeAttribute(DESKTOP_ATTR)
      narrow.removeEventListener('change', onChange)
      stopLocale()
      detach()
    }
  }, 'dsh-mobile-nav: turn process fold')
}
