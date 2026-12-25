'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { createCleanupStack } = require('./helpers/cleanup.cjs')

const REMOTE_PATH_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'client-data', 'remote-path.js')).href
const REMOTE_FS_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'remote-fs.js')).href

const loadPath = () => import(REMOTE_PATH_URL)
const loadFs = () => import(REMOTE_FS_URL)

function makeTempWorkspace(t, prefix = 'dsh-remote-fs-') {
  const cleanup = createCleanupStack(t)
  const rawBase = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanup.rmTempDir(rawBase)
  return fs.realpathSync.native(rawBase)
}

function makeFakeDirent(name, { dir = true, symlink = false } = {}) {
  return {
    name,
    isDirectory: () => dir,
    isSymbolicLink: () => symlink,
  }
}

test('U1: POSIX root containment in unrestricted and allowlist modes with uniform error messages', async (t) => {
  const {
    RemoteFsError,
    validateRemoteDirectoryPath,
    listRemoteDirectory,
  } = await loadFs()
  const base = makeTempWorkspace(t)
  const root = path.join(base, 'root')
  const sub = path.join(root, 'sub')
  const siblingPrefix = path.join(base, 'root2', 'sub')
  const outside = path.join(base, 'outside')
  fs.mkdirSync(sub, { recursive: true })
  fs.mkdirSync(siblingPrefix, { recursive: true })
  fs.mkdirSync(outside, { recursive: true })

  const allowlistPolicy = { allowedRoots: [root], platform: process.platform, homeDir: root }
  assert.equal(await validateRemoteDirectoryPath(root, allowlistPolicy), root)
  assert.equal(await validateRemoteDirectoryPath(sub, allowlistPolicy), sub)

  const rejectedInputs = [
    siblingPrefix,
    path.join(root, '..', 'outside'),
    path.join(root, '..', 'does-not-exist-outside'),
    path.join(root, 'does-not-exist-inside'),
    'relative/dir',
    './sub',
    '~/projects',
    `${root}\0evil`,
  ]
  const messages = new Set()
  for (const candidate of rejectedInputs) {
    await assert.rejects(
      () => validateRemoteDirectoryPath(candidate, allowlistPolicy),
      (err) => {
        assert.ok(err instanceof RemoteFsError)
        assert.equal(err.code, 'directory-picker/unreadable')
        assert.equal(err.details.path, '')
        assert.ok(!/ENOENT|EACCES|outside|root2/i.test(err.details.path ?? ''))
        messages.add(err.message)
        return true
      },
      `allowlist must reject ${JSON.stringify(candidate)}`,
    )
  }
  assert.equal(messages.size, 1, 'all allowlist rejections must share one uniform message')

  const unrestrictedPolicy = { allowedRoots: [], platform: process.platform, homeDir: base }
  assert.equal(await validateRemoteDirectoryPath(outside, unrestrictedPolicy), outside)
  const listing = await listRemoteDirectory(undefined, unrestrictedPolicy)
  assert.equal(listing.path, base)
  assert.deepEqual(listing.entries.map((e) => e.name), ['outside', 'root', 'root2'])
  assert.equal(listing.truncated, false)

  for (const bad of ['relative', './foo', '~/foo', `${base}\0x`, `${base}\nx`]) {
    await assert.rejects(
      () => validateRemoteDirectoryPath(bad, unrestrictedPolicy),
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
      `unrestricted mode must still reject ${JSON.stringify(bad)}`,
    )
  }
})

