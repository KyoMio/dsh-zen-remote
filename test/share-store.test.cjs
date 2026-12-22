/* dsh-zen-remote · share-store (src/share-store.ts)
 *
 * The T21 shared-table module is pure logic + one JSON file, so these tests
 * run it for real: the BUILT lib/share-store.js (same committed artifact
 * production imports), a manually advanced fake clock, and real files under
 * os.tmpdir() — the persistence promises (atomic tmp+rename, corrupt-file
 * quarantine, 60s write throttle) are only honest when a real filesystem
 * answers. No DSH, no cordis, no network.
 */
'use strict'
const { test, before } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { syncBuiltinESMExports } = require('node:module')

const MODULE_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'share-store.js')).href

const HOUR = 3_600_000
const IDLE_MS = 48 * HOUR
const T0 = 1_750_000_000_000

let createShareStore

before(async () => {
  ;({ createShareStore } = await import(MODULE_URL))
})

/** Fake clock: the store asks, the test moves time. */
function makeClock(start) {
  let current = start
  return {
    now: () => current,
    advance: (ms) => {
      current += ms
    },
  }
}

/** Fresh persistence file in its own temp dir, removed when the test ends. */
function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-share-store-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'shared-sessions.json')
}

function recorder(store) {
  const events = []
  store.subscribe((event) => events.push(event))
  return events
}

test('share and unshare return values and events', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const events = recorder(store)

  assert.equal(store.share('a'), true, 'first share returns true')
  assert.deepEqual(events, [{ type: 'shared', sessionId: 'a' }])

  clock.advance(1_000)
  assert.equal(store.share('a'), false, 'repeat share returns false')
  assert.equal(store.isShared('a'), true)
  assert.deepEqual(store.list(), [
    { sessionId: 'a', sharedAt: T0, lastActivityAt: T0 + 1_000, busy: false },
  ])
  assert.deepEqual(events, [{ type: 'shared', sessionId: 'a' }], 'repeat share emits nothing')

  assert.equal(store.unshare('a', 'client'), true)
  assert.deepEqual(events, [
    { type: 'shared', sessionId: 'a' },
    { type: 'unshared', sessionId: 'a', reason: 'client' },
  ])
  assert.equal(store.isShared('a'), false)

  assert.equal(store.unshare('a', 'client'), false, 'repeat unshare returns false')
  assert.equal(events.length, 2, 'repeat unshare emits nothing')
})

test('a virtual id (`zr~…`) never enters the table (MS-1 guard)', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })

  assert.equal(store.share('zr~12345678~s1'), false, 'a virtual session id is refused at the entry')
  assert.equal(store.isShared('zr~12345678~s1'), false, 'and it never lands in the table')
  assert.deepEqual(store.list(), [], 'the file-side table stays empty')
})

test('idle expiry: sweep closes exactly at idleMs, touch defers', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const events = recorder(store)

  store.share('a')
  clock.advance(IDLE_MS - 1)
  assert.deepEqual(store.sweep(), [], 'one ms short of idle: still alive')
  clock.advance(1)
  assert.deepEqual(store.sweep(), ['a'])
  assert.deepEqual(events, [
    { type: 'shared', sessionId: 'a' },
    { type: 'unshared', sessionId: 'a', reason: 'idle' },
  ])
  assert.equal(store.sweep().length, 0, 'second sweep finds nothing left')
})

test('touch pushes the idle deadline back', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })

  store.share('a')
  clock.advance(IDLE_MS - 10)
  store.touch('a')
  clock.advance(9)
  assert.deepEqual(store.sweep(), [], '9ms after a touch: alive again')
  clock.advance(IDLE_MS - 9)
  assert.deepEqual(store.sweep(), ['a'], 'a fresh full idle span later: closed')
})

test('touch on an unshared session is a no-op', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const events = recorder(store)

  store.touch('ghost')
  assert.equal(store.isShared('ghost'), false, 'touch must not create an entry')
  assert.deepEqual(store.list(), [])
  assert.deepEqual(store.sweep(), [])
  assert.deepEqual(events, [])
})

