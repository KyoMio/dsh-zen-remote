import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { getFocusableElements } from './a11y/useFocusTrap.ts'
import { NS } from './locales.ts'
import { collapseInitialLandscapePanels, LANDSCAPE_PHONE_QUERY } from './sidebar-panels.ts'
import { findComposerInput } from './compat/composer-input.ts'
import { mutationTouchesSelector, subscribeBodyMutations } from './effects/dom-observer-bus.ts'

export interface MobileNavOverlayProps extends PropsRuntime<'shell.overlay'>, PropsLocale<typeof NS> {
  toggleSidebar: () => void
}

const MOBILE_QUERY = '(max-width: 1023px)'

/**
 * The tablet range, where the sidebar is still a drawer. Below 768px the
 * phone app shell (MobileHome) replaced the drawer entirely — the sidebar is
 * display:none there, so every drawer affordance below (backdrop, floating
 * opener, Escape, close-on-navigate) would operate an invisible panel.
 */
const TABLET_QUERY = '(min-width: 768px) and (max-width: 1023px)'

function useMedia(query: string): boolean {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches)
    setMatches(list.matches)
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])
  return matches
}

function findFrame(): HTMLElement | null {
  return document.querySelector('[data-shell-overlay]')?.parentElement ?? null
}

export function MobileNavOverlay({ toggleSidebar, t }: MobileNavOverlayProps) {
  const mobile = useMedia(MOBILE_QUERY)
  const tablet = useMedia(TABLET_QUERY)
  const landscapePhone = useMedia(LANDSCAPE_PHONE_QUERY)
  const [open, setOpen] = useState(false)
  const [fabVisible, setFabVisible] = useState(false)
  const drawerPrevFocusRef = useRef<HTMLElement | null>(null)
  const drawerWasOpenRef = useRef(false)
  const drawerTabIndexRef = useRef<HTMLElement | null>(null)

  // Focus fallback: a drawer with nothing tabbable gets a tabindex="-1" so it
  // can take focus. Take that attribute back the moment the drawer closes, the
  // tablet range ends, or this component unmounts — widening past 1023px must
  // leave the host sidebar exactly as it was found.
  const releaseDrawerTabIndex = (): void => {
    const node = drawerTabIndexRef.current
    drawerTabIndexRef.current = null
    if (node !== null) node.removeAttribute('tabindex')
  }

  useLayoutEffect(() => {
    if (!mobile) {
      setOpen(false)
      return
    }
    const frame = findFrame()
    if (frame === null) return
    frame.setAttribute('data-mobile-nav', 'frame')
    const sync = () => setOpen(!frame.hasAttribute('data-sidebar-collapsed'))
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(frame, { attributes: true, attributeFilter: ['data-sidebar-collapsed'] })
    return () => {
      observer.disconnect()
      frame.removeAttribute('data-mobile-nav')
      frame.removeAttribute('data-mobile-preview-full')
    }
  }, [mobile])

  useLayoutEffect(() => {
    if (!landscapePhone || document.documentElement.dataset.lanDevice === 'desktop') return
    const rightbar = findFrame()?.querySelector<HTMLElement>('[data-rightbar-col]')
    if (rightbar) return collapseInitialLandscapePanels(rightbar)
  }, [landscapePhone])

  useEffect(() => {
    if (!tablet) {
      setFabVisible(false)
      return
    }
    const sync = () => setFabVisible(document.querySelector('[data-phase="active"]') === null)
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-phase'],
    })
    return () => observer.disconnect()
  }, [tablet])

  // Escape closes the drawer — but yields to an open modal dialog (e.g. the
  // settings panel), which owns its own Escape handling.
  useEffect(() => {
    if (!tablet || !open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && document.querySelector('[aria-modal="true"]') === null) toggleSidebar()
    }
    // Capture phase: run before the settings panel's own document-bubble Escape
    // handler, so the modal is still present when we yield to it.
    document.addEventListener('keydown', onKeyDown, true)
    return () => document.removeEventListener('keydown', onKeyDown, true)
  }, [tablet, open, toggleSidebar])

  useEffect(() => {
    if (!tablet) {
      drawerWasOpenRef.current = false
      drawerPrevFocusRef.current = null
      releaseDrawerTabIndex()
      return
    }
    if (open) {
      if (!drawerWasOpenRef.current) {
        drawerWasOpenRef.current = true
        const active = document.activeElement
        drawerPrevFocusRef.current =
          active !== null && typeof (active as HTMLElement).focus === 'function'
            ? (active as HTMLElement)
            : null
        const drawer = document.querySelector<HTMLElement>(
          '[data-mobile-nav="frame"] > [class$="_sidebarCol"], [data-mobile-nav="frame"] > :first-child:not([data-sidebar-mask])',
        )
        if (drawer !== null && (active === null || !drawer.contains(active))) {
          const first = getFocusableElements(drawer)[0]
          if (first !== undefined) {
            first.focus()
          } else {
            if (!drawer.hasAttribute('tabindex')) {
              drawer.setAttribute('tabindex', '-1')
              drawerTabIndexRef.current = drawer
            }
            drawer.focus()
          }
        }
      }
    } else if (drawerWasOpenRef.current) {
      drawerWasOpenRef.current = false
      const prev = drawerPrevFocusRef.current
      drawerPrevFocusRef.current = null
      if (prev !== null && prev.isConnected !== false && typeof prev.focus === 'function') {
        prev.focus()
      } else {
        document.querySelector<HTMLElement>('[data-mobile-nav="fab"]')?.focus()
      }
    }
    return releaseDrawerTabIndex
  }, [tablet, open])

  useEffect(() => {
    if (!tablet || !open) return
    const onDrawerClick = (event: MouseEvent) => {
      if (document.querySelector('[aria-modal="true"]') !== null) return
      const target = event.target as HTMLElement | null
      if (target === null) return
      const drawer = document.querySelector<HTMLElement>(
        '[data-mobile-nav="frame"] > [class$="_sidebarCol"], [data-mobile-nav="frame"] > :first-child:not([data-sidebar-mask])',
      )
      if (drawer === null || !drawer.contains(target)) return
      // A session row's own action buttons — the "Session actions" kebab
      // (delete / rename), revealed on hover / long-press — open an edit
      // menu. Tapping one must NOT count as tapping the row, or the drawer
      // would close and take the just-opened menu with it.
      if (target.closest('[class*="sessionRow"] button') !== null) return
      const navigates = target.closest(
        'button[data-dsh-taskboard-entry], button[data-dsh-ssh-entry], [class*="newSession"], [class*="sessionRow"], [class*="searchResultRow"], [class*="searchResultWorkspace"]',
      )
      if (navigates !== null) toggleSidebar()
    }
    document.addEventListener('click', onDrawerClick, true)
    return () => document.removeEventListener('click', onDrawerClick, true)
  }, [tablet, open, toggleSidebar])

  // Fullscreen toggle for the aionui preview sheet. The button is appended
  // INTO the preview column (position: absolute against it), so it rides
  // the sheet's own motion — open animation, geometry transition — locked
  // by construction instead of matching transition curves, and it hides
  // with the sheet automatically. The suite's React re-renders the column
  // content, so a MutationObserver re-appends the button whenever it is
  // wiped. (The sheet is z-index 56, above the overlay layer's z-20
  // stacking context, so a button inside the sheet is never covered.)
  // Clicking toggles the frame's `data-mobile-preview-full` marker; the
  // two SVG icons swap via CSS.
  useEffect(() => {
    if (!mobile) return
    let button: HTMLButtonElement | null = null
    const syncFullscreenExpanded = (): void => {
      if (button === null) return
      const full = findFrame()?.hasAttribute('data-mobile-preview-full') ?? false
      button.setAttribute('aria-expanded', String(full))
    }
    const onClick = (): void => {
      findFrame()?.toggleAttribute('data-mobile-preview-full')
      syncFullscreenExpanded()
    }
    const ensure = (): void => {
      syncFullscreenExpanded()
      const col = document.querySelector('[data-aionui-preview-col]')
      if (col === null) return
      if (button === null) {
        button = document.createElement('button')
        button.type = 'button'
        button.dataset.mobileNav = 'preview-full-toggle'
        button.setAttribute('aria-label', t('previewFullscreen'))
        button.title = t('previewFullscreen')
        button.innerHTML = [
          '<svg class="dsh-mobile-nav-full-in" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
          '<path d="M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4-4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
          '</svg>',
          '<svg class="dsh-mobile-nav-full-out" viewBox="0 0 16 16" fill="none" aria-hidden="true">',
          '<path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>',
          '</svg>',
        ].join('')
        button.addEventListener('click', onClick)
      }
      if (button.parentElement !== col) col.appendChild(button)
      syncFullscreenExpanded()
    }
    ensure()
    const unsubscribe = subscribeBodyMutations({
      childList: true,
      attributes: ['data-mobile-preview-full'],
      filter: (records) =>
        records.some((record) =>
          (record.type === 'attributes' && record.attributeName === 'data-mobile-preview-full')
          || (button !== null && button.isConnected === false)
          || mutationTouchesSelector([record], '[data-aionui-preview-col]', { checkAncestors: true }),
        ),
      onMutation: ensure,
    })
    return () => {
      unsubscribe()
      button?.remove()
    }
  }, [mobile, t])

  // Move the git branch chip (conversation.input.dock) INTO the composer
  // card on mobile: it reads as a stray capsule floating between the dock
  // rows and the input card. Reparenting into the card lets CSS pin it to
  // the card's top-left (the card is position: relative) and give the card
  // a chip row via padding-top. The dock's React re-render restores the
  // chip to the dock, so a MutationObserver re-appends idempotently (same
  // pattern as the preview fullscreen toggle above). When the viewport
  // widens, cleanup moves the chip back to the dock — the desktop layout
  // is untouched.
  useEffect(() => {
    if (!mobile) return
    const ensure = (): void => {
      const chip = document.querySelector(
        '[data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor]',
      )
      if (chip === null) return
      const card = findComposerInput()?.closest('[class$="_card"]')
      if (card == null) return
      if (chip.parentElement !== card) card.insertBefore(chip, card.firstChild)
    }
    ensure()
    const unsubscribe = subscribeBodyMutations({
      childList: true,
      filter: (records) =>
        mutationTouchesSelector(
          records,
          '[data-slot="conversation.input.dock"], [data-gitgraph-chip-anchor], [data-composer-input], [class$="_card"]',
          { checkAncestors: true },
        ),
      onMutation: ensure,
    })
    return () => {
      unsubscribe()
      const chip = document.querySelector(
        '[data-slot="conversation.input.dock"] [data-gitgraph-chip-anchor]',
      )
      const dock = document.querySelector('[data-slot="conversation.input.dock"]')
      if (chip !== null && dock !== null && chip.parentElement !== dock) dock.appendChild(chip)
    }
  }, [mobile])

  // Settings dialog: move the toolbar (Open configuration file + close)
  // INTO the nav row so it shares ONE line with the category tabs — the
  // official layout gives the toolbar its own row under the tabs, which on
  // a phone leaves a full-width dead gap and pushes the options area down
  // (user feedback 2026-08-16). The toolbar is React-owned, so a
  // MutationObserver re-appends idempotently (same pattern as the chip
  // above). Desktop untouched: this effect only runs while the frame
  // marker is active. The toolbar is anchored by its class suffix — the
  // export dialog (header + description + body) has no nav row, so
  // querying the nav first makes the move a no-op there.
  useEffect(() => {
    if (!mobile) return
    const ensure = (): void => {
      const dialog = document.querySelector('[aria-modal="true"]')
      if (dialog === null) return
      // DSH 0.2.2+ lays out SettingsPanel as a 4-child CSS Grid (`navTitle`,
      // `nav`, `header`, `options`) where `_header` already shares row 1 with
      // `_navTitle`; moving it into `_nav` breaks the grid layout. Only
      // legacy DSH <=0.2.1 (where `_navTitle` lives inside `_nav`) needs this.
      if (dialog.querySelector(':scope > [class$="_navTitle"]') !== null) return
      const nav = dialog.querySelector(':scope > [class$="_nav"]')
      const header = dialog.querySelector('[class$="_header"]')
      if (nav === null || header === null) return
      if (header.parentElement !== nav) nav.appendChild(header)
    }
    ensure()
    return subscribeBodyMutations({
      childList: true,
      filter: (records) =>
        mutationTouchesSelector(records, '[aria-modal="true"]', { checkAncestors: true }),
      onMutation: ensure,
    })
  }, [mobile])

  if (!tablet) return null
  return (
    <>
      {open && (
        <div
          data-mobile-nav="backdrop"
          aria-hidden="true"
          onClick={() => toggleSidebar()}
        />
      )}
      {fabVisible && !open && (
        <button
          type="button"
          data-mobile-nav="fab"
          aria-label={t('open')}
          aria-expanded={open}
          title={t('open')}
          onClick={() => toggleSidebar()}
        >
          <IconPanelLeftOutlineRegular size={18} />
        </button>
      )}
    </>
  )
}
