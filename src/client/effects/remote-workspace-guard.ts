import type { ClientContext } from '../compat/types.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import { mutationTouchesSelector } from './dom-observer-bus.ts'
import {
  classifyRemoteWorkspaceMenuLabel,
  normalizeRemoteWorkspaceGuardLang,
  remoteWorkspaceActionHint,
  type RemoteWorkspaceActionKind,
  type RemoteWorkspaceGuardLang,
} from '../../client-data/remote-workspace-guard.ts'

export const REMOTE_WS_UNSUPPORTED_ITEM_ATTR = 'data-zr-remote-ws-unsupported'
export const REMOTE_WS_HINT_TOAST_VALUE = 'remote-workspace-hint'

const REMOTE_WORKSPACE_KEY_PREFIX = 'workspace:zr~'
const CONTEXT_MENU_SELECTOR = '[data-context-menu]'
const MENU_ITEM_SELECTOR = 'button[role="menuitem"]'
const MENU_OR_SUBMENU_SELECTOR = `${CONTEXT_MENU_SELECTOR}, [role="menu"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [data-submenu-panel]`
const DEFAULT_TOAST_DURATION_MS = 3500

export interface RemoteWorkspaceGuardOptions {
  probeRole?: (refetch?: boolean) => Promise<'host' | 'client' | 'peer' | undefined>
  lang?: () => RemoteWorkspaceGuardLang
  toastDurationMs?: number
  onHint?: (kind: RemoteWorkspaceActionKind, message: string) => void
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
    const annotatedItems = new Map<Element, string | null>()
    let observer: MutationObserver | undefined
    let listenersAttached = false
    let toast: HTMLDivElement | undefined
    let toastTimer: ReturnType<typeof setTimeout> | undefined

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
      clearMenuAnnotations()
    }

    const readControlledIds = (): string[] => {
      if (pendingTriggerEl === undefined) return []
      const ids: string[] = []
      const collect = (el: Element | null): void => {
        if (el === null) return
        for (const attr of ['aria-controls', 'aria-owns']) {
          const raw = el.getAttribute(attr)
          if (typeof raw === 'string' && raw.trim() !== '') {
            for (const part of raw.trim().split(/\s+/)) {
              if (part !== '' && !ids.includes(part)) ids.push(part)
            }
          }
        }
      }
      collect(pendingTriggerEl)
      if (ids.length === 0) {
        const triggerAncestor = closestMatching(pendingTriggerEl, '[aria-controls], [aria-owns]')
        if (
          triggerAncestor !== null
          && (pendingTreeItem === undefined || isDescendantOf(triggerAncestor, pendingTreeItem))
        ) {
          collect(triggerAncestor)
        }
      }
      return ids
    }

    const resolveGuardedMenu = (): Element | undefined => {
      if (guardedMenu !== undefined) {
        if (isElementInDocument(guardedMenu)) return guardedMenu
        clearGuardState()
        return undefined
      }
      if (pendingRemoteWorkspaceId === undefined) return undefined
      const menus = Array.from(document.querySelectorAll(CONTEXT_MENU_SELECTOR))
      const newMenus = menus.filter((menu) => !knownMenusBeforeTrigger.has(menu))
      if (newMenus.length === 0) return undefined
      const controlledIds = readControlledIds()
      if (controlledIds.length > 0) {
        for (const menu of newMenus) {
          const menuId = menu.getAttribute('id')
          if (menuId !== null && controlledIds.includes(menuId)) {
            guardedMenu = menu
            return guardedMenu
          }
        }
      }
      if (pendingTreeItem !== undefined) {
        for (const nested of Array.from(pendingTreeItem.querySelectorAll(CONTEXT_MENU_SELECTOR))) {
          if (!knownMenusBeforeTrigger.has(nested)) {
            guardedMenu = nested
            return guardedMenu
          }
        }
      }
      guardedMenu = newMenus[newMenus.length - 1]
      return guardedMenu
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
      const liveButtons = new Set<Element>()
      for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
        const kind = classifyRemoteWorkspaceMenuLabel(button.textContent ?? '')
        if (kind !== undefined) {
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
      if (pendingRemoteWorkspaceId === wsId && guardedMenu === undefined) {
        pendingTriggerEl = triggerEl
        pendingTreeItem = treeItem
        syncMenus()
        return
      }
      clearGuardState()
      pendingRemoteWorkspaceId = wsId
      pendingTriggerEl = triggerEl
      pendingTreeItem = treeItem
      knownMenusBeforeTrigger = new Set(document.querySelectorAll(CONTEXT_MENU_SELECTOR))
      syncMenus()
    }

    const isInsideMenuOrSubmenu = (el: Element): boolean => (
      closestMatching(el, MENU_OR_SUBMENU_SELECTOR) !== null
    )

    const updateTargetFromEvent = (event: Event, allowArm: boolean): void => {
      const targetEl = elementOf(event.target)
      if (targetEl === null) return
      if (isInsideMenuOrSubmenu(targetEl)) return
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
      const message = remoteWorkspaceActionHint(kind, readLang())
      clearGuardState()
      dismissContextMenu()
      showToast(message)
      options.onHint?.(kind, message)
    }

    const onClick = (event: Event): void => {
      const targetEl = elementOf(event.target)
      if (targetEl !== null && closestMatching(targetEl, CONTEXT_MENU_SELECTOR) !== null) {
        onMenuActivate(event)
        return
      }
      if (targetEl !== null && isInsideMenuOrSubmenu(targetEl)) return
      updateTargetFromEvent(event, true)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        const targetEl = elementOf(event.target)
        if (
          guardedMenu !== undefined
          && isElementInDocument(guardedMenu)
          && targetEl !== null
          && isInsideMenuOrSubmenu(targetEl)
          && !isDescendantOf(targetEl, guardedMenu)
        ) {
          return
        }
        clearGuardState()
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        const targetEl = elementOf(event.target)
        if (targetEl !== null && closestMatching(targetEl, CONTEXT_MENU_SELECTOR) !== null) {
          onMenuActivate(event)
          return
        }
        if (targetEl !== null && isInsideMenuOrSubmenu(targetEl)) return
        updateTargetFromEvent(event, true)
        return
      }
      updateTargetFromEvent(event, false)
    }

    const onFocusIn = (event: Event): void => {
      updateTargetFromEvent(event, false)
    }

    const attach = (): void => {
      if (listenersAttached) return
      listenersAttached = true
      document.addEventListener('pointerdown', onTriggerPointerOrContext, true)
      document.addEventListener('contextmenu', onTriggerPointerOrContext, true)
      document.addEventListener('click', onClick, true)
      document.addEventListener('keydown', onKeyDown, true)
      document.addEventListener('focusin', onFocusIn, true)
      if (document.body !== null && typeof MutationObserver === 'function') {
        observer = new MutationObserver((records) => {
          if (
            Array.isArray(records)
            && records.length > 0
            && !mutationTouchesSelector(records, `${CONTEXT_MENU_SELECTOR}, ${MENU_ITEM_SELECTOR}`, { checkAncestors: true })
          ) {
            return
          }
          syncMenus()
        })
        observer.observe(document.body, { childList: true, subtree: true })
      }
    }

    const detach = (): void => {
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
