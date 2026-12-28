/* dsh-zen-remote · the adapters' PLUGGABILITY contract (PB-11)
 *
 * 用户硬要求：适配器整块移除后不影响其他功能。三项检查钉住它：
 *  ① 以空适配器数组跑一遍插件桥协作全链路——核心转发一个字节都不差；
 *  ② 静态扫描 src 下的全部 ts：`src/adapters/` 之外只有接线文件（src/index.ts）
 *     import `./adapters/index`，且任何文件都不得 import 适配器子目录——
 *     删目录的爆炸半径被钉在 `src/adapters/index.ts` 这一处注册表上；
 *  ③ tsconfig.json 不得硬编码适配器子目录文件，且删除适配器子目录并清空 ADAPTERS 后编译通过；
 *  ④ ADAPTERS 里每个适配器形状合法（versions 非空、路由可规范化）。
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const http = require('node:http')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')

const importLib = async (name) => import(pathToFileURL(path.join(__dirname, '..', 'lib', name)).href)

/** ② The static import scan. */
function scanAdapterImports() {
  const entries = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        entries.push(path.relative(SRC, full).split(path.sep).join('/'))
      }
    }
  }
  walk(SRC)
  const indexImporters = []
  const subdirImporters = []
  for (const file of entries) {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    // Both import shapes: the static `from '...'` and the dynamic
    // `import('...')` — an adapter pulled in dynamically would dodge the
    // delete-the-directory guarantee just as surely.
    const specs = [
      ...[...text.matchAll(/from\s+['"]([^'"]*(?:^|\/)adapters(?:\/[^'"]*)?)['"]/g)].map((match) => match[1]),
      ...[...text.matchAll(/import\(\s*['"]([^'"]*(?:^|\/)adapters(?:\/[^'"]*)?)['"]\s*\)/g)].map((match) => match[1]),
    ]
    for (const spec of specs) {
      if (/adapters\/index/.test(spec)) indexImporters.push(file)
      else if (/adapters\/types/.test(spec)) {
        // The author-face types module — adapter code and types.ts itself
        // only; a framework file importing it would drag the directory into
        // the delete blast radius. types.ts importing the CORE is fine (the
        // dependency arrow points the right way), and so is anything INSIDE
        // adapters/.
        if (file.startsWith('adapters/')) continue
        subdirImporters.push(`${file} -> ${spec} (types must only be imported from inside adapters/)`)
      } else subdirImporters.push(`${file} -> ${spec} (adapter subdirectories are importable from nowhere)`)
    }
  }
  return { indexImporters, subdirImporters }
}

test('PB-11 pluggable: the import scan — only the wiring sees the adapters directory', () => {
  const { indexImporters, subdirImporters } = scanAdapterImports()
  assert.deepEqual(
    indexImporters.filter((file) => file !== 'index.ts'),
    [],
    `only src/index.ts may import ./adapters/index — found: ${indexImporters.join(', ')}`,
  )
  assert.ok(indexImporters.includes('index.ts'), 'the wiring import exists (the array is actually consumed)')
  assert.deepEqual(subdirImporters, [], `no file may import an adapter subdirectory or the types outside adapters/ — found: ${subdirImporters.join(', ')}`)
  const indexText = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
  assert.ok(!indexText.includes('dsh-better-sidebar'), 'src/index.ts must not contain hardcoded dsh-better-sidebar references')
})

test('PB-11 pluggable: tsconfig.json lists no src/adapters/ subdirectory files', () => {
  const tsconfig = JSON.parse(fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8'))
  const includes = Array.isArray(tsconfig.include) ? tsconfig.include : []
  const adapterSubdirEntries = includes.filter((entry) => typeof entry === 'string' && /^src\/adapters\/[^/]+\//.test(entry))
  assert.deepEqual(
    adapterSubdirEntries,
    [],
    `tsconfig.json must not hardcode adapter subdirectory files — found: ${adapterSubdirEntries.join(', ')}`,
  )
})

test('PB-11 pluggable: compiling src/index.ts succeeds with ADAPTERS = [] and src/adapters/dsh-better-sidebar/ removed', () => {
  const configPath = path.join(ROOT, 'tsconfig.json')
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.ok(!configFile.error, 'tsconfig.json parses cleanly')
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT)
  assert.deepEqual(parsed.errors, [], 'tsconfig.json has no config errors')

  const adaptersIndexPath = path.resolve(SRC, 'adapters', 'index.ts')
  const removedDir = path.resolve(SRC, 'adapters', 'dsh-better-sidebar')
  const emptyAdaptersSource = "import type { BridgeAdapter } from './types.js'\nexport const ADAPTERS: readonly BridgeAdapter[] = []\n"
  const isRemovedPath = (fileName) => {
    const rel = path.relative(removedDir, path.resolve(fileName))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }

  const baseHost = ts.createCompilerHost(parsed.options)
  const host = {
    ...baseHost,
    fileExists: (fileName) => (isRemovedPath(fileName) ? false : baseHost.fileExists(fileName)),
    directoryExists: baseHost.directoryExists
      ? (dirName) => (isRemovedPath(dirName) ? false : baseHost.directoryExists(dirName))
      : undefined,
    readFile: (fileName) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === adaptersIndexPath) return emptyAdaptersSource
      return baseHost.readFile(fileName)
    },
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === adaptersIndexPath) {
        return ts.createSourceFile(fileName, emptyAdaptersSource, languageVersion)
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
  }

  const program = ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true }, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  const formatted = diagnostics.map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
    if (d.file && d.start !== undefined) {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
      return `${path.relative(ROOT, d.file.fileName)}:${line + 1}:${character + 1} - TS${d.code}: ${msg}`
    }
    return `TS${d.code}: ${msg}`
  })
  assert.deepEqual(formatted, [], `tsc --noEmit must succeed without src/adapters/dsh-better-sidebar/:\n${formatted.join('\n')}`)

  const loadedRemoved = program.getSourceFiles().filter((sf) => isRemovedPath(sf.fileName))
  assert.deepEqual(loadedRemoved, [], 'no files from src/adapters/dsh-better-sidebar/ should be loaded')
})

