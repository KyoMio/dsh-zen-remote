/**
 * Back-gesture plumbing: a stack of dismissible layers mirrored into
 * `history`, so Android's system back gesture closes what is on top instead
 * of leaving the PWA.
 *
 * Why this exists at all: the phone shell's page stack is pure store state
 * (`nav-store.ts`), and nothing ever pushed a history entry. Android's edge
 * swipe IS the browser's back, so with an empty history it exited the app and
 * the next launch was a cold reload. The edge is also where the system
 * gesture lives, which is why the plugin's own edge-swipe never fired on
 * Android — those pixels never reach the page. `systemGestureExclusionRects`
 * is a native-app API with no web equivalent, so the gesture cannot be
 * blocked; it can only be *given something to do*. (An early version called
 * `history.back()` from the custom gesture and was removed as "a no-op
 * against an SPA" — the no-op was the missing history entry, not `back()`.)
 *
 * Contract, and the one rule that keeps this honest: **layers close in one
 * direction only.** A surface never flips its own state to closed; it calls
 * {@link popLayer}, which rewinds history, which fires `popstate`, which runs
 * the layer's `close`. State driven from both ends drifts out of sync with
 * the history stack, and the drift shows up as a back gesture that does
 * nothing.
 *
 * Verified against the harness: DSH's own client never touches the History
 * API (`pushState`/`popstate`/`replaceState` all absent from dsh-client-
 * runtime, -ui-conversation and -ui-layout, 2026-08-20), so this is
 * uncontested ground.
 */

export const SESSION_LAYER = 'session'

export interface HistoryLayer {
  id: string
  close: () => void
  /**
   * Optional guard consulted by custom gesture dismissal (`popTopLayer()` /
   * `isTopLayerBusy()`, e.g. iOS left-edge swipe-back). Browser/system back
   * (`popstate`) cannot be intercepted on the web, so `onPopState` always
   * unwinds to the browser's history depth and calls `close()`.
   */
  isBusy?: () => boolean
  /** Marks transient modal overlays that `enterBaseLayer` must unwind before pushing. */
  ephemeral?: boolean
}

export type PopTopLayerResult = 'popped' | 'blocked' | 'empty'

interface NavState { dshNav: number }

let stack: HistoryLayer[] = []
let wired = false
let pendingTargetDepth: number | null = null
let pendingBaseLayer: HistoryLayer | null = null

function depthOf(state: unknown): number {
  if (typeof state !== 'object' || state === null) return 0
  const depth = (state as Partial<NavState>).dshNav
  return typeof depth === 'number' ? depth : 0
}

function effectiveDepth(): number {
  return pendingTargetDepth === null ? stack.length : Math.min(stack.length, pendingTargetDepth)
}

/**
 * Unwind to the depth the browser landed on, closing every layer above it.
 * A single gesture can cross more than one entry (a long swipe, or a
 * restored session), so this is a loop rather than one pop.
 */
function onPopState(event: PopStateEvent): void {
  const target = depthOf(event.state)
  const closing = stack.length > target ? stack.splice(target) : []
  if (pendingTargetDepth !== null && (target <= pendingTargetDepth || stack.length <= pendingTargetDepth)) {
    pendingTargetDepth = null
  }
  while (closing.length > 0) {
    const layer = closing.pop()
    try {
      layer?.close()
    } catch {
    }
  }
  if (pendingBaseLayer !== null && pendingTargetDepth === null) {
    const ephLayer = stack.find((entry) => entry.ephemeral === true)
    if (ephLayer !== undefined) {
      unwindFromLayer(ephLayer.id)
    }
    if (
      pendingBaseLayer !== null
      && pendingTargetDepth === null
      && !stack.some((entry) => entry.ephemeral === true)
    ) {
      const next = pendingBaseLayer
      pendingBaseLayer = null
      pushLayer(next)
    }
  }
}

function wire(): void {
  if (wired) return
  wired = true
  if (typeof history !== 'undefined' && typeof history.replaceState === 'function' && depthOf(history.state) > 0) {
    try {
      history.replaceState({ dshNav: 0 } satisfies NavState, '', location.href)
    } catch {
    }
  }
  window.addEventListener('popstate', onPopState)
}

