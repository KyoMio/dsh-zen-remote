import type { ClientContext, ConnectionLike, ConnectionStateLike, JobsLike, SessionId, WorkspaceId } from './compat/types.ts'
import { isDesktopShell } from './compat/desktop.ts'
import { MobileNavToggle } from './MobileNavToggle.tsx'
import { MobileNavOverlay } from './MobileNavOverlay.tsx'
import { MobileDrawerFooter } from './MobileDrawerFooter.tsx'
import {
  MobileHome,
  NOTIFICATION_CLICK_EVENT,
  PHONE_QUERY,
  isMobileHomeMounted,
  isPhoneViewport,
  setPendingNotificationSession,
} from './MobileHome.tsx'
import type { ReconnectHostOptions } from './MobileHome.tsx'
import { MobileHeaderActions, MobileHeaderUtilities } from './MobileSessionHeader.tsx'
import { MobileSessionInfo } from './MobileSessionInfo.tsx'
import { MobileAttachButton } from './MobileAttachButton.tsx'
import { MobileAttachChips } from './MobileAttachChips.tsx'
import { OPEN_SESSION_VIEW_EVENT, createNavStore } from './nav-store.ts'
import { MOBILE_CSS } from './styles/index.ts'
import { installDebugBadge } from './debug.ts'
import { installPhoneChrome, installSunkInset, installViewportHeal } from './effects/phone-chrome.ts'
import { installAionuiCompat } from './effects/aionui-compat.ts'
import { installWorkbenchRefClose } from './effects/workbench-ref-close.ts'
import { installHeaderStatusDot } from './effects/header-status.ts'
import { installGestures } from './effects/gestures.ts'
import { installTurnFold } from './effects/turn-fold.ts'
import { installModalBack } from './effects/modal-back.ts'
import { installModelSheetExtras } from './effects/model-sheet-extras.ts'
import { installPermissionSheet } from './effects/permission-sheet.ts'
import { installNativeTriggerOverlay } from './effects/native-trigger-overlay.ts'
import { installWelcomeNoticeOptOut } from './effects/welcome-notice.ts'
import { installKeyboardGuard } from './effects/keyboard-guard.ts'
import { installKeyboardAvoid } from './effects/keyboard-avoid.ts'
import { SharePreview } from './share/share-preview.tsx'
import { NS } from './locales.ts'
import { isPwaAuthLost, markPwaAuthLost } from './pwa-auth-lost.ts'
import type { MobileNavKey } from './locales.ts'
import { SettingsSection } from './settings/SettingsSection.tsx'
import { registerSettingsPage } from './settings/register-settings.ts'
import { GatewayWizard } from './wizard/GatewayWizard.tsx'
import { registerGatewayWizard } from './wizard/register-wizard.ts'
import { RemoteHeaderIcon } from './RemoteHeaderIcon.tsx'
import { RemoteShareMenuItem } from './RemoteShareMenu.tsx'
import { getSharesStore } from '../client-data/shares.ts'
import { probeClientConfigRole, registerRemoteShareUi } from './remote-share-register.ts'
import { RemoteStatusIcon } from './RemoteStatusIcon.tsx'
import { RemoteComposerBanner } from './RemoteComposerBanner.tsx'
import { registerRemoteStatusUi } from './remote-status-register.ts'
import { mountCurrentSessionReporter } from './current-session-report.ts'
import { isViaGatewayContext } from './pwa-install-guide.ts'
import { mountRemoteDropGuard } from './effects/remote-drop.ts'
import { mountRemoteGroupExpansionKeeper } from './remote-group-expansion.ts'
import { installRemoteApiFetch } from './remote-fetch.ts'
import { CLIENT_ADAPTER_RULES } from './adapter-rules/index.ts'
import { createClientRuleRegistry, type ZenRemoteClientService } from './client-rule-registry.ts'
import { installRemoteSessionGuard } from './effects/remote-session.ts'
import { installModelGroupSide } from './effects/model-group-side.ts'
import { installRemoteWorkspaceVisibility } from './effects/remote-workspace-visibility.ts'
import { installRemoteWorkspaceSidebar } from './effects/remote-workspace-sidebar.ts'
import { installRemoteWorkspaceGuard } from './effects/remote-workspace-guard.ts'
import { installRemoteCheckResources } from './effects/remote-check-resources.ts'
import { getRemoteStatusStore } from '../client-data/remote-status.ts'
import { createLocalWorkspaceApi, type LocalWorkspacesServiceLike } from '../client-data/workspace-manage.ts'
import { WORKSPACE_MANAGE_CSS } from './styles/workspace-manage.css.ts'
import { RemoteWorkspaceHeaderAction } from './workspace-manage/RemoteWorkspaceHeaderAction.tsx'
import {
  RemoteWorkspaceModals,
  type RemoteEnvironmentLike,
} from './workspace-manage/RemoteWorkspaceModals.tsx'
import { mountLegacyGatewayUpgradePrompt } from './effects/legacy-gateway-prompt.ts'
import {
  DeliverableDownload,
  DocumentDownload,
  DocumentUnpreviewableDownload,
  ReviewFileDownload,
} from './RemoteFileDownload.tsx'
import { createRemoteFileActions } from './remote-file-save.ts'
import { DESKTOP_ONBOARDING_CSS, DesktopOnboardingPill } from './DesktopOnboardingPill.tsx'
import { A11Y_TOKENS_CSS } from './styles/a11y-tokens.css.ts'
import { NOTIFICATION_CSS } from './notifications/notification-css.ts'
import { CONFIRM_DIALOG_CSS, ConfirmDialogHost } from './ConfirmDialog.tsx'
import type { MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'mobileNav': MobileNavKey
  }
}

export type { ClientAdapterRule, ClientAdapterUnbridgedNote, RemoteFetchBlockRule } from './remote-fetch.ts'
export type { ZenRemoteClientService } from './client-rule-registry.ts'