test('client adapter-rules pluggable: compiling client succeeds with CLIENT_ADAPTER_RULES = [] and dsh-better-sidebar.ts removed', () => {
  const configPath = path.join(ROOT, 'tsconfig.client.json')
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  assert.ok(!configFile.error, 'tsconfig.client.json parses cleanly')
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, ROOT)
  assert.deepEqual(parsed.errors, [], 'tsconfig.client.json has no config errors')

  const rulesIndexPath = path.resolve(SRC, 'client', 'adapter-rules', 'index.ts')
  const removedRulePath = path.resolve(SRC, 'client', 'adapter-rules', 'dsh-better-sidebar.ts')
  const emptyRulesSource = "import type { ClientAdapterRule } from './types.ts'\nexport const CLIENT_ADAPTER_RULES: readonly ClientAdapterRule[] = []\n"
  const isRemovedPath = (fileName) => path.resolve(fileName) === removedRulePath

  const baseHost = ts.createCompilerHost(parsed.options)
  const host = {
    ...baseHost,
    fileExists: (fileName) => (isRemovedPath(fileName) ? false : baseHost.fileExists(fileName)),
    readFile: (fileName) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === rulesIndexPath) return emptyRulesSource
      return baseHost.readFile(fileName)
    },
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      if (isRemovedPath(fileName)) return undefined
      if (path.resolve(fileName) === rulesIndexPath) {
        return ts.createSourceFile(fileName, emptyRulesSource, languageVersion)
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile)
    },
  }

  const rootNames = parsed.fileNames.filter((fileName) => !isRemovedPath(fileName))
  const program = ts.createProgram(rootNames, { ...parsed.options, noEmit: true }, host)
  const diagnostics = ts.getPreEmitDiagnostics(program)
  const formatted = diagnostics.map((d) => {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, '\n')
    if (d.file && d.start !== undefined) {
      const { line, character } = d.file.getLineAndCharacterOfPosition(d.start)
      return `${path.relative(ROOT, d.file.fileName)}:${line + 1}:${character + 1} - TS${d.code}: ${msg}`
    }
    return `TS${d.code}: ${msg}`
  })
  assert.deepEqual(formatted, [], `tsc -p tsconfig.client.json --noEmit must succeed without src/client/adapter-rules/dsh-better-sidebar.ts:\n${formatted.join('\n')}`)

  const loadedRemoved = program.getSourceFiles().filter((sf) => isRemovedPath(sf.fileName))
  assert.deepEqual(loadedRemoved, [], 'src/client/adapter-rules/dsh-better-sidebar.ts should not be loaded')
})

test('BS34-3: core client files stay generic with no hardcoded plugin literals', () => {
  const coreClientFiles = [
    'client/index.tsx',
    'client/effects/remote-session.ts',
    'client/remote-fetch.ts',
    'client-data/remote-status.ts',
    'client/styles/remote-session.css.ts',
    'client/locales.ts',
  ]
  const forbiddenLiterals = ['dsh-better-sidebar', '/sidebar/', 'clues']
  for (const rel of coreClientFiles) {
    const text = fs.readFileSync(path.join(SRC, rel), 'utf8')
    for (const forbidden of forbiddenLiterals) {
      assert.ok(!text.includes(forbidden), `src/${rel} must not contain ${JSON.stringify(forbidden)}`)
    }
  }
})

