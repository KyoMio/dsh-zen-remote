import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { isViaGatewayContext } from '../pwa-install-guide.ts'
import { clearZenToast, showZenToast } from '../notifications/toast-bus.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { mutationTouchesSelector } from './dom-observer-bus.ts'
import {
  classifyRemoteWorkspaceMenuLabel,
  classifyStructuredMenuItem,
  normalizeRemoteWorkspaceGuardLang,
  remoteCopyPathNotice,
  remoteWorkspaceActionHint,
  type ContextMenuTargetSnapshot,
  type RemoteWorkspaceActionKind,
  type RemoteWorkspaceGuardLang,
  type StructuredMenuItemMeta,
  type StructuredRemoteMenuDecision,
} from '../../client-data/remote-workspace-guard.ts'
import {
  getRemoteStatusStore,
  resolveServerStatusView,
  type RemoteStatusStore,
} from '../../client-data/remote-status.ts'
import {
  canManageRemoteServer,
  dispatchOpenWorkspaceManage,
  extractServerIdFromVirtualWorkspace,
} from '../../client-data/workspace-manage.ts'
import { fromVirtual } from '../../virtual-id.ts'

export const REMOTE_WS_UNSUPPORTED_ITEM_ATTR = 'data-zr-remote-ws-unsupported'
export const REMOTE_WS_HIDDEN_ITEM_ATTR = 'data-zr-remote-hide-item'
export const REMOTE_WS_HINT_TOAST_VALUE = 'remote-workspace-hint'

const REMOTE_WORKSPACE_KEY_PREFIX = 'workspace:zr~'
const CONTEXT_MENU_SELECTOR = '[data-context-menu]'
const MENU_ITEM_SELECTOR = 'button[role="menuitem"]'
const ANY_MENU_ITEM_SELECTOR = '[role="menuitem"]'
const SUBMENU_PANEL_SELECTOR = '[data-submenu-layout]'
const STRUCTURED_MENU_SELECTOR = `${CONTEXT_MENU_SELECTOR}, ${SUBMENU_PANEL_SELECTOR}`
const SUBMENU_TARGET_SELECTOR = `[role="menu"], ${SUBMENU_PANEL_SELECTOR}`
const ARIA_LINK_SELECTOR = '[aria-controls], [aria-owns]'
const ICON_SLOT_SELECTOR = '[data-slot="contextMenu.icon"]'
const ICON_SLOT_WITH_PLUGIN_SELECTOR = '[data-slot="contextMenu.icon"][data-plugin]'
const OBSERVER_ATTRIBUTE_FILTER = ['hidden', 'aria-hidden', 'style', 'aria-controls', 'aria-owns', 'data-icon', 'data-plugin']
const DEFAULT_TOAST_DURATION_MS = 3500
const PENDING_REMOTE_COPY_TTL_MS = 5000
const OPEN_LOCAL_SHORTCUT_ID = 'workspace.openLocal'
const OPEN_SHORTCUT_TOAST_DEBOUNCE_MS = 500
const LOCAL_SAVED_PATH_ENDPOINT = '/_dsh/zen-remote/client/local-saved-path'

export interface RemoteWorkspaceGuardManageRequest {
  readonly mode: 'edit' | 'delete'
  readonly workspaceId: string
  readonly serverId: string
}

export interface RemoteWorkspaceGuardOptions {
  probeRole?: (refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>
  lang?: () => RemoteWorkspaceGuardLang
  toastDurationMs?: number
  onHint?: (kind: RemoteWorkspaceActionKind, message: string) => void
  onCopyPathNotice?: (message: string, serverId: string) => void
  statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>
  onManageAction?: (request: RemoteWorkspaceGuardManageRequest) => void
  allowManage?: boolean
  reportLocalSavedPath?: (savedPath: string) => Promise<void> | void
}

interface ContextMenusActiveStoreLike {
  getSnapshot(): ContextMenuTargetSnapshot | null | undefined
  subscribe(listener: () => void): () => void
}

type ContextMenusNotifyFn = (message: string, ok?: boolean, ...rest: unknown[]) => unknown

interface ContextMenusServiceLike {
  readonly active?: ContextMenusActiveStoreLike
  notify?: ContextMenusNotifyFn
}

interface HookedContextMenusNotify {
  readonly service: ContextMenusServiceLike
  readonly original: ContextMenusNotifyFn
  readonly wrapped: ContextMenusNotifyFn
  readonly hadOwn: boolean
}

interface UiWorkspaceServiceLike {
  editProject?: (workspaceId: string, ...rest: unknown[]) => unknown
}

interface HookedUiWorkspace {
  readonly service: UiWorkspaceServiceLike
  readonly original: (workspaceId: string, ...rest: unknown[]) => unknown
  readonly wrapped: (workspaceId: string, ...rest: unknown[]) => unknown
  readonly hadOwn: boolean
}

type ShortcutResolveFn = (context: unknown) => unknown

interface ShortcutCommandLike {
  readonly id?: unknown
  resolve?: ShortcutResolveFn
}

interface ShortcutsServiceLike {
  readonly registry?: {
    readonly commands?: {
      get?: (id: string) => ShortcutCommandLike | undefined
    }
  }
  register?: (command: ShortcutCommandLike) => unknown
}

interface HookedShortcutRegister {
  readonly service: ShortcutsServiceLike
  readonly original: (command: ShortcutCommandLike) => unknown
  readonly wrapped: (command: ShortcutCommandLike) => unknown
  readonly hadOwn: boolean
}

interface HookedShortcutCommand {
  readonly original: ShortcutResolveFn
  readonly wrapped: ShortcutResolveFn
  readonly hadOwn: boolean
}

type FileActionsSaveFn = (source: unknown, mode?: unknown) => Promise<unknown>
type FileActionsCopyImageFn = (source: unknown) => Promise<unknown>

interface FileActionsServiceLike {
  save?: FileActionsSaveFn
  copyImage?: FileActionsCopyImageFn
}

interface HookedFileActions {
  readonly service: FileActionsServiceLike
  readonly originalSave?: FileActionsSaveFn | undefined
  readonly wrappedSave?: FileActionsSaveFn | undefined
  readonly hadOwnSave?: boolean | undefined
  readonly originalCopyImage?: FileActionsCopyImageFn | undefined
  readonly wrappedCopyImage?: FileActionsCopyImageFn | undefined
  readonly hadOwnCopyImage?: boolean | undefined
}

interface HiddenItemOrigState {
  readonly disabled: boolean
  readonly hadDisabledAttr: boolean
  readonly ariaHiddenAttr: string | null
  readonly tabIndexAttr: string | null
  readonly tabIndexProp: number | undefined
}

interface PendingRemoteCopyIntent {
  readonly serverId: string
  readonly serverName?: string | undefined
  readonly expiresAt: number
}

interface DisposableHandle {
  dispose?: () => unknown
}

interface DynamicClientContextLike {
  get?: (name: string) => unknown
  inject?: (
    deps: readonly string[],
    callback: (scoped: { get?: (name: string) => unknown }) => void,
  ) => unknown
}

function readContextMenusActiveStore(raw: unknown): ContextMenusActiveStoreLike | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const activeStore = (raw as ContextMenusServiceLike).active
  if (
    activeStore === null
    || activeStore === undefined
    || typeof activeStore !== 'object'
    || typeof activeStore.getSnapshot !== 'function'
    || typeof activeStore.subscribe !== 'function'
  ) {
    return undefined
  }
  return activeStore
}

function readUiWorkspaceService(raw: unknown): UiWorkspaceServiceLike | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const service = raw as UiWorkspaceServiceLike
  if (typeof service.editProject !== 'function') return undefined
  return service
}

