import { CONVERSATION_HEADER } from './conversation-header.ts'
import { COMPOSER_INPUT_SELECTOR } from './composer-input.ts'

export { CONVERSATION_HEADER, COMPOSER_INPUT_SELECTOR }

export type SessionPanelSectionId = 'subagents' | 'background-jobs'

/**
 * Single source of truth for every host selector and DOM contract this
 * plugin's phone/PWA UI depends on. Kept free of React and stylesheet
 * imports so effects, components, stylesheets, and static checks can all
 * consume the same declarations.
 */
export const SESSION_PANEL_TOGGLE = `${CONVERSATION_HEADER} [data-session-panel-toggle]`
export const SESSION_PANEL_TOGGLE_MARKER = '[data-session-panel-toggle]'
export const SESSION_PANEL_ASIDE = '[data-session-panel]'
export const SESSION_PANEL_SECTION_COLLAPSE = 'button[data-section-collapse]'
export const SESSION_PANEL_SECTION_FOCUS_ATTR = 'data-zen-section-focus'

export function sessionPanelSectionSelector(sectionId: SessionPanelSectionId): string {
  return `${SESSION_PANEL_ASIDE} [data-session-panel-section="${sectionId}"]`
}

/**
 * DSH <= 0.2.x header entries the capped phone activity pills replace.
 * [data-context-menu-trigger] and the utilities slot are excluded by the
 * helper below as well so a third-party `_trigger` (liveshare etc.) can
 * never be mistaken for the legacy subagent/job controls.
 */
export const LEGACY_SUBAGENT_TRIGGER =
  `${CONVERSATION_HEADER} button[class$="_trigger"][aria-haspopup="tree"]:not([data-context-menu-trigger]), `
  + `${CONVERSATION_HEADER} button[class$="_trigger"][aria-haspopup="dialog"]:not([data-context-menu-trigger])`
export const LEGACY_JOBS_TRIGGER =
  `${CONVERSATION_HEADER} button[class$="_trigger"]:not([aria-haspopup]):not([data-session-panel-toggle]):not([data-schedule-reminder-entry]):not([data-context-menu-trigger])`

export const LEGACY_TRIGGER_EXCLUDED_ANCESTOR = '[data-slot="conversation.session.header.utilities"], [data-team-action]'

export function isLegacyTriggerExcluded(el: Element): boolean {
  const matches = (el as Partial<Element>).matches
  if (typeof matches === 'function' && matches.call(el, '[data-context-menu-trigger]')) return true
  const closest = (el as Partial<Element>).closest
  return typeof closest === 'function' && closest.call(el, LEGACY_TRIGGER_EXCLUDED_ANCESTOR) !== null
}

export function findLegacyTrigger(selector: string, root: ParentNode = document): HTMLButtonElement | null {
  const candidates = typeof root.querySelectorAll === 'function'
    ? root.querySelectorAll<HTMLElement>(selector)
    : (typeof root.querySelector === 'function'
      ? (() => { const one = root.querySelector<HTMLElement>(selector); return one === null ? [] : [one] })()
      : [])
  for (const candidate of candidates) {
    if (!isLegacyTriggerExcluded(candidate)) return candidate as HTMLButtonElement
  }
  return null
}

/**
 * Model menu selectors across hosts:
 * - DSH <= 0.2.x portals the menu directly under body (`body > [id$="-menu"]`).
 * - DSH 0.3.0 wraps document portals in `body > [data-document-portal]` and
 *   marks the menu `[data-model-menu]`.
 */
export const MODEL_MENU_SELECTORS = [
  'body > [id$="-menu"]',
  'body > [data-document-portal] > [id$="-menu"]',
  'body > [data-document-portal] > [data-model-menu]',
  'body > [data-document-portal] [data-model-menu]',
  '[data-model-menu]',
] as const
/** CSS-safe (single child combinator) portal form of the model menu selector. */
export const MODEL_MENU_PORTAL_SELECTOR = 'body > [data-document-portal] [data-model-menu][id$="-menu"]'
export const MODEL_MENU_BODY_SELECTOR = 'body > [id$="-menu"][class$="_menu"]:is([role="menu"], [role="group"])'