function scanClientAdapterRuleImports() {
  const entries = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        entries.push(path.relative(SRC, full).split(path.sep).join('/'))
      }
    }
  }
  walk(path.join(SRC, 'client'))
  walk(path.join(SRC, 'client-data'))
  const indexImporters = []
  const submoduleImporters = []
  for (const file of entries) {
    if (file.startsWith('client/adapter-rules/')) continue
    const text = fs.readFileSync(path.join(SRC, file), 'utf8')
    const specs = [
      ...[...text.matchAll(/from\s+['"]([^'"]*adapter-rules(?:\/[^'"]*)?)['"]/g)].map((m) => m[1]),
      ...[...text.matchAll(/import\(\s*['"]([^'"]*adapter-rules(?:\/[^'"]*)?)['"]\s*\)/g)].map((m) => m[1]),
    ]
    for (const spec of specs) {
      if (/adapter-rules\/index(?:\.[jt]s)?$/.test(spec)) {
        indexImporters.push(file)
      } else {
        submoduleImporters.push(`${file} -> ${spec}`)
      }
    }
  }
  return { indexImporters, submoduleImporters }
}

test('client adapter-rules pluggable: only src/client/index.tsx imports adapter-rules/index.ts and no core file imports submodules', () => {
  const { indexImporters, submoduleImporters } = scanClientAdapterRuleImports()
  assert.deepEqual(
    indexImporters.filter((file) => file !== 'client/index.tsx'),
    [],
    `only src/client/index.tsx may import adapter-rules/index.ts — found: ${indexImporters.join(', ')}`,
  )
  assert.ok(indexImporters.includes('client/index.tsx'), 'src/client/index.tsx must wire CLIENT_ADAPTER_RULES')
  assert.deepEqual(
    submoduleImporters,
    [],
    `no file outside src/client/adapter-rules/ may import adapter-rule submodules — found: ${submoduleImporters.join(', ')}`,
  )
})

test('client adapter-rules pluggable: empty adapterRules runs cleanly with core CSS only and no bridge stamps', async (t) => {
  const { installRemoteApiFetch, setRemoteSessionProbeForTests } = await import(
    '../src/client/remote-fetch.ts?' + Math.random()
  )
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { REMOTE_SESSION_CSS } = await import('../src/client/styles/remote-session.css.ts')

  const originalCalls = []
  const fetchHost = {
    location: { href: 'https://app.test/' },
    fetch: async (input, init) => {
      originalCalls.push({ input: String(input), init })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  setRemoteSessionProbeForTests(() => true)
  const uninstallFetch = installRemoteApiFetch(fetchHost, { adapterRules: [] })
  t.after(() => {
    uninstallFetch()
    setRemoteSessionProbeForTests(undefined)
  })

  await fetchHost.fetch('api/changes.summary?sessionId=zr~aaaa1111~s1&seq=1')
  assert.equal(originalCalls.length, 1)
  assert.equal(originalCalls[0].input, '/_dsh/zen-remote/client/http/changes.summary?sessionId=zr~aaaa1111~s1&seq=1')

  const attrs = new Map()
  const styleProps = new Map()
  const appendedStyles = []
  const root = {
    setAttribute: (name, value) => { attrs.set(name, String(value)) },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => { attrs.delete(name) },
    style: {
      setProperty: (name, value) => { styleProps.set(name, String(value)) },
      removeProperty: (name) => { styleProps.delete(name) },
    },
  }
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const createdWs = []
  class FakeWs extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      super()
      createdWs.push(String(url))
    }
  }
  globalThis.document = {
    documentElement: root,
    body: null,
    head: {
      appendChild: (tag) => { appendedStyles.push(tag) },
    },
    createElement: () => ({
      dataset: {},
      textContent: '',
      remove() {
        const idx = appendedStyles.indexOf(this)
        if (idx >= 0) appendedStyles.splice(idx, 1)
      },
    }),
    querySelectorAll: () => [],
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    WebSocket: FakeWs,
    location: { href: 'https://app.test/' },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => { effects.set(label, producer) },
    get: () => undefined,
    sessions: {
      list: {
        getSnapshot: () => ({ byId: { 'zr~aaaa1111~s1': { id: 'zr~aaaa1111~s1', retainedBy: { mainView: 1 } } } }),
        subscribe: () => () => {},
      },
    },
  }
  installRemoteSessionGuard(ctx, [])
  const disposes = []
  for (const producer of effects.values()) disposes.push(producer())
  t.after(() => {
    for (const dispose of disposes) dispose()
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
  })

  assert.equal(appendedStyles.length, 1, 'only core REMOTE_SESSION_CSS is injected')
  assert.equal(appendedStyles[0].textContent, REMOTE_SESSION_CSS)
  assert.equal(attrs.get('data-zr-remote-session'), '1')
  assert.deepEqual(
    [...attrs.keys()].filter((k) => k.startsWith('data-zr-bridge-')),
    [],
    'no plugin bridge attributes stamped when adapterRules is empty',
  )
  assert.equal(styleProps.size, 0, 'no unbridged note CSS variables set')
  assert.equal(globalThis.window.WebSocket, FakeWs, 'WebSocket is untouched when no wsMatchPath rules exist')
})

test('client adapter-rules pluggable: two concurrent mock adapters isolate stamps, notes, CSS, fetch blocks, and WS guards', async (t) => {
  const { installRemoteApiFetch, setRemoteSessionProbeForTests } = await import(
    '../src/client/remote-fetch.ts?' + Math.random()
  )
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts?' + Math.random())
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')

  const mockRuleAlpha = {
    plugin: 'mock-alpha',
    fetchBlockRules: [{
      matchPath: (p) => p.startsWith('/alpha/local/'),
      refusalBody: () => JSON.stringify({ ok: false, error: { code: 'alpha-blocked' } }),
      status: 503,
    }],
    wsMatchPath: (p) => p.startsWith('/alpha/ws/'),
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-alpha] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-alpha-note',
      zh: 'alpha 未桥接',
      en: 'alpha not bridged',
    },
  }
  const mockRuleBeta = {
    plugin: 'mock-beta',
    fetchBlockRules: [{
      matchPath: (p) => p.startsWith('/beta/local/'),
      refusalBody: () => JSON.stringify({ ok: false, error: { code: 'beta-blocked' } }),
      status: 503,
    }],
    wsMatchPath: (p) => p.startsWith('/beta/ws/'),
    remoteSessionCss: 'html[data-zr-remote-session="1"] [data-beta] { display: none; }',
    unbridgedNote: {
      cssVar: '--zr-beta-note',
      zh: 'beta 未桥接',
      en: 'beta not bridged',
    },
  }

  // 1) Fetch block rules from both adapters apply concurrently
  const fetchCalls = []
  const fetchHost = {
    location: { href: 'https://app.test/' },
    fetch: async (input) => {
      fetchCalls.push(String(input))
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }
  setRemoteSessionProbeForTests(() => true)
  const uninstallFetch = installRemoteApiFetch(fetchHost, { adapterRules: [mockRuleAlpha, mockRuleBeta] })
  t.after(() => {
    uninstallFetch()
    setRemoteSessionProbeForTests(undefined)
  })
  const alphaBlocked = await fetchHost.fetch('/alpha/local/data')
  assert.equal(alphaBlocked.status, 503)
  assert.equal((await alphaBlocked.json()).error.code, 'alpha-blocked')
  const betaBlocked = await fetchHost.fetch('/beta/local/data')
  assert.equal(betaBlocked.status, 503)
  assert.equal((await betaBlocked.json()).error.code, 'beta-blocked')
  assert.equal(fetchCalls.length, 0)

  // 2) Session guard: stamps, notes, CSS, and independent WebSocket blocking
  const attrs = new Map()
  const styleProps = new Map()
  const appendedStyles = []
  const root = {
    setAttribute: (name, value) => { attrs.set(name, String(value)) },
    getAttribute: (name) => attrs.get(name) ?? null,
    removeAttribute: (name) => { attrs.delete(name) },
    style: {
      setProperty: (name, value) => { styleProps.set(name, String(value)) },
      removeProperty: (name) => { styleProps.delete(name) },
    },
  }
  const constructedWs = []
  class FakeWs extends EventTarget {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3
    constructor(url) {
      super()
      this.url = String(url)
      constructedWs.push(this.url)
    }
  }
  const realFetch = globalThis.fetch
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
  globalThis.document = {
    documentElement: root,
    body: null,
    head: {
      appendChild: (tag) => { appendedStyles.push(tag) },
    },
    createElement: () => ({
      dataset: {},
      textContent: '',
      remove() {
        const idx = appendedStyles.indexOf(this)
        if (idx >= 0) appendedStyles.splice(idx, 1)
      },
    }),
    querySelectorAll: () => [],
    visibilityState: 'visible',
    addEventListener() {},
    removeEventListener() {},
  }
  globalThis.window = {
    WebSocket: FakeWs,
    location: { href: 'https://app.test/' },
  }
  // Server A bridges only mock-alpha; Server B bridges only mock-beta.
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      state: 'online',
      closed: {},
      bridgedPlugins: ['mock-alpha'],
      servers: {
        aaaa1111: { state: 'online', bridgedPlugins: ['mock-alpha'] },
        bbbb2222: { state: 'online', bridgedPlugins: ['mock-beta'] },
      },
    }),
  })

  const SESSION_A = 'zr~aaaa1111~s1'
  const SESSION_B = 'zr~bbbb2222~s2'
  const currentListeners = new Set()
  const uiSession = {
    current: {
      value: { key: SESSION_A },
      subscribe: (listener) => { currentListeners.add(listener); return () => { currentListeners.delete(listener) } },
    },
  }
  const effects = new Map()
  const ctx = {
    effect: (producer, label) => { effects.set(label, producer) },
    get: (name) => (name === 'uiSession' ? uiSession : undefined),
    sessions: {
      list: {
        getSnapshot: () => ({
          byId: {
            [SESSION_A]: { retainedBy: { mainView: 1 } },
            [SESSION_B]: { retainedBy: { mainView: 1 } },
          },
        }),
        subscribe: () => () => {},
      },
    },
  }
  installRemoteSessionGuard(ctx, [mockRuleAlpha, mockRuleBeta])
  const disposes = []
  for (const producer of effects.values()) disposes.push(producer())
  t.after(() => {
    for (const dispose of disposes) dispose()
    globalThis.fetch = realFetch
    if (prevDoc === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDoc)
    if (prevWin === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWin)
  })

  assert.equal(appendedStyles.length, 3, 'core CSS plus two adapter stylesheets are injected')
  assert.ok(appendedStyles.some((s) => s.textContent === mockRuleAlpha.remoteSessionCss))
  assert.ok(appendedStyles.some((s) => s.textContent === mockRuleBeta.remoteSessionCss))

  await getRemoteStatusStore().refresh()
  const alphaAttr = bridgeStampAttribute('mock-alpha')
  const betaAttr = bridgeStampAttribute('mock-beta')

  // On Server A: mock-alpha is bridged, mock-beta is unbridged.
  assert.equal(attrs.get(alphaAttr), '1')
  assert.equal(attrs.has(betaAttr), false)
  assert.equal(styleProps.has('--zr-alpha-note'), false)
  assert.equal(styleProps.has('--zr-beta-note'), true)

  new globalThis.window.WebSocket(`wss://app.test/alpha/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(constructedWs.length, 1, 'bridged mock-alpha WS connects')
  new globalThis.window.WebSocket(`wss://app.test/beta/ws/watch?sessionId=${SESSION_A}`)
  assert.equal(constructedWs.length, 1, 'unbridged mock-beta WS is blocked')

  // Switch to Server B: mock-alpha becomes unbridged, mock-beta becomes bridged.
  uiSession.current.value = { key: SESSION_B }
  for (const listener of currentListeners) listener()
  assert.equal(attrs.has(alphaAttr), false)
  assert.equal(attrs.get(betaAttr), '1')
  assert.equal(styleProps.has('--zr-alpha-note'), true)
  assert.equal(styleProps.has('--zr-beta-note'), false)

  new globalThis.window.WebSocket(`wss://app.test/alpha/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(constructedWs.length, 1, 'unbridged mock-alpha WS on Server B is blocked')
  new globalThis.window.WebSocket(`wss://app.test/beta/ws/watch?sessionId=${SESSION_B}`)
  assert.equal(constructedWs.length, 2, 'bridged mock-beta WS on Server B connects')
})

