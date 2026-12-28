#!/usr/bin/env node
// Static gate for unused exports and orphan source files.
// Scans roots from scripts/dead-code-gate.config.json with the TypeScript parser,
// resolves imports (including build-output to source mapping for tests), and fails
// only on findings absent from the baseline. Public API, dynamic entries, fixtures
// and living-doc entry points are exempted explicitly in the config.
// Known limitation: namespace imports (`import * as ns`) and `export * from` mark
// the whole target module as used instead of tracking individual symbols.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const ts = require('typescript')

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, '..')

function parseArgs(argv) {
  const opts = { root: DEFAULT_ROOT, json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--root') opts.root = path.resolve(argv[++i])
    else if (a === '--json') opts.json = true
    else if (a === '-h' || a === '--help') {
      console.log('usage: node scripts/check-dead-code.mjs [--root <repo>] [--json]')
      process.exit(0)
    } else {
      console.error(`unknown argument: ${a}`)
      process.exit(2)
    }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
const ROOT = opts.root
const CONFIG_PATH = path.join(ROOT, 'scripts', 'dead-code-gate.config.json')
if (!fs.existsSync(CONFIG_PATH)) {
  console.error(`missing config: ${CONFIG_PATH}`)
  process.exit(2)
}
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))

const CODE_EXTS = new Set(config.codeExts ?? ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const ORPHAN_EXTS = new Set(config.orphanExts ?? [...CODE_EXTS, '.svg', '.png', '.webp', '.jpg', '.jpeg', '.woff2'])
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'dist-ssr', '.client-build', 'output', '.worktrees', 'coverage'])
const SKIP_PATHS = new Set(config.skipDirs ?? [])

function toPosix(p) { return p.split(path.sep).join('/') }
function globToRegExp(glob) {
  let re = '^'
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?' }
        else re += '.*'
      } else re += '[^/]*'
    } else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  re += '$'
  return new RegExp(re)
}
function matchesAny(rel, globs) {
  return (globs ?? []).some((g) => globToRegExp(g).test(rel))
}

function walk(dir, rel = '') {
  const out = []
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name
      if (SKIP_DIRS.has(entry.name) || SKIP_PATHS.has(childRel)) continue
      out.push(...walk(path.join(dir, entry.name), childRel))
    } else if (entry.isFile()) {
      out.push(rel ? `${rel}/${entry.name}` : entry.name)
    }
  }
  return out
}

