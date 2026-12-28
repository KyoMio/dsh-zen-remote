#!/usr/bin/env node
// Contract guardrail L1: extract the real DSH host UI surface and statically
// evaluate the plugin client against it. Two extraction modes share this file:
// an Electron-as-Node scan of the installed app.asar, or the checked-in
// snapshot cross-checked against node_modules.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const SNAPSHOT_RELATIVE_PATH = join('test', 'fixtures', 'dsh-host-surface.json');

export const HOST_PACKAGES = [
  'dsh-client-ui-session-panel',
  'dsh-client-ui-subagent',
  'dsh-client-ui-jobs',
  'dsh-client-ui-conversation',
  'dsh-client-ui-layout',
  'dsh-client-ui-sidebar',
  'dsh-client-ui-sidebar-right',
  'dsh-client-ui-sidebar-files',
  'dsh-client-ui-sidebar-documentpreview',
  'dsh-client-ui-chat',
  'dsh-client-ui-model-selection',
  'dsh-client-ui-permission-presets',
  'dsh-client-ui-context-menu',
  'dsh-client-ui-deliverables',
  'dsh-client-ui-workspace',
  'dsh-client-ui-plugin-manager',
  'dsh-client-ui-settings',
  'dsh-client-ui-settings-general',
  'dsh-client-ui-settings-account',
  'dsh-client-ui-settings-models',
  'dsh-client-ui-renderer',
  'dsh-client-ui-primitives',
  'dsh-client-ui-session-status',
  'dsh-client-ui-theme',
  'dsh-client-ui-user-questions',
  'dsh-client-ui-open-in-app',
  'dsh-client-ui-goal',
  'dsh-client-ui-exec-host',
  'dsh-client-ui-schedule',
  'dsh-session-auto-resume',
  'dsh-session-log-export',
];

export const CORE_SLOTS = [
  'deliverables.file.actions',
  'sidebar.right.tab.document.actions',
  'sidebar.footer.action',
  'conversation.session.header.actions',
  'conversation.session.header.utilities',
  'conversation.input.left',
  'conversation.input.dock',
  'shell.overlay',
  'sidebar.workspaces.session.menu.item',
  'plugins.row.config',
  'plugins.bundle.config',
];

const SEAM_IDS = [
  'SP-TOGGLE',
  'HDR-ACTIVITY-BRIDGE',
  'CMP-MODEL-MENU',
  'HDR-POPOVER',
  'CMP-PERM-SHEET',
  'REMOTE-EXPORT',
  'WELCOME-NOTICE',
  'CHAT-TURNFOLD-RUNNING',
  'AUTO-RESUME-CARD',
  'CHAT-CONTENT-HOVER',
  'HOME-SETTINGS',
  'HOME-ZINDEX',
  'CMP-INPUT',
  'CORE-SLOTS',
  'REMOTE-WS-MEDIATION',
  'REMOTE-CHECK-RESOURCES',
];