test('client adapter-rules validation: rejects duplicate plugin, duplicate stamp, and duplicate note cssVar', async () => {
  const { assertValidClientAdapterRules } = await import('../src/client/adapter-rules/index.ts')
  assert.throws(
    () => assertValidClientAdapterRules([{ plugin: 'dup-plugin' }, { plugin: 'dup-plugin' }]),
    /duplicate plugin "dup-plugin"/,
  )
  assert.throws(
    () => assertValidClientAdapterRules(
      [{ plugin: 'alpha' }, { plugin: 'beta' }],
      () => 'data-zr-bridge-same',
    ),
    /both stamp data-zr-bridge-same/,
  )
  assert.throws(
    () => assertValidClientAdapterRules([
      { plugin: 'alpha', unbridgedNote: { cssVar: '--zr-shared', messageKey: 'a' } },
      { plugin: 'beta', unbridgedNote: { cssVar: '--zr-shared', messageKey: 'b' } },
    ]),
    /both write --zr-shared/,
  )
  assert.doesNotThrow(() => assertValidClientAdapterRules([
    { plugin: 'dsh-better-sidebar', unbridgedNote: { cssVar: '--zr-plain', messageKey: 'a' } },
    { plugin: '@dsh/better-sidebar', unbridgedNote: { cssVar: '--zr-scoped', messageKey: 'b' } },
  ]))
})

