import type { ClientContext } from '../compat/types.ts'
import { SESSION_LAYER, popTopLayer } from '../history-nav.ts'
import { GO_HOME_EVENT } from '../nav-store.ts'
import { closeOpenSidebar } from '../sidebar-panels.ts'

const PHONE_QUERY = '(max-width: 767px)'

const SHEET_SELECTORS = [
  '[data-mobile-nav="share-range-sheet"]',
  '[data-mobile-nav="info-sheet"]',
  '[data-mobile-nav="pwa-install-sheet"]',
  '[data-mobile-nav="home-sheet"]',
] as const

const SHEET_SELECTOR = SHEET_SELECTORS.join(', ')

const CLOSE_DISTANCE = 80
const CLOSE_VELOCITY = 0.5
const DRAG_COMMIT_PX = 4

function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function findTopmostSheet(): HTMLElement | null {
  for (const selector of SHEET_SELECTORS) {
    const sheet = document.querySelector<HTMLElement>(selector)
    if (sheet !== null) return sheet
  }
  return null
}

function closeSheet(sheet: HTMLElement): void {
  if (sheet.getAttribute('aria-busy') === 'true') return
  sheet.parentElement?.querySelector<HTMLElement>('[data-mobile-nav$="-mask"]')?.click()
}

function installSheetDragClose(ctx: ClientContext): void {
  ctx.effect(() => {
    const narrow = window.matchMedia(PHONE_QUERY)
    interface Drag { sheet: HTMLElement; startY: number; lastY: number; startTime: number; dragging: boolean }
    let drag: Drag | null = null

    const settle = (sheet: HTMLElement, close: boolean): void => {
      if (close) {
        sheet.style.transform = ''
        sheet.style.transition = ''
        closeSheet(sheet)
        return
      }
      if (prefersReducedMotion()) {
        sheet.style.transition = 'none'
        sheet.style.transform = ''
        return
      }
      sheet.style.transition = 'transform .22s var(--ds-ease-out, ease-in-out)'
      sheet.style.transform = ''
      const clear = (): void => {
        sheet.style.transition = ''
        sheet.removeEventListener('transitionend', clear)
      }
      sheet.addEventListener('transitionend', clear)
    }

    const onTouchStart = (event: TouchEvent): void => {
      if (event.touches.length !== 1) {
        drag = null
        return
      }
      const touch = event.touches[0]
      const target = event.target
      if (touch === undefined || !(target instanceof Element)) {
        drag = null
        return
      }
      const sheet = target.closest<HTMLElement>(SHEET_SELECTOR)
      if (sheet === null || sheet.getAttribute('aria-busy') === 'true') {
        drag = null
        return
      }
      drag = { sheet, startY: touch.clientY, lastY: touch.clientY, startTime: Date.now(), dragging: false }
    }

    const onTouchMove = (event: TouchEvent): void => {
      if (drag === null) return
      const touch = event.touches[0]
      if (touch === undefined) return
      drag.lastY = touch.clientY
      const dy = touch.clientY - drag.startY
      if (!drag.dragging) {
        if (drag.sheet.scrollTop > 0) return
        if (dy <= DRAG_COMMIT_PX) return
        drag.dragging = true
        drag.sheet.style.transition = 'none'
      }
      event.preventDefault()
      drag.sheet.style.transform = `translateY(${Math.max(0, dy)}px)`
    }

    const finish = (): void => {
      if (drag === null) return
      const { sheet, dragging, startY, lastY, startTime } = drag
      drag = null
      if (!dragging) return
      const dy = Math.max(0, lastY - startY)
      const elapsed = Math.max(1, Date.now() - startTime)
      const velocity = dy / elapsed
      settle(sheet, dy > CLOSE_DISTANCE || velocity > CLOSE_VELOCITY)
    }

    const attach = (): void => {
      document.addEventListener('touchstart', onTouchStart, { passive: true })
      document.addEventListener('touchmove', onTouchMove, { passive: false })
      document.addEventListener('touchend', finish, { passive: true })
      document.addEventListener('touchcancel', finish, { passive: true })
    }
    const detach = (): void => {
      document.removeEventListener('touchstart', onTouchStart)
      document.removeEventListener('touchmove', onTouchMove)
      document.removeEventListener('touchend', finish)
      document.removeEventListener('touchcancel', finish)
      drag = null
    }
    if (narrow.matches) attach()
    const onChange = (event: MediaQueryListEvent): void => (event.matches ? attach() : detach())
    narrow.addEventListener('change', onChange)
    return () => {
      narrow.removeEventListener('change', onChange)
      detach()
    }
  }, 'dsh-mobile-nav: sheet drag-to-close')
}

