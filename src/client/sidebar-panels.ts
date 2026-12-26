/**
 * Selectors and controls for DSH's native right sidebar panel on mobile.
 */

export const OFFICIAL_PANEL = '[data-sidebar-right-panel]'
export const OFFICIAL_PANEL_OPEN = '[data-sidebar-right-panel][data-sidebar-right-open]'
export const OFFICIAL_EXPAND = '[data-sidebar-right-expand]'
export const OFFICIAL_COLLAPSE = '[data-sidebar-right-toggle]'
export const LANDSCAPE_PHONE_QUERY = '(min-width: 768px) and (max-width: 1023px) and (max-height: 500px) and (orientation: landscape) and (pointer: coarse)'

export type SidebarTarget = 'official' | null

export function readSidebarTarget(): SidebarTarget {
  return document.querySelector(OFFICIAL_PANEL) !== null ? 'official' : null
}

export function officialSidebarOpen(): boolean {
  return document.querySelector(OFFICIAL_PANEL_OPEN) !== null
}

export function toggleSidebarTarget(target: SidebarTarget): void {
  if (target === 'official') {
    const control = officialSidebarOpen()
      ? document.querySelector<HTMLButtonElement>(OFFICIAL_COLLAPSE)
      : document.querySelector<HTMLButtonElement>(OFFICIAL_EXPAND)
    control?.click()
  }
}

export function closeOpenSidebar(): boolean {
  if (officialSidebarOpen()) {
    document.querySelector<HTMLButtonElement>(OFFICIAL_COLLAPSE)?.click()
    return true
  }
  return false
}

export function collapseInitialLandscapePanels(rightbar: HTMLElement): () => void {
  const visited = new WeakSet<HTMLElement>()
  const sync = () => {
    for (const panel of rightbar.querySelectorAll<HTMLElement>(OFFICIAL_PANEL)) {
      if (visited.has(panel) || panel.closest('[hidden]')) continue
      const open = panel.matches(OFFICIAL_PANEL_OPEN)
      const collapse = open ? panel.querySelector<HTMLButtonElement>(OFFICIAL_COLLAPSE) : null
      if (open && !collapse) continue
      visited.add(panel)
      collapse?.click()
    }
  }
  const observer = new MutationObserver(sync)
  observer.observe(rightbar, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['hidden', 'data-sidebar-right-open'],
  })
  sync()
  return () => observer.disconnect()
}
