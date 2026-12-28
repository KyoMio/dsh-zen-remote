import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

test('lib/client.js externals stay within the DSH allowlist', () => {
  const clientJs = join(root, 'lib', 'client.js')
  const ALLOWED = [
    'react',
    'react/jsx-runtime',
    '@deepseek-ai/dsh-client-ui-primitives',
    '@deepseek-ai/dsh-client-ui-slots',
  ]

  const specifiers = new Set()
  const source = readFileSync(clientJs, 'utf8')
  for (const match of source.matchAll(/require\((['"])([^'"]+)\1\)/g)) {
    const specifier = match[2]
    if (specifier.startsWith('.')) continue
    specifiers.add(specifier)
  }

  const extra = [...specifiers].filter((specifier) => !ALLOWED.includes(specifier))
  assert.deepEqual(
    extra,
    [],
    `lib/client.js requires packages outside the allowlist: ${extra.join(', ')}`,
  )
})

test('host runtime entries do not shadow @deepseek-ai/* or retain banned packages', () => {
  const pluginNodeModules = join(root, 'node_modules')
  const SHADOW_ALLOWED = ['@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-session']
  const BANNED_PACKAGES = ['@deepseek-ai/dsh-client-runtime', '@deepseek-ai/dsh-host-apiproxy']
  const HOST_ENTRY_FILES = ['dsh-push.mjs', 'lan-gate.mjs', 'lib/index.js', 'lib/share-export.js', 'lib/fingerprint.js']
  const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](@deepseek-ai\/[^'"\s]+)['"]/g
  const packageNameOf = (specifier) => specifier.split('/').slice(0, 2).join('/')
  const insidePluginNodeModules = (resolved) => resolved.startsWith(pluginNodeModules + sep)

  const found = new Map()
  for (const file of HOST_ENTRY_FILES) {
    const filePath = join(root, file)
    assert.ok(existsSync(filePath), `host entry file is missing: ${file}`)
    for (const [, specifier] of readFileSync(filePath, 'utf8').matchAll(IMPORT_SPECIFIER)) {
      const name = packageNameOf(specifier)
      if (!found.has(name)) found.set(name, [])
      if (!found.get(name).includes(file)) found.get(name).push(file)
    }
  }

  const failures = []
  for (const packageName of BANNED_PACKAGES) {
    if (existsSync(join(pluginNodeModules, ...packageName.split('/')))) {
      failures.push(`${packageName} must not exist inside plugin node_modules`)
    }
  }

  for (const [packageName, files] of found) {
    let resolved
    try {
      resolved = require.resolve(packageName)
    } catch (error) {
      if (error?.code === 'MODULE_NOT_FOUND') continue
      assert.match(
        error?.code ?? '',
        /^ERR_(PACKAGE_PATH_NOT_EXPORTED|INVALID_PACKAGE_TARGET)$/,
        `unexpected error resolving ${packageName}: ${error?.message}`,
      )
      if (!existsSync(join(pluginNodeModules, ...packageName.split('/')))) continue
      resolved = join(pluginNodeModules, ...packageName.split('/'))
    }
    if (!insidePluginNodeModules(resolved) && !existsSync(join(pluginNodeModules, ...packageName.split('/')))) {
      continue
    }
    if (SHADOW_ALLOWED.includes(packageName)) continue
    failures.push(`${packageName} in plugin node_modules (imported by ${files.join(', ')}) at ${resolved}`)
  }

  assert.deepEqual(failures, [], `host shadow failures:\n  ${failures.join('\n  ')}`)
})

test('upload-limits stays single-sourced across docs, nginx snippet, and repo constants', async () => {
  const limits = await import(pathToFileURL(join(root, 'lib', 'upload-limits.js')).href)
  const capMib = limits.MAX_UPLOAD_BYTES / (1024 * 1024)
  const failures = []

  const DOCS = ['docs/remote-access.md', 'docs/remote-access.en.md']
  for (const file of DOCS) {
    const row = readFileSync(join(root, file), 'utf8')
      .split('\n')
      .find((line) => /^\|\s*`\/v1\/upload`\s*\|/.test(line))
    if (row === undefined) {
      failures.push(`${file}: no \`/v1/upload\` table row found`)
      continue
    }
    const mibs = [...row.matchAll(/(\d+(?:\.\d+)?)\s*MiB/g)].map((match) => Number(match[1]))
    if (mibs.length === 0) {
      failures.push(`${file}: the \`/v1/upload\` row states no MiB cap`)
      continue
    }
    for (const mib of mibs) {
      if (mib !== capMib) failures.push(`${file}: \`/v1/upload\` row says ${mib} MiB, expected ${capMib} MiB`)
    }
  }

  const NGINX_CAP = /client_max_body_size\s+(\d+)m\s*;/g
  const nginxCapsOf = (text) => [...text.matchAll(NGINX_CAP)].map((match) => Number(match[1]))

  const { nginxSnippet } = await import(pathToFileURL(join(root, 'lib', 'wizard', 'proxy-snippets.js')).href)
  const snippet = nginxSnippet({ domain: 'dsh.example.com', upstreamHost: '127.0.0.1', upstreamPort: 4088 })
  if (!snippet.ok) {
    failures.push('wizard nginxSnippet refused a valid input')
  } else {
    const caps = nginxCapsOf(snippet.text)
    if (caps.length === 0) failures.push('wizard nginx snippet: no `client_max_body_size` found')
    for (const cap of caps) {
      if (cap < capMib) failures.push(`wizard nginx snippet: client_max_body_size ${cap}m < ${capMib}m`)
    }
  }

  for (const file of DOCS) {
    const caps = nginxCapsOf(readFileSync(join(root, file), 'utf8'))
    if (file === 'docs/remote-access.md' && caps.length === 0) {
      failures.push(`${file}: no nginx \`client_max_body_size\` example found`)
    }
    for (const cap of caps) {
      if (cap < capMib) failures.push(`${file}: client_max_body_size ${cap}m < ${capMib}m`)
    }
  }

  const LIMIT_VALUES = Object.entries({
    MAX_UPLOAD_BYTES: limits.MAX_UPLOAD_BYTES,
    DEFAULT_MAX_UPLOAD_BYTES: limits.DEFAULT_MAX_UPLOAD_BYTES,
    MAX_INVOKE_BODY_BYTES: limits.MAX_INVOKE_BODY_BYTES,
  })
  const GUARDED = 'src/upload-limits.ts'
  const SKIP_DIRS = new Set(['node_modules', 'lib', 'dist'])
  const SCAN_EXT = /\.(ts|mts|cts|js|mjs|cjs)$/

  const files = []
  const walk = (dir) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full)
      } else if (SCAN_EXT.test(entry.name)) {
        files.push(full)
      }
    }
  }
  walk(join(root, 'src'))
  walk(join(root, 'test'))
  walk(join(root, 'scripts'))
  walk(join(root, 'pwa'))
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && SCAN_EXT.test(entry.name)) files.push(join(root, entry.name))
  }

  for (const full of files) {
    const rel = relative(root, full).split('\\').join('/')
    if (rel === GUARDED) continue
    const text = readFileSync(full, 'utf8')
    for (const [name, bytes] of LIMIT_VALUES) {
      const mib = bytes / (1024 * 1024)
      const defines = new RegExp(
        `\\b(?:const|let|var)\\s+[A-Za-z_$][\\w$]*\\s*(?::[^=\\n]+)?=\\s*${mib}\\s*\\*\\s*1024\\s*\\*\\s*1024\\b`,
      )
      if (defines.test(text)) {
        failures.push(`${rel}: defines a ${mib} MiB upload-limit literal — import ${name} from src/upload-limits.ts`)
      }
    }
  }

  assert.deepEqual(failures, [], `upload-limits drift:\n  ${failures.join('\n  ')}`)
})