test('busy sessions never expire; unbusying restarts the clock', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const events = recorder(store)

  store.share('a')
  store.setBusy('a', true)
  clock.advance(1_000 * HOUR)
  assert.equal(store.remainingMs('a'), Infinity, 'busy: countdown suspended')
  assert.deepEqual(store.sweep(), [], 'a thousand busy hours: still alive')

  clock.advance(1)
  store.setBusy('a', false)
  assert.equal(store.remainingMs('a'), IDLE_MS, 'busy ended: full budget from now')
  assert.deepEqual(events, [{ type: 'shared', sessionId: 'a' }], 'busy transitions emit nothing')

  clock.advance(IDLE_MS)
  assert.deepEqual(store.sweep(), ['a'])
  assert.deepEqual(events, [
    { type: 'shared', sessionId: 'a' },
    { type: 'unshared', sessionId: 'a', reason: 'idle' },
  ])
})

test('setBusy is idempotent and ignores unshared sessions', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })

  store.share('a')
  store.setBusy('a', true)
  store.setBusy('a', true)
  clock.advance(IDLE_MS)
  store.setBusy('a', false)
  assert.equal(store.remainingMs('a'), IDLE_MS, 'the duplicate setBusy did not shift anything')

  store.setBusy('ghost', true)
  assert.equal(store.isShared('ghost'), false)
})

test('setIdleHours shrinks the budget and the next sweep applies it', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })

  store.share('a')
  clock.advance(HOUR)
  store.setIdleHours(1)
  assert.equal(store.remainingMs('a'), 0, '1h idle against a 1h budget: expired right now')
  clock.advance(HOUR)
  assert.deepEqual(store.sweep(), ['a'], 'already past the new budget: closed on next sweep')
})

test('invalid idleHours values are ignored (constructor falls back to 48)', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 0, now: clock.now })
  store.share('b')
  assert.equal(store.remainingMs('b'), 48 * HOUR, 'constructor: 0 falls back to the 48h default')

  store.setIdleHours(2)
  const before = store.remainingMs('b')
  for (const bad of [0, -5, 9000, Number.NaN, '3', null, Infinity]) store.setIdleHours(bad)
  assert.equal(store.remainingMs('b'), before, 'every invalid value left the 2h budget in place')
})

test('accessibility is inherited from a shared ancestor', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const edges = { child: 'parent', grandchild: 'child', parent: 'root' }
  const parentOf = (id) => edges[id]

  assert.equal(store.isAccessible('parent', parentOf), false)
  store.share('parent')
  assert.equal(store.isAccessible('parent', parentOf), true, 'self counts')
  assert.equal(store.isAccessible('child', parentOf), true)
  assert.equal(store.isAccessible('grandchild', parentOf), true)
  assert.equal(store.isAccessible('root', parentOf), false, 'plain chain without a shared ancestor')
  assert.equal(store.isAccessible('stranger', parentOf), false)

  store.unshare('parent', 'manual')
  assert.equal(store.isAccessible('child', parentOf), false, 'ancestor gone: inheritance gone')
})

test('isAccessible: cycles, depth cap, and throwing parentOf all return false', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })

  // Two-node cycle, nobody shared: must return false, not hang. (If a shared
  // session sits ON the chain it is found before any cycle is completed.)
  const cycle = (id) => (id === 'a' ? 'b' : 'a')
  assert.equal(store.isAccessible('a', cycle), false)
  store.share('b')
  assert.equal(store.isAccessible('a', cycle), true, 'shared node on the ring: reachable')
  store.unshare('b', 'manual')
  assert.equal(store.isAccessible('a', cycle), false)

  // s0 → s1 → … → s40. The walk checks at most 16 ancestors (s1..s16), so a
  // shared s16 is reachable while a shared s17 — one hop too deep — is not.
  const edges = {}
  for (let i = 0; i < 40; i += 1) edges[`s${i}`] = `s${i + 1}`
  const parentOf = (id) => edges[id]
  for (const depth of [15, 16, 17]) {
    store.share(`s${depth}`)
    assert.equal(
      store.isAccessible('s0', parentOf),
      depth <= 16,
      `ancestor ${depth} hops up: ${depth <= 16 ? 'accessible' : 'beyond the 16-hop cap'}`,
    )
    store.unshare(`s${depth}`, 'manual')
  }

  assert.equal(
    store.isAccessible('x', () => {
      throw new Error('boom')
    }),
    false,
    'a throwing parentOf counts as "no parent"',
  )
})