function readShortcutsService(raw: unknown): ShortcutsServiceLike | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const service = raw as ShortcutsServiceLike
  if (typeof service.register !== 'function' && typeof service.registry?.commands?.get !== 'function') {
    return undefined
  }
  return service
}

function readFileActionsService(raw: unknown): FileActionsServiceLike | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object') return undefined
  const service = raw as FileActionsServiceLike
  if (typeof service.save !== 'function' && typeof service.copyImage !== 'function') return undefined
  return service
}

function isRemoteStructuredTarget(target: ContextMenuTargetSnapshot): boolean {
  const { kind, value } = target
  if (kind === 'url' || value === null || value === undefined || typeof value !== 'object') {
    return false
  }
  const record = value as Record<string, unknown>
  if (kind === 'workspace') {
    return typeof record.workspaceId === 'string' && fromVirtual(record.workspaceId) !== undefined
  }
  if (
    kind === 'directory'
    || kind === 'file'
    || kind === 'image'
    || kind === 'session'
    || kind === 'sessionHeader'
  ) {
    return typeof record.sessionId === 'string' && fromVirtual(record.sessionId) !== undefined
  }
  return false
}

function structuredTargetKey(target: ContextMenuTargetSnapshot): string {
  const value = target.value
  if (value === null || value === undefined || typeof value !== 'object') {
    return `${target.kind}:`
  }
  const record = value as Record<string, unknown>
  const parts = [target.kind]
  for (const field of ['workspaceId', 'sessionId', 'path', 'url', 'id']) {
    const fieldValue = record[field]
    if (typeof fieldValue === 'string' && fieldValue !== '') {
      parts.push(`${field}=${fieldValue}`)
    }
  }
  if (parts.length === 1) {
    try {
      parts.push(JSON.stringify(value))
    } catch {
      parts.push(Object.keys(record).sort().join(','))
    }
  }
  return parts.join('|')
}

function isSubmenuPanelElement(el: Element): boolean {
  return typeof el.matches === 'function' && el.matches(SUBMENU_PANEL_SELECTOR)
}

function isDisabledMenuItem(button: Element): boolean {
  if ((button as { disabled?: unknown }).disabled === true) return true
  if (button.getAttribute('aria-disabled') === 'true') return true
  return button.hasAttribute('disabled')
}

function readStructuredMenuItemMeta(
  button: Element,
  seenRevealBefore: boolean,
): StructuredMenuItemMeta {
  if (typeof button.querySelector !== 'function') {
    return { seenRevealBefore }
  }
  const iconSlot = button.querySelector(ICON_SLOT_WITH_PLUGIN_SELECTOR)
    ?? button.querySelector(ICON_SLOT_SELECTOR)
  if (iconSlot === null) {
    return { seenRevealBefore }
  }
  let plugin = iconSlot.getAttribute('data-plugin')
  if ((plugin === null || plugin === '') && typeof iconSlot.querySelector === 'function') {
    plugin = iconSlot.querySelector('[data-plugin]')?.getAttribute('data-plugin') ?? null
  }
  const hasImageIcon = typeof iconSlot.querySelector === 'function'
    && iconSlot.querySelector('img') !== null
  const svgEl = typeof iconSlot.querySelector === 'function'
    ? iconSlot.querySelector('svg[data-icon]')
    : null
  const icon = svgEl?.getAttribute('data-icon') ?? null
  return {
    plugin,
    icon,
    hasImageIcon,
    seenRevealBefore,
  }
}

function classifyMenuItemInMenu(
  target: ContextMenuTargetSnapshot | null | undefined,
  menu: Element,
  targetButton: Element,
): StructuredRemoteMenuDecision {
  let seenRevealBefore = isSubmenuPanelElement(menu)
  for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
    const decision = classifyStructuredMenuItem(
      target,
      readStructuredMenuItemMeta(button, seenRevealBefore),
    )
    if (button === targetButton) return decision
    if (decision.effect === 'hide' && decision.reason === 'reveal') {
      seenRevealBefore = true
    }
  }
  return { effect: 'allow' }
}

function detectGuardLang(): RemoteWorkspaceGuardLang {
  const docLang = typeof document !== 'undefined'
    ? document.documentElement?.getAttribute('lang') ?? ''
    : ''
  const navLang = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
    ? navigator.language
    : ''
  return normalizeRemoteWorkspaceGuardLang(docLang || navLang)
}

function elementOf(target: EventTarget | null): Element | null {
  if (target === null || typeof target !== 'object') return null
  const maybeNode = target as { nodeType?: number; parentElement?: Element | null }
  if (maybeNode.nodeType === 1) return target as Element
  if (maybeNode.nodeType === 3) return maybeNode.parentElement ?? null
  return null
}

function closestMatching(el: Element | null, selector: string): Element | null {
  if (el === null) return null
  if (typeof el.closest === 'function') return el.closest(selector)
  let cur: Element | null = el
  while (cur !== null) {
    if (typeof cur.matches === 'function' && cur.matches(selector)) return cur
    cur = cur.parentElement
  }
  return null
}

function isDescendantOf(el: Element, ancestor: Element): boolean {
  let cur: Element | null = el
  while (cur !== null) {
    if (cur === ancestor) return true
    cur = cur.parentElement
  }
  return false
}

function isElementInDocument(el: Element): boolean {
  if (typeof (el as { isConnected?: unknown }).isConnected === 'boolean') {
    return (el as { isConnected: boolean }).isConnected
  }
  if (document.body !== null && typeof document.body.contains === 'function') {
    return document.body.contains(el)
  }
  let cur: Element | null = el
  while (cur !== null) {
    if (cur === document.body || cur === document.documentElement) return true
    cur = cur.parentElement
  }
  return false
}

function isElementStrictlyHidden(el: Element): boolean {
  if (el.hasAttribute('hidden')) return true
  const style = (el as { style?: { display?: string; visibility?: string } }).style
  if (style?.display === 'none' || style?.visibility === 'hidden') return true
  const styleAttr = el.getAttribute('style')
  if (typeof styleAttr === 'string' && /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/i.test(styleAttr)) {
    return true
  }
  return false
}

function isElementHidden(el: Element, ignoreAriaHidden = false): boolean {
  if (isElementStrictlyHidden(el)) return true
  if (!ignoreAriaHidden && el.getAttribute('aria-hidden') === 'true') return true
  return false
}

function hasVisibleSubmenuPanel(): boolean {
  for (const panel of document.querySelectorAll(SUBMENU_PANEL_SELECTOR)) {
    if (!isElementStrictlyHidden(panel) && panel.getAttribute('aria-hidden') !== 'true') {
      return true
    }
  }
  return false
}

function collectAriaReferencedIds(el: Element | null, out: string[]): void {
  if (el === null) return
  for (const attr of ['aria-controls', 'aria-owns']) {
    const raw = el.getAttribute(attr)
    if (typeof raw === 'string' && raw.trim() !== '') {
      for (const part of raw.trim().split(/\s+/)) {
        if (part !== '' && !out.includes(part)) out.push(part)
      }
    }
  }
}

/**
 * Mediate remote context-menu actions and direct `uiWorkspace.editProject`
 * calls for `client` / `peer` roles. When DSH's structured `contextMenus.active`
 * store is available, classification uses target kind and icon/plugin metadata
 * (language-independent); when absent, falls back to the sidebar-tree label
 * guard. Stays completely inactive in `host` role.
 *
 * Must be registered before the `isDesktopShell()` gate so desktop-app
 * sub-clients and peers receive the same guard.
 */
