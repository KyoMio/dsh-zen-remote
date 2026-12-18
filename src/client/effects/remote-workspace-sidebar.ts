import type { ClientContext, MobileSessionRow } from '../compat/types.ts'
import { isDesktopShell as detectDesktopShell } from '../compat/desktop.ts'
import { CLIENT_CONFIG_CHANGED_EVENT } from '../client-config.ts'
import { probeClientConfigRole } from '../remote-share-register.ts'
import {
  getRemoteStatusStore,
  type RemoteStatusStore,
} from '../../client-data/remote-status.ts'
import {
  describeRemoteWorkspaceState,
  formatLocalWorkspaceHeader,
  formatRelativeTime,
  formatRemoteWorkspaceHeader,
  normalizeSidebarLang,
  parseRemoteWorkspaceTitle,
  readRemoteSectionCollapsed,
  resolveRemoteWorkspaceDisplay,
  resolveWorkspaceServerStatus,
  summarizeRemoteWorkspaceStates,
  writeRemoteSectionCollapsed,
  type RemoteWorkspaceState,
  type SidebarLang,
  type StorageLike,
} from '../../client-data/remote-workspace-sidebar.ts'
import { REMOTE_HIDDEN_WORKSPACE_ATTR } from '../../client-data/remote-workspace-visibility.ts'
import { REMOTE_WORKSPACE_SIDEBAR_CSS } from '../styles/remote-workspace-sidebar.css.ts'

const TREE_SELECTOR = '[role="tree"]'
const WORKSPACE_ROW_SELECTOR = '[role="treeitem"][data-row-key^="workspace:zr~"]'
const ANY_WORKSPACE_ROW_SELECTOR = '[role="treeitem"][data-row-key^="workspace:"]'
const SESSION_ROW_SELECTOR = '[role="treeitem"][data-row-key^="session:zr~"]'
const WORKSPACE_KEY_PREFIX = 'workspace:zr~'
const SESSION_KEY_PREFIX = 'session:zr~'
const ROW_KEY_PREFIX = 'workspace:'
const SESSION_ID_KEY_PREFIX = 'session:'

export const WS_ROW_ATTR = 'data-zr-ws-row'
export const WS_STATE_ATTR = 'data-zr-ws-state'
export const WS_TITLE_ATTR = 'data-zr-ws-title'
export const WS_TITLE_SLOT_ATTR = 'data-zr-ws-title-slot'
export const WS_DECOR_ATTR = 'data-zr-ws-decor'
export const WS_META_ATTR = 'data-zr-ws-meta'
export const SESS_DECOR_ATTR = 'data-zr-sess-decor'
export const SESS_TIME_ATTR = 'data-zr-sess-time'
export const HEADER_ATTR = 'data-zr-remote-ws-header'
export const LOCAL_HEADER_ATTR = 'data-zr-local-ws-header'
export const HEADER_TOGGLE_ATTR = 'data-zr-ws-header-toggle'
export const WS_COLLAPSED_ATTR = 'data-zr-ws-collapsed'
export const HEADER_FIRST_ATTR = 'data-zr-ws-header-first'
export const HIDDEN_WORKSPACE_ATTR = REMOTE_HIDDEN_WORKSPACE_ATTR

const REMOTE_ROW_LEGACY_ATTR = 'data-zr-remote-row'
const WS_HOST_ATTR = 'data-zr-ws-host'
const WS_STATUS_ATTR = 'data-zr-ws-status'
const HEADER_TITLE_ATTR = 'data-zr-ws-header-title'
const HEADER_META_ATTR = 'data-zr-ws-header-meta'
const HEADER_COUNT_ATTR = 'data-zr-ws-header-count'
const RESIDUE_ATTRS: readonly string[] = [
  WS_DECOR_ATTR,
  WS_META_ATTR,
  WS_ROW_ATTR,
  WS_STATE_ATTR,
  WS_TITLE_ATTR,
  WS_TITLE_SLOT_ATTR,
  WS_HOST_ATTR,
  WS_STATUS_ATTR,
  SESS_DECOR_ATTR,
  SESS_TIME_ATTR,
  HEADER_ATTR,
  LOCAL_HEADER_ATTR,
  HEADER_TOGGLE_ATTR,
  HEADER_FIRST_ATTR,
  HEADER_TITLE_ATTR,
  HEADER_META_ATTR,
  HEADER_COUNT_ATTR,
  WS_COLLAPSED_ATTR,
  REMOTE_ROW_LEGACY_ATTR,
]

const STYLE_PLUGIN_ATTR = 'data-plugin'
const STYLE_PLUGIN_VALUE = 'dsh-zen-remote-workspace-sidebar'
const DESKTOP_QUERY = '(min-width: 1024px)'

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

export interface RemoteWorkspaceSidebarSyncStats {
  readonly workspaceRows: number
  readonly sessionRows: number
  readonly titleRestores: number
  readonly shortCircuited: boolean
}

export interface RemoteWorkspaceSidebarOptions {
  probeRole?: () => Promise<'host' | 'client' | 'peer' | undefined>
  statusStore?: Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'>
  storage?: StorageLike
  now?: () => number
  lang?: () => SidebarLang
  isDesktopShell?: () => boolean
  isDesktopViewport?: () => boolean
  subscribeViewport?: (listener: () => void) => () => void
  intervalMs?: number
  onSync?: (stats: RemoteWorkspaceSidebarSyncStats) => void
}

interface TitleRestore {
  readonly rowKey: string
  readonly raw: string
  readonly clean: string
}

interface ActiveDecorRows {
  readonly workspace: ReadonlySet<Element>
  readonly session: ReadonlySet<Element>
  readonly titleHosts: ReadonlySet<Element>
  readonly titleSlots: ReadonlySet<Element>
  readonly collapsedSections: ReadonlySet<Element>
}

interface HeaderMotionState {
  el: Element | undefined
  anchorRow: Element | undefined
  anim: Animation | undefined
  syncedSourceAnim: Animation | undefined
  syncedSourceCleanup: (() => void) | undefined
  ignoredSourceAnim: Animation | undefined
}

function createHeaderMotion(): HeaderMotionState {
  return {
    el: undefined,
    anchorRow: undefined,
    anim: undefined,
    syncedSourceAnim: undefined,
    syncedSourceCleanup: undefined,
    ignoredSourceAnim: undefined,
  }
}

const SVG_NS = 'http://www.w3.org/2000/svg'

function createSvgElement(tag: string): Element {
  if (typeof document.createElementNS === 'function') {
    return document.createElementNS(SVG_NS, tag) as unknown as Element
  }
  return document.createElement(tag)
}

function defaultIsDesktopViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia(DESKTOP_QUERY).matches
    } catch {
      return false
    }
  }
  return typeof window.innerWidth === 'number' && window.innerWidth >= 1024
}

function defaultSubscribeViewport(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  try {
    const query = window.matchMedia(DESKTOP_QUERY)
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

function directChildContaining(row: Element, descendant: Element | null): Element | null {
  let cur = descendant
  while (cur !== null && cur !== row) {
    if (cur.parentElement === row) return cur
    cur = cur.parentElement
  }
  return null
}

function elementContainsActionTrigger(el: Element): boolean {
  const stack: Element[] = [el]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === undefined) continue
    if (cur.tagName.toUpperCase() === 'BUTTON' || cur.hasAttribute('data-context-menu-trigger')) {
      return true
    }
    for (const child of Array.from(cur.children)) stack.push(child)
  }
  return false
}

function findRowActionsChild(row: Element): Element | null {
  const children = Array.from(row.children).filter((child) => !hasDecorMarker(child))
  let firstTrailingAction: Element | null = null
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const child = children[i]
    if (child !== undefined && elementContainsActionTrigger(child)) {
      firstTrailingAction = child
    } else {
      break
    }
  }
  return firstTrailingAction
}

function owningRow(node: Node): Element | null {
  let el: Element | null = node.nodeType === 1 ? node as Element : node.parentElement
  while (el !== null) {
    if (el.getAttribute('role') === 'treeitem') return el
    el = el.parentElement
  }
  return null
}

