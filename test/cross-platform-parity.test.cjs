/* dsh-zen-remote · Cross-platform parity tests (Unit 2-4) */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const FS_ATOMIC_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'fs-atomic.js')).href
const BOOTSTRAP_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'bootstrap.js')).href
const CONFIG_WRITER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'config-writer.js')).href
const IPC_SERVER_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'cli', 'ipc-server.js')).href
const INDEX_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'index.js')).href
const DEBUG_REDACT_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'debug-redact.js')).href
const DIRECT_BRIDGE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'hosted-pwa', 'direct-bridge.js')).href
const IS_WIN = process.platform === 'win32'

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `zr-xplat-${tag}-`))
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

function errno(code) {
  const err = new Error(`mock ${code}`)
  err.code = code
  return err
}

function listTempSiblings(dir) {
  return fs.readdirSync(dir).filter((name) => name.includes('.tmp.'))
}

test('fs-atomic: isTransientRenameError classifies EPERM/EBUSY/EACCES only', async () => {
  const { isTransientRenameError } = await import(FS_ATOMIC_URL)
  assert.equal(isTransientRenameError(errno('EPERM')), true)
  assert.equal(isTransientRenameError(errno('EBUSY')), true)
  assert.equal(isTransientRenameError(errno('EACCES')), true)
  assert.equal(isTransientRenameError(errno('ENOENT')), false)
  assert.equal(isTransientRenameError(errno('EXDEV')), false)
  assert.equal(isTransientRenameError(new Error('plain')), false)
  assert.equal(isTransientRenameError(null), false)
  assert.equal(isTransientRenameError(undefined), false)
})

test('fs-atomic: renameWithRetrySync retries transient errors with exponential backoff on win32', async () => {
  const { renameWithRetrySync } = await import(FS_ATOMIC_URL)
  const sleeps = []
  let calls = 0
  renameWithRetrySync('a', 'b', {
    platform: 'win32',
    maxRetries: 5,
    baseDelayMs: 10,
    sleepFn: (ms) => sleeps.push(ms),
    renameFn: () => {
      calls += 1
      if (calls === 1) throw errno('EPERM')
      if (calls === 2) throw errno('EBUSY')
      if (calls === 3) throw errno('EACCES')
    },
  })
  assert.equal(calls, 4)
  assert.deepEqual(sleeps, [10, 20, 40])
})

test('fs-atomic: renameWithRetrySync does not retry on non-win32 or non-transient error', async () => {
  const { renameWithRetrySync } = await import(FS_ATOMIC_URL)
  const sleeps = []
  let posixCalls = 0
  assert.throws(
    () => renameWithRetrySync('a', 'b', {
      platform: 'linux',
      sleepFn: (ms) => sleeps.push(ms),
      renameFn: () => {
        posixCalls += 1
        throw errno('EPERM')
      },
    }),
    (err) => err.code === 'EPERM',
  )
  assert.equal(posixCalls, 1)
  assert.deepEqual(sleeps, [])

  let winCalls = 0
  assert.throws(
    () => renameWithRetrySync('a', 'b', {
      platform: 'win32',
      sleepFn: (ms) => sleeps.push(ms),
      renameFn: () => {
        winCalls += 1
        throw errno('ENOENT')
      },
    }),
    (err) => err.code === 'ENOENT',
  )
  assert.equal(winCalls, 1)
  assert.deepEqual(sleeps, [])
})

test('fs-atomic: atomicWriteFileSync rethrows on win32 exhaustion when fallbackDirectWrite is false and removes temp file', async () => {
  const { atomicWriteFileSync } = await import(FS_ATOMIC_URL)
  const dir = makeTmp('exhaust')
  const target = path.join(dir, 'state.json')
  try {
    fs.writeFileSync(target, 'original', 'utf8')
    const sleeps = []
    assert.throws(
      () => atomicWriteFileSync(target, 'updated', {
        mode: 0o600,
        fsync: true,
        strictChmod: true,
        fallbackDirectWrite: false,
        platform: 'win32',
        maxRetries: 5,
        baseDelayMs: 10,
        sleepFn: (ms) => sleeps.push(ms),
        renameFn: () => { throw errno('EBUSY') },
      }),
      (err) => err.code === 'EBUSY',
    )
    assert.deepEqual(sleeps, [10, 20, 40, 80, 160])
    assert.equal(fs.readFileSync(target, 'utf8'), 'original', 'target stays intact on exhaustion')
    assert.deepEqual(listTempSiblings(dir), [], 'temp sibling removed on failure')
  } finally {
    cleanup(dir)
  }
})