test('client adapter-rules pluggable: scoped and unscoped plugins with colliding raw chars stay isolated in both orders', async (t) => {
  const { installRemoteSessionGuard } = await import('../src/client/effects/remote-session.ts')
  const { bridgeStampAttribute, getRemoteStatusStore } = await import('../src/client-data/remote-status.ts')

  const plainRule = {
    plugin: 'dsh-better-sidebar',
    unbridgedNote: { cssVar: '--zr-plain-note', zh: '未桥接', en: 'Unbridged' },
  }
  const scopedRule = {
    plugin: '@dsh/better-sidebar',
    unbridgedNote: { cssVar: '--zr-scoped-note', zh: '作用域未桥接', en: 'Scoped unbridged' },
  }
  const plainAttr = bridgeStampAttribute(plainRule.plugin)
  const scopedAttr = bridgeStampAttribute(scopedRule.plugin)
  assert.notEqual(plainAttr, scopedAttr)

  for (const order of [[plainRule, scopedRule], [scopedRule, plainRule]]) {
    const attrs = new Map()
    const styleProps = new Map()
    const root = {
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, v),
      removeAttribute: (k) => attrs.delete(k),
      style: {
        setProperty: (k, v) => styleProps.set(k, v),
        removeProperty: (k) => styleProps.delete(k),
      },
    }
    const realFetch = globalThis.fetch
    const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const prevWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    globalThis.document = {
      documentElement: root,
      body: null,
      head: { appendChild() {} },
      createElement: () => ({ dataset: {}, textContent: '', remove() {} }),
      querySelectorAll: () => [],
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    }
    globalThis.window = { WebSocket: class extends EventTarget {}, location: { href: 'https://app.test/' } }
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        state: 'online',
        closed: {},
        bridgedPlugins: ['@dsh/better-sidebar'],
        servers: { cccc3333: { state: 'online', bridgedPlugins: ['@dsh/better-sidebar'] } },
      }),
    })
    const SESSION = 'zr~cccc3333~s1'
    const uiSession = { current: { value: { key: SESSION }, subscribe: () => () => {} } }
    const effects = new Map()
    const ctx = {
      effect: (producer, label) => { effects.set(label, producer) },
      get: (name) => (name === 'uiSession' ? uiSession : undefined),
      sessions: {
        list: {
          getSnapshot: () => ({ byId: { [SESSION]: { retainedBy: { mainView: 1 } } } }),
          subscribe: () => () => {},
        },
      },
    }
    const disposes = []
    try {
      installRemoteSessionGuard(ctx, order)
      for (const producer of effects.values()) disposes.push(producer())
      await getRemoteStatusStore().refresh()
      assert.equal(attrs.get(scopedAttr), '1', 'bridged scoped plugin receives its stamp')
      assert.equal(attrs.has(plainAttr), false, 'unbridged unscoped plugin must NOT receive a stamp')
      assert.equal(styleProps.has('--zr-scoped-note'), false)
      assert.equal(styleProps.has('--zr-plain-note'), true)
      assert.ok(typeof styleProps.get('--zr-plain-note') === 'string' && styleProps.get('--zr-plain-note').length > 0)
    } finally {
      for (const dispose of disposes) dispose()
      globalThis.fetch = realFetch
      if (prevDoc === undefined) delete globalThis.document
      else Object.defineProperty(globalThis, 'document', prevDoc)
      if (prevWin === undefined) delete globalThis.window
      else Object.defineProperty(globalThis, 'window', prevWin)
    }
  }
})

function extractNonCommentCode(fileName, source) {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false)
  return ts.createPrinter({ removeComments: true }).printFile(sourceFile)
}

function walkTsSourceFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkTsSourceFiles(full, out)
      continue
    }
    if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      out.push(full)
    }
  }
  return out
}

const ADAPTER_COUPLING_RE = /better[-_]?sidebar/i

function scanAstForAdapterCoupling(fileName, source) {
  const sourceFile = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true)
  const isCssTs = fileName.endsWith('.css.ts')
  const violations = []
  const recordIfMatch = (node, rawText, kind) => {
    const text = isCssTs ? rawText.replace(/\/\*[\s\S]*?\*\//g, '') : rawText
    if (!ADAPTER_COUPLING_RE.test(text)) return
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
    violations.push(`${fileName}:${line + 1}:${character + 1} [${kind}] ${JSON.stringify(text.slice(0, 80))}`)
  }
  const visit = (node) => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      recordIfMatch(node, node.text, 'Identifier')
    } else if (
      ts.isStringLiteralLike(node)
      || ts.isTemplateHead(node)
      || ts.isTemplateMiddle(node)
      || ts.isTemplateTail(node)
    ) {
      recordIfMatch(node, node.text, 'Literal')
    } else if (ts.isRegularExpressionLiteral(node)) {
      recordIfMatch(node, node.getText(sourceFile), 'RegExp')
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return violations
}