test('state and timing survive a restart; busy does not', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const first = createShareStore({ file, idleHours: 48, now: clock.now })
  first.share('a')
  clock.advance(5_000)
  first.share('b')
  first.setBusy('a', true)
  clock.advance(2_000)

  const second = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.deepEqual(second.list(), [
    { sessionId: 'a', sharedAt: T0, lastActivityAt: T0, busy: false },
    { sessionId: 'b', sharedAt: T0 + 5_000, lastActivityAt: T0 + 5_000, busy: false },
  ])
  // Timing really resumed: advance exactly to 'a's original deadline (its
  // lastActivityAt was T0, and the clock is now T0+7000). Had the table been
  // re-based on restart, 'a' would still be idle for another 7 seconds — and
  // had `busy` been persisted, 'a' would never expire at all.
  clock.advance(IDLE_MS - 7_000)
  assert.deepEqual(second.sweep(), ['a'])
  assert.equal(second.isShared('b'), true, 'b still has 5s of budget left')
})

test('a corrupt file is quarantined as .corrupt-<time> and starts empty', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const dir = path.dirname(file)
  fs.writeFileSync(file, '{ this is not json')

  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.deepEqual(store.list(), [], 'corrupt JSON: empty table')
  const quarantined = fs.readdirSync(dir).filter((name) => name.startsWith('shared-sessions.json.corrupt-'))
  assert.equal(quarantined.length, 1, 'exactly one quarantine copy')
  assert.equal(fs.readFileSync(path.join(dir, quarantined[0]), 'utf8'), '{ this is not json')
})

test('wrong version or wrong shape quarantines too', (t) => {
  const clock = makeClock(T0)
  for (const body of [
    JSON.stringify({ version: 2, sessions: { a: { sharedAt: 1, lastActivityAt: 1 } } }),
    JSON.stringify({ version: 1 }),
    JSON.stringify([]),
    'null',
  ]) {
    const file = tempFile(t)
    fs.writeFileSync(file, body)
    const store = createShareStore({ file, idleHours: 48, now: clock.now })
    assert.deepEqual(store.list(), [], `quarantined: ${body}`)
    const dir = path.dirname(file)
    assert.equal(
      fs.readdirSync(dir).filter((name) => name.includes('.corrupt-')).length,
      1,
      `original preserved: ${body}`,
    )
  }
})

test('a single bad record is skipped, good records load', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      sessions: {
        good: { sharedAt: 10, lastActivityAt: 20 },
        nan: { sharedAt: 'x', lastActivityAt: 20 },
        infinite: { sharedAt: 1, lastActivityAt: null },
        '': { sharedAt: 1, lastActivityAt: 2 },
        notAnObject: [1, 2],
        missingField: { sharedAt: 1 },
      },
    }),
  )
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.deepEqual(store.list(), [
    { sessionId: 'good', sharedAt: 10, lastActivityAt: 20, busy: false },
  ])
})

test('a write failure does not throw', (t) => {
  const clock = makeClock(T0)
  // `file` IS an existing directory: rename(file.tmp → file) cannot succeed.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-share-store-dir-'))
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true })
    // The failed persist leaves its <file>.tmp staging file NEXT to the
    // directory (i.e. here in os.tmpdir()) — sweep it too.
    fs.rmSync(`${dir}.tmp`, { force: true })
  })
  const store = createShareStore({ file: dir, idleHours: 48, now: clock.now })

  assert.equal(store.share('a'), true, 'the in-memory share still happens')
  assert.equal(store.list().length, 1)
  assert.notEqual(store.lastWriteError, undefined, 'the failure was recorded, not thrown')
})

