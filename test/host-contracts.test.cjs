'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const ROOT = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8')

test('host-contracts exports the single-source selectors and metadata table', async () => {
  const contracts = await import('../src/client/compat/host-contracts.ts')
  const header = '[data-slot="conversation.header"] header'
  assert.equal(contracts.CONVERSATION_HEADER, header)
  assert.equal(contracts.SESSION_PANEL_TOGGLE, `${header} [data-session-panel-toggle]`)
  assert.equal(contracts.SESSION_PANEL_ASIDE, '[data-session-panel]')
  assert.equal(
    contracts.sessionPanelSectionSelector('subagents'),
    '[data-session-panel] [data-session-panel-section="subagents"]',
  )
  assert.equal(
    contracts.sessionPanelSectionSelector('background-jobs'),
    '[data-session-panel] [data-session-panel-section="background-jobs"]',
  )
  assert.ok(contracts.LEGACY_SUBAGENT_TRIGGER.includes('data-context-menu-trigger'))
  assert.ok(contracts.LEGACY_JOBS_TRIGGER.includes('data-context-menu-trigger'))
  assert.ok(contracts.MODEL_MENU_SELECTORS.some((selector) => selector.includes('[data-document-portal]')))
  assert.ok(contracts.MODEL_MENU_SELECTORS.some((selector) => selector.includes('[data-model-menu]')))
  assert.ok(contracts.SUBAGENT_POPOVER_SELECTORS.some((selector) => selector.includes('[data-document-portal]')))
  assert.ok(contracts.SUBAGENT_POPOVER_SELECTORS.some((selector) => selector.includes('[data-subagent-panel]')))
  assert.deepEqual(
    [...contracts.WELCOME_NOTICE_LABELS],
    ['内测声明', 'Internal Testing Notice', '预览版说明', 'Preview Notice'],
  )
  assert.ok(contracts.CHAT_RUNNING_SELECTOR.includes('[data-chat-running]'))
  assert.equal(contracts.SETTINGS_AREA_SELECTOR, '[class$="_settingsArea"]')
  assert.equal(contracts.COMPOSER_INPUT_SELECTOR, ':is(textarea, [data-composer-input])')
  assert.ok(contracts.VIEW_TABLIST_SELECTOR.includes('[role="tablist"]'))
  assert.ok(contracts.AUTO_RESUME_CARD_SELECTOR.includes('[data-plugin="@deepseek-ai/dsh-session-auto-resume"]'))
  assert.ok(contracts.AUTO_RESUME_CARD_SELECTOR.includes('[data-slot-item="session-auto-resume.card"]'))
  assert.equal(contracts.CONTRACT_DEGRADED_ATTR, 'data-zen-contract-degraded')
  assert.equal(typeof contracts.reportContractDegraded, 'function')

  assert.ok(Array.isArray(contracts.HOST_CONTRACTS) && contracts.HOST_CONTRACTS.length >= 10)
  for (const entry of contracts.HOST_CONTRACTS) {
    assert.equal(typeof entry.seamId, 'string', `${entry.seamId} seamId`)
    assert.ok(entry.seamId.length > 0)
    assert.ok(Array.isArray(entry.hostPackages) && entry.hostPackages.length > 0, `${entry.seamId} hostPackages`)
    assert.ok(Array.isArray(entry.slots), `${entry.seamId} slots`)
    assert.ok(Array.isArray(entry.dataAttrs), `${entry.seamId} dataAttrs`)
    assert.ok(Array.isArray(entry.classSuffixes), `${entry.seamId} classSuffixes`)
    assert.ok(Array.isArray(entry.aria), `${entry.seamId} aria`)
    assert.equal(typeof entry.portalWrapped, 'boolean', `${entry.seamId} portalWrapped`)
    assert.ok(Array.isArray(entry.selectors) && entry.selectors.length > 0, `${entry.seamId} selectors`)
  }
  const seamIds = new Set(contracts.HOST_CONTRACTS.map((entry) => entry.seamId))
  for (const seamId of [
    'HDR-SESSION-PANEL-TOGGLE',
    'HDR-SESSION-PANEL-SECTION',
    'HDR-SUBAGENT-TRIGGER',
    'HDR-JOBS-TRIGGER',
    'MODEL-MENU',
    'SUBAGENT-POPOVER',
    'WELCOME-NOTICE',
    'CHAT-RUNNING',
    'HOME-SETTINGS',
    'AUTO-RESUME-CARD',
    'REMOTE-EXPORT',
  ]) {
    assert.ok(seamIds.has(seamId), `HOST_CONTRACTS missing ${seamId}`)
  }
})

test('P1 host-contract consumers are wired to the shared declarations', () => {
  const welcome = read('src', 'client', 'effects', 'welcome-notice.ts')
  assert.ok(welcome.includes('WELCOME_NOTICE_LABELS'))
  assert.ok(welcome.includes("label === '预览版说明'"))
  const onboarding = read('src', 'client', 'DesktopOnboardingPill.tsx')
  assert.ok(onboarding.includes('[data-plugin-panel]'))
  const home = read('src', 'client', 'MobileHome.tsx')
  assert.ok(home.includes('reportContractDegraded'))
  assert.ok(home.includes('findSettingsMenuItem'))
  assert.ok(home.includes('SETTINGS_MODAL_SELECTOR'))
  assert.ok(!home.includes('?? items[0]'), 'openSettings must never blindly click items[0]')
  assert.ok((home.match(/reportContractDegraded\('HOME-SETTINGS'/g) ?? []).length >= 3)
  const turnFold = read('src', 'client', 'effects', 'turn-fold.ts')
  assert.ok(turnFold.includes('CHAT_RUNNING_SELECTOR'))
  const misc = read('src', 'client', 'styles', 'misc.css.ts')
  assert.ok(misc.includes('[data-mobile-nav="home"][data-view="home"]'))
})

test('findSettingsMenuItem matches icon or locale label and rejects unrelated items', async () => {
  const { findSettingsMenuItem } = await import('../src/client/compat/host-contracts.ts')
  const makeItem = (text, hasIcon = false) => ({
    textContent: text,
    querySelector: (sel) => (hasIcon && sel.includes('dsw-icon-settings') ? {} : null),
  })
  const iconMenu = {
    querySelectorAll: () => [makeItem('Feedback'), makeItem('Custom Label', true)],
  }
  assert.equal(findSettingsMenuItem(iconMenu)?.textContent, 'Custom Label')

  const localizedMenu = {
    querySelectorAll: () => [makeItem('Feedback'), makeItem('Einstellungen ⌘,')],
  }
  assert.equal(findSettingsMenuItem(localizedMenu)?.textContent, 'Einstellungen ⌘,')

  const missingMenu = {
    querySelectorAll: () => [makeItem('Feedback'), makeItem('Sign in')],
  }
  assert.equal(findSettingsMenuItem(missingMenu), null)
})
