import { type SessionPanelSectionId } from '../compat/host-contracts.ts';
export declare const SESSION_PANEL_WAIT_MS = 800;
export declare const SESSION_PANEL_FOCUS_MS = 900;
export type { SessionPanelSectionId };
/**
 * Bridges the two phone activity pills onto the host's official Session
 * Panel. The same pill toggles an already-open panel closed; another pill
 * keeps the panel open and moves focus to its own section. 0.2.x hosts have
 * no Session Panel toggle and leave the pill to the legacy trigger overlay.
 */
export declare class SessionPanelBridge {
    private readonly doc;
    private lastSection;
    private waitObserver;
    private waitTimer;
    private focusTimer;
    private focusedSection;
    constructor(doc: Document);
    /** The section the currently open panel was last driven to, or null when closed/untouched. */
    get lastSectionId(): SessionPanelSectionId | null;
    /**
     * Handle a pill tap. Returns false only when the host has no Session Panel
     * toggle at all (0.2.x legacy path); true means the tap was consumed by the
     * Session Panel path, including the no-op disabled state.
     */
    openSessionPanelSection(sectionId: SessionPanelSectionId): boolean;
    dispose(): void;
    private waitForSection;
    private findReadySection;
    private focusSection;
    private clearFocus;
    private cancelWait;
}
export declare function createSessionPanelBridge(doc?: Document): SessionPanelBridge;
//# sourceMappingURL=session-panel-bridge.d.ts.map