function hasDecorMarker(el: Element): boolean {
  return (
    el.hasAttribute(WS_DECOR_ATTR) ||
    el.hasAttribute(SESS_DECOR_ATTR) ||
    el.hasAttribute(HEADER_ATTR) ||
    el.hasAttribute(LOCAL_HEADER_ATTR) ||
    el.hasAttribute(HEADER_TOGGLE_ATTR) ||
    el.hasAttribute(HEADER_META_ATTR)
  )
}

function hasAnyResidueMarker(el: Element): boolean {
  for (const attr of RESIDUE_ATTRS) {
    if (el.hasAttribute(attr)) return true
  }
  return false
}

function elementHasResidue(el: Element): boolean {
  if (hasAnyResidueMarker(el)) return true
  const stack: Element[] = []
  for (const child of Array.from(el.children)) stack.push(child)
  while (stack.length > 0) {
    const cur = stack.pop()
    if (cur === undefined) continue
    if (hasAnyResidueMarker(cur)) return true
    for (const child of Array.from(cur.children)) stack.push(child)
  }
  return false
}

function isWorkspaceSidebarTree(el: Element): boolean {
  if (el.getAttribute('role') !== 'tree') return false
  if (el.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR).length > 0) return true
  return elementHasResidue(el)
}

function treeHasRemoteWorkspaceRows(el: Element): boolean {
  if (el.getAttribute('role') !== 'tree') return false
  return el.querySelectorAll(WORKSPACE_ROW_SELECTOR).length > 0
}

function treeHasResidue(el: Element): boolean {
  if (el.getAttribute('role') !== 'tree') return false
  return elementHasResidue(el)
}

function treeHasWorkspaceRows(el: Element): boolean {
  if (el.getAttribute('role') !== 'tree') return false
  return el.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR).length > 0
}

function elementContainsWorkspaceRow(el: Element): boolean {
  if (el.getAttribute('role') === 'treeitem') {
    if ((el.getAttribute('data-row-key') ?? '').startsWith(ROW_KEY_PREFIX)) return true
  }
  return el.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR).length > 0
}

function isInsideDecor(node: Node): boolean {
  let el: Element | null = node.nodeType === 1 ? node as Element : node.parentElement
  while (el !== null) {
    if (hasDecorMarker(el)) return true
    el = el.parentElement
  }
  return false
}

function rowKeyOf(el: Element | null): string {
  return el?.getAttribute('data-row-key') ?? ''
}

function isRemoteWorkspaceKey(key: string): boolean {
  return key.startsWith(WORKSPACE_KEY_PREFIX)
}

function isLocalWorkspaceKey(key: string): boolean {
  return key.startsWith(ROW_KEY_PREFIX) && key !== ROW_KEY_PREFIX && !key.startsWith(WORKSPACE_KEY_PREFIX)
}

function isNonRemoteWorkspaceKey(key: string): boolean {
  return key.startsWith(ROW_KEY_PREFIX) && !key.startsWith(WORKSPACE_KEY_PREFIX)
}

function isRemoteSessionKey(key: string): boolean {
  return key.startsWith(SESSION_KEY_PREFIX)
}

function isRemoteRowElement(el: Element): boolean {
  if (el.getAttribute('role') !== 'treeitem') return false
  const key = el.getAttribute('data-row-key') ?? ''
  return isRemoteWorkspaceKey(key) || isRemoteSessionKey(key)
}

function isLocalWorkspaceRowElement(el: Element): boolean {
  if (el.getAttribute('role') !== 'treeitem') return false
  return isLocalWorkspaceKey(el.getAttribute('data-row-key') ?? '')
}

function elementContainsLocalWorkspaceRow(el: Element): boolean {
  if (isLocalWorkspaceRowElement(el)) return true
  for (const row of Array.from(el.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR))) {
    if (isLocalWorkspaceKey(rowKeyOf(row))) return true
  }
  return false
}

function sectionContainsNonRemoteWorkspaceRow(section: Element): boolean {
  if (section.getAttribute('role') === 'treeitem' && isNonRemoteWorkspaceKey(rowKeyOf(section))) {
    return true
  }
  for (const row of Array.from(section.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR))) {
    if (isNonRemoteWorkspaceKey(rowKeyOf(row))) return true
  }
  return false
}

function hasPrecedingNonSelfSibling(
  parent: Element,
  anchor: Element,
  selfEls: readonly (Element | undefined)[],
): boolean {
  for (const child of Array.from(parent.children)) {
    if (child === anchor) return false
    if (selfEls.includes(child)) continue
    return true
  }
  return false
}

function elementContainsRemoteRow(el: Element): boolean {
  if (isRemoteRowElement(el)) return true
  if (el.querySelectorAll(WORKSPACE_ROW_SELECTOR).length > 0) return true
  return el.querySelectorAll(SESSION_ROW_SELECTOR).length > 0
}

