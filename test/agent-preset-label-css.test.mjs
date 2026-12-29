import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { LAYOUT_CSS } from '../src/client/styles/layout.css.ts'
import { HEADER_CSS } from '../src/client/styles/header.css.ts'

const ROOT = join(import.meta.dirname, '..')
const CONVERSATION_HEADER = '[data-slot="conversation.header"] header'
const SHARED_SELECTOR = `${CONVERSATION_HEADER} [class$="_label"]:has(> svg)`
const LEGACY_BLOCK_SELECTOR = `${SHARED_SELECTOR}:not(:has([class$="_name"]))`
const LEGACY_ICON_SELECTOR = `${LEGACY_BLOCK_SELECTOR} > svg`

function mediaBlockBody(css, query) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const start = clean.indexOf(query)
  assert.ok(start >= 0, `missing media block: ${query}`)
  const open = clean.indexOf('{', start)
  assert.ok(open > start, `missing opening brace for ${query}`)
  let depth = 0
  for (let i = open; i < clean.length; i++) {
    if (clean[i] === '{') depth += 1
    else if (clean[i] === '}') {
      depth -= 1
      if (depth === 0) return clean.slice(open + 1, i)
    }
  }
  assert.fail(`unclosed media block: ${query}`)
}

function layoutTabletBlock() {
  // LAYOUT_CSS leaves the outer @media (max-width: 1023px) open for styles/index.ts to close.
  const clean = LAYOUT_CSS.replace(/\/\*[\s\S]*?\*\//g, '')
  const outer = '@media (max-width: 1023px)'
  const outerStart = clean.indexOf(outer)
  assert.ok(outerStart >= 0, `LAYOUT_CSS must open ${outer}`)
  const outerOpen = clean.indexOf('{', outerStart)
  const closedOuter = `${clean.slice(outerStart, outerOpen + 1)}${clean.slice(outerOpen + 1)}\n}`
  const mobileBody = mediaBlockBody(closedOuter, outer)
  return {
    mobileBody,
    tabletBlock: mediaBlockBody(mobileBody, '@media (min-width: 768px)'),
  }
}

function ruleBody(css, selector, label) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(clean)
  assert.ok(match, `${label}: missing rule for ${selector}`)
  return match[1]
}

function declarations(body) {
  return body
    .split(';')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(':')
      assert.ok(idx > 0, `malformed declaration: ${entry}`)
      return [entry.slice(0, idx).trim(), entry.slice(idx + 1).trim()]
    })
}

test('AgentPresetLabel rules in LAYOUT_CSS stay scoped to 768-1023px tablet widths', () => {
  const { mobileBody, tabletBlock } = layoutTabletBlock()
  const body = ruleBody(tabletBlock, SHARED_SELECTOR, 'LAYOUT_CSS tablet shared')
  const props = Object.fromEntries(declarations(body))

  assert.deepEqual(props, {
    order: '1 !important',
    flex: '0 1 auto !important',
    'min-width': '0 !important',
    'max-width': '42vw !important',
  })
  assert.doesNotMatch(body, /\bdisplay\s*:\s*block\b/)
  assert.doesNotMatch(body, /\bpadding-left\s*:\s*18px\b/)

  const outsideTablet = mobileBody.replace(`@media (min-width: 768px) {${tabletBlock}}`, '')
  assert.ok(!outsideTablet.includes('[class$="_label"]:has(> svg)'), 'AgentPresetLabel rules must not leak into phone widths')
})

test('AgentPresetLabel pre-0.4.1 block ellipsis rule stays inside tablet media query and single > budget', () => {
  const { tabletBlock } = layoutTabletBlock()
  const body = ruleBody(tabletBlock, LEGACY_BLOCK_SELECTOR, 'LAYOUT_CSS legacy block')
  const props = Object.fromEntries(declarations(body))

  assert.equal(props.display, 'block !important')
  assert.equal(props.position, 'relative !important')
  assert.equal(props['box-sizing'], 'border-box !important')
  assert.equal(props['padding-left'], '18px !important')
  assert.equal(props['padding-right'], '2px !important')
  assert.equal(props.overflow, 'hidden !important')
  assert.equal(props['text-overflow'], 'ellipsis !important')
  assert.equal(props['white-space'], 'nowrap !important')

  const childCombinators = (LEGACY_BLOCK_SELECTOR.match(/>/g) ?? []).length
  assert.equal(childCombinators, 1)
})

test('AgentPresetLabel pre-0.4.1 icon rule matches css-depth-allowlist.json entry verbatim', () => {
  const { tabletBlock } = layoutTabletBlock()
  const body = ruleBody(tabletBlock, LEGACY_ICON_SELECTOR, 'LAYOUT_CSS legacy icon')
  const props = Object.fromEntries(declarations(body))

  assert.equal(props.position, 'absolute !important')
  assert.equal(props.left, '0 !important')
  assert.equal(props.top, '50% !important')
  assert.equal(props.transform, 'translateY(-50%) !important')

  const allowlist = JSON.parse(readFileSync(join(ROOT, 'test', 'css-depth-allowlist.json'), 'utf8'))
  const layoutSelectors = allowlist.sheets['client/styles/layout.css.js#LAYOUT_CSS']?.selectors ?? []

  assert.ok(
    layoutSelectors.includes(LEGACY_ICON_SELECTOR),
    `expected allowlist to contain ${LEGACY_ICON_SELECTOR}`,
  )
  assert.ok(
    !layoutSelectors.includes(`${SHARED_SELECTOR} > svg`),
    'stale pre-0.4.1 allowlist selector must be removed',
  )
})

test('HEADER_CSS still hides AgentPresetLabel strictly inside phones (<=767px)', () => {
  const phoneBlock = mediaBlockBody(HEADER_CSS, '@media (max-width: 767px)')
  const body = ruleBody(phoneBlock, SHARED_SELECTOR, 'HEADER_CSS phone')
  const props = Object.fromEntries(declarations(body))
  assert.equal(props.display, 'none !important')
})
