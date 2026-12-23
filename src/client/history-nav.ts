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

export interface HistoryLayer {
  id: string
  close: () => void
  isBusy?: () => boolean
}

interface NavState { dshNav: number }

let stack: HistoryLayer[] = []
let pendingPushes: HistoryLayer[] = []
let wired = false
let pendingTargetDepth: number | null = null

function closeLayer(layer: HistoryLayer | undefined): void {
  try {
    layer?.close()
  } catch {
  }
}

function unwindPendingPushes(toIndex: number): void {
  while (pendingPushes.length > toIndex) {
    closeLayer(pendingPushes.pop())
  }
}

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
  while (stack.length > target) {
    closeLayer(stack.pop())
  }
  if (pendingTargetDepth !== null && (target <= pendingTargetDepth || stack.length <= pendingTargetDepth)) {
    const reachedTarget = pendingTargetDepth
    pendingTargetDepth = null
    if (pendingPushes.length > 0) {
      const toFlush = pendingPushes
      pendingPushes = []
      if (target < reachedTarget) {
        // Real browser/system back crossed past the programmatic target:
        // unwind queued layers top-down instead of re-pushing them.
        while (toFlush.length > 0) {
          closeLayer(toFlush.pop())
        }
      } else {
        for (const layer of toFlush) {
          pushLayer(layer)
        }
      }
    }
  }
}

function wire(): void {
  if (wired) return
  wired = true
  window.addEventListener('popstate', onPopState)
}

export function pushLayer(layer: HistoryLayer): void {
  wire()
  const effective = effectiveDepth()
  const existing = stack.findIndex((entry) => entry.id === layer.id)
  if (existing >= 0 && existing < effective) {
    stack[existing] = layer
    return
  }
  if (pendingTargetDepth !== null) {
    const pendingIndex = pendingPushes.findIndex((entry) => entry.id === layer.id)
    if (pendingIndex >= 0) {
      pendingPushes[pendingIndex] = layer
      return
    }
    pendingPushes.push(layer)
    return
  }
  stack.push(layer)
  history.pushState({ dshNav: stack.length } satisfies NavState, '', location.href)
}

export function popLayer(id: string): void {
  const pendingIndex = pendingPushes.findIndex((entry) => entry.id === id)
  if (pendingIndex >= 0) {
    unwindPendingPushes(pendingIndex)
    return
  }
  const index = stack.findIndex((entry) => entry.id === id)
  if (index < 0) return
  const currentEffective = effectiveDepth()
  if (index >= currentEffective) return
  unwindPendingPushes(0)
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
  closeLayer(layer)
}

/**
 * Atomically rewind the stack to just below `id` (closing `id` and every
 * layer above it). A single `history.go(-delta)` lets the browser deliver
 * one popstate landing below all of them, so no child layer can be stranded
 * between a synchronous splice and a delayed popstate. Environments without
 * `history.go` fall back to closing the layers top-down synchronously.
 */
export function unwindFromLayer(id: string): void {
  const pendingIndex = pendingPushes.findIndex((entry) => entry.id === id)
  if (pendingIndex >= 0) {
    unwindPendingPushes(pendingIndex)
    return
  }
  const index = stack.findIndex((entry) => entry.id === id)
  if (index < 0) return
  const currentEffective = effectiveDepth()
  if (index >= currentEffective) return
  unwindPendingPushes(0)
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
    closeLayer(stack.pop())
  }
}

export function hasLayer(id: string): boolean {
  return stack.some((entry) => entry.id === id) || pendingPushes.some((entry) => entry.id === id)
}

export function layerIndex(id: string): number {
  const effective = effectiveDepth()
  const index = stack.findIndex((entry) => entry.id === id)
  if (index >= 0 && index < effective) return index
  const pendingIndex = pendingPushes.findIndex((entry) => entry.id === id)
  if (pendingIndex >= 0) return effective + pendingIndex
  return -1
}

export function layerDepth(): number {
  if (pendingPushes.length > 0) return effectiveDepth() + pendingPushes.length
  return stack.length
}

export function resetLayers(): void {
  if (wired && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
    window.removeEventListener('popstate', onPopState)
  }
  stack = []
  pendingPushes = []
  wired = false
  pendingTargetDepth = null
}
