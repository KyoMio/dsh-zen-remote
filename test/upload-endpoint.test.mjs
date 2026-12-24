import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCleanupStack } from './helpers/cleanup.cjs'
import { UPLOAD_DIR, compactUploadName, handleUpload, safeUploadName, sameOriginPost } from '../lib/index.js'
import {
  UPLOAD_DIR as CLIENT_UPLOAD_DIR,
  UPLOAD_ROUTE,
  UploadHttpError,
  appendDraftOf,
  draftWithMention,
  draftWithoutMention,
  leafOf,
  mentionsIn,
  middleEllipsis,
  originalNameFor,
  parseUploadResponse,
  releaseThumbnailsExcept,
  rememberOriginalName,
  uploadErrorSummary,
  uploadUrl,
  writeMention,
} from '../src/client/attach-upload.ts'

test('attach-upload client pure helpers: URLs, draft mentions, writeMention, chip labels', () => {
  assert.equal(CLIENT_UPLOAD_DIR, UPLOAD_DIR)
  assert.equal(uploadUrl('session-1', 'a.txt'), `${UPLOAD_ROUTE}?session=session-1&name=a.txt`)
  assert.equal(
    uploadUrl('session-2', 'my notes&session=evil.txt'),
    `${UPLOAD_ROUTE}?session=session-2&name=my+notes%26session%3Devil.txt`,
  )
  assert.equal(new URL(uploadUrl('s', '../../etc/passwd'), 'http://x').searchParams.get('name'), '../../etc/passwd')
  assert.equal(new URL(uploadUrl('s', '照片.jpg'), 'http://x').searchParams.get('name'), '照片.jpg')

  const a = `${CLIENT_UPLOAD_DIR}/a.pdf`
  const b = `${CLIENT_UPLOAD_DIR}/b.zip`

  assert.equal(draftWithMention('', a), '@.dsh-uploads/a.pdf ')
  assert.equal(draftWithMention('read', a), 'read @.dsh-uploads/a.pdf ')
  assert.equal(draftWithMention('read ', a), 'read @.dsh-uploads/a.pdf ')
  assert.equal(draftWithMention('read\n', a), 'read\n@.dsh-uploads/a.pdf ')
  assert.equal(draftWithMention(draftWithMention('', a), b), '@.dsh-uploads/a.pdf @.dsh-uploads/b.zip ')

  assert.deepEqual(mentionsIn(''), [])
  assert.deepEqual(mentionsIn('just some prose'), [])
  assert.deepEqual(mentionsIn('@.dsh-uploads/a.pdf '), [a])
  assert.deepEqual(mentionsIn('look at @.dsh-uploads/a.pdf and @.dsh-uploads/b.zip please'), [a, b])
  assert.deepEqual(mentionsIn('@.dsh-uploads/a.pdf @.dsh-uploads/a.pdf'), [a])
  assert.deepEqual(mentionsIn('@src/index.ts @.dsh-uploads/a.pdf'), [a])
  assert.deepEqual(mentionsIn('@Xdsh-uploads/a.pdf'), [])

  assert.equal(draftWithoutMention('@.dsh-uploads/a.pdf ', a), '')
  assert.equal(draftWithoutMention('@.dsh-uploads/a.pdf @.dsh-uploads/b.zip ', a), '@.dsh-uploads/b.zip ')
  assert.equal(draftWithoutMention('read @.dsh-uploads/a.pdf please', a), 'read please')
  assert.equal(draftWithoutMention('read @.dsh-uploads/a.pdf ', a), 'read ')
  assert.equal(draftWithoutMention('read @.dsh-uploads/a.pdf ', b), 'read @.dsh-uploads/a.pdf ')

  let draft = draftWithMention(draftWithMention('photos:', a), b)
  assert.deepEqual(mentionsIn(draft), [a, b])
  draft = draftWithoutMention(draft, a)
  assert.deepEqual(mentionsIn(draft), [b])
  draft = draftWithoutMention(draft, b)
  assert.deepEqual(mentionsIn(draft), [])
  assert.equal(draft, 'photos: ')

  {
    const calls = []
    const legacy = { setDraft: (text) => calls.push(['set', text]) }
    assert.equal(appendDraftOf(legacy), undefined)
    const first = writeMention(legacy, 'read', a)
    assert.equal(first, 'read @.dsh-uploads/a.pdf ')
    const second = writeMention(legacy, first, b)
    assert.equal(second, 'read @.dsh-uploads/a.pdf @.dsh-uploads/b.zip ')
    assert.deepEqual(calls, [['set', first], ['set', second]])
  }
  {
    const calls = []
    const modern = {
      draft: 'keep my @src/index.ts reference',
      setDraft(text) { calls.push(['set', text]) },
      appendDraft(text) { calls.push(['append', text, this === modern]) },
    }
    assert.equal(typeof appendDraftOf(modern), 'function')
    assert.equal(writeMention(modern, modern.draft, a), modern.draft)
    writeMention(modern, modern.draft, b)
    assert.deepEqual(calls, [['append', '@.dsh-uploads/a.pdf ', true], ['append', '@.dsh-uploads/b.zip ', true]])
  }
  {
    const calls = []
    const odd = { appendDraft: true, setDraft: (text) => calls.push(text) }
    assert.equal(appendDraftOf(odd), undefined)
    writeMention(odd, '', a)
    assert.deepEqual(calls, ['@.dsh-uploads/a.pdf '])
  }

  assert.equal(leafOf(`${CLIENT_UPLOAD_DIR}/report.pdf`), 'report.pdf')
  assert.equal(leafOf('report.pdf'), 'report.pdf')
  assert.equal(middleEllipsis('a.pdf'), 'a.pdf')
  const long = middleEllipsis('quarterly-revenue-breakdown-2026.pdf')
  assert.equal(long.length, 18)
  assert.ok(long.startsWith('quarterly'))
  assert.ok(long.endsWith('.pdf'))
  assert.ok(long.includes('…'))
})