test('fs-atomic: atomicWriteFileSync falls back to direct write on win32 only when fallbackDirectWrite is true', async () => {
  const { atomicWriteFileSync } = await import(FS_ATOMIC_URL)
  const dir = makeTmp('fallback')
  const target = path.join(dir, 'token')
  try {
    atomicWriteFileSync(target, 'secret-token', {
      mode: 0o600,
      fallbackDirectWrite: true,
      platform: 'win32',
      maxRetries: 2,
      baseDelayMs: 1,
      sleepFn: () => {},
      renameFn: () => { throw errno('EPERM') },
    })
    assert.equal(fs.readFileSync(target, 'utf8'), 'secret-token')
    assert.deepEqual(listTempSiblings(dir), [], 'temp sibling removed after direct fallback')

    assert.throws(
      () => atomicWriteFileSync(target, 'posix-should-throw', {
        mode: 0o600,
        fallbackDirectWrite: true,
        platform: 'darwin',
        renameFn: () => { throw errno('EPERM') },
      }),
      (err) => err.code === 'EPERM',
    )
    assert.equal(fs.readFileSync(target, 'utf8'), 'secret-token')
    assert.deepEqual(listTempSiblings(dir), [], 'temp sibling removed on posix failure')
  } finally {
    cleanup(dir)
  }
})

test('fs-atomic: atomicWriteFileSync writes bytes and enforces mode on POSIX', async () => {
  const { atomicWriteFileSync } = await import(FS_ATOMIC_URL)
  const dir = makeTmp('mode')
  const target = path.join(dir, 'nested', 'data.bin')
  try {
    const payload = new Uint8Array([1, 2, 3, 4])
    atomicWriteFileSync(target, payload, { mode: 0o600, fsync: true, strictChmod: true })
    assert.deepEqual([...fs.readFileSync(target)], [1, 2, 3, 4])
    if (!IS_WIN) {
      assert.equal(fs.statSync(target).mode & 0o777, 0o600)
    }
    assert.deepEqual(listTempSiblings(path.dirname(target)), [])
  } finally {
    cleanup(dir)
  }
})

