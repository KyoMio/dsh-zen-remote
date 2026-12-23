import type { ClientContext } from '../compat/types.ts'

const AIONUI_PREVIEW_SELECTOR = '[data-aionui-preview-col]'
const AIONUI_TARGET_SELECTOR = '[data-aionui-preview-col], [data-aionui-explorer-col], [data-mobile-nav="frame"]'

function isPreviewColTarget(target: Node | null | undefined): boolean {
  if (target === null || target === undefined) return false
  const el = target as Element
  if (typeof el.matches === 'function') {
    try {
      return el.matches(AIONUI_PREVIEW_SELECTOR)
    } catch {
      return false
    }
  }
  if (typeof el.hasAttribute === 'function') {
    return el.hasAttribute('data-aionui-preview-col')
  }
  return false
}

function isAionuiTarget(target: Node | null | undefined): boolean {
  if (target === null || target === undefined) return false
  const el = target as Element
  if (typeof el.matches === 'function') {
    try {
      return el.matches(AIONUI_TARGET_SELECTOR)
    } catch {
      return false
    }
  }
  if (typeof el.hasAttribute === 'function') {
    return (
      el.hasAttribute('data-aionui-preview-col')
      || el.hasAttribute('data-aionui-explorer-col')
      || (typeof el.getAttribute === 'function' && el.getAttribute('data-mobile-nav') === 'frame')
    )
  }
  return false
}