export const inject = ['slots', 'layout', 'locale', 'sessionLogDownload', 'sessions', 'workspaces']

/**
 * 0.1.2 把新建会话、归档会话与打开会话的界面级操作挪到了 uiWorkspace
 * 服务（0.1.7 删掉了 ctx.sessions.open，这是它唯一的替代入口）。类型用
 * 本地最小接口，不 import 那个 dsh-client-ui-workspace 包——本插件的
 * peerDependencies 不含它，运行时实例由宿主提供，类型自己声明就够。
 */
interface UiWorkspaceLike {
  openSession(target: SessionId): void
  startSession(workspaceId?: WorkspaceId): void
  archiveSession(sessionId: SessionId): Promise<void>
}

/**
 * Activity data both session-header entries read (0.1.7 sources — 0.1.5's
 * per-parent subagent snapshot and per-session job snapshot are gone):
 * - the subagent catalog is read straight off the sessions snapshot's
 *   explicit-read store (`projectionsBySession[id].values.subagentCatalog`),
 *   exactly like the official SubagentHeaderLineage — no refresh is issued
 *   from here: every projection refresh call registers another session in
 *   the controller's load table, and all of them are re-read on every
 *   reconnect (manager handleConnected), so per-open refreshes would grow
 *   into a batch of re-reads forever;
 * - job rows come from the `jobs` client service; the inject face mirrors
 *   the official JobListAction registration (`hooks.jobs` observable → the
 *   renderer hands the component a `useJobs` hook prop). When the service is
 *   absent (a build without the job controller) a fixed empty source keeps
 *   the prop present, so the component's hook count never varies — the
 *   counts simply read zero instead of the pill silently disappearing.
 */
const NO_JOBS_SNAPSHOT = Object.freeze({ rows: Object.freeze({}) }) as {
  readonly rows: Readonly<Record<string, readonly never[]>>
}
const NO_JOBS_SOURCE = {
  getSnapshot: () => NO_JOBS_SNAPSHOT,
  subscribe: (): (() => void) => () => {},
}
const NO_WATCH_ROWS = (): (() => void) => () => {}

function activityInject(ctx: ClientContext) {
  const jobs = ctx.get('jobs') as JobsLike | undefined
  return {
    hooks: { jobs: jobs === undefined ? NO_JOBS_SOURCE : jobs.state },
    watchRows: jobs === undefined ? NO_WATCH_ROWS : (id: SessionId) => jobs.watchRows(id),
  }
}

const NO_CONNECTION_SOURCE = {
  getSnapshot: (): ConnectionStateLike | undefined => undefined,
  subscribe: (): (() => void) => () => {},
}

const NO_ENVIRONMENTS_SNAPSHOT = Object.freeze([]) as readonly RemoteEnvironmentLike[]
const NO_ENVIRONMENTS_SOURCE = {
  getSnapshot: (): readonly RemoteEnvironmentLike[] => NO_ENVIRONMENTS_SNAPSHOT,
  subscribe: (): (() => void) => () => {},
}

function connectionInject(ctx: ClientContext) {
  const conn = ctx.get('connection') as ConnectionLike | undefined
  return {
    hooks: {
      connectionState: conn === undefined ? NO_CONNECTION_SOURCE : conn.state,
    },
    reconnectHost: (opts?: ReconnectHostOptions) => {
      const live = ctx.get('connection') as ConnectionLike | undefined
      if (live !== undefined && typeof live.reconnect === 'function') live.reconnect()
      else if (opts?.allowReload !== false && typeof window !== 'undefined' && typeof window.location?.reload === 'function') window.location.reload()
    },
  }
}

function readColdStartSessionId(): string {
  try {
    if (typeof window === 'undefined') return ''
    const raw = new URLSearchParams(window.location.search).get('session')
    return typeof raw === 'string' ? raw.trim() : ''
  } catch {
    return ''
  }
}

function takeInjectedPendingNotificationSession(): string {
  try {
    if (typeof window === 'undefined') return ''
    const pwa = (window as { __DSH_PWA__?: { pendingNotificationSession?: unknown } }).__DSH_PWA__
    if (pwa === null || typeof pwa !== 'object') return ''
    const raw = pwa.pendingNotificationSession
    pwa.pendingNotificationSession = null
    if (raw === null || typeof raw !== 'object') return ''
    const sessionId = (raw as { sessionId?: unknown }).sessionId
    const direct = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (direct !== '') return direct
    const url = (raw as { url?: unknown }).url
    if (typeof url !== 'string') return ''
    try {
      const query = url.indexOf('?') >= 0 ? url.slice(url.indexOf('?') + 1).split('#')[0] : ''
      return (new URLSearchParams(query).get('session') ?? '').trim()
    } catch {
      return ''
    }
  } catch {
    return ''
  }
}

function setInjectedPendingRouteSession(sessionId: string | null): void {
  try {
    if (typeof window === 'undefined') return
    const pwa = (window as { __DSH_PWA__?: { pendingRouteSession?: string | null } }).__DSH_PWA__
    if (pwa === null || typeof pwa !== 'object') return
    pwa.pendingRouteSession = typeof sessionId === 'string' && sessionId.trim() !== ''
      ? sessionId.trim()
      : null
  } catch {
  }
}

function clearInjectedPendingRouteSessionIf(sessionId: string): void {
  try {
    if (typeof window === 'undefined') return
    const pwa = (window as { __DSH_PWA__?: { pendingRouteSession?: string | null } }).__DSH_PWA__
    if (pwa === null || typeof pwa !== 'object') return
    if (pwa.pendingRouteSession === sessionId) {
      pwa.pendingRouteSession = null
    }
  } catch {
  }
}