test('U2: Win32 fully-qualified path rules and crumbs', async () => {
  const { isFullyQualifiedPath, buildPathCrumbs } = await loadPath()

  for (const accepted of [
    'C:\\work\\proj',
    'C:/work/proj',
    'c:\\',
    '\\\\server\\share\\proj',
    '\\\\server\\share',
  ]) {
    assert.equal(isFullyQualifiedPath(accepted, 'win32'), true, `expected accepted: ${accepted}`)
  }

  for (const rejected of [
    '',
    'C:proj',
    '\\proj',
    '/proj',
    '\\\\',
    '\\\\server',
    '\\\\server\\',
    '\\\\.\\pipe\\x',
    '\\\\?\\C:\\foo',
    '//./pipe/x',
    '//?/C:/foo',
    'C:\\work\0bad',
    'C:\\work\nbad',
  ]) {
    assert.equal(isFullyQualifiedPath(rejected, 'win32'), false, `expected rejected: ${JSON.stringify(rejected)}`)
  }

  assert.deepEqual(buildPathCrumbs('C:\\Users\\dev\\.config', 'win32'), [
    { name: 'C:\\', path: 'C:\\', hidden: false },
    { name: 'Users', path: 'C:\\Users', hidden: false },
    { name: 'dev', path: 'C:\\Users\\dev', hidden: false },
    { name: '.config', path: 'C:\\Users\\dev\\.config', hidden: true },
  ])
  assert.deepEqual(buildPathCrumbs('\\\\server\\share\\team\\repo', 'win32'), [
    { name: '\\\\server\\share', path: '\\\\server\\share\\', hidden: false },
    { name: 'team', path: '\\\\server\\share\\team', hidden: false },
    { name: 'repo', path: '\\\\server\\share\\team\\repo', hidden: false },
  ])
  assert.deepEqual(buildPathCrumbs('/Users/dev/.ssh', 'darwin'), [
    { name: '/', path: '/', hidden: false },
    { name: 'Users', path: '/Users', hidden: false },
    { name: 'dev', path: '/Users/dev', hidden: false },
    { name: '.ssh', path: '/Users/dev/.ssh', hidden: true },
  ])
})

test('U3: case folding is insensitive on win32/darwin and sensitive on linux', async () => {
  const { isPathContained } = await loadPath()

  assert.equal(isPathContained('C:\\Work\\Repo', 'c:\\work', 'win32'), true)
  assert.equal(isPathContained('C:/Work/Repo', 'C:\\work\\', 'win32'), true)
  assert.equal(isPathContained('C:\\Work2\\Repo', 'C:\\Work', 'win32'), false)
  assert.equal(isPathContained('\\\\Server\\Share\\App', '\\\\server\\share', 'win32'), true)
  assert.equal(isPathContained('\\\\server\\share2\\App', '\\\\server\\share', 'win32'), false)

  assert.equal(isPathContained('/Users/Alice/Repo', '/users/alice', 'darwin'), true)
  assert.equal(isPathContained('/Users/Alice2/Repo', '/users/alice', 'darwin'), false)

  assert.equal(isPathContained('/home/Alice/Repo', '/home/alice', 'linux'), false)
  assert.equal(isPathContained('/home/alice/Repo', '/home/alice', 'linux'), true)
  assert.equal(isPathContained('/home/alice/../alice2', '/home/alice', 'linux'), false)
  assert.equal(isPathContained('/home/alice/sub/..', '/home/alice', 'linux'), true)
})

test('U4: createDirectory single-segment validation fence for POSIX and Win32', async (t) => {
  const { validateDirectorySegment } = await loadPath()
  const { RemoteFsError, createRemoteDirectory } = await loadFs()

  const commonBad = [
    '',
    '   ',
    '.',
    '..',
    'a/b',
    'a\\b',
    'a\0b',
    'a\nb',
    'a'.repeat(256),
    'é'.repeat(128),
  ]
  for (const name of commonBad) {
    assert.equal(validateDirectorySegment(name, 'linux').ok, false, `linux must reject ${JSON.stringify(name)}`)
    assert.equal(validateDirectorySegment(name, 'win32').ok, false, `win32 must reject ${JSON.stringify(name)}`)
  }
  assert.equal(validateDirectorySegment('a'.repeat(255), 'linux').ok, true)
  assert.equal(validateDirectorySegment('é'.repeat(127), 'linux').ok, true)

  const win32Bad = [
    'CON', 'nul', 'NUL.txt', 'COM1', 'com9.log', 'LPT9',
    'COM\u00b9', 'COM\u00b2.txt', 'LPT\u00b3', 'LPT\u00b3.log',
    'bad.', 'bad ', 'a<b', 'a:b', 'a|b', 'a?b', 'a*b', 'a"b',
  ]
  for (const name of win32Bad) {
    assert.equal(validateDirectorySegment(name, 'win32').ok, false, `win32 must reject ${JSON.stringify(name)}`)
  }
  assert.equal(validateDirectorySegment('CONSOLE', 'win32').ok, true)
  assert.equal(validateDirectorySegment('CON', 'linux').ok, true)

  const root = makeTempWorkspace(t)
  const policy = { allowedRoots: [root], platform: process.platform, homeDir: root }
  for (const bad of ['', '   ', '.', '..', 'a/b', 'a\\b', 'a\0b', 'x'.repeat(256)]) {
    await assert.rejects(
      () => createRemoteDirectory(root, bad, policy),
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/create-failed',
      `createRemoteDirectory must reject ${JSON.stringify(bad)}`,
    )
  }
  const created = await createRemoteDirectory(root, 'new-folder', policy)
  assert.equal(created, path.join(root, 'new-folder'))
  await assert.rejects(
    () => createRemoteDirectory(root, 'new-folder', policy),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/exists',
  )
})

