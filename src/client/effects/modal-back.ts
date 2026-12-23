/**
 * Give Android's back gesture something to close for modals this plugin does
 * NOT own — the official settings/export dialogs, the composer's permission
 * and model sheets, third-party panels like dsh-better-sidebar's workbench.
 *
 * Those all keep their open state in their own React components with no
 * public setter, so there is nothing to call. What they do share is a
 * contract the DOM exposes: while open they are `[aria-modal="true"]`, and
 * they close on Escape (the standard dismissal every one of these primitives
 * implements). So: watch for one appearing, stack a history layer, and close
 * it by sending Escape.
 *
 * Anchored on the ARIA contract rather than on any hashed class or plugin
 * name, so a modal from a plugin nobody has written compat for still gets a
 * working back gesture.
 *
 * Phone only. On desktop the back gesture is not a thing and the official
 * dialogs keep their own behaviour untouched (the repo's desktop no-op rule).
 */

import type { ClientContext } from '../compat/types.ts'
import { hasLayer, popLayer, pushLayer } from '../history-nav.ts'
import { mutationTouchesSelector, subscribeBodyMutations } from './dom-observer-bus.ts'

const PHONE = '(max-width: 767px)'
const MODAL = '[aria-modal="true"]:not([data-mobile-nav])'
let seq = 0

function escapeTo(el: Element): void {
  const init = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }
  el.dispatchEvent(new KeyboardEvent('keydown', init))
  el.dispatchEvent(new KeyboardEvent('keyup', init))
}

export function installModalBack(ctx: ClientContext): void {
  ctx.effect(() => {
    const phone = window.matchMedia(PHONE)
    const tracked = new Map<Element, string>()
    let unsubscribe: (() => void) | null = null

    const clearTracked = (): void => {
      for (const id of tracked.values()) if (hasLayer(id)) popLayer(id)
      tracked.clear()
    }

    const sync = (): void => {
      if (!phone.matches) {
        clearTracked()
        return
      }
      const open = new Set(document.querySelectorAll(MODAL))

      for (const el of open) {
        if (tracked.has(el)) continue
        seq += 1
        const id = `modal-${seq}`
        tracked.set(el, id)
        pushLayer({
          id,
          close: () => {
            tracked.delete(el)
            if (el.isConnected) escapeTo(el)
          },
        })
      }

      for (const [el, id] of [...tracked]) {
        if (open.has(el)) continue
        tracked.delete(el)
        if (hasLayer(id)) popLayer(id)
      }
    }

    const apply = (): void => {
      unsubscribe?.()
      unsubscribe = null
      if (!phone.matches) {
        clearTracked()
        return
      }
      sync()
      unsubscribe = subscribeBodyMutations({
        childList: true,
        attributes: ['aria-modal'],
        filter: (records) =>
          records.some((record) =>
            record.type === 'attributes'
            || mutationTouchesSelector([record], '[aria-modal="true"]', { checkAncestors: true }),
          )
          || [...tracked.keys()].some((el) => el.isConnected === false),
        onMutation: sync,
      })
    }

    phone.addEventListener('change', apply)
    apply()

    return () => {
      unsubscribe?.()
      unsubscribe = null
      phone.removeEventListener('change', apply)
      clearTracked()
    }
  }, 'dsh-zen-remote: modal back gesture')
}
