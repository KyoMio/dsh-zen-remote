// Runtime accessibility tests for the gateway web console:
// landmarks, heading hierarchy, explicit ARIA table roles, Safari-safe native
// row buttons + tbody pointer delegation, and mobile CSS .sr-only guardrails.
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire, Module } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { createServer } from 'vite';

import { translate } from '../dist/web/i18n/locales.js';
import { ConsoleClient, createInitialState } from '../dist/web/store/console-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_ROOT = path.resolve(__dirname, '..');
const WEB_ROOT = path.join(GATEWAY_ROOT, 'src', 'web');
const GLOBAL_CSS_PATH = path.join(WEB_ROOT, 'styles', 'global.css');

const t = (key, vars) => translate('en', key, vars);

/** Opening tags of `name` as attribute strings, so assertions ignore attribute order. */
function openingTags(html, name) {
  return [...html.matchAll(new RegExp(`<${name}(\\s[^>]*)?>`, 'g'))].map(([, attrs = '']) => attrs);
}

function attrsMap(attrs) {
  const map = new Map();
  for (const match of attrs.matchAll(/([^\s=]+)="([^"]*)"/g)) map.set(match[1], match[2]);
  return map;
}

function attrValue(attrs, name) {
  return attrsMap(attrs).get(name);
}

function classTokens(attrs) {
  const raw = attrValue(attrs, 'class') ?? '';
  return raw.split(/\s+/).filter(Boolean);
}

/** Opening tags whose class list contains every token; asserts at least one exists. */
function tagsWithClass(html, name, ...tokens) {
  return openingTags(html, name).filter((attrs) => {
    const classes = classTokens(attrs);
    return tokens.every((token) => classes.includes(token));
  });
}

