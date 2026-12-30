import assert from 'node:assert/strict'
import test from 'node:test'
import { getCompatService, injectCompatService } from '../src/cordis-service.ts'
import { resolvePendingStatusSource } from '../src/client/effects/header-status.ts'

function makeStore(value) {
  return {
    getSnapshot: () => new Map([['s-1', value]]),
    subscribe: () => () => {},
  }
}

test('resolvePendingStatusSource reads ctx.get("uiSession:sessionStatus") on DSH >=0.4.0 without triggering uninjected Cordis proxy throw', () => {
  const colonStore = makeStore({ pendingInteraction: { id: 'q-colon' } })
  const dotStore = makeStore({ pendingInteraction: { id: 'q-dot' } })
  const uiSessionProxy = new Proxy(
    { pendingInteractions: makeStore('fallback') },
    {
      get(target, prop) {
        if (prop === 'sessionStatus') {
          throw new Error('cannot get property "uiSession:sessionStatus" without inject')
        }
        return Reflect.get(target, prop)
      },
    },
  )
  const ctx = {
    get(name) {
      if (name === 'uiSession:sessionStatus') return colonStore
      if (name === 'uiSession.sessionStatus') return dotStore
      if (name === 'uiSession') return uiSessionProxy
      return undefined
    },
  }

  const resolved = resolvePendingStatusSource(ctx)
  assert.deepEqual(resolved, { kind: 'status', source: colonStore })
})

test('resolvePendingStatusSource reads ctx.get("uiSession.sessionStatus") without triggering uninjected Cordis proxy throw', () => {
  const statusStore = makeStore({ pendingInteraction: { id: 'q1' } })
  const uiSessionProxy = new Proxy(
    { pendingInteractions: makeStore('fallback') },
    {
      get(target, prop) {
        if (prop === 'sessionStatus') {
          throw new Error('cannot get property "uiSession.sessionStatus" without inject')
        }
        return Reflect.get(target, prop)
      },
    },
  )
  const ctx = {
    get(name) {
      if (name === 'uiSession.sessionStatus') return statusStore
      if (name === 'uiSession') return uiSessionProxy
      return undefined
    },
  }

  const resolved = resolvePendingStatusSource(ctx)
  assert.deepEqual(resolved, { kind: 'status', source: statusStore })
})

test('resolvePendingStatusSource falls back to uiSession.pendingInteractions when ui-session-status plugin is absent', () => {
  const pendingStore = makeStore({ kind: 'approval' })
  const uiSessionProxy = new Proxy(
    { pendingInteractions: pendingStore },
    {
      get(target, prop) {
        if (prop === 'sessionStatus') {
          throw new Error('cannot get property "uiSession.sessionStatus" without inject')
        }
        return Reflect.get(target, prop)
      },
    },
  )
  const ctx = {
    get(name) {
      if (name === 'uiSession') return uiSessionProxy
      return undefined
    },
  }

  const resolved = resolvePendingStatusSource(ctx)
  assert.deepEqual(resolved, { kind: 'pending', source: pendingStore })
})

test('resolvePendingStatusSource supports legacy <=0.2.2 own-property uiSession.sessionStatus', () => {
  const legacyStore = makeStore({ pendingInteraction: null })
  const ctx = {
    get(name) {
      if (name === 'uiSession') return { sessionStatus: legacyStore }
      return undefined
    },
  }

  const resolved = resolvePendingStatusSource(ctx)
  assert.deepEqual(resolved, { kind: 'status', source: legacyStore })
})

test('getCompatService and injectCompatService prefer DSH 0.4 colon keys and fall back to legacy keys', () => {
  const stdTimer = { id: 'std' }
  const legacyTimer = { id: 'legacy' }
  const queries = []
  assert.equal(
    getCompatService(
      {
        get(name) {
          queries.push(name)
          if (name === 'std:timer') return stdTimer
          if (name === 'timer') return legacyTimer
          return undefined
        },
      },
      'std:timer',
    ),
    stdTimer,
  )
  assert.deepEqual(queries, ['std:timer'])

  assert.equal(
    getCompatService(
      {
        get(name) {
          if (name === 'std:timer') return null
          if (name === 'timer') return legacyTimer
          return undefined
        },
      },
      'std:timer',
    ),
    legacyTimer,
  )

  const calls = []
  const fakeCtx = {
    inject(deps, cb) {
      calls.push(deps)
      cb(fakeCtx)
    },
  }
  const seenKinds = []
  injectCompatService(fakeCtx, 'connection:authentication', (_scoped, kind) => {
    seenKinds.push(kind)
  })
  assert.deepEqual(calls, [['connection:authentication'], ['connection.authentication']])
  assert.deepEqual(seenKinds, ['colon', 'legacy'])
})
