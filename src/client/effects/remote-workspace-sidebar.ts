import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import {
  getRemoteStatusStore,
  resolveServerStatusView,
  type RemoteStatusStore,
} from '../../client-data/remote-status.ts'
import {
  describeRemoteWorkspaceState,
  formatRelativeTime,
  formatRemoteWorkspaceHeader,
  normalizeSidebarLang,
  parseRemoteWorkspaceTitle,
  resolveRemoteWorkspaceDisplay,
  summarizeRemoteWorkspaceStates,
  type RemoteWorkspaceState,
  type SidebarLang,
} from '../../client-data/remote-workspace-sidebar.ts'
import { REMOTE_HIDDEN_WORKSPACE_ATTR } from '../../client-data/remote-workspace-visibility.ts'
import { REMOTE_WORKSPACE_SIDEBAR_CSS } from '../styles/remote-workspace-sidebar.css.ts'

const WORKSPACE_ROW_SELECTOR = '[role="tree"] [role="treeitem"][data-row-key^="workspace:zr~"]'
const SESSION_ROW_SELECTOR = '[role="tree"] [role="treeitem"][data-row-key^="session:zr~"]'
const ROW_KEY_PREFIX = 'workspace:'
const SESSION_KEY_PREFIX = 'session:'

export const WS_ROW_ATTR = 'data-zr-ws-row'
export const WS_STATE_ATTR = 'data-zr-ws-state'
export const WS_TITLE_ATTR = 'data-zr-ws-title'
export const WS_DECOR_ATTR = 'data-zr-ws-decor'
export const WS_META_ATTR = 'data-zr-ws-meta'
export const SESS_DECOR_ATTR = 'data-zr-sess-decor'
export const SESS_TIME_ATTR = 'data-zr-sess-time'
export const HEADER_ATTR = 'data-zr-remote-ws-header'
export const HIDDEN_WORKSPACE_ATTR = REMOTE_HIDDEN_WORKSPACE_ATTR

const STYLE_PLUGIN_ATTR = 'data-plugin'
const STYLE_PLUGIN_VALUE = 'dsh-zen-remote-workspace-sidebar'
const PHONE_QUERY = '(max-width: 767px)'

interface WorkspaceEntryLike {
  readonly workspaceId: string
  readonly title?: string
  readonly sessionIds?: readonly string[]
}

interface WorkspaceSnapshotLike {
  readonly items: readonly WorkspaceEntryLike[]
}

interface WorkspaceServiceLike {
  readonly list?: {
    getSnapshot(): WorkspaceSnapshotLike
    subscribe(listener: () => void): () => void
  }
}

interface SessionSummaryLike {
  readonly updatedAt?: number
}

interface SessionsSnapshotLike {
  readonly byId: Readonly<Record<string, (SessionSummaryLike & Partial<MobileSessionRow>) | undefined>>
}

interface SessionsServiceLike {
  readonly list: {
    getSnapshot(): SessionsSnapshotLike
    subscribe(listener: () => void): () => void
  }
}

export interface RemoteWorkspaceSidebarOptions {
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
  statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>
  now?: () => number
  lang?: () => SidebarLang
  isPhoneViewport?: () => boolean
  subscribeViewport?: (listener: () => void) => () => void
  intervalMs?: number
}

interface TitleRestore {
  raw: string
  clean: string
}

function defaultIsPhoneViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia(PHONE_QUERY).matches
  } catch {
    return false
  }
}

function defaultSubscribeViewport(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  try {
    const query = window.matchMedia(PHONE_QUERY)
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', listener)
      return () => { query.removeEventListener('change', listener) }
    }
    if (typeof query.addListener === 'function') {
      query.addListener(listener)
      return () => { query.removeListener(listener) }
    }
  } catch {
    return () => {}
  }
  return () => {}
}

function detectLang(): SidebarLang {
  const docLang = typeof document !== 'undefined'
    ? document.documentElement?.getAttribute('lang') ?? ''
    : ''
  const navLang = typeof navigator !== 'undefined' && typeof navigator.language === 'string'
    ? navigator.language
    : ''
  return normalizeSidebarLang(docLang || navLang)
}

function setAttributeIfChanged(el: Element, name: string, value: string): void {
  if (el.getAttribute(name) !== value) el.setAttribute(name, value)
}