/** Full `<name>…</name>` matches whose class list contains every token. */
function elementsWithClass(html, name, ...tokens) {
  const pattern = new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)<\\/${name}>`, 'g');
  return [...html.matchAll(pattern)].filter(([, attrs]) => {
    const classes = classTokens(attrs);
    return tokens.every((token) => classes.includes(token));
  });
}

function stripCssComments(css) {
  let out = '';
  let quote = null;
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < css.length) {
        out += css[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function findMatchingBrace(css, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < css.length; i += 1) {
    const ch = css[i];
    if (quote) {
      if (ch === '\\' && i + 1 < css.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parseRuleList(body) {
  const rules = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i])) i += 1;
    if (i >= body.length) break;
    if (body[i] === '@') {
      const nextSemi = body.indexOf(';', i);
      const nextBrace = body.indexOf('{', i);
      if (nextSemi !== -1 && (nextBrace === -1 || nextSemi < nextBrace)) {
        i = nextSemi + 1;
        continue;
      }
    }
    const openIdx = body.indexOf('{', i);
    if (openIdx === -1) break;
    const closeIdx = findMatchingBrace(body, openIdx);
    if (closeIdx === -1) break;
    const header = body.slice(i, openIdx).trim();
    const inner = body.slice(openIdx + 1, closeIdx).trim();
    i = closeIdx + 1;
    if (!header || header.startsWith('@')) continue;

    const selectors = header
      .split(',')
      .map((s) => s.trim().replace(/\s+/g, ' '))
      .filter(Boolean);
    const declarations = new Map();
    let declStart = 0;
    let quote = null;
    let parenDepth = 0;
    for (let j = 0; j <= inner.length; j += 1) {
      const ch = inner[j];
      if (j < inner.length) {
        if (quote) {
          if (ch === '\\' && j + 1 < inner.length) {
            j += 1;
          } else if (ch === quote) {
            quote = null;
          }
          continue;
        }
        if (ch === '"' || ch === "'") {
          quote = ch;
          continue;
        }
        if (ch === '(') {
          parenDepth += 1;
          continue;
        }
        if (ch === ')') {
          parenDepth = Math.max(0, parenDepth - 1);
          continue;
        }
        if (ch !== ';' || parenDepth > 0) continue;
      }
      const chunk = inner.slice(declStart, j).trim();
      declStart = j + 1;
      const colonIdx = chunk.indexOf(':');
      if (colonIdx === -1) continue;
      const prop = chunk.slice(0, colonIdx).trim().toLowerCase();
      const val = chunk.slice(colonIdx + 1).trim();
      if (prop && val) declarations.set(prop, val);
    }
    rules.push({ selectors, declarations });
  }
  return rules;
}

function parseContainerBlocks(css) {
  const clean = stripCssComments(css);
  const blocks = [];
  const token = /@container\b/g;
  let match;
  while ((match = token.exec(clean)) !== null) {
    const openIdx = clean.indexOf('{', match.index);
    if (openIdx === -1) break;
    const closeIdx = findMatchingBrace(clean, openIdx);
    if (closeIdx === -1) break;
    const condition = clean.slice(match.index + '@container'.length, openIdx).trim();
    const body = clean.slice(openIdx + 1, closeIdx);
    blocks.push({ condition, rules: parseRuleList(body) });
    token.lastIndex = closeIdx + 1;
  }
  return blocks;
}

function resolveTableWrapperContainer(css) {
  const clean = stripCssComments(css);
  const rules = parseRuleList(clean);
  let type = null;
  let names = new Set();
  for (const rule of rules) {
    if (!rule.selectors.includes('.table-wrapper')) continue;
    for (const [prop, rawVal] of rule.declarations) {
      const val = rawVal.replace(/\s*!important\s*$/i, '').trim();
      if (prop === 'container') {
        const slashIdx = val.indexOf('/');
        const namePart = (slashIdx === -1 ? val : val.slice(0, slashIdx)).trim();
        const typePart = slashIdx === -1 ? 'normal' : val.slice(slashIdx + 1).trim().toLowerCase();
        names =
          !namePart || namePart.toLowerCase() === 'none'
            ? new Set()
            : new Set(namePart.split(/\s+/).filter(Boolean));
        type = typePart || null;
      } else if (prop === 'container-type') {
        type = val.toLowerCase();
      } else if (prop === 'container-name') {
        names =
          !val || val.toLowerCase() === 'none'
            ? new Set()
            : new Set(val.split(/\s+/).filter(Boolean));
      }
    }
  }
  return { type, names };
}

function parseContainerCondition(condition) {
  const trimmed = condition.trim();
  if (!trimmed) return null;
  let rest = trimmed;
  let containerName = null;
  const nameMatch = rest.match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)\s+(?=\()/);
  if (nameMatch) {
    const candidate = nameMatch[1];
    if (/^(?:not|and|or|none)$/i.test(candidate)) return null;
    containerName = candidate;
    rest = rest.slice(nameMatch[0].length).trim();
  }
  const parts = rest.split(/\s+and\s+/i);
  const clauses = [];
  for (const part of parts) {
    const m = part.trim().match(/^\(\s*(min|max)-width\s*:\s*(\d+(?:\.\d+)?)px\s*\)$/);
    if (!m) return null;
    clauses.push({ bound: m[1].toLowerCase(), limit: Number(m[2]) });
  }
  if (clauses.length === 0) return null;
  return { containerName, clauses };
}

function containerMatchesTarget(parsed, containerInfo) {
  if (!parsed) return false;
  if (parsed.containerName !== null && !containerInfo.names.has(parsed.containerName)) {
    return false;
  }
  return true;
}

function matchesContainerWidth(condition, widthPx, containerInfo) {
  const parsed = parseContainerCondition(condition);
  if (!containerMatchesTarget(parsed, containerInfo)) return false;
  return parsed.clauses.every(({ bound, limit }) =>
    bound === 'max' ? widthPx <= limit : widthPx >= limit,
  );
}

function resolveContainerStylesAtWidth(blocks, widthPx, containerInfo) {
  const styles = new Map();
  for (const block of blocks) {
    if (!matchesContainerWidth(block.condition, widthPx, containerInfo)) continue;
    for (const rule of block.rules) {
      for (const selector of rule.selectors) {
        let decls = styles.get(selector);
        if (!decls) {
          decls = new Map();
          styles.set(selector, decls);
        }
        for (const [prop, val] of rule.declarations) {
          decls.set(prop, val);
        }
      }
    }
  }
  return styles;
}

const SINGLE_GRID_TRACK_LENGTH_RE =
  /^(?:auto|min-content|max-content|0|\d*\.?\d+(?:fr|px|em|rem|%|vw|vh|vi|vb|vmin|vmax|ch|ex|cqw|cqh|cqi|cqb|cqmin|cqmax))$/i;

function splitTopLevelGridTokens(value) {
  const tokens = [];
  let token = '';
  let parenDepth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (parenDepth === 0 && ch === '[') {
      if (token) {
        tokens.push(token);
        token = '';
      }
      const closeBracket = value.indexOf(']', i + 1);
      if (closeBracket === -1) return null;
      i = closeBracket;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      token += ch;
      continue;
    }
    if (ch === ')') {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
      token += ch;
      continue;
    }
    if (/\s/.test(ch) && parenDepth === 0) {
      if (token) {
        tokens.push(token);
        token = '';
      }
      continue;
    }
    token += ch;
  }
  if (parenDepth !== 0) return null;
  if (token) tokens.push(token);
  return tokens;
}

function splitFirstTopLevelComma(inner) {
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') {
      if (parenDepth === 0) return null;
      parenDepth -= 1;
    } else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') {
      if (bracketDepth === 0) return null;
      bracketDepth -= 1;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      return [inner.slice(0, i).trim(), inner.slice(i + 1).trim()];
    }
  }
  return null;
}

function isValidSingleGridTrack(token) {
  if (SINGLE_GRID_TRACK_LENGTH_RE.test(token)) return true;
  const fnMatch = token.match(/^([a-z-]+)\(([\s\S]*)\)$/i);
  if (!fnMatch) return false;
  const fnName = fnMatch[1].toLowerCase();
  const inner = fnMatch[2].trim();
  if (!inner || /\bvar\s*\(/i.test(inner)) return false;
  if (fnName === 'minmax') {
    const parts = splitFirstTopLevelComma(inner);
    if (!parts) return false;
    const [minTrack, maxTrack] = parts;
    if (!minTrack || !maxTrack) return false;
    if (splitFirstTopLevelComma(maxTrack) !== null) return false;
    return isValidSingleGridTrack(minTrack) && isValidSingleGridTrack(maxTrack);
  }
  if (fnName === 'fit-content') {
    return isValidSingleGridTrack(inner);
  }
  if (fnName === 'calc' || fnName === 'min' || fnName === 'max' || fnName === 'clamp') {
    return true;
  }
  return false;
}

function countGridColumns(templateValue, allowRepeat = true) {
  if (typeof templateValue !== 'string') return null;
  const trimmed = templateValue.replace(/\s*!important\s*$/i, '').trim();
  if (!trimmed) return null;
  const tokens = splitTopLevelGridTokens(trimmed);
  if (!tokens || tokens.length === 0) return null;

  let total = 0;
  for (const token of tokens) {
    const repeatMatch = token.match(/^repeat\(([\s\S]*)\)$/i);
    if (repeatMatch) {
      if (!allowRepeat) return null;
      const parts = splitFirstTopLevelComma(repeatMatch[1].trim());
      if (!parts) return null;
      const [countToken, trackList] = parts;
      if (!/^[1-9]\d*$/.test(countToken)) return null;
      const repeatedCount = countGridColumns(trackList, false);
      if (repeatedCount === null) return null;
      total += Number(countToken) * repeatedCount;
      continue;
    }
    if (!isValidSingleGridTrack(token)) return null;
    total += 1;
  }
  return total > 0 ? total : null;
}

function assertAdminTableContainerLayout(css) {
  const containerInfo = resolveTableWrapperContainer(css);
  assert.ok(
    containerInfo.type === 'inline-size' || containerInfo.type === 'size',
    `.table-wrapper must declare container-type: inline-size or size (got ${JSON.stringify(containerInfo.type)})`,
  );

  const blocks = parseContainerBlocks(css);
  const tableBlocks = blocks.filter(
    (block) =>
      containerMatchesTarget(parseContainerCondition(block.condition), containerInfo) &&
      block.rules.some((rule) => rule.selectors.some((sel) => sel.startsWith('.table-wrapper'))),
  );
  assert.ok(tableBlocks.length >= 3, 'expected dedicated @container scopes for .table-wrapper at 1168px, 820px, and 680px');

  // 1169px: desktop 9-column table must NOT fold into cards.
  const at1169 = resolveContainerStylesAtWidth(blocks, 1169, containerInfo);
  assert.equal(at1169.get('.table-wrapper tr')?.get('display'), undefined, '1169px must stay in desktop table layout');
  assert.equal(at1169.get('.table-wrapper table')?.get('display'), undefined, '1169px must not fold .table-wrapper table');
  assert.equal(at1169.get('.table-wrapper tbody')?.get('display'), undefined, '1169px must not fold .table-wrapper tbody');
  assert.equal(at1169.get('.table-wrapper thead')?.get('clip'), undefined, '1169px must keep desktop thead visible');

  // Shared card-mode accessibility & wrapping invariants whenever folded (<=1168px).
  const assertFoldedCardInvariants = (styles, widthPx) => {
    assert.equal(styles.get('.table-wrapper table')?.get('display'), 'block', `${widthPx}px must fold table to block`);
    assert.equal(styles.get('.table-wrapper tbody')?.get('display'), 'block', `${widthPx}px must fold tbody to block`);
    assert.match(
      styles.get('.table-wrapper thead')?.get('clip') ?? '',
      /^rect\(0,\s*0,\s*0,\s*0\)$/,
      `${widthPx}px must visually hide thead with clip: rect(0, 0, 0, 0)`,
    );
    assert.equal(
      styles.get('.table-wrapper thead')?.get('clip-path'),
      'inset(50%)',
      `${widthPx}px must visually hide thead with clip-path: inset(50%)`,
    );
    assert.match(
      styles.get('.table-wrapper td::before')?.get('content') ?? '',
      /attr\(data-label\)\s*\/\s*""/,
      `${widthPx}px must keep empty alt text on td::before`,
    );
    assert.equal(
      styles.get('.table-wrapper .admin-actions-row')?.get('flex-wrap'),
      'wrap',
      `${widthPx}px must allow .admin-actions-row to wrap`,
    );
  };

  // 1168px and 821px: 4-column card grid with full-width account and actions rows.
  for (const widthPx of [1168, 821]) {
    const styles = resolveContainerStylesAtWidth(blocks, widthPx, containerInfo);
    assertFoldedCardInvariants(styles, widthPx);
    assert.equal(styles.get('.table-wrapper tr')?.get('display'), 'grid', `${widthPx}px must render card grid`);
    assert.equal(
      countGridColumns(styles.get('.table-wrapper tr')?.get('grid-template-columns')),
      4,
      `${widthPx}px must use a 4-column card grid`,
    );
    assert.equal(styles.get('.table-wrapper td:first-child')?.get('grid-column'), '1 / -1', `${widthPx}px account cell must span full row`);
    assert.equal(styles.get('.table-wrapper td.admin-actions-cell')?.get('grid-column'), '1 / -1', `${widthPx}px actions cell must span full row`);
  }

  // 820px and 681px: 3-column card grid with full-width account and actions rows.
  for (const widthPx of [820, 681]) {
    const styles = resolveContainerStylesAtWidth(blocks, widthPx, containerInfo);
    assertFoldedCardInvariants(styles, widthPx);
    assert.equal(styles.get('.table-wrapper tr')?.get('display'), 'grid', `${widthPx}px must render card grid`);
    assert.equal(
      countGridColumns(styles.get('.table-wrapper tr')?.get('grid-template-columns')),
      3,
      `${widthPx}px must step down to a 3-column card grid`,
    );
    assert.equal(styles.get('.table-wrapper td:first-child')?.get('grid-column'), '1 / -1', `${widthPx}px account cell must span full row`);
    assert.equal(styles.get('.table-wrapper td.admin-actions-cell')?.get('grid-column'), '1 / -1', `${widthPx}px actions cell must span full row`);
  }

  // 680px: single-column vertical card layout.
  const at680 = resolveContainerStylesAtWidth(blocks, 680, containerInfo);
  assertFoldedCardInvariants(at680, 680);
  assert.equal(at680.get('.table-wrapper tr')?.get('display'), 'block', '680px must collapse to single-column block cards');
}

function requireTag(html, name, { classes = [], role } = {}) {
  const found = openingTags(html, name).filter((attrs) => {
    if (role !== undefined && attrValue(attrs, 'role') !== role) return false;
    const tokens = classTokens(attrs);
    return classes.every((token) => tokens.includes(token));
  });
  assert.ok(
    found.length > 0,
    `expected <${name}${role === undefined ? '' : ` role="${role}"`}${classes.length === 0 ? '' : ` class="${classes.join(' ')}"`}>`,
  );
  return found;
}

/** Find `<name>…</name>` text contents regardless of attribute order. */
function elementBodies(html, name, ...tokens) {
  return elementsWithClass(html, name, ...tokens).map(([, , body]) => body);
}

/** Only decorative `.dot` spans may be hidden from assistive tech inside the given markup. */
function assertOnlyDecorativeHidden(html, context) {
  for (const match of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)>/g)) {
    const [, tagName, attrs] = match;
    if (attrValue(attrs, 'aria-hidden') !== 'true') continue;
    assert.ok(
      tagName === 'span' && classTokens(attrs).includes('dot'),
      `${context}: only decorative dots may carry aria-hidden="true" (found ${match[0]})`,
    );
  }
}

function renderDeviceDetailInRenamingState(props) {
  const localReq = createRequire(path.join(GATEWAY_ROOT, 'package.json'));
  const cache = new Map();
  let hookIndex = 0;
  const hookStates = [true]; // first useState in DeviceDetail: editingName
  const fakeReact = {
    createElement: (type, elementProps, ...children) => ({
      type,
      props: { ...(elementProps ?? {}), children: children.length <= 1 ? children[0] : children },
      key: elementProps?.key ?? null,
    }),
    Fragment: ({ children }) => children,
    useId: () => `id-${hookIndex++}`,
    useRef: (init) => {
      const idx = hookIndex++;
      if (hookStates[idx] === undefined) hookStates[idx] = { current: init };
      return hookStates[idx];
    },
    useState: (init) => {
      const idx = hookIndex++;
      if (hookStates[idx] === undefined) hookStates[idx] = typeof init === 'function' ? init() : init;
      return [hookStates[idx], () => {}];
    },
    useMemo: (fn) => {
      hookIndex++;
      return fn();
    },
    useEffect: () => {
      hookIndex++;
    },
  };
  const loadTsx = (absPath) => {
    if (cache.has(absPath)) return cache.get(absPath).exports;
    const mod = new Module(absPath);
    cache.set(absPath, mod);
    mod.require = (id) => {
      if (id === 'react') return fakeReact;
      if (id === 'react/jsx-runtime') {
        const jsx = (type, elementProps, key) => ({ type, props: elementProps ?? {}, key: key ?? null });
        return { Fragment: fakeReact.Fragment, jsx, jsxs: jsx };
      }
      if (id.startsWith('.')) {
        const resolved = path.resolve(path.dirname(absPath), id);
        for (const ext of ['.tsx', '.ts', '.js']) {
          if (fs.existsSync(resolved + ext)) return loadTsx(resolved + ext);
        }
      }
      return localReq(id);
    };
    const source = fs.readFileSync(absPath, 'utf8');
    const transpiled = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
      },
      fileName: absPath,
    }).outputText;
    mod._compile(transpiled, absPath);
    return mod.exports;
  };
  const { DeviceDetail } = loadTsx(path.join(WEB_ROOT, 'components', 'DeviceDetail.tsx'));
  hookIndex = 0;
  return DeviceDetail(props);
}

function collectTreeNodes(node, predicate, acc = []) {
  if (node === null || node === undefined || typeof node !== 'object') return acc;
  if (Array.isArray(node)) {
    for (const item of node) collectTreeNodes(item, predicate, acc);
    return acc;
  }
  if (predicate(node)) acc.push(node);
  if (node.props?.children !== undefined) collectTreeNodes(node.props.children, predicate, acc);
  return acc;
}

function makeMember(nodeId, name, overrides = {}) {
  return {
    nodeId,
    name,
    note: 'Workstation',
    status: 'authorized',
    natType: 'cone',
    lastIp: '198.51.100.10',
    lastSeenAt: '2026-06-01T12:00:00.000Z',
    online: true,
    pluginVersion: '3.1.6',
    liveRelayKbps: 12.5,
    cumulativeRelayBytes: 4096,
    pwaSubdomain: 'mac',
    pwaUrl: 'https://mac.example.com',
    ...overrides,
  };
}

function makeTopology() {
  const m1 = makeMember('node-alpha', 'Alpha Mac');
  const m2 = makeMember('node-beta', 'Beta Linux', { note: null, pwaSubdomain: 'linux', pwaUrl: 'https://linux.example.com' });
  return {
    network: { id: '0123456789abcdef', name: 'Studio Mesh', admissionMode: 'both', maxPeers: 8 },
    summary: { onlineDevices: 2, pendingCount: 0, totalLiveRelayKbps: 12.5 },
    pending: [],
    members: [m1, m2],
    links: [
      {
        a: 'node-alpha',
        b: 'node-beta',
        path: 'lan',
        rttMs: 4,
        liveRelayKbps: 0,
      },
    ],
    pwaTunnel: {
      status: 'ready',
      tlsMode: 'native',
      baseDomain: 'example.com',
      allowUserSubdomain: true,
      tutorialUrl: 'https://example.com/docs',
    },
  };
}

function makeNetwork() {
  return {
    id: '0123456789abcdef',
    name: 'Studio Mesh',
    admissionMode: 'both',
    maxPeers: 8,
    peerDirectMaxRttMs: 300,
    createdAt: '2026-01-01T00:00:00.000Z',
    joinKey: 'a'.repeat(64),
    joinUri: `zr-net://gw.example.com/0123456789abcdef#${'a'.repeat(64)}`,
    inviteExpiresAt: '2026-12-31T00:00:00.000Z',
    inviteMaxUses: 10,
    inviteUses: 0,
    inviteExpired: false,
    gatewayUrl: 'https://gw.example.com',
    onlineDevices: 2,
    totalDevices: 2,
    pendingCount: 0,
  };
}