/** dsh-web-ui 兼容：explorer / preview 列的显隐标记与升起动画（同域同机制，合并一处）。 */
export function installAionuiCompat(ctx: ClientContext): void {
  // dsh-web-ui compatibility: the aionui explorer column would render as a
  // sheet over the whole mobile UI whenever its (persisted) expanded state
  // is active — including right after a reload, with no way out (the
  // suite's floating expand button only exists while collapsed). Instead
  // of fighting the suite's store timing, the mobile stylesheet keeps the
  // explorer column hidden by default and the header's Files action (plus
  // the drawer footer entry) opens it via the `data-aionui-explorer-open`
  // marker on the frame. This effect just clears that marker when the
  // sheet's own collapse chevron is tapped, so closing is symmetric with
  // opening.
  ctx.effect(() => {
    // Arm on the CURRENT width and re-arm on every width change: the guard
    // used to run once at apply time, so a wide→narrow transition (desktop
    // resize, tablet split view) left the markers dead and the explorer /
    // preview sheets could neither open nor close properly.
    const narrow = window.matchMedia('(max-width: 1023px)')
    let cleanup: (() => void) | undefined
    const install = (): void => {
      cleanup?.()
      if (!narrow.matches) {
        cleanup = undefined
        return
      }
      const onChevronClick = (event: MouseEvent) => {
        const target = event.target as HTMLElement | null
        if (target === null || !target.closest('.aionui-collapse-chevron')) return
        document.querySelector('[data-mobile-nav="frame"]')?.removeAttribute('data-aionui-explorer-open')
      }
      document.addEventListener('click', onChevronClick, true)
      cleanup = () => document.removeEventListener('click', onChevronClick, true)
    }
    install()
    narrow.addEventListener('change', install)
    return () => {
      narrow.removeEventListener('change', install)
      cleanup?.()
    }
  }, 'dsh-mobile-nav: aionui explorer close marker')

  // dsh-web-ui compatibility: the aionui preview column persists its open
  // tabs in localStorage and restores them on load, which would pop the
  // preview sheet over the fresh UI after a reload. Gate it like the
  // explorer: the stylesheet keeps the column hidden unless the frame
  // carries `data-aionui-preview-open`; this effect sets that marker when
  // the user actually taps a file row in the explorer sheet, clears it
  // whenever the suite hides the column again (collapse chevron / tab
  // close), and replays the rise animation via Web Animations API each time
  // an explorer or preview column turns visible.
  ctx.effect(() => {
    const narrow = window.matchMedia('(max-width: 1023px)')
    let cleanup: (() => void) | undefined
    const install = (): void => {
      cleanup?.()
      if (!narrow.matches) {
        cleanup = undefined
        return
      }
      const frame = (): HTMLElement | null => document.querySelector('[data-mobile-nav="frame"]')
      // Closing the preview sheet also drops the fullscreen marker, so the
      // next preview starts in the sheet layout again.
      const closePreview = (): void => {
        frame()?.removeAttribute('data-aionui-preview-open')
        frame()?.removeAttribute('data-mobile-preview-full')
      }
      const onTap = (event: MouseEvent) => {
        const target = event.target as HTMLElement | null
        if (target === null) return
        const row = target.closest('[data-aionui-explorer-col] [class*="_treeRow"]')
        if (row === null) return
        // Only FILE rows open the preview sheet. Directory rows toggle
        // expansion and must not pop the (possibly stale, restored-from-
        // localStorage) preview tab over the tree. Substring matching:
        // the suite's hashed classes carry a hash prefix, so the exact-token
        // `class~=` form never matches and the trailing `$=` form misses
        // selected rows (`_treeRowSelected`) and open arrows
        // (`_treeArrowOpen`) — regressions of issue #8. The arrow gate must
        // additionally exclude the leaf marker: FILE rows render a
        // `_treeArrowEmpty` span whose class still contains the `_treeArrow`
        // substring, so a bare substring match would treat every row as a
        // directory and no preview would ever open.
        if (row.querySelector('[class*="_treeArrow"]:not([class*="_treeArrowEmpty"])') !== null) return
        // Snapshot any already-mounted preview column before setting the open
        // marker so an existing hidden column waiting for delayed host reveal
        // is distinguished from a lazy-mounted visible column whose first
        // observed style mutation hides it.
        const currentPreview = document.querySelector<HTMLElement>(AIONUI_PREVIEW_SELECTOR)
        if (currentPreview !== null) {
          lastPreviewEl = currentPreview
          prevPreviewHidden = currentPreview.style.visibility === 'hidden'
        }
        frame()?.setAttribute('data-aionui-preview-open', '')
      }
      // The preview sheet's own collapse button (the two inward arrows in the
      // tab bar) closes the AionUI store, but on mobile the suite's layout sync
      // can be skipped while its shell-track mirror is not ready yet — in that
      // case the inline visibility never flips to hidden and the visibility
      // watcher below would never clear our marker. Clear it directly on the
      // button click so the sheet always closes regardless of the suite's sync.
      const onCollapse = (event: MouseEvent) => {
        const target = event.target as HTMLElement | null
        if (target === null) return
        if (target.closest('[data-aionui-preview-col] [class$="_panelCollapse"]') !== null) {
          closePreview()
        }
      }
      let lastPreviewEl: HTMLElement | null = null
      let prevPreviewHidden = false
      const syncPreview = (initial: boolean): void => {
        const pv = document.querySelector<HTMLElement>(AIONUI_PREVIEW_SELECTOR)
        if (pv === null) {
          lastPreviewEl = null
          prevPreviewHidden = false
          return
        }
        // Read the suite's inline visibility, not the computed value: while the
        // `data-aionui-preview-open` marker is present our stylesheet forces the
        // sheet visible with !important, so getComputedStyle() would never report
        // hidden and the marker would never be cleared. Clear the marker on
        // initial mount, on a lazy-mounted preview column whose first observed
        // style mutation hides it (`pv !== lastPreviewEl`), or when a tracked
        // preview column transitions from visible to hidden (`!prevPreviewHidden`),
        // while preserving the marker across intermediate style mutations on an
        // already-hidden column waiting for delayed host reveal.
        const hidden = pv.style.visibility === 'hidden'
        if (initial) {
          if (hidden) closePreview()
        } else if (hidden && (pv !== lastPreviewEl || !prevPreviewHidden)) {
          closePreview()
        }
        lastPreviewEl = pv
        prevPreviewHidden = hidden
      }
      const cols = ['[data-aionui-explorer-col]', AIONUI_PREVIEW_SELECTOR]
      const seen = new Map<string, boolean>()
      const play = (el: Element): void => {
        el.animate(
          [
            { opacity: 0, transform: 'translateY(28px)' },
            { opacity: 1, transform: 'none' },
          ],
          { duration: 280, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'backwards' },
        )
      }
      const checkRise = (): void => {
        for (const sel of cols) {
          const el = document.querySelector(sel)
          if (el === null) continue
          const visible = getComputedStyle(el).visibility === 'visible'
          const prev = seen.get(sel) ?? false
          if (visible && !prev) play(el)
          seen.set(sel, visible)
        }
      }
      document.addEventListener('click', onTap, true)
      document.addEventListener('click', onCollapse, true)
      // Keep this observer synchronous (outside rAF batching) so hiding the
      // preview sheet and starting the rise animation happen before first paint,
      // while filtering by target so unrelated style/class mutations skip work.
      const observer = new MutationObserver((records) => {
        const isUnfiltered = !Array.isArray(records) || records.length === 0
        if (!isUnfiltered && !records.some((record) => isAionuiTarget(record.target))) {
          return
        }
        if (
          isUnfiltered
          || records.some((record) => record.attributeName === 'style' && isPreviewColTarget(record.target))
        ) {
          syncPreview(false)
        }
        checkRise()
      })
      observer.observe(document.body, {
        attributes: true,
        subtree: true,
        attributeFilter: ['style', 'class', 'data-aionui-explorer-open', 'data-aionui-preview-open'],
      })
      syncPreview(true)
      checkRise()
      cleanup = () => {
        document.removeEventListener('click', onTap, true)
        document.removeEventListener('click', onCollapse, true)
        observer.disconnect()
      }
    }
    install()
    narrow.addEventListener('change', install)
    return () => {
      narrow.removeEventListener('change', install)
      cleanup?.()
    }
  }, 'dsh-mobile-nav: preview sheet open marker and rise animation')
}