function directChildWithAttr(parent: Element, attr: string, value: string): Element | null {
  for (const child of Array.from(parent.children)) {
    if (child.getAttribute(attr) === value) return child
  }
  return null
}

function collectTextNodes(root: Element): Text[] {
  const out: Text[] = []
  const walk = (node: Node): void => {
    if (node.nodeType === 3) {
      out.push(node as Text)
      return
    }
    if (node.nodeType !== 1) return
    const el = node as Element
    if (el !== root) {
      if (el.hasAttribute(WS_DECOR_ATTR)) return
      const role = el.getAttribute('role')
      if (role === 'treeitem' || role === 'group') return
    }
    for (const child of Array.from(el.childNodes)) walk(child)
  }
  walk(root)
  return out
}

function findTitleTextNode(
  row: Element,
  snapshotTitle: string | undefined,
  cleanName: string | undefined,
  hostName: string | undefined,
): Text | null {
  const nodes = collectTextNodes(row)
  if (snapshotTitle !== undefined && snapshotTitle.trim() !== '') {
    const wanted = snapshotTitle.trim()
    const exact = nodes.find((node) => (node.nodeValue ?? '').trim() === wanted)
    if (exact !== undefined) return exact
  }
  if (cleanName !== undefined && cleanName.trim() !== '') {
    const wanted = cleanName.trim()
    const clean = nodes.find((node) => (node.nodeValue ?? '').trim() === wanted)
    if (clean !== undefined) return clean
  }
  if (hostName !== undefined && hostName.trim() !== '') {
    const prefix = `${hostName.trim()} · `
    const prefixed = nodes.find((node) => (node.nodeValue ?? '').trim().startsWith(prefix))
    if (prefixed !== undefined) return prefixed
  }
  return null
}

function findFallbackTitleTextNode(row: Element): Text | null {
  for (const node of collectTextNodes(row)) {
    const value = (node.nodeValue ?? '').trim()
    if (value !== '' && value.includes(' · ')) return node
  }
  return null
}

function replaceTrimmedText(nodeValue: string, nextTrimmed: string): string {
  const trimmed = nodeValue.trim()
  if (trimmed === '') return nextTrimmed
  const start = nodeValue.indexOf(trimmed)
  if (start < 0) return nextTrimmed
  return nodeValue.slice(0, start) + nextTrimmed + nodeValue.slice(start + trimmed.length)
}

function groupSectionOf(row: Element): Element | null {
  let node: Element | null = row.parentElement
  while (node !== null) {
    const parentRole = node.parentElement?.getAttribute('role')
    if (parentRole === 'tree' || parentRole === 'group') return node
    node = node.parentElement
  }
  return null
}

/**
 * Desktop sidebar enhancements for remote workspaces (KMN-38 option A):
 * decorates native `workspace:zr~` tree rows with a clean workspace name,
 * a host-only pill and an online/offline/revoked indicator to its right,
 * inserts a remote workspace section count header above the first visible
 * remote group, and appends relative timestamps to `session:zr~` rows.
 *
 * Must be registered before the `isDesktopShell()` gate: client/peer nodes
 * run inside Electron as well as browsers. Strictly inactive on `'host'`,
 * on phone viewports, and whenever no remote rows exist (no stylesheet, no
 * status subscription, no DOM writes).
 */