test('pluggable core: full-repo AST scan forbids hyphenated, camelCase, and constant adapter coupling outside adapter dirs', () => {
  const allSrcFiles = walkTsSourceFiles(SRC)
    .map((fullPath) => [path.relative(ROOT, fullPath).split(path.sep).join('/'), fullPath])
    .sort(([a], [b]) => a.localeCompare(b))
  assert.ok(allSrcFiles.length > 50, `expected full src/ walk to scan >50 files, got ${allSrcFiles.length}`)

  const violations = []
  for (const [rel, fullPath] of allSrcFiles) {
    if (rel.startsWith('src/adapters/') || rel.startsWith('src/client/adapter-rules/')) continue
    if (rel === 'src/compat-window-defaults.ts') continue
    const source = fs.readFileSync(fullPath, 'utf8')
    violations.push(...scanAstForAdapterCoupling(rel, source))
  }
  assert.deepEqual(
    violations,
    [],
    `Core files outside src/adapters/ and src/client/adapter-rules/ must not reference adapter-specific names:\n  ${violations.join('\n  ')}`,
  )

  // Separately validate src/compat-window-defaults.ts as a pure compat-window.json sync manifest.
  const defaultsRel = 'src/compat-window-defaults.ts'
  const defaultsSource = fs.readFileSync(path.join(ROOT, defaultsRel), 'utf8')
  const defaultsSf = ts.createSourceFile(defaultsRel, defaultsSource, ts.ScriptTarget.Latest, true)
  assert.equal(defaultsSf.statements.length, 1, `${defaultsRel} must contain only a single exported COMPAT_WINDOW_DEFAULTS declaration`)
  const stmt = defaultsSf.statements[0]
  assert.ok(ts.isVariableStatement(stmt), `${defaultsRel} statement must be a variable declaration`)
  const defaultViolations = []
  const checkDefaultsAst = (node) => {
    if (ts.isIdentifier(node) && ADAPTER_COUPLING_RE.test(node.text)) {
      defaultViolations.push(`identifier ${node.text}`)
    }
    if (ts.isImportDeclaration(node) || ts.isCallExpression(node) || ts.isFunctionLike(node)) {
      defaultViolations.push(`disallowed syntax kind ${ts.SyntaxKind[node.kind]}`)
    }
    ts.forEachChild(node, checkDefaultsAst)
  }
  checkDefaultsAst(defaultsSf)
  assert.deepEqual(defaultViolations, [], `${defaultsRel} must be a pure config manifest with no adapter identifiers: ${defaultViolations.join(', ')}`)
  const compatManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'compat-window.json'), 'utf8'))
  for (const plugin of Object.keys(compatManifest.adapters)) {
    assert.ok(defaultsSource.includes(`'${plugin}':`), `${defaultsRel} must contain synced adapter entry ${plugin}`)
  }

  // Negative self-tests: ensure AST guard catches camelCase, constant, hyphenated, and template forms while ignoring comments.
  assert.ok(scanAstForAdapterCoupling('synthetic-fixture.ts', 'export const betterSidebar = 1').length > 0)
  assert.ok(scanAstForAdapterCoupling('synthetic-fixture.ts', 'export const BETTER_SIDEBAR_COMPAT_POLICY = {}').length > 0)
  assert.ok(scanAstForAdapterCoupling('synthetic-fixture.ts', "const id = 'dsh-better-sidebar'").length > 0)
  assert.ok(scanAstForAdapterCoupling('synthetic-fixture.ts', 'const s = `x-${a}-better-sidebar`').length > 0)
  assert.deepEqual(
    scanAstForAdapterCoupling('synthetic-fixture.ts', '// betterSidebar BETTER_SIDEBAR_COMPAT_POLICY dsh-better-sidebar\nexport const clean = 1\n'),
    [],
  )
})

test('pluggable core: core server files contain no hardcoded sidebar literals', () => {
  const forbiddenLiterals = ['/sidebar/', 'better-sidebar', 'remote-open-unsupported', 'remote-clues-unsupported']
  const rawCheckedFiles = [
    ['src/http.ts', path.join(SRC, 'http.ts')],
    ['src/telemetry/bridge-refusal.ts', path.join(SRC, 'telemetry', 'bridge-refusal.ts')],
  ]
  for (const [label, fullPath] of rawCheckedFiles) {
    const text = fs.readFileSync(fullPath, 'utf8')
    for (const forbidden of forbiddenLiterals) {
      assert.ok(!text.includes(forbidden), `${label} must not contain ${JSON.stringify(forbidden)}`)
    }
  }

  const interceptDir = path.join(SRC, 'plugin-route-intercept')
  const interceptFiles = fs.readdirSync(interceptDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => [`src/plugin-route-intercept/${entry.name}`, path.join(interceptDir, entry.name)])
    .sort(([a], [b]) => a.localeCompare(b))
  const relayDir = path.join(SRC, 'relay')
  const relayFiles = fs.readdirSync(relayDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => [`src/relay/${entry.name}`, path.join(relayDir, entry.name)])
    .sort(([a], [b]) => a.localeCompare(b))
  const codeCheckedFiles = [
    ['src/plugin-route-intercept.ts', path.join(SRC, 'plugin-route-intercept.ts')],
    ...interceptFiles,
    ['src/plugin-loopback.ts', path.join(SRC, 'plugin-loopback.ts')],
    ['src/relay-server.ts', path.join(SRC, 'relay-server.ts')],
    ...relayFiles,
    ['src/plugin-tunnel.ts', path.join(SRC, 'plugin-tunnel.ts')],
    ['src/plugin-adapter-core.ts', path.join(SRC, 'plugin-adapter-core.ts')],
    ['src/plugin-bridge.ts', path.join(SRC, 'plugin-bridge.ts')],
    ['src/relay-client.ts', path.join(SRC, 'relay-client.ts')],
  ]
  assert.ok(interceptFiles.length > 0, 'src/plugin-route-intercept/ must contain .ts files to scan')
  assert.ok(relayFiles.length > 0, 'src/relay/ must contain .ts files to scan')
  for (const [label, fullPath] of codeCheckedFiles) {
    const code = extractNonCommentCode(label, fs.readFileSync(fullPath, 'utf8'))
    for (const forbidden of forbiddenLiterals) {
      assert.ok(!code.includes(forbidden), `${label} code must not contain ${JSON.stringify(forbidden)}`)
    }
  }
})

