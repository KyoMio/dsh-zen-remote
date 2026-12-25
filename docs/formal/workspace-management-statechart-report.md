# WorkspaceManagement

TLC reached 375 states and 1153 steps. The chart draws 17 states and 42 arrows.
The chart does not draw 90 steps that stay in one chart state.
The view hides 165 steps, so the chart does not draw them.
The step 删除成功并清分享 -> 等移除 changes 宿主权限与工作区 and 弹窗操作状态机 at the same time.
The step 远端移除 -> 中止并关编辑窗 changes 弹窗操作状态机 and 客户端投影与缓存 at the same time.

## Rules that hold
TypeOK, InvEditRetryNeverRepeatsRename, InvHostResolvesEnvironment, InvPartialFailurePreservesTitle, InvDisappearAbortsAndCloses, InvActiveSessionBlocksDelete, InvNoGhostRowAfterDeleteClose, InvDeletePurgesClientMaps, InvHiddenRemoveNeverBumpsEpoch, InvRevokedOrDisabledBlocksWrite, InvStaleResponseDiscarded, NoDeadlock