function makeAdminUser(id, email) {
  return {
    id,
    email,
    role: 'user',
    active: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    emailVerifiedAt: '2026-01-02T00:00:00.000Z',
    groupId: 'grp_default',
    groupCode: 'default',
    groupName: 'Default',
    effectiveGroupId: 'grp_default',
    effectiveGroupName: 'Default',
    groupExpiresAt: null,
    isExpiredFallback: false,
    maxNetworks: 3,
    networkCount: 1,
    onlineDevices: 2,
    relayKbps: 12.5,
    monthlyRelayBytes: 1024,
    monthlyRelayQuotaBytes: 1048576,
  };
}

describe('gateway web console accessibility semantics', () => {
  let viteServer;
  let hadWindow = false;
  let prevWindow;

  before(async () => {
    hadWindow = 'window' in globalThis;
    prevWindow = globalThis.window;
    globalThis.window = {
      location: { search: '', pathname: '/', hash: '', protocol: 'https:' },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      addEventListener: () => {},
      removeEventListener: () => {},
      getSelection: () => ({ toString: () => '' }),
    };
    viteServer = await createServer({
      root: GATEWAY_ROOT,
      logLevel: 'silent',
      server: { middlewareMode: true, hmr: false },
      appType: 'custom',
    });
  });

  after(async () => {
    if (viteServer) await viteServer.close();
    if (hadWindow) globalThis.window = prevWindow;
    else delete globalThis.window;
  });

  test('App boot-splash renders a <main> landmark, visually hidden <h1>, and status text', async () => {
    const { App } = await viteServer.ssrLoadModule('/src/web/App.tsx');
    const html = renderToStaticMarkup(React.createElement(App));
    assert.ok(
      openingTags(html, 'main').some(
        (attrs) => classTokens(attrs).includes('boot-splash') && attrValue(attrs, 'aria-busy') === 'true',
      ),
      'boot-splash is a <main> landmark with aria-busy="true"',
    );
    assert.equal(
      elementsWithClass(html, 'h1', 'sr-only').filter(([, , body]) => body.trim().length > 0).length,
      1,
      'boot-splash renders a non-empty visually hidden <h1>',
    );
    assert.equal(
      elementsWithClass(html, 'span', 'sr-only').filter(
        ([, attrs, body]) =>
          body.trim().length > 0 &&
          attrValue(attrs, 'role') === 'status' &&
          attrValue(attrs, 'aria-live') === 'polite',
      ).length,
      1,
      'boot-splash renders a polite status span',
    );
  });

  test('LoginView renders a <main> landmark, single <h1>, and no p.section-title', async () => {
    const { LoginView } = await viteServer.ssrLoadModule('/src/web/components/LoginView.tsx');
    const state = createInitialState();
    const loginProps = {
      t,
      meta: state.meta,
      policy: state.publicPolicy,
      ui: state.ui,
      onUi: () => {},
      busy: false,
      errorKey: null,
      onDismissError: () => {},
      onSubmit: async () => {},
      onSendOtp: async () => ({ cooldownSec: 60 }),
      theme: 'light',
      locale: 'en',
      onToggleTheme: () => {},
      onToggleLocale: () => {},
    };
    const html = renderToStaticMarkup(React.createElement(LoginView, loginProps));
    assert.match(html, /^<main\b/);
    requireTag(html, 'main', { classes: ['login-view'] });
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    assert.ok(tagsWithClass(html, 'h1', 'login-brand-title').length === 1);
    assert.doesNotMatch(html, /<p[^>]*class="[^"]*section-title/);

    // Hosted/embedded shells already own a <main>; asMain={false} must not nest one.
    const embedded = renderToStaticMarkup(React.createElement(LoginView, { ...loginProps, asMain: false }));
    assert.match(embedded, /^<div\b/);
    assert.doesNotMatch(embedded, /<main\b/);
    requireTag(embedded, 'div', { classes: ['login-view'] });
  });

  test('TopBar keeps user email inside .account-button for screen readers on mobile', async () => {
    const { TopBar } = await viteServer.ssrLoadModule('/src/web/components/TopBar.tsx');
    const state = createInitialState();
    const html = renderToStaticMarkup(
      React.createElement(TopBar, {
        t,
        user: { id: 'u-1', email: 'alice@example.com', role: 'user' },
        quota: null,
        networks: [makeNetwork()],
        topology: {},
        selectedNetworkId: '0123456789abcdef',
        onSelectNetwork: () => {},
        onCreateNetwork: () => {},
        onGoHome: () => {},
        view: 'networks',
        onChangeView: () => {},
        theme: 'light',
        onToggleTheme: () => {},
        onToggleLocale: () => {},
        onLogout: () => {},
        onOpenAccountSettings: () => {},
        ui: state.ui,
        onUi: () => {},
      }),
    );
    const accountButtons = elementsWithClass(html, 'button', 'account-button');
    assert.equal(accountButtons.length, 1, 'expected one .account-button');
    const accountBody = accountButtons[0][2];
    assert.ok(
      elementsWithClass(accountBody, 'span', 'avatar').some(
        ([, attrs, body]) => attrValue(attrs, 'aria-hidden') === 'true' && body === 'A',
      ),
      'avatar stays decorative and renders its initial',
    );
    assert.ok(elementBodies(accountBody, 'span', 'account-email').includes('alice@example.com'));
  });

  test('NetworkView renders ARIA table roles, native row buttons, data-labels, and no clickable <tr>', async () => {
    const { NetworkView } = await viteServer.ssrLoadModule('/src/web/components/NetworkView.tsx');
    const state = createInitialState();
    const html = renderToStaticMarkup(
      React.createElement(NetworkView, {
        t,
        network: makeNetwork(),
        topology: makeTopology(),
        latestPluginVersion: '3.2.0',
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onCopyInvite: () => {},
        locale: 'en',
        onPatchNetwork: async () => {},
        onDeleteNetwork: async () => {},
        onRotateInviteKey: async () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    requireTag(html, 'table', { classes: ['device-table'], role: 'table' });
    requireTag(html, 'thead', { role: 'rowgroup' });
    requireTag(html, 'tbody', { role: 'rowgroup' });
    requireTag(html, 'th', { role: 'columnheader' });

    const deviceRows = openingTags(html, 'tr').filter((attrs) => attrs.includes('data-device-id="node-alpha"'));
    assert.equal(deviceRows.length, 1, 'expected one row for node-alpha');
    assert.match(deviceRows[0], /role="row"/);
    assert.ok(classTokens(deviceRows[0]).includes('device-row'));
    assert.doesNotMatch(deviceRows[0], /\btabindex=/i);

    for (const cell of ['device-cell-name', 'device-cell-status', 'device-cell-conn', 'device-cell-latency']) {
      for (const attrs of requireTag(html, 'td', { classes: [cell], role: 'cell' })) {
        assert.match(attrs, /data-label="[^"]+"/, `${cell} keeps its card label`);
      }
    }

    // The row button must expose its visible text (name, version, note), never replace it.
    const rowButtons = elementsWithClass(html, 'button', 'row-trigger-btn');
    assert.equal(rowButtons.length, 2, 'one row button per joined device');
    for (const [, attrs] of rowButtons) {
      assert.doesNotMatch(attrs, /aria-label=/, 'row-trigger-btn must not override its visible content');
    }
    const alphaButton = rowButtons.find(([, , body]) => body.includes('Alpha Mac'));
    assert.ok(alphaButton !== undefined, 'expected a row button for Alpha Mac');
    const alphaBody = alphaButton[2];
    assert.equal(tagsWithClass(alphaBody, 'span', 'device-name-line').length, 1, 'name container stays inside the button');
    assert.equal(tagsWithClass(alphaBody, 'span', 'device-name').length, 1, 'device name stays inside the button');
    for (const token of ['device-name-line', 'device-name', 'badge-warn']) {
      for (const attrs of tagsWithClass(alphaBody, 'span', token)) {
        assert.notEqual(attrValue(attrs, 'aria-hidden'), 'true', `.${token} must stay exposed to assistive technology`);
      }
    }
    const badgeTags = tagsWithClass(alphaBody, 'span', 'badge-warn');
    assert.equal(badgeTags.length, 1, 'outdated plugin badge renders inside the row button');
    assert.ok(alphaBody.includes(t('devices.pluginOutdatedBadge')), 'badge text stays inside the row button');
    assert.ok(alphaBody.includes('Alpha Mac'), 'name text stays inside the row button');
    assert.ok(elementBodies(alphaBody, 'span', 'device-version').includes('v3.1.6'), 'version stays readable inside the button');
    assert.ok(elementBodies(alphaBody, 'span', 'device-note').includes('Workstation'), 'note stays readable inside the button');
    assertOnlyDecorativeHidden(alphaBody, 'NetworkView row button');
  });

  test('DeviceDetail renders <h1>, <h2> sections, ARIA conn-table roles, native row buttons, and data-labels', async () => {
    const { DeviceDetail } = await viteServer.ssrLoadModule('/src/web/components/DeviceDetail.tsx');
    const state = createInitialState();
    const topology = makeTopology();
    const html = renderToStaticMarkup(
      React.createElement(DeviceDetail, {
        t,
        locale: 'en',
        topology,
        member: topology.members[0],
        isAdmin: true,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onBack: () => {},
        onSelectDevice: () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.equal((html.match(/<h1\b/g) ?? []).length, 1);
    assert.equal(tagsWithClass(html, 'h1', 'detail-name').length, 1);
    assert.ok(html.includes('Alpha Mac'));
    assert.equal(tagsWithClass(html, 'h2', 'section-title').length, 2);
    requireTag(html, 'table', { classes: ['device-table', 'conn-table'], role: 'table' });

    const peerRows = openingTags(html, 'tr').filter((attrs) => attrs.includes('data-device-id="node-beta"'));
    assert.equal(peerRows.length, 1, 'expected one connection row for node-beta');
    assert.match(peerRows[0], /role="row"/);
    assert.ok(classTokens(peerRows[0]).includes('device-row'));
    assert.doesNotMatch(peerRows[0], /\btabindex=/i);

    for (const cell of ['device-cell-name', 'conn-kind-cell', 'conn-reason', 'device-cell-latency']) {
      for (const attrs of requireTag(html, 'td', { classes: [cell], role: 'cell' })) {
        assert.match(attrs, /data-label="[^"]+"/, `${cell} keeps its card label`);
      }
    }

    const rowButtons = elementsWithClass(html, 'button', 'row-trigger-btn');
    assert.equal(rowButtons.length, 1, 'one row button per connected peer');
    const [, peerButtonAttrs, peerBody] = rowButtons[0];
    assert.doesNotMatch(peerButtonAttrs, /aria-label=/, 'row-trigger-btn must not override its visible content');
    assert.equal(tagsWithClass(peerBody, 'span', 'device-name-row').length, 1, 'name container stays inside the button');
    assert.equal(tagsWithClass(peerBody, 'span', 'device-name').length, 1, 'peer name stays inside the button');
    for (const token of ['device-name-row', 'device-name', 'peer-live-status']) {
      for (const attrs of tagsWithClass(peerBody, 'span', token)) {
        assert.notEqual(attrValue(attrs, 'aria-hidden'), 'true', `.${token} must stay exposed to assistive technology`);
      }
    }
    assert.ok(peerBody.includes('Beta Linux'), 'peer name stays readable inside the button');
    assert.ok(peerBody.includes(t('status.online')), 'peer status text stays readable inside the button');
    const peerStatusTags = tagsWithClass(peerBody, 'span', 'peer-live-status');
    assert.equal(peerStatusTags.length, 1, 'peer status container renders inside the button');
    assert.notEqual(attrValue(peerStatusTags[0], 'aria-hidden'), 'true', 'peer status stays exposed');
    assert.equal(
      tagsWithClass(peerBody, 'span', 'dot', 'ok').length,
      0,
      'healthy online peer renders neutral text without a green dot',
    );
    assertOnlyDecorativeHidden(peerBody, 'DeviceDetail row button');

    const offlineTopology = makeTopology();
    offlineTopology.members[1] = { ...offlineTopology.members[1], online: false };
    const offlineHtml = renderToStaticMarkup(
      React.createElement(DeviceDetail, {
        t,
        locale: 'en',
        topology: offlineTopology,
        member: offlineTopology.members[0],
        isAdmin: true,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onBack: () => {},
        onSelectDevice: () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    const offlineButtons = elementsWithClass(offlineHtml, 'button', 'row-trigger-btn');
    assert.equal(offlineButtons.length, 1);
    assert.ok(
      tagsWithClass(offlineButtons[0][2], 'span', 'dot', 'muted').some((attrs) => attrValue(attrs, 'aria-hidden') === 'true'),
      'offline exception peer keeps decorative muted dot with aria-hidden',
    );
    assertOnlyDecorativeHidden(offlineButtons[0][2], 'DeviceDetail offline row button');
  });

  test('DeviceDetail keeps a single <h1> while renaming', () => {
    const state = createInitialState();
    const topology = makeTopology();
    const tree = renderDeviceDetailInRenamingState({
      t,
      locale: 'en',
      topology,
      member: topology.members[0],
      isAdmin: true,
      ui: state.ui,
      onUi: () => {},
      busy: false,
      onBack: () => {},
      onSelectDevice: () => {},
      onMemberAction: () => {},
      onRenameMember: () => {},
      onRemoveMember: () => {},
    });
    const h1s = collectTreeNodes(tree, (node) => node.type === 'h1');
    assert.equal(h1s.length, 1, 'renaming state keeps exactly one <h1>');
    assert.ok(String(h1s[0].props.className).split(/\s+/).includes('sr-only'), 'the heading is visually hidden while renaming');
    const headingText = String(h1s[0].props.children);
    assert.ok(
      headingText.includes('Alpha Mac') || headingText.includes(t('devices.rename')),
      'the hidden heading names the device or the rename action',
    );
    const renameInputs = collectTreeNodes(
      tree,
      (node) => node.type === 'input' && node.props['aria-label'] === t('devices.rename'),
    );
    assert.ok(renameInputs.length >= 1, 'device detail is in the renaming state');
  });

  test('AdminUsersGroups renders <h3> headings and ARIA data-table roles', async () => {
    const { AdminUsersGroups } = await viteServer.ssrLoadModule('/src/web/components/AdminUsersGroups.tsx');
    const state = createInitialState();
    const client = new ConsoleClient({ fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, data: {} }) }) });
    const usersHtml = renderToStaticMarkup(
      React.createElement(AdminUsersGroups, {
        t,
        mode: 'users',
        client,
        users: [makeAdminUser('u-1', 'alice@example.com')],
        currentUserId: 'u-admin',
        groups: [],
        ui: state.ui,
        onUi: () => {},
        onSetUserActive: () => {},
        onRefreshUsers: async () => {},
        onRefreshGroups: async () => {},
      }),
    );
    assert.equal(tagsWithClass(usersHtml, 'h3', 'section-title').length, 1);
    assert.doesNotMatch(usersHtml, /<p[^>]*class="[^"]*section-title/);
    requireTag(usersHtml, 'table', { classes: ['data-table'], role: 'table' });
    requireTag(usersHtml, 'thead', { role: 'rowgroup' });
    requireTag(usersHtml, 'tbody', { role: 'rowgroup' });
    requireTag(usersHtml, 'th', { role: 'columnheader' });
    for (const attrs of requireTag(usersHtml, 'td', { role: 'cell' })) {
      assert.match(attrs, /data-label="[^"]+"/);
    }
    assert.equal(
      tagsWithClass(usersHtml, 'span', 'dot', 'ok').length,
      0,
      'healthy active verified users render neutral status without a green dot',
    );
    assert.ok(tagsWithClass(usersHtml, 'th', 'num-col').length >= 4, 'numeric admin table headers right-align with .num-col');
    assert.ok(tagsWithClass(usersHtml, 'td', 'num-col').length >= 4, 'numeric admin table cells right-align with .num-col');
    assert.ok(tagsWithClass(usersHtml, 'div', 'admin-actions-row').length >= 1, 'admin action buttons render in a single-row container');

    const loadingUsersHtml = renderToStaticMarkup(
      React.createElement(AdminUsersGroups, {
        t,
        mode: 'users',
        client,
        users: [],
        currentUserId: 'u-admin',
        groups: [],
        loading: true,
        ui: state.ui,
        onUi: () => {},
        onSetUserActive: () => {},
        onRefreshUsers: async () => {},
        onRefreshGroups: async () => {},
      }),
    );
    assert.ok(tagsWithClass(loadingUsersHtml, 'span', 'skeleton-bar').length > 0, 'loading users table shows skeleton bars');
    assert.equal(tagsWithClass(loadingUsersHtml, 'span', 'muted-count').length, 0, 'loading users table does not flash a 0 count');

    const sentinelUser = { ...makeAdminUser('u-2', 'bob@example.com'), groupExpiresAt: '9999-12-31T00:00:00.000Z' };
    const sentinelHtml = renderToStaticMarkup(
      React.createElement(AdminUsersGroups, {
        t,
        mode: 'users',
        client,
        users: [sentinelUser],
        currentUserId: 'u-admin',
        groups: [],
        ui: state.ui,
        onUi: () => {},
        onSetUserActive: () => {},
        onRefreshUsers: async () => {},
        onRefreshGroups: async () => {},
      }),
    );
    assert.ok(sentinelHtml.includes(t('accountSettings.noExpiry')), 'sentinel >= 9999 expiry shows No expiry');
    assert.ok(!sentinelHtml.includes('9999-12-31'), 'sentinel 9999 year is never displayed raw');
  });

  test('UI polish: neutral online status, empty requests collapse, RuntimeStrip skeletons, compressed PwaMobileCard, and specific action labels', async () => {
    const { NetworkView } = await viteServer.ssrLoadModule('/src/web/components/NetworkView.tsx');
    const { PwaMobileCard } = await viteServer.ssrLoadModule('/src/web/components/PwaMobileCard.tsx');
    const { RuntimeStrip } = await viteServer.ssrLoadModule('/src/web/components/AdminView.tsx');
    const { TopBar } = await viteServer.ssrLoadModule('/src/web/components/TopBar.tsx');
    const { AccountSettingsModal } = await viteServer.ssrLoadModule('/src/web/components/AccountSettingsModal.tsx');

    const state = createInitialState();
    const network = makeNetwork();
    const topology = makeTopology();

    const networkHtml = renderToStaticMarkup(
      React.createElement(NetworkView, {
        t,
        locale: 'en',
        network,
        topology,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onCopyInvite: () => {},
        onPatchNetwork: async () => {},
        onDeleteNetwork: async () => {},
        onRotateInviteKey: async () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.equal(tagsWithClass(networkHtml, 'span', 'dot', 'ok').length, 0, 'NetworkView removes green dots from healthy online/direct rows');
    assert.equal(tagsWithClass(networkHtml, 'section', 'cell-requests', 'is-empty').length, 1, 'empty join requests card carries .is-empty for mobile collapse');

    const settingsHtml = renderToStaticMarkup(
      React.createElement(NetworkView, {
        t,
        locale: 'en',
        network,
        topology,
        ui: { ...state.ui, dialog: 'network-settings' },
        onUi: () => {},
        busy: false,
        onCopyInvite: () => {},
        onPatchNetwork: async () => {},
        onDeleteNetwork: async () => {},
        onRotateInviteKey: async () => {},
        onMemberAction: () => {},
        onRemoveMember: () => {},
      }),
    );
    assert.ok(settingsHtml.includes(t('network.saveSettings')), 'NetworkSettingsModal uses specific Save network settings verb');
    assert.ok(settingsHtml.includes(t('network.deleteNetwork')), 'NetworkSettingsModal uses specific Delete network verb');

    const pwaHtml = renderToStaticMarkup(
      React.createElement(PwaMobileCard, {
        t,
        locale: 'en',
        networkId: network.id,
        pwaTunnel: topology.pwaTunnel,
        member: { ...topology.members[0], online: true, pwaUrl: 'https://alpha.example.com' },
        onMintGrant: async () => ({
          grantId: 'grant-1',
          routeId: 'route-1',
          fqdn: 'alpha.example.com',
          publicUrl: 'https://alpha.example.com',
          token: 'tok',
          loginUrl: 'https://alpha.example.com/?grant=tok',
          expiresAt: '2026-12-30T00:00:00.000Z',
          autoApprove: false,
        }),
      }),
    );
    assert.ok(pwaHtml.includes(t('devices.pwaGenerateQr')), 'PwaMobileCard renders interactive QR action');
    assert.ok(pwaHtml.includes(t('devices.pwaAutoApproveLabel')), 'PwaMobileCard renders auto-approve option');
    assert.ok(!pwaHtml.includes(t('devices.pwaIdleHint')), 'PwaMobileCard removes verbose idle hint');
    assert.ok(!pwaHtml.includes(t('devices.pwaFirstLoadHint')), 'PwaMobileCard removes verbose first-load hint');

    const runtimeLoadingHtml = renderToStaticMarkup(
      React.createElement(RuntimeStrip, {
        t,
        runtime: null,
        loading: true,
        accountsLoading: true,
      }),
    );
    assert.ok(tagsWithClass(runtimeLoadingHtml, 'span', 'skeleton-bar').length >= 4, 'RuntimeStrip renders KPI skeletons while loading');

    const topBarHtml = renderToStaticMarkup(
      React.createElement(TopBar, {
        t,
        user: { id: 'u-admin', email: 'admin@example.com', role: 'admin' },
        quota: null,
        networks: [network],
        topology: {},
        selectedNetworkId: network.id,
        onSelectNetwork: () => {},
        onCreateNetwork: () => {},
        onGoHome: () => {},
        view: 'networks',
        onChangeView: () => {},
        theme: 'light',
        onToggleTheme: () => {},
        onToggleLocale: () => {},
        onLogout: () => {},
        onOpenAccountSettings: () => {},
        ui: { ...state.ui, accountMenuOpen: true },
        onUi: () => {},
      }),
    );
    assert.ok(topBarHtml.includes(t('view.networks')), 'TopBar keeps Networks nav inside account dropdown');
    assert.ok(topBarHtml.includes(t('view.admin')), 'TopBar keeps Gateway admin nav inside account dropdown');
    assert.ok(topBarHtml.includes(`>${t('account.settings')}<`), 'TopBar renders Account settings without ellipsis');

    const accountHtml = renderToStaticMarkup(
      React.createElement(AccountSettingsModal, {
        t,
        user: { id: 'u-1', email: 'alice@example.com', role: 'user' },
        smtpConfigured: false,
        onClose: () => {},
        onChangePassword: async () => {},
        onRequestEmailChange: async () => ({ otpRequired: false, cooldownSec: 60 }),
        onConfirmEmailChange: async () => {},
      }),
    );
    assert.ok(
      accountHtml.includes(`type="submit">${t('accountSettings.changePasswordTitle')}</button>`) ||
        accountHtml.includes(`>${t('accountSettings.changePasswordTitle')}</button>`),
      'AccountSettingsModal password submit button uses specific verb',
    );
  });

  test('EditUserModal preserves permanent 9999-12-31 expiry on no-op and role-only saves while sending explicit expiry edits', async () => {
    const localReq = createRequire(path.join(GATEWAY_ROOT, 'package.json'));
    const mountEditUserModal = (user) => {
      const cache = new Map();
      const hookStates = [];
      let hookIndex = 0;
      const fakeReact = {
        createElement: (type, elementProps, ...children) => ({
          type,
          props: { ...(elementProps ?? {}), children: children.length <= 1 ? children[0] : children },
          key: elementProps?.key ?? null,
        }),
        Fragment: ({ children }) => children,
        useId: () => `edit-user-${hookIndex++}`,
        useRef: (init) => {
          const idx = hookIndex++;
          if (hookStates[idx] === undefined) hookStates[idx] = { current: init };
          return hookStates[idx];
        },
        useState: (init) => {
          const idx = hookIndex++;
          if (hookStates[idx] === undefined) hookStates[idx] = typeof init === 'function' ? init() : init;
          const setState = (next) => {
            hookStates[idx] = typeof next === 'function' ? next(hookStates[idx]) : next;
          };
          return [hookStates[idx], setState];
        },
        useMemo: (fn) => {
          hookIndex++;
          return fn();
        },
        useEffect: () => {
          hookIndex++;
        },
      };
      const loadTsx = (absPath) => {
        if (cache.has(absPath)) return cache.get(absPath).exports;
        const mod = new Module(absPath);
        cache.set(absPath, mod);
        mod.require = (id) => {
          if (id === 'react') return fakeReact;
          if (id === 'react/jsx-runtime') {
            const jsx = (type, elementProps, key) => ({ type, props: elementProps ?? {}, key: key ?? null });
            return { Fragment: fakeReact.Fragment, jsx, jsxs: jsx };
          }
          if (id.startsWith('.')) {
            const resolved = path.resolve(path.dirname(absPath), id);
            const stem = resolved.endsWith('.js') ? resolved.slice(0, -3) : resolved;
            for (const candidate of [resolved, `${stem}.tsx`, `${stem}.ts`, `${stem}.js`]) {
              if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return loadTsx(candidate);
            }
          }
          return localReq(id);
        };
        const source = fs.readFileSync(absPath, 'utf8');
        const transpiled = ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2022,
            jsx: ts.JsxEmit.ReactJSX,
            esModuleInterop: true,
          },
          fileName: absPath,
        }).outputText;
        mod._compile(transpiled, absPath);
        return mod.exports;
      };

      const { EditUserModal } = loadTsx(path.join(WEB_ROOT, 'components', 'AdminUsersGroups.tsx'));
      const patches = [];
      let savedCount = 0;
      const client = {
        updateAdminUser: async (userId, patch) => {
          patches.push({ userId, patch });
        },
      };
      const groups = [
        { id: 'grp_default', code: 'default', name: 'Default', isDefault: true, maxNetworks: 3, maxPeersPerNetwork: 8, maxRelayKbps: 1024, monthlyRelayQuotaBytes: 1048576, userCount: 1 },
      ];
      const render = () => {
        hookIndex = 0;
        return EditUserModal({
          t,
          client,
          groups,
          user,
          isSelf: false,
          onClose: () => {},
          onSaved: () => {
            savedCount += 1;
          },
        });
      };
      const findForm = (tree) => collectTreeNodes(tree, (n) => n.type === 'form')[0];
      const findDateInput = (tree) => {
        const field = collectTreeNodes(tree, (n) => typeof n.type === 'function' && n.props?.id === 'admin-edit-expiry')[0];
        assert.ok(field, 'expected admin-edit-expiry FormField');
        return field.props.children({ id: 'admin-edit-expiry' });
      };
      return { render, findForm, findDateInput, patches, getSavedCount: () => savedCount };
    };
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    const permanentUser = {
      ...makeAdminUser('u-perm', 'perm@example.com'),
      groupExpiresAt: '9999-12-31T00:00:00.000Z',
    };
    const mNoop = mountEditUserModal(permanentUser);
    const noopTree = mNoop.render();
    mNoop.findForm(noopTree).props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(mNoop.patches, [], 'unchanged permanent-expiry user emits zero PATCH');
    assert.equal(mNoop.getSavedCount(), 1, 'no-op save calls onSaved directly');

    const mRole = mountEditUserModal(permanentUser);
    const roleTree1 = mRole.render();
    const adminRadio = collectTreeNodes(roleTree1, (n) => n.type === 'input' && n.props?.name === 'admin-edit-role')[1];
    assert.ok(adminRadio, 'expected admin role radio');
    adminRadio.props.onChange();
    const roleTree2 = mRole.render();
    mRole.findForm(roleTree2).props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(mRole.patches, [{ userId: 'u-perm', patch: { role: 'admin' } }], 'role-only edit omits groupExpiresAt');
    assert.equal(mRole.getSavedCount(), 1);

    const mSetDate = mountEditUserModal(permanentUser);
    const dateTree1 = mSetDate.render();
    mSetDate.findDateInput(dateTree1).props.onChange({ target: { value: '2027-06-15' } });
    const dateTree2 = mSetDate.render();
    mSetDate.findForm(dateTree2).props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(mSetDate.patches, [{ userId: 'u-perm', patch: { groupExpiresAt: '2027-06-15T00:00:00.000Z' } }]);
    assert.equal(mSetDate.getSavedCount(), 1);

    const finiteUser = {
      ...makeAdminUser('u-fin', 'fin@example.com'),
      groupExpiresAt: '2027-06-15T00:00:00.000Z',
    };
    const mClear = mountEditUserModal(finiteUser);
    const clearTree1 = mClear.render();
    mClear.findDateInput(clearTree1).props.onChange({ target: { value: '' } });
    const clearTree2 = mClear.render();
    mClear.findForm(clearTree2).props.onSubmit({ preventDefault() {} });
    await flush();
    assert.deepEqual(mClear.patches, [{ userId: 'u-fin', patch: { groupExpiresAt: null } }]);
    assert.equal(mClear.getSavedCount(), 1);
  });

  test('handleTableRowPointerClick delegates non-interactive cell clicks and ignores buttons and text selection', async () => {
    const { handleTableRowPointerClick } = await viteServer.ssrLoadModule('/src/web/components/AccessibleTable.tsx');
    const calls = [];
    const fakeRow = { getAttribute: (name) => (name === 'data-device-id' ? 'node-42' : null) };

    const cellTarget = {
      closest: (selector) => (selector === 'tr[data-device-id]' ? fakeRow : null),
    };
    handleTableRowPointerClick({ target: cellTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);

    const buttonTarget = {
      closest: (selector) => (selector.includes('button') ? {} : fakeRow),
    };
    handleTableRowPointerClick({ target: buttonTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);

    handleTableRowPointerClick({ target: cellTarget }, (id) => calls.push(id), () => 'selected text');
    assert.deepEqual(calls, ['node-42']);

    const outsideTarget = { closest: () => null };
    handleTableRowPointerClick({ target: outsideTarget }, (id) => calls.push(id), () => '');
    assert.deepEqual(calls, ['node-42']);

    for (const modifier of ['ctrlKey', 'metaKey', 'shiftKey', 'altKey']) {
      const modifierCalls = [];
      handleTableRowPointerClick({ target: cellTarget, [modifier]: true }, (id) => modifierCalls.push(id), () => '');
      assert.deepEqual(modifierCalls, [], `${modifier} click must not activate the row`);
    }
    for (const event of [{ defaultPrevented: true }, { button: 1 }, { button: 2 }]) {
      const blockedCalls = [];
      handleTableRowPointerClick({ target: cellTarget, ...event }, (id) => blockedCalls.push(id), () => '');
      assert.deepEqual(blockedCalls, [], 'default-prevented and non-primary clicks must not activate the row');
    }
  });

  test('global.css enforces .sr-only top/left guardrails, visually hidden thead, and no Safari-unsafe tr::after', () => {
    const css = fs.readFileSync(GLOBAL_CSS_PATH, 'utf8');

    // Every rule block with position: absolute and clip: must specify top: 0 and left: 0.
    const ruleBlocks = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)];
    const clipBlocks = ruleBlocks.filter(([, , body]) => /position:\s*absolute/.test(body) && /clip:\s*rect\(/.test(body));
    assert.ok(clipBlocks.length >= 4, 'expected .sr-only, .table-wrapper thead, .account-email, and .device-table thead clip rules');
    for (const [, selector, body] of clipBlocks) {
      assert.match(body, /top:\s*0\s*;/, `${selector.trim()} must set top: 0;`);
      assert.match(body, /left:\s*0\s*;/, `${selector.trim()} must set left: 0;`);
      assert.match(body, /clip-path:\s*inset\(50%\)\s*;/, `${selector.trim()} must set clip-path: inset(50%);`);
    }

    // No display: none on mobile account email or table headers.
    assert.doesNotMatch(css, /\.account-button\s+\.account-email\s*\{[^}]*display:\s*none/);
    assert.doesNotMatch(css, /\.table-wrapper\s+thead\s*\{[^}]*display:\s*none/);
    assert.doesNotMatch(css, /\.device-table\s+thead\s*\{[^}]*display:\s*none/);

    // No Safari-unsafe stretched ::after hit-target on device rows or row buttons.
    assert.doesNotMatch(css, /tr\.device-row\s*::?after/);
    assert.doesNotMatch(css, /\.row-trigger-btn\s*::?after/);

    // Mobile device cards are a two-column grid: no injected pseudo labels may
    // push the status/latency cell off the first-row baseline.
    assert.doesNotMatch(css, /\.device-table\s+td\[data-label\][^{]*::before/);
    assert.doesNotMatch(css, /\.conn-table\s+td\.device-cell-latency\[data-label\]\s*::before/);

    // Admin cards keep the card label plus the empty alternative text for screen readers.
    assert.match(css, /\.table-wrapper\s+td::before\s*\{[^}]*content:\s*attr\(data-label\)\s*\/[^}]*""/);

    // Admin user table container queries must independently enforce each scope and column count
    // across the 680/681, 820/821, and 1168/1169px boundaries without cross-block regex leakage.
    assertAdminTableContainerLayout(css);

    // Promoted h1 resets default margins.
    assert.match(css, /\.login-brand-title\s*\{[^}]*margin:\s*0\s*;/);
  });

  test('admin table @container layout assertion catches breakpoint, column-count, override, container-query, and cross-block regressions', () => {
    const css = fs.readFileSync(GLOBAL_CSS_PATH, 'utf8');
    const mutate = (pattern, replacement) => {
      const next = css.replace(pattern, replacement);
      assert.notEqual(next, css, `expected mutation pattern ${pattern} to match global.css`);
      return next;
    };

    // 1. Lowering the primary fold breakpoint to 1160px leaves 1168px unfolded (EN overflow).
    const loweredBreakpoint = mutate('@container (max-width: 1168px)', '@container (max-width: 1160px)');
    assert.throws(() => {
      assertAdminTableContainerLayout(loweredBreakpoint);
    }, /1168px/);

    // 2. Raising the primary fold breakpoint to 2000px folds the desktop table at 1169px.
    const raisedBreakpoint = mutate('@container (max-width: 1168px)', '@container (max-width: 2000px)');
    assert.throws(() => {
      assertAdminTableContainerLayout(raisedBreakpoint);
    }, /1169px/);

    // 3. Degrading the 4-column card grid to single-column (1fr or display: block).
    const singleTrack4Col = mutate(
      /(\.table-wrapper\s+tr\s*\{\s*display:\s*grid;\s*)grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/,
      '$1grid-template-columns: 1fr;',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(singleTrack4Col);
    }, /4-column/);
    const block4Col = mutate(
      /(\.table-wrapper\s+tr\s*\{\s*)display:\s*grid;\s*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\);/,
      '$1display: block;',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(block4Col);
    }, /card grid/);

    // 4. Removing the 820px (3-column) or 680px (single-column) container query overrides.
    const without820 = mutate(/@container\s*\(max-width:\s*820px\)\s*\{[\s\S]*?\n\}/, '');
    assert.throws(() => {
      assertAdminTableContainerLayout(without820);
    }, /820px|@container scopes/);
    const without680 = mutate(/@container\s*\(max-width:\s*680px\)\s*\{[\s\S]*?\n\}/, '');
    assert.throws(() => {
      assertAdminTableContainerLayout(without680);
    }, /680px|@container scopes/);
    const without820And680 = without820.replace(/@container\s*\(max-width:\s*680px\)\s*\{[\s\S]*?\n\}/, '');
    assert.notEqual(without820And680, without820, 'expected 680px @container block to be removed');
    assert.throws(() => {
      assertAdminTableContainerLayout(without820And680);
    }, /820px|680px|@container scopes/);

    // 5. Inserting an unrelated 1168px @container block while reverting the real table fold to 680px.
    const spoofed = mutate(
      '@container (max-width: 1168px)',
      '@container (max-width: 1168px) {\n  .unrelated-scope { color: inherit; }\n}\n@container (max-width: 680px)',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(spoofed);
    }, /1168px/);

    // 6. Valid CSS track lists whose actual column count differs from 3 (extra track, multi-track repeat, or undetermined repeat).
    const repeatWithExtraTrack = mutate(
      'grid-template-columns: repeat(3, minmax(0, 1fr));',
      'grid-template-columns: repeat(3, minmax(0, 1fr)) 1fr;',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(repeatWithExtraTrack);
    }, /3-column/);
    const repeatMultiTrack = mutate(
      'grid-template-columns: repeat(3, minmax(0, 1fr));',
      'grid-template-columns: repeat(3, 1fr 1fr);',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(repeatMultiTrack);
    }, /3-column/);
    const repeatAutoFill = mutate(
      'grid-template-columns: repeat(3, minmax(0, 1fr));',
      'grid-template-columns: repeat(auto-fill, minmax(120px, 1fr));',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(repeatAutoFill);
    }, /3-column/);

    // 7. Disabling size container queries on .table-wrapper or targeting an unmatched container name.
    const withoutContainerType = mutate(
      /(\.table-wrapper\s*\{[^}]*?)container-type:\s*inline-size;\s*/,
      '$1',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(withoutContainerType);
    }, /container-type/);
    const unmatchedNamedQuery = mutate(
      '@container (max-width: 820px)',
      '@container admin (max-width: 820px)',
    );
    assert.throws(() => {
      assertAdminTableContainerLayout(unmatchedNamedQuery);
    }, /@container scopes|3-column/);
  });

  test('rendered NetworkView and DeviceDetail .device-table markup matches mobile grid-shrink and wrap CSS rules', async () => {
    const { NetworkView } = await viteServer.ssrLoadModule('/src/web/components/NetworkView.tsx');
    const { DeviceDetail } = await viteServer.ssrLoadModule('/src/web/components/DeviceDetail.tsx');
    const state = createInitialState();
    const topology = makeTopology();
    const network = makeNetwork();

    const networkHtml = renderToStaticMarkup(
      React.createElement(NetworkView, {
        t,
        locale: 'en',
        network,
        topology,
        isAdmin: true,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onCopyField: () => {},
        onMemberAction: () => {},
        onRenameMember: () => {},
        onRemoveMember: () => {},
        onUpdateNetwork: async () => {},
        onRotateInvite: async () => {},
        onDeleteNetwork: async () => {},
        onOpenAdminGateway: () => {},
      }),
    );

    const detailHtml = renderToStaticMarkup(
      React.createElement(DeviceDetail, {
        t,
        locale: 'en',
        topology,
        member: topology.members[0],
        isAdmin: true,
        ui: state.ui,
        onUi: () => {},
        busy: false,
        onBack: () => {},
        onSelectDevice: () => {},
        onMemberAction: () => {},
        onRenameMember: () => {},
        onRemoveMember: () => {},
        onCopyField: () => {},
        onEditSubdomain: () => {},
        onMintPwaGrant: async () => ({ url: '', expiresAt: 0 }),
        onOpenAdminGateway: () => {},
      }),
    );

    // Verify both real components render the exact class hierarchy targeted by mobile CSS.
    for (const [label, html] of [
      ['NetworkView', networkHtml],
      ['DeviceDetail', detailHtml],
    ]) {
      requireTag(html, 'table', { classes: ['device-table'], role: 'table' });
      requireTag(html, 'tr', { classes: ['device-row'], role: 'row' });
      requireTag(html, 'td', { classes: ['device-cell-name'], role: 'cell' });
      assert.ok(
        tagsWithClass(html, 'span', 'device-name').length > 0,
        `${label} must render <span class="device-name"> inside .device-table`,
      );
    }

    const css = fs.readFileSync(GLOBAL_CSS_PATH, 'utf8');
    const mobileIdx = css.indexOf('@media (max-width: 767px)');
    assert.ok(mobileIdx >= 0, 'expected @media (max-width: 767px) block in global.css');
    const mobileCss = css.slice(mobileIdx);

    const rowMatch = mobileCss.match(/\.device-table\s+tr\.device-row\s*\{([^}]+)\}/);
    assert.ok(rowMatch, 'expected mobile .device-table tr.device-row rule');
    assert.match(rowMatch[1], /grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto;/);

    const tdMatch = mobileCss.match(/\.device-table\s+td\s*\{([^}]+)\}/);
    assert.ok(tdMatch, 'expected mobile .device-table td rule');
    assert.match(tdMatch[1], /min-width:\s*0;/);
    assert.match(tdMatch[1], /overflow-wrap:\s*anywhere;/);

    const deviceNameCell = mobileCss.match(/\.device-table\s+td\.device-cell-name\s*\{([^}]+)\}/);
    assert.ok(deviceNameCell, 'expected mobile .device-table td.device-cell-name rule');
    assert.match(deviceNameCell[1], /min-width:\s*0;/);
    assert.match(deviceNameCell[1], /overflow-wrap:\s*anywhere;/);

    const deviceNameText = mobileCss.match(/\.device-table\s+\.device-name\s*\{([^}]+)\}/);
    assert.ok(deviceNameText, 'expected mobile .device-table .device-name rule');
    assert.match(deviceNameText[1], /min-width:\s*0;/);
    assert.match(deviceNameText[1], /max-width:\s*100%;/);
    assert.match(deviceNameText[1], /overflow-wrap:\s*anywhere;/);
  });

  test('source components contain zero p.section-title and zero interactive attributes on <tr> in device tables', () => {
    const compDir = path.join(WEB_ROOT, 'components');
    const componentFiles = fs.readdirSync(compDir);
    const helperSrc = fs.readFileSync(path.join(compDir, 'AccessibleTable.tsx'), 'utf8');
    assert.match(helperSrc, /export function handleTableRowPointerClick/, 'row click delegation stays in its own export');
    assert.doesNotMatch(helperSrc, /ACCESSIBLE_TABLE_ROLES/, 'the shared role table is gone; roles are literal on native tags');
    assert.doesNotMatch(helperSrc, /export function Accessible/, 'the six thin JSX table wrappers are removed');
    for (const file of componentFiles) {
      if (!file.endsWith('.tsx')) continue;
      const src = fs.readFileSync(path.join(compDir, file), 'utf8');
      assert.doesNotMatch(src, /<p[^>]*className="[^"]*section-title/, `${file} must not use <p className="section-title">`);
      assert.doesNotMatch(src, /<Accessible(?:Table|Thead|Tbody|Tr|Th|Td)\b/, `${file} must use native table tags`);
    }
    for (const file of ['NetworkView.tsx', 'DeviceDetail.tsx', 'AdminUsersGroups.tsx']) {
      const src = fs.readFileSync(path.join(compDir, file), 'utf8');
      const trTags = [...src.matchAll(/<tr\b([^>]*)>/gs)];
      assert.ok(trTags.length > 0, `${file} should render table rows`);
      for (const [, attrs] of trTags) {
        assert.doesNotMatch(attrs, /\b(tabIndex|onClick|onKeyDown)\s*=/, `${file} row must not attach interactive handlers directly to <tr>`);
        assert.match(attrs, /role="row"/, `${file} rows must declare role="row"`);
      }
      for (const [, attrs] of [...src.matchAll(/<table\b([^>]*)>/gs)]) {
        assert.match(attrs, /role="table"/, `${file} must mark native <table> with role="table"`);
      }
    }
  });
});
