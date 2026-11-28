/**
 * T64: the server remote groups' expansion memory, as pure functions — the
 * readable core of the keeper (src/client/remote-group-expansion.ts).
 *
 * WHY this exists: the host's own expansion memory
 * (localStorage `dsh.workspace.view.v5`, key `groupExpansion`) is purged of
 * every key not in the CURRENT workspace list the moment the workspace list
 * goes ready (`retainAccountKeys` — dsh-client-ui-workspace). On a sub-client
 * the LOCAL workspaces go ready before the server groups merge in, so the
 * `zr~<serverId>~<workspaceId>` keys are dropped on every page load and every
 * server group falls back to collapsed (`groupExpansion[key] ??
 * ancestorKeys.has(key)` — unrecorded means collapsed). The plugin therefore
 * keeps its OWN record and re-applies it: while the host still has a record
 * for a group, the host's value wins (the user's latest choice lives there)
 * and syncs into the plugin record; for a group the host has NO record for
 * (exactly the just-purged case) the plugin record — default EXPANDED — is
 * what the group should show, applied by clicking the row once so the host
 * writes its own state back.
 *
 * Everything here is defensive like the rest of client-data: a malformed
 * storage value degrades to an empty record, never a throw.
 */
/** The plugin's own storage key (`{ [virtualWorkspaceId]: boolean }`). */
export declare const REMOTE_GROUP_EXPANSION_KEY = "zr.remoteGroupExpansion.v1";
/** The HOST key this module reads (never writes) — dsh-client-ui-workspace's
 * persisted view state. */
export declare const HOST_WORKSPACE_VIEW_KEY = "dsh.workspace.view.v5";
/** The record's key cap; past it the OLDEST entries (least recently written)
 * are evicted. One server group is one key — 200 is far past any real
 * sidebar, the cap bounds a long-lived stale record. */
export declare const REMOTE_GROUP_EXPANSION_LIMIT = 200;
export interface GroupRowState {
    key: string;
    expanded: boolean;
}
export interface ExpansionPlan {
    clicks: string[];
    record: Record<string, boolean>;
}
export declare function parseExpansionRecord(raw: string | null | undefined): Record<string, boolean>;
export declare function parseHostGroupExpansion(raw: string | null | undefined): Record<string, boolean>;
/** One plan step: sync the host-recorded `zr~` keys into the plugin record,
 * then plan the clicks. The four rules the sidebar depends on:
 * - a group the HOST has a record for is the user's latest choice — never
 *   clicked, its value syncs into the plugin record;
 * - a group with no host record and no plugin record defaults to EXPANDED
 *   (the group was showing its sessions before the purge);
 * - a plugin-recorded COLLAPSED group stays collapsed — no click;
 * - non-`zr~` rows are the host's own groups — never touched, never
 *   recorded. */
export declare function planRemoteGroupExpansion(options: {
    hostRecord: Record<string, boolean>;
    pluginRecord: Record<string, boolean>;
    rows: GroupRowState[];
}): ExpansionPlan;
//# sourceMappingURL=remote-group-expansion.d.ts.map