test('an id of "__proto__" survives the persist round-trip', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const first = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.equal(first.share('__proto__'), true, '__proto__ is a valid id (non-empty string, ≤200)')

  // It must exist in the file as an OWN key (a plain-object spread/assign
  // would route it into the prototype and it would never be serialized).
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(Object.hasOwn(persisted.sessions, '__proto__'), true)

  const second = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.equal(second.isShared('__proto__'), true, 'reloaded from the same file')
})

test('touch flushes to disk at most once per 60 seconds', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  const flushedAt = () => JSON.parse(fs.readFileSync(file, 'utf8')).sessions.a.lastActivityAt

  store.share('a')
  assert.equal(flushedAt(), T0)

  clock.advance(30_000)
  store.touch('a')
  store.touch('a')
  assert.equal(flushedAt(), T0, 'inside the 60s window: memory updated, disk untouched')

  clock.advance(31_000)
  store.touch('a')
  assert.equal(flushedAt(), T0 + 61_000, 'past the window: the next touch writes')

  clock.advance(10_000)
  store.touch('a')
  assert.equal(flushedAt(), T0 + 61_000, 'throttled again')
})

test('a throwing listener does not hurt the others or the operation', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const seen = []
  store.subscribe(() => {
    throw new Error('listener bug')
  })
  store.subscribe((event) => seen.push(event))
  const unsubscribe = store.subscribe((event) => seen.push({ echo: event.type }))

  assert.equal(store.share('a'), true, 'the operation succeeded despite the throwing listener')
  assert.deepEqual(seen, [
    { type: 'shared', sessionId: 'a' },
    { echo: 'shared' },
  ])

  unsubscribe()
  store.unshare('a', 'manual')
  assert.deepEqual(seen, [
    { type: 'shared', sessionId: 'a' },
    { echo: 'shared' },
    { type: 'unshared', sessionId: 'a', reason: 'manual' },
  ])
})

test('invalid session ids are rejected by every method', (t) => {
  const clock = makeClock(T0)
  const store = createShareStore({ file: tempFile(t), idleHours: 48, now: clock.now })
  const events = recorder(store)
  const badIds = ['', 'x'.repeat(201), null, undefined, 42, {}]

  for (const id of badIds) {
    assert.equal(store.share(id), false, `share rejects ${typeof id}`)
    assert.equal(store.unshare(id, 'manual'), false)
    assert.equal(store.isShared(id), false)
    assert.equal(store.isAccessible(id, () => 'parent'), false)
    assert.equal(store.remainingMs(id), undefined)
    store.touch(id)
    store.setBusy(id, true)
  }
  assert.deepEqual(store.list(), [], 'nothing leaked into the table')
  assert.deepEqual(events, [], 'no events for hostile ids')
})

function countDiskWrites(fn) {
  const realRenameSync = fs.renameSync
  const realFsyncSync = fs.fsyncSync
  let writes = 0
  let fsyncs = 0
  fs.renameSync = function countedRenameSync(src, dest) {
    writes += 1
    return realRenameSync(src, dest)
  }
  fs.fsyncSync = function countedFsyncSync(fd) {
    fsyncs += 1
    return realFsyncSync(fd)
  }
  syncBuiltinESMExports()
  try {
    const result = fn()
    return { result, writes, fsyncs }
  } finally {
    fs.renameSync = realRenameSync
    fs.fsyncSync = realFsyncSync
    syncBuiltinESMExports()
  }
}

