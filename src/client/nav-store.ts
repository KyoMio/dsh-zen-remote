import { defineStore } from './compat/store.ts'
import type { WorkspaceId } from './compat/types.ts'
import { isPwaAuthLost } from './pwa-auth-lost.ts'

/** The two levels of the phone page stack. */
export type MobileView = 'home' | 'session'

/**
 * Session-list workspace filter: a pinned workspace, the explicit "all"
 * choice, or `null` — the untouched default, which resolves to "all" so
 * opening the phone app immediately shows every workspace's sessions.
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
 * `window` event dispatched after a freshly created remote session opens via
 * `uiWorkspace.openSession` so the phone shell transitions from `home` to
 * `session` and pushes `SESSION_LAYER`.
 */
export const OPEN_SESSION_VIEW_EVENT = 'dsh-mobile-nav:open-session-view'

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

export const WORKSPACE_STORAGE_KEY = 'dsh-mobile-nav.workspace'
export const WORKSPACE_TITLE_STORAGE_KEY = 'dsh-mobile-nav.workspace-title'

export function readSavedWorkspace(): WorkspaceFilter {
  if (typeof localStorage === 'undefined') return null
  try {
    const raw = localStorage.getItem(WORKSPACE_STORAGE_KEY)
    if (raw === null || raw === '') return null
    return raw as WorkspaceFilter
  } catch {
    return null
  }
}

export function writeSavedWorkspace(workspace: WorkspaceFilter): void {
  if (typeof localStorage === 'undefined') return
  if (isPwaAuthLost()) return
  try {
    if (workspace === null) {
      localStorage.removeItem(WORKSPACE_STORAGE_KEY)
      localStorage.removeItem(WORKSPACE_TITLE_STORAGE_KEY)
    } else {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, workspace)
      if (workspace === 'all') localStorage.removeItem(WORKSPACE_TITLE_STORAGE_KEY)
    }
  } catch {
    // Storage may be disabled in private browsing or restricted embeds.
  }
}

export function readSavedWorkspaceTitle(): string | undefined {
  if (typeof localStorage === 'undefined') return undefined
  try {
    const raw = localStorage.getItem(WORKSPACE_TITLE_STORAGE_KEY)
    return raw !== null && raw !== '' ? raw : undefined
  } catch {
    return undefined
  }
}

export function writeSavedWorkspaceTitle(title: string | undefined): void {
  if (typeof localStorage === 'undefined') return
  if (isPwaAuthLost()) return
  try {
    if (title === undefined || title === '') localStorage.removeItem(WORKSPACE_TITLE_STORAGE_KEY)
    else localStorage.setItem(WORKSPACE_TITLE_STORAGE_KEY, title)
  } catch {
    // Storage may be disabled in private browsing or restricted embeds.
  }
}

export function createNavStore() {
  return defineStore({
    init: () => ({ view: 'home' as MobileView, workspace: readSavedWorkspace() }),
    actions: {
      show: (draft, view: MobileView) => {
        draft.view = view
      },
      filter: (draft, workspace: WorkspaceFilter) => {
        draft.workspace = workspace
        writeSavedWorkspace(workspace)
      },
    },
  })
}
