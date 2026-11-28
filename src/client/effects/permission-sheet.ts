import type { ClientContext } from '../compat/types.ts'

const PHONE_QUERY = '(max-width: 767px)'

const PERM_TRIGGER_SELECTOR = '[data-slot="conversation.input.permission"] button[class$="_trigger"]'

const WORKSPACE_TRIGGER_SELECTOR =
  '[class$="_workspace"][aria-haspopup="menu"], [data-composer-card][class*="_cardWorkspaceTrigger"]'

/**
 * What the Menu primitive portals on 0.2.0: a `role=menu` div DIRECTLY under
 * body, carrying `data-menu-material` and a randomized `--dsh-menu-anchor`
 * (a per-instance useId) but NO id and no back-reference from the trigger —
 * there is no pure-CSS way to pick OUR menu out of the portal crowd: the
 * host has MANY `portal: true` Menus (agent-preset, chat preference rows,
 * the Enter-behavior row, the workspace sidebar's 「…」, open-in-app,
 * deliverables, the copy button's confirm, …), and none of them may become
 * a bottom sheet. That is why this effect exists: a click on a sheet trigger
 * arms a short window and the next body-level menu to land is OURS to mark —
 * while a marked menu still on the page (the close click) keeps the window
 * shut.
 */
const PORTAL_MENU_SELECTOR = 'body > div[role="menu"]'

const SHEET_MARKER = 'data-zen-sheet'
const SHEET_VALUE_PERM = 'perm'
const SHEET_VALUE_WORKSPACE = 'workspace'

const SWITCH_MARKER = 'data-zen-ws-switching'
const SWITCH_LOCK_MS = 1_500
const SESSION_ATTR = 'data-conversation-session'
const SESSION_SELECTOR = `[${SESSION_ATTR}]`
const PLACEHOLDER_CARD_SELECTOR = '[data-composer-card][class*="_cardWorkspaceTrigger"]'
const WS_MENUITEM_SELECTOR =
  'body > div[role="menu"][data-zen-sheet="workspace"] button[role="menuitem"]'

export interface PermissionSheetCandidate {
  matches(selectors: string): boolean
  getAttribute(name: string): string | null
  closest(selectors: string): unknown
}

/**
 * Whether ONE body-level node is a portal menu that does not yet carry the
 * sheet marker. Pure over the node's own methods: `matches` answers the
 * body-level role=menu shape, `getAttribute` the marker.
 */
export function isUnmarkedPortalMenu(node: PermissionSheetCandidate): boolean {
  return node.matches(PORTAL_MENU_SELECTOR) && node.getAttribute(SHEET_MARKER) === null
}

export type SheetKind = 'perm' | 'workspace'

const inSeat = (seat: unknown): boolean => seat !== undefined && seat !== null

export function sheetKindForTrigger(target: PermissionSheetCandidate | null | undefined, phoneMatches: boolean): SheetKind | null {
  if (!phoneMatches) return null
  if (inSeat(target?.closest(PERM_TRIGGER_SELECTOR))) return 'perm'
  if (inSeat(target?.closest(WORKSPACE_TRIGGER_SELECTOR))) return 'workspace'
  return null
}

export function pointerdownOnWorkspaceTrigger(target: PermissionSheetCandidate | null | undefined): boolean {
  return inSeat(target?.closest(WORKSPACE_TRIGGER_SELECTOR))
}

export function menuitemClickStartsWorkspaceSwitch(target: PermissionSheetCandidate | null | undefined): boolean {
  return inSeat(target?.closest(WS_MENUITEM_SELECTOR))
}

export interface WorkspaceSwitchProbe {
  currentSessionValue(): string | null
  placeholderOpen(): boolean
}

export function workspaceSwitchSettled(probe: WorkspaceSwitchProbe, lockedSessionValue: string | null): boolean {
  if (probe.currentSessionValue() === lockedSessionValue) return false
  return !probe.placeholderOpen()
}

const ARM_MS = 1_500

/**
 * T70: turn the portaled permission menu into the bottom sheet composer.css
 * section 4 promises, on DSH 0.2.0. Up to 0.1.7 the permission menu rendered
 * inside the permission seat and the stylesheet's descendant selectors
 * reached it; 0.2.0 portals it to body (`portal: true` on the Menu), the
 * selectors stopped matching, and the phone got a tiny floating popup. The
 * host offers no stable attribute to key the portal off — the anchor is a
 * per-instance useId, there is no id and no aria-controls — so this effect
 * marks it: the trigger's click arms a short window, the observer stamps the
 * next body-level menu with `data-zen-sheet`, and the stylesheet (which
 * only the phone shell loads) turns THAT into the sheet. The portal menu
 * unmounts on close, so the marker's lifetime is exactly the menu's; the
 * 0.1.7 inline structure keeps working through the untouched descendant
 * selectors, and the desktop shell never loads this stylesheet at all.
 *
 * UX-3 extends the same machinery to the hero page's workspace menu:
 * - the two workspace triggers arm a `data-zen-sheet="workspace"` sheet;
 * - a pointerdown on a workspace trigger while a marked sheet is up
 *   suppresses the trigger's own click, so one tap reliably CLOSES (the
 *   host's outside-pointerdown close stands instead of being undone by the
 *   toggle click);
 * - a pick inside the workspace sheet locks the composer for the length of
 *   the `selectWorkspace` remount (see SWITCH_MARKER above).
 */
