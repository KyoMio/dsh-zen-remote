---- MODULE WorkspaceManagement ----
(***************************************************************************)
(* Subsystem 5: Remote Workspace Management Concurrency & Safety           *)
(*                                                                         *)
(* Faithful abstraction of:                                                *)
(*   - src/relay-workspace.ts (createRelayWorkspaceHandler: edit, delete,  *)
(*       withWorkspaceLock, openLiveWorkspaceTracker, policy.allow gate)   *)
(*   - src/relay-server.ts (handleRelay auth gate, live getPolicy)         *)
(*   - src/relay/control-routes.ts (dynamic capabilities)                  *)
(*   - src/relay-client.ts (refreshInfo 200 OK capability sync vs          *)
(*       401 unpaired revocation in failureOf/exchange)                    *)
(*   - src/client-data/workspace-manage.ts (computeEditDiff,               *)
(*       applyWorkspaceEditFailure, canManageRemoteServer)                 *)
(*   - src/client/workspace-manage/RemoteWorkspaceModals.tsx (edit/delete  *)
(*       modals, abortInFlightNetwork, disappear close, awaiting remove,   *)
(*       capabilityDropped lock, reqSeq/actionSeq/abort guard)             *)
(*   - src/merge-streams.ts (remove cascade, shown-gated epoch bump)       *)
(*   - src/intercept.ts (purgeRemovedWorkspaceSessions,                    *)
(*       workspaceSessionRemovalSinks)                                     *)
(***************************************************************************)
EXTENDS Integers, TLC

MaxGen == 1
NextGen(g) == IF g < MaxGen THEN g + 1 ELSE g

VARIABLES
  \* ---- Host & Capability State ----
  hostAccess,        \* "ok" | "disabled" | "revoked"
  wsOnHost,          \* TRUE until workspace/delete or external removal deletes it
  wsSession,         \* "idle" | "active" (workspace session activity on host)
  hostSharesPresent, \* TRUE while host shareStore holds a session of this workspace
  hostTitle,         \* "old" | "new"
  hostFolders,       \* "old" | "new"
  hostEnvSource,     \* "none" | "from_workspace" | "from_client"
  hostWriteResult,   \* "none" | "edit_ok" | "edit_partial" | "delete_ok"
                     \*   | "rejected_403" | "rejected_401" | "rejected_409" | "rejected_404"
  hostWriteAccess,   \* hostAccess observed at the last host write attempt

  \* ---- Client Stream Projection (merge-streams.ts + intercept.ts) ----
  wsShown,           \* TRUE once forwarded to UI (merge-streams `shown` map)
  clientHasWs,       \* TRUE while workspace is present in client projection
  clientMapsDirty,   \* TRUE while client tracks cached entries for this workspace
  removedEpoch,      \* 0 = unbumped, 1 = bumped by emitRemove
  wasShownAtRemove,  \* "none" | "shown" | "hidden" (wsShown when remove arrived)

  \* ---- Client Capability & Modal State (RemoteWorkspaceModals.tsx) ----
  clientKnowsManage, \* TRUE while client is online and capabilities has 'workspace/manage'
  openedManageable,  \* TRUE from OpenEditModal/OpenDeleteModal until modal closes
  capabilityDropped, \* TRUE after capability drop or revocation locked the open modal
  modalMode,         \* "none" | "edit" | "delete"
  sawWorkspace,      \* TRUE after edit modal observed workspace (sawWorkspaceSeqRef)
  editPhase,         \* "idle" | "partial"
  baselineTitle,     \* "old" | "new" (editDraft.baselineTitle)
  clientEnvArg,      \* "none" | "untrusted" (simulates crafted/stale envId on wire)
  renameCount,       \* 0..2 (counts host workspace/rename executions in edit session)
  deletePhase,       \* "confirm" | "deleting" | "awaiting_remove"
  inFlight,          \* "none" | "edit_save" | "delete"
  currentGen,        \* 0..MaxGen (bounded request/action generation counter)
  inFlightGen,       \* 0..MaxGen (generation captured at request start)
  inFlightAborted,   \* BOOLEAN (controller.signal.aborted for active in-flight op)
  staleRespPending,  \* TRUE after abort while an earlier request may still settle
  staleGen,          \* 0..MaxGen (generation captured on aborted request)
  staleAborted,      \* BOOLEAN (aborted flag captured on aborted request)
  staleApplied,      \* TRUE iff a stale response passed guard and mutated client state
  lastCloseReason    \* "none" | "disappear" | "edit_done" | "delete_done"

