// dsh-zen-remote · 2.2.6 remote artifact download (src/client/remote-file-save.ts)
// The read window is the ONLY shape that works against the host's caps: a
// ranged read is limited by `Config.maxBytes` (2 MiB by default) and a
// rangeless read by `maxFileBytes` (32 MiB), so a produced file of any size
// must be pulled window by window. These tests drive the pure collector with
// a fake reader — no DOM, no DSH — and pin the two behaviors that make it
// safe: it stops on the host's own `eof`, and it adapts DOWN when the host
// names a smaller window in `details.limit`, instead of failing the download.
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

/** A fake file served in fixed windows. */
function fileReader(bytes, { honorEof = true, ignoreRange = false } = {}) {
  const calls = []
  const read = async ({ offset, length }) => {
    calls.push({ offset, length })
    if (ignoreRange) {
      // A pathological host: always the whole file, never eof — the loop must
      // stop on the chunk guard, not spin forever.
      return { ok: true, value: { data: bytes, eof: false } }
    }
    const slice = bytes.subarray(offset, offset + length)
    const eof = honorEof ? offset + slice.byteLength >= bytes.byteLength : false
    return { ok: true, value: { data: slice, eof } }
  }
  return { read, calls }
}

test('downloadFileNameOf: last segment of a POSIX or Windows path, never blank', async () => {
  const { downloadFileNameOf } = await import('../src/client/remote-file-save.ts')
  assert.equal(downloadFileNameOf('/root/Desktop/report.docx'), 'report.docx')
  assert.equal(downloadFileNameOf('C:\\Users\\me\\Desktop\\交付物.xlsx'), '交付物.xlsx')
  assert.equal(downloadFileNameOf('/tmp/'), 'download')
  assert.equal(downloadFileNameOf('   '), 'download')
  assert.equal(downloadFileNameOf('plain.txt'), 'plain.txt')
})

test('collectRemoteFile: windows are concatenated in order and the read stops on eof', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7])
  const { read, calls } = fileReader(bytes)
  const out = await collectRemoteFile(read, 3)
  assert.deepEqual([...out], [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(calls, [
    { offset: 0, length: 3 },
    { offset: 3, length: 3 },
    { offset: 6, length: 3 },
  ], 'one round trip per window, offsets advance by the bytes actually read')
})

test('collectRemoteFile: an exact-multiple file ends on the empty window after eof', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([9, 8, 7, 6])
  const { read } = fileReader(bytes)
  const out = await collectRemoteFile(read, 2)
  assert.deepEqual([...out], [9, 8, 7, 6])
})

test('collectRemoteFile: an empty file is one empty window and an empty result', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const { read } = fileReader(new Uint8Array(0))
  const out = await collectRemoteFile(read, 4)
  assert.equal(out.byteLength, 0)
})

test('collectRemoteFile: a host-declared smaller window adapts down instead of failing', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6])
  const calls = []
  const read = async ({ offset, length }) => {
    calls.push({ offset, length })
    if (length > 2) {
      return { ok: false, error: { code: 'workspace-file/too-large', details: { limit: 2 } } }
    }
    const slice = bytes.subarray(offset, offset + length)
    return { ok: true, value: { data: slice, eof: offset + slice.byteLength >= bytes.byteLength } }
  }
  const out = await collectRemoteFile(read, 4)
  assert.deepEqual([...out], [1, 2, 3, 4, 5, 6])
  assert.deepEqual(calls.slice(0, 2), [
    { offset: 0, length: 4 },
    { offset: 0, length: 2 },
  ], 'the refused window is retried at the SAME offset with the host limit')
})

test('collectRemoteFile: other refusals throw their code (the button shows failure)', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const read = async () => ({ ok: false, error: { code: 'not-shared' } })
  await assert.rejects(collectRemoteFile(read, 4), /not-shared/)
})

test('collectRemoteFile: a reader that never advances is stopped by the chunk guard', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([1, 2])
  const { read } = fileReader(bytes, { ignoreRange: true })
  await assert.rejects(collectRemoteFile(read, 2), /too-many-chunks/)
})

/** A fake card tree: the action button's `closest` returns the card, whose
 * `querySelector` returns the preview button carrying the host's title. */
function fakeCard(title) {
  const preview = {
    closest: () => null,
    querySelector: () => null,
    getAttribute: (name) => (name === 'title' ? title : null),
  }
  const card = {
    closest: () => null,
    querySelector: (selector) => (selector === 'button[title]' ? preview : null),
    getAttribute: () => null,
  }
  const button = {
    closest: (selector) => (selector === '[data-presented-file]' ? card : null),
    querySelector: () => null,
    getAttribute: () => null,
  }
  return button
}

test('downloadPathFromCard: reads the card preview button\'s resolved path', async () => {
  const { downloadPathFromCard } = await import('../src/client/remote-file-save.ts')
  assert.equal(downloadPathFromCard(fakeCard('/root/Desktop/出图/report.docx')), '/root/Desktop/出图/report.docx')
  assert.equal(downloadPathFromCard(fakeCard('  C:\\work\\交付.pptx  ')), 'C:\\work\\交付.pptx')
})

test('downloadPathFromCard: no card / no title / blank title resolve to undefined (never a guess)', async () => {
  const { downloadPathFromCard } = await import('../src/client/remote-file-save.ts')
  assert.equal(downloadPathFromCard(null), undefined)
  assert.equal(downloadPathFromCard(fakeCard(null)), undefined)
  assert.equal(downloadPathFromCard(fakeCard('   ')), undefined)
  assert.equal(downloadPathFromCard({ closest: () => null, querySelector: () => null, getAttribute: () => null }), undefined)
})

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
const ANDROID_CHROMIUM_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36'

function fakeDocument() {
  const anchors = []
  const removed = []
  const body = {
    append(el) { anchors.push(el) },
  }
  return {
    anchors,
    removed,
    body,
    createElement(tag) {
      if (tag !== 'a') return {}
      const anchor = {
        href: '',
        download: '',
        rel: '',
        style: {},
        clicks: 0,
        click() { this.clicks += 1 },
        remove() { removed.push(anchor) },
      }
      return anchor
    },
  }
}

function makeRemoteFiles({ statBytes = 16, statError, bytes = new TextEncoder().encode('%PDF-1.4 fixture') } = {}) {
  const calls = { stat: 0, readBytes: 0, chunks: [] }
  const files = {
    async stat() {
      calls.stat += 1
      if (statError !== undefined) return { ok: false, error: { code: statError } }
      return { ok: true, value: { absolutePath: '/ws/report.pdf', bytes: statBytes } }
    },
    async readBytes(sessionId, path, options) {
      calls.readBytes += 1
      calls.chunks.push({ sessionId, path, options })
      const offset = options.range?.offset ?? 0
      const length = options.range?.length ?? bytes.byteLength
      const slice = bytes.subarray(offset, offset + length)
      return { ok: true, value: { data: slice, eof: offset + slice.byteLength >= bytes.byteLength } }
    },
  }
  return { files, calls }
}

function makeClientCtx(files) {
  return {
    get(name) {
      return name === 'remote.workspaceFiles' ? files : undefined
    },
  }
}

function makeError(name) {
  const error = new Error(name)
  error.name = name
  return error
}

test('KMN-60 platform Web Share whitelist: Android Chromium uses Blink FILE_TYPES.md, iOS allows every format', async () => {
  const {
    WEB_SHARE_MAX_BYTES,
    WEB_SHARE_NOT_ALLOWED_TTL_MS,
    isBlinkShareAllowedFileName,
    isShareFileAllowedOnPlatform,
    canWebShareFileName,
  } = await import('../src/client/remote-file-save.ts')
  assert.equal(WEB_SHARE_MAX_BYTES, 32 * 1024 * 1024)
  assert.equal(WEB_SHARE_NOT_ALLOWED_TTL_MS, 60_000)
  for (const name of ['a.pdf', 'b.png', 'c.txt', 'd.csv', 'e.mp4', 'f.webp', 'g.svg', 'h.mp3']) {
    assert.equal(isShareFileAllowedOnPlatform(name, ANDROID_CHROMIUM_UA), true, `Android Chromium allows ${name}`)
  }
  for (const name of ['a.docx', 'b.xlsx', 'c.pptx', 'd.md', 'e.zip', 'f.office', 'plain']) {
    assert.equal(isBlinkShareAllowedFileName(name), false, `Blink list excludes ${name}`)
    assert.equal(isShareFileAllowedOnPlatform(name, ANDROID_CHROMIUM_UA), false, `Android Chromium downgrades ${name}`)
  }
  for (const name of ['a.docx', 'b.xlsx', 'c.pptx', 'd.md', 'e.zip', 'plain', 'notes.unknown']) {
    assert.equal(isShareFileAllowedOnPlatform(name, IOS_UA), true, `iOS shares ${name}`)
  }
  assert.equal(isShareFileAllowedOnPlatform('a.docx', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5), true, 'iPadOS desktop UA shares all formats')
  assert.equal(canWebShareFileName('a.pdf', undefined), false)
  assert.equal(canWebShareFileName('a.docx', { userAgent: ANDROID_CHROMIUM_UA, share: async () => {} }), false)
  assert.equal(canWebShareFileName('a.pdf', { userAgent: ANDROID_CHROMIUM_UA, share: async () => {}, canShare: () => true }), true)
  assert.equal(canWebShareFileName('a.pdf', { userAgent: ANDROID_CHROMIUM_UA, share: async () => {}, canShare: () => false }), false)
  assert.equal(canWebShareFileName('a.pdf', { userAgent: IOS_UA, share: async () => {} }), true)
})