test('touching 20 distinct sessions within 60 seconds coalesces into 1 fsynced state write', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  for (let i = 0; i < 20; i += 1) store.share(`s-${i}`)

  // Still within 60s of the last share(): touching all 20 sessions writes 0 times.
  clock.advance(10_000)
  const withinWindow = countDiskWrites(() => {
    for (let i = 0; i < 20; i += 1) store.touch(`s-${i}`)
  })
  assert.equal(withinWindow.writes, 0, 'touches inside the global 60s window do not write')
  assert.equal(withinWindow.fsyncs, 0)

  // Past the 60s window: touching all 20 sessions coalesces into exactly 1 write.
  clock.advance(51_000)
  const afterWindow = countDiskWrites(() => {
    for (let i = 0; i < 20; i += 1) {
      clock.advance(50)
      store.touch(`s-${i}`)
    }
  })
  assert.equal(afterWindow.writes, 1, '20 distinct sessions touched in a burst coalesce to 1 write')
  assert.equal(afterWindow.fsyncs, 1, 'coalesced activity write still fsyncs')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.sessions['s-0'].lastActivityAt, T0 + 61_050)
})

test('sweep() with multiple expired sessions performs 1 fsynced write and emits sorted unshared events', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 1, now: clock.now })
  store.share('s-c')
  store.share('s-a')
  store.share('s-b')
  store.share('s-busy')
  store.setBusy('s-busy', true)

  const events = recorder(store)
  const sharedAtEvents = []
  store.subscribe((event) => {
    if (event.type === 'unshared') {
      sharedAtEvents.push({
        id: event.sessionId,
        stillShared: ['s-a', 's-b', 's-c'].filter((id) => store.isShared(id)),
      })
    }
  })
  clock.advance(HOUR)

  const { result: expired, writes, fsyncs } = countDiskWrites(() => store.sweep())
  assert.deepEqual(expired, ['s-a', 's-b', 's-c'])
  assert.equal(writes, 1, 'sweep persists once for all expired sessions')
  assert.equal(fsyncs, 1, 'structural sweep write keeps fsync: true')
  assert.deepEqual(sharedAtEvents, [
    { id: 's-a', stillShared: ['s-b', 's-c'] },
    { id: 's-b', stillShared: ['s-c'] },
    { id: 's-c', stillShared: [] },
  ], 'each unshared event announces its own session while later rows are still in the table')
  assert.deepEqual(events, [
    { type: 'unshared', sessionId: 's-a', reason: 'idle' },
    { type: 'unshared', sessionId: 's-b', reason: 'idle' },
    { type: 'unshared', sessionId: 's-c', reason: 'idle' },
  ])
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(persisted.sessions), ['s-busy'])
})

test('unshareAll removes all sessions in 1 fsynced write and emits deterministic unshared events', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  const events = recorder(store)

  // Empty store is a no-op with 0 disk writes.
  const empty = countDiskWrites(() => store.unshareAll('manual'))
  assert.deepEqual(empty.result, [])
  assert.equal(empty.writes, 0)
  assert.deepEqual(events, [])

  store.share('s-b')
  store.share('s-a')
  clock.advance(1_000)
  store.share('s-c')
  events.length = 0
  const sharedAtEvents = []
  store.subscribe((event) => {
    if (event.type === 'unshared') {
      sharedAtEvents.push({
        id: event.sessionId,
        stillShared: ['s-a', 's-b', 's-c'].filter((id) => store.isShared(id)),
      })
    }
  })

  const { result: removed, writes, fsyncs } = countDiskWrites(() => store.unshareAll('manual'))
  assert.deepEqual(removed, ['s-a', 's-b', 's-c'], 'sharedAt ascending, ties broken by sessionId')
  assert.equal(writes, 1, 'unshareAll persists once for all sessions')
  assert.equal(fsyncs, 1, 'structural unshareAll write keeps fsync: true')
  assert.deepEqual(sharedAtEvents, [
    { id: 's-a', stillShared: ['s-b', 's-c'] },
    { id: 's-b', stillShared: ['s-c'] },
    { id: 's-c', stillShared: [] },
  ], 'each unshared event announces its own session while later rows are still in the table')
  assert.deepEqual(store.list(), [])
  assert.deepEqual(events, [
    { type: 'unshared', sessionId: 's-a', reason: 'manual' },
    { type: 'unshared', sessionId: 's-b', reason: 'manual' },
    { type: 'unshared', sessionId: 's-c', reason: 'manual' },
  ])
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(persisted.sessions, {})
})