function removeSessionQueryParam(): void {
  try {
    if (typeof window === 'undefined' || !window.location || !window.history || typeof window.history.replaceState !== 'function') return
    const rawSearch = typeof window.location.search === 'string' ? window.location.search : ''
    if (!new URLSearchParams(rawSearch).has('session')) return
    const kept = rawSearch
      .replace(/^\?/, '')
      .split('&')
      .filter((part) => {
        if (part === '') return false
        const eq = part.indexOf('=')
        const rawKey = eq >= 0 ? part.slice(0, eq) : part
        let key = rawKey
        try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')) } catch {}
        return key !== 'session'
      })
    const search = kept.length > 0 ? `?${kept.join('&')}` : ''
    const pathname = typeof window.location.pathname === 'string' && window.location.pathname !== ''
      ? window.location.pathname
      : '/'
    const hash = typeof window.location.hash === 'string' ? window.location.hash : ''
    window.history.replaceState(window.history.state ?? null, '', `${pathname}${search}${hash}`)
  } catch {
    // Leave the URL untouched when the History API or location is unavailable.
  }
}

const REMOTE_SESSION_OPEN_TIMEOUT_MS = 8_000

/**
 * Open a freshly created remote session only after `sessions.list` delivers
 * it via `session/follow`. Calling `uiWorkspace.openSession` earlier throws
 * `sessions.retain: unknown session`. At most one waiter stays active.
 */
function createRemoteSessionOpener(ctx: ClientContext): { open(id: SessionId): void; dispose(): void } {
  let cancelPending: (() => void) | undefined
  let deferredOpenTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let seq = 0
  const cancel = (): void => {
    seq += 1
    if (deferredOpenTimer !== undefined) {
      clearTimeout(deferredOpenTimer)
      deferredOpenTimer = undefined
    }
    const stop = cancelPending
    cancelPending = undefined
    stop?.()
  }
  const notifyPhoneSessionView = (): void => {
    if (
      isPhoneViewport()
      && !isPwaAuthLost()
      && typeof window !== 'undefined'
      && typeof window.dispatchEvent === 'function'
    ) {
      window.dispatchEvent(new CustomEvent(OPEN_SESSION_VIEW_EVENT))
    }
  }
  const open = (id: SessionId): void => {
    if (disposed) return
    cancel()
    const mySeq = seq
    const sessions = ctx.get('sessions') as {
      list?: {
        getSnapshot(): { byId?: Readonly<Record<string, unknown>> }
        subscribe(fn: () => void): () => void
      }
    } | undefined
    const readyUi = (): UiWorkspaceLike | undefined => {
      const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
      if (ui === undefined) return undefined
      if (sessions?.list !== undefined && sessions.list.getSnapshot()?.byId?.[id] === undefined) {
        return undefined
      }
      return ui
    }
    const immediateUi = readyUi()
    if (immediateUi !== undefined) {
      try {
        immediateUi.openSession(id)
        notifyPhoneSessionView()
      } catch {
      }
      return
    }
    const list = sessions?.list
    if (list === undefined || typeof list.subscribe !== 'function') {
      const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
      if (ui === undefined) {
        console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot open session', id)
        return
      }
      try {
        ui.openSession(id)
        notifyPhoneSessionView()
      } catch {
      }
      return
    }
    let done = false
    let off: (() => void) | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (done) return
      done = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      const unsubscribe = off
      off = undefined
      unsubscribe?.()
      if (cancelPending === finish) cancelPending = undefined
    }
    const scheduleOpen = (ui: UiWorkspaceLike): void => {
      finish()
      const invoke = (): void => {
        deferredOpenTimer = undefined
        if (disposed || mySeq !== seq) return
        try {
          ui.openSession(id)
          notifyPhoneSessionView()
        } catch {
        }
      }
      if (typeof queueMicrotask === 'function') queueMicrotask(invoke)
      else deferredOpenTimer = setTimeout(invoke, 0)
    }
    const onUpdate = (): void => {
      if (done || disposed || mySeq !== seq) return
      const ui = readyUi()
      if (ui !== undefined) scheduleOpen(ui)
    }
    cancelPending = finish
    timer = setTimeout(finish, REMOTE_SESSION_OPEN_TIMEOUT_MS)
    off = list.subscribe(onUpdate)
    onUpdate()
  }
  return {
    open,
    dispose: () => {
      disposed = true
      cancel()
    },
  }
}

function openSessionFromRoute(ctx: ClientContext, sessionId: SessionId): () => void {
  let consumed = false
  let cancelled = false
  let fiber: { dispose?: () => unknown } | undefined
  let disposeRequested = false
  let fiberDisposed = false
  const routeSessionId = String(sessionId).trim()
  const disposeFiber = (): void => {
    if (fiber === undefined) {
      disposeRequested = true
      return
    }
    if (fiberDisposed) return
    fiberDisposed = true
    const handle = fiber
    fiber = undefined
    try { handle?.dispose?.() } catch {}
  }
  const cancel = (): void => {
    cancelled = true
    disposeFiber()
    clearInjectedPendingRouteSessionIf(routeSessionId)
  }
  const tryOpen = (live: UiWorkspaceLike | undefined): boolean => {
    if (consumed || cancelled || live === undefined) return false
    if (isPwaAuthLost()) {
      cancelled = true
      disposeFiber()
      clearInjectedPendingRouteSessionIf(routeSessionId)
      return false
    }
    if (!isPhoneViewport()) return false
    consumed = true
    live.openSession(sessionId)
    clearInjectedPendingRouteSessionIf(routeSessionId)
    return true
  }
  if (tryOpen(ctx.get('uiWorkspace') as UiWorkspaceLike | undefined)) {
    setInjectedPendingRouteSession(null)
    return cancel
  }
  try {
    if (typeof ctx.inject === 'function') {
      if (!isPwaAuthLost() && isPhoneViewport()) {
        setInjectedPendingRouteSession(routeSessionId)
      }
      fiber = ctx.inject(['uiWorkspace'], (scoped) => {
        if (consumed || cancelled) {
          disposeFiber()
          clearInjectedPendingRouteSessionIf(routeSessionId)
          return
        }
        if (isPwaAuthLost()) {
          cancelled = true
          disposeFiber()
          clearInjectedPendingRouteSessionIf(routeSessionId)
          return
        }
        if (!isPhoneViewport()) {
          disposeFiber()
          clearInjectedPendingRouteSessionIf(routeSessionId)
          return
        }
        if (!tryOpen(scoped.get('uiWorkspace') as UiWorkspaceLike | undefined)) return
        disposeFiber()
      }) as unknown as { dispose?: () => unknown } | undefined
      if (fiber !== undefined && (consumed || cancelled || disposeRequested)) disposeFiber()
    }
  } catch {
    clearInjectedPendingRouteSessionIf(routeSessionId)
    // A host without uiWorkspace cannot route to a session.
  }
  return cancel
}