export function installPermissionSheet(ctx: ClientContext): void {
  ctx.effect(() => {
    const phone = window.matchMedia(PHONE_QUERY)
    let armed = false
    let armedKind: string = SHEET_VALUE_PERM
    let armTimer: ReturnType<typeof setTimeout> | undefined
    let suppressClick = false
    // Set when a swallowed click found the marked menu STILL on the page
    // (the pointerdown close did not land): the next tap passes through to
    // the host's own toggle instead of being swallowed forever.
    let allowToggle = false

    const disarm = (): void => {
      armed = false
      if (armTimer !== undefined) {
        clearTimeout(armTimer)
        armTimer = undefined
      }
    }

    const markedSheet = (): Element | null =>
      document.querySelector(`${PORTAL_MENU_SELECTOR}[${SHEET_MARKER}]`)

    const readSessionValue = (): string | null =>
      document.querySelector(SESSION_SELECTOR)?.getAttribute(SESSION_ATTR) ?? null

    const placeholderOpen = (): boolean => document.querySelector(PLACEHOLDER_CARD_SELECTOR) !== null

    let lockedSessionValue: string | null = null
    let lockTimer: ReturnType<typeof setTimeout> | undefined
    let lockObserver: MutationObserver | undefined

    const releaseLock = (): void => {
      if (lockTimer !== undefined) {
        clearTimeout(lockTimer)
        lockTimer = undefined
      }
      lockObserver?.disconnect()
      lockObserver = undefined
      lockedSessionValue = null
      document.documentElement.removeAttribute(SWITCH_MARKER)
    }

    const checkLock = (): void => {
      if (lockedSessionValue === null) return
      if (workspaceSwitchSettled({ currentSessionValue: readSessionValue, placeholderOpen }, lockedSessionValue)) {
        releaseLock()
      }
    }

    const startSwitchLock = (): void => {
      if (lockedSessionValue === null) {
        lockedSessionValue = readSessionValue()
        document.documentElement.setAttribute(SWITCH_MARKER, '1')
        lockObserver = new MutationObserver(checkLock)
        lockObserver.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
      }
      if (lockTimer !== undefined) clearTimeout(lockTimer)
      lockTimer = setTimeout(releaseLock, SWITCH_LOCK_MS)
    }

    const onCapturePointerDown = (event: Event): void => {
      const target = event.target instanceof Element ? event.target : null
      const onTrigger = pointerdownOnWorkspaceTrigger(target)
      suppressClick = onTrigger && markedSheet() !== null && !allowToggle
      if (!suppressClick) allowToggle = false
    }

    const onCaptureClick = (event: Event): void => {
      if (suppressClick) {
        suppressClick = false
        if (markedSheet() !== null) allowToggle = true
        event.preventDefault()
        event.stopPropagation()
        return
      }
      const target = event.target instanceof Element ? event.target : null
      if (phone.matches && menuitemClickStartsWorkspaceSwitch(target)) {
        startSwitchLock()
        return
      }
      const kind = sheetKindForTrigger(target, phone.matches)
      if (kind === null) return
      if (markedSheet() !== null) return
      armed = true
      armedKind = kind === 'workspace' ? SHEET_VALUE_WORKSPACE : SHEET_VALUE_PERM
      if (armTimer !== undefined) clearTimeout(armTimer)
      armTimer = setTimeout(disarm, ARM_MS)
    }

    const markIfArmed = (root: Element): void => {
      if (!armed) return
      disarm()
      root.setAttribute(SHEET_MARKER, armedKind)
    }

    document.addEventListener('pointerdown', onCapturePointerDown, true)
    document.addEventListener('click', onCaptureClick, true)
    const observer = new MutationObserver((records) => {
      if (!armed) return
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof Element && isUnmarkedPortalMenu(node)) markIfArmed(node)
        }
      }
    })
    observer.observe(document.body, { childList: true })

    return () => {
      document.removeEventListener('pointerdown', onCapturePointerDown, true)
      document.removeEventListener('click', onCaptureClick, true)
      observer.disconnect()
      disarm()
      releaseLock()
    }
  }, 'dsh-mobile-nav: permission sheet marker')
}
