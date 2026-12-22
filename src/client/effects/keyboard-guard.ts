import type { ClientContext } from '../compat/types.ts'
import { findComposerField } from '../compat/composer-input.ts'
import { MODEL_MENU_SELECTORS } from '../compat/host-contracts.ts'
import { KEYBOARD_MIN_SHRINK_PX } from './keyboard-avoid.ts'
import { PHONE_OR_LANDSCAPE_QUERY } from '../sidebar-panels.ts'

const PHONE_QUERY = PHONE_OR_LANDSCAPE_QUERY

const COMPOSER = '[data-slot="conversation.composer.bar"]'

const MODEL_MENU_ROOT = `:is(${MODEL_MENU_SELECTORS.join(', ')})`
const MODEL_SEARCH = `${MODEL_MENU_ROOT} [role="searchbox"]`
const SELECTED_OPTION = '[role="menuitemradio"][aria-checked="true"]:not([disabled])'
const ANY_OPTION = '[role="menuitemradio"]:not([disabled])'

export const MODEL_SEARCH_ACTIVE_ATTR = 'data-zen-model-search'
export const MODEL_TOP_VAR = '--mnav-model-top'
export const MODEL_HEIGHT_VAR = '--mnav-model-h'

const ENTER_KEY_HINT_ATTR = 'data-zen-enterkeyhint'
const TEMP_TABINDEX_ATTR = 'data-zen-temp-tabindex'
const MIN_TOP_GAP_PX = 12
const MIN_SHEET_HEIGHT_PX = 120
const ROTATION_WIDTH_DELTA_PX = 50
const INTENT_WINDOW_MS = 1000

export function computeModelSheetGeometry(input: {
  innerHeight: number
  vvHeight: number
  vvOffsetTop: number
  safeTopPx: number
}): { topPx: number; heightPx: number } {
  const topGap = Math.max(MIN_TOP_GAP_PX, Number.isFinite(input.safeTopPx) ? input.safeTopPx : 0)
  const offsetTop = Math.max(0, Number.isFinite(input.vvOffsetTop) ? input.vvOffsetTop : 0)
  const visibleH = Number.isFinite(input.vvHeight) && input.vvHeight > 0
    ? input.vvHeight
    : (Number.isFinite(input.innerHeight) && input.innerHeight > 0 ? input.innerHeight : 0)
  return {
    topPx: Math.round(offsetTop + topGap),
    heightPx: visibleH > 0 ? Math.max(MIN_SHEET_HEIGHT_PX, Math.round(visibleH - topGap)) : 0,
  }
}

/**
 * S9 — keep the phone keyboard down until the user asks for it.
 *
 * dsh-client-ui-conversation focuses the composer's editing host on every
 * sessionId change (0.1.2: `el.focus({preventScroll:true})` on the textarea;
 * 0.1.5: the same on the Lexical contenteditable). Sensible on desktop; on a
 * phone it pops the software keyboard over half the screen every time a
 * session opens.
 *
 * Rule: focus on the composer field survives only when the user asked for
 * it — a tap on the field itself or typing on a hardware keyboard. Anything
 * else (session-open autofocus, push-deep-link opens, the refocus side
 * effects of the other composer buttons — the official attach paperclip's
 * `keepFocus` mousedown, the slash-command toggle, send) is blurred. That
 * attach case is not hypothetical: 0.1.5's official paperclip refocuses the
 * editor on MOUSEDOWN, and while this guard was blind to the contenteditable
 * (2026-09-11 report) every tap on it popped the keyboard and shoved the
 * composer up the screen.
 *
 * Two triggers, because one is not enough:
 * - focusin catches the autofocus the moment it happens;
 * - a body MutationObserver re-runs the check after transcript swaps
 *   (opening a session re-renders the flow but may reuse the same field,
 *   and a focus that landed before this plugin loaded never fired focusin
 *   for us at all).
 * Once focus is user-granted it stays granted until the field blurs, so
 * the observer never yanks a keyboard the user opened (e.g. while the agent
 * streams and the user pauses typing).
 */
