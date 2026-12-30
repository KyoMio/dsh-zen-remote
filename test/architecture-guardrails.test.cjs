'use strict'
// architecture-guardrails.test.cjs — ZR-3 static & behavioral guardrails.
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { pathToFileURL } = require('node:url')
const zlib = require('node:zlib')
const ts = require('typescript')
const { request } = require('./util.cjs')
const { createCleanupStack, closeServerGracefully } = require('./helpers/cleanup.cjs')

const root = path.join(__dirname, '..')
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8')

function walk(dir, rel = '') {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    const relPath = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...walk(abs, relPath))
    else if (entry.isFile()) out.push(relPath)
  }
  return out
}

const srcFiles = walk(path.join(root, 'src'))
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !/\.test\.tsx?$/.test(f))
  .map((f) => `src/${f}`)

const gatewaySrcFiles = walk(path.join(root, 'gateway-server', 'src'))
  .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts') && !/\.test\.tsx?$/.test(f))
  .map((f) => `gateway-server/src/${f}`)

const binScriptFiles = walk(path.join(root, 'bin'))
  .filter((f) => /\.(?:mjs|cjs|js)$/.test(f))
  .map((f) => `bin/${f}`)

const lanGateModuleFiles = walk(path.join(root, 'lan-gate'))
  .filter((f) => /\.(?:mjs|cjs|js)$/.test(f))
  .map((f) => `lan-gate/${f}`)

const ROOT_ENTRY_SCRIPTS = ['lan-gate.mjs', 'lan-gate-server.cjs', 'dsh-push.mjs']

const crossPlatformGuardFiles = [
  ...srcFiles,
  ...gatewaySrcFiles,
  ...binScriptFiles,
  ...lanGateModuleFiles,
  ...ROOT_ENTRY_SCRIPTS,
]

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.ts') || filePath.endsWith('.mts') || filePath.endsWith('.cts')) return ts.ScriptKind.TS
  return ts.ScriptKind.JS
}

// Cache only standalone read-only ts.createSourceFile parses; never share
// SourceFile instances across distinct ts.createProgram compilations.
const standaloneSourceFileCache = new Map()

function getCachedSourceFile(filePath, text) {
  const cached = standaloneSourceFileCache.get(filePath)
  if (cached && cached.text === text) return cached.sf
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
  standaloneSourceFileCache.set(filePath, { text, sf })
  return sf
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

// ---------------------------------------------------------------------------
// ① tsconfig include 漏网：new src non-test files must be inside one of the
// two programs' input closures (include + transitive imports), and any
// src/client-data/*.ts imported by host files must be covered by tsconfig.json
// so tsc emits lib/client-data/*.js instead of only .client-build/.
// ---------------------------------------------------------------------------
function programClosure(configPath) {
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.ok(!configFile.error, `无法读取 ${configPath}`)
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, path.dirname(configPath))
  const prog = ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    skipLibCheck: true,
    skipDefaultLibCheck: true,
    noLib: true,
    types: [],
  })
  const out = new Set()
  const sourceFiles = new Map()
  for (const sf of prog.getSourceFiles()) {
    if (prog.isSourceFileFromExternalLibrary(sf) || prog.isSourceFileDefaultLibrary(sf)) continue
    const rel = path.relative(root, sf.fileName).split('\\').join('/')
    if (rel.startsWith('..') || rel.startsWith('node_modules/')) continue
    out.add(rel)
    sourceFiles.set(rel, sf)
  }
  return { closure: out, sourceFiles }
}

function collectModuleSpecifiersFromSourceFile(sf) {
  const specifiers = []
  const visit = (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push(node.moduleSpecifier.text)
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
      const callee = node.expression
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')) {
        specifiers.push(node.arguments[0].text)
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return specifiers
}

function collectModuleSpecifiers(filePath, existingSourceFile = null) {
  const sf = existingSourceFile ?? getCachedSourceFile(filePath, read(filePath))
  return collectModuleSpecifiersFromSourceFile(sf)
}

test('① every non-test src file is inside a tsconfig program closure', () => {
  const { closure: hostClosure, sourceFiles: hostSourceFiles } = programClosure(path.join(root, 'tsconfig.json'))
  const { closure: clientClosure } = programClosure(path.join(root, 'tsconfig.client.json'))
  const closure = new Set([...hostClosure, ...clientClosure])
  const uncovered = srcFiles.filter((f) => !closure.has(f))
  assert.deepEqual(
    uncovered,
    [],
    `${uncovered[0] ?? ''} 未被入口引用且不在 tsconfig*.json 的 include 中，tsc 不会产出到 lib/。请显式加入 include 或由入口引用。`,
  )

  const binFiles = walk(path.join(root, 'bin')).filter((f) => /\.(mjs|cjs)$/.test(f)).map((f) => `bin/${f}`)
  const hostEntryFiles = [
    ...[...hostClosure].filter((f) => f.startsWith('src/') && !f.startsWith('src/client-data/')),
    'lan-gate.mjs',
    'dsh-push.mjs',
    ...binFiles,
  ]
  const missingHostClientData = []
  for (const hostFile of hostEntryFiles) {
    if (!fs.existsSync(path.join(root, hostFile))) continue
    for (const spec of collectModuleSpecifiers(hostFile, hostSourceFiles.get(hostFile) ?? null)) {
      const match = /(?:^|\/)(?:lib\/)?client-data\/([^/'"]+?)(?:\.(?:[cm]?js|ts))?$/.exec(spec)
      if (!match) continue
      const target = `src/client-data/${match[1]}.ts`
      if (fs.existsSync(path.join(root, target)) && !hostClosure.has(target)) {
        missingHostClientData.push(`${hostFile} -> ${target}`)
      }
    }
  }
  assert.deepEqual(
    missingHostClientData,
    [],
    `宿主引用了 src/client-data/ 模块但未进入 tsconfig.json 闭包（tsc 不会产出到 lib/client-data/）：${missingHostClientData[0] ?? ''}。请将其加入 tsconfig.json include。`,
  )
})

// ---------------------------------------------------------------------------
// ② 进程边界：nothing outside lan-gate.mjs may import lan-gate-server
// (the gateway server runs in its own child process; importing it into the
// DSH host process collapses the boundary the secret relay depends on).
// ---------------------------------------------------------------------------
function scanLanGateServerReferences(files) {
  const offenders = []
  for (const { file, text } of files) {
    const sf = getCachedSourceFile(file, text)
    const isCssFile = file.endsWith('.css.ts')
    const visit = (node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        const isModuleSpec = ts.isImportDeclaration(node.parent) || ts.isExportDeclaration(node.parent)
        const literal = isCssFile && !isModuleSpec
          ? node.text.replace(/\/\*[\s\S]*?\*\//g, '')
          : node.text
        if (literal.includes('lan-gate-server')) {
          offenders.push(`${file}:${lineOf(sf, node)}`)
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

test('② only lan-gate.mjs may reference the lan-gate-server module', () => {
  const binFiles = walk(path.join(root, 'bin')).filter((f) => /\.(mjs|cjs)$/.test(f)).map((f) => `bin/${f}`)
  const scriptFiles = walk(path.join(root, 'scripts')).filter((f) => /\.(mjs|cjs)$/.test(f)).map((f) => `scripts/${f}`)
  const scanFiles = [...srcFiles, 'dsh-push.mjs', ...binFiles, ...scriptFiles]
    .filter((f) => f !== 'lan-gate.mjs' && f !== 'scripts/lan-gate.mjs')

  const offenders = scanLanGateServerReferences(scanFiles.map((file) => ({ file, text: read(file) })))
  assert.deepEqual(
    offenders,
    [],
    `禁止将网关服务端 lan-gate-server 导入 DSH 宿主进程。请仅通过 lan-gate.mjs 子进程启动并经环境变量传入密钥。（命中：${offenders[0] ?? ''}）`,
  )
})

// ---------------------------------------------------------------------------
// ③ 禁用多层宿主嵌套猜想选择器 — evaluates the compiled styles modules inside
// lib/client.js directly so template interpolation, rewrapping, and requoting
// cannot evade inspection. Exemptions live in test/css-depth-allowlist.json as
// verbatim whitespace-normalized selectors grouped per sheet.
// ---------------------------------------------------------------------------

// Two adapter rules sharing a plugin name must BOTH reach the scan. The sheet
// map used to be keyed by `rule.plugin`, so the second stylesheet overwrote the
// first and any violation inside the shadowed one was never inspected. Every
// sheet now carries its registry index in the key, and a duplicate plugin name
// fails the gate before the scan: one plugin name owns one rule slot (see
// assertValidClientAdapterRules in src/client/adapter-rules/index.ts).
function adapterStyleSheets(rules) {
  const sheets = []
  const duplicatePlugins = []
  const seen = new Set()
  for (const [index, rule] of rules.entries()) {
    const plugin = typeof rule?.plugin === 'string' ? rule.plugin : ''
    if (plugin !== '') {
      if (seen.has(plugin)) duplicatePlugins.push(plugin)
      seen.add(plugin)
    }
    const cssText = rule?.remoteSessionCss
    if (typeof cssText !== 'string' || cssText === '') continue
    sheets.push([`adapter-rule[${index}]:${plugin}`, cssText])
  }
  return { sheets, duplicatePlugins }
}

// Evaluate the styles half of the SHIPPED bundle instead of guessing what
// source templates compose to: lib/client.js is what the browser actually
// runs, so a scan over its evaluated strings cannot drift from runtime
// reality.
function evaluateClientBundle() {
  const src = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  const sf = ts.createSourceFile('client.js', src, ts.ScriptTarget.Latest, true)
  const factories = new Map()
  const visit = (node) => {
    if (ts.isBinaryExpression(node) &&
        ts.isElementAccessExpression(node.left) &&
        ts.isIdentifier(node.left.expression) && node.left.expression.text === '__modules' &&
        ts.isStringLiteral(node.left.argumentExpression) &&
        (ts.isFunctionExpression(node.right) || ts.isArrowFunction(node.right))) {
      factories.set(node.left.argumentExpression.text, node.right.getText(sf))
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  assert.ok(factories.size > 30, `lib/client.js bundle shape changed (${factories.size} factories) — re-run pnpm build or adapt the loader`)
  const cache = new Map()
  const localRequire = (id) => {
    const key = id.charCodeAt(0) === 46 ? id.slice(2) : id
    if (cache.has(key)) return cache.get(key).exports
    const factorySrc = factories.get(key)
    if (!factorySrc) throw new Error(`bundle module missing or platform require escaped the sandbox: ${id}`)
    const module = { exports: {} }
    cache.set(key, module)
    const fn = eval(`(${factorySrc})`)
    fn(localRequire, module, module.exports)
    return module.exports
  }
  const styles = new Map()
  for (const key of factories.keys()) {
    if (!/styles\/[^/]+\.css\.js$/.test(key)) continue
    const exports_ = localRequire(key)
    for (const [name, value] of Object.entries(exports_)) {
      if (typeof value === 'string') styles.set(`${key}#${name}`, value)
    }
  }
  // Client adapter rules ship their own remote-session stylesheets as
  // `remoteSessionCss` strings instead of `client/styles/*.css.js` modules —
  // collect them into the scanned set so check ③ gates every adapter sheet.
  const adapterRulesKey = 'client/adapter-rules/index.js'
  const adapterRules = localRequire(adapterRulesKey).CLIENT_ADAPTER_RULES
  assert.ok(Array.isArray(adapterRules), `adapter-rules registry failed to evaluate (${adapterRulesKey}) — the bundle shape changed`)
  const { sheets, duplicatePlugins } = adapterStyleSheets(adapterRules)
  assert.deepEqual(
    duplicatePlugins,
    [],
    `客户端适配器注册表出现重复的 plugin 名（${duplicatePlugins[0] ?? ''}）：两条规则抢同一个桥接戳与备注变量，样式表也无法逐条扫描。请在 src/client/adapter-rules/ 合并或改名。`,
  )
  for (const [key, cssText] of sheets) {
    styles.set(`${adapterRulesKey}#remoteSessionCss:${key}`, cssText)
  }
  assert.ok(styles.size >= 5, `styles modules failed to evaluate (${styles.size}) — the sandbox or the bundle shape broke`)
  return styles
}

// Split a selector list on top-level commas only — commas inside (...), [...],
// or quoted attribute values belong to one selector, not to the group.
function splitSelectorList(text) {
  const out = []
  let parenDepth = 0
  let bracketDepth = 0
  let quote = null
  let cur = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && i + 1 < text.length) { cur += text[i + 1]; i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '(') parenDepth += 1
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1)
    else if (ch === '[') bracketDepth += 1
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      out.push(cur)
      cur = ''
    } else {
      cur += ch
    }
  }
  out.push(cur)
  return out
}

// Split CSS text into rules while tracking comments, escaped quotes, and
// @keyframes blocks so keyframe stop percentages never masquerade as selectors.
function* cssRules(css) {
  let chunk = ''
  let quote = null
  let inComment = false
  const blocks = []
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    const next = css[i + 1]
    if (inComment) {
      chunk += ch
      if (ch === '*' && next === '/') { chunk += '/'; i += 1; inComment = false }
      continue
    }
    if (quote) {
      chunk += ch
      if (ch === '\\' && i + 1 < css.length) { chunk += css[i + 1]; i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && next === '*') { inComment = true; chunk += ch; continue }
    if (ch === '"' || ch === "'") { quote = ch; chunk += ch; continue }
    if (ch === '{') {
      const head = chunk.replace(/\/\*[\s\S]*?\*\//g, '').trim()
      blocks.push({ head, start: i + 1 })
      chunk = ''
      continue
    }
    if (ch === '}') {
      const block = blocks.pop()
      if (block && !block.head.startsWith('@') && !blocks.some(b => /^@(?:-[a-z]+-)?keyframes\b/i.test(b.head))) {
        yield {
          head: block.head,
          body: css.slice(block.start, i).replace(/\/\*[\s\S]*?\*\//g, ''),
          parents: blocks.map(b => b.head),
        }
      }
      chunk = ''
      continue
    }
    if (ch === ';') {
      chunk = ''
      continue
    }
    chunk += ch
  }
}

// Option 2 selector depth predicate: flags a selector when ANY of:
//   (1) a :has(...) opens while another :has(...) is still open — nested
//       :has() like `a:has(b:has(c))` or `a:has(:is(b:has(c)))` is a second
//       structural guess stacked on the first, not one predicate. Sibling
//       :has() (`a:has(b):has(c)`) is fine: the first frame closes first.
//   (2) any :has(...) argument contains a non-leading `>` or >= 2 `>` inside :has(...), OR
//   (3) the selector contains >= 2 child combinators `>` in total (ignoring quoted `>`).
// Benign 1-level direct-child predicates like `:has(> svg)` are allowed.
function isDeepChainOrHas(sel) {
  let quote = null
  let childCount = 0
  let parenDepth = 0
  const hasStack = []
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]
    if (quote) {
      if (ch === '\\' && i + 1 < sel.length) { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      for (const frame of hasStack) frame.atArgStart = false
      continue
    }
    if (sel.slice(i, i + 5).toLowerCase() === ':has(') {
      // An enclosing :has() frame means this one nests inside it — the depth
      // guess then holds for TWO host wrappings at once. Register such a
      // selector in test/css-depth-allowlist.json (with the structural reason)
      // or drop it for a JS ancestor walk (foldsWholeRows).
      if (hasStack.length > 0) return true
      for (const frame of hasStack) frame.atArgStart = false
      parenDepth += 1
      hasStack.push({ depth: parenDepth, atArgStart: true, childCount: 0, nonLeadingChild: false })
      i += 4
      continue
    }
    if (ch === '(') {
      for (const frame of hasStack) frame.atArgStart = false
      parenDepth += 1
      continue
    }
    if (ch === ')') {
      const top = hasStack[hasStack.length - 1]
      if (top && top.depth === parenDepth) {
        hasStack.pop()
        if (top.nonLeadingChild || top.childCount >= 2) return true
      }
      parenDepth = Math.max(0, parenDepth - 1)
      continue
    }
    if (ch === ',' && hasStack.length > 0 && hasStack[hasStack.length - 1].depth === parenDepth) {
      hasStack[hasStack.length - 1].atArgStart = true
      continue
    }
    if (ch === '>') {
      childCount += 1
      for (const frame of hasStack) {
        frame.childCount += 1
        if (!frame.atArgStart) frame.nonLeadingChild = true
        frame.atArgStart = false
      }
      continue
    }
    if (!/\s/.test(ch)) {
      for (const frame of hasStack) frame.atArgStart = false
    }
  }
  return childCount >= 2
}

// Scan a `where -> css` map for selector-depth violations. Split out of the
// gate so a negative fixture can feed it stylesheets the shipped bundle must
// never contain and prove they are caught.
function collectDepthViolations(styles, allowlistDoc) {
  const offenders = []
  const matchedBySheet = new Map()
  for (const [where, css] of styles) {
    const approved = new Set((allowlistDoc.sheets?.[where]?.selectors ?? []).map((x) => x.replace(/\s+/g, ' ').trim()))
    const matched = new Set()
    matchedBySheet.set(where, matched)
    for (const rule of cssRules(css)) {
      for (const selector of splitSelectorList(rule.head)) {
        const sel = selector.trim().replace(/\s+/g, ' ')
        if (!sel || !isDeepChainOrHas(sel)) continue
        if (approved.has(sel)) {
          matched.add(sel)
        } else {
          offenders.push(`${where}: ${sel.slice(0, 90)}`)
        }
      }
    }
  }
  return { offenders, matchedBySheet }
}

test('③ no unjustified deep child-combinator chains or nested :has() depth guesses (artifact-level)', () => {
  const allowlistDoc = JSON.parse(fs.readFileSync(path.join(root, 'test', 'css-depth-allowlist.json'), 'utf8'))
  const styles = evaluateClientBundle()
  const { offenders, matchedBySheet } = collectDepthViolations(styles, allowlistDoc)
  assert.deepEqual(
    offenders,
    [],
    `禁止用多层 :has() 或固定子代深度猜测宿主 DOM 结构。请改用 JS 沿父节点上溯（参考 foldsWholeRows 实现）；确属结构事实时把该完整选择器加进 test/css-depth-allowlist.json 对应 sheet 并确认理由覆盖它（精确匹配，新选择器必须显式登记）。（命中：${offenders[0] ?? ''}）`,
  )

  const stale = []
  for (const [where, entry] of Object.entries(allowlistDoc.sheets ?? {})) {
    if (!styles.has(where)) {
      stale.push(`${where}: sheet absent in lib/client.js`)
      continue
    }
    const selectors = entry?.selectors ?? []
    if (selectors.length === 0) {
      stale.push(`${where}: empty selectors array`)
      continue
    }
    const matched = matchedBySheet.get(where)
    for (const raw of selectors) {
      const norm = raw.replace(/\s+/g, ' ').trim()
      if (!matched?.has(norm)) {
        stale.push(`${where}: ${norm.slice(0, 90)}`)
      }
    }
  }
  assert.deepEqual(
    stale,
    [],
    `test/css-depth-allowlist.json 存在已失效的豁免条目（目标选择器或样式表已不在 lib/client.js 中）。请从 test/css-depth-allowlist.json 删除这些过时条目：${stale[0] ?? ''}`,
  )
})

test('③ nested :has() is rejected, sibling :has() passes, and duplicate plugin sheets cannot hide CSS', () => {
  // Nested structural guesses: a :has() that opens inside another :has()
  // argument (directly, or through :is()/:not()) is the same depth assumption
  // twice over. Sibling :has() closes its frame first, so it stays legal.
  assert.equal(isDeepChainOrHas('a:has(b:has(c))'), true, 'a:has(b:has(c)) must be rejected')
  assert.equal(isDeepChainOrHas('a:has(:is(b:has(c)))'), true, 'a:has(:is(b:has(c))) must be rejected')
  assert.equal(isDeepChainOrHas('a:has(b):not(:has(c))'), false, 'a:has(b):not(:has(c)) is siblings, not nesting')
  assert.equal(isDeepChainOrHas('a:has(b):has(c)'), false, 'a:has(b):has(c) must pass')
  assert.equal(isDeepChainOrHas('a:has(> svg)'), false, 'a single leading-child predicate still passes')
  assert.equal(isDeepChainOrHas('a:not(:has(b))'), false, 'a :has() inside :not() with no outer :has() passes')

  // The nested selector admits no escape through the scanner itself: reachable
  // through the same collection the gate runs, unregistered.
  const nested = 'html[data-zr-remote-session="1"] [data-x] a:has(b:has(c)) { display: none; }'
  const plain = 'html[data-zr-remote-session="1"] [data-y] { display: none; }'
  const flagged = collectDepthViolations(new Map([['fixture#nested', nested]]), { sheets: {} })
  assert.equal(flagged.offenders.length, 1, 'the nested :has() fixture is an offender')
  assert.match(flagged.offenders[0], /:has\(b:has\(c\)\)/)

  // A registered selector stays exempt — the allowlist path is unchanged.
  const exempt = collectDepthViolations(new Map([['fixture#nested', nested]]), {
    sheets: { 'fixture#nested': { selectors: ['html[data-zr-remote-session="1"] [data-x] a:has(b:has(c))'] } },
  })
  assert.deepEqual(exempt.offenders, [])

  // Two adapter rules sharing one plugin name: the second stylesheet must not
  // overwrite the first in the sheet map (it did while the key was
  // `rule.plugin`, which hid violations in the shadowed sheet). The bad sheet
  // is registered FIRST here on purpose: an index-free key would replace it
  // with the clean second sheet and the scan would come back empty.
  const { sheets, duplicatePlugins } = adapterStyleSheets([
    { plugin: 'dup-plugin', remoteSessionCss: nested },
    { plugin: 'dup-plugin', remoteSessionCss: plain },
  ])
  assert.deepEqual(duplicatePlugins, ['dup-plugin'], 'the duplicate plugin name fails the gate outright')
  assert.equal(sheets.length, 2, 'both stylesheets reach the scan')
  assert.equal(new Set(sheets.map(([key]) => key)).size, 2, 'each stylesheet keeps a key of its own')
  const sheetMap = new Map(sheets.map(([key, cssText]) => [`adapter#${key}`, cssText]))
  const scanned = collectDepthViolations(sheetMap, { sheets: {} })
  assert.equal(scanned.offenders.length, 1, 'the shadowable first sheet is scanned, not overwritten')
  assert.ok(scanned.offenders[0].startsWith('adapter#adapter-rule[0]:dup-plugin'), `the offender is the first registered sheet, got ${scanned.offenders[0]}`)
  assert.match(scanned.offenders[0], /:has\(b:has\(c\)\)/)
  // The overwrite this fix prevents, spelled out: a plugin-keyed map keeps only
  // the LAST sheet, so the offending first one vanishes without a trace.
  const collapsed = new Map([['adapter#dup-plugin', nested], ['adapter#dup-plugin', plain]])
  assert.equal(collapsed.size, 1, 'a plugin-keyed map keeps only the last sheet')
  assert.deepEqual(collectDepthViolations(collapsed, { sheets: {} }).offenders, [], 'which is how a violation stayed hidden')
})

// A phase can contain both the navigation bar and a question card. Catch
// copies of the slot selector too, so CSS and imperative lookups move together.
function rawConversationHeaders(file, text) {
  if (file === 'src/client/compat/conversation-header.ts' || !/\bheader\b/.test(text)) return []
  const hits = []
  const inspect = (literal, line) => {
    const clean = literal.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '))
    const candidates = [
      /\[data-(?:phase|mobile-view)\b[^\]]*\]\s*(?:>\s*)?header\b/,
      /\[data-mobile-nav=["']frame["']\](?::not\([^)]*\))?\s+header\b/,
      /\[data-slot=["']conversation\.header["']\]\s+header\b/,
      /^header\s+\[role=["']tablist["']\]/,
    ]
    for (const pattern of candidates) {
      const match = pattern.exec(clean)
      if (!match) continue
      const at = line + clean.slice(0, match.index).split('\n').length - 1
      hits.push(`${file}:${at} ${match[0]}`)
    }
  }
  if (file.endsWith('.css')) {
    inspect(text, 1)
  } else {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const visit = (node) => {
      if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) inspect(node.text, lineOf(sf, node))
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return hits
}

test('③ conversation header selectors share one host slot boundary', () => {
  // e4fef7ad: both the overlay and the home hide rule could reach the question card.
  assert.equal(rawConversationHeaders('overlay.ts', "const HEADER = '[data-phase] header'").length, 1)
  assert.equal(rawConversationHeaders('home.css', '[data-mobile-nav="frame"] header[class*="_header"] { display:none }').length, 1)
  const files = [...srcFiles.filter((f) => f.startsWith('src/client/')), 'pwa/app.css']
  const hits = files.flatMap((file) => rawConversationHeaders(file, read(file)))
  assert.deepEqual(hits, [], '会话顶栏必须引用 src/client/compat/conversation-header.ts 的 CONVERSATION_HEADER，裸 header 会误选提问抽屉。')
})

// Examine every rule, including later overrides. A correct header::after
// does not cancel a second strip painted on the scroll body or app shell.
const FADE_OWNER = '[data-mobile-view="session"] [data-phase="active"] [data-slot="conversation.header"] header:not([class$="_headerBlank"])::after'

function checkMessageEdges(css, source) {
  const errors = []
  let owners = 0
  for (const { head, body, parents } of cssRules(css)) {
    const gradient = /\b[\w-]+-gradient\s*\(/i.test(body)
    const mask = /(?:^|;)\s*(?:-webkit-)?mask(?:-image)?\s*:(?!\s*none\s*(?:[;!]|$))/i.test(body)
    for (const raw of splitSelectorList(head)) {
      const sel = raw.trim().replace(/\s+/g, ' ').replaceAll("'", '"')
      const where = `${source}: ${sel}`
      if (sel === FADE_OWNER) {
        owners++
        if (!gradient || !parents.some(p => /^@media\s*\(\s*max-width\s*:\s*767px\s*\)$/i.test(p))) {
          errors.push(`${where} 必须在手机断点内绘制渐隐`)
        }
        continue
      }
      // Check the surface being painted, not a spinner/icon inside it.
      const target = sel.split(/[\s>+~]/).at(-1)
      if (mask && target.includes('_scrollBody')) {
        errors.push(`${where} 禁止给消息滚动区加 mask，iOS 会把消息画到顶栏上`)
        continue
      }
      const edge = /^(?:html|body|:root|header)\b|_(?:scrollBody|composerSeat|header(?:Blank)?)\b/.test(target)
        || /\[data-(?:question-key|phase)\b|\[data-slot="conversation\.header"\]/.test(target)
        || /\[data-mobile-nav="(?:frame|home|home-top|status-bar-cap)"\]/.test(target)
      const paintedStrip = /::?(?:before|after)$/.test(target) && /(?:^|;)\s*background(?:-image)?\s*:/.test(body)
      if (edge && (gradient || paintedStrip)) {
        errors.push(`${where} 多余的消息渐隐可能覆盖首页、空白页头或提问卡片`)
      }
    }
  }
  return { errors, owners }
}

test('③ message fade has one phone-only owner in the active conversation, never the scroller or shell', () => {
  const { MOBILE_CSS } = require('../src/client/styles/index.ts')
  const mobile = checkMessageEdges(MOBILE_CSS, 'src/client/styles')
  const shell = checkMessageEdges(read('pwa/app.css'), 'pwa/app.css')
  const fix = '请只在 src/client/styles/header.css.ts 的前台会话顶栏 ::after 绘制消息渐隐，底部沿用宿主 composerSeat。'
  assert.deepEqual([...mobile.errors, ...shell.errors], [], fix)
  assert.equal(mobile.owners, 1, fix)
  assert.equal(shell.owners, 0, fix)

  // A shallow CI checkout cannot read past revisions. Replay the offending
  // selectors alongside a valid fade, just as a second stylesheet would.
  const valid = `@media (max-width: 767px) { ${FADE_OWNER} { background: linear-gradient(white, transparent); } }`
  const wrong = [
    // e9846649 (pre-4386ac74)
    '[class$="_scrollBody"] { -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 20px, #000 calc(100% - 26px), transparent 100%); }',
    // 2bf22392, a4a600f9, e4fef7ad
    ...['[data-phase] header::after', '[data-mobile-nav="home"][data-view="session"]::after', '[data-phase="active"] header:not([class$="_headerBlank"])::after']
      .map(selector => `${selector} { background: linear-gradient(to bottom, var(--dsw-alias-bg-base), transparent); }`),
  ]
  for (const rule of wrong) {
    const replay = checkMessageEdges(valid + rule, 'historical')
    assert.equal(replay.owners, 1)
    assert.equal(replay.errors.length, 1, `漏检历史渐隐规则 ${rule}`)
  }
  const icon = '[data-slot="conversation.header"] header button::after { mask: radial-gradient(black, transparent) }'
  assert.deepEqual(checkMessageEdges(icon, 'icon').errors, [])
})

const FIXED_OVERLAY_WRAPPER_RE = /(?:wrap|overlay|toast|stack|dock)/i
const FIXED_OVERLAY_EXCLUDED_RE = /(?:backdrop|modal|dialog|sheet|menu|banner|popover)/i
const INTERACTIVE_TARGET_RE = /^(?:button|a|input|select|textarea)\b|\[role=["'](?:button|menuitem|link)["']\]/i

function scanFixedOverlayPointerEvents(sheets) {
  const offenders = []
  for (const [where, css] of sheets) {
    for (const rule of cssRules(css)) {
      if (!/(?:^|;)\s*position\s*:\s*fixed(?:\s*!important)?\s*(?:;|$)/i.test(rule.body)) continue
      const peMatches = [...rule.body.matchAll(/(?:^|;)\s*pointer-events\s*:\s*([^;!}]+)/gi)]
      const peValues = peMatches.map((m) => m[1].trim().toLowerCase())
      const hasAuto = peValues.includes('auto')
      const endsWithNone = peValues.length > 0 && peValues[peValues.length - 1] === 'none'
      if (!hasAuto && endsWithNone) continue

      for (const rawSel of splitSelectorList(rule.head)) {
        const sel = rawSel.trim().replace(/\s+/g, ' ')
        if (!sel) continue
        const target = sel.split(/[\s>+~]/).at(-1) ?? ''
        if (!target) continue
        if (INTERACTIVE_TARGET_RE.test(target)) continue
        if (FIXED_OVERLAY_EXCLUDED_RE.test(target)) continue
        if (!FIXED_OVERLAY_WRAPPER_RE.test(target)) continue
        offenders.push(
          `${where}: ${sel} 固定定位浮层容器（position: fixed）必须声明 pointer-events: none 且禁止 pointer-events: auto，`
          + `仅在内部可交互子节点上重新启用 pointer-events: auto，避免透明热区拦截底层点击。`,
        )
      }
    }
  }
  return offenders
}

test('③ fixed overlay wrappers declare pointer-events: none and never pointer-events: auto', () => {
  // Negative proofs: pre-e4191007 tablet-compat-wrap regression + missing pointer-events on toast/overlay wrappers.
  const preE4191007 = `
    @media (min-width: 768px) and (max-width: 1023px) {
      [data-mobile-nav="tablet-compat-wrap"] {
        position: fixed;
        top: 56px;
        right: 16px;
        z-index: 25;
        pointer-events: auto;
      }
    }
  `
  const missingPointerEvents = `
    .zr-toast-stack { position: fixed; bottom: 16px; right: 16px; }
    [data-zen-remote="floating-overlay"] { position: fixed; inset: 0; }
    .zr-action-dock { position: fixed; bottom: 12px; left: 12px; pointer-events: auto; }
  `
  const preHits = scanFixedOverlayPointerEvents(new Map([['src/client/styles/home.css.ts#HOME_CSS', preE4191007]]))
  assert.equal(preHits.length, 1, `pre-e4191007 tablet-compat-wrap regression must fail: ${JSON.stringify(preHits)}`)
  assert.ok(preHits[0].includes('tablet-compat-wrap'), preHits[0])
  assert.ok(preHits[0].includes('pointer-events: none'), preHits[0])
  assert.ok(preHits[0].includes('pointer-events: auto'), preHits[0])

  const missingHits = scanFixedOverlayPointerEvents(new Map([['fixture.css', missingPointerEvents]]))
  assert.equal(missingHits.length, 3, `expected all 3 fixed overlay wrappers without pointer-events: none to fail: ${JSON.stringify(missingHits)}`)

  const allowedCss = `
    [data-mobile-nav="tablet-compat-wrap"] { position: fixed; pointer-events: none; }
    [data-mobile-nav="tablet-compat-wrap"] [data-mobile-nav="compat-pill"] { pointer-events: auto; }
    .modal-overlay { position: fixed; inset: 0; }
    [data-zen-remote="ws-manage-backdrop"] { position: fixed; inset: 0; }
    [data-mobile-nav="session-conn-banner"] { position: fixed; pointer-events: auto; }
    .toast { position: fixed; pointer-events: none; }
    .toast-wrap button { position: fixed; pointer-events: auto; }
  `
  assert.deepEqual(
    scanFixedOverlayPointerEvents(new Map([['allowed.css', allowedCss]])),
    [],
    'valid pointer-events: none wrappers, modal/backdrop/banner overlays, and interactive descendants must pass',
  )

  const sheets = new Map()
  for (const [key, css] of evaluateClientBundle()) {
    if (/styles\/[^/]+\.css\.js#/.test(key)) sheets.set(key, css)
  }
  const { NOTIFICATION_CSS } = require('../src/client/notifications/notification-css.ts')
  sheets.set('src/client/notifications/notification-css.ts#NOTIFICATION_CSS', NOTIFICATION_CSS)
  const webStylesDir = path.join(root, 'gateway-server', 'src', 'web', 'styles')
  for (const rel of walk(webStylesDir).filter((f) => f.endsWith('.css'))) {
    const file = `gateway-server/src/web/styles/${rel}`
    sheets.set(file, read(file))
  }
  assert.ok(sheets.size >= 6, `expected client and gateway-server CSS sheets to be scanned (got ${sheets.size})`)

  const offenders = scanFixedOverlayPointerEvents(sheets)
  assert.deepEqual(
    offenders,
    [],
    '发现未设置 pointer-events: none 或误用 pointer-events: auto 的固定定位浮层容器：\n  ' + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ④ via 拒止墙完整性 — BEHAVIORAL: the real handlers run over real sockets
// with recording stubs so every managed route must reject via-gateway BEFORE
// same-origin checks and BEFORE touching any dependency or backend.
// ---------------------------------------------------------------------------
const VIA = { 'x-zen-remote-via': 'gateway' }
const CROSS_ORIGIN_VIA = {
  ...VIA,
  origin: 'https://evil.example',
  'sec-fetch-site': 'cross-site',
}

function serve(handler) {
  const server = http.createServer((req, res) => { void handler(req, res) })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })))
}

function configSnapshot() {
  const values = {
    role: 'host', port: 40000, host: '127.0.0.1', trustedProxies: '', lang: 'zh',
    serverName: 'box', idleHours: 48, pushEvents: 'x/y', logLevel: 'info',
    ingressMode: 'off', ingressDomain: '', ingressHttpsPort: 443,
    ingressAcmeEmail: '', ingressPublicUrl: '',
  }
  const sources = {}
  for (const key of Object.keys(values)) sources[key] = 'row'
  return { values, sources }
}

test('④-behavioral wizard: EVERY route under the prefix rejects via-gateway before touching any dependency', async (t) => {
  const wizard = await import(pathToFileURL(path.join(root, 'lib', 'wizard', 'routes.js')).href)
  const routes = Object.entries(wizard)
    .filter(([k, v]) => /^WIZARD_\w+_ROUTE$/.test(k) && typeof v === 'string')
    .map(([k, v]) => [k, v])
  assert.ok(routes.length >= 10, `wizard route enum broken (${routes.length})`)

  const calls = { trustProxyWrite: 0, tokenWrites: 0, caddy: 0, tunnel: 0, verify: 0 }
  const recording = {
    trustProxy: {
      resolved: () => ({ value: '', source: 'row' }),
      write: () => { calls.trustProxyWrite += 1; return true },
    },
    tokenStore: {
      writeCfToken: () => { calls.tokenWrites += 1 },
      deleteCfToken: () => { calls.tokenWrites += 1 },
      cfTokenConfigured: () => true,
      writeTunnelToken: () => { calls.tokenWrites += 1 },
    },
    caddy: {
      start: async () => { calls.caddy += 1; return { ok: true } },
      stop: () => { calls.caddy += 1 },
      status: () => 'never-started',
    },
    tunnel: {
      checkDomain: async () => { calls.tunnel += 1; return { ok: true } },
      setup: async () => { calls.tunnel += 1; return { ok: true } },
      stop: () => { calls.tunnel += 1 },
      status: () => 'never-started',
    },
    verify: {
      start: async () => { calls.verify += 1; return { ok: true } },
      check: async () => { calls.verify += 1; return { state: 'not-started' } },
    },
  }
  const handler = wizard.createWizardHandler({
    admit: () => ({ peer: {} }),
    getConfig: () => configSnapshot(),
    getRuntime: () => ({}),
    ...recording,
  })
  const { server, port } = await serve(handler)
  t.after(() => closeServerGracefully(server))

  const bad = []
  for (const [name, routePath] of routes) {
    for (const method of ['GET', 'POST', 'DELETE']) {
      const before = JSON.stringify(calls)
      const res = await request(port, {
        method,
        path: routePath,
        headers: { ...CROSS_ORIGIN_VIA },
        body: method === 'POST' ? '{}' : undefined,
      })
      if (res.status !== 403 || !res.body.includes('via-gateway')) {
        bad.push(`${name} ${method}: status=${res.status} (via-gateway wall must fire before same-origin and route dispatch)`)
      }
      if (JSON.stringify(calls) !== before) {
        bad.push(`${name} ${method}: a recording dependency was invoked despite the rejection`)
      }
    }
  }
  const control = await request(port, { method: 'GET', path: wizard.WIZARD_STATUS_ROUTE })
  assert.notEqual(control.status, 403, 'control failed: local status request must not be rejected — the 403s above would be meaningless')
  for (const method of ['GET', 'POST']) {
    const unknown = await request(port, {
      method,
      path: `${wizard.WIZARD_ROUTE_PREFIX}/unregistered-probe`,
      headers: { ...CROSS_ORIGIN_VIA },
      body: method === 'POST' ? '{}' : undefined,
    })
    assert.equal(unknown.status, 403, `unregistered wizard ${method} route must reject via-gateway (fail-closed)`)
    assert.ok(unknown.body.includes('via-gateway'), `unregistered wizard ${method} must fail on via-gateway before same-origin`)
  }
  assert.deepEqual(bad, [], bad.join('\n'))
})

test('④-behavioral admin: management routes reject via-gateway before same-origin and before the backend', async (t) => {
  const admin = await import(pathToFileURL(path.join(root, 'lib', 'admin-routes.js')).href)
  const { createBridgeRegistry } = await import(pathToFileURL(path.join(root, 'lib', 'plugin-bridge.js')).href)
  const seen = []
  const gateway = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, pairing: { code: 'LIVECODE' }, lastForwardedSource: { ip: '1.1.1.1' }, lastWebClaim: { id: 'x' }, devices: [] }))
  })
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  t.after(() => closeServerGracefully(gateway))
  const gwPort = gateway.address().port

  let bridgeCalls = 0
  const baseRegistry = createBridgeRegistry()
  baseRegistry.register({ plugin: 'probe-plugin', version: '1.0.0', routes: [{ path: '/probe/x', scope: 'session' }] })
  const pluginBridge = {
    registry: {
      ...baseRegistry,
      list: () => { bridgeCalls += 1; return baseRegistry.list() },
    },
    getConsent: () => { bridgeCalls += 1; return {} },
    adaptedPlugins: () => { bridgeCalls += 1; return new Set() },
  }

  const handler = admin.createAdminHandler({
    admit: () => ({ peer: {} }),
    gatewayBase: `http://127.0.0.1:${gwPort}`,
    getConfig: () => configSnapshot(),
    pluginBridge,
    timeoutMs: 800,
  })
  const { server, port } = await serve(handler)
  t.after(() => closeServerGracefully(server))

  const POLICY = new Map([
    [admin.ADMIN_PAIR_ROUTE, { methods: ['POST'], expect: 'reject' }],
    [admin.ADMIN_HOSTED_TICKET_ROUTE, { methods: ['POST'], expect: 'reject' }],
    [admin.ADMIN_ACTION_ROUTE, { methods: ['POST'], expect: 'reject' }],
    [admin.ADMIN_PUSH_TEST_ROUTE, { methods: ['POST'], expect: 'reject' }],
    [admin.ADMIN_PLUGIN_BRIDGE_ROUTE, { methods: ['GET'], expect: 'reject' }],
    [admin.ADMIN_STATUS_ROUTE, { methods: ['GET'], expect: 'redact' }],
    [admin.ADMIN_SHARES_ROUTE, { methods: ['GET', 'POST'], expect: 'allow-excepted' }],
  ])
  const exported = Object.entries(admin)
    .filter(([k, v]) => /^ADMIN_\w+_ROUTE$/.test(k) && typeof v === 'string' && v.startsWith(admin.ADMIN_ROUTE_PREFIX))
    .map(([, v]) => v)
    .sort()
  const tabled = [...POLICY.keys()].sort()
  assert.deepEqual(
    exported,
    tabled,
    `admin 路由集合与策略表不一致——新增/删除路由必须同步在测试策略表里登记它的 via 墙预期（漏登记的路由没有任何人替它做允许/拒绝的决定）。导出未登记：${exported.filter((r) => !POLICY.has(r)).join(',') || '无'}；表内已删除：${tabled.filter((r) => !exported.includes(r)).join(',') || '无'}`,
  )
  const rejected = [...POLICY.entries()].filter(([, p]) => p.expect === 'reject')
  const bad = []
  for (const [routePath, policy] of rejected) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE', 'PATCH']) {
      seen.length = 0
      const beforeBridge = bridgeCalls
      const res = await request(port, {
        method,
        path: routePath,
        headers: { ...CROSS_ORIGIN_VIA },
        body: method === 'POST' || method === 'PUT' || method === 'PATCH' ? '{}' : undefined,
      })
      if (policy.methods.includes(method)) {
        if (res.status !== 403 || !res.body.includes('via-gateway')) {
          bad.push(`${routePath} ${method}: status=${res.status} — via-gateway wall must fire before same-origin and backend`)
        }
      } else if (![403, 405].includes(res.status)) {
        bad.push(`${routePath} ${method}: unexpected ${res.status} for unlisted method`)
      }
      if (seen.length !== 0) {
        bad.push(`${routePath} ${method}: gateway received ${seen[0]} despite rejection`)
      }
      if (bridgeCalls !== beforeBridge) {
        bad.push(`${routePath} ${method}: pluginBridge recording stub was called despite rejection`)
      }
    }
  }

  // Control: local GET on ADMIN_PLUGIN_BRIDGE_ROUTE without VIA proves the route is live.
  const beforeControlBridge = bridgeCalls
  const bridgeControl = await request(port, { method: 'GET', path: admin.ADMIN_PLUGIN_BRIDGE_ROUTE })
  assert.equal(bridgeControl.status, 200, 'local GET plugin-bridge must return 200 so the 403 via-gateway check is meaningful')
  assert.ok(bridgeCalls > beforeControlBridge, 'local GET plugin-bridge must hit the recording pluginBridge')

  // The remote-readable exception contract: status answers 200 to a remote
  // caller but MUST strip the live pairing code and topology facts.
  const st = await request(port, { method: 'GET', path: admin.ADMIN_STATUS_ROUTE, headers: { ...VIA } })
  assert.equal(st.status, 200, 'status must stay remote-readable')
  const parsed = JSON.parse(st.body)
  assert.equal(parsed.gateway?.pairing, null, 'remote status must strip the live pairing code')
  assert.equal(parsed.gateway?.lastForwardedSource, null, 'remote status must strip lastForwardedSource')
  assert.equal(parsed.gateway?.lastWebClaim, null, 'remote status must strip lastWebClaim')

  // Fail-closed probe: a route under the admin prefix that nobody registered
  // a wall decision for must never reach the gateway backend.
  seen.length = 0
  await request(port, { method: 'POST', path: `${admin.ADMIN_ROUTE_PREFIX}/unregistered-probe`, headers: { ...CROSS_ORIGIN_VIA }, body: '{}' })
  assert.equal(seen.length, 0, `unregistered admin route reached the gateway backend: ${seen[0] ?? ''}`)
  assert.deepEqual(bad, [], bad.join('\n'))
})

test('④-behavioral shares: the documented exception allows the toggle but keeps same-origin and action validation', async (t) => {
  const admin = await import(pathToFileURL(path.join(root, 'lib', 'admin-routes.js')).href)
  const { createShareStore } = await import(pathToFileURL(path.join(root, 'lib', 'share-store.js')).href)
  const cleanup = createCleanupStack(t)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'zr3-shares-'))
  cleanup.rmTempDir(tmpHome)
  const store = createShareStore({ file: path.join(tmpHome, 'shares.json'), idleHours: 48 })
  const seen = []
  const gateway = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, devices: [] }))
  })
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => closeServerGracefully(gateway))
  const handler = admin.createAdminHandler({
    admit: () => ({ peer: {} }),
    gatewayBase: `http://127.0.0.1:${gateway.address().port}`,
    getConfig: () => configSnapshot(),
    store,
    timeoutMs: 800,
  })
  const { server, port } = await serve(handler)
  cleanup.add(() => closeServerGracefully(server))

  const noOrigin = await request(port, {
    method: 'POST', path: admin.ADMIN_SHARES_ROUTE, headers: { ...VIA },
    body: JSON.stringify({ action: 'share', sessionId: 'sess-1' }),
  })
  assert.ok(noOrigin.status !== 403 || !noOrigin.body.includes('via-gateway'),
    `shares POST must not hit the marker wall (got ${noOrigin.status} via-gateway)`)

  seen.length = 0
  const crossOrigin = await request(port, {
    method: 'POST',
    path: admin.ADMIN_SHARES_ROUTE,
    headers: { ...CROSS_ORIGIN_VIA },
    body: JSON.stringify({ action: 'share', sessionId: 'sess-1' }),
  })
  assert.equal(crossOrigin.status, 403, 'shares POST with cross-origin headers must be rejected')
  assert.equal(JSON.parse(crossOrigin.body).error?.code, 'origin-rejected', 'shares cross-origin must fail same-origin check')
  assert.equal(seen.length, 0, 'cross-origin shares POST must not reach gateway')

  const src = read('src', 'admin-routes.ts')
  assert.match(src, /via-gateway POST is NOT refused/, 'shares 豁免的就地注释丢失')
})

// ---------------------------------------------------------------------------
// ⑤ volatile config 禁止快照 — AST level: walk apply()'s AST for direct
// destructuring of `config` or direct local aliases (e.g. `const row = config
// as Record<string, unknown>`), covering both variable declarations and
// assignment destructuring while allowing resolveConfig(config, ...),
// someObj.config, and inner parameter shadowing.
// ---------------------------------------------------------------------------
function unwrapExpr(node) {
  let cur = node
  while (cur && (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  )) {
    cur = cur.expression
  }
  return cur
}

function collectBindingNames(pattern, out = []) {
  if (ts.isIdentifier(pattern)) {
    out.push(pattern.text)
    return out
  }
  if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out)
    }
  }
  return out
}

test('⑤ apply() must not snapshot-destructure volatile config (AST-level)', () => {
  const full = path.join(root, 'src', 'index.ts')
  const sourceFile = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true)
  let applyFn
  const findApply = (node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'apply') applyFn = node
    ts.forEachChild(node, findApply)
  }
  ts.forEachChild(sourceFile, findApply)
  assert.ok(applyFn, 'src/index.ts 里找不到 apply()')
  const configParam = applyFn.parameters[1]
  assert.ok(configParam && ts.isIdentifier(configParam.name), 'apply() 第二参数不是 config 标识符——签名变了，护栏需要跟着改')

  const offenders = []
  const visit = (node, aliases) => {
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const innerAliases = new Set(aliases)
      for (const param of node.parameters) {
        for (const name of collectBindingNames(param.name)) innerAliases.delete(name)
      }
      if (node.body) visit(node.body, innerAliases)
      return
    }
    if (ts.isBlock(node)) {
      const blockAliases = new Set(aliases)
      ts.forEachChild(node, (child) => visit(child, blockAliases))
      return
    }
    if (ts.isVariableDeclaration(node)) {
      const inner = node.initializer ? unwrapExpr(node.initializer) : undefined
      const isDirectConfig = Boolean(inner && ts.isIdentifier(inner) && aliases.has(inner.text))
      if (ts.isObjectBindingPattern(node.name)) {
        if (isDirectConfig) offenders.push(`src/index.ts:${lineOf(sourceFile, node)}`)
        for (const name of collectBindingNames(node.name)) aliases.delete(name)
      } else if (ts.isIdentifier(node.name)) {
        if (isDirectConfig) aliases.add(node.name.text)
        else aliases.delete(node.name.text)
      }
      if (node.initializer) visit(node.initializer, aliases)
      return
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const inner = unwrapExpr(node.right)
      const isDirectConfig = Boolean(inner && ts.isIdentifier(inner) && aliases.has(inner.text))
      if (ts.isObjectLiteralExpression(node.left)) {
        if (isDirectConfig) offenders.push(`src/index.ts:${lineOf(sourceFile, node)}`)
      } else if (ts.isIdentifier(node.left)) {
        if (isDirectConfig) aliases.add(node.left.text)
        else aliases.delete(node.left.text)
      }
      visit(node.right, aliases)
      return
    }
    ts.forEachChild(node, (child) => visit(child, aliases))
  }

  if (applyFn.body) visit(applyFn.body, new Set([configParam.name.text]))
  assert.deepEqual(
    offenders,
    [],
    `禁止在 apply() 时解构 volatile Config（非重启字段变更后将永久拿到旧值）。请改用 unwrapVolatile() 或 resolveConfig() 现场读取。（命中：${offenders[0] ?? ''}）`,
  )
})

// ---------------------------------------------------------------------------
// ⑥ 开源主仓脱敏守卫。敏感词表在下面的 SENSITIVE 里用拼接构造——本文件
// 自己不含明文敏感词，因此也不需要路径豁免；按大小写不敏感扫描所有 git
// 跟踪文件（含根目录手写的 lan-gate-server.cjs，跳过 tsc/esbuild 再生产物）。
// ---------------------------------------------------------------------------
const OFFICIAL_ORIGIN_KW = 'console.' + 'zen-remote' + '.com'
const OFFICIAL_ORIGIN_ALLOWLIST = new Set([
  'src/official-pairing-origin.ts',
  'scripts/build-client.mjs',
])

const SENSITIVE = [
  'zen-remote' + '-web',
  'zen-remote' + '-gateway' + '-site',
  '/api/v1/' + 'ops',
  '/api/v1/' + 'site',
  // 夹具词表必须覆盖生产域名本体；拆写仅为了避免仓级全词扫描把本文件误报为泄漏
  // （验收扫的是跟踪文件原文里出现完整域名，拼接中间态不构成泄漏面）。
  OFFICIAL_ORIGIN_KW,
  'relay.' + 'zen-remote' + '.com',
  'pwa.' + 'zen-remote' + '.com',
]

test('⑥ no production-site or ops-route vocabulary in the open-source repo', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'buffer' })
    .toString('utf8').split('\0').filter(Boolean)
  const offenders = []
  const unreadable = []
  for (const f of tracked) {
    if (/^(lib|\.client-build)\//.test(f)) continue
    let buf
    try {
      buf = fs.readFileSync(path.join(root, f))
    } catch (e) {
      unreadable.push(`${f}: ${String(e).slice(0, 60)}`)
      continue
    }
    if (buf.includes(0)) continue
    const lowerText = buf.toString('utf8').toLowerCase()
    for (const kw of SENSITIVE) {
      if (kw === OFFICIAL_ORIGIN_KW && OFFICIAL_ORIGIN_ALLOWLIST.has(f)) continue
      const at = lowerText.indexOf(kw.toLowerCase())
      if (at !== -1) {
        const line = lowerText.slice(0, at).split('\n').length
        offenders.push(`${f}:${line} 命中敏感词 (${kw})`)
      }
    }
  }
  assert.deepEqual(unreadable, [], `跟踪文件读取失败（不得静默跳过）：${unreadable[0] ?? ''}`)
  assert.deepEqual(
    offenders,
    [],
    `公开主仓严禁提及生产站点或专有运营路由（命中：${offenders[0] ?? ''}）。请移除相关描述，只保留开源 gateway-server 口径。`,
  )
})

// ---------------------------------------------------------------------------
// ⑦ iOS 26/27 standalone PWA meta invariants: non-comment runtime code/markup
// must not re-introduce apple-mobile-web-app-status-bar-style,
// black-translucent, or viewport-fit=cover.
// ---------------------------------------------------------------------------
function collectRuntimeTextChunks(file, text) {
  if (file.endsWith('.html')) {
    const stripped = text.replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
    return stripped.split('\n').map((lineText, idx) => ({ line: idx + 1, text: lineText }))
  }
  if (!/\.(?:[cm]?js|tsx?)$/.test(file)) {
    return text.split('\n').map((lineText, idx) => ({ line: idx + 1, text: lineText }))
  }

  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
  const chunks = []
  const visit = (node) => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node) ||
      ts.isRegularExpressionLiteral(node) ||
      ts.isJsxText(node)
    ) {
      let chunkText = text.slice(node.getStart(sf), node.getEnd())
      if (file.endsWith('.css.ts')) {
        chunkText = chunkText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      }
      const startLine = lineOf(sf, node)
      const subLines = chunkText.split('\n')
      for (let i = 0; i < subLines.length; i++) {
        chunks.push({ line: startLine + i, text: subLines[i] })
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return chunks
}

function scanIosPwaMetaViolations(entries) {
  const offenders = []
  const patterns = [
    {
      label: 'apple-mobile-web-app-status-bar-style / black-translucent',
      re: /(?:apple-mobile-web-app-status-bar-style|black-translucent)/i,
      allowChunk: (file, lineText, rawLine) =>
        (file === 'lan-gate-server.cjs' && /\bAPPLE_META_RE\b/.test(rawLine)) ||
        (file === 'src/client/debug.ts' && rawLine.includes("querySelector('meta[name=\"apple-mobile-web-app-status-bar-style\"]')")),
    },
    {
      label: 'viewport-fit=cover',
      re: /viewport-fit\s*=\s*cover/i,
      allowChunk: (file, lineText) =>
        file === 'src/client/effects/phone-chrome.ts' && /\\bviewport-fit/.test(lineText),
    },
  ]

  for (const { file, text } of entries) {
    const rawLines = text.split('\n')
    for (const chunk of collectRuntimeTextChunks(file, text)) {
      const rawLine = rawLines[chunk.line - 1] ?? ''
      for (const p of patterns) {
        if (p.re.test(chunk.text) && !p.allowChunk(file, chunk.text, rawLine)) {
          offenders.push(`${file}:${chunk.line} (${p.label})`)
        }
      }
    }
  }
  return offenders
}

test('⑦ iOS standalone PWA meta invariants (no black-translucent or viewport-fit=cover regressions)', () => {
  // Negative proof: catch past regressions from commits 4227c027 and 3856dd05.
  const pastRegressions = [
    {
      file: 'lan-gate-server.cjs',
      text: "const APPLE_META = '<meta name=\"apple-mobile-web-app-status-bar-style\" content=\"black-translucent\">'",
    },
    {
      file: 'src/client/effects/phone-chrome.ts',
      text: "if (viewport !== null) viewport.content = 'width=device-width, initial-scale=1, viewport-fit=cover'",
    },
    {
      file: 'lan-gate-server.cjs',
      text: "const VIEWPORT_META = '<meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\">'",
    },
    {
      file: 'pwa/offline.html',
      text: '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    },
  ]
  const detected = scanIosPwaMetaViolations(pastRegressions)
  assert.strictEqual(detected.length, 4, `expected scanner to catch all 4 past regressions, got: ${JSON.stringify(detected)}`)

  const runtimeFiles = [
    'lan-gate-server.cjs',
    ...walk(path.join(root, 'pwa'))
      .filter((f) => /\.(?:html|js)$/.test(f))
      .map((f) => `pwa/${f}`),
    ...walk(path.join(root, 'src/client'))
      .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))
      .map((f) => `src/client/${f}`),
  ]
  const offenders = scanIosPwaMetaViolations(
    runtimeFiles.map((file) => ({ file, text: read(file) })),
  )
  assert.deepEqual(
    offenders,
    [],
    `禁止重新引入触发 iOS 26/27 顶栏模糊或视口锁定的元标签（命中：${offenders[0] ?? ''}）。请保持 width=device-width, initial-scale=1（auto-fit）、sticky 实色顶栏与 @media (display-mode: standalone) 底部留白。`,
  )
})

// ---------------------------------------------------------------------------
// ⑧ Composer input detection must go through src/client/compat/composer-input.ts
// so Lexical [data-composer-input] hosts are never missed.
// ---------------------------------------------------------------------------
const COMPOSER_TEXTAREA_ALLOWLIST = new Set([
  'src/client/clipboard.ts',
  'src/client/effects/turn-fold.ts',
  'src/client/effects/phone-chrome.ts',
])

const DOM_SELECTOR_METHODS = new Set(['querySelector', 'querySelectorAll', 'closest', 'matches'])

function scanBareTextareaViolations(entries) {
  const offenders = []
  for (const { file, text } of entries) {
    if (COMPOSER_TEXTAREA_ALLOWLIST.has(file) || file.endsWith('.css.ts')) continue
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        DOM_SELECTOR_METHODS.has(node.expression.name.text) &&
        node.arguments.length >= 1
      ) {
        const arg = node.arguments[0]
        if (ts.isStringLiteralLike(arg) && /\btextarea\b/i.test(arg.text) && !arg.text.includes('data-composer-input')) {
          offenders.push(`${file}:${lineOf(sf, node)} (${node.expression.name.text}("${arg.text}"))`)
        }
      } else if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
      ) {
        const isTagName = (expr) => ts.isPropertyAccessExpression(expr) && expr.name.text === 'tagName'
        const isTextareaLit = (expr) => ts.isStringLiteralLike(expr) && expr.text.toUpperCase() === 'TEXTAREA'
        if ((isTagName(node.left) && isTextareaLit(node.right)) || (isTagName(node.right) && isTextareaLit(node.left))) {
          offenders.push(`${file}:${lineOf(sf, node)} (.tagName === 'TEXTAREA')`)
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

test('⑧ composer input detection uses src/client/compat/composer-input.ts (no bare textarea checks)', () => {
  // Negative proof: catch past bare textarea mistakes that miss Lexical [data-composer-input].
  const pastMistakes = [
    {
      file: 'src/client/MobileNavOverlay.tsx',
      text: "const card = document.querySelector('textarea')?.closest('[class$=\"_card\"]')",
    },
    {
      file: 'src/client/debug.ts',
      text: "const el = document.querySelector('[data-phase] textarea')",
    },
    {
      file: 'src/client/effects/keyboard-guard.ts',
      text: "const hit = node.tagName === 'TEXTAREA'",
    },
  ]
  const detected = scanBareTextareaViolations(pastMistakes)
  assert.strictEqual(detected.length, 3, `expected scanner to catch all 3 past mistakes, got: ${JSON.stringify(detected)}`)

  const clientTsFiles = walk(path.join(root, 'src/client'))
    .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))
    .map((f) => `src/client/${f}`)
  const offenders = scanBareTextareaViolations(
    clientTsFiles.map((file) => ({ file, text: read(file) })),
  )
  assert.deepEqual(
    offenders,
    [],
    `禁止手写仅匹配 textarea 的选择器或 tagName 判断（命中：${offenders[0] ?? ''}）。请改用 src/client/compat/composer-input.ts 的 COMPOSER_INPUT_SELECTOR / findComposerField / findComposerInput。`,
  )
})

// ---------------------------------------------------------------------------
// ⑨ WebRTC DataChannel protocol invariants: single queued sendMessage(),
// no retry-on-false duplication, wire-size cap well under libdatachannel's
// 262,144B hard limit, keepalive refresh before pong early-return, and static
// WebSocket readyState constants on DirectAwareWebSocket.
// ---------------------------------------------------------------------------
function evalNumericLiteralExpr(expr) {
  if (!expr) return null
  if (ts.isNumericLiteral(expr)) return Number(expr.text)
  if (ts.isParenthesizedExpression(expr)) return evalNumericLiteralExpr(expr.expression)
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AsteriskToken) {
    const l = evalNumericLiteralExpr(expr.left)
    const r = evalNumericLiteralExpr(expr.right)
    return l !== null && r !== null ? l * r : null
  }
  return null
}

function scanWebRtcDirectProtocolViolations({ bridgeText, clientText }) {
  const offenders = []

  // Bridge AST checks
  const bridgeSf = ts.createSourceFile('src/hosted-pwa/direct-bridge.ts', bridgeText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let maxChunkBytes = null
  let maxDcMsgBytes = null
  let hasEnqueueWireCap = false
  let sendJsonEnqueues = false
  let sendBinaryEnqueues = false
  const sendMessageCalls = []
  const sendMessageBinaryCalls = []

  const visitBridge = (node, enclosingMethod) => {
    let nextMethod = enclosingMethod
    if (ts.isMethodDeclaration(node) && (ts.isIdentifier(node.name) || ts.isPrivateIdentifier(node.name))) {
      nextMethod = node.name.text
    }

    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === 'MAX_CHUNK_BYTES') maxChunkBytes = evalNumericLiteralExpr(node.initializer)
      if (node.name.text === 'MAX_DC_MESSAGE_BYTES') maxDcMsgBytes = evalNumericLiteralExpr(node.initializer)
    }

    if (nextMethod === '#enqueueOutbound' && ts.isIdentifier(node) && node.text === 'MAX_DC_MESSAGE_BYTES') {
      hasEnqueueWireCap = true
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isPrivateIdentifier(node.expression.name) &&
      node.expression.name.text === '#enqueueOutbound'
    ) {
      if (nextMethod === '#sendJson') sendJsonEnqueues = true
      if (nextMethod === '#sendBinary') sendBinaryEnqueues = true
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'net' &&
      node.expression.name.text === 'connect'
    ) {
      offenders.push(`direct-bridge:${lineOf(bridgeSf, node)} raw net.connect() is forbidden; use http.request() for upstream HTTP/WebSocket upgrade`)
    }
    if (
      (ts.isNoSubstitutionTemplateLiteral(node) || ts.isStringLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) &&
      node.text.includes('HTTP/1.1')
    ) {
      offenders.push(`direct-bridge:${lineOf(bridgeSf, node)} hand-crafted HTTP/1.1 wire text is forbidden`)
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      (node.expression.name.text === 'sendMessage' || node.expression.name.text === 'sendMessageBinary')
    ) {
      const fnName = node.expression.name.text
      const bucket = fnName === 'sendMessage' ? sendMessageCalls : sendMessageBinaryCalls
      bucket.push({ line: lineOf(bridgeSf, node), method: nextMethod, parentKind: node.parent?.kind })
      if (nextMethod !== '#pumpOutQueue') {
        offenders.push(`direct-bridge:${lineOf(bridgeSf, node)} ${fnName}() called outside #pumpOutQueue`)
      }
      if (!ts.isExpressionStatement(node.parent)) {
        offenders.push(`direct-bridge:${lineOf(bridgeSf, node)} ${fnName}() return value must not be inspected (false means queued, not dropped)`)
      }
    }
    ts.forEachChild(node, (child) => visitBridge(child, nextMethod))
  }
  ts.forEachChild(bridgeSf, (child) => visitBridge(child, null))

  if (sendMessageCalls.length !== 1) {
    offenders.push(`direct-bridge: expected exactly 1 sendMessage() site inside #pumpOutQueue, found ${sendMessageCalls.length}`)
  }
  if (sendMessageBinaryCalls.length !== 1) {
    offenders.push(`direct-bridge: expected exactly 1 sendMessageBinary() site inside #pumpOutQueue, found ${sendMessageBinaryCalls.length}`)
  }
  if (maxChunkBytes === null || maxChunkBytes > 65536) {
    offenders.push(`direct-bridge: MAX_CHUNK_BYTES must be <= 65536 (got ${String(maxChunkBytes)})`)
  }
  if (maxDcMsgBytes === null || maxDcMsgBytes >= 262144 || !hasEnqueueWireCap || !sendJsonEnqueues || !sendBinaryEnqueues) {
    offenders.push(`direct-bridge: MAX_DC_MESSAGE_BYTES must be < 262144 and enforced inside #enqueueOutbound for both #sendJson and #sendBinary (got ${String(maxDcMsgBytes)}, guarded=${hasEnqueueWireCap}, json=${sendJsonEnqueues}, bin=${sendBinaryEnqueues})`)
  }

  // Client AST checks
  const clientSf = ts.createSourceFile('pwa/direct-client.js', clientText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  let clientChunkBytes = null
  let onDcMessageFn = null
  const wsStaticConsts = new Set()

  const visitClient = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'MAX_CHUNK_BYTES') {
      clientChunkBytes = evalNumericLiteralExpr(node.initializer)
    }
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'onDcMessage') {
      onDcMessageFn = node
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      ts.isPropertyAccessExpression(node.left.expression) &&
      node.left.expression.name.text === 'WebSocket' &&
      ts.isIdentifier(node.left.expression.expression) &&
      node.left.expression.expression.text === 'window'
    ) {
      wsStaticConsts.add(node.left.name.text)
    }
    ts.forEachChild(node, visitClient)
  }
  ts.forEachChild(clientSf, visitClient)

  if (clientChunkBytes !== 16384) {
    offenders.push(`direct-client: MAX_CHUNK_BYTES must equal 16384 (got ${String(clientChunkBytes)})`)
  }
  for (const k of ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED']) {
    if (!wsStaticConsts.has(k)) offenders.push(`direct-client: window.WebSocket.${k} static constant missing`)
  }
  if (!onDcMessageFn || !onDcMessageFn.body) {
    offenders.push('direct-client: onDcMessage function missing')
  } else {
    let lastPongAssignPos = null
    let binaryDispatchPos = null
    let pongBranchPos = null
    const scanOnDc = (node) => {
      if (
        lastPongAssignPos === null &&
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) &&
        node.left.text === 'lastPongAt'
      ) {
        lastPongAssignPos = node.getStart(clientSf)
      }
      if (
        binaryDispatchPos === null &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'handleDcBinaryMessage'
      ) {
        binaryDispatchPos = node.getStart(clientSf)
      }
      if (pongBranchPos === null && ts.isStringLiteralLike(node) && node.text === 'pong') {
        pongBranchPos = node.getStart(clientSf)
      }
      ts.forEachChild(node, scanOnDc)
    }
    ts.forEachChild(onDcMessageFn.body, scanOnDc)
    if (
      lastPongAssignPos === null ||
      binaryDispatchPos === null ||
      pongBranchPos === null ||
      lastPongAssignPos > binaryDispatchPos ||
      lastPongAssignPos > pongBranchPos
    ) {
      offenders.push('direct-client: onDcMessage must refresh lastPongAt before branching on binary frames or pong')
    }
  }

  return offenders
}

test('⑨ WebRTC DataChannel protocol invariants (single queued send, no false-retry, wire-size cap, keepalive refresh)', () => {
  const realBridge = read('src/hosted-pwa/direct-bridge.ts')
  const realClient = read('pwa/direct-client.js')

  // Negative proof (a): unqueued direct sendMessage() / sendMessageBinary() outside #pumpOutQueue
  const badDirectSend = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace(
      'this.#sendJson(session, dc, { t: \'wsFrame\', id, dataB64: payload.toString(\'base64\'), binary })',
      'dc.sendMessage(JSON.stringify({ t: \'wsFrame\', id, dataB64: payload.toString(\'base64\'), binary }))',
    ),
    clientText: realClient,
  })
  assert.ok(badDirectSend.some((msg) => msg.includes('sendMessage() called outside #pumpOutQueue')), `missed direct sendMessage: ${JSON.stringify(badDirectSend)}`)

  const badDirectBinarySend = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace(
      'this.#sendBinary(session, dc, bin)',
      'dc.sendMessageBinary(bin)',
    ),
    clientText: realClient,
  })
  assert.ok(badDirectBinarySend.some((msg) => msg.includes('sendMessageBinary() called outside #pumpOutQueue')), `missed direct sendMessageBinary: ${JSON.stringify(badDirectBinarySend)}`)

  // Negative proof (b): testing sendMessage() / sendMessageBinary() return value to retry-on-false
  const badRetry = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace('dc.sendMessage(head)', 'if (!dc.sendMessage(head)) session.outQueue.unshift(head)'),
    clientText: realClient,
  })
  assert.ok(badRetry.some((msg) => msg.includes('sendMessage() return value must not be inspected')), `missed retry-on-false: ${JSON.stringify(badRetry)}`)

  const badBinaryRetry = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace('dc.sendMessageBinary(head)', 'if (!dc.sendMessageBinary(head)) session.outQueue.unshift(head)'),
    clientText: realClient,
  })
  assert.ok(badBinaryRetry.some((msg) => msg.includes('sendMessageBinary() return value must not be inspected')), `missed binary retry-on-false: ${JSON.stringify(badBinaryRetry)}`)

  // Negative proof (c): oversized chunk limit / missing wire-size cap
  const badCap = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace('export const MAX_CHUNK_BYTES = 16 * 1024', 'export const MAX_CHUNK_BYTES = 262144')
      .replace('export const MAX_DC_MESSAGE_BYTES = 128 * 1024', 'export const MAX_DC_MESSAGE_BYTES = 512 * 1024'),
    clientText: realClient.replace('var MAX_CHUNK_BYTES = 16384', 'var MAX_CHUNK_BYTES = 262144'),
  })
  assert.ok(badCap.some((msg) => msg.includes('MAX_CHUNK_BYTES')) && badCap.some((msg) => msg.includes('MAX_DC_MESSAGE_BYTES')), `missed size cap: ${JSON.stringify(badCap)}`)

  // Negative proof (d): lastPongAt updated only after binary branch or inside pong branch
  const badKeepalivePong = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge,
    clientText: realClient.replace(
      'lastPongAt = Date.now()\n    if (binBytes !== null) {',
      'if (binBytes !== null) {',
    ).replace(
      'if (t === \'pong\') {',
      'if (t === \'pong\') {\n      lastPongAt = Date.now()',
    ),
  })
  assert.ok(badKeepalivePong.some((msg) => msg.includes('lastPongAt')), `missed keepalive ordering (pong): ${JSON.stringify(badKeepalivePong)}`)

  const badKeepaliveBin = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge,
    clientText: realClient.replace(
      'lastPongAt = Date.now()\n    if (binBytes !== null) {\n      if (settledResumeProbe) reconcileIceAfterResume()\n      handleDcBinaryMessage(binBytes)\n      return\n    }',
      'if (binBytes !== null) {\n      if (settledResumeProbe) reconcileIceAfterResume()\n      handleDcBinaryMessage(binBytes)\n      return\n    }\n    lastPongAt = Date.now()',
    ),
  })
  assert.ok(badKeepaliveBin.some((msg) => msg.includes('lastPongAt')), `missed keepalive ordering (binary): ${JSON.stringify(badKeepaliveBin)}`)

  // Negative proof (e): raw net.connect() or hand-crafted HTTP/1.1 wire string in direct-bridge
  const badRawHttp = scanWebRtcDirectProtocolViolations({
    bridgeText: realBridge.replace(
      'upgradeReq = http.request({',
      'const sock = net.connect(targetPort, \'127.0.0.1\'); sock.write(`GET ${safePath} HTTP/1.1\\r\\n`); upgradeReq = http.request({',
    ),
    clientText: realClient,
  })
  assert.ok(badRawHttp.some((msg) => msg.includes('net.connect()')), `missed raw net.connect: ${JSON.stringify(badRawHttp)}`)
  assert.ok(badRawHttp.some((msg) => msg.includes('HTTP/1.1')), `missed raw HTTP/1.1 wire string: ${JSON.stringify(badRawHttp)}`)

  const offenders = scanWebRtcDirectProtocolViolations({ bridgeText: realBridge, clientText: realClient })
  assert.deepEqual(
    offenders,
    [],
    `WebRTC DataChannel 协议护栏失败（命中：${offenders[0] ?? ''}）。请保持 16 KiB 分片、#enqueueOutbound <128 KiB 线长上限、仅在 #pumpOutQueue 单点无条件调用 sendMessage()/sendMessageBinary() 及任意消息（含二进制帧）刷新 lastPongAt。`,
  )
})

// ---------------------------------------------------------------------------
// ⑩ SWR 会话目录权威 phase 门控与鉴权失效清理：MobileHome 必须通过
//    isLiveCatalogReady 校验 sessions/workspaces 的权威 phase（禁止以
//    sessions.ids.length > 0 提前清缓存），且 pwa/inject.js 收到
//    dsh-pwa-auth-lost 时必须清除 src/client/ 导出的全部持久缓存键。
// ---------------------------------------------------------------------------
function collectClientCacheKeys() {
  const keys = new Set()
  const keyExportRe = /export\s+const\s+[A-Z0-9_]+_(?:STORAGE|CACHE)_KEY\s*=\s*['"](dsh-mobile-nav\.[^'"]+)['"]/g
  for (const rel of srcFiles) {
    if (!rel.startsWith('src/client/')) continue
    const text = read(rel)
    let m
    while ((m = keyExportRe.exec(text)) !== null) keys.add(m[1])
  }
  return [...keys].sort()
}

function scanSwrCatalogAndAuthCleanupViolations({ mobileHomeText, injectText, cacheKeys }) {
  const offenders = []
  const sf = ts.createSourceFile('src/client/MobileHome.tsx', mobileHomeText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  let callsIsLiveCatalogReady = false
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'isLiveCatalogReady') {
      callsIsLiveCatalogReady = true
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'liveSessionsReady') {
      offenders.push(`src/client/MobileHome.tsx:${lineOf(sf, node)} 禁止使用局部计数 liveSessionsReady 提前替换缓存，请统一调用 isLiveCatalogReady()`)
    }
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.GreaterThanToken || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) &&
      node.getText(sf).replace(/\s+/g, '') === 'sessions.ids.length>0'
    ) {
      offenders.push(`src/client/MobileHome.tsx:${lineOf(sf, node)} 禁止直接以 sessions.ids.length > 0 判定目录就绪，请改用 session-list-cache.ts 的 isLiveCatalogReady()`)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  if (!callsIsLiveCatalogReady) {
    offenders.push('src/client/MobileHome.tsx 缺少 isLiveCatalogReady() 权威就绪校验（sessions.phase === \'ready\' && workspaces.phase === \'ready\'）')
  }

  const authLostMatch = /dsh-pwa-auth-lost[\s\S]*?location\.replace\(['"]\/['"]\)/.exec(injectText)
  if (!authLostMatch) {
    offenders.push('pwa/inject.js 缺少 dsh-pwa-auth-lost 清理与跳转逻辑')
  } else {
    const authLostBlock = authLostMatch[0]
    for (const key of cacheKeys) {
      const rmRe = new RegExp(`localStorage\\.removeItem\\(['"]${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]\\)`)
      if (!rmRe.test(authLostBlock)) {
        offenders.push(`pwa/inject.js dsh-pwa-auth-lost 处理器漏删客户端缓存键 "${key}"`)
      }
    }
  }
  return offenders
}

test('⑩ SWR catalog readiness uses isLiveCatalogReady and auth-lost clears all client cache keys', () => {
  const realHome = read('src/client/MobileHome.tsx')
  const realInject = read('pwa/inject.js')
  const realKeys = collectClientCacheKeys()
  assert.ok(realKeys.includes('dsh-mobile-nav.session-list'), 'must discover exported session-list cache key')
  assert.ok(realKeys.includes('dsh-mobile-nav.workspace'), 'must discover exported workspace storage key')

  // Negative proof (a): 9a8efc80 regression (evicting SWR cache on partial pending sessions.ids.length > 0)
  const badHome = realHome
    .replace('const liveCatalogReady = isLiveCatalogReady({', 'const liveSessionsReady = sessions.ids.length > 0; const liveCatalogReady = liveSessionsReady && ({')
    .replace(/sessionsPhase,\n\s*workspacesPhase,\n\s*\}\)/, 'ready: true }).ready')
  const homeOffenders = scanSwrCatalogAndAuthCleanupViolations({ mobileHomeText: badHome, injectText: realInject, cacheKeys: realKeys })
  assert.ok(homeOffenders.some((m) => m.includes('isLiveCatalogReady') && m.includes('liveSessionsReady')), `missed partial-count eviction bug: ${JSON.stringify(homeOffenders)}`)

  // Negative proof (b): missing localStorage cleanup on dsh-pwa-auth-lost or un-registered cache key
  const badInject = realInject.replace("localStorage.removeItem('dsh-mobile-nav.session-list')\n", '')
  const keyOffenders = scanSwrCatalogAndAuthCleanupViolations({
    mobileHomeText: realHome,
    injectText: badInject,
    cacheKeys: [...realKeys, 'dsh-mobile-nav.extra-cache'],
  })
  assert.ok(keyOffenders.some((m) => m.includes('dsh-mobile-nav.session-list')), `missed session-list cleanup: ${JSON.stringify(keyOffenders)}`)
  assert.ok(keyOffenders.some((m) => m.includes('dsh-mobile-nav.extra-cache')), `missed extra cache key check: ${JSON.stringify(keyOffenders)}`)

  const offenders = scanSwrCatalogAndAuthCleanupViolations({
    mobileHomeText: realHome,
    injectText: realInject,
    cacheKeys: realKeys,
  })
  assert.deepEqual(
    offenders,
    [],
    `SWR 目录门控或退出清理护栏失败（命中：${offenders[0] ?? ''}）。`,
  )
})

// ---------------------------------------------------------------------------
// ⑪ PWA 冷启动不变量：全量 pwa/icons/* 预缓存、0-RTT NAV_CACHE <base href="/">
//    与 Accept: text/html 保鲜、禁止 inline JSON 逐插件扫描、#dsh-zen-boot 跳过
//    [data-dsh-boot] 占位且层级高于通知提示卡。
// ---------------------------------------------------------------------------
function scanPwaColdStartInvariants({ swText, lanGateText, injectText, iconFiles }) {
  const offenders = []

  const shellPathsMatch = /const SHELL_PATHS\s*=\s*new Set\(\[([\s\S]*?)\]\)/.exec(swText)
  if (!shellPathsMatch) {
    offenders.push('pwa/sw.js 缺少 SHELL_PATHS 预缓存集合')
  } else {
    const shellBody = shellPathsMatch[1]
    for (const file of iconFiles) {
      const expected = `/pwa/icons/${file}`
      if (!shellBody.includes(`'${expected}'`) && !shellBody.includes(`"${expected}"`)) {
        offenders.push(`pwa/sw.js SHELL_PATHS 缺少 ${expected}（安装阶段须预缓存全部 pwa/icons/* 图标）`)
      }
    }
  }

  const sanitizeMatch = /function sanitizeShellHtml[\s\S]*?return html\s*\}/.exec(swText)
  if (!sanitizeMatch || !sanitizeMatch[0].includes('<base href="/">') || !sanitizeMatch[0].includes('/pwa/manifest.json')) {
    offenders.push('pwa/sw.js sanitizeShellHtml 必须剥离 manifest 的 handoff 参数并将相对 <base href="./"> 改写为 <base href="/">')
  }

  const revalMatch = /async function revalidateAppShell[\s\S]*?catch \(e\) \{\}/.exec(swText)
  if (!revalMatch || !/accept\s*:\s*['"]text\/html['"]/.test(revalMatch[0])) {
    offenders.push('pwa/sw.js revalidateAppShell 必须显式携带 accept: "text/html" 以触发网关令牌交换，避免误报 401 清空 NAV_CACHE')
  }

  const extractMatch = /function extractImmutableUrlsFromHtml[\s\S]*?return urls\s*\}/.exec(swText)
  if (!extractMatch || extractMatch[0].includes('jsonPluginRe') || /plugins\\\/\\\?\\\?/.test(extractMatch[0])) {
    offenders.push('pwa/sw.js extractImmutableUrlsFromHtml 禁止扫描内联 JSON 散装 plugins/?? URL（只预热 <head> src/href 批次）')
  }

  const bootScriptMatch = /function bootShellScript[\s\S]*?return '<script>[\s\S]*?\n\}/.exec(lanGateText)
  if (!bootScriptMatch || !bootScriptMatch[0].includes('data-dsh-boot')) {
    offenders.push('lan-gate-server.cjs bootShellScript 的 isUiReady 必须跳过 [data-dsh-boot] 过渡节点直到实界面挂载')
  }

  const bootCssMatch = /const BOOT_SHELL_CSS\s*=\s*\[([\s\S]*?)\]\.join/.exec(lanGateText)
  const bootZMatch = bootCssMatch ? /#dsh-zen-boot\{[^}]*z-index:(\d+)/.exec(bootCssMatch[1]) : null
  const hintZMatch = /dsh-pwa-notif-hint[\s\S]*?z-index:(\d+)/.exec(injectText)
  const bootZ = bootZMatch ? Number(bootZMatch[1]) : NaN
  const hintZ = hintZMatch ? Number(hintZMatch[1]) : NaN
  if (!Number.isFinite(bootZ) || !Number.isFinite(hintZ) || bootZ <= hintZ) {
    offenders.push(`lan-gate-server.cjs #dsh-zen-boot z-index (${bootZ}) 必须严格高于 pwa/inject.js 通知卡 z-index (${hintZ})`)
  }

  return offenders
}

// The inline script may prefetch session/list and clear credentials on
// revocation. Only MobileHome can filter and present the resulting catalog.
function scanLaunchLists(inject, home) {
  const offenders = []
  for (const [file, text] of [['pwa/inject.js', inject], ['src/client/MobileHome.tsx', home]]) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKindFor(file))
    function visit(node) {
      if (file === 'pwa/inject.js' && ts.isStringLiteralLike(node)) {
        const call = node.parent
        const readsCatalog = node.text === 'dsh-mobile-nav.session-list' &&
          ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) &&
          call.expression.name.text === 'getItem'
        if (readsCatalog || node.text === 'workspace/follow') {
          offenders.push(file + ':' + lineOf(sf, node) + ' 启动脚本只预取 session/list，工作区订阅与缓存列表交给 MobileHome。')
        }
      }
      // A selector in inject.js still needs to recognize older clients.
      if (ts.isJsxAttribute(node) && node.name.getText(sf) === 'data-mobile-nav' &&
          node.initializer && ts.isStringLiteral(node.initializer) && node.initializer.text === 'home-loading') {
        offenders.push(file + ':' + lineOf(sf, node) + ' 等待目录时保持 aria-busy，让统一启动页覆盖首页，移除占位行。')
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  return offenders
}

test('⑪ only the mobile home owns the launch list, with no placeholder rows', () => {
  const preview = "localStorage.getItem('dsh-mobile-nav.session-list'); socket.send({ endpoint: 'workspace/follow' })"
  const skeleton = '<li data-mobile-nav="home-loading">{[0, 1, 2, 3, 4].map(i => <span key={i} />)}</li>'
  assert.ok(scanLaunchLists(preview, '').some((message) => message.includes('pwa/inject.js')))
  assert.ok(scanLaunchLists('', skeleton).some((message) => message.includes('MobileHome.tsx')))
  const offenders = scanLaunchLists(read('pwa/inject.js'), read('src/client/MobileHome.tsx'))
  assert.deepEqual(offenders, [], offenders.join('\n'))
})

test('⑪ PWA cold-start invariants (all pwa/icons precached, NAV_CACHE base/accept hygiene, boot splash gating)', () => {
  const realSw = read('pwa/sw.js')
  const realLanGate = read('lan-gate-server.cjs')
  const realInject = read('pwa/inject.js')
  const iconFiles = fs.readdirSync(path.join(root, 'pwa', 'icons')).filter((f) => !f.startsWith('.')).sort()
  assert.ok(iconFiles.includes('badge.svg') && iconFiles.includes('icon.svg'))

  // Negative proof (a): omitting /pwa/icons/badge.svg from SHELL_PATHS (pre-fix b66937cb)
  const badIconsSw = realSw.replace("  '/pwa/icons/badge.svg',\n", '')
  const iconOffenders = scanPwaColdStartInvariants({ swText: badIconsSw, lanGateText: realLanGate, injectText: realInject, iconFiles })
  assert.ok(iconOffenders.some((m) => m.includes('/pwa/icons/badge.svg')), `missed badge.svg precache: ${JSON.stringify(iconOffenders)}`)

  // Negative proof (b): missing <base href="/"> rewrite, missing accept: text/html, or inline JSON plugin rescan
  const badHygieneSw = realSw
    .replaceAll('<base href="/">', '<base href="./">')
    .replaceAll(", headers: { accept: 'text/html' }", '')
    .replace('  return urls\n}', '  const jsonPluginRe = /"(plugins\\/\\?\\?[^"]+)"/g\n  return urls\n}')
  const hygieneOffenders = scanPwaColdStartInvariants({ swText: badHygieneSw, lanGateText: realLanGate, injectText: realInject, iconFiles })
  assert.ok(hygieneOffenders.some((m) => m.includes('sanitizeShellHtml')), `missed <base> rewrite: ${JSON.stringify(hygieneOffenders)}`)
  assert.ok(hygieneOffenders.some((m) => m.includes('revalidateAppShell')), `missed accept header: ${JSON.stringify(hygieneOffenders)}`)
  assert.ok(hygieneOffenders.some((m) => m.includes('extractImmutableUrlsFromHtml')), `missed jsonPluginRe ban: ${JSON.stringify(hygieneOffenders)}`)

  // Negative proof (c): dropping data-dsh-boot check or lowering #dsh-zen-boot z-index below notification hint card
  const badBootGate = realLanGate
    .replace('hasAttribute("data-dsh-boot")', 'hasAttribute("data-other")')
    .replace('z-index:2147483010;', 'z-index:2147483000;')
  const bootOffenders = scanPwaColdStartInvariants({ swText: realSw, lanGateText: badBootGate, injectText: realInject, iconFiles })
  assert.ok(bootOffenders.some((m) => m.includes('data-dsh-boot')), `missed data-dsh-boot gate: ${JSON.stringify(bootOffenders)}`)
  assert.ok(bootOffenders.some((m) => m.includes('z-index')), `missed z-index comparison: ${JSON.stringify(bootOffenders)}`)

  const offenders = scanPwaColdStartInvariants({ swText: realSw, lanGateText: realLanGate, injectText: realInject, iconFiles })
  assert.deepEqual(
    offenders,
    [],
    `PWA 冷启动护栏失败（命中：${offenders[0] ?? ''}）。`,
  )
})

// ---------------------------------------------------------------------------
// ⑫ CLI 官方站点 OAuth 取消隔离、边缘测速安全齐平、setup 参数透传与
//    命令层零裸 ANSI：把 CLI UX 与 OAuth 改造中容易失手的状态与安全约束
//    固化为静态门禁。
// ---------------------------------------------------------------------------
function scanCliOAuthAndUxInvariants({ peerOAuthText, wizardOAuthText, setupText, mainText, cliCommandFiles }) {
  const offenders = []

  const cancelMatch = /const cancelPairing\s*=\s*async[\s\S]*?\n\s*\}/.exec(peerOAuthText)
  if (!cancelMatch || !cancelMatch[0].includes("action: 'cancel'") || cancelMatch[0].includes('abortSignal')) {
    offenders.push('src/cli/peer-oauth.ts cancelPairing 清理请求禁止复用已中止的 ctx.abortSignal（否则 Ctrl-C 后 cancel 发不出网关）')
  }

  const finallyMatch = /\} finally \{([\s\S]*?)\n  \}\n\}/.exec(peerOAuthText)
  if (!finallyMatch || !finallyMatch[1].includes('if (handshakePending)') || !finallyMatch[1].includes('cancelPairing()')) {
    offenders.push('src/cli/peer-oauth.ts runOfficialPairingFlow 的 finally 必须仅在 handshakePending 时调用 cancelPairing()，禁止无条件清掉已就绪会话')
  }

  const probeTokens = [
    'url.origin !== origin',
    "credentials: 'omit'",
    "redirect: 'error'",
    "referrerPolicy: 'no-referrer'",
    "cache: 'no-store'",
  ]
  for (const [label, text] of [
    ['src/cli/peer-oauth.ts', peerOAuthText],
    ['src/client/wizard/PeerOAuthPairing.tsx', wizardOAuthText],
  ]) {
    const pingIdx = text.indexOf("new URL('/edge/v1/ping', url)")
    if (pingIdx === -1) {
      offenders.push(`${label} 缺少 /edge/v1/ping 并发测速实现`)
      continue
    }
    const probeSlice = text.slice(Math.max(0, pingIdx - 450), pingIdx + 300)
    for (const token of probeTokens) {
      if (!probeSlice.includes(token)) {
        offenders.push(`${label} /edge/v1/ping 探测缺少安全选项 ${token}（须与 Web 向导/CLI 保持源站锁定、无凭据、拒重定向、无 Referer、禁用缓存一致）`)
      }
    }
  }

  const carryMatch = /function carryOptionArgs[\s\S]*?\n\}/.exec(setupText)
  for (const flag of ["'--oauth'", "'--oauth-browser'", "'--oauth-device'", "'--relay'", "'--network'"]) {
    if (!carryMatch || !carryMatch[0].includes(flag)) {
      offenders.push(`src/cli/command-setup.ts carryOptionArgs 漏传 ${flag} 参数给子命令`)
    }
  }

  const setupEntryIdx = setupText.indexOf('export async function runSetupCommand')
  const setupEntryBody = setupEntryIdx === -1 ? '' : setupText.slice(setupEntryIdx)
  const langIdx = setupEntryBody.indexOf('isExplicitLangOption(')
  const preflightIdx = setupEntryBody.indexOf('await preflight(')
  if (langIdx === -1 || preflightIdx === -1 || langIdx > preflightIdx) {
    offenders.push('src/cli/command-setup.ts runSetupCommand 必须在 preflight(ctx) 之前完成语言选择（isExplicitLangOption），否则预检与报错语言不同步')
  }

  if (!/PromptAbortedError[\s\S]{0,160}return 130/.test(mainText)) {
    offenders.push('src/cli/main.ts runCli 必须捕获 PromptAbortedError 并返回退出码 130')
  }

  const rawAnsiRe = /\\x1b\[|\\u001b\[|\u001b\[/i
  for (const [rel, text] of cliCommandFiles) {
    if (rawAnsiRe.test(text)) {
      offenders.push(`${rel} 禁止硬编码裸 ANSI 转义序列，请统一使用 src/cli/ui.ts 的 createCliTheme 以保障 NO_COLOR / 非 TTY / --json 纯净输出`)
    }
  }

  return offenders
}

test('⑫ CLI OAuth cancel isolation, edge-probe safety parity, setup flag forwarding, and ANSI hygiene', () => {
  const realPeerOAuth = read('src/cli/peer-oauth.ts')
  const realWizardOAuth = read('src/client/wizard/PeerOAuthPairing.tsx')
  const realSetup = read('src/cli/command-setup.ts')
  const realMain = read('src/cli/main.ts')
  const realCommandsPeer = read('src/cli/commands-peer.ts')
  const cliCommandFiles = [
    ['src/cli/peer-oauth.ts', realPeerOAuth],
    ['src/cli/command-setup.ts', realSetup],
    ['src/cli/commands-peer.ts', realCommandsPeer],
  ]

  // Negative proof (a): cancelPairing reuses aborted signal OR finally unconditionally cancels ready session
  const badCancel = realPeerOAuth
    .replace(
      "await ctx.ipc.request('POST', CLIENT_PEER_PAIRING_ROUTE, { action: 'cancel' }, 2000)",
      "await ctx.ipc.request('POST', CLIENT_PEER_PAIRING_ROUTE, { action: 'cancel' }, 2000, ctx.abortSignal)",
    )
    .replace('if (handshakePending) {\n      await cancelPairing()\n    }', 'await cancelPairing()')
  const cancelOffenders = scanCliOAuthAndUxInvariants({
    peerOAuthText: badCancel,
    wizardOAuthText: realWizardOAuth,
    setupText: realSetup,
    mainText: realMain,
    cliCommandFiles,
  })
  assert.ok(cancelOffenders.some((m) => m.includes('cancelPairing')), `missed cancel abortSignal bug: ${JSON.stringify(cancelOffenders)}`)
  assert.ok(cancelOffenders.some((m) => m.includes('handshakePending')), `missed unconditional finally cancel: ${JSON.stringify(cancelOffenders)}`)

  // Negative proof (b): missing redirect/credentials safety guards on /edge/v1/ping
  const badProbeCli = realPeerOAuth.replace("redirect: 'error',\n", '')
  const badProbeWeb = realWizardOAuth.replace("credentials: 'omit', ", '')
  const probeOffenders = scanCliOAuthAndUxInvariants({
    peerOAuthText: badProbeCli,
    wizardOAuthText: badProbeWeb,
    setupText: realSetup,
    mainText: realMain,
    cliCommandFiles,
  })
  assert.ok(probeOffenders.some((m) => m.includes('src/cli/peer-oauth.ts') && m.includes("redirect: 'error'")), `missed CLI edge probe guard: ${JSON.stringify(probeOffenders)}`)
  assert.ok(probeOffenders.some((m) => m.includes('src/client/wizard/PeerOAuthPairing.tsx') && m.includes("credentials: 'omit'")), `missed Web edge probe guard: ${JSON.stringify(probeOffenders)}`)

  // Negative proof (c): carryOptionArgs omits --relay, preflight runs before language picker, or PromptAbortedError drops 130
  const badSetup = realSetup
    .replace("if (options.relay !== undefined) argv.push('--relay', options.relay)\n", '')
    .replace('  const langPrompter = ctx.prompter\n', '  const early = await preflight(ctx); void early\n  const langPrompter = ctx.prompter\n')
  const badMain = realMain.replace('return 130', 'return 1')
  const setupOffenders = scanCliOAuthAndUxInvariants({
    peerOAuthText: realPeerOAuth,
    wizardOAuthText: realWizardOAuth,
    setupText: badSetup,
    mainText: badMain,
    cliCommandFiles,
  })
  assert.ok(setupOffenders.some((m) => m.includes('--relay')), `missed carryOptionArgs --relay check: ${JSON.stringify(setupOffenders)}`)
  assert.ok(setupOffenders.some((m) => m.includes('preflight(ctx)')), `missed language picker ordering: ${JSON.stringify(setupOffenders)}`)
  assert.ok(setupOffenders.some((m) => m.includes('PromptAbortedError')), `missed exit 130 check: ${JSON.stringify(setupOffenders)}`)

  // Negative proof (d): raw ANSI escape injected into command layer
  const ansiOffenders = scanCliOAuthAndUxInvariants({
    peerOAuthText: realPeerOAuth,
    wizardOAuthText: realWizardOAuth,
    setupText: realSetup,
    mainText: realMain,
    cliCommandFiles: [...cliCommandFiles.slice(0, 2), ['src/cli/commands-peer.ts', `${realCommandsPeer}\nconst bad = '\\x1b[32m'`]],
  })
  assert.ok(ansiOffenders.some((m) => m.includes('src/cli/ui.ts')), `missed raw ANSI check: ${JSON.stringify(ansiOffenders)}`)

  const offenders = scanCliOAuthAndUxInvariants({
    peerOAuthText: realPeerOAuth,
    wizardOAuthText: realWizardOAuth,
    setupText: realSetup,
    mainText: realMain,
    cliCommandFiles,
  })
  assert.deepEqual(
    offenders,
    [],
    `CLI OAuth/UX 护栏失败（命中：${offenders[0] ?? ''}）。`,
  )
})

// ---------------------------------------------------------------------------
// ⑬ PWA 界面去术语、Peer/Host 通道 UI 隔离、内置证书泛域只读锁定、
//    DeviceDetail 6 栏网格与内置 PWA 能力可选装配边界（/correct 门禁）。
// ---------------------------------------------------------------------------
function scanPwaTunnelAndRoleDecouplingInvariants({
  clientLocalesText,
  wizardText,
  settingsText,
  adminLocalesText,
  adminGatewayText,
  adminRoutesText,
  networksRoutesText,
  deviceDetailText,
  gatewayMainText,
  gatewayServerText,
}) {
  const offenders = []

  // (a) No internal TLS/SAN jargon or retired status badges in user-facing UI/copy
  const jargonRe = /pwa-gateway-tls-badge|网关终结|Gateway-terminated|multi-SAN|多\s*SAN/
  for (const [label, text] of [
    ['src/client/locales.ts', clientLocalesText],
    ['src/client/wizard/GatewayWizard.tsx', wizardText],
    ['src/client/settings/SettingsSection.tsx', settingsText],
    ['gateway-server/src/web/i18n/locales.ts', adminLocalesText],
  ]) {
    const m = jargonRe.exec(text)
    if (m) {
      offenders.push(`${label} 不得向普通用户暴露内部技术术语或已退场徽标（命中 "${m[0]}"），请改用直白文案`)
    }
  }

  // (b) Peer/Host UI decoupling: Peer mode must not surface Host phone ingress setup or pairing sections
  if (wizardText.includes('configurePhoneAccess') || wizardText.includes('pwaLocalClosed')) {
    offenders.push('src/client/wizard/GatewayWizard.tsx 不得在 peer 角色下暴露 Host 本地手机接入配置（configurePhoneAccess / pwaLocalClosed）')
  }
  const hasGatewayTitleGate = /\{!peerRole\s*&&\s*\([\s\S]{0,160}settings\.gatewayTitle/.test(settingsText)
  const hasPairingTitleGate = /\{!peerRole\s*&&\s*\([\s\S]{0,160}settings\.pairingTitle/.test(settingsText)
  if (!hasGatewayTitleGate || !hasPairingTitleGate) {
    offenders.push('src/client/settings/SettingsSection.tsx 必须用 !peerRole 隔离本地网关监听（settings.gatewayTitle）与设备配对（settings.pairingTitle）区块')
  }
  const stalePeerHostRe = /本机原有的手机扫码访问不受影响|同时保留手机扫码访问本机|下方保留手机 \/ 浏览器接入的配置|手机扫码访问不受影响|keeping phone QR access|phone QR access keeps working|phone \/ browser access settings stay below/
  const staleLocaleMatch = stalePeerHostRe.exec(clientLocalesText)
  if (staleLocaleMatch) {
    offenders.push(`src/client/locales.ts 不得再出现已废弃的 Peer+Host 混杂文案（命中 "${staleLocaleMatch[0]}"），Peer 模式下手机访问直接走所连网关`)
  }

  // (c) Native TLS base-domain single-source-of-truth lock
  if (!adminRoutesText.includes('PWA_BASE_DOMAIN_TLS_LOCKED')) {
    offenders.push('gateway-server/src/http/routes-admin.ts 必须在内置证书启用时拒绝手动修改 pwaBaseDomain（PWA_BASE_DOMAIN_TLS_LOCKED）')
  }
  const domainInputSliceIdx = adminGatewayText.indexOf('id="admin-pwa-base-domain"')
  const domainInputSlice = domainInputSliceIdx === -1 ? '' : adminGatewayText.slice(domainInputSliceIdx, domainInputSliceIdx + 350)
  if (!domainInputSlice.includes('disabled={isNativeTls}')) {
    offenders.push('gateway-server/src/web/components/AdminGatewaySettings.tsx #admin-pwa-base-domain 必须在 isNativeTls 时置灰禁用（disabled={isNativeTls}）')
  }

  // (d) DeviceDetail 6-field meta-grid + standalone PwaMobileCard + opt-in builtInPwaTunnel seam
  const metaGridMatch = /<dl className="meta-grid">([\s\S]*?)<\/dl>/.exec(deviceDetailText)
  const metaItemCount = metaGridMatch ? (metaGridMatch[1].match(/className="meta-item"/g) ?? []).length : 0
  if (metaItemCount !== 6) {
    offenders.push(`gateway-server/src/web/components/DeviceDetail.tsx .meta-grid 必须保持 6 个字段（当前 ${metaItemCount}），手机访问卡片请保持独立渲染在 </dl> 下方`)
  }
  const metaCloseIdx = deviceDetailText.indexOf('</dl>')
  const pwaCardIdx = deviceDetailText.indexOf('<PwaMobileCard')
  if (metaCloseIdx === -1 || pwaCardIdx === -1 || pwaCardIdx < metaCloseIdx) {
    offenders.push('gateway-server/src/web/components/DeviceDetail.tsx 必须在 </dl> 下方独立挂载 <PwaMobileCard>')
  }

  if (!gatewayMainText.includes('builtInPwaTunnel')) {
    offenders.push('gateway-server/src/main.ts StartGatewayOptions 必须提供 builtInPwaTunnel 可选开关以支持下游按需关闭内置 PWA 隧道')
  }
  if (!/hasPwaTunnel\s*\?\s*buildPwaTunnelRoutes\(\)\s*:\s*\[\]/.test(gatewayServerText)) {
    offenders.push('gateway-server/src/server.ts 必须按 options.pwaTunnel !== undefined 条件挂载 buildPwaTunnelRoutes()')
  }
  if (!/ctx\.pwaTunnel\s*!==\s*undefined\s*\?\s*await computePwaTunnelState/.test(adminRoutesText)) {
    offenders.push('gateway-server/src/http/routes-admin.ts /admin/runtime 仅可在 ctx.pwaTunnel !== undefined 时计算并返回 pwaTunnel')
  }
  if (!/if\s*\('pwaSubdomain'\s+in\s+body\)\s*\{\s*if\s*\(ctx\.pwaTunnel\s*===\s*undefined\)/.test(networksRoutesText)) {
    offenders.push('gateway-server/src/http/routes-networks.ts PATCH members 必须在 ctx.pwaTunnel === undefined 时拒绝修改 pwaSubdomain')
  }

  return offenders
}

test('⑬ self-hosted PWA UI hygiene, Peer/Host UI decoupling, native TLS base-domain lock, and opt-in sync isolation seam', () => {
  const realInputs = {
    clientLocalesText: read('src/client/locales.ts'),
    wizardText: read('src/client/wizard/GatewayWizard.tsx'),
    settingsText: read('src/client/settings/SettingsSection.tsx'),
    adminLocalesText: read('gateway-server/src/web/i18n/locales.ts'),
    adminGatewayText: read('gateway-server/src/web/components/AdminGatewaySettings.tsx'),
    adminRoutesText: read('gateway-server/src/http/routes-admin.ts'),
    networksRoutesText: read('gateway-server/src/http/routes-networks.ts'),
    deviceDetailText: read('gateway-server/src/web/components/DeviceDetail.tsx'),
    gatewayMainText: read('gateway-server/src/main.ts'),
    gatewayServerText: read('gateway-server/src/server.ts'),
  }

  // Negative proof (a): internal TLS badge or jargon reintroduced into UI copy
  const badJargon = scanPwaTunnelAndRoleDecouplingInvariants({
    ...realInputs,
    clientLocalesText: `${realInputs.clientLocalesText}\nconst bad = '网关终结 TLS'`,
    wizardText: `${realInputs.wizardText}\nconst badge = 'pwa-gateway-tls-badge'`,
  })
  assert.ok(badJargon.some((m) => m.includes('src/client/locales.ts')), `missed jargon regression: ${JSON.stringify(badJargon)}`)
  assert.ok(badJargon.some((m) => m.includes('GatewayWizard.tsx')), `missed retired badge regression: ${JSON.stringify(badJargon)}`)

  // Negative proof (b): Peer mode re-exposes Host phone ingress button, drops !peerRole guard, or reintroduces stale Peer+Host locale copy
  const badDecouple = scanPwaTunnelAndRoleDecouplingInvariants({
    ...realInputs,
    wizardText: `${realInputs.wizardText}\nt('wizard.peer.configurePhoneAccess')`,
    settingsText: realInputs.settingsText.replace('{!peerRole && (\n                <>\n                  <h3 className="zr-settings-card-title">{t(\'settings.gatewayTitle\')}', '{true && (\n                <>\n                  <h3 className="zr-settings-card-title">{t(\'settings.gatewayTitle\')}'),
    clientLocalesText: `${realInputs.clientLocalesText}\n'wizard.role.peerPickNote': '本机原有的手机扫码访问不受影响',`,
  })
  assert.ok(badDecouple.some((m) => m.includes('configurePhoneAccess')), `missed wizard peer/host decoupling guard: ${JSON.stringify(badDecouple)}`)
  assert.ok(badDecouple.some((m) => m.includes('SettingsSection.tsx')), `missed settings !peerRole guard: ${JSON.stringify(badDecouple)}`)
  assert.ok(badDecouple.some((m) => m.includes('src/client/locales.ts') && m.includes('Peer+Host')), `missed stale Peer+Host locale guard: ${JSON.stringify(badDecouple)}`)

  // Negative proof (c): native TLS lock dropped on backend or UI input enabled
  const badTlsLock = scanPwaTunnelAndRoleDecouplingInvariants({
    ...realInputs,
    adminRoutesText: realInputs.adminRoutesText.replaceAll('PWA_BASE_DOMAIN_TLS_LOCKED', 'OTHER_CODE'),
    adminGatewayText: realInputs.adminGatewayText.replace('disabled={isNativeTls}', 'disabled={false}'),
  })
  assert.ok(badTlsLock.some((m) => m.includes('PWA_BASE_DOMAIN_TLS_LOCKED')), `missed native TLS backend lock: ${JSON.stringify(badTlsLock)}`)
  assert.ok(badTlsLock.some((m) => m.includes('disabled={isNativeTls}')), `missed native TLS input lock: ${JSON.stringify(badTlsLock)}`)

  // Negative proof (d): 7th meta-item stuffed into .meta-grid or builtInPwaTunnel route guard dropped
  const badLayoutAndSeam = scanPwaTunnelAndRoleDecouplingInvariants({
    ...realInputs,
    deviceDetailText: realInputs.deviceDetailText.replace('</dl>', '<div className="meta-item"><dt>Extra</dt></div></dl>'),
    gatewayServerText: realInputs.gatewayServerText.replace('hasPwaTunnel ? buildPwaTunnelRoutes() : []', 'buildPwaTunnelRoutes()'),
    networksRoutesText: realInputs.networksRoutesText.replace('if (ctx.pwaTunnel === undefined)', 'if (false && ctx.pwaTunnel === undefined)'),
  })
  assert.ok(badLayoutAndSeam.some((m) => m.includes('.meta-grid')), `missed 6-field .meta-grid invariant: ${JSON.stringify(badLayoutAndSeam)}`)
  assert.ok(badLayoutAndSeam.some((m) => m.includes('server.ts')), `missed conditional buildPwaTunnelRoutes invariant: ${JSON.stringify(badLayoutAndSeam)}`)
  assert.ok(badLayoutAndSeam.some((m) => m.includes('routes-networks.ts')), `missed pwaSubdomain opt-out invariant: ${JSON.stringify(badLayoutAndSeam)}`)

  const offenders = scanPwaTunnelAndRoleDecouplingInvariants(realInputs)
  assert.deepEqual(
    offenders,
    [],
    `PWA 隧道隔离与界面护栏失败（命中：${offenders[0] ?? ''}）。`,
  )
})

// ---------------------------------------------------------------------------
// ⑭ 共享判定函数单一来源：isPlainObject / isRecord / isLoopbackOrPrivateHostname
// / isPwaAuthLost / isIosUserAgent / isValidWorkspaceRootSyntax 只能在各自的共享模块里定义，别处再定义
// （含同名 const 箭头函数）即失败。
// 此前 isPlainObject / isRecord 在 src/ 与 gateway-server/ 下有二十来份副本，
// 其中两份不排除数组；isLoopbackOrPrivateHostname 的 invite.ts 副本漏了
// IPv6 方括号剥离，与 gateway-server 的两份分叉。
// isPwaAuthLost 在 #161 抽出共享模块后，MobileHome.tsx 与 index.tsx 仍各留
// 了一份本地定义（前者与共享模块逐字相同，后者只查 window.__DSH_PWA__）。
// ---------------------------------------------------------------------------
const SHARED_HELPER_HOMES = {
  isPlainObject: {
    homes: ['src/plain-object.ts', 'gateway-server/src/plain-object.ts'],
    hint: '请从 src/plain-object.ts 导入 isPlainObject（gateway-server 内从 gateway-server/src/plain-object.ts 导入）；需要不同语义时换一个名字，并基于共享函数组合',
  },
  isRecord: {
    homes: ['src/plain-object.ts', 'gateway-server/src/plain-object.ts'],
    hint: '请改为 import { isPlainObject as isRecord } from 共享模块（src/plain-object.ts；gateway-server 内为 gateway-server/src/plain-object.ts）',
  },
  isLoopbackOrPrivateHostname: {
    homes: ['src/peer/invite.ts', 'gateway-server/src/http/hostname.ts'],
    hint: '主仓请从 src/peer/invite.ts 导入，gateway-server 内请从 gateway-server/src/http/hostname.ts 导入；两边行为由 test/hostname-privacy-parity.test.mjs 比对',
  },
  isPwaAuthLost: {
    homes: ['src/client/pwa-auth-lost.ts'],
    hint: '请从 src/client/pwa-auth-lost.ts 导入 isPwaAuthLost',
  },
  isIosUserAgent: {
    homes: ['src/client/ios-user-agent.ts'],
    hint: '请从 src/client/ios-user-agent.ts 导入 isIosUserAgent（忽略大小写）。phone-chrome 的 isIosDevice 与 pwa/inject.js 的 isIOS 有意保持区分大小写，不要强行合并',
  },
  isValidWorkspaceRootSyntax: {
    homes: ['src/client-data/remote-path.ts'],
    hint: '请从 src/client-data/remote-path.ts 导入 isValidWorkspaceRootSyntax',
  },
}
// src/intercept.ts 的 isPlainObject 副本暂留：该文件的 summarySync 队列正在观察期，本次整改约定不改它。
// 观察结束后把它也改为从 src/plain-object.ts 导入，并删掉这条豁免。
const SHARED_HELPER_PENDING = new Set(['src/intercept.ts#isPlainObject'])

function scanSharedHelperDefinitions(files) {
  const offenders = []
  for (const { file, text } of files) {
    const sf = getCachedSourceFile(file, text)
    const visit = (node) => {
      let name = null
      if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text
      else if (
        ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) name = node.name.text
      if (name !== null && Object.hasOwn(SHARED_HELPER_HOMES, name)) {
        const rule = SHARED_HELPER_HOMES[name]
        if (!rule.homes.includes(file) && !SHARED_HELPER_PENDING.has(file + '#' + name)) {
          offenders.push(file + ':' + lineOf(sf, node) + ' 定义了 ' + name + '。' + rule.hint + '。')
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function sharedHelperScanInputs() {
  const gatewayFiles = walk(path.join(root, 'gateway-server/src'))
    .filter((f) => /\.tsx?$/.test(f) && !f.endsWith('.d.ts'))
    .map((f) => 'gateway-server/src/' + f)
  return [...srcFiles, ...gatewayFiles].map((file) => ({ file, text: read(file) }))
}

test('⑭ isPlainObject / isRecord / isLoopbackOrPrivateHostname / isPwaAuthLost / isIosUserAgent / isValidWorkspaceRootSyntax are defined only in their shared modules', () => {
  // Negative proof: the pre-refactor copies (function and const-arrow forms) must be caught.
  const pastCopies = [
    { file: 'src/relay-filter.ts', text: "function isPlainObject(value) {\n  return typeof value === 'object' && value !== null && !Array.isArray(value)\n}\n" },
    { file: 'src/relay-client.ts', text: "function isRecord(value) {\n  return typeof value === 'object' && value !== null && !Array.isArray(value)\n}\n" },
    { file: 'src/invoke-binary.ts', text: "const isPlainObject = (value) => value !== null && typeof value === 'object'\n" },
    { file: 'src/fetch-route-intercept.ts', text: "function isRecord(value) {\n  return typeof value === 'object' && value !== null\n}\n" },
    { file: 'gateway-server/src/store/advanced-tuning.ts', text: "function isPlainObject(value) {\n  return typeof value === 'object' && value !== null && !Array.isArray(value);\n}\n" },
    { file: 'gateway-server/src/http/routes-admin.ts', text: "function isLoopbackOrPrivateHostname(hostname) {\n  return false;\n}\n" },
    { file: 'gateway-server/src/http/routes-networks.ts', text: "const isLoopbackOrPrivateHostname = (hostname) => false;\n" },
    { file: 'src/client/MobileHome.tsx', text: "function isPwaAuthLost(): boolean {\n  if (authLostObserved) return true\n  return false\n}\n" },
    { file: 'src/client/index.tsx', text: "function isPwaAuthLost(): boolean {\n  return false\n}\n" },
    { file: 'src/client/pwa-install-guide.ts', text: "export function isIosUserAgent(ua, maxTouchPoints = 0) {\n  return /iPhone/i.test(ua)\n}\n" },
    { file: 'src/config.ts', text: "function isValidWorkspaceRootSyntax(entry) {\n  return false\n}\n" },
    { file: 'src/client-data/settings-form.ts', text: "function isValidWorkspaceRootSyntax(entry) {\n  return false\n}\n" },
  ]
  const detected = scanSharedHelperDefinitions(pastCopies)
  assert.strictEqual(detected.length, pastCopies.length, 'expected scanner to catch every past copy, got: ' + JSON.stringify(detected))
  assert.ok(detected[0].includes('src/plain-object.ts'), 'failure message must point at the shared module: ' + detected[0])
  assert.deepEqual(
    scanSharedHelperDefinitions([
      { file: 'src/relay-filter.ts', text: "import { isPlainObject } from './plain-object.js'\n" },
      { file: 'src/plain-object.ts', text: 'export function isPlainObject(value) { return true }\n' },
      { file: 'gateway-server/src/http/hostname.ts', text: 'export function isLoopbackOrPrivateHostname(h) { return false }\n' },
      { file: 'src/client/pwa-auth-lost.ts', text: 'export function isPwaAuthLost() { return false }\n' },
      { file: 'src/client/MobileHome.tsx', text: "import { isPwaAuthLost } from './pwa-auth-lost.ts'\n" },
      { file: 'src/client/ios-user-agent.ts', text: 'export function isIosUserAgent(ua) { return false }\n' },
      { file: 'src/client/pwa-install-guide.ts', text: "export { isIosUserAgent } from './ios-user-agent.ts'\n" },
      { file: 'src/client-data/remote-path.ts', text: 'export function isValidWorkspaceRootSyntax(entry) { return false }\n' },
      { file: 'src/config.ts', text: "import { isValidWorkspaceRootSyntax } from './client-data/remote-path.js'\n" },
    ]),
    [],
    'imports and the shared modules themselves must not be flagged',
  )

  const offenders = scanSharedHelperDefinitions(sharedHelperScanInputs())
  assert.deepEqual(
    offenders,
    [],
    '共享判定函数只能在共享模块里定义：\n  ' + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ⑭b 插件清单逻辑单一来源：#287 把插件清单解析抽到 lan-gate/plugin-parts.cjs，
// 但 lan-gate-server.cjs 仍保留了同名副本。这些名字在网关侧只能定义在
// lan-gate/plugin-parts.cjs。pwa/sw.js 运行在浏览器 Service Worker 里，无法
// require 网关模块，它的 isSafePluginId 不在本检查范围内。
// ---------------------------------------------------------------------------
const PLUGIN_MANIFEST_HELPERS = new Set([
  'isSafePluginId',
  'isSafePluginRev',
  'dedupePluginEntries',
  'normalizeRouteKey',
  'parseBootManifestFromGraph',
  'parseBootManifestFromHtml',
])
const PLUGIN_MANIFEST_HOME = 'lan-gate/plugin-parts.cjs'

function scanPluginManifestHelperDefinitions(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (file === PLUGIN_MANIFEST_HOME) continue
    const sf = getCachedSourceFile(file, text)
    const visit = (node) => {
      let name = null
      if (ts.isFunctionDeclaration(node) && node.name) name = node.name.text
      else if (
        ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
      ) name = node.name.text
      if (name !== null && PLUGIN_MANIFEST_HELPERS.has(name)) {
        offenders.push(file + ':' + lineOf(sf, node) + ' 定义了 ' + name + '。请改用 lan-gate/plugin-parts.cjs 的导出（模块级导出或 createPluginParts 返回的方法）。')
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function pluginManifestScanInputs() {
  const modules = walk(path.join(root, 'lan-gate'))
    .filter((f) => f.endsWith('.cjs'))
    .map((f) => 'lan-gate/' + f)
  return ['lan-gate-server.cjs', ...modules].map((file) => ({ file, text: read(file) }))
}

test('⑭b plugin manifest helpers are defined only in lan-gate/plugin-parts.cjs', () => {
  // Negative proof: the copies that lan-gate-server.cjs kept after #287 must be caught.
  const pastServerCopies = {
    file: 'lan-gate-server.cjs',
    text: [
      'function isSafePluginId(id) { return false }',
      'function isSafePluginRev(rev) { return false }',
      'function dedupePluginEntries(entries) { return [] }',
      'const normalizeRouteKey = (rawUrl) => String(rawUrl)',
      'function parseBootManifestFromGraph(graph) { return null }',
      'function parseBootManifestFromHtml(html) { return null }',
      '',
    ].join('\n'),
  }
  const detected = scanPluginManifestHelperDefinitions([pastServerCopies])
  assert.strictEqual(detected.length, PLUGIN_MANIFEST_HELPERS.size, 'expected scanner to catch every past server copy, got: ' + JSON.stringify(detected))
  assert.ok(detected[0].includes(PLUGIN_MANIFEST_HOME), 'failure message must point at the shared module: ' + detected[0])
  assert.deepEqual(
    scanPluginManifestHelperDefinitions([
      { file: 'lan-gate-server.cjs', text: "const { normalizeRouteKey, parseBootManifestFromGraph } = pluginPartsMod\nfunction remember(html) { return pluginParts.parseBootManifestFromHtml(html) }\n" },
      { file: PLUGIN_MANIFEST_HOME, text: 'function isSafePluginId(id) { return false }\nfunction createPluginParts(ctx) {\n  function parseBootManifestFromHtml(html) { return null }\n}\n' },
    ]),
    [],
    'imports and definitions inside lan-gate/plugin-parts.cjs must not be flagged',
  )

  const offenders = scanPluginManifestHelperDefinitions(pluginManifestScanInputs())
  assert.deepEqual(
    offenders,
    [],
    '插件清单逻辑只能在 lan-gate/plugin-parts.cjs 里定义：\n  ' + offenders.join('\n  '),
  )
})

function scanHeaderFrameScheduler(file, src) {
  const problems = []
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, false)
  const code = ts.createPrinter({ removeComments: true }).printFile(sf)
  if (!/import\s*\{[^}]*\bcreateFrameScheduler\b[^}]*\}\s*from\s*['"]\.\/frame-scheduler\.ts['"]/.test(code)) {
    problems.push(file + ' must import createFrameScheduler from ./frame-scheduler.ts')
  }
  if (!/\bcreateFrameScheduler\s*\(/.test(code)) {
    problems.push(file + ' must call createFrameScheduler(...)')
  }
  if (/\b(?:requestAnimationFrame|cancelAnimationFrame)\b/.test(code)) {
    problems.push(file + ' must not call requestAnimationFrame / cancelAnimationFrame directly; use createFrameScheduler')
  }
  return problems
}

test('MobileNavToggle and MobileSessionHeader share createFrameScheduler instead of copying rAF coalesce', () => {
  // Negative proof: pre-extract raw rAF coalescing and missing import must be caught.
  const preExtractSample = `
    let rafId: number | null = null
    const cancelScheduled = (): void => {
      if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      rafId = null
    }
    const scheduleSync = (): void => {
      rafId = requestAnimationFrame(() => { rafId = null })
    }
  `
  const negativeProblems = scanHeaderFrameScheduler('src/client/MobileNavToggle.tsx', preExtractSample)
  assert.ok(negativeProblems.length >= 2, 'scanner must reject raw rAF coalesce copy: ' + JSON.stringify(negativeProblems))
  assert.ok(
    negativeProblems.some((p) => p.includes('requestAnimationFrame')),
    'scanner must flag direct rAF usage: ' + JSON.stringify(negativeProblems),
  )

  for (const file of ['src/client/MobileNavToggle.tsx', 'src/client/MobileSessionHeader.tsx']) {
    assert.deepEqual(
      scanHeaderFrameScheduler(file, read(file)),
      [],
      file + ' must route rAF coalescing through createFrameScheduler',
    )
  }
})

// ---------------------------------------------------------------------------
// ⑮ KMN-39/41 seams: hot VAPID subject IPC keeps the local/via walls, hosted
//    ICE config never enters pwaBoot and is served only by /pwa/direct/ice,
//    the direct bridge ignores client ICE, and the peer engine uses the
//    public line-scoped telemetry API.
// ---------------------------------------------------------------------------
test('⑮ KMN-39/41 VAPID hot IPC, hosted ICE isolation, and public mux telemetry wiring', () => {
  const gatewaySrc = read('lan-gate-server.cjs')
  for (const needle of [
    'function vapidSubjectStatus()',
    "if (pathname === '/lan-gate/vapid-subject')",
    "p === '/lan-gate/vapid-subject'",
    "req.headers['x-zen-remote-via'] !== undefined",
    'hostedObj.hasIceServers = true',
    'HOSTED_ICE_SERVERS = sanitizeHostedIceServers(body.iceServers)',
    'HOSTED_ICE_SERVERS = []',
    'window.__DSH_PWA__.vapidSubjectStatus=',
    'function directIceHandler',
    "'Cache-Control': 'no-store, private'",
    "if (pathname === '/pwa/direct/ice')",
    "if (key !== 'iceServers') sanitized[key] = body[key]",
    'ice-url-utils.cjs',
    'function sanitizeHostedIceServers',
    'iceUrlUtils.normalizeIceServerList(raw)',
    'function sanitizeHostedStunServers',
    'iceUrlUtils.normalizeStunServerList(raw)',
    'HOSTED_STUN_SERVERS = sanitizeHostedStunServers(body.stunServers)',
    "const DEFAULT_VAPID_SUBJECT = 'mailto:support@zen-remote.com'",
    'LAN_GATE_VAPID_SUBJECT_EXPLICIT',
    'EXPLICIT_USER_VAPID',
  ]) {
    assert.ok(gatewaySrc.includes(needle), `lan-gate-server.cjs missing ${needle}`)
  }
  const iceUrlUtilsSrc = read('pwa', 'ice-url-utils.cjs')
  for (const needle of [
    'if (!validIceHost(bracketedHost)) return null',
    'var parsed = parseIceUrl(rawUrls[j])',
    'if (hasTurn && username !== undefined) entry.username = username',
  ]) {
    assert.ok(iceUrlUtilsSrc.includes(needle), `pwa/ice-url-utils.cjs missing ${needle}`)
  }
  assert.ok(!gatewaySrc.includes('hostedObj.iceServers = HOSTED_ICE_SERVERS'), 'pwaBoot must never embed TURN credentials')
  const indexSrc = read('src', 'index.ts')
  for (const needle of [
    'getIceServers: () => activeHostedManager()?.assignment?.iceServers ?? []',
    'getVapidSubjectStatus: () => classifyVapidSubject({',
    'source: \'oauth-auto\'',
    'configuredSource: resolved.sources.vapidSubject',
    'vapidConfigBlocksOAuth',
  ]) {
    assert.ok(indexSrc.includes(needle), `src/index.ts missing ${needle}`)
  }
  assert.ok(!indexSrc.includes('body.iceServers'), 'index must not forward client iceServers into the direct signal')
  const bridgeSrc = read('src', 'hosted-pwa', 'direct-bridge.ts')
  assert.ok(bridgeSrc.includes('export function resolveHostedIceServers('), 'bridge must expose desktop-authoritative ICE resolution')
  assert.ok(!bridgeSrc.includes('input.iceServers'), 'bridge must ignore client iceServers')
  assert.ok(bridgeSrc.includes('sanitizeLegacyClientStunServers'), 'legacy client STUN fallback must be STUN-only validated')
  assert.ok(bridgeSrc.includes('normalizeStunServerList(desktopStunRaw)'), 'desktop STUN fallback must reuse strict STUN parsing')
  const clientSrc = read('pwa', 'direct-client.js')
  for (const needle of [
    "NativeFetch('/pwa/direct/ice'",
    "fallbackToRoadB('pc-init-error', true)",
    'function sanitizeIceServers',
    'iceUrlUtils.normalizeIceServerList(raw)',
    'var ice = sanitizeIceServers(data.iceServers)',
    'iceUrlUtils.normalizeStunServerList(raw)',
  ]) {
    assert.ok(clientSrc.includes(needle), `pwa/direct-client.js missing ${needle}`)
  }
  assert.ok(!clientSrc.includes('pwa.hosted.iceServers'), 'direct-client must not read TURN credentials from boot HTML')
  assert.ok(!clientSrc.includes('signalBody.iceServers'), 'direct-client must not send iceServers in the signal body')
  const engineSrc = read('src', 'peer', 'engine.ts')
  assert.ok(engineSrc.includes('new RelayLineReporter('), 'engine must use the line-scoped telemetry reporter')
  assert.ok(engineSrc.includes('relayLineKey(line.relayId, line.generation)'), 'send accounting key must bind the actual route generation')
  assert.ok(engineSrc.includes('mux?.collectRelayArqTelemetry(lineKey)'), 'engine must call the public line-scoped telemetry method')
  assert.ok(engineSrc.includes('mux?.forgetRelayArqTelemetry(lineKey)'), 'engine must clear stale generation windows')
  assert.ok(!/mux as unknown as[^\n]*sessions/.test(engineSrc), 'engine must not peek at PeerMux private sessions')
  const injectSrc = read('pwa', 'inject.js')
  assert.ok(injectSrc.includes("vapidSubjectStatus === 'missing'"), 'inject.js must read the injected vapidSubjectStatus')
  assert.ok(injectSrc.includes('pushReasonVapidMissing'), 'inject.js must carry the missing-subject hint copy')
})

test('⑯ KMN-39/35 built-in VAPID default wiring and PWA reminder/WebView/iOS copy invariants', () => {
  const configSrc = read('src', 'config.ts')
  assert.ok(configSrc.includes("export const DEFAULT_VAPID_SUBJECT = 'mailto:support@zen-remote.com'"))
  assert.ok(configSrc.includes('configuredSource?: ConfigSource'))
  const adminSrc = read('src', 'admin-routes.ts')
  assert.ok(adminSrc.includes('configuredSource: config.sources.vapidSubject'))
  const lanGateSrc = read('lan-gate.mjs')
  assert.ok(lanGateSrc.includes('LAN_GATE_VAPID_SUBJECT_EXPLICIT'))
  assert.ok(lanGateSrc.includes('getVapidSubjectExplicit'))
  assert.ok(lanGateSrc.includes("resolved.sources.vapidSubject !== 'default'"))
  assert.ok(lanGateSrc.includes("env.LAN_GATE_VAPID_SUBJECT_EXPLICIT = explicitVapidSubject ? '1' : '0'"))
  const indexSrc = read('src', 'index.ts')
  assert.ok(indexSrc.includes('getVapidSubjectExplicit'))
  assert.ok(indexSrc.includes("vapidSubjectExplicit: getConfig().sources.vapidSubject !== 'default'"))
  const localesSrc = read('src', 'client', 'locales.ts')
  assert.ok(localesSrc.includes('已自动回退使用内置默认联系人'))
  assert.ok(localesSrc.includes('built-in default contact'))
  assert.equal(localesSrc.includes('Apple 可接受'), false, 'the missing-subject copy must describe the fallback, not claim Apple rejects it')

  const pagesSrc = read('lan-gate', 'pages.cjs')
  const gatewaySrc = read('lan-gate-server.cjs')
  assert.ok(pagesSrc.includes("webviewEscCopyHint: '如果无法自动复制，请长按上方链接手动复制：'"))
  assert.ok(pagesSrc.includes("webviewEscCopyHint: 'If copying fails, long-press the link above to copy it manually:'"))
  assert.equal((pagesSrc + gatewaySrc).includes('长按下方链接手动复制'), false, 'WebView hint must point at the link above it')
  assert.equal((pagesSrc + gatewaySrc).includes('long-press the link below to copy it manually'), false)

  const injectSrc = read('pwa', 'inject.js')
  for (const needle of [
    "cardTitle: '任务完成提醒'",
    "cardTitle: 'Task Completion Reminder'",
    'NOTIF_BELL_SVG',
    "style.id = 'dsh-pwa-notif-style'",
    '#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{',
    'html[data-ds-theme-source="light"] #dsh-pwa-notif-hint',
    'html[data-ds-theme-source="dark"] #dsh-pwa-notif-hint',
    '@media (prefers-color-scheme:dark){#dsh-pwa-notif-hint,#dsh-pwa-foreground-reminder{',
    'dsh-pwa-notif-primary',
    'dsh-pwa-notif-secondary',
    'dsh-pwa-notif-badge',
  ]) {
    assert.ok(injectSrc.includes(needle), `pwa/inject.js missing ${needle}`)
  }
  assert.equal(injectSrc.includes('🔔'), false, 'pwa/inject.js must not use a bell emoji')
  assert.equal(injectSrc.includes('background:rgba(22,26,34,.96)'), false, 'notification card must not hardcode a dark background')
})

// ---------------------------------------------------------------------------
// ⑰ CI 测试健壮性守卫：真实墙钟微期限、关停预算过窄、无平台守卫的 POSIX
// 权限位断言，都是 CI runner 抖动下反复误伤的历史故障形态。扫描范围为
// test/*.test.{cjs,mjs} 与 gateway-server/test/*.test.mjs，报错给出修复方式。
// ---------------------------------------------------------------------------
const WIN_PLATFORM_GUARD_RE = /process\.platform\s*(?:===|!==|==|!=)\s*(['"])win32\1/
const SHORT_REAL_DEADLINE_GUARD_MARKER_RE = /\bguardrail-exempt\s*:/i
const MICRO_DEADLINE_NAME_RE = /expire|deadline|ttl|cutoff|renew|timeout|until/i

function unwrapParens(node) {
  let cur = node
  while (cur !== undefined && ts.isParenthesizedExpression(cur)) cur = cur.expression
  return cur
}

function numericLiteralValue(node) {
  const cur = unwrapParens(node)
  if (cur === undefined || !ts.isNumericLiteral(cur)) return null
  const value = Number(cur.text.replace(/_/g, ''))
  return Number.isFinite(value) ? value : null
}

function isDateNowCall(node) {
  const cur = unwrapParens(node)
  if (cur === undefined || !ts.isCallExpression(cur) || cur.arguments.length !== 0) return false
  const callee = cur.expression
  return ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Date'
    && callee.name.text === 'now'
}

function isTestLikeCallExpression(expr) {
  if (ts.isIdentifier(expr)) return expr.text === 'test' || expr.text === 'it'
  if (ts.isPropertyAccessExpression(expr)) return isTestLikeCallExpression(expr.expression)
  return false
}

function enclosingTestCall(node) {
  let cur = node.parent
  while (cur !== undefined) {
    if (ts.isCallExpression(cur) && isTestLikeCallExpression(cur.expression)) return cur
    cur = cur.parent
  }
  return null
}

function isMicroDeadlineContext(node) {
  let cur = node
  while (
    cur.parent !== undefined
    && (ts.isParenthesizedExpression(cur.parent) || ts.isConditionalExpression(cur.parent))
  ) cur = cur.parent
  const parent = cur.parent
  if (parent === undefined) return false
  if (ts.isPropertyAssignment(parent) && parent.initializer === cur) {
    const name = ts.isIdentifier(parent.name) ? parent.name.text
      : ts.isStringLiteral(parent.name) ? parent.name.text
        : ''
    return MICRO_DEADLINE_NAME_RE.test(name)
  }
  if (
    ts.isVariableDeclaration(parent)
    && parent.initializer === cur
    && ts.isIdentifier(parent.name)
  ) return MICRO_DEADLINE_NAME_RE.test(parent.name.text)
  return false
}

function parseTestHygieneSource(file, text) {
  const sf = getCachedSourceFile(file, text)
  return { file, text, lines: text.split('\n'), sf }
}

const directBindingCache = new WeakMap()

function getPropertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  return null
}

function scopeStatements(container) {
  if (
    ts.isSourceFile(container)
    || ts.isBlock(container)
    || ts.isModuleBlock(container)
    || ts.isCaseClause(container)
    || ts.isDefaultClause(container)
  ) return container.statements
  return null
}

function directScopeBindings(container) {
  let bindings = directBindingCache.get(container)
  if (bindings !== undefined) return bindings
  bindings = new Map()
  const statements = scopeStatements(container)
  if (statements !== null) {
    const addList = (list) => {
      for (const decl of list.declarations) {
        if (ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)) {
          bindings.set(decl.name.text, decl)
        }
      }
    }
    for (const stmt of statements) {
      if (ts.isVariableStatement(stmt)) addList(stmt.declarationList)
      else if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined && ts.isIdentifier(stmt.name)) {
        bindings.set(stmt.name.text, stmt)
      } else if (
        (ts.isForStatement(stmt) || ts.isForOfStatement(stmt) || ts.isForInStatement(stmt))
        && stmt.initializer !== undefined
        && ts.isVariableDeclarationList(stmt.initializer)
      ) addList(stmt.initializer)
    }
  }
  directBindingCache.set(container, bindings)
  return bindings
}

function findLexicalBinding(name, useNode) {
  let cur = useNode
  while (cur !== undefined) {
    if (scopeStatements(cur) !== null) {
      const decl = directScopeBindings(cur).get(name)
      if (decl !== undefined) return decl
    }
    const params = functionParameterList(cur)
    if (params !== null) {
      for (const param of params) {
        if (ts.isIdentifier(param.name) && param.name.text === name) return param
      }
    }
    cur = cur.parent
  }
  return null
}

function functionParameterList(node) {
  if (
    ts.isArrowFunction(node)
    || ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
  ) return node.parameters
  return null
}

function resolveNumericConstant(node, useNode = node, seen = new Set()) {
  const cur = unwrapParens(node)
  if (cur === undefined) return null
  const literal = numericLiteralValue(cur)
  if (literal !== null) return literal
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.MinusToken) {
    const inner = resolveNumericConstant(cur.operand, useNode, seen)
    return inner === null ? null : -inner
  }
  if (ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, useNode)
    if (!decl || decl.initializer === undefined || seen.has(decl)) return null
    seen.add(decl)
    const value = resolveNumericConstant(decl.initializer, decl, seen)
    seen.delete(decl)
    return value
  }
  return null
}

function isProcessPlatformAccess(node) {
  const cur = unwrapParens(node)
  return cur !== undefined
    && ts.isPropertyAccessExpression(cur)
    && ts.isIdentifier(cur.expression)
    && cur.expression.text === 'process'
    && ts.isIdentifier(cur.name)
    && cur.name.text === 'platform'
}

function isWin32StringLiteral(node) {
  const cur = unwrapParens(node)
  return cur !== undefined && ts.isStringLiteral(cur) && cur.text === 'win32'
}

const NO_PLATFORM_FACTS = Object.freeze({ trueImpliesNonWin: false, trueOnWin: false })

function platformConditionFacts(node, seen = new Set()) {
  const cur = unwrapParens(node)
  if (cur === undefined) return NO_PLATFORM_FACTS
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
    const inner = platformConditionFacts(cur.operand, seen)
    return { trueImpliesNonWin: inner.trueOnWin, trueOnWin: inner.trueImpliesNonWin }
  }
  if (ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, cur)
    if (!decl || decl.initializer === undefined || seen.has(decl)) return NO_PLATFORM_FACTS
    seen.add(decl)
    const facts = platformConditionFacts(decl.initializer, seen)
    seen.delete(decl)
    return facts
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken) {
      return (isProcessPlatformAccess(cur.left) && isWin32StringLiteral(cur.right))
        || (isProcessPlatformAccess(cur.right) && isWin32StringLiteral(cur.left))
        ? { trueImpliesNonWin: false, trueOnWin: true }
        : NO_PLATFORM_FACTS
    }
    if (op === ts.SyntaxKind.ExclamationEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsToken) {
      return (isProcessPlatformAccess(cur.left) && isWin32StringLiteral(cur.right))
        || (isProcessPlatformAccess(cur.right) && isWin32StringLiteral(cur.left))
        ? { trueImpliesNonWin: true, trueOnWin: false }
        : NO_PLATFORM_FACTS
    }
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      const left = platformConditionFacts(cur.left, seen)
      const right = platformConditionFacts(cur.right, seen)
      return {
        trueImpliesNonWin: left.trueImpliesNonWin || right.trueImpliesNonWin,
        trueOnWin: left.trueOnWin && right.trueOnWin,
      }
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      const left = platformConditionFacts(cur.left, seen)
      const right = platformConditionFacts(cur.right, seen)
      return {
        trueImpliesNonWin: left.trueImpliesNonWin && right.trueImpliesNonWin,
        trueOnWin: left.trueOnWin || right.trueOnWin,
      }
    }
  }
  return NO_PLATFORM_FACTS
}

function statementAlwaysExits(stmt) {
  if (stmt === undefined) return false
  if (
    ts.isReturnStatement(stmt)
    || ts.isThrowStatement(stmt)
    || ts.isContinueStatement(stmt)
    || ts.isBreakStatement(stmt)
  ) return true
  if (ts.isBlock(stmt)) return stmt.statements.some((inner) => statementAlwaysExits(inner))
  if (ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression)) {
    const callee = stmt.expression.expression
    if (
      ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(callee.expression)
      && callee.expression.text === 'process'
      && (callee.name.text === 'exit' || callee.name.text === 'abort')
    ) return true
  }
  return false
}

function nodeWithin(node, ancestor) {
  let cur = node
  while (cur !== undefined) {
    if (cur === ancestor) return true
    cur = cur.parent
  }
  return false
}

function hasControlFlowPlatformGuard(node) {
  let parent = node.parent
  while (parent !== undefined) {
    if (ts.isIfStatement(parent)) {
      const facts = platformConditionFacts(parent.expression)
      if (facts.trueImpliesNonWin === true && nodeWithin(node, parent.thenStatement)) return true
      if (facts.trueOnWin === true && parent.elseStatement !== undefined && nodeWithin(node, parent.elseStatement)) return true
    } else if (ts.isConditionalExpression(parent)) {
      const facts = platformConditionFacts(parent.condition)
      if (facts.trueImpliesNonWin === true && nodeWithin(node, parent.whenTrue)) return true
      if (facts.trueOnWin === true && nodeWithin(node, parent.whenFalse)) return true
    }
    parent = parent.parent
  }
  return false
}

function hasEarlyExitPlatformGuard(node) {
  let child = node
  let parent = node.parent
  while (parent !== undefined) {
    const statements = scopeStatements(parent)
    if (statements !== null) {
      const index = statements.indexOf(child)
      for (let i = 0; i < index; i += 1) {
        const prev = statements[i]
        if (
          ts.isIfStatement(prev)
          && prev.elseStatement === undefined
          && platformConditionFacts(prev.expression).trueOnWin === true
          && statementAlwaysExits(prev.thenStatement)
        ) return true
      }
    }
    child = parent
    parent = parent.parent
  }
  return false
}

function isSuiteCallExpression(expr) {
  if (ts.isIdentifier(expr)) {
    return expr.text === 'test' || expr.text === 'it' || expr.text === 'describe' || expr.text === 'suite'
  }
  if (ts.isPropertyAccessExpression(expr)) return isSuiteCallExpression(expr.expression)
  return false
}

function callHasWinSkip(call) {
  for (const arg of call.arguments) {
    if (!ts.isObjectLiteralExpression(arg)) continue
    for (const prop of arg.properties) {
      if (ts.isPropertyAssignment(prop) && getPropertyNameText(prop.name) === 'skip') {
        if (platformConditionFacts(prop.initializer).trueOnWin === true) return true
      } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'skip') {
        if (platformConditionFacts(prop.name).trueOnWin === true) return true
      }
    }
  }
  return false
}

function hasWinSkipGuard(node) {
  let cur = node.parent
  while (cur !== undefined) {
    if (ts.isCallExpression(cur) && isSuiteCallExpression(cur.expression) && callHasWinSkip(cur)) return true
    cur = cur.parent
  }
  return false
}

function isTimersMethodCall(call, method) {
  if (!ts.isCallExpression(call)) return false
  const callee = call.expression
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== method) return false
  const owner = callee.expression
  if (ts.isPropertyAccessExpression(owner)) return owner.name.text === 'timers'
  return ts.isIdentifier(owner) && owner.text === 'timers'
}

function isTimersEnableCall(call) {
  return isTimersMethodCall(call, 'enable')
}

function isTimersResetCall(call) {
  return isTimersMethodCall(call, 'reset')
}

function timersEnableCallMocksDate(call) {
  if (!isTimersEnableCall(call)) return false
  if (call.arguments.length === 0) return true
  const options = unwrapParens(call.arguments[0])
  if (options === undefined) return true
  if (!ts.isObjectLiteralExpression(options)) return false
  let apisProp = null
  for (const prop of options.properties) {
    if (
      (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))
      && getPropertyNameText(prop.name) === 'apis'
    ) {
      apisProp = prop
      break
    }
  }
  if (apisProp === null) return true
  let apisNode = ts.isPropertyAssignment(apisProp) ? apisProp.initializer : apisProp.name
  apisNode = unwrapParens(apisNode)
  if (apisNode !== undefined && ts.isIdentifier(apisNode)) {
    const decl = findLexicalBinding(apisNode.text, apisNode)
    if (decl && decl.initializer !== undefined) apisNode = unwrapParens(decl.initializer)
  }
  if (apisNode === undefined || !ts.isArrayLiteralExpression(apisNode)) return false
  return apisNode.elements.some((el) => ts.isStringLiteral(el) && el.text === 'Date')
}

function testCallbackFor(testCall) {
  for (const arg of testCall.arguments) {
    const cur = unwrapParens(arg)
    if (cur !== undefined && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur))) return cur
  }
  return null
}

function dateNowMockedAt(node, dateNowNode = node) {
  const testCall = enclosingTestCall(node)
  if (testCall === null) return false
  const callback = testCallbackFor(testCall)
  const sf = node.getSourceFile()
  const dateNowPosition = dateNowNode.getStart(sf)
  const events = []
  const visit = (child) => {
    if (child !== callback && functionParameterList(child) !== null) return
    if (ts.isCallExpression(child)) {
      if (isTimersEnableCall(child) || isTimersResetCall(child)) {
        if (child.getEnd() <= dateNowPosition) events.push(child)
      }
    }
    ts.forEachChild(child, visit)
  }
  if (callback !== null) {
    if (callback.body !== undefined) visit(callback.body)
  } else {
    visit(testCall)
  }
  events.sort((a, b) => a.getStart(sf) - b.getStart(sf))
  let mocked = false
  for (const event of events) {
    if (isTimersEnableCall(event)) mocked = timersEnableCallMocksDate(event)
    else if (isTimersResetCall(event)) mocked = false
  }
  return mocked
}

function findDateNowSource(node, seen = new Set()) {
  const cur = unwrapParens(node)
  if (cur === undefined) return null
  if (isDateNowCall(cur)) return cur
  if (ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, cur)
    if (!decl || decl.initializer === undefined || seen.has(decl)) return null
    seen.add(decl)
    const result = findDateNowSource(decl.initializer, seen)
    seen.delete(decl)
    return result
  }
  return null
}

function scanShortRealDeadlines(files) {
  const offenders = []
  for (const { file, text } of files) {
    const { sf, lines } = parseTestHygieneSource(file, text)
    const reported = new Set()
    const visit = (node) => {
      if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      ) {
        const offset = numericLiteralValue(node.right)
        if (offset !== null && offset > 0 && offset < 100) {
          const left = unwrapParens(node.left)
          const dateNowSource = isDateNowCall(left)
            ? left
            : (ts.isIdentifier(left) && isMicroDeadlineContext(node) ? findDateNowSource(left) : null)
          if (dateNowSource !== null) {
            if (!dateNowMockedAt(node, dateNowSource)) {
              const line = lineOf(sf, node)
              const exempted = (lines[line - 1] ?? '').match(SHORT_REAL_DEADLINE_GUARD_MARKER_RE)
                || (line >= 2 && SHORT_REAL_DEADLINE_GUARD_MARKER_RE.test(lines[line - 2] ?? ''))
              if (!exempted && !reported.has(line)) {
                reported.add(line)
                offenders.push(
                  `${file}:${line} 真实 Date.now() + ${offset}ms 是小于 100ms 的微期限：CI 事件循环暂停会让状态在构造后立即过期。`
                  + `请改为注入可控时钟（new Client(..., { now: () => clock.now })）并用 t.mock.timers.tick 推进；`
                  + `若必须真实计时，窗口至少 300ms 并改用有界 waitFor 轮询，或在该行/上一行加 guardrail-exempt: 说明。`,
                )
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

const MIN_CLOSE_BUDGET_NET_HEADROOM_MS = 500

function isCloseHookTarget(expr) {
  if (expr === undefined) return false
  if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.name)) {
    return expr.name.text === 'close'
  }
  if (ts.isElementAccessExpression(expr) && expr.argumentExpression !== undefined) {
    const arg = unwrapParens(expr.argumentExpression)
    return arg !== undefined && ts.isStringLiteralLike(arg) && arg.text === 'close'
  }
  return false
}

function isSetTimeoutCall(call) {
  const callee = unwrapParens(call.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee)) return callee.text === 'setTimeout'
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'setTimeout') {
    return ts.isIdentifier(callee.expression) && (callee.expression.text === 'globalThis' || callee.expression.text === 'global')
  }
  return false
}

function isSubtestOrTestCall(call) {
  if (!ts.isCallExpression(call)) return false
  if (isTestRegistrationCall(call)) return true
  const callee = unwrapParens(call.expression)
  if (callee === undefined) return false
  if (isTestLikeCallExpression(callee)) return true
  if (
    ts.isPropertyAccessExpression(callee)
    && (callee.name.text === 'only' || callee.name.text === 'skip' || callee.name.text === 'todo')
    && ts.isPropertyAccessExpression(callee.expression)
    && callee.expression.name.text === 'test'
  ) {
    return true
  }
  return false
}

function enclosingTestScopeCall(node) {
  let cur = node.parent
  while (cur !== undefined) {
    if (isSubtestOrTestCall(cur)) {
      const cb = testCallbackFor(cur)
      if (cb !== null && nodeWithin(node, cb)) return cur
    }
    cur = cur.parent
  }
  return null
}

function isClearTimeoutCall(call) {
  const callee = unwrapParens(call.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee)) return callee.text === 'clearTimeout'
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'clearTimeout') {
    return ts.isIdentifier(callee.expression) && (callee.expression.text === 'globalThis' || callee.expression.text === 'global')
  }
  return false
}

function collectClearTimeoutCalls(root) {
  const callsByName = new Map()
  const visit = (child) => {
    if (ts.isCallExpression(child) && isClearTimeoutCall(child) && child.arguments.length >= 1) {
      const arg = unwrapParens(child.arguments[0])
      if (arg !== undefined && ts.isIdentifier(arg)) {
        let list = callsByName.get(arg.text)
        if (list === undefined) {
          list = []
          callsByName.set(arg.text, list)
        }
        list.push(child)
      }
    }
    ts.forEachChild(child, visit)
  }
  visit(root)
  return callsByName
}

function assignedTimerName(call) {
  let cur = call
  while (cur.parent !== undefined && ts.isParenthesizedExpression(cur.parent)) cur = cur.parent
  const parent = cur.parent
  if (parent === undefined) return null
  if (ts.isVariableDeclaration(parent) && parent.initializer === cur && ts.isIdentifier(parent.name)) {
    return parent.name.text
  }
  if (
    ts.isBinaryExpression(parent)
    && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && parent.right === cur
  ) {
    const lhs = unwrapParens(parent.left)
    if (lhs !== undefined && ts.isIdentifier(lhs)) return lhs.text
  }
  return null
}

function isPromiseStaticCall(call, method) {
  const callee = unwrapParens(call.expression)
  return callee !== undefined
    && ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === 'Promise'
    && callee.name.text === method
}

function isNewPromiseExpression(node) {
  if (!ts.isNewExpression(node)) return false
  const expr = unwrapParens(node.expression)
  return expr !== undefined && ts.isIdentifier(expr) && expr.text === 'Promise'
}

function isConsoleCallee(expr) {
  const cur = unwrapParens(expr)
  return cur !== undefined
    && ts.isPropertyAccessExpression(cur)
    && ts.isIdentifier(cur.expression)
    && cur.expression.text === 'console'
}

function findDestructuredCloseBinding(name, useNode) {
  let cur = useNode
  while (cur !== undefined) {
    const statements = scopeStatements(cur)
    if (statements !== null) {
      for (const stmt of statements) {
        if (!ts.isVariableStatement(stmt)) continue
        for (const decl of stmt.declarationList.declarations) {
          if (!ts.isObjectBindingPattern(decl.name)) continue
          for (const el of decl.name.elements) {
            if (!ts.isIdentifier(el.name) || el.name.text !== name) continue
            const propName = el.propertyName !== undefined ? getPropertyNameText(el.propertyName) : el.name.text
            return propName === 'close'
          }
        }
      }
    }
    cur = cur.parent
  }
  return false
}

function findAssignedExprInScope(decl, name) {
  let scope = decl.parent
  while (scope !== undefined && scopeStatements(scope) === null) scope = scope.parent
  if (scope === undefined) return null
  let found = null
  const visit = (node) => {
    if (found !== null) return
    if (
      ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = unwrapParens(node.left)
      if (lhs !== undefined && ts.isIdentifier(lhs) && lhs.text === name) {
        found = node.right
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(scope)
  return found
}

function isCloseTargetExpr(expr, seen = new Set()) {
  const cur = unwrapParens(expr)
  if (cur === undefined) return false
  if (isCloseHookTarget(cur)) return true
  if (ts.isPropertyAccessExpression(cur) && ts.isIdentifier(cur.name)) {
    if (cur.name.text === 'call' || cur.name.text === 'apply' || cur.name.text === 'bind') {
      return isCloseTargetExpr(cur.expression, seen)
    }
    return false
  }
  if (ts.isCallExpression(cur)) {
    const callee = unwrapParens(cur.expression)
    if (
      callee !== undefined
      && ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(callee.name)
      && callee.name.text === 'bind'
      && isCloseTargetExpr(callee.expression, seen)
    ) {
      return true
    }
    return false
  }
  if (ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, cur)
    if (decl !== null) {
      if (seen.has(decl)) return false
      seen.add(decl)
      if (ts.isVariableDeclaration(decl)) {
        if (decl.initializer !== undefined) {
          return isCloseTargetExpr(decl.initializer, seen)
        }
        const assigned = findAssignedExprInScope(decl, cur.text)
        if (assigned !== null) return isCloseTargetExpr(assigned, seen)
      }
      return false
    }
    return findDestructuredCloseBinding(cur.text, cur)
  }
  return false
}

function collectParamNames(fnNode) {
  const names = new Set()
  for (const param of fnNode.parameters) {
    if (ts.isIdentifier(param.name)) names.add(param.name.text)
  }
  return names
}

function exprReferencesAnyIdentifier(expr, activeNames, excludedNode = null) {
  if (expr === undefined || activeNames.size === 0) return false
  let found = false
  const visit = (node, names) => {
    if (found || names.size === 0 || node === excludedNode) return
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
      const next = new Set(names)
      for (const p of collectParamNames(node)) next.delete(p)
      if (node.body !== undefined) visit(node.body, next)
      return
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent
      const isPropertyName = parent !== undefined
        && (
          (ts.isPropertyAccessExpression(parent) && parent.name === node)
          || ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node)
        )
      if (!isPropertyName && names.has(node.text)) {
        found = true
        return
      }
    }
    ts.forEachChild(node, (child) => visit(child, names))
  }
  visit(expr, activeNames)
  return found
}

function callInvokesOrForwardsAnyName(callNode, activeNames, excludedNode = null) {
  if (callNode === excludedNode) return false
  const callee = unwrapParens(callNode.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee) && activeNames.has(callee.text)) return true
  if (
    ts.isPropertyAccessExpression(callee)
    && (callee.name.text === 'call' || callee.name.text === 'apply' || callee.name.text === 'bind')
    && ts.isIdentifier(callee.expression)
    && activeNames.has(callee.expression.text)
  ) {
    return true
  }
  if (!isConsoleCallee(callee) && callNode.arguments.some((arg) => exprReferencesAnyIdentifier(arg, activeNames, excludedNode))) {
    return true
  }
  return false
}

function callbackCallsAnyName(cbNode, names) {
  if (names.size === 0) return false
  const cb = unwrapParens(cbNode)
  if (cb === undefined) return false
  if (ts.isIdentifier(cb)) return names.has(cb.text)
  if (ts.isCallExpression(cb)) return callInvokesOrForwardsAnyName(cb, names)
  if (!(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb) || ts.isFunctionDeclaration(cb)) || cb.body === undefined) return false
  const active = new Set(names)
  for (const p of collectParamNames(cb)) active.delete(p)
  if (active.size === 0) return false
  let called = false
  const visit = (node, curNames) => {
    if (called || curNames.size === 0) return
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
      const next = new Set(curNames)
      for (const p of collectParamNames(node)) next.delete(p)
      if (node.body !== undefined) visit(node.body, next)
      return
    }
    if (ts.isCallExpression(node) && callInvokesOrForwardsAnyName(node, curNames)) {
      called = true
      return
    }
    ts.forEachChild(node, (child) => visit(child, curNames))
  }
  visit(cb.body, active)
  return called
}

function nodeCallsAnyNameOutside(root, excludedNode, names) {
  if (root === undefined || names.size === 0) return false
  let called = false
  const visit = (node, curNames) => {
    if (called || curNames.size === 0 || node === excludedNode) return
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
      const next = new Set(curNames)
      for (const p of collectParamNames(node)) next.delete(p)
      if (node.body !== undefined) visit(node.body, next)
      return
    }
    if (ts.isCallExpression(node) && callInvokesOrForwardsAnyName(node, curNames, excludedNode)) {
      called = true
      return
    }
    ts.forEachChild(node, (child) => visit(child, curNames))
  }
  visit(root, names)
  return called
}

function isConcurrentlyClearedTimer(timerCall, timerVar, cb, ctx) {
  const clearCalls = ctx.clearTimeoutCalls.get(timerVar)
  if (clearCalls === undefined || clearCalls.length === 0) return false
  const solePromiseResolver = ctx.activePromiseExpr !== null
    && ctx.activePromiseBody !== null
    && ctx.currentPromiseResolveNames.size > 0
    && callbackCallsAnyName(cb, ctx.currentPromiseResolveNames)
    && !nodeCallsAnyNameOutside(ctx.activePromiseBody, timerCall, ctx.currentPromiseResolveNames)
  for (const clearCall of clearCalls) {
    if (nodeWithin(clearCall, timerCall)) continue
    if (solePromiseResolver && !nodeWithin(clearCall, ctx.activePromiseExpr)) continue
    return true
  }
  return false
}

function callbackDelaysClose(cbNode, paramNames, resolveNames) {
  const cb = unwrapParens(cbNode)
  if (cb === undefined) return false
  if (ts.isIdentifier(cb)) {
    return paramNames.has(cb.text) || resolveNames.has(cb.text) || isCloseTargetExpr(cb)
  }
  if (isCloseTargetExpr(cb)) return true
  if (ts.isCallExpression(cb)) {
    const initialNames = new Set([...paramNames, ...resolveNames])
    return callInvokesOrForwardsAnyName(cb, initialNames)
  }
  if (!(ts.isArrowFunction(cb) || ts.isFunctionExpression(cb) || ts.isFunctionDeclaration(cb)) || cb.body === undefined) return false
  const initialNames = new Set([...paramNames, ...resolveNames])
  for (const p of collectParamNames(cb)) initialNames.delete(p)
  let delays = false
  const visit = (node, activeNames) => {
    if (delays) return
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) {
      const next = new Set(activeNames)
      for (const p of collectParamNames(node)) next.delete(p)
      if (node.body !== undefined) visit(node.body, next)
      return
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      if (callee !== undefined) {
        if (isCloseTargetExpr(callee) || callInvokesOrForwardsAnyName(node, activeNames)) {
          delays = true
          return
        }
      }
    }
    ts.forEachChild(node, (child) => visit(child, activeNames))
  }
  visit(cb.body, initialNames)
  return delays
}

function resolveLocalHookCallback(arg, ctx) {
  const cur = unwrapParens(arg)
  if (cur === undefined) return null
  if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) return { fnNode: cur, decl: null }
  if (ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, cur)
    if (decl !== null && nodeWithin(decl, ctx.hookRoot) && !ctx.evaluatedFnDecls.has(decl)) {
      const fnNode = ts.isFunctionDeclaration(decl)
        ? decl
        : (ts.isVariableDeclaration(decl) && decl.initializer !== undefined ? unwrapParens(decl.initializer) : undefined)
      if (fnNode !== undefined && (ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode) || ts.isFunctionDeclaration(fnNode))) {
        return { fnNode, decl }
      }
    }
  }
  return null
}

function evalParticipatingFnBody(fnNode, ctx, bodyPromiseParticipates) {
  if (fnNode.body === undefined) return 0
  const nextParamNames = new Set(ctx.paramNames)
  const nextResolveNames = new Set(ctx.resolveNames)
  for (const p of collectParamNames(fnNode)) {
    nextParamNames.delete(p)
    nextResolveNames.delete(p)
  }
  return delayInCloseHookNode(fnNode.body, {
    ...ctx,
    paramNames: nextParamNames,
    resolveNames: nextResolveNames,
    promiseParticipates: !ts.isBlock(fnNode.body) && bodyPromiseParticipates,
  })
}

function delayInCloseHookNode(node, ctx) {
  if (node === undefined) return 0
  if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return 0
  if (ts.isParenthesizedExpression(node)) return delayInCloseHookNode(node.expression, ctx)
  if (ts.isVoidExpression(node)) {
    return delayInCloseHookNode(node.expression, { ...ctx, promiseParticipates: false })
  }
  if (ts.isAwaitExpression(node)) {
    return delayInCloseHookNode(node.expression, { ...ctx, promiseParticipates: true })
  }
  if (ts.isReturnStatement(node)) {
    return node.expression !== undefined
      ? delayInCloseHookNode(node.expression, { ...ctx, promiseParticipates: true })
      : 0
  }
  if (ts.isBlock(node)) {
    let sum = 0
    const stmtCtx = ctx.promiseParticipates ? { ...ctx, promiseParticipates: false } : ctx
    for (const stmt of node.statements) sum += delayInCloseHookNode(stmt, stmtCtx)
    return sum
  }
  if (ts.isIfStatement(node)) {
    const branchCtx = ctx.promiseParticipates ? { ...ctx, promiseParticipates: false } : ctx
    const thenDelay = delayInCloseHookNode(node.thenStatement, branchCtx)
    const elseDelay = node.elseStatement !== undefined ? delayInCloseHookNode(node.elseStatement, branchCtx) : 0
    return Math.max(thenDelay, elseDelay)
  }
  if (ts.isConditionalExpression(node)) {
    return Math.max(delayInCloseHookNode(node.whenTrue, ctx), delayInCloseHookNode(node.whenFalse, ctx))
  }
  if (ts.isIdentifier(node)) {
    if (!ctx.promiseParticipates) return 0
    const decl = findLexicalBinding(node.text, node)
    if (
      decl !== null
      && ts.isVariableDeclaration(decl)
      && decl.initializer !== undefined
      && nodeWithin(decl, ctx.hookRoot)
      && !ctx.evaluatedPromiseDecls.has(decl)
    ) {
      ctx.evaluatedPromiseDecls.add(decl)
      return delayInCloseHookNode(decl.initializer, ctx)
    }
    return 0
  }
  if (ts.isCallExpression(node)) {
    if (isPromiseStaticCall(node, 'race')) return 0
    if (isPromiseStaticCall(node, 'all') || isPromiseStaticCall(node, 'allSettled')) {
      if (!ctx.promiseParticipates) return 0
      const firstArg = node.arguments.length > 0 ? unwrapParens(node.arguments[0]) : undefined
      if (firstArg !== undefined && ts.isArrayLiteralExpression(firstArg)) {
        let maxParallel = 0
        for (const el of firstArg.elements) {
          const d = delayInCloseHookNode(el, { ...ctx, promiseParticipates: true })
          if (d > maxParallel) maxParallel = d
        }
        return maxParallel
      }
      return 0
    }
    const callee = unwrapParens(node.expression)
    if (
      callee !== undefined
      && ts.isPropertyAccessExpression(callee)
      && ts.isIdentifier(callee.name)
      && (callee.name.text === 'then' || callee.name.text === 'finally' || callee.name.text === 'catch')
    ) {
      const chainDelaysClose = ctx.promiseParticipates
        || node.arguments.some((arg) => callbackDelaysClose(arg, ctx.paramNames, ctx.resolveNames))
      if (!chainDelaysClose) {
        return delayInCloseHookNode(callee.expression, { ...ctx, promiseParticipates: false })
      }
      const receiverDelay = delayInCloseHookNode(callee.expression, { ...ctx, promiseParticipates: true })
      let handlerDelay = 0
      for (const arg of node.arguments) {
        const fn = unwrapParens(arg)
        if (fn !== undefined && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          const d = evalParticipatingFnBody(fn, ctx, true)
          if (d > handlerDelay) handlerDelay = d
        }
      }
      return receiverDelay + handlerDelay
    }
    if (callee !== undefined && (ts.isArrowFunction(callee) || ts.isFunctionExpression(callee))) {
      const iifeParticipates = ctx.promiseParticipates || callbackDelaysClose(callee, ctx.paramNames, ctx.resolveNames)
      if (!iifeParticipates) return 0
      return evalParticipatingFnBody(callee, ctx, ctx.promiseParticipates)
    }
    if (callee !== undefined && ts.isIdentifier(callee)) {
      const decl = findLexicalBinding(callee.text, callee)
      if (decl !== null && nodeWithin(decl, ctx.hookRoot) && !ctx.evaluatedFnDecls.has(decl)) {
        const fnNode = ts.isFunctionDeclaration(decl)
          ? decl
          : (ts.isVariableDeclaration(decl) && decl.initializer !== undefined ? unwrapParens(decl.initializer) : undefined)
        if (fnNode !== undefined && (ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode) || ts.isFunctionDeclaration(fnNode))) {
          const callParticipates = ctx.promiseParticipates || callbackDelaysClose(fnNode, ctx.paramNames, ctx.resolveNames)
          if (callParticipates) {
            ctx.evaluatedFnDecls.add(decl)
            return evalParticipatingFnBody(fnNode, ctx, ctx.promiseParticipates)
          }
          return 0
        }
      }
    }
    if (isSetTimeoutCall(node) && node.arguments.length >= 2) {
      if (ctx.evaluatedTimerNodes.has(node)) return 0
      const cb = unwrapParens(node.arguments[0])
      const timerVar = assignedTimerName(node)
      if (timerVar !== null && isConcurrentlyClearedTimer(node, timerVar, cb, ctx)) return 0
      const delay = resolveNumericConstant(node.arguments[1], node.arguments[1])
      const nestedDelay = cb !== undefined && (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && cb.body !== undefined
        ? evalParticipatingFnBody(cb, { ...ctx, promiseParticipates: false }, false)
        : 0
      if (nestedDelay > 0 || callbackDelaysClose(cb, ctx.paramNames, ctx.resolveNames)) {
        ctx.evaluatedTimerNodes.add(node)
        return (delay !== null && delay > 0 ? delay : 0) + nestedDelay
      }
      return 0
    }
    if (callee !== undefined && isCloseTargetExpr(callee)) {
      const isApply = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'apply'
      const evalCloseArg = (arg) => {
        const resolved = resolveLocalHookCallback(arg, ctx)
        if (resolved !== null) {
          if (resolved.decl !== null) ctx.evaluatedFnDecls.add(resolved.decl)
          return evalParticipatingFnBody(resolved.fnNode, ctx, false)
        }
        return delayInCloseHookNode(arg, { ...ctx, promiseParticipates: false })
      }
      let sum = 0
      for (let i = 0; i < node.arguments.length; i += 1) {
        const arg = unwrapParens(node.arguments[i])
        if (isApply && i === 1 && arg !== undefined && ts.isArrayLiteralExpression(arg)) {
          for (const el of arg.elements) sum += evalCloseArg(el)
        } else if (arg !== undefined) {
          sum += evalCloseArg(arg)
        }
      }
      return sum
    }
  }
  if (isNewPromiseExpression(node) && node.arguments !== undefined && node.arguments.length >= 1) {
    if (!ctx.promiseParticipates) return 0
    if (ctx.evaluatedPromiseNodes.has(node)) return 0
    ctx.evaluatedPromiseNodes.add(node)
    const exec = unwrapParens(node.arguments[0])
    if (exec !== undefined && (ts.isArrowFunction(exec) || ts.isFunctionExpression(exec)) && exec.body !== undefined) {
      const currentPromiseResolveNames = new Set()
      const nextResolveNames = new Set(ctx.resolveNames)
      if (exec.parameters.length >= 1 && ts.isIdentifier(exec.parameters[0].name)) {
        currentPromiseResolveNames.add(exec.parameters[0].name.text)
        nextResolveNames.add(exec.parameters[0].name.text)
      }
      if (exec.parameters.length >= 2 && ts.isIdentifier(exec.parameters[1].name)) {
        currentPromiseResolveNames.add(exec.parameters[1].name.text)
        nextResolveNames.add(exec.parameters[1].name.text)
      }
      return delayInCloseHookNode(exec.body, {
        ...ctx,
        resolveNames: nextResolveNames,
        activePromiseExpr: node,
        activePromiseBody: exec.body,
        currentPromiseResolveNames,
        promiseParticipates: false,
      })
    }
    return 0
  }
  let sum = 0
  const childCtx = ctx.promiseParticipates ? { ...ctx, promiseParticipates: false } : ctx
  ts.forEachChild(node, (child) => {
    sum += delayInCloseHookNode(child, childCtx)
  })
  return sum
}

function injectedDelayInCloseHook(fnNode) {
  if (fnNode.body === undefined) return 0
  const paramNames = collectParamNames(fnNode)
  const clearTimeoutCalls = collectClearTimeoutCalls(fnNode.body)
  return delayInCloseHookNode(fnNode.body, {
    hookRoot: fnNode.body,
    paramNames,
    resolveNames: new Set(),
    clearTimeoutCalls,
    activePromiseExpr: null,
    activePromiseBody: null,
    currentPromiseResolveNames: new Set(),
    promiseParticipates: !ts.isBlock(fnNode.body),
    evaluatedPromiseDecls: new Set(),
    evaluatedPromiseNodes: new Set(),
    evaluatedTimerNodes: new Set(),
    evaluatedFnDecls: new Set(),
  })
}

function resolveCloseHookFunction(expr) {
  let cur = unwrapParens(expr)
  const seen = new Set()
  while (cur !== undefined && ts.isIdentifier(cur)) {
    const decl = findLexicalBinding(cur.text, cur)
    if (!decl || seen.has(decl)) return null
    seen.add(decl)
    if (ts.isFunctionDeclaration(decl)) return decl
    if (decl.initializer !== undefined) {
      cur = unwrapParens(decl.initializer)
    } else {
      return null
    }
  }
  if (cur !== undefined && (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur) || ts.isFunctionDeclaration(cur))) {
    return cur
  }
  return null
}

function injectedCloseHookDelayMs(node) {
  const testCall = enclosingTestScopeCall(node)
  if (testCall === null) return 0
  const callback = testCallbackFor(testCall)
  if (callback === null || callback.body === undefined) return 0
  let totalDelay = 0
  const visit = (child) => {
    if (ts.isCallExpression(child) && (isSuiteCallExpression(child.expression) || isSubtestOrTestCall(child))) return
    if (ts.isBinaryExpression(child) && child.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const lhs = unwrapParens(child.left)
      if (isCloseHookTarget(lhs)) {
        const fnNode = resolveCloseHookFunction(child.right)
        if (fnNode !== null && fnNode.body !== undefined) {
          totalDelay += injectedDelayInCloseHook(fnNode)
        }
        return
      }
    }
    ts.forEachChild(child, visit)
  }
  visit(callback.body)
  return totalDelay
}

function checkCloseBudgetValue(offenders, file, sf, node, value) {
  if (value === null) return
  if (value < 300) {
    reportNarrowCloseBudget(offenders, file, sf, node, value)
    return
  }
  const injectedDelayMs = injectedCloseHookDelayMs(node)
  if (injectedDelayMs > 0 && value - injectedDelayMs < MIN_CLOSE_BUDGET_NET_HEADROOM_MS) {
    reportNarrowNetCloseBudget(offenders, file, sf, node, value, injectedDelayMs)
  }
}

function scanNarrowCloseBudgets(files) {
  const offenders = []
  for (const { file, text } of files) {
    const { sf } = parseTestHygieneSource(file, text)
    const visit = (node) => {
      if (ts.isPropertyAssignment(node)) {
        if (getPropertyNameText(node.name) === 'closeBudgetMs') {
          const value = resolveNumericConstant(node.initializer, node.initializer)
          checkCloseBudgetValue(offenders, file, sf, node, value)
        }
      } else if (ts.isShorthandPropertyAssignment(node) && node.name.text === 'closeBudgetMs') {
        const value = resolveNumericConstant(node.name, node.name)
        checkCloseBudgetValue(offenders, file, sf, node, value)
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function reportNarrowCloseBudget(offenders, file, sf, node, value) {
  offenders.push(
    `${file}:${lineOf(sf, node)} closeBudgetMs: ${value} 小于 300ms：CI 负载下 UDP/WS/HTTP 前置关停步骤会先耗尽预算，`
    + `跳过预期分支并抛出 gateway close budget exhausted。请设为 >=300（推荐 closeBudgetMs: 450, abortStepBudgetMs: 180），并同步调整 elapsed 上界断言。`,
  )
}

function reportNarrowNetCloseBudget(offenders, file, sf, node, value, injectedDelayMs) {
  const netHeadroomMs = value - injectedDelayMs
  offenders.push(
    `${file}:${lineOf(sf, node)} closeBudgetMs: ${value} 扣除同作用域关停钩子注入延迟 ${injectedDelayMs}ms 后仅剩 ${netHeadroomMs}ms 净余量（< ${MIN_CLOSE_BUDGET_NET_HEADROOM_MS}ms）：`
    + `并发 CI 抖动下剩余关停步骤易超时。请使用 telemetryCloseBudgetMs 解耦遥测上限并增大 closeBudgetMs（保证净余量 >= ${MIN_CLOSE_BUDGET_NET_HEADROOM_MS}ms）。`,
  )
}

function callLooksLikePosixModeAssertion(call, modeVars) {
  let hasOctal = false
  let hasModeRef = false
  const visit = (node) => {
    if (ts.isNumericLiteral(node) && /^0[oO][0-7]+$/.test(node.getText(call.getSourceFile()))) hasOctal = true
    if (ts.isIdentifier(node)) {
      const parent = node.parent
      const isPropertyName = parent !== undefined
        && (ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent))
        && parent.name === node
      if (!isPropertyName && (node.text === 'mode' || modeVars.has(node.text))) hasModeRef = true
    }
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.name.text === 'mode') {
      hasModeRef = true
    }
    ts.forEachChild(node, visit)
  }
  visit(call)
  return hasOctal && hasModeRef
}

function expressionReferencesModeOrOctal(node, modeVars) {
  let hasOctal = false
  let hasModeRef = false
  const visit = (child) => {
    if (ts.isNumericLiteral(child) && /^0[oO][0-7]+$/.test(child.getText(node.getSourceFile()))) hasOctal = true
    if (ts.isIdentifier(child)) {
      if (child.text === 'mode' || modeVars.has(child.text)) hasModeRef = true
    }
    if (ts.isPropertyAccessExpression(child) && ts.isIdentifier(child.name) && child.name.text === 'mode') {
      hasModeRef = true
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return hasOctal && hasModeRef
}

function isAssertCallExpression(call) {
  if (!ts.isCallExpression(call)) return false
  const callee = call.expression
  if (ts.isIdentifier(callee)) return callee.text === 'assert'
  if (ts.isPropertyAccessExpression(callee)) {
    let base = callee.expression
    while (ts.isPropertyAccessExpression(base)) base = base.expression
    return ts.isIdentifier(base) && base.text === 'assert'
  }
  return false
}

function scanBarePosixModeAssertions(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (!/0[oO][0-7]+/.test(text)) continue
    const { sf } = parseTestHygieneSource(file, text)
    const modeVars = new Set()
    const collectModeVars = (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
        const initText = node.initializer.getText(sf)
        if (initText.includes('.mode') || /\b(?:statSync|lstatSync|fstatSync)\b/.test(initText)) {
          modeVars.add(node.name.text)
        }
      }
      ts.forEachChild(node, collectModeVars)
    }
    ts.forEachChild(sf, collectModeVars)

    const guardedInTest = (node) => hasControlFlowPlatformGuard(node)
      || hasEarlyExitPlatformGuard(node)
      || hasWinSkipGuard(node)
    const reported = new Set()
    const report = (node, reason) => {
      const line = lineOf(sf, node)
      if (reported.has(line)) return
      reported.add(line)
      offenders.push(
        `${file}:${line} ${reason}：裸 POSIX 文件权限位断言在 Windows 上不成立（stat.mode 不代表 POSIX 权限）。`
        + `请用 if (process.platform !== 'win32') 包裹该断言/权限检查（或给该用例加 { skip: process.platform === 'win32' }）。`,
      )
    }
    const visit = (node) => {
      if (isAssertCallExpression(node) && callLooksLikePosixModeAssertion(node, modeVars)) {
        if (!guardedInTest(node)) report(node, '无平台守卫的 0o600/0o777 权限位断言')
      } else if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind
        if (
          op === ts.SyntaxKind.AmpersandToken
          || op === ts.SyntaxKind.EqualsEqualsEqualsToken
          || op === ts.SyntaxKind.ExclamationEqualsEqualsToken
          || op === ts.SyntaxKind.EqualsEqualsToken
          || op === ts.SyntaxKind.ExclamationEqualsToken
        ) {
          const leftMode = ts.isPropertyAccessExpression(unwrapParens(node.left))
            && unwrapParens(node.left).name?.text === 'mode'
          const rightMode = ts.isPropertyAccessExpression(unwrapParens(node.right))
            && unwrapParens(node.right).name?.text === 'mode'
          if ((leftMode || rightMode) && expressionReferencesModeOrOctal(node, modeVars)) {
            if (!guardedInTest(node)) report(node, '无平台守卫的 POSIX 权限位运算/比较')
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function testHygieneScanInputs() {
  const files = []
  for (const dir of ['test', 'gateway-server/test']) {
    for (const name of fs.readdirSync(path.join(root, dir)).sort()) {
      if (!/\.test\.(cjs|mjs)$/.test(name)) continue
      const file = `${dir}/${name}`
      files.push({ file, text: read(file) })
    }
  }
  return files
}

function allTestAndHelperScanInputs() {
  const files = []
  for (const dir of ['test', 'gateway-server/test']) {
    for (const rel of walk(path.join(root, dir)).sort()) {
      if (!/\.(?:cjs|mjs|js|ts)$/.test(rel)) continue
      const file = `${dir}/${rel}`
      files.push({ file, text: read(file) })
    }
  }
  return files
}

const WAIT_HELPER_ALLOWED_FILES = new Set([
  'test/helpers/wait.cjs',
  'gateway-server/test/helpers/fixtures.mjs',
])

const DUPLICATE_WAIT_HELPER_RE = /^(?:waitFor|waitUntil)$/

function scanDuplicateWaitHelpers(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (WAIT_HELPER_ALLOWED_FILES.has(file)) continue
    const sf = getCachedSourceFile(file, text)
    const recommended = file.startsWith('gateway-server/')
      ? 'gateway-server/test/helpers/fixtures.mjs（或 test/helpers/wait.cjs）'
      : 'test/helpers/wait.cjs'
    const visit = (node) => {
      if (ts.isFunctionDeclaration(node) && node.name && DUPLICATE_WAIT_HELPER_RE.test(node.name.text)) {
        offenders.push(
          `${file}:${lineOf(sf, node)} 禁止在测试中重复定义 ${node.name.text}()：`
          + `本地副本易退化为非单调 Date.now() 或漂移语义。请统一复用 ${recommended} 导出的单调时钟 waitFor。`,
        )
      } else if (
        ts.isVariableDeclaration(node)
        && ts.isIdentifier(node.name)
        && DUPLICATE_WAIT_HELPER_RE.test(node.name.text)
        && node.initializer !== undefined
      ) {
        const init = unwrapParens(node.initializer)
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          offenders.push(
            `${file}:${lineOf(sf, node)} 禁止在测试中重复定义 ${node.name.text} 函数：`
            + `本地副本易退化为非单调 Date.now() 或漂移语义。请统一复用 ${recommended} 导出的单调时钟 waitFor。`,
          )
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

const HTTP_MODULE_SPECIFIERS = new Set(['node:http', 'http', 'node:https', 'https'])
const SHARED_SERVER_CLEANUP_MODULES = new Map([
  ['./helpers/client-routes-harness.cjs', new Set(['closeServer'])],
  ['../helpers/client-routes-harness.cjs', new Set(['closeServer'])],
  ['./util.cjs', new Set(['stopAll'])],
  ['../util.cjs', new Set(['stopAll'])],
])

function scanHttpCreateServerWithoutKeepAliveTeardown(files) {
  const offenders = []
  for (const { file, text } of files) {
    const sf = getCachedSourceFile(file, text)
    const httpNamespaceBindings = new Set(['http', 'https'])
    const httpCreateServerBindings = new Set()
    const sharedCleanupBindings = new Set()

    const collectImports = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        const clause = node.importClause
        if (HTTP_MODULE_SPECIFIERS.has(spec)) {
          if (clause?.name) httpNamespaceBindings.add(clause.name.text)
          if (clause?.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              httpNamespaceBindings.add(clause.namedBindings.name.text)
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const el of clause.namedBindings.elements) {
                const orig = (el.propertyName ?? el.name).text
                if (orig === 'createServer') httpCreateServerBindings.add(el.name.text)
              }
            }
          }
        } else if (SHARED_SERVER_CLEANUP_MODULES.has(spec) && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          const allowed = SHARED_SERVER_CLEANUP_MODULES.get(spec)
          for (const el of clause.namedBindings.elements) {
            const orig = (el.propertyName ?? el.name).text
            if (allowed.has(orig)) sharedCleanupBindings.add(el.name.text)
          }
        }
      } else if (
        ts.isVariableDeclaration(node)
        && node.initializer !== undefined
        && ts.isCallExpression(node.initializer)
        && ts.isIdentifier(node.initializer.expression)
        && node.initializer.expression.text === 'require'
        && node.initializer.arguments.length >= 1
        && ts.isStringLiteral(node.initializer.arguments[0])
      ) {
        const spec = node.initializer.arguments[0].text
        if (HTTP_MODULE_SPECIFIERS.has(spec)) {
          if (ts.isIdentifier(node.name)) {
            httpNamespaceBindings.add(node.name.text)
          } else if (ts.isObjectBindingPattern(node.name)) {
            for (const el of node.name.elements) {
              if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue
              const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
              if (orig === 'createServer') httpCreateServerBindings.add(el.name.text)
            }
          }
        } else if (SHARED_SERVER_CLEANUP_MODULES.has(spec) && ts.isObjectBindingPattern(node.name)) {
          const allowed = SHARED_SERVER_CLEANUP_MODULES.get(spec)
          for (const el of node.name.elements) {
            if (!ts.isBindingElement(el) || !ts.isIdentifier(el.name)) continue
            const orig = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text
            if (allowed.has(orig)) sharedCleanupBindings.add(el.name.text)
          }
        }
      }
      ts.forEachChild(node, collectImports)
    }
    ts.forEachChild(sf, collectImports)

    const createServerLines = []
    let hasKeepAliveTeardown = false

    const inspect = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(node.expression)
        if (callee !== undefined) {
          if (
            ts.isPropertyAccessExpression(callee)
            && callee.name.text === 'createServer'
            && ts.isIdentifier(unwrapParens(callee.expression))
            && httpNamespaceBindings.has(unwrapParens(callee.expression).text)
          ) {
            createServerLines.push(lineOf(sf, node))
          } else if (ts.isIdentifier(callee) && httpCreateServerBindings.has(callee.text)) {
            createServerLines.push(lineOf(sf, node))
          }

          if (ts.isIdentifier(callee) && (callee.text === 'closeServerGracefully' || sharedCleanupBindings.has(callee.text))) {
            hasKeepAliveTeardown = true
          } else if (
            ts.isPropertyAccessExpression(callee)
            && (callee.name.text === 'closeAllConnections' || callee.name.text === 'closeServerGracefully')
          ) {
            hasKeepAliveTeardown = true
          }
        }
      } else if (
        ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isPropertyAccessExpression(unwrapParens(node.left))
      ) {
        const prop = unwrapParens(node.left).name.text
        if (prop === 'keepAliveTimeout' && ts.isNumericLiteral(unwrapParens(node.right)) && Number(unwrapParens(node.right).text) === 0) {
          hasKeepAliveTeardown = true
        } else if (prop === 'headersTimeout') {
          hasKeepAliveTeardown = true
        }
      } else if (
        ts.isPropertyAccessExpression(node)
        && node.name.text === 'closeAllConnections'
      ) {
        hasKeepAliveTeardown = true
      }
      ts.forEachChild(node, inspect)
    }
    ts.forEachChild(sf, inspect)

    if (createServerLines.length > 0 && !hasKeepAliveTeardown) {
      const cleanupHint = file.startsWith('gateway-server/')
        ? 'gateway-server/test/helpers/cleanup.mjs（或 test/helpers/cleanup.cjs）中的 closeServerGracefully()'
        : 'test/helpers/cleanup.cjs 中的 closeServerGracefully()'
      offenders.push(
        `${file}:${createServerLines[0]} 使用 http/https.createServer 但缺少 keep-alive 连接收尾：`
        + `undici fetch() 的空闲 keep-alive 连接会阻塞 server.close() 导致测试卡死。`
        + `请改用 ${cleanupHint}、调用 server.closeAllConnections?.() 或设置 server.keepAliveTimeout = 0。`,
      )
    }
  }
  return offenders
}

const TEMP_DIR_ALWAYS_REMOVE_CALLEES = new Set(['rmdirSync', 'rmdir', 'rmTempDirSync'])
const TEMP_DIR_CONDITIONAL_REMOVE_CALLEES = new Set(['rmSync', 'rm'])
const RESOURCE_TEARDOWN_METHODS = new Set(['stop', 'close', 'kill', 'dispose', 'reset'])
const RESOURCE_TEARDOWN_HELPER_RE = /^(?:close|stop|kill|dispose)(?:[A-Z]|$)/
const SERVER_CLOSE_METHODS = new Set(['close', 'closeAllConnections', 'destroy'])
const CLEANUP_LOOP_NAME_RE = /cleanup|dispose|unmount|teardown/i

function rmCallHasRecursiveOption(callNode) {
  if (callNode.arguments.length < 2) return false
  const opts = unwrapParens(callNode.arguments[1])
  if (!opts) return false
  if (opts.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(opts) && opts.text === 'undefined')) {
    return false
  }
  if (!ts.isObjectLiteralExpression(opts)) {
    // Non-literal options expression (e.g. RM_RETRY_OPTIONS): conservatively treat as recursive.
    return true
  }
  let hasSpread = false
  let explicitRecursive
  for (const prop of opts.properties) {
    if (ts.isSpreadAssignment(prop)) {
      hasSpread = true
      continue
    }
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === 'recursive') {
      explicitRecursive = true
      continue
    }
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (key === 'recursive') {
        const val = unwrapParens(prop.initializer)
        explicitRecursive = !(val && val.kind === ts.SyntaxKind.FalseKeyword)
      }
    }
  }
  if (explicitRecursive !== undefined) return explicitRecursive
  return hasSpread
}

function callbackRemovesTempDir(callbackNode) {
  let found = false
  const visit = (node) => {
    if (found) return
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      let name = null
      if (ts.isIdentifier(callee)) {
        name = callee.text
      } else if (ts.isPropertyAccessExpression(callee)) {
        name = callee.name.text
      }
      if (name && TEMP_DIR_ALWAYS_REMOVE_CALLEES.has(name)) {
        found = true
        return
      }
      if (name && TEMP_DIR_CONDITIONAL_REMOVE_CALLEES.has(name) && rmCallHasRecursiveOption(node)) {
        found = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(callbackNode, visit)
  return found
}

function isMockTimersResetCall(callNode) {
  if (!ts.isCallExpression(callNode)) return false
  const callee = unwrapParens(callNode.expression)
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'reset') return false
  const timersExpr = unwrapParens(callee.expression)
  if (!ts.isPropertyAccessExpression(timersExpr) || timersExpr.name.text !== 'timers') return false
  const mockExpr = unwrapParens(timersExpr.expression)
  return ts.isPropertyAccessExpression(mockExpr) && mockExpr.name.text === 'mock'
}

function isGlobalThisPropAccess(node) {
  const expr = unwrapParens(node)
  if (ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr)) {
    const base = unwrapParens(expr.expression)
    return ts.isIdentifier(base) && (base.text === 'globalThis' || base.text === 'global')
  }
  return false
}

function isHttpRequestPropAccess(node) {
  const expr = unwrapParens(node)
  if (!ts.isPropertyAccessExpression(expr) || expr.name.text !== 'request') return false
  const base = unwrapParens(expr.expression)
  return ts.isIdentifier(base) && (base.text === 'http' || base.text === 'https')
}

function callbackRestoresEnvironment(callbackNode) {
  let found = false
  const visit = (node) => {
    if (found) return
    if (ts.isCallExpression(node)) {
      if (isMockTimersResetCall(node)) {
        found = true
        return
      }
      const callee = unwrapParens(node.expression)
      if (
        ts.isPropertyAccessExpression(callee)
        && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'Object'
        && callee.name.text === 'defineProperty'
        && node.arguments.length >= 1
      ) {
        const target = unwrapParens(node.arguments[0])
        if (ts.isIdentifier(target) && (target.text === 'globalThis' || target.text === 'global')) {
          found = true
          return
        }
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      if (isGlobalThisPropAccess(node.left) || isHttpRequestPropAccess(node.left)) {
        found = true
        return
      }
    } else if (ts.isDeleteExpression(node)) {
      if (isGlobalThisPropAccess(node.expression)) {
        found = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(callbackNode, visit)
  return found
}

const SERVER_CLOSE_RECEIVER_RE = /(?:server|srv|gateway|edge|http|https|wss|listener)/i

const SERVER_FACTORY_CALL_RE = /^(?:start|create).*?(?:Server|Gateway|Edge|Listener)(?:[A-Z]|$)/

function isServerFactoryCall(expr) {
  let target = unwrapParens(expr)
  while (target && ts.isAwaitExpression(target)) {
    target = unwrapParens(target.expression)
  }
  if (!target || !ts.isCallExpression(target)) return false
  const callee = unwrapParens(target.expression)
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'createServer') {
    return true
  }
  if (ts.isIdentifier(callee) && SERVER_FACTORY_CALL_RE.test(callee.text)) {
    return true
  }
  return false
}

function isServerLikeReceiver(expr, serverVars = null) {
  const target = unwrapParens(expr)
  if (ts.isIdentifier(target)) {
    return SERVER_CLOSE_RECEIVER_RE.test(target.text) || Boolean(serverVars?.has(target.text))
  }
  if (ts.isPropertyAccessExpression(target)) {
    return SERVER_CLOSE_RECEIVER_RE.test(target.name.text) || Boolean(serverVars?.has(target.name.text))
  }
  return false
}

function isServerCloseCall(callNode, serverVars = null) {
  if (!ts.isCallExpression(callNode)) return false
  const callee = unwrapParens(callNode.expression)
  if (ts.isPropertyAccessExpression(callee) && SERVER_CLOSE_METHODS.has(callee.name.text)) {
    if (callee.name.text === 'closeAllConnections' || isServerLikeReceiver(callee.expression, serverVars)) {
      return true
    }
  }
  if (ts.isIdentifier(callee) && /^close(?:Server|Gateway|Edge|Listener)(?:[A-Z]|$)/.test(callee.text)) {
    return true
  }
  return false
}

function callbackClosesServer(callbackNode, serverVars = null) {
  let found = false
  const visit = (node) => {
    if (found) return
    if (isServerCloseCall(node, serverVars)) {
      found = true
      return
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(callbackNode, visit)
  return found
}

function classifyPrereqCleanup(callbackNode, helperName = null, serverVars = null) {
  const prefix = helperName ? `辅助函数 ${helperName} 注册的` : ''
  if (callbackRemovesTempDir(callbackNode)) {
    return { kind: 'temp-dir', priority: 3, label: `${prefix}临时目录删除`, helperName }
  }
  if (callbackRestoresEnvironment(callbackNode)) {
    return { kind: 'env-restore', priority: 2, label: `${prefix}环境恢复`, helperName }
  }
  if (callbackClosesServer(callbackNode, serverVars)) {
    return { kind: 'server-close', priority: 1, label: `${prefix}服务端关闭`, helperName }
  }
  return null
}

function nodeContainsCallExpression(node) {
  let found = false
  const visit = (child) => {
    if (found) return
    if (ts.isCallExpression(child)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function expressionMatchesCleanupName(node) {
  let found = false
  const visit = (child) => {
    if (found) return
    if (ts.isIdentifier(child) && CLEANUP_LOOP_NAME_RE.test(child.text)) {
      found = true
      return
    }
    ts.forEachChild(child, visit)
  }
  visit(node)
  return found
}

function callbackTearsDownResource(callbackNode, { excludeServerClose = false, serverVars = null } = {}) {
  let found = false
  const visit = (node) => {
    if (found) return
    if (ts.isCallExpression(node)) {
      if (isMockTimersResetCall(node)) {
        return
      }
      if (excludeServerClose && isServerCloseCall(node, serverVars)) {
        return
      }
      const callee = unwrapParens(node.expression)
      if (ts.isPropertyAccessExpression(callee)) {
        if (RESOURCE_TEARDOWN_METHODS.has(callee.name.text) || RESOURCE_TEARDOWN_HELPER_RE.test(callee.name.text)) {
          found = true
          return
        }
        if (callee.name.text === 'forEach' && expressionMatchesCleanupName(callee.expression)) {
          found = true
          return
        }
      }
      if (ts.isIdentifier(callee) && RESOURCE_TEARDOWN_HELPER_RE.test(callee.text)) {
        found = true
        return
      }
    } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      if (expressionMatchesCleanupName(node.expression) && nodeContainsCallExpression(node.statement)) {
        found = true
        return
      }
    } else if (ts.isForStatement(node)) {
      if (expressionMatchesCleanupName(node) && nodeContainsCallExpression(node.statement)) {
        found = true
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(callbackNode, visit)
  return found
}

function findCreateCleanupStackParamIndex(expr, paramIndexByName, shadowed) {
  let matched = null
  const visit = (node) => {
    if (matched !== null || !node) return
    if (ts.isFunctionLike(node)) return
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      if (ts.isIdentifier(callee) && callee.text === 'createCleanupStack' && node.arguments.length >= 1) {
        const arg = unwrapParens(node.arguments[0])
        if (arg && ts.isIdentifier(arg) && paramIndexByName.has(arg.text) && !shadowed.has(arg.text)) {
          matched = paramIndexByName.get(arg.text)
          return
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(expr)
  return matched
}

function collectServerVar(node, serverVars) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
    if (isServerFactoryCall(node.initializer)) {
      serverVars.add(node.name.text)
    }
  } else if (
    ts.isBinaryExpression(node)
    && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    && ts.isIdentifier(node.left)
    && isServerFactoryCall(node.right)
  ) {
    serverVars.add(node.left.text)
  }
}

function pickHigherPriorityPrereq(a, b) {
  if (!a) return b ?? null
  if (!b) return a
  return b.priority > a.priority ? b : a
}

function collectLocalAfterCleanupHelpers(sf) {
  const helpers = new Map()
  const inspectHelper = (name, fnNode) => {
    if (!name || !fnNode || !fnNode.body || !fnNode.parameters || fnNode.parameters.length === 0) return
    const paramIndexByName = new Map()
    fnNode.parameters.forEach((param, idx) => {
      if (ts.isIdentifier(param.name)) {
        paramIndexByName.set(param.name.text, idx)
      }
    })
    if (paramIndexByName.size === 0) return

    const summaryByParam = new Map()
    const serverVars = new Set()
    const recordCallback = (paramIndex, cb) => {
      const current = summaryByParam.get(paramIndex) ?? {
        paramIndex,
        prereq: null,
        tearsDownResource: false,
        tearsDownNonServerResource: false,
      }
      const nextPrereq = classifyPrereqCleanup(cb, name, serverVars)
      current.prereq = pickHigherPriorityPrereq(current.prereq, nextPrereq)
      if (callbackTearsDownResource(cb, { serverVars })) {
        current.tearsDownResource = true
      }
      if (callbackTearsDownResource(cb, { excludeServerClose: true, serverVars })) {
        current.tearsDownNonServerResource = true
      }
      summaryByParam.set(paramIndex, current)
    }
    const recordTempDir = (paramIndex) => {
      const current = summaryByParam.get(paramIndex) ?? {
        paramIndex,
        prereq: null,
        tearsDownResource: false,
        tearsDownNonServerResource: false,
      }
      const nextPrereq = { kind: 'temp-dir', priority: 3, label: `辅助函数 ${name} 注册的临时目录删除`, helperName: name }
      current.prereq = pickHigherPriorityPrereq(current.prereq, nextPrereq)
      summaryByParam.set(paramIndex, current)
    }

    const cleanupStackParamByVar = new Map()
    const visit = (node, shadowed) => {
      if (node !== fnNode && ts.isFunctionLike(node)) {
        const nextShadowed = new Set(shadowed)
        for (const p of node.parameters ?? []) {
          if (ts.isIdentifier(p.name)) nextShadowed.add(p.name.text)
        }
        ts.forEachChild(node, (child) => visit(child, nextShadowed))
        return
      }
      collectServerVar(node, serverVars)
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const stackParamIndex = findCreateCleanupStackParamIndex(node.initializer, paramIndexByName, shadowed)
        if (stackParamIndex !== null) {
          cleanupStackParamByVar.set(node.name.text, stackParamIndex)
        }
      }
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(node.expression)
        if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
          const receiverName = callee.expression.text
          const methodName = callee.name.text
          if (
            methodName === 'after'
            && node.arguments.length >= 1
            && paramIndexByName.has(receiverName)
            && !shadowed.has(receiverName)
          ) {
            recordCallback(paramIndexByName.get(receiverName), node.arguments[0])
          } else if (cleanupStackParamByVar.has(receiverName) && !shadowed.has(receiverName)) {
            const stackParamIndex = cleanupStackParamByVar.get(receiverName)
            if (methodName === 'rmTempDir') {
              recordTempDir(stackParamIndex)
            } else if (methodName === 'add' && node.arguments.length >= 1) {
              recordCallback(stackParamIndex, node.arguments[0])
            }
          }
        }
      }
      ts.forEachChild(node, (child) => visit(child, shadowed))
    }
    visit(fnNode.body, new Set())
    for (const summary of summaryByParam.values()) {
      if (summary.prereq || summary.tearsDownResource) {
        helpers.set(name, summary)
        break
      }
    }
  }

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      inspectHelper(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          const init = unwrapParens(decl.initializer)
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
            inspectHelper(decl.name.text, init)
          }
        }
      }
    }
  }
  return helpers
}

function statementAlwaysExits(stmt) {
  if (!stmt) return false
  if (ts.isReturnStatement(stmt) || ts.isThrowStatement(stmt)) return true
  if (ts.isBlock(stmt) && stmt.statements.length > 0) {
    return statementAlwaysExits(stmt.statements[stmt.statements.length - 1])
  }
  return false
}

function switchClauseFallsThrough(clause) {
  if (!clause.statements || clause.statements.length === 0) return true
  const last = clause.statements[clause.statements.length - 1]
  return !(ts.isBreakStatement(last) || ts.isReturnStatement(last) || ts.isThrowStatement(last) || ts.isContinueStatement(last))
}

function isTestRegistrationCall(node) {
  if (!ts.isCallExpression(node) || node.arguments.length === 0) return false
  const callee = unwrapParens(node.expression)
  if (ts.isIdentifier(callee)) {
    return callee.text === 'test' || callee.text === 'it'
  }
  if (ts.isPropertyAccessExpression(callee)) {
    const method = callee.name.text
    if (method === 'test') return true
    if (
      (method === 'only' || method === 'skip' || method === 'todo')
      && ts.isIdentifier(callee.expression)
      && (callee.expression.text === 'test' || callee.expression.text === 'it')
    ) {
      return true
    }
  }
  return false
}

const CSR_UNIT_TEST_FILE_RE = /(?:^|\/)(?:hosted-pwa-)?csr\.test\.(?:cjs|mjs)$/
const HOSTED_CERT_INLINE_PATH_RE = /(?:^|[/\\])hosted-pwa[/\\](?:leaf\.)?(?:cert|key)\.pem|(?:^|[/\\])hosted-pwa[/\\]cert-meta\.json/i

function isPathJoinOrResolveCall(node) {
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapParens(node.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee) && (callee.text === 'join' || callee.text === 'resolve')) return true
  if (ts.isPropertyAccessExpression(callee) && (callee.name.text === 'join' || callee.name.text === 'resolve')) {
    return true
  }
  return false
}

function scanHardcodedHostedCertPaths(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (!file.startsWith('test/') || CSR_UNIT_TEST_FILE_RE.test(file)) continue
    if (!text.includes('hosted-pwa') && !text.includes('cert-meta.json')) continue
    const { sf } = parseTestHygieneSource(file, text)
    const visit = (node) => {
      if (isPathJoinOrResolveCall(node)) {
        const litArgs = node.arguments
          .map((arg) => unwrapParens(arg))
          .filter((arg) => arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg)))
          .map((arg) => arg.text)
        const isModuleImportPath = litArgs.includes('lib') || litArgs.includes('src')
          || litArgs.some((arg) => /\.(?:[cm]?js|tsx?)$/.test(arg))
        const joinsHostedDir = !isModuleImportPath && litArgs.includes('hosted-pwa')
        const joinsMeta = litArgs.includes('cert-meta.json')
        if (joinsHostedDir || joinsMeta) {
          offenders.push(
            `${file}:${lineOf(sf, node)} 禁止在测试中手工拼接托管证书存储路径（${litArgs.filter((a) => a === 'hosted-pwa' || a === 'cert-meta.json' || a.endsWith('.pem')).join(', ')}）：`
            + `路径偏移会导致夹具写到错误目录（如在 hosted-pwa 子目录下手写 cert.pem 或 cert-meta.json）。请改用 ensureHostedKeyMaterial(home).certPath / .metaPath / .keyPath / .dir。`,
          )
        }
      } else if (
        (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateTail(node) || ts.isTemplateMiddle(node))
        && HOSTED_CERT_INLINE_PATH_RE.test(node.text)
      ) {
        offenders.push(
          `${file}:${lineOf(sf, node)} 禁止在测试中硬编码托管证书路径字面量：`
          + `请改用 ensureHostedKeyMaterial(home).certPath / .metaPath / .keyPath / .dir。`,
        )
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function scanInvertedCleanupAfterCalls(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (!/\.\s*after\s*\(/.test(text)) continue
    const { sf } = parseTestHygieneSource(file, text)
    const localHelpers = collectLocalAfterCleanupHelpers(sf)
    const inspectTestCallback = (fnNode) => {
      if (!fnNode.body) return
      const firstParam = fnNode.parameters[0]
      if (!firstParam || !ts.isIdentifier(firstParam.name)) return
      const tName = firstParam.name.text
      const serverVars = new Set()
      let reported = false

      const scanNode = (node, firstPrereq) => {
        if (!node || reported) return firstPrereq
        if (node !== fnNode && ts.isFunctionLike(node)) return firstPrereq

        collectServerVar(node, serverVars)

        if (ts.isCallExpression(node)) {
          const callee = unwrapParens(node.expression)
          if (
            ts.isPropertyAccessExpression(callee)
            && ts.isIdentifier(callee.expression)
            && callee.expression.text === tName
            && callee.name.text === 'after'
            && node.arguments.length >= 1
          ) {
            const cb = node.arguments[0]
            if (firstPrereq && callbackTearsDownResource(cb, { excludeServerClose: firstPrereq.kind === 'server-close', serverVars })) {
              const prereqLine = lineOf(sf, firstPrereq.node)
              const teardownLine = lineOf(sf, node)
              offenders.push(
                `${file}:${teardownLine} ${tName}.after() 清理顺序倒置：先在第 ${prereqLine} 行注册${firstPrereq.label}，随后在第 ${teardownLine} 行注册资源释放（.stop()/.close()/.kill()/.dispose()/.reset()、本地关闭助手或副作用清理循环）。`
                + `node:test 的 t.after() 按先进先出顺序执行，会在资源尚未停止前销毁目录或环境并触发文件句柄占用或并发清理竞态。`
                + `请改用 createCleanupStack(t)（cleanup.rmTempDir(...) + cleanup.add(...)）按后进先出顺序清理。`,
              )
              reported = true
              return firstPrereq
            }
            const nextPrereq = classifyPrereqCleanup(cb, null, serverVars)
            if (nextPrereq && (!firstPrereq || nextPrereq.priority > firstPrereq.priority)) {
              return { node, ...nextPrereq }
            }
            return firstPrereq
          }

          if (ts.isIdentifier(callee) && localHelpers.has(callee.text)) {
            const helperInfo = localHelpers.get(callee.text)
            const arg = node.arguments[helperInfo.paramIndex]
            const unwrappedArg = arg ? unwrapParens(arg) : null
            if (unwrappedArg && ts.isIdentifier(unwrappedArg) && unwrappedArg.text === tName) {
              const isSiblingSelfContainedHelper = firstPrereq?.helperName === callee.text && helperInfo.tearsDownNonServerResource
              const helperTearsDown = firstPrereq?.kind === 'server-close'
                ? helperInfo.tearsDownNonServerResource
                : helperInfo.tearsDownResource
              if (firstPrereq && helperTearsDown && !isSiblingSelfContainedHelper) {
                const prereqLine = lineOf(sf, firstPrereq.node)
                const teardownLine = lineOf(sf, node)
                offenders.push(
                  `${file}:${teardownLine} ${tName}.after() 清理顺序倒置：先在第 ${prereqLine} 行注册${firstPrereq.label}，随后在第 ${teardownLine} 行经辅助函数 ${callee.text} 注册资源释放。`
                  + `node:test 的 t.after() 按先进先出顺序执行，会在资源尚未停止前销毁目录、服务端或环境并触发文件句柄占用或并发清理竞态。`
                  + `请改用 createCleanupStack(t) 并向辅助函数共享同一个清理栈按后进先出顺序清理。`,
                )
                reported = true
                return firstPrereq
              }
              if (helperInfo.prereq && (!firstPrereq || helperInfo.prereq.priority > firstPrereq.priority)) {
                return { node, ...helperInfo.prereq }
              }
              return firstPrereq
            }
          }
        }

        if (ts.isIfStatement(node)) {
          const condPrereq = scanNode(node.expression, firstPrereq)
          const thenPrereq = scanNode(node.thenStatement, condPrereq)
          const elsePrereq = node.elseStatement ? scanNode(node.elseStatement, condPrereq) : condPrereq
          const thenReachesAfter = !statementAlwaysExits(node.thenStatement)
          const elseReachesAfter = !node.elseStatement || !statementAlwaysExits(node.elseStatement)
          if (thenReachesAfter && elseReachesAfter) return pickHigherPriorityPrereq(thenPrereq, elsePrereq)
          if (thenReachesAfter) return thenPrereq
          if (elseReachesAfter) return elsePrereq
          return firstPrereq
        }

        if (ts.isConditionalExpression(node)) {
          const condPrereq = scanNode(node.condition, firstPrereq)
          const truePrereq = scanNode(node.whenTrue, condPrereq)
          const falsePrereq = scanNode(node.whenFalse, condPrereq)
          return pickHigherPriorityPrereq(truePrereq, falsePrereq)
        }

        if (ts.isSwitchStatement(node)) {
          const exprPrereq = scanNode(node.expression, firstPrereq)
          let mergedPrereq = null
          let fallthroughPrereq = null
          for (const clause of node.caseBlock.clauses) {
            let clausePrereq = pickHigherPriorityPrereq(fallthroughPrereq, exprPrereq)
            for (const stmt of clause.statements) {
              clausePrereq = scanNode(stmt, clausePrereq)
            }
            if (switchClauseFallsThrough(clause)) {
              fallthroughPrereq = clausePrereq
            } else {
              fallthroughPrereq = null
              if (!statementAlwaysExits(clause.statements[clause.statements.length - 1])) {
                mergedPrereq = pickHigherPriorityPrereq(mergedPrereq, clausePrereq)
              }
            }
          }
          return pickHigherPriorityPrereq(pickHigherPriorityPrereq(mergedPrereq, fallthroughPrereq), exprPrereq)
        }

        let currentPrereq = firstPrereq
        ts.forEachChild(node, (child) => {
          currentPrereq = scanNode(child, currentPrereq)
        })
        return currentPrereq
      }

      scanNode(fnNode.body, null)
    }

    const visit = (node) => {
      if (isTestRegistrationCall(node)) {
        const cb = node.arguments[node.arguments.length - 1]
        if (cb && ts.isFunctionLike(cb)) {
          inspectTestCallback(cb)
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

const CLOCK_SCOPE_TEST_FILE = ['test', 'clock-scope.test.cjs'].join('/')
const MOCK_DATE_TEST_FILE = ['test', 'mock-date.test.cjs'].join('/')
const MOCK_DATE_DEFAULT_TEST_FILE = ['test', 'mock-date-default.test.cjs'].join('/')
const MOCK_TIMEOUT_TEST_FILE = ['test', 'mock-timeout.test.cjs'].join('/')
const MIXED_MODE_TEST_FILE = ['gateway-server', 'test', 'mixed.test.mjs'].join('/')
const SKIP_MODE_TEST_FILE = ['gateway-server', 'test', 'skip.test.mjs'].join('/')
const EARLY_RETURN_MODE_TEST_FILE = ['gateway-server', 'test', 'early-return.test.mjs'].join('/')
const POLARITY_MODE_TEST_FILE = ['gateway-server', 'test', 'polarity-mode.test.mjs'].join('/')
const PARAM_BUDGET_TEST_FILE = ['test', 'param-budget.test.cjs'].join('/')
const PARAM_CLOCK_TEST_FILE = ['test', 'param-clock.test.cjs'].join('/')
const MOCK_ORDER_BEFORE_TEST_FILE = ['test', 'mock-order-before.test.cjs'].join('/')
const MOCK_ORDER_RESET_TEST_FILE = ['test', 'mock-order-reset.test.cjs'].join('/')
const MOCK_ORDER_OK_TEST_FILE = ['test', 'mock-order-ok.test.cjs'].join('/')
const CLEANUP_ORDER_INVERTED_TEST_FILE = ['test', 'cleanup-order-inverted.test.cjs'].join('/')
const CLEANUP_ORDER_OK_TEST_FILE = ['test', 'cleanup-order-ok.test.cjs'].join('/')

test('⑰ test robustness: short real deadlines, narrow close budgets, and unguarded POSIX mode assertions', () => {
  const pastShortDeadline = [
    { file: 'test/oauth-renewal.test.cjs', text: "test('MF-07', () => {\n  writePairingOAuth(fileB, { expiresAt: Date.now() + 30 })\n})\n" },
    { file: 'test/oauth-renewal.test.cjs', text: "test('MF-02', () => {\n  const now = Date.now()\n  writePairingOAuth(file, { expiresAt: now + 60 })\n})\n" },
  ]
  const detectedDeadlines = scanShortRealDeadlines(pastShortDeadline)
  assert.equal(detectedDeadlines.length, 2, 'expected scanner to catch Date.now() + 30 and its real-clock alias: ' + JSON.stringify(detectedDeadlines))
  assert.ok(detectedDeadlines[0].includes('test/oauth-renewal.test.cjs'), 'deadline error must name the file: ' + detectedDeadlines[0])
  assert.ok(detectedDeadlines[0].includes('clock.now'), 'deadline error must name the clock injection fix: ' + detectedDeadlines[0])
  assert.deepEqual(
    scanShortRealDeadlines([
      { file: 'test/oauth-renewal.test.cjs', text: "test('ok', () => {\n  const now = 5_000_000\n  write({ expiresAt: now + 30 })\n})\n" },
      { file: 'test/oauth-renewal.test.cjs', text: "test('ok', () => {\n  const clock = { now: Date.now() }\n  write({ expiresAt: clock.now + 30 })\n})\n" },
      { file: 'test/oauth-renewal.test.cjs', text: "test('ok', () => {\n  // guardrail-exempt: clock tripped by the test harness\n  write({ expiresAt: Date.now() + 30 })\n})\n" },
    ]),
    [],
    'virtual clocks and explicit exemption comments must pass',
  )
  assert.deepEqual(
    scanShortRealDeadlines([
      { file: CLOCK_SCOPE_TEST_FILE, text: "test('real clock holder', () => {\n  const now = Date.now()\n  assert.ok(now > 0)\n})\ntest('virtual clock sibling', () => {\n  const now = 5_000_000\n  write({ expiresAt: now + 30 })\n})\n" },
      { file: MOCK_DATE_TEST_FILE, text: "test('date mocked', (t) => {\n  t.mock.timers.enable({ apis: ['Date'] })\n  write({ expiresAt: Date.now() + 30 })\n})\n" },
      { file: MOCK_DATE_DEFAULT_TEST_FILE, text: "test('default timers mocked', (t) => {\n  t.mock.timers.enable()\n  write({ expiresAt: Date.now() + 30 })\n})\n" },
    ]),
    [],
    'sibling-test clock bindings and Date-mocked timers must not be reported',
  )
  assert.equal(
    scanShortRealDeadlines([
      { file: CLOCK_SCOPE_TEST_FILE, text: "test('virtual clock holder', () => {\n  const now = 5_000_000\n  assert.ok(now > 0)\n})\ntest('real clock sibling', () => {\n  const now = Date.now()\n  write({ expiresAt: now + 30 })\n})\n" },
    ]).length,
    1,
    'a real Date.now() binding in a sibling test must still be caught',
  )
  const onlyNonDateMocked = scanShortRealDeadlines([
    { file: MOCK_TIMEOUT_TEST_FILE, text: "test('only setTimeout mocked', (t) => {\n  t.mock.timers.enable({ apis: ['setTimeout'] })\n  write({ expiresAt: Date.now() + 30 })\n})\n" },
  ])
  assert.equal(onlyNonDateMocked.length, 1, 'Date.now stays real when mock.timers only mocks setTimeout: ' + JSON.stringify(onlyNonDateMocked))
  assert.deepEqual(
    scanShortRealDeadlines([
      { file: PARAM_CLOCK_TEST_FILE, text: "function make(now = 5000) {\n  return { expiresAt: now + 30 }\n}\n" },
      { file: PARAM_CLOCK_TEST_FILE, text: "function make(now) {\n  return { expiresAt: now + 30 }\n}\n" },
    ]),
    [],
    'parameter clock bindings with literal or missing defaults must not crash or be reported as real clocks',
  )
  const mockOrderOffenders = scanShortRealDeadlines([
    { file: MOCK_ORDER_BEFORE_TEST_FILE, text: "test('before mock', (t) => {\n  const expiresAt = Date.now() + 30\n  t.mock.timers.enable({ apis: ['Date'] })\n})\n" },
    { file: MOCK_ORDER_RESET_TEST_FILE, text: "test('after reset', (t) => {\n  t.mock.timers.enable({ apis: ['Date'] })\n  t.mock.timers.reset()\n  const expiresAt = Date.now() + 30\n})\n" },
  ])
  assert.equal(mockOrderOffenders.length, 2, 'Date mock enabled after the expression or reset before it must be reported: ' + JSON.stringify(mockOrderOffenders))
  assert.ok(mockOrderOffenders.some((line) => line.includes(MOCK_ORDER_BEFORE_TEST_FILE + ':2')))
  assert.ok(mockOrderOffenders.some((line) => line.includes(MOCK_ORDER_RESET_TEST_FILE + ':4')))
  assert.deepEqual(
    scanShortRealDeadlines([
      { file: MOCK_ORDER_OK_TEST_FILE, text: "test('after mock', (t) => {\n  t.mock.timers.enable({ apis: ['Date'] })\n  const expiresAt = Date.now() + 30\n})\n" },
      { file: MOCK_ORDER_OK_TEST_FILE, text: "test('re-enabled mock', (t) => {\n  t.mock.timers.enable({ apis: ['Date'] })\n  t.mock.timers.reset()\n  t.mock.timers.enable({ apis: ['Date'] })\n  const expiresAt = Date.now() + 30\n})\n" },
      { file: MOCK_ORDER_OK_TEST_FILE, text: "test('deferred reset', (t) => {\n  t.mock.timers.enable({ apis: ['Date'] })\n  t.after(() => t.mock.timers.reset())\n  const expiresAt = Date.now() + 30\n})\n" },
    ]),
    [],
    'an active Date mock before the expression, re-enabled after reset, or reset only in t.after must pass',
  )

  const detectedBudgets = scanNarrowCloseBudgets([
    { file: 'gateway-server/test/full-server.test.mjs', text: "test('close', async () => {\n  await startGateway(makeConfig(), { closeBudgetMs: 120, abortStepBudgetMs: 80 });\n});\n" },
  ])
  assert.equal(detectedBudgets.length, 1)
  assert.ok(detectedBudgets[0].includes('gateway-server/test/full-server.test.mjs'), 'budget error must name the file: ' + detectedBudgets[0])
  assert.ok(detectedBudgets[0].includes('450'), 'budget error must name the wider budget fix: ' + detectedBudgets[0])
  assert.deepEqual(
    scanNarrowCloseBudgets([
      { file: 'gateway-server/test/full-server.test.mjs', text: "test('close', async () => {\n  await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });\n});\n" },
    ]),
    [],
    'a 450ms close budget must pass',
  )
  const detectedConstantBudgets = scanNarrowCloseBudgets([
    { file: 'gateway-server/test/full-server.test.mjs', text: "test('close', async () => {\n  const closeBudgetMs = 120;\n  await startGateway(makeConfig(), { closeBudgetMs });\n});\n" },
    { file: 'gateway-server/test/full-server.test.mjs', text: "const CLOSE_BUDGET_MS = 120;\ntest('close', async () => {\n  await startGateway(makeConfig(), { closeBudgetMs: CLOSE_BUDGET_MS });\n});\n" },
  ])
  assert.equal(detectedConstantBudgets.length, 2, 'expected shorthand and identifier closeBudgetMs constants to be caught: ' + JSON.stringify(detectedConstantBudgets))
  assert.ok(detectedConstantBudgets.every((line) => line.includes('gateway-server/test/full-server.test.mjs') && line.includes('120')))
  assert.deepEqual(
    scanNarrowCloseBudgets([
      { file: 'gateway-server/test/full-server.test.mjs', text: "test('close', async () => {\n  const closeBudgetMs = 450;\n  await startGateway(makeConfig(), { closeBudgetMs });\n});\n" },
      { file: 'gateway-server/test/full-server.test.mjs', text: "const CLOSE_BUDGET_MS = 450;\ntest('close', async () => {\n  await startGateway(makeConfig(), { closeBudgetMs: CLOSE_BUDGET_MS });\n});\n" },
    ]),
    [],
    'wide close budget constants must pass',
  )
  assert.deepEqual(
    scanNarrowCloseBudgets([
      { file: PARAM_BUDGET_TEST_FILE, text: "function start(closeBudgetMs = 450) {\n  return { closeBudgetMs }\n}\n" },
      { file: PARAM_BUDGET_TEST_FILE, text: "function start(closeBudgetMs) {\n  return { closeBudgetMs }\n}\n" },
      { file: PARAM_BUDGET_TEST_FILE, text: "const closeBudgetMs = 120\nfunction start(closeBudgetMs = 450) {\n  return { closeBudgetMs }\n}\n" },
    ]),
    [],
    'parameter budget bindings must not crash, and a 450 default shadows an outer 120',
  )
  const shadowedParamBudget = scanNarrowCloseBudgets([
    { file: PARAM_BUDGET_TEST_FILE, text: "const closeBudgetMs = 450\nfunction start(closeBudgetMs = 120) {\n  return { closeBudgetMs }\n}\n" },
  ])
  assert.equal(shadowedParamBudget.length, 1, 'a parameter default 120 must shadow an outer 450 and be reported: ' + JSON.stringify(shadowedParamBudget))
  assert.ok(shadowedParamBudget[0].includes(PARAM_BUDGET_TEST_FILE))

  const narrowNetHeadroomBudgets = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('exhausted', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 650, abortStepBudgetMs: 180 });\n  gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 350); };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('pre-delay', async () => {\n  const DELAY_MS = 140;\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });\n  gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), DELAY_MS); };\n});\n",
    },
  ])
  assert.equal(narrowNetHeadroomBudgets.length, 2, 'closeBudgetMs minus injected close-hook delay < 500ms must be reported: ' + JSON.stringify(narrowNetHeadroomBudgets))
  assert.ok(
    narrowNetHeadroomBudgets.every((line) => line.includes('gateway-server/test/full-server.test.mjs') && line.includes('telemetryCloseBudgetMs')),
    'net-headroom error must name the file and telemetryCloseBudgetMs fix: ' + JSON.stringify(narrowNetHeadroomBudgets),
  )
  assert.deepEqual(
    scanNarrowCloseBudgets([
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('decoupled', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 150, abortStepBudgetMs: 180 });\n  gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 200); };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('unrelated timeout', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });\n  await Promise.race([gw.close(), new Promise((r) => setTimeout(r, 3000))]);\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('sibling subtests isolated', async (t) => {\n  await t.test('udp hang', async () => {\n    await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });\n  });\n  await t.test('idle close with delay', async () => {\n    const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 150 });\n    gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 200); };\n  });\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('parent isolated from child subtest delay', async (t) => {\n  await startGateway(makeConfig(), { closeBudgetMs: 450, abortStepBudgetMs: 180 });\n  await t.test('child delay', async () => {\n    const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000, telemetryCloseBudgetMs: 150 });\n    gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 200); };\n  });\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "function delayedClose(cb) { setTimeout(() => origWssClose(cb), 350); }\ntest('inner function shadows outer delayedClose', async () => {\n  function delayedClose(cb) { origWssClose(cb); }\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 650 });\n  gw.hub.wss.close = delayedClose;\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('cleared watchdog timer is not injected delay', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  gw.hub.wss.close = (cb) => {\n    const watchdog = setTimeout(() => { warn('slow'); }, 3000);\n    origWssClose((err) => { clearTimeout(watchdog); cb?.(err); });\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('independent monitoring timer is not injected delay', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  gw.hub.wss.close = (cb) => {\n    setTimeout(() => { warn('slow'); }, 3000);\n    origWssClose(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('exact 500ms net headroom passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 200); };\n});\n",
      },
    ]),
    [],
    'decoupled wide budgets, isolated sibling subtests, shadowed named functions, watchdog timers, and exact 500ms net headroom must pass',
  )

  const subtestViolation = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('parent', async (t) => {\n  await t.test('bad subtest', async () => {\n    const gw = await startGateway(makeConfig(), { closeBudgetMs: 650 });\n    gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 350); };\n  });\n});\n",
    },
  ])
  assert.equal(subtestViolation.length, 1, 'narrow net headroom inside t.test() subtest must be reported: ' + JSON.stringify(subtestViolation))

  const namedFnViolations = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('named function hook', async () => {\n  function delayedClose(cb) { setTimeout(() => origWssClose(cb), 350); }\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 650 });\n  gw.hub.wss.close = delayedClose;\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "function delayedClose(cb) { origWssClose(cb); }\ntest('inner delayed function shadows outer clean function', async () => {\n  function delayedClose(cb) { setTimeout(() => origWssClose(cb), 350); }\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 650 });\n  gw.hub.wss.close = delayedClose;\n});\n",
    },
  ])
  assert.equal(namedFnViolations.length, 2, 'named FunctionDeclaration close hooks and lexical shadowing must be caught: ' + JSON.stringify(namedFnViolations))

  const serialAndBoundaryViolations = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('two serial awaits', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 800 });\n  gw.hub.wss.close = async () => {\n    await new Promise((r) => setTimeout(r, 200));\n    await new Promise((r) => setTimeout(r, 200));\n    return origClose();\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('nested serial setTimeout callbacks', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 800 });\n  gw.hub.wss.close = (cb) => {\n    setTimeout(() => { setTimeout(() => origWssClose(cb), 200); }, 200);\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('499ms net headroom fails', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  gw.hub.wss.close = (cb) => { setTimeout(() => origWssClose(cb), 200); };\n});\n",
    },
  ])
  assert.equal(serialAndBoundaryViolations.length, 3, 'serial delays and 499ms net headroom must be caught: ' + JSON.stringify(serialAndBoundaryViolations))
  assert.ok(serialAndBoundaryViolations[0].includes('400ms'), 'serial await error must report summed 400ms delay: ' + serialAndBoundaryViolations[0])
  assert.ok(serialAndBoundaryViolations[2].includes('499ms'), '499ms boundary error must report 499ms net headroom: ' + serialAndBoundaryViolations[2])

  const renamedAndClearedViolations = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('renamed original close binding with cb fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => { setTimeout(() => original(cb), 200); };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('renamed original close binding without cb fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = () => { setTimeout(() => original(), 200); };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('destructured original close binding fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const { close: original } = gw.hub.wss;\n  gw.hub.wss.close = () => { setTimeout(() => original.call(gw.hub.wss), 200); };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('awaited promise delay with finally clearTimeout still fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    let timer;\n    try {\n      await new Promise((resolve) => { timer = setTimeout(resolve, 200); });\n    } finally {\n      clearTimeout(timer);\n    }\n    return original(cb);\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('self-cleared callback timer still fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    const timer = setTimeout(() => { clearTimeout(timer); original(cb); }, 200);\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('awaited promise variable with finally clearTimeout fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    let timer;\n    const wait = new Promise((resolve) => { timer = setTimeout(resolve, 200); });\n    try {\n      await wait;\n    } finally {\n      clearTimeout(timer);\n    }\n    return original(cb);\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('promise chained to original close fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    new Promise((resolve) => setTimeout(resolve, 200)).then(() => original(cb));\n  };\n});\n",
    },
  ])
  assert.equal(
    renamedAndClearedViolations.length,
    7,
    'renamed original close bindings, post-completion clearTimeout waits, and close-chained promises must be caught: ' + JSON.stringify(renamedAndClearedViolations),
  )
  assert.ok(
    renamedAndClearedViolations.every((line) => line.includes('499ms')),
    'all 699ms - 200ms regressions must report 499ms net headroom: ' + JSON.stringify(renamedAndClearedViolations),
  )

  assert.deepEqual(
    scanNarrowCloseBudgets([
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('renamed original close binding passes at exact 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => { setTimeout(() => original(cb), 200); };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('independent monitoring function named warnSlowClose passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    setTimeout(() => warnSlowClose(), 3000);\n    original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('independent monitoring method named logger.warnSlowClose passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    setTimeout(() => logger.warnSlowClose(), 3000);\n    original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('unawaited void promise monitor passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    void new Promise((resolve) => { setTimeout(() => { warnSlowClose(); resolve(); }, 3000); });\n    return original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('unawaited promise chain monitor passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    new Promise((resolve) => setTimeout(resolve, 3000)).then(() => warnSlowClose());\n    original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('unawaited promise variable monitor passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    const monitor = new Promise((resolve) => setTimeout(resolve, 3000));\n    monitor.then(() => warnSlowClose());\n    return original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('fire-and-forget async IIFE monitor passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    (async () => {\n      await new Promise((resolve) => setTimeout(resolve, 3000));\n      warnSlowClose();\n    })();\n    original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('concurrent watchdog cleared in original callback passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    const watchdog = setTimeout(() => cb(new Error('timeout')), 3000);\n    original((err) => { clearTimeout(watchdog); cb?.(err); });\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('concurrent watchdog inside promise executor passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    await new Promise((resolve) => {\n      const watchdog = setTimeout(() => resolve(), 3000);\n      original(() => { clearTimeout(watchdog); resolve(); });\n    });\n  };\n});\n",
      },
    ]),
    [],
    'independent warnSlowClose timers, unawaited promise monitors, and concurrent watchdogs must pass',
  )

  const callbackAndChainViolations = scanNarrowCloseBudgets([
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('delayed completion callback inside original close fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => original(() => setTimeout(cb, 200));\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('delayed completion callback via original.call fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const { close: original } = gw.hub.wss;\n  gw.hub.wss.close = (cb) => original.call(gw.hub.wss, (err) => { setTimeout(() => cb(err), 200); });\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('setTimeout forwarding resolve to original with finally clearTimeout fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        timer = setTimeout(() => original(resolve), 200);\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('promise chain with trailing catch(console.error) fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    new Promise((r) => setTimeout(r, 200)).then(() => original(cb)).catch(console.error);\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('awaited local closing promise chain counts once at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    const closing = new Promise((r) => setTimeout(r, 200)).then(() => original(cb));\n    await closing;\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('awaited local closing promise chain with trailing catch counts once at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    const closing = new Promise((r) => setTimeout(r, 200)).then(() => original(cb)).catch(console.error);\n    await closing;\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('serial then setTimeout(resolve, 200) with outer finally clearTimeout fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.close.bind(gw.hub);\n  gw.hub.close = async (opts) => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        original(opts).then(() => {\n          timer = setTimeout(resolve, 200);\n        });\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
    },
    {
      file: 'gateway-server/test/full-server.test.mjs',
      text: "test('serial wss completion callback setTimeout(resolve, 200) with outer finally clearTimeout fails at 499ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 699 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        original(() => {\n          timer = setTimeout(resolve, 200);\n        });\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
    },
  ])
  assert.equal(
    callbackAndChainViolations.length,
    8,
    'delayed original completion callbacks, forwarded resolve waits, trailing catch chains, awaited local closing chains, and serial nested timer waits with finally clearTimeout must be caught: ' + JSON.stringify(callbackAndChainViolations),
  )
  assert.ok(
    callbackAndChainViolations.every((line) => line.includes('200ms') && line.includes('499ms')),
    'all 699ms - 200ms callback/chain regressions must report exactly 200ms delay and 499ms net headroom: ' + JSON.stringify(callbackAndChainViolations),
  )

  assert.deepEqual(
    scanNarrowCloseBudgets([
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('delayed completion callback inside original close passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => original(() => setTimeout(cb, 200));\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('independent monitor inside original completion callback passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => original((err) => { setTimeout(() => warnSlowClose(), 3000); cb?.(err); });\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('setTimeout forwarding resolve to original with finally clearTimeout passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        timer = setTimeout(() => original(resolve), 200);\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('concurrent watchdog with original(resolve) and finally clearTimeout passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        timer = setTimeout(resolve, 3000);\n        original(resolve);\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('promise chain with trailing catch(console.error) passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    new Promise((r) => setTimeout(r, 200)).then(() => original(cb)).catch(console.error);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('independent monitoring promise chain with trailing catch passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = (cb) => {\n    new Promise((r) => setTimeout(r, 3000)).then(() => warnSlowClose()).catch(console.error);\n    original(cb);\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('awaited local closing promise chain counts once and passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    const closing = new Promise((r) => setTimeout(r, 200)).then(() => original(cb));\n    await closing;\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('awaited local closing promise chain with trailing catch passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async (cb) => {\n    const closing = new Promise((r) => setTimeout(r, 200)).then(() => original(cb)).catch(console.error);\n    await closing;\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('serial then setTimeout(resolve, 200) with outer finally clearTimeout passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.close.bind(gw.hub);\n  gw.hub.close = async (opts) => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        original(opts).then(() => {\n          timer = setTimeout(resolve, 200);\n        });\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('serial wss completion callback setTimeout(resolve, 200) with outer finally clearTimeout passes at 500ms', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 700 });\n  const original = gw.hub.wss.close.bind(gw.hub.wss);\n  gw.hub.wss.close = async () => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        original(() => {\n          timer = setTimeout(resolve, 200);\n        });\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
      },
      {
        file: 'gateway-server/test/full-server.test.mjs',
        text: "test('concurrent watchdog with original(opts).then(resolve) and finally clearTimeout passes', async () => {\n  const gw = await startGateway(makeConfig(), { closeBudgetMs: 2000 });\n  const original = gw.hub.close.bind(gw.hub);\n  gw.hub.close = async (opts) => {\n    let timer;\n    try {\n      await new Promise((resolve) => {\n        timer = setTimeout(resolve, 3000);\n        original(opts).then(resolve);\n      });\n    } finally {\n      clearTimeout(timer);\n    }\n  };\n});\n",
      },
    ]),
    [],
    'exact 500ms completion callbacks, serial nested timer waits at 500ms, concurrent original(resolve)/then(resolve) watchdogs, trailing catch monitors, and single-counted local closing chains must pass',
  )

  const detectedModes = scanBarePosixModeAssertions([
    { file: 'gateway-server/test/store.test.mjs', text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\ntest('key mode', () => {\n  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n})\n" },
  ])
  assert.equal(detectedModes.length, 1)
  assert.ok(detectedModes[0].includes('gateway-server/test/store.test.mjs'), 'mode error must name the file: ' + detectedModes[0])
  assert.ok(detectedModes[0].includes("process.platform !== 'win32'"), 'mode error must name the win32 guard fix: ' + detectedModes[0])
  assert.deepEqual(
    scanBarePosixModeAssertions([
      { file: 'gateway-server/test/store.test.mjs', text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\ntest('key mode', () => {\n  if (process.platform !== 'win32') {\n    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n  }\n})\n" },
      { file: 'gateway-server/test/store.test.mjs', text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('key mode', () => {\n  if (!IS_WIN) assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n})\n" },
    ]),
    [],
    'both per-test and top-level win32 guards must pass',
  )
  const mixedModeFile = scanBarePosixModeAssertions([
    { file: MIXED_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('guarded', () => {\n  if (!IS_WIN) assert.equal(fs.statSync(guardedPath).mode & 0o777, 0o600)\n})\ntest('unguarded', () => {\n  assert.equal(fs.statSync(unGuardedPath).mode & 0o777, 0o600)\n})\n" },
  ])
  assert.equal(mixedModeFile.length, 1, 'one guarded test must not exempt a sibling unguarded test: ' + JSON.stringify(mixedModeFile))
  assert.ok(mixedModeFile[0].includes(MIXED_MODE_TEST_FILE + ':8'), 'mode error must point at the unguarded sibling assertion: ' + mixedModeFile[0])
  assert.deepEqual(
    scanBarePosixModeAssertions([
      { file: SKIP_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('skip win', { skip: IS_WIN }, () => {\n  assert.equal(fs.statSync(file).mode & 0o777, 0o600)\n})\n" },
      { file: EARLY_RETURN_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\ntest('early return', () => {\n  if (process.platform === 'win32') return\n  assert.equal(fs.statSync(file).mode & 0o777, 0o600)\n})\n" },
    ]),
    [],
    'skip option and early-return win32 guards must pass',
  )
  const invalidPolarity = scanBarePosixModeAssertions([
    { file: POLARITY_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('and early return', () => {\n  if (IS_WIN && !process.env.CI) return\n  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n})\n" },
    { file: POLARITY_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('and skip', { skip: IS_WIN && !process.env.CI }, () => {\n  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n})\n" },
    { file: POLARITY_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('or body', () => {\n  if (!IS_WIN || process.env.CI) {\n    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n  }\n})\n" },
  ])
  assert.equal(invalidPolarity.length, 3, 'compound platform guards must preserve polarity: ' + JSON.stringify(invalidPolarity))
  assert.ok(invalidPolarity.every((line) => line.includes(POLARITY_MODE_TEST_FILE)))
  assert.deepEqual(
    scanBarePosixModeAssertions([
      { file: POLARITY_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('or early return', () => {\n  if (IS_WIN || other) return\n  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n})\n" },
      { file: POLARITY_MODE_TEST_FILE, text: "import fs from 'node:fs'\nimport assert from 'node:assert/strict'\nconst IS_WIN = process.platform === 'win32'\ntest('and body', () => {\n  if (!IS_WIN && other) {\n    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600)\n  }\n})\n" },
    ]),
    [],
    'valid compound win32 guards must pass',
  )

  const invertedCleanupSamples = scanInvertedCleanupAfterCalls([
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('rmSync before stop', async (t) => {\n  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  t.after(() => engine.stop())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('rm before close', async (t) => {\n  t.after(() => rm(workspace, { recursive: true, force: true }))\n  t.after(() => new Promise((resolve) => server.close(resolve)))\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('rmSync before kill', async (t) => {\n  t.after(async () => { await gw.close(); fs.rmSync(tmpRoot, { recursive: true, force: true }) })\n  t.after(() => child.kill('SIGTERM'))\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('subtest inversion', async (t) => {\n  await t.test('inner', async (st) => {\n    st.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n    st.after(() => pool.stop())\n  })\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('rmSync before local close helper', async (t) => {\n  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }))\n  t.after(() => close(server))\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('rmSync in branch before post-branch close', async (t) => {\n  if (flag) {\n    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  }\n  t.after(() => closeServer(server))\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function makeTempState(t) {\n  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  return dir\n}\ntest('helper temp dir before dispose', async (t) => {\n  const file = makeTempState(t)\n  t.after(() => client.dispose())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function startMockEdgeServer(t) {\n  server.listen(0, () => {\n    t.after(async () => {\n      for (const s of sockets) s.destroy()\n      await new Promise((done) => server.close(done))\n    })\n  })\n}\ntest('helper server close before relay.reset', async (t) => {\n  await startMockEdgeServer(t)\n  t.after(() => relay.reset())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function trackTimers(t) {\n  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })\n  t.after(() => t.mock.timers.reset())\n}\ntest('helper mock timers reset before bridge.close', async (t) => {\n  trackTimers(t)\n  t.after(() => bridge.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('inline mock timers reset before bridge.close', async (t) => {\n  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })\n  t.after(() => t.mock.timers.reset())\n  t.after(() => bridge.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('globalThis restore before cleanups loop', async (t) => {\n  t.after(() => {\n    globalThis.fetch = savedFetch\n    delete globalThis.document\n  })\n  t.after(() => {\n    for (const cleanup of cleanups) cleanup?.()\n  })\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('http.request restore before bridge.close', async (t) => {\n  t.after(() => { http.request = originalRequest })\n  t.after(() => bridge.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('inline server.close before relay.reset', async (t) => {\n  t.after(() => server.close())\n  t.after(() => relay.reset())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function startClient(t) {\n  t.after(() => client.stop())\n}\ntest('inline rmSync before helper teardown', async (t) => {\n  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  startClient(t)\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function startBareNode(t) {\n  const cleanup = createCleanupStack(t)\n  cleanup.rmTempDir(dir)\n  cleanup.add(() => engine.stop())\n}\ntest('inline gateway.close before helper cleanup stack', async (t) => {\n  t.after(() => gateway.close())\n  startBareNode(t)\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "function startGatewayHelper(t) {\n  t.after(() => gateway.close())\n}\nfunction startClientHelper(t) {\n  t.after(() => client.stop())\n}\ntest('two helpers server close before client stop', async (t) => {\n  startGatewayHelper(t)\n  startClientHelper(t)\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('if/else server-close branch does not shadow temp-dir branch before serverB.close', async (t) => {\n  if (flag) {\n    t.after(() => serverA.close())\n  } else {\n    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  }\n  t.after(() => serverB.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('ternary server-close branch does not shadow temp-dir branch before serverB.close', async (t) => {\n  flag ? t.after(() => serverA.close()) : t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  t.after(() => serverB.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "test('switch server-close branch does not shadow temp-dir branch before serverB.close', async (t) => {\n  switch (mode) {\n    case 'a':\n      t.after(() => serverA.close())\n      break\n    default:\n      t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n      break\n  }\n  t.after(() => serverB.close())\n})\n",
    },
    {
      file: CLEANUP_ORDER_INVERTED_TEST_FILE,
      text: "async function bootGateway(t) {\n  const gw = await startGateway()\n  t.after(() => gw.close())\n  return gw\n}\ntest('helper serverVar gw.close before client.stop', async (t) => {\n  await bootGateway(t)\n  t.after(() => client.stop())\n})\n",
    },
  ])
  assert.equal(
    invertedCleanupSamples.length,
    20,
    'expected scanner to catch inline/helper temp-dir, server-close, and env-restore inversions before resource/effect teardown: ' + JSON.stringify(invertedCleanupSamples),
  )
  assert.ok(
    invertedCleanupSamples.every((line) => line.includes(CLEANUP_ORDER_INVERTED_TEST_FILE) && line.includes('createCleanupStack(t)')),
    'cleanup order error must name the file and recommend createCleanupStack(t): ' + JSON.stringify(invertedCleanupSamples),
  )
  assert.deepEqual(
    scanInvertedCleanupAfterCalls([
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('stop before rmSync', async (t) => {\n  t.after(() => engine.stop())\n  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('uses cleanup stack', async (t) => {\n  const cleanup = createCleanupStack(t)\n  cleanup.rmTempDir(dir)\n  cleanup.add(() => engine.stop())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('single combined after', async (t) => {\n  t.after(async () => {\n    await gw.close()\n    fs.rmSync(dir, { recursive: true, force: true })\n  })\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('sibling rmSync', async (t) => {\n  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n})\ntest('sibling stop', async (t) => {\n  t.after(() => engine.stop())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('plain file rmSync before close', async (t) => {\n  t.after(() => {\n    fs.rmSync(runtimeFile, { force: true })\n    fs.rmSync(stateFile)\n  })\n  t.after(() => close(routeServer))\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('mutually exclusive if/else branches', async (t) => {\n  if (useDir) {\n    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n  } else {\n    t.after(() => close(server))\n  }\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('early return before close', async (t) => {\n  if (onlyDir) {\n    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))\n    return\n  }\n  t.after(() => server.close())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('close before mock timers reset', async (t) => {\n  t.after(() => bridge.close())\n  t.after(() => t.mock.timers.reset())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('single combined env restore and teardown', async (t) => {\n  t.after(() => {\n    for (const fn of cleanups) fn?.()\n    globalThis.fetch = savedFetch\n    delete globalThis.document\n  })\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "function makeTempState(cleanup) {\n  cleanup.rmTempDir(dir)\n  return dir\n}\ntest('helper using cleanup stack', async (t) => {\n  const cleanup = createCleanupStack(t)\n  makeTempState(cleanup)\n  cleanup.add(() => client.dispose())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('single standalone server.close', async (t) => {\n  t.after(() => server.close())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "test('two independent server.close hooks', async (t) => {\n  t.after(() => serverA.close())\n  t.after(() => serverB.close())\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "function startNode(t, gw) {\n  t.after(() => {\n    node.stop()\n    fs.rmSync(home, { recursive: true, force: true })\n  })\n}\ntest('two sibling node helpers', async (t) => {\n  startNode(t, gw)\n  startNode(t, gw)\n})\n",
      },
      {
        file: CLEANUP_ORDER_OK_TEST_FILE,
        text: "async function bootGateway(t) {\n  const gw = await startGateway()\n  t.after(() => gw.close())\n  return gw\n}\ntest('two independent serverVar gateway helpers', async (t) => {\n  await bootGateway(t)\n  await bootGateway(t)\n})\n",
      },
    ]),
    [],
    'correct t.after order, createCleanupStack(t), plain-file rmSync, mutually exclusive branches, early-return branches, single combined t.after, cleanup-stack helpers, and sibling tests must pass',
  )

  const hardcodedCertSamples = scanHardcodedHostedCertPaths([
    {
      // pre-d8483a67 hosted-pwa-manager.test.cjs regression
      file: 'test/hosted-pwa-manager.test.cjs',
      text: [
        "const hostedDir = path.join(home, 'zen-remote', 'hosted-pwa')",
        "fs.writeFileSync(path.join(hostedDir, 'cert.pem'), 'PEM')",
        "fs.writeFileSync(path.join(hostedDir, 'cert-meta.json'), '{}')",
      ].join('\n') + '\n',
    },
    {
      file: 'test/hosted-pwa-manager.test.cjs',
      text: "const p = path.join(home, 'hosted-pwa', 'cert.pem')\n",
    },
    {
      file: 'test/hosted-pwa-manager.test.cjs',
      text: 'const p = `${home}/' + ['hosted-pwa', 'cert.pem'].join('/') + '`\n',
    },
  ])
  assert.equal(
    hardcodedCertSamples.length,
    4,
    'expected hardcoded hosted-cert path scanner to catch pre-d8483a67 hosted-pwa/cert-meta.json joins and inline paths: ' + JSON.stringify(hardcodedCertSamples),
  )
  for (const msg of hardcodedCertSamples) {
    assert.ok(msg.includes('ensureHostedKeyMaterial(home).certPath'), 'error must direct to ensureHostedKeyMaterial(home).certPath: ' + msg)
    assert.ok(msg.includes('.metaPath'), 'error must direct to .metaPath: ' + msg)
  }
  assert.deepEqual(
    scanHardcodedHostedCertPaths([
      {
        file: 'test/hosted-pwa-manager.test.cjs',
        text: "const CSR_URL = path.join(__dirname, '..', 'lib', 'hosted-pwa', 'csr.js')\nconst mat = ensureHostedKeyMaterial(home)\nfs.writeFileSync(mat.certPath, pem)\nfs.writeFileSync(mat.metaPath, '{}')\nconst tmpCert = path.join(dir, 'signed.cert.pem')\n",
      },
      {
        file: ['test', 'hosted-pwa-csr.test.cjs'].join('/'),
        text: "const p = path.join(home, 'hosted-pwa', 'cert-meta.json')\n",
      },
      {
        file: 'test/sw.test.cjs',
        text: "const url = ORIGIN + '/api/v1/hosted-pwa/status'\n",
      },
    ]),
    [],
    'ensureHostedKeyMaterial callers, openssl temp cert helpers, csr unit tests, and API URLs must pass',
  )

  const duplicateWaitSamples = scanDuplicateWaitHelpers([
    {
      file: 'test/oauth-renewal.test.cjs',
      text: 'async function waitFor(fn, ms = 2000) { while (!fn()) await new Promise((r) => setTimeout(r, 10)) }\n',
    },
    {
      file: 'test/admin-routes.test.cjs',
      text: 'const waitUntil = async (fn, ms = 2000) => { return fn() }\n',
    },
    {
      file: 'gateway-server/test/peer-hub.test.mjs',
      text: 'async function waitFor(fn) { return fn() }\n',
    },
  ])
  assert.equal(
    duplicateWaitSamples.length,
    3,
    'expected duplicate waitFor/waitUntil scanner to reject local declarations: ' + JSON.stringify(duplicateWaitSamples),
  )
  for (const msg of duplicateWaitSamples) {
    assert.ok(msg.includes('test/helpers/wait.cjs'), 'waitFor error must name test/helpers/wait.cjs: ' + msg)
  }
  assert.deepEqual(
    scanDuplicateWaitHelpers([
      {
        file: 'test/helpers/wait.cjs',
        text: 'async function waitFor(predicate, options) { return predicate() }\nmodule.exports = { waitFor }\n',
      },
      {
        file: 'gateway-server/test/helpers/fixtures.mjs',
        text: 'export async function waitFor(predicate) { return predicate() }\n',
      },
      {
        file: 'test/oauth-renewal.test.cjs',
        text: "const { waitFor } = require('./helpers/wait.cjs')\nconst waitUntil = waitFor\n",
      },
    ]),
    [],
    'canonical wait helpers and re-exports/imports must pass',
  )

  const unguardedServerSamples = scanHttpCreateServerWithoutKeepAliveTeardown([
    {
      file: 'test/hosted-pwa-manager.test.cjs',
      text: "const http = require('node:http')\nconst srv = http.createServer((req, res) => res.end('ok'))\nt.after(() => new Promise((r) => srv.close(r)))\n",
    },
    {
      file: 'test/peer-ws-client.test.cjs',
      text: "import { createServer } from 'node:https'\nconst srv = createServer({}, (req, res) => res.end('ok'))\nt.after(() => new Promise((r) => srv.close(r)))\n",
    },
  ])
  assert.equal(
    unguardedServerSamples.length,
    2,
    'expected http/https.createServer scanner to reject servers without keep-alive teardown: ' + JSON.stringify(unguardedServerSamples),
  )
  for (const msg of unguardedServerSamples) {
    assert.ok(msg.includes('closeServerGracefully()'), 'server teardown error must name closeServerGracefully(): ' + msg)
    assert.ok(msg.includes('test/helpers/cleanup.cjs'), 'server teardown error must name test/helpers/cleanup.cjs: ' + msg)
  }
  assert.deepEqual(
    scanHttpCreateServerWithoutKeepAliveTeardown([
      {
        file: 'test/hosted-pwa-manager.test.cjs',
        text: "const http = require('node:http')\nconst { closeServerGracefully } = require('./helpers/cleanup.cjs')\nconst srv = http.createServer(() => {})\nt.after(() => closeServerGracefully(srv))\n",
      },
      {
        file: 'test/admin-routes.test.cjs',
        text: "const http = require('node:http')\nconst srv = http.createServer(() => {})\nt.after(() => { srv.closeAllConnections?.(); srv.close() })\n",
      },
      {
        file: 'test/wizard-routes.test.cjs',
        text: "const http = require('node:http')\nconst srv = http.createServer(() => {})\nsrv.keepAliveTimeout = 0\n",
      },
      {
        file: 'gateway-server/test/web-a11y.test.mjs',
        text: "import { createServer } from 'vite'\nconst srv = await createServer({})\nawait srv.close()\n",
      },
    ]),
    [],
    'closeServerGracefully, closeAllConnections, keepAliveTimeout = 0, and non-http createServer (vite) must pass',
  )

  const inputs = testHygieneScanInputs()
  const allTestInputs = allTestAndHelperScanInputs()
  const shortOffenders = scanShortRealDeadlines(inputs)
  assert.deepEqual(shortOffenders, [], '发现小于 100ms 的真实墙钟微期限：\n  ' + shortOffenders.join('\n  '))
  const budgetOffenders = scanNarrowCloseBudgets(inputs)
  assert.deepEqual(
    budgetOffenders,
    [],
    '发现过窄的关停预算（closeBudgetMs < 300ms 或扣除关停钩子注入延迟后净余量 < 500ms）：\n  ' + budgetOffenders.join('\n  '),
  )
  const modeOffenders = scanBarePosixModeAssertions(inputs)
  assert.deepEqual(modeOffenders, [], '发现缺少 win32 平台守卫的 POSIX 权限位断言：\n  ' + modeOffenders.join('\n  '))
  const cleanupOrderOffenders = scanInvertedCleanupAfterCalls(inputs)
  assert.deepEqual(cleanupOrderOffenders, [], '发现 t.after() 先删临时目录后停资源的先进先出倒置：\n  ' + cleanupOrderOffenders.join('\n  '))
  const hardcodedCertOffenders = scanHardcodedHostedCertPaths(inputs)
  assert.deepEqual(hardcodedCertOffenders, [], '发现测试中手工拼接托管证书存储路径：\n  ' + hardcodedCertOffenders.join('\n  '))
  const duplicateWaitOffenders = scanDuplicateWaitHelpers(allTestInputs)
  assert.deepEqual(duplicateWaitOffenders, [], '发现测试中重复定义的 waitFor / waitUntil 助手：\n  ' + duplicateWaitOffenders.join('\n  '))
  const unguardedServerOffenders = scanHttpCreateServerWithoutKeepAliveTeardown(allTestInputs)
  assert.deepEqual(unguardedServerOffenders, [], '发现缺少 keep-alive 收尾的 http/https.createServer 测试：\n  ' + unguardedServerOffenders.join('\n  '))
})

// ---------------------------------------------------------------------------
// ⑱ 跨平台原子写盘统一走 src/fs-atomic.ts：Windows 上覆盖已有目标时
// renameSync 可能因杀毒/索引占用抛出 EPERM/EACCES/EBUSY，必须经
// renameWithRetrySync / atomicWriteFileSync 的重试语义收口。
// 扫描 src/ 所有非测试源文件，fs-atomic.ts 是唯一允许直接调用 renameSync 的实现者。
// ---------------------------------------------------------------------------
const EXAMPLE_STORE_FILE = ['src', 'example-store.ts'].join('/')
const EXAMPLE_STRINGS_FILE = ['src', 'example-strings.ts'].join('/')
const FS_MODULE_SPECIFIERS = new Set(['node:fs', 'fs'])

function isFsModuleSpecifier(node) {
  return ts.isStringLiteral(node) && FS_MODULE_SPECIFIERS.has(node.text)
}

function isFsRequireCall(node) {
  const cur = unwrapParens(node)
  return cur !== undefined
    && ts.isCallExpression(cur)
    && ts.isIdentifier(cur.expression)
    && cur.expression.text === 'require'
    && cur.arguments.length === 1
    && isFsModuleSpecifier(cur.arguments[0])
}

function collectFsRenameBindings(sf) {
  const fsBindings = new Set()
  const renameAliases = new Set()

  const visitImports = (node) => {
    if (ts.isImportDeclaration(node) && isFsModuleSpecifier(node.moduleSpecifier)) {
      const clause = node.importClause
      if (clause !== undefined && !clause.isTypeOnly) {
        if (clause.name !== undefined) fsBindings.add(clause.name.text)
        const bindings = clause.namedBindings
        if (bindings !== undefined) {
          if (ts.isNamespaceImport(bindings)) {
            fsBindings.add(bindings.name.text)
          } else if (ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.isTypeOnly) continue
              const imported = element.propertyName === undefined
                ? element.name.text
                : getPropertyNameText(element.propertyName)
              if (imported === 'renameSync') renameAliases.add(element.name.text)
            }
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node)
      && !node.isTypeOnly
      && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression !== undefined
      && isFsModuleSpecifier(node.moduleReference.expression)
    ) {
      fsBindings.add(node.name.text)
    }
    ts.forEachChild(node, visitImports)
  }
  ts.forEachChild(sf, visitImports)

  const isFsModuleExpression = (expr) => {
    const cur = unwrapParens(expr)
    if (cur === undefined) return false
    if (isFsRequireCall(cur)) return true
    return ts.isIdentifier(cur) && fsBindings.has(cur.text)
  }

  const isFsRenameExpression = (expr) => {
    const cur = unwrapParens(expr)
    if (cur === undefined) return false
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === 'renameSync') {
      return isFsModuleExpression(cur.expression)
    }
    if (
      ts.isElementAccessExpression(cur)
      && cur.argumentExpression !== undefined
      && ts.isStringLiteral(cur.argumentExpression)
      && cur.argumentExpression.text === 'renameSync'
    ) {
      return isFsModuleExpression(cur.expression)
    }
    return ts.isIdentifier(cur) && renameAliases.has(cur.text)
  }

  // 声明顺序任意且可有别名链，迭代到不动点。
  let changed = true
  while (changed) {
    changed = false
    const visitDecls = (node) => {
      if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
        const init = unwrapParens(node.initializer)
        if (ts.isIdentifier(node.name)) {
          const name = node.name.text
          if (isFsModuleExpression(init) && !fsBindings.has(name)) {
            fsBindings.add(name)
            changed = true
          }
          if (isFsRenameExpression(init) && !renameAliases.has(name)) {
            renameAliases.add(name)
            changed = true
          }
        } else if (ts.isObjectBindingPattern(node.name) && isFsModuleExpression(init)) {
          for (const element of node.name.elements) {
            if (!ts.isBindingElement(element) || element.dotDotDotToken !== undefined) continue
            if (!ts.isIdentifier(element.name)) continue
            const imported = element.propertyName === undefined
              ? element.name.text
              : getPropertyNameText(element.propertyName)
            if (imported === 'renameSync' && !renameAliases.has(element.name.text)) {
              renameAliases.add(element.name.text)
              changed = true
            }
          }
        }
      }
      ts.forEachChild(node, visitDecls)
    }
    ts.forEachChild(sf, visitDecls)
  }

  return { fsBindings, renameAliases }
}

const FS_ATOMIC_EXEMPT_FILES = new Set([
  'src/fs-atomic.ts',
  'gateway-server/src/shared/fs-atomic.ts',
  'lan-gate/fs-atomic-core.cjs',
])

function scanBareRenameSyncViolations(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (FS_ATOMIC_EXEMPT_FILES.has(file)) continue
    const sf = getCachedSourceFile(file, text)
    const { renameAliases } = collectFsRenameBindings(sf)
    const targetHelper = file.startsWith('gateway-server/')
      ? 'gateway-server/src/shared/fs-atomic.ts 的 renameWithRetrySync / atomicWriteFileSync'
      : (file === 'lan-gate-server.cjs' || file.startsWith('lan-gate/'))
        ? 'lan-gate/fs-atomic-core.cjs 的 renameWithRetrySync / atomicWriteFileSync'
        : 'src/fs-atomic.ts 的 renameWithRetrySync / atomicWriteFileSync'
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression
        const directRenameSync = (ts.isIdentifier(callee) && callee.text === 'renameSync')
          || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'renameSync')
        const aliasedRenameSync = ts.isIdentifier(callee) && renameAliases.has(callee.text)
        if (directRenameSync || aliasedRenameSync) {
          const label = ts.isIdentifier(callee) && callee.text !== 'renameSync'
            ? `经别名 ${callee.text} 调用`
            : '直接调用'
          offenders.push(
            `${file}:${lineOf(sf, node)} ${label} renameSync：Windows 上覆盖已有目标会因占用抛出 EPERM/EACCES/EBUSY。`
            + `请改用 ${targetHelper} 统一收口。`,
          )
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

test('⑱ cross-platform atomic writes go through fs-atomic helpers (no bare renameSync across src, gateway-server/src, bin, and root entry scripts)', () => {
  const pastMistakes = [
    {
      file: EXAMPLE_STORE_FILE,
      text: "import fs from 'node:fs'\nexport function save(tmp, dest) { fs.renameSync(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import { renameSync } from 'node:fs'\nexport function save(tmp, dest) { renameSync(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import { renameSync as moveFileSync } from 'node:fs'\nexport function save(tmp, dest) { moveFileSync(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import { renameSync as moveFileSync } from 'fs'\nexport function save(tmp, dest) { moveFileSync(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "const { renameSync: move } = require('node:fs')\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import fs from 'node:fs'\nconst { renameSync: move } = fs\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import fs from 'node:fs'\nconst move = fs.renameSync\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import * as fs from 'node:fs'\nconst move = fs.renameSync\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "const fs = require('node:fs')\nconst move = fs.renameSync\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "const move = require('fs').renameSync\nexport function save(tmp, dest) { move(tmp, dest) }\n",
    },
  ]
  const detected = scanBareRenameSyncViolations(pastMistakes)
  assert.equal(
    detected.length,
    pastMistakes.length,
    `expected scanner to catch every direct and alias renameSync form, got: ${JSON.stringify(detected)}`,
  )
  for (const message of detected) {
    assert.ok(message.includes(EXAMPLE_STORE_FILE), 'renameSync error must name the file: ' + message)
    assert.ok(message.includes('src/fs-atomic.ts'), 'renameSync error must point at src/fs-atomic.ts: ' + message)
    assert.ok(message.includes('renameWithRetrySync'), 'renameSync error must name renameWithRetrySync: ' + message)
    assert.ok(message.includes('atomicWriteFileSync'), 'renameSync error must name atomicWriteFileSync: ' + message)
  }
  assert.ok(
    detected.some((message) => message.includes('经别名 moveFileSync 调用')),
    'alias error must name the alias: ' + JSON.stringify(detected),
  )

  const expandedPastMistakes = [
    {
      file: 'gateway-server/src/master-key.ts',
      text: "import fs from 'node:fs'\nexport function save(tmp: string, dest: string) { fs.renameSync(tmp, dest) }\n",
    },
    {
      file: 'gateway-server/src/update/update-manager.ts',
      text: "import fs from 'node:fs'\nexport function promote(a: string, b: string) { fs.renameSync(a, b) }\n",
    },
    {
      file: 'lan-gate-server.cjs',
      text: "const fs = require('node:fs')\nfunction renameWithRetrySync(a, b) { fs.renameSync(a, b) }\n",
    },
    {
      file: 'lan-gate/state-store.cjs',
      text: "const fs = require('node:fs')\nfunction save(tmp, dest) { fs.renameSync(tmp, dest) }\n",
    },
    {
      file: 'bin/zen-remote.mjs',
      text: "import { renameSync } from 'node:fs'\nrenameSync('a', 'b')\n",
    },
    {
      file: 'lan-gate.mjs',
      text: "import fs from 'node:fs'\nfs.renameSync('a', 'b')\n",
    },
    {
      file: 'dsh-push.mjs',
      text: "import fs from 'node:fs'\nfs.renameSync('a', 'b')\n",
    },
    {
      file: EXAMPLE_STORE_FILE,
      text: "import fs from 'node:fs'\nfunction renameWithRetrySync(a: string, b: string) { fs.renameSync(a, b) }\nexport { renameWithRetrySync }\n",
    },
  ]
  const expandedDetected = scanBareRenameSyncViolations(expandedPastMistakes)
  assert.equal(
    expandedDetected.length,
    expandedPastMistakes.length,
    `expected scanner to catch bare renameSync in gateway-server/src, lan-gate-server.cjs, lan-gate/*.cjs, bin, and root scripts, got: ${JSON.stringify(expandedDetected)}`,
  )
  assert.ok(
    expandedDetected[0].includes('gateway-server/src/shared/fs-atomic.ts'),
    'gateway-server renameSync error must point at gateway-server/src/shared/fs-atomic.ts: ' + expandedDetected[0],
  )
  assert.ok(
    expandedDetected[2].includes('lan-gate-server.cjs:2 ') && expandedDetected[2].includes('lan-gate/fs-atomic-core.cjs'),
    'lan-gate-server.cjs must no longer exempt inline renameWithRetrySync and must point at lan-gate/fs-atomic-core.cjs: ' + expandedDetected[2],
  )
  assert.ok(
    expandedDetected[3].includes('lan-gate/state-store.cjs:2 ') && expandedDetected[3].includes('lan-gate/fs-atomic-core.cjs'),
    'lan-gate/*.cjs bare renameSync must point at lan-gate/fs-atomic-core.cjs: ' + expandedDetected[3],
  )

  assert.deepEqual(
    scanBareRenameSyncViolations([
      {
        file: 'src/fs-atomic.ts',
        text: "import { renameSync } from 'node:fs'\nexport function renameWithRetrySync(a, b) { renameSync(a, b) }\n",
      },
      {
        file: 'gateway-server/src/shared/fs-atomic.ts',
        text: "import { renameSync } from 'node:fs'\nexport function renameWithRetrySync(a, b) { renameSync(a, b) }\n",
      },
      {
        file: 'lan-gate/fs-atomic-core.cjs',
        text: "const fs = require('node:fs')\nfunction renameWithRetrySync(a, b) { fs.renameSync(a, b) }\nmodule.exports = { renameWithRetrySync }\n",
      },
      {
        file: 'lan-gate-server.cjs',
        text: "const { renameWithRetrySync } = require('./lan-gate/fs-atomic-core.cjs')\nfunction loadState(sf, backup) { renameWithRetrySync(sf, backup) }\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "import { atomicWriteFileSync, renameWithRetrySync } from './fs-atomic.js'\natomicWriteFileSync('a', 'b')\nrenameWithRetrySync('c', 'd')\n",
      },
      {
        file: EXAMPLE_STRINGS_FILE,
        text: "// fs.renameSync(tmp, dest) is mentioned only in a comment\nconst sample = 'renameSync(tmp, dest)'\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "import { renameSync as moveFileSync } from './custom-fs.js'\nmoveFileSync('a', 'b')\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "const { renameSync: move } = require('./custom-fs')\nmove('a', 'b')\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "const custom = require('./custom-fs')\nconst move = custom.renameSync\nmove('a', 'b')\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "function moveFileSync(a, b) {}\nmoveFileSync('a', 'b')\n",
      },
      {
        file: EXAMPLE_STORE_FILE,
        text: "const local = { renameSync(a, b) {} }\nconst { renameSync: move } = local\nmove('a', 'b')\n",
      },
    ]),
    [],
    'fs-atomic implementation/callers, lan-gate-server renameWithRetrySync body, non-fs modules, local helpers, and string/comment mentions must pass',
  )

  const inputs = crossPlatformGuardFiles.map((file) => ({ file, text: read(file) }))
  const offenders = scanBareRenameSyncViolations(inputs)
  assert.deepEqual(
    offenders,
    [],
    '发现绕过 fs-atomic 封装的裸 renameSync：\n  ' + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ⑲ 活跃文档断链与 docs/codebase-map.md 源码覆盖门禁。活跃文档是外部克隆的
// 入口：引用不存在的本地文件或被 .gitignore 忽略的本地文件都会断链。扫描范围
// 为 AGENTS.md、CONTRIBUTING.md、docs/testing.md、docs/release.md、docs/codebase-map.md；跳过
// 围栏代码块、URL、锚点、占位符、lib/ 编译产物路径与根目录外路径。
// ---------------------------------------------------------------------------
const ACTIVE_DOCS = ['AGENTS.md', 'CONTRIBUTING.md', 'docs/guardrails.md', 'docs/testing.md', 'docs/release.md', 'docs/codebase-map.md']
const AGENTS_MD_MAX_LINES = 80
const AGENTS_MD_MAX_BYTES = 6000

function checkAgentsMdBudget(text) {
  const lines = text.split(/\r?\n/).length
  const bytes = Buffer.byteLength(text, 'utf8')
  const errors = []
  if (lines > AGENTS_MD_MAX_LINES) {
    errors.push(`AGENTS.md 行数为 ${lines}，超过上限 ${AGENTS_MD_MAX_LINES} 行`)
  }
  if (bytes > AGENTS_MD_MAX_BYTES) {
    errors.push(`AGENTS.md 体积为 ${bytes} 字节，超过上限 ${AGENTS_MD_MAX_BYTES} 字节`)
  }
  return { lines, bytes, errors }
}
const DOC_FILE_EXTENSIONS = new Set([
  'md', 'markdown', 'json', 'jsonc', 'yml', 'yaml',
  'ts', 'tsx', 'mts', 'cts', 'mjs', 'cjs', 'js', 'jsx',
  'css', 'html', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico',
  'txt', 'lock', 'toml', 'xml', 'tla', 'cfg', 'mmd', 'webmanifest',
])
const REQUIRED_CODEBASE_MAP_MODULES = [
  'src/fs-atomic.ts',
  'src/network-interfaces.ts',
  'src/plain-object.ts',
  'src/wizard/relay-probe.ts',
  'src/telemetry/bridge-refusal.ts',
  'src/client-data/desktop-onboarding.ts',
  'src/client-data/remote-workspace-sidebar.ts',
  'src/client/compat/conversation-header.ts',
  'src/client/compat/host-contracts.ts',
  'src/client/DesktopOnboardingPill.tsx',
  'src/client/effects/remote-workspace-sidebar.ts',
  'src/client/effects/session-panel-bridge.ts',
  'src/client/mobile-workspace-list.ts',
  'src/client/styles/remote-workspace-sidebar.css.ts',
  'src/peer/edge-relay.ts',
  'src/peer/invite.ts',
  'src/peer/ws-client.ts',
  'src/adapters/dsh-better-sidebar/index.ts',
  'src/adapters/dsh-better-sidebar/methods.ts',
  'src/adapters/dsh-better-sidebar/surface.ts',
  'scripts/extract-dsh-host-surface.mjs',
  'scripts/verify-pwa-ui.mjs',
  'gateway-server/src/http/hostname.ts',
  'gateway-server/src/plain-object.ts',
]
const ALLOWED_GROUPED_SRC_PATTERNS = ['src/client/**', 'src/cli/**']
const FIXTURE_MISSING_DOC = ['docs', 'missing.md'].join('/')
const FIXTURE_MISSING_FENCED_DOC = ['docs', 'missing-in-fence.md'].join('/')
const FIXTURE_MISSING_SCRIPT = ['scripts', 'missing.mjs'].join('/')
const FIXTURE_IGNORED_DOC = ['docs', 'SPEC.md'].join('/')
const FIXTURE_NEW_SRC = ['src', 'example-new.ts'].join('/')
const FIXTURE_DELETED_SRC = ['src', 'deleted.ts'].join('/')
const FIXTURE_DOC_AGENTS = ['docs', 'AGENTS.md'].join('/')
const FIXTURE_PEER_MUX = ['src', 'peer', 'mux.ts'].join('/')
const FIXTURE_PEER_A = ['src', 'peer', 'a.ts'].join('/')
const FIXTURE_WIZARD_ABC = ['src', 'wizard', 'abc.ts'].join('/')
const FIXTURE_CLIENT_MOBILE_HOME = ['src', 'client', 'MobileHome.tsx'].join('/')
const FIXTURE_CLIENT_GROUP_PATTERN = ['src', 'client', '**'].join('/')
const FIXTURE_PEER_DIR = ['src', 'peer', ''].join('/')
const FIXTURE_CLIENT_GROUP_DIR = ['src', 'client', ''].join('/')
const FIXTURE_CLI_GROUP_DIR = ['src', 'cli', ''].join('/')

function stripFencedCodeBlocks(text) {
  const lines = text.split('\n')
  let inFence = false
  let fenceMarker = ''
  return lines.map((line) => {
    const match = /^\s*(`{3,}|~{3,})/.exec(line)
    if (match) {
      const marker = match[1][0]
      if (!inFence) {
        inFence = true
        fenceMarker = marker
      } else if (marker === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      return ''
    }
    return inFence ? '' : line
  }).join('\n')
}

function isExternalDocTarget(raw) {
  const target = raw.trim()
  return target === ''
    || target.startsWith('#')
    || target.startsWith('/')
    || target.startsWith('~')
    || /^(?:https?:|mailto:|data:|ftp:|file:)/i.test(target)
    || target.includes('://')
}

function extractBacktickPathCandidates(content) {
  if (/[*<>{}]|\.\.\.|\$/.test(content)) return []
  const out = []
  for (let rawPiece of content.split(/\s+|→|\+|、/)) {
    let piece = rawPiece.trim().replace(/^[("'`]+|[)"'`,.;:：]+$/g, '')
    if (!piece) continue
    const hashAt = piece.indexOf('#')
    if (hashAt !== -1) piece = piece.slice(0, hashAt)
    if (!piece || isExternalDocTarget(piece)) continue
    if (piece.startsWith('lib/') || piece === 'lib') continue
    if (piece.startsWith('.git/')) continue
    if (/[()[\]"'=]/.test(piece)) continue
    if (/^\.[A-Za-z0-9.]+$/.test(piece) && !fs.existsSync(path.join(root, piece))) continue
    const ext = path.posix.extname(piece).slice(1).toLowerCase()
    if (!ext || !DOC_FILE_EXTENSIONS.has(ext)) continue
    out.push(piece)
  }
  return out
}

function resolveDocReference(docRel, raw, { alwaysRelative = false } = {}) {
  let ref = raw.trim()
  if (ref.startsWith('<') && ref.endsWith('>')) ref = ref.slice(1, -1).trim()
  if (isExternalDocTarget(ref)) return null
  const hashAt = ref.indexOf('#')
  if (hashAt !== -1) ref = ref.slice(0, hashAt)
  if (!ref) return null
  const docDir = path.posix.dirname(docRel.split(path.sep).join('/'))
  const relative = alwaysRelative || ref.startsWith('./') || ref.startsWith('../')
  const joined = relative ? path.posix.join(docDir, ref) : ref
  const normalized = path.posix.normalize(joined).replace(/^\.\//, '')
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) return null
  return normalized
}

function parseDocLocalReferences(docRel, text) {
  const stripped = stripFencedCodeBlocks(text)
  const refs = []
  stripped.split('\n').forEach((line, index) => {
    const lineNo = index + 1
    const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
    let linkMatch
    while ((linkMatch = linkRe.exec(line)) !== null) {
      const rel = resolveDocReference(docRel, linkMatch[1], { alwaysRelative: true })
      if (rel) refs.push({ doc: docRel, line: lineNo, raw: linkMatch[1], rel })
    }
    const codeRe = /`([^`\n]+)`/g
    let codeMatch
    while ((codeMatch = codeRe.exec(line)) !== null) {
      for (const raw of extractBacktickPathCandidates(codeMatch[1])) {
        const rel = resolveDocReference(docRel, raw)
        if (rel) refs.push({ doc: docRel, line: lineNo, raw, rel })
      }
    }
  })
  return refs
}

function gitIgnoredPaths(relPaths) {
  const unique = [...new Set(relPaths)]
  if (unique.length === 0) return new Set()
  const result = spawnSync('git', ['check-ignore', '--no-index', '--stdin', '-z'], {
    cwd: root,
    input: `${unique.join('\0')}\0`,
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git check-ignore failed (${result.status}): ${result.stderr}`)
  }
  return new Set((result.stdout || '').split('\0').filter(Boolean))
}

function auditDocLocalReferences(docRel, text) {
  const refs = parseDocLocalReferences(docRel, text)
  const ignored = gitIgnoredPaths(refs.map((ref) => ref.rel))
  const missing = []
  const ignoredHits = []
  for (const ref of refs) {
    if (ignored.has(ref.rel)) ignoredHits.push(`${ref.doc}:${ref.line} -> ${ref.rel}`)
    const full = path.join(root, ...ref.rel.split('/'))
    let existsFile = false
    try { existsFile = fs.statSync(full).isFile() } catch {}
    if (!existsFile) missing.push(`${ref.doc}:${ref.line} -> ${ref.rel} (raw: ${ref.raw})`)
  }
  return { refs, missing, ignored: ignoredHits }
}

function codebaseMapDirPatterns(mapText) {
  const stripped = stripFencedCodeBlocks(mapText)
  const patterns = new Set()
  const codeRe = /`([^`\n]+)`/g
  let match
  while ((match = codeRe.exec(stripped)) !== null) {
    for (const raw of match[1].split(/\s+|→|\+|、/)) {
      const token = raw.trim()
      if (!ALLOWED_GROUPED_SRC_PATTERNS.includes(token)) continue
      patterns.add(token.slice(0, -2))
    }
  }
  return [...patterns]
}

function findUnregisteredSrcFiles(mapText, fileList) {
  const refs = parseDocLocalReferences('docs/codebase-map.md', mapText)
  const registered = new Set(refs.filter((ref) => ref.rel.startsWith('src/')).map((ref) => ref.rel))
  const dirPrefixes = codebaseMapDirPatterns(mapText)
  return fileList
    .filter((file) => !registered.has(file) && !dirPrefixes.some((prefix) => file.startsWith(prefix)))
    .sort()
}

test('⑲ active docs reference existing non-ignored local files', () => {
  const syntheticDoc = [
    '### synthetic',
    '不存在的文件：`' + FIXTURE_MISSING_DOC + '`、[link](../' + FIXTURE_MISSING_SCRIPT + ')、`missing-root.json`。',
    '被忽略的文件：`' + FIXTURE_IGNORED_DOC + '`。',
    '```sh',
    'cat ' + FIXTURE_MISSING_FENCED_DOC,
    '```',
    '合法引用：`./testing.md`、`package.json`、`test/<file>`、`test/*.test.cjs`、`lib/index.js`、`src/client/**`、`https://example.com/a.md`。',
  ].join('\n')
  const synthetic = auditDocLocalReferences('docs/testing.md', syntheticDoc)
  assert.ok(synthetic.missing.some((hit) => hit.includes(FIXTURE_MISSING_DOC)), 'missing-doc reference must be reported')
  assert.ok(synthetic.missing.some((hit) => hit.includes(FIXTURE_MISSING_SCRIPT)), 'relative markdown link must be reported')
  assert.ok(synthetic.missing.some((hit) => hit.includes('missing-root.json')), 'missing root file must be reported')
  assert.ok(synthetic.ignored.some((hit) => hit.includes(FIXTURE_IGNORED_DOC)), 'ignored file reference must be reported')
  assert.ok(!synthetic.missing.some((hit) => hit.includes(FIXTURE_MISSING_FENCED_DOC)), 'fenced code block references must be skipped')
  assert.ok(!synthetic.missing.some((hit) => hit.includes('-> docs/testing.md')), 'valid ./testing.md must pass')
  assert.ok(!synthetic.missing.some((hit) => hit.includes('-> package.json')), 'valid root package.json must pass')
  assert.ok(!synthetic.missing.some((hit) => hit.includes('example.com')), 'URLs must be skipped')

  const valid = auditDocLocalReferences('docs/testing.md', '合法引用：`./testing.md`、`package.json`、`test/<file>`。\n')
  assert.deepEqual(valid.missing, [])
  assert.deepEqual(valid.ignored, [])

  const linkOk = auditDocLocalReferences('docs/release.md', '相对链接：[测试](testing.md)\n')
  assert.deepEqual(linkOk.missing, [], 'Markdown 链接必须相对文档目录解析：docs/release.md 的 testing.md 指向 docs/testing.md')
  const linkBad = auditDocLocalReferences('docs/release.md', '错误相对链接：[错](AGENTS.md)\n')
  assert.ok(
    linkBad.missing.some((hit) => hit.includes('-> ' + FIXTURE_DOC_AGENTS)),
    'Markdown 链接不得回退仓根，错误链接必须按文档目录解析并报错：' + JSON.stringify(linkBad.missing),
  )

  const realMissing = []
  const realIgnored = []
  for (const doc of ACTIVE_DOCS) {
    const result = auditDocLocalReferences(doc, read(doc))
    realMissing.push(...result.missing)
    realIgnored.push(...result.ignored)
  }
  assert.deepEqual(
    realIgnored,
    [],
    '活跃文档引用了被 .gitignore 忽略的本地文件，外部克隆会断链：\n  ' + realIgnored.join('\n  '),
  )
  assert.deepEqual(
    realMissing,
    [],
    '活跃文档引用了不存在的本地文件：\n  ' + realMissing.join('\n  '),
  )
})

test('⑲ AGENTS.md stays within index budget (<=80 lines, <=6000 bytes)', () => {
  const overLines = checkAgentsMdBudget(Array(AGENTS_MD_MAX_LINES + 1).fill('x').join('\n'))
  assert.ok(overLines.errors.some((e) => e.includes('行数')), 'over-line fixture must fail')
  const overBytes = checkAgentsMdBudget('测'.repeat(Math.ceil(AGENTS_MD_MAX_BYTES / 3) + 1))
  assert.ok(overBytes.errors.some((e) => e.includes('字节')), 'over-byte fixture must fail')

  const real = checkAgentsMdBudget(read('AGENTS.md'))
  assert.deepEqual(
    real.errors,
    [],
    '根 AGENTS.md 超过索引预算：\n  ' + real.errors.join('\n  ')
      + '\n修复方案：将机器门禁明细迁入 docs/guardrails.md、低频流程迁入深文档或 Skill，根 AGENTS.md 仅保留命令、路由表与不可机检硬约束。',
  )
})

test('⑲ docs/codebase-map.md covers src files and has no dead paths', () => {
  const mapText = read('docs/codebase-map.md')
  const mapAudit = auditDocLocalReferences('docs/codebase-map.md', mapText)
  assert.deepEqual(
    mapAudit.ignored,
    [],
    'docs/codebase-map.md 引用了被 .gitignore 忽略的本地文件：\n  ' + mapAudit.ignored.join('\n  '),
  )
  assert.deepEqual(
    mapAudit.missing,
    [],
    'docs/codebase-map.md 引用了不存在的本地路径：\n  ' + mapAudit.missing.join('\n  '),
  )

  const unregistered = findUnregisteredSrcFiles(mapText, srcFiles)
  assert.deepEqual(
    unregistered,
    [],
    'docs/codebase-map.md 漏登记以下非测试 src 源码文件：\n  ' + unregistered.join('\n  '),
  )

  const registered = new Set(mapAudit.refs.map((ref) => ref.rel))
  const missingRequired = REQUIRED_CODEBASE_MAP_MODULES.filter((file) => !registered.has(file))
  assert.deepEqual(
    missingRequired,
    [],
    '以下新模块必须在 docs/codebase-map.md 显式登记：\n  ' + missingRequired.join('\n  '),
  )

  assert.deepEqual(
    findUnregisteredSrcFiles('| `package.json` | x |\n', [FIXTURE_NEW_SRC]),
    [FIXTURE_NEW_SRC],
    '漏登记的顶层新模块必须被发现',
  )
  const deadMap = '| `' + FIXTURE_DELETED_SRC + '` | 已删除模块 |\n'
  const deadAudit = auditDocLocalReferences('docs/codebase-map.md', deadMap)
  assert.ok(deadAudit.missing.some((hit) => hit.includes(FIXTURE_DELETED_SRC)), '已删除路径必须被发现')
  assert.deepEqual(
    findUnregisteredSrcFiles('| `' + FIXTURE_NEW_SRC + '` | 新模块 |\n', [FIXTURE_NEW_SRC]),
    [],
    '已登记的模块必须放行',
  )

  assert.deepEqual(
    codebaseMapDirPatterns(mapText).sort(),
    [FIXTURE_CLIENT_GROUP_DIR, FIXTURE_CLI_GROUP_DIR].sort(),
    '仅 src/client/** 与 src/cli/** 允许作为显式分组登记并授予递归覆盖',
  )

  const mapWithoutMux = mapText.replaceAll(FIXTURE_PEER_MUX, '')
  assert.ok(mapWithoutMux.includes(FIXTURE_PEER_DIR), '测试前提：地图仍保留普通目录提及 ' + FIXTURE_PEER_DIR)
  const afterMuxRemoval = findUnregisteredSrcFiles(mapWithoutMux, srcFiles)
  assert.ok(
    afterMuxRemoval.includes(FIXTURE_PEER_MUX),
    '普通目录提及不得授予递归覆盖：删掉 ' + FIXTURE_PEER_MUX + ' 的显式登记必须报错',
  )
  const extraSrcFiles = findUnregisteredSrcFiles(mapText, [...srcFiles, FIXTURE_PEER_A, FIXTURE_WIZARD_ABC])
  assert.ok(extraSrcFiles.includes(FIXTURE_PEER_A), '未登记的 ' + FIXTURE_PEER_A + ' 必须报错')
  assert.ok(extraSrcFiles.includes(FIXTURE_WIZARD_ABC), '未登记的 ' + FIXTURE_WIZARD_ABC + ' 必须报错')
  const mapWithoutClientGlob = mapText.replaceAll(FIXTURE_CLIENT_GROUP_PATTERN, '')
  const afterClientGlobRemoval = findUnregisteredSrcFiles(mapWithoutClientGlob, srcFiles)
  assert.ok(
    afterClientGlobRemoval.includes(FIXTURE_CLIENT_MOBILE_HOME),
    '删除 ' + FIXTURE_CLIENT_GROUP_PATTERN + ' 分组后，未逐一登记的 src/client 源码必须报错',
  )
})

// ---------------------------------------------------------------------------
// ⑳ 网卡枚举统一走 src/network-interfaces.ts：Windows 上 os.networkInterfaces()
// 会瞬态抛出 SystemError [ERR_SYSTEM_ERROR]，从 500ms 定时器或回调逃逸会
// 终止整个 DSH Host 进程。扫描 src/ 拦截直接与别名调用，单源实现豁免。
// ---------------------------------------------------------------------------
const EXAMPLE_NETWORK_FILE = ['src', 'example-network.ts'].join('/')
const OS_MODULE_SPECIFIERS = new Set(['node:os', 'os'])
const BINDING_OTHER = 0
const BINDING_OS = 1
const BINDING_NETIF = 2

function isOsModuleSpecifier(node) {
  return ts.isStringLiteral(node) && OS_MODULE_SPECIFIERS.has(node.text)
}

function isOsRequireCall(node) {
  const cur = unwrapParens(node)
  return cur !== undefined
    && ts.isCallExpression(cur)
    && ts.isIdentifier(cur.expression)
    && cur.expression.text === 'require'
    && cur.arguments.length === 1
    && isOsModuleSpecifier(cur.arguments[0])
}

function isOsImportCall(node) {
  const cur = unwrapParens(node)
  return cur !== undefined
    && ts.isCallExpression(cur)
    && cur.expression.kind === ts.SyntaxKind.ImportKeyword
    && cur.arguments.length === 1
    && isOsModuleSpecifier(cur.arguments[0])
}

function createNetworkScope(parent = null) {
  return { parent, bindings: new Map(), owned: new Set() }
}

function getOrCreateNetworkScope(node, parentScope, ctx) {
  let scope = ctx.scopes.get(node)
  if (scope === undefined) {
    scope = createNetworkScope(parentScope)
    ctx.scopes.set(node, scope)
  }
  return scope
}

function lookupNetworkBinding(scope, name) {
  for (let cur = scope; cur !== null; cur = cur.parent) {
    if (cur.bindings.has(name)) return cur.bindings.get(name)
  }
  return BINDING_OTHER
}

function upgradeNetworkBinding(scope, name, bits, ctx) {
  if (!scope.bindings.has(name)) {
    scope.bindings.set(name, bits)
    scope.owned.add(name)
    if (bits !== BINDING_OTHER && ctx !== undefined && ctx !== null) ctx.changed = true
    return bits !== BINDING_OTHER
  }
  const prev = scope.bindings.get(name) ?? BINDING_OTHER
  const next = prev | bits
  if (next !== prev) {
    scope.bindings.set(name, next)
    if (ctx !== undefined && ctx !== null) ctx.changed = true
    return true
  }
  return false
}

function declareNetworkBinding(scope, name, bits, ctx) {
  return upgradeNetworkBinding(scope, name, bits, ctx)
}

function predeclareNetworkBinding(scope, name) {
  if (!scope.owned.has(name)) {
    scope.bindings.set(name, BINDING_OTHER)
    scope.owned.add(name)
  }
}

function assignNetworkBinding(scope, name, bits, ctx) {
  let target = scope
  for (let cur = scope; cur !== null; cur = cur.parent) {
    if (cur.owned.has(name)) {
      target = cur
      break
    }
  }
  return upgradeNetworkBinding(target, name, bits, ctx)
}

function osModuleExportedBindingKind(imported) {
  if (imported === 'networkInterfaces') return BINDING_NETIF
  if (imported === 'default') return BINDING_OS
  return BINDING_OTHER
}

function isOsModuleExpression(expr, scope) {
  const cur = unwrapParens(expr)
  if (cur === undefined) return false
  if (isOsRequireCall(cur)) return true
  if (ts.isAwaitExpression(cur)) return isOsImportCall(cur.expression)
  return ts.isIdentifier(cur) && (lookupNetworkBinding(scope, cur.text) & BINDING_OS) !== 0
}

function isNetworkInterfacesExpression(expr, scope) {
  const cur = unwrapParens(expr)
  if (cur === undefined) return false
  if (ts.isIdentifier(cur)) return (lookupNetworkBinding(scope, cur.text) & BINDING_NETIF) !== 0
  if (ts.isPropertyAccessExpression(cur) && cur.name.text === 'networkInterfaces') {
    return isOsModuleExpression(cur.expression, scope)
  }
  if (
    ts.isElementAccessExpression(cur)
    && cur.argumentExpression !== undefined
    && ts.isStringLiteral(cur.argumentExpression)
    && cur.argumentExpression.text === 'networkInterfaces'
  ) {
    return isOsModuleExpression(cur.expression, scope)
  }
  return false
}

function classifyNetworkExpression(expr, scope) {
  let bits = BINDING_OTHER
  if (isOsModuleExpression(expr, scope)) bits |= BINDING_OS
  if (isNetworkInterfacesExpression(expr, scope)) bits |= BINDING_NETIF
  return bits
}

function collectPatternIdentifiers(pattern, out) {
  if (pattern === undefined || pattern === null) return
  if (ts.isIdentifier(pattern)) {
    out.push(pattern)
    return
  }
  if (ts.isObjectBindingPattern(pattern) || ts.isArrayBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (!ts.isBindingElement(element)) continue
      collectPatternIdentifiers(element.name, out)
    }
  }
}

function bindPatternWithBits(pattern, sourceBits, scope, ctx) {
  if (pattern === undefined || pattern === null) return
  if (ts.isIdentifier(pattern)) {
    declareNetworkBinding(scope, pattern.text, sourceBits, ctx)
    return
  }
  if (ts.isObjectBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (!ts.isBindingElement(element)) continue
      let propBits = BINDING_OTHER
      if (element.dotDotDotToken === undefined && (sourceBits & BINDING_OS) !== 0) {
        const imported = element.propertyName !== undefined
          ? getPropertyNameText(element.propertyName)
          : (ts.isIdentifier(element.name) ? element.name.text : null)
        propBits = osModuleExportedBindingKind(imported)
      }
      let elemBits = propBits
      if (element.initializer !== undefined) {
        processNode(element.initializer, scope, ctx)
        elemBits |= classifyNetworkExpression(element.initializer, scope)
      }
      bindPatternWithBits(element.name, elemBits, scope, ctx)
    }
    return
  }
  if (ts.isArrayBindingPattern(pattern)) {
    for (const element of pattern.elements) {
      if (!ts.isBindingElement(element)) continue
      let elemBits = BINDING_OTHER
      if (element.initializer !== undefined) {
        processNode(element.initializer, scope, ctx)
        elemBits = classifyNetworkExpression(element.initializer, scope)
      }
      bindPatternWithBits(element.name, elemBits, scope, ctx)
    }
  }
}

function bindTopLevelOsImports(sourceFile, scope, ctx) {
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && isOsModuleSpecifier(stmt.moduleSpecifier)) {
      const clause = stmt.importClause
      if (clause === undefined || clause.isTypeOnly) continue
      if (clause.name !== undefined) declareNetworkBinding(scope, clause.name.text, BINDING_OS, ctx)
      const bindings = clause.namedBindings
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) {
          declareNetworkBinding(scope, bindings.name.text, BINDING_OS, ctx)
        } else if (ts.isNamedImports(bindings)) {
          for (const element of bindings.elements) {
            if (element.isTypeOnly) continue
            const imported = element.propertyName === undefined
              ? element.name.text
              : getPropertyNameText(element.propertyName)
            declareNetworkBinding(scope, element.name.text, osModuleExportedBindingKind(imported), ctx)
          }
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(stmt)
      && !stmt.isTypeOnly
      && ts.isExternalModuleReference(stmt.moduleReference)
      && stmt.moduleReference.expression !== undefined
      && isOsModuleSpecifier(stmt.moduleReference.expression)
    ) {
      declareNetworkBinding(scope, stmt.name.text, BINDING_OS, ctx)
    }
  }
}

function isOsImportThenCallback(fn) {
  let parent = fn.parent
  while (parent !== undefined && ts.isParenthesizedExpression(parent)) parent = parent.parent
  if (parent === undefined || !ts.isCallExpression(parent) || parent.arguments.length === 0) return false
  let firstArg = parent.arguments[0]
  while (firstArg !== undefined && ts.isParenthesizedExpression(firstArg)) firstArg = firstArg.expression
  if (firstArg !== fn) return false
  return ts.isPropertyAccessExpression(parent.expression)
    && parent.expression.name.text === 'then'
    && isOsImportCall(parent.expression.expression)
}

function processFunctionNode(node, parentScope, ctx) {
  const scope = getOrCreateNetworkScope(node, parentScope, ctx)
  if (ts.isFunctionExpression(node) && node.name !== undefined) {
    declareNetworkBinding(scope, node.name.text, BINDING_OTHER, ctx)
  }
  const thenCallback = isOsImportThenCallback(node)
  const params = node.parameters ?? []
  for (let i = 0; i < params.length; i += 1) {
    const param = params[i]
    let initBits = BINDING_OTHER
    if (param.initializer !== undefined) {
      processNode(param.initializer, scope, ctx)
      initBits = classifyNetworkExpression(param.initializer, scope)
    }
    const paramBits = (thenCallback && i === 0 ? BINDING_OS : BINDING_OTHER) | initBits
    bindPatternWithBits(param.name, paramBits, scope, ctx)
  }
  if (node.body !== undefined) {
    if (ts.isBlock(node.body)) processContainer(node.body, scope, ctx)
    else processNode(node.body, scope, ctx)
  }
}

function processClassNode(node, parentScope, ctx) {
  const scope = getOrCreateNetworkScope(node, parentScope, ctx)
  if (node.name !== undefined) declareNetworkBinding(scope, node.name.text, BINDING_OTHER, ctx)
  if (node.heritageClauses !== undefined) {
    for (const clause of node.heritageClauses) {
      for (const type of clause.types) processNode(type.expression, scope, ctx)
    }
  }
  const previousDeferred = ctx.deferred
  const queue = []
  ctx.deferred = queue
  for (const member of node.members) {
    if (
      ts.isMethodDeclaration(member)
      || ts.isConstructorDeclaration(member)
      || ts.isGetAccessorDeclaration(member)
      || ts.isSetAccessorDeclaration(member)
    ) {
      processNode(member, scope, ctx)
    } else if (ts.isPropertyDeclaration(member)) {
      if (member.initializer !== undefined) processNode(member.initializer, scope, ctx)
    } else if (ts.isClassStaticBlockDeclaration(member)) {
      processNode(member.body, scope, ctx)
    }
  }
  for (let i = 0; i < queue.length; i += 1) {
    processDeferredNode(queue[i].node, queue[i].scope, ctx)
  }
  ctx.deferred = previousDeferred
}

function processVariableDeclaration(node, scope, ctx) {
  const initBits = node.initializer === undefined
    ? BINDING_OTHER
    : classifyNetworkExpression(node.initializer, scope)
  bindPatternWithBits(node.name, initBits, scope, ctx)
  if (node.initializer !== undefined) processNode(node.initializer, scope, ctx)
}

function assignTargetWithBits(target, sourceBits, scope, ctx) {
  const cur = unwrapParens(target)
  if (cur === undefined) return
  if (ts.isIdentifier(cur)) {
    assignNetworkBinding(scope, cur.text, sourceBits, ctx)
    return
  }
  if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    processNode(cur.right, scope, ctx)
    const initBits = classifyNetworkExpression(cur.right, scope)
    assignTargetWithBits(cur.left, sourceBits | initBits, scope, ctx)
    return
  }
  if (ts.isObjectLiteralExpression(cur)) {
    for (const prop of cur.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        const imported = getPropertyNameText(prop.name)
        let elemBits = (sourceBits & BINDING_OS) !== 0
          ? osModuleExportedBindingKind(imported)
          : BINDING_OTHER
        if (prop.objectAssignmentInitializer !== undefined) {
          processNode(prop.objectAssignmentInitializer, scope, ctx)
          elemBits |= classifyNetworkExpression(prop.objectAssignmentInitializer, scope)
        }
        assignNetworkBinding(scope, prop.name.text, elemBits, ctx)
      } else if (ts.isPropertyAssignment(prop)) {
        if (ts.isComputedPropertyName(prop.name)) processNode(prop.name.expression, scope, ctx)
        const imported = getPropertyNameText(prop.name)
        const propBits = (sourceBits & BINDING_OS) !== 0
          ? osModuleExportedBindingKind(imported)
          : BINDING_OTHER
        assignTargetWithBits(prop.initializer, propBits, scope, ctx)
      } else if (ts.isSpreadAssignment(prop)) {
        assignTargetWithBits(prop.expression, BINDING_OTHER, scope, ctx)
      }
    }
    return
  }
  if (ts.isArrayLiteralExpression(cur)) {
    for (const elem of cur.elements) {
      if (ts.isSpreadElement(elem)) {
        assignTargetWithBits(elem.expression, BINDING_OTHER, scope, ctx)
      } else if (!ts.isOmittedExpression(elem)) {
        assignTargetWithBits(elem, BINDING_OTHER, scope, ctx)
      }
    }
    return
  }
  processNode(cur, scope, ctx)
}

function processAssignmentExpression(node, scope, ctx) {
  processNode(node.right, scope, ctx)
  assignTargetWithBits(node.left, classifyNetworkExpression(node.right, scope), scope, ctx)
}

function reportNetworkInterfacesCall(node, scope, ctx) {
  if (ctx.collecting !== true) return
  const callee = unwrapParens(node.expression)
  let label = null
  if (callee !== undefined && ts.isIdentifier(callee)) {
    if ((lookupNetworkBinding(scope, callee.text) & BINDING_NETIF) !== 0) {
      label = callee.text === 'networkInterfaces' ? '直接调用' : `经别名 ${callee.text} 调用`
    }
  } else if (
    callee !== undefined
    && ((ts.isPropertyAccessExpression(callee)
      && callee.name.text === 'networkInterfaces'
      && isOsModuleExpression(callee.expression, scope))
      || (ts.isElementAccessExpression(callee)
        && callee.argumentExpression !== undefined
        && ts.isStringLiteral(callee.argumentExpression)
        && callee.argumentExpression.text === 'networkInterfaces'
        && isOsModuleExpression(callee.expression, scope)))
  ) {
    label = '直接调用'
  }
  if (label === null) return
  ctx.offenders.push(
    `${ctx.file}:${lineOf(ctx.sf, node)} ${label} networkInterfaces：Windows 上 os.networkInterfaces() 会瞬态抛出 ERR_SYSTEM_ERROR，`
    + `从定时器或回调逃逸会导致整个 DSH Host 进程退出。请改用 src/network-interfaces.ts 的 safeNetworkInterfaces() 统一收口。`,
  )
}

function isFunctionLikeNode(node) {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
}

function isClassLikeNode(node) {
  return ts.isClassDeclaration(node) || ts.isClassExpression(node)
}

function processDeferredNode(node, scope, ctx) {
  if (isFunctionLikeNode(node)) {
    processFunctionNode(node, scope, ctx)
  } else if (isClassLikeNode(node)) {
    processClassNode(node, scope, ctx)
  }
}

function processNode(node, scope, ctx) {
  if (node === undefined || node === null) return
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
    processContainer(node, scope, ctx)
    return
  }
  if (ts.isCaseClause(node)) {
    processNode(node.expression, scope, ctx)
    processContainer(node, scope, ctx)
    return
  }
  if (ts.isDefaultClause(node)) {
    processContainer(node, scope, ctx)
    return
  }
  if (isFunctionLikeNode(node) || isClassLikeNode(node)) {
    if (ctx.deferred === undefined || ctx.deferred === null) processDeferredNode(node, scope, ctx)
    else ctx.deferred.push({ node, scope })
    return
  }
  if (ts.isImportDeclaration(node) || ts.isImportEqualsDeclaration(node)) return
  if (ts.isVariableStatement(node)) {
    for (const decl of node.declarationList.declarations) processVariableDeclaration(decl, scope, ctx)
    return
  }
  if (ts.isVariableDeclarationList(node)) {
    for (const decl of node.declarations) processVariableDeclaration(decl, scope, ctx)
    return
  }
  if (ts.isVariableDeclaration(node)) {
    processVariableDeclaration(node, scope, ctx)
    return
  }
  if (ts.isBinaryExpression(node)) {
    if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      processAssignmentExpression(node, scope, ctx)
    } else {
      processNode(node.left, scope, ctx)
      processNode(node.right, scope, ctx)
    }
    return
  }
  if (ts.isCatchClause(node)) {
    const catchScope = getOrCreateNetworkScope(node, scope, ctx)
    if (node.variableDeclaration !== undefined) {
      bindPatternWithBits(node.variableDeclaration.name, BINDING_OTHER, catchScope, ctx)
    }
    processNode(node.block, catchScope, ctx)
    return
  }
  if (ts.isForStatement(node)) {
    const loopScope = getOrCreateNetworkScope(node, scope, ctx)
    if (node.initializer !== undefined) processNode(node.initializer, loopScope, ctx)
    if (node.condition !== undefined) processNode(node.condition, loopScope, ctx)
    if (node.incrementor !== undefined) processNode(node.incrementor, loopScope, ctx)
    processNode(node.statement, loopScope, ctx)
    return
  }
  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    const loopScope = getOrCreateNetworkScope(node, scope, ctx)
    processNode(node.expression, loopScope, ctx)
    if (node.initializer !== undefined) {
      if (ts.isVariableDeclarationList(node.initializer)) {
        processNode(node.initializer, loopScope, ctx)
      } else {
        assignTargetWithBits(node.initializer, BINDING_OTHER, loopScope, ctx)
      }
    }
    processNode(node.statement, loopScope, ctx)
    return
  }
  if (ts.isCallExpression(node)) reportNetworkInterfacesCall(node, scope, ctx)
  ts.forEachChild(node, (child) => processNode(child, scope, ctx))
}

function processContainer(container, parentScope, ctx) {
  const scope = getOrCreateNetworkScope(container, parentScope, ctx)
  if (ts.isSourceFile(container)) bindTopLevelOsImports(container, scope, ctx)
  for (const stmt of container.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) continue
    if (isFunctionLikeNode(stmt) && stmt.name !== undefined) {
      predeclareNetworkBinding(scope, stmt.name.text)
    } else if (isClassLikeNode(stmt) && stmt.name !== undefined) {
      predeclareNetworkBinding(scope, stmt.name.text)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const identifiers = []
        collectPatternIdentifiers(decl.name, identifiers)
        for (const identifier of identifiers) predeclareNetworkBinding(scope, identifier.text)
      }
    }
  }
  const previousDeferred = ctx.deferred
  const queue = []
  ctx.deferred = queue
  for (const stmt of container.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isImportEqualsDeclaration(stmt)) continue
    processNode(stmt, scope, ctx)
  }
  for (let i = 0; i < queue.length; i += 1) {
    processDeferredNode(queue[i].node, queue[i].scope, ctx)
  }
  ctx.deferred = previousDeferred
}

function scanBareNetworkInterfacesViolations(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (file === 'src/network-interfaces.ts') continue
    const sf = getCachedSourceFile(file, text)
    const rootScope = createNetworkScope(null)
    const ctx = {
      offenders,
      file,
      sf,
      scopes: new WeakMap(),
      deferred: [],
      collecting: false,
      changed: false,
    }
    ctx.scopes.set(sf, rootScope)
    do {
      ctx.changed = false
      ctx.deferred = []
      processNode(sf, rootScope, ctx)
    } while (ctx.changed)
    ctx.collecting = true
    ctx.changed = false
    ctx.deferred = []
    processNode(sf, rootScope, ctx)
  }
  return offenders
}

test('⑳ network interface enumeration goes through safeNetworkInterfaces (no bare os.networkInterfaces across src, gateway-server/src, bin, and root entry scripts)', () => {
  const pastMistakes = [
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import { networkInterfaces } from 'node:os'\nexport function read() { return networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import { networkInterfaces as ni } from 'os'\nexport function read() { return ni() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nexport function read() { return os.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import * as os from 'node:os'\nexport function read() { return os.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nconst { networkInterfaces: ni } = os\nexport function read() { return ni() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'os'\nconst readNet = os.networkInterfaces\nexport function read() { return readNet() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "const os = require('node:os')\nexport function read() { return os.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "const { networkInterfaces: ni } = require('os')\nexport function read() { return ni() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "const readNet = require('node:os').networkInterfaces\nexport function read() { return readNet() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "const readNet = require('os')['networkInterfaces']\nexport function read() { return readNet() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export function read() { return require('os').networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "const os = require('os')\nconst { networkInterfaces: ni } = os\nexport function read() { return ni() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os = require('node:os')\nexport function read() { return os.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import { default as sys } from 'node:os'\nexport function read() { return sys.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export async function read() { const sys = await import('node:os'); return sys.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export async function read() { const { networkInterfaces: ni } = await import('os'); return ni() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export async function read() { return (await import('os')).networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'os'\nlet read\nread = os.networkInterfaces\nexport function readIt() { return read() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet sys\nsys = os\nexport function read() { return sys.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export async function read() { const { default: sys } = await import('node:os'); return sys.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export function read() { return import('node:os').then((os) => os.networkInterfaces()) }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export function read() { return import('node:os').then(({ networkInterfaces: ni }) => ni()) }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet read: (() => object) | undefined\n;({ networkInterfaces: read } = os)\nexport function readIt() { return read?.() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet read: () => object = () => ({})\n;({ networkInterfaces: read } = os)\nexport function readIt() { return read() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export async function read() { let sys: typeof import('node:os'); ({ default: sys } = await import('node:os')); return sys.networkInterfaces() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nexport const readIt = () => read()\nconst { networkInterfaces: read } = os\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nexport const readIt = () => read()\nlet read: () => object = () => ({})\n;({ networkInterfaces: read } = os)\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "export const readIt = async () => {\n  const { default: sys } = await import('node:os')\n  return sys.networkInterfaces()\n}\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet read: () => object = os.networkInterfaces\nexport function reset() { read = () => ({}) }\nexport function readIt() { return read() }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet read: () => object = () => ({})\nexport function readIt() { return read() }\nexport function init() { read = os.networkInterfaces }\n",
    },
  ]
  const detected = scanBareNetworkInterfacesViolations(pastMistakes)
  assert.equal(
    detected.length,
    pastMistakes.length,
    `expected scanner to catch every direct and alias networkInterfaces form, got: ${JSON.stringify(detected)}`,
  )
  for (const message of detected) {
    assert.ok(message.includes(EXAMPLE_NETWORK_FILE), 'networkInterfaces error must name the file: ' + message)
    assert.ok(message.includes('ERR_SYSTEM_ERROR'), 'networkInterfaces error must name ERR_SYSTEM_ERROR: ' + message)
    assert.ok(message.includes('src/network-interfaces.ts'), 'networkInterfaces error must point at src/network-interfaces.ts: ' + message)
    assert.ok(message.includes('safeNetworkInterfaces'), 'networkInterfaces error must name safeNetworkInterfaces: ' + message)
  }
  assert.ok(
    detected.some((message) => message.includes('经别名 ni 调用')),
    'alias error must name the alias: ' + JSON.stringify(detected),
  )
  assert.ok(
    detected.some((message) => message.includes('经别名 read 调用')),
    'destructuring alias error must name the alias: ' + JSON.stringify(detected),
  )
  assert.ok(
    detected.some((message) => message.includes(`${EXAMPLE_NETWORK_FILE}:2 `) && message.includes('经别名 read 调用')),
    'delayed closure alias error must report line 2: ' + JSON.stringify(detected),
  )
  assert.ok(
    detected.some((message) => message.includes(`${EXAMPLE_NETWORK_FILE}:3 `) && message.includes('经别名 read 调用')),
    'order-independent alias error must report line 3: ' + JSON.stringify(detected),
  )
  const coexistOffenders = scanBareNetworkInterfacesViolations([
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import { networkInterfaces } from 'node:os'\nexport function shadowed(networkInterfaces: () => object) { return networkInterfaces() }\nexport function real() { return networkInterfaces() }\n",
    },
  ])
  assert.equal(
    coexistOffenders.length,
    1,
    `same-file shadowed and real calls must report only the real call, got: ${JSON.stringify(coexistOffenders)}`,
  )
  assert.ok(
    coexistOffenders[0].includes(`${EXAMPLE_NETWORK_FILE}:3 `) && coexistOffenders[0].includes('直接调用'),
    'coexisting fixture must report the real call on line 3: ' + coexistOffenders[0],
  )
  const delayedShadowOffenders = scanBareNetworkInterfacesViolations([
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nexport function local() {\n  const run = () => os.networkInterfaces()\n  const os = { networkInterfaces: () => ({}) }\n  return run()\n}\nexport function real() { return os.networkInterfaces() }\n",
    },
  ])
  assert.equal(
    delayedShadowOffenders.length,
    1,
    `delayed closure local shadow must report only the real call, got: ${JSON.stringify(delayedShadowOffenders)}`,
  )
  assert.ok(
    delayedShadowOffenders[0].includes(`${EXAMPLE_NETWORK_FILE}:7 `) && delayedShadowOffenders[0].includes('直接调用'),
    'delayed closure fixture must report line 7 only: ' + delayedShadowOffenders[0],
  )
  const paramDefaultOffenders = scanBareNetworkInterfacesViolations([
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nexport function local(os: { networkInterfaces(): object }) { return os.networkInterfaces() }\nexport function real({ nets = os.networkInterfaces() }: { nets?: object } = {}) { return nets }\n",
    },
  ])
  assert.equal(
    paramDefaultOffenders.length,
    1,
    `parameter destructuring default must report only real, got: ${JSON.stringify(paramDefaultOffenders)}`,
  )
  assert.ok(
    paramDefaultOffenders[0].includes(`${EXAMPLE_NETWORK_FILE}:3 `) && paramDefaultOffenders[0].includes('直接调用'),
    'parameter destructuring default fixture must report line 3 only: ' + paramDefaultOffenders[0],
  )
  const localDefaultOffenders = scanBareNetworkInterfacesViolations([
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import { networkInterfaces } from 'node:os'\nexport function real(opts: { nets?: object }) {\n  const { nets = networkInterfaces() } = opts\n  return nets\n}\n",
    },
  ])
  assert.equal(localDefaultOffenders.length, 1, `local destructuring default must report one call, got: ${JSON.stringify(localDefaultOffenders)}`)
  assert.ok(
    localDefaultOffenders[0].includes(`${EXAMPLE_NETWORK_FILE}:3 `) && localDefaultOffenders[0].includes('直接调用'),
    'local destructuring default fixture must report line 3: ' + localDefaultOffenders[0],
  )
  const sourceBitOffenders = scanBareNetworkInterfacesViolations([
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet source: typeof os | typeof os.networkInterfaces\nexport function useModule() { source = os }\nexport function init() { source = os.networkInterfaces }\nexport function read() { return typeof source === 'function' ? source() : {} }\n",
    },
    {
      file: EXAMPLE_NETWORK_FILE,
      text: "import os from 'node:os'\nlet source: typeof os | typeof os.networkInterfaces\nexport function init() { source = os.networkInterfaces }\nexport function useModule() { source = os }\nexport function read() { return typeof source === 'function' ? source() : {} }\n",
    },
  ])
  assert.equal(
    sourceBitOffenders.length,
    2,
    `both os and networkInterfaces bindings must be retained in either order, got: ${JSON.stringify(sourceBitOffenders)}`,
  )
  for (const message of sourceBitOffenders) {
    assert.ok(
      message.includes(`${EXAMPLE_NETWORK_FILE}:5 `) && message.includes('经别名 source 调用'),
      'combined os/networkInterfaces binding must report line 5: ' + message,
    )
  }
  const reverseAliasChain = [
    "import os from 'node:os'",
    ...Array.from({ length: 12 }, (_, index) => `let r${index}: () => object`),
    'export function read() { return r0() }',
    ...Array.from({ length: 11 }, (_, index) => `export function assign${index}() { r${index} = r${index + 1} }`),
    'export function assign11() { r11 = os.networkInterfaces }',
  ].join('\n') + '\n'
  const reverseChainOffenders = scanBareNetworkInterfacesViolations([
    { file: EXAMPLE_NETWORK_FILE, text: reverseAliasChain },
  ])
  assert.equal(
    reverseChainOffenders.length,
    1,
    `12-layer reverse alias chain must converge and report once, got: ${JSON.stringify(reverseChainOffenders)}`,
  )
  assert.ok(
    reverseChainOffenders[0].includes(`${EXAMPLE_NETWORK_FILE}:14 `) && reverseChainOffenders[0].includes('经别名 r0 调用'),
    '12-layer reverse alias chain must report read() on line 14: ' + reverseChainOffenders[0],
  )
  const destructuringAliasCases = [
    {
      text: "import os from 'node:os'\nexport function read({ get = os.networkInterfaces }: { get?: () => object } = {}) { return get() }\n",
      line: 2,
      alias: 'get',
    },
    {
      text: "import os from 'node:os'\nexport function read(opts: { get?: () => object }) {\n  const { get = os.networkInterfaces } = opts\n  return get()\n}\n",
      line: 4,
      alias: 'get',
    },
    {
      text: "import os from 'node:os'\nexport function read(get: () => object = os.networkInterfaces) { return get() }\n",
      line: 2,
      alias: 'get',
    },
    {
      text: "import os from 'node:os'\nexport function read({ networkInterfaces: get } = os) { return get() }\n",
      line: 2,
      alias: 'get',
    },
    {
      text: "import os from 'node:os'\nexport function read(opts: { get?: () => object }) {\n  let get: () => object = () => ({})\n  ;({ get = os.networkInterfaces } = opts)\n  return get()\n}\n",
      line: 5,
      alias: 'get',
    },
    {
      text: "import os from 'node:os'\nexport function read(opts: { get?: () => object }) {\n  let alias: () => object = () => ({})\n  ;({ get: alias = os.networkInterfaces } = opts)\n  return alias()\n}\n",
      line: 5,
      alias: 'alias',
    },
  ]
  for (const item of destructuringAliasCases) {
    const hits = scanBareNetworkInterfacesViolations([{ file: EXAMPLE_NETWORK_FILE, text: item.text }])
    assert.equal(
      hits.length,
      1,
      `destructuring default alias must report one call, got: ${JSON.stringify(hits)} for ${JSON.stringify(item.text)}`,
    )
    assert.ok(
      hits[0].includes(`${EXAMPLE_NETWORK_FILE}:${item.line} `)
        && hits[0].includes(`经别名 ${item.alias} 调用`),
      `destructuring default alias must report line ${item.line} via ${item.alias}: ${hits[0]}`,
    )
  }
  const nestedAssignmentCases = [
    {
      text: "import os from 'node:os'\nexport function read(opts: { net: { get?: () => object } }) {\n  let get: () => object = () => ({})\n  ;({ net: { get = os.networkInterfaces } } = opts)\n  return get()\n}\n",
      line: 5,
      label: '经别名 get 调用',
    },
    {
      text: "import os from 'node:os'\nexport function read(opts: { net: { sys?: typeof os } }) {\n  let sys = {} as unknown as typeof os\n  ;({ net: { sys = os } } = opts)\n  return sys.networkInterfaces()\n}\n",
      line: 5,
      label: '直接调用',
    },
    {
      text: "import os from 'node:os'\nexport function read(items: Array<{ get?: () => object }>) {\n  let get: () => object = () => ({})\n  ;([{ get = os.networkInterfaces }] = items)\n  return get()\n}\n",
      line: 5,
      label: '经别名 get 调用',
    },
    {
      text: "import os from 'node:os'\nexport function read(items: Array<{ get?: () => object }>) {\n  let get: () => object = () => ({})\n  for ({ get = os.networkInterfaces } of items) {\n    get()\n  }\n}\n",
      line: 5,
      label: '经别名 get 调用',
    },
    {
      text: "import os from 'node:os'\nexport function read(opts: { net: { nets?: object } }) {\n  let nets: object = {}\n  ;({ net: { nets = os.networkInterfaces() } } = opts)\n  return nets\n}\n",
      line: 4,
      label: '直接调用',
    },
  ]
  for (const item of nestedAssignmentCases) {
    const hits = scanBareNetworkInterfacesViolations([{ file: EXAMPLE_NETWORK_FILE, text: item.text }])
    assert.equal(
      hits.length,
      1,
      `nested assignment target fixture must report exactly one call, got: ${JSON.stringify(hits)} for ${JSON.stringify(item.text)}`,
    )
    assert.ok(
      hits[0].includes(`${EXAMPLE_NETWORK_FILE}:${item.line} `) && hits[0].includes(item.label),
      `nested assignment target fixture must report line ${item.line} with ${item.label}: ${hits[0]}`,
    )
  }

  assert.deepEqual(
    scanBareNetworkInterfacesViolations([
      {
        file: 'src/network-interfaces.ts',
        text: "import { networkInterfaces } from 'node:os'\nexport function read() { return networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import { safeNetworkInterfaces } from './network-interfaces.js'\nexport function read() { return safeNetworkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import { hostname as osHostname } from 'node:os'\nexport function read() { return osHostname() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import type { NetworkInterfaceInfo } from 'node:os'\nexport type Info = NetworkInterfaceInfo\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import { networkInterfaces as readCustom } from './custom-os.js'\nexport function read() { return readCustom() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "const custom = require('./custom-os')\nconst read = custom.networkInterfaces\nexport function readIt() { return read() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "const local = { networkInterfaces() { return {} } }\nexport function read() { return local.networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "// os.networkInterfaces() mentioned only in a comment\nconst sample = 'os.networkInterfaces()'\nexport { sample }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function read() { return os.hostname() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "function read(networkInterfaces: () => object) { return networkInterfaces() }\nexport { read }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "function networkInterfaces() { return {} }\nexport function read() { return networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import { networkInterfaces } from 'node:os'\nexport function read(networkInterfaces: () => object) { return networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import { networkInterfaces } from 'node:os'\nexport function read() { function networkInterfaces() { return {} } return networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function read(os: { networkInterfaces(): object }) { return os.networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function read() { const os = { networkInterfaces: () => ({}) }; return os.networkInterfaces() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function local() { const run = () => os.networkInterfaces(); const os = { networkInterfaces: () => ({}) }; return run() }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function local(os: { networkInterfaces(): object }, { nets = os.networkInterfaces() }: { nets?: object } = {}) { return nets }\n",
      },
      {
        file: EXAMPLE_NETWORK_FILE,
        text: "import os from 'node:os'\nexport function local(os: { networkInterfaces: () => object }, { get = os.networkInterfaces }: { get?: () => object } = {}) { return get() }\n",
      },
    ]),
    [],
    'network-interfaces implementation/callers, non-os modules, local helpers, and string/comment mentions must pass',
  )

  const expandedNetworkMistakes = [
    {
      file: ['gateway-server', 'src', 'example.ts'].join('/'),
      text: "import os from 'node:os'\nexport function read() { return os.networkInterfaces() }\n",
    },
    {
      file: 'lan-gate-server.cjs',
      text: "const os = require('node:os')\nfunction read() { return os.networkInterfaces() }\n",
    },
    {
      file: 'bin/zen-remote.mjs',
      text: "import { networkInterfaces } from 'node:os'\nnetworkInterfaces()\n",
    },
  ]
  const expandedNetworkDetected = scanBareNetworkInterfacesViolations(expandedNetworkMistakes)
  assert.equal(
    expandedNetworkDetected.length,
    expandedNetworkMistakes.length,
    `expected scanner to catch bare networkInterfaces in gateway-server/src, lan-gate-server.cjs, and bin: ${JSON.stringify(expandedNetworkDetected)}`,
  )

  const inputs = crossPlatformGuardFiles.map((file) => ({ file, text: read(file) }))
  const offenders = scanBareNetworkInterfacesViolations(inputs)
  assert.deepEqual(
    offenders,
    [],
    '发现绕过 src/network-interfaces.ts 的裸 networkInterfaces 调用：\n  ' + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ㉑ PWA 192px 图标与快捷方式护栏：manifest 拆分 192px any/maskable 图标、
//    快捷方式使用 PNG 图标、icon-maskable-192.png 为无透明像素的 #3D5CFF 实底 PNG、
//    且 lan-gate-server.cjs 的 APPLE_TOUCH 指向 icon-maskable-192.png。
// ---------------------------------------------------------------------------
function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function inspectPngOpacity(buf) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(sig)) {
    return { error: 'invalid PNG signature' }
  }
  let offset = 8
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = -1
  let interlace = 0
  let hasTrns = false
  const idatChunks = []
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii')
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > buf.length) return { error: `truncated PNG chunk ${type}` }
    const data = buf.subarray(dataStart, dataEnd)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
      interlace = data[12]
    } else if (type === 'tRNS') {
      hasTrns = true
    } else if (type === 'IDAT') {
      idatChunks.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }
  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) {
    return { error: `unsupported PNG format (${width}x${height} depth=${bitDepth} colorType=${colorType} interlace=${interlace})` }
  }
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const raw = zlib.inflateSync(Buffer.concat(idatChunks))
  if (raw.length < height * (stride + 1)) {
    return { error: 'truncated PNG image data' }
  }
  const pixels = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]
    const dstStart = y * stride
    for (let x = 0; x < stride; x++) {
      const filt = raw[rowStart + 1 + x]
      const a = x >= bpp ? pixels[dstStart + x - bpp] : 0
      const b = y > 0 ? pixels[dstStart - stride + x] : 0
      const c = x >= bpp && y > 0 ? pixels[dstStart - stride + x - bpp] : 0
      let val = filt
      if (filter === 1) val = (filt + a) & 0xff
      else if (filter === 2) val = (filt + b) & 0xff
      else if (filter === 3) val = (filt + ((a + b) >> 1)) & 0xff
      else if (filter === 4) val = (filt + paethPredictor(a, b, c)) & 0xff
      else if (filter !== 0) return { error: `unknown PNG filter ${filter}` }
      pixels[dstStart + x] = val
    }
  }
  let transparentPixels = hasTrns ? width * height : 0
  if (colorType === 6) {
    transparentPixels = 0
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] < 255) transparentPixels++
    }
  }
  const pixelAt = (px, py) => {
    const i = (py * width + px) * bpp
    return [pixels[i], pixels[i + 1], pixels[i + 2], bpp === 4 ? pixels[i + 3] : 255]
  }
  return {
    width,
    height,
    transparentPixels,
    corners: [
      pixelAt(0, 0),
      pixelAt(width - 1, 0),
      pixelAt(0, height - 1),
      pixelAt(width - 1, height - 1),
    ],
  }
}

function scanPwaIconManifestInvariants({ manifest, lanGateText, maskable192Png }) {
  const offenders = []
  const icons = Array.isArray(manifest?.icons) ? manifest.icons : []
  const any192 = icons.find((i) => i.src === '/pwa/icons/icon-192.png' && i.sizes === '192x192')
  if (!any192 || any192.purpose !== 'any') {
    offenders.push(`pwa/manifest.json icon-192.png 必须声明 purpose="any"（当前：${JSON.stringify(any192?.purpose ?? null)}）`)
  }
  const maskable192 = icons.find((i) => i.src === '/pwa/icons/icon-maskable-192.png' && i.sizes === '192x192')
  if (!maskable192 || maskable192.purpose !== 'maskable' || maskable192.type !== 'image/png') {
    offenders.push('pwa/manifest.json 缺少独立的 192x192 maskable PNG 图标 (/pwa/icons/icon-maskable-192.png)')
  }
  const combined192 = icons.find((i) => i.sizes === '192x192' && typeof i.purpose === 'string' && /\bany\b/.test(i.purpose) && /\bmaskable\b/.test(i.purpose))
  if (combined192) {
    offenders.push(`pwa/manifest.json 禁止将 192x192 图标合并声明为 "${combined192.purpose}"`)
  }

  const shortcuts = Array.isArray(manifest?.shortcuts) ? manifest.shortcuts : []
  if (shortcuts.length === 0) {
    offenders.push('pwa/manifest.json 缺少 shortcuts 定义')
  }
  for (const sc of shortcuts) {
    const scIcons = Array.isArray(sc?.icons) ? sc.icons : []
    const hasPng192 = scIcons.some((i) => i.src === '/pwa/icons/icon-192.png' && i.sizes === '192x192' && i.type === 'image/png')
    const hasSvg = scIcons.some((i) => i.type === 'image/svg+xml' || String(i.src || '').endsWith('.svg'))
    if (!hasPng192 || hasSvg) {
      offenders.push(`pwa/manifest.json shortcut "${sc?.name ?? ''}" 必须使用 192x192 PNG 图标而非 SVG`)
    }
  }

  const appleTouchMatch = /const APPLE_TOUCH\s*=\s*'([^']+)'/.exec(lanGateText)
  if (!appleTouchMatch || !appleTouchMatch[1].includes('href="/pwa/icons/icon-maskable-192.png"')) {
    offenders.push('lan-gate-server.cjs APPLE_TOUCH 必须指向 /pwa/icons/icon-maskable-192.png')
  }

  const pngInfo = inspectPngOpacity(maskable192Png)
  if (pngInfo.error) {
    offenders.push(`pwa/icons/icon-maskable-192.png 解析失败：${pngInfo.error}`)
  } else {
    if (pngInfo.width !== 192 || pngInfo.height !== 192) {
      offenders.push(`pwa/icons/icon-maskable-192.png 尺寸必须为 192x192（实际：${pngInfo.width}x${pngInfo.height}）`)
    }
    if (pngInfo.transparentPixels !== 0) {
      offenders.push(`pwa/icons/icon-maskable-192.png 不得包含透明像素（实际：${pngInfo.transparentPixels}）`)
    }
    const allBrandBlue = pngInfo.corners.every(([r, g, b, a]) => r === 61 && g === 92 && b === 255 && a === 255)
    if (!allBrandBlue) {
      offenders.push(`pwa/icons/icon-maskable-192.png 四角必须为不透明 #3D5CFF（实际：${JSON.stringify(pngInfo.corners)}）`)
    }
  }

  return offenders
}

test('㉑ PWA 192px any/maskable icons, PNG shortcut icon, opaque maskable asset, and APPLE_TOUCH invariants', () => {
  const realManifest = JSON.parse(read('pwa/manifest.json'))
  const realLanGate = read('lan-gate-server.cjs')
  const realMaskable192 = fs.readFileSync(path.join(root, 'pwa', 'icons', 'icon-maskable-192.png'))
  const realAny192 = fs.readFileSync(path.join(root, 'pwa', 'icons', 'icon-192.png'))

  // Negative proofs: combined "any maskable", SVG shortcut, old APPLE_TOUCH, and transparent icon-192.png
  const badManifest = structuredClone(realManifest)
  badManifest.shortcuts[0].icons = [{ src: '/pwa/icons/icon.svg', sizes: 'any', type: 'image/svg+xml' }]
  badManifest.icons = badManifest.icons
    .filter((i) => i.src !== '/pwa/icons/icon-maskable-192.png')
    .map((i) => (i.src === '/pwa/icons/icon-192.png' ? { ...i, purpose: 'any maskable' } : i))
  const badLanGate = realLanGate.replace(
    "const APPLE_TOUCH = '<link rel=\"apple-touch-icon\" href=\"/pwa/icons/icon-maskable-192.png\">'",
    "const APPLE_TOUCH = '<link rel=\"apple-touch-icon\" href=\"/pwa/icons/icon-192.png\">'",
  )
  const negOffenders = scanPwaIconManifestInvariants({
    manifest: badManifest,
    lanGateText: badLanGate,
    maskable192Png: realAny192,
  })
  assert.ok(negOffenders.some((m) => m.includes('purpose="any"')), `missed any purpose regression: ${JSON.stringify(negOffenders)}`)
  assert.ok(negOffenders.some((m) => m.includes('icon-maskable-192.png') && m.includes('manifest.json')), `missed missing maskable 192: ${JSON.stringify(negOffenders)}`)
  assert.ok(negOffenders.some((m) => m.includes('shortcut')), `missed SVG shortcut regression: ${JSON.stringify(negOffenders)}`)
  assert.ok(negOffenders.some((m) => m.includes('APPLE_TOUCH')), `missed APPLE_TOUCH regression: ${JSON.stringify(negOffenders)}`)
  assert.ok(negOffenders.some((m) => m.includes('透明像素')), `missed transparent pixel regression: ${JSON.stringify(negOffenders)}`)

  const offenders = scanPwaIconManifestInvariants({
    manifest: realManifest,
    lanGateText: realLanGate,
    maskable192Png: realMaskable192,
  })
  assert.deepEqual(
    offenders,
    [],
    `PWA 图标与 manifest 护栏失败（命中：${offenders[0] ?? ''}）。`,
  )
})

// ---------------------------------------------------------------------------
// MF-123-1: the text checks ahead of each AST scan are a parse-cost skip, never
// a verdict. Escaped spellings, comments between the tokens of `Date.now`, and
// optional chaining all reach the same AST matcher as the plain form.
// ---------------------------------------------------------------------------
test('MF-123-1 adversarial spellings cannot skip the AST guardrail scans', () => {
  const escapedGatewayImport = scanLanGateServerReferences([
    { file: EXAMPLE_STORE_FILE, text: "import './lan-gate-\\u0073erver.cjs'\n" },
  ])
  assert.equal(escapedGatewayImport.length, 1, `漏检转义导入：${JSON.stringify(escapedGatewayImport)}`)

  const splitDateCalls = scanShortRealDeadlines([
    { file: 'test/oauth-renewal.test.cjs', text: "test('comment split', () => {\n  write({ expiresAt: Date /* UTC */ .now() + 30 })\n})\n" },
    { file: 'test/oauth-renewal.test.cjs', text: "test('optional chain', () => {\n  write({ expiresAt: Date?.now() + 50 })\n})\n" },
  ])
  assert.equal(splitDateCalls.length, 2, `漏检 Date.now 变体：${JSON.stringify(splitDateCalls)}`)

  const escapedHelper = scanSharedHelperDefinitions([
    { file: 'src/relay-filter.ts', text: 'function isRec\\u006frd(value) { return value !== null }\n' },
  ])
  assert.equal(escapedHelper.length, 1, `漏检转义函数名：${JSON.stringify(escapedHelper)}`)

  const escapedBudget = scanNarrowCloseBudgets([
    { file: 'gateway-server/test/full-server.test.mjs', text: "test('close', async () => {\n  await startGateway(makeConfig(), { \"closeBudgetM\\u0073\": 100 })\n})\n" },
  ])
  assert.equal(escapedBudget.length, 1, `漏检转义属性名：${JSON.stringify(escapedBudget)}`)

  const escapedRename = scanBareRenameSyncViolations([
    { file: EXAMPLE_STORE_FILE, text: "import fs from 'node:fs'\nexport function save(src, dst) { fs.renameS\\u0079nc(src, dst) }\n" },
  ])
  assert.equal(escapedRename.length, 1, `漏检转义方法名：${JSON.stringify(escapedRename)}`)

  const escapedNetwork = scanBareNetworkInterfacesViolations([
    { file: EXAMPLE_NETWORK_FILE, text: "import os from 'os'\nexport function read() { return os.networkInterf\\u0061ces() }\n" },
  ])
  assert.equal(escapedNetwork.length, 1, `漏检转义网卡调用：${JSON.stringify(escapedNetwork)}`)
})

// ---------------------------------------------------------------------------
// ㉒ DSH / adapter compatibility policy & shim-sunset guardrail:
//    pins compat-window.json <-> DEFAULT_COMPAT_POLICY and package.json#files,
//    pins package.json#engines.dsh lower bound to DSH_COMPAT_POLICY.minSupported,
//    blocks peerDependencies clauses below minSupported (Era A regressions),
//    and enforces test/compat-sunset-registry.cjs removal deadlines + marker freshness.
// ---------------------------------------------------------------------------
function extractEnginesDshLowerBound(rawRange) {
  if (typeof rawRange !== 'string') return null
  const match = /^>=\s*([^\s]+)/u.exec(rawRange.trim())
  return match ? match[1] : null
}

function scanCompatSunsetGuardrail({
  pkg,
  compatWindow,
  defaultPolicy,
  minSupported,
  registry,
  compareSemver,
  parseSemver,
  readFile = (rel) => read(rel),
  fileExists = (rel) => fs.existsSync(path.join(root, rel)),
  currentMinDshOverride,
}) {
  const offenders = []
  if (compatWindow !== undefined && defaultPolicy !== undefined) {
    if (!Array.isArray(pkg?.files) || !pkg.files.includes('compat-window.json')) {
      offenders.push('package.json#files must include "compat-window.json"')
    }
    const manifestDsh = compatWindow?.dsh
    const manifestAdapters = compatWindow?.adapters && typeof compatWindow.adapters === 'object' && !Array.isArray(compatWindow.adapters)
      ? compatWindow.adapters
      : {}
    const defaultAdapters = defaultPolicy.adapters && typeof defaultPolicy.adapters === 'object'
      ? defaultPolicy.adapters
      : {}
    const fields = ['minSupported', 'sunsetBefore', 'nextMinSupported', 'nextMinTrigger']
    for (const field of fields) {
      if (manifestDsh?.[field] !== defaultPolicy.dsh?.[field]) {
        offenders.push(
          `compat-window.json#dsh.${field} (${JSON.stringify(manifestDsh?.[field])}) diverges from DEFAULT_COMPAT_POLICY.dsh.${field} (${JSON.stringify(defaultPolicy.dsh?.[field])}); run node scripts/sync-doc-version.mjs`,
        )
      }
    }
    const allAdapterPlugins = new Set([...Object.keys(manifestAdapters), ...Object.keys(defaultAdapters)])
    for (const plugin of allAdapterPlugins) {
      const manifestAdapter = manifestAdapters[plugin]
      const defaultAdapter = defaultAdapters[plugin]
      if (!manifestAdapter || !defaultAdapter) {
        offenders.push(
          `compat-window.json#adapters[${JSON.stringify(plugin)}] diverges from DEFAULT_COMPAT_POLICY.adapters; run node scripts/sync-doc-version.mjs`,
        )
        continue
      }
      if (defaultAdapter.plugin !== plugin) {
        offenders.push(`DEFAULT_COMPAT_POLICY.adapters[${JSON.stringify(plugin)}].plugin must be ${JSON.stringify(plugin)}`)
      }
      for (const field of fields) {
        if (manifestAdapter[field] !== defaultAdapter[field]) {
          offenders.push(
            `compat-window.json#adapters[${JSON.stringify(plugin)}].${field} (${JSON.stringify(manifestAdapter[field])}) diverges from DEFAULT_COMPAT_POLICY.adapters[${JSON.stringify(plugin)}].${field} (${JSON.stringify(defaultAdapter[field])}); run node scripts/sync-doc-version.mjs`,
          )
        }
      }
    }
  }

  const enginesMin = currentMinDshOverride ?? extractEnginesDshLowerBound(pkg?.engines?.dsh)
  if (enginesMin === null || parseSemver(enginesMin) === null) {
    offenders.push(`package.json#engines.dsh must declare a parseable ">=<semver>" lower bound (got ${JSON.stringify(pkg?.engines?.dsh)})`)
    return offenders
  }
  if (currentMinDshOverride === undefined && enginesMin !== minSupported) {
    offenders.push(
      `package.json#engines.dsh lower bound (${enginesMin}) diverges from DSH_COMPAT_POLICY.minSupported (${minSupported})`,
    )
  }

  const peerDeps = pkg?.peerDependencies && typeof pkg.peerDependencies === 'object' ? pkg.peerDependencies : {}
  for (const [dep, range] of Object.entries(peerDeps)) {
    if (!dep.startsWith('@deepseek-ai/dsh-')) continue
    if (typeof range !== 'string' || range.trim() === '') {
      offenders.push(`package.json#peerDependencies[${dep}] must be a non-empty range string`)
      continue
    }
    for (const rawClause of range.split('||')) {
      const cleaned = rawClause.trim().replace(/^(?:\^|~|>=|<=|=)\s*/u, '')
      const cmp = compareSemver(cleaned, minSupported)
      if (cmp === null) {
        offenders.push(`package.json#peerDependencies[${dep}] clause "${rawClause.trim()}" is not parseable semver`)
      } else if (cmp < 0) {
        offenders.push(
          `package.json#peerDependencies[${dep}] clause "${rawClause.trim()}" is below DSH_COMPAT_POLICY.minSupported (${minSupported}); remove dead Era A peer ranges`,
        )
      }
    }
  }

  for (const entry of registry) {
    const cmp = compareSemver(enginesMin, entry.removeAtDsh)
    if (cmp === null) {
      offenders.push(`compat-sunset-registry entry "${entry.id}" has unparseable removeAtDsh (${JSON.stringify(entry.removeAtDsh)})`)
      continue
    }
    if (cmp >= 0) {
      offenders.push(
        `compat shim "${entry.id}" in ${entry.file} expired at DSH ${entry.removeAtDsh} (current min ${enginesMin}); remove the shim matching ${JSON.stringify(entry.marker)} and delete its registry entry`,
      )
      continue
    }
    if (!fileExists(entry.file)) {
      offenders.push(`compat-sunset-registry entry "${entry.id}" points to missing file ${entry.file}; update or remove the registry entry`)
      continue
    }
    const content = readFile(entry.file)
    if (!content.includes(entry.marker)) {
      offenders.push(`compat-sunset-registry entry "${entry.id}" marker ${JSON.stringify(entry.marker)} was not found in ${entry.file}; keep registry anchors in sync`)
    }
  }
  return offenders
}

test('㉒ compat-window.json, DEFAULT_COMPAT_POLICY, engines/peerDependencies floor, and shim sunset registry stay synced', async () => {
  const {
    DEFAULT_COMPAT_POLICY,
    DSH_COMPAT_POLICY,
    compareSemver,
    parseSemver,
  } = await import(pathToFileURL(path.join(root, 'lib', 'compat-policy.js')).href)
  const compatRegistry = require('./compat-sunset-registry.cjs')
  const pkg = JSON.parse(read('package.json'))
  const compatWindow = JSON.parse(read('compat-window.json'))
  assert.ok(Array.isArray(compatRegistry) && compatRegistry.length > 0, 'compat-sunset-registry.cjs must list active sunset shims')
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('compat-window.json'), 'package.json#files must publish compat-window.json')
  assert.deepEqual(compatWindow.dsh, DEFAULT_COMPAT_POLICY.dsh)
  assert.deepEqual(compatWindow.dsh, DSH_COMPAT_POLICY)
  const expectedAdapters = Object.fromEntries(
    Object.entries(compatWindow.adapters).map(([plugin, entry]) => [plugin, { plugin, ...entry }]),
  )
  assert.deepEqual(expectedAdapters, DEFAULT_COMPAT_POLICY.adapters)

  const expiredOffenders = scanCompatSunsetGuardrail({
    pkg,
    compatWindow,
    defaultPolicy: DEFAULT_COMPAT_POLICY,
    minSupported: DSH_COMPAT_POLICY.minSupported,
    registry: compatRegistry,
    compareSemver,
    parseSemver,
    currentMinDshOverride: '0.3.0',
  })
  assert.equal(
    expiredOffenders.length,
    compatRegistry.filter((e) => compareSemver('0.3.0', e.removeAtDsh) >= 0).length,
    `advancing min DSH to 0.3.0 must flag every scheduled shim: ${JSON.stringify(expiredOffenders)}`,
  )
  assert.ok(
    expiredOffenders.some((m) => m.includes('dsh-022-upstream-token') && m.includes('expired at DSH 0.3.0')),
    `must flag Era B shim: ${JSON.stringify(expiredOffenders)}`,
  )
  assert.ok(
    expiredOffenders.some((m) => m.includes('bs-pre034-surface-digests') && m.includes('expired at DSH 0.3.0')),
    `must flag pre-0.34.0 better-sidebar shim: ${JSON.stringify(expiredOffenders)}`,
  )

  const badPkg = structuredClone(pkg)
  badPkg.files = badPkg.files.filter((entry) => entry !== 'compat-window.json')
  badPkg.engines.dsh = '>=0.2.0 <0.5.0-0'
  badPkg.peerDependencies['@deepseek-ai/dsh-session'] = '^0.2.0-rc.1 || ^0.3.0-alpha.1'
  const badWindow = structuredClone(compatWindow)
  badWindow.dsh.nextMinTrigger = '0.9.0-rc'
  const policyOffenders = scanCompatSunsetGuardrail({
    pkg: badPkg,
    compatWindow: badWindow,
    defaultPolicy: DEFAULT_COMPAT_POLICY,
    minSupported: DSH_COMPAT_POLICY.minSupported,
    registry: compatRegistry,
    compareSemver,
    parseSemver,
  })
  assert.ok(policyOffenders.some((m) => m.includes('package.json#files must include "compat-window.json"')), `must catch missing compat-window.json in files: ${JSON.stringify(policyOffenders)}`)
  assert.ok(policyOffenders.some((m) => m.includes('compat-window.json#dsh.nextMinTrigger')), `must catch compat-window.json drift: ${JSON.stringify(policyOffenders)}`)
  assert.ok(policyOffenders.some((m) => m.includes('diverges from DSH_COMPAT_POLICY.minSupported')), `must catch engines.dsh drift: ${JSON.stringify(policyOffenders)}`)
  assert.ok(policyOffenders.some((m) => m.includes('^0.2.0-rc.1')), `must catch Era A peerDependency regression: ${JSON.stringify(policyOffenders)}`)

  const driftOffenders = scanCompatSunsetGuardrail({
    pkg,
    compatWindow,
    defaultPolicy: DEFAULT_COMPAT_POLICY,
    minSupported: DSH_COMPAT_POLICY.minSupported,
    registry: [{ id: 'drifted-shim', removeAtDsh: '0.3.0', file: 'src/upstream-token.ts', marker: 'NO_SUCH_MARKER_PRESENT' }],
    compareSemver,
    parseSemver,
  })
  assert.ok(driftOffenders.some((m) => m.includes('drifted-shim') && m.includes('was not found')), `must catch stale marker: ${JSON.stringify(driftOffenders)}`)

  const offenders = scanCompatSunsetGuardrail({
    pkg,
    compatWindow,
    defaultPolicy: DEFAULT_COMPAT_POLICY,
    minSupported: DSH_COMPAT_POLICY.minSupported,
    registry: compatRegistry,
    compareSemver,
    parseSemver,
  })
  assert.deepEqual(offenders, [], `compat sunset guardrail failed:\n  ${offenders.join('\n  ')}`)
})

// ---------------------------------------------------------------------------
// ㉓ 剪贴板封装单源与 TSX 定时器句柄收口护栏：
//    1. 扫描 src/client/ 与 gateway-server/src/web/，禁止在 clipboard.ts 之外
//       直接使用 navigator.clipboard 或 document.execCommand('copy')，统一走
//       copyTextToClipboard / useCopyFeedback（覆盖非安全上下文与 dialog[open]）。
//    2. 扫描 .tsx 文件，禁止丢弃返回值的裸 ExpressionStatement setTimeout /
//       window.setTimeout 调用，必须保存句柄在卸载时清理或使用 useCopyFeedback。
// ---------------------------------------------------------------------------
const CLIPBOARD_HELPER_FILES = new Set([
  'src/client/clipboard.ts',
  'gateway-server/src/web/clipboard.ts',
])

const TIMER_GLOBAL_NAMES = new Set(['window', 'globalThis', 'self'])

function isNavigatorExpression(expr) {
  const cur = unwrapParens(expr)
  if (cur === undefined) return false
  if (ts.isIdentifier(cur) && cur.text === 'navigator') return true
  if (ts.isPropertyAccessExpression(cur) && cur.name.text === 'navigator') {
    const base = unwrapParens(cur.expression)
    return base !== undefined && ts.isIdentifier(base) && TIMER_GLOBAL_NAMES.has(base.text)
  }
  return false
}

function isDirectClipboardAccess(node) {
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'clipboard') {
    return isNavigatorExpression(node.expression)
  }
  if (
    ts.isElementAccessExpression(node)
    && node.argumentExpression !== undefined
    && ts.isStringLiteral(node.argumentExpression)
    && node.argumentExpression.text === 'clipboard'
  ) {
    return isNavigatorExpression(node.expression)
  }
  return false
}

function isExecCommandCopyCall(node) {
  if (!ts.isCallExpression(node) || node.arguments.length < 1) return false
  const firstArg = unwrapParens(node.arguments[0])
  if (firstArg === undefined || !ts.isStringLiteral(firstArg) || firstArg.text.toLowerCase() !== 'copy') {
    return false
  }
  const callee = unwrapParens(node.expression)
  if (callee === undefined) return false
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'execCommand') return true
  if (
    ts.isElementAccessExpression(callee)
    && callee.argumentExpression !== undefined
    && ts.isStringLiteral(callee.argumentExpression)
    && callee.argumentExpression.text === 'execCommand'
  ) {
    return true
  }
  return false
}

function scanDirectClipboardViolations(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (CLIPBOARD_HELPER_FILES.has(file)) continue
    const sf = getCachedSourceFile(file, text)
    const helperPath = file.startsWith('gateway-server/')
      ? 'gateway-server/src/web/clipboard.ts'
      : 'src/client/clipboard.ts'
    const visit = (node) => {
      if (isDirectClipboardAccess(node)) {
        offenders.push(
          `${file}:${lineOf(sf, node)} 禁止直接访问 navigator.clipboard：`
          + `非安全上下文（HTTP 局域网）下为 undefined 且易绕过模态层回退。请改用 ${helperPath} 的 copyTextToClipboard 或 useCopyFeedback。`,
        )
      } else if (isExecCommandCopyCall(node)) {
        offenders.push(
          `${file}:${lineOf(sf, node)} 禁止直接调用 document.execCommand('copy')：`
          + `模态 dialog[open] 下挂 document.body 会静默失效。请改用 ${helperPath} 的 copyTextToClipboard 或 useCopyFeedback。`,
        )
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

function isSetTimeoutCall(node) {
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapParens(node.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee) && callee.text === 'setTimeout') return true
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'setTimeout') {
    const base = unwrapParens(callee.expression)
    return base !== undefined && ts.isIdentifier(base) && TIMER_GLOBAL_NAMES.has(base.text)
  }
  if (
    ts.isElementAccessExpression(callee)
    && callee.argumentExpression !== undefined
    && ts.isStringLiteral(callee.argumentExpression)
    && callee.argumentExpression.text === 'setTimeout'
  ) {
    const base = unwrapParens(callee.expression)
    return base !== undefined && ts.isIdentifier(base) && TIMER_GLOBAL_NAMES.has(base.text)
  }
  return false
}

function isDiscardedExpression(node) {
  let cur = node
  while (cur.parent !== undefined) {
    const parent = cur.parent
    if (ts.isExpressionStatement(parent)) return true
    if (
      ts.isParenthesizedExpression(parent)
      || ts.isVoidExpression(parent)
      || ts.isNonNullExpression(parent)
      || ts.isAsExpression(parent)
    ) {
      cur = parent
      continue
    }
    if (ts.isConditionalExpression(parent) && (parent.whenTrue === cur || parent.whenFalse === cur)) {
      cur = parent
      continue
    }
    if (ts.isBinaryExpression(parent)) {
      const op = parent.operatorToken.kind
      if (
        op === ts.SyntaxKind.CommaToken
        || ((op === ts.SyntaxKind.AmpersandAmpersandToken
          || op === ts.SyntaxKind.BarBarToken
          || op === ts.SyntaxKind.QuestionQuestionToken)
          && parent.right === cur)
      ) {
        cur = parent
        continue
      }
    }
    return false
  }
  return false
}

function scanUntrackedSetTimeoutViolations(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (!file.endsWith('.tsx')) continue
    const sf = getCachedSourceFile(file, text)
    const visit = (node) => {
      if (isSetTimeoutCall(node) && isDiscardedExpression(node)) {
        offenders.push(
          `${file}:${lineOf(sf, node)} 禁止在 TSX 中丢弃 setTimeout 句柄：`
          + `未追踪定时器在组件卸载或重复点击时会泄漏并触发过期状态更新。请存入 ref 并在 unmount 清理，或改用 useCopyFeedback。`,
        )
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

test('㉓ clipboard access is centralized in clipboard.ts / useCopyFeedback', () => {
  const clipboardNegatives = [
    {
      file: 'src/client/MobileHome.tsx',
      text: 'export async function copy(url: string) { await navigator.clipboard?.writeText(url) }\n',
    },
    {
      file: 'src/client/MobileHome.tsx',
      text: "export function copy() { return document.execCommand('copy') }\n",
    },
    {
      file: 'gateway-server/src/web/components/AdminView.tsx',
      text: 'export async function copy(text: string) { await window.navigator.clipboard.writeText(text) }\n',
    },
    {
      file: 'gateway-server/src/web/components/AdminView.tsx',
      text: "export function copy() { return document['execCommand']('copy') }\n",
    },
  ]
  const clipboardHits = scanDirectClipboardViolations(clipboardNegatives)
  assert.equal(
    clipboardHits.length,
    clipboardNegatives.length,
    `expected clipboard scanner to reject every direct clipboard/execCommand call: ${JSON.stringify(clipboardHits)}`,
  )
  for (const msg of clipboardHits) {
    assert.ok(msg.includes('copyTextToClipboard'), 'clipboard error must name copyTextToClipboard: ' + msg)
    assert.ok(msg.includes('useCopyFeedback'), 'clipboard error must name useCopyFeedback: ' + msg)
  }
  assert.deepEqual(
    scanDirectClipboardViolations([
      {
        file: 'src/client/clipboard.ts',
        text: "export async function copy(v: string) { await navigator.clipboard.writeText(v); document.execCommand('copy') }\n",
      },
      {
        file: 'gateway-server/src/web/clipboard.ts',
        text: "export async function copy(v: string) { await navigator.clipboard.writeText(v); document.execCommand('copy') }\n",
      },
      {
        file: 'src/client/MobileHome.tsx',
        text: "import { useCopyFeedback } from './use-copy-feedback.ts'\nexport function C() { return useCopyFeedback() }\n",
      },
    ]),
    [],
    'clipboard helpers and useCopyFeedback callers must pass',
  )

  const uiFiles = [
    ...srcFiles.filter((f) => f.startsWith('src/client/')),
    ...gatewaySrcFiles.filter((f) => f.startsWith('gateway-server/src/web/')),
  ]
  const uiInputs = uiFiles.map((file) => ({ file, text: read(file) }))
  const clipboardOffenders = scanDirectClipboardViolations(uiInputs)
  assert.deepEqual(
    clipboardOffenders,
    [],
    '发现绕过 clipboard 封装的裸剪贴板调用：\n  ' + clipboardOffenders.join('\n  '),
  )
})

test('㉓ TSX files never discard setTimeout handles', () => {
  const timerNegatives = [
    {
      file: 'src/client/MobileHome.tsx',
      text: 'export function f() { setTimeout(() => {}, 2000) }\n',
    },
    {
      file: 'src/client/settings/SettingsSection.tsx',
      text: 'export function f() { window.setTimeout(() => {}, 1800) }\n',
    },
    {
      file: 'gateway-server/src/web/components/AdminView.tsx',
      text: 'export function f(ok: boolean) { if (ok) globalThis.setTimeout(() => {}, 1800) }\n',
    },
    {
      file: 'src/client/wizard/PeerSuccess.tsx',
      text: 'export function f() { void setTimeout(() => {}, 1800) }\n',
    },
  ]
  const timerHits = scanUntrackedSetTimeoutViolations(timerNegatives)
  assert.equal(
    timerHits.length,
    timerNegatives.length,
    `expected timer scanner to reject every discarded setTimeout in TSX: ${JSON.stringify(timerHits)}`,
  )
  for (const msg of timerHits) {
    assert.ok(msg.includes('ref'), 'timer error must mention storing handle in a ref: ' + msg)
    assert.ok(msg.includes('useCopyFeedback'), 'timer error must mention useCopyFeedback: ' + msg)
  }
  assert.deepEqual(
    scanUntrackedSetTimeoutViolations([
      {
        file: 'src/client/MobileHome.tsx',
        text: 'export function f(ref: { current: unknown }) { ref.current = setTimeout(() => {}, 1000); const id = window.setTimeout(() => {}, 500); return id }\n',
      },
      {
        file: 'src/client/wizard/GatewayWizard.tsx',
        text: 'export async function sleep() { await new Promise((resolve) => setTimeout(resolve, 350)) }\n',
      },
      {
        file: ['src', 'client', 'effects', 'helper.ts'].join('/'),
        text: 'export function f() { setTimeout(() => {}, 0) }\n',
      },
    ]),
    [],
    'tracked timer handles, Promise sleep arrows, and non-TSX files must pass',
  )

  const uiFiles = [
    ...srcFiles.filter((f) => f.startsWith('src/client/')),
    ...gatewaySrcFiles.filter((f) => f.startsWith('gateway-server/src/web/')),
  ]
  const uiInputs = uiFiles.map((file) => ({ file, text: read(file) }))
  const timerOffenders = scanUntrackedSetTimeoutViolations(uiInputs)
  assert.deepEqual(
    timerOffenders,
    [],
    '发现 TSX 中丢弃返回值的未追踪 setTimeout 调用：\n  ' + timerOffenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ㉔ DSH 0.4 冒号命名空间 Cordis 服务键护栏：
//    扫描 src/、lan-gate.mjs 与 dsh-push.mjs。DSH >=0.4.0 将 'timer' 迁至
//    'std:timer'，将点号关联服务 'a.b' 迁至冒号键 'a:b'。任何非 slot 的
//    ctx.get(lit) / ctx.reflect.get(lit) / ctx.inject([...]) 若使用 'timer'
//    或点号服务键 'a.b'，必须与对应的冒号键配对（优先冒号键回退旧键），
//    或改用 src/cordis-service.ts 的 getCompatService / injectCompatService。
// ---------------------------------------------------------------------------
const CORDIS_SERVICE_HELPER_FILE = 'src/cordis-service.ts'
const LEGACY_DOTTED_SERVICE_RE = /^[a-z][a-zA-Z0-9]*(?:\.[a-z][a-zA-Z0-9]*)+$/
const CORDIS_CTX_IDENT_RE = /^(?:.*ctx|context)$/i

function legacyToColonServiceKey(key) {
  if (key === 'timer') return 'std:timer'
  if (LEGACY_DOTTED_SERVICE_RE.test(key)) return key.replaceAll('.', ':')
  return null
}

function isCordisCtxExpression(expr) {
  const cur = unwrapParens(expr)
  if (cur === undefined) return false
  if (ts.isIdentifier(cur)) return CORDIS_CTX_IDENT_RE.test(cur.text)
  if (ts.isPropertyAccessExpression(cur)) return CORDIS_CTX_IDENT_RE.test(cur.name.text)
  return false
}

function isCordisGetCallee(expr) {
  const cur = unwrapParens(expr)
  if (cur === undefined || !ts.isPropertyAccessExpression(cur) || cur.name.text !== 'get') return false
  const recv = unwrapParens(cur.expression)
  if (recv === undefined) return false
  if (isCordisCtxExpression(recv)) return true
  if (ts.isPropertyAccessExpression(recv) && recv.name.text === 'reflect') {
    return isCordisCtxExpression(recv.expression)
  }
  return false
}

function extractInjectCallInfo(node) {
  if (!ts.isCallExpression(node)) return null
  const callee = unwrapParens(node.expression)
  if (callee === undefined || !ts.isPropertyAccessExpression(callee)) return null
  if (callee.name.text === 'inject') {
    const recv = unwrapParens(callee.expression)
    if (recv === undefined) return null
    if (ts.isPropertyAccessExpression(recv) && recv.name.text === 'slots') return null
    if (!isCordisCtxExpression(recv)) return null
    return { depsArg: node.arguments[0], node }
  }
  if (
    callee.name.text === 'call'
    && node.arguments.length >= 2
    && isCordisCtxExpression(node.arguments[0])
    && ts.isIdentifier(unwrapParens(callee.expression))
    && /inject/i.test(unwrapParens(callee.expression).text)
  ) {
    return { depsArg: node.arguments[1], node }
  }
  return null
}

function extractStringKeysFromInjectArg(arg) {
  const cur = unwrapParens(arg)
  if (cur === undefined) return []
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    return [{ key: cur.text, node: cur }]
  }
  if (ts.isArrayLiteralExpression(cur)) {
    const out = []
    for (const elem of cur.elements) {
      const inner = unwrapParens(elem)
      if (inner !== undefined && (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))) {
        out.push({ key: inner.text, node: inner })
      }
    }
    return out
  }
  if (ts.isObjectLiteralExpression(cur)) {
    const out = []
    for (const prop of cur.properties) {
      if (ts.isPropertyAssignment(prop) && prop.name !== undefined) {
        const text = getPropertyNameText(prop.name)
        if (text !== null) out.push({ key: text, node: prop.name })
      }
    }
    return out
  }
  return []
}

function enclosingScopeNode(node) {
  let cur = node.parent
  while (cur !== undefined) {
    if (
      ts.isBlock(cur)
      || ts.isFunctionLike(cur)
      || ts.isSourceFile(cur)
    ) {
      return cur
    }
    cur = cur.parent
  }
  return node
}

function collectScopeCordisLookups(scopeNode) {
  const getCalls = []
  const injectCalls = []
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      if (isCordisGetCallee(node.expression) && node.arguments.length >= 1) {
        const arg = unwrapParens(node.arguments[0])
        if (arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          getCalls.push({ key: arg.text, node })
        }
      } else {
        const injectInfo = extractInjectCallInfo(node)
        if (injectInfo !== null) {
          for (const entry of extractStringKeysFromInjectArg(injectInfo.depsArg)) {
            injectCalls.push({ key: entry.key, node: injectInfo.node })
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(scopeNode, visit)
  return { getCalls, injectCalls }
}

function scanCordisLegacyServiceKeyViolations(files) {
  const offenders = []
  for (const { file, text } of files) {
    if (file === CORDIS_SERVICE_HELPER_FILE) continue
    const sf = getCachedSourceFile(file, text)
    const scopeCache = new WeakMap()
    const getScopeData = (scopeNode) => {
      let cached = scopeCache.get(scopeNode)
      if (cached === undefined) {
        cached = collectScopeCordisLookups(scopeNode)
        scopeCache.set(scopeNode, cached)
      }
      return cached
    }

    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapParens(node.expression)
        if (
          callee !== undefined
          && ts.isIdentifier(callee)
          && (callee.text === 'getCompatService' || callee.text === 'injectCompatService')
          && node.arguments.length >= 2
        ) {
          const keyArg = unwrapParens(node.arguments[1])
          if (keyArg !== undefined && (ts.isStringLiteral(keyArg) || ts.isNoSubstitutionTemplateLiteral(keyArg))) {
            const colon = legacyToColonServiceKey(keyArg.text)
            if (colon !== null) {
              offenders.push(
                `${file}:${lineOf(sf, node)} ${callee.text}() 必须以 DSH 0.4 冒号键 '${colon}' 作为主键（勿传旧键 '${keyArg.text}'）。`,
              )
            }
          }
        } else if (isCordisGetCallee(node.expression) && node.arguments.length >= 1) {
          const arg = unwrapParens(node.arguments[0])
          if (arg !== undefined && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
            const colon = legacyToColonServiceKey(arg.text)
            if (colon !== null) {
              const scope = enclosingScopeNode(node)
              const { getCalls } = getScopeData(scope)
              const legacyStart = node.getStart(sf)
              const hasPairedColonFirst = getCalls.some(
                (entry) => entry.key === colon && entry.node.getStart(sf) < legacyStart,
              )
              if (!hasPairedColonFirst) {
                offenders.push(
                  `${file}:${lineOf(sf, node)} 禁止单独或优先使用旧 Cordis 服务键 '${arg.text}'：`
                  + `DSH >=0.4.0 已迁至 '${colon}'。请优先查询 '${colon}' 再回退 '${arg.text}'（例如 ctx.get('${colon}') ?? ctx.get('${arg.text}') 或 src/cordis-service.ts 的 getCompatService）。`,
                )
              }
            }
          }
        } else {
          const injectInfo = extractInjectCallInfo(node)
          if (injectInfo !== null) {
            const keys = extractStringKeysFromInjectArg(injectInfo.depsArg)
            const scope = enclosingScopeNode(node)
            const { injectCalls } = getScopeData(scope)
            for (const entry of keys) {
              const colon = legacyToColonServiceKey(entry.key)
              if (colon === null) continue
              const hasSameCallColon = keys.some((other) => other.key === colon)
              if (hasSameCallColon) {
                offenders.push(
                  `${file}:${lineOf(sf, node)} 禁止在同一次 inject() 中同时声明 '${colon}' 与 '${entry.key}'：`
                  + `同一宿主不会同时提供新旧键会导致子纤程永不触发。请拆成双子纤程或改用 src/cordis-service.ts 的 injectCompatService。`,
                )
                continue
              }
              const hasPairedColon = injectCalls.some(
                (other) => other.key === colon && other.node !== node,
              )
              if (!hasPairedColon) {
                offenders.push(
                  `${file}:${lineOf(sf, node)} 禁止单独注入旧 Cordis 服务键 '${entry.key}'：`
                  + `DSH >=0.4.0 已迁至 '${colon}'。请与 '${colon}' 成对注入（优先 '${colon}' 回退 '${entry.key}'），或改用 src/cordis-service.ts 的 injectCompatService。`,
                )
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(sf, visit)
  }
  return offenders
}

test('㉔ DSH 0.4 colon-namespaced Cordis service keys are always paired ahead of legacy timer/dotted keys', () => {
  const pastMistakes = [
    // pre-0fb7a248 lan-gate.mjs
    {
      file: 'lan-gate.mjs',
      text: "export function apply(ctx) { const timer = ctx.get('timer'); return timer }\n",
      expectColon: 'std:timer',
    },
    // pre-acf38220 src/client/effects/header-status.ts
    {
      file: 'src/client/effects/header-status.ts',
      text: "export function resolve(ctx) { return ctx.get('uiSession.sessionStatus') }\n",
      expectColon: 'uiSession:sessionStatus',
    },
    // pre-acf38220 src/index.ts
    {
      file: 'src/index.ts',
      text: "export function createAdmitFn(routeCtx) { routeCtx.inject(['connection.authentication'], () => {}) }\n",
      expectColon: 'connection:authentication',
    },
    // bare ctx.reflect.get('timer')
    {
      file: 'dsh-push.mjs',
      text: "export function apply(ctx) { return ctx.reflect.get('timer') }\n",
      expectColon: 'std:timer',
    },
    // bare dotted remote.workspaceFiles
    {
      file: 'src/client/remote-file-save.ts',
      text: "export function resolve(ctx) { return ctx.get('remote.workspaceFiles') }\n",
      expectColon: 'remote:workspaceFiles',
    },
    // legacy-first ordering (wrong precedence)
    {
      file: 'lan-gate.mjs',
      text: "export function apply(ctx) { const timer = ctx.get('timer') ?? ctx.get('std:timer'); return timer }\n",
      expectColon: 'std:timer',
    },
    // both colon and legacy inside the same inject array (blocks forever)
    {
      file: 'src/index.ts',
      text: "export function createAdmitFn(routeCtx) { routeCtx.inject(['connection:authentication', 'connection.authentication'], () => {}) }\n",
      expectColon: 'connection:authentication',
    },
    // legacy key passed as primary key to getCompatService
    {
      file: 'src/client/effects/header-status.ts',
      text: "export function resolve(ctx) { return getCompatService(ctx, 'uiSession.sessionStatus') }\n",
      expectColon: 'uiSession:sessionStatus',
    },
  ]
  for (const sample of pastMistakes) {
    const hits = scanCordisLegacyServiceKeyViolations([{ file: sample.file, text: sample.text }])
    assert.equal(hits.length, 1, `expected 1 violation for ${sample.file}, got: ${JSON.stringify(hits)}`)
    assert.ok(hits[0].includes(sample.expectColon), `error must name colon key ${sample.expectColon}: ${hits[0]}`)
  }

  assert.deepEqual(
    scanCordisLegacyServiceKeyViolations([
      {
        file: 'lan-gate.mjs',
        text: "export function apply(ctx) { const timer = ctx.get('std:timer') ?? ctx.get('timer'); return timer }\n",
      },
      {
        file: 'src/client/effects/header-status.ts',
        text: "import { getCompatService } from '../../cordis-service.ts'\nexport function resolve(ctx) { return getCompatService(ctx, 'uiSession:sessionStatus') }\n",
      },
      {
        file: 'src/index.ts',
        text: "import { injectCompatService } from './cordis-service.ts'\nexport function createAdmitFn(routeCtx) { injectCompatService(routeCtx, 'connection:authentication', () => {}) }\n",
      },
      {
        file: 'src/client/index.tsx',
        text: "export function apply(ctx) { ctx.slots.inject(['conversation.header'], () => null); return ctx.get('connection') }\n",
      },
      {
        file: 'src/http.ts',
        text: "export function read(headers, map) { return [headers.get('x.custom'), map.get('timer')] }\n",
      },
      {
        file: 'src/cordis-service.ts',
        text: "export function getCompatService(ctx, colon, legacy) { return ctx.get(colon) ?? ctx.get(legacy) }\n",
      },
    ]),
    [],
    'paired colon-first lookups, compat helpers, ctx.slots.inject, non-Cordis .get(), and plain keys must pass',
  )

  const cordisScanFiles = [...srcFiles, 'lan-gate.mjs', 'dsh-push.mjs']
  const offenders = scanCordisLegacyServiceKeyViolations(cordisScanFiles.map((file) => ({ file, text: read(file) })))
  assert.deepEqual(
    offenders,
    [],
    '发现未与 DSH 0.4 冒号服务键配对的旧 Cordis 服务键查找：\n  ' + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ㉕ GatewayStore 双后端契约覆盖护栏：
//    解析 gateway-server/src/store/types.ts 中的 export interface GatewayStore，
//    确保除 close() 外的每一个存储方法都在 gateway-server/test/helpers/store-contract.mjs
//    中被真实调用并覆盖，防止 SqliteStore 与 PgStore 各自演进产生行为漂移。
// ---------------------------------------------------------------------------
const GATEWAY_STORE_CONTRACT_EXCLUDED = new Set(['close'])

function extractGatewayStoreMethods(typesText, fileName = 'gateway-server/src/store/types.ts') {
  const sf = ts.createSourceFile(fileName, typesText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  let found = false
  const methods = []
  ts.forEachChild(sf, (node) => {
    if (!ts.isInterfaceDeclaration(node) || node.name.text !== 'GatewayStore') return
    const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
    if (!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) return
    found = true
    for (const member of node.members) {
      if (
        (ts.isMethodSignature(member)
          || (ts.isPropertySignature(member) && member.type !== undefined && ts.isFunctionTypeNode(member.type)))
        && member.name !== undefined
      ) {
        const name = getPropertyNameText(member.name)
        if (name !== null) methods.push(name)
      }
    }
  })
  return { found, methods }
}

function extractContractInvokedStoreMethods(contractText, fileName = 'gateway-server/test/helpers/store-contract.mjs') {
  const sf = ts.createSourceFile(fileName, contractText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const invoked = new Set()
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapParens(node.expression)
      if (callee !== undefined && ts.isPropertyAccessExpression(callee)) {
        const recv = unwrapParens(callee.expression)
        if (recv !== undefined && ts.isIdentifier(recv) && recv.text === 'store') {
          invoked.add(callee.name.text)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(sf, visit)
  return invoked
}

function scanGatewayStoreContractCoverage({ typesText, contractText, excludedMethods = GATEWAY_STORE_CONTRACT_EXCLUDED }) {
  const { found, methods } = extractGatewayStoreMethods(typesText)
  if (!found || methods.length === 0) {
    return ['无法在 gateway-server/src/store/types.ts 中解析出 export interface GatewayStore 的方法列表。']
  }
  const invoked = extractContractInvokedStoreMethods(contractText)
  const offenders = []
  for (const method of methods) {
    if (excludedMethods.has(method)) continue
    if (!invoked.has(method)) {
      offenders.push(
        `GatewayStore.${method}() 未在 gateway-server/test/helpers/store-contract.mjs 中被调用覆盖：`
        + `新增或既有存储方法必须进入双后端契约测试，防止 SqliteStore 与 PgStore 实现漂移。`,
      )
    }
  }
  return offenders
}

test('㉕ every GatewayStore method (except close) is covered in gateway-server/test/helpers/store-contract.mjs', () => {
  const realTypesText = read('gateway-server/src/store/types.ts')
  const realContractText = read('gateway-server/test/helpers/store-contract.mjs')

  // Negative fixture: synthetic GatewayStore method missing from store-contract.mjs must fail RED.
  const syntheticTypes = realTypesText.replace(
    'close(): Promise<void>;',
    'fooBar(): Promise<void>;\n  close(): Promise<void>;',
  )
  assert.notEqual(syntheticTypes, realTypesText, 'negative fixture must inject fooBar() into GatewayStore')
  const syntheticHits = scanGatewayStoreContractCoverage({
    typesText: syntheticTypes,
    contractText: realContractText,
  })
  assert.ok(
    syntheticHits.some((msg) => msg.includes('GatewayStore.fooBar()')),
    `expected synthetic GatewayStore.fooBar() to be flagged: ${JSON.stringify(syntheticHits)}`,
  )
  const fooBarMsg = syntheticHits.find((msg) => msg.includes('GatewayStore.fooBar()'))
  assert.ok(fooBarMsg.includes('gateway-server/test/helpers/store-contract.mjs'), fooBarMsg)
  assert.ok(fooBarMsg.includes('SqliteStore') && fooBarMsg.includes('PgStore'), fooBarMsg)

  // Negative fixture: comments or non-store receivers must not satisfy contract coverage.
  const decoyHits = scanGatewayStoreContractCoverage({
    typesText: 'export interface GatewayStore { fooBar(): Promise<void>; close(): Promise<void>; }\n',
    contractText: '// store.fooBar()\nexport function registerStoreContractSuite() { otherObj.fooBar() }\n',
  })
  assert.equal(decoyHits.length, 1, `decoy comment/non-store call must not pass: ${JSON.stringify(decoyHits)}`)

  // Positive fixture: explicit store.fooBar() call passes; close() is excluded.
  assert.deepEqual(
    scanGatewayStoreContractCoverage({
      typesText: 'export interface GatewayStore { fooBar(): Promise<void>; close(): Promise<void>; }\n',
      contractText: 'export function registerStoreContractSuite() { return store.fooBar() }\n',
    }),
    [],
    'covered GatewayStore method and excluded close() must pass',
  )

  const offenders = scanGatewayStoreContractCoverage({
    typesText: realTypesText,
    contractText: realContractText,
  })
  assert.deepEqual(
    offenders,
    [],
    '发现未被双后端契约套件覆盖的 GatewayStore 方法（请补齐 gateway-server/test/helpers/store-contract.mjs）：\n  '
      + offenders.join('\n  '),
  )
})

// ---------------------------------------------------------------------------
// ㉖ 定时器槽位多路复用 AST 护栏：
//    扫描 src/ 与 gateway-server/src/ 中所有类：若同一个 /Timer$/ 字段
//    （如 this.retryTimer 或 this.#retryTimer）在 >= 2 个不同的类方法体中
//    被赋值为 setTimeout(...)（含 clock.setTimeout(...) 及同方法内局部句柄转发），
//    则判定为单槽复用（例如 TunnelDuplex 将信用恢复与发包重试混用同一 retryTimer）。
//    单一专用 schedule* 辅助方法供多方法调用仅计 1 处写入，合法放行。
// ---------------------------------------------------------------------------
function isAnySetTimeoutCall(node) {
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapParens(node.expression)
  if (callee === undefined) return false
  if (ts.isIdentifier(callee) && callee.text === 'setTimeout') return true
  if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'setTimeout') return true
  if (
    ts.isElementAccessExpression(callee)
    && callee.argumentExpression !== undefined
    && ts.isStringLiteral(callee.argumentExpression)
    && callee.argumentExpression.text === 'setTimeout'
  ) {
    return true
  }
  return false
}

function timerFieldNameFromLhs(lhs) {
  const target = unwrapParens(lhs)
  if (target === undefined) return null
  if (ts.isPropertyAccessExpression(target)) {
    const obj = unwrapParens(target.expression)
    if (obj === undefined || obj.kind !== ts.SyntaxKind.ThisKeyword) return null
    const name = target.name.text
    return /Timer$/.test(name) ? name : null
  }
  if (
    ts.isElementAccessExpression(target)
    && target.argumentExpression !== undefined
    && ts.isStringLiteral(target.argumentExpression)
  ) {
    const obj = unwrapParens(target.expression)
    if (obj === undefined || obj.kind !== ts.SyntaxKind.ThisKeyword) return null
    const name = target.argumentExpression.text
    return /Timer$/.test(name) ? name : null
  }
  return null
}

function classMemberLabel(member, idx) {
  if (ts.isConstructorDeclaration(member)) return 'constructor'
  if (member.name !== undefined) {
    const text = getPropertyNameText(member.name)
    if (text !== null) return text
    if (ts.isPrivateIdentifier(member.name)) return member.name.text
  }
  return `member#${idx}`
}

function scanMultiplexedTimerFields(files) {
  const offenders = []
  for (const { file, text } of files) {
    const sf = getCachedSourceFile(file, text)
    const inspectClass = (classNode) => {
      const className = classNode.name?.text ?? '<anonymous class>'
      // fieldName -> Map<methodName, firstLine>
      const writersByField = new Map()
      for (const [idx, member] of classNode.members.entries()) {
        let bodyNode = null
        if (
          ts.isMethodDeclaration(member)
          || ts.isConstructorDeclaration(member)
          || ts.isGetAccessorDeclaration(member)
          || ts.isSetAccessorDeclaration(member)
        ) {
          bodyNode = member.body ?? null
        } else if (
          ts.isPropertyDeclaration(member)
          && member.initializer !== undefined
          && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
        ) {
          bodyNode = member.initializer.body
        }
        if (bodyNode === null) continue
        const methodName = classMemberLabel(member, idx)
        const timeoutVars = new Set()
        const collectTimeoutVars = (node) => {
          if (ts.isClassLike(node)) return
          if (
            ts.isVariableDeclaration(node)
            && ts.isIdentifier(node.name)
            && node.initializer !== undefined
            && isAnySetTimeoutCall(unwrapParens(node.initializer))
          ) {
            timeoutVars.add(node.name.text)
          }
          ts.forEachChild(node, collectTimeoutVars)
        }
        collectTimeoutVars(bodyNode)

        const visitMember = (node) => {
          if (ts.isClassLike(node)) return
          if (
            ts.isBinaryExpression(node)
            && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
          ) {
            const fieldName = timerFieldNameFromLhs(node.left)
            if (fieldName !== null) {
              const rhs = unwrapParens(node.right)
              const writesTimeout = rhs !== undefined && (
                isAnySetTimeoutCall(rhs)
                || (ts.isIdentifier(rhs) && timeoutVars.has(rhs.text))
              )
              if (writesTimeout) {
                let methods = writersByField.get(fieldName)
                if (methods === undefined) {
                  methods = new Map()
                  writersByField.set(fieldName, methods)
                }
                if (!methods.has(methodName)) methods.set(methodName, lineOf(sf, node))
              }
            }
          }
          ts.forEachChild(node, visitMember)
        }
        visitMember(bodyNode)
      }

      for (const [fieldName, methods] of writersByField) {
        if (methods.size < 2) continue
        const entries = [...methods.entries()].map(([m, ln]) => `${m} (L${ln})`).join(', ')
        offenders.push(
          `${file}:${[...methods.values()][0]} ${className}.${fieldName} is assigned setTimeout(...) across ${methods.size} methods [${entries}]. `
          + `Split dedicated timer fields (or use createTimerSlot) per behavior instead of multiplexing one *Timer slot across multiple methods.`,
        )
      }
    }

    const visitAll = (node) => {
      if (ts.isClassLike(node)) inspectClass(node)
      ts.forEachChild(node, visitAll)
    }
    ts.forEachChild(sf, visitAll)
  }
  return offenders
}

test('㉖ class *Timer fields are never multiplexed across >= 2 distinct methods', () => {
  // Negative fixtures: pre-f2a499ea TunnelDuplex multiplexing retryTimer,
  // private #retryTimer multiplexing, and local-variable indirection.
  const preF2a499eaSnippet = `
    class TunnelDuplex {
      private retryTimer: NodeJS.Timeout | null = null
      private scheduleOrEmitCredit(delayMs: number) {
        this.retryTimer = setTimeout(() => { this.retryTimer = null }, delayMs)
      }
      private flushOut() {
        this.retryTimer = setTimeout(() => { this.retryTimer = null }, 50)
      }
    }
  `
  const privateMultiplexSnippet = `
    class Worker {
      #retryTimer: ReturnType<typeof setTimeout> | null = null
      armA() {
        const handle = setTimeout(() => {}, 100)
        this.#retryTimer = handle
      }
      armB() {
        this.#retryTimer = globalThis.setTimeout(() => {}, 200)
      }
    }
  `
  const negHits = scanMultiplexedTimerFields([
    { file: 'gateway-server/src/pwa-tunnel/tunnel-proxy.ts', text: preF2a499eaSnippet },
    { file: 'fixture-worker.ts', text: privateMultiplexSnippet },
  ])
  assert.equal(negHits.length, 2, `expected both multiplexed *Timer fixtures to fail: ${JSON.stringify(negHits)}`)
  for (const hit of negHits) {
    assert.ok(
      hit.includes('Split dedicated timer fields (or use createTimerSlot) per behavior instead of multiplexing one *Timer slot across multiple methods.'),
      hit,
    )
  }

  // When git history is present, also verify against the real pre-f2a499ea tunnel-proxy.ts revision.
  const preFixProbe = spawnSync('git', ['show', 'f2a499ea^:gateway-server/src/pwa-tunnel/tunnel-proxy.ts'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 4 * 1024 * 1024,
  })
  if (preFixProbe.status === 0 && typeof preFixProbe.stdout === 'string' && preFixProbe.stdout.length > 0) {
    const histHits = scanMultiplexedTimerFields([
      { file: 'gateway-server/src/pwa-tunnel/tunnel-proxy.ts', text: preFixProbe.stdout },
    ])
    assert.equal(histHits.length, 1, `expected real pre-f2a499ea tunnel-proxy.ts to trigger 1 violation: ${JSON.stringify(histHits)}`)
    assert.ok(histHits[0].includes('TunnelDuplex.retryTimer'), histHits[0])
    assert.ok(histHits[0].includes('scheduleOrEmitCredit') && histHits[0].includes('flushOut'), histHits[0])
  }

  // Positive fixtures: split fields (post-f2a499ea), single schedule* helper called from multiple methods,
  // and null-clearing across multiple methods must all pass.
  const allowedSnippet = `
    class GoodTunnel {
      private creditRetryTimer: NodeJS.Timeout | null = null
      private outRetryTimer: NodeJS.Timeout | null = null
      private idleTimer: NodeJS.Timeout | null = null
      scheduleOrEmitCredit() {
        this.creditRetryTimer = setTimeout(() => { this.creditRetryTimer = null }, 50)
      }
      flushOut() {
        this.outRetryTimer = setTimeout(() => { this.outRetryTimer = null }, 50)
      }
      private scheduleIdle(ms: number) {
        this.idleTimer = setTimeout(() => { this.idleTimer = null }, ms)
      }
      onRead() { this.scheduleIdle(1000) }
      onWrite() { this.scheduleIdle(1000) }
      clearTimers() {
        this.creditRetryTimer = null
        this.outRetryTimer = null
        this.idleTimer = null
      }
    }
  `
  assert.deepEqual(
    scanMultiplexedTimerFields([{ file: 'fixture-good-tunnel.ts', text: allowedSnippet }]),
    [],
    'split *Timer fields, single-writer schedule* helpers, and cleanup nulling must pass',
  )

  const scanInputs = [...srcFiles, ...gatewaySrcFiles].map((file) => ({ file, text: read(file) }))
  const offenders = scanMultiplexedTimerFields(scanInputs)
  assert.deepEqual(
    offenders,
    [],
    '发现被多个方法复用的类 *Timer 字段：\n  ' + offenders.join('\n  '),
  )
})