test('U5: real disk symlink escape defense, dangling symlink EEXIST, multi-root browsing, and fail-closed allowlist', async (t) => {
  const {
    RemoteFsError,
    resolveAllowedRoots,
    validateRemoteDirectoryPath,
    listRemoteDirectory,
    createRemoteDirectory,
  } = await loadFs()
  const base = makeTempWorkspace(t)
  const rootA = path.join(base, 'root-a')
  const rootB = path.join(base, 'root-b')
  const insideDir = path.join(rootA, 'alpha')
  const hiddenDir = path.join(rootA, '.hidden')
  const outsideDir = path.join(base, 'outside')
  fs.mkdirSync(insideDir, { recursive: true })
  fs.mkdirSync(hiddenDir, { recursive: true })
  fs.mkdirSync(path.join(rootB, 'beta'), { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.writeFileSync(path.join(rootA, 'plain.txt'), 'hi')

  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir'
  fs.symlinkSync(outsideDir, path.join(rootA, 'escape-link'), symlinkType)
  fs.symlinkSync(insideDir, path.join(rootA, 'inside-link'), symlinkType)
  fs.symlinkSync(path.join(base, 'missing-target'), path.join(rootA, 'dangling-link'), symlinkType)

  const singlePolicy = { allowedRoots: [rootA], platform: process.platform, homeDir: base }
  const listedDefault = await listRemoteDirectory(undefined, singlePolicy)
  assert.equal(listedDefault.path, rootA)
  assert.equal(listedDefault.home, rootA, 'out-of-allowlist homeDir must not leak into listing.home')
  assert.deepEqual(
    listedDefault.entries.map((entry) => entry.name),
    ['alpha', 'inside-link'],
    'escaping symlink, dangling symlink, regular file, and hidden dir must be omitted',
  )

  const listedHidden = await listRemoteDirectory(rootA, singlePolicy, { includeHidden: true })
  assert.deepEqual(
    listedHidden.entries.map((entry) => entry.name),
    ['.hidden', 'alpha', 'inside-link'],
  )
  assert.equal(listedHidden.entries[0].hidden, true)

  await assert.rejects(
    () => validateRemoteDirectoryPath(path.join(rootA, 'escape-link'), singlePolicy),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
  )
  await assert.rejects(
    () => listRemoteDirectory(path.join(rootA, 'escape-link'), singlePolicy),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
  )
  await assert.rejects(
    () => createRemoteDirectory(rootA, 'dangling-link', singlePolicy),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/exists',
  )

  const multiPolicy = { allowedRoots: [rootA, rootB, path.join(base, 'missing-root')], platform: process.platform, homeDir: rootA }
  const multiRootView = await listRemoteDirectory(undefined, multiPolicy)
  assert.equal(multiRootView.path, '')
  assert.deepEqual(multiRootView.crumbs, [{ name: 'Allowed roots', path: '', hidden: false }])
  assert.deepEqual(multiRootView.entries.map((entry) => entry.path), [rootA, rootB])

  const insideMulti = await listRemoteDirectory(insideDir, multiPolicy)
  assert.deepEqual(insideMulti.crumbs, [
    { name: 'Allowed roots', path: '', hidden: false },
    { name: 'root-a', path: rootA, hidden: false },
    { name: 'alpha', path: insideDir, hidden: false },
  ])
  await assert.rejects(
    () => createRemoteDirectory('', 'blocked', multiPolicy),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/create-failed',
  )

  await assert.rejects(
    () => resolveAllowedRoots([path.join(base, 'nope-1'), 'relative/nope'], { platform: process.platform }),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unavailable',
  )
  await assert.rejects(
    () => listRemoteDirectory(undefined, { allowedRoots: [path.join(base, 'nope-1')], platform: process.platform, homeDir: base }),
    (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unavailable',
  )
})

test('U8: cross-OS abbreviateRemotePath uses remote home and platform separator', async () => {
  const { abbreviateRemotePath } = await loadPath()

  assert.equal(abbreviateRemotePath('/home/dev/repo', '/home/dev', 'linux'), '~/repo')
  assert.equal(abbreviateRemotePath('/home/dev', '/home/dev', 'linux'), '~')
  assert.equal(abbreviateRemotePath('/home/dev2/repo', '/home/dev', 'linux'), '/home/dev2/repo')
  assert.equal(abbreviateRemotePath('/home/Dev/repo', '/home/dev', 'linux'), '/home/Dev/repo')

  assert.equal(abbreviateRemotePath('C:\\Users\\dev\\repo', 'C:\\Users\\dev', 'win32'), '~\\repo')
  assert.equal(abbreviateRemotePath('C:/Users/Dev/MyRepo', 'c:\\users\\dev', 'win32'), '~\\MyRepo')
  assert.equal(abbreviateRemotePath('C:\\Users\\dev', 'C:\\Users\\dev', 'win32'), '~')
  assert.equal(abbreviateRemotePath('D:\\work\\repo', 'C:\\Users\\dev', 'win32'), 'D:\\work\\repo')

  assert.equal(abbreviateRemotePath('/home/dev/repo', undefined, 'linux'), '/home/dev/repo')
  assert.equal(abbreviateRemotePath('/home/dev/repo', '', 'linux'), '/home/dev/repo')
  assert.equal(abbreviateRemotePath('/etc', '/', 'linux'), '/etc')
})

test('A4: stalled opendir/read respects concurrency cap, aborts without awaiting close, and cleans late handle without unhandled rejections', async () => {
  const { RemoteFsError, createRemoteFsLimiter, listRemoteDirectory } = await loadFs()

  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const limiter = createRemoteFsLimiter(2)
    let resolveLateOpen
    let lateHandleClosed = false
    let stalledCloseCalled = false
    let rejectLateRead
    let markOpenStarted
    const openStarted = new Promise((resolve) => {
      markOpenStarted = resolve
    })
    let markReadStarted
    const readStarted = new Promise((resolve) => {
      markReadStarted = resolve
    })

    const lateOpendirOps = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      mkdir: async () => undefined,
      opendir: () => {
        markOpenStarted()
        return new Promise((resolve) => {
          resolveLateOpen = () =>
            resolve({
              read: () => Promise.resolve(null),
              close: async () => {
                lateHandleClosed = true
              },
            })
        })
      },
    }

    const stalledReadOps = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      mkdir: async () => undefined,
      opendir: async () => ({
        read: () => {
          markReadStarted()
          return new Promise((_, reject) => {
            rejectLateRead = reject
          })
        },
        close: () => {
          stalledCloseCalled = true
          return new Promise(() => {})
        },
      }),
    }

    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const policy = { allowedRoots: ['/mock'], platform: 'linux', homeDir: '/mock', timeoutMs: 30_000 }

    const p1 = listRemoteDirectory('/mock', policy, { fs: lateOpendirOps, limiter, signal: ac1.signal })
    const p2 = listRemoteDirectory('/mock', policy, { fs: stalledReadOps, limiter, signal: ac2.signal })
    await Promise.all([openStarted, readStarted])

    await assert.rejects(
      () => listRemoteDirectory('/mock', policy, { fs: stalledReadOps, limiter }),
      (err) => err instanceof RemoteFsError && err.code === 'too-many-invokes',
      'concurrency slot max+1 must fail fast',
    )

    ac1.abort(new Error('client hangup'))
    ac2.abort(new Error('client hangup'))

    await assert.rejects(
      () => p1,
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
    )
    await assert.rejects(
      () => p2,
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
    )

    assert.equal(stalledCloseCalled, true, 'aborted stalled read must fire-and-forget close without awaiting it')
    assert.equal(limiter.active, 0, 'limiter slots must be released after abort')

    resolveLateOpen()
    rejectLateRead(new Error('late kernel failure'))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))

    assert.equal(lateHandleClosed, true, 'late opendir resolution must close the abandoned handle')
    assert.deepEqual(unhandled, [], 'late rejections must not surface as unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('A6: post-mkdir lstat and realpath verification enforce order, reject symlink and escape, and never call rmdir', async () => {
  const { RemoteFsError, createRemoteDirectory } = await loadFs()

  for (const scenario of [
    { name: 'lstat-symlink', isSymbolicLink: true, isDirectory: false, realpathTarget: '/allowed/child' },
    { name: 'lstat-nondir', isSymbolicLink: false, isDirectory: false, realpathTarget: '/allowed/child' },
    { name: 'realpath-escape', isSymbolicLink: false, isDirectory: true, realpathTarget: '/outside/child' },
  ]) {
    const events = []
    let rmdirCalled = false
    const ops = {
      opendir: async () => ({ read: async () => null, close: async () => {} }),
      stat: async () => ({ isDirectory: () => true }),
      lstat: async (target) => {
        events.push({ op: 'lstat', target })
        return { isDirectory: () => scenario.isDirectory, isSymbolicLink: () => scenario.isSymbolicLink }
      },
      mkdir: async (target, options) => {
        events.push({ op: 'mkdir', target, options })
        return undefined
      },
      rmdir: async () => {
        rmdirCalled = true
      },
      realpath: async (target) => {
        events.push({ op: 'realpath', target })
        if (target === '/allowed/child') return scenario.realpathTarget
        return target
      },
    }

    await assert.rejects(
      () =>
        createRemoteDirectory(
          '/allowed',
          'child',
          { allowedRoots: ['/allowed'], platform: 'linux', homeDir: '/allowed' },
          { fs: ops },
        ),
      (err) =>
        err instanceof RemoteFsError &&
        err.code === 'directory-picker/create-failed' &&
        !err.message.includes('/outside/child') &&
        !err.message.includes('/allowed/child'),
      scenario.name,
    )

    const mkdirIdx = events.findIndex((e) => e.op === 'mkdir')
    const postLstatIdx = events.findIndex((e, idx) => idx > mkdirIdx && e.op === 'lstat' && e.target === '/allowed/child')
    assert.ok(mkdirIdx >= 0, `${scenario.name}: mkdir called`)
    assert.deepEqual(events[mkdirIdx], { op: 'mkdir', target: '/allowed/child', options: { recursive: false } })
    assert.ok(postLstatIdx > mkdirIdx, `${scenario.name}: lstat must run after mkdir`)
    if (scenario.name === 'realpath-escape') {
      const postRealpathIdx = events.findIndex((e, idx) => idx > postLstatIdx && e.op === 'realpath' && e.target === '/allowed/child')
      assert.ok(postRealpathIdx > postLstatIdx, 'realpath must run after post-mkdir lstat')
    }
    assert.equal(rmdirCalled, false, `${scenario.name}: must never call rmdir on failed post-mkdir check`)
  }
})