/**
 * Mobile-adaptive shell, browser half: injects the mobile stylesheet, then
 * contributes the directory toggle to the session header and the backdrop +
 * floating button to the shell overlay.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-a11y-tokens'
    tag.textContent = A11Y_TOKENS_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: a11y tokens')

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-notifications'
    tag.textContent = NOTIFICATION_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: notification tokens and primitives')

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-confirm-dialog'
    tag.textContent = CONFIRM_DIALOG_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: confirm dialog styles')

  ctx.slots.inject('shell.overlay', () =>
    ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'zr-confirm-dialog',
        order: 95,
      },
      ConfirmDialogHost,
    ),
  )

  // 2.0.0 设置页：必须在桌面门之前注册——桌面端 App 里手机外壳整体不生效，
  // 但设置页必须生效（主服务端就是桌面端）。字典、设置页样式与设置表单服务
  // 的按需注入都在 registerSettingsPage 里（那个服务名绝不进顶层的 inject
  // 数组，否则没有该服务的环境整个界面半边都加载不了）。
  registerSettingsPage(ctx, SettingsSection)

  // GW-10 网关配置引导「让手机连上来」：同样在桌面门之前注册——桌面端 App
  // 正是主服务端，wizard 恰好是它最有用的入口。部件自身三重门控：subject
  // 过滤（kind === 'row' && pkg.name === 'dsh-zen-remote'）、保存角色检查
  // （client 角色不渲染）、viaGateway 时全部操作禁用。样式全部作用在组件
  // 自身的 data 属性下，≥1024px 的其他页面逐像素不受影响。
  registerGatewayWizard(ctx, GatewayWizard)

  // T33b 会话共享的三个入口里前两个（标题行远程图标、会话右键菜单项）：
  // 同样必须在桌面门之前注册——桌面端 App 就是主服务端，图标和菜单恰好
  // 住在它的标题行与会话菜单里。部件自身按数据降级：shares 路由 404
  // （子客户端部署没有这条路由）时渲染为空；手机外壳下样式表把
  // header.actions 全量隐藏（styles/header.css.ts），图标也就不订阅
  // （subscribeIfNotPhoneShell）——订阅是轮询的燃料，不订阅就不发
  // admin/shares 请求。设置页的共享列表在 SettingsSection 内部，随设置
  // 页已在门之前。
  registerRemoteShareUi(ctx, RemoteHeaderIcon, RemoteShareMenuItem)

  // T34 子客户端的远程状态两件套（标题行连接图标、composer 横幅）：同样在
  // 桌面门之前注册——桌面端 App 也能以 client 角色接入服务端。部件自身按
  // 数据降级：只在虚拟 id 会话渲染、首次 GET 应答前不渲染，所以主服务端
  // 的页面上两者都是空，桌面保持逐像素 no-op；订阅本身也按虚拟 id 门控
  // （remote-status.ts 的 subscribeIfVirtual）——本地会话不建立订阅，
  // store 只在有订阅者时才轮询，主服务端的页面不白发 remote-status 请求。
  registerRemoteStatusUi(ctx, RemoteStatusIcon, RemoteComposerBanner)
  // T62 当前会话信号的上报：拦截层跑在后台 Node 进程里，读不到浏览器的
  // localStorage——由这里（唯一读得到宿主选择存储的地方）把「当前打开的
  // 会话」在值变化时 POST 给后台路由。同样在桌面门之前挂载：client 角色
  // 的桌面端 App 正是远程会话所在；只在探测出的子客户端角色下运行，主
  // 服务端的页面探测一次后就静默。
  // Both management endpoints reject requests through the gateway, including
  // auto-detected phones that have no data-lan-device attribute.
  const viaGateway = typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined)
  if (!viaGateway) mountCurrentSessionReporter(ctx)
  // 远程会话拖拽附件（RD-2）：document 级 capture 阶段的 drop 拦截。桌面端
  // 的同机零拷贝会把拖入的文件变成 `@本机绝对路径` chip，远程会话里服务端
  // 读不到这个路径——守卫把远程会话的文件拖拽改写成无路径 File 的合成
  // drop（宿主原生管道按浏览器拖拽走字节上传，再由 T51 的 fetch-route
  // 拦截经中继转服务端）。判定在 client-data/remote-drop.ts（纯函数），
  // 这里只做监听与重派发。同样必须在桌面门之前挂载：远程会话恰在桌面端
  // 全宽使用；三门全不中（本地会话 / 手机端无 bridge / 非受信事件）时
  // 零干预，主服务端的页面不受影响。
  mountRemoteDropGuard(ctx)
  // T64 服务端分组展开状态的记忆与恢复：宿主在工作区列表 ready 时会把不在
  // 列表里的分组展开记录清掉（retainAccountKeys），而本地工作区先 ready、
  // 服务端分组后并入，zr~ 键每次加载都被清掉、分组回到折叠。与上报器共用
  // 挂载点与角色判断（同一个 client-config 探测）、同样的 1 秒节拍（自己的
  // 定时器），逻辑在 remote-group-expansion.ts 自己的文件里。
  mountRemoteGroupExpansionKeeper(ctx)
  // T41b 的两个远程会话部件：fetch 改写（改动 / diff 面板的两条 /api GET）与
  // 远程会话标记（data-zr-remote-session + 隐藏「在服务端机器上打开」类入口
  // 的样式）。同样必须在桌面门之前注册——桌面窗口也可以是配对好的子客户端，
  // 改写与隐藏在它里面一样必要。改写只碰「同源 + 精确两条路径 + zr~ 虚拟
  // 会话 id」的 GET（remote-fetch.ts），宿主角色的桌面端（会话 id 永非虚拟）
  // 逐字节原样放行；标记属性只在虚拟会话打开时出现，卸载时还原。
  const clientRuleRegistry = createClientRuleRegistry(CLIENT_ADAPTER_RULES)
  ctx.effect(() => () => clientRuleRegistry.dispose(), 'dsh-zen-remote: client rule registry')
  ctx.effect(() => {
    let disposed = false
    let canAnnotateLocalPanel = false
    const uninstall = installRemoteApiFetch(window, {
      getAdapterRules: () => clientRuleRegistry.getRules(),
      shouldAnnotateLocal: () => canAnnotateLocalPanel,
    })
    void probeClientConfigRole().then((role) => {
      if (!disposed && (role === 'client' || role === 'peer')) {
        canAnnotateLocalPanel = true
      }
    })
    return () => {
      disposed = true
      uninstall()
    }
  }, 'dsh-zen-remote: remote api fetch')
  installRemoteSessionGuard(ctx, clientRuleRegistry)
  const clientService: ZenRemoteClientService = {
    apiVersion: 3,
    registerRule: (rule) => clientRuleRegistry.registerRule(rule),
    listRules: () => clientRuleRegistry.getRules().map((r) => r.plugin),
  }
  try {
    const provider = ctx as unknown as { provide?: (name: string, value: unknown) => void }
    if (typeof provider.provide === 'function') {
      provider.provide('zenRemoteClient', clientService)
    }
  } catch {
  }
  // T74 模型选单分组按会话归属显示：0.2.0 的 MenuGroup 的 aria-labelledby 只剩
  // useId（分组 id 不再出现在标记里），旧的 zr~ 前缀选择器失效——改为 effect 给
  // 分组打 data-zr-group 标（分类依据是虚拟分组名开头的不可见标记，见
  // client-data/model-group-side.ts），CSS 按标隐藏。同样必须在桌面门之前挂载：
  // 桌面端子客户端的模型选单一样要分侧，桌面无手机外壳不影响它。
  installModelGroupSide(ctx)

  // 侧栏隐藏无活跃共享会话的远程工作区（client / peer 角色，默认开启，见
  // effects/remote-workspace-visibility.ts）：必须在桌面门之前挂载，桌面壳
  // 内的子客户端 / 节点端同样生效；新建会话选工作区菜单（role="menu"）
  // 不受影响，仍可见全部工作区。
  installRemoteWorkspaceVisibility(ctx)
  // 桌面侧栏远程工作区增强（方案 A）：不改宿主原生树结构，只在
  // client / peer 角色且满足桌面范围（Electron 桌面壳任意宽度，或浏览器
  // 桌面断点 >= 1024px）下给远程工作区行加主机胶囊与右侧在线状态指示、
  // 分组计数头与会话相对时间；host 角色、手机与 768-1023px 平板抽屉、
  // 以及无远程行时零写入。同样必须在桌面门之前挂载，桌面壳内的子客户端
  // / 节点端同样生效。
  installRemoteWorkspaceSidebar(ctx)
  installRemoteWorkspaceGuard(ctx)
  installRemoteCheckResources(ctx)
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-workspace-manage'
    tag.textContent = WORKSPACE_MANAGE_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: workspace manage css')
  ctx.slots.inject('sidebar.workspaces.header.action', () =>
    ctx.slots.register(
      {
        name: 'sidebar.workspaces.header.action',
        id: 'zr-remote-workspace-add',
        order: 20,
        locale: NS,
        inject: () => ({ viaGateway }),
      },
      RemoteWorkspaceHeaderAction,
    ),
  )
  const remoteSessionOpener = createRemoteSessionOpener(ctx)
  ctx.effect(() => () => remoteSessionOpener.dispose(), 'dsh-zen-remote: remote workspace open session')
  ctx.slots.inject('shell.overlay', () => {
    const workspacesExt = ctx.workspaces as unknown as {
      environments?: {
        getSnapshot(): readonly RemoteEnvironmentLike[]
        subscribe(listener: () => void): () => void
      }
    }
    return ctx.slots.register(
      {
        name: 'shell.overlay',
        id: 'zr-remote-workspace-modals',
        order: 80,
        locale: NS,
        inject: () => ({
          openSession: (id: SessionId) => {
            remoteSessionOpener.open(id)
          },
          hooks: {
            environments: workspacesExt.environments ?? NO_ENVIRONMENTS_SOURCE,
          },
          statusStore: getRemoteStatusStore(),
          localApi: createLocalWorkspaceApi(ctx.workspaces as unknown as LocalWorkspacesServiceLike),
          viaGateway,
        }),
      },
      RemoteWorkspaceModals,
    )
  })
  if (!viaGateway) mountLegacyGatewayUpgradePrompt(ctx)

  // 2.2.6 远程会话产物下载：子客户端最常见的诉求是「把服务端工作区里刚产出的
  // 文件拿到本机」。DSH 官方的产物卡片只有预览，打开类动作（present.open /
  // open-in-app）作用于跑 DSH 的那台机器，远程会话里被样式表整组隐藏——
  // 也就是说此前客户端根本没有把文件落到本机磁盘的入口。两个入口共用同一个
  // 「读中继 + 浏览器下载」实现（RemoteFileDownload.tsx + remote-file-save.ts）：
  // deliverable 卡片上的按钮从卡片自己的预览按钮 title 取绝对路径，
  // 文档预览头的按钮直接拿 owner 给的 absolutePath；两者都只在虚拟会话渲染，
  // 主服务端与本地会话逐像素 no-op。同样在桌面门之前注册——client 角色的
  // 桌面端 App 正是远程会话所在。
  const remoteFileActions = createRemoteFileActions(ctx)
  ctx.effect(() => () => remoteFileActions.dispose(), 'dsh-zen-remote: remote file actions')
  ctx.slots.inject('deliverables.file.actions', () =>
    ctx.slots.register(
      {
        name: 'deliverables.file.actions',
        id: 'zr-download',
        order: 40,
        locale: NS,
        inject: () => ({ fileActions: remoteFileActions }),
      },
      DeliverableDownload,
    ),
  )
  ctx.slots.inject('deliverables.review.file.actions', () =>
    ctx.slots.register(
      {
        name: 'deliverables.review.file.actions',
        id: 'zr-download',
        order: 40,
        locale: NS,
        inject: () => ({ fileActions: remoteFileActions }),
      },
      ReviewFileDownload,
    ),
  )
  ctx.slots.inject('sidebar.right.tab.document.actions', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.tab.document.actions',
        id: 'zr-download',
        order: 40,
        locale: NS,
        inject: () => ({ fileActions: remoteFileActions }),
      },
      DocumentDownload,
    ),
  )
  ctx.slots.inject('sidebar.right.tab.document.unpreviewable', () =>
    ctx.slots.register(
      {
        name: 'sidebar.right.tab.document.unpreviewable',
        id: 'zr-download',
        order: 40,
        locale: NS,
        inject: () => ({ fileActions: remoteFileActions }),
      },
      DocumentUnpreviewableDownload,
    ),
  )

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote-desktop-onboarding'
    tag.textContent = DESKTOP_ONBOARDING_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: desktop onboarding css')
  const openPluginsPanel = (): void => {
    try {
      ctx.layout.selectPanel('plugins' as MainPanelId)
    } catch {
    }
  }
  ctx.slots.inject('sidebar.footer.action', () =>
    ctx.slots.register(
      {
        name: 'sidebar.footer.action',
        id: 'zr-desktop-onboarding',
        order: 1,
        locale: NS,
        inject: () => ({ openPluginsPanel }),
      },
      DesktopOnboardingPill,
    ),
  )

  // Desktop gate (DSH 0.1.7): the official Electron shell can be dragged
  // down to ~520px wide, where every width-based gate would flip the phone
  // shell on inside the desktop app. Inside that shell this plugin is a
  // complete no-op — no stylesheet, no effects, no slot entries, which is
  // bit-for-bit "not installed" and also retires the desktop-fold knobs
  // there (they exist for narrow desktop *browsers*, which never carry the
  // dshDesktop bridge). See compat/desktop.ts for the marker's provenance.
  if (isDesktopShell()) return

  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote'
    tag.dataset.pluginCss = 'dsh-zen-remote/mobile.css'
    tag.textContent = MOBILE_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-mobile-nav: styles')

  installDebugBadge(ctx)

  installPhoneChrome(ctx)

  // Standalone-PWA only: undo the WebKit keyboard bug that permanently steals
  // the status-bar height from the viewport (the ~60px band under the
  // composer and the session list). No-op in any browser tab.
  installViewportHeal(ctx)

  // Registered after the heal so a viewport that heals is measured healed:
  // when the strip is real, drop the home-indicator padding that would only
  // stack more blank page on top of it.
  installSunkInset(ctx)

  installAionuiCompat(ctx)

  // Phone: tapping a file's @-reference in the workbench closes the panel —
  // the conversation returning with the fresh mention IS the tap feedback.
  installWorkbenchRefClose(ctx)

  // Session header running-status dot (S2): no official element exists to
  // reposition, so this reads ctx.sessions directly and self-draws via CSS.
  installHeaderStatusDot(ctx)

  // S6: content-area swipe (Chat/Trajectory) + sheet drag-to-close.
  installGestures(ctx)

  // S8: fold a turn's process (tool calls, injected context, slash commands,
  // Think rows) behind one summary chip. Chat view only, phone only — see
  // effects/turn-fold.ts for why the keyed conversation.chat.node seat could
  // not carry this.
  installTurnFold(ctx)
  installModalBack(ctx)
  installNativeTriggerOverlay(ctx)
  // Third-party composer entries (speed chip, vision toggle) move into the
  // model sheet — the row has no width to spare and both are model settings.
  installModelSheetExtras(ctx)
  // T70: the permission menu portals to body on DSH 0.2.0 — mark it so
  // composer.css section 4 can still make it the bottom sheet.
  installPermissionSheet(ctx)

  // "内测声明" first-run notice: keep it visible (CSS-hiding it leaked the
  // dialog's #root inert lock — see effects/welcome-notice.ts) and offer a
  // per-browser "不再弹出" opt-out instead.
  installWelcomeNoticeOptOut(ctx)

  // S9: opening a session must not pop the phone keyboard — the official
  // composer autofocuses on every sessionId change; keep focus only when the
  // user tapped the composer (or typed) themselves.
  installKeyboardGuard(ctx)

  // S10: when the keyboard shrinks the visual viewport but the browser fails
  // to reveal the focused composer (issue #1 的「视口缩了页面没跟上」类环境),
  // translate the composer up by the occluded band. Inert everywhere else.
  installKeyboardAvoid(ctx)

  // Page-stack store (apply world) — created before any registration so
  // every slot below (the phone home screen, the session header's back
  // button) shares the exact same handle/instance.
  const nav = createNavStore()

  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'mobile-nav-toggle',
    order: 10,
    locale: NS,
    inject: () => ({
      toggleSidebar: () => ctx.layout.toggleSidebar(),
    }),
  }, MobileNavToggle))

  // Session header back button + Chat/Trajectory view-switch row (S2).
  // Renders unconditionally; CSS (styles/header.css.ts) keeps it hidden at
  // >= 768px. Order is irrelevant here — the phone stylesheet hides every
  // other header.actions entry and only re-shows this one.
  //
  // No `store: nav` here: this slot is session-scope while `nav` already
  // mounts at shell.overlay's root scope, and a handle can only mount
  // under one scope (runtime throws otherwise — see nav-store.ts). The
  // back button dispatches GO_HOME_EVENT and MobileHome applies it.
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: 'mobile-header-actions',
    order: 0,
    locale: NS,
    // Activity-pill data (subagent catalog + job roster), see activityInject.
    inject: () => activityInject(ctx),
  }, MobileHeaderActions))

  // Session-info entry (placeholder — S4 owns the sheet) + workbench entry
  // (see MobileSessionHeader.tsx for the trigger).
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'mobile-header-utilities',
    order: 0,
    locale: NS,
  }, MobileHeaderUtilities))

  // Session-info sheet (S4): a second, sibling entry on the SAME slot as
  // the ⓘ button above — it listens for the CustomEvent that button fires
  // instead of sharing render state with it. Session scope gives this
  // entry useProjection/sessionId (the stats grid) for free alongside the
  // always-present useSessions/useWorkspaces (see MobileSessionInfo.tsx's
  // header comment for the full mount-point tradeoff against shell.overlay).
  ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
    name: 'conversation.session.header.utilities',
    id: 'mobile-session-info',
    order: 10,
    locale: NS,
    // The factory's own sessionId param is unused: every function below
    // takes its own session id explicitly (they're generic action bindings
    // reused verbatim, not closures over one particular session). The
    // spread adds the activity-pill data (subagent catalog + job roster for
    // the info-sheet badges), see activityInject.
    inject: (_sessionId: SessionId) => ({
      ...activityInject(ctx),
      // T67: the SAME page-wide shares store the header icon and the menu
      // item read — the row subscribes only while the sheet is open, so no
      // second poll loop and no phone-shell polling either.
      shares: getSharesStore(),
      forkSession: (id: SessionId) => ctx.sessions.fork({ sessionId: id }),
      // 0.1.7: ctx.sessions.open is gone; uiWorkspace.openSession is the one
      // navigation entry (also what the official subagent catalog uses).
      // Lazy lookup like every other uiWorkspace binding here: the callback
      // runs on a user tap, by which time the service is registered.
      openSession: (id: SessionId) => {
        const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
        if (ui === undefined) console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot open session', id)
        else ui.openSession(id)
      },
      renameSession: (id: SessionId, title: string) => ctx.sessions.binding(id)?.session.rename(title),
      archiveSession: (id: SessionId) => {
        const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
        if (ui === undefined) {
          console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot archive session', id)
          return Promise.resolve()
        }
        return ui.archiveSession(id)
      },
      downloadSessionLog: (id: SessionId) => ctx.sessionLogDownload.download(id),
    }),
  }, MobileSessionInfo))

  // Composer attachment seat (S7). Registered unconditionally;
  // styles/composer.css.ts hides it at >= 768px and orders it into the
  // leftmost seat of the phone composer row.
  //
  // No `inject` here: every attachment now rides the host upload route and
  // the standard session props (`sessionId`, `inputActions`), so the button
  // needs nothing bound off ctx. S7.1 removed the session.prompt binding that
  // used to send inlineable images straight into the conversation.
  ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'mobile-attach',
    order: 0,
    locale: NS,
  }, MobileAttachButton))

  // Attachment preview row (S7.1), above the composer card. Renders purely
  // off the draft's @.dsh-uploads/ tokens — see MobileAttachChips.tsx. Order 0
  // puts it left of the git branch chip (order 100) on the shared dock line.
  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'mobile-attach-chips',
    order: 0,
    locale: NS,
  }, MobileAttachChips))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'mobile-nav-overlay',
    order: 10,
    locale: NS,
    inject: () => ({
      toggleSidebar: () => ctx.layout.toggleSidebar(),
    }),
  }, MobileNavOverlay))

  // Phone app shell (< 768px): the full-screen session list that is level 1
  // of the page stack. Owns the `nav` handle created above (root scope);
  // the session header's back button listens for GO_HOME_EVENT instead of
  // sharing the handle directly (see nav-store.ts and the comment above).
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'mobile-home',
    order: 20,
    locale: NS,
    store: nav,
    inject: () => ({
      ...connectionInject(ctx),
      // Same uiWorkspace.openSession binding as the session-info sheet above.
      openSession: (id: SessionId) => {
        const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
        if (ui === undefined) console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot open session', id)
        else ui.openSession(id)
      },
      // uiWorkspace 懒查：回调是用户点击才跑，服务那时必已注册（inject 不含
      // uiWorkspace，启动时可能先于它注册，不能启动查一次就用）。
      startSession: (workspaceId?: WorkspaceId) => {
        const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
        if (ui === undefined) console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot start a session')
        else ui.startSession(workspaceId)
      },
      // S5 session-log chip — the same service call MobileDrawerFooter uses.
      downloadSessionLog: (id: SessionId) => ctx.sessionLogDownload.download(id),
      archiveSession: (id: SessionId) => {
        const ui = ctx.get('uiWorkspace') as UiWorkspaceLike | undefined
        if (ui === undefined) {
          console.warn('[dsh-zen-remote] uiWorkspace service unavailable; cannot archive session', id)
          return Promise.resolve()
        }
        return ui.archiveSession(id)
      },
      openSettingsDirect: () => {
        const nav = ctx.get('settingsNavigation') as { open?: (target: { section: string }) => void } | undefined
        if (nav === undefined || nav === null || typeof nav.open !== 'function') return false
        nav.open({ section: 'general' })
        return true
      },
      openPluginsPanel,
    }),
  }, MobileHome))

  // Session log download, relocated from the session header to the drawer
  // footer on mobile (the header capsule is hidden by CSS); the drawer
  // footer also hosts the Files action that opens the dsh-web-ui explorer
  // sheet.
  //
  // Footer stacking relies on the list-slot sort by (priority, order):
  // dsh-remote-web-ui leaves it unset (default 0, its two icon buttons stay
  // on top) and dsh-usage-stats uses 10. Order 5 keeps the Files + Session
  // log pills directly under the icon row with the usage/balance badge
  // below them — instead of a tie at 10 where registration order could
  // wedge the badge between the icons and the pills.
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'mobile-nav-session-log',
    order: 5,
    locale: NS,
    inject: () => ({
      // The footer slot contract hands the id over as a loose string;
      // download() wants the branded SessionId — pure type-layer narrowing
      // (runtime value is a session id either way, same as MobileHome.tsx).
      downloadSessionLog: (sessionId: string) => ctx.sessionLogDownload.download(sessionId as SessionId),
      toggleSidebar: () => ctx.layout.toggleSidebar(),
    }),
  }, MobileDrawerFooter))

  ctx.effect(() => {
    const hasWindow = typeof window !== 'undefined'
    if (!hasWindow || typeof window.matchMedia !== 'function') return () => {}
    const query = window.matchMedia(PHONE_QUERY)
    if (!query || typeof query.addEventListener !== 'function') return () => {}
    let attached = false
    let coldStartHandled = false
    let authLostReached = false
    const pendingCancels = new Set<() => void>()
    const cancelPending = (): void => {
      for (const cancel of pendingCancels) {
        try { cancel() } catch {}
      }
      pendingCancels.clear()
    }
    const routeSession = (sessionId: string): void => {
      if (authLostReached || isPwaAuthLost()) return
      const cancel = openSessionFromRoute(ctx, sessionId as SessionId)
      const wrapped = (): void => {
        pendingCancels.delete(wrapped)
        cancel()
      }
      pendingCancels.add(wrapped)
    }
    const onNotificationClick = (event: Event): void => {
      if (!isPhoneViewport() || authLostReached || isPwaAuthLost()) return
      const bufferedSessionId = takeInjectedPendingNotificationSession()
      const detail = (event as CustomEvent<{ sessionId?: string | null; url?: string }>).detail
      const eventSessionId = typeof detail?.sessionId === 'string' ? detail.sessionId.trim() : ''
      const sessionId = eventSessionId || bufferedSessionId
      if (!sessionId) return
      if (!isMobileHomeMounted()) setPendingNotificationSession(sessionId)
      routeSession(sessionId)
    }
    const enable = (): void => {
      if (attached) return
      if (authLostReached || isPwaAuthLost()) return
      attached = true
      if (typeof window.addEventListener === 'function') {
        window.addEventListener(NOTIFICATION_CLICK_EVENT, onNotificationClick)
      }
      const bufferedSessionId = takeInjectedPendingNotificationSession()
      let coldStartSessionId = ''
      if (!coldStartHandled) {
        coldStartHandled = true
        coldStartSessionId = readColdStartSessionId()
      }
      const sessionId = bufferedSessionId || coldStartSessionId
      if (sessionId !== '') {
        if (!isMobileHomeMounted()) setPendingNotificationSession(sessionId)
        routeSession(sessionId)
      }
      if (coldStartSessionId !== '') removeSessionQueryParam()
    }
    const disable = (): void => {
      if (!attached) return
      attached = false
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener(NOTIFICATION_CLICK_EVENT, onNotificationClick)
      }
      cancelPending()
      setPendingNotificationSession(null)
      setInjectedPendingRouteSession(null)
    }
    const onAuthLost = (): void => {
      authLostReached = true
      markPwaAuthLost()
      cancelPending()
      setPendingNotificationSession(null)
      setInjectedPendingRouteSession(null)
    }
    const onChange = (event: MediaQueryListEvent): void => {
      if (event.matches) enable()
      else disable()
    }
    if (query.matches) enable()
    query.addEventListener('change', onChange)
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('dsh-pwa:auth-lost', onAuthLost)
    }
    return () => {
      try { query.removeEventListener('change', onChange) } catch {}
      if (typeof window.removeEventListener === 'function') {
        window.removeEventListener('dsh-pwa:auth-lost', onAuthLost)
      }
      disable()
    }
  }, 'dsh-mobile-nav: notification click session routing')

  // Share-card debug preview (ticket 03): renders the share-card template at
  // the top of the page so its layout is inspectable before the rasterizer
  // (ticket 04) exists. Registered ONLY with the URL param, so the no-param
  // path — including desktop — stays bit-for-bit untouched (same debug-param
  // exemption as ?mobile-nav-inset=, see debug.ts).
  if (new URLSearchParams(location.search).has('mobile-nav-share-preview')) {
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'share-preview',
      order: 30,
      locale: NS,
    }, SharePreview))
  }
}

// Type-only augmentation imports: pull the layout / conversation / sidebar
// SlotMap merges and the sessionLogDownload service typing into this program
// without any runtime import.
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-session-log-export/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: the renderer declares `ctx.slots` on the cordis Context (the
// service this plugin registers every slot through) and `dsh-subagent/client`
// types the subagent catalog projection entries the session header reads
// (projectionsBySession[].values.subagentCatalog on 0.1.7).
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-subagent/client'
