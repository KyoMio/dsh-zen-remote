/* dsh-zen-remote · KMN-60 streaming file handoff (src/mime-types.ts +
 * src/file-download.ts): exact MIME/disposition helpers, Session-bound ticket
 * issuance, workspace containment, TOCTOU re-verification, range/HEAD/zero-byte
 * streaming and safe response headers. Every route assertion goes through a
 * real HTTP socket and the real handlers from lib/file-download.js. */
import assert from 'node:assert/strict'
import { createServer, request as httpClientRequest } from 'node:http'
import { link, mkdtemp, mkdir, open, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const {
  createFileDownloadBackend,
  FILE_DOWNLOAD_ROUTE,
  FILE_TICKET_ROUTE,
  FILE_TICKET_TTL_MS,
  resolveSessionWorkspaceRoot,
} = await import(pathToFileURL(join(root, 'lib', 'file-download.js')).href)
const { mimeTypeForFileName, sanitizeFileName, buildAttachmentDisposition } =
  await import(pathToFileURL(join(root, 'src', 'mime-types.ts')).href)

const scratch = await mkdtemp(join(tmpdir(), 'zr-file-download-'))
test.after(() => rm(scratch, { recursive: true, force: true }))
const workspace = join(scratch, 'workspace')
const outside = join(scratch, 'outside')
await mkdir(workspace, { recursive: true })
await mkdir(outside, { recursive: true })
await writeFile(join(workspace, 'report.docx'), Buffer.from('docx-bytes-0123456789'))
await writeFile(join(workspace, '中文 报告.pdf'), Buffer.from('pdf-bytes'))
await writeFile(join(workspace, 'empty.bin'), Buffer.alloc(0))
await mkdir(join(workspace, 'sub'), { recursive: true })
await writeFile(join(workspace, 'sub', 'keep.txt'), Buffer.from('keep-inside'))
await mkdir(join(workspace, 'dir'), { recursive: true })
await writeFile(join(outside, 'secret.txt'), Buffer.from('outside-secret'))
await writeFile(join(scratch, 'outside.txt'), Buffer.from('outside-root-secret'))
const symlinkSkipReason = 'file symlinks are not permitted on this Windows host'
async function trySymlink(target, linkPath) {
  try {
    await symlink(target, linkPath)
    return true
  } catch (err) {
    if (process.platform === 'win32' && err?.code === 'EPERM') return false
    throw err
  }
}
const symlinksSupported = await trySymlink(join(outside, 'secret.txt'), join(workspace, 'escape-link.txt'))
const symlinkOptions = { skip: !symlinksSupported && symlinkSkipReason }
const big = Buffer.alloc(2 * 1024 * 1024)
for (let i = 0; i < big.length; i += 1) big[i] = i % 251
await writeFile(join(workspace, 'large.bin'), big)

const now = () => Date.now()

function makeServices({
  live = new Map(),
  persistence,
  query,
  fs,
  sandboxPolicy,
  sessionProjections,
  extra,
  cwd = workspace,
} = {}) {
  if (live instanceof Map && live.size === 0 && cwd !== undefined) {
    live.set('sess-a', { header: { id: 'sess-a', cwd } })
  }
  const services = {
    sessions: { get: (id) => live.get(id) },
    ...(extra ?? {}),
    ...(persistence === undefined ? {} : { sessionPersistence: persistence }),
    ...(query === undefined ? {} : { sessionQuery: query }),
    ...(fs === undefined ? {} : { fs }),
    ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
    ...(sessionProjections === undefined ? {} : { sessionProjections }),
  }
  return {
    get: (name) => services[name],
    reflect: { get: (name) => services[name] },
  }
}

async function serveBackend(ctx, admit = () => ({ peer: {} }), options = {}) {
  const backend = createFileDownloadBackend(ctx, admit, options)
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    const run = url.pathname === FILE_TICKET_ROUTE
      ? backend.handleTicket(req, res)
      : url.pathname === FILE_DOWNLOAD_ROUTE
        ? backend.handleDownload(req, res)
        : Promise.resolve().then(() => {
            res.writeHead(404, { 'content-type': 'application/json' })
            res.end('{"ok":false}')
          })
    run.catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      if (!res.writableEnded) res.end(JSON.stringify({ error: String(error) }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    backend,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise((resolve) => server.close(resolve))
      backend.dispose()
    },
  }
}

async function serveTrackedBackend(ctx, options = {}) {
  const backend = createFileDownloadBackend(ctx, () => ({ peer: {} }), options)
  const downloads = []
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    if (url.pathname === FILE_TICKET_ROUTE) {
      void backend.handleTicket(req, res)
      return
    }
    if (url.pathname === FILE_DOWNLOAD_ROUTE) {
      const promise = backend.handleDownload(req, res)
      downloads.push(promise)
      void promise.catch(() => {})
      return
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"ok":false}')
  })
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise))
  const port = server.address().port
  return {
    port,
    backend,
    downloads,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise((resolvePromise) => server.close(resolvePromise))
      backend.dispose()
    },
  }
}

function httpRequest(port, { method = 'GET', path, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpClientRequest({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const raw = Buffer.concat(chunks)
        let json
        try { json = JSON.parse(raw.toString('utf8')) } catch { json = undefined }
        resolve({ status: res.statusCode, headers: res.headers, raw, text: raw.toString('utf8'), json })
      })
    })
    req.on('error', reject)
    if (body !== undefined) req.write(typeof body === 'string' ? body : JSON.stringify(body))
    req.end()
  })
}

