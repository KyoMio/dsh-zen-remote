import type { ClientContext, SessionId } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { dotState } from '../session-dot.ts'

export interface PendingStatusStore {
  getSnapshot(): ReadonlyMap<SessionId, { pendingInteraction?: unknown }>
  subscribe(listener: () => void): () => void
}

export interface PendingInteractionStore {
  getSnapshot(): ReadonlyMap<SessionId, unknown>
  subscribe(listener: () => void): () => void
}

export type PendingStatusSource =
  | { readonly kind: 'status'; readonly source: PendingStatusStore }
  | { readonly kind: 'pending'; readonly source: PendingInteractionStore }

/**
 * Resolve the pending-interaction observable across DSH >=0.4.0-alpha.1 (`uiSession:sessionStatus`),
 * DSH 0.2.3-alpha.4–0.3.x (`uiSession.sessionStatus` registered as a dotted Cordis sub-service, or
 * `uiSession.pendingInteractions` on `uiSession`), and <=0.2.2 (own property on `uiSession`)
 * without triggering an uninjected sub-service throw.
 * @param ctx - Browser Cordis client context.
 * @returns The resolved status or pending-interaction store, or undefined when unavailable.
 */
export function resolvePendingStatusSource(ctx: ClientContext): PendingStatusSource | undefined {
  const directStatus = (
    ctx.get('uiSession:sessionStatus' as unknown as 'uiSession.sessionStatus')
    ?? ctx.get('uiSession.sessionStatus')
  ) as PendingStatusStore | undefined
  if (directStatus !== undefined) {
    return { kind: 'status', source: directStatus }
  }
  const uiSession = ctx.get('uiSession') as {
    sessionStatus?: PendingStatusStore | undefined
    pendingInteractions?: PendingInteractionStore | undefined
  } | undefined
  if (uiSession === undefined) return undefined
  if (uiSession.pendingInteractions !== undefined) {
    return { kind: 'pending', source: uiSession.pendingInteractions }
  }
  if (!Object.prototype.hasOwnProperty.call(uiSession, 'sessionStatus')) return undefined
  try {
    return uiSession.sessionStatus === undefined ? undefined : { kind: 'status', source: uiSession.sessionStatus }
  } catch {
    return undefined
  }
}

/**
 * Session header running-status dot (S2). No official element exists to
 * reposition (ConversationSessionHeader renders only the crumb title, the
 * actions/utilities slots, and the tablist — dsh-client-ui-conversation
 * lib/client.js:6949-7009), so this reads `ctx.sessions.list` directly
 * (the same feed `useSessions` wraps) and stamps a data attribute the
 * mobile stylesheet turns into a `::after` dot on the title crumb —
 * "read data, self-draw" is the plan's documented fallback for this piece.
 * Kept outside React: the dot must track the CURRENT session regardless of
 * which component the header happens to mount, and a plain attribute +
 * CSS avoids reaching into the official crumb's own DOM subtree.
 * @param ctx - Browser Cordis client context.
 */
export function installHeaderStatusDot(ctx: ClientContext): void {
  ctx.effect(() => {
    const subscribed = new WeakSet<object>()
    const unsubscribes: Array<() => void> = []

    const ensureSubscribed = (source: PendingStatusStore | PendingInteractionStore): void => {
      if (subscribed.has(source)) return
      subscribed.add(source)
      unsubscribes.push(source.subscribe(apply))
    }

    const apply = (): void => {
      const resolved = resolvePendingStatusSource(ctx)
      if (resolved !== undefined) ensureSubscribed(resolved.source)

      const frame = document.querySelector('[data-mobile-nav="frame"]')
      if (frame === null) return
      const { byId } = ctx.sessions.list.getSnapshot()
      const current = mainSessionIdOf(byId)
      const row = current === undefined ? undefined : byId[current]
      const pending = current === undefined || resolved === undefined
        ? false
        : resolved.kind === 'status'
          ? resolved.source.getSnapshot().get(current)?.pendingInteraction != null
          : resolved.source.getSnapshot().get(current) != null
      const state = row === undefined ? undefined : dotState(row, pending)
      if (state === undefined) frame.removeAttribute('data-mobile-nav-dot')
      else frame.setAttribute('data-mobile-nav-dot', state)
    }

    apply()
    unsubscribes.push(ctx.sessions.list.subscribe(apply))
    return () => {
      for (const off of unsubscribes) off()
    }
  }, 'dsh-mobile-nav: header status dot')
}
