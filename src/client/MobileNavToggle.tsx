import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconFolderOpenOutlineRegular, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from './locales.ts'

export interface MobileNavToggleProps extends PropsRuntime<'conversation.session.header.actions'>, PropsLocale<typeof NS> {
  toggleSidebar: () => void
}

function readFrameState(): { drawerOpen: boolean; explorerOpen: boolean } {
  if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
    return { drawerOpen: false, explorerOpen: false }
  }
  const frame = document.querySelector('[data-mobile-nav="frame"]')
  if (frame === null) return { drawerOpen: false, explorerOpen: false }
  const explorerCol = document.querySelector('[data-aionui-explorer-col]')
  const drawerOpen = !frame.hasAttribute('data-sidebar-collapsed')
  return {
    drawerOpen,
    // Mirrors compat.css.ts: the explorer sheet is visible only when the
    // host mounted its column, the frame carries the open marker, the
    // preview sheet is not covering it, and the drawer is collapsed.
    explorerOpen: explorerCol !== null
      && frame.hasAttribute('data-aionui-explorer-open')
      && !frame.hasAttribute('data-aionui-preview-open')
      && !drawerOpen,
  }
}

/**
 * Mobile-only icon buttons next to the session title:
 * - toggle: opens the directory drawer on narrow screens.
 * - files: toggles the dsh-web-ui explorer sheet directly — one tap opens,
 *   a second tap closes it, no drawer round-trip. (The drawer footer keeps
 *   a Files entry for the hero/blank phases where this header does not
 *   exist.)
 * Hidden entirely on wide screens (CSS media query).
 */
export function MobileNavToggle({ toggleSidebar, t }: MobileNavToggleProps) {
  const [frameState, setFrameState] = useState(readFrameState)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') return
    const narrow = window.matchMedia('(max-width: 1023px)')
    let observer: MutationObserver | null = null
    let rafId: number | null = null
    const sync = (): void => {
      const next = readFrameState()
      setFrameState((prev) =>
        prev.drawerOpen === next.drawerOpen && prev.explorerOpen === next.explorerOpen ? prev : next,
      )
    }
    const cancelScheduled = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
      }
      rafId = null
    }
    const scheduleSync = (): void => {
      if (typeof requestAnimationFrame !== 'function') {
        sync()
        return
      }
      if (rafId !== null) return
      rafId = requestAnimationFrame(() => {
        rafId = null
        sync()
      })
    }
    const disconnect = (): void => {
      observer?.disconnect()
      observer = null
      cancelScheduled()
    }
    const apply = (): void => {
      disconnect()
      if (!narrow.matches) return
      sync()
      if (typeof MutationObserver !== 'function' || document.body === null || document.body === undefined) return
      observer = new MutationObserver(scheduleSync)
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-mobile-nav',
          'data-sidebar-collapsed',
          'data-aionui-explorer-open',
          'data-aionui-preview-open',
        ],
      })
    }
    apply()
    narrow.addEventListener('change', apply)
    return () => {
      narrow.removeEventListener('change', apply)
      disconnect()
    }
  }, [])

  const toggleExplorer = (): void => {
    const frame = document.querySelector('[data-mobile-nav="frame"]')
    if (frame === null) return
    if (frame.hasAttribute('data-aionui-explorer-open')) {
      frame.removeAttribute('data-aionui-explorer-open')
    } else {
      frame.setAttribute('data-aionui-explorer-open', '')
    }
    setFrameState(readFrameState())
  }
  return (
    <>
      <button
        type="button"
        data-mobile-nav="toggle"
        aria-label={t('open')}
        aria-expanded={frameState.drawerOpen}
        title={t('open')}
        onClick={() => toggleSidebar()}
      >
        <IconPanelLeftOutlineRegular size={16} />
      </button>
      <button
        type="button"
        data-mobile-nav="files"
        aria-label={t('files')}
        aria-expanded={frameState.explorerOpen}
        title={t('files')}
        onClick={toggleExplorer}
      >
        <IconFolderOpenOutlineRegular size={16} />
      </button>
    </>
  )
}
