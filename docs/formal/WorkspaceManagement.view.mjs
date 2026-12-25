export const title = "远程工作区管理并发安全状态机 (两阶段编辑 / 删除守卫 / 热关撤权)";

export const colors = {
  ready: "teal",
  busy: "blue",
  partial: "orange",
  blocked: "yellow",
  removed: "tan",
};

const hostLabel = (v) => {
  if (!v.wsOnHost) return "宿主工作区已删除 (分享已清)";
  if (v.hostAccess === "disabled") return "宿主已关管理 (拒 403)";
  if (v.hostAccess === "revoked") return "宿主已吊销设备 (拒 401)";
  return v.wsSession === "active" ? "宿主可用 (活跃会话禁删)" : "宿主可用 (空闲)";
};

const modalLabel = (v) => {
  if (v.modalMode === "none") return "弹窗关闭";
  if (v.capabilityDropped) return "能力失效已锁定";
  if (v.modalMode === "edit") {
    if (v.inFlight === "edit_save") return "编辑提交中";
    return v.editPhase === "partial" ? "编辑部分失败 (已改名)" : "编辑待保存";
  }
  if (v.deletePhase === "deleting") return "删除请求中";
  if (v.deletePhase === "awaiting_remove") return "删除待同步移除";
  return "删除确认中";
};

const streamLabel = (v) => {
  if (v.clientHasWs) {
    return v.wsShown ? "已展示 (缓存活跃)" : "未展示 (仅在缓存)";
  }
  return v.removedEpoch > 0
    ? "已移除并清缓存 (已增纪元)"
    : "已移除并清缓存 (未增纪元)";
};

export const state = (v) => ({
  宿主权限与工作区: hostLabel(v),
  弹窗操作状态机: modalLabel(v),
  客户端投影与缓存: streamLabel(v),
});

export const group = (v) => {
  if (v.capabilityDropped || v.hostAccess !== "ok") return "blocked";
  if (v.editPhase === "partial" || v.hostWriteResult === "rejected_409") return "partial";
  if (v.inFlight !== "none" || v.deletePhase === "awaiting_remove") return "busy";
  if (!v.wsOnHost || !v.clientHasWs) return "removed";
  return "ready";
};

export const step = (action, from, to) => {
  switch (action) {
    case "HostSessionToggle":
      return to.wsSession === "active" ? "会话进入活跃" : "会话回到空闲";
    case "HostDisableManage":
      return "热关闭远程管理";
    case "HostRevokeDevice":
      return "吊销设备配对";
    case "ClientRefreshCapability":
    case "ClientObserveRevocation":
      return to.capabilityDropped ? "失能(刷新200)/吊销(断流401) -> 锁定并中止" : null;
    case "ClientShowWorkspace":
      return "首次展示工作区";
    case "HostExternalRemove":
      return "外部删除工作区";
    case "ClientFollowRemove":
      if (from.modalMode === "edit" && to.modalMode === "none") {
        return "远端移除 -> 中止并关编辑窗";
      }
      return to.removedEpoch > 0 ? "移除并清缓存 (递增纪元)" : "移除未展示项并清缓存 (不增纪元)";
    case "OpenEditModal":
      return "打开编辑弹窗";
    case "OpenDeleteModal":
      return "打开删除弹窗";
    case "UserCloseModal":
      return "用户关闭弹窗";
    case "ClientSubmitEditClean":
    case "ClientSubmitEditUntrustedEnv":
    case "ClientSubmitEdit":
      return from.editPhase === "partial" ? "仅重试更新目录" : "提交编辑";
    case "EditSucceeds":
    case "EditFoldersFailPartial":
    case "HostAndClientEdit":
      if (to.hostWriteResult === "edit_ok") return "编辑成功并关闭";
      if (to.hostWriteResult === "edit_partial") return "改名成功 / 目录失败";
      if (to.hostWriteResult === "rejected_401") return "宿主拒 401 -> 感知吊销并锁定";
      if (to.hostWriteResult === "rejected_403" || to.hostWriteResult === "rejected_404") return "宿主拒绝 (403/404)";
      return "编辑返回";
    case "ClientSubmitDelete":
      return "确认发起删除";
    case "HostAndClientDelete":
      if (to.hostWriteResult === "delete_ok") return "删除成功并清分享 -> 等移除";
      if (to.hostWriteResult === "rejected_409") return "活跃会话拒 409";
      if (to.hostWriteResult === "rejected_401") return "宿主拒 401 -> 感知吊销并锁定";
      if (to.hostWriteResult === "rejected_403" || to.hostWriteResult === "rejected_404") return "宿主拒绝 (403/404)";
      return "删除返回";
    case "ClientCloseAfterDeleteFollow":
      return "移除已同步 -> 关闭删除窗";
    case "SettleLateResponse":
    case "QuiescentDone":
      return null;
    default:
      return action;
  }
};