/** Subagent tree popover selectors: direct body portal (0.2.x) and document-portal wrapped (0.3.0). */
export const SUBAGENT_POPOVER_SELECTORS = [
  'body > [class$="_menu"]:not([id$="-menu"]):not([role="menu"]):not([role="listbox"])',
  'body > [data-document-portal] > [data-subagent-panel][class$="_menu"]',
] as const
/** CSS-safe portal floor selector that never touches model menus or generic menu roles. */
export const SUBAGENT_POPOVER_PORTAL_SELECTOR =
  'body > [data-document-portal] [data-subagent-panel][class$="_menu"]:not([data-model-menu]):not([role="menu"]):not([role="listbox"])'

export const WELCOME_NOTICE_LABELS = [
  '内测声明',
  'Internal Testing Notice',
  '预览版说明',
  'Preview Notice',
] as const

export const CHAT_FLOW_SLOT_SELECTOR = '[data-slot="conversation.chat.flow"]'
export const CHAT_RUNNING_SELECTOR = [
  ':scope > [role="status"]',
  ':scope > [data-chat-running]:not([data-holding])',
  `:scope > ${CHAT_FLOW_SLOT_SELECTOR} > [role="status"]`,
  `:scope > ${CHAT_FLOW_SLOT_SELECTOR} > [data-chat-running]:not([data-holding])`,
].join(', ')
export const SETTINGS_AREA_SELECTOR = '[class$="_settingsArea"]'
export const SETTINGS_MODAL_SELECTOR = '[data-shortcut-modal="settings"]'
export const SETTINGS_MENU_ICON_SELECTOR = 'svg[data-icon^="dsw-icon-settings"], use[href^="#dsw-icon-settings"]'
export const SETTINGS_MENU_LABELS = [
  '设置',
  'Settings',
  '設定',
  'Configuración',
  'Paramètres',
  'Einstellungen',
  'Настройки',
  'Configurações',
] as const

export function findSettingsMenuItem(menu: ParentNode): HTMLButtonElement | null {
  const items = [...menu.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]')]
  const byIcon = items.find(
    (el) => typeof el.querySelector === 'function' && el.querySelector(SETTINGS_MENU_ICON_SELECTOR) !== null,
  )
  if (byIcon !== undefined) return byIcon
  return items.find((el) => {
    const text = (el.textContent ?? '').trim().toLowerCase()
    return SETTINGS_MENU_LABELS.some((label) => {
      const target = label.toLowerCase()
      return text === target || text.startsWith(`${target} `) || text.startsWith(`${target}\t`) || text.startsWith(`${target}\n`)
    })
  }) ?? null
}

export const VIEW_TABLIST_SELECTOR = `${CONVERSATION_HEADER} :is([data-conversation-tabs], [role="tablist"])`
export const AUTO_RESUME_PLUGIN = '@deepseek-ai/dsh-session-auto-resume'
export const AUTO_RESUME_PLUGIN_SELECTOR = `[data-plugin="${AUTO_RESUME_PLUGIN}"]`
export const AUTO_RESUME_LEGACY_SELECTOR = '[data-slot-item="session-auto-resume.card"]'
export const AUTO_RESUME_CARD_SELECTOR =
  `:is(${AUTO_RESUME_PLUGIN_SELECTOR}, ${AUTO_RESUME_LEGACY_SELECTOR})`

export const CONTRACT_DEGRADED_ATTR = 'data-zen-contract-degraded'
export const CONTRACT_DEGRADED_EVENT = 'dsh-zen:contract-degraded'
export const CONTRACT_DEGRADED_LOG_LIMIT = 50

export interface ContractDegradedRecord {
  seamId: string
  detail: string
  at: number
}

declare global {
  interface Window {
    __DSH_ZEN_CONTRACT_DEGRADED__?: ContractDegradedRecord[]
  }
}