async function ticket(port, sessionId, path, extra = {}) {
  return httpRequest(port, {
    method: 'POST',
    path: FILE_TICKET_ROUTE,
    headers: { 'content-type': 'application/json', ...(extra.headers ?? {}) },
    body: JSON.stringify({ sessionId, path }),
  })
}

test('mime-types: exact registry, sanitization strips bidi/control/path/edges, RFC 6266 disposition', () => {
  assert.equal(mimeTypeForFileName('report.docx'), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
  assert.equal(mimeTypeForFileName('SHEET.XLSX'), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  assert.equal(mimeTypeForFileName('slides.pptx'), 'application/vnd.openxmlformats-officedocument.presentationml.presentation')
  assert.equal(mimeTypeForFileName('report.pdf'), 'application/pdf')
  assert.equal(mimeTypeForFileName('photo.JPG'), 'image/jpeg')
  assert.equal(mimeTypeForFileName('notes.md'), 'text/markdown')
  assert.equal(mimeTypeForFileName('data.csv'), 'text/csv')
  assert.equal(mimeTypeForFileName('archive.zip'), 'application/zip')
  assert.equal(mimeTypeForFileName('README'), 'application/octet-stream')
  assert.equal(mimeTypeForFileName('x.unknown'), 'application/octet-stream')

  assert.equal(sanitizeFileName('report\u202E.docx'), 'report.docx')
  assert.equal(sanitizeFileName('\u2066a\u2069\u061C\u200E\u200F\u202A-202E.txt'), 'a-202E.txt')
  assert.equal(sanitizeFileName('a\u0000b\u0007c\u007Fd\u0085e.txt'), 'abcde.txt')
  assert.equal(sanitizeFileName('a/b\\c.txt'), 'abc.txt')
  assert.equal(sanitizeFileName(' ..name. '), 'name')
  assert.equal(sanitizeFileName('...'), '')
  assert.equal(sanitizeFileName('   \n\t'), '')

  assert.equal(buildAttachmentDisposition('report.pdf'), 'attachment; filename="report.pdf"')
  assert.match(buildAttachmentDisposition('中文 报告.docx'), /^attachment; filename="__ __\.docx"; filename\*=UTF-8''%E4%B8%AD%E6%96%87%20%E6%8A%A5%E5%91%8A\.docx$/u)
  const injected = buildAttachmentDisposition('bad"\r\nX-Evil: 1.txt')
  assert.ok(!injected.includes('\r') && !injected.includes('\n'), 'header injection must be stripped')
  assert.match(injected, /filename="bad_X-Evil: 1\.txt"/u)
  assert.equal(buildAttachmentDisposition('   '), 'attachment; filename="download"')
  assert.match(buildAttachmentDisposition('ok.txt', 'inline'), /^inline; filename="ok.txt"/u)
})

test('ticket + download: bytes, safe headers, HEAD, ranges, zero-byte, and reuse', async () => {
  const { port, close } = await serveBackend(makeServices())
  try {
    const issued = await ticket(port, 'sess-a', 'report.docx')
    assert.equal(issued.status, 200)
    assert.equal(issued.json.ok, true)
    assert.equal(issued.json.fileName, 'report.docx')
    assert.equal(issued.json.mimeType, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    assert.equal(issued.json.size, 21)
    assert.ok(issued.json.expiresAt >= now() + FILE_TICKET_TTL_MS - 2000 && issued.json.expiresAt <= now() + FILE_TICKET_TTL_MS + 2000)
    const reused = await ticket(port, 'sess-a', 'report.docx')
    assert.equal(reused.json.ticket, issued.json.ticket, 'same Session and path reuses the ticket')
    assert.equal(reused.json.expiresAt, issued.json.expiresAt)

    const full = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${encodeURIComponent(issued.json.ticket)}` })
    assert.equal(full.status, 200)
    assert.equal(full.text, 'docx-bytes-0123456789')
    assert.equal(full.headers['content-type'], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    assert.equal(full.headers['content-disposition'], 'attachment; filename="report.docx"')
    assert.equal(full.headers['x-content-type-options'], 'nosniff')
    assert.equal(full.headers['cache-control'], 'no-store, private')
    assert.equal(full.headers['referrer-policy'], 'no-referrer')
    assert.equal(full.headers['content-security-policy'], "sandbox; default-src 'none'")
    assert.equal(full.headers['accept-ranges'], 'bytes')

    const head = await httpRequest(port, { method: 'HEAD', path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(head.status, 200)
    assert.equal(head.headers['content-length'], '21')
    assert.equal(head.raw.byteLength, 0, 'HEAD carries no body')

    const range = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: 'bytes=5-9' } })
    assert.equal(range.status, 206)
    assert.equal(range.headers['content-range'], 'bytes 5-9/21')
    assert.equal(range.headers['content-length'], '5')
    assert.equal(range.text, 'bytes')

    const suffix = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: 'bytes=-4' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.headers['content-range'], 'bytes 17-20/21')
    assert.equal(suffix.text, '6789')

    const openEnded = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: 'bytes=15-' } })
    assert.equal(openEnded.status, 206)
    assert.equal(openEnded.headers['content-range'], 'bytes 15-20/21')
    assert.equal(openEnded.text, '456789')

    const clamp = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: 'bytes=18-999' } })
    assert.equal(clamp.status, 206)
    assert.equal(clamp.headers['content-range'], 'bytes 18-20/21')
    assert.equal(clamp.text, '789')

    for (const bad of ['bytes=21-', 'bytes=9-3', 'bytes=0-1,3-4', 'items=0-1', 'bytes=-0']) {
      const rejected = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: bad } })
      assert.equal(rejected.status, 416, bad)
      assert.equal(rejected.headers['content-range'], 'bytes */21', bad)
      assert.equal(rejected.raw.byteLength, 0, bad)
    }
    const rangeHead = await httpRequest(port, { method: 'HEAD', path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`, headers: { range: 'bytes=0-0' } })
    assert.equal(rangeHead.status, 206)
    assert.equal(rangeHead.headers['content-range'], 'bytes 0-0/21')
    assert.equal(rangeHead.raw.byteLength, 0)

    const zeroTicket = await ticket(port, 'sess-a', 'empty.bin')
    assert.equal(zeroTicket.json.size, 0)
    const zero = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${zeroTicket.json.ticket}` })
    assert.equal(zero.status, 200)
    assert.equal(zero.headers['content-length'], '0')
    assert.equal(zero.raw.byteLength, 0)
    const zeroHead = await httpRequest(port, { method: 'HEAD', path: `${FILE_DOWNLOAD_ROUTE}?ticket=${zeroTicket.json.ticket}` })
    assert.equal(zeroHead.status, 200)
    assert.equal(zeroHead.headers['content-length'], '0')
    const zeroRange = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${zeroTicket.json.ticket}`, headers: { range: 'bytes=0-0' } })
    assert.equal(zeroRange.status, 416)
    assert.equal(zeroRange.headers['content-range'], 'bytes */0')

    const unicodeTicket = await ticket(port, 'sess-a', '中文 报告.pdf')
    assert.equal(unicodeTicket.json.fileName, '中文 报告.pdf')
    const unicode = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${unicodeTicket.json.ticket}` })
    assert.equal(unicode.headers['content-type'], 'application/pdf')
    assert.match(unicode.headers['content-disposition'], /^attachment; filename="__ __\.pdf"; filename\*=UTF-8''/u)
    assert.equal(unicode.text, 'pdf-bytes')

    const largeTicket = await ticket(port, 'sess-a', 'large.bin')
    const large = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${largeTicket.json.ticket}` })
    assert.equal(large.status, 200)
    assert.equal(large.raw.byteLength, big.length)
    assert.ok(large.raw.equals(big), 'streamed bytes match the source file')
  } finally {
    await close()
  }
})

