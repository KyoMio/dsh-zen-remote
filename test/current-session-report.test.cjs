'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')

const loadPure = () => import('../src/client-data/current-session.ts?' + Math.random())
const loadReporter = () => import('../src/client/current-session-report.ts?' + Math.random())

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
}

test('T62 parse: the storage value maps onto the report vocabulary', async () => {
  const { parseCurrentSessionStorage } = await loadPure()
  assert.deepEqual(parseCurrentSessionStorage(JSON.stringify({ sessionId: 'zr~721b94fb~session-a' })), {
    kind: 'open',
    sessionId: 'zr~721b94fb~session-a',
  })
  assert.deepEqual(parseCurrentSessionStorage('{}'), { kind: 'none' })
  assert.deepEqual(parseCurrentSessionStorage(JSON.stringify({ sessionId: '' })), { kind: 'none' })
  assert.deepEqual(parseCurrentSessionStorage(JSON.stringify({ sessionId: null })), { kind: 'none' })
  for (const raw of [null, undefined, '', 'not-json', '[1,2]', '42', '"str"', JSON.stringify({ sessionId: 42 })]) {
    assert.deepEqual(parseCurrentSessionStorage(raw), { kind: 'unavailable' }, String(raw))
  }
})

test('T62 equals: content, not identity', async () => {
  const { currentSessionReportEquals } = await loadPure()
  assert.equal(currentSessionReportEquals({ kind: 'none' }, { kind: 'none' }), true)
  assert.equal(currentSessionReportEquals({ kind: 'open', sessionId: 'a' }, { kind: 'open', sessionId: 'a' }), true)
  assert.equal(currentSessionReportEquals({ kind: 'open', sessionId: 'a' }, { kind: 'open', sessionId: 'b' }), false)
  assert.equal(currentSessionReportEquals({ kind: 'open', sessionId: 'a' }, { kind: 'none' }), false)
  assert.equal(currentSessionReportEquals({ kind: 'unavailable' }, { kind: 'none' }), false)
})

function makeEnv({ initial = '{}', roleAnswer, failFirst = false, resendIntervalMs, getLang } = {}) {
  const posted = []
  let storageValue = initial
  let fail = failFirst
  const env = {
    posted,
    setStorage(next) { storageValue = next },
    setFail(next) { fail = next },
    stop: undefined,
  }
  env.load = async () => {
    const mod = await loadReporter()
    env.stop = mod.startCurrentSessionReporter({
      storage: { getItem: (key) => (key === 'dsh.sessions.current' ? storageValue : null) },
      fetchImpl: async (url, init) => {
        if (fail) throw new Error('offline')
        posted.push({ url, body: JSON.parse(init.body) })
        return { ok: true }
      },
      probeRole: async () => roleAnswer,
      intervalMs: 100,
      ...(resendIntervalMs !== undefined ? { resendIntervalMs } : {}),
      ...(getLang !== undefined ? { getLang } : {}),
    })
  }
  return env
}

test('T62 reporter: page load posts once, an unchanged value never re-posts, a change does', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const env = makeEnv({ initial: JSON.stringify({ sessionId: 'zr~721b94fb~s1' }), roleAnswer: 'client' })
  await env.load()
  try {
    await flushMicrotasks()
    assert.deepEqual(env.posted, [
      { url: '/_dsh/zen-remote/client/current-session', body: { sessionId: 'zr~721b94fb~s1' } },
    ])

    env.setStorage(JSON.stringify({ sessionId: 'session-l2' }))
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 2)
    assert.deepEqual(env.posted[1].body, { sessionId: 'session-l2' })

    env.setStorage('{}')
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 3)
    assert.deepEqual(env.posted[2].body, { sessionId: null })
  } finally {
    env.stop()
  }
})

test('T62 reporter: an unavailable read never posts, and a failed POST retries on the next tick', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const env = makeEnv({ initial: null, roleAnswer: 'client', failFirst: true })
  await env.load()
  try {
    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.deepEqual(env.posted, [])

    env.setStorage(JSON.stringify({ sessionId: 'zr~721b94fb~s1' }))
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.deepEqual(env.posted, [])

    env.setFail(false)
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.deepEqual(env.posted, [
      { url: '/_dsh/zen-remote/client/current-session', body: { sessionId: 'zr~721b94fb~s1' } },
    ])
    t.mock.timers.tick(200)
    await flushMicrotasks()
    assert.equal(env.posted.length, 1)
  } finally {
    env.stop()
  }
})

test('T62 reporter: a non-client role never reports', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const env = makeEnv({ initial: JSON.stringify({ sessionId: 's1' }), roleAnswer: 'host' })
  await env.load()
  try {
    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.deepEqual(env.posted, [])
  } finally {
    env.stop()
  }

  const unknown = makeEnv({ initial: JSON.stringify({ sessionId: 's1' }), roleAnswer: undefined })
  await unknown.load()
  try {
    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.deepEqual(unknown.posted, [])
  } finally {
    unknown.stop()
  }
})

test('PG-9-fix reporter: a PEER role reports the current session exactly like a client', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const env = makeEnv({ initial: JSON.stringify({ sessionId: 'zr~721b94fb~s1' }), roleAnswer: 'peer' })
  await env.load()
  try {
    await flushMicrotasks()
    assert.deepEqual(env.posted, [
      { url: '/_dsh/zen-remote/client/current-session', body: { sessionId: 'zr~721b94fb~s1' } },
    ])
    env.setStorage(JSON.stringify({ sessionId: 'zr~aaaaaaaa~s2' }))
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 2)
    assert.deepEqual(env.posted[1].body, { sessionId: 'zr~aaaaaaaa~s2' })
  } finally {
    env.stop()
  }
})