function elementContainsTree(el: Element): boolean {
  if (el.getAttribute('role') === 'tree') return true
  return el.querySelectorAll(TREE_SELECTOR).length > 0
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

interface RowGlideAnimation {
  readonly source: Animation
  readonly keyframes: Keyframe[]
  readonly options: KeyframeAnimationOptions
}

function hasGlideTransform(frame: Keyframe): boolean {
  const transform = frame.transform
  return typeof transform === 'string' && transform.trim() !== '' && transform.trim() !== 'none'
}

function findRowGlideAnimation(row: Element): RowGlideAnimation | undefined {
  if (typeof row.getAnimations !== 'function') return undefined
  let animations: Animation[]
  try {
    animations = row.getAnimations()
  } catch {
    return undefined
  }
  for (const animation of animations) {
    const playState: string = animation.playState
    if (playState !== 'running' && playState !== 'pending') continue
    const effect = animation.effect as KeyframeEffect | null
    if (effect === null || typeof effect.getKeyframes !== 'function') continue
    let frames: ComputedKeyframe[]
    try {
      frames = effect.getKeyframes()
    } catch {
      continue
    }
    if (!Array.isArray(frames) || frames.length === 0) continue
    if (!frames.some((frame) => hasGlideTransform(frame))) continue
    const keyframes: Keyframe[] = []
    for (const frame of frames) {
      const transform = frame.transform
      if (typeof transform !== 'string' || transform.trim() === '') continue
      const keyframe: Keyframe = { transform }
      if (typeof frame.offset === 'number') keyframe.offset = frame.offset
      if (typeof frame.easing === 'string') keyframe.easing = frame.easing
      keyframes.push(keyframe)
    }
    if (keyframes.length === 0) continue
    const options: KeyframeAnimationOptions = {}
    try {
      const timing = effect.getTiming()
      if (typeof timing.duration === 'number' || typeof timing.duration === 'string') {
        options.duration = timing.duration
      }
      if (typeof timing.easing === 'string') options.easing = timing.easing
    } catch {
      // Keep WAAPI defaults when timing is unavailable.
    }
    return { source: animation, keyframes, options }
  }
  return undefined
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
 * on browser viewports below the desktop breakpoint (phones and the
 * 768-1023px tablet drawer), and whenever no remote rows exist (no
 * stylesheet, no status subscription, no DOM writes). The Electron desktop
 * shell is active at every window width, matching its desktop-gate
 * semantics.
 */
export function installRemoteWorkspaceSidebar(
  ctx: ClientContext,
  options: RemoteWorkspaceSidebarOptions = {},
): void {
  const probeRole = options.probeRole ?? probeClientConfigRole
  const readNow = options.now ?? Date.now
  const readLang = options.lang ?? detectLang
  const readDesktopShell = options.isDesktopShell ?? detectDesktopShell
  const readDesktopViewport = options.isDesktopViewport ?? defaultIsDesktopViewport
  const subscribeViewport = options.subscribeViewport ?? defaultSubscribeViewport
  const intervalMs = options.intervalMs ?? 60_000
  const resolveStorage = (): StorageLike | undefined => {
    if ('storage' in options) return options.storage
    try {
      return typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined
    } catch {
      return undefined
    }
  }
  let injectedStatusStore = options.statusStore
  const statusStore = (): Pick<RemoteStatusStore, 'getSnapshot' | 'subscribe'> =>
    (injectedStatusStore ??= getRemoteStatusStore())

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    let disposed = false
    let role: 'host' | 'client' | 'peer' | undefined
    let active = false
    let observer: MutationObserver | undefined
    let discoveryObserver: MutationObserver | undefined
    let discoveryMount: Element | undefined
    let discoveryAncestors: Element[] = []
    let observedMode: 'mount' | 'tree' | undefined
    let observedTree: Element | undefined
    let observedAncestors: Element[] = []
    let observedMount: Element | undefined
    let treeEl: Element | undefined
    let styleTag: HTMLStyleElement | undefined
    const headerMotion = createHeaderMotion()
    const localHeaderMotion = createHeaderMotion()
    let remoteCollapsed = readRemoteSectionCollapsed(resolveStorage())
    let statusUnsub: (() => void) | undefined
    let offViewport: (() => void) | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    let syncing = false
    let scheduledSync = false
    let pendingForceScan = false
    let hasRemoteRows = false
    let hasDecorations = false
    const titleRestores = new Map<Text, TitleRestore>()
    const markedTitleHosts = new Set<Element>()
    const markedTitleSlots = new Set<Element>()

    const isSelfHeader = (el: Element): boolean =>
      el === headerMotion.el || el === localHeaderMotion.el

    const isInsideSelfHeader = (el: Element): boolean =>
      (headerMotion.el !== undefined && headerMotion.el.contains(el)) ||
      (localHeaderMotion.el !== undefined && localHeaderMotion.el.contains(el))

    const reportSync = (stats: RemoteWorkspaceSidebarSyncStats): void => {
      options.onSync?.(stats)
    }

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
            if (!disposed) scheduleSync(false)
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
            if (!disposed) scheduleSync(false)
          }, intervalMs)
        }
      } else if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    }

    const restoreTitleRecord = (node: Text, record: TitleRestore, requireConnected: boolean): void => {
      if (requireConnected && !node.isConnected) return
      const current = (node.nodeValue ?? '').trim()
      if (current !== record.clean) return
      const row = owningRow(node)
      if (row !== null) {
        if (row.getAttribute('data-row-key') === record.rowKey) node.nodeValue = record.raw
        return
      }
      if (!requireConnected) node.nodeValue = record.raw
    }

    const restoreTitles = (allowedRows?: ReadonlySet<Element>): void => {
      for (const [node, record] of Array.from(titleRestores)) {
        if (node.isConnected) {
          const row = owningRow(node)
          if (row !== null && (allowedRows === undefined || allowedRows.has(row))) {
            restoreTitleRecord(node, record, true)
          }
        }
        titleRestores.delete(node)
      }
    }

    const cancelHeaderMotion = (state: HeaderMotionState): void => {
      state.syncedSourceCleanup?.()
      state.syncedSourceCleanup = undefined
      state.syncedSourceAnim = undefined
      if (state.anim === undefined) return
      const animation = state.anim
      state.anim = undefined
      animation.onfinish = null
      try {
        animation.cancel()
      } catch {
        // Detached host animations may reject cancellation.
      }
    }

    const resetHeaderMotion = (state: HeaderMotionState, removeEl: boolean): void => {
      state.ignoredSourceAnim = undefined
      cancelHeaderMotion(state)
      state.anchorRow = undefined
      if (removeEl) state.el?.remove()
      state.el = undefined
    }

    const syncHeaderMotion = (state: HeaderMotionState, anchorRow: Element): void => {
      const el = state.el
      if (el === undefined || !el.isConnected || typeof el.animate !== 'function') {
        cancelHeaderMotion(state)
        return
      }
      const glide = findRowGlideAnimation(anchorRow)
      if (glide === undefined) {
        state.ignoredSourceAnim = undefined
        cancelHeaderMotion(state)
        return
      }
      if (glide.source === state.ignoredSourceAnim) {
        cancelHeaderMotion(state)
        return
      }
      state.ignoredSourceAnim = undefined
      if (glide.source === state.syncedSourceAnim) return
      cancelHeaderMotion(state)
      let animation: Animation
      try {
        animation = el.animate(glide.keyframes, glide.options)
      } catch {
        return
      }
      if (animation === null || animation === undefined) return
      const sourceAnim = glide.source
      state.anim = animation
      state.syncedSourceAnim = sourceAnim
      if (sourceAnim.startTime !== null && sourceAnim.startTime !== undefined) {
        try {
          animation.startTime = sourceAnim.startTime
        } catch {
          // Matching the source timeline is best-effort.
        }
      } else if (typeof sourceAnim.currentTime === 'number' && sourceAnim.currentTime > 0) {
        try {
          animation.currentTime = sourceAnim.currentTime
        } catch {
          // Matching the source timeline is best-effort.
        }
      }
      animation.onfinish = () => {
        if (state.anim === animation) cancelHeaderMotion(state)
      }
      if (typeof sourceAnim.addEventListener === 'function') {
        const onSourceDone = (): void => {
          if (state.syncedSourceAnim === sourceAnim) cancelHeaderMotion(state)
        }
        sourceAnim.addEventListener('cancel', onSourceDone)
        sourceAnim.addEventListener('finish', onSourceDone)
        state.syncedSourceCleanup = () => {
          if (typeof sourceAnim.removeEventListener === 'function') {
            sourceAnim.removeEventListener('cancel', onSourceDone)
            sourceAnim.removeEventListener('finish', onSourceDone)
          }
        }
      }
    }

    const stripMarkerAttrs = (el: Element): void => {
      for (const attr of RESIDUE_ATTRS) el.removeAttribute(attr)
    }

    const clearTitleHostMarker = (host: Element): void => {
      if (host.getAttribute(WS_TITLE_ATTR) !== null) host.removeAttribute(WS_TITLE_ATTR)
      markedTitleHosts.delete(host)
    }

    const pruneTitleHosts = (activeHosts?: ReadonlySet<Element>, root?: Element): void => {
      for (const host of Array.from(markedTitleHosts)) {
        if (root !== undefined && host !== root && !root.contains(host)) continue
        if (activeHosts !== undefined && activeHosts.has(host) && host.isConnected) continue
        clearTitleHostMarker(host)
      }
    }

    const clearTitleSlotMarker = (slot: Element): void => {
      if (slot.getAttribute(WS_TITLE_SLOT_ATTR) !== null) slot.removeAttribute(WS_TITLE_SLOT_ATTR)
      markedTitleSlots.delete(slot)
    }

    const pruneTitleSlots = (activeSlots?: ReadonlySet<Element>, root?: Element): void => {
      for (const slot of Array.from(markedTitleSlots)) {
        if (root !== undefined && slot !== root && !root.contains(slot)) continue
        if (activeSlots !== undefined && activeSlots.has(slot) && slot.isConnected) continue
        clearTitleSlotMarker(slot)
      }
    }

    const cleanRemovedSubtree = (root: Element): void => {
      for (const [node, record] of Array.from(titleRestores)) {
        if (root.contains(node)) {
          restoreTitleRecord(node, record, false)
          titleRestores.delete(node)
        }
      }
      pruneTitleHosts(undefined, root)
      pruneTitleSlots(undefined, root)
      for (const el of Array.from(root.querySelectorAll(`[${WS_DECOR_ATTR}]`))) el.remove()
      for (const el of Array.from(root.querySelectorAll(`[${SESS_DECOR_ATTR}]`))) el.remove()
      for (const el of Array.from(root.querySelectorAll(`[${HEADER_ATTR}]`))) el.remove()
      for (const el of Array.from(root.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`))) el.remove()
      for (const el of Array.from(root.querySelectorAll(`[${HEADER_TOGGLE_ATTR}]`))) el.remove()
      for (const attr of [WS_META_ATTR, SESS_TIME_ATTR, WS_HOST_ATTR, WS_STATUS_ATTR, HEADER_TITLE_ATTR, HEADER_META_ATTR, HEADER_COUNT_ATTR]) {
        for (const el of Array.from(root.querySelectorAll(`[${attr}]`))) el.remove()
      }
      stripMarkerAttrs(root)
      for (const attr of RESIDUE_ATTRS) {
        for (const el of Array.from(root.querySelectorAll(`[${attr}]`))) stripMarkerAttrs(el)
      }
    }

    const sweepStale = (tree: Element, activeRows: ActiveDecorRows): void => {
      const removeInactive = (selector: string, isActive: (el: Element) => boolean): void => {
        for (const el of Array.from(tree.querySelectorAll(selector))) {
          if (!isActive(el)) el.remove()
        }
      }
      const inActiveWorkspace = (el: Element): boolean => {
        const row = owningRow(el)
        return row !== null && activeRows.workspace.has(row)
      }
      const inActiveSession = (el: Element): boolean => {
        const row = owningRow(el)
        return row !== null && activeRows.session.has(row)
      }
      removeInactive(`[${WS_DECOR_ATTR}]`, inActiveWorkspace)
      removeInactive(`[${SESS_DECOR_ATTR}]`, inActiveSession)
      removeInactive(`[${WS_META_ATTR}]`, inActiveWorkspace)
      removeInactive(`[${SESS_TIME_ATTR}]`, inActiveSession)
      removeInactive(`[${WS_HOST_ATTR}]`, inActiveWorkspace)
      removeInactive(`[${WS_STATUS_ATTR}]`, inActiveWorkspace)
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_ATTR}]`))) {
        if (el !== headerMotion.el) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${LOCAL_HEADER_ATTR}]`))) {
        if (el !== localHeaderMotion.el) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_TOGGLE_ATTR}]`))) {
        if (headerMotion.el === undefined || !headerMotion.el.contains(el)) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_META_ATTR}]`))) {
        if (headerMotion.el === undefined || !headerMotion.el.contains(el)) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_TITLE_ATTR}]`))) {
        const inRemote = headerMotion.el !== undefined && headerMotion.el.contains(el)
        const inLocal = localHeaderMotion.el !== undefined && localHeaderMotion.el.contains(el)
        if (!inRemote && !inLocal) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_COUNT_ATTR}]`))) {
        if (headerMotion.el === undefined || !headerMotion.el.contains(el)) el.remove()
      }
      for (const el of Array.from(tree.querySelectorAll(`[${HEADER_FIRST_ATTR}]`))) {
        if (el !== headerMotion.el && el !== localHeaderMotion.el) el.removeAttribute(HEADER_FIRST_ATTR)
      }
      for (const el of Array.from(tree.querySelectorAll(`[${WS_COLLAPSED_ATTR}]`))) {
        if (!activeRows.collapsedSections.has(el)) el.removeAttribute(WS_COLLAPSED_ATTR)
      }
      for (const el of Array.from(tree.querySelectorAll(`[${WS_ROW_ATTR}]`))) {
        if (!activeRows.workspace.has(el)) stripMarkerAttrs(el)
      }
      for (const el of Array.from(tree.querySelectorAll(`[role="treeitem"][${WS_STATE_ATTR}]`))) {
        if (!activeRows.workspace.has(el)) el.removeAttribute(WS_STATE_ATTR)
      }
      for (const el of Array.from(tree.querySelectorAll(`[${WS_TITLE_ATTR}]`))) {
        if (!activeRows.titleHosts.has(el)) clearTitleHostMarker(el)
      }
      for (const el of Array.from(tree.querySelectorAll(`[${WS_TITLE_SLOT_ATTR}]`))) {
        if (!activeRows.titleSlots.has(el)) clearTitleSlotMarker(el)
      }
      for (const el of Array.from(tree.querySelectorAll(`[${REMOTE_ROW_LEGACY_ATTR}]`))) {
        if (!activeRows.workspace.has(el)) el.removeAttribute(REMOTE_ROW_LEGACY_ATTR)
      }
    }

    const cleanupDecorations = (tree: Element | undefined, keepRows?: ActiveDecorRows): void => {
      for (const node of Array.from(titleRestores.keys())) {
        const row = owningRow(node)
        if (keepRows !== undefined && row !== null && keepRows.workspace.has(row)) continue
        if (node.isConnected && (tree === undefined || !tree.contains(node))) continue
        const root = row ?? node.parentElement
        if (root !== null) {
          cleanRemovedSubtree(root)
          continue
        }
        const record = titleRestores.get(node)
        if (record !== undefined) {
          restoreTitleRecord(node, record, false)
          titleRestores.delete(node)
        }
      }
      if (tree !== undefined && tree.isConnected) {
        sweepStale(tree, keepRows ?? {
          workspace: new Set(),
          session: new Set(),
          titleHosts: new Set(),
          titleSlots: new Set(),
          collapsedSections: new Set(),
        })
      }
      pruneTitleHosts(keepRows?.titleHosts)
      pruneTitleSlots(keepRows?.titleSlots)
      resetHeaderMotion(headerMotion, true)
      resetHeaderMotion(localHeaderMotion, true)
      restoreTitles(keepRows?.workspace)
    }

    const cleanupDetachedState = (detachedTree?: Element): void => {
      if (
        detachedTree !== undefined &&
        (hasDecorations || titleRestores.size > 0 || elementHasResidue(detachedTree))
      ) {
        cleanRemovedSubtree(detachedTree)
      }
      for (const [node, record] of Array.from(titleRestores)) {
        if (!titleRestores.has(node) || node.isConnected) continue
        const root = owningRow(node) ?? node.parentElement
        if (root !== null) {
          cleanRemovedSubtree(root)
          continue
        }
        restoreTitleRecord(node, record, false)
        titleRestores.delete(node)
      }
      pruneTitleHosts()
      pruneTitleSlots()
      ensureStatusSubscription(false)
      ensureTimer(false)
      resetHeaderMotion(headerMotion, false)
      resetHeaderMotion(localHeaderMotion, false)
      titleRestores.clear()
      removeStyle()
      hasRemoteRows = false
      hasDecorations = false
    }

    const ensureMeta = (
      row: Element,
      hostName: string,
      state: RemoteWorkspaceState,
      lang: SidebarLang,
      titleSlot: Element | null,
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
      const label = directChildWithAttr(status, WS_DECOR_ATTR, 'status-label')
      if (label !== null) label.remove()

      const anchor = titleSlot !== null && titleSlot.parentElement === row
        ? titleSlot.nextElementSibling
        : findRowActionsChild(row)
      if (anchor !== meta && (meta.parentElement !== row || meta.nextElementSibling !== anchor)) {
        row.insertBefore(meta, anchor)
      }
    }

    const ensureHeader = (
      parent: Element,
      anchor: Element,
      copy: { readonly title: string; readonly count: string },
    ): void => {
      if (headerMotion.el === undefined) {
        const el = document.createElement('div')
        el.setAttribute(HEADER_ATTR, '1')
        el.setAttribute('role', 'presentation')

        const toggle = document.createElement('button')
        toggle.setAttribute('type', 'button')
        toggle.setAttribute(HEADER_TOGGLE_ATTR, '1')
        toggle.setAttribute('aria-expanded', remoteCollapsed ? 'false' : 'true')

        const title = document.createElement('span')
        title.setAttribute(HEADER_TITLE_ATTR, '1')

        const meta = document.createElement('span')
        meta.setAttribute(HEADER_META_ATTR, '1')

        const count = document.createElement('span')
        count.setAttribute(HEADER_COUNT_ATTR, '1')

        const chevron = createSvgElement('svg')
        chevron.setAttribute('width', '12')
        chevron.setAttribute('height', '12')
        chevron.setAttribute('viewBox', '0 0 12 12')
        chevron.setAttribute('fill', 'none')
        chevron.setAttribute('stroke', 'currentColor')
        chevron.setAttribute('stroke-width', '1.5')
        chevron.setAttribute('stroke-linecap', 'round')
        chevron.setAttribute('stroke-linejoin', 'round')
        chevron.setAttribute('aria-hidden', 'true')
        const path = createSvgElement('path')
        path.setAttribute('d', 'M3 4.5L6 7.5L9 4.5')
        chevron.appendChild(path)

        meta.appendChild(count)
        meta.appendChild(chevron)
        toggle.appendChild(title)
        toggle.appendChild(meta)
        toggle.addEventListener('click', () => {
          if (disposed || !active) return
          remoteCollapsed = !remoteCollapsed
          writeRemoteSectionCollapsed(resolveStorage(), remoteCollapsed)
          syncDom(true)
        })
        el.appendChild(toggle)
        headerMotion.el = el
      }
      const el = headerMotion.el
      const toggle = el.querySelector(`[${HEADER_TOGGLE_ATTR}="1"]`)
      const title = el.querySelector(`[${HEADER_TITLE_ATTR}="1"]`)
      const count = el.querySelector(`[${HEADER_COUNT_ATTR}="1"]`)
      if (toggle !== null) setAttributeIfChanged(toggle, 'aria-expanded', remoteCollapsed ? 'false' : 'true')
      if (title !== null && title.textContent !== copy.title) title.textContent = copy.title
      if (count !== null && count.textContent !== copy.count) count.textContent = copy.count
      if (el.parentElement !== parent || el.nextElementSibling !== anchor) {
        parent.insertBefore(el, anchor)
      }
    }

    const ensureLocalHeader = (
      parent: Element,
      anchor: Element,
      copy: { readonly title: string },
    ): void => {
      if (localHeaderMotion.el === undefined) {
        const el = document.createElement('div')
        el.setAttribute(LOCAL_HEADER_ATTR, '1')
        el.setAttribute('role', 'presentation')
        const title = document.createElement('span')
        title.setAttribute(HEADER_TITLE_ATTR, '1')
        el.appendChild(title)
        localHeaderMotion.el = el
      }
      const el = localHeaderMotion.el
      const title = el.querySelector(`[${HEADER_TITLE_ATTR}="1"]`)
      if (title !== null && title.textContent !== copy.title) title.textContent = copy.title
      if (el.parentElement !== parent || el.nextElementSibling !== anchor) {
        parent.insertBefore(el, anchor)
      }
    }

    const setHeaderFirst = (el: Element | undefined, isFirst: boolean): void => {
      if (el === undefined) return
      if (isFirst) setAttributeIfChanged(el, HEADER_FIRST_ATTR, '1')
      else if (el.hasAttribute(HEADER_FIRST_ATTR)) el.removeAttribute(HEADER_FIRST_ATTR)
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

    const findMountPoint = (): Element | null => {
      if (typeof document === 'undefined') return null
      const byId = typeof document.getElementById === 'function' ? document.getElementById('root') : null
      if (byId !== null) return byId
      if (typeof document.querySelector === 'function') {
        const root = document.querySelector('#root')
        if (root !== null) return root
      }
      return document.body ?? null
    }

    const resolveTree = (): Element | null => {
      if (typeof document === 'undefined') return null
      const trees = Array.from(document.querySelectorAll(TREE_SELECTOR))
      let residueFallback: Element | null = null
      let workspaceFallback: Element | null = null
      for (const tree of trees) {
        if (treeHasRemoteWorkspaceRows(tree)) return tree
        if (residueFallback === null && treeHasResidue(tree)) residueFallback = tree
        if (workspaceFallback === null && treeHasWorkspaceRows(tree)) workspaceFallback = tree
      }
      return residueFallback ?? workspaceFallback
    }

    const treeAncestors = (tree: Element): Element[] => {
      const out: Element[] = []
      let node = tree.parentElement
      while (node !== null) {
        out.push(node)
        if (node === document.body) break
        node = node.parentElement
      }
      return out
    }

    const mountAncestors = (mount: Element): Element[] => {
      const out: Element[] = []
      let node = mount.parentElement
      while (node !== null) {
        out.push(node)
        if (node === document.body) break
        node = node.parentElement
      }
      return out
    }

    const sameElements = (a: readonly Element[], b: readonly Element[]): boolean => {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) {
        if (a[i] !== b[i]) return false
      }
      return true
    }

    const drainObserverRecords = (): void => {
      if (observer === undefined) return
      const pending = typeof observer.takeRecords === 'function' ? observer.takeRecords() : []
      for (const record of pending) {
        if (record.type !== 'childList') continue
        for (const node of Array.from(record.removedNodes)) {
          if (node.nodeType === 1) {
            const el = node as Element
            if (isSelfHeader(el)) continue
            cleanRemovedSubtree(el)
          } else if (node.nodeType === 3) {
            const text = node as Text
            const saved = titleRestores.get(text)
            if (saved !== undefined) {
              restoreTitleRecord(text, saved, false)
              titleRestores.delete(text)
            }
          }
        }
      }
    }

    const syncObserverTarget = (): void => {
      if (observer === undefined) return
      if (treeEl !== undefined && treeEl.isConnected) {
        const ancestors = treeAncestors(treeEl)
        if (observedMode === 'tree' && observedTree === treeEl && sameElements(observedAncestors, ancestors)) {
          syncDiscoveryObserver()
          return
        }
        drainObserverRecords()
        observer.disconnect()
        observedMode = 'tree'
        observedTree = treeEl
        observedMount = undefined
        observedAncestors = ancestors
        observer.observe(treeEl, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['data-row-key', HIDDEN_WORKSPACE_ATTR],
          attributeOldValue: true,
        })
        for (const ancestor of ancestors) observer.observe(ancestor, { childList: true })
        syncDiscoveryObserver()
        return
      }
      if (observedMode === 'mount' && observedMount !== undefined && observedMount.isConnected) {
        if (sameElements(observedAncestors, mountAncestors(observedMount))) {
          syncDiscoveryObserver()
          return
        }
      }
      const mount = findMountPoint()
      if (mount === null) return
      const ancestors = mountAncestors(mount)
      drainObserverRecords()
      observer.disconnect()
      observedMode = 'mount'
      observedTree = undefined
      observedMount = mount
      observedAncestors = ancestors
      observer.observe(mount, { childList: true, subtree: true })
      for (const ancestor of ancestors) observer.observe(ancestor, { childList: true })
      syncDiscoveryObserver()
    }

    const observerTargetsValid = (): boolean => {
      if (observer === undefined) return false
      if (treeEl !== undefined) {
        if (!treeEl.isConnected) return false
        if (observedMode !== 'tree' || observedTree !== treeEl) return false
        return sameElements(observedAncestors, treeAncestors(treeEl))
      }
      if (observedMode === 'mount') {
        if (observedMount === undefined || !observedMount.isConnected) return false
        return sameElements(observedAncestors, mountAncestors(observedMount))
      }
      return false
    }

    const recoverObserverTargets = (): { changed: boolean; treeAdopted: boolean } => {
      if (observer === undefined) return { changed: false, treeAdopted: false }
      if (observerTargetsValid()) return { changed: false, treeAdopted: false }
      if (treeEl !== undefined && !treeEl.isConnected) {
        const detached = treeEl
        treeEl = undefined
        drainObserverRecords()
        cleanupDetachedState(detached)
        observer.disconnect()
      }
      if (treeEl === undefined) {
        const found = resolveTree()
        if (found !== null) {
          treeEl = found
          syncObserverTarget()
          return { changed: true, treeAdopted: true }
        }
        syncObserverTarget()
        return { changed: true, treeAdopted: false }
      }
      const treeAdopted = observedMode !== 'tree' || observedTree !== treeEl
      syncObserverTarget()
      return { changed: true, treeAdopted }
    }

    const scheduleSync = (forceScan: boolean): void => {
      if (disposed) return
      if (forceScan) pendingForceScan = true
      if (scheduledSync) return
      scheduledSync = true
      const run = (): void => {
        scheduledSync = false
        if (disposed || !active) {
          pendingForceScan = false
          return
        }
        const force = pendingForceScan
        pendingForceScan = false
        syncDom(force)
      }
      if (typeof queueMicrotask === 'function') queueMicrotask(run)
      else void Promise.resolve().then(run)
    }

    const discoveryRecordsNeedSync = (records: readonly MutationRecord[]): boolean => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.target.nodeType !== 1) continue
          const target = record.target as Element
          if (record.attributeName !== 'data-row-key') continue
          const oldKey = record.oldValue ?? ''
          const newKey = target.getAttribute('data-row-key') ?? ''
          if (
            isRemoteWorkspaceKey(oldKey) ||
            isRemoteSessionKey(oldKey) ||
            isRemoteWorkspaceKey(newKey) ||
            isRemoteSessionKey(newKey)
          ) {
            return true
          }
          continue
        }
        if (record.type !== 'childList') continue
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (elementContainsRemoteRow(el) || elementHasResidue(el)) return true
        }
      }
      return false
    }

    const handleDiscoveryMutations = (records: readonly MutationRecord[]): void => {
      if (disposed || !active) return
      if (!discoveryRecordsNeedSync(records)) return
      scheduleSync(true)
    }

    const syncDiscoveryObserver = (): void => {
      if (typeof MutationObserver === 'undefined') return
      const needsDiscovery = observer !== undefined &&
        active &&
        (treeEl === undefined || !treeEl.isConnected || !treeHasRemoteWorkspaceRows(treeEl))
      if (!needsDiscovery) {
        discoveryObserver?.disconnect()
        discoveryMount = undefined
        discoveryAncestors = []
        return
      }
      const mount = findMountPoint()
      if (mount === null) {
        discoveryObserver?.disconnect()
        discoveryMount = undefined
        discoveryAncestors = []
        return
      }
      const ancestors = mountAncestors(mount)
      if (
        discoveryObserver !== undefined &&
        discoveryMount === mount &&
        sameElements(discoveryAncestors, ancestors)
      ) {
        return
      }
      if (discoveryObserver === undefined) {
        discoveryObserver = new MutationObserver((records) => {
          handleDiscoveryMutations(records)
        })
      } else {
        discoveryObserver.disconnect()
      }
      discoveryMount = mount
      discoveryAncestors = ancestors
      discoveryObserver.observe(mount, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-row-key'],
        attributeOldValue: true,
      })
      for (const ancestor of ancestors) discoveryObserver.observe(ancestor, { childList: true })
    }

    const findTreeInAddedNodes = (records: readonly MutationRecord[]): Element | null => {
      for (const record of records) {
        if (record.type !== 'childList') continue
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType !== 1) continue
          const el = node as Element
          if (isWorkspaceSidebarTree(el)) return el
          for (const tree of Array.from(el.querySelectorAll(TREE_SELECTOR))) {
            if (isWorkspaceSidebarTree(tree)) return tree
          }
        }
      }
      return null
    }

    const isSelfAddedDecor = (el: Element): boolean => {
      if (isSelfHeader(el) || isInsideSelfHeader(el)) return true
      if (!hasAnyResidueMarker(el)) return false
      const row = owningRow(el)
      if (row === null) return false
      const key = rowKeyOf(row)
      return isRemoteWorkspaceKey(key) || isRemoteSessionKey(key)
    }

    const addedNodeNeedsSync = (node: Node): boolean => {
      if (node.nodeType === 3) {
        if (isInsideDecor(node)) return false
        const row = owningRow(node)
        return row !== null && isRemoteWorkspaceKey(rowKeyOf(row))
      }
      if (node.nodeType !== 1) return false
      const el = node as Element
      if (isSelfHeader(el)) return false
      if (isSelfAddedDecor(el)) return false
      if (isRemoteRowElement(el)) return true
      if (elementContainsTree(el)) return true
      if (elementContainsRemoteRow(el)) return true
      if (hasRemoteRows && elementContainsLocalWorkspaceRow(el)) return true
      if (elementHasResidue(el)) return true
      const row = owningRow(el)
      return row !== null && isRemoteWorkspaceKey(rowKeyOf(row))
    }

    const removedNodeNeedsSync = (node: Node): boolean => {
      if (node.nodeType !== 1) return false
      const el = node as Element
      if (isSelfHeader(el)) return false
      if (elementContainsTree(el)) return true
      if (elementContainsRemoteRow(el)) return true
      if (hasRemoteRows && elementContainsLocalWorkspaceRow(el)) return true
      return false
    }

    const cleanRemovedNode = (node: Node): void => {
      if (node.nodeType === 3) {
        const text = node as Text
        const record = titleRestores.get(text)
        if (record !== undefined) {
          restoreTitleRecord(text, record, false)
          titleRestores.delete(text)
        }
        return
      }
      if (node.nodeType !== 1) return
      const el = node as Element
      if (isSelfHeader(el) && el.isConnected) return
      if (el.isConnected) {
        const row = owningRow(el)
        if (row !== null && (isRemoteWorkspaceKey(rowKeyOf(row)) || isRemoteSessionKey(rowKeyOf(row)))) {
          return
        }
        if (!elementContainsRemoteRow(el) && !elementHasResidue(el)) return
        cleanRemovedSubtree(el)
        return
      }
      if (hasDecorMarker(el) && !elementContainsRemoteRow(el)) return
      if (!elementContainsRemoteRow(el) && !elementHasResidue(el)) return
      cleanRemovedSubtree(el)
    }

    const cleanRemovedFromRecords = (records: readonly MutationRecord[]): void => {
      for (const record of records) {
        if (record.type !== 'childList') continue
        for (const node of Array.from(record.removedNodes)) cleanRemovedNode(node)
      }
    }

    const recordsHaveAddedResidue = (records: readonly MutationRecord[]): boolean => {
      for (const record of records) {
        if (record.type !== 'childList') continue
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType !== 1) continue
          if (elementHasResidue(node as Element)) return true
        }
      }
      return false
    }

    const recordsAreRelevant = (records: readonly MutationRecord[]): boolean => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.target.nodeType !== 1) continue
          const target = record.target as Element
          if (record.attributeName === 'data-row-key') {
            const oldKey = record.oldValue ?? ''
            const newKey = target.getAttribute('data-row-key') ?? ''
            if (
              isRemoteWorkspaceKey(oldKey) ||
              isRemoteSessionKey(oldKey) ||
              isRemoteWorkspaceKey(newKey) ||
              isRemoteSessionKey(newKey)
            ) {
              return true
            }
            if (
              hasRemoteRows &&
              (isLocalWorkspaceKey(oldKey) || isLocalWorkspaceKey(newKey))
            ) {
              return true
            }
            if (
              target.hasAttribute(WS_ROW_ATTR) ||
              target.hasAttribute(WS_STATE_ATTR) ||
              target.hasAttribute(WS_TITLE_ATTR)
            ) {
              return true
            }
          } else if (record.attributeName === HIDDEN_WORKSPACE_ATTR) {
            const key = target.getAttribute('data-row-key') ?? ''
            if (isRemoteWorkspaceKey(key) || target.hasAttribute(WS_ROW_ATTR)) return true
          }
          continue
        }
        if (record.type === 'characterData') {
          if (record.target.nodeType !== 3) continue
          const target = record.target as Text
          const saved = titleRestores.get(target)
          if (saved !== undefined && (target.nodeValue ?? '').trim() === saved.clean) continue
          if (isInsideDecor(target)) continue
          const row = owningRow(target)
          if (row !== null && isRemoteWorkspaceKey(rowKeyOf(row))) return true
          continue
        }
        if (record.type === 'childList') {
          if (record.target.nodeType === 1 && isInsideDecor(record.target)) continue
          let sawNonDecorNode = false
          for (const node of Array.from(record.addedNodes)) {
            if (addedNodeNeedsSync(node)) return true
            if (node.nodeType === 1) {
              const el = node as Element
              if (!isSelfHeader(el) && !isInsideDecor(el) && !hasDecorMarker(el)) sawNonDecorNode = true
            } else if (node.nodeType === 3 && !isInsideDecor(node)) {
              sawNonDecorNode = true
            }
          }
          for (const node of Array.from(record.removedNodes)) {
            if (removedNodeNeedsSync(node)) return true
            if (node.nodeType === 1) {
              const el = node as Element
              if (!isSelfHeader(el) && !isInsideDecor(el) && !hasDecorMarker(el)) sawNonDecorNode = true
            } else if (node.nodeType === 3 && !isInsideDecor(node)) {
              sawNonDecorNode = true
            }
          }
          if (sawNonDecorNode && record.target.nodeType === 1) {
            const targetRow = owningRow(record.target)
            if (targetRow !== null && isRemoteWorkspaceKey(rowKeyOf(targetRow))) return true
          }
        }
      }
      return false
    }

    const recordsHaveNonDecorChildListChange = (records: readonly MutationRecord[]): boolean => {
      for (const record of records) {
        if (record.type !== 'childList') continue
        if (record.target.nodeType === 1 && isInsideDecor(record.target)) continue
        for (const node of Array.from(record.addedNodes)) {
          if (node.nodeType === 1) {
            const el = node as Element
            if (!isSelfHeader(el) && !isInsideDecor(el) && !hasDecorMarker(el)) return true
          } else if (node.nodeType === 3 && !isInsideDecor(node)) {
            return true
          }
        }
        for (const node of Array.from(record.removedNodes)) {
          if (node.nodeType === 1) {
            const el = node as Element
            if (!isSelfHeader(el) && !isInsideDecor(el) && !hasDecorMarker(el)) return true
          } else if (node.nodeType === 3 && !isInsideDecor(node)) {
            return true
          }
        }
      }
      return false
    }

    const handleMutations = (records: readonly MutationRecord[]): void => {
      if (disposed || !active) return
      // Removed subtrees must be cleaned even when the sidebar tree itself
      // disconnected in the same batch; recovery below may bail early.
      cleanRemovedFromRecords(records)
      const recovered = recoverObserverTargets()
      if (recovered.changed) {
        scheduleSync(true)
        return
      }
      if (treeEl === undefined) {
        const found = findTreeInAddedNodes(records)
        if (found === null) {
          let hasWorkspaceRowAddition = false
          for (const record of records) {
            if (record.type !== 'childList') continue
            for (const node of Array.from(record.addedNodes)) {
              if (node.nodeType !== 1) continue
              if (elementContainsWorkspaceRow(node as Element)) {
                hasWorkspaceRowAddition = true
                break
              }
            }
            if (hasWorkspaceRowAddition) break
          }
          if (!hasWorkspaceRowAddition && !recordsHaveAddedResidue(records)) return
          const resolvedFromRow = resolveTree()
          if (resolvedFromRow === null) return
          treeEl = resolvedFromRow
          syncObserverTarget()
          scheduleSync(true)
          return
        }
        const resolved = resolveTree() ?? found
        treeEl = resolved
        syncObserverTarget()
        scheduleSync(true)
        return
      }
      if (!recordsAreRelevant(records)) {
        if (recordsHaveNonDecorChildListChange(records)) {
          for (const motion of [headerMotion, localHeaderMotion]) {
            if (
              motion.el !== undefined &&
              motion.el.isConnected &&
              motion.anchorRow !== undefined &&
              motion.anchorRow.isConnected &&
              motion.el.nextElementSibling === (groupSectionOf(motion.anchorRow) ?? motion.anchorRow)
            ) {
              syncHeaderMotion(motion, motion.anchorRow)
            }
          }
        }
        return
      }
      scheduleSync(true)
    }

    const adoptPreferredTree = (): boolean => {
      if (treeEl === undefined || !treeEl.isConnected) return false
      if (treeHasRemoteWorkspaceRows(treeEl)) return false
      const preferred = resolveTree()
      if (preferred === null || preferred === treeEl) return false
      if (!treeHasRemoteWorkspaceRows(preferred)) return false
      drainObserverRecords()
      cleanupDecorations(treeEl)
      treeEl = preferred
      syncObserverTarget()
      return true
    }

    const syncDom = (forceScan: boolean): void => {
      if (disposed || syncing || typeof document === 'undefined') return
      if (!active) return
      const recovered = recoverObserverTargets()
      if (recovered.treeAdopted) forceScan = true
      if (!forceScan && !hasRemoteRows && !hasDecorations) {
        reportSync({
          workspaceRows: 0,
          sessionRows: 0,
          titleRestores: titleRestores.size,
          shortCircuited: true,
        })
        return
      }
      if (treeEl === undefined) {
        if (!recovered.changed) {
          const found = resolveTree()
          if (found !== null) {
            treeEl = found
            syncObserverTarget()
          }
        }
      }
      if (treeEl !== undefined) adoptPreferredTree()
      if (treeEl === undefined) {
        if (hasDecorations || titleRestores.size > 0) {
          drainObserverRecords()
          cleanupDetachedState()
          observer?.disconnect()
        }
        reportSync({
          workspaceRows: 0,
          sessionRows: 0,
          titleRestores: titleRestores.size,
          shortCircuited: true,
        })
        return
      }
      syncing = true
      try {
        for (let pass = 0; pass < 2; pass += 1) {
          const tree = treeEl
          if (tree === undefined) return
          const now = readNow()
          const lang = readLang()
          const workspaceRows = Array.from(tree.querySelectorAll(WORKSPACE_ROW_SELECTOR))
          const sessionRows = Array.from(tree.querySelectorAll(SESSION_ROW_SELECTOR))
          if (workspaceRows.length === 0) {
            cleanupDecorations(tree)
            hasRemoteRows = false
            hasDecorations = false
            if (adoptPreferredTree()) continue
            ensureStatusSubscription(false)
            ensureTimer(false)
            removeStyle()
            syncDiscoveryObserver()
            reportSync({
              workspaceRows: 0,
              sessionRows: sessionRows.length,
              titleRestores: titleRestores.size,
              shortCircuited: false,
            })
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

          const activeWorkspaceRows = new Set<Element>(workspaceRows)
          for (const [node, record] of Array.from(titleRestores)) {
            if (!titleRestores.has(node)) continue
            if (!node.isConnected) {
              const root = owningRow(node) ?? node.parentElement
              if (root !== null) {
                cleanRemovedSubtree(root)
              } else {
                restoreTitleRecord(node, record, false)
                titleRestores.delete(node)
              }
              continue
            }
            const row = owningRow(node)
            const key = row?.getAttribute('data-row-key') ?? null
            const current = (node.nodeValue ?? '').trim()
            if (row === null || !activeWorkspaceRows.has(row) || key !== record.rowKey || current !== record.clean) {
              titleRestores.delete(node)
            }
          }

          const titleHosts = new Set<Element>()
          const titleSlots = new Set<Element>()
          const visibleStates: RemoteWorkspaceState[] = []
          let firstVisibleRow: Element | undefined
          for (const row of workspaceRows) {
            const key = row.getAttribute('data-row-key')
            if (key === null) continue
            const workspaceId = key.slice(ROW_KEY_PREFIX.length)
            const snapshotTitle = workspaceTitles.get(workspaceId)
            const knownServerName = resolveWorkspaceServerStatus(statusView, workspaceId).status?.serverName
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

            let titleSlot: Element | null = null
            if (textNode !== null && display.workspaceName !== '') {
              const titleHost = textNode.parentElement
              if (titleHost !== null) {
                titleHosts.add(titleHost)
                markedTitleHosts.add(titleHost)
                setAttributeIfChanged(titleHost, WS_TITLE_ATTR, '1')
                titleSlot = directChildContaining(row, titleHost)
                if (titleSlot !== null) {
                  titleSlots.add(titleSlot)
                  markedTitleSlots.add(titleSlot)
                  setAttributeIfChanged(titleSlot, WS_TITLE_SLOT_ATTR, '1')
                }
              }
              const current = (textNode.nodeValue ?? '').trim()
              if (current !== display.workspaceName) {
                titleRestores.set(textNode, {
                  rowKey: key,
                  raw: current,
                  clean: display.workspaceName,
                })
                textNode.nodeValue = replaceTrimmedText(textNode.nodeValue ?? '', display.workspaceName)
              }
            }

            setAttributeIfChanged(row, WS_ROW_ATTR, '1')
            setAttributeIfChanged(row, WS_STATE_ATTR, display.state)
            ensureMeta(row, display.hostName || display.serverId || '', display.state, lang, titleSlot)

            if (row.getAttribute(HIDDEN_WORKSPACE_ATTR) !== '1') {
              visibleStates.push(display.state)
              if (firstVisibleRow === undefined) firstVisibleRow = row
            }
          }

          const collapsedSections = new Set<Element>()
          if (firstVisibleRow !== undefined) {
            const anchor = groupSectionOf(firstVisibleRow) ?? firstVisibleRow
            const parent = anchor.parentElement
            const prevAnchorRow = headerMotion.anchorRow
            const prevHeaderNext = headerMotion.el?.nextElementSibling
            if (parent !== null) {
              const summary = summarizeRemoteWorkspaceStates(visibleStates)
              ensureHeader(parent, anchor, formatRemoteWorkspaceHeader(summary, lang))
            }
            if (parent !== null && firstVisibleRow === prevAnchorRow && prevHeaderNext === anchor) {
              syncHeaderMotion(headerMotion, firstVisibleRow)
            } else {
              headerMotion.ignoredSourceAnim = findRowGlideAnimation(firstVisibleRow)?.source
              cancelHeaderMotion(headerMotion)
            }
            headerMotion.anchorRow = firstVisibleRow

            if (remoteCollapsed) {
              for (const row of workspaceRows) {
                const section = groupSectionOf(row) ?? row
                if (sectionContainsNonRemoteWorkspaceRow(section)) continue
                collapsedSections.add(section)
                setAttributeIfChanged(section, WS_COLLAPSED_ATTR, '1')
              }
            }
          } else {
            resetHeaderMotion(headerMotion, true)
          }

          let firstLocalRow: Element | undefined
          if (firstVisibleRow !== undefined) {
            for (const row of Array.from(tree.querySelectorAll(ANY_WORKSPACE_ROW_SELECTOR))) {
              if (isLocalWorkspaceKey(rowKeyOf(row))) {
                firstLocalRow = row
                break
              }
            }
          }
          if (firstVisibleRow !== undefined && firstLocalRow !== undefined) {
            const localAnchor = groupSectionOf(firstLocalRow) ?? firstLocalRow
            const localParent = localAnchor.parentElement
            const prevLocalAnchorRow = localHeaderMotion.anchorRow
            const prevLocalHeaderNext = localHeaderMotion.el?.nextElementSibling
            if (localParent !== null) {
              ensureLocalHeader(localParent, localAnchor, formatLocalWorkspaceHeader(lang))
            }
            if (localParent !== null && firstLocalRow === prevLocalAnchorRow && prevLocalHeaderNext === localAnchor) {
              syncHeaderMotion(localHeaderMotion, firstLocalRow)
            } else {
              localHeaderMotion.ignoredSourceAnim = findRowGlideAnimation(firstLocalRow)?.source
              cancelHeaderMotion(localHeaderMotion)
            }
            localHeaderMotion.anchorRow = firstLocalRow
          } else {
            resetHeaderMotion(localHeaderMotion, true)
          }

          const selfHeaders: readonly (Element | undefined)[] = [headerMotion.el, localHeaderMotion.el]
          if (firstVisibleRow !== undefined && headerMotion.el !== undefined) {
            const anchor = groupSectionOf(firstVisibleRow) ?? firstVisibleRow
            setHeaderFirst(
              headerMotion.el,
              anchor.parentElement !== null && !hasPrecedingNonSelfSibling(anchor.parentElement, anchor, selfHeaders),
            )
          }
          if (firstLocalRow !== undefined && localHeaderMotion.el !== undefined) {
            const localAnchor = groupSectionOf(firstLocalRow) ?? firstLocalRow
            setHeaderFirst(
              localHeaderMotion.el,
              localAnchor.parentElement !== null && !hasPrecedingNonSelfSibling(localAnchor.parentElement, localAnchor, selfHeaders),
            )
          }

          const activeSessionRows = new Set<Element>(sessionRows)
          for (const row of sessionRows) {
            const key = row.getAttribute('data-row-key')
            if (key === null) continue
            const sessionId = key.slice(SESSION_ID_KEY_PREFIX.length)
            const updatedAt = sessionsSnapshot?.byId[sessionId]?.updatedAt
            ensureSessionTime(row, formatRelativeTime(updatedAt, now, lang))
          }

          sweepStale(tree, {
            workspace: activeWorkspaceRows,
            session: activeSessionRows,
            titleHosts,
            titleSlots,
            collapsedSections,
          })
          pruneTitleHosts(titleHosts)
          pruneTitleSlots(titleSlots)
          hasRemoteRows = true
          hasDecorations = true
          reportSync({
            workspaceRows: workspaceRows.length,
            sessionRows: sessionRows.length,
            titleRestores: titleRestores.size,
            shortCircuited: false,
          })
          syncDiscoveryObserver()
          return
        }
      } finally {
        syncing = false
      }
    }

    const ensureObserver = (): void => {
      if (typeof MutationObserver === 'undefined') return
      if (observer === undefined) {
        observer = new MutationObserver((records) => {
          handleMutations(records)
        })
      }
      syncObserverTarget()
    }

    const applyState = (): void => {
      if (disposed) return
      const nextActive = (role === 'client' || role === 'peer') && (readDesktopShell() || readDesktopViewport())
      if (nextActive) {
        if (!active) {
          active = true
          ensureObserver()
          syncDom(true)
        }
        return
      }
      if (active) {
        active = false
        pendingForceScan = false
        ensureStatusSubscription(false)
        ensureTimer(false)
        drainObserverRecords()
        observer?.disconnect()
        observer = undefined
        discoveryObserver?.disconnect()
        discoveryObserver = undefined
        discoveryMount = undefined
        discoveryAncestors = []
        observedMode = undefined
        observedTree = undefined
        observedAncestors = []
        observedMount = undefined
        const tree = treeEl
        treeEl = undefined
        resetHeaderMotion(headerMotion, false)
        resetHeaderMotion(localHeaderMotion, false)
        cleanupDecorations(tree)
        removeStyle()
        hasRemoteRows = false
        hasDecorations = false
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
      offs.push(workspacesService.list.subscribe(() => { scheduleSync(false) }))
    }
    const sessionsService = ctx.get('sessions') as SessionsServiceLike | undefined
    if (sessionsService?.list !== undefined) {
      offs.push(sessionsService.list.subscribe(() => { scheduleSync(false) }))
    }

    loadRole()

    return () => {
      disposed = true
      active = false
      pendingForceScan = false
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener(CLIENT_CONFIG_CHANGED_EVENT, onConfigChanged)
      }
      offViewport?.()
      offViewport = undefined
      for (const off of offs) off()
      ensureStatusSubscription(false)
      ensureTimer(false)
      drainObserverRecords()
      observer?.disconnect()
      observer = undefined
      discoveryObserver?.disconnect()
      discoveryObserver = undefined
      discoveryMount = undefined
      discoveryAncestors = []
      observedMode = undefined
      observedTree = undefined
      observedAncestors = []
      observedMount = undefined
      const tree = treeEl
      treeEl = undefined
      resetHeaderMotion(headerMotion, false)
      resetHeaderMotion(localHeaderMotion, false)
      cleanupDecorations(tree)
      removeStyle()
      hasRemoteRows = false
      hasDecorations = false
    }
  }, 'dsh-zen-remote: remote workspace sidebar')
}
