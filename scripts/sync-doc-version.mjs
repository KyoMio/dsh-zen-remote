import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = process.env.ZR_SYNC_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..')
const rootPkgPath = join(root, 'package.json')
const rootPkgRaw = readFileSync(rootPkgPath, 'utf8')
const rootPkg = JSON.parse(rootPkgRaw)
const version = rootPkg.version
const checkOnly = process.argv.includes('--check')

const missing = []
const drifted = []

function parseSemver(raw) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(raw)
  if (!m) return null
  return {
    raw,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [],
  }
}

function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] - b[key]
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1
  if (b.pre.length === 0) return -1
  const len = Math.max(a.pre.length, b.pre.length)
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return -1
    if (i >= b.pre.length) return 1
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x - y
    if (typeof x === 'number') return -1
    if (typeof y === 'number') return 1
    return x < y ? -1 : 1
  }
  return 0
}

function resolveDshSupportRange(pkg) {
  const dshEngine = typeof pkg.engines?.dsh === 'string' ? pkg.engines.dsh : ''
  const minMatch = />=(\d+\.\d+\.\d+)/.exec(dshEngine)
  const peerRange = typeof pkg.peerDependencies?.['@deepseek-ai/dsh-session'] === 'string'
    ? pkg.peerDependencies['@deepseek-ai/dsh-session']
    : ''
  const parsedPeers = peerRange
    .split('||')
    .map((part) => parseSemver(part.trim().replace(/^[\^~>=<=\s]+/, '')))
    .filter(Boolean)
    .sort(compareSemver)
  const maxPeer = parsedPeers.at(-1)?.raw ?? ''
  if (!minMatch || !maxPeer) return null
  return { min: minMatch[1], max: maxPeer }
}

const gatewayPkgPath = join(root, 'gateway-server', 'package.json')
let nextRootPkgRaw = null

if (existsSync(gatewayPkgPath)) {
  const gatewayPkg = JSON.parse(readFileSync(gatewayPkgPath, 'utf8'))
  const gwVersion = typeof gatewayPkg.version === 'string' ? gatewayPkg.version.trim() : ''
  if (!gwVersion) {
    missing.push('gateway-server/package.json: version field is missing or empty')
  } else {
    if (rootPkg.gatewayVersion !== gwVersion) {
      drifted.push(`package.json: gatewayVersion (${rootPkg.gatewayVersion ?? '<missing>'}) -> ${gwVersion}`)
      const updated = {}
      let inserted = false
      for (const [k, v] of Object.entries(rootPkg)) {
        if (k === 'gatewayVersion') {
          updated[k] = gwVersion
          inserted = true
        } else {
          updated[k] = v
          if (k === 'version' && !('gatewayVersion' in rootPkg)) {
            updated.gatewayVersion = gwVersion
            inserted = true
          }
        }
      }
      if (!inserted) updated.gatewayVersion = gwVersion
      const trailingNl = rootPkgRaw.endsWith('\n') ? '\n' : ''
      nextRootPkgRaw = JSON.stringify(updated, null, 2) + trailingNl
    }

    const releaseCheck = process.argv.includes('--release-check') || process.env.npm_lifecycle_event === 'version'
    if (releaseCheck) {
      const inRepo = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: root, encoding: 'utf8' })
      if (inRepo.status === 0) {
        const tagName = `gateway-v${gwVersion}`
        const tagCheck = spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/tags/${tagName}`], {
          cwd: root,
          encoding: 'utf8',
        })
        if (tagCheck.status !== 0) {
          console.warn(
            `\x1b[33msync-doc-version: WARNING — tag ${tagName} does not exist locally yet (gateway-server/package.json#version is ${gwVersion}). Tag and push ${tagName} before cutting a main plugin release.\x1b[0m`,
          )
        } else {
          const revCount = spawnSync('git', ['rev-list', '--count', `${tagName}..HEAD`, '--', 'gateway-server/src'], {
            cwd: root,
            encoding: 'utf8',
          })
          const count = Number.parseInt((revCount.stdout || '').trim(), 10)
          if (revCount.status === 0 && Number.isFinite(count) && count > 0) {
            console.warn(
              `\x1b[33msync-doc-version: WARNING — gateway-server/src has ${count} commit(s) since tag ${tagName}, but gateway-server/package.json#version is still ${gwVersion}. Consider bumping gateway-server version.\x1b[0m`,
            )
          }
        }
      }
    }
  }
}