test('draftWithoutMention respects right boundaries: prefix-related and extensionless duplicate mentions', () => {
  const base = `${CLIENT_UPLOAD_DIR}/file-b9a9`
  const dup1 = `${base}-1`
  const dup2 = `${base}-2`

  // Removing the shorter token must never eat the prefix of a longer mention.
  assert.equal(draftWithoutMention(`@${dup1} `, base), `@${dup1} `)
  assert.equal(draftWithoutMention(`@${dup1}`, base), `@${dup1}`)
  assert.equal(draftWithoutMention(`read @${dup2} please`, base), `read @${dup2} please`)

  // Both directions in one draft remove only the requested token and its single space.
  const mixed = `keep @${base} and @${dup1} end`
  assert.equal(draftWithoutMention(mixed, base), `keep and @${dup1} end`)
  assert.equal(draftWithoutMention(mixed, dup1), `keep @${base} and end`)
  assert.equal(draftWithoutMention(`@${base} @${dup1} `, dup1), `@${base} `)
  assert.equal(draftWithoutMention(`@${base} @${dup1} `, base), `@${dup1} `)

  // Newlines and tabs still bound a mention without swallowing the whitespace.
  assert.equal(draftWithoutMention(`line @${base}\nnext`, base), 'line \nnext')
  assert.equal(draftWithoutMention(`@${base}\tnext`, base), '\tnext')
})