vars == <<
  hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
  hostEnvSource, hostWriteResult, hostWriteAccess,
  wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
  clientKnowsManage, openedManageable, capabilityDropped, modalMode, sawWorkspace,
  editPhase, baselineTitle, clientEnvArg, renameCount, deletePhase, inFlight,
  currentGen, inFlightGen, inFlightAborted, staleRespPending, staleGen, staleAborted,
  staleApplied, lastCloseReason
>>

TypeOK ==
  /\ hostAccess \in {"ok", "disabled", "revoked"}
  /\ wsOnHost \in BOOLEAN
  /\ wsSession \in {"idle", "active"}
  /\ hostSharesPresent \in BOOLEAN
  /\ hostTitle \in {"old", "new"}
  /\ hostFolders \in {"old", "new"}
  /\ hostEnvSource \in {"none", "from_workspace", "from_client"}
  /\ hostWriteResult \in {
       "none", "edit_ok", "edit_partial", "delete_ok",
       "rejected_403", "rejected_401", "rejected_409", "rejected_404"
     }
  /\ hostWriteAccess \in {"none", "ok", "disabled", "revoked"}
  /\ wsShown \in BOOLEAN
  /\ clientHasWs \in BOOLEAN
  /\ clientMapsDirty \in BOOLEAN
  /\ removedEpoch \in {0, 1}
  /\ wasShownAtRemove \in {"none", "shown", "hidden"}
  /\ clientKnowsManage \in BOOLEAN
  /\ openedManageable \in BOOLEAN
  /\ capabilityDropped \in BOOLEAN
  /\ modalMode \in {"none", "edit", "delete"}
  /\ sawWorkspace \in BOOLEAN
  /\ editPhase \in {"idle", "partial"}
  /\ baselineTitle \in {"old", "new"}
  /\ clientEnvArg \in {"none", "untrusted"}
  /\ renameCount \in {0, 1, 2}
  /\ deletePhase \in {"confirm", "deleting", "awaiting_remove"}
  /\ inFlight \in {"none", "edit_save", "delete"}
  /\ currentGen \in 0..MaxGen
  /\ inFlightGen \in 0..MaxGen
  /\ inFlightAborted \in BOOLEAN
  /\ staleRespPending \in BOOLEAN
  /\ staleGen \in 0..MaxGen
  /\ staleAborted \in BOOLEAN
  /\ staleApplied \in BOOLEAN
  /\ lastCloseReason \in {"none", "disappear", "edit_done", "delete_done"}

Init ==
  /\ hostAccess = "ok"
  /\ wsOnHost = TRUE
  /\ wsSession = "idle"
  /\ hostSharesPresent = TRUE
  /\ hostTitle = "old"
  /\ hostFolders = "old"
  /\ hostEnvSource = "none"
  /\ hostWriteResult = "none"
  /\ hostWriteAccess = "none"
  /\ wsShown = FALSE
  /\ clientHasWs = TRUE
  /\ clientMapsDirty = TRUE
  /\ removedEpoch = 0
  /\ wasShownAtRemove = "none"
  /\ clientKnowsManage = TRUE
  /\ openedManageable = FALSE
  /\ capabilityDropped = FALSE
  /\ modalMode = "none"
  /\ sawWorkspace = FALSE
  /\ editPhase = "idle"
  /\ baselineTitle = "old"
  /\ clientEnvArg = "none"
  /\ renameCount = 0
  /\ deletePhase = "confirm"
  /\ inFlight = "none"
  /\ currentGen = 0
  /\ inFlightGen = 0
  /\ inFlightAborted = FALSE
  /\ staleRespPending = FALSE
  /\ staleGen = 0
  /\ staleAborted = FALSE
  /\ staleApplied = FALSE
  /\ lastCloseReason = "none"