test('Task 6: gatewayVersion sync, release-check gating, and publish.yml gateway tag guard', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const gwPkg = JSON.parse(readFileSync(join(root, 'gateway-server', 'package.json'), 'utf8'))
  assert.match(gwPkg.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'gateway-server/package.json#version must be a valid semver')
  assert.equal(pkg.gatewayVersion, gwPkg.version, 'root package.json#gatewayVersion must match gateway-server')

  const syncScript = readFileSync(join(root, 'scripts', 'sync-doc-version.mjs'), 'utf8')
  assert.match(syncScript, /--release-check/, 'sync-doc-version must gate warnings behind --release-check / npm version')

  const publishYml = readFileSync(join(root, '.github', 'workflows', 'publish.yml'), 'utf8')
  const guardIdx = publishYml.indexOf('gateway-v')
  const publishIdx = publishYml.indexOf('pnpm publish')
  assert.ok(guardIdx !== -1 && publishIdx !== -1 && guardIdx < publishIdx,
    'publish.yml must check gateway-v<gatewayVersion> before pnpm publish')
  assert.match(publishYml, /git rev-parse[^\n]*refs\/tags\//,
    'publish.yml must verify refs/tags/ for gateway tag guard')
})

test('sync-doc-version catches and repairs drifted DSH badge and docs dependency version', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zr-sync-doc-'))
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'dsh-zen-remote',
      version: '3.2.0',
      engines: { dsh: '>=0.2.1-alpha.2 <0.6.0-0' },
      peerDependencies: { '@deepseek-ai/dsh-session': '^0.2.1-alpha.1 || ^0.5.0-rc.2 || ^0.4.0-alpha.1' },
    }, null, 2) + '\n')
    const staleReadme = '<img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.0--alpha.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 to 0.4.0-alpha.1">\n'
    const staleDoc = '"dsh-zen-remote": "^3.1.7"\n'
    writeFileSync(join(dir, 'README.md'), staleReadme)
    writeFileSync(join(dir, 'README.zh-CN.md'), staleReadme)
    writeFileSync(join(dir, 'docs', 'remote-access.en.md'), staleDoc)
    writeFileSync(join(dir, 'docs', 'remote-access.md'), staleDoc)

    const scriptPath = join(root, 'scripts', 'sync-doc-version.mjs')
    const checkBefore = spawnSync(process.execPath, [scriptPath, '--check'], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.notEqual(checkBefore.status, 0, '--check must fail when DSH badge or docs dep version drifted')

    const syncRun = spawnSync(process.execPath, [scriptPath], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.equal(syncRun.status, 0, syncRun.stderr || syncRun.stdout)

    for (const file of ['README.md', 'README.zh-CN.md']) {
      const text = readFileSync(join(dir, file), 'utf8')
      assert.match(text, /DeepSeek%20Harness-0\.2\.1%20%E2%80%93%200\.5\.0--rc\.2-4D6BFE\?style=flat-square/)
      assert.match(text, /alt="DeepSeek Harness 0\.2\.1 to 0\.5\.0-rc\.2"/)
    }
    for (const file of ['docs/remote-access.en.md', 'docs/remote-access.md']) {
      assert.equal(readFileSync(join(dir, file), 'utf8'), '"dsh-zen-remote": "^3.2.0"\n')
    }

    const checkAfter = spawnSync(process.execPath, [scriptPath, '--check'], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.equal(checkAfter.status, 0, checkAfter.stderr || checkAfter.stdout)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync-doc-version syncs compat-window.json to src/compat-window-defaults.ts and rejects malformed manifests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zr-sync-compat-'))
  try {
    mkdirSync(join(dir, 'docs'), { recursive: true })
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: 'dsh-zen-remote',
      version: '3.2.0',
      engines: { dsh: '>=0.2.1-alpha.2 <0.6.0-0' },
      peerDependencies: { '@deepseek-ai/dsh-session': '^0.2.1-alpha.2 || ^0.4.0-rc.1' },
    }, null, 2) + '\n')
    const readme = '<img src="https://img.shields.io/badge/DeepSeek%20Harness-0.2.1%20%E2%80%93%200.4.0--rc.1-4D6BFE?style=flat-square" alt="DeepSeek Harness 0.2.1 to 0.4.0-rc.1">\n'
    const doc = '"dsh-zen-remote": "^3.2.0"\n'
    writeFileSync(join(dir, 'README.md'), readme)
    writeFileSync(join(dir, 'README.zh-CN.md'), readme)
    writeFileSync(join(dir, 'docs', 'remote-access.en.md'), doc)
    writeFileSync(join(dir, 'docs', 'remote-access.md'), doc)
    writeFileSync(join(dir, 'compat-window.json'), JSON.stringify({
      dsh: {
        minSupported: '0.2.1-alpha.2',
        sunsetBefore: '0.3.0',
        nextMinSupported: '0.3.0',
        nextMinTrigger: '0.6.0-rc',
      },
      adapters: {
        'z-second-adapter': {
          minSupported: '1.0.0',
          sunsetBefore: '1.2.0',
          nextMinSupported: '1.2.0',
          nextMinTrigger: '0.6.0-rc',
        },
        'dsh-better-sidebar': {
          minSupported: '0.25.0',
          sunsetBefore: '0.34.0',
          nextMinSupported: '0.34.0',
          nextMinTrigger: '0.6.0-rc',
        },
      },
    }, null, 2) + '\n')
    writeFileSync(join(dir, 'src', 'compat-window-defaults.ts'), 'export const COMPAT_WINDOW_DEFAULTS = {} as const\n')

    const scriptPath = join(root, 'scripts', 'sync-doc-version.mjs')
    const checkDrift = spawnSync(process.execPath, [scriptPath, '--check'], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.notEqual(checkDrift.status, 0, '--check must fail when src/compat-window-defaults.ts drifted')
    assert.match(checkDrift.stderr, /src\/compat-window-defaults\.ts/)

    const syncRun = spawnSync(process.execPath, [scriptPath], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.equal(syncRun.status, 0, syncRun.stderr || syncRun.stdout)

    const generated = readFileSync(join(dir, 'src', 'compat-window-defaults.ts'), 'utf8')
    assert.match(generated, /Auto-generated from compat-window\.json/)
    assert.match(generated, /adapters:\s*\{/)
    assert.doesNotMatch(generated, /\bbetterSidebar\b/)
    assert.match(generated, /nextMinTrigger: '0\.6\.0-rc'/)
    assert.match(generated, /'dsh-better-sidebar':\s*\{\s*plugin: 'dsh-better-sidebar'/)
    assert.match(generated, /'z-second-adapter':\s*\{\s*plugin: 'z-second-adapter'/)
    assert.ok(
      generated.indexOf("'dsh-better-sidebar':") < generated.indexOf("'z-second-adapter':"),
      'adapters in src/compat-window-defaults.ts must be lexicographically sorted',
    )

    const checkClean = spawnSync(process.execPath, [scriptPath, '--check'], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    assert.equal(checkClean.status, 0, checkClean.stderr || checkClean.stdout)

    const runSync = (args = []) => spawnSync(process.execPath, [scriptPath, ...args], {
      env: { ...process.env, ZR_SYNC_ROOT: dir },
      encoding: 'utf8',
    })
    const validWindow = {
      minSupported: '1.0.0',
      sunsetBefore: '1.2.0',
      nextMinSupported: '1.2.0',
      nextMinTrigger: '0.6.0-rc',
    }
    const validDsh = {
      minSupported: '0.2.1-alpha.2',
      sunsetBefore: '0.3.0',
      nextMinSupported: '0.3.0',
      nextMinTrigger: '0.6.0-rc',
    }

    writeFileSync(join(dir, 'compat-window.json'), JSON.stringify({ dsh: { minSupported: '' }, adapters: {} }))
    const syncMalformed = runSync()
    assert.notEqual(syncMalformed.status, 0, 'malformed compat-window.json must fail normal sync')
    assert.match(syncMalformed.stderr, /compat-window\.json: dsh\./)

    writeFileSync(join(dir, 'compat-window.json'), JSON.stringify({
      dsh: validDsh,
      adapters: { ' ': validWindow },
    }))
    const syncBadAdapterKey = runSync()
    assert.notEqual(syncBadAdapterKey.status, 0, 'blank adapter key must fail normal sync (not merely --check drift)')
    assert.match(syncBadAdapterKey.stderr, /adapters key " " must be a non-empty trimmed plugin id/)

    // M2: env var collision checks (canonical, cross-field, DSH reserved, legacy-to-canonical, empty slug)
    const collisionCases = [
      {
        label: 'scoped vs unscoped canonical collision',
        adapters: { 'dsh-better-sidebar': validWindow, '@dsh/better-sidebar': validWindow },
        pattern: /env var collision on ZR_COMPAT_ADAPTER_DSH_BETTER_SIDEBAR_MIN/,
      },
      {
        label: 'cross-field NEXT_MIN vs MIN collision',
        adapters: { 'dsh-notes': validWindow, 'dsh-notes-next': validWindow },
        pattern: /env var collision on ZR_COMPAT_ADAPTER_DSH_NOTES_NEXT_MIN/,
      },
      {
        label: 'legacy dsh- short name collides with reserved DSH env var',
        adapters: { 'dsh-dsh': validWindow },
        pattern: /env var collision on ZR_COMPAT_DSH_MIN/,
      },
      {
        label: 'legacy dsh- short name collides with canonical adapter env var',
        adapters: { 'dsh-adapter-foo': validWindow, foo: validWindow },
        pattern: /env var collision on ZR_COMPAT_ADAPTER_FOO_MIN/,
      },
      {
        label: 'punctuation-only plugin id produces empty env slug',
        adapters: { '---': validWindow },
        pattern: /produces an empty env var slug/,
      },
    ]
    for (const { label, adapters, pattern } of collisionCases) {
      writeFileSync(join(dir, 'compat-window.json'), JSON.stringify({ dsh: validDsh, adapters }))
      const res = runSync()
      assert.notEqual(res.status, 0, `${label}: normal sync must fail`)
      assert.match(res.stderr, pattern, `${label}: stderr must identify the collision`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