test('ticket refuses virtual Sessions, escapes, symlinks, directories, missing files, bad requests and non-POST/cross-site', async (t) => {
  const { port, close } = await serveBackend(makeServices())
  try {
    const virtual = await ticket(port, 'zr~aaaa1111~s1', 'report.docx')
    assert.equal(virtual.status, 400)
    assert.equal(virtual.json.error.code, 'virtual-session')

    const escapePaths = ['../outside/secret.txt', join(scratch, 'outside.txt'), join(outside, 'secret.txt')]
    for (const path of escapePaths) {
      const res = await ticket(port, 'sess-a', path)
      assert.equal(res.status, 400, path)
      assert.equal(res.json.error.code, 'path-escape', path)
    }
    await t.test('rejects a symlink outside the workspace', symlinkOptions, async () => {
      const res = await ticket(port, 'sess-a', 'escape-link.txt')
      assert.equal(res.status, 400)
      assert.equal(res.json.error.code, 'path-escape')
    })
    const directory = await ticket(port, 'sess-a', 'dir')
    assert.equal(directory.status, 400)
    assert.equal(directory.json.error.code, 'not-regular-file')
    const missing = await ticket(port, 'sess-a', 'missing.txt')
    assert.equal(missing.status, 404)
    assert.equal(missing.json.error.code, 'file-not-found')
    const unknownSession = await ticket(port, 'sess-missing', 'report.docx')
    assert.equal(unknownSession.status, 404)
    assert.equal(unknownSession.json.error.code, 'session-not-found')

    const crossSite = await ticket(port, 'sess-a', 'report.docx', { headers: { 'sec-fetch-site': 'cross-site' } })
    assert.equal(crossSite.status, 403)
    assert.equal(crossSite.json.error.code, 'origin-rejected')
    const getTicket = await httpRequest(port, { path: FILE_TICKET_ROUTE })
    assert.equal(getTicket.status, 405)
    const postDownload = await httpRequest(port, { method: 'POST', path: `${FILE_DOWNLOAD_ROUTE}?ticket=x` })
    assert.equal(postDownload.status, 405)
    const noTicket = await httpRequest(port, { path: FILE_DOWNLOAD_ROUTE })
    assert.equal(noTicket.status, 404)
    assert.equal(noTicket.json.error.code, 'ticket-not-found')
    const unknownTicket = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=not-a-ticket` })
    assert.equal(unknownTicket.status, 404)

    const malformed = await httpRequest(port, { method: 'POST', path: FILE_TICKET_ROUTE, headers: { 'content-type': 'application/json' }, body: '{' })
    assert.equal(malformed.status, 400)
    const huge = await httpRequest(port, { method: 'POST', path: FILE_TICKET_ROUTE, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: 'sess-a', path: 'x'.repeat(70 * 1024) }) })
    assert.equal(huge.status, 413)
  } finally {
    await close()
  }
})

test('admission rejections map to their status and error code on both routes', async () => {
  for (const [rejection, code] of [[401, 'unauthorized'], [403, 'forbidden'], [503, 'service-unavailable']]) {
    const { port, close } = await serveBackend(makeServices(), () => ({ rejection }))
    try {
      const issued = await ticket(port, 'sess-a', 'report.docx')
      assert.equal(issued.status, rejection)
      assert.equal(issued.json.error.code, code)
      const download = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=any` })
      assert.equal(download.status, rejection)
      assert.equal(download.json.error.code, code)
    } finally {
      await close()
    }
  }
})