test('a listener re-sharing a pending session during unshareAll keeps it shared and emits no contradictory event', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  const events = recorder(store)
  store.share('s-b')
  store.share('s-a')
  store.share('s-c')
  events.length = 0

  let shareResult
  store.subscribe((event) => {
    if (event.type === 'unshared' && event.sessionId === 's-a' && shareResult === undefined) {
      shareResult = store.share('s-b')
    }
  })

  const { result: removed, writes, fsyncs } = countDiskWrites(() => store.unshareAll('manual'))
  assert.equal(shareResult, false, 'the listener refreshed s-b while the batch was announcing')
  assert.deepEqual(removed, ['s-a', 's-c'], 'the re-shared session is not reported as removed')
  assert.equal(writes, 1, 'the whole batch plus the re-share lands in one write')
  assert.equal(fsyncs, 1)
  assert.equal(store.isShared('s-b'), true, 's-b stays shared in memory')
  assert.deepEqual(events, [
    { type: 'unshared', sessionId: 's-a', reason: 'manual' },
    { type: 'unshared', sessionId: 's-c', reason: 'manual' },
  ], 'no contradictory unshared(s-b) is emitted')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(Object.keys(persisted.sessions), ['s-b'], 's-b is persisted as shared')
})

test('a failed activity flush does not advance the 60s window and the next touch retries', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  const flushedAt = () => JSON.parse(fs.readFileSync(file, 'utf8')).sessions.a.lastActivityAt
  store.share('a')
  assert.equal(flushedAt(), T0)

  const realRenameSync = fs.renameSync
  let failNextRename = true
  let renameCalls = 0
  fs.renameSync = function failingRenameSync(src, dest) {
    renameCalls += 1
    if (failNextRename) {
      failNextRename = false
      const error = new Error('simulated rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    clock.advance(61_000)
    store.touch('a')
    assert.equal(renameCalls, 1, 'the first activity flush attempted a write')
    assert.notEqual(store.lastWriteError, undefined, 'the write failure was recorded')
    assert.equal(flushedAt(), T0, 'the failed flush left the previous disk state in place')

    // Within 60s of the failed attempt the window was not advanced, so the next touch retries.
    clock.advance(1_000)
    store.touch('a')
    assert.equal(renameCalls, 2, 'the next touch retries the write')
    assert.equal(flushedAt(), T0 + 62_000, 'retry persists the latest activity')
    assert.equal(store.lastWriteError, undefined, 'a successful retry clears the error')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('a failed activity flush is retried by sweep without a new touch and is idempotent after success', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  const flushedAt = () => JSON.parse(fs.readFileSync(file, 'utf8')).sessions.a.lastActivityAt
  store.share('a')
  assert.equal(flushedAt(), T0)

  const realRenameSync = fs.renameSync
  let failNextRename = true
  let renameCalls = 0
  fs.renameSync = function failingRenameSync(src, dest) {
    renameCalls += 1
    if (failNextRename) {
      failNextRename = false
      const error = new Error('simulated rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    clock.advance(61_000)
    store.touch('a')
    assert.equal(renameCalls, 1, 'the first activity flush attempted a write')
    assert.notEqual(store.lastWriteError, undefined, 'the write failure was recorded')
    assert.equal(flushedAt(), T0, 'the disk still holds the pre-failure activity')

    clock.advance(1_000)
    const sweepResult = store.sweep()
    assert.deepEqual(sweepResult, [], 'no session is idle: sweep only retries the pending activity write')
    assert.equal(renameCalls, 2, 'sweep retried the pending write without a new touch')
    assert.equal(flushedAt(), T0 + 61_000, 'the retry persists the latest activity')
    assert.equal(store.lastWriteError, undefined, 'the successful retry clears the error')

    // Cross a fresh 60s window: had activityDirty stayed true, this sweep would write again.
    clock.advance(61_000)
    const afterSuccess = countDiskWrites(() => store.sweep())
    assert.equal(afterSuccess.writes, 0, 'a later sweep with nothing dirty writes nothing')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('a single transient write failure during unshareAll retries synchronously and persists before reload', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  store.share('s-a')
  store.share('s-b')

  const realRenameSync = fs.renameSync
  let failNextRename = true
  let renameCalls = 0
  fs.renameSync = function failingRenameSync(src, dest) {
    renameCalls += 1
    if (failNextRename) {
      failNextRename = false
      const error = new Error('simulated transient rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    const removed = store.unshareAll('manual')
    assert.deepEqual(removed, ['s-a', 's-b'])
    assert.equal(renameCalls, 2, 'unshareAll retried the write once synchronously')
    assert.equal(store.getLastWriteError(), undefined, 'the successful retry cleared the error')
    assert.equal(store.lastWriteError, undefined)

    // No sweep in between: a reload right after unshareAll must already see the revocations.
    const reloaded = createShareStore({ file, idleHours: 48, now: clock.now })
    assert.equal(reloaded.isShared('s-a'), false, 's-a stayed revoked after reload')
    assert.equal(reloaded.isShared('s-b'), false, 's-b stayed revoked after reload')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('persistent write failure during unshareAll reports the error and a later unshareAll self-heals', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  store.share('s-a')
  store.share('s-b')

  const realRenameSync = fs.renameSync
  let remainingFailures = 2
  fs.renameSync = function failingRenameSync(src, dest) {
    if (remainingFailures > 0) {
      remainingFailures -= 1
      const error = new Error('simulated persistent rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    const removed = store.unshareAll('manual')
    assert.deepEqual(removed, ['s-a', 's-b'])
    assert.notEqual(store.getLastWriteError(), undefined, 'both attempts failed, so the error stays recorded')
    const persistedBeforeRecovery = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(persistedBeforeRecovery.sessions).sort(), ['s-a', 's-b'], 'disk still holds the old rows')

    // The table is empty in memory but structuralDirty stays set: another unshareAll must retry.
    const healed = countDiskWrites(() => store.unshareAll('manual'))
    assert.deepEqual(healed.result, [], 'nothing left to remove')
    assert.equal(healed.writes, 1, 'the empty unshareAll still flushed the pending structural write')
    assert.equal(healed.fsyncs, 1)
    assert.equal(store.getLastWriteError(), undefined)

    const reloaded = createShareStore({ file, idleHours: 48, now: clock.now })
    assert.equal(reloaded.isShared('s-a'), false)
    assert.equal(reloaded.isShared('s-b'), false)
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('a persistently failed structural write is retried by sweep and survives a reload', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  store.share('s-a')
  store.share('s-b')

  const realRenameSync = fs.renameSync
  let remainingFailures = 2
  fs.renameSync = function failingRenameSync(src, dest) {
    if (remainingFailures > 0) {
      remainingFailures -= 1
      const error = new Error('simulated rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    const removed = store.unshareAll('manual')
    assert.deepEqual(removed, ['s-a', 's-b'])
    assert.notEqual(store.getLastWriteError(), undefined, 'both attempts failed, so the structural write failure was recorded')
    const persistedBeforeRetry = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(persistedBeforeRetry.sessions).sort(), ['s-a', 's-b'], 'the failed write left disk unchanged')

    const retry = countDiskWrites(() => store.sweep())
    assert.deepEqual(retry.result, [], 'nothing is idle')
    assert.equal(retry.writes, 1, 'sweep retried the pending structural write')
    assert.equal(retry.fsyncs, 1, 'the retry keeps fsync: true')
    assert.equal(store.getLastWriteError(), undefined)

    const reloaded = createShareStore({ file, idleHours: 48, now: clock.now })
    assert.equal(reloaded.isShared('s-a'), false, 'revoked session stayed revoked after reload')
    assert.equal(reloaded.isShared('s-b'), false, 'revoked session stayed revoked after reload')
    const afterSuccess = countDiskWrites(() => store.sweep())
    assert.equal(afterSuccess.writes, 0, 'once recovered, further sweeps write nothing')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('an old instance activity flush cannot resurrect a session revoked by another instance', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const storeA = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.equal(storeA.share('a'), true)
  clock.advance(10_000)
  storeA.touch('a')
  assert.equal(
    JSON.parse(fs.readFileSync(file, 'utf8')).sessions.a.lastActivityAt,
    T0,
    'the touch only dirtied memory inside the 60s window',
  )

  const storeB = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.deepEqual(storeB.unshareAll('manual'), ['a'])
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).sessions, {})

  clock.advance(61_000)
  assert.deepEqual(storeA.sweep(), [], "a's activity flush fires with no expired sessions")
  const reloaded = createShareStore({ file, idleHours: 48, now: clock.now })
  assert.deepEqual(reloaded.list(), [], 'the revoked session must stay revoked')
  assert.equal(reloaded.isShared('a'), false)
})

test('a single-instance activity flush still persists the latest lastActivityAt', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  store.share('a')
  clock.advance(61_000)
  store.touch('a')
  const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(persisted.sessions.a.lastActivityAt, T0 + 61_000)
})

test('a failed sweep retry after another instance revokes the table does not resurrect the surviving session', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const storeA = createShareStore({ file, idleHours: 1, now: clock.now })
  assert.equal(storeA.share('old'), true)
  clock.advance(HOUR - 1_000)
  assert.equal(storeA.share('active'), true)
  clock.advance(1_000)

  const realRenameSync = fs.renameSync
  let remainingFailures = 2
  fs.renameSync = function failingRenameSync(src, dest) {
    if (remainingFailures > 0) {
      remainingFailures -= 1
      const error = new Error('simulated persistent rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    assert.deepEqual(storeA.sweep(), ['old'], 'store A removed old from memory')
    assert.equal(storeA.isShared('old'), false)
    assert.equal(storeA.isShared('active'), true)
    assert.notEqual(storeA.getLastWriteError(), undefined, 'both structural write attempts failed')
    assert.deepEqual(
      Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).sessions).sort(),
      ['active', 'old'],
      'the failed structural write left both rows on disk',
    )

    const storeB = createShareStore({ file, idleHours: 1, now: clock.now })
    assert.deepEqual(storeB.unshareAll('manual'), ['old', 'active'])
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).sessions, {})

    clock.advance(61_000)
    assert.deepEqual(storeA.sweep(), [], 'active is not expired; sweep only retries the pending structural write')
    assert.equal(storeA.getLastWriteError(), undefined)
    const reloaded = createShareStore({ file, idleHours: 1, now: clock.now })
    assert.deepEqual(reloaded.list(), [], 'the revoked active session must not resurrect')
    assert.equal(reloaded.isShared('active'), false)
    assert.equal(reloaded.isShared('old'), false)
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})

test('a deferred structural retry still persists additions from a failed share', (t) => {
  const clock = makeClock(T0)
  const file = tempFile(t)
  const store = createShareStore({ file, idleHours: 48, now: clock.now })
  store.share('a')

  const realRenameSync = fs.renameSync
  let remainingFailures = 2
  fs.renameSync = function failingRenameSync(src, dest) {
    if (remainingFailures > 0) {
      remainingFailures -= 1
      const error = new Error('simulated persistent rename failure')
      error.code = 'EIO'
      throw error
    }
    return realRenameSync(src, dest)
  }
  syncBuiltinESMExports()
  try {
    assert.equal(store.share('b'), true, 'the in-memory share still succeeds')
    assert.notEqual(store.getLastWriteError(), undefined, 'both structural write attempts failed')
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).sessions.b, undefined)

    assert.deepEqual(store.sweep(), [], 'nothing is idle; sweep retries the pending structural write')
    assert.equal(store.getLastWriteError(), undefined)
    const persisted = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(Object.keys(persisted.sessions).sort(), ['a', 'b'], 'the failed addition landed on retry')
  } finally {
    fs.renameSync = realRenameSync
    syncBuiltinESMExports()
  }
})
