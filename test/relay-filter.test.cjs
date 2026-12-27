/* dsh-zen-remote · T22b relay frame filters (src/relay-filter.ts)
 *
 * The frame shapes below are pinned to the generated codecs in the 0.2.0
 * `lib/typert.remote-client.js` of the workspace / session / job controller
 * packages: `baseline` nests under `value`, every increment frame carries its
 * fields at the top level. Each test also proves the input is left untouched
 * (deep-compared against a pre-call clone) and that unrecognized frame types
 * come back as null — the drop-me-not-leak-me contract.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  filterWorkspaceFrame,
  filterControlFrame,
  filterModelCatalogResult,
  filterSessionListResult,
  filterJobListFrame,
  createWorkspaceFollowState,
  createForgeStatesState,
  filterWorkspaceValueResult,
  filterSessionSearchResult,
  filterSessionSearchStreamFrame,
  filterSessionStatusFrame,
} = require('../lib/relay-filter.js')

const yes = () => true
const no = () => false
const only = (shared) => (id) => shared.includes(id)

/** The input a filter must not touch: a deep-frozen clone. A filter that
 * mutates its input (or its nested arrays) throws on the frozen structures. */
const snapshot = (value) => {
  const walk = (node) => {
    if (node !== null && typeof node === 'object') {
      for (const child of Object.values(node)) walk(child)
      Object.freeze(node)
    }
    return node
  }
  return walk(JSON.parse(JSON.stringify(value)))
}

const WORKSPACE = (id, sessionIds) => ({
  workspaceId: id,
  path: `/tmp/${id}`,
  title: id,
  sessionIds,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
})

test('filterWorkspaceFrame: baseline keeps every workspace, narrows its session lists', () => {
  const frame = {
    type: 'baseline',
    value: {
      items: [WORKSPACE('w1', ['S-shared', 'S-secret']), WORKSPACE('w2', ['S-secret', 'S-also'])],
      archivedSessionIds: ['S-secret', 'S-shared'],
      pinnedSessionIds: ['S-secret'],
    },
  }
  const input = snapshot(frame)
  const out = filterWorkspaceFrame(frame, only(['S-shared', 'S-also']))
  assert.deepEqual(out, {
    type: 'baseline',
    value: {
      items: [WORKSPACE('w1', ['S-shared']), WORKSPACE('w2', ['S-also'])],
      archivedSessionIds: ['S-shared'],
      pinnedSessionIds: [],
    },
  })
  // A workspace with no accessible sessions still travels (the desktop client
  // creates sessions in any server-side workspace).
  assert.equal(out.value.items.length, 2)
  assert.deepEqual(frame, input, 'the input frame is untouched')
  assert.notEqual(out, frame, 'a new object comes back')
  assert.notEqual(out.value.items[0], frame.value.items[0], 'workspaces are copied, not aliased')
})

test('filterWorkspaceFrame: upsert narrows, remove/order pass through, archived/pinned narrow', () => {
  const upsert = { type: 'upsert', workspace: WORKSPACE('w1', ['S-shared', 'S-secret']) }
  assert.deepEqual(filterWorkspaceFrame(upsert, only(['S-shared'])), {
    type: 'upsert',
    workspace: WORKSPACE('w1', ['S-shared']),
  })

  const remove = { type: 'remove', workspaceId: 'w1' }
  assert.deepEqual(filterWorkspaceFrame(remove, only(['S-shared'])), remove)

  const order = { type: 'order', workspaceIds: ['w2', 'w1'] }
  assert.deepEqual(filterWorkspaceFrame(order, no), order)

  const archived = { type: 'archived', archivedSessionIds: ['S-secret', 'S-shared'] }
  assert.deepEqual(filterWorkspaceFrame(archived, only(['S-shared'])), { type: 'archived', archivedSessionIds: ['S-shared'] })

  const pinned = { type: 'pinned', pinnedSessionIds: ['S-secret'] }
  assert.deepEqual(filterWorkspaceFrame(pinned, yes), pinned)
})