test('KMN-60 via-gateway download uses a ticket + hidden anchor download without target=_blank', async () => {
  const { createRemoteFileActions, FILE_TICKET_ROUTE, FILE_DOWNLOAD_ROUTE } = await import('../src/client/remote-file-save.ts')
  const doc = fakeDocument()
  const requests = []
  const env = {
    window: { __DSH_PWA__: {} },
    document: doc,
    fetch: async (url, init) => {
      requests.push({ url, init })
      return new Response(JSON.stringify({ ok: true, ticket: 'ticket-1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
  const { files } = makeRemoteFiles()
  const actions = createRemoteFileActions(makeClientCtx(files), env)
  const outcome = await actions.download('local-session', '/ws/report.pdf')
  assert.equal(outcome, 'downloaded')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, FILE_TICKET_ROUTE)
  assert.equal(requests[0].init.method, 'POST')
  assert.deepEqual(JSON.parse(requests[0].init.body), { sessionId: 'local-session', path: '/ws/report.pdf' })
  assert.equal(doc.anchors.length, 1)
  const anchor = doc.anchors[0]
  assert.equal(anchor.href, `${FILE_DOWNLOAD_ROUTE}?ticket=ticket-1`)
  assert.equal(anchor.download, 'report.pdf')
  assert.equal(anchor.rel, 'noopener')
  assert.equal('target' in anchor, false, 'download anchor must not carry target=_blank')
  assert.equal(anchor.style.display, 'none')
  assert.equal(anchor.clicks, 1)
  assert.equal(doc.removed.length, 1)
  actions.dispose()
})

test('KMN-60 old host 404 on ticket falls back to relay Blob with exact MIME; virtual zr~ always keeps the relay Blob', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const doc = fakeDocument()
  let objectUrls = 0
  const savedBlobs = []
  const fetchCalls = []
  const env = {
    window: { __DSH_PWA__: {} },
    document: doc,
    fetch: async (url) => {
      fetchCalls.push(url)
      return new Response('not found', { status: 404 })
    },
    createObjectURL: (blob) => {
      objectUrls += 1
      savedBlobs.push(blob)
      return `blob:test-${objectUrls}`
    },
    revokeObjectURL: () => {},
  }
  const { files, calls } = makeRemoteFiles({
    statBytes: 16,
    bytes: new TextEncoder().encode('fixture-docx'),
  })
  const actions = createRemoteFileActions(makeClientCtx(files), env)

  const fallback = await actions.download('local-session', '/ws/report.docx')
  assert.equal(fallback, 'downloaded')
  assert.equal(fetchCalls.length, 1, 'ticket attempted first')
  assert.ok(calls.readBytes >= 1, '404 ticket falls back to relayed readBytes')
  assert.equal(savedBlobs.length, 1)
  assert.equal(savedBlobs[0].type, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(doc.anchors[0].href, 'blob:test-1')
  assert.equal(doc.anchors[0].download, 'report.docx')
  assert.equal(doc.anchors[0].rel, 'noopener')
  assert.equal('target' in doc.anchors[0], false)

  fetchCalls.length = 0
  const virtual = await actions.download('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(virtual, 'downloaded')
  assert.equal(fetchCalls.length, 0, 'zr~ virtual session never requests a host ticket')
  assert.equal(savedBlobs.length, 2)
  assert.equal(savedBlobs[1].type, 'application/pdf')
  assert.equal(doc.anchors[1].download, 'report.pdf')
  actions.dispose()
})

test('KMN-60 structured ticket 404 throws its error code instead of falling back to Blob', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  for (const code of ['file-not-found', 'session-not-found']) {
    const doc = fakeDocument()
    const savedBlobs = []
    const fetchCalls = []
    const env = {
      window: { __DSH_PWA__: {} },
      document: doc,
      fetch: async (url) => {
        fetchCalls.push(url)
        return new Response(JSON.stringify({ ok: false, error: { code, message: code } }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      },
      createObjectURL: (blob) => {
        savedBlobs.push(blob)
        return 'blob:must-not-be-used'
      },
      revokeObjectURL: () => {},
    }
    const { files, calls } = makeRemoteFiles()
    const actions = createRemoteFileActions(makeClientCtx(files), env)
    await assert.rejects(
      () => actions.download('local-session', '/ws/missing.docx'),
      (error) => error instanceof Error && error.message === code,
      `structured 404 ${code} must throw its error code`,
    )
    assert.equal(fetchCalls.length, 1, `${code}: one ticket request is enough`)
    assert.equal(calls.readBytes, 0, `${code}: must not fall back to relayed readBytes`)
    assert.equal(savedBlobs.length, 0, `${code}: must not create a Blob fallback`)
    assert.equal(doc.anchors.length, 0, `${code}: must not trigger a ticket download`)
    actions.dispose()
  }
})

test('KMN-60 Web Share: iOS small files share with exact File name/type; >32 MiB and Android non-whitelist downgrade to download', async () => {
  const { createRemoteFileActions, WEB_SHARE_MAX_BYTES } = await import('../src/client/remote-file-save.ts')
  const shares = []
  let shareResult = async () => {}
  const nav = {
    userAgent: IOS_UA,
    maxTouchPoints: 5,
    canShare: () => true,
    share: async (data) => {
      shares.push(data)
      return shareResult(data)
    },
  }
  const files = makeRemoteFiles({ statBytes: 12, bytes: new TextEncoder().encode('%PDF-1.4 ok') })
  const doc = fakeDocument()
  const actions = createRemoteFileActions(makeClientCtx(files.files), {
    window: { __DSH_PWA__: {} },
    document: doc,
    navigator: nav,
    createObjectURL: () => 'blob:test',
    revokeObjectURL: () => {},
  })
  const shared = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(shared, 'shared')
  assert.equal(shares.length, 1)
  assert.equal(shares[0].files.length, 1)
  assert.equal(shares[0].files[0].name, 'report.pdf')
  assert.equal(shares[0].files[0].type, 'application/pdf')
  assert.equal(doc.anchors.length, 0, 'a shared file must not also download')

  // Android Chromium excludes .docx from Web Share: stream download directly.
  shares.length = 0
  const android = { ...nav, userAgent: ANDROID_CHROMIUM_UA, canShare: () => true }
  const docx = makeRemoteFiles({ statBytes: 12, bytes: new TextEncoder().encode('docx-bytes') })
  const androidActions = createRemoteFileActions(makeClientCtx(docx.files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: android,
    createObjectURL: () => 'blob:android',
    revokeObjectURL: () => {},
  })
  const downgraded = await androidActions.smart('zr~aaaa1111~s1', '/ws/report.docx')
  assert.equal(downgraded, 'downloaded')
  assert.equal(shares.length, 0)
  assert.ok(docx.calls.readBytes >= 1, 'non-whitelisted Android file streams instead of sharing')

  // > 32 MiB on iOS downgrades to the streaming ticket download without reading bytes.
  const oversize = makeRemoteFiles({ statBytes: WEB_SHARE_MAX_BYTES + 1 })
  const ticketCalls = []
  const docOversize = fakeDocument()
  const oversizeActions = createRemoteFileActions(makeClientCtx(oversize.files), {
    window: { __DSH_PWA__: {} },
    document: docOversize,
    navigator: nav,
    fetch: async (url) => {
      ticketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'big-ticket' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  shares.length = 0
  const beforeReads = oversize.calls.readBytes
  const bigOutcome = await oversizeActions.smart('local-session', '/ws/huge.pdf')
  assert.equal(bigOutcome, 'downloaded')
  assert.equal(shares.length, 0, 'over-limit file must not be passed to navigator.share')
  assert.equal(oversize.calls.readBytes, beforeReads, 'oversize downgrade never reads the whole file')
  assert.deepEqual(ticketCalls, ['/_dsh/zen-remote/file-ticket'])
  assert.equal(docOversize.anchors[0].href, '/_dsh/zen-remote/file-download?ticket=big-ticket')

  // Exactly 32 MiB remains eligible (boundary), and AbortError silently resets.
  const boundary = makeRemoteFiles({ statBytes: WEB_SHARE_MAX_BYTES, bytes: new Uint8Array(4) })
  const abortNav = { ...nav, share: async () => { throw makeError('AbortError') } }
  const boundaryActions = createRemoteFileActions(makeClientCtx(boundary.files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: abortNav,
  })
  const aborted = await boundaryActions.smart('zr~aaaa1111~s1', '/ws/at-limit.pdf')
  assert.equal(aborted, 'aborted')
  actions.dispose()
  androidActions.dispose()
  oversizeActions.dispose()
  boundaryActions.dispose()
})

test('KMN-60 NotAllowedError caches the prepared File for 60s and the second click calls navigator.share synchronously', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  let clock = 1_000_000
  const shareCalls = []
  let withinGesture = false
  let shareImpl = async () => { throw makeError('NotAllowedError') }
  const nav = {
    userAgent: IOS_UA,
    maxTouchPoints: 5,
    canShare: () => true,
    share: (data) => {
      shareCalls.push({ sync: withinGesture, data })
      return shareImpl(data)
    },
  }
  const { files, calls } = makeRemoteFiles({ statBytes: 12, bytes: new TextEncoder().encode('%PDF-1.4 ok') })
  const actions = createRemoteFileActions(makeClientCtx(files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: nav,
    now: () => clock,
  })
  const first = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(first, 'ready')
  assert.equal(shareCalls.length, 1)
  assert.equal(calls.stat, 1)
  assert.equal(calls.readBytes, 1)

  clock += 10_000
  shareImpl = async () => {}
  withinGesture = true
  const pending = actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  withinGesture = false
  const second = await pending
  assert.equal(second, 'shared')
  assert.equal(shareCalls.length, 2)
  assert.equal(shareCalls[1].sync, true, 'cached ready click calls navigator.share synchronously inside the gesture')
  assert.equal(calls.stat, 1, 'ready click reuses the prepared File without re-statting')
  assert.equal(calls.readBytes, 1, 'ready click reuses the prepared File without re-reading')

  // After the 60s cache expires, the action reads again instead of using the stale File.
  clock += 60_001
  // Build a fresh ready entry first so the expiry path is exercised.
  shareImpl = async () => { throw makeError('NotAllowedError') }
  await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  const statAfterSecondReady = calls.stat
  const readsAfterSecondReady = calls.readBytes
  clock += 10_000
  shareImpl = async () => {}
  const beforeExpiry = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(beforeExpiry, 'shared')
  assert.equal(calls.stat, statAfterSecondReady, 'not expired yet: still cached')
  clock += 60_001
  const afterExpiry = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(afterExpiry, 'shared')
  assert.equal(calls.stat, statAfterSecondReady + 1, 'expired cache triggers a new stat')
  assert.equal(calls.readBytes, readsAfterSecondReady + 1, 'expired cache triggers a new read')
  actions.dispose()
})

test('KMN-60 canShare false downgrades to download instead of throwing', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const shares = []
  const nav = {
    userAgent: IOS_UA,
    maxTouchPoints: 5,
    canShare: () => false,
    share: async (data) => { shares.push(data) },
  }
  const blobs = []
  const files = makeRemoteFiles({ statBytes: 12, bytes: new TextEncoder().encode('%PDF-1.4 ok') })
  const actions = createRemoteFileActions(makeClientCtx(files.files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: nav,
    createObjectURL: (blob) => { blobs.push(blob); return 'blob:fallback' },
    revokeObjectURL: () => {},
  })
  const outcome = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(outcome, 'downloaded')
  assert.equal(shares.length, 0)
  assert.equal(blobs.length, 1)
  assert.equal(blobs[0].type, 'application/pdf')
  actions.dispose()
})

test('review path resolver uses turn cwd, follows file selection changes, and keeps absolute paths', async () => {
  const {
    createReviewPathResolver,
    resolveReviewFilePath,
    reviewSummaryUrlForAction,
  } = await import('../src/client/remote-file-save.ts')
  assert.equal(resolveReviewFilePath('src/a.ts', '/project/v1'), '/project/v1/src/a.ts')
  assert.equal(resolveReviewFilePath('src/a.ts', '/project/v1/'), '/project/v1/src/a.ts')
  assert.equal(resolveReviewFilePath('./src/a.ts', '/project/v1'), '/project/v1/src/a.ts')
  assert.equal(resolveReviewFilePath('/project/v1/abs.ts', '/project'), '/project/v1/abs.ts')
  assert.equal(resolveReviewFilePath('C:\\work\\a.ts', '/project/v1'), 'C:\\work\\a.ts')
  assert.equal(resolveReviewFilePath('src/a.ts', undefined), 'src/a.ts')
  assert.equal(reviewSummaryUrlForAction('api/changes.open?sessionId=s1&seq=42&index=0'), '/api/changes.summary?sessionId=s1&seq=42')
  assert.equal(reviewSummaryUrlForAction('api/changes.open?sessionId=s1&index=0'), undefined)
  assert.equal(reviewSummaryUrlForAction('api/present.open?sessionId=s1&seq=42'), undefined)

  let rawPath = 'turn-files/old.md'
  let actionUrl = 'api/changes.open?sessionId=s1&seq=42&index=0'
  const fetchCalls = []
  const resolver = createReviewPathResolver({
    readRawPath: () => rawPath,
    readActionUrl: () => actionUrl,
    fetchImpl: async (url) => {
      fetchCalls.push(url)
      return new Response(JSON.stringify({
        turn: 7,
        cwd: '/project/v1',
        files: [
          { path: 'turn-files/old.md', display: 'turn-files/old.md', added: 1, deleted: 0 },
          { path: 'turn-files/new.md', display: 'turn-files/new.md', added: 2, deleted: 0 },
        ],
        total: 2,
        added: 3,
        deleted: 0,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  assert.equal(resolver.sync(), undefined, 'turn cwd is not known until the summary is loaded')
  assert.equal(await resolver.resolve(), '/project/v1/turn-files/old.md')
  assert.equal(fetchCalls.length, 1)
  assert.equal(resolver.sync(), '/project/v1/turn-files/old.md')

  // The review selector button now points at the second file while the
  // history turn directory stays /project/v1 (not the current /project).
  rawPath = 'turn-files/new.md'
  actionUrl = 'api/changes.open?sessionId=s1&seq=42&index=1'
  assert.equal(resolver.sync(), undefined, 'switching files invalidates the cached resolved path')
  assert.equal(await resolver.resolve(), '/project/v1/turn-files/new.md')
  assert.equal(fetchCalls.length, 1, 'the same turn summary coordinates are reused')
  assert.equal(resolver.sync(), '/project/v1/turn-files/new.md')

  rawPath = '/elsewhere/absolute.md'
  actionUrl = 'api/changes.open?sessionId=s1&seq=42&index=2'
  assert.equal(await resolver.resolve(), '/elsewhere/absolute.md')

  const unavailable = createReviewPathResolver({
    readRawPath: () => 'rel/fallback.txt',
    readActionUrl: () => 'api/changes.open?sessionId=s1&seq=43&index=0',
    fetchImpl: async () => new Response('missing', { status: 404 }),
  })
  await assert.rejects(
    () => unavailable.resolve(),
    (error) => error instanceof Error
      && error.message === 'review-turn-cwd-unavailable'
      && error.code === 'review-turn-cwd-unavailable',
  )
  assert.equal(unavailable.sync(), undefined, 'a failed summary must not cache the raw relative path')
  const withoutTurnCoordinates = createReviewPathResolver({
    readRawPath: () => 'rel/standalone.txt',
    readActionUrl: () => 'api/present.open?sessionId=s1&seq=1',
  })
  assert.equal(await withoutTurnCoordinates.resolve(), 'rel/standalone.txt')
})

test('review resolver refetches after transient summary failure and never tickets an unconfirmed relative path', async () => {
  const { createReviewPathResolver, createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  let summaryCalls = 0
  const resolver = createReviewPathResolver({
    readRawPath: () => 'turn-files/old.md',
    readActionUrl: () => 'api/changes.open?sessionId=s1&seq=42&index=0',
    fetchImpl: async () => {
      summaryCalls += 1
      if (summaryCalls === 1) return new Response('temporarily unavailable', { status: 503 })
      return new Response(JSON.stringify({
        turn: 7,
        cwd: '/project/v1',
        files: [{ path: 'turn-files/old.md', display: 'turn-files/old.md', added: 1, deleted: 0 }],
        total: 1,
        added: 1,
        deleted: 0,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  await assert.rejects(
    () => resolver.resolve(),
    (error) => error instanceof Error && error.message === 'review-turn-cwd-unavailable',
  )
  assert.equal(summaryCalls, 1)
  assert.equal(resolver.sync(), undefined, 'transient failure is not cached')
  assert.equal(await resolver.resolve(), '/project/v1/turn-files/old.md', 'the retry fetches the summary again')
  assert.equal(summaryCalls, 2)
  assert.equal(resolver.sync(), '/project/v1/turn-files/old.md')

  let persistentCalls = 0
  const ticketCalls = []
  const failedSummary = createReviewPathResolver({
    readRawPath: () => 'turn-files/old.md',
    readActionUrl: () => 'api/changes.open?sessionId=s1&seq=44&index=0',
    fetchImpl: async () => {
      persistentCalls += 1
      if (persistentCalls === 1) throw new Error('network down')
      return new Response('missing', { status: 404 })
    },
  })
  const files = makeRemoteFiles({ statBytes: 10, bytes: new TextEncoder().encode('0123456789') })
  const actions = createRemoteFileActions(makeClientCtx(files.files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    fetch: async (url) => {
      ticketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'should-not-happen' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    await assert.rejects(
      async () => {
        const path = await failedSummary.resolve()
        await actions.smart('local-session', path)
      },
      (error) => error instanceof Error && error.message === 'review-turn-cwd-unavailable',
    )
    assert.equal(persistentCalls, attempt, 'every click retries the failed summary')
    assert.equal(failedSummary.sync(), undefined)
  }
  assert.deepEqual(ticketCalls, [], 'an unconfirmed relative path must never reach file-ticket signing')
  actions.dispose()
})

test('Android Chromium share MIME uses audio/x-m4a and text/html for ehtml/shtm/shtml', async () => {
  const { mimeTypeForFileName, shareMimeTypeForFileName } = await import('../src/mime-types.ts')
  assert.equal(mimeTypeForFileName('clip.m4a'), 'audio/mp4', 'HTTP downloads keep the standard m4a MIME')
  assert.equal(shareMimeTypeForFileName('clip.m4a'), 'audio/x-m4a')
  for (const name of ['page.ehtml', 'page.shtm', 'page.shtml']) {
    assert.equal(mimeTypeForFileName(name), 'text/html', `${name} download MIME`)
    assert.equal(shareMimeTypeForFileName(name), 'text/html', `${name} share MIME`)
  }
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  for (const [name, expectedType] of [
    ['clip.m4a', 'audio/x-m4a'],
    ['page.ehtml', 'text/html'],
    ['page.shtm', 'text/html'],
    ['page.shtml', 'text/html'],
  ]) {
    const seen = []
    const nav = {
      userAgent: ANDROID_CHROMIUM_UA,
      canShare: (data) => {
        seen.push({ probe: data.files[0].type })
        return true
      },
      share: async (data) => {
        seen.push({ share: data.files[0].type })
      },
    }
    const files = makeRemoteFiles({ statBytes: 10, bytes: new TextEncoder().encode('0123456789') })
    const actions = createRemoteFileActions(makeClientCtx(files.files), {
      window: { __DSH_PWA__: {} },
      document: fakeDocument(),
      navigator: nav,
    })
    const outcome = await actions.smart('zr~aaaa1111~s1', `/ws/${name}`)
    assert.equal(outcome, 'shared', name)
    assert.ok(seen.some((entry) => entry.probe === expectedType), `${name} canShare probe type: ${JSON.stringify(seen)}`)
    assert.ok(seen.some((entry) => entry.share === expectedType), `${name} shared File type: ${JSON.stringify(seen)}`)
    actions.dispose()
  }
})

test('second synchronous NotAllowedError clears the ready cache and falls back to download', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const nav = {
    userAgent: IOS_UA,
    maxTouchPoints: 5,
    canShare: () => true,
    share: async () => { throw makeError('NotAllowedError') },
  }
  const blobs = []
  const doc = fakeDocument()
  const files = makeRemoteFiles({ statBytes: 10, bytes: new TextEncoder().encode('0123456789') })
  const actions = createRemoteFileActions(makeClientCtx(files.files), {
    window: { __DSH_PWA__: {} },
    document: doc,
    navigator: nav,
    createObjectURL: (blob) => {
      blobs.push(blob)
      return 'blob:fallback-after-not-allowed'
    },
    revokeObjectURL: () => {},
  })
  const first = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(first, 'ready')
  assert.equal(blobs.length, 0)
  const readsBeforeFallback = files.calls.readBytes
  const second = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(second, 'downloaded', 'a repeated NotAllowedError must downgrade instead of staying ready forever')
  assert.equal(blobs.length, 1)
  assert.equal(blobs[0].type, 'application/pdf')
  assert.equal(doc.anchors.length, 1)
  assert.equal(doc.anchors[0].href, 'blob:fallback-after-not-allowed')
  assert.ok(files.calls.readBytes > readsBeforeFallback, 'the downgrade runs the normal download path')
  actions.dispose()
})

test('collectRemoteFile stops at maxBytes and document headers hide Share above 32 MiB', async () => {
  const {
    collectRemoteFile,
    RemoteFileTooLargeError,
    createRemoteFileActions,
    documentHeaderShareAvailable,
    DOWNLOAD_CHUNK_BYTES,
    WEB_SHARE_MAX_BYTES,
  } = await import('../src/client/remote-file-save.ts')
  const requests = []
  await assert.rejects(
    () => collectRemoteFile(async ({ offset, length }) => {
      requests.push({ offset, length })
      return { ok: true, value: { data: new Uint8Array(length).fill(7), eof: false } }
    }, 4, 10),
    (error) => error instanceof RemoteFileTooLargeError
      && error.code === 'workspace-file/too-large'
      && error.limit === 10,
  )
  assert.deepEqual(requests, [
    { offset: 0, length: 4 },
    { offset: 4, length: 4 },
    { offset: 8, length: 2 },
  ], 'each window is clamped to the remaining maxBytes budget and stops at the boundary')

  let singleChunkReads = 0
  await assert.rejects(
    () => collectRemoteFile(async () => {
      singleChunkReads += 1
      return { ok: true, value: { data: new Uint8Array(20), eof: false } }
    }, 20, 10),
    /workspace-file\/too-large/u,
  )
  assert.equal(singleChunkReads, 1, 'an oversized single chunk aborts without another read')

  const chunkBytes = new Uint8Array(2 * 1024 * 1024)
  const growthRequests = []
  const noStatFiles = {
    readBytes: async (_sessionId, _path, options) => {
      growthRequests.push({ offset: options.range.offset, length: options.range.length })
      return { ok: true, value: { data: chunkBytes, eof: false } }
    },
  }
  const ticketCalls = []
  const doc = fakeDocument()
  const growthActions = createRemoteFileActions(makeClientCtx(noStatFiles), {
    window: { __DSH_PWA__: {} },
    document: doc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async () => { throw new Error('over-limit file must not reach navigator.share') },
    },
    fetch: async (url) => {
      ticketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'growth-ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: () => {},
  })
  const outcome = await growthActions.smart('local-session', '/ws/growing.pdf')
  assert.equal(outcome, 'downloaded')
  assert.equal(growthRequests.length, 16, 'growth at the 32 MiB boundary downgrades without a 17th RPC')
  assert.equal(growthRequests[0].offset, 0)
  assert.equal(growthRequests.at(-1).offset, WEB_SHARE_MAX_BYTES - DOWNLOAD_CHUNK_BYTES)
  assert.ok(growthRequests.every((request) => request.offset + request.length <= WEB_SHARE_MAX_BYTES), 'no window past the share ceiling is requested')
  assert.equal(
    growthRequests.reduce((sum, request) => sum + request.length, 0),
    WEB_SHARE_MAX_BYTES,
    'the reader stops after reading exactly 32 MiB',
  )
  assert.deepEqual(ticketCalls, ['/_dsh/zen-remote/file-ticket'])
  assert.equal(doc.anchors[0].href, '/_dsh/zen-remote/file-download?ticket=growth-ticket')
  growthActions.dispose()

  // A file that stat reported as small but grew to 40 MiB also downgrades
  // after exactly 32 MiB instead of requesting the 17th 2 MiB window.
  const statGrowthRequests = []
  const statGrowthTicketCalls = []
  const statGrowthDoc = fakeDocument()
  const statGrowthActions = createRemoteFileActions(makeClientCtx({
    stat: async () => ({ ok: true, value: { absolutePath: '/ws/grew.pdf', bytes: 1024 } }),
    readBytes: async (_sessionId, _path, options) => {
      statGrowthRequests.push({ offset: options.range.offset, length: options.range.length })
      return { ok: true, value: { data: chunkBytes, eof: false } }
    },
  }), {
    window: { __DSH_PWA__: {} },
    document: statGrowthDoc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async () => { throw new Error('over-limit grown file must not reach navigator.share') },
    },
    fetch: async (url) => {
      statGrowthTicketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'grown-ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: () => {},
  })
  const statGrowthOutcome = await statGrowthActions.smart('local-session', '/ws/grew.pdf')
  assert.equal(statGrowthOutcome, 'downloaded')
  assert.equal(statGrowthRequests.length, 16)
  assert.ok(statGrowthRequests.every((request) => request.offset + request.length <= WEB_SHARE_MAX_BYTES))
  assert.deepEqual(statGrowthTicketCalls, ['/_dsh/zen-remote/file-ticket'])
  assert.equal(statGrowthDoc.anchors[0].href, '/_dsh/zen-remote/file-download?ticket=grown-ticket')
  statGrowthActions.dispose()

  // A file that ends exactly at the 32 MiB boundary (eof === true on the 16th
  // window) still shares successfully.
  const exactRequests = []
  const exactShared = []
  const exactActions = createRemoteFileActions(makeClientCtx({
    stat: async () => ({ ok: true, value: { absolutePath: '/ws/exact.pdf', bytes: WEB_SHARE_MAX_BYTES } }),
    readBytes: async (_sessionId, _path, options) => {
      const { offset, length } = options.range
      exactRequests.push({ offset, length })
      return { ok: true, value: { data: chunkBytes.subarray(0, length), eof: offset + length >= WEB_SHARE_MAX_BYTES } }
    },
  }), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async (data) => {
        exactShared.push({ name: data.files[0].name, type: data.files[0].type, size: data.files[0].size })
      },
    },
  })
  const exactOutcome = await exactActions.smart('zr~aaaa1111~s1', '/ws/exact.pdf')
  assert.equal(exactOutcome, 'shared')
  assert.equal(exactRequests.length, 16)
  assert.ok(exactRequests.every((request) => request.offset + request.length <= WEB_SHARE_MAX_BYTES))
  assert.deepEqual(exactShared, [{ name: 'exact.pdf', type: 'application/pdf', size: WEB_SHARE_MAX_BYTES }])
  exactActions.dispose()

  const nav = { userAgent: IOS_UA, maxTouchPoints: 5, canShare: () => true, share: async () => {} }
  assert.equal(
    await documentHeaderShareAvailable({ statSize: async () => WEB_SHARE_MAX_BYTES + 1 }, 'sess', '/ws/huge.pdf', nav),
    false,
    'document header hides Share when stat confirms > 32 MiB',
  )
  assert.equal(
    await documentHeaderShareAvailable({ statSize: async () => WEB_SHARE_MAX_BYTES }, 'sess', '/ws/limit.pdf', nav),
    true,
    'exactly 32 MiB keeps Share available',
  )
  assert.equal(
    await documentHeaderShareAvailable({}, 'sess', '/ws/unknown.pdf', nav),
    true,
    'an unavailable stat leaves the click-time 32 MiB guard to decide',
  )
  assert.equal(
    await documentHeaderShareAvailable({ statSize: async () => 1 }, 'sess', '/ws/file.docx', {
      userAgent: ANDROID_CHROMIUM_UA,
      share: async () => {},
    }),
    false,
    'non-whitelisted Android files hide Share regardless of size',
  )
})

test('ready cache entries expire on their timer and dispose clears pending timers', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const timers = new Map()
  const cleared = []
  let nextId = 1
  globalThis.setTimeout = (fn, delay) => {
    const id = nextId
    nextId += 1
    const token = { id, fn, delay, unref() {} }
    timers.set(id, token)
    return token
  }
  globalThis.clearTimeout = (token) => {
    if (token !== null && typeof token === 'object' && typeof token.id === 'number') {
      cleared.push(token.id)
      timers.delete(token.id)
    }
  }
  try {
    const clock = 1000
    let shareImpl = async () => { throw makeError('NotAllowedError') }
    const nav = {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: (data) => shareImpl(data),
    }
    const files = makeRemoteFiles({ statBytes: 10, bytes: new TextEncoder().encode('0123456789') })
    const actions = createRemoteFileActions(makeClientCtx(files.files), {
      window: { __DSH_PWA__: {} },
      document: fakeDocument(),
      navigator: nav,
      now: () => clock,
      shareReadyTtlMs: 5000,
    })
    const first = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
    assert.equal(first, 'ready')
    assert.equal(timers.size, 1, 'a ready entry schedules its own expiry timer')
    const [timerId, timer] = timers.entries().next().value
    timer.fn()
    timers.delete(timerId)
    const readsBeforeRetry = files.calls.readBytes
    shareImpl = async () => {}
    const second = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
    assert.equal(second, 'shared')
    assert.equal(files.calls.readBytes, readsBeforeRetry + 1, 'the timer removed the cache without moving the wall clock')

    shareImpl = async () => { throw makeError('NotAllowedError') }
    const third = await actions.smart('zr~aaaa1111~s1', '/ws/other.pdf')
    assert.equal(third, 'ready')
    assert.equal(timers.size, 1)
    const disposeTimerId = timers.keys().next().value
    actions.dispose()
    assert.ok(cleared.includes(disposeTimerId), 'dispose clears the pending expiry timer')
    assert.equal(timers.size, 0, 'dispose leaves no tracked ready-cache timers behind')
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
})

test('dispose during an in-flight share never caches the ready file or schedules a timer', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const realSetTimeout = globalThis.setTimeout
  const realClearTimeout = globalThis.clearTimeout
  const timers = []
  globalThis.setTimeout = (fn, delay) => {
    const token = { fn, delay, unref() {} }
    timers.push(token)
    return token
  }
  globalThis.clearTimeout = () => {}
  try {
    let shareStarted
    let rejectShare
    const started = new Promise((resolvePromise) => { shareStarted = resolvePromise })
    const nav = {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: () => {
        shareStarted()
        return new Promise((_, reject) => { rejectShare = reject })
      },
    }
    const files = makeRemoteFiles({ statBytes: 10, bytes: new TextEncoder().encode('0123456789') })
    const actions = createRemoteFileActions(makeClientCtx(files.files), {
      window: { __DSH_PWA__: {} },
      document: fakeDocument(),
      navigator: nav,
    })
    const pending = actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
    await started
    actions.dispose()
    rejectShare(makeError('NotAllowedError'))
    const outcome = await pending
    assert.equal(outcome, 'aborted', 'a disposed action must not transition into the ready state')
    assert.equal(timers.length, 0, 'no ready-cache expiry timer may be scheduled after dispose')
    const afterDispose = await actions.smart('zr~aaaa1111~s1', '/ws/report.pdf')
    assert.equal(afterDispose, 'aborted')
    assert.equal(timers.length, 0, 'a disposed instance stays inert and never schedules another timer')
  } finally {
    globalThis.setTimeout = realSetTimeout
    globalThis.clearTimeout = realClearTimeout
  }
})

test('16 KiB host windows at the 32 MiB ceiling prioritize the byte limit over the chunk guard', async () => {
  const { createRemoteFileActions, WEB_SHARE_MAX_BYTES } = await import('../src/client/remote-file-save.ts')
  const HOST_CHUNK = 16 * 1024
  const makeHost = (eofAtCeiling) => {
    const accepted = []
    let rejected = 0
    const hostWindow = new Uint8Array(HOST_CHUNK)
    const files = {
      stat: async () => ({ ok: true, value: { absolutePath: '/ws/ceiling.pdf', bytes: 1024 } }),
      readBytes: async (_sessionId, _path, options) => {
        const { offset, length } = options.range
        if (length > HOST_CHUNK) {
          rejected += 1
          return { ok: false, error: { code: 'workspace-file/too-large', details: { limit: HOST_CHUNK } } }
        }
        accepted.push({ offset, length })
        return {
          ok: true,
          value: {
            data: hostWindow.subarray(0, length),
            eof: offset + length >= WEB_SHARE_MAX_BYTES ? eofAtCeiling : false,
          },
        }
      },
    }
    return { files, accepted, rejectedCount: () => rejected }
  }

  const growthHost = makeHost(false)
  const growthTicketCalls = []
  const growthDoc = fakeDocument()
  const growthActions = createRemoteFileActions(makeClientCtx(growthHost.files), {
    window: { __DSH_PWA__: {} },
    document: growthDoc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async () => { throw new Error('a file exactly at the ceiling with eof false must downgrade') },
    },
    fetch: async (url) => {
      growthTicketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'ceiling-ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: () => {},
  })
  const growthOutcome = await growthActions.smart('local-session', '/ws/ceiling.pdf')
  assert.equal(growthOutcome, 'downloaded')
  assert.equal(growthHost.rejectedCount(), 1, 'the initial 2 MiB request adapts to the 16 KiB host window once')
  assert.equal(growthHost.accepted.length, 2048, 'exactly 2048 blocks are read before the ceiling check wins')
  assert.equal(growthHost.accepted[0].offset, 0)
  assert.equal(growthHost.accepted.at(-1).offset, WEB_SHARE_MAX_BYTES - HOST_CHUNK)
  assert.ok(growthHost.accepted.every((request) => request.length === HOST_CHUNK))
  assert.ok(growthHost.accepted.every((request) => request.offset + request.length <= WEB_SHARE_MAX_BYTES))
  assert.deepEqual(growthTicketCalls, ['/_dsh/zen-remote/file-ticket'], 'the byte-limit error downgrades to one streaming ticket download')
  assert.equal(growthDoc.anchors[0].href, '/_dsh/zen-remote/file-download?ticket=ceiling-ticket')
  growthActions.dispose()

  const exactHost = makeHost(true)
  const sharedFiles = []
  const exactActions = createRemoteFileActions(makeClientCtx(exactHost.files), {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async (data) => {
        sharedFiles.push({ name: data.files[0].name, type: data.files[0].type, size: data.files[0].size })
      },
    },
  })
  const exactOutcome = await exactActions.smart('zr~aaaa1111~s1', '/ws/ceiling.pdf')
  assert.equal(exactOutcome, 'shared')
  assert.equal(exactHost.rejectedCount(), 1)
  assert.equal(exactHost.accepted.length, 2048)
  assert.deepEqual(sharedFiles, [{ name: 'ceiling.pdf', type: 'application/pdf', size: WEB_SHARE_MAX_BYTES }])
  exactActions.dispose()
})

test('iOS standalone PWAs collapse share-eligible document actions to a single Share / Save button', async () => {
  const { documentActionLayoutFor, isIosStandalonePwa } = await import('../src/client/remote-file-save.ts')
  const standaloneMedia = (query) => ({ matches: query === '(display-mode: standalone)' })
  const browserMedia = () => ({ matches: false })
  const ipadosDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15'
  const macDesktopUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
  const androidUa = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36'

  assert.equal(
    isIosStandalonePwa({ matchMedia: standaloneMedia, navigator: { userAgent: IOS_UA, maxTouchPoints: 5, standalone: true } }, {}, { userAgent: IOS_UA, maxTouchPoints: 5, standalone: true }),
    true,
    'iPhone standalone PWA must be detected',
  )
  assert.equal(
    isIosStandalonePwa({ matchMedia: standaloneMedia, navigator: { userAgent: ipadosDesktopUa, maxTouchPoints: 5 } }, {}, { userAgent: ipadosDesktopUa, maxTouchPoints: 5 }),
    true,
    'iPadOS desktop-UA standalone PWA must be detected via touch points',
  )
  assert.equal(
    isIosStandalonePwa({ matchMedia: browserMedia, navigator: { userAgent: IOS_UA, maxTouchPoints: 5, standalone: false } }, {}, { userAgent: IOS_UA, maxTouchPoints: 5, standalone: false }),
    false,
    'regular iOS Safari tab must not collapse the Download button',
  )
  assert.equal(
    isIosStandalonePwa({ matchMedia: standaloneMedia, navigator: { userAgent: androidUa, maxTouchPoints: 5 } }, {}, { userAgent: androidUa, maxTouchPoints: 5 }),
    false,
    'Android standalone PWA keeps native download manager support',
  )
  assert.equal(
    isIosStandalonePwa({ matchMedia: standaloneMedia, navigator: { userAgent: macDesktopUa, maxTouchPoints: 0 } }, {}, { userAgent: macDesktopUa, maxTouchPoints: 0 }),
    false,
    'macOS desktop installed web app must not be misclassified as iOS',
  )

  const iosStandaloneWin = { matchMedia: standaloneMedia, navigator: { userAgent: IOS_UA, maxTouchPoints: 5, standalone: true } }
  const iosStandaloneNav = { userAgent: IOS_UA, maxTouchPoints: 5, standalone: true }
  assert.equal(documentActionLayoutFor(true, iosStandaloneWin, {}, iosStandaloneNav), 'share-save')
  assert.equal(documentActionLayoutFor(false, iosStandaloneWin, {}, iosStandaloneNav), 'download')

  const iosBrowserWin = { matchMedia: browserMedia, navigator: { userAgent: IOS_UA, maxTouchPoints: 5, standalone: false } }
  const iosBrowserNav = { userAgent: IOS_UA, maxTouchPoints: 5, standalone: false }
  assert.equal(documentActionLayoutFor(true, iosBrowserWin, {}, iosBrowserNav), 'share-and-download')
  assert.equal(documentActionLayoutFor(false, iosBrowserWin, {}, iosBrowserNav), 'download')

  const androidStandaloneWin = { matchMedia: standaloneMedia, navigator: { userAgent: androidUa, maxTouchPoints: 5 } }
  const androidStandaloneNav = { userAgent: androidUa, maxTouchPoints: 5 }
  assert.equal(documentActionLayoutFor(true, androidStandaloneWin, {}, androidStandaloneNav), 'share-and-download')
  assert.equal(documentActionLayoutFor(false, androidStandaloneWin, {}, androidStandaloneNav), 'download')
})

test('0.4.0-alpha.2 remote-file-save: 0.3.0 string path uses zero retries across statSize, download, share, and smart', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const statTargets = []
  const readTargets = []
  const bytes = new TextEncoder().encode('%PDF-1.4 legacy')
  const files = {
    async stat(sessionId, target) {
      statTargets.push({ sessionId, target })
      assert.equal(typeof target, 'string', '0.3.0 host must receive raw string path without retries')
      return { ok: true, value: { absolutePath: target, bytes: bytes.byteLength } }
    },
    async readBytes(sessionId, target, options) {
      readTargets.push({ sessionId, target })
      assert.equal(typeof target, 'string', '0.3.0 host must receive raw string path without retries')
      const offset = options.range?.offset ?? 0
      const length = options.range?.length ?? bytes.byteLength
      const slice = bytes.subarray(offset, offset + length)
      return { ok: true, value: { data: slice, eof: offset + slice.byteLength >= bytes.byteLength } }
    },
  }
  const shared = []
  const doc = fakeDocument()
  const actions = createRemoteFileActions({
    get(name) {
      if (name === 'remote.workspaceFiles') return files
      return undefined
    },
  }, {
    window: {},
    document: doc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async (data) => { shared.push(data.files[0].name) },
    },
    createObjectURL: () => 'blob:legacy-030',
    revokeObjectURL: () => {},
  })

  assert.equal(await actions.statSize('zr~aaaa1111~s1', '/ws/a.pdf'), bytes.byteLength)
  assert.equal(await actions.download('zr~aaaa1111~s1', '/ws/a.pdf'), 'downloaded')
  assert.equal(await actions.share('zr~aaaa1111~s1', '/ws/a.pdf'), 'shared')
  assert.equal(await actions.smart('zr~aaaa1111~s1', '/ws/a.pdf'), 'shared')

  assert.equal(statTargets.length, 3, 'stat called once each for statSize, share, and smart (zero retries)')
  assert.equal(readTargets.length, 3, 'readBytes called once each for download, share, and smart (zero retries)')
  assert.deepEqual(shared, ['a.pdf', 'a.pdf'])
  actions.dispose()
})

test('0.4.0-alpha.2 remote-file-save: typert.remotes and typert.local detection send { path } with zero retries', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  for (const typert of [
    {
      remotes: {
        get: (endpoint) => endpoint === 'workspaceFiles/readBytes'
          ? { parameters: [{ name: 'workspaceFileScope', wire: 'workspaceFileScopeId' }, { name: 'location' }] }
          : undefined,
      },
    },
    {
      remotes: {
        list: () => [{ namespace: 'workspaceFiles', method: 'stat', parameters: [{ wire: 'workspaceFileScopeId' }, { name: 'location' }] }],
      },
    },
    {
      local: {
        list: () => [{ endpoint: 'workspaceFiles/readBytes', parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'location' }] }],
      },
    },
  ]) {
    const seenStat = []
    const seenRead = []
    const bytes = new TextEncoder().encode('%PDF-1.4 alpha2')
    const files = {
      async stat(_sessionId, target) {
        seenStat.push(target)
        assert.deepEqual(target, { path: '/ws/doc.pdf' })
        return { ok: true, value: { absolutePath: '/ws/doc.pdf', bytes: bytes.byteLength } }
      },
      async readBytes(_sessionId, target, options) {
        seenRead.push(target)
        assert.deepEqual(target, { path: '/ws/doc.pdf' })
        const offset = options.range?.offset ?? 0
        const length = options.range?.length ?? bytes.byteLength
        const slice = bytes.subarray(offset, offset + length)
        return { ok: true, value: { data: slice, eof: offset + slice.byteLength >= bytes.byteLength } }
      },
    }
    const actions = createRemoteFileActions({
      get(name) {
        if (name === 'remote:workspaceFiles') return files
        if (name === 'typert') return typert
        return undefined
      },
    }, {
      window: {},
      document: fakeDocument(),
      navigator: {
        userAgent: IOS_UA,
        maxTouchPoints: 5,
        canShare: () => true,
        share: async () => {},
      },
      createObjectURL: () => 'blob:alpha2',
      revokeObjectURL: () => {},
    })

    assert.equal(await actions.statSize('zr~aaaa1111~s1', '/ws/doc.pdf'), bytes.byteLength)
    assert.equal(await actions.download('zr~aaaa1111~s1', '/ws/doc.pdf'), 'downloaded')
    assert.equal(await actions.share('zr~aaaa1111~s1', '/ws/doc.pdf'), 'shared')
    assert.equal(await actions.smart('zr~aaaa1111~s1', '/ws/doc.pdf'), 'shared')
    assert.equal(seenStat.length, 3, 'zero retries on stat when typert reports location')
    assert.equal(seenRead.length, 3, 'zero retries on readBytes when typert reports location')
    assert.equal('hostId' in seenStat[0], false, 'hostId omitted when unset')
    actions.dispose()
  }
})

test('0.4.0-alpha.2 remote-file-save: self-heals path <-> location on arguments-invalid (envelope and thrown) with per-face WeakMap cache', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const bytes = new TextEncoder().encode('%PDF-1.4 healed')

  const locationOnlyCalls = []
  const locationOnlyFace = {
    async stat(_sid, target) {
      locationOnlyCalls.push(['stat', target])
      if (typeof target === 'string') {
        return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      }
      return { ok: true, value: { bytes: bytes.byteLength } }
    },
    async readBytes(_sid, target) {
      locationOnlyCalls.push(['readBytes', target])
      if (typeof target === 'string') {
        return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      }
      return { ok: true, value: { data: bytes, eof: true } }
    },
  }
  const actions1 = createRemoteFileActions(makeClientCtx(locationOnlyFace), {
    window: {},
    document: fakeDocument(),
    createObjectURL: () => 'blob:healed-1',
    revokeObjectURL: () => {},
  })
  assert.equal(await actions1.statSize('zr~aaaa1111~s1', '/ws/a.pdf'), bytes.byteLength)
  assert.deepEqual(locationOnlyCalls, [
    ['stat', '/ws/a.pdf'],
    ['stat', { path: '/ws/a.pdf' }],
  ])
  assert.equal(await actions1.download('zr~aaaa1111~s1', '/ws/a.pdf'), 'downloaded')
  assert.deepEqual(locationOnlyCalls.slice(2), [
    ['readBytes', { path: '/ws/a.pdf' }],
  ])
  actions1.dispose()

  const thrownHealCalls = []
  const thrownHealFace = {
    async readBytes(_sid, target) {
      thrownHealCalls.push(target)
      if (typeof target === 'string') {
        throw Object.assign(new Error('invalid args'), { code: 'arguments-invalid' })
      }
      return { ok: true, value: { data: bytes, eof: true } }
    },
  }
  const actionsThrown = createRemoteFileActions(makeClientCtx(thrownHealFace), {
    window: {},
    document: fakeDocument(),
    createObjectURL: () => 'blob:healed-thrown',
    revokeObjectURL: () => {},
  })
  assert.equal(await actionsThrown.download('zr~aaaa1111~s1', '/ws/b.pdf'), 'downloaded')
  assert.equal(await actionsThrown.download('zr~aaaa1111~s1', '/ws/b.pdf'), 'downloaded')
  assert.deepEqual(thrownHealCalls, ['/ws/b.pdf', { path: '/ws/b.pdf' }, { path: '/ws/b.pdf' }])
  actionsThrown.dispose()

  const pathOnlyCalls = []
  const pathOnlyFace = {
    async stat(_sid, target) {
      pathOnlyCalls.push(['stat', target])
      if (typeof target !== 'string') {
        return { ok: false, error: { code: 'arguments-invalid' } }
      }
      return { ok: true, value: { bytes: bytes.byteLength } }
    },
    async readBytes(_sid, target) {
      pathOnlyCalls.push(['readBytes', target])
      if (typeof target !== 'string') {
        throw Object.assign(new Error('invalid args'), { code: 'gateway/arguments-invalid' })
      }
      return { ok: true, value: { data: bytes, eof: true } }
    },
  }
  const actions2 = createRemoteFileActions({
    get(name) {
      if (name === 'remote:workspaceFiles') return pathOnlyFace
      if (name === 'typert') {
        return {
          local: {
            list: () => [{ endpoint: 'workspaceFiles/readBytes', parameters: [{ wire: 'scope' }, { wire: 'location' }] }],
          },
        }
      }
      return undefined
    },
  }, {
    window: {},
    document: fakeDocument(),
    createObjectURL: () => 'blob:healed-2',
    revokeObjectURL: () => {},
  })
  assert.equal(await actions2.statSize('zr~aaaa1111~s1', '/ws/c.pdf'), bytes.byteLength)
  assert.equal(await actions2.download('zr~aaaa1111~s1', '/ws/c.pdf'), 'downloaded')
  assert.deepEqual(pathOnlyCalls, [
    ['stat', { path: '/ws/c.pdf' }],
    ['stat', '/ws/c.pdf'],
    ['readBytes', '/ws/c.pdf'],
  ])
  actions2.dispose()
})

test('0.4.0-alpha.2 remote-file-save: explicit hostId & workingDirectoryHost fallback fail closed, skip file-ticket, and isolate readyCache', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')

  const seenTargets = []
  const ticketCalls = []
  const savedBlobs = []
  const bytesByHost = {
    'host-a': new TextEncoder().encode('BYTES-HOST-A'),
    'host-b': new TextEncoder().encode('BYTES-HOST-B'),
    'proj-host': new TextEncoder().encode('BYTES-PROJ-HOST'),
  }
  const face = {
    async stat(_sid, target) {
      seenTargets.push(['stat', target])
      const key = typeof target === 'object' && target !== null ? target.hostId : undefined
      if (key === 'bad-host') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      const buf = bytesByHost[key] ?? new Uint8Array(4)
      return { ok: true, value: { bytes: buf.byteLength } }
    },
    async readBytes(_sid, target) {
      seenTargets.push(['readBytes', target])
      const key = typeof target === 'object' && target !== null ? target.hostId : undefined
      if (key === 'bad-host') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      if (key === 'throw-host') throw Object.assign(new Error('bad args'), { code: 'arguments-invalid' })
      const buf = bytesByHost[key] ?? new Uint8Array(4)
      return { ok: true, value: { data: buf, eof: true } }
    },
  }
  let projectedHost = { id: 'proj-host', cwd: '/remote/work' }
  const ctx = {
    get(name) {
      if (name === 'remote:workspaceFiles') return face
      if (name === 'typert') {
        return {
          remotes: {
            get: (ep) => (ep === 'workspaceFiles/readBytes' ? { parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'location' }] } : undefined),
          },
        }
      }
      if (name === 'sessions') {
        return {
          binding: (sid) => (sid === 'local-session' ? {
            session: {
              projections: {
                faceOf: (key) => (key === 'workingDirectoryHost' ? { getSnapshot: () => projectedHost } : undefined),
              },
            },
          } : undefined),
        }
      }
      return undefined
    },
  }
  let shareMode = 'not-allowed'
  const sharedPayloads = []
  const actions = createRemoteFileActions(ctx, {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async (data) => {
        const text = await data.files[0].text()
        sharedPayloads.push({ name: data.files[0].name, text })
        if (shareMode === 'not-allowed') throw makeError('NotAllowedError')
      },
    },
    fetch: async (url) => {
      ticketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'should-not-be-used' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    createObjectURL: (blob) => {
      savedBlobs.push(blob)
      return `blob:host-${savedBlobs.length}`
    },
    revokeObjectURL: () => {},
  })

  assert.equal(await actions.download('local-session', '/ws/report.pdf', 'host-a'), 'downloaded')
  assert.deepEqual(ticketCalls, [], 'explicit hostId must skip local file-ticket route')
  assert.deepEqual(seenTargets.at(-1), ['readBytes', { path: '/ws/report.pdf', hostId: 'host-a' }])
  assert.equal(await savedBlobs.at(-1).text(), 'BYTES-HOST-A')

  assert.equal(await actions.download('local-session', '/ws/report.pdf'), 'downloaded')
  assert.deepEqual(ticketCalls, [], '0.4.0-alpha.2 session workingDirectoryHost fallback must skip local file-ticket route')
  assert.deepEqual(seenTargets.at(-1), ['readBytes', { path: '/ws/report.pdf', hostId: 'proj-host' }])
  assert.equal(await savedBlobs.at(-1).text(), 'BYTES-PROJ-HOST')

  const countBeforeBad = seenTargets.length
  assert.equal(await actions.statSize('local-session', '/ws/report.pdf', 'bad-host'), undefined)
  assert.equal(seenTargets.length, countBeforeBad + 1, 'statSize with hostId must not retry without hostId')
  assert.deepEqual(seenTargets.at(-1), ['stat', { path: '/ws/report.pdf', hostId: 'bad-host' }])

  const countBeforeBadRead = seenTargets.length
  await assert.rejects(
    () => actions.download('local-session', '/ws/report.pdf', 'bad-host'),
    /gateway\/arguments-invalid/,
  )
  assert.equal(seenTargets.length, countBeforeBadRead + 1, 'readBytes envelope error with hostId must fail closed')

  const countBeforeThrowRead = seenTargets.length
  await assert.rejects(
    () => actions.download('local-session', '/ws/report.pdf', 'throw-host'),
    (err) => err && err.code === 'arguments-invalid',
  )
  assert.equal(seenTargets.length, countBeforeThrowRead + 1, 'readBytes thrown error with hostId must fail closed')

  shareMode = 'not-allowed'
  assert.equal(await actions.smart('local-session', '/ws/same.pdf', 'host-a'), 'ready')
  shareMode = 'ok'
  const readsBeforeHostB = seenTargets.filter(([op]) => op === 'readBytes').length
  assert.equal(await actions.smart('local-session', '/ws/same.pdf', 'host-b'), 'shared')
  const readsAfterHostB = seenTargets.filter(([op]) => op === 'readBytes').length
  assert.equal(readsAfterHostB, readsBeforeHostB + 1, 'host-b must not hit host-a readyCache entry')
  assert.equal(sharedPayloads.at(-1).text, 'BYTES-HOST-B')

  const readsBeforeHostARetry = seenTargets.filter(([op]) => op === 'readBytes').length
  assert.equal(await actions.smart('local-session', '/ws/same.pdf', 'host-a'), 'shared')
  assert.equal(seenTargets.filter(([op]) => op === 'readBytes').length, readsBeforeHostARetry, 'host-a reuses its own cached File')
  assert.equal(sharedPayloads.at(-1).text, 'BYTES-HOST-A')

  projectedHost = { id: '' }
  assert.equal(await actions.download('local-session', '/ws/local.pdf'), 'downloaded')
  assert.deepEqual(ticketCalls, ['/_dsh/zen-remote/file-ticket'])
  actions.dispose()

  const throwingActions = createRemoteFileActions({
    get(name) {
      if (name === 'remote.workspaceFiles') return makeRemoteFiles().files
      if (name === 'sessions') return { binding() { throw new Error('unavailable') } }
      return undefined
    },
  }, {
    window: {},
    document: fakeDocument(),
    createObjectURL: () => 'blob:safe-fallback',
    revokeObjectURL: () => {},
  })
  assert.equal(await throwingActions.download('zr~aaaa1111~s1', '/ws/safe.pdf'), 'downloaded')
  throwingActions.dispose()
})

test('0.4.0-alpha.2 remote-file-save: 0.3.0 zero regression ignores workingDirectoryHost projection when wire style is path, while explicit hostId & unadvertised 0.4 self-heal work', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')

  for (const typert of [
    undefined,
    { remotes: { get: () => ({ parameters: [{ wire: 'workspaceFileScopeId' }, { wire: 'path' }] }) } },
  ]) {
    const calls = []
    const ticketCalls = []
    const legacyFace = {
      async stat(_sid, target) {
        calls.push(['stat', target])
        if (typeof target !== 'string') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
        return { ok: true, value: { bytes: 77 } }
      },
      async readBytes(_sid, target) {
        calls.push(['readBytes', target])
        if (typeof target !== 'string') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
        return { ok: true, value: { data: new TextEncoder().encode('LEGACY-030'), eof: true } }
      },
    }
    const ctx030 = {
      get(name) {
        if (name === 'remote:workspaceFiles') return legacyFace
        if (name === 'typert') return typert
        if (name === 'sessions') {
          return {
            binding: () => ({
              session: {
                projections: {
                  faceOf: (k) => (k === 'workingDirectoryHost' ? { getSnapshot: () => ({ id: 'ssh-exec', cwd: '/exec' }) } : undefined),
                },
              },
            }),
          }
        }
        return undefined
      },
    }
    const actions030 = createRemoteFileActions(ctx030, {
      window: { __DSH_PWA__: {} },
      document: fakeDocument(),
      fetch: async (url) => {
        ticketCalls.push(url)
        return new Response(JSON.stringify({ ok: true, ticket: 't-030' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
      createObjectURL: () => 'blob:030',
      revokeObjectURL: () => {},
    })

    assert.equal(await actions030.statSize('local-030', '/ws/a.txt'), 77)
    assert.deepEqual(calls, [['stat', '/ws/a.txt']], '0.3.0 statSize sends string path with 0 retries despite workingDirectoryHost')

    assert.equal(await actions030.download('local-030', '/ws/a.txt'), 'downloaded')
    assert.deepEqual(ticketCalls, ['/_dsh/zen-remote/file-ticket'], '0.3.0 non-virtual viaGateway download still uses local file-ticket')

    assert.equal(await actions030.download('zr~aaaa1111~s-030', '/ws/b.txt'), 'downloaded')
    assert.deepEqual(calls[1], ['readBytes', '/ws/b.txt'], '0.3.0 virtual session download sends string path with 0 retries')
    assert.equal(calls.length, 2)

    const beforeExplicit = calls.length
    await assert.rejects(
      () => actions030.download('local-030', '/ws/c.txt', 'ssh-explicit'),
      /gateway\/arguments-invalid/,
    )
    assert.deepEqual(calls[beforeExplicit], ['readBytes', { path: '/ws/c.txt', hostId: 'ssh-explicit' }])
    assert.equal(calls.length, beforeExplicit + 1, 'explicit caller hostId always sends { path, hostId } and fails closed without typert')
    assert.equal(ticketCalls.length, 1, 'explicit caller hostId skips file-ticket even without typert')
    actions030.dispose()
  }

  const selfHealCalls = []
  const selfHealTickets = []
  const unadvertisedAlpha2Face = {
    async stat(_sid, target) {
      selfHealCalls.push(['stat', target])
      if (typeof target === 'string') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      return { ok: true, value: { bytes: target.hostId === 'ssh-exec' ? 99 : 1 } }
    },
    async readBytes(_sid, target) {
      selfHealCalls.push(['readBytes', target])
      if (typeof target === 'string') return { ok: false, error: { code: 'gateway/arguments-invalid' } }
      return { ok: true, value: { data: new TextEncoder().encode(`HOST:${target.hostId}`), eof: true } }
    },
  }
  const savedBlobs = []
  const selfHealActions = createRemoteFileActions({
    get(name) {
      if (name === 'remote:workspaceFiles') return unadvertisedAlpha2Face
      if (name === 'sessions') {
        return {
          binding: () => ({
            session: {
              projections: {
                faceOf: (k) => (k === 'workingDirectoryHost' ? { getSnapshot: () => ({ id: 'ssh-exec', cwd: '/exec' }) } : undefined),
              },
            },
          }),
        }
      }
      return undefined
    },
  }, {
    window: { __DSH_PWA__: {} },
    document: fakeDocument(),
    fetch: async (url) => {
      selfHealTickets.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'nope' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    createObjectURL: (blob) => {
      savedBlobs.push(blob)
      return 'blob:heal'
    },
    revokeObjectURL: () => {},
  })

  assert.equal(await selfHealActions.statSize('local-s', '/exec/f.bin'), 99)
  assert.deepEqual(selfHealCalls, [
    ['stat', '/exec/f.bin'],
    ['stat', { path: '/exec/f.bin', hostId: 'ssh-exec' }],
  ], 'unadvertised 0.4 self-heal flips to location and attaches workingDirectoryHost on retry')

  assert.equal(await selfHealActions.download('local-s', '/exec/f.bin'), 'downloaded')
  assert.deepEqual(selfHealTickets, [], 'after self-heal caches location style, download skips local file-ticket')
  assert.deepEqual(selfHealCalls[2], ['readBytes', { path: '/exec/f.bin', hostId: 'ssh-exec' }])
  assert.equal(await savedBlobs[0].text(), 'HOST:ssh-exec')
  selfHealActions.dispose()
})

test('0.4.0-alpha.2 remote-file-save: resolveFilesFace prefers remote:workspaceFiles over remote.workspaceFiles and remote.workspaceFiles fallback', async () => {
  const { createRemoteFileActions } = await import('../src/client/remote-file-save.ts')
  const used = []
  const makeLabeled = (label) => ({
    async stat() {
      used.push(label)
      return { ok: true, value: { bytes: label.length } }
    },
    async readBytes() {
      used.push(label)
      return { ok: true, value: { data: new TextEncoder().encode(label), eof: true } }
    },
  })
  const colonFace = makeLabeled('colon')
  const dotFace = makeLabeled('dot')
  const nestedFace = makeLabeled('nested')

  const a1 = createRemoteFileActions({
    get(name) {
      if (name === 'remote:workspaceFiles') return colonFace
      if (name === 'remote.workspaceFiles') return dotFace
      if (name === 'remote') return { workspaceFiles: nestedFace }
      return undefined
    },
  })
  assert.equal(await a1.statSize('s1', '/ws/a.txt'), 'colon'.length)

  const a2 = createRemoteFileActions({
    get(name) {
      if (name === 'remote.workspaceFiles') return dotFace
      if (name === 'remote') return { workspaceFiles: nestedFace }
      return undefined
    },
  })
  assert.equal(await a2.statSize('s1', '/ws/a.txt'), 'dot'.length)

  const a3 = createRemoteFileActions({
    get(name) {
      if (name === 'remote') return { workspaceFiles: nestedFace }
      return undefined
    },
  })
  assert.equal(await a3.statSize('s1', '/ws/a.txt'), 'nested'.length)

  assert.deepEqual(used, ['colon', 'dot', 'nested'])
  a1.dispose()
  a2.dispose()
  a3.dispose()
})

test('0.4.0-alpha.2 documentHeaderShareAvailable forwards hostId to actions.statSize', async () => {
  const { documentHeaderShareAvailable, WEB_SHARE_MAX_BYTES } = await import('../src/client/remote-file-save.ts')
  const nav = { userAgent: IOS_UA, maxTouchPoints: 5, canShare: () => true, share: async () => {} }
  const seen = []
  const okSmall = await documentHeaderShareAvailable(
    {
      statSize: async (...args) => {
        seen.push(args)
        return 1024
      },
    },
    'sess-1',
    '/ws/report.pdf',
    nav,
    'ssh-42',
  )
  assert.equal(okSmall, true)
  const blockedLarge = await documentHeaderShareAvailable(
    {
      statSize: async (...args) => {
        seen.push(args)
        return WEB_SHARE_MAX_BYTES + 1
      },
    },
    'sess-1',
    '/ws/huge.pdf',
    nav,
    'ssh-42',
  )
  assert.equal(blockedLarge, false)
  const legacyCall = await documentHeaderShareAvailable(
    {
      statSize: async (...args) => {
        seen.push(args)
        return 512
      },
    },
    'sess-1',
    '/ws/legacy.pdf',
    nav,
  )
  assert.equal(legacyCall, true)
  assert.deepEqual(seen, [
    ['sess-1', '/ws/report.pdf', 'ssh-42'],
    ['sess-1', '/ws/huge.pdf', 'ssh-42'],
    ['sess-1', '/ws/legacy.pdf'],
  ])
})

test('collectRemoteFile: multi-chunk Blob windows return exact bytes and advance offsets cleanly', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70])
  const calls = []
  const read = async ({ offset, length }) => {
    calls.push({ offset, length })
    const slice = bytes.subarray(offset, offset + length)
    return {
      ok: true,
      value: {
        data: new Blob([slice], { type: 'application/octet-stream' }),
        eof: offset + slice.byteLength >= bytes.byteLength,
      },
    }
  }
  const out = await collectRemoteFile(read, 3)
  assert.ok(out instanceof Uint8Array)
  assert.deepEqual([...out], [10, 20, 30, 40, 50, 60, 70])
  assert.deepEqual(calls, [
    { offset: 0, length: 3 },
    { offset: 3, length: 3 },
    { offset: 6, length: 3 },
  ])
})

test('collectRemoteFile: empty Blob returns 0-byte Uint8Array', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const eofOut = await collectRemoteFile(async () => ({
    ok: true,
    value: { data: new Blob([]), eof: true },
  }), 4)
  assert.ok(eofOut instanceof Uint8Array)
  assert.equal(eofOut.byteLength, 0)

  let zeroLimitReads = 0
  const zeroLimitOut = await collectRemoteFile(async () => {
    zeroLimitReads += 1
    return { ok: true, value: { data: new Blob([]), eof: true, bytes: 0, offset: 0, version: 'v0' } }
  }, 4, 0)
  assert.ok(zeroLimitOut instanceof Uint8Array)
  assert.equal(zeroLimitOut.byteLength, 0)
  assert.equal(zeroLimitReads, 1)

  await assert.rejects(
    () => collectRemoteFile(async () => ({
      ok: true,
      value: { data: new Blob([]), eof: false },
    }), 4),
    /workspace-file\/changed/,
  )
})

test('collectRemoteFile: mixed Uint8Array and Blob chunks concatenate exact bytes', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const bytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])
  const calls = []
  const read = async ({ offset, length }) => {
    const idx = calls.length
    calls.push({ offset, length })
    const slice = bytes.subarray(offset, offset + length)
    const data = idx % 2 === 0 ? slice : new Blob([slice])
    return { ok: true, value: { data, eof: offset + slice.byteLength >= bytes.byteLength } }
  }
  const out = await collectRemoteFile(read, 2)
  assert.deepEqual([...out], [1, 2, 3, 4, 5, 6, 7, 8, 9])
  assert.deepEqual(calls, [
    { offset: 0, length: 2 },
    { offset: 2, length: 2 },
    { offset: 4, length: 2 },
    { offset: 6, length: 2 },
    { offset: 8, length: 2 },
  ])
})

test('collectRemoteFile: Blob exceeding maxBytes throws RemoteFileTooLargeError', async () => {
  const { collectRemoteFile, RemoteFileTooLargeError } = await import('../src/client/remote-file-save.ts')
  const requests = []
  await assert.rejects(
    () => collectRemoteFile(async ({ offset, length }) => {
      requests.push({ offset, length })
      return { ok: true, value: { data: new Blob([new Uint8Array(length).fill(5)]), eof: false } }
    }, 4, 10),
    (error) => error instanceof RemoteFileTooLargeError
      && error.code === 'workspace-file/too-large'
      && error.limit === 10,
  )
  assert.deepEqual(requests, [
    { offset: 0, length: 4 },
    { offset: 4, length: 4 },
    { offset: 8, length: 2 },
  ])

  let singleChunkReads = 0
  await assert.rejects(
    () => collectRemoteFile(async () => {
      singleChunkReads += 1
      return { ok: true, value: { data: new Blob([new Uint8Array(20)]), eof: true } }
    }, 20, 10),
    (error) => error instanceof RemoteFileTooLargeError && error.limit === 10,
  )
  assert.equal(singleChunkReads, 1)

  await assert.rejects(
    () => collectRemoteFile(async () => ({
      ok: true,
      value: { data: new Blob([new Uint8Array([1])]), eof: true },
    }), 4, 0),
    (error) => error instanceof RemoteFileTooLargeError && error.limit === 0,
  )
})

test('collectRemoteFile: invalid chunks throw workspace-file/invalid-chunk instead of silently returning 0 bytes', async () => {
  const { collectRemoteFile } = await import('../src/client/remote-file-save.ts')
  const badTypedArray = Object.create(Uint8Array.prototype)
  Object.defineProperty(badTypedArray, 'byteLength', { value: Number.NaN })
  const badBlob = Object.create(Blob.prototype)
  Object.defineProperty(badBlob, 'size', { value: -1 })

  for (const invalid of [null, undefined, {}, 'raw-string', 42, new ArrayBuffer(4), badTypedArray, badBlob]) {
    await assert.rejects(
      () => collectRemoteFile(async () => ({
        ok: true,
        value: { data: invalid, eof: true },
      }), 4),
      (error) => error instanceof Error && error.message === 'workspace-file/invalid-chunk',
    )
  }
})

test('createRemoteFileActions: download and share handle Blob chunks and downgrade when exceeding WEB_SHARE_MAX_BYTES', async () => {
  const { createRemoteFileActions, DOWNLOAD_CHUNK_BYTES, WEB_SHARE_MAX_BYTES } = await import('../src/client/remote-file-save.ts')

  const payload = new TextEncoder().encode('%PDF-1.4 multi-chunk-blob-payload')
  const splitAt = 12
  const readCalls = []
  const blobFiles = {
    async stat() {
      return { ok: true, value: { absolutePath: '/ws/report.pdf', bytes: payload.byteLength } }
    },
    async readBytes(_sessionId, _target, options) {
      const offset = options.range?.offset ?? 0
      readCalls.push(offset)
      if (offset === 0) {
        return {
          ok: true,
          value: { data: new Blob([payload.subarray(0, splitAt)], { type: 'application/octet-stream' }), eof: false },
        }
      }
      return {
        ok: true,
        value: { data: new Blob([payload.subarray(offset)], { type: 'application/octet-stream' }), eof: true },
      }
    },
  }

  const savedBlobs = []
  const sharedFiles = []
  const doc = fakeDocument()
  const actions = createRemoteFileActions(makeClientCtx(blobFiles), {
    window: { __DSH_PWA__: {} },
    document: doc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async (data) => {
        sharedFiles.push(...data.files)
      },
    },
    createObjectURL: (blob) => {
      savedBlobs.push(blob)
      return `blob:test-${savedBlobs.length}`
    },
    revokeObjectURL: () => {},
  })

  const downloadOutcome = await actions.download('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(downloadOutcome, 'downloaded')
  assert.equal(savedBlobs.length, 1)
  assert.equal(savedBlobs[0].type, 'application/pdf')
  assert.equal(savedBlobs[0].size, payload.byteLength)
  assert.deepEqual(new Uint8Array(await savedBlobs[0].arrayBuffer()), payload)
  assert.equal(doc.anchors[0].download, 'report.pdf')
  assert.equal(doc.anchors[0].href, 'blob:test-1')
  assert.deepEqual(readCalls, [0, splitAt])

  readCalls.length = 0
  const shareOutcome = await actions.share('zr~aaaa1111~s1', '/ws/report.pdf')
  assert.equal(shareOutcome, 'shared')
  assert.equal(sharedFiles.length, 1)
  assert.ok(sharedFiles[0] instanceof File)
  assert.equal(sharedFiles[0].name, 'report.pdf')
  assert.equal(sharedFiles[0].type, 'application/pdf')
  assert.equal(sharedFiles[0].size, payload.byteLength)
  assert.deepEqual(new Uint8Array(await sharedFiles[0].arrayBuffer()), payload)
  assert.deepEqual(readCalls, [0, splitAt])
  actions.dispose()

  const blobChunk = new Blob([new Uint8Array(DOWNLOAD_CHUNK_BYTES)])
  const oversizeRequests = []
  const ticketCalls = []
  const oversizeDoc = fakeDocument()
  const oversizeActions = createRemoteFileActions(makeClientCtx({
    stat: async () => ({ ok: true, value: { absolutePath: '/ws/growing.pdf', bytes: 1024 } }),
    readBytes: async (_sessionId, _target, options) => {
      oversizeRequests.push({ offset: options.range.offset, length: options.range.length })
      return { ok: true, value: { data: blobChunk, eof: false } }
    },
  }), {
    window: { __DSH_PWA__: {} },
    document: oversizeDoc,
    navigator: {
      userAgent: IOS_UA,
      maxTouchPoints: 5,
      canShare: () => true,
      share: async () => { throw new Error('over-limit Blob file must not reach navigator.share') },
    },
    fetch: async (url) => {
      ticketCalls.push(url)
      return new Response(JSON.stringify({ ok: true, ticket: 'blob-oversize-ticket' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
    createObjectURL: () => 'blob:unused',
    revokeObjectURL: () => {},
  })
  const downgradeOutcome = await oversizeActions.share('local-session', '/ws/growing.pdf')
  assert.equal(downgradeOutcome, 'downloaded')
  assert.equal(oversizeRequests.length, WEB_SHARE_MAX_BYTES / DOWNLOAD_CHUNK_BYTES)
  assert.deepEqual(ticketCalls, ['/_dsh/zen-remote/file-ticket'])
  assert.equal(oversizeDoc.anchors[0].href, '/_dsh/zen-remote/file-download?ticket=blob-oversize-ticket')
  oversizeActions.dispose()

  let invalidObjectUrlCalls = 0
  const invalidActions = createRemoteFileActions(makeClientCtx({
    readBytes: async () => ({ ok: true, value: { data: {}, eof: true } }),
  }), {
    window: {},
    document: fakeDocument(),
    createObjectURL: () => {
      invalidObjectUrlCalls += 1
      return 'blob:must-not-run'
    },
    revokeObjectURL: () => {},
  })
  await assert.rejects(
    () => invalidActions.download('zr~aaaa1111~s1', '/ws/bad.pdf'),
    (error) => error instanceof Error && error.message === 'workspace-file/invalid-chunk',
  )
  assert.equal(invalidObjectUrlCalls, 0)
  invalidActions.dispose()
})

test('MF-01: download and share abort with workspace-file/changed when a multi-chunk file mutates, truncates, shifts offset, or stalls mid-read', async () => {
  const { collectRemoteFile, createRemoteFileActions, RemoteFileTooLargeError } = await import('../src/client/remote-file-save.ts')

  const makeMutatingFiles = (readBytes) => ({
    stat: async () => ({ ok: true, value: { absolutePath: '/ws/report.pdf', bytes: 20 } }),
    readBytes,
  })

  for (const mode of ['download', 'share']) {
    let created = 0
    let shared = 0
    const files = makeMutatingFiles(async (_sid, _target, opts) => {
      if (opts.range.offset === 0) {
        return {
          ok: true,
          value: {
            data: new Blob([new Uint8Array(10).fill(0x41)]),
            eof: false,
            version: 'v1',
            bytes: 12,
            offset: 0,
          },
        }
      }
      return {
        ok: true,
        value: {
          data: new Blob([new Uint8Array([0x42, 0x42])]),
          eof: true,
          version: 'v2',
          bytes: 12,
          offset: opts.range.offset,
        },
      }
    })
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: { location: { origin: 'http://127.0.0.1:3080', pathname: '/' } },
      document: fakeDocument(),
      navigator: {
        userAgent: IOS_UA,
        share: async () => { shared += 1 },
        canShare: () => true,
      },
      createObjectURL: () => { created += 1; return 'blob:never' },
      revokeObjectURL: () => {},
    })
    await assert.rejects(
      () => actions[mode]('s1', '/ws/report.pdf'),
      /workspace-file\/changed/,
      `${mode} must refuse mixed-version file`,
    )
    assert.equal(created, 0, `${mode} must not create object URL on changed file`)
    assert.equal(shared, 0, `${mode} must not share mixed-version file`)
    actions.dispose()
  }

  for (const mode of ['download', 'share']) {
    let created = 0
    let shared = 0
    const files = makeMutatingFiles(async (_sid, _target, opts) => {
      if (opts.range.offset === 0) {
        return {
          ok: true,
          value: {
            data: new Blob([new Uint8Array(10).fill(0x41)]),
            eof: false,
            version: 'v1',
            bytes: 16,
            offset: 0,
          },
        }
      }
      return {
        ok: true,
        value: {
          data: new Blob([]),
          eof: true,
          version: 'v2',
          bytes: 4,
          offset: opts.range.offset,
        },
      }
    })
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: { location: { origin: 'http://127.0.0.1:3080', pathname: '/' } },
      document: fakeDocument(),
      navigator: {
        userAgent: IOS_UA,
        share: async () => { shared += 1 },
        canShare: () => true,
      },
      createObjectURL: () => { created += 1; return 'blob:never' },
      revokeObjectURL: () => {},
    })
    await assert.rejects(
      () => actions[mode]('s1', '/ws/report.pdf'),
      /workspace-file\/changed/,
      `${mode} must refuse truncated file`,
    )
    assert.equal(created, 0)
    assert.equal(shared, 0)
    actions.dispose()
  }

  await assert.rejects(
    () => collectRemoteFile(async ({ offset }) => {
      if (offset === 0) {
        return { ok: true, value: { data: new Blob([new Uint8Array([1, 2, 3])]), eof: false, bytes: 6, offset: 0 } }
      }
      return { ok: true, value: { data: new Blob([new Uint8Array([4])]), eof: true, bytes: 6, offset: 3 } }
    }, 3),
    /workspace-file\/changed/,
  )

  await assert.rejects(
    () => collectRemoteFile(async ({ offset }) => {
      if (offset === 0) {
        return { ok: true, value: { data: new Blob([new Uint8Array([1, 2, 3])]), eof: false, version: 'v1', bytes: 6, offset: 0 } }
      }
      return { ok: true, value: { data: new Blob([]), eof: false, version: 'v1', bytes: 6, offset: 3 } }
    }, 3),
    /workspace-file\/changed/,
  )

  await assert.rejects(
    () => collectRemoteFile(async ({ offset }) => {
      if (offset === 0) {
        return { ok: true, value: { data: new Blob([new Uint8Array([1, 2])]), eof: false, version: 'v1', bytes: 4, offset: 0 } }
      }
      return { ok: true, value: { data: new Blob([new Uint8Array([3, 4])]), eof: true, version: 'v1', bytes: 4, offset: 0 } }
    }, 2),
    /workspace-file\/changed/,
  )

  let fastFailReads = 0
  await assert.rejects(
    () => collectRemoteFile(async () => {
      fastFailReads += 1
      return { ok: true, value: { data: new Blob([new Uint8Array([1, 2])]), eof: false, version: 'v1', bytes: 100, offset: 0 } }
    }, 2, 10),
    (error) => error instanceof RemoteFileTooLargeError && error.limit === 10,
  )
  assert.equal(fastFailReads, 1)

  const okBytes = await collectRemoteFile(async ({ offset }) => {
    if (offset === 0) {
      return { ok: true, value: { data: new Blob([new Uint8Array([1, 2])]), eof: false, version: 'v9', bytes: 4, offset: 0 } }
    }
    return { ok: true, value: { data: new Blob([new Uint8Array([3, 4])]), eof: true, version: 'v9', bytes: 4, offset: 2 } }
  }, 2)
  assert.deepEqual([...okBytes], [1, 2, 3, 4])
})

test('MF-01 final-chunk race: post-read stat catches equal-length replacement after pre-read locateFile while preserving legacy hosts', async () => {
  const { createRemoteFileActions, DOWNLOAD_CHUNK_BYTES } = await import('../src/client/remote-file-save.ts')

  // Simulate DSH readBytes returning pre-read stat version 'v1' on chunk 2 even though
  // the file was replaced with equal-length 'v2' bytes between locateFile() and readByteRange().
  for (const mode of ['download', 'share']) {
    let version = 'v1'
    let readCount = 0
    let created = 0
    let shared = 0
    const total = DOWNLOAD_CHUNK_BYTES + 2
    const files = {
      stat: async () => ({
        ok: true,
        value: { absolutePath: '/ws/race.pdf', version, bytes: total },
      }),
      readBytes: async (_sid, _target, opts) => {
        readCount += 1
        const preReadVersion = version
        if (readCount === 1) {
          return {
            ok: true,
            value: {
              data: new Blob([new Uint8Array(DOWNLOAD_CHUNK_BYTES).fill(0x41)]),
              eof: false,
              version: preReadVersion,
              bytes: total,
              offset: opts.range.offset,
            },
          }
        }
        // Replace file AFTER pre-read stat captured 'v1' and BEFORE reading bytes.
        version = 'v2'
        return {
          ok: true,
          value: {
            data: new Blob([new Uint8Array([0x42, 0x42])]),
            eof: true,
            version: preReadVersion,
            bytes: total,
            offset: opts.range.offset,
          },
        }
      },
    }
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: { location: { origin: 'http://127.0.0.1:3080', pathname: '/' } },
      document: fakeDocument(),
      navigator: {
        userAgent: IOS_UA,
        share: async () => { shared += 1 },
        canShare: () => true,
      },
      createObjectURL: () => { created += 1; return 'blob:never' },
      revokeObjectURL: () => {},
    })
    await assert.rejects(
      () => actions[mode]('s1', '/ws/race.pdf'),
      /workspace-file\/changed/,
      `${mode} must abort when post-read stat detects final-chunk version change`,
    )
    assert.equal(created, 0)
    assert.equal(shared, 0)
    actions.dispose()
  }

  // Unchanged file with consistent version across readBytes and post-read stat succeeds for both download and share.
  for (const mode of ['download', 'share']) {
    let savedBlob = null
    let sharedFile = null
    const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
    const files = {
      stat: async () => ({
        ok: true,
        value: { absolutePath: '/ws/stable.pdf', version: 'v7', bytes: payload.byteLength },
      }),
      readBytes: async (_sid, _target, opts) => ({
        ok: true,
        value: {
          data: new Blob([payload.subarray(opts.range.offset, opts.range.offset + opts.range.length)]),
          eof: true,
          version: 'v7',
          bytes: payload.byteLength,
          offset: opts.range.offset,
        },
      }),
    }
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: { location: { origin: 'http://127.0.0.1:3080', pathname: '/' } },
      document: fakeDocument(),
      navigator: {
        userAgent: IOS_UA,
        share: async ({ files: sharedFiles }) => { sharedFile = sharedFiles[0] },
        canShare: () => true,
      },
      createObjectURL: (blob) => { savedBlob = blob; return 'blob:ok' },
      revokeObjectURL: () => {},
    })
    const outcome = await actions[mode]('s1', '/ws/stable.pdf')
    if (mode === 'download') {
      assert.equal(outcome, 'downloaded')
      assert.deepEqual([...new Uint8Array(await savedBlob.arrayBuffer())], [...payload])
    } else {
      assert.equal(outcome, 'shared')
      assert.deepEqual([...new Uint8Array(await sharedFile.arrayBuffer())], [...payload])
    }
    actions.dispose()
  }

  // File deleted right after final chunk causes post-read stat not-found -> workspace-file/changed.
  {
    let readDone = false
    const files = {
      stat: async () => (readDone
        ? { ok: false, error: { code: 'workspace-file/not-found' } }
        : { ok: true, value: { absolutePath: '/ws/vanished.pdf', version: 'v1', bytes: 4 } }),
      readBytes: async () => {
        readDone = true
        return {
          ok: true,
          value: { data: new Blob([new Uint8Array([1, 2, 3, 4])]), eof: true, version: 'v1', bytes: 4, offset: 0 },
        }
      },
    }
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: {},
      document: fakeDocument(),
      createObjectURL: () => 'blob:never',
      revokeObjectURL: () => {},
    })
    await assert.rejects(() => actions.download('s1', '/ws/vanished.pdf'), /workspace-file\/changed/)
    actions.dispose()
  }

  // Host without stat method still completes cleanly when version is present.
  {
    let savedBlob = null
    const files = {
      readBytes: async () => ({
        ok: true,
        value: { data: new Blob([new Uint8Array([9, 8, 7])]), eof: true, version: 'v1', bytes: 3, offset: 0 },
      }),
    }
    const actions = createRemoteFileActions(makeClientCtx(files), {
      window: {},
      document: fakeDocument(),
      createObjectURL: (blob) => { savedBlob = blob; return 'blob:legacy' },
      revokeObjectURL: () => {},
    })
    assert.equal(await actions.download('s1', '/ws/legacy.bin'), 'downloaded')
    assert.deepEqual([...new Uint8Array(await savedBlob.arrayBuffer())], [9, 8, 7])
    actions.dispose()
  }
})
