import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createHookRuntime,
  findAll,
  findOne,
  loadClientModule,
  makeJsxRuntime,
} from './helpers/client-bundle-harness.mjs'

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

function setupBrowserEnv(t, { standalone = false } = {}) {
  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')

  const win = {
    matchMedia: (query) => ({ matches: standalone && query === '(display-mode: standalone)' }),
    navigator: { userAgent: IOS_UA, maxTouchPoints: 5, standalone },
  }
  const nav = {
    userAgent: IOS_UA,
    maxTouchPoints: 5,
    standalone,
    canShare: () => true,
    share: async () => {},
  }
  const doc = { documentElement: { dataset: {} } }

  Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', { value: nav, configurable: true, writable: true })

  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window
    else Object.defineProperty(globalThis, 'window', prevWindow)
    if (prevDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', prevDocument)
    if (prevNavigator === undefined) delete globalThis.navigator
    else Object.defineProperty(globalThis, 'navigator', prevNavigator)
  })
}

function loadRemoteFileDownload(runtime) {
  return loadClientModule('./client/RemoteFileDownload.js', {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': new Proxy({}, { get: () => () => null }),
  })
}

function makeActionSpy() {
  const calls = []
  return {
    calls,
    fileActions: {
      statSize: async (...args) => {
        calls.push(['statSize', ...args])
        return 1024
      },
      share: async (...args) => {
        calls.push(['share', ...args])
        return 'shared'
      },
      download: async (...args) => {
        calls.push(['download', ...args])
        return 'downloaded'
      },
      smart: async (...args) => {
        calls.push(['smart', ...args])
        return 'shared'
      },
      dispose: () => {},
    },
  }
}

test('0.4.0-alpha.2 DocumentDownload and DocumentUnpreviewableDownload forward hostId to statSize, share, and download', async (t) => {
  setupBrowserEnv(t)
  const runtime = createHookRuntime({ expand: new Set(['DocumentFileActions', 'FileActionButton']) })
  t.after(() => runtime.cleanup())
  const mod = loadRemoteFileDownload(runtime)

  for (const [label, Component, hostId] of [
    ['DocumentDownload', mod.DocumentDownload, 'ssh-host-1'],
    ['DocumentUnpreviewableDownload', mod.DocumentUnpreviewableDownload, 'ssh-host-2'],
  ]) {
    const spy = makeActionSpy()
    const compRuntime = createHookRuntime({ expand: new Set(['DocumentFileActions', 'FileActionButton']) })
    const compMod = loadRemoteFileDownload(compRuntime)
    const Target = label === 'DocumentDownload' ? compMod.DocumentDownload : compMod.DocumentUnpreviewableDownload
    try {
      const tree = compRuntime.render(Target, {
        sessionId: 'zr~aaaa1111~s1',
        t: (k) => k,
        fileActions: spy.fileActions,
        absolutePath: '/ws/report.pdf',
        hostId,
      })
      await new Promise((resolve) => setImmediate(resolve))

      const shareBtn = findOne(tree, (n) => n.type === 'button' && n.props?.['data-zr-file-action'] === 'share')
      const downloadBtn = findOne(tree, (n) => n.type === 'button' && n.props?.['data-zr-file-action'] === 'download')

      await shareBtn.props.onClick()
      await downloadBtn.props.onClick()

      assert.deepEqual(
        spy.calls,
        [
          ['statSize', 'zr~aaaa1111~s1', '/ws/report.pdf', hostId],
          ['share', 'zr~aaaa1111~s1', '/ws/report.pdf', hostId],
          ['download', 'zr~aaaa1111~s1', '/ws/report.pdf', hostId],
        ],
        `${label} must forward hostId to statSize, share, and download`,
      )
    } finally {
      compRuntime.cleanup()
    }
  }
  assert.equal(typeof mod.DocumentDownload, 'function')
  assert.equal(typeof mod.DocumentUnpreviewableDownload, 'function')
})