const allRepoFiles = walk(ROOT)
const roots = config.roots ?? ['src']
const isUnderRoots = (rel) => roots.some((r) => rel === r || rel.startsWith(r + '/'))
const ignoreFile = (rel) => matchesAny(rel, config.ignoreFiles ?? [])
const sourceFiles = allRepoFiles.filter((rel) => isUnderRoots(rel) && !ignoreFile(rel))
const codeFiles = allRepoFiles.filter((rel) => CODE_EXTS.has(path.extname(rel)) && !rel.endsWith('.d.ts') && !ignoreFile(rel) && !matchesAny(rel, config.ignoreConsumerFiles ?? []))
const textCache = new Map()
function readText(rel) {
  if (!textCache.has(rel)) {
    try { textCache.set(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')) } catch { textCache.set(rel, '') }
  }
  return textCache.get(rel)
}

function resolveModule(fromRel, spec) {
  if (!spec || !(spec.startsWith('./') || spec.startsWith('../'))) return null
  const clean = spec.split('?')[0].split('#')[0]
  const baseDir = path.posix.dirname(fromRel)
  let joined = path.posix.normalize(path.posix.join(baseDir, clean))
  const mapped = []
  for (const [fromPrefix, toPrefix] of Object.entries(config.buildOutputToSource ?? {})) {
    if (joined.startsWith(fromPrefix)) mapped.push(toPrefix + joined.slice(fromPrefix.length))
  }
  const bases = [joined, ...mapped]
  const candidates = []
  const push = (p) => { if (!candidates.includes(p)) candidates.push(p) }
  for (const base of bases) {
    push(base)
    const ext = path.posix.extname(base)
    if (ext === '.js') { const stem = base.slice(0, -3); push(stem + '.ts'); push(stem + '.tsx'); push(stem + '.mts'); push(stem + '.cts') }
    else if (ext === '.mjs') { const stem = base.slice(0, -4); push(stem + '.mts'); push(stem + '.ts') }
    else if (ext === '.cjs') { const stem = base.slice(0, -4); push(stem + '.cts'); push(stem + '.ts') }
    if (!ext) {
      for (const e of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json']) push(base + e)
    }
    for (const e of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) push(`${base}/index${e}`)
  }
  for (const c of candidates) {
    if (allRepoFiles.includes(c)) return c
  }
  return null
}

function scriptKind(rel) {
  const ext = path.extname(rel)
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.jsx') return ts.ScriptKind.JSX
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function hasExportModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
}
function hasDefaultModifier(node) {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined
  return !!mods?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
}
function bindingNameNodes(name, out) {
  if (ts.isIdentifier(name)) out.push(name)
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) if (ts.isBindingElement(el)) bindingNameNodes(el.name, out)
  }
}

function collectExports(rel, text) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel))
  const names = new Map() // name -> declaration name node or null (re-export)
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) names.set(el.name.text, null)
      } else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) {
        names.set(stmt.exportClause.name.text, null)
      }
      continue
    }
    if (ts.isExportAssignment(stmt)) {
      if (!stmt.isExportEquals) names.set('default', null)
      continue
    }
    if (!hasExportModifier(stmt)) continue
    if (hasDefaultModifier(stmt)) {
      names.set('default', null)
      continue
    }
    if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (stmt.name) names.set(stmt.name.text, stmt.name)
    } else if (ts.isVariableStatement(stmt)) {
      const arr = []
      for (const d of stmt.declarationList.declarations) bindingNameNodes(d.name, arr)
      for (const n of arr) names.set(n.text, n)
    }
  }
  return { names, sf }
}

const exportMap = new Map() // file -> Map(name -> declNode|null)
for (const rel of codeFiles.filter((f) => isUnderRoots(f))) {
  const text = readText(rel)
  exportMap.set(rel, collectExports(rel, text).names)
}

const usedExports = new Set() // "file#name"
const namespaceUsed = new Set() // file
const importedFiles = new Set()
const globPatterns = []

function markModuleAllUsed(rel) {
  if (!rel) return
  namespaceUsed.add(rel)
  importedFiles.add(rel)
}