test('tickets expire after 120s and reissue cleanly; the ticket Map stays bounded', async () => {
  let clock = 1_000_000
  const { port, close } = await serveBackend(makeServices(), undefined, { now: () => clock })
  try {
    const first = await ticket(port, 'sess-a', 'report.docx')
    assert.equal(first.json.expiresAt, clock + FILE_TICKET_TTL_MS)
    clock += FILE_TICKET_TTL_MS - 1
    const beforeExpiry = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${first.json.ticket}` })
    assert.equal(beforeExpiry.status, 200)
    clock += 2
    const expired = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${first.json.ticket}` })
    assert.equal(expired.status, 404)
    assert.equal(expired.json.error.code, 'ticket-expired')
    const second = await ticket(port, 'sess-a', 'report.docx')
    assert.notEqual(second.json.ticket, first.json.ticket)
  } finally {
    await close()
  }

  let clock2 = 2_000_000
  const bounded = await serveBackend(makeServices(), undefined, { now: () => clock2, maxEntries: 2 })
  try {
    const a = await ticket(bounded.port, 'sess-a', 'report.docx')
    const b = await ticket(bounded.port, 'sess-a', 'empty.bin')
    const c = await ticket(bounded.port, 'sess-a', '中文 报告.pdf')
    const evicted = await httpRequest(bounded.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${a.json.ticket}` })
    assert.equal(evicted.status, 404, 'oldest ticket is evicted past the bound')
    const kept = await httpRequest(bounded.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${c.json.ticket}` })
    assert.equal(kept.status, 200)
    assert.notEqual(b.json.ticket, c.json.ticket)
  } finally {
    await bounded.close()
  }
})

test('persisted Sessions resolve through sessionPersistence stat/list and sessionQuery fallback', async () => {
  const statCtx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === 'stored-1' ? { header: { id, cwd: workspace } } : undefined) },
  })
  assert.equal(await resolveSessionWorkspaceRoot(statCtx, 'stored-1'), resolve(workspace))
  const listedCtx = makeServices({
    live: new Map(),
    persistence: { list: async () => [{ header: { id: 'stored-2', cwd: workspace } }] },
  })
  assert.equal(await resolveSessionWorkspaceRoot(listedCtx, 'stored-2'), resolve(workspace))
  const queryCtx = makeServices({
    live: new Map(),
    query: { listSessions: async () => [{ header: { id: 'stored-3', cwd: workspace } }] },
  })
  assert.equal(await resolveSessionWorkspaceRoot(queryCtx, 'stored-3'), resolve(workspace))

  const ctx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === 'stored-1' ? { header: { id, cwd: workspace } } : undefined) },
  })
  const { port, close } = await serveBackend(ctx)
  try {
    const issued = await ticket(port, 'stored-1', 'report.docx')
    assert.equal(issued.status, 200)
    const downloaded = await httpRequest(port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(downloaded.status, 200)
    assert.equal(downloaded.text, 'docx-bytes-0123456789')
  } finally {
    await close()
  }
})

