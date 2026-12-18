import {
  SESSION_PANEL_ASIDE,
  SESSION_PANEL_SECTION_COLLAPSE,
  SESSION_PANEL_SECTION_FOCUS_ATTR,
  SESSION_PANEL_TOGGLE,
  reportContractDegraded,
  sessionPanelSectionSelector,
  type SessionPanelSectionId,
} from '../compat/host-contracts.ts'

export const SESSION_PANEL_WAIT_MS = 800
export const SESSION_PANEL_FOCUS_MS = 900
export type { SessionPanelSectionId }

type TimerHandle = ReturnType<typeof setTimeout>

/**
 * Bridges the two phone activity pills onto the host's official Session
 * Panel. The same pill toggles an already-open panel closed; another pill
 * keeps the panel open and moves focus to its own section. 0.2.x hosts have
 * no Session Panel toggle and leave the pill to the legacy trigger overlay.
 */
export class SessionPanelBridge {
  private readonly doc: Document
  private lastSection: SessionPanelSectionId | null = null
  private requestSeq = 0
  private waitObserver: MutationObserver | null = null
  private waitTimer: TimerHandle | null = null
  private focusTimer: TimerHandle | null = null
  private focusedSection: Element | null = null

  constructor(doc: Document) {
    this.doc = doc
  }

  /** The section the currently open panel was last driven to, or null when closed/untouched. */
  get lastSectionId(): SessionPanelSectionId | null {
    return this.lastSection
  }

  /**
   * Handle a pill tap. Returns false only when the host has no Session Panel
   * toggle at all (0.2.x legacy path); true means the tap was consumed by the
   * Session Panel path, including the no-op disabled state.
   */
  openSessionPanelSection(sectionId: SessionPanelSectionId): boolean {
    const toggle = this.doc.querySelector<HTMLButtonElement>(SESSION_PANEL_TOGGLE)
    if (toggle === null) {
      this.requestSeq += 1
      this.cancelWait()
      this.lastSection = null
      return false
    }
    this.clearFocus()
    if (toggle.getAttribute('aria-disabled') === 'true' || toggle.disabled === true) {
      this.requestSeq += 1
      this.cancelWait()
      return true
    }
    const req = ++this.requestSeq
    this.cancelWait()
    const panelOpen = toggle.getAttribute('aria-expanded') === 'true'
      && this.doc.querySelector(SESSION_PANEL_ASIDE) !== null
    if (panelOpen) {
      if (this.lastSection === sectionId) {
        this.lastSection = null
        toggle.click()
        return true
      }
      this.lastSection = sectionId
      this.waitForSection(sectionId, req, toggle, true)
      return true
    }
    this.lastSection = sectionId
    toggle.click()
    const sawOpen = toggle.getAttribute('aria-expanded') === 'true'
      || this.doc.querySelector(SESSION_PANEL_ASIDE) !== null
    this.waitForSection(sectionId, req, toggle, sawOpen)
    return true
  }

  dispose(): void {
    this.requestSeq += 1
    this.cancelWait()
    this.lastSection = null
    this.clearFocus()
  }

  private waitForSection(
    sectionId: SessionPanelSectionId,
    req: number,
    toggle: HTMLButtonElement,
    initiallyOpen: boolean,
  ): void {
    this.cancelWait()
    let sawExpanded = initiallyOpen

    const check = (): 'done' | 'pending' => {
      if (req !== this.requestSeq) return 'done'
      if (toggle.isConnected === false) {
        this.cancelWait()
        this.lastSection = null
        return 'done'
      }
      const expanded = toggle.getAttribute('aria-expanded') === 'true'
      const aside = this.doc.querySelector(SESSION_PANEL_ASIDE)
      if (expanded || aside !== null) sawExpanded = true
      if (sawExpanded && !expanded && aside === null) {
        this.cancelWait()
        this.lastSection = null
        return 'done'
      }
      if (aside !== null) {
        const section = this.doc.querySelector(sessionPanelSectionSelector(sectionId))
        if (section !== null) {
          this.cancelWait()
          this.focusSection(section, sectionId)
          return 'done'
        }
      }
      return 'pending'
    }

    if (check() === 'done') return

    const ObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : undefined
    if (ObserverCtor !== undefined) {
      const observer = new ObserverCtor(() => {
        check()
      })
      this.waitObserver = observer
      const target = this.doc.body ?? this.doc.documentElement
      if (target !== null && target !== undefined) {
        observer.observe(target, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-expanded'] })
      }
    }

    this.waitTimer = setTimeout(() => {
      this.waitTimer = null
      if (check() === 'done') return
      this.cancelWait()
      this.lastSection = null
      if (toggle.getAttribute('aria-disabled') === 'true' || toggle.disabled === true) return
      const aside = this.doc.querySelector(SESSION_PANEL_ASIDE)
      reportContractDegraded(
        'SP-TOGGLE',
        aside === null ? 'missing-session-panel-aside' : `missing-session-panel-section:${sectionId}`,
      )
    }, SESSION_PANEL_WAIT_MS)
  }

  private focusSection(section: Element, sectionId: SessionPanelSectionId): void {
    this.clearFocus()
    if (section.hasAttribute('data-section-collapsed')) {
      const collapseButton = section.querySelector<HTMLElement>(SESSION_PANEL_SECTION_COLLAPSE)
      if (collapseButton !== null) {
        collapseButton.click()
      } else {
        reportContractDegraded('SP-TOGGLE', `missing-session-panel-collapse:${sectionId}`)
      }
    }
    const target = section as Partial<HTMLElement>
    if (typeof target.scrollIntoView === 'function') target.scrollIntoView({ block: 'nearest' })
    section.setAttribute(SESSION_PANEL_SECTION_FOCUS_ATTR, '1')
    this.focusedSection = section
    this.focusTimer = setTimeout(() => {
      this.focusTimer = null
      if (this.focusedSection === section) this.focusedSection = null
      section.removeAttribute(SESSION_PANEL_SECTION_FOCUS_ATTR)
    }, SESSION_PANEL_FOCUS_MS)
  }

  private clearFocus(): void {
    if (this.focusTimer !== null) {
      clearTimeout(this.focusTimer)
      this.focusTimer = null
    }
    if (this.focusedSection !== null) {
      this.focusedSection.removeAttribute(SESSION_PANEL_SECTION_FOCUS_ATTR)
      this.focusedSection = null
    }
    if (typeof this.doc.querySelectorAll === 'function') {
      for (const section of this.doc.querySelectorAll(`[${SESSION_PANEL_SECTION_FOCUS_ATTR}]`)) {
        section.removeAttribute(SESSION_PANEL_SECTION_FOCUS_ATTR)
      }
    }
  }

  private cancelWait(): void {
    if (this.waitTimer !== null) {
      clearTimeout(this.waitTimer)
      this.waitTimer = null
    }
    if (this.waitObserver !== null) {
      this.waitObserver.disconnect()
      this.waitObserver = null
    }
  }
}

export function createSessionPanelBridge(doc: Document = document): SessionPanelBridge {
  return new SessionPanelBridge(doc)
}