test('T66 reporter: an unchanged value re-posts once per resend window; a change posts immediately', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const env = makeEnv({
    initial: JSON.stringify({ sessionId: 'zr~721b94fb~s1' }),
    roleAnswer: 'client',
    resendIntervalMs: 500,
  })
  await env.load()
  try {
    await flushMicrotasks()
    t.mock.timers.tick(400)
    await flushMicrotasks()
    assert.equal(env.posted.length, 1)

    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 2)
    assert.deepEqual(env.posted[1].body, env.posted[0].body)

    env.setStorage(JSON.stringify({ sessionId: 'session-l2' }))
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 3)
    assert.deepEqual(env.posted[2].body, { sessionId: 'session-l2' })

    t.mock.timers.tick(300)
    await flushMicrotasks()
    assert.equal(env.posted.length, 3)
  } finally {
    env.stop()
  }
})

test('I18N-3 reporter: forwards UI language and re-posts when language changes', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  let lang = 'zh'
  const env = makeEnv({
    initial: JSON.stringify({ sessionId: 'zr~721b94fb~s1' }),
    roleAnswer: 'client',
    getLang: () => lang,
  })
  await env.load()
  try {
    await flushMicrotasks()
    assert.equal(env.posted.length, 1)
    assert.deepEqual(env.posted[0].body, { sessionId: 'zr~721b94fb~s1', lang: 'zh' })

    lang = 'en'
    t.mock.timers.tick(100)
    await flushMicrotasks()
    assert.equal(env.posted.length, 2)
    assert.deepEqual(env.posted[1].body, { sessionId: 'zr~721b94fb~s1', lang: 'en' })
  } finally {
    env.stop()
  }
})

test('visibility & host-role guard: pauses timer and resend POSTs while hidden, catches up on visible, and disposes on host role', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const mod = await loadReporter()

  // 1. Visibility pause stops 1s reads and 30s background re-POSTs; returning to visible immediately catches up.
  {
    let visible = true
    const visListeners = new Set()
    const visibility = {
      visible: () => visible,
      subscribe(fn) {
        visListeners.add(fn)
        return () => { visListeners.delete(fn) }
      },
    }
    let storageReads = 0
    const posted = []
    let storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
    const stop = mod.startCurrentSessionReporter({
      storage: {
        getItem: (key) => {
          storageReads += 1
          return key === 'dsh.sessions.current' ? storageValue : null
        },
      },
      fetchImpl: async (url, init) => {
        posted.push({ url, body: JSON.parse(init.body) })
        return { ok: true }
      },
      probeRole: async () => 'client',
      intervalMs: 100,
      resendIntervalMs: 500,
      visibility,
    })
    try {
      await flushMicrotasks()
      assert.equal(posted.length, 1)

      // Hide page and advance past resendIntervalMs: 0 storage reads and 0 background POSTs.
      visible = false
      for (const fn of [...visListeners]) fn()
      const readsAtHide = storageReads
      t.mock.timers.tick(2_000)
      await flushMicrotasks()
      assert.equal(storageReads, readsAtHide, 'hidden tab must perform 0 localStorage reads')
      assert.equal(posted.length, 1, 'hidden tab must perform 0 background re-POSTs')

      // Return to visible: immediately triggers tickOnce and re-posts because resend window elapsed.
      visible = true
      for (const fn of [...visListeners]) fn()
      await flushMicrotasks()
      assert.equal(posted.length, 2, 'becoming visible immediately catches up overdue resend')

      // Periodic timer resumes while visible.
      storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s2' })
      t.mock.timers.tick(100)
      await flushMicrotasks()
      assert.equal(posted.length, 3)
      assert.deepEqual(posted[2].body, { sessionId: 'zr~721b94fb~s2' })
    } finally {
      stop()
    }
    assert.equal(visListeners.size, 0, 'dispose unsubscribes visibility listener')
  }

  // 2. Host role immediately disposes interval, storage listener, and visibility listener.
  {
    const savedWindow = globalThis.window
    const windowListeners = new Map()
    globalThis.window = {
      addEventListener(type, fn) {
        const set = windowListeners.get(type) ?? new Set()
        set.add(fn)
        windowListeners.set(type, set)
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn)
      },
    }
    t.after(() => {
      if (savedWindow === undefined) delete globalThis.window
      else globalThis.window = savedWindow
    })

    const visListeners = new Set()
    const visibility = {
      visible: () => true,
      subscribe(fn) {
        visListeners.add(fn)
        return () => { visListeners.delete(fn) }
      },
    }
    let probeCalls = 0
    let storageReads = 0
    const stop = mod.startCurrentSessionReporter({
      storage: { getItem: () => { storageReads += 1; return '{}' } },
      fetchImpl: async () => ({ ok: true }),
      probeRole: async () => { probeCalls += 1; return 'host' },
      intervalMs: 100,
      visibility,
    })
    try {
      await flushMicrotasks()
      assert.equal(probeCalls, 1)
      assert.equal(storageReads, 0)
      assert.equal(visListeners.size, 0, 'host role must unsubscribe visibility listener')
      assert.equal(windowListeners.get('storage')?.size ?? 0, 0, 'host role must remove window storage listener')
      t.mock.timers.tick(500)
      await flushMicrotasks()
      assert.equal(probeCalls, 1, 'host role must stop periodic timer')
      assert.equal(storageReads, 0)
    } finally {
      stop()
    }
  }
})