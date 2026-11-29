/**
 * Lay each official header trigger transparently over the activity pill that
 * stands in for it, so a real finger tap lands on the official element.
 *
 * Why not just forward the tap (what this replaced): DSH 0.1.1's subagent
 * trigger only reacts to TRUSTED input. Measured on device 2026-08-21 —
 * `.click()`, and synthetic `pointerdown`/`mousedown`/`pointerup`, all leave
 * `aria-expanded` at "false"; a CDP-dispatched real touch at the same point
 * opens it. That was verified with every plugin style override stripped off
 * the trigger, so it is the event path, not our CSS. Any design that scripts
 * the click is therefore dead, and this one moves the real control instead.
 *
 * Why this is now cheap: in 0.1.1 the popover portals to <body> as a
 * `position: fixed` layer (`ZKlsPq_menu`, z-index 100) and positions itself
 * from the trigger's viewport rect — measured 336px wide, fully on screen.
 * So placing the trigger over the pill also lands the popover at the pill,
 * and none of the old "park an anchor, re-anchor the menu" CSS is needed.
 *
 * The pill keeps the visuals (icon, count, state dot); the invisible official
 * trigger on top keeps the behaviour. Pills are `pointer-events: none` so a
 * tap can only ever reach the real thing — no double handling.
 */

import type { ClientContext } from '../compat/types.ts'

const PHONE = '(max-width: 767px)'
const HEADER = '[data-phase] header'

const PAIRS: ReadonlyArray<{ pill: string, trigger: string }> = [
  {
    pill: '[data-activity-kind="subagent"]',
    trigger: `${HEADER} button[class$="_trigger"][aria-haspopup="tree"], ${HEADER} button[class$="_trigger"][aria-haspopup="dialog"]`,
  },
  {
    pill: '[data-activity-kind="job"]',
    trigger: `${HEADER} button[class$="_trigger"]:not([aria-haspopup]):not([data-session-panel-toggle])`,
  },
]

const TAKEN = 'data-zen-overlay'
const OVERLAID = 'data-zen-overlaid'

const PINNED_PROPS = [
  'position', 'left', 'top', 'width', 'height', 'margin', 'padding', 'border',
  'display', 'opacity', 'overflow', 'pointer-events', 'z-index',
] as const

function unpin(el: HTMLElement): void {
  for (const prop of PINNED_PROPS) el.style.removeProperty(prop)
}

function pin(el: HTMLElement, r: { left: number, top: number, width: number, height: number }, display?: string): void {
  el.style.setProperty('position', 'fixed', 'important')
  el.style.setProperty('left', `${r.left}px`, 'important')
  el.style.setProperty('top', `${r.top}px`, 'important')
  el.style.setProperty('width', `${r.width}px`, 'important')
  el.style.setProperty('height', `${r.height}px`, 'important')
  el.style.setProperty('margin', '0', 'important')
  el.style.setProperty('padding', '0', 'important')
  el.style.setProperty('border', '0', 'important')
  if (display !== undefined) el.style.setProperty('display', display, 'important')
}

function place(trigger: HTMLElement, pill: Element): void {
  const r = pill.getBoundingClientRect()
  if (r.width === 0 || r.height === 0) return
  pill.setAttribute(OVERLAID, '')
  trigger.setAttribute(TAKEN, '')
  pin(trigger, r)
  trigger.style.setProperty('opacity', '0', 'important')
  trigger.style.setProperty('overflow', 'hidden', 'important')
  trigger.style.setProperty('pointer-events', 'auto', 'important')
  trigger.style.setProperty('z-index', '3', 'important')
  const anchor = trigger.parentElement
  if (anchor !== null && anchor.closest(HEADER) !== null) {
    anchor.setAttribute(TAKEN, '')
    pin(anchor, r, 'block')
    anchor.style.setProperty('pointer-events', 'none', 'important')
    anchor.style.setProperty('z-index', '3', 'important')
  }
}

function release(trigger: HTMLElement): void {
  trigger.removeAttribute(TAKEN)
  unpin(trigger)
  const anchor = trigger.parentElement
  if (anchor !== null && anchor.hasAttribute(TAKEN)) {
    anchor.removeAttribute(TAKEN)
    unpin(anchor)
  }
}

export function installNativeTriggerOverlay(ctx: ClientContext): void {
  ctx.effect(() => {
    const phone = window.matchMedia(PHONE)
    let frame = 0

    const sync = (): void => {
      for (const { pill, trigger } of PAIRS) {
        const p = document.querySelector<HTMLElement>(pill)
        const t = document.querySelector<HTMLElement>(trigger)
        if (t === null) {
          if (p !== null && p.hasAttribute(OVERLAID)) p.removeAttribute(OVERLAID)
          continue
        }
        if (!phone.matches || p === null) {
          if (t.hasAttribute(TAKEN)) release(t)
          if (p !== null && p.hasAttribute(OVERLAID)) p.removeAttribute(OVERLAID)
          continue
        }
        place(t, p)
      }
    }
    const schedule = (): void => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => { frame = 0; sync() })
    }

    const observer = new MutationObserver(schedule)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'data-activity-state', 'data-phase'] })
    window.addEventListener('resize', schedule)
    phone.addEventListener('change', schedule)
    schedule()

    return () => {
      if (frame !== 0) cancelAnimationFrame(frame)
      observer.disconnect()
      window.removeEventListener('resize', schedule)
      phone.removeEventListener('change', schedule)
      for (const t of document.querySelectorAll<HTMLElement>(`[${TAKEN}]`)) release(t)
      for (const p of document.querySelectorAll<HTMLElement>(`[${OVERLAID}]`)) p.removeAttribute(OVERLAID)
    }
  }, 'dsh-zen-remote: native trigger overlay')
}
