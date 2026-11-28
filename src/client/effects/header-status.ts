import type { ClientContext } from '../compat/types.ts'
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
      const status = current === undefined ? undefined
        : ctx.get('uiSession')?.sessionStatus.getSnapshot().get(current)
      const pending = status?.pendingInteraction !== undefined && status.pendingInteraction !== null
      const state = row === undefined ? undefined : dotState(row, pending)
      if (state === undefined) frame.removeAttribute('data-mobile-nav-dot')
      else frame.setAttribute('data-mobile-nav-dot', state)
    }
    apply()
    const unsubscribes: Array<() => void> = [ctx.sessions.list.subscribe(apply)]
    const statusSource = ctx.get('uiSession')?.sessionStatus
    if (statusSource !== undefined) unsubscribes.push(statusSource.subscribe(apply))
    return () => {
      for (const off of unsubscribes) off()
    }
  }, 'dsh-mobile-nav: header status dot')
}