const LOCAL_ASAR = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar';
const LOCAL_ELECTRON = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function readTextSafe(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJsonSafe(file) {
  const text = readTextSafe(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function walkFiles(root, visit) {
  if (!existsSync(root)) return;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (!isDir && !isFile) {
        try {
          const info = statSync(full);
          isDir = info.isDirectory();
          isFile = info.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) stack.push(full);
      else if (isFile) visit(full);
    }
  }
}

function stripComments(text) {
  let out = '';
  let i = 0;
  const stack = [{ kind: 'code', braces: 0 }];
  while (i < text.length) {
    const top = stack[stack.length - 1];
    const ch = text[i];
    if (top.kind === 'string') {
      out += ch;
      if (ch === '\\') {
        if (i + 1 < text.length) out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === top.quote) stack.pop();
      i += 1;
      continue;
    }
    if (top.kind === 'template') {
      if (ch === '\\') {
        out += ch;
        if (i + 1 < text.length) out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '`') {
        out += ch;
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        out += '${';
        stack.push({ kind: 'code', braces: 0 });
        i += 2;
        continue;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      out += ch;
      stack.push({ kind: 'string', quote: ch });
      i += 1;
      continue;
    }
    if (ch === '`') {
      out += ch;
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '{') top.braces += 1;
    if (ch === '}') {
      if (top.braces === 0 && stack.length > 1 && stack[stack.length - 2].kind === 'template') {
        stack.pop();
      } else if (top.braces > 0) {
        top.braces -= 1;
      }
    }
    out += ch;
    i += 1;
  }
  return out.replace(/\/\*[\s\S]*?\*\//g, '');
}

function findMatchingBrace(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (quote !== null) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractModuleCssClasses(text) {
  const clean = stripComments(text);
  const names = [];
  const pattern = /\.(-?[A-Za-z_][A-Za-z0-9_-]*)/g;
  for (const match of clean.matchAll(pattern)) names.push(`_${match[1]}`);
  return names;
}

function extractCompiledCssClassSuffixes(text) {
  const names = [];
  const marker = /([A-Za-z0-9_$]+_module_css_default)\s*=\s*\{/g;
  for (const match of text.matchAll(marker)) {
    const open = text.indexOf('{', match.index + match[0].length - 1);
    if (open < 0) continue;
    const close = findMatchingBrace(text, open);
    if (close < 0) continue;
    const block = text.slice(open + 1, close);
    for (const pair of block.matchAll(/"([A-Za-z_][A-Za-z0-9_-]*)"\s*:\s*`([^`]+)`/g)) {
      names.push(`_${pair[1]}`);
    }
  }
  return names;
}

function extractSlotNames(text) {
  const registered = [];
  const rendered = [];
  const registrationPattern = /\.slots\.register(?:Factory)?\s*\(/g;
  for (const match of text.matchAll(registrationPattern)) {
    const tail = text.slice(match.index, match.index + 900);
    const name = /\bname\s*:\s*['"`]([a-z][a-z0-9.-]+)['"`]/.exec(tail);
    if (name !== null) registered.push(name[1]);
  }
  const injectPattern = /\.slots\.inject\s*\(\s*['"`]([a-z][a-z0-9.-]+)['"`]/g;
  for (const match of text.matchAll(injectPattern)) registered.push(match[1]);
  const renderPattern = /render(?:Factory)?Slot\s*\(\s*['"`]([a-z][a-z0-9.-]+)['"`]/g;
  for (const match of text.matchAll(renderPattern)) rendered.push(match[1]);
  const childrenPattern = /\bchildren\s*:\s*\{/g;
  for (const match of text.matchAll(childrenPattern)) {
    const open = text.indexOf('{', match.index + match[0].length - 1);
    const close = findMatchingBrace(text, open);
    if (close < 0) continue;
    const block = text.slice(open + 1, close);
    for (const key of block.matchAll(/['"`]([a-z][a-z0-9.-]+)['"`]\s*:\s*\{/g)) {
      rendered.push(key[1]);
    }
  }
  return {
    registered: sortedUnique(registered),
    rendered: sortedUnique(rendered),
  };
}

function extractAttrValues(text) {
  const values = new Map();
  const add = (name, value) => {
    if (!values.has(name)) values.set(name, new Set());
    values.get(name).add(value);
  };
  for (const match of text.matchAll(/data-([a-z][a-z0-9-]*)\s*=\s*["'`]([^"'`]*)["'`]/g)) {
    add(`data-${match[1]}`, match[2]);
  }
  for (const match of text.matchAll(/["'`]data-([a-z][a-z0-9-]*)["'`]\s*:\s*["'`]([^"'`]*)["'`]/g)) {
    add(`data-${match[1]}`, match[2]);
  }
  const out = {};
  for (const name of [...values.keys()].sort()) {
    out[name] = [...values.get(name)].sort();
  }
  return out;
}

function hasDirectBodyPortal(text) {
  for (const match of text.matchAll(/createPortal/g)) {
    const start = match.index;
    const next = text.indexOf('createPortal', start + 1);
    const end = next === -1 ? start + 500 : Math.min(start + 500, next);
    const slice = text.slice(start, end);
    if (/createPortal\s*\)?\s*\([\s\S]{0,420}?document\.body/.test(slice)) return true;
  }
  return false;
}

function scanPackageDir(pkgDir, packageName) {
  const manifest = readJsonSafe(join(pkgDir, 'package.json')) ?? {};
  const sourceFiles = new Map();
  const moduleCssTexts = [];
  const sourceTexts = [];
  const compiledTexts = [];
  const skipCompiled = new Set([
    'client.excel.js',
    'client.pdf.js',
    'client.source-preview.js',
    'client.frontmatter-fields.js',
  ]);

  const srcDir = join(pkgDir, 'src');
  walkFiles(srcDir, (file) => {
    const base = file.split(sep).pop() ?? '';
    if (!/\.(?:ts|tsx|css)$/.test(base) || base.endsWith('.d.ts')) return;
    const text = readTextSafe(file);
    if (text === null) return;
    const rel = relative(pkgDir, file).split(sep).join('/');
    sourceFiles.set(rel, text);
    if (base.endsWith('.module.css')) moduleCssTexts.push(text);
    if (!base.endsWith('.css')) sourceTexts.push(text);
  });

  const libDir = join(pkgDir, 'lib');
  walkFiles(libDir, (file) => {
    const base = file.split(sep).pop() ?? '';
    if (!/^client.*\.js$/.test(base) || skipCompiled.has(base)) return;
    const text = readTextSafe(file);
    if (text !== null) compiledTexts.push(text);
  });

  const sourceRaw = sourceTexts.join('\n');
  const compiledRaw = compiledTexts.join('\n');
  const runtimeText = compiledRaw.length > 0 ? compiledRaw : stripComments(sourceRaw);
  const combinedText = runtimeText;

  const slots = extractSlotNames(combinedText);
  const dataAttrs = sortedUnique([...runtimeText.matchAll(/data-([a-z][a-z0-9-]*)/g)].map((m) => `data-${m[1]}`));
  const ariaAttrs = sortedUnique([...runtimeText.matchAll(/aria-([a-z][a-z0-9-]*)/g)].map((m) => `aria-${m[1]}`));
  const dataAttrValues = extractAttrValues(combinedText);
  const classSuffixes = sortedUnique([
    ...moduleCssTexts.flatMap(extractModuleCssClasses),
    ...extractCompiledCssClassSuffixes(runtimeText),
  ]);

  return {
    name: packageName,
    version: typeof manifest.version === 'string' ? manifest.version : 'unknown',
    slotsRegistered: slots.registered,
    slotsRendered: slots.rendered,
    dataAttrs,
    ariaAttrs,
    classSuffixes,
    usesDocumentPortal: /\buseDocumentPortal\b/.test(combinedText),
    usesDirectBodyPortal: hasDirectBodyPortal(combinedText),
    dataAttrValues,
    sourceFiles,
    combinedText,
  };
}

function findSourceFile(pkg, matcher) {
  for (const [rel, text] of pkg.sourceFiles.entries()) {
    if (matcher(rel, text)) return { rel, text: stripComments(text) };
  }
  return null;
}

function extractButtonClassSuffixes(text) {
  const out = [];
  for (const tag of text.matchAll(/<button\b[^>]*>/g)) {
    for (const cls of tag[0].matchAll(/css\.([A-Za-z0-9_]+)/g)) out.push(`_${cls[1]}`);
    for (const cls of tag[0].matchAll(/css\[['"]([^'"]+)['"]\]/g)) out.push(`_${cls[1]}`);
  }
  return sortedUnique(out);
}

function extractJsxTagWithAttr(text, attr) {
  const pattern = new RegExp(`<[A-Za-z][\\w.$-]*(?=[^>]*\\b${attr}\\b)[^>]*>`, 'g');
  const match = pattern.exec(text);
  return match === null ? null : match[0];
}

function extractWelcomeTitles(pkg) {
  const localeFile = findSourceFile(pkg, (rel) => rel.endsWith('/locales.ts'));
  if (localeFile === null) return [];
  const text = localeFile.text;
  const readLocale = (name) => {
    const match = new RegExp(`export\\s+const\\s+${name}\\b[^=]*=\\s*\\{`).exec(text);
    if (match === null) return [];
    const open = text.indexOf('{', match.index + match[0].length - 1);
    const close = findMatchingBrace(text, open);
    if (close < 0) return [];
    const block = text.slice(open + 1, close);
    const out = [];
    for (const entry of block.matchAll(/welcomeTitle\s*:\s*(['"])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
      out.push(entry[2]);
    }
    return out;
  };
  const titles = [...readLocale('en'), ...readLocale('zh')];
  if (titles.length > 0) return sortedUnique(titles);
  const fallback = [...text.matchAll(/welcomeTitle\s*:\s*(['"])(.*?)\1/g)].map((m) => m[2]);
  return sortedUnique(fallback);
}

function extractOverlayZIndex(pkg) {
  const cssFile = findSourceFile(pkg, (rel) => rel.endsWith('AppFrame.module.css'));
  if (cssFile !== null) {
    const rule = /\.overlayLayer\s*\{([^}]*)\}/.exec(cssFile.text);
    if (rule !== null) {
      const value = /z-index\s*:\s*(-?\d+(?:\.\d+)?)/.exec(rule[1]);
      if (value !== null) return Number(value[1]);
    }
  }
  const compiled = pkg.combinedText;
  const mapped = /\.([A-Za-z0-9_-]+_overlayLayer)\s*\{([^}]*)\}/.exec(compiled);
  if (mapped !== null) {
    const value = /z-index\s*:\s*(-?\d+(?:\.\d+)?)/.exec(mapped[2]);
    if (value !== null) return Number(value[1]);
  }
  const mapValue = /"overlayLayer"\s*:\s*`([^`]+)`/.exec(compiled);
  if (mapValue !== null) {
    const escaped = mapValue[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rule = new RegExp(`\\.${escaped}\\s*\\{([^}]*)\\}`).exec(compiled);
    if (rule !== null) {
      const value = /z-index\s*:\s*(-?\d+(?:\.\d+)?)/.exec(rule[1]);
      if (value !== null) return Number(value[1]);
    }
  }
  return null;
}

function extractSections(scanned) {
  const sections = [];
  const panel = scanned.get('dsh-client-ui-session-panel');
  if (panel !== undefined) {
    const env = /ENVIRONMENT_SECTION_ID\s*=\s*['"`]([^'"`]+)['"`]/.exec(panel.combinedText);
    if (env !== null) sections.push(env[1]);
  }
  for (const pkg of scanned.values()) {
    for (const match of pkg.combinedText.matchAll(/sessionPanelActivities\.register\s*\(\s*\{[\s\S]{0,500}?\bid\s*:\s*['"`]([^'"`]+)['"`]/g)) {
      sections.push(match[1]);
    }
    for (const match of pkg.combinedText.matchAll(/\.slots\.register\s*\(\s*\{[\s\S]{0,300}?\bname\s*:\s*['"`]conversation\.session\.panel\.section['"`][\s\S]{0,200}?\bid\s*:\s*['"`]([^'"`]+)['"`]/g)) {
      sections.push(match[1]);
    }
  }
  return sortedUnique(sections);
}

function buildSignals(scanned) {
  const sessionPanelPkg = scanned.get('dsh-client-ui-session-panel');
  const subagentPkg = scanned.get('dsh-client-ui-subagent');
  const jobsPkg = scanned.get('dsh-client-ui-jobs');
  const modelPkg = scanned.get('dsh-client-ui-model-selection');
  const permissionPkg = scanned.get('dsh-client-ui-permission-presets');
  const contextPkg = scanned.get('dsh-client-ui-context-menu');
  const openInAppPkg = scanned.get('dsh-client-ui-open-in-app');
  const workspacePkg = scanned.get('dsh-client-ui-workspace');
  const rendererPkg = scanned.get('dsh-client-ui-renderer');
  const settingsModelsPkg = scanned.get('dsh-client-ui-settings-models');
  const chatPkg = scanned.get('dsh-client-ui-chat');
  const layoutPkg = scanned.get('dsh-client-ui-layout');
  const pluginManagerPkg = scanned.get('dsh-client-ui-plugin-manager');
  const primitivesPkg = scanned.get('dsh-client-ui-primitives');
  const logExportPkg = scanned.get('dsh-session-log-export');

  const sessionPanelToggleFile = sessionPanelPkg === undefined
    ? null
    : findSourceFile(sessionPanelPkg, (rel) => rel.endsWith('SessionPanelToggle.tsx'));
  const sessionPanelFile = sessionPanelPkg === undefined
    ? null
    : findSourceFile(sessionPanelPkg, (rel) => rel.endsWith('/SessionPanel.tsx'));
  const sessionPanelHasToggle = sessionPanelPkg !== undefined
    && (sessionPanelPkg.dataAttrs.includes('data-session-panel-toggle') || sessionPanelPkg.combinedText.includes('data-session-panel-toggle'));
  const toggleSource = sessionPanelToggleFile?.text ?? sessionPanelPkg?.combinedText ?? '';
  const toggleOnClickReact = /data-session-panel-toggle[\s\S]{0,500}?onClick\s*(?:=|:)/.test(toggleSource)
    || /onClick\s*(?:=|:)[\s\S]{0,500}?data-session-panel-toggle/.test(toggleSource);
  const panelSource = sessionPanelFile?.text ?? sessionPanelPkg?.combinedText ?? '';
  const hasAsideAttr = /<aside\b[\s\S]{0,700}?data-session-panel(?:\s|=|>)/.test(panelSource)
    || /data-session-panel(?:\s|=|>)[\s\S]{0,700}?<aside\b/.test(panelSource);
  const activityAttrs = sessionPanelPkg === undefined
    ? []
    : sessionPanelPkg.dataAttrs.filter((attr) => attr.startsWith('data-activity-'));

  const subagentHeaderFile = subagentPkg === undefined
    ? null
    : findSourceFile(subagentPkg, (rel) => rel.endsWith('SubagentHeaderLineage.tsx'));
  const subagentHeaderSource = subagentHeaderFile?.text ?? subagentPkg?.combinedText ?? '';
  const subagentButtonSuffixes = extractButtonClassSuffixes(subagentHeaderSource);
  const subagentSlots = subagentPkg === undefined ? [] : subagentPkg.slotsRegistered;
  const hasLegacySubagentTrigger = subagentButtonSuffixes.includes('_trigger')
    || (subagentPkg?.combinedText ?? '').includes('conversation.session.header.actions');

  const jobsSlots = jobsPkg === undefined ? [] : jobsPkg.slotsRegistered;
  const jobsHasLegacyHeaderAction = jobsSlots.some((slot) => slot.startsWith('conversation.session.header.'))
    || /\bconversation\.session\.header\.(?:actions|utilities)\b/.test(jobsPkg?.combinedText ?? '');

  const modelMenuUsesDocumentPortal = modelPkg?.usesDocumentPortal === true;
  const modelMenuHasAttr = modelPkg?.dataAttrs.includes('data-model-menu') === true;
  const subagentPopoverUsesDocumentPortal = subagentPkg?.usesDocumentPortal === true;
  const subagentPopoverHasAttr = subagentPkg?.dataAttrs.includes('data-subagent-panel') === true;

  const permissionFile = permissionPkg === undefined
    ? null
    : findSourceFile(permissionPkg, (rel) => rel.endsWith('PermissionSelect.tsx'));
  const permissionSource = permissionFile?.text ?? permissionPkg?.combinedText ?? '';
  const permissionMenuUsesDocumentPortal = permissionPkg?.usesDocumentPortal === true;
  const permissionMenuUsesDirectBodyPortal = permissionPkg?.usesDirectBodyPortal === true
    || (/<Menu\b[\s\S]{0,700}?\bportal\b/.test(permissionSource)
      && primitivesPkg?.usesDirectBodyPortal === true);

  const contextViewFile = contextPkg === undefined
    ? null
    : findSourceFile(contextPkg, (rel) => rel.endsWith('View.tsx'));
  const contextButtonSource = contextPkg === undefined
    ? null
    : findSourceFile(contextPkg, (rel) => rel.endsWith('/Button.tsx'));
  const contextSource = contextButtonSource?.text ?? contextViewFile?.text ?? contextPkg?.combinedText ?? '';
  const contextTriggerAttr = contextPkg === undefined
    ? null
    : (contextPkg.dataAttrs.find((attr) => attr === 'data-context-menu-trigger')
      ?? contextPkg.dataAttrs.find((attr) => attr.endsWith('-trigger'))
      ?? null);
  const contextButtonFile = contextPkg === undefined
    ? null
    : findSourceFile(contextPkg, (rel) => rel.endsWith('/Button.tsx'));
  let contextButtonSuffixes = [];
  if (contextButtonFile !== null) {
    contextButtonSuffixes = sortedUnique([
      ...[...contextButtonFile.text.matchAll(/css\.([A-Za-z0-9_]+)/g)].map((m) => `_${m[1]}`),
      ...[...contextButtonFile.text.matchAll(/css\[['"]([^'"]+)['"]\]/g)].map((m) => `_${m[1]}`),
    ]);
  }
  if (contextButtonSuffixes.length === 0) contextButtonSuffixes = contextPkg?.classSuffixes ?? [];
  const contextUsesPortal = contextPkg?.usesDirectBodyPortal === true
    || /<Menu\b[\s\S]{0,800}?\bportal\b/.test(contextViewFile?.text ?? contextSource)
    || /portal\s*:\s*(?:!0|true)/.test(contextPkg?.combinedText ?? '')
    || /createPortal\s*\([\s\S]{0,300}?document\.body/.test(contextSource);
  const primitivesMenuFile = primitivesPkg === undefined
    ? null
    : findSourceFile(primitivesPkg, (rel) => rel.endsWith('/Menu.tsx'));
  const primitivesMenuRowFile = primitivesPkg === undefined
    ? null
    : findSourceFile(primitivesPkg, (rel) => rel.endsWith('/MenuRow.tsx'));
  const contextViewText = contextViewFile?.text ?? '';
  const rendersDataContextMenu = primitivesMenuFile !== null
    && /\bdata-context-menu\s*=/.test(primitivesMenuFile.text)
    && /<Menu\b[^>]*\bcontextual\b/.test(contextViewText);
  const rendersRoleSeparator = primitivesMenuRowFile !== null
    && /\brole\s*=\s*["']separator["']/.test(primitivesMenuRowFile.text)
    && /\bseparatorBefore\b/.test(contextViewText)
    && /\btype\s*:\s*["']separator["']/.test(contextViewText);

  const logExportFile = logExportPkg === undefined
    ? null
    : findSourceFile(logExportPkg, (rel) => rel.endsWith('/client/index.ts'));
  const logExportSource = logExportFile?.text ?? '';
  const hasLogExportAction = (actionId) => new RegExp(
    `\\{[^{}]*\\bid\\s*:\\s*['"]${actionId}['"][\\s\\S]{0,300}?\\brun\\s*:`,
  ).test(logExportSource);
  const hasCopyAction = hasLogExportAction('copy');
  const hasDownloadAction = hasLogExportAction('download');
  const hasFeedbackAction = hasLogExportAction('feedback');
  const feedbackSeparatorBefore = /\{[^{}]*\bid\s*:\s*['"]feedback['"][\s\S]{0,400}?\bseparatorBefore\s*:\s*true\b/.test(logExportSource);

  let slotItemValueMode = 'empty';
  if (rendererPkg !== undefined) {
    const values = [];
    for (const match of rendererPkg.combinedText.matchAll(/["'`]data-slot-item["'`]\s*:\s*([`'"])([\s\S]*?)\1/g)) {
      values.push(match[2]);
    }
    for (const [, sourceText] of rendererPkg.sourceFiles.entries()) {
      const clean = stripComments(sourceText);
      for (const match of clean.matchAll(/data-slot-item\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g)) {
        values.push(match[1] ?? match[2] ?? match[3] ?? '');
      }
    }
    if (values.length > 0 && values.some((value) => value.trim() !== '')) slotItemValueMode = 'valued';
  }

  const welcomeTitles = settingsModelsPkg === undefined ? [] : extractWelcomeTitles(settingsModelsPkg);
  const runningStatusFile = chatPkg === undefined
    ? null
    : findSourceFile(chatPkg, (rel) => rel.endsWith('RunningStatus.tsx'));
  const runningText = runningStatusFile?.text ?? chatPkg?.combinedText ?? '';
  const runningRootTag = extractJsxTagWithAttr(runningText, 'data-chat-running');
  const runningRootHasRoleStatus = runningRootTag !== null && /role\s*=\s*["'`]status["'`]/.test(runningRootTag);
  const runningRootHasDataChatRunning = chatPkg?.dataAttrs.includes('data-chat-running') === true;

  const overlayLayerZIndex = layoutPkg === undefined ? null : extractOverlayZIndex(layoutPkg);

  const turnTailFile = chatPkg === undefined
    ? null
    : findSourceFile(chatPkg, (rel) => rel.endsWith('TurnTailNodeView.tsx'));
  let hoverAttrs = [];
  if (turnTailFile !== null) {
    const rootTag = extractJsxTagWithAttr(turnTailFile.text, 'data-turn-tail');
    if (rootTag !== null) {
      hoverAttrs = sortedUnique([...rootTag.matchAll(/data-([a-z][a-z0-9-]*)/g)]
        .map((m) => `data-${m[1]}`)
        .filter((attr) => /hover|reveal/.test(attr)));
    }
  }
  if (hoverAttrs.length === 0 && chatPkg !== undefined) {
    hoverAttrs = chatPkg.dataAttrs.filter((attr) => /hover|reveal/.test(attr));
  }

  const pluginPageFile = pluginManagerPkg === undefined
    ? null
    : findSourceFile(pluginManagerPkg, (rel) => rel.endsWith('PluginManagerPage.tsx'));
  const pluginPageSource = pluginPageFile?.text ?? '';
  const rootAttrs = [];
  for (const tag of pluginPageSource.matchAll(/<[A-Za-z][^>]*className=\{css\.(?:page|pageBody)\}[^>]*>/g)) {
    for (const attr of tag[0].matchAll(/\bdata-[a-z][a-z0-9-]*/g)) rootAttrs.push(attr[0]);
  }
  const pluginDataAttrs = pluginManagerPkg?.dataAttrs ?? [];
  if (rootAttrs.length === 0) {
    for (const candidate of ['data-plugin-body', 'data-plugin-panel']) {
      if (pluginDataAttrs.includes(candidate)) rootAttrs.push(candidate);
    }
  }
  const rootDataAttrs = sortedUnique(rootAttrs);
  const cardAttr = pluginDataAttrs.includes('data-plugin-package')
    ? 'data-plugin-package'
    : pluginDataAttrs.includes('data-plugin-item') ? 'data-plugin-item' : null;
  const detailAttr = pluginDataAttrs.includes('data-plugin-detail')
    ? 'data-plugin-detail'
    : pluginDataAttrs.includes('data-plugin-item-detail') ? 'data-plugin-item-detail' : null;
  const configAttr = pluginDataAttrs.includes('data-plugin-config') ? 'data-plugin-config' : null;

  const sessionPanelIndexText = sessionPanelPkg === undefined
    ? ''
    : (findSourceFile(sessionPanelPkg, (rel) => rel.endsWith('/client/index.ts'))?.text ?? sessionPanelPkg.combinedText ?? '');
  const sessionPanelCallsCheckResources = /\bcheckResources\s*\(/.test(sessionPanelIndexText);
  const sessionPanelCallsUiWorkspaceEditProject = /\buiWorkspace\.editProject\s*\(/.test(sessionPanelIndexText);

  const contextIndexText = contextPkg === undefined
    ? ''
    : (findSourceFile(contextPkg, (rel) => rel.endsWith('/client/index.ts'))?.text ?? contextPkg.combinedText ?? '');
  const contextHasActiveTargetStore = extractContextMenuActiveTargetStore(contextIndexText);
  const primitivesCodeFiles = primitivesPkg === undefined
    ? []
    : [...primitivesPkg.sourceFiles.entries()].filter(([rel]) => /\.(?:tsx|jsx|ts|js)$/.test(rel));
  const hasJsxRenderedSubmenuLayoutProp = (text) =>
    /<[A-Za-z][^<>]*?\sdata-submenu-layout\s*=\s*(?:\{|["'])/.test(text);
  const hasCompiledSubmenuLayoutProp = (text) =>
    /[{,]\s*['"]data-submenu-layout['"]\s*:/.test(text);
  const primitivesHasSubmenuLayoutAttr = primitivesPkg !== undefined && (
    primitivesCodeFiles.length > 0
      ? primitivesCodeFiles.some(([, text]) => {
        const clean = stripComments(text);
        return hasJsxRenderedSubmenuLayoutProp(clean) || hasCompiledSubmenuLayoutProp(clean);
      })
      : hasCompiledSubmenuLayoutProp(stripComments(primitivesPkg.combinedText))
  );

  const openInAppIndexText = openInAppPkg === undefined
    ? ''
    : (findSourceFile(openInAppPkg, (rel) => rel.endsWith('/client/index.ts'))?.text ?? openInAppPkg.combinedText ?? '');
  const openInAppMenuText = openInAppPkg === undefined
    ? ''
    : (findSourceFile(openInAppPkg, (rel) => rel.endsWith('/client/context-menus.tsx'))?.text ?? openInAppPkg.combinedText ?? '');
  const openInAppHasFloatIcon = /['"]open-in-app\.float['"]\s*:\s*IconRightUpOutlineRegular\b/.test(openInAppIndexText)
    || /key\s*:\s*['"]open-in-app\.float['"][\s\S]{0,80}?IconRightUpOutlineRegular\b/.test(openInAppIndexText);
  const openInAppHasRevealIcon = /['"]open-in-app\.reveal['"]\s*:\s*IconFolderOpenOutlineRegular\b/.test(openInAppIndexText)
    || /key\s*:\s*['"]open-in-app\.reveal['"][\s\S]{0,80}?IconFolderOpenOutlineRegular\b/.test(openInAppIndexText);
  const openInAppHasCopyIcon = /['"]open-in-app\.copy['"]\s*:\s*IconCopyOutlineRegular\b/.test(openInAppIndexText)
    || /key\s*:\s*['"]open-in-app\.copy['"][\s\S]{0,80}?IconCopyOutlineRegular\b/.test(openInAppIndexText);
  const openInAppHasApplicationIcon = /key\s*:\s*['"]open-in-app\.application['"]/.test(openInAppIndexText)
    && /<img\b/.test(openInAppMenuText)
    && /\bIconRightUpOutlineRegular\b/.test(openInAppMenuText);
  const fileMenuStart = openInAppMenuText.search(/\bconst\s+fileMenu\s*=/);
  const fileMenuSlice = fileMenuStart >= 0 ? openInAppMenuText.slice(fileMenuStart, fileMenuStart + 2600) : '';
  const findQuotedToken = (text, token) => {
    const single = text.indexOf(`'${token}'`);
    if (single >= 0) return single;
    return text.indexOf(`"${token}"`);
  };
  const floatIdx = findQuotedToken(fileMenuSlice, 'open-in-app.float');
  const revealIdx = findQuotedToken(fileMenuSlice, 'open-in-app.reveal');
  const appIdx = findQuotedToken(fileMenuSlice, 'open-in-app.application');
  const fileFloatBeforeReveal = floatIdx >= 0 && revealIdx > floatIdx && appIdx > revealIdx;

  const workspaceIndexText = workspacePkg === undefined
    ? ''
    : (findSourceFile(workspacePkg, (rel) => rel.endsWith('/client/index.ts'))?.text ?? workspacePkg.combinedText ?? '');
  const workspaceNavText = workspacePkg === undefined
    ? ''
    : (findSourceFile(workspacePkg, (rel) => rel.endsWith('/client/navigation.ts'))?.text ?? '');
  const hasUiWorkspaceEditProject = workspaceNavText !== ''
    ? /\bclass\s+UiWorkspaceService\b[\s\S]*?\beditProject\s*\(/.test(workspaceNavText)
    : /\beditProject\s*\(/.test(workspacePkg?.combinedText ?? '');
  const hasWorkspaceMenuIcons = /['"]workspace\.rename['"]\s*:\s*IconEditOutlineRegular\b/.test(workspaceIndexText)
    && /['"]workspace\.delete['"]\s*:\s*IconTrashOutlineRegular\b/.test(workspaceIndexText)
    && /['"]workspace\.archive['"]\s*:\s*IconArchiveOutlineRegular\b/.test(workspaceIndexText);
  const workspaceHasProjectFolderAttr = workspacePkg?.dataAttrs.includes('data-project-folder') === true;
  const workspaceCallsCheckResources = /\bworkspaces\.checkResources\s*\(/.test(workspaceIndexText);

  return {
    sessionPanel: {
      hasToggleAttr: sessionPanelHasToggle,
      toggleOnClickReact,
      hasAsideAttr,
      sections: extractSections(scanned),
      activityAttrs,
      callsCheckResources: sessionPanelCallsCheckResources,
      callsUiWorkspaceEditProject: sessionPanelCallsUiWorkspaceEditProject,
    },
    subagentHeader: {
      slotsRegistered: subagentSlots,
      buttonClassSuffixes: subagentButtonSuffixes,
      hasLegacyTrigger: hasLegacySubagentTrigger,
    },
    jobsHeader: {
      slotsRegistered: jobsSlots,
      hasLegacyHeaderAction: jobsHasLegacyHeaderAction,
    },
    modelMenu: {
      usesDocumentPortal: modelMenuUsesDocumentPortal,
      hasDataModelMenuAttr: modelMenuHasAttr,
    },
    subagentPopover: {
      usesDocumentPortal: subagentPopoverUsesDocumentPortal,
      hasDataSubagentPanelAttr: subagentPopoverHasAttr,
    },
    permissionMenu: {
      usesDocumentPortal: permissionMenuUsesDocumentPortal,
      usesDirectBodyPortal: permissionMenuUsesDirectBodyPortal,
    },
    contextMenu: {
      triggerAttr: contextTriggerAttr,
      buttonClassSuffixes: contextButtonSuffixes,
      usesPortal: contextUsesPortal,
      rendersDataContextMenu,
      rendersRoleSeparator,
      hasActiveTargetStore: contextHasActiveTargetStore,
      hasSubmenuLayoutAttr: primitivesHasSubmenuLayoutAttr,
    },
    openInApp: {
      hasFloatIcon: openInAppHasFloatIcon,
      hasRevealIcon: openInAppHasRevealIcon,
      hasCopyIcon: openInAppHasCopyIcon,
      hasApplicationIcon: openInAppHasApplicationIcon,
      fileFloatBeforeReveal,
    },
    workspace: {
      hasUiWorkspaceEditProject,
      hasWorkspaceMenuIcons,
      hasProjectFolderAttr: workspaceHasProjectFolderAttr,
      callsCheckResources: workspaceCallsCheckResources,
    },
    sessionLogExport: {
      hasCopyAction,
      hasDownloadAction,
      hasFeedbackAction,
      feedbackSeparatorBefore,
    },
    renderer: {
      slotItemValueMode,
    },
    welcomeNotice: {
      titles: welcomeTitles,
    },
    runningStatus: {
      rootHasRoleStatus: runningRootHasRoleStatus,
      rootHasDataChatRunning: runningRootHasDataChatRunning,
    },
    appFrame: {
      overlayLayerZIndex,
    },
    turnTail: {
      hoverAttrs,
    },
    pluginManager: {
      rootDataAttrs,
      cardAttr,
      detailAttr,
      configAttr,
    },
  };
}

function serializePackage(pkg) {
  return {
    version: pkg.version,
    slotsRegistered: pkg.slotsRegistered,
    slotsRendered: pkg.slotsRendered,
    dataAttrs: pkg.dataAttrs,
    ariaAttrs: pkg.ariaAttrs,
    classSuffixes: pkg.classSuffixes,
    usesDocumentPortal: pkg.usesDocumentPortal,
    usesDirectBodyPortal: pkg.usesDirectBodyPortal,
    dataAttrValues: pkg.dataAttrValues,
  };
}

export function scanSurfaceFromRoot(rootDir, packageNames, source, dshVersion) {
  const scanned = new Map();
  for (const name of packageNames) {
    const pkgDir = join(rootDir, name);
    if (!existsSync(pkgDir)) continue;
    scanned.set(name, scanPackageDir(pkgDir, name));
  }
  const packages = {};
  for (const name of [...scanned.keys()].sort()) {
    packages[name] = serializePackage(scanned.get(name));
  }
  return {
    source,
    dshVersion,
    packages,
    signals: buildSignals(scanned),
  };
}

function scanAppAsarSurface(appAsarPath) {
  const rootDir = join(appAsarPath, 'dsh', 'node_modules', '@deepseek-ai');
  const appManifest = readJsonSafe(join(appAsarPath, 'package.json')) ?? {};
  const dshManifest = readJsonSafe(join(appAsarPath, 'dsh', 'package.json')) ?? {};
  const dshVersion = typeof appManifest.version === 'string'
    ? appManifest.version
    : typeof dshManifest.version === 'string' ? dshManifest.version : 'unknown';
  const surface = scanSurfaceFromRoot(rootDir, HOST_PACKAGES, 'app.asar', dshVersion);
  surface.packages = Object.fromEntries(Object.entries(surface.packages).sort(([a], [b]) => a.localeCompare(b)));
  return surface;
}

export function resolveLocalDshAppAsar() {
  const candidates = [];
  if (typeof process.env.DSH_APP_ASAR === 'string' && process.env.DSH_APP_ASAR.trim() !== '') {
    candidates.push(process.env.DSH_APP_ASAR.trim());
  }
  candidates.push(LOCAL_ASAR);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function resolveElectronBinary(appAsarPath) {
  const candidates = [];
  if (typeof process.env.DSH_ELECTRON_BIN === 'string' && process.env.DSH_ELECTRON_BIN.trim() !== '') {
    candidates.push(process.env.DSH_ELECTRON_BIN.trim());
  }
  if (appAsarPath.endsWith(join('Contents', 'Resources', 'app.asar'))) {
    const resourcesDir = dirname(appAsarPath);
    candidates.push(join(dirname(resourcesDir), 'MacOS', 'DeepSeek Harness'));
  }
  candidates.push(LOCAL_ELECTRON);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function extractViaElectron(appAsarPath) {
  const electron = resolveElectronBinary(appAsarPath);
  if (electron === null) return null;
  const stdout = execFileSync(electron, [SCRIPT_PATH, '--electron-scan-json', appAsarPath], {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 64 * 1024 * 1024,
    timeout: 15000,
  });
  return JSON.parse(stdout);
}

function readSnapshot(snapshotPath) {
  const text = readFileSync(snapshotPath, 'utf8');
  return JSON.parse(text);
}

function crossCheckSnapshot(snapshot, nodeModulesDir) {
  const localRoot = join(nodeModulesDir, '@deepseek-ai');
  if (!existsSync(localRoot)) {
    throw new Error(`snapshot cross-check failed: ${localRoot} does not exist`);
  }
  const installed = new Set();
  for (const entry of readdirSync(localRoot, { withFileTypes: true })) {
    if (!HOST_PACKAGES.includes(entry.name)) continue;
    try {
      if (statSync(join(localRoot, entry.name)).isDirectory()) installed.add(entry.name);
    } catch {
      // Ignore unreadable entries.
    }
  }
  if (installed.size === 0) {
    throw new Error(`snapshot cross-check failed: no host UI packages installed under ${localRoot}`);
  }
  const checks = [];
  const fail = (id, detail) => checks.push({ id, ok: false, detail });
  const pass = (id, detail) => checks.push({ id, ok: true, detail });
  const localScans = new Map();
  const scanLocal = (packageName) => {
    if (!localScans.has(packageName)) {
      localScans.set(packageName, scanPackageDir(join(localRoot, packageName), packageName));
    }
    return localScans.get(packageName);
  };

  if (installed.has('dsh-client-ui-layout')) {
    const localLayout = scanLocal('dsh-client-ui-layout');
    const localZ = extractOverlayZIndex(localLayout);
    const snapshotZ = snapshot.signals?.appFrame?.overlayLayerZIndex;
    if (localZ !== snapshotZ) fail('layout-overlay-z-index', `snapshot=${String(snapshotZ)} installed=${String(localZ)}`);
    else pass('layout-overlay-z-index', `overlayLayer z-index ${String(localZ)}`);
    const snapshotPkg = snapshot.packages?.['dsh-client-ui-layout'];
    const missingSlots = localLayout.slotsRendered.filter((slot) => !snapshotPkg?.slotsRendered?.includes(slot));
    if (snapshotPkg === undefined || missingSlots.length > 0) {
      fail('layout-slots', `snapshot misses rendered slots: ${missingSlots.join(', ')}`);
    } else {
      pass('layout-slots', `${localLayout.slotsRendered.length} rendered slots covered`);
    }
    const missingClasses = localLayout.classSuffixes.filter((suffix) => !snapshotPkg?.classSuffixes?.includes(suffix));
    if (missingClasses.length > 0) {
      fail('layout-classes', `snapshot misses class suffixes: ${missingClasses.join(', ')}`);
    } else {
      pass('layout-classes', `${localLayout.classSuffixes.length} class suffixes covered`);
    }
  }

  if (installed.has('dsh-client-ui-sidebar')) {
    const localSidebar = scanLocal('dsh-client-ui-sidebar');
    const snapshotPkg = snapshot.packages?.['dsh-client-ui-sidebar'];
    const hasLocalSettings = localSidebar.classSuffixes.includes('_settingsArea');
    const hasSnapshotSettings = snapshotPkg?.classSuffixes?.includes('_settingsArea') === true;
    if (hasLocalSettings !== hasSnapshotSettings || !hasLocalSettings) {
      fail('sidebar-settings-area', `installed=${String(hasLocalSettings)} snapshot=${String(hasSnapshotSettings)}`);
    } else {
      pass('sidebar-settings-area', '_settingsArea present in installed and snapshot classes');
    }
  }

  if (installed.has('dsh-client-ui-conversation')) {
    const localConversation = scanLocal('dsh-client-ui-conversation');
    const snapshotPkg = snapshot.packages?.['dsh-client-ui-conversation'];
    const hasLocalInput = localConversation.dataAttrs.includes('data-composer-input');
    const hasSnapshotInput = snapshotPkg?.dataAttrs?.includes('data-composer-input') === true;
    if (hasLocalInput !== hasSnapshotInput || !hasLocalInput) {
      fail('conversation-composer-input', `installed=${String(hasLocalInput)} snapshot=${String(hasSnapshotInput)}`);
    } else {
      pass('conversation-composer-input', 'data-composer-input present in installed and snapshot attrs');
    }
  }

  for (const packageName of ['dsh-client-ui-layout', 'dsh-client-ui-sidebar', 'dsh-client-ui-conversation']) {
    if (!installed.has(packageName)) continue;
    const localPkg = scanLocal(packageName);
    const snapshotPkg = snapshot.packages?.[packageName];
    const snapshotCore = CORE_SLOTS.filter((slot) => snapshotPkg?.slotsRendered?.includes(slot) === true);
    const installedCore = CORE_SLOTS.filter((slot) => localPkg.slotsRendered.includes(slot));
    const missingFromSnapshot = installedCore.filter((slot) => !snapshotCore.includes(slot));
    const missingFromInstalled = snapshotCore.filter((slot) => !installedCore.includes(slot));
    const id = `${packageName.replace(/^dsh-client-ui-/, '')}-core-slots`;
    if (missingFromSnapshot.length > 0 || missingFromInstalled.length > 0) {
      fail(
        id,
        `snapshot misses rendered core slots: ${missingFromSnapshot.join(', ') || 'none'}; installed misses rendered core slots: ${missingFromInstalled.join(', ') || 'none'}`,
      );
    } else {
      pass(id, `${installedCore.length} rendered core slots match`);
    }
  }

  if (installed.has('dsh-client-ui-renderer')) {
    const localRenderer = scanLocal('dsh-client-ui-renderer');
    const localValues = [];
    for (const match of localRenderer.combinedText.matchAll(/["'`]data-slot-item["'`]\s*:\s*([`'"])([\s\S]*?)\1/g)) {
      localValues.push(match[2]);
    }
    for (const [, sourceText] of localRenderer.sourceFiles.entries()) {
      for (const match of stripComments(sourceText).matchAll(/data-slot-item\s*=\s*(?:"([^"]*)"|'([^']*)'|\{([^}]*)\})/g)) {
        localValues.push(match[1] ?? match[2] ?? match[3] ?? '');
      }
    }
    const localMode = localValues.length > 0 && localValues.some((value) => value.trim() !== '') ? 'valued' : 'empty';
    const snapshotMode = snapshot.signals?.renderer?.slotItemValueMode;
    if (localMode !== snapshotMode) fail('renderer-slot-item-mode', `installed=${localMode} snapshot=${String(snapshotMode)}`);
    else pass('renderer-slot-item-mode', `slot item value mode ${localMode}`);
  }

  checks.sort((a, b) => a.id.localeCompare(b.id));
  const ok = checks.every((check) => check.ok);
  if (!ok) {
    const detail = checks.filter((check) => !check.ok).map((check) => `${check.id}: ${check.detail}`).join('; ');
    throw new Error(`snapshot cross-check failed against ${nodeModulesDir}: ${detail}`);
  }
  return {
    ok,
    nodeModulesDir,
    checkedPackages: [...installed].sort(),
    checks,
  };
}

export function extractDshHostSurface(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const snapshotPath = options.snapshotPath ?? join(repoRoot, SNAPSHOT_RELATIVE_PATH);
  const nodeModulesDir = options.nodeModulesDir ?? join(repoRoot, 'node_modules');
  const requireAppAsar = options.requireAppAsar === true;
  const appAsarPath = Object.hasOwn(options, 'appAsarPath')
    ? options.appAsarPath
    : resolveLocalDshAppAsar();
  if (typeof appAsarPath === 'string' && appAsarPath !== '') {
    if (!existsSync(appAsarPath)) {
      if (requireAppAsar) {
        throw new Error(`failed to extract DSH host surface: app.asar not found at ${appAsarPath}`);
      }
    } else {
      const surface = extractViaElectron(appAsarPath);
      if (surface !== null) return surface;
      if (requireAppAsar) {
        throw new Error(`failed to extract DSH host surface from ${appAsarPath}: Electron binary unavailable`);
      }
    }
  } else if (requireAppAsar) {
    throw new Error('failed to extract DSH host surface: requireAppAsar is set but no app.asar path is available');
  }
  const snapshot = readSnapshot(snapshotPath);
  const crossCheck = crossCheckSnapshot(snapshot, nodeModulesDir);
  return {
    ...snapshot,
    source: 'snapshot+node_modules',
    crossCheck,
  };
}

function readClientSourceRaw(repoRoot, relPath) {
  return readTextSafe(join(repoRoot, 'src', 'client', relPath)) ?? '';
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compatModuleKeyOf(specifier) {
  if (/(?:^|\/)host-contracts\.ts$/.test(specifier)) return 'host-contracts';
  if (/(?:^|\/)conversation-header\.ts$/.test(specifier)) return 'conversation-header';
  if (/(?:^|\/)composer-input\.ts$/.test(specifier)) return 'composer-input';
  return null;
}

function parseImportClause(clause, specifier, bindings) {
  const trimmed = clause.trim();
  if (trimmed.startsWith('type ')) return;
  const moduleKey = compatModuleKeyOf(specifier);
  if (moduleKey === null) return;
  const brace = /\{([\s\S]*)\}/.exec(trimmed);
  if (brace === null) return;
  for (const rawPart of brace[1].split(',')) {
    let part = rawPart.trim();
    if (part === '' || /^type\s/.test(part)) continue;
    part = part.replace(/^type\s+/, '');
    const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
    const importedName = asMatch === null ? part : asMatch[1];
    const alias = asMatch === null ? part : asMatch[2];
    if (/^[A-Za-z_$][\w$]*$/.test(importedName) && /^[A-Za-z_$][\w$]*$/.test(alias)) {
      bindings.set(alias, { moduleKey, importedName });
    }
  }
}

function removeImportStatements(text, bindings) {
  let out = '';
  let last = 0;
  const importPattern = /(^|\n)[ \t]*import\s+([\s\S]*?)\s+from\s+(['"])([^'"]+)\3[ \t]*;?/g;
  for (const match of text.matchAll(importPattern)) {
    out += text.slice(last, match.index + match[1].length);
    parseImportClause(match[2], match[4], bindings);
    last = match.index + match[0].length;
  }
  out += text.slice(last);
  out = out.replace(/(^|\n)[ \t]*import\s+(['"])([^'"]+)\2[ \t]*;?/g, '$1');
  return out;
}

function findTopLevelEquals(text, start) {
  const stack = [{ kind: 'code', parens: 0, brackets: 0, braces: 0 }];
  let i = start;
  while (i < text.length) {
    const top = stack[stack.length - 1];
    const ch = text[i];
    if (top.kind === 'string') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === top.quote) stack.pop();
      i += 1;
      continue;
    }
    if (top.kind === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        stack.push({ kind: 'code', parens: 0, brackets: 0, braces: 0 });
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      stack.push({ kind: 'string', quote: ch });
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '(') top.parens += 1;
    else if (ch === ')') top.parens = Math.max(0, top.parens - 1);
    else if (ch === '[') top.brackets += 1;
    else if (ch === ']') top.brackets = Math.max(0, top.brackets - 1);
    else if (ch === '{') top.braces += 1;
    else if (ch === '}') {
      if (top.braces === 0 && stack.length > 1 && stack[stack.length - 2].kind === 'template') {
        stack.pop();
        i += 1;
        continue;
      }
      if (top.braces > 0) top.braces -= 1;
    }
    const atTop = stack.length === 1 && top.parens === 0 && top.brackets === 0 && top.braces === 0;
    if (atTop && ch === '=' && text[i + 1] !== '>' && text[i + 1] !== '=') return i;
    i += 1;
  }
  return -1;
}

function scanDeclarationEnd(text, start) {
  const stack = [{ kind: 'code', parens: 0, brackets: 0, braces: 0 }];
  let i = start;
  while (i < text.length) {
    const top = stack[stack.length - 1];
    const ch = text[i];
    if (top.kind === 'string') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === top.quote) stack.pop();
      i += 1;
      continue;
    }
    if (top.kind === 'template') {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === '$' && text[i + 1] === '{') {
        stack.push({ kind: 'code', parens: 0, brackets: 0, braces: 0 });
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      stack.push({ kind: 'string', quote: ch });
      i += 1;
      continue;
    }
    if (ch === '`') {
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }
    if (ch === '(') top.parens += 1;
    else if (ch === ')') top.parens = Math.max(0, top.parens - 1);
    else if (ch === '[') top.brackets += 1;
    else if (ch === ']') top.brackets = Math.max(0, top.brackets - 1);
    else if (ch === '{') top.braces += 1;
    else if (ch === '}') {
      if (top.braces === 0 && stack.length > 1 && stack[stack.length - 2].kind === 'template') {
        stack.pop();
        i += 1;
        continue;
      }
      if (top.braces > 0) top.braces -= 1;
    }
    const atTop = stack.length === 1 && top.parens === 0 && top.brackets === 0 && top.braces === 0;
    if (atTop) {
      if (ch === ';') return i;
      if (ch === '\n') {
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j])) j += 1;
        const rest = text.slice(j);
        if (rest === '' || /^(?:export|const|function|type|interface|class|import|declare)\b/.test(rest)) return i;
      }
    }
    i += 1;
  }
  return text.length;
}

function decodeEscapedChar(ch) {
  if (ch === 'n') return '\n';
  if (ch === 'r') return '\r';
  if (ch === 't') return '\t';
  return ch;
}

function evaluateCompatExpression(source, env) {
  let i = 0;
  const len = source.length;
  const fail = () => {
    throw new Error('unsupported-compat-expression');
  };
  const skipWs = () => {
    while (i < len && /\s/.test(source[i])) i += 1;
  };
  const stringify = (value) => {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) return value.map((item) => stringify(item)).join(',');
    return fail();
  };
  let parseExpression;
  const parseString = (quote) => {
    i += 1;
    let out = '';
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 < len) out += decodeEscapedChar(source[i + 1]);
        i += 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        return out;
      }
      out += ch;
      i += 1;
    }
    return fail();
  };
  const parseTemplate = () => {
    i += 1;
    let out = '';
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        if (i + 1 < len) out += decodeEscapedChar(source[i + 1]);
        i += 2;
        continue;
      }
      if (ch === '`') {
        i += 1;
        return out;
      }
      if (ch === '$' && source[i + 1] === '{') {
        const openBrace = i + 1;
        const closeBrace = findMatchingBrace(source, openBrace);
        if (closeBrace < 0) return fail();
        const inner = source.slice(openBrace + 1, closeBrace);
        try {
          i = openBrace + 1;
          skipWs();
          const value = parseExpression();
          skipWs();
          if (i !== closeBrace) fail();
          out += stringify(value);
        } catch {
          out += `\${${inner}}`;
        }
        i = closeBrace + 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    return fail();
  };
  const parseArray = () => {
    i += 1;
    const values = [];
    skipWs();
    while (i < len && source[i] !== ']') {
      values.push(parseExpression());
      skipWs();
      if (source[i] === ',') {
        i += 1;
        skipWs();
        continue;
      }
      break;
    }
    if (source[i] !== ']') fail();
    i += 1;
    return values;
  };
  let parsePrimary;
  const parsePostfix = () => {
    let value = parsePrimary();
    while (true) {
      skipWs();
      if (source.startsWith('.join', i) && !/[A-Za-z0-9_$]/.test(source[i + 5] ?? '')) {
        i += 5;
        skipWs();
        if (source[i] !== '(') fail();
        i += 1;
        skipWs();
        let separator = ',';
        if (source[i] !== ')') {
          separator = stringify(parseExpression());
          skipWs();
        }
        if (source[i] !== ')') fail();
        i += 1;
        if (!Array.isArray(value)) fail();
        value = value.map((item) => stringify(item)).join(separator);
        continue;
      }
      break;
    }
    return value;
  };
  const parseAdditive = () => {
    let left = parsePostfix();
    while (true) {
      skipWs();
      if (source[i] === '+' && source[i + 1] !== '+' && source[i + 1] !== '=') {
        i += 1;
        const right = parsePostfix();
        left = stringify(left) + stringify(right);
        continue;
      }
      break;
    }
    return left;
  };
  parseExpression = () => parseAdditive();
  parsePrimary = () => {
    skipWs();
    const ch = source[i];
    if (ch === '"' || ch === "'") return parseString(ch);
    if (ch === '`') return parseTemplate();
    if (ch === '[') return parseArray();
    if (ch === '(') {
      i += 1;
      const value = parseExpression();
      skipWs();
      if (source[i] !== ')') fail();
      i += 1;
      return value;
    }
    if (ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) {
      const match = /^-?(?:\d+\.?\d*|\.\d+)/.exec(source.slice(i));
      if (match === null) fail();
      i += match[0].length;
      return Number(match[0]);
    }
    const identMatch = /^[A-Za-z_$][\w$]*/.exec(source.slice(i));
    if (identMatch !== null) {
      const name = identMatch[0];
      if (name === 'true') {
        i += 4;
        return true;
      }
      if (name === 'false') {
        i += 5;
        return false;
      }
      i += name.length;
      if (!env.has(name)) fail();
      return env.get(name);
    }
    return fail();
  };
  try {
    skipWs();
    const value = parseExpression();
    skipWs();
    const asMatch = /^as\s+const\b/.exec(source.slice(i));
    if (asMatch !== null) {
      i += asMatch[0].length;
      skipWs();
    }
    if (i !== len) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function formatCompatValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return `[${value.map((entry) => `'${String(entry).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`).join(', ')}]`;
  }
  return null;
}

function expandCompatTemplate(value, env) {
  if (Array.isArray(value)) return value.map((entry) => expandCompatTemplate(entry, env));
  if (typeof value !== 'string') return value;
  let out = value;
  for (let pass = 0; pass < 10; pass += 1) {
    const next = out.replace(/\$\{([A-Za-z_$][\w$]*)\}/g, (whole, name) => {
      if (!env.has(name)) return whole;
      const replacement = env.get(name);
      if (typeof replacement === 'string') return replacement;
      if (Array.isArray(replacement)) return replacement.map(String).join(',');
      return whole;
    });
    if (next === out) break;
    out = next;
  }
  return out;
}

function expandCompatEnvironment(env, exports) {
  for (let pass = 0; pass < 10; pass += 1) {
    let changed = false;
    for (const [name, value] of env.entries()) {
      const next = expandCompatTemplate(value, env);
      if (JSON.stringify(next) !== JSON.stringify(value)) {
        env.set(name, next);
        changed = true;
      }
    }
    for (const [name, value] of exports.entries()) {
      const next = expandCompatTemplate(value, env);
      if (JSON.stringify(next) !== JSON.stringify(value)) {
        exports.set(name, next);
        changed = true;
      }
    }
    if (!changed) break;
  }
}

function parseCompatModule(repoRoot, moduleKey, compatExports) {
  const clean = stripComments(readClientSourceRaw(repoRoot, `compat/${moduleKey}.ts`));
  if (clean.trim() === '') return new Map();
  const bindings = new Map();
  const body = removeImportStatements(clean, bindings);
  const env = new Map();
  for (const [alias, target] of bindings) {
    const targetExports = compatExports.get(target.moduleKey);
    if (targetExports !== undefined && targetExports.has(target.importedName)) {
      env.set(alias, targetExports.get(target.importedName));
    }
  }
  const exports = new Map();
  for (const match of body.matchAll(/\bexport\s+const\s+([A-Za-z_$][\w$]*)/g)) {
    const name = match[1];
    const nameEnd = match.index + match[0].length;
    const eqIndex = findTopLevelEquals(body, nameEnd);
    if (eqIndex < 0) continue;
    const endIndex = scanDeclarationEnd(body, eqIndex + 1);
    const expression = body.slice(eqIndex + 1, endIndex).trim();
    const value = evaluateCompatExpression(expression, env);
    if (value === undefined) continue;
    env.set(name, value);
    exports.set(name, value);
  }
  expandCompatEnvironment(env, exports);
  for (const match of body.matchAll(/\bexport\s+function\s+([A-Za-z_$][\w$]*)/g)) {
    const name = match[1];
    const openBrace = body.indexOf('{', match.index + match[0].length);
    if (openBrace < 0) continue;
    const closeBrace = findMatchingBrace(body, openBrace);
    if (closeBrace < 0) continue;
    const functionBody = body.slice(openBrace + 1, closeBrace);
    const returnMatch = /\breturn\s+([\s\S]*)$/.exec(functionBody);
    if (returnMatch === null) continue;
    let expression = returnMatch[1].trim();
    if (expression.endsWith(';')) expression = expression.slice(0, -1).trim();
    const value = evaluateCompatExpression(expression, env);
    if (value === undefined) continue;
    env.set(name, value);
    exports.set(name, value);
  }
  for (const match of body.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const rawPart of match[1].split(',')) {
      let part = rawPart.trim();
      if (part === '' || /^type\s/.test(part)) continue;
      part = part.replace(/^type\s+/, '');
      const asMatch = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      const localName = asMatch === null ? part : asMatch[1];
      const exportedName = asMatch === null ? part : asMatch[2];
      if (env.has(localName)) exports.set(exportedName, env.get(localName));
    }
  }
  expandCompatEnvironment(env, exports);
  return exports;
}

function loadCompatExports(repoRoot) {
  const exportsByModule = new Map();
  for (const moduleKey of ['conversation-header', 'composer-input', 'host-contracts']) {
    exportsByModule.set(moduleKey, parseCompatModule(repoRoot, moduleKey, exportsByModule));
  }
  return exportsByModule;
}

function createSourceReader(repoRoot) {
  const compatExports = loadCompatExports(repoRoot);
  return (relPath) => {
    const clean = stripComments(readClientSourceRaw(repoRoot, relPath));
    const bindings = new Map();
    let body = removeImportStatements(clean, bindings);
    for (const [alias, target] of bindings) {
      const targetExports = compatExports.get(target.moduleKey);
      if (targetExports === undefined || !targetExports.has(target.importedName)) continue;
      const formatted = formatCompatValue(targetExports.get(target.importedName));
      if (formatted === null) continue;
      const interpolationPattern = new RegExp(`\\$\\{\\s*${escapeRegExp(alias)}\\s*\\}`, 'g');
      body = body.replace(interpolationPattern, () => formatted);
      const aliasTest = new RegExp(`\\b${escapeRegExp(alias)}\\b`);
      if (!aliasTest.test(body)) continue;
      body = body.replace(new RegExp(aliasTest.source, 'g'), () => formatted);
    }
    return body;
  };
}

function hasPositiveAttr(text, attr) {
  let out = text;
  let previous;
  do {
    previous = out;
    out = out.replace(/:not\([^()]*\)/g, '');
  } while (out !== previous);
  return out.includes(attr);
}

function parseNoticeLabels(text) {
  const match = /NOTICE_LABELS\s*=\s*\[([\s\S]*?)\]/.exec(text);
  if (match === null) return [];
  const labels = [];
  for (const entry of match[1].matchAll(/(['"])((?:\\.|(?!\1)[\s\S])*?)\1/g)) {
    labels.push(entry[2]);
  }
  return labels;
}

function ruleZIndex(css, selectorPattern) {
  const re = new RegExp(`${selectorPattern}\\s*\\{([^}]*)\\}`, 'g');
  for (const rule of css.matchAll(re)) {
    const value = /z-index\s*:\s*(-?\d+(?:\.\d+)?)/.exec(rule[1]);
    if (value !== null) return Number(value[1]);
  }
  return null;
}

function hasAutoResumePluginCoverage(css) {
  if (!css.includes('data-plugin')) return false;
  for (const block of css.matchAll(/[^{}]+(?:\{[^}]*\})?/g)) {
    const text = block[0];
    if (!text.includes('data-plugin')) continue;
    if (text.includes('auto-resume')) return true;
    if (text.includes('data-slot-item') && !text.includes('experimental-inspector')) return true;
  }
  for (const match of css.matchAll(/\[data-plugin[^\]]*\]/g)) {
    if (/auto-resume/i.test(match[0])) return true;
  }
  return false;
}

function extractContextMenuActiveTargetStore(text) {
  if (typeof text !== 'string' || text === '') return false;
  const stores = new Map();
  for (const match of text.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*createSnapshotStore(?:<([^>]*)>)?\s*\(/g)) {
    stores.set(match[1], match[2] ?? null);
  }
  if (stores.size === 0) return false;
  for (const match of text.matchAll(/\bconst\s+contextMenus\b[^=]*=\s*\{/g)) {
    const open = text.indexOf('{', match.index + match[0].length - 1);
    if (open < 0) continue;
    const close = findMatchingBrace(text, open);
    if (close < 0) continue;
    const block = text.slice(open + 1, close);
    const activeBinding = /\bactive\s*:\s*([A-Za-z_$][\w$]*)\b/.exec(block);
    if (activeBinding === null) continue;
    const activeVar = activeBinding[1];
    if (!stores.has(activeVar)) continue;
    const typeArg = stores.get(activeVar);
    if (typeArg !== null && !/\bContextMenuTarget\b/.test(typeArg)) continue;
    const escapedVar = escapeRegExp(activeVar);
    const setsTarget = new RegExp(`\\b${escapedVar}\\.set\\(\\s*target\\s*\\)`).test(text);
    const setsNull = new RegExp(`\\b${escapedVar}\\.set\\(\\s*null\\s*\\)`).test(text);
    if (setsTarget && setsNull) return true;
  }
  return false;
}

function isModernDsh04Plus(version) {
  const match = /^(\d+)\.(\d+)/.exec(typeof version === 'string' ? version : '');
  if (match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || minor >= 4;
}

export function evaluateClientHostContracts(surface, repoRoot = DEFAULT_REPO_ROOT) {
  const failures = [];
  const fail = (seamId, hostPackage, message) => {
    failures.push({ seamId, severity: 'error', hostPackage, message });
  };
  const source = createSourceReader(repoRoot);
  const packages = surface?.packages ?? {};
  const signals = surface?.signals ?? {};
  const sessionPanel = signals.sessionPanel ?? {};
  const jobsHeader = signals.jobsHeader ?? {};
  const modelMenu = signals.modelMenu ?? {};
  const subagentPopover = signals.subagentPopover ?? {};
  const permissionMenu = signals.permissionMenu ?? {};
  const contextMenu = signals.contextMenu ?? {};
  const openInApp = signals.openInApp ?? {};
  const workspace = signals.workspace ?? {};
  const renderer = signals.renderer ?? {};
  const welcomeNotice = signals.welcomeNotice ?? {};
  const runningStatus = signals.runningStatus ?? {};
  const appFrame = signals.appFrame ?? {};
  const turnTail = signals.turnTail ?? {};
  const sessionPanelPkg = packages['dsh-client-ui-session-panel'] ?? {};
  const modelPkg = packages['dsh-client-ui-model-selection'] ?? {};
  const subagentPkg = packages['dsh-client-ui-subagent'] ?? {};
  const permissionPkg = packages['dsh-client-ui-permission-presets'] ?? {};
  const contextPkg = packages['dsh-client-ui-context-menu'] ?? {};
  const sidebarPkg = packages['dsh-client-ui-sidebar'] ?? {};
  const settingsGeneralPkg = packages['dsh-client-ui-settings-general'] ?? {};
  const conversationPkg = packages['dsh-client-ui-conversation'] ?? {};

  // 1. SP-TOGGLE & HDR-ACTIVITY-BRIDGE
  if (sessionPanel.hasToggleAttr !== true) {
    fail(
      'SP-TOGGLE',
      '@deepseek-ai/dsh-client-ui-session-panel',
      'host session panel no longer exposes [data-session-panel-toggle]',
    );
  } else if (jobsHeader.hasLegacyHeaderAction === false) {
    const headerSource = source('MobileSessionHeader.tsx');
    const bridgeSource = source('effects/session-panel-bridge.ts');
    const headerCallsBridge = /(^|[^.\w$])openSessionPanelSection\s*\(/.test(headerSource)
      && /\.openSessionPanelSection\s*\(/.test(headerSource);
    if (!headerCallsBridge) {
      fail(
        'SP-TOGGLE',
        '@deepseek-ai/dsh-client-ui-session-panel',
        'host migrated subagent/jobs triggers into the session panel but src/client/MobileSessionHeader.tsx does not call openSessionPanelSection()',
      );
      fail(
        'HDR-ACTIVITY-BRIDGE',
        '@deepseek-ai/dsh-client-ui-session-panel',
        'host migrated subagent/jobs triggers into the session panel but src/client/MobileSessionHeader.tsx does not call openSessionPanelSection()',
      );
    }
    const bridgeTokens = [
      '[data-session-panel-toggle]',
      '[data-session-panel]',
      'data-session-panel-section',
      'data-section-collapse',
      'reportContractDegraded(',
    ];
    const missingBridgeTokens = bridgeTokens.filter((token) => !bridgeSource.includes(token));
    if (missingBridgeTokens.length > 0) {
      const detail = `src/client/effects/session-panel-bridge.ts lacks ${missingBridgeTokens.join(', ')}`;
      fail('SP-TOGGLE', '@deepseek-ai/dsh-client-ui-session-panel', detail);
      fail('HDR-ACTIVITY-BRIDGE', '@deepseek-ai/dsh-client-ui-session-panel', detail);
    }
    const overlaySource = source('effects/native-trigger-overlay.ts');
    if (!hasPositiveAttr(overlaySource, 'data-session-panel-toggle')) {
      fail(
        'HDR-ACTIVITY-BRIDGE',
        '@deepseek-ai/dsh-client-ui-session-panel',
        'host migrated subagent/jobs triggers into the session panel but src/client/effects/native-trigger-overlay.ts still only looks for legacy header _trigger buttons',
      );
    }
  }

  // 2. CMP-MODEL-MENU
  if (modelMenu.usesDocumentPortal === true) {
    const composer = source('styles/composer.css.ts');
    const composerCoversPortal = composer.includes('[data-document-portal]')
      && composer.includes('[data-model-menu]')
      && (composer.includes('[data-chat-turn-spacer]') || composer.includes('_toBottomSlot'));
    if (!composerCoversPortal) {
      fail(
        'CMP-MODEL-MENU',
        '@deepseek-ai/dsh-client-ui-model-selection',
        'host model menu uses useDocumentPortal but src/client/styles/composer.css.ts must cover [data-document-portal] + [data-model-menu] while excluding [data-chat-turn-spacer] or covering _toBottomSlot',
      );
    }
    const keyboard = source('effects/keyboard-guard.ts');
    const keyboardCoversPortal = keyboard.includes('[data-document-portal]')
      && keyboard.includes('[data-model-menu]');
    if (!keyboardCoversPortal) {
      fail(
        'CMP-MODEL-MENU',
        '@deepseek-ai/dsh-client-ui-model-selection',
        'host model menu uses useDocumentPortal but src/client/effects/keyboard-guard.ts must cover [data-document-portal] + [data-model-menu]',
      );
    }
  }

  // 3. HDR-POPOVER
  if (subagentPopover.usesDocumentPortal === true) {
    const header = source('styles/header.css.ts');
    const coversPopoverPortal = header.includes('[data-document-portal]')
      && header.includes('[data-subagent-panel]');
    if (!coversPopoverPortal) {
      fail(
        'HDR-POPOVER',
        '@deepseek-ai/dsh-client-ui-subagent',
        'host subagent popover uses useDocumentPortal but src/client/styles/header.css.ts must use [data-document-portal] + [data-subagent-panel]',
      );
    }
  }

  // 4. CMP-PERM-SHEET
  if (permissionMenu.usesDocumentPortal === true) {
    const permissionSheet = source('effects/permission-sheet.ts');
    const directOnly = /body\s*>\s*div\[role\s*=\s*["']menu["']\]/.test(permissionSheet);
    const hasPortalSupport = permissionSheet.includes('data-document-portal');
    if (directOnly && !hasPortalSupport) {
      fail(
        'CMP-PERM-SHEET',
        '@deepseek-ai/dsh-client-ui-permission-presets',
        'host permission menu uses useDocumentPortal but src/client/effects/permission-sheet.ts still matches only direct body > div[role="menu"]',
      );
    }
    const composer = source('styles/composer.css.ts');
    const permSelectors = [...composer.matchAll(/([^{}]*data-zen-sheet\s*=\s*["']perm["'][^{}]*)\{/g)].map((m) => m[1]);
    const covered = permSelectors.some((selector) => {
      const direct = /body\s*>\s*div\[role\s*=\s*["']menu["']/.test(selector);
      return !direct || selector.includes('data-document-portal');
    });
    if (!covered) {
      fail(
        'CMP-PERM-SHEET',
        '@deepseek-ai/dsh-client-ui-permission-presets',
        'host permission menu uses useDocumentPortal but src/client/styles/composer.css.ts perm sheet selector only matches a direct body child',
      );
    }
  }

  // 5. REMOTE-EXPORT
  const remoteCss = source('styles/remote-session.css.ts');
  const remoteEffect = source('effects/remote-session.ts');
  const exportSignals = signals.sessionLogExport ?? {};
  const contextMenuRendersData = contextMenu.rendersDataContextMenu === true;
  const contextMenuRendersSeparator = contextMenu.rendersRoleSeparator === true;
  if (!contextMenuRendersData || !contextMenuRendersSeparator) {
    fail(
      'REMOTE-EXPORT',
      '@deepseek-ai/dsh-client-ui-context-menu',
      `host context menu must render [data-context-menu]=${String(contextMenuRendersData)} and role="separator" rows=${String(contextMenuRendersSeparator)}`,
    );
  }
  const exportMenuComplete = exportSignals.hasCopyAction === true
    && exportSignals.hasDownloadAction === true
    && exportSignals.feedbackSeparatorBefore === true;
  if (!exportMenuComplete) {
    fail(
      'REMOTE-EXPORT',
      '@deepseek-ai/dsh-session-log-export',
      `host session-log-export menu missing actions: copy=${String(exportSignals.hasCopyAction)} download=${String(exportSignals.hasDownloadAction)} feedbackSeparatorBefore=${String(exportSignals.feedbackSeparatorBefore)}`,
    );
  }
  const remoteCssWired = remoteCss.includes('[data-context-menu]')
    && remoteCss.includes('data-zen-remote-export-item')
    && /role\s*=\s*["']menuitem["']/.test(remoteCss);
  const remoteEffectWired = remoteEffect.includes('[data-context-menu]')
    && remoteEffect.includes('data-zen-remote-export-item')
    && remoteEffect.includes('contextMenu.icon')
    && remoteEffect.includes('dsh-session-log-export')
    && /role\s*=\s*["']separator["']/.test(remoteEffect);
  if (!remoteCssWired || !remoteEffectWired) {
    fail(
      'REMOTE-EXPORT',
      '@deepseek-ai/dsh-client-ui-context-menu',
      `client remote export wiring incomplete: remote-session.css=${String(remoteCssWired)} remote-session.ts=${String(remoteEffectWired)}`,
    );
  }
  const contextButtonSuffixes = contextMenu.buttonClassSuffixes ?? contextPkg.classSuffixes ?? [];
  const hasLegacyMoreButton = contextButtonSuffixes.includes('_moreButton')
    || (contextPkg.classSuffixes ?? []).includes('_moreButton');
  if (contextMenu.usesPortal === true && !hasLegacyMoreButton) {
    const coversNewContextMenu = remoteCss.includes('data-context-menu-trigger')
      || remoteCss.includes('_toolbar')
      || /data-document-portal[\s\S]{0,400}\[role\s*=\s*["']menu(?:item)?["']\]/.test(remoteCss)
      || (/\[data-context-menu[^\]]*\][\s\S]{0,300}\[role\s*=\s*["']menu(?:item)?["']\]/.test(remoteCss)
        && remoteEffect.includes('[data-context-menu]'));
    if (!coversNewContextMenu) {
      fail(
        'REMOTE-EXPORT',
        '@deepseek-ai/dsh-client-ui-context-menu',
        `host context menu has no _moreButton (buttons: ${(contextMenu.buttonClassSuffixes ?? []).join(', ') || 'none'}) and portals its menu, but src/client/styles/remote-session.css.ts only keeps the dead _moreButton ~ [role="menu"] rule`,
      );
    }
  }

  // 6. WELCOME-NOTICE
  const titles = Array.isArray(welcomeNotice.titles) ? welcomeNotice.titles : [];
  const noticeLabels = parseNoticeLabels(source('effects/welcome-notice.ts'));
  for (const title of titles) {
    if (!noticeLabels.includes(title)) {
      fail(
        'WELCOME-NOTICE',
        '@deepseek-ai/dsh-client-ui-settings-models',
        `host welcome notice title "${title}" is missing from NOTICE_LABELS in src/client/effects/welcome-notice.ts (has: ${noticeLabels.join(', ') || 'none'})`,
      );
    }
  }

  // 7. CHAT-TURNFOLD-RUNNING
  if (runningStatus.rootHasRoleStatus === false && runningStatus.rootHasDataChatRunning === true) {
    const turnFold = source('effects/turn-fold.ts');
    const missingTurnFoldTokens = ['data-chat-running', 'data-holding', 'conversation.chat.flow']
      .filter((token) => !turnFold.includes(token));
    if (missingTurnFoldTokens.length > 0) {
      fail(
        'CHAT-TURNFOLD-RUNNING',
        '@deepseek-ai/dsh-client-ui-chat',
        `host running status root carries [data-chat-running] (not role=status) but src/client/effects/turn-fold.ts lacks ${missingTurnFoldTokens.join(', ')}`,
      );
    }
  }

  // 8. AUTO-RESUME-CARD
  if (renderer.slotItemValueMode === 'empty') {
    const misc = source('styles/misc.css.ts');
    const homeScopedAutoResume = /\[data-mobile-nav\s*=\s*["']home["']\]\s*\[data-view\s*=\s*["']home["']\][^\n{]*auto-resume/.test(misc);
    if (!hasAutoResumePluginCoverage(misc) || !homeScopedAutoResume) {
      fail(
        'AUTO-RESUME-CARD',
        '@deepseek-ai/dsh-client-ui-renderer',
        'host list slot items have empty [data-slot-item] values (plugin marker lives on [data-plugin]) but src/client/styles/misc.css.ts must cover the auto-resume plugin selector scoped to [data-mobile-nav="home"][data-view="home"]',
      );
    }
  }

  // 9. CHAT-CONTENT-HOVER
  const hoverAttrs = Array.isArray(turnTail.hoverAttrs) ? turnTail.hoverAttrs : [];
  if (hoverAttrs.includes('data-actions-reveal')) {
    const content = source('styles/content.css.ts');
    if (!content.includes('data-actions-reveal')) {
      fail(
        'CHAT-CONTENT-HOVER',
        '@deepseek-ai/dsh-client-ui-chat',
        'host turn-tail hover gate uses [data-actions-reveal] but src/client/styles/content.css.ts has no rule covering it',
      );
    }
  }

  // 10. HOME-SETTINGS
  const sidebarHasSettingsArea = (sidebarPkg.classSuffixes ?? []).includes('_settingsArea');
  const settingsModalValues = settingsGeneralPkg.dataAttrValues?.['data-shortcut-modal'] ?? [];
  const settingsGeneralHasModal = (settingsGeneralPkg.dataAttrs ?? []).includes('data-shortcut-modal')
    && settingsModalValues.includes('settings');
  if (!sidebarHasSettingsArea) {
    fail(
      'HOME-SETTINGS',
      '@deepseek-ai/dsh-client-ui-sidebar',
      'host sidebar no longer exposes class suffix _settingsArea for the home settings shortcut',
    );
  }
  if (!settingsGeneralHasModal) {
    fail(
      'HOME-SETTINGS',
      '@deepseek-ai/dsh-client-ui-settings-general',
      'host settings-general no longer renders [data-shortcut-modal="settings"]',
    );
  }
  const mobileHomeSource = source('MobileHome.tsx');
  const mobileHomeMissing = [];
  if (!mobileHomeSource.includes('[data-shortcut-modal="settings"]')) {
    mobileHomeMissing.push('[data-shortcut-modal="settings"]');
  }
  if (/\?\?\s*items\s*\[\s*0\s*\]/.test(mobileHomeSource)) {
    mobileHomeMissing.push('bare ?? items[0]');
  }
  if (!mobileHomeSource.includes("reportContractDegraded('HOME-SETTINGS'")) {
    mobileHomeMissing.push("reportContractDegraded('HOME-SETTINGS'");
  }
  if (mobileHomeMissing.length > 0) {
    fail(
      'HOME-SETTINGS',
      '@deepseek-ai/dsh-client-ui-settings-general',
      `src/client/MobileHome.tsx settings wiring incomplete: ${mobileHomeMissing.join(', ')}`,
    );
  }

  // 11. HOME-ZINDEX
  const homeCss = source('styles/home.css.ts');
  const headerCss = source('styles/header.css.ts');
  const homeZ = ruleZIndex(homeCss, '\\[data-mobile-nav="home"\\]');
  const capZ = ruleZIndex(headerCss, '\\[data-mobile-nav="status-bar-cap"\\]');
  const overlayZ = appFrame.overlayLayerZIndex;
  if (typeof overlayZ !== 'number' || homeZ === null || capZ === null || !(overlayZ < homeZ && homeZ < capZ)) {
    fail(
      'HOME-ZINDEX',
      '@deepseek-ai/dsh-client-ui-layout',
      `expected overlayLayer (${String(overlayZ)}) < MobileHome (${String(homeZ)}) < status-bar-cap (${String(capZ)})`,
    );
  }

  // 12. CMP-INPUT
  const conversationHasInput = (conversationPkg.dataAttrs ?? []).includes('data-composer-input');
  const composerInputSource = source('compat/composer-input.ts');
  if (!conversationHasInput) {
    fail(
      'CMP-INPUT',
      '@deepseek-ai/dsh-client-ui-conversation',
      'host conversation package no longer exposes [data-composer-input]',
    );
  }
  if (!composerInputSource.includes('data-composer-input')) {
    fail(
      'CMP-INPUT',
      '@deepseek-ai/dsh-client-ui-conversation',
      'src/client/compat/composer-input.ts no longer locates [data-composer-input]',
    );
  }

  // 13. CORE-SLOTS
  const hostRenderedSlots = new Set();
  for (const pkg of Object.values(packages)) {
    if (Array.isArray(pkg.slotsRendered)) for (const slot of pkg.slotsRendered) hostRenderedSlots.add(slot);
  }
  for (const slot of CORE_SLOTS) {
    if (!hostRenderedSlots.has(slot)) {
      fail(
        'CORE-SLOTS',
        '@deepseek-ai/dsh-client-ui-renderer',
        `core slot "${slot}" is absent from every host package's slotsRendered`,
      );
    }
  }

  const expectModernWsMediation = isModernDsh04Plus(surface?.dshVersion)
    || contextMenu.hasActiveTargetStore === true
    || openInApp.hasFloatIcon === true
    || openInApp.hasRevealIcon === true
    || openInApp.hasCopyIcon === true
    || openInApp.hasApplicationIcon === true
    || openInApp.fileFloatBeforeReveal === true
    || workspace.hasUiWorkspaceEditProject === true
    || workspace.hasWorkspaceMenuIcons === true;
  const clientEntrySource = source('index.tsx');
  if (expectModernWsMediation) {
    if (contextMenu.hasActiveTargetStore !== true) {
      fail(
        'REMOTE-WS-MEDIATION',
        '@deepseek-ai/dsh-client-ui-context-menu',
        'host context menu service no longer exposes the active target snapshot store',
      );
    }
    const missingOpenInAppSignals = [
      ['hasFloatIcon', openInApp.hasFloatIcon],
      ['hasRevealIcon', openInApp.hasRevealIcon],
      ['hasCopyIcon', openInApp.hasCopyIcon],
      ['hasApplicationIcon', openInApp.hasApplicationIcon],
      ['fileFloatBeforeReveal', openInApp.fileFloatBeforeReveal],
    ].filter(([, value]) => value !== true).map(([key, value]) => `${key}=${String(value)}`);
    if (missingOpenInAppSignals.length > 0) {
      fail(
        'REMOTE-WS-MEDIATION',
        '@deepseek-ai/dsh-client-ui-open-in-app',
        `host open-in-app context menu contract drifted: ${missingOpenInAppSignals.join(', ')}`,
      );
    }
    const missingWorkspaceSignals = [
      ['hasUiWorkspaceEditProject', workspace.hasUiWorkspaceEditProject],
      ['hasWorkspaceMenuIcons', workspace.hasWorkspaceMenuIcons],
    ].filter(([, value]) => value !== true).map(([key, value]) => `${key}=${String(value)}`);
    if (missingWorkspaceSignals.length > 0) {
      fail(
        'REMOTE-WS-MEDIATION',
        '@deepseek-ai/dsh-client-ui-workspace',
        `host workspace mediation contract drifted: ${missingWorkspaceSignals.join(', ')}`,
      );
    }
  }
  if ((isModernDsh04Plus(surface?.dshVersion) || contextMenu.hasSubmenuLayoutAttr === true)
    && contextMenu.hasSubmenuLayoutAttr !== true) {
    fail(
      'REMOTE-WS-MEDIATION',
      '@deepseek-ai/dsh-client-ui-primitives',
      'host primitives submenu panel no longer exposes [data-submenu-layout]',
    );
  }
  if (!/(?<!\bfunction\s+)(?<![.\w$])installRemoteWorkspaceGuard\s*\(\s*ctx\b/.test(clientEntrySource)) {
    fail(
      'REMOTE-WS-MEDIATION',
      '@deepseek-ai/dsh-client-ui-context-menu',
      'src/client/index.tsx must mount installRemoteWorkspaceGuard(ctx)',
    );
  }
  const wsGuardEffect = source('effects/remote-workspace-guard.ts');
  const wsGuardMissingTokens = [
    'data-zr-remote-hide-item',
    'data-submenu-layout',
    'contextMenus',
    '.active',
    'uiWorkspace',
    'editProject',
    'contextMenu.icon',
    'data-plugin',
    'data-icon',
  ].filter((token) => !wsGuardEffect.includes(token));
  if (wsGuardMissingTokens.length > 0) {
    fail(
      'REMOTE-WS-MEDIATION',
      '@deepseek-ai/dsh-client-ui-context-menu',
      `src/client/effects/remote-workspace-guard.ts missing mediation wiring: ${wsGuardMissingTokens.join(', ')}`,
    );
  }
  const wsGuardData = source('../client-data/remote-workspace-guard.ts');
  const wsGuardDataMissingTokens = [
    '@deepseek-ai/dsh-client-ui-open-in-app',
    '@deepseek-ai/dsh-client-ui-workspace',
    'dsw-icon-folder-open-outline',
    'dsw-icon-copy-outline',
    'dsw-icon-right-up-outline',
    'dsw-icon-edit-outline',
    'dsw-icon-trash-outline',
    'dsw-icon-archive-outline',
    'hasImageIcon',
    'seenRevealBefore',
    "'workspace'",
    "'directory'",
    "'file'",
    "'image'",
    "'session'",
    "'sessionHeader'",
    "'url'",
  ].filter((token) => !wsGuardData.includes(token));
  if (wsGuardDataMissingTokens.length > 0) {
    fail(
      'REMOTE-WS-MEDIATION',
      '@deepseek-ai/dsh-client-ui-open-in-app',
      `src/client-data/remote-workspace-guard.ts missing structured classifier tokens: ${wsGuardDataMissingTokens.join(', ')}`,
    );
  }
  const remoteCssNoComments = remoteCss.replace(/\/\*[\s\S]*?\*\//g, '');
  const hidesRemoteMenuItem = /\[data-context-menu\][\s\S]{0,120}?button\[role\s*=\s*["']menuitem["']\]\[data-zr-remote-hide-item\s*=\s*["']1["']\][\s\S]{0,80}?display\s*:\s*none/.test(remoteCssNoComments);
  const hidesRemoteSubmenuItem = /\[data-submenu-layout\][\s\S]{0,120}?button\[role\s*=\s*["']menuitem["']\]\[data-zr-remote-hide-item\s*=\s*["']1["']\][\s\S]{0,80}?display\s*:\s*none/.test(remoteCssNoComments);
  if (!hidesRemoteMenuItem || !hidesRemoteSubmenuItem) {
    fail(
      'REMOTE-WS-MEDIATION',
      '@deepseek-ai/dsh-client-ui-context-menu',
      'src/client/styles/remote-session.css.ts must hide button[role="menuitem"][data-zr-remote-hide-item="1"] under both [data-context-menu] and [data-submenu-layout]',
    );
  }

  const expectModernCheckResources = isModernDsh04Plus(surface?.dshVersion)
    || workspace.hasProjectFolderAttr === true
    || workspace.callsCheckResources === true
    || sessionPanel.callsCheckResources === true
    || sessionPanel.callsUiWorkspaceEditProject === true;
  if (expectModernCheckResources) {
    const missingWsCheckSignals = [
      ['hasProjectFolderAttr', workspace.hasProjectFolderAttr],
      ['callsCheckResources', workspace.callsCheckResources],
    ].filter(([, value]) => value !== true).map(([key, value]) => `${key}=${String(value)}`);
    if (missingWsCheckSignals.length > 0) {
      fail(
        'REMOTE-CHECK-RESOURCES',
        '@deepseek-ai/dsh-client-ui-workspace',
        `host workspace checkResources contract drifted: ${missingWsCheckSignals.join(', ')}`,
      );
    }
    const missingPanelCheckSignals = [
      ['callsCheckResources', sessionPanel.callsCheckResources],
      ['callsUiWorkspaceEditProject', sessionPanel.callsUiWorkspaceEditProject],
    ].filter(([, value]) => value !== true).map(([key, value]) => `${key}=${String(value)}`);
    if (missingPanelCheckSignals.length > 0) {
      fail(
        'REMOTE-CHECK-RESOURCES',
        '@deepseek-ai/dsh-client-ui-session-panel',
        `host session panel checkResources/editProject contract drifted: ${missingPanelCheckSignals.join(', ')}`,
      );
    }
  }
  const remoteCheckSource = source('effects/remote-check-resources.ts');
  const remoteCheckMissingTokens = [
    '[data-project-folder]',
    'ws.model.remote',
    'ws.checkResources',
  ].filter((token) => !remoteCheckSource.includes(token));
  const proxyDecl = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*new\s+Proxy\s*\(/.exec(remoteCheckSource);
  const assignsProxiedRemote = proxyDecl !== null
    && new RegExp(`\\.remote\\s*=\\s*(?!=)${escapeRegExp(proxyDecl[1])}\\b`).test(remoteCheckSource);
  if (!assignsProxiedRemote) {
    remoteCheckMissingTokens.push('model.remote Proxy assignment');
  }
  const modelCheckWrapperDecl = /\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?(?:=\s*async\b|[\s\S]{0,200}?\b\1\s*=\s*async\b)/g;
  const asyncWrapperVars = new Set();
  for (const match of remoteCheckSource.matchAll(modelCheckWrapperDecl)) {
    asyncWrapperVars.add(match[1]);
  }
  const assignsInlineModelCheck = /\bmodelObj\s*(?:\[\s*['"]checkResources['"]\s*\]|\.checkResources)\s*=\s*async\b/.test(remoteCheckSource);
  const assignsWrappedModelCheck = [...asyncWrapperVars].some((varName) =>
    new RegExp(`\\bmodelObj\\s*(?:\\[\\s*['"]checkResources['"]\\s*\\]|\\.checkResources)\\s*=\\s*(?!=)${escapeRegExp(varName)}\\b`).test(remoteCheckSource));
  if (!assignsInlineModelCheck && !assignsWrappedModelCheck) {
    remoteCheckMissingTokens.push('model.checkResources wrapper assignment');
  }
  if (!/\[\s*['"]checkResources['"]\s*\]\s*=\s*(?!=)|\.checkResources\s*=\s*(?!=)/.test(remoteCheckSource)) {
    remoteCheckMissingTokens.push('checkResources wrapper assignment');
  }
  if (remoteCheckMissingTokens.length > 0) {
    fail(
      'REMOTE-CHECK-RESOURCES',
      '@deepseek-ai/dsh-client-ui-workspace',
      `src/client/effects/remote-check-resources.ts missing guard/wrapper wiring: ${remoteCheckMissingTokens.join(', ')}`,
    );
  }
  if (!/(?<!\bfunction\s+)(?<![.\w$])installRemoteCheckResources\s*\(\s*ctx\b/.test(clientEntrySource)) {
    fail(
      'REMOTE-CHECK-RESOURCES',
      '@deepseek-ai/dsh-client-ui-workspace',
      'src/client/index.tsx must mount installRemoteCheckResources(ctx)',
    );
  }

  return { ok: failures.length === 0, failures };
}

function renderCheckReport(surface, result, repoRoot) {
  const lines = [];
  lines.push(`DSH host surface: source=${surface.source} dshVersion=${surface.dshVersion} packages=${Object.keys(surface.packages ?? {}).length}`);
  if (surface.crossCheck !== undefined) {
    lines.push(`snapshot cross-check: ok=${surface.crossCheck.ok} packages=${surface.crossCheck.checkedPackages.join(',')}`);
  }
  lines.push(`client contracts (${repoRoot}): ${result.ok ? 'PASS' : 'FAIL'}`);
  const bySeam = new Map();
  for (const failure of result.failures) {
    if (!bySeam.has(failure.seamId)) bySeam.set(failure.seamId, []);
    bySeam.get(failure.seamId).push(failure);
  }
  for (const seamId of SEAM_IDS) {
    const failures = bySeam.get(seamId);
    if (failures === undefined) {
      lines.push(`  PASS ${seamId}`);
    } else {
      for (const failure of failures) {
        lines.push(`  FAIL ${seamId} [${failure.severity}] (${failure.hostPackage}): ${failure.message}`);
      }
    }
  }
  for (const seamId of bySeam.keys()) {
    if (!SEAM_IDS.includes(seamId)) {
      for (const failure of bySeam.get(seamId)) {
        lines.push(`  FAIL ${seamId} [${failure.severity}] (${failure.hostPackage}): ${failure.message}`);
      }
    }
  }
  lines.push(result.ok ? 'RESULT: PASS' : `RESULT: FAIL (${result.failures.length} contract failures)`);
  return lines.join('\n');
}

function main(argv) {
  if (argv[0] === '--electron-scan-json') {
    const appAsarPath = argv[1];
    if (typeof appAsarPath !== 'string' || appAsarPath === '') {
      throw new Error('--electron-scan-json requires an app.asar path');
    }
    const surface = scanAppAsarSurface(appAsarPath);
    process.stdout.write(JSON.stringify(surface));
    return 0;
  }

  if (argv.includes('--update-snapshot')) {
    const appAsarPath = resolveLocalDshAppAsar();
    if (appAsarPath === null) {
      console.error('extract-dsh-host-surface: no local DSH app.asar found (set DSH_APP_ASAR to generate a snapshot)');
      return 1;
    }
    const snapshotPath = join(DEFAULT_REPO_ROOT, SNAPSHOT_RELATIVE_PATH);
    try {
      const surface = extractDshHostSurface({ appAsarPath, repoRoot: DEFAULT_REPO_ROOT, requireAppAsar: true });
      if (surface.source !== 'app.asar') {
        throw new Error(`--update-snapshot refuses non-app.asar surface: source=${String(surface.source)}`);
      }
      if (surface.crossCheck !== undefined) {
        throw new Error('--update-snapshot refuses a surface carrying snapshot crossCheck metadata');
      }
      mkdirSync(dirname(snapshotPath), { recursive: true });
      writeFileSync(snapshotPath, `${JSON.stringify(surface, null, 2)}\n`, 'utf8');
      console.log(`wrote ${SNAPSHOT_RELATIVE_PATH} (source=${surface.source}, dshVersion=${surface.dshVersion}, packages=${Object.keys(surface.packages).length})`);
      return 0;
    } catch (error) {
      console.error(`extract-dsh-host-surface: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }

  if (argv.includes('--check')) {
    try {
      const surface = extractDshHostSurface({ repoRoot: DEFAULT_REPO_ROOT });
      const result = evaluateClientHostContracts(surface, DEFAULT_REPO_ROOT);
      console.log(renderCheckReport(surface, result, DEFAULT_REPO_ROOT));
      return result.ok ? 0 : 1;
    } catch (error) {
      console.error(`extract-dsh-host-surface: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
      return 1;
    }
  }

  console.log('Usage: node scripts/extract-dsh-host-surface.mjs [--update-snapshot | --check]');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH) {
  process.exitCode = main(process.argv.slice(2));
}
