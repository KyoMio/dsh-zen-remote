// 控制台应用壳（PG-6b）：登录/注册 + 顶栏 + 网络视图 / 网关管理视图。
// App 是唯一与 ConsoleClient 对话的地方：REST 动作完成后刷新 networks /
// topology 切片；SSE 订阅跟随选中网络——实时推送只进 topology 切片，绝不
// 碰 ui 切片（弹窗/菜单/行内二次确认/表单草稿）。Toast 是底部提示条，
// 2.6s 自动消失，只承载「已复制/已保存」这类非阻塞反馈。
// GC-8：登录页三态（登录 / 注册 / 找回密码，含 OTP 与主题/语言切换）、账号
// 设置弹窗（改密 / 换绑邮箱）、全量错误码映射与 admin 视图防越权守卫都由
// 这里接线。
// GC-10b：App 成为管理四切片（runtime / settings / groups / users）的唯一
// 持有者与唯一请求源——进入 admin 视图独立拉取四张切片，3 秒可见性受控
// 轮询只轻刷 users 与 runtime（settings / groups 是编辑中的草稿，轮询回写
// 会冲掉表单）；任一管理请求 401 视为会话失效：清空全部管理切片并回
// /auth/me 核对会话态；切出 admin 视图同样彻底清场。网络侧补齐设备备注
// 编辑、建网额度透传（maxPeers / admissionMode）、空态建网 CTA 与配额
// 门槛，管理变更成功后联动刷新会话配额与网络列表（publicUrl 热改后的
// joinUri）。
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';

declare module 'react' {
  interface HTMLAttributes<T> {
    popover?: '' | 'auto' | 'manual';
  }
}

import { AccountSettingsModal } from './components/AccountSettingsModal';
import { AdminView } from './components/AdminView';
import type { AdminTab } from './components/AdminView';
import { copyTextToClipboard } from './clipboard';
import { LoginView } from './components/LoginView';
import type { LoginMode } from './components/LoginView';
import { MODAL_OPENED_EVENT } from './components/Modal';
import { NetworkView, NewNetworkModal } from './components/NetworkView';
import type { NetworkPatchInput, NewNetworkInput } from './components/NetworkView';
import { TopBar } from './components/TopBar';
import type { ViewKind } from './components/TopBar';
import { LOCALE_STORAGE_KEY, resolveLocale, translate } from './i18n/locales';
import type { Locale, LocaleKey, TranslateVars } from './i18n/locales';
import { ConsoleApiError, ConsoleClient, ConsoleStore, ManagedRefreshCycle, topologyMembershipKey } from './store/console-store';
import type { AdminSliceKey, AdminSettingsData, AdminTlsView, MemberAction, SystemSettings, UiLocalState } from './store/console-store';

const client = new ConsoleClient();
const store = new ConsoleStore();

const THEME_STORAGE_KEY = 'zen-remote-console.theme';
type Theme = 'light' | 'dark';

/** 管理页在线数/速率的 REST 刷新周期（PC-20） */
const ADMIN_REFRESH_INTERVAL_MS = 3000;

export interface PopoverElement {
  showPopover?: () => void;
  hidePopover?: () => void;
}

export function syncToastPopover(el: PopoverElement | null, visible: boolean): void {
  if (el === null || typeof el.showPopover !== 'function' || typeof el.hidePopover !== 'function') return;
  if (!visible) {
    try {
      el.hidePopover();
    } catch {
      // Already hidden or disconnected
    }
    return;
  }
  // 先重置再 showPopover，确保吐司永远位于当前已打开的 <dialog> 之上
  try {
    el.hidePopover();
  } catch {
    // Not currently open
  }
  try {
    el.showPopover();
  } catch {
    // Fallback to fixed positioning if Popover API rejects
  }
}

/** markAdminError 的消息入参：只要可读的失败原因，无 Error 形态时给占位 */
function adminErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

/** 任一被拒绝的请求是不是 401（会话失效 / 权限被收回的管理请求分诊） */
function isUnauthorized(err: unknown): boolean {
  return err instanceof ConsoleApiError && err.status === 401;
}

function readStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function readStoredLocale(): Locale {
  try {
    return resolveLocale(localStorage.getItem(LOCALE_STORAGE_KEY), navigator.language);
  } catch {
    return 'zh';
  }
}