\* ---- Host Environment & Capability Flips ----

\* Toggle workspace session between idle and active while workspace lives on host.
HostSessionToggle ==
  /\ wsOnHost
  /\ hostAccess = "ok"
  /\ inFlight = "none"
  /\ modalMode = "delete"
  /\ deletePhase = "confirm"
  /\ wsSession' = IF wsSession = "idle" THEN "active" ELSE "idle"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* Host hot-flips allowRemoteWorkspaceManage = FALSE (src/relay-workspace.ts:546-550).
HostDisableManage ==
  /\ hostAccess = "ok"
  /\ hostAccess' = "disabled"
  /\ UNCHANGED <<
       wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* Host revokes device pairing (lan-gate-server.cjs:1807-1816, killDeviceSockets:1585-1590).
HostRevokeDevice ==
  /\ hostAccess = "ok"
  /\ hostAccess' = "revoked"
  /\ UNCHANGED <<
       wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* Shared client lock + abort transition when capability drops or device is revoked
\* (RemoteWorkspaceModals.tsx:239-248, 511-528). openedManageable is preserved until modal closes.
DropManageAndAbortIfOpen ==
  /\ clientKnowsManage' = FALSE
  /\ IF modalMode /= "none" /\ openedManageable
     THEN /\ capabilityDropped' = TRUE
          /\ IF inFlight /= "none"
             THEN /\ staleRespPending' = TRUE
                  /\ staleGen' = inFlightGen
                  /\ staleAborted' = TRUE
                  /\ currentGen' = NextGen(currentGen)
                  /\ inFlight' = "none"
                  /\ inFlightGen' = 0
                  /\ inFlightAborted' = FALSE
             ELSE UNCHANGED <<
                    staleRespPending, staleGen, staleAborted, currentGen,
                    inFlight, inFlightGen, inFlightAborted
                  >>
          /\ hostWriteResult' = "none"
          /\ hostWriteAccess' = "none"
          /\ hostEnvSource' = "none"
          /\ clientEnvArg' = "none"
          /\ deletePhase' = IF deletePhase = "deleting" THEN "confirm" ELSE deletePhase
          /\ UNCHANGED lastCloseReason
     ELSE /\ lastCloseReason' = "none"
          /\ UNCHANGED <<
               capabilityDropped, staleRespPending, staleGen, staleAborted,
               currentGen, inFlight, inFlightGen, inFlightAborted,
               hostWriteResult, hostWriteAccess, hostEnvSource, clientEnvArg,
               deletePhase
             >>
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       modalMode, sawWorkspace, openedManageable, editPhase, baselineTitle,
       renameCount, staleApplied
     >>

\* refreshInfo() receives HTTP 200 OK with updated capabilities missing 'workspace/manage'
\* (src/relay-client.ts:1185-1267). Does NOT fire on 401 (returns early at line 1189).
ClientRefreshCapability ==
  /\ clientKnowsManage
  /\ hostAccess = "disabled"
  /\ DropManageAndAbortIfOpen

\* Existing WS/SSE stream termination (killDeviceSockets) or a normal relay RPC returning
\* 401 unpaired transitions RelayClient state to 'revoked' (src/relay-client.ts:1363-1369,
\* 1963-1968), making canManageRemoteServer() return FALSE (workspace-manage.ts:59-64).
ClientObserveRevocation ==
  /\ clientKnowsManage
  /\ hostAccess = "revoked"
  /\ DropManageAndAbortIfOpen

\* ---- Client Stream Projection & Removal Cascade ----