const COMPAT_WINDOW_FIELDS = ['minSupported', 'sunsetBefore', 'nextMinSupported', 'nextMinTrigger']
const COMPAT_TRIGGER_RE = /^[\x21-\x7e]+$/u

function tsSingleQuote(value) {
  return `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`
}

function readCompatWindowSection(section, label) {
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    missing.push(`compat-window.json: ${label} must be an object`)
    return null
  }
  const out = {}
  let ok = true
  for (const field of COMPAT_WINDOW_FIELDS) {
    const raw = section[field]
    if (typeof raw !== 'string' || raw.trim() === '') {
      missing.push(`compat-window.json: ${label}.${field} must be a non-empty string`)
      ok = false
      continue
    }
    const trimmed = raw.trim()
    if (field === 'nextMinTrigger') {
      if (trimmed.length > 32 || !COMPAT_TRIGGER_RE.test(trimmed)) {
        missing.push(`compat-window.json: ${label}.${field} must be printable ASCII (<= 32 chars)`)
        ok = false
        continue
      }
    } else if (!parseSemver(trimmed)) {
      missing.push(`compat-window.json: ${label}.${field} must be valid semver (${JSON.stringify(raw)})`)
      ok = false
      continue
    }
    out[field] = trimmed
  }
  return ok ? out : null
}

function renderCompatWindowDefaults(dsh, adapters) {
  const lines = [
    '// Auto-generated from compat-window.json by scripts/sync-doc-version.mjs. Do not edit manually.',
    'export const COMPAT_WINDOW_DEFAULTS = {',
    '  dsh: {',
    `    minSupported: ${tsSingleQuote(dsh.minSupported)},`,
    `    sunsetBefore: ${tsSingleQuote(dsh.sunsetBefore)},`,
    `    nextMinSupported: ${tsSingleQuote(dsh.nextMinSupported)},`,
    `    nextMinTrigger: ${tsSingleQuote(dsh.nextMinTrigger)},`,
    '  },',
  ]
  if (adapters.length === 0) {
    lines.push('  adapters: {},')
  } else {
    lines.push('  adapters: {')
    for (const [plugin, windowPolicy] of adapters) {
      lines.push(
        `    ${tsSingleQuote(plugin)}: {`,
        `      plugin: ${tsSingleQuote(plugin)},`,
        `      minSupported: ${tsSingleQuote(windowPolicy.minSupported)},`,
        `      sunsetBefore: ${tsSingleQuote(windowPolicy.sunsetBefore)},`,
        `      nextMinSupported: ${tsSingleQuote(windowPolicy.nextMinSupported)},`,
        `      nextMinTrigger: ${tsSingleQuote(windowPolicy.nextMinTrigger)},`,
        '    },',
      )
    }
    lines.push('  },')
  }
  lines.push('} as const', '')
  return lines.join('\n')
}

