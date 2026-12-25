---- MODULE WorkspaceManagement ----
(***************************************************************************)
(* Subsystem 5: Remote Workspace Management Concurrency & Safety           *)
(*                                                                         *)
(* Faithful abstraction of:                                                *)
(*   - src/relay-workspace.ts (createRelayWorkspaceHandler: edit, delete,  *)
(*       withWorkspaceLock, openLiveWorkspaceTracker, policy.allow gate)   *)
(*   - src/relay-server.ts (handleRelay auth gate, dynamic capabilities)   *)
(*   - src/relay-client.ts (refreshInfo capabilities sync)                 *)
(*   - src/client-data/workspace-manage.ts (computeEditDiff,               *)
(*       applyWorkspaceEditFailure)                                        *)
(*   - src/client/workspace-manage/RemoteWorkspaceModals.tsx (edit/delete  *)
(*       modals, abortInFlightNetwork, disappear close, awaiting remove,   *)
(*       capabilityDropped lock, stale sequence discard)                   *)
(*   - src/merge-streams.ts (remove cascade, shown-gated epoch bump)       *)
(*   - src/intercept.ts (purgeRemovedWorkspaceSessions,                    *)
(*       workspaceSessionRemovalSinks)                                     *)
(***************************************************************************)
EXTENDS Integers, TLC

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
  clientKnowsManage, \* TRUE while handshakeInfo.capabilities has 'workspace/manage'
  sawManageable,     \* TRUE after modal observed manageable capability (wasManageableRef)
  capabilityDropped, \* TRUE after capability flip locked the open modal
  modalMode,         \* "none" | "edit" | "delete"
  sawWorkspace,      \* TRUE after edit modal observed workspace (sawWorkspaceSeqRef)
  editPhase,         \* "idle" | "partial"
  baselineTitle,     \* "old" | "new" (editDraft.baselineTitle)
  clientEnvArg,      \* "none" | "untrusted" (simulates crafted/stale envId on wire)
  renameCount,       \* 0..2 (counts host workspace/rename executions in edit session)
  deletePhase,       \* "confirm" | "deleting" | "awaiting_remove"
  inFlight,          \* "none" | "edit_save" | "delete"
  staleRespPending,  \* TRUE after abort while an earlier request may still settle
  staleApplied,      \* TRUE iff a stale response mutated client state (must stay FALSE)
  lastCloseReason    \* "none" | "disappear" | "edit_done" | "delete_done"

vars == <<
  hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
  hostEnvSource, hostWriteResult, hostWriteAccess,
  wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
  clientKnowsManage, sawManageable, capabilityDropped, modalMode, sawWorkspace,
  editPhase, baselineTitle, clientEnvArg, renameCount, deletePhase, inFlight,
  staleRespPending, staleApplied, lastCloseReason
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
  /\ sawManageable \in BOOLEAN
  /\ capabilityDropped \in BOOLEAN
  /\ modalMode \in {"none", "edit", "delete"}
  /\ sawWorkspace \in BOOLEAN
  /\ editPhase \in {"idle", "partial"}
  /\ baselineTitle \in {"old", "new"}
  /\ clientEnvArg \in {"none", "untrusted"}
  /\ renameCount \in {0, 1, 2}
  /\ deletePhase \in {"confirm", "deleting", "awaiting_remove"}
  /\ inFlight \in {"none", "edit_save", "delete"}
  /\ staleRespPending \in BOOLEAN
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
  /\ sawManageable = FALSE
  /\ capabilityDropped = FALSE
  /\ modalMode = "none"
  /\ sawWorkspace = FALSE
  /\ editPhase = "idle"
  /\ baselineTitle = "old"
  /\ clientEnvArg = "none"
  /\ renameCount = 0
  /\ deletePhase = "confirm"
  /\ inFlight = "none"
  /\ staleRespPending = FALSE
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
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, staleRespPending, staleApplied, lastCloseReason
     >>

\* Host hot-flips allowRemoteWorkspaceManage = FALSE (src/relay-workspace.ts:546-550).
HostDisableManage ==
  /\ hostAccess = "ok"
  /\ hostAccess' = "disabled"
  /\ UNCHANGED <<
       wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, staleRespPending, staleApplied, lastCloseReason
     >>

\* Host revokes device pairing (src/relay-server.ts:1267-1275).
HostRevokeDevice ==
  /\ hostAccess = "ok"
  /\ hostAccess' = "revoked"
  /\ UNCHANGED <<
       wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, staleRespPending, staleApplied, lastCloseReason
     >>