\* merge-streams forwards workspace to UI, populating `shown` (merge-streams.ts:391-405).
ClientShowWorkspace ==
  /\ clientHasWs
  /\ ~wsShown
  /\ hostAccess = "ok"
  /\ wsShown' = TRUE
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* External removal on host while idle (e.g. local desktop deleted workspace).
HostExternalRemove ==
  /\ wsOnHost
  /\ wsSession = "idle"
  /\ inFlight = "none"
  /\ wsOnHost' = FALSE
  /\ hostSharesPresent' = FALSE
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ hostEnvSource' = "none"
  /\ clientEnvArg' = "none"
  /\ UNCHANGED <<
       hostAccess, wsSession, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* merge-streams processes workspace/follow `remove` (merge-streams.ts:743-810,
\* intercept.ts:4703-4797) and edit modal reacts by aborting & closing (RemoteWorkspaceModals.tsx:566-569).
ClientFollowRemove ==
  /\ ~wsOnHost
  /\ clientHasWs
  /\ clientHasWs' = FALSE
  /\ clientMapsDirty' = FALSE
  /\ wasShownAtRemove' = IF wsShown THEN "shown" ELSE "hidden"
  /\ removedEpoch' = IF wsShown THEN 1 ELSE 0
  /\ wsShown' = FALSE
  /\ IF modalMode = "edit" /\ sawWorkspace
     THEN /\ modalMode' = "none"
          /\ sawWorkspace' = FALSE
          /\ openedManageable' = FALSE
          /\ capabilityDropped' = FALSE
          /\ editPhase' = "idle"
          /\ baselineTitle' = "old"
          /\ renameCount' = 0
          /\ currentGen' = NextGen(currentGen)
          /\ IF inFlight /= "none"
             THEN /\ staleRespPending' = TRUE
                  /\ staleGen' = inFlightGen
                  /\ staleAborted' = TRUE
                  /\ inFlight' = "none"
                  /\ inFlightGen' = 0
                  /\ inFlightAborted' = FALSE
             ELSE UNCHANGED <<
                    staleRespPending, staleGen, staleAborted,
                    inFlight, inFlightGen, inFlightAborted
                  >>
          /\ lastCloseReason' = "disappear"
     ELSE UNCHANGED <<
            modalMode, sawWorkspace, openedManageable, capabilityDropped,
            editPhase, baselineTitle, renameCount, currentGen,
            staleRespPending, staleGen, staleAborted,
            inFlight, inFlightGen, inFlightAborted, lastCloseReason
          >>
  /\ hostTitle' = "old"
  /\ hostFolders' = "old"
  /\ hostEnvSource' = "none"
  /\ clientEnvArg' = "none"
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent,
       clientKnowsManage, deletePhase, staleApplied
     >>

\* ---- Open Edit / Delete Modals ----

OpenEditModal ==
  /\ modalMode = "none"
  /\ clientHasWs
  /\ wsShown
  /\ clientKnowsManage
  /\ wsSession = "idle"
  /\ hostFolders = "old"
  /\ modalMode' = "edit"
  /\ sawWorkspace' = TRUE
  /\ openedManageable' = TRUE
  /\ capabilityDropped' = FALSE
  /\ editPhase' = "idle"
  /\ baselineTitle' = hostTitle
  /\ renameCount' = 0
  /\ hostEnvSource' = "none"
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ lastCloseReason' = "none"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, clientEnvArg, deletePhase, inFlight,
       currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied
     >>

OpenDeleteModal ==
  /\ modalMode = "none"
  /\ clientHasWs
  /\ wsShown
  /\ clientKnowsManage
  /\ hostTitle = "old"
  /\ hostFolders = "old"
  /\ modalMode' = "delete"
  /\ openedManageable' = TRUE
  /\ capabilityDropped' = FALSE
  /\ deletePhase' = "confirm"
  /\ hostEnvSource' = "none"
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ lastCloseReason' = "none"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawWorkspace, editPhase, baselineTitle, clientEnvArg,
       renameCount, inFlight, currentGen, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied
     >>