function mergeDegradedSeams(raw: string | null, seamId: string): string {
  const existing = raw === null
    ? []
    : raw.split(',').map((part) => part.trim()).filter((part) => part.length > 0)
  if (!existing.includes(seamId)) existing.push(seamId)
  return existing.join(',')
}

/**
 * Fail-fast contract degradation signal. Production never throws and never
 * changes the degraded user experience; the attribute/element log/event let
 * L2 guardrails detect missing host seams immediately.
 */
export function reportContractDegraded(seamId: string, detail?: string): void {
  try {
    const doc = typeof document === 'undefined' ? undefined : document
    if (doc?.documentElement !== undefined && doc.documentElement !== null) {
      const root = doc.documentElement
      const merged = mergeDegradedSeams(root.getAttribute(CONTRACT_DEGRADED_ATTR), seamId)
      root.setAttribute(CONTRACT_DEGRADED_ATTR, merged)
    }
    const win = typeof window === 'undefined' ? undefined : window
    if (win !== undefined) {
      const log = Array.isArray(win.__DSH_ZEN_CONTRACT_DEGRADED__) ? win.__DSH_ZEN_CONTRACT_DEGRADED__ : []
      log.push({ seamId, detail: detail ?? '', at: Date.now() })
      if (log.length > CONTRACT_DEGRADED_LOG_LIMIT) log.splice(0, log.length - CONTRACT_DEGRADED_LOG_LIMIT)
      win.__DSH_ZEN_CONTRACT_DEGRADED__ = log
      const EventCtor = typeof CustomEvent === 'function' ? CustomEvent : undefined
      if (EventCtor !== undefined && typeof win.dispatchEvent === 'function') {
        win.dispatchEvent(new EventCtor(CONTRACT_DEGRADED_EVENT, { detail: { seamId, detail } }))
      }
    }
  } catch {
    // Never let a diagnostic seam break the degraded UI path.
  }
}

export interface HostContract {
  seamId: string
  hostPackages: readonly string[]
  slots: readonly string[]
  dataAttrs: readonly string[]
  classSuffixes: readonly string[]
  aria: readonly string[]
  portalWrapped: boolean
  selectors: readonly string[]
}

/**
 * Registry consumed by the L1 static host-surface checks. Every custom
 * phone/mobile seam this plugin targets is declared here with its host
 * package, slot, attribute, class suffix, ARIA, and portal metadata.
 */