test('ctx.fs.contains is enforced when present; TOCTOU swaps and workspace changes are rejected', async (t) => {
  // A ctx.fs whose contains always answers false proves containment is
  // required rather than decorative.
  const rejectingFs = {
    resolve: async (path, opts) => {
      const full = isAbsolute(path) ? path : resolve(opts?.cwd ?? workspace, path)
      return { targetKey: full }
    },
    processPath: (target) => target.targetKey,
    contains: () => false,
    stat: async () => ({ type: 'file', size: 1 }),
  }
  const rejecting = await serveBackend(makeServices({ fs: rejectingFs }))
  try {
    const res = await ticket(rejecting.port, 'sess-a', 'report.docx')
    assert.equal(res.status, 400)
    assert.equal(res.json.error.code, 'path-escape')
  } finally {
    await rejecting.close()
  }

  // A realpath-backed ctx.fs accepts normal files and rejects symlink escapes.
  const realFs = {
    resolve: async (path, opts) => {
      const candidate = isAbsolute(path) ? path : resolve(opts?.cwd ?? workspace, path)
      const canonical = await realpath(candidate)
      return { targetKey: canonical }
    },
    processPath: (target) => target.targetKey,
    contains: (parent, child) => {
      const rel = relative(parent.targetKey, child.targetKey)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    },
    stat: async (target) => {
      const info = await stat(target.targetKey)
      return { type: info.isFile() ? 'file' : info.isDirectory() ? 'directory' : 'other', size: info.size }
    },
  }
  const fsBacked = await serveBackend(makeServices({ fs: realFs }))
  try {
    const actualTicket = await ticket(fsBacked.port, 'sess-a', 'report.docx')
    assert.equal(actualTicket.status, 200)
    const actual = await httpRequest(fsBacked.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${actualTicket.json.ticket}` })
    assert.equal(actual.status, 200)
    await t.test('realpath-backed ctx.fs rejects a symlink escape', symlinkOptions, async () => {
      const escape = await ticket(fsBacked.port, 'sess-a', 'escape-link.txt')
      assert.equal(escape.status, 400)
      assert.equal(escape.json.error.code, 'path-escape')
    })
  } finally {
    await fsBacked.close()
  }

  await t.test('rejects symlink substitutions after ticket issuance', symlinkOptions, async (t) => {
    const swapDir = join(scratch, 'workspace-swap')
    await mkdir(swapDir, { recursive: true })
    const swapFile = join(swapDir, 'victim.txt')
    await writeFile(swapFile, 'original')
    const live = new Map([['sess-swap', { header: { id: 'sess-swap', cwd: swapDir } }]])
    const swap = await serveBackend(makeServices({ live }))
    try {
      const issued = await ticket(swap.port, 'sess-swap', 'victim.txt')
      assert.equal(issued.status, 200)
      await rm(swapFile)
      if (!(await trySymlink(join(outside, 'secret.txt'), swapFile))) return t.skip(symlinkSkipReason)
      const rejected = await httpRequest(swap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
      assert.ok(rejected.status === 400 || rejected.status === 409, `TOCTOU escape must be refused, got ${rejected.status}`)
      assert.ok(!rejected.text.includes('outside-secret'), 'outside bytes must not be served')

      // Swapping for a symlink to another regular file inside the workspace
      // changes the canonical path, so the stale ticket is refused too.
      await rm(swapFile)
      await writeFile(join(swapDir, 'other.txt'), 'other-inside')
      if (!(await trySymlink(join(swapDir, 'other.txt'), swapFile))) return t.skip(symlinkSkipReason)
      const rebound = await httpRequest(swap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
      assert.equal(rebound.status, 409)
      assert.equal(rebound.json.error.code, 'path-changed')
    } finally {
      await swap.close()
    }
  })

  // The Session workspace root moving after ticket issue invalidates the ticket.
  const movedRoot = join(scratch, 'workspace-moved')
  await mkdir(movedRoot, { recursive: true })
  await writeFile(join(movedRoot, 'report.docx'), 'different-workspace')
  const moving = new Map([['sess-move', { header: { id: 'sess-move', cwd: workspace } }]])
  const move = await serveBackend(makeServices({ live: moving }))
  try {
    const issued = await ticket(move.port, 'sess-move', 'report.docx')
    assert.equal(issued.status, 200)
    moving.set('sess-move', { header: { id: 'sess-move', cwd: movedRoot } })
    const rejected = await httpRequest(move.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 409)
    assert.equal(rejected.json.error.code, 'path-changed')
  } finally {
    await move.close()
  }
})

test('TOCTOU open identity and canonical checks refuse substituted files with 409 path-changed', async (t) => {
  const dir = join(scratch, 'hook-replace')
  await mkdir(dir, { recursive: true })
  const victim = join(dir, 'victim.txt')
  const replacement = join(dir, 'replacement.txt')
  await writeFile(victim, 'original-content')
  await writeFile(replacement, 'replacement-secret')
  const live = new Map([['sess-hook', { header: { id: 'sess-hook', cwd: dir } }]])
  const handles = []
  let hookCalls = 0
  const hardLinkSwap = await serveBackend(makeServices({ live }), undefined, {
    beforeOpen: async ({ canonicalPath }) => {
      hookCalls += 1
      assert.equal(canonicalPath, await realpath(victim))
      await rm(victim)
      await link(replacement, victim)
    },
    onHandleOpened: (handle) => { handles.push(handle) },
  })
  try {
    const issued = await ticket(hardLinkSwap.port, 'sess-hook', 'victim.txt')
    assert.equal(issued.status, 200)
    const rejected = await httpRequest(hardLinkSwap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 409)
    assert.equal(rejected.json.error.code, 'path-changed')
    assert.equal(hookCalls, 1)
    assert.ok(!rejected.text.includes('replacement-secret'), 'substituted bytes must not be served')
    assert.ok(handles.length >= 1, 'the substituted regular file was opened before identity rejection')
    for (const handle of handles) assert.equal(handle.fd, -1, 'rejected handle must be closed')
    const retry = await httpRequest(hardLinkSwap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(retry.status, 404, 'a path-changed ticket is deleted instead of being reusable')
    assert.equal(retry.json.error.code, 'ticket-not-found')
  } finally {
    await hardLinkSwap.close()
  }

  await t.test('refuses a symlink substituted just before open', symlinkOptions, async (t) => {
    const symlinkDir = join(scratch, 'hook-symlink')
    await mkdir(symlinkDir, { recursive: true })
    const symlinkVictim = join(symlinkDir, 'victim.txt')
    await writeFile(symlinkVictim, 'original-symlink-content')
    const symlinkLive = new Map([['sess-hook-symlink', { header: { id: 'sess-hook-symlink', cwd: symlinkDir } }]])
    const symlinkHandles = []
    let symlinkSkipped = false
    const symlinkSwap = await serveBackend(makeServices({ live: symlinkLive }), undefined, {
      beforeOpen: async () => {
        await rm(symlinkVictim)
        if (!(await trySymlink(join(outside, 'secret.txt'), symlinkVictim))) {
          symlinkSkipped = true
        }
      },
      onHandleOpened: (handle) => { symlinkHandles.push(handle) },
    })
    try {
      const issued = await ticket(symlinkSwap.port, 'sess-hook-symlink', 'victim.txt')
      assert.equal(issued.status, 200)
      const rejected = await httpRequest(symlinkSwap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
      if (symlinkSkipped) return t.skip(symlinkSkipReason)
      assert.equal(rejected.status, 409)
      assert.equal(rejected.json.error.code, 'path-changed')
      assert.ok(!rejected.text.includes('outside-secret'), 'symlink target bytes must not be served')
      for (const handle of symlinkHandles) assert.equal(handle.fd, -1, 'symlink-rejected handle must be closed')
      const retry = await httpRequest(symlinkSwap.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
      assert.equal(retry.status, 404, 'symlink-changed ticket is deleted')
    } finally {
      await symlinkSwap.close()
    }
  })
})

test('workspace root follows sandbox policy and projection cache authority', async () => {
  const oldRoot = join(workspace, 'old-root')
  const policyRoot = join(workspace, 'policy-root')
  const projectedRoot = join(workspace, 'projected-root')
  await mkdir(oldRoot, { recursive: true })
  await mkdir(policyRoot, { recursive: true })
  await mkdir(projectedRoot, { recursive: true })

  const live = new Map([['sess-active', { header: { id: 'sess-active', cwd: oldRoot } }]])
  const activeCtx = makeServices({
    live,
    sandboxPolicy: { resolve: () => ({ workspaceRoot: policyRoot }) },
  })
  assert.equal(await resolveSessionWorkspaceRoot(activeCtx, 'sess-active'), resolve(policyRoot))

  const fallbackLive = new Map([['sess-active-fallback', { header: { id: 'sess-active-fallback', cwd: oldRoot } }]])
  const fallbackCtx = makeServices({
    live: fallbackLive,
    sandboxPolicy: { resolve: () => ({}) },
  })
  assert.equal(await resolveSessionWorkspaceRoot(fallbackCtx, 'sess-active-fallback'), resolve(oldRoot))

  const persistedHeader = { id: 'sess-stored-projection', cwd: oldRoot }
  let projectionCalls = 0
  const projectedCtx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === 'sess-stored-projection' ? { header: persistedHeader } : undefined) },
    sessionProjections: {
      getProjectionsFromCache: (header, keys) => {
        projectionCalls += 1
        assert.equal(header, persistedHeader)
        assert.deepEqual(keys, ['workingDirectory'])
        return { values: { workingDirectory: projectedRoot } }
      },
    },
  })
  assert.equal(await resolveSessionWorkspaceRoot(projectedCtx, 'sess-stored-projection'), resolve(projectedRoot))
  assert.equal(projectionCalls, 1)

  const headerFallbackCtx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === 'sess-stored-projection' ? { header: persistedHeader } : undefined) },
    sandboxPolicy: { workspaceRoot: policyRoot },
  })
  assert.equal(await resolveSessionWorkspaceRoot(headerFallbackCtx, 'sess-stored-projection'), resolve(oldRoot))

  const headerless = { id: 'sess-policy-fallback' }
  const policyFallbackCtx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === 'sess-policy-fallback' ? { header: headerless } : undefined) },
    sandboxPolicy: { workspaceRoot: policyRoot },
  })
  assert.equal(await resolveSessionWorkspaceRoot(policyFallbackCtx, 'sess-policy-fallback'), resolve(policyRoot))
})

test('changing the resolved workspace directory after ticket issuance rejects the old directory ticket', async () => {
  const oldRoot = join(scratch, 'changing-old')
  const newRoot = join(scratch, 'changing-new')
  await mkdir(oldRoot, { recursive: true })
  await mkdir(newRoot, { recursive: true })
  await writeFile(join(oldRoot, 'moving.txt'), 'old-directory-content')
  await writeFile(join(newRoot, 'moving.txt'), 'new-directory-content')
  let currentRoot = oldRoot
  const live = new Map([['sess-workspace-move', { header: { id: 'sess-workspace-move', cwd: oldRoot } }]])
  const ctx = makeServices({
    live,
    sandboxPolicy: { resolve: () => ({ workspaceRoot: currentRoot }) },
  })
  const server = await serveBackend(ctx)
  try {
    const issued = await ticket(server.port, 'sess-workspace-move', 'moving.txt')
    assert.equal(issued.status, 200)
    assert.equal(issued.json.size, Buffer.byteLength('old-directory-content'))
    currentRoot = newRoot
    const rejected = await httpRequest(server.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 409)
    assert.equal(rejected.json.error.code, 'path-changed')
    assert.ok(!rejected.text.includes('new-directory-content'))
  } finally {
    await server.close()
  }
})

test('early closed responses and aborted streams settle handleDownload and close file handles', async () => {
  const dir = join(scratch, 'early-close')
  await mkdir(dir, { recursive: true })
  const victim = join(dir, 'victim.txt')
  await writeFile(victim, 'early-close-content')
  const live = new Map([['sess-early', { header: { id: 'sess-early', cwd: dir } }]])
  let enterHook
  let releaseHook
  const hookEntered = new Promise((resolvePromise) => { enterHook = resolvePromise })
  const hookRelease = new Promise((resolvePromise) => { releaseHook = resolvePromise })
  const openedHandles = []
  const tracked = await serveTrackedBackend(makeServices({ live }), {
    beforeOpen: async () => {
      enterHook()
      await hookRelease
      releaseHook = undefined
    },
    onHandleOpened: (handle) => { openedHandles.push(handle) },
  })
  const timeout = (label) => new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 3000)
    if (typeof timer.unref === 'function') timer.unref()
  })
  try {
    const issued = await ticket(tracked.port, 'sess-early', 'victim.txt')
    assert.equal(issued.status, 200)

    const preDestroyedRes = {
      destroyed: true,
      writableEnded: false,
      headersSent: false,
      once() {},
      off() {},
      setHeader() {},
      writeHead() {},
      end() {},
    }
    const preDestroyedReq = {
      method: 'GET',
      url: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`,
      headers: {},
      aborted: false,
      once() {},
      off() {},
    }
    await Promise.race([
      tracked.backend.handleDownload(preDestroyedReq, preDestroyedRes),
      timeout('pre-destroyed handleDownload'),
    ])
    assert.equal(openedHandles.length, 0, 'a response destroyed before entry must not open the file')

    const clientReq = httpClientRequest({
      host: '127.0.0.1',
      port: tracked.port,
      path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`,
      headers: {},
      agent: false,
    })
    clientReq.on('error', () => {})
    clientReq.end()
    await Promise.race([hookEntered, timeout('beforeOpen hook')])
    clientReq.destroy()
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30))
    releaseHook()
    await Promise.race([tracked.downloads.at(-1), timeout('early-close handleDownload')])
    assert.equal(openedHandles.length, 0, 'closing during async verification must return before open')
  } finally {
    await tracked.close()
  }

  const streamHandles = []
  const streaming = await serveTrackedBackend(makeServices(), {
    onHandleOpened: (handle) => { streamHandles.push(handle) },
  })
  try {
    const issued = await ticket(streaming.port, 'sess-a', 'large.bin')
    assert.equal(issued.status, 200)
    const req = httpClientRequest({
      host: '127.0.0.1',
      port: streaming.port,
      path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}`,
      headers: {},
      agent: false,
    })
    await new Promise((resolvePromise, reject) => {
      req.on('error', () => { resolvePromise() })
      req.on('response', (res) => {
        res.once('data', () => {
          res.destroy()
          req.destroy()
          resolvePromise()
        })
        res.on('error', () => { resolvePromise() })
      })
      req.on('error', reject)
      req.end()
    })
    await Promise.race([streaming.downloads.at(-1), timeout('aborted stream handleDownload')])
    assert.equal(streamHandles.length, 1, 'stream test opened one handle')
    assert.equal(streamHandles[0].fd, -1, 'aborted stream handle must be closed')
  } finally {
    await streaming.close()
  }
})