test('server adapters validation: rejects malformed entries, empty/padded/duplicate plugin, invalid refusals and conflicting refusalTelemetry', async () => {
  const { assertValidAdapters } = await importLib('plugin-adapter-core.js')
  assert.doesNotThrow(() => assertValidAdapters([]))
  assert.throws(
    () => assertValidAdapters('not-an-array'),
    /registry must be an array/,
  )
  assert.throws(
    () => assertValidAdapters([null]),
    /every adapter entry must be an object/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: '' }]),
    /non-empty trimmed string plugin/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: '   ' }]),
    /non-empty trimmed string plugin/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: ' padded-plugin ' }]),
    /non-empty trimmed string plugin/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: 'dup-plugin' }, { plugin: 'dup-plugin' }]),
    /duplicate plugin "dup-plugin"/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: 'bad-refusal', viaGatewayRefusals: [{ path: 'no-leading-slash' }] }]),
    /viaGatewayRefusals\[0\]\.path/,
  )
  assert.throws(
    () => assertValidAdapters([{ plugin: 'bad-telemetry', refusalTelemetry: { 'bad-reason': 'not_a_real_code' } }]),
    /refusalTelemetry\.bad-reason/,
  )
  assert.throws(
    () => assertValidAdapters([
      { plugin: 'alpha', refusalTelemetry: { 'shared-reason': 'bridge_refused' } },
      { plugin: 'beta', refusalTelemetry: { 'shared-reason': 'bridge_route_denied' } },
    ]),
    /refusalTelemetry conflict for reason "shared-reason"/,
  )
  assert.doesNotThrow(() => assertValidAdapters([
    {
      plugin: 'alpha',
      viaGatewayRefusals: [{ path: '/alpha/open', methods: ['POST'] }],
      refusalTelemetry: { 'shared-reason': 'bridge_refused' },
    },
    { plugin: 'beta', refusalTelemetry: { 'shared-reason': 'bridge_refused', 'beta-only': 'bridge_offline' } },
  ]))
})

test('PB-11 pluggable: every registered adapter is well-formed', async () => {
  const adaptersMod = await importLib('adapters/index.js')
  const core = await importLib('plugin-adapter-core.js')
  assert.ok(Array.isArray(adaptersMod.ADAPTERS), 'ADAPTERS is an array')
  for (const adapter of adaptersMod.ADAPTERS) {
    assert.ok(typeof adapter.plugin === 'string' && adapter.plugin !== '', 'plugin named')
    assert.ok(Array.isArray(adapter.versions) && adapter.versions.length > 0, `${adapter.plugin}: versions non-empty`)
    // Normalizing against the FIRST listed version must succeed — the route
    // table (paths, locators, methods) is legal. PB-27: an adapter declaring
    // generation-gated routes requires the surface digest even for a listed
    // version — the wiring always computes it, so this check offers the
    // adapter's own first whitelist key (the generation its first version
    // belongs to).
    const firstSurface = adapter.surfaces !== undefined ? Object.keys(adapter.surfaces)[0] : undefined
    const normalized = core.normalizeAdapter(adapter, adapter.versions[0], firstSurface === undefined ? undefined : { surfaceDigest: firstSurface })
    assert.ok(normalized.routes.length > 0)
    assert.ok(/^[0-9a-f]{16}$/u.test(normalized.digest), `${adapter.plugin}: the digest is the 16-hex form`)
    if (adapter.surfaceExtractor !== undefined) {
      const validated = core.validateSurfaceExtractor(adapter.surfaceExtractor)
      assert.ok(validated !== undefined)
      const emptyResult = validated.extract('')
      assert.equal(emptyResult.ok, false, `${adapter.plugin}: surfaceExtractor rejects empty source as unhealthy`)
      assert.equal(typeof emptyResult.reason, 'string')
      assert.ok(emptyResult.reason.length > 0)
    }
  }
})

