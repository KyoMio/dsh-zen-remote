import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { mainSessionIdOf } from '../compat/types.ts'
import { fromVirtual, isVirtual } from '../../virtual-id.ts'
import { REMOTE_SESSION_CSS } from '../styles/remote-session.css.ts'
import { bridgeStampAttribute, getRemoteStatusStore, shouldStampBridgeForSession, subscribeIfVirtual } from '../../client-data/remote-status.ts'
import { installRemoteWebSocketGuard } from '../remote-fetch.ts'
import type { ClientAdapterRule, ClientAdapterUnbridgedNote } from '../remote-fetch.ts'
import { REMOTE_SERVER_ATTRIBUTE } from '../../client-data/model-group-side.ts'
import { isPwaGatewayContext, isViaGatewayContext } from '../pwa-install-guide.ts'
import { mutationTouchesSelector } from './dom-observer-bus.ts'

export const REMOTE_EXPORT_ITEM_ATTR = 'data-zen-remote-export-item'
export const REMOTE_EXPORT_ICON_SELECTOR =
  '[data-slot="contextMenu.icon"][data-plugin="@deepseek-ai/dsh-session-log-export"]'
export const VIA_GATEWAY_ATTR = 'data-zr-via-gateway'
export const VIA_GATEWAY_HOST_ITEM_ATTR = 'data-zr-via-gateway-host-item'
export const VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR =
  '[data-slot="contextMenu.icon"][data-plugin="@deepseek-ai/dsh-client-ui-open-in-app"]'

/** In-browser open-in-app actions that stay available even when host paths are unavailable. */
const VIA_GATEWAY_BROWSER_MENU_LABELS: readonly string[] = [
  '在侧边栏打开',
  '在浮窗中打开',
  '复制文件路径',
  '复制文件夹路径',
  '复制链接地址',
  'Open in sidebar',
  'Open in floating panel',
  'Copy file path',
  'Copy folder path',
  'Copy link address',
  'サイドバーで開く',
  'フローティングパネルで開く',
  'ファイルパスをコピー',
  'フォルダーパスをコピー',
  'リンクアドレスをコピー',
  'Abrir en la barra lateral',
  'Abrir en un panel flotante',
  'Copiar ruta del archivo',
  'Copiar ruta de la carpeta',
  'Copiar dirección del enlace',
  'Ouvrir dans la barre latérale',
  'Ouvrir dans un panneau flottant',
  'Copier le chemin du fichier',
  'Copier le chemin du dossier',
  'Copier l’adresse du lien',
  'In der Seitenleiste öffnen',
  'In schwebendem Panel öffnen',
  'Dateipfad kopieren',
  'Ordnerpfad kopieren',
  'Linkadresse kopieren',
  'Открыть на боковой панели',
  'Открыть на плавающей панели',
  'Копировать путь к файлу',
  'Копировать путь к папке',
  'Копировать адрес ссылки',
  'Abrir na barra lateral',
  'Abrir em painel flutuante',
  'Copiar caminho do arquivo',
  'Copiar caminho da pasta',
  'Copiar endereço do link',
]

/**
 * DSH 0.3.0-rc.3 moves the header export actions into the shared
 * context-menu portal (`[data-context-menu]`), where the two export rows
 * (copy Markdown + download log) carry the session-log-export icon slot and
 * no separatorBefore. The feedback row from the same package starts a new
 * group and must stay usable. Tag only the export rows so the CSS hides
 * them in remote sessions without touching workspace/local menus.
 */
export function syncRemoteExportMenuItems(doc: Document = document): void {
  for (const menu of doc.querySelectorAll<HTMLElement>('[data-context-menu]')) {
    for (const button of menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')) {
      const isExport = typeof button.querySelector === 'function'
        && button.querySelector(REMOTE_EXPORT_ICON_SELECTOR) !== null
      const wrapper = button.parentElement
      const prevEl = wrapper?.previousElementSibling ?? button.previousElementSibling ?? null
      const hasSeparator = (wrapper !== null && wrapper !== undefined
        && typeof wrapper.querySelector === 'function'
        && wrapper.querySelector('[role="separator"]') !== null)
        || prevEl?.getAttribute?.('role') === 'separator'
      if (isExport && !hasSeparator) {
        if (button.getAttribute(REMOTE_EXPORT_ITEM_ATTR) !== '') button.setAttribute(REMOTE_EXPORT_ITEM_ATTR, '')
      } else if (button.hasAttribute(REMOTE_EXPORT_ITEM_ATTR)) {
        button.removeAttribute(REMOTE_EXPORT_ITEM_ATTR)
      }
    }
  }
}