export function installRemoteWorkspaceGuard(
  ctx: ClientContext,
  options: RemoteWorkspaceGuardOptions = {},
): void {
  const probeRole = options.probeRole ?? probeClientConfigRole
  const readLang = options.lang ?? detectGuardLang
  const toastDurationMs = options.toastDurationMs ?? DEFAULT_TOAST_DURATION_MS
  const viaGateway = typeof window !== 'undefined'
    && isViaGatewayContext(window, typeof document !== 'undefined' ? document : undefined)
  const allowManage = options.allowManage ?? true

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const ctxLike = ctx as unknown as DynamicClientContextLike
    let disposed = false
    let active = false
    let roleGeneration = 0
    let pendingRemoteWorkspaceId: string | undefined
    let pendingTriggerEl: Element | undefined
    let pendingTreeItem: Element | undefined
    let knownMenusBeforeTrigger = new Set<Element>()
    let guardedMenu: Element | undefined
    let guardedMenuExplicit = false
    let guardedMenuRetained = false
    let explicitOnlyPending = false
    let cancelPendingOnClose = false
    const annotatedItems = new Map<Element, string | null>()
    const hiddenItems = new Set<Element>()
    const hiddenItemOrigState = new WeakMap<Element, HiddenItemOrigState>()
    let guardedRemoteMenus = new WeakMap<Element, string>()
    let mutatingOwnDom = false
    let observer: MutationObserver | undefined
    let listenersAttached = false
    let activeStatusStore: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> | undefined
    let unsubscribeStatus: (() => void) | undefined
    let contextMenusActiveStore: ContextMenusActiveStoreLike | undefined
    let unsubscribeContextMenus: (() => void) | undefined
    let hookedContextMenusNotify: HookedContextMenusNotify | undefined
    let pendingRemoteCopy: PendingRemoteCopyIntent | undefined
    const pendingFileActionNotifies: Array<{ active: boolean }> = []
    let contextMenusFiber: DisposableHandle | undefined
    let uiWorkspaceFiber: DisposableHandle | undefined
    let hookedUiWorkspace: HookedUiWorkspace | undefined
    let shortcutsFiber: DisposableHandle | undefined
    let hookedShortcutRegister: HookedShortcutRegister | undefined
    const hookedShortcutCommands = new Map<ShortcutCommandLike, HookedShortcutCommand>()
    let fileActionsFiber: DisposableHandle | undefined
    let hookedFileActions: HookedFileActions | undefined
    let lastOpenShortcutSessionId: string | undefined
    let lastOpenShortcutHintAt = 0

    const currentMainSessionId = (): string | undefined => {
      const sessions = ctxLike.get?.('sessions') as {
        list?: { getSnapshot(): { readonly byId?: Readonly<Record<string, MobileSessionRow>> } | undefined }
      } | undefined
      const byId = sessions?.list?.getSnapshot()?.byId
      if (byId === undefined) return undefined
      const uiSession = ctxLike.get?.('uiSession') as { current?: { value?: { key?: unknown } } } | undefined
      const current = uiSession?.current?.value?.key
      return typeof current === 'string' && (byId[current]?.retainedBy?.mainView ?? 0) > 0
        ? current
        : mainSessionIdOf(byId)
    }

    const reportLocalSavedPath = async (savedPath: string): Promise<void> => {
      try {
        if (options.reportLocalSavedPath !== undefined) {
          await options.reportLocalSavedPath(savedPath)
          return
        }
        if (typeof fetch !== 'function') return
        await fetch(LOCAL_SAVED_PATH_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ path: savedPath }),
        })
      } catch {
      }
    }

    const canManageServer = (serverId: string): boolean => {
      if (!allowManage) return false
      const snap = activeStatusStore?.getSnapshot()
      if (
        options.allowManage === undefined
        && viaGateway
        && (snap?.stale === true || snap?.view?.workspaceManage !== true)
      ) {
        return false
      }
      return canManageRemoteServer(snap?.view, serverId)
    }

    const currentManageTarget = (): { workspaceId: string; serverId: string } | undefined => {
      if (!allowManage || pendingRemoteWorkspaceId === undefined) return undefined
      const serverId = extractServerIdFromVirtualWorkspace(pendingRemoteWorkspaceId)
      if (serverId === undefined) return undefined
      return canManageServer(serverId) ? { workspaceId: pendingRemoteWorkspaceId, serverId } : undefined
    }

    const lookupServerName = (serverId: string): string | undefined => {
      const store = activeStatusStore
        ?? options.statusStore
        ?? (typeof fetch === 'function' ? getRemoteStatusStore() : undefined)
      const view = store?.getSnapshot()?.view
      const name = resolveServerStatusView(view, serverId)?.serverName?.trim() ?? ''
      return name !== '' ? name : undefined
    }

    const removeToast = (): void => {
      clearZenToast(REMOTE_WS_HINT_TOAST_VALUE, document)
    }

    const showToast = (message: string): void => {
      showZenToast({
        message,
        tone: 'info',
        source: REMOTE_WS_HINT_TOAST_VALUE,
        durationMs: toastDurationMs,
        doc: document,
      })
    }

    const restoreAnnotatedItem = (el: Element): void => {
      const origTitle = annotatedItems.get(el)
      el.removeAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR)
      if (origTitle === null) {
        el.removeAttribute('title')
      } else if (origTitle !== undefined) {
        el.setAttribute('title', origTitle)
      }
      annotatedItems.delete(el)
    }

    const clearMenuAnnotations = (): void => {
      for (const el of [...annotatedItems.keys()]) {
        restoreAnnotatedItem(el)
      }
    }

    const restoreHiddenItem = (el: Element): void => {
      const prevMutating = mutatingOwnDom
      mutatingOwnDom = true
      try {
        el.removeAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR)
        const orig = hiddenItemOrigState.get(el)
        if (orig !== undefined) {
          hiddenItemOrigState.delete(el)
          const btn = el as HTMLButtonElement
          btn.disabled = orig.disabled
          if (orig.hadDisabledAttr) {
            if (!el.hasAttribute('disabled')) el.setAttribute('disabled', '')
          } else {
            el.removeAttribute('disabled')
          }
          if (orig.ariaHiddenAttr === null) {
            el.removeAttribute('aria-hidden')
          } else if (el.getAttribute('aria-hidden') !== orig.ariaHiddenAttr) {
            el.setAttribute('aria-hidden', orig.ariaHiddenAttr)
          }
          if (orig.tabIndexAttr === null) {
            el.removeAttribute('tabindex')
            if (orig.tabIndexProp !== undefined && btn.tabIndex !== orig.tabIndexProp) {
              btn.tabIndex = orig.tabIndexProp
            }
          } else if (el.getAttribute('tabindex') !== orig.tabIndexAttr) {
            el.setAttribute('tabindex', orig.tabIndexAttr)
          }
        }
      } finally {
        mutatingOwnDom = prevMutating
      }
      hiddenItems.delete(el)
    }

    const pruneDisconnectedItems = (): void => {
      for (const el of [...annotatedItems.keys()]) {
        if (!isElementInDocument(el)) annotatedItems.delete(el)
      }
      for (const el of [...hiddenItems]) {
        if (!isElementInDocument(el)) hiddenItems.delete(el)
      }
    }

    const clearHiddenItems = (): void => {
      for (const el of [...hiddenItems]) {
        restoreHiddenItem(el)
      }
    }

    const clearLegacyState = (): void => {
      pendingRemoteWorkspaceId = undefined
      pendingTriggerEl = undefined
      pendingTreeItem = undefined
      knownMenusBeforeTrigger.clear()
      guardedMenu = undefined
      guardedMenuExplicit = false
      guardedMenuRetained = false
      explicitOnlyPending = false
      cancelPendingOnClose = false
    }

    const clearGuardState = (): void => {
      clearLegacyState()
      clearMenuAnnotations()
      clearHiddenItems()
      guardedRemoteMenus = new WeakMap<Element, string>()
      pendingRemoteCopy = undefined
      pendingFileActionNotifies.length = 0
      lastOpenShortcutSessionId = undefined
      lastOpenShortcutHintAt = 0
    }

    const annotateUnsupportedItem = (
      button: Element,
      kind: RemoteWorkspaceActionKind,
      lang: RemoteWorkspaceGuardLang,
    ): void => {
      if (hiddenItems.has(button)) restoreHiddenItem(button)
      if (!annotatedItems.has(button)) {
        annotatedItems.set(button, button.hasAttribute('title') ? button.getAttribute('title') : null)
      }
      if (button.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR) !== kind) {
        button.setAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR, kind)
      }
      const hint = remoteWorkspaceActionHint(kind, lang)
      if (button.getAttribute('title') !== hint) {
        button.setAttribute('title', hint)
      }
    }

    const markHiddenItem = (button: Element): void => {
      if (annotatedItems.has(button)) restoreAnnotatedItem(button)
      const btn = button as HTMLButtonElement
      if (!hiddenItemOrigState.has(button)) {
        hiddenItemOrigState.set(button, {
          disabled: btn.disabled === true,
          hadDisabledAttr: button.hasAttribute('disabled'),
          ariaHiddenAttr: button.hasAttribute('aria-hidden') ? button.getAttribute('aria-hidden') : null,
          tabIndexAttr: button.hasAttribute('tabindex') ? button.getAttribute('tabindex') : null,
          tabIndexProp: typeof btn.tabIndex === 'number' ? btn.tabIndex : undefined,
        })
      }
      hiddenItems.add(button)
      const prevMutating = mutatingOwnDom
      mutatingOwnDom = true
      try {
        if (button.getAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR) !== '1') {
          button.setAttribute(REMOTE_WS_HIDDEN_ITEM_ATTR, '1')
        }
        btn.disabled = true
        if (!button.hasAttribute('disabled')) {
          button.setAttribute('disabled', '')
        }
        if (button.getAttribute('aria-hidden') !== 'true') {
          button.setAttribute('aria-hidden', 'true')
        }
        btn.tabIndex = -1
        if (button.getAttribute('tabindex') !== '-1') {
          button.setAttribute('tabindex', '-1')
        }
      } finally {
        mutatingOwnDom = prevMutating
      }
    }

    const readControlledIds = (): string[] => {
      if (pendingTriggerEl === undefined) return []
      const ids: string[] = []
      collectAriaReferencedIds(pendingTriggerEl, ids)
      if (ids.length === 0) {
        const triggerAncestor = closestMatching(pendingTriggerEl, ARIA_LINK_SELECTOR)
        if (
          triggerAncestor !== null
          && (pendingTreeItem === undefined || isDescendantOf(triggerAncestor, pendingTreeItem))
        ) {
          collectAriaReferencedIds(triggerAncestor, ids)
        }
      }
      return ids
    }

    const findExplicitControlledMenu = (menus: Element[], controlledIds: string[]): Element | undefined => {
      if (controlledIds.length === 0) return undefined
      let currentMatch: Element | undefined
      let fallbackMatch: Element | undefined
      for (const menu of menus) {
        const menuId = menu.getAttribute('id')
        if (menuId !== null && controlledIds.includes(menuId)) {
          if (!knownMenusBeforeTrigger.has(menu)) {
            return menu
          }
          if (menu === guardedMenu) {
            currentMatch = menu
          } else if (fallbackMatch === undefined) {
            fallbackMatch = menu
          }
        }
      }
      return currentMatch ?? fallbackMatch
    }

    const resolveGuardedMenu = (): Element | undefined => {
      if (pendingRemoteWorkspaceId === undefined) {
        if (guardedMenu !== undefined) clearGuardState()
        return undefined
      }
      const submenuOpen = hasVisibleSubmenuPanel()
      const menus = Array.from(document.querySelectorAll(CONTEXT_MENU_SELECTOR))
        .filter((menu) => !isElementHidden(menu, submenuOpen))
      const controlledIds = readControlledIds()
      if (controlledIds.length > 0 && !cancelPendingOnClose) {
        const explicitMatch = findExplicitControlledMenu(menus, controlledIds)
        if (explicitMatch !== undefined) {
          if (explicitMatch !== guardedMenu) {
            guardedMenu = explicitMatch
            guardedMenuExplicit = true
            guardedMenuRetained = false
          } else {
            guardedMenuExplicit = true
          }
          explicitOnlyPending = false
          return guardedMenu
        }
      }
      if (cancelPendingOnClose) {
        if (guardedMenu !== undefined && isElementInDocument(guardedMenu) && !isElementHidden(guardedMenu, submenuOpen)) {
          return guardedMenu
        }
        if (guardedMenu !== undefined) {
          clearGuardState()
        }
        return undefined
      }
      const handleExitedGuardedMenu = (): undefined => {
        if (controlledIds.length > 0) {
          if (guardedMenuExplicit) explicitOnlyPending = true
          guardedMenu = undefined
          guardedMenuExplicit = false
          guardedMenuRetained = false
          return undefined
        }
        clearGuardState()
        return undefined
      }
      if (guardedMenu !== undefined && !guardedMenuRetained) {
        if (isElementInDocument(guardedMenu) && !isElementHidden(guardedMenu, submenuOpen)) return guardedMenu
        return handleExitedGuardedMenu()
      }
      if (!explicitOnlyPending) {
        const newMenus = menus.filter((menu) => !knownMenusBeforeTrigger.has(menu))
        if (newMenus.length > 0) {
          if (pendingTreeItem !== undefined) {
            for (const nested of Array.from(pendingTreeItem.querySelectorAll(CONTEXT_MENU_SELECTOR))) {
              if (!isElementHidden(nested, submenuOpen) && !knownMenusBeforeTrigger.has(nested)) {
                guardedMenu = nested
                guardedMenuExplicit = false
                guardedMenuRetained = false
                return guardedMenu
              }
            }
          }
          guardedMenu = newMenus[newMenus.length - 1]
          guardedMenuExplicit = false
          guardedMenuRetained = false
          return guardedMenu
        }
      }
      if (guardedMenu !== undefined) {
        if (isElementInDocument(guardedMenu) && !isElementHidden(guardedMenu, submenuOpen)) return guardedMenu
        return handleExitedGuardedMenu()
      }
      return undefined
    }

    const syncStructuredMenus = (): void => {
      const target = contextMenusActiveStore?.getSnapshot() ?? null
      if (target === null || target === undefined) {
        pruneDisconnectedItems()
        return
      }
      const submenuOpen = hasVisibleSubmenuPanel()
      const menus = Array.from(document.querySelectorAll(STRUCTURED_MENU_SELECTOR))
        .filter((menu) => !isElementHidden(menu, submenuOpen))
      if (menus.length === 0) {
        pruneDisconnectedItems()
        return
      }
      const activeKey = structuredTargetKey(target)
      const activeIsRemote = isRemoteStructuredTarget(target)
      const lang = readLang()
      const liveAnnotated = new Set<Element>()
      const liveHidden = new Set<Element>()
      const visitedButtons = new Set<Element>()
      for (const menu of menus) {
        const guardedKey = guardedRemoteMenus.get(menu)
        if (guardedKey !== undefined && guardedKey !== activeKey) {
          for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
            if (hiddenItems.has(button)) liveHidden.add(button)
            if (annotatedItems.has(button)) liveAnnotated.add(button)
          }
          continue
        }
        if (activeIsRemote) {
          guardedRemoteMenus.set(menu, activeKey)
        }
        let seenRevealBefore = isSubmenuPanelElement(menu)
        for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
          if (visitedButtons.has(button)) continue
          visitedButtons.add(button)
          const decision = classifyStructuredMenuItem(
            target,
            readStructuredMenuItemMeta(button, seenRevealBefore),
          )
          if (decision.effect === 'hide') {
            if (decision.reason === 'reveal') seenRevealBefore = true
            liveHidden.add(button)
            markHiddenItem(button)
          } else if (decision.effect === 'takeover-or-hint') {
            if (!canManageServer(decision.serverId)) {
              liveAnnotated.add(button)
              annotateUnsupportedItem(button, decision.kind, lang)
            } else {
              if (annotatedItems.has(button)) restoreAnnotatedItem(button)
              if (hiddenItems.has(button)) restoreHiddenItem(button)
            }
          } else if (decision.effect === 'hint') {
            liveAnnotated.add(button)
            annotateUnsupportedItem(button, decision.kind, lang)
          } else {
            if (annotatedItems.has(button)) restoreAnnotatedItem(button)
            if (hiddenItems.has(button)) restoreHiddenItem(button)
          }
        }
      }
      for (const el of [...annotatedItems.keys()]) {
        if (!liveAnnotated.has(el)) {
          if (isElementInDocument(el)) restoreAnnotatedItem(el)
          else annotatedItems.delete(el)
        }
      }
      for (const el of [...hiddenItems]) {
        if (!liveHidden.has(el)) {
          if (isElementInDocument(el)) restoreHiddenItem(el)
          else hiddenItems.delete(el)
        }
      }
    }

    const syncMenus = (): void => {
      if (!active) {
        clearGuardState()
        return
      }
      if (contextMenusActiveStore !== undefined) {
        syncStructuredMenus()
        return
      }
      const menu = resolveGuardedMenu()
      if (menu === undefined) {
        clearMenuAnnotations()
        return
      }
      const lang = readLang()
      const canManage = currentManageTarget() !== undefined
      const liveButtons = new Set<Element>()
      for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
        const kind = classifyRemoteWorkspaceMenuLabel(button.textContent ?? '')
        const shouldBlock = kind === 'reveal' || kind === 'archive-all' || (kind !== undefined && !canManage)
        if (shouldBlock && kind !== undefined) {
          liveButtons.add(button)
          annotateUnsupportedItem(button, kind, lang)
        } else if (annotatedItems.has(button)) {
          restoreAnnotatedItem(button)
        }
      }
      for (const el of [...annotatedItems.keys()]) {
        if (!liveButtons.has(el)) {
          restoreAnnotatedItem(el)
        }
      }
    }

    const armRemoteWorkspace = (wsId: string, triggerEl: Element, treeItem: Element): void => {
      cancelPendingOnClose = false
      explicitOnlyPending = false
      if (pendingRemoteWorkspaceId === wsId) {
        if (guardedMenu === undefined) {
          pendingTriggerEl = triggerEl
          pendingTreeItem = treeItem
          syncMenus()
          return
        }
        if (isElementInDocument(guardedMenu) && !isElementHidden(guardedMenu, hasVisibleSubmenuPanel())) {
          pendingTriggerEl = triggerEl
          pendingTreeItem = treeItem
          knownMenusBeforeTrigger = new Set(document.querySelectorAll(CONTEXT_MENU_SELECTOR))
          guardedMenuExplicit = false
          guardedMenuRetained = true
          syncMenus()
          return
        }
      }
      clearGuardState()
      pendingRemoteWorkspaceId = wsId
      pendingTriggerEl = triggerEl
      pendingTreeItem = treeItem
      knownMenusBeforeTrigger = new Set(document.querySelectorAll(CONTEXT_MENU_SELECTOR))
      syncMenus()
    }

    const isInsideGuardedSubmenu = (el: Element, menu: Element): boolean => {
      if (closestMatching(el, SUBMENU_PANEL_SELECTOR) !== null) return true
      const referencedIds: string[] = []
      for (const item of menu.querySelectorAll(ANY_MENU_ITEM_SELECTOR)) {
        collectAriaReferencedIds(item, referencedIds)
      }
      if (referencedIds.length === 0) return false
      let cur: Element | null = el
      while (cur !== null) {
        const id = cur.getAttribute('id')
        if (
          id !== null
          && referencedIds.includes(id)
          && typeof cur.matches === 'function'
          && cur.matches(SUBMENU_TARGET_SELECTOR)
        ) {
          return true
        }
        cur = cur.parentElement
      }
      return false
    }

    const isInsideGuardedMenuOrSubmenu = (el: Element): boolean => {
      if (guardedMenu === undefined || !isElementInDocument(guardedMenu) || isElementHidden(guardedMenu, hasVisibleSubmenuPanel())) {
        return false
      }
      return isDescendantOf(el, guardedMenu) || isInsideGuardedSubmenu(el, guardedMenu)
    }

    const updateTargetFromEvent = (event: Event, allowArm: boolean, sync = true): void => {
      if (sync) syncMenus()
      const targetEl = elementOf(event.target)
      if (targetEl === null) return
      if (isInsideGuardedMenuOrSubmenu(targetEl)) return
      const treeItem = closestMatching(targetEl, '[role="treeitem"]')
      if (treeItem !== null) {
        const key = treeItem.getAttribute('data-row-key') ?? ''
        if (key.startsWith(REMOTE_WORKSPACE_KEY_PREFIX)) {
          const wsId = key.slice('workspace:'.length)
          if (allowArm) {
            armRemoteWorkspace(wsId, targetEl, treeItem)
          } else if (pendingRemoteWorkspaceId !== undefined && pendingRemoteWorkspaceId !== wsId) {
            clearGuardState()
          }
          return
        }
        clearGuardState()
        return
      }
      clearGuardState()
    }

    const onTriggerPointerOrContext = (event: Event): void => {
      if (contextMenusActiveStore !== undefined) return
      updateTargetFromEvent(event, true)
    }

    const dismissContextMenu = (): void => {
      try {
        if (typeof KeyboardEvent === 'function') {
          document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        }
      } catch {
        // Best-effort menu dismissal in minimal DOM test harnesses.
      }
    }

    const interceptEvent = (event: Event): void => {
      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation()
      }
    }

    const onStructuredMenuActivate = (event: Event, trigger: 'click' | 'keydown'): void => {
      if (!active || contextMenusActiveStore === undefined) return
      const targetEl = elementOf(event.target)
      const menuItem = closestMatching(targetEl, MENU_ITEM_SELECTOR)
      if (menuItem === null) return
      const menu = closestMatching(menuItem, STRUCTURED_MENU_SELECTOR)
      if (menu === null || isElementHidden(menu, hasVisibleSubmenuPanel())) return
      const target = contextMenusActiveStore.getSnapshot() ?? null
      const decision = classifyMenuItemInMenu(target, menu, menuItem)
      if (decision.effect === 'allow') return

      if (decision.effect === 'copy-path-notice') {
        if (trigger !== 'click' || isDisabledMenuItem(menuItem)) return
        if (hookedContextMenusNotify !== undefined) {
          pendingRemoteCopy = {
            serverId: decision.serverId,
            serverName: lookupServerName(decision.serverId),
            expiresAt: Date.now() + PENDING_REMOTE_COPY_TTL_MS,
          }
        }
        return
      }

      interceptEvent(event)

      if (decision.effect === 'hide') {
        dismissContextMenu()
        return
      }

      if (decision.effect === 'takeover-or-hint') {
        if (canManageServer(decision.serverId)) {
          dismissContextMenu()
          const onManage = options.onManageAction ?? dispatchOpenWorkspaceManage
          onManage({
            mode: decision.kind,
            workspaceId: decision.workspaceId,
            serverId: decision.serverId,
          })
          return
        }
        const message = remoteWorkspaceActionHint(decision.kind, readLang())
        dismissContextMenu()
        showToast(message)
        options.onHint?.(decision.kind, message)
        return
      }

      const message = remoteWorkspaceActionHint(decision.kind, readLang())
      dismissContextMenu()
      showToast(message)
      options.onHint?.(decision.kind, message)
    }

    const onMenuActivate = (event: Event): void => {
      if (!active) return
      const targetEl = elementOf(event.target)
      const menuItem = closestMatching(targetEl, MENU_ITEM_SELECTOR)
      if (menuItem === null) return
      const menu = closestMatching(menuItem, CONTEXT_MENU_SELECTOR)
      if (menu === null) return
      const activeMenu = resolveGuardedMenu()
      if (activeMenu === undefined || menu !== activeMenu) return
      const kind = classifyRemoteWorkspaceMenuLabel(menuItem.textContent ?? '')
      if (kind === undefined) return
      interceptEvent(event)
      if (kind !== 'reveal' && kind !== 'archive-all') {
        const manageTarget = currentManageTarget()
        if (manageTarget !== undefined) {
          clearGuardState()
          dismissContextMenu()
          const onManage = options.onManageAction ?? dispatchOpenWorkspaceManage
          onManage({
            mode: kind === 'delete' ? 'delete' : 'edit',
            workspaceId: manageTarget.workspaceId,
            serverId: manageTarget.serverId,
          })
          return
        }
      }
      const message = remoteWorkspaceActionHint(kind, readLang())
      clearGuardState()
      dismissContextMenu()
      showToast(message)
      options.onHint?.(kind, message)
    }

    const onClick = (event: Event): void => {
      syncMenus()
      const targetEl = elementOf(event.target)
      const menuSelector = contextMenusActiveStore !== undefined ? STRUCTURED_MENU_SELECTOR : CONTEXT_MENU_SELECTOR
      if (targetEl !== null && closestMatching(targetEl, menuSelector) !== null) {
        if (contextMenusActiveStore !== undefined) {
          onStructuredMenuActivate(event, 'click')
        } else {
          onMenuActivate(event)
        }
        return
      }
      if (contextMenusActiveStore !== undefined) return
      if (targetEl !== null && isInsideGuardedMenuOrSubmenu(targetEl)) return
      updateTargetFromEvent(event, true, false)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      syncMenus()
      if (contextMenusActiveStore !== undefined) {
        if (event.key === 'Enter' || event.key === ' ') {
          const targetEl = elementOf(event.target)
          if (targetEl !== null && closestMatching(targetEl, STRUCTURED_MENU_SELECTOR) !== null) {
            onStructuredMenuActivate(event, 'keydown')
          }
        }
        return
      }
      if (event.key === 'Escape') {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (!hasVisibleSubmenuPanel()) {
          cancelPendingOnClose = true
        }
        const escapedMenu = guardedMenu
        const escapedWsId = pendingRemoteWorkspaceId
        queueMicrotask(() => {
          if (disposed || !active) return
          if (escapedMenu !== undefined) {
            if (
              guardedMenu === escapedMenu
              && (!isElementInDocument(escapedMenu) || isElementHidden(escapedMenu, hasVisibleSubmenuPanel()))
            ) {
              clearGuardState()
            }
          } else if (guardedMenu === undefined && escapedWsId !== undefined && pendingRemoteWorkspaceId === escapedWsId) {
            clearGuardState()
          }
        })
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        const targetEl = elementOf(event.target)
        if (targetEl !== null && closestMatching(targetEl, CONTEXT_MENU_SELECTOR) !== null) {
          onMenuActivate(event)
          return
        }
        if (targetEl !== null && isInsideGuardedMenuOrSubmenu(targetEl)) return
        updateTargetFromEvent(event, true, false)
        return
      }
      updateTargetFromEvent(event, false, false)
    }

    const onFocusIn = (event: Event): void => {
      if (contextMenusActiveStore !== undefined) return
      updateTargetFromEvent(event, false)
    }

    const isRelevantMutation = (records: readonly MutationRecord[]): boolean => {
      if (
        mutationTouchesSelector(
          records,
          `${CONTEXT_MENU_SELECTOR}, ${MENU_ITEM_SELECTOR}, ${SUBMENU_PANEL_SELECTOR}`,
          { checkAncestors: true },
        )
      ) {
        return true
      }
      if (contextMenusActiveStore !== undefined) {
        return false
      }
      for (const record of records) {
        if (record.type === 'attributes') {
          if (
            (record.attributeName === 'aria-controls' || record.attributeName === 'aria-owns')
            && pendingTriggerEl !== undefined
            && record.target !== null
            && (record.target === pendingTriggerEl || isDescendantOf(pendingTriggerEl, record.target as Element))
          ) {
            return true
          }
          if (guardedMenu !== undefined && record.target !== null && isDescendantOf(guardedMenu, record.target as Element)) {
            return true
          }
        }
      }
      return false
    }

    const disposeHandle = (handle: DisposableHandle | undefined): void => {
      if (handle === undefined || typeof handle.dispose !== 'function') return
      try {
        handle.dispose()
      } catch {
      }
    }

    const unhookContextMenusNotify = (): void => {
      if (hookedContextMenusNotify === undefined) return
      const { service, original, wrapped, hadOwn } = hookedContextMenusNotify
      hookedContextMenusNotify = undefined
      if (service.notify === wrapped) {
        try {
          if (hadOwn) {
            service.notify = original
          } else {
            delete service.notify
          }
        } catch {
        }
      }
    }

    const markIgnoreNextFileActionNotify = (): void => {
      const token = { active: true }
      pendingFileActionNotifies.push(token)
      const expire = (): void => {
        if (!token.active) return
        token.active = false
        const idx = pendingFileActionNotifies.indexOf(token)
        if (idx >= 0) pendingFileActionNotifies.splice(idx, 1)
      }
      queueMicrotask(() => {
        queueMicrotask(expire)
      })
    }

    const consumeIgnoreFileActionNotify = (): boolean => {
      const token = pendingFileActionNotifies.shift()
      if (token === undefined) return false
      token.active = false
      return true
    }

    const unbindContextMenus = (): void => {
      unhookContextMenusNotify()
      pendingRemoteCopy = undefined
      pendingFileActionNotifies.length = 0
      if (unsubscribeContextMenus !== undefined) {
        const unsub = unsubscribeContextMenus
        unsubscribeContextMenus = undefined
        unsub()
      }
      contextMenusActiveStore = undefined
    }

    const bindContextMenusNotify = (raw: unknown): void => {
      if (raw === null || raw === undefined || typeof raw !== 'object') return
      const service = raw as ContextMenusServiceLike
      if (typeof service.notify !== 'function') return
      if (hookedContextMenusNotify?.service === service && service.notify === hookedContextMenusNotify.wrapped) {
        return
      }
      unhookContextMenusNotify()
      const original = service.notify
      const hadOwn = Object.prototype.hasOwnProperty.call(service, 'notify')
      const wrapped: ContextMenusNotifyFn = function (
        this: unknown,
        message: string,
        ok?: boolean,
        ...rest: unknown[]
      ): unknown {
        const hasAction = rest.length > 0 && rest[0] !== undefined
        if (hasAction) {
          if (!disposed && active) consumeIgnoreFileActionNotify()
          return original.call(this, message, ok, ...rest)
        }
        if (!disposed && active && consumeIgnoreFileActionNotify()) {
          return original.call(this, message, ok, ...rest)
        }
        if (!disposed && active && pendingRemoteCopy !== undefined) {
          const pending = pendingRemoteCopy
          pendingRemoteCopy = undefined
          if (Date.now() <= pending.expiresAt && ok === true) {
            const notice = remoteCopyPathNotice(readLang(), pending.serverName)
            options.onCopyPathNotice?.(notice, pending.serverId)
            return original.call(this, notice, true, ...rest)
          }
        }
        return original.call(this, message, ok, ...rest)
      }
      try {
        service.notify = wrapped
      } catch {
        return
      }
      hookedContextMenusNotify = { service, original, wrapped, hadOwn }
    }

    const bindContextMenus = (raw: unknown): boolean => {
      if (disposed || !active) return false
      const store = readContextMenusActiveStore(raw)
      if (store === undefined) return false
      if (contextMenusActiveStore === store) {
        bindContextMenusNotify(raw)
        return true
      }
      unbindContextMenus()
      clearGuardState()
      contextMenusActiveStore = store
      bindContextMenusNotify(raw)
      unsubscribeContextMenus = store.subscribe(() => {
        if (!disposed && active) syncMenus()
      })
      syncMenus()
      return true
    }

    const wrapOpenLocalCommand = (command: ShortcutCommandLike | undefined): void => {
      if (command === undefined || command === null || typeof command !== 'object') return
      if (command.id !== OPEN_LOCAL_SHORTCUT_ID || typeof command.resolve !== 'function') return
      const existing = hookedShortcutCommands.get(command)
      if (existing !== undefined && command.resolve === existing.wrapped) return
      const original = command.resolve
      const hadOwn = Object.prototype.hasOwnProperty.call(command, 'resolve')
      const wrapped: ShortcutResolveFn = function (this: unknown, context: unknown): unknown {
        if (!disposed && active) {
          const sessionId = currentMainSessionId()
          if (sessionId !== undefined && fromVirtual(sessionId) !== undefined) {
            const message = remoteWorkspaceActionHint('open', readLang())
            const now = Date.now()
            if (sessionId !== lastOpenShortcutSessionId || now - lastOpenShortcutHintAt >= OPEN_SHORTCUT_TOAST_DEBOUNCE_MS) {
              lastOpenShortcutSessionId = sessionId
              lastOpenShortcutHintAt = now
              showToast(message)
              options.onHint?.('open', message)
            }
            return { status: 'blocked', reason: message }
          }
        }
        return original.call(this, context)
      }
      try {
        command.resolve = wrapped
      } catch {
        return
      }
      hookedShortcutCommands.set(command, { original, wrapped, hadOwn })
    }

    const restoreShortcutCommand = (command: ShortcutCommandLike, entry: HookedShortcutCommand): void => {
      if (command.resolve === entry.wrapped) {
        try {
          if (entry.hadOwn) {
            command.resolve = entry.original
          } else {
            delete command.resolve
          }
        } catch {
        }
      }
    }

    const unhookShortcuts = (): void => {
      if (hookedShortcutRegister !== undefined) {
        const { service, original, wrapped, hadOwn } = hookedShortcutRegister
        hookedShortcutRegister = undefined
        if (service.register === wrapped) {
          try {
            if (hadOwn) {
              service.register = original
            } else {
              delete service.register
            }
          } catch {
          }
        }
      }
      for (const [command, entry] of [...hookedShortcutCommands.entries()]) {
        restoreShortcutCommand(command, entry)
      }
      hookedShortcutCommands.clear()
    }

    const bindShortcuts = (raw: unknown): boolean => {
      if (disposed || !active) return false
      const service = readShortcutsService(raw)
      if (service === undefined) return false
      const existing = typeof service.registry?.commands?.get === 'function'
        ? service.registry.commands.get(OPEN_LOCAL_SHORTCUT_ID)
        : undefined
      wrapOpenLocalCommand(existing)
      if (typeof service.register === 'function') {
        if (hookedShortcutRegister?.service === service && service.register === hookedShortcutRegister.wrapped) {
          return true
        }
        if (hookedShortcutRegister !== undefined) {
          const { service: prevService, original, wrapped, hadOwn } = hookedShortcutRegister
          hookedShortcutRegister = undefined
          if (prevService.register === wrapped) {
            try {
              if (hadOwn) prevService.register = original
              else delete prevService.register
            } catch {
            }
          }
        }
        const original = service.register
        const hadOwn = Object.prototype.hasOwnProperty.call(service, 'register')
        const wrapped = function (this: unknown, command: ShortcutCommandLike): unknown {
          const hadEntryBefore = command !== undefined && command !== null && hookedShortcutCommands.has(command)
          wrapOpenLocalCommand(command)
          try {
            const ret = original.call(this, command)
            const registered = typeof service.registry?.commands?.get === 'function'
              ? service.registry.commands.get(OPEN_LOCAL_SHORTCUT_ID)
              : undefined
            wrapOpenLocalCommand(registered)
            return ret
          } catch (err) {
            if (!hadEntryBefore && command !== undefined && command !== null) {
              const entry = hookedShortcutCommands.get(command)
              if (entry !== undefined) {
                restoreShortcutCommand(command, entry)
                hookedShortcutCommands.delete(command)
              }
            }
            throw err
          }
        }
        try {
          service.register = wrapped
          hookedShortcutRegister = { service, original, wrapped, hadOwn }
        } catch {
          return hookedShortcutCommands.size > 0
        }
      }
      return true
    }

    const unhookFileActions = (): void => {
      pendingFileActionNotifies.length = 0
      if (hookedFileActions === undefined) return
      const {
        service,
        originalSave,
        wrappedSave,
        hadOwnSave,
        originalCopyImage,
        wrappedCopyImage,
        hadOwnCopyImage,
      } = hookedFileActions
      hookedFileActions = undefined
      if (wrappedSave !== undefined && service.save === wrappedSave) {
        try {
          if (hadOwnSave && originalSave !== undefined) {
            service.save = originalSave
          } else {
            delete service.save
          }
        } catch {
        }
      }
      if (wrappedCopyImage !== undefined && service.copyImage === wrappedCopyImage) {
        try {
          if (hadOwnCopyImage && originalCopyImage !== undefined) {
            service.copyImage = originalCopyImage
          } else {
            delete service.copyImage
          }
        } catch {
        }
      }
    }

    const bindFileActions = (raw: unknown): boolean => {
      if (disposed || !active) return false
      const service = readFileActionsService(raw)
      if (service === undefined) return false
      const alreadyWrapped = hookedFileActions?.service === service
        && (typeof service.save !== 'function' || service.save === hookedFileActions.wrappedSave)
        && (typeof service.copyImage !== 'function' || service.copyImage === hookedFileActions.wrappedCopyImage)
      if (alreadyWrapped) return true
      unhookFileActions()
      let originalSave: FileActionsSaveFn | undefined
      let wrappedSave: FileActionsSaveFn | undefined
      let hadOwnSave = false
      if (typeof service.save === 'function') {
        originalSave = service.save
        hadOwnSave = Object.prototype.hasOwnProperty.call(service, 'save')
        const saveOrig = originalSave
        wrappedSave = async function (
          this: unknown,
          source: unknown,
          mode?: unknown,
        ): Promise<unknown> {
          const result = await saveOrig.call(this, source, mode)
          if (!disposed && active && result !== null && typeof result === 'object') {
            const status = (result as { status?: unknown }).status
            if (
              !viaGateway
              && status === 'saved'
              && typeof (result as { path?: unknown }).path === 'string'
              && (result as { path: string }).path !== ''
            ) {
              await reportLocalSavedPath((result as { path: string }).path)
            }
            if (!disposed && active && status !== undefined && status !== 'cancelled') {
              markIgnoreNextFileActionNotify()
            }
          }
          return result
        }
        try {
          service.save = wrappedSave
        } catch {
          wrappedSave = undefined
        }
      }
      let originalCopyImage: FileActionsCopyImageFn | undefined
      let wrappedCopyImage: FileActionsCopyImageFn | undefined
      let hadOwnCopyImage = false
      if (typeof service.copyImage === 'function') {
        originalCopyImage = service.copyImage
        hadOwnCopyImage = Object.prototype.hasOwnProperty.call(service, 'copyImage')
        const copyOrig = originalCopyImage
        wrappedCopyImage = async function (
          this: unknown,
          source: unknown,
        ): Promise<unknown> {
          const result = await copyOrig.call(this, source)
          if (!disposed && active) {
            markIgnoreNextFileActionNotify()
          }
          return result
        }
        try {
          service.copyImage = wrappedCopyImage
        } catch {
          wrappedCopyImage = undefined
        }
      }
      if (wrappedSave === undefined && wrappedCopyImage === undefined) return false
      hookedFileActions = {
        service,
        originalSave,
        wrappedSave,
        hadOwnSave,
        originalCopyImage,
        wrappedCopyImage,
        hadOwnCopyImage,
      }
      return true
    }

    const unhookUiWorkspace = (): void => {
      if (hookedUiWorkspace === undefined) return
      const { service, original, wrapped, hadOwn } = hookedUiWorkspace
      hookedUiWorkspace = undefined
      if (service.editProject === wrapped) {
        try {
          if (hadOwn) {
            service.editProject = original
          } else {
            delete service.editProject
          }
        } catch {
        }
      }
    }

    const bindUiWorkspace = (raw: unknown): boolean => {
      if (disposed || !active) return false
      const service = readUiWorkspaceService(raw)
      if (service === undefined || typeof service.editProject !== 'function') return false
      if (hookedUiWorkspace?.service === service && service.editProject === hookedUiWorkspace.wrapped) {
        return true
      }
      unhookUiWorkspace()
      const original = service.editProject
      const hadOwn = Object.prototype.hasOwnProperty.call(service, 'editProject')
      const wrapped = function (this: unknown, workspaceId: string, ...rest: unknown[]): unknown {
        if (!disposed && active) {
          const parts = fromVirtual(workspaceId)
          if (parts !== undefined) {
            const serverId = parts.serverId
            if (canManageServer(serverId)) {
              const onManage = options.onManageAction ?? dispatchOpenWorkspaceManage
              onManage({
                mode: 'edit',
                workspaceId,
                serverId,
              })
            } else {
              const message = remoteWorkspaceActionHint('edit', readLang())
              showToast(message)
              options.onHint?.('edit', message)
            }
            return undefined
          }
        }
        return original.call(this, workspaceId, ...rest)
      }
      try {
        service.editProject = wrapped
      } catch {
        return false
      }
      hookedUiWorkspace = { service, original, wrapped, hadOwn }
      return true
    }

    const attachHostService = (
      name: 'contextMenus' | 'uiWorkspace' | 'shortcuts' | 'fileActions',
      bind: (raw: unknown) => boolean,
    ): DisposableHandle | undefined => {
      if (typeof ctxLike.get === 'function') {
        try {
          if (bind(ctxLike.get(name))) return undefined
        } catch {
        }
      }
      if (typeof ctxLike.inject !== 'function') return undefined
      try {
        const fiber = ctxLike.inject([name], (scoped) => {
          if (disposed || !active) return
          let live: unknown
          try {
            live = typeof scoped?.get === 'function'
              ? scoped.get(name)
              : (typeof ctxLike.get === 'function' ? ctxLike.get(name) : undefined)
          } catch {
            live = undefined
          }
          bind(live)
        }) as DisposableHandle | undefined
        if (disposed || !active) {
          disposeHandle(fiber)
          return undefined
        }
        return fiber
      } catch {
        return undefined
      }
    }

    const attach = (): void => {
      if (listenersAttached) return
      listenersAttached = true
      if (allowManage) {
        const resolvedStore = options.statusStore ?? (typeof fetch === 'function' ? getRemoteStatusStore() : undefined)
        if (resolvedStore !== undefined && unsubscribeStatus === undefined) {
          activeStatusStore = resolvedStore
          unsubscribeStatus = resolvedStore.subscribe(() => {
            if (!disposed && active) syncMenus()
          })
        }
      }
      contextMenusFiber = attachHostService('contextMenus', bindContextMenus)
      uiWorkspaceFiber = attachHostService('uiWorkspace', bindUiWorkspace)
      shortcutsFiber = attachHostService('shortcuts', bindShortcuts)
      fileActionsFiber = attachHostService('fileActions', bindFileActions)
      document.addEventListener('pointerdown', onTriggerPointerOrContext, true)
      document.addEventListener('contextmenu', onTriggerPointerOrContext, true)
      document.addEventListener('click', onClick, true)
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('focusin', onFocusIn, true)
      if (document.body !== null && typeof MutationObserver === 'function') {
        observer = new MutationObserver((records) => {
          if (mutatingOwnDom) return
          if (Array.isArray(records) && records.length > 0 && !isRelevantMutation(records)) {
            return
          }
          syncMenus()
        })
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: OBSERVER_ATTRIBUTE_FILTER,
        })
      }
    }

    const detach = (): void => {
      disposeHandle(contextMenusFiber)
      contextMenusFiber = undefined
      disposeHandle(uiWorkspaceFiber)
      uiWorkspaceFiber = undefined
      disposeHandle(shortcutsFiber)
      shortcutsFiber = undefined
      disposeHandle(fileActionsFiber)
      fileActionsFiber = undefined
      unbindContextMenus()
      unhookUiWorkspace()
      unhookShortcuts()
      unhookFileActions()
      if (unsubscribeStatus !== undefined) {
        const unsub = unsubscribeStatus
        unsubscribeStatus = undefined
        unsub()
      }
      activeStatusStore = undefined
      if (listenersAttached) {
        listenersAttached = false
        if (typeof document !== 'undefined') {
          document.removeEventListener('pointerdown', onTriggerPointerOrContext, true)
          document.removeEventListener('contextmenu', onTriggerPointerOrContext, true)
          document.removeEventListener('click', onClick, true)
          document.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('focusin', onFocusIn, true)
        }
      }
      observer?.disconnect()
      observer = undefined
      clearGuardState()
      removeToast()
    }

    const syncRole = (refetch = false): void => {
      const generation = ++roleGeneration
      void probeRole(refetch).then((role) => {
        if (disposed || generation !== roleGeneration) return
        const nextActive = role === 'client' || role === 'peer'
        active = nextActive
        if (active) {
          attach()
          syncMenus()
        } else {
          detach()
        }
      })
    }

    const onConfigChanged = (): void => {
      syncRole(true)
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
    }

    syncRole(false)

    return () => {
      disposed = true
      active = false
      roleGeneration += 1
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
      detach()
    }
  }, 'dsh-zen-remote: remote workspace guard')
}
