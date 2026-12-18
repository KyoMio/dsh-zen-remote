import { CONVERSATION_HEADER } from './conversation-header.ts';
import { COMPOSER_INPUT_SELECTOR } from './composer-input.ts';
export { CONVERSATION_HEADER, COMPOSER_INPUT_SELECTOR };
export type SessionPanelSectionId = 'subagents' | 'background-jobs';
/**
 * Single source of truth for every host selector and DOM contract this
 * plugin's phone/PWA UI depends on. Kept free of React and stylesheet
 * imports so effects, components, stylesheets, and static checks can all
 * consume the same declarations.
 */
export declare const SESSION_PANEL_TOGGLE = "[data-slot=\"conversation.header\"] header [data-session-panel-toggle]";
export declare const SESSION_PANEL_TOGGLE_MARKER = "[data-session-panel-toggle]";
export declare const SESSION_PANEL_ASIDE = "[data-session-panel]";
export declare const SESSION_PANEL_SECTION_COLLAPSE = "button[data-section-collapse]";
export declare const SESSION_PANEL_SECTION_FOCUS_ATTR = "data-zen-section-focus";
export declare function sessionPanelSectionSelector(sectionId: SessionPanelSectionId): string;
/**
 * DSH <= 0.2.x header entries the capped phone activity pills replace.
 * [data-context-menu-trigger] and the utilities slot are excluded by the
 * helper below as well so a third-party `_trigger` (liveshare etc.) can
 * never be mistaken for the legacy subagent/job controls.
 */
export declare const LEGACY_SUBAGENT_TRIGGER: string;
export declare const LEGACY_JOBS_TRIGGER = "[data-slot=\"conversation.header\"] header button[class$=\"_trigger\"]:not([aria-haspopup]):not([data-session-panel-toggle]):not([data-schedule-reminder-entry]):not([data-context-menu-trigger])";
export declare const LEGACY_TRIGGER_EXCLUDED_ANCESTOR = "[data-slot=\"conversation.session.header.utilities\"], [data-team-action]";
export declare function isLegacyTriggerExcluded(el: Element): boolean;
export declare function findLegacyTrigger(selector: string, root?: ParentNode): HTMLButtonElement | null;
/**
 * Model menu selectors across hosts:
 * - DSH <= 0.2.x portals the menu directly under body (`body > [id$="-menu"]`).
 * - DSH 0.3.0 wraps document portals in `body > [data-document-portal]` and
 *   marks the menu `[data-model-menu]`.
 */
export declare const MODEL_MENU_SELECTORS: readonly ["body > [id$=\"-menu\"]", "body > [data-document-portal] > [id$=\"-menu\"]", "body > [data-document-portal] > [data-model-menu]", "body > [data-document-portal] [data-model-menu]", "[data-model-menu]"];
/** CSS-safe (single child combinator) portal form of the model menu selector. */
export declare const MODEL_MENU_PORTAL_SELECTOR = "body > [data-document-portal] [data-model-menu][id$=\"-menu\"]";
export declare const MODEL_MENU_BODY_SELECTOR = "body > [id$=\"-menu\"][class$=\"_menu\"]:is([role=\"menu\"], [role=\"group\"])";
/** Subagent tree popover selectors: direct body portal (0.2.x) and document-portal wrapped (0.3.0). */
export declare const SUBAGENT_POPOVER_SELECTORS: readonly ["body > [class$=\"_menu\"]:not([id$=\"-menu\"]):not([role=\"menu\"]):not([role=\"listbox\"])", "body > [data-document-portal] > [data-subagent-panel][class$=\"_menu\"]"];
/** CSS-safe portal floor selector that never touches model menus or generic menu roles. */
export declare const SUBAGENT_POPOVER_PORTAL_SELECTOR = "body > [data-document-portal] [data-subagent-panel][class$=\"_menu\"]:not([data-model-menu]):not([role=\"menu\"]):not([role=\"listbox\"])";
export declare const WELCOME_NOTICE_LABELS: readonly ["内测声明", "Internal Testing Notice", "预览版说明", "Preview Notice"];
export declare const CHAT_FLOW_SLOT_SELECTOR = "[data-slot=\"conversation.chat.flow\"]";
export declare const CHAT_RUNNING_SELECTOR: string;
export declare const SETTINGS_AREA_SELECTOR = "[class$=\"_settingsArea\"]";
export declare const SETTINGS_MODAL_SELECTOR = "[data-shortcut-modal=\"settings\"]";
export declare const SETTINGS_MENU_ICON_SELECTOR = "svg[data-icon^=\"dsw-icon-settings\"], use[href^=\"#dsw-icon-settings\"]";
export declare const SETTINGS_MENU_LABELS: readonly ["设置", "Settings", "設定", "Configuración", "Paramètres", "Einstellungen", "Настройки", "Configurações"];
export declare function findSettingsMenuItem(menu: ParentNode): HTMLButtonElement | null;
export declare const VIEW_TABLIST_SELECTOR = "[data-slot=\"conversation.header\"] header :is([data-conversation-tabs], [role=\"tablist\"])";
export declare const AUTO_RESUME_PLUGIN = "@deepseek-ai/dsh-session-auto-resume";
export declare const AUTO_RESUME_PLUGIN_SELECTOR = "[data-plugin=\"@deepseek-ai/dsh-session-auto-resume\"]";
export declare const AUTO_RESUME_LEGACY_SELECTOR = "[data-slot-item=\"session-auto-resume.card\"]";
export declare const AUTO_RESUME_CARD_SELECTOR = ":is([data-plugin=\"@deepseek-ai/dsh-session-auto-resume\"], [data-slot-item=\"session-auto-resume.card\"])";
export declare const CONTRACT_DEGRADED_ATTR = "data-zen-contract-degraded";
export declare const CONTRACT_DEGRADED_EVENT = "dsh-zen:contract-degraded";
export declare const CONTRACT_DEGRADED_LOG_LIMIT = 50;
export interface ContractDegradedRecord {
    seamId: string;
    detail: string;
    at: number;
}
declare global {
    interface Window {
        __DSH_ZEN_CONTRACT_DEGRADED__?: ContractDegradedRecord[];
    }
}
/**
 * Fail-fast contract degradation signal. Production never throws and never
 * changes the degraded user experience; the attribute/element log/event let
 * L2 guardrails detect missing host seams immediately.
 */
export declare function reportContractDegraded(seamId: string, detail?: string): void;
export interface HostContract {
    seamId: string;
    hostPackages: readonly string[];
    slots: readonly string[];
    dataAttrs: readonly string[];
    classSuffixes: readonly string[];
    aria: readonly string[];
    portalWrapped: boolean;
    selectors: readonly string[];
}
/**
 * Registry consumed by the L1 static host-surface checks. Every custom
 * phone/mobile seam this plugin targets is declared here with its host
 * package, slot, attribute, class suffix, ARIA, and portal metadata.
 */
export declare const HOST_CONTRACTS: readonly HostContract[];
//# sourceMappingURL=host-contracts.d.ts.map