\* refreshInfo() syncs capabilities and locks any open modal (relay-client.ts:1169-1267,
\* RemoteWorkspaceModals.tsx:511-528).
ClientRefreshCapability ==
  /\ clientKnowsManage
  /\ hostAccess /= "ok"
  /\ clientKnowsManage' = FALSE
  /\ IF modalMode /= "none" /\ sawManageable
     THEN /\ capabilityDropped' = TRUE
          /\ sawManageable' = FALSE
          /\ staleRespPending' = (staleRespPending \/ inFlight /= "none")
          /\ inFlight' = "none"
          /\ hostWriteResult' = "none"
          /\ hostWriteAccess' = "none"
          /\ hostEnvSource' = "none"
          /\ clientEnvArg' = "none"
          /\ deletePhase' = IF deletePhase = "deleting" THEN "confirm" ELSE deletePhase
          /\ UNCHANGED lastCloseReason
     ELSE /\ lastCloseReason' = "none"
          /\ UNCHANGED <<capabilityDropped, sawManageable, staleRespPending, inFlight, hostWriteResult, hostWriteAccess, hostEnvSource, clientEnvArg, deletePhase>>
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       modalMode, sawWorkspace, editPhase, baselineTitle,
       renameCount, staleApplied
     >>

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
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, staleRespPending, staleApplied, lastCloseReason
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
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, renameCount,
       deletePhase, inFlight, staleRespPending, staleApplied, lastCloseReason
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
          /\ sawManageable' = FALSE
          /\ capabilityDropped' = FALSE
          /\ editPhase' = "idle"
          /\ baselineTitle' = "old"
          /\ renameCount' = 0
          /\ staleRespPending' = (staleRespPending \/ inFlight /= "none")
          /\ inFlight' = "none"
          /\ lastCloseReason' = "disappear"
     ELSE /\ UNCHANGED <<modalMode, sawWorkspace, sawManageable, capabilityDropped, editPhase, baselineTitle, renameCount, staleRespPending, inFlight, lastCloseReason>>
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
  /\ sawManageable' = TRUE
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
       clientKnowsManage, clientEnvArg, deletePhase, inFlight, staleRespPending, staleApplied
     >>

OpenDeleteModal ==
  /\ modalMode = "none"
  /\ clientHasWs
  /\ wsShown
  /\ clientKnowsManage
  /\ hostTitle = "old"
  /\ hostFolders = "old"
  /\ modalMode' = "delete"
  /\ sawManageable' = TRUE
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
       renameCount, inFlight, staleRespPending, staleApplied
     >>

UserCloseModal ==
  /\ modalMode /= "none"
  /\ (inFlight = "none" \/ capabilityDropped)
  /\ (deletePhase /= "awaiting_remove" \/ capabilityDropped)
  /\ modalMode' = "none"
  /\ sawWorkspace' = FALSE
  /\ sawManageable' = FALSE
  /\ capabilityDropped' = FALSE
  /\ editPhase' = "idle"
  /\ deletePhase' = "confirm"
  /\ baselineTitle' = "old"
  /\ renameCount' = 0
  /\ clientEnvArg' = "none"
  /\ hostEnvSource' = "none"
  /\ hostWriteResult' = "none"
  /\ hostWriteAccess' = "none"
  /\ staleRespPending' = (staleRespPending \/ inFlight /= "none")
  /\ inFlight' = "none"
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
  /\ clientEnvArg' = envArg
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, renameCount, deletePhase,
       staleRespPending, staleApplied, lastCloseReason
     >>

ClientSubmitEditClean == ClientSubmitEdit("none")
ClientSubmitEditUntrustedEnv == ClientSubmitEdit("untrusted")