export function installKeyboardGuard(ctx: ClientContext): void {
  ctx.effect(() => {
    const narrow = window.matchMedia(PHONE_QUERY)
    let lastIntent = 0
    let granted = false
    let searchGranted = false
    let observer: MutationObserver | null = null
    let frame = 0
    let activeSearchMenu: HTMLElement | null = null
    let tempTabIndexMenu: HTMLElement | null = null
    let dismissingMenu: HTMLElement | null = null
    let searchBaselineH = 0
    let searchBaselineW = 0
    let lastRestVvH = 0
    let lastRestVvW = 0
    let sawKeyboardOpen = false
    let vvTarget: VisualViewport | null = null
    let vvFrame = 0
    let vvSyncing = false
    const hintedFields = new Set<HTMLElement>()

    const composerField = (node: unknown): HTMLElement | null => findComposerField(node, COMPOSER)

    const modelSearchField = (node: unknown): HTMLElement | null => {
      if (!(node instanceof HTMLElement)) return null
      if (node.getAttribute('role') !== 'searchbox') return null
      return node.closest(MODEL_SEARCH)
    }

    const readSafeTopPx = (): number => {
      if (typeof getComputedStyle !== 'function') return 0
      const root = document.documentElement
      if (root === null || root === undefined) return 0
      return parseFloat(getComputedStyle(root).getPropertyValue('--mnav-sat')) || 0
    }

    const requestFrame = (cb: FrameRequestCallback): number | null => {
      if (typeof window.requestAnimationFrame === 'function') return window.requestAnimationFrame(cb)
      if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(cb)
      return null
    }

    const cancelFrame = (id: number): void => {
      if (typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(id)
      else if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id)
    }

    const stampEnterKeyHint = (field: HTMLElement): void => {
      if (typeof field.getAttribute !== 'function' || typeof field.setAttribute !== 'function') return
      if (field.getAttribute(ENTER_KEY_HINT_ATTR) === '1') return
      const existing = field.getAttribute('enterkeyhint')
      if (existing !== null && existing !== '') return
      field.setAttribute('enterkeyhint', 'done')
      field.setAttribute(ENTER_KEY_HINT_ATTR, '1')
      hintedFields.add(field)
    }

    const stampAllSearchFields = (): void => {
      for (const field of hintedFields) {
        if (field.isConnected === false) hintedFields.delete(field)
      }
      if (typeof document.querySelectorAll !== 'function') return
      for (const field of document.querySelectorAll<HTMLElement>(MODEL_SEARCH)) {
        stampEnterKeyHint(field)
      }
    }

    const restoreEnterKeyHints = (): void => {
      for (const field of hintedFields) {
        if (
          typeof field.getAttribute === 'function'
          && field.getAttribute(ENTER_KEY_HINT_ATTR) === '1'
          && typeof field.removeAttribute === 'function'
        ) {
          field.removeAttribute('enterkeyhint')
          field.removeAttribute(ENTER_KEY_HINT_ATTR)
        }
      }
      hintedFields.clear()
    }

    const syncModelSheetGeometry = (menu: HTMLElement): void => {
      if (menu.style === undefined || menu.style === null || typeof menu.style.setProperty !== 'function') return
      const vv = window.visualViewport
      const geo = computeModelSheetGeometry({
        innerHeight: window.innerHeight,
        vvHeight: vv?.height ?? 0,
        vvOffsetTop: vv?.offsetTop ?? 0,
        safeTopPx: readSafeTopPx(),
      })
      menu.style.setProperty(MODEL_TOP_VAR, `${geo.topPx}px`)
      if (geo.heightPx > 0) menu.style.setProperty(MODEL_HEIGHT_VAR, `${geo.heightPx}px`)
      else if (typeof menu.style.removeProperty === 'function') menu.style.removeProperty(MODEL_HEIGHT_VAR)
    }

    const isSearchMenuDead = (menu: HTMLElement): boolean => {
      if (menu.isConnected === false) return true
      if (typeof menu.querySelector === 'function' && menu.querySelector('[role="searchbox"]') === null) return true
      return false
    }

    const unsubViewport = (): void => {
      if (vvFrame !== 0) {
        cancelFrame(vvFrame)
        vvFrame = 0
      }
      if (vvTarget !== null) {
        vvTarget.removeEventListener?.('resize', onViewportChange)
        vvTarget.removeEventListener?.('scroll', onViewportChange)
        vvTarget = null
      }
    }

    const clearTempTabIndex = (menu: HTMLElement | null): void => {
      if (menu === null) return
      if (
        typeof menu.getAttribute === 'function'
        && menu.getAttribute(TEMP_TABINDEX_ATTR) === '1'
        && typeof menu.removeAttribute === 'function'
      ) {
        menu.removeAttribute('tabindex')
        menu.removeAttribute(TEMP_TABINDEX_ATTR)
      }
      if (tempTabIndexMenu === menu) tempTabIndexMenu = null
    }

    const deactivateSearchMenu = (
      forceCleanupTabIndex = false,
      preserveTabIndexFor?: EventTarget | null,
    ): void => {
      unsubViewport()
      const menu = activeSearchMenu
      activeSearchMenu = null
      searchBaselineH = 0
      searchBaselineW = 0
      sawKeyboardOpen = false
      const keepMenu = dismissingMenu ?? preserveTabIndexFor ?? document.activeElement
      if (menu !== null) {
        if (typeof menu.removeAttribute === 'function') menu.removeAttribute(MODEL_SEARCH_ACTIVE_ATTR)
        if (menu.style !== undefined && menu.style !== null && typeof menu.style.removeProperty === 'function') {
          menu.style.removeProperty(MODEL_TOP_VAR)
          menu.style.removeProperty(MODEL_HEIGHT_VAR)
        }
        if (forceCleanupTabIndex || keepMenu !== menu) {
          clearTempTabIndex(menu)
        }
      }
      if (tempTabIndexMenu !== null && (forceCleanupTabIndex || keepMenu !== tempTabIndexMenu)) {
        clearTempTabIndex(tempTabIndexMenu)
      }
    }

    const readVvDims = (): { h: number; w: number } => {
      const vv = window.visualViewport
      const rawH = vv?.height ?? 0
      const rawW = vv?.width ?? 0
      const h = Number.isFinite(rawH) && rawH > 0 ? rawH : (window.innerHeight || 0)
      const w = Number.isFinite(rawW) && rawW > 0 ? rawW : (window.innerWidth || 0)
      return { h, w }
    }

    const recordRestViewport = (): { h: number; w: number } => {
      const { h, w } = readVvDims()
      if (w > 0 && lastRestVvW > 0 && Math.abs(w - lastRestVvW) > ROTATION_WIDTH_DELTA_PX) {
        lastRestVvW = w
        lastRestVvH = h
      } else {
        if (lastRestVvW <= 0 && w > 0) lastRestVvW = w
        if (h > lastRestVvH) lastRestVvH = h
      }
      return { h, w }
    }

    const flushViewportSync = (): void => {
      if (activeSearchMenu === null || vvSyncing) return
      if (isSearchMenuDead(activeSearchMenu)) {
        deactivateSearchMenu(true)
        return
      }
      vvSyncing = true
      try {
        const vv = window.visualViewport
        if (vv !== null && vv !== undefined && Number.isFinite(vv.height) && vv.height > 0) {
          const { h, w } = readVvDims()
          if (searchBaselineW > 0 && w > 0 && Math.abs(w - searchBaselineW) > ROTATION_WIDTH_DELTA_PX) {
            searchBaselineW = w
            searchBaselineH = h
            lastRestVvW = w
            lastRestVvH = h
            sawKeyboardOpen = false
          } else {
            if (searchBaselineH <= 0) searchBaselineH = lastRestVvH > 0 ? lastRestVvH : h
            if (searchBaselineW <= 0 && w > 0) searchBaselineW = w
            const shrink = searchBaselineH - h
            if (shrink >= KEYBOARD_MIN_SHRINK_PX) {
              sawKeyboardOpen = true
            } else if (sawKeyboardOpen) {
              const activeSearch = modelSearchField(document.activeElement)
              const insideMenu = activeSearch !== null && (
                typeof activeSearchMenu.contains === 'function'
                  ? activeSearchMenu.contains(activeSearch)
                  : activeSearch.closest(MODEL_MENU_ROOT) === activeSearchMenu
              )
              if (insideMenu) {
                searchGranted = false
                dismissSearchKeyboard(activeSearch)
              }
              deactivateSearchMenu(false)
              return
            } else if (h > searchBaselineH) {
              searchBaselineH = h
              lastRestVvH = h
            }
          }
        }
        syncModelSheetGeometry(activeSearchMenu)
      } finally {
        vvSyncing = false
      }
    }

    const onViewportChange = (): void => {
      if (activeSearchMenu === null || vvSyncing || vvFrame !== 0) return
      const scheduled = requestFrame(() => {
        vvFrame = 0
        flushViewportSync()
      })
      if (scheduled !== null) {
        vvFrame = scheduled
        return
      }
      flushViewportSync()
    }

    const activateSearchMenu = (menu: HTMLElement): void => {
      if (activeSearchMenu !== null && activeSearchMenu !== menu) deactivateSearchMenu()
      const isNew = activeSearchMenu !== menu
      activeSearchMenu = menu
      const vv = window.visualViewport
      if (isNew || searchBaselineH <= 0) {
        const { h, w } = recordRestViewport()
        if (searchBaselineH <= 0) searchBaselineH = lastRestVvH > 0 ? lastRestVvH : h
        if (searchBaselineW <= 0 && w > 0) searchBaselineW = w
        if (h > 0 && searchBaselineH - h >= KEYBOARD_MIN_SHRINK_PX) sawKeyboardOpen = true
      }
      if (typeof menu.setAttribute === 'function') menu.setAttribute(MODEL_SEARCH_ACTIVE_ATTR, '1')
      syncModelSheetGeometry(menu)
      if (vv !== null && vv !== undefined && vvTarget !== vv && typeof vv.addEventListener === 'function') {
        unsubViewport()
        vvTarget = vv
        vv.addEventListener('resize', onViewportChange)
        vv.addEventListener('scroll', onViewportChange)
      }
    }

    const retractSearchFocus = (field: HTMLElement): void => {
      const menu = field.closest(MODEL_MENU_ROOT)
      const selected = menu?.querySelector<HTMLElement>(SELECTED_OPTION) ?? menu?.querySelector<HTMLElement>(ANY_OPTION)
      if (selected !== null && selected !== undefined) selected.focus()
      else field.blur()
    }

    /** Move focus onto the menu container instead of blurring out so upstream onBlur keeps the sheet open. */
    const dismissSearchKeyboard = (field: HTMLElement): void => {
      const menu = field.closest<HTMLElement>(MODEL_MENU_ROOT)
      if (menu !== null && typeof menu.focus === 'function') {
        if (
          typeof menu.hasAttribute === 'function'
          && !menu.hasAttribute('tabindex')
          && typeof menu.setAttribute === 'function'
        ) {
          if (tempTabIndexMenu !== null && tempTabIndexMenu !== menu) clearTempTabIndex(tempTabIndexMenu)
          menu.setAttribute('tabindex', '-1')
          menu.setAttribute(TEMP_TABINDEX_ATTR, '1')
          tempTabIndexMenu = menu
        }
        dismissingMenu = menu
        try {
          menu.focus({ preventScroll: true })
        } finally {
          dismissingMenu = null
        }
        return
      }
      const selected = menu?.querySelector<HTMLElement>(SELECTED_OPTION) ?? menu?.querySelector<HTMLElement>(ANY_OPTION)
      if (selected !== null && selected !== undefined) selected.focus()
      else field.blur()
    }

    const onPointerDown = (event: PointerEvent): void => {
      if (composerField(event.target) !== null) {
        lastIntent = Date.now()
        granted = true
      }
      const search = modelSearchField(event.target)
      if (search !== null) {
        stampEnterKeyHint(search)
        if (activeSearchMenu === null) {
          const { h, w } = recordRestViewport()
          searchBaselineH = lastRestVvH > 0 ? lastRestVvH : h
          searchBaselineW = w
          sawKeyboardOpen = false
        }
        searchGranted = true
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const search = modelSearchField(event?.target)
      if (search !== null) {
        if (event.key === 'Enter' && !event.isComposing && event.keyCode !== 229) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          dismissSearchKeyboard(search)
          deactivateSearchMenu(false)
        }
        return
      }
      lastIntent = Date.now()
      if (composerField(document.activeElement) !== null) granted = true
    }
    const sweep = (): void => {
      stampAllSearchFields()
      if (activeSearchMenu !== null && isSearchMenuDead(activeSearchMenu)) deactivateSearchMenu(true)
      if (tempTabIndexMenu !== null && isSearchMenuDead(tempTabIndexMenu)) clearTempTabIndex(tempTabIndexMenu)
      const search = modelSearchField(document.activeElement)
      if (search !== null) {
        stampEnterKeyHint(search)
        if (searchGranted) {
          const menu = search.closest<HTMLElement>(MODEL_MENU_ROOT)
          if (menu !== null) activateSearchMenu(menu)
          return
        }
        retractSearchFocus(search)
        return
      }
      const el = composerField(document.activeElement)
      if (el === null) return
      if (granted || Date.now() - lastIntent < INTENT_WINDOW_MS) {
        granted = true
        return
      }
      el.blur()
    }
    const onFocusIn = (event: FocusEvent): void => {
      const search = modelSearchField(event.target)
      if (search !== null) stampEnterKeyHint(search)
      else if (composerField(event.target) === null) return
      sweep()
    }
    const onFocusOut = (event: FocusEvent): void => {
      if (modelSearchField(event.target) !== null) {
        searchGranted = false
        deactivateSearchMenu(false, event.relatedTarget)
        return
      }
      if (tempTabIndexMenu !== null && event.target === tempTabIndexMenu) {
        clearTempTabIndex(tempTabIndexMenu)
        return
      }
      if (composerField(event.target) === null) return
      granted = false
    }
    const schedule = (): void => {
      if (observer === null || frame !== 0) return
      // setTimeout, not requestAnimationFrame: rAF pauses in hidden/
      // backgrounded pages, where the autofocus still happens — the sweep
      // must run there too or the keyboard pops when the page is foregrounded.
      frame = window.setTimeout(() => {
        frame = 0
        sweep()
      }, 100)
    }

    const attach = (): void => {
      if (observer !== null) return
      document.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true })
      document.addEventListener('keydown', onKeyDown, { capture: true })
      document.addEventListener('focusin', onFocusIn, true)
      document.addEventListener('focusout', onFocusOut, true)
      observer = new MutationObserver(schedule)
      observer.observe(document.body, { childList: true, subtree: true })
      recordRestViewport()
      sweep()
    }
    const detach = (): void => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
      document.removeEventListener('focusout', onFocusOut, true)
      observer?.disconnect()
      observer = null
      if (frame !== 0) window.clearTimeout(frame)
      frame = 0
      granted = false
      searchGranted = false
      deactivateSearchMenu(true)
      lastRestVvH = 0
      lastRestVvW = 0
      restoreEnterKeyHints()
    }

    if (narrow.matches) attach()
    const onChange = (event: MediaQueryListEvent): void => (event.matches ? attach() : detach())
    narrow.addEventListener('change', onChange)
    return () => {
      narrow.removeEventListener('change', onChange)
      detach()
    }
  }, 'dsh-mobile-nav: composer keyboard guard')
}