function isDisabledMenuItem(button: Element): boolean {
  if ((button as HTMLButtonElement).disabled === true) return true
  if (button.getAttribute('aria-disabled') === 'true') return true
  if (typeof button.hasAttribute === 'function' && button.hasAttribute('disabled')) return true
  return typeof button.matches === 'function' && button.matches(':disabled, [aria-disabled="true"]')
}

function isBrowserOnlyMenuItem(button: Element): boolean {
  const text = (button.textContent ?? '').trim().toLowerCase()
  if (text === '') return false
  return VIA_GATEWAY_BROWSER_MENU_LABELS.some((label) => text.includes(label.toLowerCase()))
}

/**
 * Through the gateway the browser sits on another device, so open-in-app's
 * disabled host rows (reveal, open with application) must be hidden even
 * though they are not part of a virtual session's remote-session chrome.
 * Enabled rows (sidebar, float, copy path, download) stay untouched.
 */
export function syncViaGatewayMenuItems(doc: Document = document): void {
  const root = doc.documentElement
  const viaGateway = root !== undefined
    && root !== null
    && typeof root.getAttribute === 'function'
    && root.getAttribute(VIA_GATEWAY_ATTR) === '1'
  for (const menu of doc.querySelectorAll<HTMLElement>('[data-context-menu]')) {
    for (const button of menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')) {
      const isHostItem = viaGateway
        && isDisabledMenuItem(button)
        && typeof button.querySelector === 'function'
        && button.querySelector(VIA_GATEWAY_OPEN_IN_APP_ICON_SELECTOR) !== null
        && !isBrowserOnlyMenuItem(button)
      if (isHostItem) {
        if (button.getAttribute(VIA_GATEWAY_HOST_ITEM_ATTR) !== '') button.setAttribute(VIA_GATEWAY_HOST_ITEM_ATTR, '')
      } else if (button.hasAttribute(VIA_GATEWAY_HOST_ITEM_ATTR)) {
        button.removeAttribute(VIA_GATEWAY_HOST_ITEM_ATTR)
      }
    }
  }
}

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

function adapterNoteOf(note: ClientAdapterUnbridgedNote, language: string | undefined): string {
  return typeof language === 'string' && language.startsWith('zh') ? note.zh : note.en
}

