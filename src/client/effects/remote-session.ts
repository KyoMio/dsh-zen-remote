import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { fromVirtual, isVirtual } from '../../virtual-id.ts'
import { REMOTE_SESSION_CSS } from '../styles/remote-session.css.ts'
import { BRIDGE_STAMP_ATTRIBUTE, BRIDGE_STAMP_PLUGIN, getRemoteStatusStore, shouldStampBridgeForSession, subscribeIfVirtual } from '../../client-data/remote-status.ts'
import { isSidebarWsPath } from '../adapter-rules/better-sidebar-clues.ts'
import { installRemoteWebSocketGuard } from '../remote-fetch.ts'
import { en, zh } from '../locales.ts'
import { REMOTE_SERVER_ATTRIBUTE } from '../../client-data/model-group-side.ts'

/**
 * The remote-session marker (T41b): the CURRENT main-view session id, read
 * the way the official uiSession `publishMain` reads it (RT
 * dsh-client-ui-session lib/client.js:279-291), stamped onto <html> as
 * `data-zr-remote-session="1"` while it is a virtual (relay) id and removed
 * otherwise. remote-session.css.ts turns the attribute into the hiding of
 * every open-on-the-server-machine entry, so the decision lives at the one
 * place that knows the session and never inside component DOM.
 *
 * MS-4: with several servers paired, the virtual id's serverId half is
 * stamped alongside as `data-zr-remote-server="<serverId>"` — the model
 * menu's per-server isolation (effects/model-group-side.ts reads it to hide
 * the OTHER paired servers' groups; remote-session.css.ts hides them). Both
 * attributes move together: a local session (or unmount) clears both.
 *
 * The official tie-break is kept verbatim: when the previous answer is still
 * mainView-retained it STAYS the answer, and only otherwise does the first
 * mainView-retained row in catalog order win — so two simultaneously
 * retained rows are decided by "current", never by iteration order. The
 * current value comes from the uiSession service's own main binding source
 * (`current.value.key`); where the service has not registered yet the scan
 * (compat/types.ts mainSessionIdOf) stands in, and a later list or main
 * change re-decides — which is why BOTH sources are subscribed below.
 *
 * Kept outside React for the same reason the header status dot is: the
 * attribute must track the current session regardless of which panel is
 * mounted, and an attribute + stylesheet survives every re-render untouched.
 */

function currentMainSessionIdOf(ctx: ClientContext): string | undefined {
  const { byId } = ctx.sessions.list.getSnapshot()
  const uiSession = ctx.get('uiSession') as { current?: { value?: { key?: unknown } } } | undefined
  const current = uiSession?.current?.value?.key
  const rows = byId as Readonly<Record<string, MobileSessionRow>>
  return typeof current === 'string' && (rows[current]?.retainedBy?.mainView ?? 0) > 0
    ? current
    : mainSessionIdOf(byId)
}

function bridgeNoteOf(language: string | undefined): string {
  const key = 'remoteBridgeUnbridgedNote' as const
  return typeof language === 'string' && language.startsWith('zh') ? zh[key] : en[key]
}