test('filterWorkspaceFrame: unknown or malformed frames are dropped', () => {
  for (const frame of [null, 42, 'x', {}, { type: 'nope' }, { type: 'baseline' }, { type: 'baseline', value: 3 }]) {
    assert.equal(filterWorkspaceFrame(frame, yes), null, JSON.stringify(frame))
  }
})

test('filterControlFrame: baseline keeps only accessible keys of the projections map', () => {
  const frame = {
    type: 'baseline',
    value: {
      projections: {
        'S-shared': { asOfSeq: 1, values: { title: 'a' } },
        'S-secret': { asOfSeq: 2, values: { title: 'b' } },
      },
    },
  }
  const input = snapshot(frame)
  const out = filterControlFrame(frame, only(['S-shared']))
  assert.deepEqual(out, {
    type: 'baseline',
    value: { projections: { 'S-shared': { asOfSeq: 1, values: { title: 'a' } } } },
  })
  assert.deepEqual(frame, input)
})

test('filterControlFrame: projection frames pass or drop whole by their session id', () => {
  const frame = { type: 'projection', sessionId: 'S-secret', key: 'title', value: 'x', seq: 7 }
  assert.equal(filterControlFrame(frame, only(['S-shared'])), null)
  const kept = { type: 'projection', sessionId: 'S-shared', key: 'title', value: 'x', seq: 7 }
  assert.deepEqual(filterControlFrame(kept, only(['S-shared'])), kept)
  // DSH 0.2.2-alpha.3's batched shape: same verdict by session id, payload untouched
  const batched = { type: 'projection', sessionId: 'S-shared', seq: 8, changes: [{ key: 'title', val: 'y' }] }
  assert.deepEqual(filterControlFrame(batched, only(['S-shared'])), batched)
  assert.equal(filterControlFrame({ ...batched, sessionId: 'S-secret' }, only(['S-shared'])), null)
})

test('filterControlFrame: unknown or malformed frames are dropped', () => {
  for (const frame of [null, 'x', {}, { type: 'nope' }, { type: 'baseline' }, { type: 'projection' }]) {
    assert.equal(filterControlFrame(frame, yes), null, JSON.stringify(frame))
  }
  // A KNOWN frame with a damaged payload normalizes instead of dropping —
  // dropping a baseline would leave the client with no state at all.
  assert.deepEqual(filterControlFrame({ type: 'baseline', value: {} }, yes), {
    type: 'baseline',
    value: { projections: {} },
  })
})

test('filterSessionListResult: items narrow, every other field rides along', () => {
  const result = {
    items: [{ sessionId: 'S-shared', running: false }, { sessionId: 'S-secret', running: true }, { broken: true }],
    extra: { kept: true },
  }
  const input = snapshot(result)
  const out = filterSessionListResult(result, only(['S-shared']))
  assert.deepEqual(out, { items: [{ sessionId: 'S-shared', running: false }], extra: { kept: true } })
  assert.deepEqual(result, input)
})

test('filterSessionListResult: a result without an items array is returned as-is', () => {
  assert.deepEqual(filterSessionListResult({ total: 3 }, no), { total: 3 })
  assert.equal(filterSessionListResult(null, no), null)
})

test('filterSessionListResult: a parentSessionId naming an inaccessible session is stripped from the row (CP4)', () => {
  const result = {
    items: [
      { sessionId: 'S-shared', parentSessionId: 'S-secret', title: 'child of a hidden session' },
      { sessionId: 'S-also', parentSessionId: 'S-shared', title: 'parent is visible' },
      { sessionId: 'S-plain', title: 'no parent at all' },
    ],
    total: 3,
  }
  const input = snapshot(result)
  const out = filterSessionListResult(result, only(['S-shared', 'S-also', 'S-plain']))
  assert.deepEqual(out, {
    items: [
      { sessionId: 'S-shared', title: 'child of a hidden session' },
      { sessionId: 'S-also', parentSessionId: 'S-shared', title: 'parent is visible' },
      { sessionId: 'S-plain', title: 'no parent at all' },
    ],
    total: 3,
  })
  assert.deepEqual(result, input, 'the input result is untouched')
  // An id the client may reach rides along as before — only the dangling,
  // unreachable parent link is removed.
  assert.equal(out.items[1].parentSessionId, 'S-shared')
})