test('MF-1: abort during pending dir.close() releases limiter immediately with zero unhandledRejection, and non-abort close failure is swallowed', async () => {
  const { RemoteFsError, createRemoteFsLimiter, listRemoteDirectory } = await loadFs()
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  try {
    const limiter = createRemoteFsLimiter(1)
    let markCloseStarted
    const closeStarted = new Promise((resolve) => {
      markCloseStarted = resolve
    })
    let rejectClose
    const hangingCloseOps = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      mkdir: async () => undefined,
      opendir: async () => ({
        read: async () => null,
        close: () => {
          markCloseStarted()
          return new Promise((_, reject) => {
            rejectClose = reject
          })
        },
      }),
    }

    const ac = new AbortController()
    const policy = { allowedRoots: ['/mock'], platform: 'linux', homeDir: '/mock', timeoutMs: 30_000 }
    const pending = listRemoteDirectory('/mock', policy, { fs: hangingCloseOps, limiter, signal: ac.signal })
    await closeStarted
    ac.abort(new Error('client disconnect'))

    await assert.rejects(
      () => pending,
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable',
    )
    assert.equal(limiter.active, 0, 'limiter slot must release immediately when abort fires during close()')

    const healthyOps = {
      ...hangingCloseOps,
      opendir: async () => ({
        read: async () => null,
        close: async () => {
          throw new Error('benign close error')
        },
      }),
    }
    const followUp = await listRemoteDirectory('/mock', policy, { fs: healthyOps, limiter })
    assert.equal(followUp.path, '/mock')

    rejectClose(new Error('late close rejection'))
    await new Promise((resolve) => setImmediate(resolve))
    await new Promise((resolve) => setImmediate(resolve))
    assert.deepEqual(unhandled, [], 'late close() rejection must not trigger unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('MF-4: multi-root virtual listing honors maxEntries truncation', async () => {
  const { listRemoteDirectory } = await loadFs()
  const ops = {
    realpath: async (p) => p,
    stat: async () => ({ isDirectory: () => true }),
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
    mkdir: async () => undefined,
    opendir: async () => ({ read: async () => null, close: async () => {} }),
  }
  const listing = await listRemoteDirectory(
    undefined,
    { allowedRoots: ['/root-a', '/root-b'], platform: 'linux', homeDir: '/root-a', maxEntries: 1 },
    { fs: ops },
  )
  assert.equal(listing.path, '')
  assert.equal(listing.entries.length, 1)
  assert.equal(listing.entries[0].path, '/root-a')
  assert.equal(listing.truncated, true)
})

test('MF-5: caller abort and timeout work without AbortSignal.any or AbortSignal.timeout (Node 18 compat)', async () => {
  const { RemoteFsError, createRemoteFsLimiter, listRemoteDirectory } = await loadFs()
  const origAny = AbortSignal.any
  const origTimeout = AbortSignal.timeout
  Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true })
  Object.defineProperty(AbortSignal, 'timeout', { value: undefined, configurable: true, writable: true })
  const keepAlive = setTimeout(() => {}, 5_000)
  try {
    const limiter = createRemoteFsLimiter(2)
    const stalledOps = {
      realpath: async (p) => p,
      stat: async () => ({ isDirectory: () => true }),
      lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
      mkdir: async () => undefined,
      opendir: async () => ({
        read: () => new Promise(() => {}),
        close: async () => {},
      }),
    }

    const ac = new AbortController()
    const abortedCall = listRemoteDirectory(
      '/mock',
      { allowedRoots: ['/mock'], platform: 'linux', homeDir: '/mock', timeoutMs: 30_000 },
      { fs: stalledOps, limiter, signal: ac.signal },
    )
    await new Promise((resolve) => setImmediate(resolve))
    ac.abort(new Error('manual cancel'))
    await assert.rejects(
      () => abortedCall,
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable' && /aborted/i.test(err.message),
    )

    await assert.rejects(
      () =>
        listRemoteDirectory(
          '/mock',
          { allowedRoots: ['/mock'], platform: 'linux', homeDir: '/mock', timeoutMs: 30 },
          { fs: stalledOps, limiter },
        ),
      (err) => err instanceof RemoteFsError && err.code === 'directory-picker/unreadable' && /timed out/i.test(err.message),
    )
    assert.equal(limiter.active, 0)
  } finally {
    clearTimeout(keepAlive)
    Object.defineProperty(AbortSignal, 'any', { value: origAny, configurable: true, writable: true })
    Object.defineProperty(AbortSignal, 'timeout', { value: origTimeout, configurable: true, writable: true })
  }
})