export const HOST_CONTRACTS: readonly HostContract[] = [
  {
    seamId: 'HDR-SESSION-HEADER',
    hostPackages: ['@deepseek-ai/dsh-client-ui-conversation'],
    slots: ['conversation.header'],
    dataAttrs: ['data-slot="conversation.header"', 'data-phase'],
    classSuffixes: ['_header', '_titleRow', '_titleCluster', '_crumbs', '_headerActions', '_headerUtilities'],
    aria: [],
    portalWrapped: false,
    selectors: [CONVERSATION_HEADER],
  },
  {
    seamId: 'HDR-SESSION-PANEL-TOGGLE',
    hostPackages: ['@deepseek-ai/dsh-client-ui-session-panel'],
    slots: ['conversation.session.header.utilities'],
    dataAttrs: ['data-session-panel-toggle', 'data-session-panel'],
    classSuffixes: ['_trigger'],
    aria: ['aria-expanded', 'aria-disabled', 'aria-controls'],
    portalWrapped: false,
    selectors: [SESSION_PANEL_TOGGLE, SESSION_PANEL_ASIDE],
  },
  {
    seamId: 'HDR-SESSION-PANEL-SECTION',
    hostPackages: [
      '@deepseek-ai/dsh-client-ui-session-panel',
      '@deepseek-ai/dsh-client-ui-subagent',
      '@deepseek-ai/dsh-client-ui-jobs',
    ],
    slots: ['conversation.chat.aside'],
    dataAttrs: [
      'data-session-panel',
      'data-session-panel-section',
      'data-section-collapsed',
      'data-section-collapse',
      SESSION_PANEL_SECTION_FOCUS_ATTR,
    ],
    classSuffixes: ['_section', '_body'],
    aria: ['aria-expanded'],
    portalWrapped: false,
    selectors: [
      sessionPanelSectionSelector('subagents'),
      sessionPanelSectionSelector('background-jobs'),
      SESSION_PANEL_SECTION_COLLAPSE,
    ],
  },
  {
    seamId: 'HDR-SUBAGENT-TRIGGER',
    hostPackages: ['@deepseek-ai/dsh-client-ui-subagent'],
    slots: ['conversation.session.header.lineage', 'conversation.session.header.actions'],
    dataAttrs: ['data-context-menu-trigger', 'data-slot-item'],
    classSuffixes: ['_trigger'],
    aria: ['aria-haspopup="tree"', 'aria-haspopup="dialog"', 'aria-expanded'],
    portalWrapped: false,
    selectors: [LEGACY_SUBAGENT_TRIGGER],
  },
  {
    seamId: 'HDR-JOBS-TRIGGER',
    hostPackages: ['@deepseek-ai/dsh-client-ui-jobs'],
    slots: ['conversation.session.header.actions'],
    dataAttrs: ['data-session-panel-toggle', 'data-schedule-reminder-entry', 'data-context-menu-trigger'],
    classSuffixes: ['_trigger'],
    aria: ['aria-haspopup'],
    portalWrapped: false,
    selectors: [LEGACY_JOBS_TRIGGER],
  },
  {
    seamId: 'MODEL-MENU',
    hostPackages: [
      '@deepseek-ai/dsh-client-ui-model-selection',
      '@deepseek-ai/dsh-client-ui-renderer',
      '@deepseek-ai/dsh-client-ui-primitives',
    ],
    slots: ['conversation.input.model'],
    dataAttrs: ['data-model-menu', 'data-document-portal', 'id$="-menu"'],
    classSuffixes: ['_menu', '_cell', '_option', '_trigger'],
    aria: ['role="menu"', 'role="group"', 'role="searchbox"', 'aria-expanded'],
    portalWrapped: true,
    selectors: [...MODEL_MENU_SELECTORS, MODEL_MENU_BODY_SELECTOR, MODEL_MENU_PORTAL_SELECTOR],
  },
  {
    seamId: 'SUBAGENT-POPOVER',
    hostPackages: [
      '@deepseek-ai/dsh-client-ui-subagent',
      '@deepseek-ai/dsh-client-ui-primitives',
      '@deepseek-ai/dsh-client-ui-renderer',
    ],
    slots: ['conversation.session.header.lineage'],
    dataAttrs: ['data-subagent-panel', 'data-document-portal'],
    classSuffixes: ['_menu', '_switcherTrigger'],
    aria: ['role="dialog"', 'aria-haspopup="dialog"'],
    portalWrapped: true,
    selectors: [...SUBAGENT_POPOVER_SELECTORS, SUBAGENT_POPOVER_PORTAL_SELECTOR],
  },
  {
    seamId: 'WELCOME-NOTICE',
    hostPackages: ['@deepseek-ai/dsh-client-ui-settings-models'],
    slots: ['shell.overlay'],
    dataAttrs: ['data-document-portal'],
    classSuffixes: ['_copy'],
    aria: ['role="dialog"', 'aria-label'],
    portalWrapped: true,
    selectors: WELCOME_NOTICE_LABELS.map((label) => `[role="dialog"][aria-label="${label}"]`),
  },
  {
    seamId: 'CHAT-RUNNING',
    hostPackages: ['@deepseek-ai/dsh-client-ui-chat'],
    slots: ['conversation.chat.flow'],
    dataAttrs: ['data-chat-flow', 'data-chat-running'],
    classSuffixes: ['_running'],
    aria: ['role="status"', 'aria-hidden'],
    portalWrapped: false,
    selectors: [CHAT_RUNNING_SELECTOR],
  },
  {
    seamId: 'HOME-SETTINGS',
    hostPackages: [
      '@deepseek-ai/dsh-client-ui-sidebar',
      '@deepseek-ai/dsh-client-ui-settings-general',
      '@deepseek-ai/dsh-client-ui-settings-account',
    ],
    slots: ['sidebar.settings', 'settings.launcher'],
    dataAttrs: ['data-signed-out'],
    classSuffixes: ['_settingsArea', '_trigger', '_settingsAreaMenu'],
    aria: ['aria-haspopup="dialog"', 'aria-haspopup="menu"', 'role="menu"', 'role="menuitem"'],
    portalWrapped: false,
    selectors: [SETTINGS_AREA_SELECTOR],
  },
  {
    seamId: 'COMPOSER-INPUT',
    hostPackages: ['@deepseek-ai/dsh-client-ui-conversation'],
    slots: ['conversation.composer.bar'],
    dataAttrs: ['data-composer-input'],
    classSuffixes: ['_card', '_row', '_composerSeat'],
    aria: [],
    portalWrapped: false,
    selectors: [COMPOSER_INPUT_SELECTOR],
  },
  {
    seamId: 'VIEW-TABLIST',
    hostPackages: ['@deepseek-ai/dsh-client-ui-conversation'],
    slots: ['conversation.session.header.actions'],
    dataAttrs: ['data-conversation-tabs'],
    classSuffixes: ['_tabs', '_viewTabs', '_tab'],
    aria: ['role="tablist"', 'role="tab"', 'aria-selected'],
    portalWrapped: false,
    selectors: [VIEW_TABLIST_SELECTOR],
  },
  {
    seamId: 'AUTO-RESUME-CARD',
    hostPackages: ['@deepseek-ai/dsh-session-auto-resume', '@deepseek-ai/dsh-client-ui-renderer'],
    slots: ['shell.overlay'],
    dataAttrs: ['data-plugin="@deepseek-ai/dsh-session-auto-resume"', 'data-slot-item="session-auto-resume.card"'],
    classSuffixes: ['_panel'],
    aria: ['role="status"'],
    portalWrapped: false,
    selectors: [AUTO_RESUME_CARD_SELECTOR],
  },
  {
    seamId: 'TURN-ACTIONS-REVEAL',
    hostPackages: ['@deepseek-ai/dsh-client-ui-chat'],
    slots: ['conversation.chat.turnTail'],
    dataAttrs: ['data-actions-reveal', 'data-time-hover-root', 'data-chat-flow-kind="turn-tail"'],
    classSuffixes: ['_actions', '_endInfo', '_timeEnd', '_timeStart'],
    aria: [],
    portalWrapped: false,
    selectors: ['[data-actions-reveal="hover"] [class$="_timeEnd"]', '[data-time-hover-root] [class$="_timeEnd"]'],
  },
  {
    seamId: 'REMOTE-EXPORT',
    hostPackages: [
      '@deepseek-ai/dsh-session-log-export',
      '@deepseek-ai/dsh-client-ui-context-menu',
      '@deepseek-ai/dsh-client-ui-primitives',
    ],
    slots: ['conversation.session.header.utilities', 'contextMenu.icon'],
    dataAttrs: ['data-context-menu-trigger', 'data-context-menu', 'data-zen-remote-export-item', 'data-toolbar'],
    classSuffixes: ['_moreButton', '_toolbar', '_itemWrap', '_item'],
    aria: ['aria-haspopup="menu"', 'aria-expanded', 'role="menu"', 'role="menuitem"'],
    portalWrapped: true,
    selectors: [
      'html[data-zr-remote-session="1"] [data-slot="conversation.session.header.utilities"] [class$="_moreButton"] ~ [role="menu"] > [role="presentation"] > :first-child',
      'html[data-zr-remote-session="1"] [data-context-menu] button[role="menuitem"][data-zen-remote-export-item]',
    ],
  },
  {
    seamId: 'PLUGIN-PANEL',
    hostPackages: ['@deepseek-ai/dsh-client-ui-plugin-manager'],
    slots: ['sidebar'],
    dataAttrs: ['data-plugin-panel', 'data-panel="plugins"', 'data-plugins-list'],
    classSuffixes: ['_page'],
    aria: [],
    portalWrapped: false,
    selectors: ['[data-plugin-panel]'],
  },
]