test('ticket reuse refreshes size after the file grows within the TTL', async () => {
  const dir = join(scratch, 'growing')
  await mkdir(dir, { recursive: true })
  const growing = join(dir, 'grow.txt')
  await writeFile(growing, 'one')
  const live = new Map([['sess-grow', { header: { id: 'sess-grow', cwd: dir } }]])
  const fixedNow = 1_000_000
  const server = await serveBackend(makeServices({ live }), undefined, { now: () => fixedNow })
  try {
    const first = await ticket(server.port, 'sess-grow', 'grow.txt')
    assert.equal(first.status, 200)
    assert.equal(first.json.size, 3)
    const grown = 'a much longer content'
    await writeFile(growing, grown)
    const reused = await ticket(server.port, 'sess-grow', 'grow.txt')
    assert.equal(reused.status, 200)
    assert.equal(reused.json.ticket, first.json.ticket, 'same Session/file reuses the ticket')
    assert.equal(reused.json.size, Buffer.byteLength(grown), 'reused ticket returns the fresh size')
    const downloaded = await httpRequest(server.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${reused.json.ticket}` })
    assert.equal(downloaded.status, 200)
    assert.equal(downloaded.headers['content-length'], String(Buffer.byteLength(grown)))
    assert.equal(downloaded.text, grown)
  } finally {
    await server.close()
  }
})

test('ctx.fs downloads fail closed when supplemental Node identity inspection fails', async () => {
  const dir = join(scratch, 'identity-fs')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'identity.txt')
  await writeFile(file, 'identity-content')
  const canonicalDir = await realpath(dir)
  let targetOverride
  let metadata = {}
  const identityFs = {
    resolve: async (path, opts) => {
      if (path === 'identity.txt' && targetOverride !== undefined) return { targetKey: targetOverride }
      const candidate = isAbsolute(path) ? path : resolve(opts?.cwd ?? dir, path)
      return { targetKey: await realpath(candidate) }
    },
    processPath: (target) => target.targetKey,
    contains: (parent, child) => {
      const rel = relative(parent.targetKey, child.targetKey)
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    },
    stat: async () => ({ type: 'file', size: Buffer.byteLength('identity-content'), ...metadata }),
  }
  const live = new Map([['sess-identity-fs', { header: { id: 'sess-identity-fs', cwd: dir } }]])
  const server = await serveBackend(makeServices({ live, fs: identityFs }))
  try {
    const issued = await ticket(server.port, 'sess-identity-fs', 'identity.txt')
    assert.equal(issued.status, 200)
    const good = await httpRequest(server.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(good.status, 200)
    assert.equal(good.text, 'identity-content')

    // The host file service may supply either integer representation.
    const { dev, ino, size } = await stat(file, { bigint: true })
    for (metadata of [{ dev, ino, size }, { dev: Number(dev), ino: Number(ino) }]) {
      const refreshed = await ticket(server.port, 'sess-identity-fs', 'identity.txt')
      assert.equal(refreshed.status, 200)
      assert.equal(refreshed.json.size, Number(size))
      const download = await httpRequest(server.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${refreshed.json.ticket}` })
      assert.equal(download.status, 200)
      assert.equal(download.text, 'identity-content')
    }
    metadata = {}

    targetOverride = join(canonicalDir, 'missing-identity.txt')
    const rejected = await httpRequest(server.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 400, `identity inspection failure must reject the download, got ${rejected.status}`)
    assert.equal(rejected.json.error.code, 'file-unavailable')
    assert.ok(!rejected.text.includes('identity-content'))

    targetOverride = join(canonicalDir, 'missing-ticket.txt')
    const deniedTicket = await ticket(server.port, 'sess-identity-fs', 'identity.txt')
    assert.equal(deniedTicket.status, 400)
    assert.equal(deniedTicket.json.error.code, 'file-unavailable')
  } finally {
    await server.close()
  }
})