test('filterJobListFrame: rows keep only jobs owned by the claimed session', () => {
  const mine = { id: 'j1', owner: 'S-shared', status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } }
  const foreign = { id: 'j2', owner: 'S-other', status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } }
  const ownerless = { id: 'j3', status: 'running', startedAt: 1, output: { total: 0, earliest: 0 } }
  const frame = { type: 'rows', jobs: [mine, foreign, ownerless] }
  const input = snapshot(frame)
  assert.deepEqual(filterJobListFrame(frame, 'S-shared'), { type: 'rows', jobs: [mine] })
  assert.deepEqual(frame, input)
  // A frame of nothing-but-ownerless jobs filters to an empty job list — the
  // frame itself still travels (its shape is a real upstream frame).
  assert.deepEqual(filterJobListFrame({ type: 'rows', jobs: [ownerless] }, 'S-shared'), { type: 'rows', jobs: [] })
})

test('filterWorkspaceFrame: malformed id lists filter to empty (T22b-fix)', () => {
  // A non-array where an id list belongs is a frame the relay cannot vouch
  // for: nothing from it travels — not even the junk that was there.
  const upsert = { type: 'upsert', workspace: { ...WORKSPACE('w1', 'garbage'), sessionIds: 'garbage' } }
  assert.deepEqual(filterWorkspaceFrame(upsert, yes), { type: 'upsert', workspace: { ...WORKSPACE('w1', []), sessionIds: [] } })
  assert.deepEqual(filterWorkspaceFrame({ type: 'archived', archivedSessionIds: 7 }, yes), {
    type: 'archived',
    archivedSessionIds: [],
  })
  assert.deepEqual(filterWorkspaceFrame({ type: 'pinned', pinnedSessionIds: 'x' }, no), {
    type: 'pinned',
    pinnedSessionIds: [],
  })
  const baseline = { type: 'baseline', value: { items: [WORKSPACE('w1', ['S-a'])], archivedSessionIds: null, pinnedSessionIds: 42 } }
  assert.deepEqual(filterWorkspaceFrame(baseline, yes), {
    type: 'baseline',
    value: { items: [WORKSPACE('w1', ['S-a'])], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  assert.equal(filterWorkspaceFrame({ type: 'baseline', value: { items: null, archivedSessionIds: [], pinnedSessionIds: [] } }, yes), null)
  assert.equal(filterWorkspaceFrame({ type: 'baseline', value: { items: 'bad', archivedSessionIds: [], pinnedSessionIds: [] } }, yes), null)
  assert.deepEqual(
    filterWorkspaceFrame(
      { type: 'replace', value: { items: [WORKSPACE('w1', ['S-shared', 'S-secret'])], archivedSessionIds: ['S-secret'], pinnedSessionIds: ['S-shared'] } },
      only(['S-shared']),
    ),
    {
      type: 'replace',
      value: { items: [WORKSPACE('w1', ['S-shared'])], archivedSessionIds: [], pinnedSessionIds: ['S-shared'] },
    },
  )
  assert.equal(filterWorkspaceFrame({ type: 'replace', value: { items: null, archivedSessionIds: [], pinnedSessionIds: [] } }, yes), null)
})

test('filterJobListFrame: unknown frames are dropped, malformed jobs filter to empty (T22b-fix)', () => {
  assert.equal(filterJobListFrame({ type: 'nope' }, 'S'), null)
  assert.equal(filterJobListFrame(null, 'S'), null)
  assert.deepEqual(filterJobListFrame({ type: 'rows' }, 'S'), { type: 'rows', jobs: [] })
  assert.deepEqual(filterJobListFrame({ type: 'rows', jobs: 'all-of-them' }, 'S'), { type: 'rows', jobs: [] })
})

test('WorkspaceFollowState: maintains unfiltered state and synthesizes shape-exact frames', () => {
  const state = createWorkspaceFollowState()
  state.apply({
    type: 'baseline',
    value: {
      items: [WORKSPACE('w1', ['S-a']), WORKSPACE('w2', ['S-b'])],
      archivedSessionIds: [],
      pinnedSessionIds: ['S-b'],
    },
  })

  // Sharing S-b: one re-filtered upsert for the workspace containing it, plus
  // the pinned frame (S-b sits in that list); w1 is untouched, no archived.
  let frames = state.onShareChange('S-b', yes)
  assert.deepEqual(frames, [
    { type: 'upsert', workspace: WORKSPACE('w2', ['S-b']) },
    { type: 'pinned', pinnedSessionIds: ['S-b'] },
  ])

  // After an unshare the same synthesis now EXCLUDES the session.
  frames = state.onShareChange('S-b', no)
  assert.deepEqual(frames, [
    { type: 'upsert', workspace: WORKSPACE('w2', []) },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
})

test('WorkspaceFollowState: upsert/remove/order/archived/pinned update the state', () => {
  const state = createWorkspaceFollowState()
  state.apply({ type: 'baseline', value: { items: [WORKSPACE('w1', [])], archivedSessionIds: [], pinnedSessionIds: [] } })
  state.apply({ type: 'upsert', workspace: WORKSPACE('w1', ['S-x']) })
  assert.deepEqual(state.onShareChange('S-x', yes), [{ type: 'upsert', workspace: WORKSPACE('w1', ['S-x']) }])

  // remove erases the workspace: no more synthesis for its sessions.
  state.apply({ type: 'remove', workspaceId: 'w1' })
  assert.deepEqual(state.onShareChange('S-x', yes), [])

  // order decides the order of synthesized upserts (w2 before w1).
  state.apply({ type: 'upsert', workspace: WORKSPACE('w1', ['S-x']) })
  state.apply({ type: 'upsert', workspace: WORKSPACE('w2', ['S-x']) })
  state.apply({ type: 'order', workspaceIds: ['w2', 'w1'] })
  assert.deepEqual(
    state.onShareChange('S-x', yes).map((frame) => frame.workspace.workspaceId),
    ['w2', 'w1'],
  )

  // archived/pinned lists replace wholesale.
  state.apply({ type: 'archived', archivedSessionIds: ['S-x'] })
  assert.deepEqual(state.onShareChange('S-x', yes), [
    { type: 'upsert', workspace: WORKSPACE('w2', ['S-x']) },
    { type: 'upsert', workspace: WORKSPACE('w1', ['S-x']) },
    { type: 'archived', archivedSessionIds: ['S-x'] },
  ])
  state.apply({ type: 'pinned', pinnedSessionIds: ['S-x'] })
  const frames = state.onShareChange('S-x', yes)
  assert.deepEqual(frames[frames.length - 1], { type: 'pinned', pinnedSessionIds: ['S-x'] })
})

test('WorkspaceFollowState: unknown frames are ignored, garbage ids never synthesize', () => {
  const state = createWorkspaceFollowState()
  for (const frame of [null, 1, { type: 'nope' }, { type: 'upsert' }, { type: 'baseline' }]) state.apply(frame)
  assert.deepEqual(state.onShareChange('anything', yes), [])
})

test('T52-fix filterModelCatalogResult: failures emptied, everything else rides along', () => {
  // The host's per-group failure text is its own load error (adapter names,
  // endpoint URLs, credential states); the sub-client keeps only its LOCAL
  // failures, so the server's copies must not even travel.
  const catalog = {
    default: { provider: 'codex', model: 'sol' },
    routableProviders: ['codex'],
    groups: [{ id: 'codex', name: 'Codex', models: [{ id: 'sol', name: 'Sol' }] }],
    failures: [
      { id: 'broken', name: 'Broken', message: 'POST https://secret.example/v1 failed: 401 bad key sk-…' },
    ],
  }
  const out = filterModelCatalogResult(catalog)
  assert.deepEqual(out.groups, catalog.groups, 'the groups travel whole')
  assert.deepEqual(out.default, catalog.default)
  assert.deepEqual(out.routableProviders, catalog.routableProviders)
  assert.deepEqual(out.failures, [], 'the failure texts never leave the box')
  // input untouched
  assert.equal(catalog.failures.length, 1)
  // a result without a recognizable shape passes untouched (the far-side
  // merge re-guards it); an already-clean failures array stays an array
  assert.equal(filterModelCatalogResult('junk'), 'junk')
  assert.equal(filterModelCatalogResult(undefined), undefined)
  assert.deepEqual(filterModelCatalogResult({ groups: [] }), { groups: [] })
  assert.deepEqual(filterModelCatalogResult({ failures: [] }), { failures: [] })
})

test('API-5 createForgeStatesState: hides unshared/dismissed PRs, unlocks on share, and re-baselines on unshare', () => {
  const shared = new Set(['s-shared'])
  const isAccessible = (id) => shared.has(id)
  const state = createForgeStatesState()

  state.seedFromSessionList({
    items: [
      {
        sessionId: 's-shared',
        projections: {
          values: {
            forgeChangeRequests: [
              { url: 'https://git/pr/1', dismissed: false },
              { url: 'https://git/pr/dismissed', dismissed: true },
            ],
          },
        },
      },
      {
        sessionId: 's-secret',
        projectionValues: {
          forgeChangeRequests: [{ url: 'https://git/pr/2' }],
        },
      },
    ],
  })

  const pr1 = { url: 'https://git/pr/1', title: 'Public' }
  const pr2 = { url: 'https://git/pr/2', title: 'Secret' }
  const prDismissed = { url: 'https://git/pr/dismissed', title: 'Dismissed' }

  const filteredBase = state.filterUpstreamFrame({ type: 'baseline', states: [pr1, pr2, prDismissed] }, isAccessible)
  assert.deepEqual(filteredBase, { type: 'baseline', states: [pr1] })

  // Later changed frame for s-secret is suppressed from output but cached in knownStates
  const pr2Updated = { url: 'https://git/pr/2', title: 'Secret v2' }
  assert.equal(state.filterUpstreamFrame({ type: 'changed', states: [pr2Updated] }, isAccessible), null)

  // Sharing s-secret unlocks its cached state as changed
  shared.add('s-secret')
  assert.deepEqual(state.onShareChange(isAccessible), [{ type: 'changed', states: [pr2Updated] }])

  // Companion control projection update (both legacy and ≥alpha.3 changes formats) adds pr3 for s-shared
  const pr3 = { url: 'https://git/pr/3', title: 'Alpha3' }
  state.filterUpstreamFrame({ type: 'changed', states: [pr3] }, isAccessible)
  const unlockedByControl = state.applyControlFrame(
    {
      type: 'projection',
      sessionId: 's-shared',
      seq: 2,
      changes: [{ key: 'forgeChangeRequests', val: [{ url: 'https://git/pr/1' }, { url: 'https://git/pr/3' }] }],
    },
    isAccessible,
  )
  assert.deepEqual(unlockedByControl, [{ type: 'changed', states: [pr3] }])

  // Unsharing s-secret triggers a clean baseline without pr2
  shared.delete('s-secret')
  assert.deepEqual(state.onShareChange(isAccessible), [{ type: 'baseline', states: [pr1, pr3] }])

  // Legacy projection format dismissing pr3 also re-baselines cleanly
  assert.deepEqual(
    state.applyControlFrame(
      {
        type: 'projection',
        sessionId: 's-shared',
        key: 'forgeChangeRequests',
        value: [{ url: 'https://git/pr/1' }, { url: 'https://git/pr/3', dismissed: true }],
        seq: 3,
      },
      isAccessible,
    ),
    [{ type: 'baseline', states: [pr1] }],
  )
})

test('API-6 filterWorkspaceValueResult & filterSessionSearchResult: drop unshared session ids cleanly', () => {
  const wsInput = snapshot({
    workspace: { workspaceId: 'w-1', title: 'Repo', sessionIds: ['s-shared', 's-secret'] },
  })
  assert.deepEqual(filterWorkspaceValueResult(wsInput, only(['s-shared'])), {
    workspace: { workspaceId: 'w-1', title: 'Repo', sessionIds: ['s-shared'] },
  })
  assert.equal(filterWorkspaceValueResult('bad', yes), 'bad')

  const searchInput = snapshot({
    items: [
      { sessionId: 's-shared', snippet: 'ok' },
      { sessionId: 's-secret', snippet: 'hidden' },
      'malformed',
    ],
    hasMore: 1,
  })
  assert.deepEqual(filterSessionSearchResult(searchInput, only(['s-shared'])), {
    items: [{ sessionId: 's-shared', snippet: 'ok' }],
    hasMore: true,
  })
})

test('D23-5 filterSessionStatusFrame: filters baseline/changed by accessibility and maintains unfiltered cache', () => {
  const shared = new Set(['s-shared'])
  const isAccessible = (id) => shared.has(id)
  const cache = new Map()

  const r1 = { sessionId: 's-shared', completedTurn: 2, failed: false, readTurn: 1, manualUnread: false }
  const r2 = { sessionId: 's-secret', completedTurn: 3, failed: true, readTurn: 0, manualUnread: true }
  const r3 = { sessionId: 's-other', completedTurn: 1, failed: false, readTurn: 1, manualUnread: false }

  const baseOut = filterSessionStatusFrame(snapshot({ type: 'baseline', items: [r1, r2, 'bad-row'] }), isAccessible, cache)
  assert.deepEqual(baseOut, { type: 'baseline', items: [r1] })
  assert.deepEqual([...cache.keys()], ['s-shared', 's-secret'])
  assert.deepEqual(cache.get('s-secret'), r2)

  // Unshared changed is suppressed from wire output, yet updates cache
  const r2v2 = { ...r2, completedTurn: 4, failed: false }
  assert.equal(filterSessionStatusFrame(snapshot({ type: 'changed', state: r2v2 }), isAccessible, cache), undefined)
  assert.deepEqual(cache.get('s-secret'), r2v2)

  // Shared changed passes through and updates cache
  const r1v2 = { ...r1, readTurn: 2 }
  assert.deepEqual(
    filterSessionStatusFrame(snapshot({ type: 'changed', state: r1v2 }), isAccessible, cache),
    { type: 'changed', state: r1v2 },
  )
  assert.deepEqual(cache.get('s-shared'), r1v2)

  // New baseline replaces cache
  const r3v1 = { ...r3 }
  assert.deepEqual(
    filterSessionStatusFrame(snapshot({ type: 'baseline', items: [r3v1] }), only(['s-other']), cache),
    { type: 'baseline', items: [r3v1] },
  )
  assert.deepEqual([...cache.keys()], ['s-other'])

  // Malformed frames return undefined without touching cache
  assert.equal(filterSessionStatusFrame(null, yes, cache), undefined)
  assert.equal(filterSessionStatusFrame({ type: 'unknown' }, yes, cache), undefined)
  assert.equal(filterSessionStatusFrame({ type: 'baseline', items: 'bad' }, yes, cache), undefined)
  assert.equal(filterSessionStatusFrame({ type: 'changed', state: { sessionId: '' } }, yes, cache), undefined)
  assert.deepEqual([...cache.keys()], ['s-other'])
})

test('0.4.0-alpha.1 filterWorkspaceFrame: preserves baseline/replace environments, passes environment/environmentRemoved, omits environments on 0.3.x, drops unknown types', () => {
  const env1 = {
    environmentId: 'env-1',
    resources: [{ kind: 'dir', path: '/srv/w1' }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  }
  const baseline = {
    type: 'baseline',
    value: {
      items: [{ ...WORKSPACE('w1', ['S-shared', 'S-secret']), defaultEnvironmentId: 'env-1' }],
      environments: [env1],
      archivedSessionIds: ['S-secret'],
      pinnedSessionIds: ['S-shared'],
    },
  }
  const input = snapshot(baseline)
  const out = filterWorkspaceFrame(baseline, only(['S-shared']))
  assert.deepEqual(out, {
    type: 'baseline',
    value: {
      items: [{ ...WORKSPACE('w1', ['S-shared']), defaultEnvironmentId: 'env-1' }],
      environments: [env1],
      archivedSessionIds: [],
      pinnedSessionIds: ['S-shared'],
    },
  })
  assert.deepEqual(baseline, input, 'input baseline untouched')
  assert.notEqual(out.value.environments, baseline.value.environments, 'environments array is copied')
  assert.notEqual(out.value.environments[0], baseline.value.environments[0], 'environment objects are copied')

  const replace = { ...baseline, type: 'replace' }
  const replaceOut = filterWorkspaceFrame(replace, only(['S-shared']))
  assert.deepEqual(replaceOut.value.environments, [env1])

  // 0.3.x baseline without environments must not inject an environments property
  const legacyBaseline = {
    type: 'baseline',
    value: {
      items: [WORKSPACE('w1', ['S-shared'])],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }
  const legacyOut = filterWorkspaceFrame(legacyBaseline, only(['S-shared']))
  assert.equal('environments' in legacyOut.value, false)

  const envFrame = { type: 'environment', environment: env1 }
  assert.deepEqual(filterWorkspaceFrame(envFrame, no), envFrame)

  const envRemovedId = { type: 'environmentRemoved', environmentId: 'env-1' }
  assert.deepEqual(filterWorkspaceFrame(envRemovedId, no), envRemovedId)

  // Unknown frame types remain fail-closed
  assert.equal(filterWorkspaceFrame({ type: 'environmentUnknown', environmentId: 'env-1' }, yes), null)
  assert.equal(filterWorkspaceFrame({ type: 'futureFrame' }, yes), null)
})

test('0.4.0-alpha.2 filterSessionSearchStreamFrame: narrows matches, drops empty matches, passes done with progress, drops unknown', () => {
  const matchesFrame = {
    type: 'matches',
    items: [
      { sessionId: 'S-shared', title: 'Hit', field: 'response', snippet: 'ok', highlights: [{ start: 0, end: 2 }] },
      { sessionId: 'S-secret', title: 'Hidden', field: 'title', snippet: 'nope', highlights: [] },
      { bad: true },
      { sessionId: '', field: 'prompt', snippet: '', highlights: [] },
    ],
  }
  const input = snapshot(matchesFrame)
  assert.deepEqual(filterSessionSearchStreamFrame(matchesFrame, only(['S-shared'])), {
    type: 'matches',
    items: [
      { sessionId: 'S-shared', title: 'Hit', field: 'response', snippet: 'ok', highlights: [{ start: 0, end: 2 }] },
    ],
  })
  assert.deepEqual(matchesFrame, input, 'input matches frame untouched')

  assert.equal(
    filterSessionSearchStreamFrame(
      { type: 'matches', items: [{ sessionId: 'S-secret', field: 'response', snippet: 'x', highlights: [] }] },
      only(['S-shared']),
    ),
    null,
    'matches frame filtered down to zero items is dropped',
  )
  assert.equal(filterSessionSearchStreamFrame({ type: 'matches', items: [] }, yes), null)
  assert.equal(filterSessionSearchStreamFrame({ type: 'matches', items: 'bad' }, yes), null)

  const doneWithProgress = {
    type: 'done',
    hasMore: 1,
    available: 1,
    complete: 0,
    progress: { state: 'indexing', indexed: 3, total: 10 },
  }
  assert.deepEqual(filterSessionSearchStreamFrame(doneWithProgress, no), {
    type: 'done',
    hasMore: true,
    available: true,
    complete: false,
    progress: { state: 'indexing', indexed: 3, total: 10 },
  })
  assert.deepEqual(filterSessionSearchStreamFrame({ type: 'done', hasMore: false, available: true, complete: true }, no), {
    type: 'done',
    hasMore: false,
    available: true,
    complete: true,
  })

  for (const unknown of [null, undefined, 'x', {}, { type: 'unknown' }]) {
    assert.equal(filterSessionSearchStreamFrame(unknown, yes), null)
  }
})
