export const title = "开源 gateway-server 限流与鉴权会话状态机 (ZR-7 R3)";

export const colors = {
  idle: "tan",
  ws: "blue",
  limit: "orange",
  auth: "teal",
  finding: "purple",
};

const wsLabel = (v) => {
  const total = v.preAuthDirect + v.preAuthProxiedA + v.preAuthProxiedB;
  if (v.wsDecision === "rejected_1013") return "WS 超限拒连 1013";
  if (total === 0) return "WS 空闲 (0 占用)";
  if (total >= 2) return "WS 全局槽位已满";
  return v.preAuthDirect > 0
    ? "WS 直连占用 (忽略伪造头)"
    : "WS 信任代理占用 (采纳 X-Real-IP)";
};

const authLabel = (v) => {
  if (v.reqRouteKind === "none") return "HTTP 鉴权待命";
  if (v.reqRouteKind === "admin") {
    if (v.authActor === "api_admin") return "Admin Bearer API Key 放行";
    if (v.authActor === "cookie_admin") {
      return v.httpIsHttps
        ? "Admin Cookie 放行 (可信反代 HTTPS)"
        : "Admin Cookie 放行";
    }
    return "Admin 无效/空 Bearer 拒 401";
  }
  if (v.reqRouteKind === "me") {
    if (v.authActor === "bearer_user") return "Auth/me Bearer 放行";
    if (v.authActor === "cookie_user") return "Auth/me Cookie 放行";
    return "Auth/me 无效/空 Bearer 匿名 200 (不回退 Cookie)";
  }
  if (v.reqRouteKind === "logout") {
    if (v.reqBearerKind !== "none") {
      return v.httpCookieCleared
        ? "Auth/logout 匹配 Bearer+Cookie 清理"
        : "Auth/logout 仅处理 Bearer (不清理不匹配 Cookie)";
    }
    return "Auth/logout 无 Bearer 清理 Cookie";
  }
  if (v.authActor === "bearer_user") {
    if (v.httpFromTrusted && !v.httpHasXfpHttps && !v.httpHasForwardedIp) {
      return "User Bearer 放行 (可信反代缺 XFP/转发头 -> 不采信)";
    }
    if (v.httpFromTrusted) return "User Bearer 会话放行 (可信反代真实 IP/HTTPS)";
    return "User Bearer 会话放行 (优先于 Cookie)";
  }
  if (v.authActor === "rejected_401") return "User 无效/空 Bearer 拒 401 (不回退 Cookie)";
  return "User Cookie 放行";
};

const otpLabel = (v) => {
  if (v.otpPurpose === "none") return "OTP 请求待命";
  if (v.otpPurpose === "signup") return "Admin 注册 OTP 拒发 (不发信/不吊销/无会话)";
  return "Admin 重置 OTP 发信、吊销全部会话且无会话 Cookie";
};

export const state = (v) => ({
  WS_限流与代理头门控: wsLabel(v),
  HTTP_Bearer与Cookie鉴权: authLabel(v),
  Admin_OTP_签发门控: otpLabel(v),
});

export const group = (v) => {
  if (v.wsDecision === "rejected_1013") return "limit";
  if (v.reqRouteKind !== "none" || v.otpPurpose !== "none") return "auth";
  if (v.wsDecision !== "idle") return "ws";
  return "idle";
};

export const step = (action, from, to) => {
  switch (action) {
    case "WsConnect":
      if (to.wsDecision === "rejected_1013") {
        return to.wsReqFromTrusted ? "信任代理超限 -> 1013" : "未信对端超限 -> 1013";
      }
      return to.wsReqFromTrusted ? "信任代理建连(采纳 X-Real-IP)" : "未信对端建连(忽略伪造头)";
    case "WsReleasePreAuth":
      return "释放 WS 槽位";
    case "HttpAuthCase":
    case "HttpAuthRequest":
      if (to.reqRouteKind === "admin") {
        if (to.authActor === "api_admin") return "Admin 有效 Bearer";
        if (to.authActor === "cookie_admin") {
          return to.httpIsHttps
            ? "Admin Cookie 鉴权(可信反代 HTTPS)"
            : "Admin Cookie 鉴权";
        }
        return to.reqBearerKind === "empty_bearer" ? "Admin 空 Bearer 拒 401" : "Admin 无效 Bearer 拒 401";
      }
      if (to.reqRouteKind === "user") {
        if (to.authActor === "bearer_user") {
          if (to.httpFromTrusted && !to.httpHasXfpHttps && !to.httpHasForwardedIp) {
            return "User 有效 Bearer (可信反代缺 XFP/转发头 -> 不采信)";
          }
          if (to.httpFromTrusted) return "User 有效 Bearer (可信反代真实 IP/HTTPS)";
          return "User 有效 Bearer 优先于 Cookie";
        }
        if (to.authActor === "rejected_401") {
          return to.reqBearerKind === "empty_bearer"
            ? "User 空 Bearer 拒 401 (不回退 Cookie)"
            : "User 无效 Bearer 拒 401 (不回退 Cookie)";
        }
        return "User Cookie 鉴权";
      }
      if (to.reqRouteKind === "me") {
        return to.authActor === "anonymous" ? "Auth/me 无效/空 Bearer 匿名 200" : "Auth/me 鉴权";
      }
      if (to.reqRouteKind === "logout") {
        if (to.httpCookieCleared) return "Auth/logout 无 Bearer 清理 Cookie";
        return to.reqBearerKind === "empty_bearer"
          ? "Auth/logout 空 Bearer 保留 Cookie"
          : "Auth/logout Bearer 不匹配保留 Cookie";
      }
      return "HTTP 鉴权";
    case "HttpAuthDone":
      return "HTTP 请求完成";
    case "OtpCase":
    case "OtpRequest":
      return to.otpPurpose === "signup"
        ? "Admin 请求注册 OTP 被拒发 (不发信/不吊销/无会话)"
        : "Admin 请求重置密码 OTP (发信/吊销全部会话/无会话)";
    case "OtpReqDone":
      return "OTP 请求完成";
    default:
      return action;
  }
};
