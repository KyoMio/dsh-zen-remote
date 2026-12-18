import {
  SESSION_PANEL_ASIDE,
  SESSION_PANEL_SECTION_COLLAPSE,
  SESSION_PANEL_SECTION_FOCUS_ATTR,
  SESSION_PANEL_TOGGLE,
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
      this.lastSection = null
      return false
    }
    this.clearFocus()
    if (toggle.getAttribute('aria-disabled') === 'true') return true
    const panelOpen = toggle.getAttribute('aria-expanded') === 'true'
      && this.doc.querySelector(SESSION_PANEL_ASIDE) !== null
    if (panelOpen) {
      if (this.lastSection === sectionId) {
        this.lastSection = null
        toggle.click()
        return true
      }
      this.lastSection = sectionId
      this.focusSection(sectionId)
      return true
    }
    this.lastSection = sectionId
    toggle.click()
    this.waitForSection(sectionId)
    return true
  }

  dispose(): void {
    this.cancelWait()
    this.lastSection = null
    this.clearFocus()
  }

  private waitForSection(sectionId: SessionPanelSectionId): void {
    this.cancelWait()
    if (this.findReadySection(sectionId) !== null) {
      this.focusSection(sectionId)
      return
    }
    const ObserverCtor = typeof MutationObserver === 'function' ? MutationObserver : undefined
    if (ObserverCtor === undefined) return
    const observer = new ObserverCtor(() => {
      if (this.findReadySection(sectionId) !== null) {
        this.cancelWait()
        this.focusSection(sectionId)
      }
    })
    this.waitObserver = observer
    const target = this.doc.body ?? this.doc.documentElement
    if (target !== null && target !== undefined) observer.observe(target, { childList: true, subtree: true })
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null
      this.cancelWait()
    }, SESSION_PANEL_WAIT_MS)
  }

  private findReadySection(sectionId: SessionPanelSectionId): Element | null {
    if (this.doc.querySelector(SESSION_PANEL_ASIDE) === null) return null
    return this.doc.querySelector(sessionPanelSectionSelector(sectionId))
  }

  private focusSection(sectionId: SessionPanelSectionId): void {
    this.clearFocus()
    const section = this.doc.querySelector(sessionPanelSectionSelector(sectionId))
    if (section === null) return
    if (section.hasAttribute('data-section-collapsed')) {
      section.querySelector<HTMLElement>(SESSION_PANEL_SECTION_COLLAPSE)?.click()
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