const compatWindowPath = join(root, 'compat-window.json')
let nextCompatDefaults = null
const compatDefaultsRel = 'src/compat-window-defaults.ts'
if (existsSync(compatWindowPath)) {
  let compatManifest = null
  try {
    compatManifest = JSON.parse(readFileSync(compatWindowPath, 'utf8'))
  } catch (error) {
    missing.push(`compat-window.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`)
  }
  if (compatManifest !== null) {
    const dshWindow = readCompatWindowSection(compatManifest?.dsh, 'dsh')
    const rawAdapters = compatManifest?.adapters
    let adapterEntries = null
    if (!rawAdapters || typeof rawAdapters !== 'object' || Array.isArray(rawAdapters)) {
      missing.push('compat-window.json: adapters must be an object')
    } else {
      const sortedPlugins = Object.keys(rawAdapters).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      const parsed = []
      let adaptersOk = true
      for (const plugin of sortedPlugins) {
        const trimmedPlugin = plugin.trim()
        if (trimmedPlugin === '' || trimmedPlugin !== plugin) {
          missing.push(`compat-window.json: adapters key ${JSON.stringify(plugin)} must be a non-empty trimmed plugin id`)
          adaptersOk = false
          continue
        }
        const section = readCompatWindowSection(rawAdapters[plugin], `adapters[${JSON.stringify(plugin)}]`)
        if (section === null) {
          adaptersOk = false
          continue
        }
        parsed.push([plugin, section])
      }
      if (adaptersOk) {
        adapterEntries = parsed
      }
    }
    if (dshWindow && adapterEntries !== null) {
      const rendered = renderCompatWindowDefaults(dshWindow, adapterEntries)
      const defaultsPath = join(root, compatDefaultsRel)
      const before = existsSync(defaultsPath) ? readFileSync(defaultsPath, 'utf8') : ''
      if (before !== rendered) {
        drifted.push(`${compatDefaultsRel}: out of sync with compat-window.json`)
        nextCompatDefaults = rendered
      }
    }
  }
}

const dshRange = resolveDshSupportRange(rootPkg)
if (!dshRange) {
  missing.push('package.json: engines.dsh or peerDependencies["@deepseek-ai/dsh-session"] missing or unparsable')
}

const targets = [
  ...['docs/remote-access.en.md', 'docs/remote-access.md'].map((file) => ({
    file,
    label: 'profile dependency example',
    pattern: /"dsh-zen-remote": "\^\d+\.\d+\.\d+"/,
    replace: `"dsh-zen-remote": "^${version}"`,
  })),
  ...(dshRange
    ? ['README.md', 'README.zh-CN.md'].flatMap((file) => [
        {
          file,
          label: 'DSH supported version badge URL',
          pattern: /https:\/\/img\.shields\.io\/badge\/DeepSeek%20Harness-[^"?]+-4D6BFE\?style=flat-square/,
          replace: `https://img.shields.io/badge/DeepSeek%20Harness-${dshRange.min}%20%E2%80%93%20${dshRange.max.replace(/-/g, '--')}-4D6BFE?style=flat-square`,
        },
        {
          file,
          label: 'DSH supported version badge alt',
          pattern: /alt="DeepSeek Harness [^"]+"/,
          replace: `alt="DeepSeek Harness ${dshRange.min} to ${dshRange.max}"`,
        },
      ])
    : []),
]

const edits = new Map()

for (const target of targets) {
  const path = join(root, target.file)
  const before = edits.get(target.file) ?? readFileSync(path, 'utf8')
  if (!target.pattern.test(before)) {
    missing.push(`${target.file}: ${target.label} (${target.pattern})`)
    continue
  }
  const after = before.replace(target.pattern, target.replace)
  if (after !== before) drifted.push(`${target.file}: ${target.label} -> ${target.replace}`)
  edits.set(target.file, after)
}

if (missing.length > 0) {
  console.error(`sync-doc-version: marker not found — the docs moved, update this script:\n  ${missing.join('\n  ')}`)
  process.exit(1)
}

if (checkOnly) {
  if (drifted.length === 0) {
    console.log(`sync-doc-version: docs & gatewayVersion already at ${version} / ${rootPkg.gatewayVersion ?? 'n/a'}`)
    process.exit(0)
  }
  console.error(`sync-doc-version: out of date (plugin ${version}):\n  ${drifted.join('\n  ')}`)
  process.exit(1)
}

if (nextRootPkgRaw !== null) writeFileSync(rootPkgPath, nextRootPkgRaw)
if (nextCompatDefaults !== null) {
  const defaultsPath = join(root, compatDefaultsRel)
  mkdirSync(dirname(defaultsPath), { recursive: true })
  writeFileSync(defaultsPath, nextCompatDefaults)
}
for (const [file, content] of edits) writeFileSync(join(root, file), content)
console.log(
  drifted.length === 0
    ? `sync-doc-version: docs & gatewayVersion already at ${version} / ${rootPkg.gatewayVersion ?? 'n/a'}`
    : `sync-doc-version: synced to ${version}\n  ${drifted.join('\n  ')}`,
)