UserCloseModal ==
  /\ modalMode /= "none"
  /\ (inFlight = "none" \/ capabilityDropped)
  /\ (deletePhase /= "awaiting_remove" \/ capabilityDropped)
  /\ modalMode' = "none"
  /\ sawWorkspace' = FALSE
  /\ openedManageable' = FALSE
  /\ capabilityDropped' = FALSE
  /\ editPhase' = "idle"
  /\ deletePhase' = "confirm"
  /\ baselineTitle' = "old"
  /\ renameCount' = 0
  /\ clientEnvArg' = "none"
  /\ hostEnvSource' = "none"
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ currentGen' = NextGen(currentGen)
  /\ IF inFlight /= "none"
     THEN /\ staleRespPending' = TRUE
          /\ staleGen' = inFlightGen
          /\ staleAborted' = TRUE
          /\ inFlight' = "none"
          /\ inFlightGen' = 0
          /\ inFlightAborted' = FALSE
     ELSE UNCHANGED <<
            staleRespPending, staleGen, staleAborted,
            inFlight, inFlightGen, inFlightAborted
          >>
  /\ lastCloseReason' = "none"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, staleApplied
     >>

\* ---- Two-Phase Edit Save (I-EDIT-1..3) ----

ClientSubmitEdit(envArg) ==
  /\ modalMode = "edit"
  /\ clientHasWs
  /\ clientKnowsManage
  /\ ~capabilityDropped
  /\ inFlight = "none"
  /\ hostFolders = "old"
  /\ inFlight' = "edit_save"
  /\ inFlightGen' = currentGen
  /\ inFlightAborted' = FALSE
  /\ clientEnvArg' = envArg
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, renameCount, deletePhase,
       currentGen, staleRespPending, staleGen, staleAborted, staleApplied,
       lastCloseReason
     >>

ClientSubmitEditClean == ClientSubmitEdit("none")
\* Bound the crafted environmentId probe to the initial healthy edit slot so the full graph
\* stays inside the 500-state statechart budget while still interleaving disable/revoke/remove.
ClientSubmitEditUntrustedEnv ==
  /\ editPhase = "idle"
  /\ currentGen = 0
  /\ wsOnHost
  /\ hostAccess = "ok"
  /\ ClientSubmitEdit("untrusted")

\* Host executes rename + updateEnvironment atomically per phase (src/relay-workspace.ts:831-1122).
\* On hostAccess = "revoked", gateway returns 401 unpaired (zero host writes) and client
\* transitions to revoked via failureOf/exchange (src/relay-client.ts:1363-1369, 1963-1968).
HostAndClientEdit(foldersOk) ==
  /\ inFlight = "edit_save"
  /\ hostWriteAccess' = hostAccess
  /\ clientEnvArg' = "none"
  /\ inFlight' = "none"
  /\ inFlightGen' = 0
  /\ inFlightAborted' = FALSE
  /\ IF hostAccess = "disabled"
     THEN /\ hostWriteResult' = "rejected_403"
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, openedManageable,
               clientKnowsManage, capabilityDropped, currentGen, lastCloseReason
             >>
     ELSE IF hostAccess = "revoked"
     THEN /\ hostWriteResult' = "rejected_401"
          /\ clientKnowsManage' = FALSE
          /\ capabilityDropped' = IF modalMode /= "none" /\ openedManageable
                                  THEN TRUE
                                  ELSE capabilityDropped
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, openedManageable,
               currentGen, lastCloseReason
             >>
     ELSE IF ~wsOnHost
     THEN /\ hostWriteResult' = "rejected_404"
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, openedManageable,
               clientKnowsManage, capabilityDropped, currentGen, lastCloseReason
             >>
     ELSE /\ hostEnvSource' = "from_workspace"
          /\ LET needRename == baselineTitle /= "new"
             IN /\ hostTitle' = IF needRename THEN "new" ELSE hostTitle
                /\ renameCount' = IF needRename THEN renameCount + 1 ELSE renameCount
                /\ IF foldersOk
                   THEN /\ hostFolders' = "new"
                        /\ hostWriteResult' = "edit_ok"
                        /\ baselineTitle' = "new"
                        /\ editPhase' = "idle"
                        /\ modalMode' = "none"
                        /\ sawWorkspace' = FALSE
                        /\ openedManageable' = FALSE
                        /\ currentGen' = NextGen(currentGen)
                        /\ lastCloseReason' = "edit_done"
                   ELSE /\ hostWriteResult' = "edit_partial"
                        /\ baselineTitle' = "new"
                        /\ editPhase' = "partial"
                        /\ UNCHANGED <<
                             hostFolders, modalMode, sawWorkspace,
                             openedManageable, currentGen, lastCloseReason
                           >>
          /\ UNCHANGED <<wsOnHost, clientKnowsManage, capabilityDropped>>
  /\ UNCHANGED <<
       hostAccess, wsSession, hostSharesPresent,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       deletePhase, staleRespPending, staleGen, staleAborted, staleApplied
     >>

