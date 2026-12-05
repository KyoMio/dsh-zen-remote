import type { ClientContext, SessionId } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { dotState } from '../session-dot.ts'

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
 */
export function installHeaderStatusDot(ctx: ClientContext): void {
  ctx.effect(() => {
    const apply = (): void => {
      const frame = document.querySelector('[data-mobile-nav="frame"]')
      if (frame === null) return
      const { byId } = ctx.sessions.list.getSnapshot()
      const current = mainSessionIdOf(byId)
      const row = current === undefined ? undefined : byId[current]
      // Pending interaction source: read `uiSession.sessionStatus` when
      // `@deepseek-ai/dsh-client-ui-session-status` (or ≤0.2.2 core) provides
      // it, and fall back to `uiSession.pendingInteractions` (provided directly
      // by `dsh-client-ui-session` since 0.2.3-alpha.4) when that plugin is
      // absent. Either way the answer reduces to one boolean for the session.
      const uiSession = ctx.get('uiSession') as {
        sessionStatus?: { getSnapshot(): ReadonlyMap<SessionId, { pendingInteraction?: unknown }>, subscribe(l: () => void): () => void } | undefined
        pendingInteractions?: { getSnapshot(): ReadonlyMap<SessionId, unknown>, subscribe(l: () => void): () => void } | undefined
      } | undefined
      const pending = current === undefined ? false
        : uiSession?.sessionStatus !== undefined
          ? uiSession.sessionStatus.getSnapshot().get(current)?.pendingInteraction != null
          : uiSession?.pendingInteractions?.getSnapshot().get(current) != null
      const state = row === undefined ? undefined : dotState(row, pending)
      if (state === undefined) frame.removeAttribute('data-mobile-nav-dot')
      else frame.setAttribute('data-mobile-nav-dot', state)
    }
    apply()
    const unsubscribes: Array<() => void> = [ctx.sessions.list.subscribe(apply)]
    const uiSessionForWatch = ctx.get('uiSession') as {
      sessionStatus?: { subscribe(l: () => void): () => void } | undefined
      pendingInteractions?: { subscribe(l: () => void): () => void } | undefined
    } | undefined
    const statusSource = uiSessionForWatch?.sessionStatus ?? uiSessionForWatch?.pendingInteractions
    if (statusSource !== undefined) unsubscribes.push(statusSource.subscribe(apply))
    return () => {
      for (const off of unsubscribes) off()
    }
  }, 'dsh-mobile-nav: header status dot')
}