export function installRemoteSessionGuard(
  ctx: ClientContext,
  adapterRules: readonly ClientAdapterRule[] = [],
): void {
  ctx.effect(() => {
    const tags: HTMLStyleElement[] = []
    const coreTag = document.createElement('style')
    coreTag.dataset.plugin = 'dsh-zen-remote'
    coreTag.dataset.pluginCss = 'dsh-zen-remote/remote-session.css'
    coreTag.textContent = REMOTE_SESSION_CSS
    document.head.appendChild(coreTag)
    tags.push(coreTag)
    for (const rule of adapterRules) {
      if (typeof rule.remoteSessionCss !== 'string' || rule.remoteSessionCss === '') continue
      const adapterTag = document.createElement('style')
      adapterTag.dataset.plugin = 'dsh-zen-remote'
      adapterTag.dataset.pluginCss = `dsh-zen-remote/adapter-${rule.plugin}.css`
      adapterTag.textContent = rule.remoteSessionCss
      document.head.appendChild(adapterTag)
      tags.push(adapterTag)
    }
    return () => {
      for (const tag of tags) tag.remove()
    }
  }, 'dsh-zen-remote: remote-session styles')

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const root = document.documentElement
    const win = typeof window === 'undefined' ? undefined : window
    if (!isPwaGatewayContext(win, document) || !isViaGatewayContext(win, document)) return () => {}
    root.setAttribute(VIA_GATEWAY_ATTR, '1')
    syncViaGatewayMenuItems(document)
    return () => {
      root.removeAttribute(VIA_GATEWAY_ATTR)
      for (const el of document.querySelectorAll(`[${VIA_GATEWAY_HOST_ITEM_ATTR}]`)) el.removeAttribute(VIA_GATEWAY_HOST_ITEM_ATTR)
    }
  }, 'dsh-zen-remote: via-gateway marker')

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
    if (adapterRules.length === 0) return () => {}
    const root = document.documentElement
    const store = getRemoteStatusStore()
    let offStore: (() => void) | undefined
    const clear = (): void => {
      for (const rule of adapterRules) {
        root.removeAttribute(bridgeStampAttribute(rule.plugin))
        if (rule.unbridgedNote !== undefined) {
          root.style.removeProperty(rule.unbridgedNote.cssVar)
        }
      }
    }
    const applyBridge = (): void => {
      const view = store.getSnapshot().view
      const sessionId = currentMainSessionIdOf(ctx)
      const language = typeof navigator !== 'undefined' ? navigator.language : undefined
      for (const rule of adapterRules) {
        const attr = bridgeStampAttribute(rule.plugin)
        if (shouldStampBridgeForSession(view, sessionId, rule.plugin)) {
          root.setAttribute(attr, '1')
          if (rule.unbridgedNote !== undefined) {
            root.style.removeProperty(rule.unbridgedNote.cssVar)
          }
        } else {
          root.removeAttribute(attr)
          if (rule.unbridgedNote !== undefined) {
            // JSON.stringify's quotes are a legal CSS string — the stylesheet's
            // ::before spends it as `content: var(<cssVar>)`.
            root.style.setProperty(rule.unbridgedNote.cssVar, JSON.stringify(adapterNoteOf(rule.unbridgedNote, language)))
          }
        }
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
    if (typeof document === 'undefined' || document.body === null || typeof MutationObserver !== 'function') {
      return () => {}
    }
    const sync = (): void => {
      syncRemoteExportMenuItems(document)
      syncViaGatewayMenuItems(document)
    }
    sync()
    // Keep this observer synchronous (outside rAF batching) so newly mounted
    // context-menu export / via-gateway rows are hidden before first paint.
    const observer = new MutationObserver((records) => {
      if (
        Array.isArray(records)
        && records.length > 0
        && !mutationTouchesSelector(records, '[data-context-menu], button[role="menuitem"]', { checkAncestors: true })
      ) {
        return
      }
      sync()
    })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'aria-disabled'],
    })
    return () => {
      observer.disconnect()
      for (const el of document.querySelectorAll(`[${REMOTE_EXPORT_ITEM_ATTR}]`)) el.removeAttribute(REMOTE_EXPORT_ITEM_ATTR)
      for (const el of document.querySelectorAll(`[${VIA_GATEWAY_HOST_ITEM_ATTR}]`)) el.removeAttribute(VIA_GATEWAY_HOST_ITEM_ATTR)
    }
  }, 'dsh-zen-remote: remote export menu items')

  ctx.effect(() => {
    if (typeof window === 'undefined' || typeof window.WebSocket !== 'function') {
      return () => {}
    }
    const wsRules = adapterRules
      .filter((rule): rule is ClientAdapterRule & { wsMatchPath: (pathname: string) => boolean } =>
        typeof rule.wsMatchPath === 'function',
      )
      .map((rule) => ({ plugin: rule.plugin, matchPath: rule.wsMatchPath }))
    if (wsRules.length === 0) return () => {}
    const store = getRemoteStatusStore()
    return installRemoteWebSocketGuard(window, {
      rules: wsRules,
      getState: () => {
        const snap = store.getSnapshot()
        const currentSessionId = currentMainSessionIdOf(ctx)
        return {
          isRemoteSession: document.documentElement.getAttribute('data-zr-remote-session') === '1',
          remoteStatusReady: snap.ready === true,
          isPluginBridged: (plugin: string) =>
            shouldStampBridgeForSession(snap.view, currentSessionId, plugin),
          classifySession: (sessionId: string, plugin?: string) => {
            if (!isVirtual(sessionId)) {
              return { isRemote: false, bridged: true }
            }
            if (plugin === undefined) {
              return { isRemote: true, bridged: false }
            }
            return {
              isRemote: true,
              bridged: shouldStampBridgeForSession(store.getSnapshot().view, sessionId, plugin),
            }
          },
        }
      },
    })
  }, 'dsh-zen-remote: remote-adapter ws guard')
}