test('lan-gate/state-store.cjs delegates atomic writes to shared lan-gate/fs-atomic-core.cjs renameWithRetrySync', () => {
  const serverSrc = fs.readFileSync(path.join(__dirname, '..', 'lan-gate-server.cjs'), 'utf8')
  const stateStoreSrc = fs.readFileSync(path.join(__dirname, '..', 'lan-gate', 'state-store.cjs'), 'utf8')
  const fsAtomicCore = require(path.join(__dirname, '..', 'lan-gate', 'fs-atomic-core.cjs'))
  assert.equal(typeof fsAtomicCore.renameWithRetrySync, 'function')
  assert.doesNotMatch(serverSrc, /function renameWithRetrySync\(/u)
  assert.match(stateStoreSrc, /renameWithRetrySync\(tmp, runtimePortFile\(\)\)/u)
  assert.match(stateStoreSrc, /renameWithRetrySync\(tmp, sf\)/u)
})

test('config-writer: unshadowPatchYml handles LF, CRLF, mixed EOL, no trailing newline, and no-match identity', async () => {
  const { unshadowPatchYml } = await import(CONFIG_WRITER_URL)

  const lf = '- id: dsh-zen-remote\n  config:\n    role: client\n    port: 3000\n'
  assert.equal(unshadowPatchYml(lf, ['role']), '- id: dsh-zen-remote\n  config:\n    port: 3000\n')

  const crlf = '- id: dsh-zen-remote\r\n  config:\r\n    role: client\r\n- id: other\r\n  config:\r\n    role: keep\r\n'
  assert.equal(
    unshadowPatchYml(crlf, ['role']),
    '- id: dsh-zen-remote\r\n  config: {}\r\n- id: other\r\n  config:\r\n    role: keep\r\n',
  )

  const mixed = '- id: dsh-zen-remote\r\n  config:\n    role: client\r\n    port: 3000\n'
  assert.equal(unshadowPatchYml(mixed, ['role']), '- id: dsh-zen-remote\r\n  config:\n    port: 3000\n')

  const noEof = '- id: dsh-zen-remote\r\n  config:\r\n    role: client'
  assert.equal(unshadowPatchYml(noEof, ['role']), '- id: dsh-zen-remote\r\n  config: {}\r')

  const noMatch = '- id: other-plugin\r\n  config:\r\n    role: keep\r\n'
  assert.equal(unshadowPatchYml(noMatch, ['role']), noMatch)
})

test('cli/bootstrap: resolveCommandOnPath prefers .exe/.com over .cmd/.bat on win32 and rejects unsafe batch args', async () => {
  const { resolveCommandOnPath, spawnDshPluginAdd } = await import(BOOTSTRAP_URL)
  const dir = makeTmp('path-resolve')
  const binA = path.join(dir, 'binA')
  fs.mkdirSync(binA, { recursive: true })
  fs.writeFileSync(path.join(binA, 'tool.cmd'), '@echo off\r\nexit /b 0\r\n')
  fs.writeFileSync(path.join(binA, 'tool.exe'), 'exe')
  try {
    const picked = resolveCommandOnPath('tool', { Path: binA, PATHEXT: '.CMD;.BAT;.EXE;.COM' }, 'win32')
    assert.equal(picked, path.join(binA, 'tool.exe'))

    const cmdOnly = path.join(dir, 'binB')
    fs.mkdirSync(cmdOnly, { recursive: true })
    const cmdPath = path.join(cmdOnly, 'dsh.cmd')
    fs.writeFileSync(cmdPath, '@echo off\r\nexit /b 0\r\n')
    assert.equal(resolveCommandOnPath('dsh', { PATH: cmdOnly, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, 'win32'), cmdPath)
    assert.equal(resolveCommandOnPath(cmdPath, {}, 'win32'), cmdPath)

    for (const badArg of ['a&b', 'a|b', 'a<b', 'a>b', 'a^b', 'a%b', 'a!b', 'a"b', 'a\rb', 'a\nb']) {
      const code = await spawnDshPluginAdd(cmdPath, [badArg], { platform: 'win32', env: { PATH: cmdOnly } })
      assert.equal(code, 1, `metacharacter rejected: ${JSON.stringify(badArg)}`)
    }
  } finally {
    cleanup(dir)
  }
})

test('cli/bootstrap: real .cmd shim executes with spaced path and args on Windows', { skip: !IS_WIN }, async () => {
  const { spawnDshPluginAdd } = await import(BOOTSTRAP_URL)
  const dir = makeTmp('cmd shim')
  const outFile = path.join(dir, 'out.txt')
  const cmdPath = path.join(dir, 'echo shim.cmd')
  fs.writeFileSync(cmdPath, '@echo off\r\necho %1 %2 > "%~dp0out.txt"\r\nexit /b 0\r\n')
  try {
    const code = await spawnDshPluginAdd(cmdPath, ['first arg', 'second'], { platform: 'win32' })
    assert.equal(code, 0)
    assert.match(fs.readFileSync(outFile, 'utf8'), /first arg/u)
  } finally {
    cleanup(dir)
  }
})

test('ipc: isWindowsPipePath and static cross-platform guardrails', async () => {
  const { isWindowsPipePath } = await import(IPC_SERVER_URL)
  assert.equal(isWindowsPipePath('\\\\.\\pipe\\dsh-zen-remote-cli-0123456789ab'), true)
  assert.equal(isWindowsPipePath('\\\\?\\PIPE\\dsh-zen-remote-cli-0123456789ab'), true)
  assert.equal(isWindowsPipePath('/tmp/zen-remote-cli.sock'), false)
  assert.equal(isWindowsPipePath('C:\\Users\\a\\.dsh\\zen-remote-cli.sock'), false)

  const clientSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli', 'ipc-client.ts'), 'utf8')
  assert.match(clientSrc, /if\s*\(!isWindowsPipePath\(socketPath\)\)\s*\{[\s\S]{0,200}statSync\(socketPath\)/u)

  const writerSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli', 'config-writer.ts'), 'utf8')
  assert.match(writerSrc, /stripTrailingCr|endsWith\('\\r'\)/u)
})

test('index: safeUploadName escapes com0/lpt0/COM1 and ensureSelfIgnoring tolerates EPERM', async () => {
  const { safeUploadName } = await import(INDEX_URL)
  const cases = [
    ['com0', '_com0'],
    ['lpt0', '_lpt0'],
    ['COM0.log', '_COM0.log'],
    ['lpt0.txt', '_lpt0.txt'],
    ['COM1.txt', '_COM1.txt'],
    ['normal.txt', 'normal.txt'],
  ]
  for (const [input, expected] of cases) {
    assert.equal(safeUploadName(input), expected, input)
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.ts'), 'utf8')
  assert.match(src, /ensureSelfIgnoring[\s\S]{0,400}EPERM/u)
})

test('debug-redact: redactText folds Windows home case-insensitively and keeps POSIX case-sensitive', async () => {
  const { redactText } = await import(DEBUG_REDACT_URL)
  assert.equal(
    redactText('reading c:\\users\\alice\\work\\a.txt', { home: 'C:\\Users\\Alice' }),
    'reading ~/work\\a.txt',
  )
  assert.equal(
    redactText('reading \\\\FILESERVER\\Home\\Alice\\note.md', { home: '\\\\fileserver\\home\\alice' }),
    'reading ~/note.md',
  )
  assert.equal(
    redactText('reading /Home/Alice/a.txt', { home: '/home/alice' }),
    'reading <路径:a.txt>',
  )
  assert.equal(
    redactText('reading /home/alice/a.txt', { home: '/home/alice' }),
    'reading ~/a.txt',
  )
})

test('direct-bridge: isExcludedVirtualInterface filters virtual NICs without excluding utun', async () => {
  const { isExcludedVirtualInterface } = await import(DIRECT_BRIDGE_URL)
  const excluded = [
    'docker0',
    'br-abc123',
    'veth1234',
    'cni0',
    'flannel.1',
    'virbr0',
    'cali0123',
    'awdl0',
    'llw0',
    'anpi0',
    'vEthernet (Default Switch)',
    'WSL',
    'Loopback Pseudo-Interface 1',
  ]
  const allowed = ['utun0', 'utun4', 'en0', 'eth0', 'wlan0', 'Wi-Fi', 'Tailscale']
  for (const name of excluded) {
    assert.equal(isExcludedVirtualInterface(name), true, `expected excluded: ${name}`)
  }
  for (const name of allowed) {
    assert.equal(isExcludedVirtualInterface(name), false, `expected allowed: ${name}`)
  }
})