EditSucceeds == HostAndClientEdit(TRUE)
EditFoldersFailPartial == HostAndClientEdit(FALSE)

\* ---- Delete Guard & Client Cascade (I-DEL-1..3) ----

ClientSubmitDelete ==
  /\ modalMode = "delete"
  /\ deletePhase = "confirm"
  /\ clientHasWs
  /\ clientKnowsManage
  /\ ~capabilityDropped
  /\ inFlight = "none"
  /\ inFlight' = "delete"
  /\ inFlightGen' = currentGen
  /\ inFlightAborted' = FALSE
  /\ deletePhase' = "deleting"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       currentGen, staleRespPending, staleGen, staleAborted, staleApplied,
       lastCloseReason
     >>

\* Host checks active sessions before workspace/delete and unshares on success
\* (src/relay-workspace.ts:1124-1263).
HostAndClientDelete ==
  /\ inFlight = "delete"
  /\ hostWriteAccess' = hostAccess
  /\ inFlight' = "none"
  /\ inFlightGen' = 0
  /\ inFlightAborted' = FALSE
  /\ IF hostAccess = "disabled"
     THEN /\ hostWriteResult' = "rejected_403"
          /\ deletePhase' = "confirm"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent, clientKnowsManage, capabilityDropped>>
     ELSE IF hostAccess = "revoked"
     THEN /\ hostWriteResult' = "rejected_401"
          /\ deletePhase' = "confirm"
          /\ clientKnowsManage' = FALSE
          /\ capabilityDropped' = IF modalMode /= "none" /\ openedManageable
                                  THEN TRUE
                                  ELSE capabilityDropped
          /\ UNCHANGED <<wsOnHost, hostSharesPresent>>
     ELSE IF ~wsOnHost
     THEN /\ hostWriteResult' = "rejected_404"
          /\ deletePhase' = "confirm"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent, clientKnowsManage, capabilityDropped>>
     ELSE IF wsSession = "active"
     THEN /\ hostWriteResult' = "rejected_409"
          /\ deletePhase' = "confirm"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent, clientKnowsManage, capabilityDropped>>
     ELSE /\ hostWriteResult' = "delete_ok"
          /\ wsOnHost' = FALSE
          /\ hostSharesPresent' = FALSE
          /\ deletePhase' = "awaiting_remove"
          /\ UNCHANGED <<clientKnowsManage, capabilityDropped>>
  /\ UNCHANGED <<
       hostAccess, wsSession, hostTitle, hostFolders, hostEnvSource,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       openedManageable, modalMode, sawWorkspace, editPhase, baselineTitle,
       clientEnvArg, renameCount, currentGen,
       staleRespPending, staleGen, staleAborted, staleApplied, lastCloseReason
     >>