test('attach-upload original-name cache: display fallback, pruning, selective mention removal', () => {
  const first = `${CLIENT_UPLOAD_DIR}/quarter-faa8.pdf`
  const second = `${CLIENT_UPLOAD_DIR}/report-b3c1.pdf`
  assert.equal(originalNameFor(first), undefined)
  assert.equal(originalNameFor(second), undefined)

  rememberOriginalName(first, 'quarterly-revenue-breakdown-2026.pdf')
  rememberOriginalName(second, '报告-第二版.docx')
  assert.equal(originalNameFor(first), 'quarterly-revenue-breakdown-2026.pdf')
  assert.equal(originalNameFor(second), '报告-第二版.docx')

  // Draft text stays the single source of truth: only @.dsh-uploads/<leaf> tokens.
  let draft = draftWithMention(draftWithMention('please review', first), second)
  assert.equal(draft, `please review @${first} @${second} `)
  assert.deepEqual(mentionsIn(draft), [first, second])

  // Removing one chip drops only its own token and leaves the other intact.
  draft = draftWithoutMention(draft, first)
  assert.equal(draft, `please review @${second} `)
  assert.deepEqual(mentionsIn(draft), [second])
  assert.ok(!draft.includes(first))
  assert.ok(draft.includes(`@${second}`))

  // The cache is pruned with the same live-mention list as the thumbnails.
  releaseThumbnailsExcept(mentionsIn(draft))
  assert.equal(originalNameFor(first), undefined)
  assert.equal(originalNameFor(second), '报告-第二版.docx')

  // Empty browser names never overwrite a remembered label.
  rememberOriginalName(second, '')
  assert.equal(originalNameFor(second), '报告-第二版.docx')
  releaseThumbnailsExcept([])
  assert.equal(originalNameFor(second), undefined)
})

test('MobileAttachChips renders original filenames in title, remove label and file chip text without DOM edits', (t) => {
  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  t.after(() => {
    if (savedDocument === undefined) delete globalThis.document
    else Object.defineProperty(globalThis, 'document', savedDocument)
  })
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return { chips: __localRequire("./client/MobileAttachChips.js"), upload: __localRequire("./client/attach-upload.js") };',
  )
  const jsxNodes = []
  const stubs = {
    react: { useEffect: (fn) => { fn() } },
    'react/jsx-runtime': {
      jsx: (type, props) => { const node = { type, props }; jsxNodes.push(node); return node },
      jsxs: (type, props) => { const node = { type, props }; jsxNodes.push(node); return node },
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': {
      IconCloseFillRegular: () => null,
      IconPaperclipOutlineRegular: () => null,
    },
  }
  let loaded
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        loaded = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })
  assert.ok(loaded?.chips?.MobileAttachChips, 'MobileAttachChips module must load from lib/client.js')

  const first = `${CLIENT_UPLOAD_DIR}/quarter-faa8.pdf`
  const second = `${CLIENT_UPLOAD_DIR}/report-b3c1.pdf`
  loaded.upload.rememberOriginalName(first, 'quarterly-revenue-breakdown-2026.pdf')
  loaded.upload.rememberOriginalName(second, '报告-第二版.docx')
  const draft = `look @${first} @${second} `
  let written
  const tree = loaded.chips.MobileAttachChips({
    t: (key, params) => `${key}:${params?.name ?? ''}`,
    useInput: (selector) => selector({ draft }),
    inputActions: { setDraft: (text) => { written = text } },
  })

  const chips = jsxNodes.filter((node) => node.props?.['data-mobile-nav'] === 'attach-chip')
  assert.equal(chips.length, 2)
  assert.deepEqual(
    chips.map((chip) => chip.props.title),
    ['quarterly-revenue-breakdown-2026.pdf', '报告-第二版.docx'],
  )
  assert.deepEqual(
    chips.map((chip) => chip.props['data-kind']),
    ['file', 'file'],
  )

  const removeButtons = jsxNodes.filter((node) => node.type === 'button' && node.props?.['data-mobile-nav'] === 'attach-chip-remove')
  assert.equal(removeButtons.length, 2)
  assert.deepEqual(
    removeButtons.map((button) => button.props['aria-label']),
    [
      'attachRemove:quarterly-revenue-breakdown-2026.pdf',
      'attachRemove:报告-第二版.docx',
    ],
  )

  const fileLabels = jsxNodes.filter((node) => node.props?.['data-mobile-nav'] === 'attach-chip-name')
  assert.deepEqual(
    fileLabels.map((label) => label.props.children),
    [
      middleEllipsis('quarterly-revenue-breakdown-2026.pdf'),
      middleEllipsis('报告-第二版.docx'),
    ],
  )

  // The × drops only its own @.dsh-uploads/<leaf> token through the draft writer.
  removeButtons[0].props.onClick()
  assert.equal(written, `look @${second} `)
  assert.deepEqual(mentionsIn(written), [second])
  assert.ok(!written.includes(first))
  assert.equal(globalThis.document, undefined)
})