\* Host executes rename + updateEnvironment atomically per phase (src/relay-workspace.ts:831-1122).
HostAndClientEdit(foldersOk) ==
  /\ inFlight = "edit_save"
  /\ hostWriteAccess' = hostAccess
  /\ clientEnvArg' = "none"
  /\ IF hostAccess = "disabled"
     THEN /\ hostWriteResult' = "rejected_403"
          /\ inFlight' = "none"
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, sawManageable,
               lastCloseReason
             >>
     ELSE IF hostAccess = "revoked"
     THEN /\ hostWriteResult' = "rejected_401"
          /\ inFlight' = "none"
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, sawManageable,
               lastCloseReason
             >>
     ELSE IF ~wsOnHost
     THEN /\ hostWriteResult' = "rejected_404"
          /\ inFlight' = "none"
          /\ UNCHANGED <<
               wsOnHost, hostTitle, hostFolders, hostEnvSource, renameCount,
               editPhase, baselineTitle, modalMode, sawWorkspace, sawManageable,
               lastCloseReason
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
                        /\ sawManageable' = FALSE
                        /\ inFlight' = "none"
                        /\ lastCloseReason' = "edit_done"
                   ELSE /\ hostWriteResult' = "edit_partial"
                        /\ baselineTitle' = "new"
                        /\ editPhase' = "partial"
                        /\ inFlight' = "none"
                        /\ UNCHANGED <<hostFolders, modalMode, sawWorkspace, sawManageable, lastCloseReason>>
          /\ UNCHANGED wsOnHost
  /\ UNCHANGED <<
       hostAccess, wsSession, hostSharesPresent,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, capabilityDropped, deletePhase,
       staleRespPending, staleApplied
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
  /\ deletePhase' = "deleting"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       staleRespPending, staleApplied, lastCloseReason
     >>

\* Host checks active sessions before workspace/delete and unshares on success
\* (src/relay-workspace.ts:1124-1263).
HostAndClientDelete ==
  /\ inFlight = "delete"
  /\ hostWriteAccess' = hostAccess
  /\ IF hostAccess = "disabled"
     THEN /\ hostWriteResult' = "rejected_403"
          /\ deletePhase' = "confirm"
          /\ inFlight' = "none"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent>>
     ELSE IF hostAccess = "revoked"
     THEN /\ hostWriteResult' = "rejected_401"
          /\ deletePhase' = "confirm"
          /\ inFlight' = "none"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent>>
     ELSE IF ~wsOnHost
     THEN /\ hostWriteResult' = "rejected_404"
          /\ deletePhase' = "confirm"
          /\ inFlight' = "none"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent>>
     ELSE IF wsSession = "active"
     THEN /\ hostWriteResult' = "rejected_409"
          /\ deletePhase' = "confirm"
          /\ inFlight' = "none"
          /\ UNCHANGED <<wsOnHost, hostSharesPresent>>
     ELSE /\ hostWriteResult' = "delete_ok"
          /\ wsOnHost' = FALSE
          /\ hostSharesPresent' = FALSE
          /\ deletePhase' = "awaiting_remove"
          /\ inFlight' = "none"
  /\ UNCHANGED <<
       hostAccess, wsSession, hostTitle, hostFolders, hostEnvSource,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       staleRespPending, staleApplied, lastCloseReason
     >>

\* Client closes delete modal only once workspace/follow remove drops workspace
\* (RemoteWorkspaceModals.tsx:574-579).
ClientCloseAfterDeleteFollow ==
  /\ modalMode = "delete"
  /\ deletePhase = "awaiting_remove"
  /\ ~clientHasWs
  /\ modalMode' = "none"
  /\ deletePhase' = "confirm"
  /\ sawManageable' = FALSE
  /\ capabilityDropped' = FALSE
  /\ lastCloseReason' = "delete_done"
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawWorkspace, editPhase, baselineTitle, clientEnvArg,
       renameCount, inFlight, staleRespPending, staleApplied
     >>

\* ---- Stale Response Arrival (I-REV-3) ----

\* Late response from an aborted request arrives and is discarded by seq/abort guard
\* (RemoteWorkspaceModals.tsx:783,818).
DiscardStaleResponse ==
  /\ staleRespPending
  /\ staleRespPending' = FALSE
  /\ UNCHANGED <<
       hostAccess, wsOnHost, wsSession, hostSharesPresent, hostTitle, hostFolders,
       hostEnvSource, hostWriteResult, hostWriteAccess,
       wsShown, clientHasWs, clientMapsDirty, removedEpoch, wasShownAtRemove,
       clientKnowsManage, sawManageable, capabilityDropped, modalMode,
       sawWorkspace, editPhase, baselineTitle, clientEnvArg, renameCount,
       deletePhase, inFlight, staleApplied, lastCloseReason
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
  \/ DiscardStaleResponse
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
  /\ (sawManageable /\ ~clientKnowsManage /\ modalMode /= "none") => (capabilityDropped /\ inFlight = "none")

InvStaleResponseDiscarded ==
  ~staleApplied
====