export function installRemoteSessionGuard(ctx: ClientContext): void {
  ctx.effect(() => {
    const tag = document.createElement('style')
    tag.dataset.plugin = 'dsh-zen-remote'
    tag.dataset.pluginCss = 'dsh-zen-remote/remote-session.css'
    tag.textContent = REMOTE_SESSION_CSS
    document.head.appendChild(tag)
    return () => {
      tag.remove()
    }
  }, 'dsh-zen-remote: remote-session styles')

  ctx.effect(() => {
    const apply = (): void => {
      const sessionId = currentMainSessionIdOf(ctx)
      const root = document.documentElement
      const parts = sessionId !== undefined ? fromVirtual(sessionId) : undefined
      if (parts !== undefined) {
        root.setAttribute('data-zr-remote-session', '1')
        if (root.getAttribute(REMOTE_SERVER_ATTRIBUTE) !== parts.serverId) root.setAttribute(REMOTE_SERVER_ATTRIBUTE, parts.serverId)
      } else {
        root.removeAttribute('data-zr-remote-session')
        root.removeAttribute(REMOTE_SERVER_ATTRIBUTE)
      }
    }
    apply()
    const offs: Array<() => void> = [ctx.sessions.list.subscribe(apply)]
    // The main binding can move without a list event (a retention change on
    // the current main re-publishes through uiSession's own retain watcher,
    // RT lib/client.js:293-301); subscribe to that source too when it exists.
    const current = (ctx.get('uiSession') as { current?: { subscribe?: (listener: () => void) => () => void } } | undefined)?.current
    if (typeof current?.subscribe === 'function') offs.push(current.subscribe(apply))
    return () => {
      for (const off of offs) off()
      document.documentElement.removeAttribute('data-zr-remote-session')
      document.documentElement.removeAttribute(REMOTE_SERVER_ATTRIBUTE)
    }
  }, 'dsh-zen-remote: remote-session attribute')

  ctx.effect(() => {
    const root = document.documentElement
    const store = getRemoteStatusStore()
    let offStore: (() => void) | undefined
    const clear = (): void => {
      root.removeAttribute(BRIDGE_STAMP_ATTRIBUTE)
      root.style.removeProperty('--zr-bridge-note')
    }
    const applyBridge = (): void => {
      const view = store.getSnapshot().view
      if (shouldStampBridgeForSession(view, currentMainSessionIdOf(ctx), BRIDGE_STAMP_PLUGIN)) {
        root.setAttribute(BRIDGE_STAMP_ATTRIBUTE, '1')
        root.style.removeProperty('--zr-bridge-note')
      } else {
        root.removeAttribute(BRIDGE_STAMP_ATTRIBUTE)
        // JSON.stringify's quotes are a legal CSS string — the stylesheet's
        // ::before spends it as `content: var(--zr-bridge-note)`.
        root.style.setProperty('--zr-bridge-note', JSON.stringify(bridgeNoteOf(navigator.language)))
      }
    }
    const retune = (): void => {
      const sessionId = currentMainSessionIdOf(ctx)
      const virtualNow = sessionId !== undefined && isVirtual(sessionId)
      if (virtualNow && offStore === undefined && typeof sessionId === 'string') {
        offStore = subscribeIfVirtual(store, sessionId, applyBridge)
        applyBridge()
        return
      }
      if (virtualNow) {
        applyBridge()
        return
      }
      if (offStore !== undefined) {
        offStore()
        offStore = undefined
        clear()
      }
    }
    retune()
    const offs: Array<() => void> = [ctx.sessions.list.subscribe(retune)]
    const current = (ctx.get('uiSession') as { current?: { subscribe?: (listener: () => void) => () => void } } | undefined)?.current
    if (typeof current?.subscribe === 'function') offs.push(current.subscribe(retune))
    return () => {
      for (const off of offs) off()
      offStore?.()
      clear()
    }
  }, 'dsh-zen-remote: bridge stamp')

  ctx.effect(() => {
    if (typeof window === 'undefined' || typeof window.WebSocket !== 'function') {
      return () => {}
    }
    const store = getRemoteStatusStore()
    return installRemoteWebSocketGuard(window, {
      matchPath: isSidebarWsPath,
      getState: () => {
        const snap = store.getSnapshot()
        return {
          isRemoteSession: document.documentElement.getAttribute('data-zr-remote-session') === '1',
          remoteStatusReady: snap.ready === true,
          bridged: shouldStampBridgeForSession(snap.view, currentMainSessionIdOf(ctx), BRIDGE_STAMP_PLUGIN),
          classifySession: (sessionId: string) => {
            if (!isVirtual(sessionId)) {
              return { isRemote: false, bridged: true }
            }
            return {
              isRemote: true,
              bridged: shouldStampBridgeForSession(store.getSnapshot().view, sessionId, BRIDGE_STAMP_PLUGIN),
            }
          },
        }
      },
    })
  }, 'dsh-zen-remote: remote-sidebar ws guard')
}