test('workspace resolution fails closed on authority errors and preserves trailing-space directories', async () => {
  const oldRoot = workspace
  const trailingRoot = join(scratch, 'trailing-space-root ')
  await mkdir(trailingRoot, { recursive: true })
  await writeFile(join(trailingRoot, 'space.txt'), 'trailing-space-content')

  const trailingLive = new Map([['sess-trailing', { header: { id: 'sess-trailing', cwd: trailingRoot } }]])
  const trailingCtx = makeServices({ live: trailingLive })
  assert.equal(await resolveSessionWorkspaceRoot(trailingCtx, 'sess-trailing'), resolve(trailingRoot))
  const trailingServer = await serveBackend(trailingCtx)
  try {
    const issued = await ticket(trailingServer.port, 'sess-trailing', 'space.txt')
    assert.equal(issued.status, 200)
    const downloaded = await httpRequest(trailingServer.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(downloaded.status, 200)
    assert.equal(downloaded.text, 'trailing-space-content')
  } finally {
    await trailingServer.close()
  }

  let policyThrows = false
  const live = new Map([['sess-policy-throws', { header: { id: 'sess-policy-throws', cwd: oldRoot } }]])
  const policyCtx = makeServices({
    live,
    sandboxPolicy: {
      resolve: () => {
        if (policyThrows) throw new Error('sandbox policy unavailable')
        return { workspaceRoot: oldRoot }
      },
    },
  })
  await assert.rejects(
    async () => {
      policyThrows = true
      await resolveSessionWorkspaceRoot(policyCtx, 'sess-policy-throws')
    },
    (error) => error instanceof Error && error.message.includes('workspace policy'),
  )
  policyThrows = false
  const policyServer = await serveBackend(policyCtx)
  try {
    const issued = await ticket(policyServer.port, 'sess-policy-throws', 'report.docx')
    assert.equal(issued.status, 200)
    const good = await httpRequest(policyServer.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(good.status, 200)
    policyThrows = true
    const rejected = await httpRequest(policyServer.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 400, 'policy failure must not fall back to header.cwd and return 200')
    assert.equal(rejected.json.error.code, 'file-unavailable')
    const deniedTicket = await ticket(policyServer.port, 'sess-policy-throws', 'report.docx')
    assert.equal(deniedTicket.status, 400)
    assert.equal(deniedTicket.json.error.code, 'file-unavailable')
  } finally {
    await policyServer.close()
  }

  let projectionThrows = false
  const persistedHeader = { id: 'sess-projection-throws', cwd: oldRoot }
  const projectionCtx = makeServices({
    live: new Map(),
    persistence: { stat: async (id) => (id === persistedHeader.id ? { header: persistedHeader } : undefined) },
    sessionProjections: {
      getProjectionsFromCache: () => {
        if (projectionThrows) throw new Error('projection cache unavailable')
        return { values: { workingDirectory: oldRoot } }
      },
    },
  })
  await assert.rejects(
    async () => {
      projectionThrows = true
      await resolveSessionWorkspaceRoot(projectionCtx, persistedHeader.id)
    },
    (error) => error instanceof Error && error.message.includes('working directory projection'),
  )
  projectionThrows = false
  const projectionServer = await serveBackend(projectionCtx)
  try {
    const issued = await ticket(projectionServer.port, persistedHeader.id, 'report.docx')
    assert.equal(issued.status, 200)
    const good = await httpRequest(projectionServer.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(good.status, 200)
    projectionThrows = true
    const rejected = await httpRequest(projectionServer.port, { path: `${FILE_DOWNLOAD_ROUTE}?ticket=${issued.json.ticket}` })
    assert.equal(rejected.status, 400, 'projection failure must not fall back to header.cwd and return 200')
    assert.equal(rejected.json.error.code, 'file-unavailable')
    const deniedTicket = await ticket(projectionServer.port, persistedHeader.id, 'report.docx')
    assert.equal(deniedTicket.status, 400)
    assert.equal(deniedTicket.json.error.code, 'file-unavailable')
  } finally {
    await projectionServer.close()
  }
})
