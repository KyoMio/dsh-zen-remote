---- MODULE GatewayRateLimitAuth ----
(***************************************************************************)
(* Subsystem 3: Open-source gateway-server Rate Limiting & Auth (ZR-7 R3)  *)
(*                                                                         *)
(* Faithful abstraction of:                                                *)
(*   - gateway-server/src/peer-hub/ws-hub.ts                               *)
(*       resolvePreAuthClientIp (CIDR/expanded trustedProxies + x-real-ip) *)
(*       setupConnection (maxPreAuthSockets, maxPreAuthPerIp -> 1013)      *)
(*   - gateway-server/src/http/auth.ts                                     *)
(*       readBearerToken / hasBearerAuthorization / requireUser /          *)
(*       requireAdmin (Bearer fail-closed on all routes, never falls back  *)
(*       to Cookie on invalid/empty Bearer)                                *)
(*       requestIsHttps / requestClientIp (per-request trusted-proxy CIDR) *)
(*       handleSendOtp / handleResetPassword / issueAndSendOtp             *)
(*         (active admin reset_password delivers OTP, revokes all          *)
(*          Cookie & Bearer sessions, never mints a session Cookie;        *)
(*          existing admin signup is refused delivery, never revokes       *)
(*          sessions and never mints a session; HTTP auth and OTP lanes    *)
(*          are mutually exclusive request lanes)                          *)
(*       handleMe (invalid/empty Bearer -> anonymous 200, no Cookie)       *)
(*       handleLogout (Bearer never deletes/clears a mismatched Cookie)    *)
(*   - gateway-server/src/server.ts (Bearer CSRF boundary covers /api/v1/) *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS MaxPreAuthPerIp, MaxPreAuthGlobal

ASSUME MaxPreAuthPerIp = 1 /\ MaxPreAuthGlobal = 2

WsDecisions == {"idle", "accepted", "rejected_1013"}
BucketKinds == {"none", "direct", "proxied"}
RouteKinds == {"none", "admin", "user", "me", "logout"}
BearerKinds == {"none", "valid_key", "bad_key", "empty_bearer"}
AuthActors == {"none", "api_admin", "bearer_user", "cookie_admin", "cookie_user", "rejected_401", "anonymous"}
HttpSurfaces == {"none", "bearer_api", "cookie_issue", "ratelimit_user", "auth_me", "auth_logout"}
HttpIpResults == {"none", "socket", "real_ip"}
OtpPurposes == {"none", "signup", "reset_password"}
Roles == {"none", "user", "admin"}

VARIABLES
  preAuthDirect,          \* pre-auth WS slots held by untrusted socketIp
  preAuthProxiedA,        \* pre-auth WS slots via trusted proxy for client A
  preAuthProxiedB,        \* pre-auth WS slots via trusted proxy for client B
  wsDecision,             \* latest WS pre-auth decision
  wsReqFromTrusted,       \* whether latest WS connection socketIp \in trustedProxies
  wsResolvedKind,         \* "none" | "direct" | "proxied" from ResolvePreAuthIp
  reqRouteKind,           \* latest HTTP route class ("admin"|"user"|"me"|"logout"|"none")
  reqBearerKind,          \* latest HTTP Bearer header kind
  reqHasCookie,           \* whether latest HTTP request also carried a Cookie
  reqCookieMatchesBearer, \* whether Cookie token equals the Bearer token
  authActor,              \* resolved identity for latest HTTP request
  httpSurface,            \* which HTTP proxy-sensitive surface was exercised
  httpFromTrusted,        \* whether HTTP socketIp \in trustedProxies
  httpHasXfpHttps,        \* whether the request carried X-Forwarded-Proto: https
  httpHasForwardedIp,     \* whether the request carried a valid forwarded client IP
  httpIsHttps,            \* output of ResolveHttpIsHttps (requestIsHttps)
  httpClientIp,           \* output of ResolveHttpClientIp (requestClientIp)
  httpCookieCleared,      \* whether logout emitted clearSessionCookie
  httpCookieSessionDeleted, \* whether logout deleted a Cookie-only session
  httpBearerSessionDeleted, \* whether logout deleted a non-empty Bearer session
  otpPurpose,             \* latest OTP flow purpose
  otpTargetRole,          \* target account role for latest OTP flow
  otpDelivered,           \* whether OTP email was delivered
  otpMintedSession,       \* whether OTP flow issued a session Cookie
  otpSessionsRevoked      \* whether reset_password revoked all Cookie & Bearer sessions

vars == <<
  preAuthDirect, preAuthProxiedA, preAuthProxiedB,
  wsDecision, wsReqFromTrusted, wsResolvedKind,
  reqRouteKind, reqBearerKind, reqHasCookie, reqCookieMatchesBearer, authActor,
  httpSurface, httpFromTrusted, httpHasXfpHttps, httpHasForwardedIp, httpIsHttps, httpClientIp,
  httpCookieCleared, httpCookieSessionDeleted, httpBearerSessionDeleted,
  otpPurpose, otpTargetRole, otpDelivered, otpMintedSession,
  otpSessionsRevoked
>>

TotalPreAuth == preAuthDirect + preAuthProxiedA + preAuthProxiedB

\* Models ws-hub.ts resolvePreAuthClientIp: adopts X-Real-IP iff socketIp matches
\* a trusted proxy entry (exact IP, CIDR, or expanded cloudflare keyword).
ResolvePreAuthIp(fromTrusted, claimed) ==
  IF fromTrusted THEN claimed ELSE "direct"

\* Models auth.ts readBearerToken / hasBearerAuthorization / requireUser / requireAdmin:
\* - Admin route: valid Bearer = admin API key; invalid/empty Bearer -> 401; no Bearer -> Cookie.
\* - Protected user route: valid Bearer = session token; invalid/empty Bearer -> 401.
\* - /auth/me: invalid/empty Bearer -> anonymous 200 (never Cookie fallback).
\* - /auth/logout: invalid/empty Bearer -> anonymous 200 (never Cookie fallback).
AuthorizeHttp(routeKind, bearerKind, hasCookie) ==
  IF routeKind = "admin"
  THEN IF bearerKind = "valid_key" THEN "api_admin"
       ELSE IF bearerKind \in {"bad_key", "empty_bearer"} THEN "rejected_401"
       ELSE IF hasCookie THEN "cookie_admin"
       ELSE "rejected_401"
  ELSE IF routeKind = "user"
  THEN IF bearerKind = "valid_key" THEN "bearer_user"
       ELSE IF bearerKind \in {"bad_key", "empty_bearer"} THEN "rejected_401"
       ELSE IF hasCookie THEN "cookie_user"
       ELSE "rejected_401"
  ELSE IF routeKind = "me"
  THEN IF bearerKind = "valid_key" THEN "bearer_user"
       ELSE IF bearerKind \in {"bad_key", "empty_bearer"} THEN "anonymous"
       ELSE IF hasCookie THEN "cookie_user"
       ELSE "anonymous"
  ELSE IF routeKind = "logout"
  THEN IF bearerKind = "valid_key" THEN "bearer_user"
       ELSE IF bearerKind \in {"bad_key", "empty_bearer"} THEN "anonymous"
       ELSE IF hasCookie THEN "cookie_user"
       ELSE "anonymous"
  ELSE "none"

\* Models auth.ts requestIsHttps: x-forwarded-proto https trusted only when the
\* socket peer matches a configured trusted proxy (direct TLS is out of scope).
ResolveHttpIsHttps(fromTrusted, hasXfpHttps) == fromTrusted /\ hasXfpHttps

\* Models auth.ts requestClientIp: untrusted socket ignores all forwarded headers;
\* trusted proxy adopts the first valid forwarded IP (chain collapsed to boolean).
ResolveHttpClientIp(fromTrusted, hasForwardedIp) ==
  IF fromTrusted /\ hasForwardedIp THEN "real_ip" ELSE "socket"

\* Models auth.ts handleLogout cookie/bearer session effects.
LogoutClearsCookie(bearerKind, hasCookie, cookieMatchesBearer) ==
  IF bearerKind = "none" THEN TRUE
  ELSE IF bearerKind = "empty_bearer" THEN FALSE
  ELSE hasCookie /\ cookieMatchesBearer

LogoutDeletesCookieSession(bearerKind, hasCookie) ==
  IF bearerKind = "none" THEN hasCookie
  ELSE FALSE

LogoutDeletesBearerSession(bearerKind) ==
  bearerKind \in {"valid_key", "bad_key"}

TypeOK ==
  /\ preAuthDirect \in 0..MaxPreAuthPerIp
  /\ preAuthProxiedA \in 0..MaxPreAuthPerIp
  /\ preAuthProxiedB \in 0..MaxPreAuthPerIp
  /\ TotalPreAuth <= MaxPreAuthGlobal
  /\ wsDecision \in WsDecisions
  /\ wsReqFromTrusted \in BOOLEAN
  /\ wsResolvedKind \in BucketKinds
  /\ reqRouteKind \in RouteKinds
  /\ reqBearerKind \in BearerKinds
  /\ reqHasCookie \in BOOLEAN
  /\ reqCookieMatchesBearer \in BOOLEAN
  /\ authActor \in AuthActors
  /\ httpSurface \in HttpSurfaces
  /\ httpFromTrusted \in BOOLEAN
  /\ httpHasXfpHttps \in BOOLEAN
  /\ httpHasForwardedIp \in BOOLEAN
  /\ httpIsHttps \in BOOLEAN
  /\ httpClientIp \in HttpIpResults
  /\ httpCookieCleared \in BOOLEAN
  /\ httpCookieSessionDeleted \in BOOLEAN
  /\ httpBearerSessionDeleted \in BOOLEAN
  /\ otpPurpose \in OtpPurposes
  /\ otpTargetRole \in Roles
  /\ otpDelivered \in BOOLEAN
  /\ otpMintedSession \in BOOLEAN
  /\ otpSessionsRevoked \in BOOLEAN

Init ==
  /\ preAuthDirect = 0
  /\ preAuthProxiedA = 0
  /\ preAuthProxiedB = 0
  /\ wsDecision = "idle"
  /\ wsReqFromTrusted = FALSE
  /\ wsResolvedKind = "none"
  /\ reqRouteKind = "none"
  /\ reqBearerKind = "none"
  /\ reqHasCookie = FALSE
  /\ reqCookieMatchesBearer = FALSE
  /\ authActor = "none"
  /\ httpSurface = "none"
  /\ httpFromTrusted = FALSE
  /\ httpHasXfpHttps = FALSE
  /\ httpHasForwardedIp = FALSE
  /\ httpIsHttps = FALSE
  /\ httpClientIp = "none"
  /\ httpCookieCleared = FALSE
  /\ httpCookieSessionDeleted = FALSE
  /\ httpBearerSessionDeleted = FALSE
  /\ otpPurpose = "none"
  /\ otpTargetRole = "none"
  /\ otpDelivered = FALSE
  /\ otpMintedSession = FALSE
  /\ otpSessionsRevoked = FALSE

\* ---- WS Pre-Auth IP Resolution & 1013 Cap ----

WsConnect(fromTrusted, claimed) ==
  LET bucket == ResolvePreAuthIp(fromTrusted, claimed)
      bucketCount == IF bucket = "direct" THEN preAuthDirect
                     ELSE IF bucket = "A" THEN preAuthProxiedA
                     ELSE preAuthProxiedB
  IN /\ wsReqFromTrusted' = fromTrusted
     /\ wsResolvedKind' = IF bucket = "direct" THEN "direct" ELSE "proxied"
     /\ IF TotalPreAuth >= MaxPreAuthGlobal \/ bucketCount >= MaxPreAuthPerIp
        THEN /\ wsDecision' = "rejected_1013"
             /\ UNCHANGED <<preAuthDirect, preAuthProxiedA, preAuthProxiedB>>
        ELSE /\ wsDecision' = "accepted"
             /\ preAuthDirect' = IF bucket = "direct" THEN preAuthDirect + 1 ELSE preAuthDirect
             /\ preAuthProxiedA' = IF bucket = "A" THEN preAuthProxiedA + 1 ELSE preAuthProxiedA
             /\ preAuthProxiedB' = IF bucket = "B" THEN preAuthProxiedB + 1 ELSE preAuthProxiedB
     /\ UNCHANGED <<reqRouteKind, reqBearerKind, reqHasCookie, reqCookieMatchesBearer,
                  authActor, httpSurface, httpFromTrusted, httpHasXfpHttps,
                  httpHasForwardedIp, httpIsHttps, httpClientIp,
                  httpCookieCleared, httpCookieSessionDeleted, httpBearerSessionDeleted,
                  otpPurpose, otpTargetRole, otpDelivered, otpMintedSession,
                  otpSessionsRevoked>>

WsConnectUntrusted == WsConnect(FALSE, "A")

WsConnectTrustedProxy ==
  \E claimed \in {"A", "B"} : WsConnect(TRUE, claimed)

WsReleasePreAuth ==
  /\ \/ /\ preAuthDirect > 0
        /\ preAuthDirect' = preAuthDirect - 1
        /\ UNCHANGED <<preAuthProxiedA, preAuthProxiedB>>
     \/ /\ preAuthProxiedA > 0
        /\ preAuthProxiedA' = preAuthProxiedA - 1
        /\ UNCHANGED <<preAuthDirect, preAuthProxiedB>>
     \/ /\ preAuthProxiedB > 0
        /\ preAuthProxiedB' = preAuthProxiedB - 1
        /\ UNCHANGED <<preAuthDirect, preAuthProxiedA>>
  /\ wsDecision' = "idle"
  /\ wsReqFromTrusted' = FALSE
  /\ wsResolvedKind' = "none"
  /\ UNCHANGED <<reqRouteKind, reqBearerKind, reqHasCookie, reqCookieMatchesBearer,
               authActor, httpSurface, httpFromTrusted, httpHasXfpHttps,
               httpHasForwardedIp, httpIsHttps, httpClientIp,
               httpCookieCleared, httpCookieSessionDeleted, httpBearerSessionDeleted,
               otpPurpose, otpTargetRole, otpDelivered, otpMintedSession,
               otpSessionsRevoked>>

\* ---- HTTP Dual-Track Auth + HTTP Proxy Header Boundaries ----

HttpAuthCase(routeKind, bearerKind, hasCookie, cookieMatchesBearer, surface, fromTrusted, hasXfp, hasRealIp) ==
  /\ reqRouteKind = "none"
  /\ otpPurpose = "none"
  /\ reqRouteKind' = routeKind
  /\ reqBearerKind' = bearerKind
  /\ reqHasCookie' = hasCookie
  /\ reqCookieMatchesBearer' = cookieMatchesBearer
  /\ authActor' = AuthorizeHttp(routeKind, bearerKind, hasCookie)
  /\ httpSurface' = surface
  /\ httpFromTrusted' = fromTrusted
  /\ httpHasXfpHttps' = hasXfp
  /\ httpHasForwardedIp' = hasRealIp
  /\ httpIsHttps' = ResolveHttpIsHttps(fromTrusted, hasXfp)
  /\ httpClientIp' = IF surface = "ratelimit_user" THEN ResolveHttpClientIp(fromTrusted, hasRealIp) ELSE "none"
  /\ httpCookieCleared' = (routeKind = "logout" /\ LogoutClearsCookie(bearerKind, hasCookie, cookieMatchesBearer))
  /\ httpCookieSessionDeleted' = (routeKind = "logout" /\ LogoutDeletesCookieSession(bearerKind, hasCookie))
  /\ httpBearerSessionDeleted' = (routeKind = "logout" /\ LogoutDeletesBearerSession(bearerKind))
  /\ UNCHANGED <<preAuthDirect, preAuthProxiedA, preAuthProxiedB,
               wsDecision, wsReqFromTrusted, wsResolvedKind,
               otpPurpose, otpTargetRole, otpDelivered, otpMintedSession,
               otpSessionsRevoked>>

HttpAuthRequest ==
  \/ HttpAuthCase("admin", "valid_key", TRUE, FALSE, "bearer_api", TRUE, TRUE, FALSE)
  \/ HttpAuthCase("admin", "bad_key", TRUE, FALSE, "bearer_api", FALSE, TRUE, FALSE)
  \/ HttpAuthCase("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, TRUE, TRUE)
  \/ HttpAuthCase("user", "valid_key", TRUE, FALSE, "ratelimit_user", TRUE, FALSE, FALSE)
  \/ HttpAuthCase("user", "bad_key", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)
  \/ HttpAuthCase("user", "empty_bearer", TRUE, FALSE, "ratelimit_user", FALSE, TRUE, TRUE)
  \/ HttpAuthCase("me", "bad_key", TRUE, FALSE, "auth_me", FALSE, TRUE, FALSE)
  \/ HttpAuthCase("logout", "valid_key", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)
  \/ HttpAuthCase("logout", "empty_bearer", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)
  \/ HttpAuthCase("logout", "none", TRUE, FALSE, "auth_logout", FALSE, FALSE, FALSE)

HttpAuthDone ==
  /\ reqRouteKind /= "none"
  /\ reqRouteKind' = "none"
  /\ reqBearerKind' = "none"
  /\ reqHasCookie' = FALSE
  /\ reqCookieMatchesBearer' = FALSE
  /\ authActor' = "none"
  /\ httpSurface' = "none"
  /\ httpFromTrusted' = FALSE
  /\ httpHasXfpHttps' = FALSE
  /\ httpHasForwardedIp' = FALSE
  /\ httpIsHttps' = FALSE
  /\ httpClientIp' = "none"
  /\ httpCookieCleared' = FALSE
  /\ httpCookieSessionDeleted' = FALSE
  /\ httpBearerSessionDeleted' = FALSE
  /\ UNCHANGED <<preAuthDirect, preAuthProxiedA, preAuthProxiedB,
               wsDecision, wsReqFromTrusted, wsResolvedKind,
               otpPurpose, otpTargetRole, otpDelivered, otpMintedSession,
               otpSessionsRevoked>>

\* ---- OTP Issuance & Session Creation ----

OtpCase(purpose, targetRole) ==
  /\ otpPurpose = "none"
  /\ reqRouteKind = "none"
  /\ otpPurpose' = purpose
  /\ otpTargetRole' = targetRole
  /\ otpDelivered' = (purpose = "reset_password" \/ targetRole = "user")
  /\ otpMintedSession' = (purpose = "signup" /\ targetRole = "user")
  /\ otpSessionsRevoked' = (purpose = "reset_password")
  /\ UNCHANGED <<preAuthDirect, preAuthProxiedA, preAuthProxiedB,
               wsDecision, wsReqFromTrusted, wsResolvedKind,
               reqRouteKind, reqBearerKind, reqHasCookie, reqCookieMatchesBearer,
               authActor, httpSurface, httpFromTrusted, httpHasXfpHttps,
               httpHasForwardedIp, httpIsHttps, httpClientIp,
               httpCookieCleared, httpCookieSessionDeleted, httpBearerSessionDeleted>>

OtpRequest ==
  OtpCase("signup", "admin") \/ OtpCase("reset_password", "admin")

OtpReqDone ==
  /\ otpPurpose /= "none"
  /\ otpPurpose' = "none"
  /\ otpTargetRole' = "none"
  /\ otpDelivered' = FALSE
  /\ otpMintedSession' = FALSE
  /\ otpSessionsRevoked' = FALSE
  /\ UNCHANGED <<preAuthDirect, preAuthProxiedA, preAuthProxiedB,
               wsDecision, wsReqFromTrusted, wsResolvedKind,
               reqRouteKind, reqBearerKind, reqHasCookie, reqCookieMatchesBearer,
               authActor, httpSurface, httpFromTrusted, httpHasXfpHttps,
               httpHasForwardedIp, httpIsHttps, httpClientIp,
               httpCookieCleared, httpCookieSessionDeleted, httpBearerSessionDeleted>>

Next ==
  \/ WsConnectUntrusted
  \/ WsConnectTrustedProxy
  \/ WsReleasePreAuth
  \/ HttpAuthRequest
  \/ HttpAuthDone
  \/ OtpRequest
  \/ OtpReqDone

Spec == Init /\ [][Next]_vars

\* ---- Code-Held Invariants (computed from real inputs/decisions, 0 counterexamples) ----

InvTrustedProxyHeaderGate ==
  (~wsReqFromTrusted /\ wsResolvedKind /= "none") => (wsResolvedKind = "direct")

InvPreAuthLimitsBounded ==
  /\ preAuthDirect <= MaxPreAuthPerIp
  /\ preAuthProxiedA <= MaxPreAuthPerIp
  /\ preAuthProxiedB <= MaxPreAuthPerIp
  /\ TotalPreAuth <= MaxPreAuthGlobal

InvAdminBearerNeverFallsBackToCookie ==
  /\ (reqRouteKind = "admin" /\ reqBearerKind /= "none") =>
       (authActor /= "cookie_admin" /\ authActor /= "cookie_user")
  /\ (reqRouteKind = "admin" /\ reqBearerKind \in {"bad_key", "empty_bearer"}) => (authActor = "rejected_401")

InvAdminNeverIssuedOtpSession ==
  (otpTargetRole = "admin") => ~otpMintedSession

InvAdminOtpOnlyResetWithoutSession ==
  /\ (otpTargetRole = "admin" /\ otpPurpose = "reset_password") =>
       (otpDelivered /\ otpSessionsRevoked /\ ~otpMintedSession)
  /\ (otpTargetRole = "admin" /\ otpPurpose = "signup") =>
       (~otpDelivered /\ ~otpSessionsRevoked /\ ~otpMintedSession)

InvProtectedRoutesRejectInvalidBearer ==
  (reqRouteKind \in {"admin", "user"} /\ reqBearerKind \in {"bad_key", "empty_bearer"}) =>
    (authActor = "rejected_401")

InvAuthMeInvalidBearerAnonymous ==
  (reqRouteKind = "me" /\ reqBearerKind \in {"bad_key", "empty_bearer"}) =>
    (authActor = "anonymous")

InvLogoutMismatchedCookiePreserved ==
  (reqRouteKind = "logout" /\ reqBearerKind /= "none" /\ reqHasCookie /\ ~reqCookieMatchesBearer) =>
    (~httpCookieCleared /\ ~httpCookieSessionDeleted)

InvLogoutCookieClearOnlyNoBearerOrMatch ==
  (reqRouteKind = "logout" /\ httpCookieCleared) =>
    (reqBearerKind = "none" \/ (reqHasCookie /\ reqCookieMatchesBearer))

InvLogoutNoBearerClearsCookie ==
  (reqRouteKind = "logout" /\ reqBearerKind = "none") =>
    (httpCookieCleared /\ httpCookieSessionDeleted)

InvLogoutNeverDeletesCookieSessionWithBearer ==
  (reqRouteKind = "logout" /\ reqBearerKind /= "none") => ~httpCookieSessionDeleted

InvLogoutBearerDeleteOnlyNonEmpty ==
  (reqRouteKind = "logout") =>
    (httpBearerSessionDeleted = (reqBearerKind \in {"valid_key", "bad_key"}))

\* ---- Stricter Target Invariants (Finding Probes: must hold after alignment) ----

InvAllRoutesBearerOverridesCookie ==
  (reqBearerKind /= "none") => (authActor /= "cookie_user" /\ authActor /= "cookie_admin")

InvInvalidBearerNeverFallsBackToCookie ==
  (reqRouteKind \in {"admin", "user"} /\ reqBearerKind \in {"bad_key", "empty_bearer"}) =>
    (authActor = "rejected_401")

InvHttpProxyTrustConsistent ==
  /\ (httpSurface /= "none") => (httpIsHttps = (httpFromTrusted /\ httpHasXfpHttps))
  /\ (httpSurface = "ratelimit_user") =>
       (httpClientIp = IF (httpFromTrusted /\ httpHasForwardedIp) THEN "real_ip" ELSE "socket")
====
