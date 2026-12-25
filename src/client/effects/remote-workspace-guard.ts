import type { ClientContext } from '../compat/types.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { isViaGatewayContext } from '../pwa-install-guide.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { mutationTouchesSelector } from './dom-observer-bus.ts'
import {
  classifyRemoteWorkspaceMenuLabel,
  normalizeRemoteWorkspaceGuardLang,
  remoteWorkspaceActionHint,
  type RemoteWorkspaceActionKind,
  type RemoteWorkspaceGuardLang,
} from '../../client-data/remote-workspace-guard.ts'
import { getRemoteStatusStore, type RemoteStatusStore } from '../../client-data/remote-status.ts'
import {
  canManageRemoteServer,
  dispatchOpenWorkspaceManage,
  extractServerIdFromVirtualWorkspace,
} from '../../client-data/workspace-manage.ts'

export const REMOTE_WS_UNSUPPORTED_ITEM_ATTR = 'data-zr-remote-ws-unsupported'
export const REMOTE_WS_HINT_TOAST_VALUE = 'remote-workspace-hint'

const REMOTE_WORKSPACE_KEY_PREFIX = 'workspace:zr~'
const CONTEXT_MENU_SELECTOR = '[data-context-menu]'
const MENU_ITEM_SELECTOR = 'button[role="menuitem"]'
const ANY_MENU_ITEM_SELECTOR = '[role="menuitem"]'
const SUBMENU_PANEL_SELECTOR = '[data-submenu-layout]'
const SUBMENU_TARGET_SELECTOR = `[role="menu"], ${SUBMENU_PANEL_SELECTOR}`
const ARIA_LINK_SELECTOR = '[aria-controls], [aria-owns]'
const OBSERVER_ATTRIBUTE_FILTER = ['hidden', 'aria-hidden', 'style', 'aria-controls', 'aria-owns']
const DEFAULT_TOAST_DURATION_MS = 3500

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
  statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>
  onManageAction?: (request: RemoteWorkspaceGuardManageRequest) => void
  allowManage?: boolean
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
 * Guard unsupported workspace management actions on remote (`workspace:zr~`)
 * sidebar rows for `client` / `peer` roles: annotates unsupported menu entries
 * (edit, rename, delete) with a localized tooltip and intercepts activation to
 * show a clear localized hint before `EditProjectDialog` or local-only mutation
 * RPCs run. Leaves "New Session", all local workspaces, and `host` role
 * deployments completely untouched.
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
    let observer: MutationObserver | undefined
    let listenersAttached = false
    let activeStatusStore: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> | undefined
    let unsubscribeStatus: (() => void) | undefined
    let toast: HTMLDivElement | undefined
    let toastTimer: ReturnType<typeof setTimeout> | undefined

    const currentManageTarget = (): { workspaceId: string; serverId: string } | undefined => {
      if (!allowManage || pendingRemoteWorkspaceId === undefined) return undefined
      const serverId = extractServerIdFromVirtualWorkspace(pendingRemoteWorkspaceId)
      if (serverId === undefined) return undefined
      const snap = activeStatusStore?.getSnapshot()
      if (options.allowManage === undefined && viaGateway && (snap?.stale === true || snap?.view?.workspaceManage !== true)) return undefined
      if (!canManageRemoteServer(snap?.view, serverId)) return undefined
      return { workspaceId: pendingRemoteWorkspaceId, serverId }
    }

    const removeToast = (): void => {
      if (toastTimer !== undefined) {
        clearTimeout(toastTimer)
        toastTimer = undefined
      }
      toast?.remove()
      toast = undefined
    }

    const showToast = (message: string): void => {
      removeToast()
      if (document.body === null) return
      const el = document.createElement('div')
      el.dataset.zenRemote = REMOTE_WS_HINT_TOAST_VALUE
      el.setAttribute('role', 'status')
      el.setAttribute('aria-live', 'polite')
      el.textContent = message
      el.style.cssText = [
        'position:fixed',
        'left:50%',
        'transform:translateX(-50%)',
        'bottom:calc(env(safe-area-inset-bottom, 0px) + 32px)',
        'z-index:2147483000',
        'background:rgba(0,0,0,.84)',
        'color:#fff',
        'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'padding:10px 16px',
        'border-radius:10px',
        'max-width:min(460px, 90vw)',
        'text-align:center',
        'pointer-events:none',
      ].join(';')
      document.body.appendChild(el)
      toast = el
      toastTimer = setTimeout(removeToast, toastDurationMs)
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

    const clearGuardState = (): void => {
      pendingRemoteWorkspaceId = undefined
      pendingTriggerEl = undefined
      pendingTreeItem = undefined
      knownMenusBeforeTrigger.clear()
      guardedMenu = undefined
      guardedMenuExplicit = false
      guardedMenuRetained = false
      explicitOnlyPending = false
      cancelPendingOnClose = false
      clearMenuAnnotations()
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

    const syncMenus = (): void => {
      if (!active) {
        clearGuardState()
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
        const shouldBlock = kind === 'reveal' || (kind !== undefined && !canManage)
        if (shouldBlock && kind !== undefined) {
          liveButtons.add(button)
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
      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation()
      }
      if (kind !== 'reveal') {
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
      if (targetEl !== null && closestMatching(targetEl, CONTEXT_MENU_SELECTOR) !== null) {
        onMenuActivate(event)
        return
      }
      if (targetEl !== null && isInsideGuardedMenuOrSubmenu(targetEl)) return
      updateTargetFromEvent(event, true, false)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      syncMenus()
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
      document.addEventListener('pointerdown', onTriggerPointerOrContext, true)
      document.addEventListener('contextmenu', onTriggerPointerOrContext, true)
      document.addEventListener('click', onClick, true)
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('focusin', onFocusIn, true)
      if (document.body !== null && typeof MutationObserver === 'function') {
        observer = new MutationObserver((records) => {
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