test('upload endpoint pure helpers: safeUploadName and sameOriginPost', () => {
  assert.equal(safeUploadName('../../etc/passwd'), 'passwd')
  assert.equal(safeUploadName('..\\..\\windows\\system32\\evil.dll'), 'evil.dll')
  assert.equal(safeUploadName('/etc/shadow'), 'shadow')
  assert.equal(safeUploadName('my-photo.2026.jpg'), 'my-photo.2026.jpg')
  assert.equal(safeUploadName('照片 (1).png'), '照片_(1).png')
  assert.equal(safeUploadName('my  notes\tv2.txt'), 'my_notes_v2.txt')
  assert.ok(!/\s/u.test(safeUploadName('a b c d.txt')))
  assert.equal(safeUploadName('...'), 'upload.bin')
  assert.equal(safeUploadName(''), 'upload.bin')
  assert.equal(safeUploadName('.bashrc'), 'bashrc')
  assert.equal(safeUploadName('CON.txt'), '_CON.txt')
  const long = safeUploadName(`${'あ'.repeat(200)}.jpg`)
  assert.ok(Buffer.byteLength(long) <= 180)
  assert.ok(long.endsWith('.jpg'))

  assert.equal(sameOriginPost({ headers: { origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' } }), true)
  assert.equal(sameOriginPost({ headers: { origin: 'https://evil.example', host: '127.0.0.1:3080' } }), false)
  assert.equal(sameOriginPost({ headers: { 'sec-fetch-site': 'cross-site' } }), false)
  assert.equal(sameOriginPost({ headers: { 'sec-fetch-site': 'same-origin' } }), true)
})

test('compactUploadName preserves short leaves and compacts long ASCII/CJK leaves deterministically', () => {
  const shortNames = ['notes.txt', '照片_(1).png', 'a'.repeat(12), '1234567890.abcd']
  for (const name of shortNames) {
    assert.ok(Buffer.byteLength(name) <= 16, `${name} should be within the short-name budget`)
    assert.equal(compactUploadName(name), name)
  }
  const exactly16 = `${'a'.repeat(12)}.txt`
  assert.equal(Buffer.byteLength(exactly16), 16)
  assert.equal(compactUploadName(exactly16), exactly16)

  const longAscii = safeUploadName('quarterly-revenue-breakdown-2026.pdf')
  const compactAscii = compactUploadName(longAscii)
  assert.ok(Buffer.byteLength(compactAscii) <= 16)
  assert.match(compactAscii, /^[A-Za-z0-9._-]+-[0-9a-f]{4}\.pdf$/)
  assert.ok(compactAscii.startsWith('quarter'))
  assert.equal(compactUploadName(longAscii), compactAscii, 'compaction is deterministic')
  assert.equal(compactUploadName(compactAscii), compactAscii, 'already-compacted names are stable')

  const seventeen = `${'a'.repeat(13)}.txt`
  assert.equal(Buffer.byteLength(seventeen), 17)
  const compact17 = compactUploadName(seventeen)
  assert.ok(Buffer.byteLength(compact17) <= 16)
  assert.match(compact17, /^[A-Za-z0-9._-]+-[0-9a-f]{4}\.txt$/)

  const longCjk = safeUploadName(`${'照片'.repeat(10)}.png`)
  assert.ok(Buffer.byteLength(longCjk) > 16)
  const compactCjk = compactUploadName(longCjk)
  assert.ok(Buffer.byteLength(compactCjk) <= 16)
  assert.match(compactCjk, /^file-[0-9a-f]{4}\.png$/)
  assert.ok(/^[\x20-\x7e]+$/u.test(compactCjk), 'compacted leaf is ASCII-only')
  assert.ok(!compactCjk.startsWith('.'))

  const compactCjkNoExt = compactUploadName(safeUploadName('照片'.repeat(10)))
  assert.ok(Buffer.byteLength(compactCjkNoExt) <= 16)
  assert.match(compactCjkNoExt, /^file-[0-9a-f]{4}$/)

  const longCjkExt = safeUploadName('季度财务工作报告.表格')
  assert.ok(Buffer.byteLength(longCjkExt) > 16)
  const compactCjkExt = compactUploadName(longCjkExt)
  assert.equal(compactCjkExt, 'file-c4d9.表格')
  assert.equal(Buffer.byteLength(compactCjkExt), 16)
  assert.ok(compactCjkExt.endsWith('.表格'))
  assert.ok(compactCjkExt.startsWith('file-'))

  const asciiStemCjkExt = compactUploadName(safeUploadName('quarterly-report-2026.表格'))
  assert.ok(Buffer.byteLength(asciiStemCjkExt) <= 16)
  assert.match(asciiStemCjkExt, /^[A-Za-z0-9_-]+-[0-9a-f]{4}\.表格$/u)

  const alpha = compactUploadName(safeUploadName('report-alpha-2026-final.pdf'))
  const bravo = compactUploadName(safeUploadName('report-bravo-2026-final.pdf'))
  assert.notEqual(alpha, bravo, 'distinct long names hash to distinct leaves')
  const digestOf = (compact) => /-([0-9a-f]{4})(?:\.[^.]+)?$/.exec(compact)?.[1]
  assert.notEqual(digestOf(alpha), digestOf(bravo))

  const reservedLong = compactUploadName(safeUploadName(`CON.${'x'.repeat(30)}.txt`))
  assert.ok(!/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(reservedLong))
  assert.ok(!reservedLong.startsWith('.'))

  const hugeExtension = compactUploadName(safeUploadName(`x.${'y'.repeat(20)}`))
  assert.ok(Buffer.byteLength(hugeExtension) <= 16)
  assert.ok(hugeExtension.startsWith('x-'))
})

test('upload endpoint compacts long leaf names while preserving extensions and openUnique suffixes', async (t) => {
  const MAX_BYTES = 4096
  const cleanup = createCleanupStack(t)
  const workspace = await mkdtemp(join(tmpdir(), 'mnav-compact-'))
  cleanup.rmTempDir(workspace)
  const ctx = {
    sessions: { get: (id) => (id === 'session-live' ? { header: { cwd: workspace } } : undefined) },
    logger: { warn: () => {} },
  }
  const server = createServer((req, res) => {
    void handleUpload(ctx, MAX_BYTES, req, res)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`
  async function post(name, body) {
    const query = new URLSearchParams({ session: 'session-live', name })
    const response = await fetch(`${base}/_dsh/mobile-nav/upload?${query}`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/octet-stream' },
      body,
    })
    return { status: response.status, body: await response.json() }
  }

  const short = await post('notes.txt', 'short')
  assert.equal(short.status, 201)
  assert.equal(short.body.filename, 'notes.txt')
  assert.equal(short.body.relPath, `${UPLOAD_DIR}/notes.txt`)

  const shortCjk = await post('照片_(1).png', 'short-cjk')
  assert.equal(shortCjk.status, 201)
  assert.equal(shortCjk.body.filename, '照片_(1).png')

  const longName = 'quarterly-revenue-breakdown-2026.pdf'
  const expected = compactUploadName(safeUploadName(longName))
  assert.equal(expected, 'quarter-faa8.pdf')
  const first = await post(longName, 'first-long')
  assert.equal(first.status, 201)
  assert.equal(first.body.filename, expected)
  assert.equal(first.body.relPath, `${UPLOAD_DIR}/${expected}`)
  assert.ok(Buffer.byteLength(first.body.filename) <= 16)
  assert.match(first.body.filename, /^[A-Za-z0-9._-]+-[0-9a-f]{4}\.pdf$/)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, expected), 'utf8'), 'first-long')

  const duplicate = await post(longName, 'second-long')
  assert.equal(duplicate.status, 201)
  assert.equal(duplicate.body.filename, 'quart-faa8-1.pdf')
  assert.equal(duplicate.body.relPath, `${UPLOAD_DIR}/quart-faa8-1.pdf`)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'quart-faa8-1.pdf'), 'utf8'), 'second-long')

  const duplicateAgain = await post(longName, 'third-long')
  assert.equal(duplicateAgain.status, 201)
  assert.equal(duplicateAgain.body.filename, 'quart-faa8-2.pdf')
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'quart-faa8-2.pdf'), 'utf8'), 'third-long')
  for (const result of [first, duplicate, duplicateAgain]) {
    assert.ok(
      Buffer.byteLength(result.body.filename) <= 16,
      `duplicate compacted leaf ${result.body.filename} must stay <= 16 bytes`,
    )
  }

  const otherName = 'report-bravo-2026-final.pdf'
  const otherExpected = compactUploadName(safeUploadName(otherName))
  assert.notEqual(otherExpected, expected)
  const other = await post(otherName, 'other-long')
  assert.equal(other.status, 201)
  assert.equal(other.body.filename, otherExpected)

  const longCjk = await post(`${'照片'.repeat(10)}.png`, 'long-cjk')
  assert.equal(longCjk.status, 201)
  assert.ok(Buffer.byteLength(longCjk.body.filename) <= 16)
  assert.match(longCjk.body.filename, /^file-[0-9a-f]{4}\.png$/)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, longCjk.body.filename), 'utf8'), 'long-cjk')

  const longCjkExtName = '季度财务工作报告.表格'
  const cjkExtFirst = await post(longCjkExtName, 'cjk-ext-1')
  assert.equal(cjkExtFirst.status, 201)
  assert.equal(cjkExtFirst.body.filename, 'file-c4d9.表格')
  assert.equal(Buffer.byteLength(cjkExtFirst.body.filename), 16)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'file-c4d9.表格'), 'utf8'), 'cjk-ext-1')
  const cjkExtDup = await post(longCjkExtName, 'cjk-ext-2')
  assert.equal(cjkExtDup.status, 201)
  assert.equal(cjkExtDup.body.filename, 'fi-c4d9-1.表格')
  assert.ok(Buffer.byteLength(cjkExtDup.body.filename) <= 16)
  assert.ok(cjkExtDup.body.filename.endsWith('.表格'))

  assert.deepEqual((await readdir(join(workspace, UPLOAD_DIR))).sort(), [
    '.gitignore',
    expected,
    'quart-faa8-1.pdf',
    'quart-faa8-2.pdf',
    otherExpected,
    'notes.txt',
    '照片_(1).png',
    longCjk.body.filename,
    'file-c4d9.表格',
    'fi-c4d9-1.表格',
  ].sort())
})

test('upload endpoint integration: disk writes, caps, symlinks, and admission wall', async (t) => {
  const MAX_BYTES = 4096
  const cleanup = createCleanupStack(t)
  const workspace = await mkdtemp(join(tmpdir(), 'mnav-upload-'))
  const outside = await mkdtemp(join(tmpdir(), 'mnav-outside-'))
  cleanup.rmTempDir(workspace)
  cleanup.rmTempDir(outside)

  let logged = 0
  let getSession = (id) => (id === 'session-live' ? { header: { cwd: workspace } } : undefined)
  const ctx = {
    sessions: { get: (id) => getSession(id) },
    logger: { warn: () => { logged += 1 } },
  }

  let admitHandler = undefined
  const server = createServer((req, res) => {
    void handleUpload(ctx, MAX_BYTES, req, res, admitHandler)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.add(() => new Promise((resolve) => server.close(resolve)))
  const base = `http://127.0.0.1:${server.address().port}`

  async function post(query, body, init = {}) {
    const response = await fetch(`${base}/_dsh/mobile-nav/upload${query}`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/octet-stream', ...(init.headers ?? {}) },
      body,
      duplex: 'half',
      ...init,
    })
    return { status: response.status, body: await response.json() }
  }

  const payload = 'hello attachment\n'
  const ok = await post('?session=session-live&name=notes.txt', payload)
  assert.equal(ok.status, 201)
  assert.equal(ok.body.ok, true)
  assert.equal(ok.body.relPath, `${UPLOAD_DIR}/notes.txt`)
  assert.equal(ok.body.bytes, Buffer.byteLength(payload))
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'notes.txt'), 'utf8'), payload)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, '.gitignore'), 'utf8'), '*\n!.gitignore\n')

  const again = await post('?session=session-live&name=notes.txt', 'second')
  assert.equal(again.status, 201)
  assert.equal(again.body.relPath, `${UPLOAD_DIR}/notes-1.txt`)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'notes.txt'), 'utf8'), payload)

  const bytes = new Uint8Array(1024)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 256
  const bin = await post('?session=session-live&name=blob.bin', bytes)
  assert.equal(bin.status, 201)
  assert.deepEqual(new Uint8Array(await readFile(join(workspace, UPLOAD_DIR, 'blob.bin'))), bytes)

  const declared = await post('?session=session-live&name=big.txt', 'x'.repeat(MAX_BYTES + 1))
  assert.equal(declared.status, 413)
  assert.equal(declared.body.error.code, 'too-large')

  const chunked = await post('?session=session-live&name=stream.txt', new ReadableStream({
    start(controller) {
      for (let i = 0; i < 5; i += 1) controller.enqueue(new TextEncoder().encode('y'.repeat(2048)))
      controller.close()
    },
  }))
  assert.equal(chunked.status, 413)
  assert.equal(chunked.body.error.code, 'too-large')

  const escape = await post('?session=session-live&name=..%2F..%2Fevil.txt', 'nope')
  assert.equal(escape.status, 201)
  assert.equal(escape.body.relPath, `${UPLOAD_DIR}/evil.txt`)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'evil.txt'), 'utf8'), 'nope')
  assert.deepEqual(await readdir(outside), [])

  const ghost = await post('?session=session-gone&name=a.txt', 'x')
  assert.equal(ghost.status, 404)
  assert.equal(ghost.body.error.code, 'session-not-found')

  assert.equal((await post('?name=a.txt', 'x')).status, 400)
  assert.equal((await post('?session=session-live', 'x')).status, 400)
  assert.equal((await post('?session=a&session=b&name=x.txt', 'x')).status, 400)

  const wrongMethod = await fetch(`${base}/_dsh/mobile-nav/upload?session=session-live&name=a.txt`)
  assert.equal(wrongMethod.status, 405)
  const crossSite = await post('?session=session-live&name=a.txt', 'x', {
    headers: { origin: 'https://evil.example' },
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.body.error.code, 'origin-rejected')

  assert.equal(logged, 6)
  await t.test('upload refuses a directory link outside the workspace', async (t) => {
    const trapWorkspace = await mkdtemp(join(tmpdir(), 'mnav-trap-'))
    t.after(() => rm(trapWorkspace, { recursive: true, force: true }))
    await mkdir(join(outside, 'loot'), { recursive: true })
    try {
      await symlink(
        join(outside, 'loot'),
        join(trapWorkspace, UPLOAD_DIR),
        process.platform === 'win32' ? 'junction' : undefined,
      )
    } catch (err) {
      if (process.platform === 'win32' && err?.code === 'EPERM') {
        return t.skip('directory junctions are not permitted on this Windows host')
      }
      throw err
    }
    getSession = (id) => (id === 'session-trap' ? { header: { cwd: trapWorkspace } } : undefined)
    const trapped = await post('?session=session-trap&name=a.txt', 'x')
    assert.equal(trapped.status, 400)
    assert.equal(trapped.body.error.code, 'path-escape')
    assert.deepEqual(await readdir(join(outside, 'loot')), [])
    assert.equal(logged, 7)
  })

  const loggedBeforeAdmission = logged
  assert.deepEqual((await readdir(join(workspace, UPLOAD_DIR))).sort(), [
    '.gitignore', 'blob.bin', 'evil.txt', 'notes-1.txt', 'notes.txt',
  ])

  getSession = (id) => (id === 'session-live' ? { header: { cwd: workspace } } : undefined)
  let admitted = 0
  let currentAdmission = 401
  admitHandler = () => {
    if (currentAdmission === 'peer') {
      admitted += 1
      return { peer: {} }
    }
    return { rejection: currentAdmission }
  }

  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [503, 'service-unavailable']]) {
    currentAdmission = status
    const denied = await post('?session=session-live&name=denied.txt', 'x')
    assert.equal(denied.status, status)
    assert.equal(denied.body.ok, false)
    assert.equal(denied.body.error.code, code)
  }
  assert.deepEqual(await readdir(join(workspace, UPLOAD_DIR)), [
    '.gitignore', 'blob.bin', 'evil.txt', 'notes-1.txt', 'notes.txt',
  ])
  assert.equal(logged, loggedBeforeAdmission)

  currentAdmission = 'peer'
  const allowed = await post('?session=session-live&name=admitted.txt', 'through the wall')
  assert.equal(allowed.status, 201)
  assert.equal(allowed.body.relPath, `${UPLOAD_DIR}/admitted.txt`)
  assert.equal(admitted, 1)
  assert.equal(await readFile(join(workspace, UPLOAD_DIR, 'admitted.txt'), 'utf8'), 'through the wall')
})

