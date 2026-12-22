import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from './compat/types.ts'
import type { WorkspaceFilter } from './nav-store.ts'
import { isPwaAuthLost } from './pwa-auth-lost.ts'

export const SESSION_LIST_CACHE_KEY = 'dsh-mobile-nav.session-list'
export const MAX_CACHED_SESSION_ROWS = 80

export type CatalogPhase = 'pending' | 'ready' | undefined

export function isLiveCatalogReady(input: {
  sessionsPhase: CatalogPhase
  workspacesPhase: CatalogPhase
  sessionCount: number
  workspaceCount: number
}): boolean {
  const sessionsReady = input.sessionsPhase !== undefined
    ? input.sessionsPhase === 'ready'
    : input.sessionCount > 0
  const workspacesReady = input.workspacesPhase !== undefined
    ? input.workspacesPhase === 'ready'
    : input.workspaceCount > 0
  return sessionsReady && workspacesReady
}

export interface CachedSessionRow {
  id: SessionId
  displayTitle: string
  updatedAt: number
  workspaceIds: string[]
  statusText?: string
  dot?: StateDotState
}

function isValidDotState(value: unknown): value is StateDotState {
  return value === 'ongoing' || value === 'warning' || value === 'done'
}

export function readCachedSessionRows(): CachedSessionRow[] {
  if (typeof localStorage === 'undefined') return []
  try {
    const raw = localStorage.getItem(SESSION_LIST_CACHE_KEY)
    if (raw === null || raw === '') return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const out: CachedSessionRow[] = []
    for (const item of parsed) {
      if (out.length >= MAX_CACHED_SESSION_ROWS) break
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      if (
        typeof rec.id !== 'string' || rec.id === '' ||
        typeof rec.displayTitle !== 'string' ||
        typeof rec.updatedAt !== 'number' || !Number.isFinite(rec.updatedAt) ||
        !Array.isArray(rec.workspaceIds)
      ) continue
      const workspaceIds = rec.workspaceIds.filter((w): w is string => typeof w === 'string' && w !== '')
      const row: CachedSessionRow = {
        id: rec.id as SessionId,
        displayTitle: rec.displayTitle,
        updatedAt: rec.updatedAt,
        workspaceIds,
      }
      if (typeof rec.statusText === 'string' && rec.statusText !== '') row.statusText = rec.statusText
      if (isValidDotState(rec.dot)) row.dot = rec.dot
      out.push(row)
    }
    return out
  } catch {
    return []
  }
}

export function writeCachedSessionRows(rows: readonly CachedSessionRow[]): void {
  if (typeof localStorage === 'undefined') return
  if (isPwaAuthLost()) return
  try {
    const payload = rows.slice(0, MAX_CACHED_SESSION_ROWS).map((row) => ({
      id: row.id,
      displayTitle: row.displayTitle,
      updatedAt: row.updatedAt,
      workspaceIds: row.workspaceIds,
      ...(row.statusText !== undefined ? { statusText: row.statusText } : {}),
      ...(row.dot !== undefined ? { dot: row.dot } : {}),
    }))
    localStorage.setItem(SESSION_LIST_CACHE_KEY, JSON.stringify(payload))
  } catch {
    // Storage may be disabled in private browsing or restricted embeds.
  }
}

export function filterCachedSessionRows(
  rows: readonly CachedSessionRow[],
  workspace: WorkspaceFilter,
): CachedSessionRow[] {
  if (workspace === null || workspace === 'all') return [...rows]
  return rows.filter((row) => row.workspaceIds.includes(workspace))
}
