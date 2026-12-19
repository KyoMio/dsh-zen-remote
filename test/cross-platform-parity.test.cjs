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

test('lan-gate-server.cjs defines inline renameWithRetrySync and uses it in writeRuntimePort and saveState', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'lan-gate-server.cjs'), 'utf8')
  assert.match(src, /function renameWithRetrySync\(srcPath, destPath\)/u)
  assert.match(src, /renameWithRetrySync\(tmp, runtimePortFile\(\)\)/u)
  assert.match(src, /renameWithRetrySync\(tmp, sf\)/u)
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
