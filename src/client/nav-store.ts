import { defineStore } from './compat/store.ts'
import type { WorkspaceId } from './compat/types.ts'

/** The two levels of the phone page stack. */
export type MobileView = 'home' | 'session'

/**
 * Session-list workspace filter: a pinned workspace, the explicit "all"
 * choice, or `null` — the untouched default that follows the current
 * session's workspace (resolved in the component, so a workspace that only
 * appears after the first baseline still lands).
 */
export type WorkspaceFilter = WorkspaceId | 'all' | null

/**
 * `window` event a `conversation.session.header.*` slot (session scope)
 * fires to move the ROOT-scope nav store back to `home` — see
 * {@link GO_HOME_EVENT} below for why a store handle cannot cross this
 * particular scope boundary directly.
 */
export const GO_HOME_EVENT = 'dsh-mobile-nav:go-home'

/**
 * `window` event the header's ⓘ button (`conversation.session.header.utilities`,
 * session scope) fires to open the session-info sheet (S4, MobileSessionInfo.tsx)
 * — a second, sibling entry on the SAME slot. Not a store handle for the same
 * reason {@link GO_HOME_EVENT} isn't: two independent registrations sharing
 * one scope could hold a common handle instead, but keeping the info sheet's
 * open/closed state fully local (a plain `useState`) is simpler than adding a
 * second store, and the event is one line either way.
 */
export const SESSION_INFO_EVENT = 'dsh-mobile-nav:session-info'

export function createNavStore() {
  return defineStore({
    init: () => ({ view: 'home' as MobileView, workspace: null as WorkspaceFilter }),
    actions: {
      show: (draft, view: MobileView) => {
        draft.view = view
      },
      filter: (draft, workspace: WorkspaceFilter) => {
        draft.workspace = workspace
      },
    },
  })
}
