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
const DEFAULT_TOAST_DURATION_MS = 3500

export interface RemoteWorkspaceGuardOptions {
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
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
    let activeRemoteWorkspaceId: string | undefined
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

    const clearMenuAnnotations = (): void => {
      for (const el of document.querySelectorAll(`[${REMOTE_WS_UNSUPPORTED_ITEM_ATTR}]`)) {
        el.removeAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR)
      }
    }

    const syncMenus = (): void => {
      if (!active || activeRemoteWorkspaceId === undefined) {
        clearMenuAnnotations()
        return
      }
      const lang = readLang()
      for (const menu of document.querySelectorAll(CONTEXT_MENU_SELECTOR)) {
        for (const button of menu.querySelectorAll(MENU_ITEM_SELECTOR)) {
          const kind = classifyRemoteWorkspaceMenuLabel(button.textContent ?? '')
          if (kind !== undefined) {
            if (button.getAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR) !== kind) {
              button.setAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR, kind)
            }
            const hint = remoteWorkspaceActionHint(kind, lang)
            if (button.getAttribute('title') !== hint) {
              button.setAttribute('title', hint)
            }
          } else if (button.hasAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR)) {
            button.removeAttribute(REMOTE_WS_UNSUPPORTED_ITEM_ATTR)
          }
        }
      }
    }

    const updateTargetFromEvent = (event: Event): void => {
      const targetEl = elementOf(event.target)
      if (targetEl === null) return
      const treeItem = closestMatching(targetEl, '[role="treeitem"]')
      if (treeItem !== null) {
        const key = treeItem.getAttribute('data-row-key') ?? ''
        if (key.startsWith(REMOTE_WORKSPACE_KEY_PREFIX)) {
          activeRemoteWorkspaceId = key.slice('workspace:'.length)
          syncMenus()
          return
        }
        activeRemoteWorkspaceId = undefined
        clearMenuAnnotations()
        return
      }
      if (closestMatching(targetEl, CONTEXT_MENU_SELECTOR) === null) {
        activeRemoteWorkspaceId = undefined
        clearMenuAnnotations()
      }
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
      if (!active || activeRemoteWorkspaceId === undefined) return
      const targetEl = elementOf(event.target)
      const menuItem = closestMatching(targetEl, MENU_ITEM_SELECTOR)
      if (menuItem === null || closestMatching(menuItem, CONTEXT_MENU_SELECTOR) === null) return
      const kind = classifyRemoteWorkspaceMenuLabel(menuItem.textContent ?? '')
      if (kind === undefined) return
      event.preventDefault()
      event.stopPropagation()
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation()
      }
      const message = remoteWorkspaceActionHint(kind, readLang())
      activeRemoteWorkspaceId = undefined
      clearMenuAnnotations()
      dismissContextMenu()
      showToast(message)
      options.onHint?.(kind, message)
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        activeRemoteWorkspaceId = undefined
        clearMenuAnnotations()
        return
      }
      if (event.key === 'Enter' || event.key === ' ') {
        onMenuActivate(event)
        return
      }
      updateTargetFromEvent(event)
    }

    const attach = (): void => {
      if (listenersAttached) return
      listenersAttached = true
      document.addEventListener('pointerdown', updateTargetFromEvent, true)
      document.addEventListener('contextmenu', updateTargetFromEvent, true)
      document.addEventListener('click', onMenuActivate, true)
      document.addEventListener('keydown', onKeyDown, true)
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
        document.removeEventListener('pointerdown', updateTargetFromEvent, true)
        document.removeEventListener('contextmenu', updateTargetFromEvent, true)
        document.removeEventListener('click', onMenuActivate, true)
        document.removeEventListener('keydown', onKeyDown, true)
      }
      observer?.disconnect()
      observer = undefined
      activeRemoteWorkspaceId = undefined
      clearMenuAnnotations()
      removeToast()
    }

    const syncRole = (): void => {
      void probeRole().then((role) => {
        if (disposed) return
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
      syncRole()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
    }

    syncRole()

    return () => {
      disposed = true
      active = false
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
      detach()
    }
  }, 'dsh-zen-remote: remote workspace guard')
}