test('D23-1/fix: parseUploadResponse reports plain-text host rejections instead of throwing JSON parse errors', async () => {
  const fakeResponse = (status, bodyText) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => bodyText,
  })

  await assert.rejects(
    () => parseUploadResponse(fakeResponse(401, 'unauthorized')),
    /HTTP 401: unauthorized/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(403, 'forbidden')),
    /HTTP 403: forbidden/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(503, 'authentication unavailable')),
    /HTTP 503: authentication unavailable/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(502, '')),
    /^Error: HTTP 502$/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(403, JSON.stringify({ ok: false, error: { code: 'forbidden', message: 'owner only' } }))),
    /owner only/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(401, JSON.stringify({ ok: false, error: { code: 'unauthorized' } }))),
    /unauthorized/,
  )
  await assert.rejects(
    () => parseUploadResponse(fakeResponse(200, 'not-json')),
    /HTTP 200: not-json/,
  )
  assert.equal(
    await parseUploadResponse(fakeResponse(200, JSON.stringify({ ok: true, relPath: '.dsh-attachments/a.png' }))),
    '.dsh-attachments/a.png',
  )
})

test('PR77-R3-L4: UploadHttpError and uploadErrorSummary render localized rejection reasons visibly', async () => {
  const fakeResponse = (status, bodyText) => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => bodyText,
  })
  const labels = {
    attachFailed: 'Upload failed — tap to retry',
    attachFailedUnauthorized: 'Upload failed (401 unauthorized)',
    attachFailedForbidden: 'Upload failed (403 forbidden)',
    attachFailedUnavailable: 'Upload failed (503 unavailable)',
  }
  const t = (key) => labels[key]

  const err401 = await parseUploadResponse(fakeResponse(401, 'unauthorized')).catch((e) => e)
  assert.equal(err401 instanceof UploadHttpError, true)
  assert.equal(err401.status, 401)
  assert.equal(uploadErrorSummary(err401, t), labels.attachFailedUnauthorized)

  const err403 = await parseUploadResponse(fakeResponse(403, 'forbidden')).catch((e) => e)
  assert.equal(err403 instanceof UploadHttpError, true)
  assert.equal(err403.status, 403)
  assert.equal(uploadErrorSummary(err403, t), labels.attachFailedForbidden)

  const err503 = await parseUploadResponse(fakeResponse(503, 'authentication unavailable')).catch((e) => e)
  assert.equal(err503 instanceof UploadHttpError, true)
  assert.equal(err503.status, 503)
  assert.equal(uploadErrorSummary(err503, t), labels.attachFailedUnavailable)

  const err502 = await parseUploadResponse(fakeResponse(502, 'bad gateway')).catch((e) => e)
  assert.equal(err502 instanceof UploadHttpError, true)
  assert.equal(uploadErrorSummary(err502, t), 'Upload failed — tap to retry (HTTP 502)')

  assert.equal(uploadErrorSummary(new TypeError('Failed to fetch'), t), labels.attachFailed)
})
