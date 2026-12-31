export const CLIENT_ROUTE_PREFIX = '/_dsh/zen-remote/client'

export const CLIENT_CLAIM_ROUTE = `${CLIENT_ROUTE_PREFIX}/claim`

export const CLIENT_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/status`

export const CLIENT_RECONNECT_ROUTE = `${CLIENT_ROUTE_PREFIX}/reconnect`

/** POST: the browser's NETWORK-RESTORED hint.
 *
 * Why this route exists: the host half runs in a plain Node process with no
 * OS network events, and the browser half cannot touch the relay client's
 * memory across the HTTP boundary. So the browser — the only place that can
 * observe `online`/`visibilitychange` — reports the hint here, and the host
 * turns it into ONE controlled probe + reconnect.
 *
 * Deliberately narrower than `reconnect`:
 *  - it first runs `probeHealth()` (authenticated GET /ping); a hint NEVER
 *    alone proves the link is back (`navigator.onLine === true` is not
 *    evidence);
 *  - only a successful probe advances to `networkRestored()`, which itself
 *    refuses outside `offline` and inside its 3s anti-storm gap;
 *  - it answers the probe outcome so the page can log/annotate it.
 *
 * It NEVER changes state by itself: `probeHealth` is read-only, and
 * `networkRestored` is the same controlled path the settings button uses. */
export const CLIENT_NETWORK_HINT_ROUTE = `${CLIENT_ROUTE_PREFIX}/network-hint`

export const CLIENT_REMOTE_STATUS_ROUTE = `${CLIENT_ROUTE_PREFIX}/remote-status`

/** GET: the redacted diagnostic report (CU-3, SPEC 方案 C) — `_meta`,
 * `config`, `status`, optional `gateway`, `logs` plates, assembled by
 * `assembleDebugReport` and safe to paste into a GitHub issue. Mounted
 * on BOTH roles (each answers its own report); a request that arrived
 * through the gateway is refused BEFORE dispatch (the wizard's via wall) —
 * diagnostics are a machine-local export, and the gateway must never be able
 * to fetch this machine's report for its own device table either. */
export const CLIENT_DEBUG_REPORT_ROUTE = `${CLIENT_ROUTE_PREFIX}/debug-report`

export const CLIENT_TELEMETRY_PREVIEW_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-preview`

export const CLIENT_TELEMETRY_ACK_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-ack`

export const CLIENT_TELEMETRY_STEP_ROUTE = `${CLIENT_ROUTE_PREFIX}/telemetry-step`

export const CLIENT_UNSHARE_ROUTE = `${CLIENT_ROUTE_PREFIX}/unshare`

export const CLIENT_CURRENT_SESSION_ROUTE = `${CLIENT_ROUTE_PREFIX}/current-session`

export const CLIENT_LOCAL_SAVED_PATH_ROUTE = `${CLIENT_ROUTE_PREFIX}/local-saved-path`

export const CLIENT_UNPAIR_ROUTE = `${CLIENT_ROUTE_PREFIX}/unpair`

/** Prefix of the peer-role management routes. All of them sit behind
 * the same walls as the rest of the prefix, PLUS the via-marker wall before
 * dispatch: a request wearing the gateway's marker came from a remote
 * device, and NO remote device may read or write this machine's peer state.
 * The POSTs additionally run the same-origin gate; every answer is free of
 * key material (`privateKeyHex`, the invite's `joinKey`). */
export const CLIENT_PEER_PREFIX = `${CLIENT_ROUTE_PREFIX}/peer`

export const CLIENT_PEER_STATUS_ROUTE = `${CLIENT_PEER_PREFIX}/status`

export const CLIENT_PEER_JOIN_ROUTE = `${CLIENT_PEER_PREFIX}/join`

export const CLIENT_PEER_LEAVE_ROUTE = `${CLIENT_PEER_PREFIX}/leave`

export const CLIENT_PEER_TOGGLE_MOUNT_ROUTE = `${CLIENT_PEER_PREFIX}/toggle-mount`

export const CLIENT_PEER_TRUST_ROUTE = `${CLIENT_PEER_PREFIX}/trust`

export const CLIENT_PEER_REPROBE_ROUTE = `${CLIENT_PEER_PREFIX}/reprobe`

export const CLIENT_PEER_DISMISS_REVOKED_ROUTE = `${CLIENT_PEER_PREFIX}/dismiss-revoked`

export const CLIENT_PEER_PAIRING_ROUTE = `${CLIENT_PEER_PREFIX}/pairing`

export const CLIENT_HTTP_ROUTE_PREFIX = `${CLIENT_ROUTE_PREFIX}/http/`

export const CLIENT_SERVERS_PREFIX = `${CLIENT_ROUTE_PREFIX}/servers/`