function authErrorToKey(err: unknown): LocaleKey {
  const code = err instanceof ConsoleApiError ? err.code : '';
  switch (code) {
    case 'INVALID_REQUEST':
      return 'error.invalidRequest';
    case 'INVALID_CREDENTIALS':
      return 'error.invalidCredentials';
    case 'ACCOUNT_DISABLED':
      return 'error.accountDisabled';
    case 'SIGNUP_DISABLED':
      return 'error.signupDisabled';
    case 'SIGNUP_FAILED':
      return 'error.signupFailed';
    case 'WEAK_PASSWORD':
      return 'error.weakPassword';
    case 'OTP_COOLDOWN':
      return 'error.otpCooldown';
    case 'OTP_INVALID':
      return 'error.otpInvalid';
    case 'OTP_LOCKED':
      return 'error.otpLocked';
    case 'RATE_LIMITED':
      return 'error.rateLimited';
    case 'SMTP_NOT_CONFIGURED':
      return 'error.smtpNotConfigured';
    case 'SMTP_SEND_FAILED':
      return 'error.smtpSendFailed';
    case 'QUOTA_EXCEEDED':
      return 'account.quotaReached';
    case 'LIMIT_REACHED':
    case 'PEER_LIMIT_EXCEEDED_BY_GROUP':
      return 'error.peerLimitByGroup';
    case 'CANNOT_REMOVE_LAST_ADMIN':
    case 'CANNOT_DISABLE_SELF':
    case 'CANNOT_DEMOTE_SELF':
    case 'CANNOT_DELETE_SELF':
      return 'error.cannotRemoveLastAdmin';
    case 'CANNOT_DELETE_DEFAULT_GROUP':
    case 'CANNOT_UNSET_DEFAULT_GROUP':
      return 'error.cannotDeleteDefaultGroup';
    case 'GROUP_IN_USE':
      return 'error.groupInUse';
    case 'DUPLICATE_GROUP_CODE':
      return 'error.duplicateGroupCode';
    case 'INVALID_API_KEY':
      return 'error.invalidApiKey';
    case 'NOTE_TOO_LONG':
      return 'error.noteTooLong';
    case 'INVALID_DOMAIN':
      return 'error.invalidDomain';
    case 'INVALID_SUBDOMAIN':
      return 'error.invalidSubdomain';
    case 'SUBDOMAIN_RESERVED':
      return 'error.subdomainReserved';
    case 'DUPLICATE_PWA_SUBDOMAIN':
      return 'error.duplicatePwaSubdomain';
    case 'USER_SUBDOMAIN_DISABLED':
      return 'error.userSubdomainDisabled';
    case 'PWA_BASE_DOMAIN_REQUIRED':
      return 'error.pwaBaseDomainRequired';
    case 'PWA_BASE_DOMAIN_TLS_LOCKED':
      return 'error.pwaBaseDomainTlsLocked';
    case 'NETWORK_ERROR':
    case 'NO_TRANSPORT':
      return 'error.network';
    default:
      return 'error.generic';
  }
}

/** Toast 存留时长；at 戳让连续弹同一条提示也重新计时 */
const TOAST_TTL_MS = 2600;

