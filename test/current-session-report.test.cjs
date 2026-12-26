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

test('visibility visible -> hidden final sync: reports session switch and cleared selection, suppresses unchanged resend, and drains in-flight requests', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'] })
  const mod = await loadReporter()

  function makeVisibility(initial = true) {
    let visible = initial
    const listeners = new Set()
    return {
      source: {
        visible: () => visible,
        subscribe(fn) {
          listeners.add(fn)
          return () => { listeners.delete(fn) }
        },
      },
      setVisible(next) {
        visible = next
        for (const fn of [...listeners]) fn()
      },
      fire() {
        for (const fn of [...listeners]) fn()
      },
    }
  }

  function createDeferred() {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  // 1. Session switch right before visible -> hidden syncs immediately, then stops hidden reads/POSTs.
  {
    const vis = makeVisibility(true)
    let storageReads = 0
    let storageValue = JSON.stringify({ sessionId: 'local-s0' })
    const posted = []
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
      intervalMs: 1_000,
      resendIntervalMs: 500,
      visibility: vis.source,
    })
    try {
      await flushMicrotasks()
      assert.deepEqual(posted.map((p) => p.body), [{ sessionId: 'local-s0' }])

      // Switch to remote session and immediately hide before the 1s poll fires.
      storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
      vis.setVisible(false)
      await flushMicrotasks()
      assert.deepEqual(
        posted.map((p) => p.body),
        [{ sessionId: 'local-s0' }, { sessionId: 'zr~721b94fb~s1' }],
        'visible -> hidden must sync newly switched session before pausing',
      )

      const readsAfterHide = storageReads
      // Duplicate hidden event and advancing past resend window must not read storage or re-POST.
      vis.fire()
      t.mock.timers.tick(2_001)
      await flushMicrotasks()
      assert.equal(storageReads, readsAfterHide, 'hidden tab must perform 0 periodic or duplicate-hidden reads')
      assert.equal(posted.length, 2, 'hidden tab must perform 0 resend POSTs')

      // Returning to visible catches up overdue resend.
      vis.setVisible(true)
      await flushMicrotasks()
      assert.equal(posted.length, 3, 'returning to visible must catch up overdue resend')
      assert.deepEqual(posted[2].body, { sessionId: 'zr~721b94fb~s1' })
    } finally {
      stop()
    }
  }

  // 2. Clearing selection right before visible -> hidden posts { sessionId: null }.
  {
    const vis = makeVisibility(true)
    let storageReads = 0
    let storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
    const posted = []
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
      intervalMs: 1_000,
      resendIntervalMs: 500,
      visibility: vis.source,
    })
    try {
      await flushMicrotasks()
      assert.deepEqual(posted.map((p) => p.body), [{ sessionId: 'zr~721b94fb~s1' }])

      storageValue = '{}'
      vis.setVisible(false)
      await flushMicrotasks()
      assert.deepEqual(
        posted.map((p) => p.body),
        [{ sessionId: 'zr~721b94fb~s1' }, { sessionId: null }],
        'visible -> hidden must sync cleared selection',
      )

      const readsAfterHide = storageReads
      t.mock.timers.tick(2_001)
      await flushMicrotasks()
      assert.equal(storageReads, readsAfterHide)
      assert.equal(posted.length, 2)
    } finally {
      stop()
    }
  }

  // 3. Unchanged value on visible -> hidden never triggers a resend POST even when resend window elapsed.
  {
    const vis = makeVisibility(true)
    let storageReads = 0
    const storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
    const posted = []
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
      intervalMs: 1_000,
      resendIntervalMs: 500,
      visibility: vis.source,
    })
    try {
      await flushMicrotasks()
      assert.equal(posted.length, 1)

      // Advance past resendIntervalMs (500ms) but before intervalMs (1000ms), then hide with unchanged value.
      t.mock.timers.tick(600)
      vis.setVisible(false)
      await flushMicrotasks()
      assert.equal(posted.length, 1, 'visible -> hidden must be change-only and skip overdue resend POST')

      const readsAfterHide = storageReads
      t.mock.timers.tick(2_000)
      await flushMicrotasks()
      assert.equal(storageReads, readsAfterHide)
      assert.equal(posted.length, 1)

      vis.setVisible(true)
      await flushMicrotasks()
      assert.equal(posted.length, 2, 'returning to visible must immediately catch up overdue resend')
    } finally {
      stop()
    }
  }

  // 4. In-flight POST during visible -> hidden drains the latest session value once it settles.
  {
    const vis = makeVisibility(true)
    let storageReads = 0
    let storageValue = JSON.stringify({ sessionId: 'local-s0' })
    const posted = []
    const firstPost = createDeferred()
    let callIndex = 0
    const stop = mod.startCurrentSessionReporter({
      storage: {
        getItem: (key) => {
          storageReads += 1
          return key === 'dsh.sessions.current' ? storageValue : null
        },
      },
      fetchImpl: async (url, init) => {
        callIndex += 1
        const body = JSON.parse(init.body)
        if (callIndex === 1) {
          await firstPost.promise
        }
        posted.push({ url, body })
        return { ok: true }
      },
      probeRole: async () => 'client',
      intervalMs: 1_000,
      resendIntervalMs: 500,
      visibility: vis.source,
    })
    try {
      await flushMicrotasks()
      assert.equal(callIndex, 1, 'initial POST is in-flight')
      assert.equal(posted.length, 0)

      // Switch to remote session and immediately hide while initial POST is still pending.
      storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
      vis.setVisible(false)
      await flushMicrotasks()
      assert.equal(callIndex, 1, 'must not overlap a concurrent POST while in-flight')

      // Settle first POST: queued hidden change-only sync must immediately send s1.
      firstPost.resolve()
      await flushMicrotasks()
      assert.deepEqual(
        posted.map((p) => p.body),
        [{ sessionId: 'local-s0' }, { sessionId: 'zr~721b94fb~s1' }],
        'latest session value must be sent once the in-flight request finishes',
      )

      const readsAfterDrain = storageReads
      t.mock.timers.tick(2_001)
      await flushMicrotasks()
      assert.equal(storageReads, readsAfterDrain, 'no periodic reads after hidden drain completes')
      assert.equal(posted.length, 2, 'no periodic POSTs after hidden drain completes')
    } finally {
      stop()
    }
  }

  // 5. In-flight probeRole() during visible -> hidden still reports the latest value once role resolves.
  {
    const vis = makeVisibility(true)
    let storageReads = 0
    let storageValue = JSON.stringify({ sessionId: 'local-s0' })
    const posted = []
    const roleDeferred = createDeferred()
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
      probeRole: () => roleDeferred.promise,
      intervalMs: 1_000,
      resendIntervalMs: 500,
      visibility: vis.source,
    })
    try {
      await flushMicrotasks()
      assert.equal(posted.length, 0)

      storageValue = JSON.stringify({ sessionId: 'zr~721b94fb~s1' })
      vis.setVisible(false)
      await flushMicrotasks()
      assert.equal(posted.length, 0)

      roleDeferred.resolve('client')
      await flushMicrotasks()
      assert.deepEqual(
        posted.map((p) => p.body),
        [{ sessionId: 'zr~721b94fb~s1' }],
        'hidden sync must drain after in-flight probeRole resolves',
      )

      const readsAfterDrain = storageReads
      t.mock.timers.tick(2_001)
      await flushMicrotasks()
      assert.equal(storageReads, readsAfterDrain)
      assert.equal(posted.length, 1)
    } finally {
      stop()
    }
  }
})
