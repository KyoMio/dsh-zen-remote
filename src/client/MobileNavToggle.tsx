import { useEffect, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconFolderOpenOutlineRegular, IconPanelLeftOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from './locales.ts'

export interface MobileNavToggleProps extends PropsRuntime<'conversation.session.header.actions'>, PropsLocale<typeof NS> {
  toggleSidebar: () => void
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
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [explorerOpen, setExplorerOpen] = useState(false)

  useEffect(() => {
    const sync = (): void => {
      const frame = document.querySelector('[data-mobile-nav="frame"]')
      if (frame === null) return
      setDrawerOpen(!frame.hasAttribute('data-sidebar-collapsed'))
      setExplorerOpen(frame.hasAttribute('data-aionui-explorer-open'))
    }
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ['data-sidebar-collapsed', 'data-aionui-explorer-open', 'data-mobile-nav'],
    })
    return () => observer.disconnect()
  }, [])

  const toggleExplorer = (): void => {
    const frame = document.querySelector('[data-mobile-nav="frame"]')
    if (frame === null) return
    if (frame.hasAttribute('data-aionui-explorer-open')) {
      frame.removeAttribute('data-aionui-explorer-open')
    } else {
      frame.setAttribute('data-aionui-explorer-open', '')
    }
  }
  return (
    <>
      <button
        type="button"
        data-mobile-nav="toggle"
        aria-label={t('open')}
        aria-expanded={drawerOpen}
        title={t('open')}
        onClick={() => toggleSidebar()}
      >
        <IconPanelLeftOutlineRegular size={16} />
      </button>
      <button
        type="button"
        data-mobile-nav="files"
        aria-label={t('files')}
        aria-expanded={explorerOpen}
        title={t('files')}
        onClick={toggleExplorer}
      >
        <IconFolderOpenOutlineRegular size={16} />
      </button>
    </>
  )
}