const EDGE_ZONE_PX = 24
const EDGE_SWIPE_MIN_DX = 90
const EDGE_SWIPE_RATIO = 1.6

/**
 * S6.1 — left-edge swipe-back priority chain (design doc "手势" row, fourth
 * revision): a swipe starting in the left {@link EDGE_ZONE_PX} always closes
 * the TOPMOST dismissible surface rather than always navigating, so a user
 * mid-workflow (info card open, workbench panel open) gets "close that"
 * instead of "leave the session" from the same gesture. Checked in the
 * design doc's own order:
 *   1. this plugin's share-range sheet (stacked above the info sheet), if open
 *   2. this plugin's session-info sheet, if open
 *   3. this plugin's home sheet (workspace switcher or S5 chip-customize),
 *      if open
 *   4. the right-hand panel, if open — the host's own full-screen sidebar
 *      on DSH 0.1.5+, or legacy better-sidebar's panel (代点 whichever's own
 *      close control; anchors shared with the header button, sidebar-
 *      panels.ts). The native panel is a fixed layer over the whole page,
 *      so without this step a swipe under it navigated home BEHIND the
 *      panel while the panel stayed put.
 *   5. otherwise, GO_HOME_EVENT — but only from the session view; the design
 *      doc calls out "在 home 层→无动作" explicitly, and the phone page
 *      stack's current level is read straight off MobileHome's own
 *      `data-view` attribute (no store handle needed here — effects/*.ts is
 *      already all DOM reads, matching every sibling effect in this file).
 */
function startElementOf(target: EventTarget | null): Element | null {
  if (target === null) return null
  if (target instanceof Element) return target
  const parent = (target as { parentElement?: unknown }).parentElement
  return parent instanceof Element ? parent : null
}

function isInsideHorizontallyScrolledContainer(target: EventTarget | null): boolean {
  let el = startElementOf(target)
  while (el !== null) {
    if (el.scrollWidth > el.clientWidth && el.scrollLeft > 0) return true
    el = el.parentElement
  }
  return false
}

function handleEdgeSwipeBack(): void {
  const topResult = popTopLayer({ excludeIds: [SESSION_LAYER] })
  if (topResult !== 'empty') return
  const sheet = findTopmostSheet()
  if (sheet !== null) {
    closeSheet(sheet)
    return
  }
  if (closeOpenSidebar()) return
  const home = document.querySelector('[data-mobile-nav="home"]')
  if (home !== null) {
    if (home.getAttribute('data-view') === 'session') {
      window.dispatchEvent(new CustomEvent(GO_HOME_EVENT))
    }
    return
  }
  popTopLayer()
}

function installEdgeSwipeBack(ctx: ClientContext): void {
  ctx.effect(() => {
    const narrow = window.matchMedia(PHONE_QUERY)
    let start: { x: number; y: number; eligible: boolean } | null = null

    const onTouchStart = (event: TouchEvent): void => {
      if (event.touches.length !== 1) {
        start = null
        return
      }
      const touch = event.touches[0]
      if (touch === undefined) {
        start = null
        return
      }
      const target = event.target ?? touch.target ?? null
      const eligible = touch.clientX <= EDGE_ZONE_PX && !isInsideHorizontallyScrolledContainer(target)
      start = { x: touch.clientX, y: touch.clientY, eligible }
    }

    const onTouchEnd = (event: TouchEvent): void => {
      const state = start
      start = null
      if (state === null || !state.eligible) return
      const touch = event.changedTouches[0]
      if (touch === undefined) return
      const dx = touch.clientX - state.x
      const dy = touch.clientY - state.y
      if (dx <= EDGE_SWIPE_MIN_DX || Math.abs(dx) <= EDGE_SWIPE_RATIO * Math.abs(dy)) return
      handleEdgeSwipeBack()
    }

    const onTouchCancel = (): void => {
      start = null
    }

    const attach = (): void => {
      document.addEventListener('touchstart', onTouchStart, { passive: true })
      document.addEventListener('touchend', onTouchEnd, { passive: true })
      document.addEventListener('touchcancel', onTouchCancel, { passive: true })
    }
    const detach = (): void => {
      document.removeEventListener('touchstart', onTouchStart)
      document.removeEventListener('touchend', onTouchEnd)
      document.removeEventListener('touchcancel', onTouchCancel)
      start = null
    }
    if (narrow.matches) attach()
    const onChange = (event: MediaQueryListEvent): void => (event.matches ? attach() : detach())
    narrow.addEventListener('change', onChange)
    return () => {
      narrow.removeEventListener('change', onChange)
      detach()
    }
  }, 'dsh-mobile-nav: left-edge swipe-back')
}

export function installGestures(ctx: ClientContext): void {
  installEdgeSwipeBack(ctx)
  installSheetDragClose(ctx)
}