export function pushLayer(layer: HistoryLayer): void {
  wire()
  const existing = stack.findIndex((entry) => entry.id === layer.id)
  if (existing >= 0) {
    stack[existing] = layer
    if (pendingTargetDepth === null) pendingBaseLayer = null
    return
  }
  if (pendingTargetDepth === null) pendingBaseLayer = null
  stack.push(layer)
  pendingTargetDepth = null
  history.pushState({ dshNav: stack.length } satisfies NavState, '', location.href)
}

export function enterBaseLayer(layer: HistoryLayer): void {
  wire()
  const existing = stack.findIndex((entry) => entry.id === layer.id)
  if (existing >= 0 && existing < effectiveDepth()) {
    stack[existing] = layer
    pendingBaseLayer = null
    return
  }
  const ephIdx = stack.findIndex((entry) => entry.ephemeral === true)
  if (ephIdx < 0 && pendingTargetDepth === null) {
    pendingBaseLayer = null
    pushLayer(layer)
    return
  }
  pendingBaseLayer = layer
  const ephLayer = ephIdx >= 0 ? stack[ephIdx] : undefined
  if (pendingTargetDepth === null && ephLayer !== undefined) {
    unwindFromLayer(ephLayer.id)
  }
  if (
    pendingBaseLayer === layer
    && pendingTargetDepth === null
    && !stack.some((entry) => entry.ephemeral === true)
  ) {
    pendingBaseLayer = null
    pushLayer(layer)
  }
}

export function popLayer(id: string): void {
  if (pendingBaseLayer?.id === id) pendingBaseLayer = null
  const index = stack.findIndex((entry) => entry.id === id)
  if (index < 0) return
  const currentEffective = effectiveDepth()
  if (index >= currentEffective) return
  const delta = currentEffective - index
  pendingTargetDepth = index
  if (delta === 1) {
    history.back()
    return
  }
  if (typeof history.go === 'function') {
    history.go(-delta)
    return
  }
  pendingTargetDepth = null
  const [layer] = stack.splice(index, 1)
  try {
    layer?.close()
  } catch {
  }
}

/**
 * Atomically rewind the stack to just below `id` (closing `id` and every
 * layer above it). A single `history.go(-delta)` lets the browser deliver
 * one popstate landing below all of them, so no child layer can be stranded
 * between a synchronous splice and a delayed popstate. Environments without
 * `history.go` fall back to closing the layers top-down synchronously.
 */
export function unwindFromLayer(id: string): void {
  if (pendingBaseLayer?.id === id) pendingBaseLayer = null
  const index = stack.findIndex((entry) => entry.id === id)
  if (index < 0) return
  const currentEffective = effectiveDepth()
  if (index >= currentEffective) return
  const delta = currentEffective - index
  pendingTargetDepth = index
  if (delta === 1) {
    history.back()
    return
  }
  if (typeof history.go === 'function') {
    history.go(-delta)
    return
  }
  pendingTargetDepth = null
  while (stack.length > index) {
    const layer = stack.pop()
    try {
      layer?.close()
    } catch {
    }
  }
}

export function hasLayer(id: string): boolean {
  return stack.some((entry) => entry.id === id)
}

export function topLayerId(): string | null {
  const effective = effectiveDepth()
  if (effective <= 0) return null
  return stack[effective - 1]?.id ?? null
}

export function isTopLayerBusy(): boolean {
  const effective = effectiveDepth()
  if (effective <= 0) return false
  const top = stack[effective - 1]
  if (top === undefined) return false
  try {
    return top.isBusy?.() === true
  } catch {
    return false
  }
}

export function popTopLayer(options?: { excludeIds?: readonly string[] }): PopTopLayerResult {
  const effective = effectiveDepth()
  if (effective <= 0) return 'empty'
  const top = stack[effective - 1]
  if (top === undefined) return 'empty'
  if (options?.excludeIds?.includes(top.id)) return 'empty'
  if (isTopLayerBusy()) return 'blocked'
  popLayer(top.id)
  return 'popped'
}

export function layerDepth(): number {
  return stack.length
}

export function resetLayers(): void {
  if (wired && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('popstate', onPopState)
  }
  stack = []
  wired = false
  pendingTargetDepth = null
  pendingBaseLayer = null
}