\* Client closes delete modal only once workspace/follow remove drops workspace
\* (RemoteWorkspaceModals.tsx:574-579).
ClientCloseAfterDeleteFollow ==
  /\ modalMode = "delete"
  /\ deletePhase = "awaiting_remove"
  /\ ~clientHasWs
  /\ modalMode' = "none"
  /\ deletePhase' = "confirm"
  /\ openedManageable' = FALSE
  /\ capabilityDropped' = FALSE
  /\ currentGen' = NextGen(currentGen)
  /\ lastCloseReason' = "delete_done"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawWorkspace, editPhase, baselineTitle, clientEnvArg,
       renameCount, inFlight, inFlightGen, inFlightAborted,
       staleRespPending, staleGen, staleAborted, staleApplied
     >>

\* ---- Stale Response Arrival (I-REV-3) ----

\* Late response from an aborted request arrives and is evaluated against
\* reqSeq/actionSeq/signal.aborted guard (RemoteWorkspaceModals.tsx:783, 818).
SettleLateResponse ==
  /\ staleRespPending
  /\ LET guardPasses == (staleGen = currentGen /\ ~staleAborted)
     IN /\ staleRespPending' = FALSE
        /\ staleGen' = 0
        /\ staleAborted' = FALSE
        /\ staleApplied' = IF guardPasses THEN TRUE ELSE staleApplied
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, openedManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, currentGen, inFlightGen, inFlightAborted,
       lastCloseReason
     >>

\* Quiescent end-state self-loop to avoid spurious deadlock on terminal configs.
QuiescentDone ==
  /\ inFlight = "none"
  /\ ~staleRespPending
  /\ (
       (~wsOnHost /\ ~clientHasWs /\ deletePhase /= "awaiting_remove")
       \/ (hostAccess /= "ok" /\ ~clientKnowsManage)
     )
  /\ UNCHANGED vars

Next ==
  \/ HostSessionToggle
  \/ HostDisableManage
  \/ HostRevokeDevice
  \/ ClientRefreshCapability
  \/ ClientObserveRevocation
  \/ ClientShowWorkspace
  \/ HostExternalRemove
  \/ ClientFollowRemove
  \/ OpenEditModal
  \/ OpenDeleteModal
  \/ UserCloseModal
  \/ ClientSubmitEditClean
  \/ ClientSubmitEditUntrustedEnv
  \/ EditSucceeds
  \/ EditFoldersFailPartial
  \/ ClientSubmitDelete
  \/ HostAndClientDelete
  \/ ClientCloseAfterDeleteFollow
  \/ SettleLateResponse
  \/ QuiescentDone

Spec == Init /\ [][Next]_vars

\* ---- Domain Invariants ----

InvEditRetryNeverRepeatsRename ==
  /\ renameCount <= 1
  /\ (editPhase = "partial" => baselineTitle = "new")

InvHostResolvesEnvironment ==
  hostEnvSource /= "from_client"

InvPartialFailurePreservesTitle ==
  (editPhase = "partial") => (hostTitle = "new" /\ baselineTitle = "new" /\ hostFolders = "old")

InvDisappearAbortsAndCloses ==
  (~clientHasWs) => (modalMode /= "edit" /\ inFlight /= "edit_save")

InvActiveSessionBlocksDelete ==
  /\ (~wsOnHost) => (wsSession /= "active")
  /\ (hostWriteResult = "rejected_409") => (wsOnHost /\ hostSharesPresent)

InvNoGhostRowAfterDeleteClose ==
  /\ (lastCloseReason = "delete_done") => ~clientHasWs
  /\ (deletePhase = "awaiting_remove") => (modalMode = "delete")

InvDeletePurgesClientMaps ==
  (~clientHasWs) => ~clientMapsDirty

InvHiddenRemoveNeverBumpsEpoch ==
  (removedEpoch > 0) => (wasShownAtRemove = "shown")

InvRevokedOrDisabledBlocksWrite ==
  /\ (hostWriteResult \in {"edit_ok", "edit_partial", "delete_ok"}) => (hostWriteAccess = "ok")
  /\ (hostWriteResult = "delete_ok") => ~hostSharesPresent
  /\ (modalMode /= "none" /\ openedManageable /\ ~clientKnowsManage) => (capabilityDropped /\ inFlight = "none")

InvStaleResponseDiscarded ==
  ~staleApplied
====
