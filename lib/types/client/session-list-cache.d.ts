import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives';
import type { SessionId } from './compat/types.ts';
import type { WorkspaceFilter } from './nav-store.ts';
export declare const SESSION_LIST_CACHE_KEY = "dsh-mobile-nav.session-list";
export declare const MAX_CACHED_SESSION_ROWS = 80;
export type CatalogPhase = 'pending' | 'ready' | undefined;
export declare function isLiveCatalogReady(input: {
    sessionsPhase: CatalogPhase;
    workspacesPhase: CatalogPhase;
    sessionCount: number;
    workspaceCount: number;
}): boolean;
export interface CachedSessionRow {
    id: SessionId;
    displayTitle: string;
    updatedAt: number;
    workspaceIds: string[];
    statusText?: string;
    dot?: StateDotState;
}
export declare function readCachedSessionRows(): CachedSessionRow[];
export declare function writeCachedSessionRows(rows: readonly CachedSessionRow[]): void;
export declare function filterCachedSessionRows(rows: readonly CachedSessionRow[], workspace: WorkspaceFilter): CachedSessionRow[];
//# sourceMappingURL=session-list-cache.d.ts.map