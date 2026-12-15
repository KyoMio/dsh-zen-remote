/**
 * The plugin bridge's settings-page pure pieces (PB-5): the status → copy
 * mapping the 子客户端诊断区 renders, and the consent-toggle arithmetic the
 * 主服务端插件桥 section stages. Pure by the settings-form discipline — no
 * fetch, no clock, no context — so scripts/check-plugin-bridge-ui.mjs pins
 * every copy and every toggle shape.
 *
 * Deliberately import-free: this file rides the BROWSER bundle, and the
 * bridge's own module (src/plugin-bridge.ts) drags node:crypto in. The
 * status shape is therefore restated structurally here — it mirrors
 * lib/plugin-bridge.js's `BridgeStatus` verbatim, and a drifted wire is
 * handled by the tolerant mapping, not by the type system.
 */
/** One plugin's bridge verdict, exactly the shape `client/status`'s
 * `pluginBridge` array carries (PB-2). */
export interface PluginBridgeStatusLike {
    plugin: string;
    bridged: boolean;
    reason?: string;
    localVersion: string;
    serverVersion?: string;
}
export interface PluginBridgeStatusView {
    plugin: string;
    localVersion: string;
    stateKey: PluginBridgeStateKey;
    serverVersion: string | undefined;
}
export type PluginBridgeStateKey = 'settings.bridge.stateBridged' | 'settings.bridge.stateNotOnServer' | 'settings.bridge.stateVersionMismatch' | 'settings.bridge.stateDeclarationMismatch' | 'settings.bridge.stateUnlistedVersion' | 'settings.bridge.stateConsentOff' | 'settings.bridge.stateOffline' | 'settings.bridge.stateServerTooOld';
export type PluginBridgeHintKey = 'settings.bridge.hintNotOnServer' | 'settings.bridge.hintVersionMismatch' | 'settings.bridge.hintDeclarationMismatch' | 'settings.bridge.hintUnlistedVersion' | 'settings.bridge.hintConsentOff' | 'settings.bridge.hintOffline' | 'settings.bridge.hintServerTooOld';
/** Return the actionable recovery guidance key for an unbridged plugin bridge state. */
export declare function pluginBridgeHintKey(stateKey: PluginBridgeStateKey): PluginBridgeHintKey | undefined;
/** Tolerant read of one `pluginBridge` wire array into the render rows,
 * input order kept (the route already sorts by plugin name). A malformed
 * entry is skipped, never thrown into the settings page. */
export declare function derivePluginBridgeStatuses(value: unknown): PluginBridgeStatusView[];
/**
 * The three-state resolution for the host settings page's 插件桥 list
 * (PB-9-fix): a fetch that has not answered is LOADING, a failed or
 * refused fetch is an ERROR — and only a successful answer with zero rows
 * means "no plugin has registered a bridge". Collapsing the first two into
 * the empty copy would tell the user nothing is bridged while the answer is
 * simply not in yet (or the page was opened through the gateway, where the
 * listing is refused). Pure so the check pins all four outcomes.
 */
export declare function bridgeSectionState(load: 'loading' | 'error' | 'ready', rows: unknown): 'loading' | 'error' | 'empty' | 'plugins';
/**
 * One consent-toggle click: the NEXT whole-machine-data consent map, staged
 * over the row's `pluginBridgeConsent` field. Only `plugin`'s key moves —
 * every other key (including entries for plugins no longer registered; the
 * settings page deliberately never prunes what it does not render) is
 * carried over verbatim, in its existing key order. An illegal current map
 * (a hand-edited row) reads as the empty map: the toggle then writes exactly
 * one key, and the junk is left for the row validator to keep refusing.
 */
export declare function togglePluginConsent(current: unknown, plugin: string, allow: boolean): Record<string, boolean>;
/** One row of the host settings page's 插件桥 list, as the admin listing
 * answers it (PB-5: plugin/version/hasServerScope/consent; PB-11 adds the
 * adapter mark). */
export interface AdminBridgeRowView {
    plugin: string;
    version: string;
    hasServerScope: boolean;
    consent: boolean;
    /** True when zen-remote's own adapter stands in for this plugin (the
     * row renders「由 zen-remote 适配」); a wiring that predates adapters
     * never sets it. */
    adapted: boolean;
}
/**
 * Tolerant read of one admin listing row into the render shape (PB-11).
 * A malformed row is `undefined`, never a throw — the settings page skips
 * it the same way {@link derivePluginBridgeStatuses} skips a bad verdict.
 * `adapted` defaults to false: an older server's answer simply reads as
 * "nothing is adapted".
 */
export declare function readAdminBridgeRow(row: unknown): AdminBridgeRowView | undefined;
//# sourceMappingURL=plugin-bridge.d.ts.map