test('PB-11 pluggable: dsh-better-sidebar surfaceExtractor extracts a healthy source to a whitelisted digest', async () => {
  const adaptersMod = await importLib('adapters/index.js')
  const adapter = adaptersMod.ADAPTERS.find((entry) => entry.plugin === 'dsh-better-sidebar')
  assert.ok(adapter !== undefined, 'the dsh-better-sidebar adapter is registered')
  assert.ok(adapter.surfaceExtractor !== undefined, 'the adapter carries a surfaceExtractor')
  assert.equal(typeof adapter.surfaceExtractor.extract, 'function')

  // Reproduces the 0.28.1/0.28.2 wire surface (`65a0acaeb56f87d9`) from the
  // extractor's two recognized shapes: namespaced dispatch entries and
  // `/sidebar/*` route literals.
  const methods = [
    'archive.build', 'archive.status', 'fs.createFile', 'fs.mkdir', 'fs.read', 'fs.readPage',
    'fs.remove', 'fs.rename', 'fs.search', 'fs.tree', 'fs.trees', 'git.blame', 'git.branch',
    'git.checkout', 'git.cherry-pick', 'git.commit', 'git.commit-diff', 'git.commit-model',
    'git.diff', 'git.diff-head', 'git.discard', 'git.graph', 'git.history', 'git.log',
    'git.models', 'git.pull', 'git.push', 'git.revert', 'git.show', 'git.stage', 'git.status',
    'git.suggest-message', 'git.unstage', 'git.worktrees', 'open.external', 'session.cwd',
    'session.phase', 'settings.get', 'settings.update', 'sidechat.cancel', 'sidechat.dequeue',
    'sidechat.dispose', 'sidechat.events', 'sidechat.info', 'sidechat.model', 'sidechat.models',
    'sidechat.prompt', 'sidechat.start', 'subagents.live', 'teams.taskCreate', 'teams.taskUpdate',
    'workflows.list',
  ]
  const routes = [
    '/sidebar/api', '/sidebar/api/', '/sidebar/archive', '/sidebar/bundle', '/sidebar/bundle/',
    '/sidebar/file', '/sidebar/html', '/sidebar/html/', '/sidebar/upload', '/sidebar/write',
    '/sidebar/ws/agent-opens', '/sidebar/ws/agent-terminals', '/sidebar/ws/fs-watch',
    '/sidebar/ws/sidechat',
  ]
  const methodEntries = methods.map((name) => `  ${JSON.stringify(name)}: async () => {},`).join('\n')
  const routeLiterals = routes.map((route) => JSON.stringify(route)).join(', ')
  const healthySource = `const api = {\n${methodEntries}\n}\nregister(${routeLiterals})\n`

  const result = adapter.surfaceExtractor.extract(healthySource)
  assert.equal(result.ok, true, 'healthy source extracts cleanly')
  assert.match(result.digest, /^[0-9a-f]{16}$/u, 'digest is a 16-hex string')
  assert.equal(result.digest, '65a0acaeb56f87d9')
  assert.ok(Object.hasOwn(adapter.surfaces, result.digest), 'digest hits the adapter surfaces whitelist')
})

test('PB-11 pluggable: the cooperative bridge runs COMPLETELY with an empty adapter array', async () => {
  // The minimal cooperative round trip: a declared route, a virtual id, the
  // match wrap with adapters ABSENT (the default), a fake relay — the
  // forward crosses and the answer comes back, with every adapter counter
  // at zero and the local plugin untouched.
  const interceptMod = await importLib('plugin-route-intercept.js')
  const bridgeMod = await importLib('plugin-bridge.js')

  const hits = { local: 0 }
  let raw
  const server = http.createServer((req, res) => {
    Promise.resolve(raw.match(new URL(req.url ?? '/', 'http://x').pathname)).then(async (route) => {
      if (route !== undefined) {
        await route.handler(req, res)
        return
      }
      res.writeHead(404)
      res.end()
    }).catch(() => { try { res.destroy() } catch { /* gone */ } })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  raw = {
    exact: new Map(), prefixes: new Map(), upgrades: new Map(),
    match(pathname) { return this.exact.get(pathname) },
    register(route) { this.exact.set(route.path, route); return () => undefined },
  }
  raw.register({
    path: '/coop/data',
    handler: async (req, res) => {
      hits.local += 1
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ local: true }))
    },
  })

  const relayServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ remote: true, sessionId: 'session-a' }))
  })
  await new Promise((resolve) => relayServer.listen(0, '127.0.0.1', resolve))
  const relayPort = relayServer.address().port

  const DECLARED = { plugin: 'coop-plugin', version: '9.9.9', routes: [{ path: '/coop/data', scope: 'session' }] }
  const declared = bridgeMod.normalizeDeclaration(DECLARED)
  const registry = bridgeMod.createBridgeRegistry()
  registry.register(DECLARED)
  const relay = {
    pluginRequest: async (request) => {
      assert.equal(request.plugin, 'coop-plugin')
      assert.equal(request.path, '/coop/data')
      assert.equal(request.query, 'sessionId=session-a', 'the virtual id arrived as its REAL half')
      return new Response(JSON.stringify({ remote: true, sessionId: 'session-a' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
  const handle = interceptMod.installPluginRouteIntercept({
    webServer: raw,
    registry,
    relay,
    getServerId: () => 'abcd1234',
    getStatus: () => bridgeMod.compareBridges(registry.list(), { 'coop-plugin': { version: '9.9.9', digest: declared.digest, serverScopeConsent: true } }, true),
  })
  try {
    const answer = await fetch(`http://127.0.0.1:${port}/coop/data?sessionId=${encodeURIComponent('zr~abcd1234~session-a')}`)
    assert.equal(answer.status, 200)
    assert.deepEqual(await answer.json(), { remote: true, sessionId: 'session-a' })
    assert.equal(hits.local, 0, 'the local plugin never ran')
    const diagnostics = handle.diagnostics()
    assert.equal(diagnostics.forwarded, 1, 'the cooperative forward happened exactly as before')
    assert.equal(diagnostics.adapterForwarded, 0, 'no adapter was involved')
  } finally {
    handle.uninstall()
    await new Promise((done) => { server.closeAllConnections(); server.close(done) })
    await new Promise((done) => { relayServer.closeAllConnections(); relayServer.close(done) })
  }
})