test('0.4.0-alpha.2 DocumentDownload forwards hostId on iOS standalone share-save layout and legacy saveFile fallback, and stays compatible with 0.3.0 callers omitting hostId', async (t) => {
  setupBrowserEnv(t, { standalone: true })

  // 1. iOS standalone share-save single button forwards hostId to share.
  const standaloneSpy = makeActionSpy()
  const standaloneRuntime = createHookRuntime({ expand: new Set(['DocumentFileActions', 'FileActionButton']) })
  const standaloneMod = loadRemoteFileDownload(standaloneRuntime)
  try {
    const tree = standaloneRuntime.render(standaloneMod.DocumentDownload, {
      sessionId: 'zr~aaaa1111~s1',
      t: (k) => k,
      fileActions: standaloneSpy.fileActions,
      absolutePath: '/ws/deck.pdf',
      hostId: 'ssh-host-ios',
    })
    await new Promise((resolve) => setImmediate(resolve))
    const buttons = findAll(tree, (n) => n.type === 'button' && n.props?.['data-zr-file-action'] !== undefined)
    assert.equal(buttons.length, 1, 'iOS standalone PWA collapses to a single Share / Save button')
    assert.equal(buttons[0].props['data-zr-file-action'], 'share')
    await buttons[0].props.onClick()
    assert.deepEqual(standaloneSpy.calls, [
      ['statSize', 'zr~aaaa1111~s1', '/ws/deck.pdf', 'ssh-host-ios'],
      ['share', 'zr~aaaa1111~s1', '/ws/deck.pdf', 'ssh-host-ios'],
    ])
  } finally {
    standaloneRuntime.cleanup()
  }

  // 2. Legacy saveFile prop (resolveActions wrapper) forwards hostId.
  const saveCalls = []
  const legacyRuntime = createHookRuntime({ expand: new Set(['DocumentFileActions', 'FileActionButton']) })
  const legacyMod = loadRemoteFileDownload(legacyRuntime)
  try {
    const tree = legacyRuntime.render(legacyMod.DocumentDownload, {
      sessionId: 'zr~aaaa1111~s1',
      t: (k) => k,
      saveFile: async (sid, filePath, hostId) => {
        saveCalls.push([sid, filePath, hostId])
      },
      absolutePath: '/ws/archive.bin',
      hostId: 'ssh-host-legacy',
    })
    const btn = findOne(tree, (n) => n.type === 'button' && n.props?.['data-zr-file-action'] !== undefined)
    await btn.props.onClick()
    assert.deepEqual(saveCalls, [['zr~aaaa1111~s1', '/ws/archive.bin', 'ssh-host-legacy']])
  } finally {
    legacyRuntime.cleanup()
  }

  // 3. 0.3.0 caller without hostId still works cleanly with undefined hostId.
  const compatSpy = makeActionSpy()
  const compatRuntime = createHookRuntime({ expand: new Set(['DocumentFileActions', 'FileActionButton']) })
  const compatMod = loadRemoteFileDownload(compatRuntime)
  try {
    const tree = compatRuntime.render(compatMod.DocumentUnpreviewableDownload, {
      sessionId: 'zr~aaaa1111~s1',
      t: (k) => k,
      fileActions: compatSpy.fileActions,
      absolutePath: '/ws/old-host.pdf',
    })
    await new Promise((resolve) => setImmediate(resolve))
    const btn = findOne(tree, (n) => n.type === 'button' && n.props?.['data-zr-file-action'] === 'share')
    await btn.props.onClick()
    assert.deepEqual(compatSpy.calls, [
      ['statSize', 'zr~aaaa1111~s1', '/ws/old-host.pdf'],
      ['share', 'zr~aaaa1111~s1', '/ws/old-host.pdf', undefined],
    ])
  } finally {
    compatRuntime.cleanup()
  }
})