test('A8: 100,000-entry streaming dir stops at maxEntries with truncated=true', async () => {
  const { listRemoteDirectory } = await loadFs()
  const TOTAL = 100_000
  const MAX_ENTRIES = 250
  let readCount = 0
  let closed = false

  const ops = {
    realpath: async (target) => target,
    stat: async () => ({ isDirectory: () => true }),
    lstat: async () => ({ isDirectory: () => true, isSymbolicLink: () => false }),
    mkdir: async () => undefined,
    opendir: async () => ({
      read: async () => {
        if (readCount >= TOTAL) return null
        const idx = String(TOTAL - readCount).padStart(6, '0')
        readCount += 1
        return makeFakeDirent(`dir-${idx}`)
      },
      close: async () => {
        closed = true
      },
    }),
  }

  const listing = await listRemoteDirectory(
    '/huge',
    { allowedRoots: ['/huge'], platform: 'linux', homeDir: '/huge', maxEntries: MAX_ENTRIES },
    { fs: ops },
  )

  assert.equal(listing.truncated, true)
  assert.equal(listing.entries.length, MAX_ENTRIES)
  assert.equal(readCount, MAX_ENTRIES + 1, 'must stop streaming as soon as entry maxEntries+1 is observed')
  assert.equal(closed, true)
  assert.equal(listing.entries[0].name, 'dir-099751')
  assert.equal(listing.entries[MAX_ENTRIES - 1].name, 'dir-100000')
})