export function App() {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);

  const [locale, setLocale] = useState<Locale>(readStoredLocale);
  const [theme, setTheme] = useState<Theme>(readStoredTheme);
  const [view, setView] = useState<ViewKind>('networks');
  const [adminInitialTab, setAdminInitialTab] = useState<AdminTab>('users');
  const [selectedNetworkId, setSelectedNetworkId] = useState<string | null>(null);
  const selectedNetworkRef = useRef(selectedNetworkId);
  selectedNetworkRef.current = selectedNetworkId;
  const [homeEpoch, setHomeEpoch] = useState(0);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<LocaleKey | null>(null);
  const [bootFailed, setBootFailed] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const [toast, setToast] = useState<{ key: LocaleKey; at: number } | null>(null);
  const toastRef = useRef<HTMLDivElement | null>(null);
  const toastActiveRef = useRef(false);
  toastActiveRef.current = toast !== null;

  const t = useCallback((key: LocaleKey, vars?: TranslateVars) => translate(locale, key, vars), [locale]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
    }
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale === 'zh' ? 'zh-CN' : 'en';
  }, [locale]);

  // 行内二次确认的「点任意别处即取消」：确认态存在时，凡点击不在带
  // data-confirm-trigger 的按钮上（含确认按钮自己），一律取消确认态。
  // 点击确认按钮本身时 React 的 onClick 先于这里的 document 级监听执行。
  const confirmTarget = state.ui.confirmTarget;
  useEffect(() => {
    if (confirmTarget === null) return;
    const onClick = (event: MouseEvent): void => {
      if (event.target instanceof Element && event.target.closest('[data-confirm-trigger]')) return;
      store.patchUi({ confirmTarget: null });
    };
    document.addEventListener('click', onClick);
    return () => {
      document.removeEventListener('click', onClick);
    };
  }, [confirmTarget]);

  useEffect(() => {
    syncToastPopover(toastRef.current, toast !== null);
    if (toast === null) return;
    const timer = setTimeout(() => {
      setToast((current) => (current === toast ? null : current));
    }, TOAST_TTL_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  // 已有未过期 Toast 时后打开 <dialog>：按 CSS Top Layer 后进先绘规则，需将
  // 正在显示的 Toast 同步重提至新弹窗之上，且不重置原剩余计时。
  useEffect(() => {
    const onModalOpened = (): void => {
      if (toastActiveRef.current) {
        syncToastPopover(toastRef.current, true);
      }
    };
    document.addEventListener(MODAL_OPENED_EVENT, onModalOpened);
    return () => {
      document.removeEventListener(MODAL_OPENED_EVENT, onModalOpened);
    };
  }, []);

  const showToast = useCallback((key: LocaleKey): void => {
    setToast({ key, at: Date.now() });
  }, []);

  const handleUi = useCallback((patch: Partial<UiLocalState>): void => {
    store.patchUi(patch);
  }, []);

  const refreshNetworks = useCallback(async (): Promise<void> => {
    const sequence = store.beginNetworkRefresh();
    try {
      store.applyNetworkRefresh(sequence, await client.listNetworks());
    } catch {
      /* 列表拉取失败不打断视图；下一次动作或 SSE 会补 */
    }
  }, []);

  const refreshTopology = useCallback(async (networkId: string): Promise<void> => {
    const sequence = store.beginTopologyRefresh(networkId);
    try {
      const snapshot = await client.fetchTopology(networkId);
      if (snapshot !== null) store.applyTopologyRefresh(sequence, snapshot);
    } catch {
      /* SSE 推送会补 */
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const sequence = store.beginSessionRefresh();
    void (async () => {
      try {
        const me = await client.fetchMe();
        if (cancelled || !store.applySessionRefresh(sequence, me)) return;
        if (me.authenticated) await refreshNetworks();
      } catch {
        if (!cancelled && store.isSessionRefreshCurrent(sequence)) {
          setBootFailed(true);
          store.applySessionRefresh(sequence, { authenticated: false, allowSignup: false, maxNetworksPerUser: 3 });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [refreshNetworks]);

  useEffect(() => {
    if (state.session === null) return;
    if (selectedNetworkId !== null && state.networks.some((n) => n.id === selectedNetworkId)) return;
    if (store.getState().ui.dialog === 'network-settings') store.patchUi({ dialog: null, confirmTarget: null });
    setSelectedNetworkId(state.networks[0]?.id ?? null);
  }, [state.session, state.networks, selectedNetworkId]);

  // SSE 订阅跟随选中网络：先 REST 拉一次快照，再订阅增量（退订随网络切换）
  const signedIn = state.session !== null;
  useEffect(() => {
    if (!signedIn || selectedNetworkId === null) return;
    let cancelled = false;
    let membershipKey: string | undefined;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    void refreshTopology(selectedNetworkId);
    const unsubscribe = client.subscribeTopology(selectedNetworkId, (snapshot) => {
      if (cancelled) return;
      store.applyTopologySnapshot(snapshot);
      const nextKey = topologyMembershipKey(snapshot);
      if (nextKey !== membershipKey) {
        membershipKey = nextKey;
        if (refreshTimer !== undefined) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = undefined;
          void refreshNetworks();
        }, 250);
      }
    });
    return () => {
      cancelled = true;
      if (refreshTimer !== undefined) clearTimeout(refreshTimer);
      unsubscribe();
    };
  }, [signedIn, selectedNetworkId, refreshTopology, refreshNetworks]);

  const isAdmin = state.session !== null && state.session.user.role === 'admin';
  const selected = state.networks.find((n) => n.id === selectedNetworkId) ?? null;

  useEffect(() => {
    if (state.session === null) {
      document.title = t('app.title');
      return;
    }
    const prefix =
      view === 'admin' && isAdmin
        ? t('view.admin')
        : selected !== null
          ? selected.name
          : t('view.networks');
    document.title = `${prefix} — ${t('app.title')}`;
  }, [state.session, view, isAdmin, selected, t]);

  /** 重新拉 /auth/me 落库：换绑邮箱成功后顶栏邮箱、配额摘要与弹窗即时刷新 */
  const refreshSession = useCallback(async (): Promise<void> => {
    const sequence = store.beginSessionRefresh();
    const me = await client.fetchMe();
    store.applySessionRefresh(sequence, me);
  }, []);

  /** 管理变更后的联动刷新：/auth/me 落库（当前管理员配额与 publicPolicy）+
   * 网络列表（publicUrl 热改后的 joinUri）。两段各自兜底，失败不致命。 */
  const refreshSessionAndNetworks = useCallback(async (): Promise<void> => {
    try {
      await refreshSession();
    } catch {
      /* 会话刷新失败不致命：下一次动作或轮询会补 */
    }
    await refreshNetworks();
  }, [refreshSession, refreshNetworks]);

  /** 任一管理请求 401：会话已失效或权限被收回——立刻清空全部管理敏感切片
   * （零残留），再回 /auth/me 核对会话态（后端对失效会话返回匿名策略，
   * store.init 会自然切回登录前状态；/auth/me 自身失败时切片已清空，
   * 留给下一次轮询/动作再核对）。 */
  const handleAdminUnauthorized = useCallback((): void => {
    store.clearAdminSlices();
    void refreshSession().catch(() => {
      /* 会话核对失败不致命 */
    });
  }, [refreshSession]);

  /** 管理请求失败分诊：401 走清场路径；其余只记本切片错误态、保留旧数据兜底 */
  const handleAdminFetchError = useCallback(
    (key: AdminSliceKey, err: unknown): void => {
      if (isUnauthorized(err)) {
        handleAdminUnauthorized();
        return;
      }
      store.markAdminError(key, adminErrorMessage(err));
    },
    [handleAdminUnauthorized],
  );

  /** 用户列表补拍（面板建/改/删用户成功后调用）：写回 store 用户切片；
   * 用户变更可能涉及当前管理员自己的组/角色，联动刷新会话配额与网络列表 */
  const refreshAdminUsers = useCallback(async (): Promise<void> => {
    try {
      store.applyAdminUsers(await client.listAdminUsers());
    } catch (err) {
      handleAdminFetchError('users', err);
      return;
    }
    void refreshSessionAndNetworks();
  }, [handleAdminFetchError, refreshSessionAndNetworks]);

  /** 用户组列表补拍（组 CRUD / 默认组切换成功后调用）：写回 store 组切片 */
  const refreshAdminGroups = useCallback(async (): Promise<void> => {
    try {
      store.applyAdminGroups(await client.listGroups());
    } catch (err) {
      handleAdminFetchError('groups', err);
      return;
    }
    void refreshSessionAndNetworks();
  }, [handleAdminFetchError, refreshSessionAndNetworks]);

  /** 运行态条补拍（publicUrl 热改后调用）：写回 store 运行态切片 */
  const refreshAdminRuntime = useCallback(async (): Promise<void> => {
    try {
      store.applyAdminRuntime(await client.getAdminRuntime());
    } catch (err) {
      handleAdminFetchError('runtime', err);
    }
  }, [handleAdminFetchError]);

  /** 设置面板 PATCH / 密钥操作成功：返回的最新脱敏视图整体落库，并联动刷新
   * 会话配额（allowSignup / 默认组同步会改 publicPolicy）与网络列表（publicUrl
   * 热改后的 joinUri）。 */
  const handleSettingsChanged = useCallback(
    (next: AdminSettingsData): void => {
      store.applyAdminSettings(next);
      void refreshSessionAndNetworks();
    },
    [refreshSessionAndNetworks],
  );

  /** TLS 面板保存 / 上传 / 重载成功：写回 adminTls；若当前页协议与切换后一致则
   * 同步刷新运行态条与邀请链接，否则保持现状让管理员点击切换至 HTTPS CTA。 */
  const handleTlsChanged = useCallback(
    (next: AdminTlsView): void => {
      store.applyAdminTls(next);
      const protocolAligned =
        typeof window === 'undefined' || (window.location.protocol === 'https:' ? next.tlsActive : !next.tlsActive);
      if (protocolAligned) {
        void refreshAdminRuntime();
        void refreshSessionAndNetworks();
      }
    },
    [refreshAdminRuntime, refreshSessionAndNetworks],
  );

  // 路由防越权守卫 + 管理切片清场（GC-8/GC-10b）：切出 admin 视图或失去管理员
  // 身份（被降级 / 登出 / 会话失效）时，彻底清掉管理员敏感切片（runtime /
  // settings / groups / users 与各自加载、错误态）；普通用户停在 admin 视图
  //（本地残留状态）一律弹回网络视图。
  useEffect(() => {
    if (view !== 'admin' || !isAdmin) {
      if (view === 'admin') setView('networks');
      setAdminInitialTab('users');
      store.clearAdminSlices();
    }
  }, [view, isAdmin]);

  // 进入管理视图：四张管理切片独立并行拉取（单张失败只记自己的错误态并保留
  // 旧数据，互不阻塞）。settings / groups 是慢变配置，只在进入视图拉一次，
  // 之后的更新由面板 PATCH 的返回值负责（fix1 R1：轮询回写会让正在编辑的
  // 开关/输入在两次击键之间被服务端旧值冲掉）。
  useEffect(() => {
    if (view !== 'admin' || !isAdmin) return;
    let cancelled = false;
    void (async () => {
      store.markAdminLoading('runtime');
      store.markAdminLoading('settings');
      store.markAdminLoading('groups');
      store.markAdminLoading('users');
      store.markAdminLoading('tls');
      const [runtime, settings, groups, users, tls] = await Promise.allSettled([
        client.getAdminRuntime(),
        client.getAdminSettings(),
        client.listGroups(),
        client.listAdminUsers(),
        client.getAdminTls(),
      ]);
      if (cancelled) return;
      // 任一请求 401 = 会话失效：不再落库任何切片，直接清场并核对会话态
      const settled = [runtime, settings, groups, users, tls];
      if (settled.some((r) => r.status === 'rejected' && isUnauthorized(r.reason))) {
        handleAdminUnauthorized();
        return;
      }
      if (runtime.status === 'fulfilled') store.applyAdminRuntime(runtime.value);
      else handleAdminFetchError('runtime', runtime.reason);
      if (settings.status === 'fulfilled') store.applyAdminSettings(settings.value);
      else handleAdminFetchError('settings', settings.reason);
      if (groups.status === 'fulfilled') store.applyAdminGroups(groups.value);
      else handleAdminFetchError('groups', groups.reason);
      if (users.status === 'fulfilled') store.applyAdminUsers(users.value);
      else handleAdminFetchError('users', users.reason);
      if (tls.status === 'fulfilled') store.applyAdminTls(tls.value);
      else handleAdminFetchError('tls', tls.reason);
    })();
    return () => {
      cancelled = true;
    };
  }, [view, isAdmin, handleAdminUnauthorized, handleAdminFetchError]);

  // 管理页热切片 3 秒轮询（PC-20 fix1）：当前视图 + document 可见 + 已登录管理员
  // 时，固定 3 秒格点并行轻刷 users 与 runtime 两张实时数据——绝不轮询 settings
  // 与 groups（编辑中的草稿会被服务端旧值回写冲掉）。单张失败保留旧数据只记
  // 错误态；任一请求 401 清空管理切片并核对会话态。原生 interval + 忙碌跳过，
  // 慢响应不打漂节拍、不叠加；隐藏/离开视图/退出登录停表并 abort 在途请求
  //（旧请求不能永久留在后台）；世代守卫兜底不可取消的迟响应。回到可见立即
  // 补一次再恢复固定节拍。
  useEffect(() => {
    if (view !== 'admin' || !isAdmin) return;
    const cycle = new ManagedRefreshCycle({
      intervalMs: ADMIN_REFRESH_INTERVAL_MS,
      timers: {
        interval: (handler, ms) => setInterval(handler, ms),
        cancel: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
      },
      load: async (ticket) => {
        try {
          const [users, runtime] = await Promise.allSettled([
            client.listAdminUsers(ticket.signal),
            client.getAdminRuntime(ticket.signal),
          ]);
          if (!ticket.isCurrent()) return;
          const settled = [users, runtime];
          if (settled.some((r) => r.status === 'rejected' && isUnauthorized(r.reason))) {
            handleAdminUnauthorized();
            return;
          }
          if (users.status === 'fulfilled') store.applyAdminUsers(users.value);
          else handleAdminFetchError('users', users.reason);
          if (runtime.status === 'fulfilled') store.applyAdminRuntime(runtime.value);
          else handleAdminFetchError('runtime', runtime.reason);
        } finally {
          ticket.settle();
        }
      },
    });
    const syncToVisibility = (): void => {
      if (document.visibilityState === 'visible') cycle.start();
      else cycle.stop();
    };
    syncToVisibility();
    document.addEventListener('visibilitychange', syncToVisibility);
    return () => {
      document.removeEventListener('visibilitychange', syncToVisibility);
      cycle.stop();
    };
  }, [view, isAdmin, handleAdminUnauthorized, handleAdminFetchError]);

  /** 登录 / 注册 / 找回重置（GC-8 三态）；返回是否成功，LoginView 据此整理本页状态 */
  const handleAuth = useCallback(
    async (mode: LoginMode, email: string, password: string, otpCode?: string): Promise<boolean> => {
      setAuthBusy(true);
      setAuthError(null);
      try {
        if (mode === 'forgot') {
          await client.resetPassword({ email, otpCode: otpCode ?? '', newPassword: password });
          return true;
        }
        store.invalidateSessionRefreshes();
        const result =
          mode === 'login' ? await client.login(email, password) : await client.signup(email, password, otpCode);
        // session + meta + quota + publicPolicy 一次落库（GC-7b 响应体同构）
        store.applySessionPayload(result);
        store.patchUi({ loginPassword: '' }); // 密码不留在草稿里
        await refreshNetworks();
        return true;
      } catch (err) {
        setAuthError(authErrorToKey(err));
        return false;
      } finally {
        setAuthBusy(false);
      }
    },
    [refreshNetworks],
  );

  /** 发送 6 位验证码（注册 / 找回）；失败返回 null，错因已写入 authError（GC-8） */
  const handleSendOtp = useCallback(
    async (
      purpose: 'signup' | 'reset_password',
      email: string,
      isCurrent: () => boolean,
    ): Promise<{ sent: boolean; cooldownSec: number } | null> => {
      setAuthBusy(true);
      setAuthError(null);
      try {
        return await client.sendOtp({ email, purpose, locale });
      } catch (err) {
        if (isCurrent()) setAuthError(authErrorToKey(err));
        return null;
      } finally {
        setAuthBusy(false);
      }
    },
    [locale],
  );

  const handleLogout = useCallback(async (): Promise<void> => {
    store.invalidateSessionRefreshes();
    try {
      await client.logout();
    } catch {
      /* 会话清理失败也照常回登录页 */
    }
    store.logout(store.getState().meta);
    setSelectedNetworkId(null);
    setAdminInitialTab('users');
    setView('networks');
    setToast(null);
  }, []);

  const handleToggleTheme = useCallback((): void => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleToggleLocale = useCallback((): void => {
    setLocale((prev) => {
      const next: Locale = prev === 'zh' ? 'en' : 'zh';
      try {
        localStorage.setItem(LOCALE_STORAGE_KEY, next);
      } catch {
        /* 持久化失败不致命 */
      }
      return next;
    });
  }, []);

  const handleCreateNetworkOpen = useCallback((): void => {
    store.patchUi({ dialog: 'new-network' });
  }, []);

  const handleOpenAccountSettings = useCallback((): void => {
    store.patchUi({ dialog: 'account-settings' });
  }, []);

  const handleCloseAccountSettings = useCallback((): void => {
    store.patchUi({ dialog: null });
  }, []);

  const handleChangeMyPassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      await client.changeMyPassword({ currentPassword, newPassword });
      showToast('accountSettings.passwordSaved');
    },
    [showToast],
  );

  const handleRequestEmailChange = useCallback(
    async (currentPassword: string, newEmail: string): Promise<{ otpRequired: boolean; cooldownSec: number }> => {
      return client.requestEmailChange({ currentPassword, newEmail, locale });
    },
    [locale],
  );

  const handleConfirmEmailChange = useCallback(
    async (currentPassword: string, newEmail: string, otpCode?: string): Promise<void> => {
      await client.confirmEmailChange({
        currentPassword,
        newEmail,
        ...(otpCode !== undefined ? { otpCode } : {}),
      });
      await refreshSession();
      showToast('accountSettings.emailChanged');
    },
    [locale, refreshSession, showToast],
  );

  const handleMemberAction = useCallback(
    async (networkId: string, nodeId: string, action: MemberAction): Promise<void> => {
      setActionBusy(true);
      try {
        await client.memberTransition(networkId, nodeId, action);
        store.patchUi({ confirmTarget: null });
        await refreshTopology(networkId);
        void refreshNetworks();
      } catch (err) {
        showToast(authErrorToKey(err));
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, refreshNetworks, showToast],
  );

  const handleRemoveMember = useCallback(
    async (networkId: string, nodeId: string): Promise<void> => {
      setActionBusy(true);
      try {
        await client.removeMember(networkId, nodeId);
        store.patchUi({ confirmTarget: null });
        await refreshTopology(networkId);
        void refreshNetworks();
      } catch (err) {
        showToast(authErrorToKey(err));
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, refreshNetworks, showToast],
  );

  const handleRenameMember = useCallback(
    async (networkId: string, nodeId: string, name: string): Promise<void> => {
      setActionBusy(true);
      try {
        await client.patchMember(networkId, nodeId, { name });
        await refreshTopology(networkId);
        showToast('toast.saved');
      } catch (err) {
        showToast(authErrorToKey(err));
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, showToast],
  );

  /** 设备备注编辑（GC-10b 接线，SPEC 5.5）：复用 PATCH members 的 note 字段 */
  const handleEditMemberNote = useCallback(
    async (networkId: string, nodeId: string, note: string): Promise<void> => {
      setActionBusy(true);
      try {
        await client.patchMember(networkId, nodeId, { note });
        await refreshTopology(networkId);
        showToast('toast.saved');
      } catch (err) {
        showToast(authErrorToKey(err));
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, showToast],
  );

  const handleEditMemberSubdomain = useCallback(
    async (networkId: string, nodeId: string, pwaSubdomain: string | null): Promise<LocaleKey | null> => {
      setActionBusy(true);
      try {
        await client.patchMember(networkId, nodeId, { pwaSubdomain });
        await refreshTopology(networkId);
        showToast('toast.saved');
        return null;
      } catch (err) {
        return authErrorToKey(err);
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, showToast],
  );

  const handlePatchNetwork = useCallback(
    async (networkId: string, patch: NetworkPatchInput): Promise<LocaleKey | null> => {
      setActionBusy(true);
      try {
        store.updateNetwork(await client.patchNetwork(networkId, patch));
        showToast('toast.saved');
        void refreshTopology(networkId);
        void refreshNetworks();
        return null;
      } catch (err) {
        const errorKey = authErrorToKey(err);
        showToast(errorKey);
        return errorKey;
      } finally {
        setActionBusy(false);
      }
    },
    [refreshTopology, refreshNetworks, showToast],
  );

  const handleRotateInviteKey = useCallback(
    async (networkId: string, toastKey: LocaleKey = 'toast.inviteReset'): Promise<LocaleKey | null> => {
      setActionBusy(true);
      try {
        store.updateNetwork(await client.rotateInviteKey(networkId));
        void refreshNetworks();
        showToast(toastKey);
        return null;
      } catch (err) {
        const errorKey = authErrorToKey(err);
        showToast(errorKey);
        return errorKey;
      } finally {
        setActionBusy(false);
      }
    },
    [refreshNetworks, showToast],
  );

  const handleDeleteNetwork = useCallback(
    async (networkId: string): Promise<LocaleKey | null> => {
      setActionBusy(true);
      try {
        await client.deleteNetwork(networkId);
        store.removeNetwork(networkId);
        if (selectedNetworkRef.current === networkId) {
          store.patchUi({ dialog: null, confirmTarget: null });
          setSelectedNetworkId(null);
        }
        void refreshNetworks();
        try {
          await refreshSession();
        } catch {
        }
        showToast('toast.networkDeleted');
        return null;
      } catch (err) {
        const errorKey = authErrorToKey(err);
        showToast(errorKey);
        return errorKey;
      } finally {
        setActionBusy(false);
      }
    },
    [refreshNetworks, refreshSession, showToast],
  );

  /** 创建网络（GC-9 弹窗扩展形态）：第二参透传设备上限与入网方式，未传按
   * 后端默认落库；成功后拉 /auth/me 让建网额度（quota.usedNetworks）即时刷新 */
  const handleCreateNetwork = useCallback(
    async (name: string, details?: NewNetworkInput): Promise<LocaleKey | null> => {
      setActionBusy(true);
      try {
        const created = await client.createNetwork({
          name: name.trim(),
          ...(details !== undefined ? { maxPeers: details.maxPeers, admissionMode: details.admissionMode } : {}),
        });
        store.patchUi({ dialog: null, draftNetworkName: '' });
        await refreshNetworks();
        try {
          await refreshSession();
        } catch {
        }
        setSelectedNetworkId(created.id);
        return null;
      } catch (err) {
        const errorKey = authErrorToKey(err);
        showToast(errorKey);
        return errorKey;
      } finally {
        setActionBusy(false);
      }
    },
    [refreshNetworks, refreshSession, showToast],
  );

  const handleCopyField = useCallback(
    async (value: string, toastKey: LocaleKey): Promise<boolean> => {
      const copied = await copyTextToClipboard(value);
      showToast(copied ? toastKey : 'toast.copyFailed');
      return copied;
    },
    [showToast],
  );

  const handleCopyInvite = useCallback(
    (joinUri: string): void => {
      void handleCopyField(joinUri, 'toast.inviteCopied');
    },
    [handleCopyField],
  );

  const handlePatchSettings = useCallback(
    async (patch: Partial<SystemSettings>): Promise<void> => {
      try {
        const updated = await client.adminPatchSettings(patch);
        store.applyAdminSettings(updated);
        void refreshSessionAndNetworks();
        showToast('toast.saved');
      } catch (err) {
        showToast(authErrorToKey(err));
      }
    },
    [refreshSessionAndNetworks, showToast],
  );

  const handleSetUserActive = useCallback(
    async (userId: string, active: boolean): Promise<void> => {
      try {
        await client.adminSetUserActive(userId, active);
        store.applyAdminUsers(await client.listAdminUsers());
        void refreshSessionAndNetworks();
      } catch (err) {
        showToast(authErrorToKey(err));
      }
    },
    [refreshSessionAndNetworks, showToast],
  );

  const handleChangeView = useCallback((nextView: ViewKind): void => {
    setAdminInitialTab('users');
    setView(nextView);
  }, []);

  const handleOpenAdminGateway = useCallback((): void => {
    setAdminInitialTab('gateway');
    setView('admin');
  }, []);

  /** 点击左上角品牌标识一键回到默认主页面：第一个网络概览（无网络时回空态引导页） */
  const handleGoHome = useCallback((): void => {
    setAdminInitialTab('users');
    setView('networks');
    setSelectedNetworkId(state.networks[0]?.id ?? null);
    setHomeEpoch((n) => n + 1);
    store.patchUi({
      networkSwitcherOpen: false,
      accountMenuOpen: false,
      confirmTarget: null,
    });
  }, [state.networks]);

  if (state.boot === 'loading') {
    return (
      <main className="boot-splash" aria-busy="true">
        <h1 className="sr-only">{t('app.title')}</h1>
        <span className="dot warn" aria-hidden="true" />
        <span className="sr-only" role="status" aria-live="polite">
          {t('app.loading')}
        </span>
      </main>
    );
  }

  if (state.session === null) {
    return (
      <LoginView
        t={t}
        meta={state.meta}
        policy={state.publicPolicy}
        ui={state.ui}
        onUi={handleUi}
        busy={authBusy}
        errorKey={authError ?? (bootFailed ? 'error.network' : null)}
        onDismissError={() => setAuthError(null)}
        onSubmit={handleAuth}
        onSendOtp={handleSendOtp}
        theme={theme}
        locale={locale}
        onToggleTheme={handleToggleTheme}
        onToggleLocale={handleToggleLocale}
      />
    );
  }

  const quotaCreateBlocked =
    !isAdmin && state.quota !== null && state.quota.maxNetworks !== null && state.quota.usedNetworks >= state.quota.maxNetworks;

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">
        {t('a11y.skipToContent')}
      </a>
      <TopBar
        t={t}
        user={state.session.user}
        quota={state.quota}
        networks={state.networks}
        topology={state.topology}
        selectedNetworkId={selectedNetworkId}
        onSelectNetwork={(id) => {
          store.patchUi({ dialog: null, confirmTarget: null });
          setSelectedNetworkId(id);
        }}
        onCreateNetwork={handleCreateNetworkOpen}
        onGoHome={handleGoHome}
        view={view}
        onChangeView={handleChangeView}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onToggleLocale={handleToggleLocale}
        onLogout={() => void handleLogout()}
        onOpenAccountSettings={handleOpenAccountSettings}
        ui={state.ui}
        onUi={handleUi}
      />
      <main id="main-content" className="app-content" tabIndex={-1}>
        {view === 'admin' && isAdmin ? (
          <AdminView
            t={t}
            initialTab={adminInitialTab}
            client={client}
            runtime={state.adminRuntime}
            settings={state.adminSettings}
            groups={state.adminGroups}
            users={state.adminUsers}
            tls={state.adminTls}
            adminLoad={state.adminLoad}
            adminError={state.adminError}
            currentUserId={state.session.user.id}
            ui={state.ui}
            onUi={handleUi}
            onPatchSettings={(patch) => void handlePatchSettings(patch)}
            onSetUserActive={(userId, active) => void handleSetUserActive(userId, active)}
            onRefreshUsers={() => refreshAdminUsers()}
            onRefreshGroups={() => refreshAdminGroups()}
            onRefreshRuntime={() => refreshAdminRuntime()}
            onSettingsChanged={handleSettingsChanged}
            onTlsChanged={handleTlsChanged}
          />
        ) : selected !== null ? (
          <NetworkView
            key={`${selected.id}:${homeEpoch}`}
            t={t}
            network={selected}
            topology={state.topology[selected.id] ?? null}
            ui={state.ui}
            onUi={handleUi}
            busy={actionBusy}
            onCopyInvite={() => { if (selected.joinUri !== null) handleCopyInvite(selected.joinUri); }}
            onCopyField={handleCopyField}
            quota={state.quota}
            locale={locale}
            latestPluginVersion={state.adminRuntime?.update?.latestPluginVersion ?? null}
            isAdmin={isAdmin}
            onPatchNetwork={(patch) => handlePatchNetwork(selected.id, patch)}
            onDeleteNetwork={() => handleDeleteNetwork(selected.id)}
            onRotateInviteKey={() => handleRotateInviteKey(selected.id)}
            onGenerateInvite={() => handleRotateInviteKey(selected.id, 'toast.inviteGenerated')}
            onMemberAction={(nodeId, action) => void handleMemberAction(selected.id, nodeId, action)}
            onRenameMember={(nodeId, name) => void handleRenameMember(selected.id, nodeId, name)}
            onEditNote={(nodeId, note) => void handleEditMemberNote(selected.id, nodeId, note)}
            onEditSubdomain={(nodeId, pwaSubdomain) => handleEditMemberSubdomain(selected.id, nodeId, pwaSubdomain)}
            onMintPwaGrant={(nodeId, autoApprove) => client.mintDevicePwaGrant(selected.id, nodeId, { autoApprove })}
            onOpenAdminGateway={handleOpenAdminGateway}
            onRemoveMember={(nodeId) => void handleRemoveMember(selected.id, nodeId)}
          />
        ) : (
          <section className="empty-state">
            <h1 className="empty-title">{t('network.emptyTitle')}</h1>
            <p className="empty-hint">{t('network.emptyHint')}</p>
            <button type="button" className="btn primary" disabled={quotaCreateBlocked} onClick={handleCreateNetworkOpen}>
              + {t('network.createNew')}
            </button>
            {quotaCreateBlocked && state.quota !== null && (
              <p className="empty-hint">
                {t('network.groupNetworkCap', { n: state.quota.maxNetworks ?? 0 })}
                {state.quota.isExpiredFallback ? ` · ${t('account.groupExpired')}` : ''}
              </p>
            )}
          </section>
        )}
      </main>

      {state.ui.dialog === 'new-network' && (
        <NewNetworkModal
          t={t}
          ui={state.ui}
          onUi={handleUi}
          busy={actionBusy}
          quota={state.quota}
          onCreate={(name, details) => handleCreateNetwork(name, details)}
        />
      )}

      {state.ui.dialog === 'account-settings' && (
        <AccountSettingsModal
          t={t}
          user={state.session.user}
          smtpConfigured={state.publicPolicy.smtpConfigured}
          onClose={handleCloseAccountSettings}
          onChangePassword={handleChangeMyPassword}
          onRequestEmailChange={handleRequestEmailChange}
          onConfirmEmailChange={handleConfirmEmailChange}
        />
      )}

      <div ref={toastRef} className="toast" popover="manual" role="status" aria-live="polite">
        {toast !== null ? t(toast.key) : ''}
      </div>
    </div>
  );
}
