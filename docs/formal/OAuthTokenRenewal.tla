---- MODULE OAuthTokenRenewal ----
(***************************************************************************)
(* OAuth persistent token renewal model for dsh-zen-remote (R2 calibration).*)
(*                                                                         *)
(* Faithful abstraction of:                                                *)
(*   - src/peer/pairing-oauth.ts (PairingOAuthClient):                     *)
(*       single-flight #refreshInFlight, persist-before-swap, proactive    *)
(*       earlyExpiry refresh, transient backoff, terminal clearing,        *)
(*       graceful storage I/O failure, explicit cancel and client restart. *)
(*   - src/state-store.ts (atomic writePairingOAuth).                      *)
(*   - gateway contract: one 30s grace window for an unconsumed rotated    *)
(*     refresh token (leewayExpired closes it), historical refresh-token   *)
(*     replay detection after business use of the new access token marks   *)
(*     serverAccessConsumed, whole-family reuse revocation, security       *)
(*     revocation and transient outages.                                   *)
(*                                                                         *)
(* Local disk persistence (diskAccessGen / diskRefreshGen /                *)
(* diskGeneration) is deliberately separate from the server-side           *)
(* serverAccessConsumed marker: persisting a rotated response does NOT     *)
(* consume it; only a business use of the new access token does.           *)
(*                                                                         *)
(* Bounded parameters live in OAuthTokenRenewal.cfg.                       *)
(***************************************************************************)
EXTENDS Integers

CONSTANTS
  MaxGen,          \* highest modeled token generation (1..MaxGen)
  MaxCallers,      \* concurrent callers queued behind one refresh
  MaxBackoff,      \* bounded exponential-backoff level
  MaxGeneration    \* highest modeled local write generation

VARIABLES
  clientPhase,          \* "active" | "refreshing" | "backoff" | "expired" | "canceled"
  familyState,          \* "active" | "revoked" | "revoked_security"
  grace,                \* "none" | "open" | "leewayExpired" | "reuse"
  serverGen,            \* current gateway token generation
  serverAccessConsumed, \* TRUE once a business request used the new access token
  diskAccessGen,        \* access token generation persisted on disk (0 = cleared)
  diskRefreshGen,       \* refresh token generation persisted on disk (0 = cleared)
  memAccessGen,         \* access token generation in client memory (0 = cleared)
  memRefreshGen,        \* refresh token generation in client memory (0 = cleared)
  diskGeneration,       \* persisted local write generation
  memGeneration,        \* in-memory local write generation
  accessExpired,        \* TRUE once the access token needs refresh
  refreshInFlight,      \* TRUE while the singleton refresh promise is pending
  inFlightRequests,     \* gateway refresh requests currently outstanding (0..1)
  callersWaiting,       \* callers joined to the in-flight refresh
  requestPending,       \* sent request waiting for server processing
  requestSnapshotGen,   \* refresh generation snapshotted when refresh started
  requestDiskGen,       \* disk write generation snapshotted when refresh started
  replyKind,            \* "none" | "success" | "terminal" | "transient"
  replyAccessGen,       \* access generation carried by the reply
  replyRefreshGen,      \* refresh generation carried by the reply
  gatewayDown,          \* transient network / 5xx / 429 outage
  backoffLevel,         \* current bounded backoff step
  restartHydrated       \* TRUE right after a restart hydrated memory from disk

vars == <<
  clientPhase, familyState, grace, serverGen, serverAccessConsumed,
  diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
  diskGeneration, memGeneration,
  accessExpired, refreshInFlight, inFlightRequests, callersWaiting,
  requestPending, requestSnapshotGen, requestDiskGen,
  replyKind, replyAccessGen, replyRefreshGen,
  gatewayDown, backoffLevel, restartHydrated
>>

TypeOK ==
  /\ clientPhase \in {"active", "refreshing", "backoff", "expired", "canceled"}
  /\ familyState \in {"active", "revoked", "revoked_security"}
  /\ grace \in {"none", "open", "leewayExpired", "reuse"}
  /\ serverGen \in 1..MaxGen
  /\ serverAccessConsumed \in BOOLEAN
  /\ diskAccessGen \in 0..MaxGen
  /\ diskRefreshGen \in 0..MaxGen
  /\ memAccessGen \in 0..MaxGen
  /\ memRefreshGen \in 0..MaxGen
  /\ diskGeneration \in 0..MaxGeneration
  /\ memGeneration \in 0..MaxGeneration
  /\ accessExpired \in BOOLEAN
  /\ refreshInFlight \in BOOLEAN
  /\ inFlightRequests \in 0..1
  /\ callersWaiting \in 0..MaxCallers
  /\ requestPending \in BOOLEAN
  /\ requestSnapshotGen \in 0..MaxGen
  /\ requestDiskGen \in 0..MaxGeneration
  /\ replyKind \in {"none", "success", "terminal", "transient"}
  /\ replyAccessGen \in 0..MaxGen
  /\ replyRefreshGen \in 0..MaxGen
  /\ gatewayDown \in BOOLEAN
  /\ backoffLevel \in 0..MaxBackoff
  /\ restartHydrated \in BOOLEAN

Init ==
  /\ clientPhase = "active"
  /\ familyState = "active"
  /\ grace = "none"
  /\ serverGen = 1
  /\ serverAccessConsumed = FALSE
  /\ diskAccessGen = 1
  /\ diskRefreshGen = 1
  /\ memAccessGen = 1
  /\ memRefreshGen = 1
  /\ diskGeneration = 1
  /\ memGeneration = 1
  /\ accessExpired = FALSE
  /\ refreshInFlight = FALSE
  /\ inFlightRequests = 0
  /\ callersWaiting = 0
  /\ requestPending = FALSE
  /\ requestSnapshotGen = 0
  /\ requestDiskGen = 0
  /\ replyKind = "none"
  /\ replyAccessGen = 0
  /\ replyRefreshGen = 0
  /\ gatewayDown = FALSE
  /\ backoffLevel = 0
  /\ restartHydrated = FALSE

\* ---------------------------------------------------------------------------
\* Client-side scheduling, single-flight coordination and business use
\* ---------------------------------------------------------------------------

\* Access token reaches earlyExpiry/expiry, or a restored record is overdue.
AccessExpires ==
  /\ clientPhase = "active"
  /\ ~refreshInFlight
  /\ ~accessExpired
  /\ accessExpired' = TRUE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, refreshInFlight, inFlightRequests,
                callersWaiting, requestPending, requestSnapshotGen, replyKind,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* Business use of the current generation's access token. This is the ONLY
\* action that sets serverAccessConsumed; local PersistSuccessReply below does
\* not consume the token on the gateway side.
UseAccessToken ==
  /\ familyState = "active"
  /\ clientPhase = "active"
  /\ ~accessExpired
  /\ ~serverAccessConsumed
  /\ diskAccessGen = serverGen
  /\ memAccessGen = serverGen
  /\ serverAccessConsumed' = TRUE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, diskAccessGen,
                diskRefreshGen, memAccessGen, memRefreshGen, diskGeneration,
                memGeneration, accessExpired, refreshInFlight, inFlightRequests,
                callersWaiting, requestPending, requestSnapshotGen, replyKind,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

StartRefresh ==
  /\ clientPhase = "active"
  /\ accessExpired
  /\ ~refreshInFlight
  /\ memRefreshGen >= 1
  /\ diskRefreshGen >= 1
  /\ diskGeneration = memGeneration
  /\ refreshInFlight' = TRUE
  /\ inFlightRequests' = 1
  /\ callersWaiting' = 0
  /\ requestPending' = TRUE
  /\ requestSnapshotGen' = memRefreshGen
  /\ requestDiskGen' = diskGeneration
  /\ clientPhase' = "refreshing"
  /\ replyKind' = "none"
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, replyAccessGen,
                replyRefreshGen, gatewayDown, backoffLevel>>

JoinInFlight ==
  /\ refreshInFlight
  /\ callersWaiting < MaxCallers
  /\ callersWaiting' = callersWaiting + 1
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, requestPending, requestSnapshotGen, replyKind,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* ---------------------------------------------------------------------------
\* Gateway refresh handling and the 30s unconsumed leeway window
\* ---------------------------------------------------------------------------

\* Active refresh token: rotate and open the 30s grace window for the old
\* refresh token; the new generation starts unconsumed.
ServerRotateRefresh ==
  /\ refreshInFlight
  /\ requestPending
  /\ ~gatewayDown
  /\ familyState = "active"
  /\ requestSnapshotGen = serverGen
  /\ serverGen < MaxGen
  /\ requestPending' = FALSE
  /\ serverGen' = serverGen + 1
  /\ grace' = "open"
  /\ serverAccessConsumed' = FALSE
  /\ replyKind' = "success"
  /\ replyAccessGen' = serverGen + 1
  /\ replyRefreshGen' = serverGen + 1
  /\ UNCHANGED <<clientPhase, familyState, diskAccessGen, diskRefreshGen,
                memAccessGen, memRefreshGen, diskGeneration, memGeneration,
                accessExpired, refreshInFlight, inFlightRequests, callersWaiting,
                requestSnapshotGen, gatewayDown, backoffLevel, restartHydrated,
                requestDiskGen>>

ServerRefreshSameGen ==
  /\ refreshInFlight
  /\ requestPending
  /\ ~gatewayDown
  /\ familyState = "active"
  /\ requestSnapshotGen = serverGen
  /\ serverGen = MaxGen
  /\ requestPending' = FALSE
  /\ replyKind' = "success"
  /\ replyAccessGen' = serverGen
  /\ replyRefreshGen' = serverGen
  /\ requestSnapshotGen' = 0
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, gatewayDown,
                backoffLevel, restartHydrated,
                requestDiskGen>>

\* Response lost: the client retries the old refresh token while the 30s
\* window is open and the rotated generation has NOT been consumed by a
\* business request. Idempotent success returning the same generation.
ServerGraceRetry ==
  /\ refreshInFlight
  /\ requestPending
  /\ ~gatewayDown
  /\ familyState = "active"
  /\ requestSnapshotGen < serverGen
  /\ grace = "open"
  /\ ~serverAccessConsumed
  /\ requestPending' = FALSE
  /\ replyKind' = "success"
  /\ replyAccessGen' = serverGen
  /\ replyRefreshGen' = serverGen
  /\ requestSnapshotGen' = 0
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, gatewayDown,
                backoffLevel, restartHydrated,
                requestDiskGen>>

\* Replay of an old refresh token after the new generation was consumed (or
\* after the leeway window closed): whole-family reuse revocation. Reachable
\* after rotation -> persist -> swap -> UseAccessToken, and after LeewayExpire.
ServerReplayOldRefresh ==
  /\ familyState = "active"
  /\ ((grace = "open" /\ serverAccessConsumed) \/ grace = "leewayExpired")
  /\ ~refreshInFlight
  /\ ~requestPending
  /\ replyKind = "none"
  /\ familyState' = "revoked"
  /\ grace' = "reuse"
  /\ UNCHANGED <<clientPhase, serverGen, serverAccessConsumed, diskAccessGen,
                diskRefreshGen, memAccessGen, memRefreshGen, diskGeneration,
                memGeneration, accessExpired, refreshInFlight, inFlightRequests,
                callersWaiting, requestPending, requestSnapshotGen, replyKind,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* Old refresh token replayed by a pending request after the leeway window
\* closed (or with no active grace): terminal invalid_grant.
ServerRejectExpiredOldRefresh ==
  /\ refreshInFlight
  /\ requestPending
  /\ ~gatewayDown
  /\ familyState = "active"
  /\ requestSnapshotGen < serverGen
  /\ grace \in {"leewayExpired", "none"}
  /\ requestPending' = FALSE
  /\ replyKind' = "terminal"
  /\ familyState' = "revoked"
  /\ grace' = "reuse"
  /\ UNCHANGED <<clientPhase, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestSnapshotGen,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* A revoked (security or reuse) family answers every refresh terminally.
ServerRefuseRevokedFamily ==
  /\ refreshInFlight
  /\ requestPending
  /\ ~gatewayDown
  /\ familyState /= "active"
  /\ requestPending' = FALSE
  /\ replyKind' = "terminal"
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestSnapshotGen,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* Transient outage (5xx/429/network timeout): no rotation and no revocation.
ServerTransientFailure ==
  /\ refreshInFlight
  /\ requestPending
  /\ gatewayDown
  /\ requestPending' = FALSE
  /\ replyKind' = "transient"
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestSnapshotGen,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* The gateway's 30s unconsumed leeway window closes. Old refresh tokens are
\* no longer retryable and a replay is treated as reuse.
LeewayExpire ==
  /\ grace = "open"
  /\ grace' = "leewayExpired"
  /\ UNCHANGED <<clientPhase, familyState, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestPending,
                requestSnapshotGen, replyKind, replyAccessGen, replyRefreshGen,
                gatewayDown, backoffLevel, restartHydrated,
                requestDiskGen>>

\* ---------------------------------------------------------------------------
\* Network drops, persist-before-swap, persist failure and client replies
\* ---------------------------------------------------------------------------

LoseReply ==
  /\ refreshInFlight
  /\ replyKind /= "none"
  /\ replyKind' = "none"
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ clientPhase' = "backoff"
  /\ backoffLevel' = IF backoffLevel < MaxBackoff THEN backoffLevel + 1 ELSE backoffLevel
  /\ replyAccessGen' = 0
  /\ replyRefreshGen' = 0
  /\ requestSnapshotGen' = 0
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, requestPending,
                gatewayDown,
                restartHydrated,
                requestDiskGen>>

RequestDropped ==
  /\ refreshInFlight
  /\ requestPending
  /\ replyKind = "none"
  /\ requestPending' = FALSE
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ clientPhase' = "backoff"
  /\ backoffLevel' = IF backoffLevel < MaxBackoff THEN backoffLevel + 1 ELSE backoffLevel
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, requestSnapshotGen,
                replyKind, replyAccessGen, replyRefreshGen, gatewayDown,
                restartHydrated,
                requestDiskGen>>

\* Persist-before-swap step 1: disk is written, memory still holds the old
\* credentials, and serverAccessConsumed stays FALSE (local persistence is
\* not the same event as gateway-side business consumption).
PersistSuccessReply ==
  /\ refreshInFlight
  /\ replyKind = "success"
  /\ diskGeneration < MaxGeneration
  /\ diskAccessGen' = replyAccessGen
  /\ diskRefreshGen' = replyRefreshGen
  /\ diskGeneration' = diskGeneration + 1
  /\ replyKind' = "none"
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                memAccessGen, memRefreshGen, memGeneration, accessExpired,
                requestPending, requestSnapshotGen, replyAccessGen,
                replyRefreshGen, gatewayDown, backoffLevel,
                requestDiskGen>>

\* Atomic save fails (EIO/EACCES): the rotated response is discarded, old
\* disk/memory credentials are kept and the client backs off. A later retry
\* of the old refresh token recovers inside the unconsumed grace window.
PersistFailure ==
  /\ refreshInFlight
  /\ replyKind = "success"
  /\ replyKind' = "none"
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ clientPhase' = "backoff"
  /\ backoffLevel' = IF backoffLevel < MaxBackoff THEN backoffLevel + 1 ELSE backoffLevel
  /\ replyAccessGen' = 0
  /\ replyRefreshGen' = 0
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, requestPending,
                requestSnapshotGen, gatewayDown,
                restartHydrated,
                requestDiskGen>>

\* Persist-before-swap step 2: only after disk persisted does memory adopt the
\* new credentials and release queued callers.
SwapMemoryFromDisk ==
  /\ ~requestPending
  /\ ~refreshInFlight
  /\ inFlightRequests = 0
  /\ callersWaiting = 0
  /\ replyKind = "none"
  /\ diskGeneration > memGeneration
  /\ memAccessGen' = diskAccessGen
  /\ memRefreshGen' = diskRefreshGen
  /\ memGeneration' = diskGeneration
  /\ clientPhase' = "active"
  /\ accessExpired' = FALSE
  /\ backoffLevel' = 0
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, diskGeneration, refreshInFlight,
                inFlightRequests, callersWaiting, requestPending,
                requestSnapshotGen, replyKind, replyAccessGen, replyRefreshGen,
                gatewayDown, restartHydrated,
                requestDiskGen>>

\* Terminal refresh error: stop retrying and clear memory credentials. Disk is
\* cleared only when the disk write generation still matches the generation
\* snapshotted when this refresh started (full-snapshot conditional clear);
\* an ExternalWriteOrAccountSwitch that advanced diskGeneration is preserved
\* by ClientReceivesStaleTerminalReply below.
ClientReceivesTerminalReply ==
  /\ refreshInFlight
  /\ replyKind = "terminal"
  /\ requestDiskGen = diskGeneration
  /\ diskAccessGen' = 0
  /\ diskRefreshGen' = 0
  /\ memAccessGen' = 0
  /\ memRefreshGen' = 0
  /\ memGeneration' = diskGeneration
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ requestPending' = FALSE
  /\ replyKind' = "none"
  /\ clientPhase' = "expired"
  /\ accessExpired' = TRUE
  /\ backoffLevel' = 0
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskGeneration, requestSnapshotGen, replyAccessGen,
                replyRefreshGen, gatewayDown,
                requestDiskGen>>

\* A terminal response arrived after an external write/account switch advanced
\* diskGeneration: memory becomes expired but the newer persisted credentials
\* must survive untouched.
ClientReceivesStaleTerminalReply ==
  /\ refreshInFlight
  /\ replyKind = "terminal"
  /\ requestDiskGen /= diskGeneration
  /\ memAccessGen' = 0
  /\ memRefreshGen' = 0
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ requestPending' = FALSE
  /\ replyKind' = "none"
  /\ clientPhase' = "expired"
  /\ accessExpired' = TRUE
  /\ backoffLevel' = 0
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, diskGeneration, memGeneration,
                requestSnapshotGen, requestDiskGen, replyAccessGen,
                replyRefreshGen, gatewayDown>>

\* Transient failure: keep refresh credentials, schedule exponential backoff.
ClientReceivesTransientReply ==
  /\ refreshInFlight
  /\ replyKind = "transient"
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ requestPending' = FALSE
  /\ replyKind' = "none"
  /\ clientPhase' = "backoff"
  /\ backoffLevel' = IF backoffLevel < MaxBackoff THEN backoffLevel + 1 ELSE backoffLevel
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, requestSnapshotGen,
                replyAccessGen, replyRefreshGen, gatewayDown, restartHydrated,
                requestDiskGen>>

BackoffRetry ==
  /\ clientPhase = "backoff"
  /\ ~refreshInFlight
  /\ accessExpired
  /\ memRefreshGen >= 1
  /\ diskRefreshGen >= 1
  /\ diskGeneration = memGeneration
  /\ refreshInFlight' = TRUE
  /\ inFlightRequests' = 1
  /\ callersWaiting' = 0
  /\ requestPending' = TRUE
  /\ requestSnapshotGen' = memRefreshGen
  /\ requestDiskGen' = diskGeneration
  /\ clientPhase' = "refreshing"
  /\ replyKind' = "none"
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, replyAccessGen,
                replyRefreshGen, gatewayDown, backoffLevel>>

\* ---------------------------------------------------------------------------
\* Environment: outage, security event, explicit cancel, external write,
\* client restart
\* ---------------------------------------------------------------------------

GatewayOutage ==
  /\ ~gatewayDown
  /\ gatewayDown' = TRUE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestPending,
                requestSnapshotGen, replyKind, replyAccessGen, replyRefreshGen,
                backoffLevel, restartHydrated,
                requestDiskGen>>

GatewayRecover ==
  /\ gatewayDown
  /\ gatewayDown' = FALSE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, memAccessGen, memRefreshGen,
                diskGeneration, memGeneration, accessExpired, refreshInFlight,
                inFlightRequests, callersWaiting, requestPending,
                requestSnapshotGen, replyKind, replyAccessGen, replyRefreshGen,
                backoffLevel, restartHydrated,
                requestDiskGen>>

AccountSecurityEvent ==
  /\ familyState = "active"
  /\ ~refreshInFlight
  /\ ~requestPending
  /\ replyKind = "none"
  /\ familyState' = "revoked_security"
  /\ grace' = "none"
  /\ UNCHANGED <<clientPhase, serverGen, serverAccessConsumed, diskAccessGen,
                diskRefreshGen, memAccessGen, memRefreshGen, diskGeneration,
                memGeneration, accessExpired, refreshInFlight, inFlightRequests,
                callersWaiting, requestPending, requestSnapshotGen, replyKind,
                replyAccessGen, replyRefreshGen, gatewayDown, backoffLevel,
                restartHydrated,
                requestDiskGen>>

\* Explicit logout clears the whole family locally (and revokes it on the
\* gateway in the implementation) regardless of whether a refresh is pending.
ExplicitCancel ==
  /\ clientPhase \in {"active", "refreshing", "backoff"}
  /\ diskAccessGen' = 0
  /\ diskRefreshGen' = 0
  /\ memAccessGen' = 0
  /\ memRefreshGen' = 0
  /\ memGeneration' = diskGeneration
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ requestPending' = FALSE
  /\ replyKind' = "none"
  /\ clientPhase' = "canceled"
  /\ accessExpired' = TRUE
  /\ backoffLevel' = 0
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskGeneration, requestSnapshotGen, replyAccessGen,
                replyRefreshGen, gatewayDown,
                requestDiskGen>>

\* External writer / account switch replaces the persisted record while the
\* in-memory credentials may still be the old ones. A stale expiry timer must
\* compare the disk snapshot before clearing it.
ExternalWriteOrAccountSwitch ==
  /\ clientPhase \in {"active", "refreshing", "backoff"}
  /\ diskGeneration < MaxGeneration
  /\ diskGeneration' = diskGeneration + 1
  /\ diskAccessGen' = serverGen
  /\ diskRefreshGen' = serverGen
  /\ restartHydrated' = FALSE
  /\ UNCHANGED <<clientPhase, familyState, grace, serverGen, serverAccessConsumed,
                memAccessGen, memRefreshGen, memGeneration, accessExpired,
                refreshInFlight, inFlightRequests, callersWaiting,
                requestPending, requestSnapshotGen, replyKind, replyAccessGen,
                replyRefreshGen, gatewayDown, backoffLevel,
                requestDiskGen>>

\* Client process restart: in-flight/reply/backoff volatile state is gone and
\* memory is rehydrated from the persisted record. restartHydrated makes
\* InvRestartHydratesFromDisk check that exact snapshot equality.
ClientRestart ==
  /\ clientPhase \in {"active", "refreshing", "backoff"}
  /\ (refreshInFlight \/ requestPending \/ replyKind /= "none" \/
      callersWaiting > 0 \/ memGeneration /= diskGeneration \/
      clientPhase = "backoff" \/ clientPhase = "refreshing")
  /\ memAccessGen' = diskAccessGen
  /\ memRefreshGen' = diskRefreshGen
  /\ memGeneration' = diskGeneration
  /\ refreshInFlight' = FALSE
  /\ inFlightRequests' = 0
  /\ callersWaiting' = 0
  /\ requestPending' = FALSE
  /\ replyKind' = "none"
  /\ requestSnapshotGen' = 0
  /\ clientPhase' = IF diskRefreshGen = 0 THEN "expired" ELSE "active"
  /\ accessExpired' = IF diskRefreshGen = 0 THEN TRUE ELSE accessExpired
  /\ backoffLevel' = 0
  /\ restartHydrated' = TRUE
  /\ UNCHANGED <<familyState, grace, serverGen, serverAccessConsumed,
                diskAccessGen, diskRefreshGen, diskGeneration, replyAccessGen,
                replyRefreshGen, gatewayDown,
                requestDiskGen>>

Next ==
  \/ AccessExpires
  \/ UseAccessToken
  \/ StartRefresh
  \/ JoinInFlight
  \/ ServerRotateRefresh
  \/ ServerRefreshSameGen
  \/ ServerGraceRetry
  \/ ServerReplayOldRefresh
  \/ ServerRejectExpiredOldRefresh
  \/ ServerRefuseRevokedFamily
  \/ ServerTransientFailure
  \/ LeewayExpire
  \/ LoseReply
  \/ RequestDropped
  \/ PersistSuccessReply
  \/ PersistFailure
  \/ SwapMemoryFromDisk
  \/ ClientReceivesTerminalReply
  \/ ClientReceivesStaleTerminalReply
  \/ ClientReceivesTransientReply
  \/ BackoffRetry
  \/ GatewayOutage
  \/ GatewayRecover
  \/ AccountSecurityEvent
  \/ ExplicitCancel
  \/ ExternalWriteOrAccountSwitch
  \/ ClientRestart

Spec == Init /\ [][Next]_vars

\* ---------------------------------------------------------------------------
\* Safety invariants
\* ---------------------------------------------------------------------------

InvSingleFlight ==
  /\ inFlightRequests <= 1
  /\ (refreshInFlight = (inFlightRequests = 1))

InvQueuedCallersJoinSingleFlight ==
  callersWaiting > 0 => (refreshInFlight /\ inFlightRequests = 1)

InvInFlightRequestConsistent ==
  requestPending => (refreshInFlight /\ inFlightRequests = 1)

\* Persist-before-swap: memory never moves ahead of disk, and matching local
\* generations imply matching credential generations.
InvPersistBeforeSwap ==
  /\ memGeneration <= diskGeneration
  /\ ((memGeneration = diskGeneration) =>
        (memAccessGen = diskAccessGen /\ memRefreshGen = diskRefreshGen))

\* Transient failures never clear saved credentials.
InvTransientKeepsCredentials ==
  clientPhase \in {"active", "refreshing", "backoff"} =>
    (diskAccessGen >= 1 /\ diskRefreshGen >= 1 /\
     memAccessGen >= 1 /\ memRefreshGen >= 1)

\* Terminal failure/cancel clears both memory and persisted credentials.
InvTerminalClearsCredentials ==
  /\ (clientPhase \in {"expired", "canceled"} =>
        (memAccessGen = 0 /\ memRefreshGen = 0))
  /\ ((clientPhase = "expired" /\ diskGeneration = requestDiskGen) =>
        (diskAccessGen = 0 /\ diskRefreshGen = 0))

\* A stale terminal response never clears a newer externally written record.
InvExternalWriteSurvivesStaleTerminal ==
  (clientPhase = "expired" /\ diskGeneration /= requestDiskGen) =>
    (diskAccessGen >= 1 /\ diskRefreshGen >= 1)

\* A revoked family can never produce a success reply.
InvSuccessReplyOnlyForActiveFamily ==
  replyKind = "success" => familyState = "active"

\* Reuse revocation and its grace marker are two sides of the same state.
InvGraceReuseRevokesFamily ==
  (grace = "reuse") <=> (familyState = "revoked")

\* A terminal replay verdict must leave the whole family revoked.
InvReplayTerminalRevokesFamily ==
  (grace = "reuse" /\ replyKind = "terminal") => familyState = "revoked"

\* Gateway-side business consumption of the current access generation only
\* happens while the client is active on that exact generation.
InvServerConsumedMatchesCurrentAccess ==
  (clientPhase = "active" /\ serverAccessConsumed) =>
    (diskAccessGen = serverGen /\ memAccessGen = serverGen)

\* Restart hydrates memory to exactly the disk snapshot.
InvRestartHydratesFromDisk ==
  restartHydrated =>
    (memAccessGen = diskAccessGen /\
     memRefreshGen = diskRefreshGen /\
     memGeneration = diskGeneration)

====