for (const rel of codeFiles) {
  const text = readText(rel)
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, scriptKind(rel))
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveModule(rel, node.moduleSpecifier.text)
      if (target) {
        importedFiles.add(target)
        const clause = node.importClause
        if (clause?.name) usedExports.add(`${target}#default`)
        if (clause?.namedBindings) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const importedName = (el.propertyName ?? el.name).text
              usedExports.add(`${target}#${importedName}`)
            }
          } else if (ts.isNamespaceImport(clause.namedBindings)) {
            markModuleAllUsed(target)
          }
        }
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const target = resolveModule(rel, node.moduleSpecifier.text)
      if (target) {
        importedFiles.add(target)
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const el of node.exportClause.elements) {
            const importedName = (el.propertyName ?? el.name).text
            usedExports.add(`${target}#${importedName}`)
          }
        } else {
          markModuleAllUsed(target)
        }
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      const target = resolveModule(rel, node.argument.literal.text)
      if (target) {
        importedFiles.add(target)
        if (node.qualifier && ts.isIdentifier(node.qualifier)) usedExports.add(`${target}#${node.qualifier.text}`)
        else markModuleAllUsed(target)
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && node.moduleReference.expression && ts.isStringLiteral(node.moduleReference.expression)) {
      const target = resolveModule(rel, node.moduleReference.expression.text)
      if (target) markModuleAllUsed(target)
    } else if (ts.isCallExpression(node)) {
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require'
      if ((isDynamic || isRequire) && node.arguments.length >= 1 && ts.isStringLiteral(node.arguments[0])) {
        const target = resolveModule(rel, node.arguments[0].text)
        if (target) markModuleAllUsed(target)
      }
      if (ts.isPropertyAccessExpression(node.expression) && ts.isMetaProperty(node.expression.expression) && node.expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword && ts.isIdentifier(node.expression.name) && node.expression.name.text === 'glob') {
        for (const arg of node.arguments) {
          if (ts.isStringLiteral(arg)) globPatterns.push({ from: rel, pattern: arg.text })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
}

function resolveGlobMatches(fromRel, pattern) {
  if (!pattern.startsWith('.') || pattern.startsWith('!')) return []
  const clean = pattern.split('?')[0].split('#')[0]
  const base = path.posix.dirname(fromRel)
  const normalized = path.posix.normalize(path.posix.join(base, clean))
  const re = globToRegExp(normalized)
  return sourceFiles.filter((candidate) => re.test(candidate))
}

for (const { from, pattern } of globPatterns) {
  for (const rel of resolveGlobMatches(from, pattern)) markModuleAllUsed(rel)
}

const publicApi = config.publicApi ?? []
const exemptExports = config.exemptExports ?? []

const unusedExports = []
for (const [rel, namesMap] of exportMap) {
  if (matchesAny(rel, publicApi)) continue
  for (const name of [...namesMap.keys()].sort()) {
    const key = `${rel}#${name}`
    if (usedExports.has(key) || namespaceUsed.has(rel)) continue
    const exempt = exemptExports.some((e) => {
      const nameOk = e.name
        ? e.name === name
        : Array.isArray(e.names)
          ? e.names.includes(name)
          : e.namePattern
            ? new RegExp(e.namePattern).test(name)
            : false
      const fileOk = e.file ? e.file === rel : e.filePattern ? new RegExp(e.filePattern).test(rel) : false
      return nameOk && fileOk
    })
    if (exempt) continue
    unusedExports.push(key)
  }
}

const baselineUnused = new Set(config.baseline?.unusedExports ?? [])
const baselineOrphan = new Set(config.baseline?.orphanFiles ?? [])
const newUnused = unusedExports.filter((k) => !baselineUnused.has(k))

// Orphan files: only the import graph, entry files, and explicit config exemptions count.
const entryFiles = config.entryFiles ?? []
const orphanCandidates = sourceFiles.filter((rel) => ORPHAN_EXTS.has(path.extname(rel)) && !matchesAny(rel, publicApi) && !matchesAny(rel, entryFiles))
const orphanFindings = orphanCandidates.filter((rel) => !importedFiles.has(rel))
const newOrphans = orphanFindings.filter((r) => !baselineOrphan.has(r))

const result = {
  ok: newUnused.length === 0 && newOrphans.length === 0,
  unusedExports: { all: unusedExports, new: newUnused },
  orphanFiles: { all: orphanFindings, new: newOrphans },
}
if (opts.json) {
  console.log(JSON.stringify(result, null, 2))
} else if (result.ok) {
  console.log(`dead-code gate OK (baseline: ${baselineUnused.size} unused exports, ${baselineOrphan.size} orphan files)`)
} else {
  console.error('dead-code gate FAILED: new unused exports / orphan files detected')
  for (const k of newUnused) console.error(`  unused export: ${k}`)
  for (const f of newOrphans) console.error(`  orphan file:   ${f}`)
  console.error('Remove the dead code or, if it is an intentional public/dynamic entry, add it to scripts/dead-code-gate.config.json (publicApi/exemptExports/entryFiles).')
}
process.exit(result.ok ? 0 : 1)