export function installRemoteWorkspaceSidebar(
  ctx: ClientContext,
  options: RemoteWorkspaceSidebarOptions = {},
): void {
  const probeRole = options.probeRole ?? probeClientConfigRole
  const readNow = options.now ?? Date.now
  const readLang = options.lang ?? detectLang
  const isPhoneViewport = options.isPhoneViewport ?? defaultIsPhoneViewport
  const subscribeViewport = options.subscribeViewport ?? defaultSubscribeViewport
  const intervalMs = options.intervalMs ?? 60_000
  let injectedStatusStore = options.statusStore
  const statusStore = (): Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> =>
    (injectedStatusStore ??= getRemoteStatusStore())

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    let disposed = false
    let role: 'host' | 'client' | 'peer' | undefined
    let observer: MutationObserver | undefined
    let styleTag: HTMLStyleElement | undefined
    let headerEl: Element | undefined
    let statusUnsub: (() => void) | undefined
    let offViewport: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let syncing = false
    let active = false
    const titleRestores = new Map<Text, TitleRestore>()

    const ensureStyle = (): void => {
      if (styleTag !== undefined) return
      const tag = document.createElement('style')
      tag.setAttribute(STYLE_PLUGIN_ATTR, STYLE_PLUGIN_VALUE)
      tag.textContent = REMOTE_WORKSPACE_SIDEBAR_CSS
      document.head?.appendChild(tag)
      styleTag = tag
    }

    const removeStyle = (): void => {
      if (styleTag === undefined) return
      styleTag.remove()
      styleTag = undefined
    }

    const ensureStatusSubscription = (needed: boolean): void => {
      if (needed) {
        if (statusUnsub === undefined) {
          statusUnsub = statusStore().subscribe(() => {
            if (!disposed) syncDom()
          })
        }
      } else if (statusUnsub !== undefined) {
        statusUnsub()
        statusUnsub = undefined
      }
    }

    const ensureTimer = (needed: boolean): void => {
      if (needed) {
        if (timer === undefined) {
          timer = setInterval(() => {
            if (!disposed) syncDom()
          }, intervalMs)
        }
      } else if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }

    const cleanupDecorations = (): void => {
      if (typeof document === 'undefined') {
        titleRestores.clear()
        return
      }
      for (const el of Array.from(document.querySelectorAll(`[${WS_DECOR_ATTR}]`))) el.remove()
      for (const el of Array.from(document.querySelectorAll(`[${SESS_DECOR_ATTR}]`))) el.remove()
      for (const el of Array.from(document.querySelectorAll(`[${HEADER_ATTR}]`))) el.remove()
      headerEl?.remove()
      headerEl = undefined
      for (const el of Array.from(document.querySelectorAll(`[${WS_ROW_ATTR}]`))) {
        el.removeAttribute(WS_ROW_ATTR)
        el.removeAttribute(WS_STATE_ATTR)
      }
      for (const el of Array.from(document.querySelectorAll(`[${WS_TITLE_ATTR}]`))) {
        el.removeAttribute(WS_TITLE_ATTR)
      }
      for (const [node, record] of titleRestores) {
        if ((node.nodeValue ?? '').trim() === record.clean) node.nodeValue = record.raw
      }
      titleRestores.clear()
    }

    const ensureMeta = (
      row: Element,
      hostName: string,
      state: RemoteWorkspaceState,
      lang: SidebarLang,
    ): void => {
      let meta = directChildWithAttr(row, WS_DECOR_ATTR, 'meta')
      if (meta === null) {
        meta = document.createElement('span')
        meta.setAttribute(WS_DECOR_ATTR, 'meta')
        meta.setAttribute(WS_META_ATTR, '1')
      }
      let host = directChildWithAttr(meta, WS_DECOR_ATTR, 'host')
      if (host === null) {
        host = document.createElement('span')
        host.setAttribute(WS_DECOR_ATTR, 'host')
        host.setAttribute('data-zr-ws-host', '1')
        meta.appendChild(host)
      }
      if (host.textContent !== hostName) host.textContent = hostName
      setAttributeIfChanged(host, 'title', hostName)

      let status = directChildWithAttr(meta, WS_DECOR_ATTR, 'status')
      if (status === null) {
        status = document.createElement('span')
        status.setAttribute(WS_DECOR_ATTR, 'status')
        status.setAttribute('data-zr-ws-status', '1')
        status.setAttribute('role', 'img')
        meta.appendChild(status)
      }
      if (Array.from(meta.children).indexOf(host) > Array.from(meta.children).indexOf(status)) {
        meta.insertBefore(host, status)
      }

      const description = describeRemoteWorkspaceState(state, lang)
      setAttributeIfChanged(status, WS_STATE_ATTR, state)
      setAttributeIfChanged(status, 'title', description.tooltip)
      setAttributeIfChanged(status, 'aria-label', description.tooltip)

      let dot = directChildWithAttr(status, WS_DECOR_ATTR, 'dot')
      if (dot === null) {
        dot = document.createElement('span')
        dot.setAttribute(WS_DECOR_ATTR, 'dot')
        dot.setAttribute('aria-hidden', 'true')
        status.insertBefore(dot, status.firstChild ?? null)
      }

      let label = directChildWithAttr(status, WS_DECOR_ATTR, 'status-label')
      if (description.showLabel) {
        if (label === null) {
          label = document.createElement('span')
          label.setAttribute(WS_DECOR_ATTR, 'status-label')
          label.setAttribute('aria-hidden', 'true')
          status.appendChild(label)
        }
        if (label.textContent !== description.label) label.textContent = description.label
      } else if (label !== null) {
        label.remove()
      }

      if (meta.parentElement !== row) row.appendChild(meta)
    }

    const ensureHeader = (
      parent: Element,
      anchor: Element,
      copy: { readonly title: string; readonly count: string },
    ): void => {
      if (headerEl === undefined) {
        headerEl = document.createElement('div')
        headerEl.setAttribute(HEADER_ATTR, '1')
        headerEl.setAttribute('role', 'presentation')
        const title = document.createElement('span')
        title.setAttribute('data-zr-ws-header-title', '1')
        const count = document.createElement('span')
        count.setAttribute('data-zr-ws-header-count', '1')
        headerEl.appendChild(title)
        headerEl.appendChild(count)
      }
      const title = directChildWithAttr(headerEl, 'data-zr-ws-header-title', '1')
      const count = directChildWithAttr(headerEl, 'data-zr-ws-header-count', '1')
      if (title !== null && title.textContent !== copy.title) title.textContent = copy.title
      if (count !== null && count.textContent !== copy.count) count.textContent = copy.count
      if (headerEl.parentElement !== parent || headerEl.nextElementSibling !== anchor) {
        parent.insertBefore(headerEl, anchor)
      }
    }

    const ensureSessionTime = (row: Element, text: string | undefined): void => {
      let span = directChildWithAttr(row, SESS_DECOR_ATTR, 'time')
      if (text === undefined) {
        if (span !== null) span.remove()
        return
      }
      if (span === null) {
        span = document.createElement('span')
        span.setAttribute(SESS_DECOR_ATTR, 'time')
        span.setAttribute(SESS_TIME_ATTR, '1')
      }
      if (span.textContent !== text) span.textContent = text
      if (span.parentElement !== row) row.appendChild(span)
    }

    const syncDom = (): void => {
      if (disposed || syncing || typeof document === 'undefined') return
      if (!active) return
      syncing = true
      try {
        const now = readNow()
        const lang = readLang()
        const workspaceRows = Array.from(document.querySelectorAll(WORKSPACE_ROW_SELECTOR))
        const sessionRows = Array.from(document.querySelectorAll(SESSION_ROW_SELECTOR))
        if (workspaceRows.length === 0) {
          ensureStatusSubscription(false)
          ensureTimer(false)
          cleanupDecorations()
          removeStyle()
          return
        }
        ensureStyle()
        ensureStatusSubscription(true)
        ensureTimer(sessionRows.length > 0)

        const workspacesService = ctx.get('workspaces') as WorkspaceServiceLike | undefined
        const workspaceTitles = new Map<string, string>()
        const workspaceSnapshot = workspacesService?.list?.getSnapshot()
        for (const item of workspaceSnapshot?.items ?? []) {
          if (typeof item.workspaceId === 'string' && typeof item.title === 'string') {
            workspaceTitles.set(item.workspaceId, item.title)
          }
        }
        const sessionsService = ctx.get('sessions') as SessionsServiceLike | undefined
        const sessionsSnapshot = sessionsService?.list?.getSnapshot()
        const statusSnapshot = statusStore().getSnapshot()
        const statusView = statusSnapshot.view

        for (const node of Array.from(titleRestores.keys())) {
          if (node.parentElement === null) titleRestores.delete(node)
        }

        const visibleStates: RemoteWorkspaceState[] = []
        let firstVisibleRow: Element | undefined
        for (const row of workspaceRows) {
          const key = row.getAttribute('data-row-key')
          if (key === null) continue
          const workspaceId = key.slice(ROW_KEY_PREFIX.length)
          const snapshotTitle = workspaceTitles.get(workspaceId)
          const knownServerName = resolveServerStatusView(statusView, workspaceId)?.serverName
          let rawTitle = snapshotTitle
          let textNode: Text | null = null

          if (snapshotTitle !== undefined) {
            const preview = parseRemoteWorkspaceTitle(snapshotTitle, knownServerName)
            textNode = findTitleTextNode(row, snapshotTitle, preview.workspaceName, preview.hostName)
            if (textNode !== null) {
              const trimmed = (textNode.nodeValue ?? '').trim()
              if (trimmed !== snapshotTitle.trim() && trimmed !== preview.workspaceName.trim()) {
                rawTitle = trimmed
              }
            }
          }
          if (textNode === null) {
            const fallback = findFallbackTitleTextNode(row)
            if (fallback !== null) {
              const trimmed = (fallback.nodeValue ?? '').trim()
              rawTitle = trimmed
              textNode = fallback
            }
          }

          const display = resolveRemoteWorkspaceDisplay({
            workspaceId,
            rawTitle: rawTitle ?? '',
            statusView,
            lang,
          })

          if (textNode !== null && display.workspaceName !== '') {
            const titleHost = textNode.parentElement
            if (titleHost !== null) setAttributeIfChanged(titleHost, WS_TITLE_ATTR, '1')
            const current = (textNode.nodeValue ?? '').trim()
            if (current !== display.workspaceName) {
              titleRestores.set(textNode, { raw: current, clean: display.workspaceName })
              textNode.nodeValue = replaceTrimmedText(textNode.nodeValue ?? '', display.workspaceName)
            }
          }

          setAttributeIfChanged(row, WS_ROW_ATTR, '1')
          setAttributeIfChanged(row, WS_STATE_ATTR, display.state)
          ensureMeta(row, display.hostName || display.serverId || '', display.state, lang)

          if (row.getAttribute(HIDDEN_WORKSPACE_ATTR) !== '1') {
            visibleStates.push(display.state)
            if (firstVisibleRow === undefined) firstVisibleRow = row
          }
        }

        if (firstVisibleRow !== undefined) {
          const anchor = groupSectionOf(firstVisibleRow) ?? firstVisibleRow
          const parent = anchor.parentElement
          if (parent !== null) {
            const summary = summarizeRemoteWorkspaceStates(visibleStates)
            ensureHeader(parent, anchor, formatRemoteWorkspaceHeader(summary, lang))
          }
        } else {
          headerEl?.remove()
          headerEl = undefined
        }

        for (const row of sessionRows) {
          const key = row.getAttribute('data-row-key')
          if (key === null) continue
          const sessionId = key.slice(SESSION_KEY_PREFIX.length)
          const updatedAt = sessionsSnapshot?.byId[sessionId]?.updatedAt
          ensureSessionTime(row, formatRelativeTime(updatedAt, now, lang))
        }
      } finally {
        syncing = false
      }
    }

    const ensureObserver = (): void => {
      if (observer !== undefined || typeof MutationObserver === 'undefined') return
      if (document.body === null) return
      observer = new MutationObserver(() => {
        syncDom()
      })
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['data-row-key', HIDDEN_WORKSPACE_ATTR],
      })
    }

    const applyState = (): void => {
      if (disposed) return
      const nextActive = (role === 'client' || role === 'peer') && !isPhoneViewport()
      if (nextActive) {
        if (!active) {
          active = true
          ensureObserver()
        }
        syncDom()
        return
      }
      if (active) {
        active = false
        ensureStatusSubscription(false)
        ensureTimer(false)
        observer?.disconnect()
        observer = undefined
        cleanupDecorations()
        removeStyle()
      }
    }

    const loadRole = (): void => {
      void probeRole().then((nextRole) => {
        if (disposed) return
        role = nextRole
        if (role === 'client' || role === 'peer') {
          if (offViewport === undefined) {
            offViewport = subscribeViewport(() => {
              applyState()
            })
          }
        } else if (offViewport !== undefined) {
          offViewport()
          offViewport = undefined
        }
        applyState()
      })
    }

    const onConfigChanged = (): void => {
      loadRole()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
    }

    const offs: Array<() => void> = []
    const workspacesService = ctx.get('workspaces') as WorkspaceServiceLike | undefined
    if (workspacesService?.list !== undefined) {
      offs.push(workspacesService.list.subscribe(syncDom))
    }
    const sessionsService = ctx.get('sessions') as SessionsServiceLike | undefined
    if (sessionsService?.list !== undefined) {
      offs.push(sessionsService.list.subscribe(syncDom))
    }

    loadRole()

    return () => {
      disposed = true
      active = false
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
      offViewport?.()
      offViewport = undefined
      for (const off of offs) off()
      ensureStatusSubscription(false)
      ensureTimer(false)
      observer?.disconnect()
      observer = undefined
      cleanupDecorations()
      removeStyle()
    }
  }, 'dsh-zen-remote: remote workspace sidebar')
}
