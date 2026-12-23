import assert from 'node:assert/strict'
import test from 'node:test'
import { resolvePendingStatusSource } from '../src/client/effects/header-status.ts'

function makeStore(value) {
  return {
    getSnapshot: () => new Map([['s-1', value]]),
    subscribe: () => () => {},
  }
}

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

test('resolvePendingStatusSource reads ctx.get("uiSession:sessionStatus") on DSH 0.4.0 without triggering uninjected Cordis proxy throw', () => {
  const colonStore = makeStore({ pendingInteraction: { id: 'q-colon' } })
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
      if (name === 'uiSession') return uiSessionProxy
      return undefined
    },
  }

  const resolved = resolvePendingStatusSource(ctx)
  assert.deepEqual(resolved, { kind: 'status', source: colonStore })
})

test('resolvePendingStatusSource prefers uiSession:sessionStatus over uiSession.sessionStatus and falls back on unload', () => {
  const colonStore = makeStore({ pendingInteraction: { id: 'q-colon' } })
  const dotStore = makeStore({ pendingInteraction: { id: 'q-dot' } })
  const pendingStore = makeStore({ kind: 'approval' })
  const services = new Map([
    ['uiSession:sessionStatus', colonStore],
    ['uiSession.sessionStatus', dotStore],
    ['uiSession', { pendingInteractions: pendingStore }],
  ])
  const ctx = {
    get(name) {
      return services.get(name)
    },
  }

  assert.deepEqual(resolvePendingStatusSource(ctx), { kind: 'status', source: colonStore })

  services.delete('uiSession:sessionStatus')
  assert.deepEqual(resolvePendingStatusSource(ctx), { kind: 'status', source: dotStore })

  services.delete('uiSession.sessionStatus')
  assert.deepEqual(resolvePendingStatusSource(ctx), { kind: 'pending', source: pendingStore })
})

