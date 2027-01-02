/* dsh-zen-remote · global-stream mergers (src/merge-streams.ts, T23b-2 + T23b2-fix)
 *
 * Pure state machines: no gateway, no relay, no network — frames in, frames
 * out. Frame shapes follow the verified 0.2.0 generated codecs (the same
 * ones relay-filter.ts filters by on the server). The disconnect semantics
 * follow the corrected spec: a mere remote death NEVER removes — the UI's
 * ClientWorkspaceModel.remove() blacklists ids forever (verified against the
 * real RT model below) — only a serverId change or unpair/revocation does.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')

const { createWorkspaceMerger, createControlMerger, createForgeStatesMerger, createSessionStatusMerger, mergeSessionList, mergeModelCatalogs, mergeSessionSearch, mergeSearchStreamDone, mergeAgentPresetRosters, resolveRemotePresetName, splitSearchStreamRequest, virtualizeProjectionValue, virtualizeProjectionValues, virtualizeSearchStreamFrame, sessionSummaryAddedFrames, virtualSessionIdsInWorkspaceFrames, virtualizeModelSelectionValue, localWorkspaceLists, composeMergedWorkspaceFrames } = require('../lib/merge-streams.js')
const { toVirtual, VIRTUAL_GROUP_NAME_MARK, encodeServerIdZeroWidth, decodeServerIdZeroWidth } = require('../lib/virtual-id.js')

const SID = 'a1b2c3d4'
const NAME = '主服务器'
const V = (id) => toVirtual(SID, id)

// DSH ≤0.2.2-alpha.2 per-key fields + the ≥alpha.3 one-entry `changes` list (dual shape).
const P = (frame) => ({ ...frame, changes: [{ key: frame.key, val: frame.value }] })
const MARK = VIRTUAL_GROUP_NAME_MARK

const LOCAL_WS = {
  workspaceId: 'ws-local',
  path: '/home/me/local',
  title: '本地',
  sessionIds: ['session-l1'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}
function remoteWorkspace(id, title, sessionIds) {
  return {
    workspaceId: id,
    path: `/srv/${id}`,
    title,
    sessionIds,
    createdAt: '2026-02-02T00:00:00.000Z',
    updatedAt: '2026-02-02T00:00:00.000Z',
  }
}
const W1 = remoteWorkspace('w-1', '远端一', ['s1', 's2'])
const W2 = remoteWorkspace('w-2', '远端二', ['s3'])
const REMOTE_BASELINE = { type: 'baseline', value: { items: [W1, W2], archivedSessionIds: ['s2'], pinnedSessionIds: ['s3'] } }
const LOCAL_BASELINE = { type: 'baseline', value: { items: [LOCAL_WS], archivedSessionIds: [], pinnedSessionIds: [] } }

function merger() {
  return createWorkspaceMerger({ serverId: SID, serverName: NAME })
}

test('local baseline passes clean; a later remote baseline becomes upserts + merged order/archived/pinned, never a second baseline', () => {
  const m = merger()
  const localOut = m.onLocal(LOCAL_BASELINE)
  assert.equal(localOut.length, 1)
  assert.equal(localOut[0], LOCAL_BASELINE, 'nothing remote known yet — the baseline passes verbatim, same object')

  const remoteOut = m.onRemote(REMOTE_BASELINE)
  assert.equal(remoteOut.length, 5)
  assert.deepEqual(remoteOut[0], {
    type: 'upsert',
    workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] },
  })
  assert.deepEqual(remoteOut[1], {
    type: 'upsert',
    workspace: { ...W2, workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s3')] },
  })
  assert.deepEqual(remoteOut[2], { type: 'order', workspaceIds: [V('w-1'), V('w-2'), 'ws-local'] })
  assert.deepEqual(remoteOut[3], { type: 'archived', archivedSessionIds: [V('s2')] })
  assert.deepEqual(remoteOut[4], { type: 'pinned', pinnedSessionIds: [V('s3')] })
  assert.ok(remoteOut.every((frame) => frame.type !== 'baseline'))
  // the input is never mutated
  assert.deepEqual(REMOTE_BASELINE.value.items[0].sessionIds, ['s1', 's2'])
})

test('a remote baseline that arrives first is cached; the local baseline carries the merged order and the upserts follow', () => {
  const m = merger()
  assert.deepEqual(m.onRemote(REMOTE_BASELINE), [], 'the UI has seen nothing — cache only')

  const out = m.onLocal(LOCAL_BASELINE)
  assert.equal(out.length, 3)
  const [baseline, upsert1, upsert2] = out
  assert.equal(baseline.type, 'baseline')
  assert.deepEqual(baseline.value.items.map((w) => w.workspaceId), [V('w-1'), V('w-2'), 'ws-local'])
  assert.deepEqual(baseline.value.items[0], { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] })
  assert.deepEqual(baseline.value.archivedSessionIds, [V('s2')])
  assert.deepEqual(baseline.value.pinnedSessionIds, [V('s3')])
  assert.deepEqual(upsert1, { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] } })
  assert.deepEqual(upsert2, { type: 'upsert', workspace: { ...W2, workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s3')] } })
  assert.ok(out.every((frame) => frame.type !== 'baseline' || frame === baseline))
})

test('a local order increment keeps remote ids ahead of local ids; cached increments merge once the baseline lands', () => {
  const m = merger()
  m.onRemote(REMOTE_BASELINE) // cached
  m.onLocal(LOCAL_BASELINE)

  const out = m.onLocal({ type: 'order', workspaceIds: ['ws-other', 'ws-local'] })
  assert.deepEqual(out, [{ type: 'order', workspaceIds: [V('w-1'), V('w-2'), 'ws-other', 'ws-local'] }])
  const again = m.onRemote({ type: 'order', workspaceIds: ['w-2', 'w-1'] })
  assert.deepEqual(again, [{ type: 'order', workspaceIds: [V('w-2'), V('w-1'), 'ws-other', 'ws-local'] }])

  const empty = merger()
  assert.deepEqual(empty.onLocal({ type: 'order', workspaceIds: ['a'] }), [{ type: 'order', workspaceIds: ['a'] }])
})

test('remote upsert of a KNOWN workspace: one upsert, no order frame', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  const renamed = remoteWorkspace('w-1', '改名', ['s1', 's2', 's9'])
  const out = m.onRemote({ type: 'upsert', workspace: renamed })
  assert.deepEqual(out, [{ type: 'upsert', workspace: { ...renamed, workspaceId: V('w-1'), title: `${NAME} · 改名`, sessionIds: [V('s1'), V('s2'), V('s9')] } }])
})

test('remote upsert of a NEW workspace: upsert + merged order', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  const w3 = remoteWorkspace('w-3', '新组', ['s4'])
  const out = m.onRemote({ type: 'upsert', workspace: w3 })
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], { type: 'upsert', workspace: { ...w3, workspaceId: V('w-3'), title: `${NAME} · 新组`, sessionIds: [V('s4')] } })
  assert.deepEqual(out[1], { type: 'order', workspaceIds: [V('w-1'), V('w-2'), V('w-3'), 'ws-local'] })
})

test('CP4-client-fix2: a session the server stopped serving keeps a TOMBSTONE in its last group — no archived frame', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  // The server closed s1's remote: the filtered upsert carries only s2, and
  // the forwarded record still lists s1 — appended at the end. No archived
  // frame: the RT navigation guard (clearArchivedCurrent) keys on that list,
  // and an archived CURRENT session would be kicked off its page.
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '远端一', ['s2']), workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s2'), V('s1')] } },
  ])
  const again = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '改名', ['s2']) })
  assert.deepEqual(again, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '改名', ['s2']), workspaceId: V('w-1'), title: `${NAME} · 改名`, sessionIds: [V('s2'), V('s1')] } },
  ])
})

test('CP4-client-fix2: a re-shared session returns to its live position — once, tombstone cleared', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 tombstoned
  // Back in the SAME group: the live list rules, no tombstone duplicate.
  const back = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2', 's1']) })
  assert.deepEqual(back, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '远端一', ['s2', 's1']), workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s2'), V('s1')] } },
  ])
  // Shared into a DIFFERENT group instead: the home moves, the old group
  // drops the tombstone.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 tombstoned again
  const moved = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-2', '远端二', ['s3', 's1']) })
  assert.deepEqual(moved, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-2', '远端二', ['s3', 's1']), workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s3'), V('s1')] } },
  ])
  const refresh = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '改名', ['s2']) })
  assert.deepEqual(refresh, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '改名', ['s2']), workspaceId: V('w-1'), title: `${NAME} · 改名`, sessionIds: [V('s2')] } },
  ])
})

test('remote remove: virtual remove + merged order; the group\'s tombstones die with it; an unknown remove is a silent no-op', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  const out = m.onRemote({ type: 'remove', workspaceId: 'w-1' })
  // Deleting w-1 purges its archived session s2 from remoteArchived (I-DEL-3).
  assert.deepEqual(out, [
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'order', workspaceIds: [V('w-2'), 'ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
  ])
  const recreated = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '新组', ['s9']) })
  assert.deepEqual(recreated[0].workspace.sessionIds, [V('s9')])
  assert.deepEqual(m.onRemote({ type: 'remove', workspaceId: 'w-ghost' }), [])
})

test('remote order / archived / pinned each emit the merged frame', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(m.onRemote({ type: 'order', workspaceIds: ['w-2', 'w-1'] }), [
    { type: 'order', workspaceIds: [V('w-2'), V('w-1'), 'ws-local'] },
  ])
  assert.deepEqual(m.onRemote({ type: 'archived', archivedSessionIds: ['s1', 's3'] }), [
    { type: 'archived', archivedSessionIds: [V('s1'), V('s3')] },
  ])
  assert.deepEqual(m.onRemote({ type: 'pinned', pinnedSessionIds: [] }), [
    { type: 'pinned', pinnedSessionIds: [] },
  ])
  // a partial remote order keeps unmentioned workspaces at the tail
  assert.deepEqual(m.onRemote({ type: 'order', workspaceIds: ['w-2'] }), [
    { type: 'order', workspaceIds: [V('w-2'), V('w-1'), 'ws-local'] },
  ])
})

test('remote increments before the local baseline stay cached and unknown types are dropped with a diagnostic', () => {
  const dropped = []
  const m = createWorkspaceMerger({ serverId: SID, serverName: NAME, onDiagnostic: (message) => dropped.push(message) })
  assert.deepEqual(m.onRemote({ type: 'upsert', workspace: W1 }), [])
  assert.deepEqual(m.onRemote({ type: 'order', workspaceIds: ['w-1'] }), [])
  assert.deepEqual(m.onRemote({ type: 'archived', archivedSessionIds: ['s1'] }), [])
  assert.deepEqual(m.onRemote({ type: 'pinned', pinnedSessionIds: ['s1'] }), [])
  assert.deepEqual(m.onRemote({ type: 'time-travel' }), [])
  assert.equal(dropped.length, 1)
  assert.match(dropped[0], /time-travel/)
  // The cached state was never OUTPUT, but it is state: the local baseline
  // merges it in exactly like test 2 (order appended, lists merged, upsert
  // restated) instead of starting from a clean sheet.
  const local = m.onLocal(LOCAL_BASELINE)
  assert.equal(local.length, 2)
  assert.deepEqual(local[0].value.items.map((w) => w.workspaceId), [V('w-1'), 'ws-local'])
  assert.deepEqual(local[0].value.archivedSessionIds, [V('s1')])
  assert.deepEqual(local[0].value.pinnedSessionIds, [V('s1')])
  assert.deepEqual(local[1], { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] } })
  const out = m.onLocal({ type: 'order', workspaceIds: ['ws-local'] })
  assert.deepEqual(out, [{ type: 'order', workspaceIds: [V('w-1'), 'ws-local'] }])
})

test('onRemoteDown emits nothing and KEEPS the shown state: a reconnecting baseline diffs against it', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)

  // The carrier dies: no remove may reach the UI — ClientWorkspaceModel
  // would blacklist the virtual ids forever.
  assert.deepEqual(m.onRemoteDown(), [])
  assert.deepEqual(m.onLocal({ type: 'order', workspaceIds: ['ws-local'] }), [
    { type: 'order', workspaceIds: [V('w-1'), V('w-2'), 'ws-local'] },
  ])

  // Reconnect: the new baseline diffs against the shown set — same content,
  // so upserts only (content refresh), NO removes.
  const again = m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(again.map((frame) => frame.type), ['upsert', 'upsert', 'order', 'archived', 'pinned'])
})

test('a reconnecting baseline removes only workspaces the server dropped', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(m.onRemoteDown(), [])

  // The server deleted w-1 (and w-2 got a new title): the diff shows it, and
  // w-1's sessions leave WITH the group — their tombstones die with it, the
  // archived set holds only the server's own archived sessions.
  const out = m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-2', '改名了', ['s3'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-2', '改名了', ['s3']), workspaceId: V('w-2'), title: `${NAME} · 改名了`, sessionIds: [V('s3')] } },
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'order', workspaceIds: [V('w-2'), 'ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
  const again = m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-2', '改名了', ['s3'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(again.map((frame) => frame.type), ['upsert', 'order', 'archived', 'pinned'])
})

test('onRemoteDown before the local baseline discards nothing and the cached state still flushes with the baseline', () => {
  const m = merger()
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(m.onRemoteDown(), [])
  const out = m.onLocal(LOCAL_BASELINE)
  assert.equal(out.length, 3, 'the cached remote state still lands with the baseline')
  assert.deepEqual(out[0].value.items.map((w) => w.workspaceId), [V('w-1'), V('w-2'), 'ws-local'])
})

test('onServerRenamed re-upserts the shown groups under the new title — no removes, no order churn', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.retarget({ serverId: SID, serverName: '改名的服务器' })
  const out = m.onServerRenamed()
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: '改名的服务器 · 远端一', sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...W2, workspaceId: V('w-2'), title: '改名的服务器 · 远端二', sessionIds: [V('s3')] } },
  ])
  const fresh = merger()
  fresh.onRemote(REMOTE_BASELINE)
  fresh.retarget({ serverId: SID, serverName: 'x' })
  assert.deepEqual(fresh.onServerRenamed(), [])
})

test('onRemoteGone (serverId change / unpair / revoke) removes the whole group and resets; idempotent after that', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  const out = m.onRemoteGone()
  assert.deepEqual(out, [
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'remove', workspaceId: V('w-2') },
    { type: 'order', workspaceIds: ['ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
  assert.deepEqual(m.onRemoteGone(), [], 'a second gone has nothing left to remove')
  assert.deepEqual(m.onLocal({ type: 'order', workspaceIds: ['ws-local'] }), [{ type: 'order', workspaceIds: ['ws-local'] }])
})

test('onRemoteGone before the local baseline discards the cached state silently', () => {
  const m = merger()
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(m.onRemoteGone(), [])
  m.onLocal(LOCAL_BASELINE)
  assert.equal(m.onRemote(REMOTE_BASELINE).length, 5)
})

test('workspace merger retarget keeps the observed local state and switches the virtual prefix', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemoteGone()
  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  const out = m.onRemote({ type: 'baseline', value: { items: [W1], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(out[0].workspace.workspaceId, toVirtual('ffffffff', 'w-1'))
  assert.equal(out[0].workspace.title, '新服务器 · 远端一')
  assert.deepEqual(out[1], { type: 'order', workspaceIds: [toVirtual('ffffffff', 'w-1'), 'ws-local'] })
})

test('CP4-client-fix2: onRemoteGone clears the tombstones with the identity — the new server never sees them', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 tombstoned
  m.onRemoteGone()
  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  const out = m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', ['s2'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(out[0].workspace.sessionIds, [toVirtual('ffffffff', 's2')])
})

// The report is the merge-streams half of the plugin-route rewrite's
// knownRealIds source: every registry change hands the consumer the FULL
// current set of real ids (replace-style — never a delta), so a session that
// left the sub-client's view stops being rewritten with the same refresh
// that removed it. Every test above runs WITHOUT the callback — the
// option-absent zero-change half is pinned by the suite as a whole.

function recordingMerger() {
  const reports = []
  const m = createWorkspaceMerger({ serverId: SID, serverName: NAME, onKnownSessions: (ids) => reports.push([...ids].sort()) })
  return { m, reports }
}

test('PB-25b: the inventory report carries the full sessionHome set per change — tombstones included', () => {
  const { m, reports } = recordingMerger()
  m.onLocal(LOCAL_BASELINE)
  // A baseline batches all learned workspaces into a single full-set report.
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(reports, [['s1', 's2', 's3']])
  // An upsert dropping s2 from w-1 tombstones it — the UI keeps the id (its
  // group still lists it as a zr~ row), so the inventory keeps it too.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1']) })
  assert.deepEqual(reports[1], ['s1', 's2', 's3'])
  // A frame that touches no session registry reports nothing.
  m.onRemote({ type: 'order', workspaceIds: ['w-2', 'w-1'] })
  assert.equal(reports.length, 2, 'an order frame reports nothing')
  // An upsert adding a session reports exactly the full new set.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-2', '远端二', ['s3', 's4']) })
  assert.deepEqual(reports[2], ['s1', 's2', 's3', 's4'])
})

test('PB-25b: a session that leaves the inventory (its workspace diffed away) drops out of the report — the replace seam', () => {
  const { m, reports } = recordingMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  // The reconnecting baseline diffs w-2 away: forgetting it takes s3 out
  // and the SAME refresh reports the set without it — the consumer never
  // holds a gone id (the wiring's scan stops rewriting it immediately).
  m.onRemote({ type: 'baseline', value: { items: [W1], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(reports[reports.length - 1], ['s1', 's2'])
})

test('PB-25b: onRemoteGone reports the empty set; the next identity reports fresh', () => {
  const { m, reports } = recordingMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemoteGone()
  assert.deepEqual(reports[reports.length - 1], [], 'the identity end empties the share')
  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-9', '新一', ['s9'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(reports[reports.length - 1], ['s9'], 'the new identity reports its own ids only')
})

test('PB-25b: a workspace remove takes its tombstones out of the inventory', () => {
  const { m, reports } = recordingMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 tombstoned under w-1
  m.onRemote({ type: 'remove', workspaceId: 'w-1' })
  assert.deepEqual(reports[reports.length - 1], ['s3'], 'w-1 died with s1 and s2; only w-2\'s s3 remains')
})

test('control: a remote baseline is exploded into per-key projections with virtual ids; local frames pass through', () => {
  const m = createControlMerger({ serverId: SID })
  const localFrame = { type: 'baseline', value: { projections: { 'session-local': { asOfSeq: 3, values: { title: 'L' } } } } }
  assert.deepEqual(m.onLocal(localFrame), [localFrame], 'local control frames are verbatim')

  const out = m.onRemote({
    type: 'baseline',
    value: { projections: { s1: { asOfSeq: 7, values: { title: '远端标题', sessionListMetadata: { blank: false, lastPromptAt: 5 } } } } },
  })
  assert.equal(out.length, 2)
  assert.deepEqual(out[0], P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '远端标题', seq: 7 }))
  assert.deepEqual(out[1], P({
    type: 'projection',
    sessionId: V('s1'),
    key: 'sessionListMetadata',
    value: { blank: false, lastPromptAt: 5 },
    seq: 7,
  }))
  assert.ok(out.every((frame) => frame.type !== 'baseline'))

  // live single-key updates virtualize the session id, everything else verbatim
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: '新', seq: 8 }), [
    P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '新', seq: 8 }),
  ])
  // unknown types dropped; onRemoteGone is silent by design
  const dropped = []
  const diag = createControlMerger({ serverId: SID, onDiagnostic: (message) => dropped.push(message) })
  diag.onLocal({ type: 'baseline', value: { projections: {} } })
  assert.deepEqual(diag.onRemote({ type: 'mystery' }), [])
  assert.deepEqual(diag.onRemote({ type: 'projection', key: 'title', value: null, seq: 1 }), [])
  assert.equal(dropped.length, 2)
  assert.deepEqual(m.onRemoteGone(), [])
})

test('control: remote frames before the local baseline are buffered, then flushed after it (update-before-snapshot is a UI protocol violation)', () => {
  const m = createControlMerger({ serverId: SID })
  assert.deepEqual(m.onRemote({
    type: 'baseline',
    value: { projections: { s1: { asOfSeq: 7, values: { title: '远端' } } } },
  }), [])
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: '改', seq: 8 }), [])

  // The local baseline opens the stream; the buffered output follows it.
  const localBaseline = { type: 'baseline', value: { projections: {} } }
  const out = m.onLocal(localBaseline)
  assert.equal(out.length, 3)
  assert.equal(out[0], localBaseline)
  assert.deepEqual(out[1], P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '远端', seq: 7 }))
  assert.deepEqual(out[2], P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '改', seq: 8 }))

  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: '再改', seq: 9 }), [
    P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '再改', seq: 9 }),
  ])
  assert.deepEqual(m.onLocal({ type: 'baseline', value: { projections: {} } }).length, 1)
})

test('control: a zero-event session (asOfSeq -1) is skipped with a diagnostic, never clamped to 0', () => {
  const dropped = []
  const m = createControlMerger({ serverId: SID, onDiagnostic: (message) => dropped.push(message) })
  m.onLocal({ type: 'baseline', value: { projections: {} } })
  // A zero-event session has asOfSeq -1; the UI's SessionSeq throws on
  // negative seqs, so the record must be skipped — and NOT rewritten to 0:
  // the UI compares `seq <= held → drop`, so a clamped 0 would swallow the
  // real seq-0 entry.
  const out = m.onRemote({
    type: 'baseline',
    value: { projections: { 's-empty': { asOfSeq: -1, values: { title: '空会话' } }, 's-live': { asOfSeq: 4, values: { title: '活着' } } } },
  })
  assert.deepEqual(out, [P({ type: 'projection', sessionId: V('s-live'), key: 'title', value: '活着', seq: 4 })])
  assert.equal(dropped.length, 1)
  assert.match(dropped[0], /s-empty/)
  assert.match(dropped[0], /-1/)

  // the same hazard on live updates (a synthesized projection of a
  // newly-shared zero-event session carries the same -1)
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's-empty', key: 'title', value: 'x', seq: -1 }), [])
  assert.deepEqual(dropped.length, 2)
  // seq 0 is a legitimate value and passes
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's', key: 'title', value: 'x', seq: 0 }), [
    P({ type: 'projection', sessionId: V('s'), key: 'title', value: 'x', seq: 0 }),
  ])
})

test('control: DSH 0.2.2-alpha.3 batched projection frames split into one dual-shape frame per key', () => {
  const dropped = []
  const m = createControlMerger({ serverId: SID, onDiagnostic: (message) => dropped.push(message) })
  m.onLocal({ type: 'baseline', value: { projections: {} } })
  // alpha.3: one frame per committed event, `changes[]` with `val`.
  assert.deepEqual(
    m.onRemote({
      type: 'projection',
      sessionId: 's1',
      seq: 12,
      changes: [
        { key: 'title', val: '批量' },
        { key: 'modelSelection', val: { next: { provider: 'codex', model: 'sol' } } },
      ],
    }),
    [
      P({ type: 'projection', sessionId: V('s1'), key: 'title', value: '批量', seq: 12 }),
      P({ type: 'projection', sessionId: V('s1'), key: 'modelSelection', value: { next: { provider: V('codex'), model: 'sol' } }, seq: 12 }),
    ],
    'each key keeps the event seq; modelSelection providers still go virtual',
  )
  // every emitted frame satisfies BOTH client faces: ≤alpha.2 reads key/value, ≥alpha.3 iterates changes
  const [frame] = m.onRemote({ type: 'projection', sessionId: 's1', seq: 13, changes: [{ key: 'todos', val: [] }] })
  assert.equal(frame.key, 'todos')
  assert.deepEqual(frame.value, [])
  assert.deepEqual(frame.changes, [{ key: 'todos', val: [] }])
  // an already dual-shape frame (a newer relay server's synthesized one) reads through `changes`
  assert.deepEqual(m.onRemote(P({ type: 'projection', sessionId: 's1', key: 'title', value: 'd', seq: 14 })), [
    P({ type: 'projection', sessionId: V('s1'), key: 'title', value: 'd', seq: 14 }),
  ])
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', seq: 15, changes: [] }), [])
  assert.equal(dropped.length, 0)
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', seq: 16, changes: [{ key: 'title' }] }), [])
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', seq: 17, changes: [null] }), [])
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', seq: 18 }), [])
  assert.equal(dropped.length, 3)
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', seq: -1, changes: [{ key: 'title', val: 'x' }] }), [])
  assert.equal(dropped.length, 4)
})

test('control: retarget moves the virtualization to the new server id', () => {
  const m = createControlMerger({ serverId: SID })
  m.onLocal({ type: 'baseline', value: { projections: {} } })
  m.retarget({ serverId: 'ffffffff', serverName: '新' })
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: 'x', seq: 1 }), [
    P({ type: 'projection', sessionId: toVirtual('ffffffff', 's1'), key: 'title', value: 'x', seq: 1 }),
  ])
})

test('mergeSessionList: first page appends the virtualized remote items after the local ones, local fields rule', () => {
  const local = { items: [{ sessionId: 'session-local', updatedAt: 9 }], nextPageToken: 'tok-9' }
  const remote = { items: [{ sessionId: 's1', updatedAt: 2 }, { junk: true }] }
  const merged = mergeSessionList(local, remote, SID)
  assert.deepEqual(merged, {
    items: [{ sessionId: 'session-local', updatedAt: 9 }, { sessionId: V('s1'), updatedAt: 2 }, { junk: true }],
    nextPageToken: 'tok-9',
  })
  assert.deepEqual(merged.nextPageToken, 'tok-9')
  // inputs untouched
  assert.equal(remote.items[0].sessionId, 's1')
})

test('mergeSessionList: a missing or malformed remote result returns the local result as-is', () => {
  const local = { items: [{ sessionId: 'session-local', updatedAt: 9 }] }
  assert.equal(mergeSessionList(local, undefined, SID), local)
  assert.equal(mergeSessionList(local, null, SID), local)
  assert.equal(mergeSessionList(local, { noItems: true }, SID), local)
  assert.equal(mergeSessionList(local, { items: 'junk' }, SID), local)
  assert.deepEqual(mergeSessionList({ ok: 1 }, { items: [] }, SID), { ok: 1, items: [] })
})

test('T52-fix3 mergeSessionList: a row\'s projections.modelSelection is virtualized unconditionally — a sequenced block must not poison the projection store', () => {
  // RT dsh-api-session-controller lib/typert.remote-client.js:381-428: a
  // list row carries {kind:'cached'|'sequenced', asOfSeq, values}; the client
  // face applies it per session (lib/client.js:2633 → applyListBlock
  // :2842-2855) and a sequenced modelSelection lands under higher-seq-wins
  // (lib/client.js:986-995) — the control stream's rewritten frame rides the
  // SAME seq, so an original-provider value here would permanently win.
  const selection = { lastUsed: { provider: 'codex', model: 'sol' }, next: { provider: 'codex', model: 'sol' } }
  const local = { items: [{ sessionId: 'session-local', updatedAt: 9 }] }
  const remote = {
    items: [
      {
        sessionId: 's1',
        updatedAt: 2,
        projections: { kind: 'sequenced', asOfSeq: 7, values: { modelSelection: selection, title: '远端' } },
      },
      // cached kind gets the same rewrite — the store applies it wherever no
      // sequenced row holds (lib/client.js:1004-1013).
      { sessionId: 's2', updatedAt: 3, projections: { kind: 'cached', asOfSeq: 1, values: { modelSelection: selection } } },
      // a row without a projections block (or without a modelSelection key)
      // passes untouched.
      { sessionId: 's3', updatedAt: 4 },
      { sessionId: 's4', updatedAt: 5, projections: { kind: 'sequenced', asOfSeq: 2, values: { title: '无模型' } } },
    ],
  }
  const merged = mergeSessionList(local, remote, SID)
  const [r1, r2, r3, r4] = merged.items.slice(1)
  assert.deepEqual(r1.projections.values.modelSelection, {
    lastUsed: { provider: V('codex'), model: 'sol' },
    next: { provider: V('codex'), model: 'sol' },
  })
  assert.equal(r1.projections.kind, 'sequenced', 'kind and seq ride unchanged')
  assert.equal(r1.projections.asOfSeq, 7)
  assert.equal(r1.projections.values.title, '远端', 'the other projection values stay verbatim')
  assert.equal(r2.projections.values.modelSelection.next.provider, V('codex'))
  assert.equal(r3.projections, undefined)
  assert.deepEqual(r4.projections.values, { title: '无模型' })
  // the LOCAL rows never enter the rewrite (their ids and blocks are local)
  assert.deepEqual(merged.items[0], { sessionId: 'session-local', updatedAt: 9 })
  // inputs untouched
  assert.equal(remote.items[0].projections.values.modelSelection.lastUsed.provider, 'codex')

  const again = mergeSessionList(local, remote, SID)
  assert.deepEqual(again.items[1].projections.values.modelSelection, {
    lastUsed: { provider: V('codex'), model: 'sol' },
    next: { provider: V('codex'), model: 'sol' },
  }, 'the rewrite is the same with or without a fetched catalog')
})

test('T52-fix3 mergeSessionList: first-write-wins store — control baseline before the catalog, list row after, the store still ends virtual', () => {
  // The poison-ref repro (scratchpad/poison-ref.mjs), as a regression pin:
  // the host's projection store applies first-write-wins per seq
  // (dsh-api-session-controller lib/client.js:986-994 —
  // `if (row?.kind === 'sequenced' && seq <= row.seq) return`, the seed /
  // list blocks take the same road). T52-fix2's catalog gate projected an
  // ORIGINAL provider from the control baseline while the catalog had not
  // landed; the same seq's VIRTUAL list row was then dropped as stale and
  // the store kept the original forever. The rewrite must therefore be
  // identical whenever it runs.
  const store = new Map()
  const apply = (key, value, seq) => {
    const row = store.get(key)
    if (row !== undefined && seq <= row.seq) return 'ignored'
    store.set(key, { value, seq })
    return 'applied'
  }
  const selection = { lastUsed: null, next: { provider: 'codex', model: 'sol' } }
  // The control baseline arrives FIRST — no catalog anywhere in sight.
  const m = createControlMerger({ serverId: SID })
  m.onLocal({ type: 'baseline', value: { projections: {} } })
  const [frame] = m.onRemote({ type: 'baseline', value: { projections: { s1: { asOfSeq: 7, values: { modelSelection: selection } } } } })
  assert.equal(apply('s1/modelSelection', frame.value, frame.seq), 'applied')
  assert.equal(store.get('s1/modelSelection').value.next.provider, V('codex'), 'the pre-catalog baseline already lands virtual')

  // The catalog lands later and the list row re-states the SAME seq — the
  // store rejects it as stale, which is harmless ONLY because the rewrite
  // was identical.
  const list = mergeSessionList(
    { items: [] },
    { items: [{ sessionId: 's1', projections: { kind: 'sequenced', asOfSeq: 7, values: { modelSelection: selection } } }] },
    SID,
  )
  const block = list.items[0].projections
  assert.equal(block.values.modelSelection.next.provider, V('codex'), 'the list row rewrites to the very same virtual value')
  assert.equal(apply('s1/modelSelection', block.values.modelSelection, block.asOfSeq), 'ignored', 'same seq is first-write-wins')
  assert.equal(store.get('s1/modelSelection').value.next.provider, V('codex'), 'the store ends with the virtual provider — no poison')
})

test('mergeSessionList: parentSessionId is virtualized with the row (CP4) — the fork link must point at the id the UI knows', () => {
  const local = { items: [] }
  const remote = {
    items: [
      { sessionId: 's1', parentSessionId: 's0', updatedAt: 2 },
      { sessionId: 's2', updatedAt: 3 },
      { junk: true },
    ],
  }
  const merged = mergeSessionList(local, remote, SID)
  assert.deepEqual(merged.items, [
    { sessionId: V('s1'), parentSessionId: V('s0'), updatedAt: 2 },
    { sessionId: V('s2'), updatedAt: 3 },
    { junk: true },
  ])
})

/**
 * The real `ClientWorkspaceModel`, loaded from this repo's OWN devDependency
 * (`@deepseek-ai/dsh-api-workspace-controller` 0.1.7-rc.2 — its
 * `ClientWorkspaceModel.remove()` records ids in the never-cleared
 * `removedIds` set exactly like the 0.2.0 build, `upsert` and baseline
 * replacement both drop blacklisted ids), driven exactly like the host
 * drives it. The bundle is a browser-style `window.__ModuleLoader__` module:
 * shim the loader with a require stub answering the module shapes its
 * neighbours need (the model itself touches none of them) and let Node
 * execute the file through its `exports["./client"]` subpath.
 */
const workspaceClient = (() => {
  let mod
  const hadWindow = Object.prototype.hasOwnProperty.call(global, 'window')
  const prevWindow = global.window
  global.window = { __ModuleLoader__: { load: ({ factory }) => { mod = factory(() => ({ isRemoteFailure: () => true, Service: class {}, RemoteSnapshotStream: class {} })) } } }
  try {
    require(require.resolve('@deepseek-ai/dsh-api-workspace-controller/client'))
  } finally {
    if (hadWindow) global.window = prevWindow
    else delete global.window
  }
  if (typeof mod?.ClientWorkspaceModel !== 'function') {
    throw new Error('dsh-api-workspace-controller/client did not export ClientWorkspaceModel')
  }
  return mod
})()

function createUiModel() {
  const model = new workspaceClient.ClientWorkspaceModel({})
  const apply = (frame) => {
    if (frame.type === 'baseline' || frame.type === 'replace') model.replaceBaseline({ environments: [], ...frame.value })
    else if (frame.type === 'upsert') model.upsertView(frame.workspace)
    else if (frame.type === 'remove') model.removeView(frame.workspaceId)
    else if (frame.type === 'order') model.replaceOrder(frame.workspaceIds)
    else if (frame.type === 'archived') model.replaceArchived(frame.archivedSessionIds)
    else model.replacePinned(frame.pinnedSessionIds)
  }
  return { model, apply, ids: () => model.items.map((item) => item.workspaceId).join(',') }
}

test('RT UI model: a disconnect keeps the remote groups and the reconnecting baseline revives them (the old remove-based flow made them un-revivable)', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)

  // carrier loss — the OLD flow emitted removes here, which permanently
  // blacklisted the ids (upsert and baseline replacement drop blacklisted
  // ids in ClientWorkspaceModel)
  m.onRemoteDown().forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`, 'nothing left the UI')

  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)
  assert.equal(ui.model.items[0].title, `${NAME} · 远端一`)
})

test('RT UI model: the server deleting a workspace removes only that one', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  m.onRemoteDown().forEach(ui.apply)

  m.onRemote({ type: 'baseline', value: { items: [W2], archivedSessionIds: [], pinnedSessionIds: [] } }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-2')},ws-local`, 'only w-1 left')
})

test('RT UI model: a server rename updates the titles without removing anything', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  m.retarget({ serverId: SID, serverName: '新名字' })
  m.onServerRenamed().forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`, 'the groups never left')
  assert.equal(ui.model.items[0].title, '新名字 · 远端一')
})

test('RT UI model: a serverId change swaps the whole group — old prefix gone, new prefix appears', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  m.onRemoteGone().forEach(ui.apply)
  assert.equal(ui.ids(), 'ws-local', 'the old group left')

  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  m.onRemote({ type: 'baseline', value: { items: [W1], archivedSessionIds: [], pinnedSessionIds: [] } }).forEach(ui.apply)
  assert.equal(ui.ids(), `${toVirtual('ffffffff', 'w-1')},ws-local`, 'the NEW prefix is not blacklisted')
})

test('RT UI model: a revocation clears every remote group', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  m.onRemoteGone().forEach(ui.apply)
  assert.equal(ui.ids(), 'ws-local')
})

const heldSessions = () => new Set([V('s1'), V('s2'), V('s3'), 'session-l1'])
/** The sidebar's 「未分组」 invariant: every session the UI's store holds must
 * sit in some workspace's sessionIds (or be archived-hidden — which the
 * tombstone design never does for closed remotes). */
function assertNoStrays(ui) {
  const grouped = new Set(ui.model.items.flatMap((item) => item.sessionIds))
  for (const id of heldSessions()) {
    assert.ok(grouped.has(id), `${id} belongs to a group — no 「未分组」 stray`)
  }
}

test('CP4-client-fix2 RT UI model: a closed remote session keeps its group slot — not archived (no page kick), no strays', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  // The server closed s1's remote: the filtered upsert drops it from w-1's
  // sessionIds. RT dsh-client-ui-workspace watchNavigation → clearArchivedCurrent
  // (lib/client.js:897, 957-962) clears the CURRENT session to the home page
  // the moment its id enters archivedSessionIds — the tombstone keeps it OUT
  // of that list, so the open page stays put for its 「远程已关闭」 banner.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply)
  const group = ui.model.items.find((item) => item.workspaceId === V('w-1'))
  assert.deepEqual(group.sessionIds, [V('s2'), V('s1')], 'the closed session still rides its group, appended at the end')
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), false, 'NOT archived-hidden — the open page is not navigated away')
  assertNoStrays(ui)
})

test('CP4-client-fix2 RT UI model: a re-shared session returns to its live position exactly once', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply) // tombstone

  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2', 's1']) }).forEach(ui.apply)
  const group = ui.model.items.find((item) => item.workspaceId === V('w-1'))
  assert.equal(group.sessionIds.filter((id) => id === V('s1')).length, 1, 'restored once — no tombstone duplicate')
  assert.equal(group.sessionIds.join(','), [V('s2'), V('s1')].join(','), 'the live order rules again')
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), false)
  assertNoStrays(ui)
})

test('CP4-client-fix2 RT UI model: deleting the workspace takes its tombstones with it', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply) // s1 tombstoned

  m.onRemote({ type: 'remove', workspaceId: 'w-1' }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-2')},ws-local`, 'the group left, tombstones with it')
  // A same-id group re-shared later carries no old tombstone (frame level —
  // the UI model itself would still blacklist the removed id, the documented
  // ClientWorkspaceModel limitation).
  const [recreated] = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '新组', ['s9']) })
  assert.deepEqual(recreated.workspace.sessionIds, [V('s9')])
})

test('CP4-client-fix2 RT UI model: a serverId change takes the tombstones away with the old prefix', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply) // s1 tombstoned

  m.onRemoteGone().forEach(ui.apply)
  assert.equal(ui.ids(), 'ws-local', 'the old groups left with the identity')
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), false, 'no archived leftovers either')

  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  const frames = m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', ['s2'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(frames[0].workspace.sessionIds, [toVirtual('ffffffff', 's2')], 'the new server carries no old tombstone')
  frames.forEach(ui.apply)
})

test('T34: setStatus offline + onStatusChanged re-upserts the shown groups with （离线）titles', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.setStatus('offline')
  const out = m.onStatusChanged()
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一（离线）`, sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...W2, workspaceId: V('w-2'), title: `${NAME} · 远端二（离线）`, sessionIds: [V('s3')] } },
  ])
  // and the annotation rides every later frame until cleared (a local
  // baseline carrying the remote tail, for instance)
  const local = m.onLocal({ ...LOCAL_BASELINE })
  assert.equal(local[0].value.items[0].title, `${NAME} · 远端一（离线）`)
})

test('T34: clearing the annotation and re-baselining restores the plain titles', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.setStatus('offline')
  m.onStatusChanged()
  // back online: the intercept layer emits nothing on a CLEAR (the
  // reconnecting baseline does the restore); the merger primitive's
  // onStatusChanged re-upserts the shown groups, now with plain titles
  m.setStatus('none')
  assert.deepEqual(m.onStatusChanged(), [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...W2, workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s3')] } },
  ])
  const again = m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(again[0], {
    type: 'upsert',
    workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] },
  })
  assert.ok(again.every((frame) => !String(frame.workspace?.title ?? '').includes('（离线）')))
})

test('T34: revoked / unpaired / mismatch annotations each render their suffix', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  for (const [annotation, suffix] of [
    ['revoked', '（令牌已吊销）'],
    ['unpaired', '（已解除配对）'],
    ['mismatch', '（版本有差异）'],
  ]) {
    m.setStatus(annotation)
    const [frame] = m.onStatusChanged()
    assert.equal(frame.workspace.title, `${NAME} · 远端一${suffix}`, annotation)
    assert.equal(frame.workspace.workspaceId, V('w-1'))
  }
  // the suffix REPLACES, never stacks: setting revoked after offline renders
  // only the revoked copy (the caller owns the priority)
  m.setStatus('offline')
  m.onStatusChanged()
  m.setStatus('revoked')
  const [frame] = m.onStatusChanged()
  assert.equal(frame.workspace.title, `${NAME} · 远端一（令牌已吊销）`)
  assert.ok(!frame.workspace.title.includes('（离线）'))

  const enMerger = createWorkspaceMerger({ serverId: SID, serverName: NAME, lang: 'en' })
  enMerger.onLocal(LOCAL_BASELINE)
  enMerger.onRemote(REMOTE_BASELINE)
  for (const [annotation, suffix] of [
    ['offline', ' (offline)'],
    ['revoked', ' (token revoked)'],
    ['unpaired', ' (unpaired)'],
    ['mismatch', ' (version mismatch)'],
  ]) {
    enMerger.setStatus(annotation)
    const [enFrame] = enMerger.onStatusChanged()
    assert.equal(enFrame.workspace.title, `${NAME} · 远端一${suffix}`, `en:${annotation}`)
  }
})

test('T34: onStatusChanged is silent before the local baseline and with no remote state', () => {
  const m = merger()
  m.setStatus('offline')
  assert.deepEqual(m.onStatusChanged(), [], 'nothing shown yet — cached remote state stays cached')
  m.onRemote(REMOTE_BASELINE)
  assert.deepEqual(m.onStatusChanged(), [], 'still nothing shown')
  m.onLocal(LOCAL_BASELINE)
  assert.equal(m.onLocal({ ...LOCAL_BASELINE })[0].value.items[0].title, `${NAME} · 远端一（离线）`)
  const fresh = merger()
  fresh.onLocal(LOCAL_BASELINE)
  fresh.setStatus('offline')
  assert.deepEqual(fresh.onStatusChanged(), [], 'no remote groups — nothing to annotate')
})

test('T34: the control merger accepts setStatus and answers [] — projections carry no titles', () => {
  const m = createControlMerger({ serverId: SID })
  m.onLocal({ type: 'baseline', value: { projections: { s1: { asOfSeq: 1, values: { title: 'L' } } } } })
  m.setStatus('offline')
  assert.deepEqual(m.onStatusChanged(), [])
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: 'x', seq: 2 }), [
    P({ type: 'projection', sessionId: V('s1'), key: 'title', value: 'x', seq: 2 }),
  ])
})

test('T34 RT UI model: offline keeps the groups under annotated titles; the reconnecting baseline restores them', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)

  m.setStatus('offline')
  m.onStatusChanged().forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`, 'the annotation removed nothing')
  assert.equal(ui.model.items[0].title, `${NAME} · 远端一（离线）`)

  m.setStatus('none')
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.model.items[0].title, `${NAME} · 远端一`)
})

test('T34 RT UI model: a revoked relay keeps the group under the 吊销 annotation, re-pair restores it', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  m.setStatus('revoked')
  m.onRemoteDown().forEach(ui.apply)
  m.onStatusChanged().forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`, 'the revocation removed nothing (T23b2-fix3)')
  assert.equal(ui.model.items[0].title, `${NAME} · 远端一（令牌已吊销）`)

  m.setStatus('none')
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.model.items[0].title, `${NAME} · 远端一`)
})

test('T52/T74 mergeModelCatalogs: server groups append after the local ones with virtual ids and marked, prefixed names; default and failures stay local', () => {
  const local = {
    default: { provider: 'deepseek-account', model: 'deepseek-v4-pro' },
    routableProviders: ['deepseek-account', 'openai'],
    groups: [
      { id: 'deepseek-account', name: 'DeepSeek 账号', models: [{ id: 'deepseek-v4-pro', name: 'V4 Pro' }] },
      { id: 'openai', name: 'OpenAI', models: [{ id: 'gpt', name: 'GPT' }] },
    ],
    failures: [{ id: 'bad', name: '坏', message: 'x' }],
  }
  const remote = {
    default: { provider: 'codex', model: 'sol' },
    routableProviders: ['codex', 'claude'],
    groups: [
      { id: 'codex', name: 'Codex', models: [{ id: 'sol', name: 'Sol' }] },
      { id: 'claude', name: 'Claude', models: [{ id: 'sonnet', name: 'Sonnet' }] },
      { notAGroup: true },
    ],
    failures: [{ id: 'server-bad', name: '服务端坏', message: 'y' }],
  }
  const merged = mergeModelCatalogs(local, remote, { serverId: SID, serverName: NAME })
  // T74: every virtual group NAME starts with the invisible WORD JOINER —
  // the model menu's only surviving per-group mark once 0.2.0's MenuGroup
  // dropped the group id from the markup (client-data/model-group-side.ts
  // classifies headings by it).
  assert.deepEqual(merged.groups, [
    local.groups[0],
    local.groups[1],
    // MS-4: the mark is now the full zero-width serverId prefix, so the
    // browser can tell WHICH paired server each group came from.
    { id: V('codex'), name: `${encodeServerIdZeroWidth(SID)}${NAME} · Codex`, models: [{ id: 'sol', name: 'Sol' }] },
    { id: V('claude'), name: `${encodeServerIdZeroWidth(SID)}${NAME} · Claude`, models: [{ id: 'sonnet', name: 'Sonnet' }] },
  ])
  assert.ok(merged.groups[2].name.startsWith(MARK), 'still starts with the T74 mark')
  assert.equal(decodeServerIdZeroWidth(merged.groups[2].name), SID, 'the heading decodes back to its server')
  // The default drives blank LOCAL sessions; server failures never alarm the
  // dropdown (each failure row's Retry reloads the whole local catalog).
  assert.equal(merged.default, local.default)
  assert.deepEqual(merged.failures, local.failures)
  // routableProviders mirrors the merged group ids (the host derives it as
  // groups.map(g => g.id); no RT client UI reads it — consistency move).
  assert.deepEqual(merged.routableProviders, ['deepseek-account', 'openai', V('codex'), V('claude')])
  // The inputs are never mutated.
  assert.deepEqual(remote.groups[0], { id: 'codex', name: 'Codex', models: [{ id: 'sol', name: 'Sol' }] })

  // A group without a usable id is skipped; a remote side that says nothing
  // (malformed, no groups array) leaves the local answer untouched.
  const partial = mergeModelCatalogs(local, { groups: [{ notAGroup: true }] }, { serverId: SID, serverName: NAME })
  assert.equal(partial, local)
  assert.equal(mergeModelCatalogs(local, undefined, { serverId: SID, serverName: NAME }), local)
  assert.equal(mergeModelCatalogs(undefined, remote, { serverId: SID, serverName: NAME }), undefined)

  // T74: a group WITHOUT a name stays without one — no invented name, and
  // above all no mark (an unmarkable heading must never decide a container).
  const noName = mergeModelCatalogs(local, { groups: [{ id: 'noname', models: [] }] }, { serverId: SID, serverName: NAME })
  assert.equal(noName.groups.length, 3)
  assert.equal(noName.groups[2].id, V('noname'))
  assert.equal(Object.hasOwn(noName.groups[2], 'name'), false, 'nameless in, nameless out — no mark either')
})

test('MS-4 mergeModelCatalogs: two servers\' groups carry distinct decodable server ids; a non-hex id keeps the bare mark', () => {
  const local = { groups: [{ id: 'openai', name: 'OpenAI' }] }
  const remote = { groups: [{ id: 'codex', name: 'Codex' }] }
  const viaA = mergeModelCatalogs(local, remote, { serverId: 'aaaa1111', serverName: '书房' })
  const both = mergeModelCatalogs(viaA, remote, { serverId: 'bbbb2222', serverName: '书房' })
  assert.deepEqual(both.groups.map((g) => decodeServerIdZeroWidth(g.name)), [undefined, 'aaaa1111', 'bbbb2222'])
  // A server id outside the 8-hex handshake format degrades to the legacy
  // single mark: still a marked (remote) heading, server undecodable.
  const odd = mergeModelCatalogs(local, remote, { serverId: 'not-hex', serverName: '书房' })
  assert.equal(odd.groups[1].name, `${MARK}书房 · Codex`)
})

test('T52-fix3 virtualizeModelSelectionValue: providers always go virtual, nulls and foreign keys pass', () => {
  const value = {
    lastUsed: { provider: 'codex', model: 'sol' },
    next: { provider: 'codex', model: 'sol', reasoningEffort: 'high' },
  }
  assert.deepEqual(virtualizeModelSelectionValue(value, SID), {
    lastUsed: { provider: V('codex'), model: 'sol' },
    next: { provider: V('codex'), model: 'sol', reasoningEffort: 'high' },
  })
  const foreign = { lastUsed: { provider: 'claude', model: 'sonnet' }, next: null }
  assert.deepEqual(
    virtualizeModelSelectionValue(foreign, SID),
    { lastUsed: { provider: V('claude'), model: 'sonnet' }, next: null },
    'an unlisted provider goes virtual too — the rewrite is catalog-independent',
  )
  assert.deepEqual(
    virtualizeModelSelectionValue({ lastUsed: null, next: null }, SID),
    { lastUsed: null, next: null },
  )
  assert.deepEqual(virtualizeModelSelectionValue({ lastUsed: { model: 'x' } }, SID), { lastUsed: { model: 'x' } })
  assert.equal(virtualizeModelSelectionValue('nope', SID), 'nope')
})

test('T52-fix3 control merger: modelSelection projection frames get their providers virtualized beside the session id — unconditionally', () => {
  const m = createControlMerger({ serverId: SID })
  m.onLocal({ type: 'baseline', value: { projections: {} } })
  const exploded = m.onRemote({
    type: 'baseline',
    value: { projections: { s1: { asOfSeq: 9, values: { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null } } } } },
  })
  assert.deepEqual(exploded, [
    P({ type: 'projection', sessionId: V('s1'), key: 'modelSelection', value: { lastUsed: { provider: V('codex'), model: 'sol' }, next: null }, seq: 9 }),
  ])
  assert.deepEqual(
    m.onRemote({ type: 'projection', sessionId: 's1', key: 'modelSelection', value: { lastUsed: null, next: { provider: 'codex', model: 'sol' } }, seq: 10 }),
    [P({ type: 'projection', sessionId: V('s1'), key: 'modelSelection', value: { lastUsed: null, next: { provider: V('codex'), model: 'sol' } }, seq: 10 })],
  )
  assert.deepEqual(m.onRemote({ type: 'projection', sessionId: 's1', key: 'title', value: 't', seq: 11 }), [
    P({ type: 'projection', sessionId: V('s1'), key: 'title', value: 't', seq: 11 }),
  ])

  assert.deepEqual(
    m.onRemote({ type: 'projection', sessionId: 's1', key: 'modelSelection', value: { next: { provider: 'claude', model: 'sonnet' } }, seq: 12 }),
    [P({ type: 'projection', sessionId: V('s1'), key: 'modelSelection', value: { next: { provider: V('claude'), model: 'sonnet' } }, seq: 12 })],
    'an unlisted provider is virtualized identically',
  )
})

const EMPTY_WS = remoteWorkspace('w-empty', '空组', [])
const T56_BASELINE = { type: 'baseline', value: { items: [W1, EMPTY_WS], archivedSessionIds: [], pinnedSessionIds: [] } }

test('T56: connected empty workspaces are forwarded in baseline, order, and live frames so New Session sees all workspaces', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  const out = m.onRemote(T56_BASELINE)
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...EMPTY_WS, workspaceId: V('w-empty'), title: `${NAME} · 空组`, sessionIds: [] } },
    { type: 'order', workspaceIds: [V('w-1'), V('w-empty'), 'ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
  assert.deepEqual(m.onLocal({ type: 'order', workspaceIds: ['ws-local'] }), [
    { type: 'order', workspaceIds: [V('w-1'), V('w-empty'), 'ws-local'] },
  ])
  const local = m.onLocal({ ...LOCAL_BASELINE })
  assert.deepEqual(local[0].value.items.map((w) => w.workspaceId), [V('w-1'), V('w-empty'), 'ws-local'], 'the baseline items too')
})

test('T56: a cached baseline forwards empty workspaces when connected, while unpaired hides never-shown workspaces', () => {
  const m = merger()
  assert.deepEqual(m.onRemote(T56_BASELINE), [])
  const out = m.onLocal(LOCAL_BASELINE)
  assert.equal(out.length, 3, 'the merged baseline plus both workspaces restated')
  assert.deepEqual(out[0].value.items.map((w) => w.workspaceId), [V('w-1'), V('w-empty'), 'ws-local'])
  assert.deepEqual(out[1], { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [V('s1'), V('s2')] } })
  assert.deepEqual(out[2], { type: 'upsert', workspace: { ...EMPTY_WS, workspaceId: V('w-empty'), title: `${NAME} · 空组`, sessionIds: [] } })

  // unpaired/revoked: never-shown workspaces stay withheld, so the local baseline passes verbatim
  const fresh = merger()
  fresh.setStatus('unpaired')
  fresh.onRemote({ type: 'baseline', value: { items: [EMPTY_WS], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(fresh.onLocal(LOCAL_BASELINE), [LOCAL_BASELINE])
})

test('T56: workspaces withheld while unpaired are revealed with their order position when pairing is restored', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.setStatus('unpaired')
  assert.deepEqual(
    m.onRemote({ type: 'baseline', value: { items: [EMPTY_WS], archivedSessionIds: [], pinnedSessionIds: [] } }),
    [
      { type: 'order', workspaceIds: ['ws-local'] },
      { type: 'archived', archivedSessionIds: [] },
      { type: 'pinned', pinnedSessionIds: [] },
    ],
  )
  assert.deepEqual(m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-empty', '改名了', []) }), [])

  m.setStatus('none')
  assert.deepEqual(m.onStatusChanged(), [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-empty', '改名了', []), workspaceId: V('w-empty'), title: `${NAME} · 改名了`, sessionIds: [] } },
    { type: 'order', workspaceIds: [V('w-empty'), 'ws-local'] },
  ])
  const again = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-empty', '空组', ['s9']) })
  assert.deepEqual(again, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-empty', '空组', ['s9']), workspaceId: V('w-empty'), title: `${NAME} · 空组`, sessionIds: [V('s9')] } },
  ])
})

test('T56: a shown workspace whose sessions all leave keeps showing — no remove, the UI keeps the (empty) group', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', ['s1'])], archivedSessionIds: [], pinnedSessionIds: [] } }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},ws-local`)

  // s1 moves to another workspace (its tombstone home moves with it), so
  // w-1's forwarded sessionIds becomes TRULY empty — and still no remove:
  // one would blacklist the id and make the group un-revivable.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-2', '远端二', ['s1']) }).forEach(ui.apply)
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', []) })
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '远端一', []), workspaceId: V('w-1'), title: `${NAME} · 远端一`, sessionIds: [] } },
  ])
  out.forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`, 'the emptied group stays visible until the page reload')
  assert.deepEqual(m.onLocal({ type: 'order', workspaceIds: ['ws-local'] }), [
    { type: 'order', workspaceIds: [V('w-1'), V('w-2'), 'ws-local'] },
  ])
})

test('T56: a reconnecting baseline removes only SHOWN workspaces — a never-shown one leaves silently', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote({ type: 'baseline', value: { items: [W1], archivedSessionIds: [], pinnedSessionIds: [] } })
  m.setStatus('unpaired')
  assert.deepEqual(m.onRemote({ type: 'upsert', workspace: EMPTY_WS }), [])
  m.setStatus('none')
  m.onRemoteDown()
  // The new baseline drops BOTH w-1 and w-empty: only the shown one removes,
  // and no frame mentions the never-shown one.
  const out = m.onRemote({ type: 'baseline', value: { items: [W2], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(out, [
    { type: 'upsert', workspace: { ...W2, workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s3')] } },
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'order', workspaceIds: [V('w-2'), 'ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
})

test('T56: onRemoteGone removes only the shown workspaces; an all-hidden unpaired remote is a silent no-op', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(T56_BASELINE)
  assert.deepEqual(m.onRemoteGone(), [
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'remove', workspaceId: V('w-empty') },
    { type: 'order', workspaceIds: ['ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])

  // only-unshown remote state while unpaired: the UI knows no ids — nothing to emit at all
  const fresh = merger()
  fresh.onLocal(LOCAL_BASELINE)
  fresh.setStatus('unpaired')
  fresh.onRemote({ type: 'baseline', value: { items: [EMPTY_WS], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(fresh.onRemoteGone(), [])

  m.retarget({ serverId: 'ffffffff', serverName: '新服务器' })
  const reborn = m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', [])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(reborn, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '远端一', []), workspaceId: 'zr~ffffffff~w-1', title: '新服务器 · 远端一', sessionIds: [] } },
    { type: 'order', workspaceIds: ['zr~ffffffff~w-1', 'ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
})

test('T56: a server rename and a status annotation re-upsert all shown groups', () => {
  const m = merger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(T56_BASELINE)
  m.retarget({ serverId: SID, serverName: '改名的服务器' })
  assert.deepEqual(m.onServerRenamed(), [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: '改名的服务器 · 远端一', sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...EMPTY_WS, workspaceId: V('w-empty'), title: '改名的服务器 · 空组', sessionIds: [] } },
  ])
  m.setStatus('offline')
  assert.deepEqual(m.onStatusChanged(), [
    { type: 'upsert', workspace: { ...W1, workspaceId: V('w-1'), title: '改名的服务器 · 远端一（离线）', sessionIds: [V('s1'), V('s2')] } },
    { type: 'upsert', workspace: { ...EMPTY_WS, workspaceId: V('w-empty'), title: '改名的服务器 · 空组（离线）', sessionIds: [] } },
  ])
})

test('T56: an explicit server remove of a never-shown workspace is silent — the id stays revivable and can appear later', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.setStatus('unpaired')
  m.onRemote({ type: 'baseline', value: { items: [EMPTY_WS], archivedSessionIds: [], pinnedSessionIds: [] } }).forEach(ui.apply)
  assert.deepEqual(m.onRemote({ type: 'remove', workspaceId: 'w-empty' }), [], 'nothing the UI knows — silence')
  assert.equal(ui.ids(), 'ws-local')
  // restoring pairing and re-adding the same workspace id shows up normally (a remove
  // would have blacklisted the id in the model forever)
  m.setStatus('none')
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-empty', '空组', ['s9']) }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-empty')},ws-local`)
})

test('T56 RT UI model: an empty server workspace renders immediately when connected and keeps its slot on first live session', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(T56_BASELINE).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-empty')},ws-local`, 'the empty group renders immediately on connected baseline')
  assert.deepEqual(ui.model.items.find((item) => item.workspaceId === V('w-empty')).sessionIds, [])

  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-empty', '空组', ['s9']) }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-empty')},ws-local`, 'live session updates the workspace in place')
  const group = ui.model.items.find((item) => item.workspaceId === V('w-empty'))
  assert.deepEqual(group.sessionIds, [V('s9')])
})

const T58_BASELINE = { type: 'baseline', value: { items: [W1, W2], archivedSessionIds: [], pinnedSessionIds: [] } }
// a locally archived session that must ride EVERY merged archived frame (regression)
const T58_LOCAL_BASELINE = { type: 'baseline', value: { items: [LOCAL_WS], archivedSessionIds: ['session-l1'], pinnedSessionIds: [] } }
const w1As = (sessionIds, title = '远端一') => ({
  type: 'upsert',
  workspace: { ...remoteWorkspace('w-1', title, sessionIds), workspaceId: V('w-1'), title: `${NAME} · ${title}`, sessionIds: sessionIds.map(V) },
})

// the grace clock the T65 tests drive
function clockedMerger() {
  let nowMs = 1_700_000_000_000
  const m = createWorkspaceMerger({ serverId: SID, serverName: NAME, now: () => nowMs })
  return { m, advance: (ms) => { nowMs += ms } }
}

test('T58/T65: a closed remote session the user is NOT viewing is hidden — archived gains it, the group KEEPS the tombstone', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession(V('s3'))
  const close = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(close, [w1As(['s2', 's1'])])
  // past the grace, the poll's re-judge (the same setCurrentSession call the
  // poll makes) hides: the merged archived frame is the whole update — the
  // group copy keeps the tombstone, and the local archived session rides the
  // list untouched.
  advance(2_001)
  const hidden = m.setCurrentSession(V('s3'))
  assert.deepEqual(hidden, [{ type: 'archived', archivedSessionIds: ['session-l1', V('s1')] }])
  // and a refresher upsert keeps carrying the hidden session in the group —
  // 「显示已归档」 needs the membership to show it in place
  const refresh = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(refresh, [w1As(['s2', 's1'])])
})

test('T58/T65: the CURRENT session keeps its tombstone when its remote closes; navigating away later hides it', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession(V('s1'))
  // closed while OPEN: the tombstone stays so the page keeps its
  // 「远程已关闭」 banner, and the session must NOT enter archived —
  // clearArchivedCurrent would kick the open page home.
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(out, [w1As(['s2', 's1'])])
  assert.equal(m.hasPendingHide, true, 'waiting for the user to navigate away')

  // the user leaves to a LOCAL session; past the grace the poll's re-judge
  // hides — the archived frame is the whole update, the group copy keeps the
  // tombstone (invisible under the default filter, in place under
  // 「显示已归档」)
  advance(2_001)
  const away = m.setCurrentSession('session-l2')
  assert.deepEqual(away, [{ type: 'archived', archivedSessionIds: ['session-l1', V('s1')] }])
  assert.equal(m.hasPendingHide, false, 'nothing left waiting')
})

test('T58/T65: re-sharing the session takes it back out of archived — the group regains it live', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession(V('s3'))
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 closed (in grace)
  advance(2_001)
  m.setCurrentSession(V('s3')) // the poll's re-judge hides

  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2', 's1']) })
  assert.deepEqual(out, [
    w1As(['s2', 's1']),
    { type: 'archived', archivedSessionIds: ['session-l1'] },
  ])
})

test('T58/T65: with no readable current session the tombstone behavior is exactly as before (conservative)', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  // the merger was never told a current session: the close keeps the
  // tombstone and touches no archived frame (the pre-T58 behavior)
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(out, [w1As(['s2', 's1'])])
  assert.equal(m.hasPendingHide, true, 'kept tombstones keep the poll alive')

  // past the grace, an explicitly READABLE "no session is open" hides them
  advance(2_001)
  const none = m.setCurrentSession(undefined)
  assert.deepEqual(none, [{ type: 'archived', archivedSessionIds: ['session-l1', V('s1')] }])
})

test('T58/T65: deleting a workspace purges its hidden session from archived immediately (I-DEL-3)', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession('session-l2')
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 closed (in grace)
  advance(2_001)
  m.setCurrentSession('session-l2') // the poll's re-judge hides

  // When w-1 is deleted, the delete cascade drops s1 from hiddenSessions
  // alongside emitting remove/order/archived so no zombie zr~ stays archived.
  assert.deepEqual(m.onRemote({ type: 'remove', workspaceId: 'w-1' }), [
    { type: 'remove', workspaceId: V('w-1') },
    { type: 'order', workspaceIds: [V('w-2'), 'ws-local'] },
    { type: 'archived', archivedSessionIds: ['session-l1'] },
  ])
  assert.deepEqual(m.onRemote({ type: 'archived', archivedSessionIds: [] }), [
    { type: 'archived', archivedSessionIds: ['session-l1'] },
  ])
  m.onRemoteGone()
  assert.deepEqual(m.onRemote({ type: 'archived', archivedSessionIds: [] }), [
    { type: 'archived', archivedSessionIds: ['session-l1'] },
  ])
})

test('T65 grace: a close frame inside the grace window hides nothing, even with a stale current session', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession(V('s3')) // the report still names the OLD session
  // s1 closes while the report has not caught up: inside the grace the
  // tombstone is NOT hidden — no archived frame can kick the open page home
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(out, [w1As(['s2', 's1'])], 'the tombstone rides the group, nothing archived')
  assert.equal(m.hasPendingHide, true, 'the not-yet-hidden tombstone keeps the poll alive')
  // still inside the grace: the tick's re-judge with the SAME stale value
  // hides nothing
  advance(1_000)
  assert.deepEqual(m.setCurrentSession(V('s3')), [])
  // past the grace with the stale value: NOW it hides
  advance(1_001)
  assert.deepEqual(m.setCurrentSession(V('s3')), [
    { type: 'archived', archivedSessionIds: ['session-l1', V('s1')] },
  ])
})

test('T65 grace: after the grace the fresh report decides — the session the user switched TO keeps its tombstone', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(T58_LOCAL_BASELINE)
  m.onRemote(T58_BASELINE)
  m.setCurrentSession(V('s3')) // stale: the user has JUST switched to s1
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 closed (in grace)
  // the report caught up after the grace: the user IS on s1 → the tombstone
  // stays, never hidden
  advance(2_001)
  assert.deepEqual(m.setCurrentSession(V('s1')), [], 'the open page keeps its tombstone')
  assert.equal(m.hasPendingHide, true, 'kept because CURRENT — the poll keeps watching for the navigate-away')
  // then the user moves on: NOW it hides
  advance(1)
  assert.deepEqual(m.setCurrentSession('session-l2'), [
    { type: 'archived', archivedSessionIds: ['session-l1', V('s1')] },
  ])
})

test('T65: a hidden session keeps its original workspace\'s sessionIds AND the archived set — 「显示已归档」 shows it in place', () => {
  const { m, advance } = clockedMerger()
  const ui = createUiModel()
  m.onLocal(T58_LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(T58_BASELINE).forEach(ui.apply)
  m.setCurrentSession('session-l2')
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply) // s1 closed (in grace)
  advance(2_001)
  m.setCurrentSession('session-l2').forEach(ui.apply) // the poll's re-judge hides
  // through the REAL UI model: the group still lists the hidden session
  // (in place under 「显示已归档」) and the archived set hides it under the
  // default filter — membership in a group, so never a 「未分组」 stray
  const group = ui.model.items.find((item) => item.workspaceId === V('w-1'))
  assert.deepEqual(group.sessionIds, [V('s2'), V('s1')])
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), true)
})

test('T58/T65 RT UI model: the open closed session keeps its group slot for the banner; leaving archives it in place', () => {
  const { m, advance } = clockedMerger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(T58_BASELINE).forEach(ui.apply)
  m.setCurrentSession(V('s1'))
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply)
  let group = ui.model.items.find((item) => item.workspaceId === V('w-1'))
  assert.deepEqual(group.sessionIds, [V('s2'), V('s1')], 'the open page keeps its slot for the 「远程已关闭」 banner')
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), false, 'NOT archived — clearArchivedCurrent must not kick the open page')

  // the user navigates away (the poll reports the new selection); past the
  // grace the hide lands: the archived set takes over the hiding while the
  // group membership survives
  advance(2_001)
  m.setCurrentSession('session-l2').forEach(ui.apply)
  group = ui.model.items.find((item) => item.workspaceId === V('w-1'))
  assert.deepEqual(group.sessionIds, [V('s2'), V('s1')], 'the group membership survives the hide')
  assert.equal(ui.model.archivedSessionIds.includes(V('s1')), true, 'archived — invisible under the default filter, in place under 「显示已归档」')
})

test('T58-fix: a local archived frame and a local baseline merge instead of passing verbatim while hidden sessions exist', () => {
  const { m, advance } = clockedMerger()
  const ui = createUiModel()
  m.onLocal(T58_LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(T58_BASELINE).forEach(ui.apply)
  m.setCurrentSession('session-l2')
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }).forEach(ui.apply) // s1 closed (in grace)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-2', '远端二', []) }).forEach(ui.apply) // s3 closed (in grace)
  advance(2_001)
  m.setCurrentSession('session-l2').forEach(ui.apply) // the poll's re-judge hides both while w-1 and w-2 remain present
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)

  // the user archives a local session: the local-only list must arrive
  // MERGED — verbatim it would wipe the hidden ids out of the UI's archived
  // set and flush them back as 「未分组」 strays
  const out = m.onLocal({ type: 'archived', archivedSessionIds: ['session-l1', 'session-l3'] })
  assert.deepEqual(out, [{ type: 'archived', archivedSessionIds: ['session-l1', 'session-l3', V('s1'), V('s3')] }])
  out.forEach(ui.apply)

  const rebased = m.onLocal({ type: 'baseline', value: { items: [LOCAL_WS], archivedSessionIds: ['session-l1', 'session-l3'], pinnedSessionIds: [] } })
  assert.deepEqual(rebased[0].value.archivedSessionIds, ['session-l1', 'session-l3', V('s1'), V('s3')])
  // through the REAL UI model: the hidden sessions stay archived-hidden —
  // sessionVisible drops them under the default filter, never 「未分组」
  rebased.forEach(ui.apply)
  assert.ok(ui.model.archivedSessionIds.includes(V('s1')))
  assert.ok(ui.model.archivedSessionIds.includes(V('s3')))
})

test('T65: a group whose only session is hidden still forwards with its tombstone; revealing the session updates only the archived set', () => {
  const { m, advance } = clockedMerger()
  // everything remote lands BEFORE the local baseline: w-1 arrives, closes,
  // and hides while still cached — w-1 forwards with the tombstone kept intact
  m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', ['s1'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  m.setCurrentSession('session-l2') // readable while still pre-baseline
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', []) }) // s1 closed while cached
  advance(2_001) // the cached close's grace passes before the page's first frame
  const expectedW1 = {
    ...remoteWorkspace('w-1', '远端一', ['s1']),
    workspaceId: V('w-1'),
    title: `${NAME} · 远端一`,
    sessionIds: [V('s1')],
  }
  const flushed = m.onLocal(LOCAL_BASELINE)
  assert.deepEqual(flushed, [
    { type: 'baseline', value: { items: [expectedW1, LOCAL_WS], archivedSessionIds: [V('s1')], pinnedSessionIds: [] } },
    { type: 'upsert', workspace: expectedW1 },
  ])
  assert.equal(m.hasPendingHide, false)

  // the user opens s1 (restoreSelection): the reveal updates ONLY the
  // archived set — no group upsert, no order frame. The group membership
  // never changed (the tombstone rode the record all along).
  const out = m.setCurrentSession(V('s1'))
  assert.deepEqual(out, [{ type: 'archived', archivedSessionIds: [] }])
  assert.equal(m.hasPendingHide, true, 'kept because CURRENT — the poll watches for the next navigate-away')
})

test('T58-fix: onRemoteGone with ONLY hidden sessions left still restores the archived list', () => {
  const { m } = clockedMerger()
  m.onLocal(LOCAL_BASELINE)
  m.setStatus('unpaired')
  // Workspaces remain unshown while unpaired, so shown is empty and only hiddenSessions carries remote IDs.
  m.onRemote(T58_BASELINE)
  m.setCurrentSession('session-l2')
  // nothing shown and both server lists empty — but the hidden ids sit in
  // the UI's archived set and must leave it with the identity
  const out = m.onRemoteGone()
  assert.deepEqual(out, [
    { type: 'order', workspaceIds: ['ws-local'] },
    { type: 'archived', archivedSessionIds: [] },
    { type: 'pinned', pinnedSessionIds: [] },
  ])
  assert.deepEqual(m.onRemote({ type: 'archived', archivedSessionIds: [] }), [
    { type: 'archived', archivedSessionIds: [] },
  ])
})

test('T63 sessionSummaryAddedFrames: one api-session/added emit per row, virtualized exactly like mergeSessionList (id, fork parent, modelSelection)', () => {
  const frames = sessionSummaryAddedFrames(
    {
      items: [
        {
          sessionId: 's1',
          parentSessionId: 's0',
          updatedAt: 7,
          running: true,
          projections: {
            kind: 'sequenced',
            asOfSeq: 4,
            values: { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null } },
          },
        },
        { sessionId: 's2', updatedAt: 8 },
      ],
    },
    SID,
  )
  assert.deepEqual(frames, [
    {
      type: 'emit',
      event: 'api-session/added',
      args: [
        {
          sessionId: V('s1'),
          parentSessionId: V('s0'),
          updatedAt: 7,
          running: true,
          projections: {
            kind: 'sequenced',
            asOfSeq: 4,
            values: { modelSelection: { lastUsed: { provider: V('codex'), model: 'sol' }, next: null } },
          },
        },
      ],
    },
    { type: 'emit', event: 'api-session/added', args: [{ sessionId: V('s2'), updatedAt: 8 }] },
  ])
  // exact-keys emit shape — the client face's parser demands it
  for (const frame of frames) assert.deepEqual(Object.keys(frame).sort(), ['args', 'event', 'type'])
})

test('T63 sessionSummaryAddedFrames: a malformed row or result synthesizes nothing the UI would misfile', () => {
  assert.deepEqual(sessionSummaryAddedFrames(undefined, SID), [])
  assert.deepEqual(sessionSummaryAddedFrames({ items: 'nope' }, SID), [])
  // mergeSessionList passes a malformed row through as-is; the frame builder
  // must not (applyMutation would file it under byId[undefined])
  assert.deepEqual(sessionSummaryAddedFrames({ items: [{}, { updatedAt: 1 }, 'row'] }, SID), [])
})

test('T63 virtualSessionIdsInWorkspaceFrames: upserts and baselines, virtual ids only', () => {
  const forwarded = [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-1', '远端一', ['s1']), workspaceId: V('w-1'), sessionIds: [V('s1'), V('s2')] } },
    { type: 'order', workspaceIds: ['ws-local', V('w-1')] },
    { type: 'archived', archivedSessionIds: [V('s3')] },
    {
      type: 'baseline',
      value: { items: [{ ...LOCAL_WS, sessionIds: ['session-l1'] }], archivedSessionIds: [], pinnedSessionIds: [] },
    },
  ]
  // archived frames carry hidden/closed ids on purpose — they are NOT group
  // membership and must not be announced; the local baseline row is not
  // virtual and its summary already exists.
  assert.deepEqual(virtualSessionIdsInWorkspaceFrames(forwarded), [V('s1'), V('s2')])
  assert.deepEqual(virtualSessionIdsInWorkspaceFrames([{ type: 'upsert', workspace: { workspaceId: V('w-9') } }]), [])
  assert.deepEqual(virtualSessionIdsInWorkspaceFrames([]), [])
})

test('unpair / revocation with a readable current session archives and hides remote sessions (except the currently open session); re-pair reveals them', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(T58_LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(T58_BASELINE).forEach(ui.apply)
  // User is viewing a local session (or settings page): all remote sessions
  // move into archivedSessionIds on unpair, hiding them from the default
  // sidebar view while keeping them in their workspace group so they never
  // become 「未分组」 strays.
  m.setCurrentSession('session-l1')
  m.setStatus('unpaired')
  const unpairedFrames = m.onStatusChanged()
  unpairedFrames.forEach(ui.apply)
  assert.deepEqual(
    ui.model.archivedSessionIds,
    ['session-l1', V('s1'), V('s2'), V('s3')],
    'all remote sessions are archived/hidden when unpaired',
  )
  assertNoStrays(ui)

  m.setStatus('none')
  const restoredFrames = m.onStatusChanged()
  restoredFrames.forEach(ui.apply)
  assert.deepEqual(ui.model.archivedSessionIds, ['session-l1'], 're-pair removes the remote sessions from archived')
})

test('T63/T65 e2e at the merger level: a hidden closed-remote session rides the forwarded frames, and the sync\'s asked-once gate covers it', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(LOCAL_BASELINE)
  // readable current session = a LOCAL one: the T58 hiding arms
  m.setCurrentSession('session-l1')
  m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', ['s1', 's2'])], archivedSessionIds: [], pinnedSessionIds: [] } })
  // the closure: the group retracts s2 — inside the grace the tombstone
  // stays in the forwarded group and nothing is archived yet
  const out = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1']) })
  assert.deepEqual(out, [w1As(['s1', 's2'])])
  assert.deepEqual(virtualSessionIdsInWorkspaceFrames(out), [V('s1'), V('s2')])
  // past the grace the poll re-judge hides: the archived frame is the whole
  // update, and the forwarded frames STILL carry the hidden id — the sync's
  // asked-once gate (T65) is what stops it re-pulling the list every frame
  advance(2_001)
  const hidden = m.setCurrentSession('session-l1')
  assert.deepEqual(hidden, [{ type: 'archived', archivedSessionIds: [V('s2')] }])
  const refresh = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1']) })
  assert.deepEqual(virtualSessionIdsInWorkspaceFrames(refresh), [V('s1'), V('s2')])
})

test('MS-3 parts(): exposes the locally observed lists and this server\'s virtualized remote contribution', () => {
  const m = merger()
  assert.deepEqual(
    m.parts(),
    {
      local: { orderIds: [], archivedIds: [], pinnedIds: [] },
      remote: { orderIds: [], archivedIds: [], pinnedIds: [], workspaces: [] },
    },
    'before anything the parts are empty',
  )

  m.onLocal(LOCAL_BASELINE)
  const beforeRemote = m.parts()
  assert.deepEqual(beforeRemote.local, { orderIds: ['ws-local'], archivedIds: [], pinnedIds: [] })
  assert.deepEqual(beforeRemote.remote.workspaces, [], 'no remote state yet')

  m.onRemote(REMOTE_BASELINE)
  const parts = m.parts()
  assert.deepEqual(parts.local, { orderIds: ['ws-local'], archivedIds: [], pinnedIds: [] })
  assert.deepEqual(parts.remote.orderIds, [V('w-1'), V('w-2')], 'shown remote workspaces in remote order, virtualized')
  assert.deepEqual(
    parts.remote.workspaces.map((workspace) => workspace.workspaceId),
    [V('w-1'), V('w-2')],
    'the forwarded workspace records, virtualized',
  )
  assert.deepEqual(parts.remote.archivedIds, [V('s2')], 'remote archived ids virtualized')
  assert.deepEqual(parts.remote.pinnedIds, [V('s3')], 'remote pinned ids virtualized')
  // The parts are snapshots: mutating them must not corrupt the merger.
  parts.remote.orderIds.push('junk')
  assert.deepEqual(m.parts().remote.orderIds, [V('w-1'), V('w-2')])
})

test('MS-3 parts(): a local-only frame keeps remote workspaces empty until carried; connected empty workspaces forward while unpaired stay withheld', () => {
  const m = merger()
  m.onLocal({ type: 'baseline', value: { items: [LOCAL_WS], archivedSessionIds: ['session-l1'], pinnedSessionIds: ['session-l1'] } })
  assert.deepEqual(m.parts().remote.orderIds, [], 'before any remote frame arrives, remote orderIds stay empty')
  assert.deepEqual(m.parts().remote.workspaces, [], 'before any remote frame arrives, remote workspaces stay empty')

  m.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', [])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.equal(m.parts().remote.orderIds.length, 1, 'connected empty workspace gets its order position')
  assert.equal(m.parts().remote.workspaces.length, 1, 'connected empty workspace is forwarded')
  assert.deepEqual(m.parts().remote.workspaces[0].sessionIds, [])

  const unpaired = merger()
  unpaired.onLocal({ type: 'baseline', value: { items: [LOCAL_WS], archivedSessionIds: [], pinnedSessionIds: [] } })
  unpaired.setStatus('unpaired')
  unpaired.onRemote({ type: 'baseline', value: { items: [remoteWorkspace('w-1', '远端一', [])], archivedSessionIds: [], pinnedSessionIds: [] } })
  assert.deepEqual(unpaired.parts().remote.orderIds, [], 'an unpaired server never-shown workspace has no order position')
  assert.deepEqual(unpaired.parts().remote.workspaces, [], 'an unpaired server never-shown workspace is withheld')
})

test('rewriteRemoteProjectionValue, virtualizeProjectionValue, virtualizeProjectionValues & mergeSessionList: fail closed when default missing and seed across all asOfSeq values', () => {
  const {
    isUnselectedModelSelection,
    rewriteRemoteProjectionValue,
    virtualizeProjectionValue,
    virtualizeModelSelectionValue,
    virtualizeProjectionValues,
    mergeSessionList,
    sessionSummaryAddedFrames,
  } = require('../lib/merge-streams.js')
  const { toVirtual } = require('../lib/virtual-id.js')
  const SID = 'a1b2c3d4'
  const remoteDefault = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'high' }
  const expectedNext = { provider: toVirtual(SID, 'deepseek'), model: 'deepseek-chat', reasoningEffort: 'high' }

  assert.equal(isUnselectedModelSelection({ lastUsed: null, next: null }), true)
  assert.equal(isUnselectedModelSelection({ lastUsed: { provider: 'codex', model: 'sol' }, next: null }), false)
  assert.equal(isUnselectedModelSelection({ lastUsed: null, next: { provider: 'codex', model: 'sol' } }), false)
  assert.equal(isUnselectedModelSelection(null), false)
  assert.equal(isUnselectedModelSelection(undefined), false)

  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', { lastUsed: null, next: null }, SID, remoteDefault),
    { kind: 'value', value: { lastUsed: null, next: expectedNext } },
  )
  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', { lastUsed: null, next: null }, SID, undefined),
    { kind: 'omit' },
  )
  assert.deepEqual(
    rewriteRemoteProjectionValue('modelSelection', { lastUsed: { provider: 'codex', model: 'sol' }, next: null }, SID, undefined),
    { kind: 'value', value: { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null } },
  )
  assert.equal(
    virtualizeProjectionValue('modelSelection', { lastUsed: null, next: null }, SID, undefined),
    undefined,
    'virtualizeProjectionValue must never silently pass through raw { lastUsed: null, next: null } without a default',
  )
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      virtualizeProjectionValues({ modelSelection: { lastUsed: null, next: null }, title: 'T' }, SID, undefined),
      'modelSelection',
    ),
    false,
  )

  assert.deepEqual(
    virtualizeModelSelectionValue({ lastUsed: null, next: null }, SID, remoteDefault),
    { lastUsed: null, next: expectedNext },
  )
  assert.deepEqual(
    virtualizeModelSelectionValue({ lastUsed: null, next: null }, SID, undefined),
    { lastUsed: null, next: null },
  )
  assert.deepEqual(
    virtualizeModelSelectionValue({ lastUsed: null, next: { provider: 'codex', model: 'sol' } }, SID, remoteDefault),
    { lastUsed: null, next: { provider: toVirtual(SID, 'codex'), model: 'sol' } },
  )
  assert.deepEqual(
    virtualizeModelSelectionValue({ lastUsed: { provider: 'codex', model: 'sol' }, next: null }, SID, remoteDefault),
    { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null },
  )

  assert.deepEqual(
    virtualizeProjectionValues({ modelSelection: { lastUsed: null, next: null }, title: 't' }, SID, undefined),
    { title: 't' },
  )
  assert.deepEqual(
    virtualizeProjectionValues({ modelSelection: { lastUsed: null, next: null }, title: 't' }, SID, remoteDefault),
    { modelSelection: { lastUsed: null, next: expectedNext }, title: 't' },
  )
  assert.deepEqual(
    virtualizeProjectionValues(
      { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null }, title: 't' },
      SID,
      undefined,
    ),
    { modelSelection: { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null }, title: 't' },
  )

  const listPayload = {
    items: [
      { sessionId: 's-seq-blank', updatedAt: 4, projections: { kind: 'sequenced', asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } } },
      { sessionId: 's-seq-zero', updatedAt: 3, projections: { kind: 'sequenced', asOfSeq: 0, values: { agentPreset: 'default', modelSelection: { lastUsed: null, next: null } } } },
      { sessionId: 's-settled', updatedAt: 2, projections: { kind: 'sequenced', asOfSeq: 5, values: { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null } } } },
      { sessionId: 's-legacy-unselected', updatedAt: 1, blank: false, projectionValues: { modelSelection: { lastUsed: null, next: null } } },
    ],
  }
  const merged = mergeSessionList({ items: [] }, listPayload, SID, remoteDefault)
  assert.deepEqual(merged.items[0].projections.values.modelSelection, { lastUsed: null, next: expectedNext })
  assert.equal(merged.items[0].projections.kind, 'cached')
  assert.deepEqual(merged.items[1].projections.values.modelSelection, { lastUsed: null, next: expectedNext })
  assert.equal(merged.items[1].projections.kind, 'cached')
  assert.deepEqual(merged.items[2].projections.values.modelSelection, { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null })
  assert.equal(merged.items[2].projections.kind, 'sequenced')
  assert.deepEqual(merged.items[3].projectionValues.modelSelection, { lastUsed: null, next: expectedNext })

  const mergedNoDefault = mergeSessionList({ items: [] }, listPayload, SID, undefined)
  assert.equal('modelSelection' in mergedNoDefault.items[0].projections.values, false)
  assert.equal('modelSelection' in mergedNoDefault.items[1].projections.values, false)
  assert.deepEqual(mergedNoDefault.items[2].projections.values.modelSelection, { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null })
  assert.equal('modelSelection' in mergedNoDefault.items[3].projectionValues, false)

  const summaryFrames = sessionSummaryAddedFrames(listPayload, SID, undefined)
  assert.equal('modelSelection' in summaryFrames[1].args[0].projections.values, false)
  assert.deepEqual(summaryFrames[2].args[0].projections.values.modelSelection, { lastUsed: { provider: toVirtual(SID, 'codex'), model: 'sol' }, next: null })
})

test('createControlMerger: getRemoteDefault seeds unselected modelSelection on baseline and live projection frames and omits fail-closed when unavailable', () => {
  const remoteDefault = { provider: 'remote-openai', model: 'gpt-remote', reasoningEffort: 'high' }
  const expectedNext = { provider: V('remote-openai'), model: 'gpt-remote', reasoningEffort: 'high' }
  let activeDefault = remoteDefault
  const m = createControlMerger({
    serverId: SID,
    serverName: 'Remote',
    getRemoteDefault: () => activeDefault,
  })
  m.onLocal({ type: 'baseline', value: { projections: {} } })

  const baselineSeeded = m.onRemote({
    type: 'baseline',
    value: {
      projections: {
        's-preset-0': { asOfSeq: 0, values: { title: 'Blank', modelSelection: { lastUsed: null, next: null } } },
        's-settled': { asOfSeq: 4, values: { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null } } },
      },
    },
  })
  assert.deepEqual(
    baselineSeeded.find((f) => f.sessionId === V('s-preset-0') && f.key === 'modelSelection')?.value,
    { lastUsed: null, next: expectedNext },
  )
  assert.deepEqual(
    baselineSeeded.find((f) => f.sessionId === V('s-settled') && f.key === 'modelSelection')?.value,
    { lastUsed: { provider: V('codex'), model: 'sol' }, next: null },
  )

  const liveSeeded = m.onRemote({
    type: 'projection',
    sessionId: 's-live-1',
    seq: 0,
    changes: [
      { key: 'title', val: 'Fresh' },
      { key: 'modelSelection', val: { lastUsed: null, next: null } },
    ],
  })
  assert.deepEqual(
    liveSeeded.find((f) => f.key === 'modelSelection')?.value,
    { lastUsed: null, next: expectedNext },
  )

  activeDefault = undefined
  const baselineOmitted = m.onRemote({
    type: 'baseline',
    value: {
      projections: {
        's-no-default': { asOfSeq: 0, values: { title: 'StillHere', modelSelection: { lastUsed: null, next: null } } },
        's-settled-2': { asOfSeq: 4, values: { modelSelection: { lastUsed: { provider: 'codex', model: 'sol' }, next: null } } },
      },
    },
  })
  assert.equal(baselineOmitted.some((f) => f.sessionId === V('s-no-default') && f.key === 'modelSelection'), false)
  assert.equal(baselineOmitted.some((f) => f.sessionId === V('s-no-default') && f.key === 'title'), true)
  assert.deepEqual(
    baselineOmitted.find((f) => f.sessionId === V('s-settled-2') && f.key === 'modelSelection')?.value,
    { lastUsed: { provider: V('codex'), model: 'sol' }, next: null },
  )

  const liveOmitted = m.onRemote({
    type: 'projection',
    sessionId: 's-live-2',
    seq: 1,
    changes: [
      { key: 'title', val: 'Kept' },
      { key: 'modelSelection', val: { lastUsed: null, next: null } },
    ],
  })
  assert.deepEqual(liveOmitted.map((f) => f.key), ['title'])
})

test('MS-3 localWorkspaceLists(): reads the cumulative local lists one workspace/follow frame observes', () => {
  const empty = { orderIds: [], archivedIds: [], pinnedIds: [] }
  const baseline = localWorkspaceLists(
    { type: 'baseline', value: { items: [{ workspaceId: 'a' }, 'b'], archivedSessionIds: ['x'], pinnedSessionIds: ['y'] } },
    empty,
  )
  assert.deepEqual(baseline, { orderIds: ['a', 'b'], archivedIds: ['x'], pinnedIds: ['y'] }, 'a baseline replaces all three lists')

  const afterOrder = localWorkspaceLists({ type: 'order', workspaceIds: ['c'] }, baseline)
  assert.deepEqual(afterOrder, { orderIds: ['c'], archivedIds: ['x'], pinnedIds: ['y'] }, 'an order frame replaces the order only')

  const afterArchived = localWorkspaceLists({ type: 'archived', archivedSessionIds: ['z'] }, afterOrder)
  assert.deepEqual(afterArchived, { orderIds: ['c'], archivedIds: ['z'], pinnedIds: ['y'] })

  const afterPinned = localWorkspaceLists({ type: 'pinned', pinnedSessionIds: ['w'] }, afterArchived)
  assert.deepEqual(afterPinned, { orderIds: ['c'], archivedIds: ['z'], pinnedIds: ['w'] })

  assert.deepEqual(localWorkspaceLists({ type: 'upsert', workspace: {} }, afterPinned), afterPinned, 'other frames observe nothing')
  assert.deepEqual(localWorkspaceLists('junk', empty), empty, 'malformed frames observe nothing')
})

test('MS-3 composeMergedWorkspaceFrames(): remotes first in the given order, then local', () => {
  const local = { orderIds: ['ws-local'], archivedIds: ['l-arch'], pinnedIds: ['l-pin'] }
  const serverA = {
    orderIds: [toVirtual('aaa11111', 'w-a')],
    archivedIds: [toVirtual('aaa11111', 'sa'), toVirtual('aaa11111', 'shared')],
    pinnedIds: [toVirtual('aaa11111', 'pa')],
    workspaces: [{ workspaceId: toVirtual('aaa11111', 'w-a'), title: 'A · 工作区' }],
  }
  const serverB = {
    orderIds: [toVirtual('bbb22222', 'w-b')],
    archivedIds: [toVirtual('bbb22222', 'shared')],
    pinnedIds: [toVirtual('bbb22222', 'pb')],
    workspaces: [{ workspaceId: toVirtual('bbb22222', 'w-b'), title: 'B · 工作区' }],
  }

  const composed = composeMergedWorkspaceFrames(local, [serverA, serverB])
  assert.deepEqual(composed.order, { type: 'order', workspaceIds: [toVirtual('aaa11111', 'w-a'), toVirtual('bbb22222', 'w-b'), 'ws-local'] })
  assert.deepEqual(
    composed.archived,
    { type: 'archived', archivedSessionIds: ['l-arch', toVirtual('aaa11111', 'sa'), toVirtual('aaa11111', 'shared'), toVirtual('bbb22222', 'shared')] },
    'the archived set is deduplicated in local + slot order',
  )
  assert.deepEqual(
    composed.pinned,
    { type: 'pinned', pinnedSessionIds: ['l-pin', toVirtual('aaa11111', 'pa'), toVirtual('bbb22222', 'pb')] },
    'the pinned list is local + slots in order',
  )
  assert.deepEqual(composed.workspaces, [serverA.workspaces[0], serverB.workspaces[0]], 'workspaces flatten in slot order')

  const empty = composeMergedWorkspaceFrames(local, [])
  assert.deepEqual(empty.order, { type: 'order', workspaceIds: ['ws-local'] }, 'no remotes: local only')
  assert.deepEqual(empty.archived, { type: 'archived', archivedSessionIds: ['l-arch'] })
  assert.deepEqual(empty.pinned, { type: 'pinned', pinnedSessionIds: ['l-pin'] })
  assert.deepEqual(empty.workspaces, [])
})

test('API-5 createForgeStatesMerger(): holds until local baseline, folds remote baselines as changed, and re-baselines on prune/disconnect', () => {
  const m = createForgeStatesMerger()
  const r1 = { url: 'https://github.com/org/repo/pull/1', status: 'open' }
  const r2 = { url: 'https://github.com/org/repo/pull/2', status: 'open' }
  const r3 = { url: 'https://github.com/org/repo/pull/3', status: 'merged' }
  const l1 = { url: 'https://github.com/org/repo/pull/10', status: 'open' }
  const lOverride = { url: 'https://github.com/org/repo/pull/1', status: 'local-wins' }

  // Remote before local is cached silently until local baseline arrives
  assert.deepEqual(m.onRemote('srv-1', { type: 'baseline', states: [r1] }), [])
  assert.deepEqual(m.onLocal({ type: 'changed', states: [l1] }), [], 'changed before local baseline ignored')

  // First local baseline composes cached remote + local (local wins on URL collision)
  const initOut = m.onLocal({ type: 'baseline', states: [l1, lOverride] })
  assert.equal(initOut.length, 1)
  assert.equal(initOut[0].type, 'baseline')
  assert.deepEqual(initOut[0].states, [lOverride, l1])

  // Non-shrinking remote baseline from another server turns into changed
  assert.deepEqual(m.onRemote('srv-2', { type: 'baseline', states: [r3] }), [
    { type: 'changed', states: [r3] },
  ])

  // Expanding baseline on srv-1 turns into changed, suppressing local-owned PR URL
  assert.deepEqual(m.onRemote('srv-1', { type: 'baseline', states: [r1, r2] }), [
    { type: 'changed', states: [r2] },
  ])

  // Shrinking baseline on srv-1 re-baselines with srv-2 + local preserved (composedStates map order)
  const prunedOut = m.onRemote('srv-1', { type: 'baseline', states: [r2] })
  assert.equal(prunedOut.length, 1)
  assert.equal(prunedOut[0].type, 'baseline')
  assert.deepEqual(prunedOut[0].states, [r2, r3, l1, lOverride])

  // srv-1 gone evicts srv-1 only and preserves srv-2 + local
  const goneOut = m.onRemoteGone('srv-1')
  assert.deepEqual(goneOut, [{ type: 'baseline', states: [r3, l1, lOverride] }])
  assert.deepEqual(m.onRemoteGone('srv-1'), [], 'second onRemoteGone is no-op')
})

test('API-6 mergeSessionSearch, mergeAgentPresetRosters & agentPreset projection virtualization', () => {
  const searched = mergeSessionSearch(
    { items: [{ sessionId: 'l1', title: 'Local' }], hasMore: false },
    { items: [{ sessionId: 's1', title: 'Remote' }, { bad: true }], hasMore: true },
    SID,
  )
  assert.deepEqual(searched, {
    items: [
      { sessionId: 'l1', title: 'Local' },
      { sessionId: V('s1'), title: 'Remote' },
    ],
    hasMore: true,
  })

  assert.equal(resolveRemotePresetName('standard', undefined, NAME, 'zh'), `[${NAME}] 传统模式`)
  assert.equal(resolveRemotePresetName('standard', undefined, NAME, 'en'), `[${NAME}] Legacy mode`)
  assert.equal(resolveRemotePresetName('ptc', undefined, NAME, 'zh'), `[${NAME}] 智能体模式`)
  assert.equal(resolveRemotePresetName('ptc', undefined, NAME, 'en'), `[${NAME}] Agent Mode`)
  assert.equal(resolveRemotePresetName('cordis', undefined, NAME, 'zh'), `[${NAME}] 创造模式`)
  assert.equal(resolveRemotePresetName('cordis', undefined, NAME, 'en'), `[${NAME}] Creator mode`)
  assert.equal(resolveRemotePresetName('custom', 'SpecWriter', NAME, 'en'), `[${NAME}] SpecWriter`)

  const mergedPresets = mergeAgentPresetRosters(
    { presets: [{ id: 'standard', isDefault: true }] },
    { presets: [{ id: 'standard', isDefault: true }, { id: 'ptc', isDefault: false }, { id: 'custom', name: '审计' }] },
    { serverId: SID, serverName: NAME },
    'zh',
  )
  assert.deepEqual(mergedPresets, {
    presets: [
      { id: 'standard', isDefault: true },
      { id: V('standard'), name: `[${NAME}] 传统模式`, isDefault: false },
      { id: V('ptc'), name: `[${NAME}] 智能体模式`, isDefault: false },
      { id: V('custom'), name: `[${NAME}] 审计`, isDefault: false },
    ],
  })
  assert.equal(Object.hasOwn(mergedPresets, 'unavailable'), false)

  const localWithUnavailable = {
    presets: [{ id: 'standard', isDefault: true }],
    unavailable: {
      broken: { id: 'broken', name: 'Local broken', reason: 'missing-model' },
    },
  }
  const mergedBothUnavailable = mergeAgentPresetRosters(
    localWithUnavailable,
    {
      presets: [{ id: 'ptc', isDefault: false }],
      unavailable: {
        ptc: { reason: 'disabled' },
        alias: { id: 'standard', name: '', reason: 'syntax-error' },
        named: { id: 'named', name: 'Audit', reason: 'missing-tool' },
        '': { id: 'empty-key', reason: 'ignored' },
        badNull: null,
        badArr: ['nope'],
      },
    },
    { serverId: SID, serverName: NAME },
    'en',
  )
  assert.deepEqual(mergedBothUnavailable, {
    presets: [
      { id: 'standard', isDefault: true },
      { id: V('ptc'), name: `[${NAME}] Agent Mode`, isDefault: false },
    ],
    unavailable: {
      broken: { id: 'broken', name: 'Local broken', reason: 'missing-model' },
      [V('ptc')]: { id: V('ptc'), name: `[${NAME}] Agent Mode`, reason: 'disabled' },
      [V('alias')]: { id: V('standard'), name: `[${NAME}] Legacy mode`, reason: 'syntax-error' },
      [V('named')]: { id: V('named'), name: `[${NAME}] Audit`, reason: 'missing-tool' },
    },
  })
  assert.deepEqual(Object.keys(localWithUnavailable.unavailable), ['broken'])

  const mergedLocalOnlyUnavailable = mergeAgentPresetRosters(
    localWithUnavailable,
    { presets: [{ id: 'ptc', isDefault: false }] },
    { serverId: SID, serverName: NAME },
    'zh',
  )
  assert.deepEqual(mergedLocalOnlyUnavailable, {
    presets: [
      { id: 'standard', isDefault: true },
      { id: V('ptc'), name: `[${NAME}] 智能体模式`, isDefault: false },
    ],
    unavailable: {
      broken: { id: 'broken', name: 'Local broken', reason: 'missing-model' },
    },
  })

  const mergedRemoteOnlyUnavailable = mergeAgentPresetRosters(
    { presets: [{ id: 'standard', isDefault: true }] },
    {
      presets: [],
      unavailable: {
        ptc: { id: 'ptc', reason: 'missing-provider' },
      },
    },
    { serverId: SID, serverName: NAME },
    'zh',
  )
  assert.deepEqual(mergedRemoteOnlyUnavailable, {
    presets: [{ id: 'standard', isDefault: true }],
    unavailable: {
      [V('ptc')]: { id: V('ptc'), name: `[${NAME}] 智能体模式`, reason: 'missing-provider' },
    },
  })

  const localPre041 = { presets: [{ id: 'standard', isDefault: true }] }
  const mergedMalformedUnavailable = mergeAgentPresetRosters(
    localPre041,
    {
      presets: [],
      unavailable: {
        '': { id: 'ignored' },
        badString: 'invalid',
        badNull: null,
      },
    },
    { serverId: SID, serverName: NAME },
    'zh',
  )
  assert.equal(mergedMalformedUnavailable, localPre041)
  assert.equal(Object.hasOwn(mergedMalformedUnavailable, 'unavailable'), false)

  assert.equal(virtualizeProjectionValue('agentPreset', 'ptc', SID), V('ptc'))
  assert.equal(virtualizeProjectionValue('agentPreset', '', SID), '')
  assert.deepEqual(virtualizeProjectionValue('sideConversations', ['side-1', 'side-2', ''], SID), [V('side-1'), V('side-2'), ''])
  assert.deepEqual(
    virtualizeProjectionValue('workingDirectoryEnvironment', { id: 'ssh-prod', cwd: '/srv/app' }, SID),
    { id: V('ssh-prod'), cwd: '/srv/app' },
  )
  assert.equal(virtualizeProjectionValue('workingDirectoryEnvironment', null, SID), null)
  assert.deepEqual(
    virtualizeProjectionValue('workingDirectoryHost', { id: 'ssh-prod', cwd: '/srv/app' }, SID),
    { id: V('ssh-prod'), cwd: '/srv/app' },
  )
  assert.equal(virtualizeProjectionValue('workingDirectoryHost', null, SID), null)
  assert.deepEqual(
    virtualizeProjectionValues({ workingDirectoryHost: { id: 'ssh-prod', cwd: '/srv/app' } }, SID),
    { workingDirectoryHost: { id: V('ssh-prod'), cwd: '/srv/app' } },
  )
})

test('virtualizeProjectionValues and control merger mirror forgeWorktree <-> sessionWorktree without overwriting real keys', () => {
  const wt = {
    path: '/srv/wt/feat',
    branch: 'feat',
    from: 'refs/heads/main',
    baseCommit: 'abcdef1234',
    repositoryRoot: '/srv/repo',
  }
  const from04 = virtualizeProjectionValues({ sessionWorktree: wt }, SID)
  assert.deepEqual(from04, { sessionWorktree: wt, forgeWorktree: wt })

  const from03 = virtualizeProjectionValues({ forgeWorktree: wt }, SID)
  assert.deepEqual(from03, { forgeWorktree: wt, sessionWorktree: wt })

  // Authoritative null on sibling key must not be overwritten
  const preserved = virtualizeProjectionValues({ sessionWorktree: wt, forgeWorktree: null }, SID)
  assert.deepEqual(preserved, { sessionWorktree: wt, forgeWorktree: null })

  const merger = createControlMerger({ serverId: SID, serverName: 'Server' })
  merger.onLocal({ type: 'baseline', value: { projections: {} } })
  const baseline = merger.onRemote({
    type: 'baseline',
    value: { projections: { 's-1': { asOfSeq: 4, values: { sessionWorktree: wt } } } },
  })
  assert.deepEqual(baseline, [
    { type: 'projection', sessionId: V('s-1'), key: 'sessionWorktree', value: wt, seq: 4, changes: [{ key: 'sessionWorktree', val: wt }] },
    { type: 'projection', sessionId: V('s-1'), key: 'forgeWorktree', value: wt, seq: 4, changes: [{ key: 'forgeWorktree', val: wt }] },
  ])
  const delta = merger.onRemote({
    type: 'projection',
    sessionId: 's-1b',
    key: 'forgeWorktree',
    value: wt,
    seq: 5,
  })
  assert.deepEqual(delta, [
    { type: 'projection', sessionId: V('s-1b'), key: 'forgeWorktree', value: wt, seq: 5, changes: [{ key: 'forgeWorktree', val: wt }] },
    { type: 'projection', sessionId: V('s-1b'), key: 'sessionWorktree', value: wt, seq: 5, changes: [{ key: 'sessionWorktree', val: wt }] },
  ])

  // R3: baseline declaring both keys (including authoritative null) prevents later single-key delta from overwriting it
  const m2 = createControlMerger({ serverId: SID, serverName: 'Server' })
  m2.onLocal({ type: 'baseline', value: { projections: {} } })
  const baseBoth = m2.onRemote({
    type: 'baseline',
    value: { projections: { 's-2': { asOfSeq: 4, values: { sessionWorktree: wt, forgeWorktree: null } } } },
  })
  assert.deepEqual(baseBoth, [
    { type: 'projection', sessionId: V('s-2'), key: 'sessionWorktree', value: wt, seq: 4, changes: [{ key: 'sessionWorktree', val: wt }] },
    { type: 'projection', sessionId: V('s-2'), key: 'forgeWorktree', value: null, seq: 4, changes: [{ key: 'forgeWorktree', val: null }] },
  ])
  const wtB = { ...wt, branch: 'feat-b' }
  const deltaAfterBoth = m2.onRemote({
    type: 'projection',
    sessionId: 's-2',
    key: 'sessionWorktree',
    value: wtB,
    seq: 5,
  })
  assert.deepEqual(deltaAfterBoth, [
    { type: 'projection', sessionId: V('s-2'), key: 'sessionWorktree', value: wtB, seq: 5, changes: [{ key: 'sessionWorktree', val: wtB }] },
  ])

  // Batched projection frame carrying both keys at the same seq emits no conflicting mirror frames
  const m3 = createControlMerger({ serverId: SID, serverName: 'Server' })
  m3.onLocal({ type: 'baseline', value: { projections: {} } })
  const batched = m3.onRemote({
    type: 'projection',
    sessionId: 's-3',
    seq: 6,
    changes: [
      { key: 'sessionWorktree', val: wt },
      { key: 'forgeWorktree', val: null },
    ],
  })
  assert.deepEqual(batched, [
    { type: 'projection', sessionId: V('s-3'), key: 'sessionWorktree', value: wt, seq: 6, changes: [{ key: 'sessionWorktree', val: wt }] },
    { type: 'projection', sessionId: V('s-3'), key: 'forgeWorktree', value: null, seq: 6, changes: [{ key: 'forgeWorktree', val: null }] },
  ])
  // Simulate upstream ProjectionValueStore (seq <= row.seq drops same-seq duplicates)
  const store = new Map()
  for (const frame of batched) {
    const prev = store.get(frame.key)
    if (prev !== undefined && frame.seq <= prev.seq) continue
    store.set(frame.key, { seq: frame.seq, value: frame.value })
  }
  assert.deepEqual(store.get('sessionWorktree'), { seq: 6, value: wt })
  assert.deepEqual(store.get('forgeWorktree'), { seq: 6, value: null })

  // T4: same-server rename (retarget with same serverId) keeps nativeKeysBySession
  m2.retarget({ serverId: SID, serverName: 'Renamed Server' })
  const deltaAfterRename = m2.onRemote({
    type: 'projection',
    sessionId: 's-2',
    key: 'sessionWorktree',
    value: wtB,
    seq: 6,
  })
  assert.deepEqual(deltaAfterRename, [
    { type: 'projection', sessionId: V('s-2'), key: 'sessionWorktree', value: wtB, seq: 6, changes: [{ key: 'sessionWorktree', val: wtB }] },
  ])

  // T4: new authoritative baseline (e.g. 0.3 -> 0.4 upgrade reconnect) rebuilds nativeKeysBySession
  const newBaseline = m2.onRemote({
    type: 'baseline',
    value: { projections: { 's-2': { asOfSeq: 7, values: { sessionWorktree: wt } } } },
  })
  assert.deepEqual(newBaseline, [
    { type: 'projection', sessionId: V('s-2'), key: 'sessionWorktree', value: wt, seq: 7, changes: [{ key: 'sessionWorktree', val: wt }] },
    { type: 'projection', sessionId: V('s-2'), key: 'forgeWorktree', value: wt, seq: 7, changes: [{ key: 'forgeWorktree', val: wt }] },
  ])
  const deltaAfterUpgrade = m2.onRemote({
    type: 'projection',
    sessionId: 's-2',
    key: 'sessionWorktree',
    value: wtB,
    seq: 8,
  })
  assert.deepEqual(deltaAfterUpgrade, [
    { type: 'projection', sessionId: V('s-2'), key: 'sessionWorktree', value: wtB, seq: 8, changes: [{ key: 'sessionWorktree', val: wtB }] },
    { type: 'projection', sessionId: V('s-2'), key: 'forgeWorktree', value: wtB, seq: 8, changes: [{ key: 'forgeWorktree', val: wtB }] },
  ])

  // Cross-server retarget clears native key tracking (seed both native keys first to prove clearing is non-vacuous)
  m2.onRemote({
    type: 'baseline',
    value: { projections: { 's-2': { asOfSeq: 9, values: { sessionWorktree: wt, forgeWorktree: null } } } },
  })
  assert.equal(
    m2.onRemote({ type: 'projection', sessionId: 's-2', key: 'sessionWorktree', value: wtB, seq: 10 }).length,
    1,
    'both native keys active before cross-server retarget',
  )
  m2.retarget({ serverId: 'deadbeef', serverName: 'Other' })
  const afterCrossRetarget = m2.onRemote({
    type: 'projection',
    sessionId: 's-2',
    key: 'sessionWorktree',
    value: wt,
    seq: 1,
  })
  assert.equal(afterCrossRetarget.length, 2)

  // onRemoteGone clears native key tracking (seed both native keys first to prove clearing is non-vacuous)
  m2.onRemote({
    type: 'baseline',
    value: { projections: { 's-2': { asOfSeq: 11, values: { sessionWorktree: wt, forgeWorktree: null } } } },
  })
  assert.equal(
    m2.onRemote({ type: 'projection', sessionId: 's-2', key: 'sessionWorktree', value: wtB, seq: 12 }).length,
    1,
    'both native keys active before onRemoteGone',
  )
  m2.onRemoteGone()
  const afterGone = m2.onRemote({
    type: 'projection',
    sessionId: 's-2',
    key: 'sessionWorktree',
    value: wt,
    seq: 1,
  })
  assert.equal(afterGone.length, 2)
})

test('D23-5 createSessionStatusMerger(): holds until local baseline, virtualizes per server, re-baselines on shrink or removeServer', () => {
  const m = createSessionStatusMerger()
  const rec = (sessionId, completedTurn = 1, readTurn = 0, manualUnread = false) => ({
    sessionId,
    completedTurn,
    failed: false,
    readTurn,
    manualUnread,
  })

  const l1 = rec('l-1', 2, 1)
  const l2 = rec('l-2', 3, 3)
  const r1 = rec('s-1', 4, 2)
  const r2 = rec('s-2', 5, 0, true)
  const r3 = rec('s-1', 1, 0) // Same raw id on srv-2 must not collide with srv-1 or local

  // Remote frames and local changed before local baseline are held/ignored safely
  assert.deepEqual(m.onRemote('srv-1', { type: 'baseline', items: [r1] }), [])
  assert.deepEqual(m.onLocal({ type: 'changed', state: l2 }), [])

  // First local baseline composes local + cached virtual remote items
  assert.deepEqual(m.onLocal({ type: 'baseline', items: [l1] }), [
    {
      type: 'baseline',
      items: [l1, { ...r1, sessionId: toVirtual('srv-1', 's-1') }],
    },
  ])

  // Local changed passes through unchanged
  assert.deepEqual(m.onLocal({ type: 'changed', state: l2 }), [{ type: 'changed', state: l2 }])

  // Second server baseline emits virtualized changed frames (never raw baseline)
  assert.deepEqual(m.onRemote('srv-2', { type: 'baseline', items: [r3] }), [
    { type: 'changed', state: { ...r3, sessionId: toVirtual('srv-2', 's-1') } },
  ])

  // Expanding baseline on srv-1 emits virtualized changed frames
  assert.deepEqual(m.onRemote('srv-1', { type: 'baseline', items: [r1, r2] }), [
    { type: 'changed', state: { ...r1, sessionId: toVirtual('srv-1', 's-1') } },
    { type: 'changed', state: { ...r2, sessionId: toVirtual('srv-1', 's-2') } },
  ])

  // Remote changed virtualizes sessionId
  const r2Updated = rec('s-2', 5, 5, false)
  assert.deepEqual(m.onRemote('srv-1', { type: 'changed', state: r2Updated }), [
    { type: 'changed', state: { ...r2Updated, sessionId: toVirtual('srv-1', 's-2') } },
  ])

  // Shrinking baseline on srv-1 (s-1 removed/unshared) emits composed baseline keeping local + srv-2 + r2Updated
  assert.deepEqual(m.onRemote('srv-1', { type: 'baseline', items: [r2Updated] }), [
    {
      type: 'baseline',
      items: [
        l1,
        l2,
        { ...r2Updated, sessionId: toVirtual('srv-1', 's-2') },
        { ...r3, sessionId: toVirtual('srv-2', 's-1') },
      ],
    },
  ])

  // removeServer('srv-1') clears srv-1 only and keeps local + srv-2
  assert.deepEqual(m.removeServer('srv-1'), [
    {
      type: 'baseline',
      items: [
        l1,
        l2,
        { ...r3, sessionId: toVirtual('srv-2', 's-1') },
      ],
    },
  ])
  assert.deepEqual(m.removeServer('srv-1'), [], 'second removeServer is no-op')
})

test('workspace remove and omitted baseline bump only the removed workspace id so re-addition revives in UI model', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)

  // Partial baseline omits w-1 while keeping w-2 intact.
  m.onRemote({
    type: 'baseline',
    value: { items: [remoteWorkspace('w-2', '远端二', ['s3'])], archivedSessionIds: [], pinnedSessionIds: [] },
  }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-2')},ws-local`)

  // When w-1 returns, it gets a fresh virtual id while w-2 stays unmoved.
  m.onRemote({
    type: 'baseline',
    value: { items: [remoteWorkspace('w-1', '远端一', ['s1']), remoteWorkspace('w-2', '远端二', ['s3'])], archivedSessionIds: [], pinnedSessionIds: [] },
  }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('#1~w-1')},${V('w-2')},ws-local`)

  // Explicit remove followed by upsert also revives under the next per-workspace epoch.
  m.onRemote({ type: 'remove', workspaceId: 'w-1' }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-2')},ws-local`)
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一回来', ['s9']) }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-2')},${V('#2~w-1')},ws-local`)
})

test('malformed remote baseline without value.items array is dropped instead of wiping shown workspaces', () => {
  const diagnostics = []
  const m = createWorkspaceMerger({ serverId: SID, serverName: NAME, onDiagnostic: (msg) => diagnostics.push(msg) })
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)

  assert.deepEqual(m.onRemote({ type: 'baseline' }), [])
  assert.deepEqual(m.onRemote({ type: 'baseline', value: { items: null, archivedSessionIds: [], pinnedSessionIds: [] } }), [])
  assert.deepEqual(m.onRemote({ type: 'baseline', value: { items: 'bad' } }), [])
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)
  assert.equal(diagnostics.length, 3)
})

test('local replace frame merges active remote workspaces, archived, and pinned ids', () => {
  const m = merger()
  const ui = createUiModel()
  m.onLocal(LOCAL_BASELINE).forEach(ui.apply)
  m.onRemote(REMOTE_BASELINE).forEach(ui.apply)
  m.onLocal({
    type: 'replace',
    value: {
      items: [{ workspaceId: 'ws-local', title: '本地', sessionIds: ['l1'] }],
      archivedSessionIds: ['l-arch'],
      pinnedSessionIds: ['l-pin'],
    },
  }).forEach(ui.apply)
  assert.equal(ui.ids(), `${V('w-1')},${V('w-2')},ws-local`)
  assert.deepEqual(ui.model.archivedSessionIds, ['l-arch', V('s2')])
  assert.deepEqual(ui.model.pinnedSessionIds, ['l-pin', V('s3')])
})

test('workspace merger: cross-workspace migration in upsert and baseline drops old tombstones regardless of order', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote({
    type: 'baseline',
    value: {
      items: [
        remoteWorkspace('w-1', '远端一', ['s1', 's2', 's3']),
        remoteWorkspace('w-2', '远端二', ['s4']),
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  m.setCurrentSession('session-l1')

  // Close s3 then s1 (reverse order): tombstones must still follow sessionHome insertion order [s1, s3].
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1', 's2']) })
  const afterSecondClose = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(afterSecondClose[0].workspace.sessionIds, [V('s2'), V('s1'), V('s3')])
  assert.equal(m.hasPendingHide, true)

  // Hide both tombstones after grace, then revive s1 into w-2 (cross-workspace tombstone revival).
  advance(2_001)
  assert.deepEqual(m.setCurrentSession('session-l1'), [
    { type: 'archived', archivedSessionIds: [V('s1'), V('s3')] },
  ])
  assert.equal(m.hasPendingHide, false)

  const migrated = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-2', '远端二', ['s4', 's1']) })
  assert.deepEqual(migrated, [
    { type: 'upsert', workspace: { ...remoteWorkspace('w-2', '远端二', ['s4', 's1']), workspaceId: V('w-2'), title: `${NAME} · 远端二`, sessionIds: [V('s4'), V('s1')] } },
    { type: 'archived', archivedSessionIds: [V('s3')] },
  ])
  // Refreshing w-1 no longer carries s1 as a tombstone, only s3.
  const w1Refresh = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(w1Refresh[0].workspace.sessionIds, [V('s2'), V('s3')])

  // Single-baseline live migration where destination w-2 appears BEFORE source w-1:
  // s2 moves from w-1 to w-2 and must not become a tombstone of w-1.
  const baselineMigrated = m.onRemote({
    type: 'baseline',
    value: {
      items: [
        remoteWorkspace('w-2', '远端二', ['s4', 's1', 's2']),
        remoteWorkspace('w-1', '远端一', []),
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const w2Out = baselineMigrated.find((f) => f.type === 'upsert' && f.workspace.workspaceId === V('w-2'))
  const w1Out = baselineMigrated.find((f) => f.type === 'upsert' && f.workspace.workspaceId === V('w-1'))
  assert.deepEqual(w2Out.workspace.sessionIds, [V('s4'), V('s1'), V('s2')])
  assert.deepEqual(w1Out.workspace.sessionIds, [V('s3')])
  assert.equal(m.hasPendingHide, false)
})

test('workspace merger: disconnect hiding and reconnect recovery track hasPendingHide accurately after workspace remove', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote({
    type: 'baseline',
    value: {
      items: [
        remoteWorkspace('w-1', '远端一', ['s1', 's2']),
        remoteWorkspace('w-2', '远端二', ['s3']),
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  m.setCurrentSession(V('s3'))

  // Tombstone and hide s1, then remove w-1 so s1 is purged from hiddenSessions.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  advance(2_001)
  m.setCurrentSession(V('s3'))
  m.onRemote({ type: 'remove', workspaceId: 'w-1' })
  assert.equal(m.hasPendingHide, false)

  // Unpair while viewing s3: s3 stays visible so hasPendingHide must be true until navigating away.
  m.setStatus('unpaired')
  m.onStatusChanged()
  assert.equal(m.hasPendingHide, true, 'active remote session s3 is still unhidden while unpaired')

  // Navigating away hides s3 as well, clearing hasPendingHide (s1 was purged on w-1 remove).
  const hidS3 = m.setCurrentSession('session-l1')
  assert.deepEqual(hidS3, [{ type: 'archived', archivedSessionIds: [V('s3')] }])
  assert.equal(m.hasPendingHide, false)

  // Reconnecting reveals live s3 and leaves no zombie s1 archived.
  m.setStatus('none')
  const restored = m.onStatusChanged()
  const archivedFrame = restored.find((f) => f.type === 'archived')
  assert.deepEqual(archivedFrame, { type: 'archived', archivedSessionIds: [] })
  assert.equal(m.hasPendingHide, false)
})

test('workspace merger: onRemote baseline batches multi-workspace removal into one onKnownSessions report', () => {
  const { m, reports } = recordingMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote({
    type: 'baseline',
    value: {
      items: [
        remoteWorkspace('w-1', '远端一', ['s1', 's2']),
        remoteWorkspace('w-2', '远端二', ['s3']),
        remoteWorkspace('w-3', '远端三', ['s4', 's5']),
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.deepEqual(reports, [['s1', 's2', 's3', 's4', 's5']])

  // Tombstone s2 under w-1, then drop both w-1 and w-3 in one baseline while adding w-4.
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1']) })
  const countBefore = reports.length
  const out = m.onRemote({
    type: 'baseline',
    value: {
      items: [
        remoteWorkspace('w-2', '远端二', ['s3']),
        remoteWorkspace('w-4', '远端四', ['s6']),
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(reports.length, countBefore + 1, 'baseline learning + multi-workspace forgetting emit a single inventory report')
  assert.deepEqual(reports[reports.length - 1], ['s3', 's6'])
  assert.deepEqual(
    out.filter((f) => f.type === 'remove').map((f) => f.workspaceId),
    [V('w-1'), V('w-3')],
  )
})

test('workspace merger: onRemoteGone clears workspaces and tombstones', () => {
  const { m, advance } = clockedMerger()
  m.onLocal(LOCAL_BASELINE)
  m.onRemote(REMOTE_BASELINE)
  m.setCurrentSession('session-l1')
  m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) }) // s1 tombstoned
  assert.equal(m.hasPendingHide, true)

  m.onRemoteGone()
  assert.equal(m.hasPendingHide, false, 'no pending tombstones after remote gone')

  // Re-attach under a new server id with the same raw workspace/session ids: no leftover tombstones or grace stamps.
  m.retarget({ serverId: 'bbbb2222', serverName: '新机' })
  const reborn = m.onRemote({
    type: 'baseline',
    value: {
      items: [remoteWorkspace('w-1', '远端一', ['s2'])],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.deepEqual(reborn[0].workspace.sessionIds, [toVirtual('bbbb2222', 's2')])
  assert.equal(m.hasPendingHide, false)

  // Closing s2 now triggers fresh tombstone tracking and grace hide.
  m.setCurrentSession('session-l1')
  const closed = m.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', []) })
  assert.deepEqual(closed[0].workspace.sessionIds, [toVirtual('bbbb2222', 's2')])
  assert.equal(m.hasPendingHide, true)
  advance(2_001)
  assert.deepEqual(m.setCurrentSession('session-l1'), [
    { type: 'archived', archivedSessionIds: [toVirtual('bbbb2222', 's2')] },
  ])
  assert.equal(m.hasPendingHide, false)
})


test('workspace merger: successive remote baselines before local startup drop removed homes in one report', () => {
  const { m, reports } = recordingMerger()
  assert.deepEqual(m.onRemote(REMOTE_BASELINE), [])
  assert.deepEqual(m.onRemote({ type: 'baseline', value: { items: [W1] } }), [])
  assert.deepEqual(m.onRemote({ type: 'baseline', value: { items: [] } }), [])
  assert.deepEqual(reports, [['s1', 's2', 's3'], ['s1', 's2'], []])
})

test('0.4.0-alpha.1 workspace merger: buffers environments before localSeen, aligns defaultEnvironmentId/environmentId epochs, handles replace/delete and offline/remount recovery', () => {
  const removedWorkspaceEpochs = new Map()
  const removedEnvironmentEpochs = new Map()
  const m = createWorkspaceMerger({
    serverId: SID,
    serverName: NAME,
    workspaceEpoch: 2,
    removedWorkspaceEpochs,
    removedEnvironmentEpochs,
  })
  const VEpoch = (epoch, id) => toVirtual(SID, `#${epoch}~${id}`)
  const envView = (environmentId, paths, updatedAt = '2026-12-23T00:00:00.000Z') => ({
    environmentId,
    resources: paths.map((p) => ({ kind: 'dir', path: p })),
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt,
  })
  const w1WithEnv = { ...W1, defaultEnvironmentId: 'env-1' }

  // Remote baseline + incremental environment updates before localSeen are buffered silently
  assert.deepEqual(
    m.onRemote({
      type: 'baseline',
      value: {
        items: [w1WithEnv],
        environments: [envView('env-1', ['/srv/w1']), envView('env-stale', ['/srv/stale'])],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    }),
    [],
  )
  assert.deepEqual(
    m.onRemote({
      type: 'environment',
      environment: envView('env-1', ['/srv/w1-updated'], '2026-12-23T00:05:00.000Z'),
    }),
    [],
  )
  assert.deepEqual(m.onRemote({ type: 'environmentRemoved', environmentId: 'env-stale' }), [])

  // Local baseline flushes merged environments (remote virtualized first, then local)
  // and WorkspaceView.defaultEnvironmentId matches EnvironmentView.environmentId
  const localEnv = envView('env-local', ['/local'])
  const merged = m.onLocal({
    type: 'baseline',
    value: {
      items: [{ ...LOCAL_WS, defaultEnvironmentId: 'env-local' }],
      environments: [localEnv],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(merged[0].type, 'baseline')
  assert.equal(merged[0].value.items[0].workspaceId, VEpoch(2, 'w-1'))
  assert.equal(merged[0].value.items[0].defaultEnvironmentId, VEpoch(2, 'env-1'))
  assert.deepEqual(merged[0].value.environments, [
    envView(VEpoch(2, 'env-1'), ['/srv/w1-updated'], '2026-12-23T00:05:00.000Z'),
    localEnv,
  ])

  // Incremental environment and replace/delete after localSeen
  const envInc = m.onRemote({
    type: 'environment',
    environment: envView('env-1', ['/srv/w1-v2', '/srv/shared'], '2026-12-23T00:10:00.000Z'),
  })
  assert.deepEqual(envInc, [
    {
      type: 'environment',
      environment: envView(VEpoch(2, 'env-1'), ['/srv/w1-v2', '/srv/shared'], '2026-12-23T00:10:00.000Z'),
    },
  ])

  const env2Add = m.onRemote({
    type: 'environment',
    environment: envView('env-2', ['/srv/w2']),
  })
  assert.deepEqual(env2Add, [
    { type: 'environment', environment: envView(VEpoch(2, 'env-2'), ['/srv/w2']) },
  ])

  // replace frame dropping env-2 emits environmentRemoved for env-2 and keeps env-1
  const replaced = m.onRemote({
    type: 'replace',
    value: {
      items: [w1WithEnv],
      environments: [envView('env-1', ['/srv/w1-v3'], '2026-12-23T00:15:00.000Z')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.deepEqual(
    replaced.filter((f) => f.type === 'environment'),
    [{ type: 'environment', environment: envView(VEpoch(2, 'env-1'), ['/srv/w1-v3'], '2026-12-23T00:15:00.000Z') }],
  )
  assert.deepEqual(
    replaced.filter((f) => f.type === 'environmentRemoved'),
    [{ type: 'environmentRemoved', environmentId: VEpoch(2, 'env-2') }],
  )
  assert.equal(removedEnvironmentEpochs.get('env-2'), 3, 'removed environment bumps per-env epoch')

  // Transient offline recovery: onRemoteDown emits nothing and reconnect updates in place
  assert.deepEqual(m.onRemoteDown(), [])
  const reconnected = m.onRemote({
    type: 'baseline',
    value: {
      items: [w1WithEnv],
      environments: [envView('env-1', ['/srv/w1-recovered'], '2026-12-23T00:20:00.000Z')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.deepEqual(
    reconnected.filter((f) => f.type === 'environment'),
    [{ type: 'environment', environment: envView(VEpoch(2, 'env-1'), ['/srv/w1-recovered'], '2026-12-23T00:20:00.000Z') }],
  )
  assert.deepEqual(reconnected.filter((f) => f.type === 'environmentRemoved'), [])

  // onRemoteGone emits environmentRemoved for shown remote environments and bumps epoch for remount
  const gone = m.onRemoteGone()
  assert.deepEqual(
    gone.filter((f) => f.type === 'remove'),
    [{ type: 'remove', workspaceId: VEpoch(2, 'w-1') }],
  )
  assert.deepEqual(
    gone.filter((f) => f.type === 'environmentRemoved'),
    [{ type: 'environmentRemoved', environmentId: VEpoch(2, 'env-1') }],
  )
  assert.equal(removedEnvironmentEpochs.get('env-1'), 3)
  assert.deepEqual(m.onRemoteGone(), [], 'onRemoteGone remains idempotent')

  // Re-mounting after onRemoteGone uses bumped epoch (#3~) to bypass ClientWorkspaceModel.removedEnvironmentIds
  const mRemount = createWorkspaceMerger({
    serverId: SID,
    serverName: NAME,
    workspaceEpoch: 3,
    removedWorkspaceEpochs,
    removedEnvironmentEpochs,
  })
  mRemount.onLocal({
    type: 'baseline',
    value: { items: [LOCAL_WS], environments: [localEnv], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  const remountOut = mRemount.onRemote({
    type: 'baseline',
    value: {
      items: [w1WithEnv],
      environments: [envView('env-1', ['/srv/w1-remounted'])],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(remountOut.find((f) => f.type === 'upsert').workspace.defaultEnvironmentId, VEpoch(3, 'env-1'))
  assert.equal(remountOut.find((f) => f.type === 'environment').environment.environmentId, VEpoch(3, 'env-1'))
})

test('0.4.0-alpha.1 composeMergedWorkspaceFrames: isolates multi-host same-name environments and preserves 0.3 <-> 0.4 interop', () => {
  const envView = (environmentId, path) => ({
    environmentId,
    resources: [{ kind: 'dir', path }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  })
  // Multi-host same-name environmentId ("env-default") across Local, Host A, and Host B
  const mA = createWorkspaceMerger({ serverId: 'aaa11111', serverName: 'A' })
  const mB = createWorkspaceMerger({ serverId: 'bbb22222', serverName: 'B', workspaceEpoch: 3 })
  const localEnv = envView('env-default', '/local')
  const localFrame = {
    type: 'baseline',
    value: {
      items: [{ ...LOCAL_WS, defaultEnvironmentId: 'env-default' }],
      environments: [localEnv],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }
  mA.onLocal(localFrame)
  mB.onLocal(localFrame)
  mA.onRemote({
    type: 'baseline',
    value: {
      items: [{ ...remoteWorkspace('w-a', 'A工作区', []), defaultEnvironmentId: 'env-default' }],
      environments: [envView('env-default', '/host-a/repo')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  mB.onRemote({
    type: 'baseline',
    value: {
      items: [{ ...remoteWorkspace('w-b', 'B工作区', []), defaultEnvironmentId: 'env-default' }],
      environments: [envView('env-default', '/host-b/repo')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })

  const composed = composeMergedWorkspaceFrames(
    { orderIds: ['ws-local'], archivedIds: [], pinnedIds: [] },
    [mA.parts().remote, mB.parts().remote],
  )
  assert.deepEqual(composed.environments, [
    envView(toVirtual('aaa11111', 'env-default'), '/host-a/repo'),
    envView(toVirtual('bbb22222', '#3~env-default'), '/host-b/repo'),
  ])
  assert.equal(composed.workspaces[0].defaultEnvironmentId, toVirtual('aaa11111', 'env-default'))
  assert.equal(composed.workspaces[1].defaultEnvironmentId, toVirtual('bbb22222', '#3~env-default'))

  // 0.3.x <-> 0.4.0 interop:
  // (a) Local 0.4.0 + Remote 0.3.x (no environments, no defaultEnvironmentId)
  const mLegacyRemote = createWorkspaceMerger({ serverId: 'ccc33333', serverName: 'Legacy' })
  mLegacyRemote.onRemote({
    type: 'baseline',
    value: { items: [remoteWorkspace('w-old', 'Old', [])], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  const merged04Local = mLegacyRemote.onLocal(localFrame)
  assert.deepEqual(merged04Local[0].value.environments, [localEnv])
  assert.equal('defaultEnvironmentId' in merged04Local[0].value.items[0], false)

  // (b) Local 0.3.x (no environments) + Remote 0.4.0 (with environments)
  const mLegacyLocal = createWorkspaceMerger({ serverId: 'ddd44444', serverName: 'NewRemote' })
  mLegacyLocal.onRemote({
    type: 'baseline',
    value: {
      items: [{ ...remoteWorkspace('w-new', 'New', []), defaultEnvironmentId: 'env-new' }],
      environments: [envView('env-new', '/new')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const merged03Local = mLegacyLocal.onLocal({
    type: 'baseline',
    value: { items: [LOCAL_WS], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  assert.equal('environments' in merged03Local[0].value, false, '0.3.x local baseline omits environments')

  // (c) Both 0.3.x (neither has environments) -> environments field stays omitted
  const mBothLegacy = createWorkspaceMerger({ serverId: 'eee55555', serverName: 'OldRemote' })
  mBothLegacy.onRemote({
    type: 'baseline',
    value: { items: [remoteWorkspace('w-old', 'Old', [])], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  const mergedBothLegacy = mBothLegacy.onLocal({
    type: 'baseline',
    value: { items: [LOCAL_WS], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  assert.equal('environments' in mergedBothLegacy[0].value, false)
})

test('0.4.0-alpha.1 WorkspaceMerger: 0.3.x local consumer never receives environment or environmentRemoved increments', () => {
  const envView = (environmentId, path) => ({
    environmentId,
    resources: [{ kind: 'dir', path }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  })
  const assertNoEnvIncrements = (frames, label) => {
    const forbidden = frames.filter((f) => f && (f.type === 'environment' || f.type === 'environmentRemoved'))
    assert.deepEqual(forbidden, [], `${label}: must not emit environment or environmentRemoved increments to 0.3.x consumer`)
  }
  const local03Baseline = {
    type: 'baseline',
    value: { items: [LOCAL_WS], archivedSessionIds: [], pinnedSessionIds: [] },
  }
  const remote04Baseline = {
    type: 'baseline',
    value: {
      items: [{ ...W1, defaultEnvironmentId: 'env-1' }],
      environments: [envView('env-1', '/srv/w1')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  }

  // (1) Local-first startup order
  const mLocalFirst = createWorkspaceMerger({ serverId: SID, serverName: NAME })
  assertNoEnvIncrements(mLocalFirst.onLocal(local03Baseline), 'local-first local baseline')
  assertNoEnvIncrements(mLocalFirst.onRemote(remote04Baseline), 'local-first remote baseline')
  assert.deepEqual(mLocalFirst.onRemote({ type: 'environment', environment: envView('env-1', '/srv/w1-v2') }), [])
  assert.deepEqual(mLocalFirst.onRemote({ type: 'environmentRemoved', environmentId: 'env-1' }), [])
  assertNoEnvIncrements(
    mLocalFirst.onRemote({
      type: 'replace',
      value: {
        items: [{ ...W1, defaultEnvironmentId: 'env-2' }],
        environments: [envView('env-2', '/srv/w2')],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    }),
    'local-first remote replace',
  )
  mLocalFirst.onRemoteDown()
  assertNoEnvIncrements(mLocalFirst.onRemote(remote04Baseline), 'local-first reconnect baseline')
  assert.equal('environments' in mLocalFirst.parts().remote, false)
  assertNoEnvIncrements(mLocalFirst.onRemoteGone(), 'local-first onRemoteGone')

  // (2) Remote-first startup order + status transition from unpaired -> online
  const mRemoteFirst = createWorkspaceMerger({ serverId: SID, serverName: NAME })
  mRemoteFirst.setStatus('unpaired')
  assert.deepEqual(mRemoteFirst.onRemote(remote04Baseline), [])
  const merged = mRemoteFirst.onLocal(local03Baseline)
  assertNoEnvIncrements(merged, 'remote-first local baseline')
  assert.equal('environments' in merged[0].value, false)
  mRemoteFirst.setStatus('none')
  assertNoEnvIncrements(mRemoteFirst.onStatusChanged(), 'remote-first onStatusChanged')
  assert.deepEqual(mRemoteFirst.onRemote({ type: 'environment', environment: envView('env-1', '/srv/w1-v2') }), [])
  assert.deepEqual(mRemoteFirst.onRemote({ type: 'environmentRemoved', environmentId: 'env-1' }), [])
  assertNoEnvIncrements(mRemoteFirst.onRemoteGone(), 'remote-first onRemoteGone')

  // (3) 0.4.0 local consumer with empty environments: [] STILL receives environment frames
  const mLocal04Empty = createWorkspaceMerger({ serverId: SID, serverName: NAME })
  mLocal04Empty.onLocal({
    type: 'baseline',
    value: { items: [LOCAL_WS], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
  })
  const remoteOut = mLocal04Empty.onRemote(remote04Baseline)
  assert.equal(remoteOut.filter((f) => f.type === 'environment').length, 1)
  const removedOut = mLocal04Empty.onRemote({ type: 'environmentRemoved', environmentId: 'env-1' })
  assert.deepEqual(removedOut, [{ type: 'environmentRemoved', environmentId: toVirtual(SID, 'env-1') }])
})

test('0.4.0-alpha.1 WorkspaceMerger: recreated default environment bumps virtual ID and synchronously upserts already-shown workspaces (single- and multi-peer)', () => {
  const envView = (environmentId, path) => ({
    environmentId,
    resources: [{ kind: 'dir', path }],
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  })
  const local04Baseline = {
    type: 'baseline',
    value: { items: [LOCAL_WS], environments: [], archivedSessionIds: [], pinnedSessionIds: [] },
  }

  // Single-peer: two workspaces share defaultEnvironmentId 'env', a third references 'env-other'
  const mA = createWorkspaceMerger({ serverId: 'aaa11111', serverName: 'HostA' })
  mA.onLocal(local04Baseline)
  const initA = mA.onRemote({
    type: 'baseline',
    value: {
      items: [
        { ...remoteWorkspace('w-1', 'One', []), defaultEnvironmentId: 'env' },
        { ...remoteWorkspace('w-2', 'Two', []), defaultEnvironmentId: 'env' },
        { ...remoteWorkspace('w-other', 'Other', []), defaultEnvironmentId: 'env-other' },
      ],
      environments: [envView('env', '/a/1'), envView('env-other', '/a/other')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(
    initA.find((f) => f.type === 'upsert' && f.workspace.workspaceId === toVirtual('aaa11111', 'w-1')).workspace.defaultEnvironmentId,
    toVirtual('aaa11111', 'env'),
  )

  // In-place update without removal emits only the environment frame (no redundant workspace upsert)
  const inPlace = mA.onRemote({ type: 'environment', environment: envView('env', '/a/1-updated') })
  assert.deepEqual(inPlace.map((f) => f.type), ['environment'])
  assert.equal(inPlace[0].environment.environmentId, toVirtual('aaa11111', 'env'))

  // Remove 'env' and recreate it with no intervening workspace upsert
  const removed = mA.onRemote({ type: 'environmentRemoved', environmentId: 'env' })
  assert.deepEqual(removed, [{ type: 'environmentRemoved', environmentId: toVirtual('aaa11111', 'env') }])

  const recreated = mA.onRemote({ type: 'environment', environment: envView('env', '/a/1-recreated') })
  assert.deepEqual(recreated.map((f) => f.type), ['environment', 'upsert', 'upsert'])
  assert.equal(recreated[0].environment.environmentId, toVirtual('aaa11111', '#1~env'))
  assert.equal(recreated[1].workspace.workspaceId, toVirtual('aaa11111', 'w-1'))
  assert.equal(recreated[1].workspace.defaultEnvironmentId, toVirtual('aaa11111', '#1~env'))
  assert.equal(recreated[2].workspace.workspaceId, toVirtual('aaa11111', 'w-2'))
  assert.equal(recreated[2].workspace.defaultEnvironmentId, toVirtual('aaa11111', '#1~env'))

  // A second removal + recreation bumps again to #2~env and re-upserts both workspaces
  mA.onRemote({ type: 'environmentRemoved', environmentId: 'env' })
  const recreated2 = mA.onRemote({ type: 'environment', environment: envView('env', '/a/1-recreated-2') })
  assert.deepEqual(recreated2.map((f) => f.type), ['environment', 'upsert', 'upsert'])
  assert.equal(recreated2[0].environment.environmentId, toVirtual('aaa11111', '#2~env'))
  assert.equal(recreated2[1].workspace.defaultEnvironmentId, toVirtual('aaa11111', '#2~env'))
  assert.equal(recreated2[2].workspace.defaultEnvironmentId, toVirtual('aaa11111', '#2~env'))

  // Multi-peer isolation: peer B has a same-name 'env' unaffected by peer A's epoch bumps
  const mB = createWorkspaceMerger({ serverId: 'bbb22222', serverName: 'HostB' })
  mB.onLocal(local04Baseline)
  mB.onRemote({
    type: 'baseline',
    value: {
      items: [{ ...remoteWorkspace('w-b', 'B', []), defaultEnvironmentId: 'env' }],
      environments: [envView('env', '/b/1')],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  assert.equal(mB.parts().remote.workspaces[0].defaultEnvironmentId, toVirtual('bbb22222', 'env'))
  assert.equal(mB.parts().remote.environments[0].environmentId, toVirtual('bbb22222', 'env'))
  assert.equal(mA.parts().remote.workspaces[0].defaultEnvironmentId, toVirtual('aaa11111', '#2~env'))
})

test('0.4.0-alpha.2 searchStream helpers: splitSearchStreamRequest, virtualizeSearchStreamFrame, mergeSearchStreamDone', () => {
  const srvA = 'aaaa1111'
  const srvB = 'bbbb2222'
  const srvUnknown = 'cccc3333'

  const noSeen = splitSearchStreamRequest(
    { request: { query: 'deploy', archived: 'exclude', expanded: true, continuation: false } },
    [srvA, srvB],
  )
  assert.equal('seen' in noSeen.localArgs.request, false)
  assert.deepEqual(noSeen.localArgs, {
    request: { query: 'deploy', archived: 'exclude', expanded: true, continuation: false },
  })
  assert.equal('seen' in noSeen.remoteArgsByServer.get(srvA).request, false)
  assert.deepEqual(noSeen.remoteArgsByServer.get(srvB), {
    request: { query: 'deploy', archived: 'exclude', expanded: true, continuation: false },
  })

  const withSeen = splitSearchStreamRequest(
    {
      request: {
        query: 'deploy',
        archived: 'include',
        expanded: false,
        continuation: true,
        seen: ['local-1', toVirtual(srvA, 'r-a1'), toVirtual(srvB, 'r-b1'), toVirtual(srvUnknown, 'r-c1'), 'local-2', toVirtual(srvA, 'r-a2')],
      },
    },
    [srvA, srvB],
  )
  assert.deepEqual(withSeen.localArgs, {
    request: { query: 'deploy', archived: 'include', expanded: false, continuation: true, seen: ['local-1', 'local-2'] },
  })
  assert.deepEqual(withSeen.remoteArgsByServer.get(srvA), {
    request: { query: 'deploy', archived: 'include', expanded: false, continuation: true, seen: ['r-a1', 'r-a2'] },
  })
  assert.deepEqual(withSeen.remoteArgsByServer.get(srvB), {
    request: { query: 'deploy', archived: 'include', expanded: false, continuation: true, seen: ['r-b1'] },
  })

  assert.deepEqual(
    virtualizeSearchStreamFrame(
      {
        type: 'matches',
        items: [
          { sessionId: 'r-1', field: 'prompt', snippet: 'hello', highlights: [{ start: 0, end: 5 }] },
          { sessionId: '', field: 'prompt', snippet: '', highlights: [] },
          null,
        ],
      },
      srvA,
    ),
    {
      kind: 'matches',
      frame: {
        type: 'matches',
        items: [
          { sessionId: toVirtual(srvA, 'r-1'), field: 'prompt', snippet: 'hello', highlights: [{ start: 0, end: 5 }] },
        ],
      },
    },
  )
  assert.equal(virtualizeSearchStreamFrame({ type: 'matches', items: [] }, srvA), null)
  assert.equal(virtualizeSearchStreamFrame({ type: 'other' }, srvA), null)
  assert.deepEqual(
    virtualizeSearchStreamFrame(
      { type: 'done', hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
      srvA,
    ),
    {
      kind: 'done',
      done: { hasMore: true, available: true, complete: false, progress: { state: 'indexing' } },
    },
  )

  assert.deepEqual(
    mergeSearchStreamDone(
      { hasMore: false, available: false, complete: true },
      [{ hasMore: true, available: true, complete: true }],
    ),
    { type: 'done', hasMore: true, available: true, complete: true },
  )
  assert.deepEqual(
    mergeSearchStreamDone(undefined, []),
    { type: 'done', hasMore: false, available: false, complete: true },
  )
  assert.deepEqual(
    mergeSearchStreamDone(
      { hasMore: false, available: true, complete: false, progress: { state: 'warming' } },
      [{ hasMore: false, available: true, complete: false, progress: { state: 'indexing', pct: 50 } }],
    ),
    { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'indexing', pct: 50 } },
    'prefers first progress with state === indexing when incomplete',
  )
  assert.deepEqual(
    mergeSearchStreamDone(
      { hasMore: false, available: true, complete: false, progress: { state: 'warming' } },
      [{ hasMore: false, available: true, complete: true }],
    ),
    { type: 'done', hasMore: false, available: true, complete: false, progress: { state: 'warming' } },
    'falls back to first defined progress when none is indexing',
  )
})

test('mergeSessionList downgrades synthesized unselected blank rows from sequenced to cached while keeping settled rows sequenced', () => {
  class ProjectionValueStore {
    constructor() {
      this.rows = new Map()
    }
    get(key) {
      return this.rows.get(key)?.value
    }
    apply(key, value, seq) {
      const row = this.rows.get(key)
      if (row?.kind === 'sequenced' && seq <= row.seq) return
      this.rows.set(key, { kind: 'sequenced', value, seq })
    }
    applyCached(values) {
      for (const key of Object.keys(values)) {
        if (this.rows.get(key)?.kind === 'sequenced') continue
        this.rows.set(key, { kind: 'cached', value: values[key] })
      }
    }
    applyListBlock(block) {
      if (block.kind === 'cached') {
        this.applyCached(block.values)
        return
      }
      for (const key of Object.keys(block.values)) {
        this.apply(key, block.values[key], block.asOfSeq)
      }
    }
    seed(baseline) {
      for (const [key, row] of this.rows) {
        if (row.kind === 'cached') this.rows.delete(key)
      }
      for (const key of Object.keys(baseline.values)) {
        this.apply(key, baseline.values[key], baseline.asOfSeq)
      }
      for (const [key, row] of this.rows) {
        if (Object.hasOwn(baseline.values, key)) continue
        if (row.kind === 'sequenced' && row.seq > baseline.asOfSeq) continue
        this.rows.delete(key)
      }
    }
  }

  const defaultA = { provider: 'openai', model: 'gpt-a', reasoningEffort: 'high' }
  const defaultB = { provider: 'claude', model: 'sonnet-b', reasoningEffort: 'medium' }
  const expectedA = { provider: V('openai'), model: 'gpt-a', reasoningEffort: 'high' }
  const expectedB = { provider: V('claude'), model: 'sonnet-b', reasoningEffort: 'medium' }
  const settled = { lastUsed: { provider: 'codex', model: 'sol' }, next: null }
  const expectedSettled = { lastUsed: { provider: V('codex'), model: 'sol' }, next: null }

  const rawList = {
    items: [
      {
        sessionId: 's-blank-neg',
        updatedAt: 3,
        projections: { kind: 'sequenced', asOfSeq: -1, values: { modelSelection: { lastUsed: null, next: null } } },
      },
      {
        sessionId: 's-blank-0',
        updatedAt: 2,
        projections: { kind: 'sequenced', asOfSeq: 0, values: { agentPreset: 'default', modelSelection: { lastUsed: null, next: null } } },
      },
      {
        sessionId: 's-settled',
        updatedAt: 1,
        projections: { kind: 'sequenced', asOfSeq: 5, values: { modelSelection: settled } },
      },
    ],
  }

  const mergedA = mergeSessionList({ items: [] }, rawList, SID, defaultA)
  assert.equal(mergedA.items[0].projections.kind, 'cached')
  assert.equal(mergedA.items[1].projections.kind, 'cached')
  assert.equal(mergedA.items[2].projections.kind, 'sequenced')
  assert.deepEqual(mergedA.items[0].projections.values.modelSelection, { lastUsed: null, next: expectedA })
  assert.deepEqual(mergedA.items[1].projections.values.modelSelection, { lastUsed: null, next: expectedA })
  assert.deepEqual(mergedA.items[2].projections.values.modelSelection, expectedSettled)

  const storeBlankNeg = new ProjectionValueStore()
  const storeBlank0 = new ProjectionValueStore()
  const storeSettled = new ProjectionValueStore()
  storeBlankNeg.applyListBlock(mergedA.items[0].projections)
  storeBlank0.applyListBlock(mergedA.items[1].projections)
  storeSettled.applyListBlock(mergedA.items[2].projections)
  assert.deepEqual(storeBlank0.get('modelSelection'), { lastUsed: null, next: expectedA })

  const mergedB = mergeSessionList({ items: [] }, rawList, SID, defaultB)
  storeBlankNeg.applyListBlock(mergedB.items[0].projections)
  storeBlank0.applyListBlock(mergedB.items[1].projections)
  storeSettled.applyListBlock(mergedB.items[2].projections)
  assert.deepEqual(storeBlankNeg.get('modelSelection'), { lastUsed: null, next: expectedB })
  assert.deepEqual(storeBlank0.get('modelSelection'), { lastUsed: null, next: expectedB })
  assert.deepEqual(storeSettled.get('modelSelection'), expectedSettled)

  storeBlank0.seed({ asOfSeq: 0, values: { modelSelection: { lastUsed: null, next: expectedB } } })
  assert.deepEqual(storeBlank0.get('modelSelection'), { lastUsed: null, next: expectedB })
})

test('WorkspaceMerger.onSessionsDeleted clears sessionHome, inventory, archived/pinned, and prevents tombstones in both arrival orders', () => {
  // Order A: RPC delete completes BEFORE workspace upsert arrives (and blocks stale upsert re-adding deleted ID).
  let knownA = new Set()
  const mA = createWorkspaceMerger({
    serverId: SID,
    serverName: NAME,
    onKnownSessions: (ids) => { knownA = new Set(ids) },
  })
  mA.onLocal(LOCAL_BASELINE)
  mA.onRemote({
    type: 'baseline',
    value: {
      items: [remoteWorkspace('w-1', '远端一', ['s1', 's2'])],
      archivedSessionIds: ['s1'],
      pinnedSessionIds: ['s1', 's2'],
    },
  })
  assert.deepEqual([...knownA].sort(), ['s1', 's2'])

  const deleteOutA = mA.onSessionsDeleted(['s1', 's1-side'])
  const upsertAfterDeleteA = deleteOutA.find((f) => f.type === 'upsert')
  assert.ok(upsertAfterDeleteA, 'permanent delete must emit updated workspace upsert immediately')
  assert.deepEqual(upsertAfterDeleteA.workspace.sessionIds, [V('s2')])
  assert.deepEqual(
    deleteOutA.find((f) => f.type === 'archived'),
    { type: 'archived', archivedSessionIds: [] },
  )
  assert.deepEqual(
    deleteOutA.find((f) => f.type === 'pinned'),
    { type: 'pinned', pinnedSessionIds: [V('s2')] },
  )
  assert.deepEqual([...knownA], ['s2'], 'inventory must drop deleted session immediately')

  // Later workspace upsert [s2] must not re-append s1 as tombstone.
  const laterUpsertA = mA.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(laterUpsertA.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2')])

  // Even a stale out-of-order upsert still listing s1 must not resurrect s1 into sessionHome or members.
  const staleUpsertA = mA.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s1', 's2']) })
  assert.deepEqual(staleUpsertA.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2')])
  assert.deepEqual([...knownA], ['s2'])

  // A late baseline still listing s1 (in members, archived, and pinned) must filter s1 while preserving s2.
  const lateBaselineA = mA.onRemote({
    type: 'baseline',
    value: {
      items: [remoteWorkspace('w-1', '远端一', ['s1', 's2'])],
      archivedSessionIds: ['s1'],
      pinnedSessionIds: ['s1', 's2'],
    },
  })
  assert.deepEqual(lateBaselineA.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2')])
  assert.deepEqual(
    lateBaselineA.find((f) => f.type === 'archived'),
    { type: 'archived', archivedSessionIds: [] },
  )
  assert.deepEqual(
    lateBaselineA.find((f) => f.type === 'pinned'),
    { type: 'pinned', pinnedSessionIds: [V('s2')] },
  )
  assert.deepEqual([...knownA], ['s2'], 'late baseline must not resurrect deleted session into inventory')

  // Order B: workspace upsert [s2] arrives BEFORE RPC delete (creating tombstone [s2, s1]), then RPC delete clears it,
  // while a subsequent temporary unshare of s2 still behaves as a tombstone.
  let knownB = new Set()
  const mB = createWorkspaceMerger({
    serverId: SID,
    serverName: NAME,
    onKnownSessions: (ids) => { knownB = new Set(ids) },
  })
  mB.onLocal(LOCAL_BASELINE)
  mB.onRemote({
    type: 'baseline',
    value: {
      items: [remoteWorkspace('w-1', '远端一', ['s1', 's2'])],
      archivedSessionIds: [],
      pinnedSessionIds: [],
    },
  })
  const beforeDeleteUpsert = mB.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', ['s2']) })
  assert.deepEqual(beforeDeleteUpsert.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2'), V('s1')])

  const deleteOutB = mB.onSessionsDeleted(['s1'])
  assert.deepEqual(deleteOutB.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2')])
  assert.deepEqual([...knownB], ['s2'])

  // Temporary unshare of s2 (without onSessionsDeleted) still preserves tombstone behavior.
  const unshareUpsert = mB.onRemote({ type: 'upsert', workspace: remoteWorkspace('w-1', '远端一', []) })
  assert.deepEqual(unshareUpsert.find((f) => f.type === 'upsert').workspace.sessionIds, [V('s2')])
  assert.deepEqual([...knownB], ['s2'])
})

test('ControlMerger.onSessionsDeleted clears buffered frames and drops late baselines and projections for deleted sessions', () => {
  const cm = createControlMerger({ serverId: SID, serverName: NAME })
  cm.onRemote({ type: 'projection', sessionId: 's1', seq: 1, key: 'title', value: 'gone' })
  cm.onRemote({ type: 'projection', sessionId: 's2', seq: 1, key: 'title', value: 'stay' })
  cm.onSessionsDeleted(['s1'])
  const flushed = cm.onLocal({ type: 'baseline', value: { projections: {} } })
  assert.equal(flushed.some((f) => f.sessionId === V('s1')), false)
  assert.equal(flushed.some((f) => f.sessionId === V('s2')), true)
  assert.deepEqual(cm.onRemote({ type: 'projection', sessionId: 's1', seq: 2, key: 'title', value: 'late' }), [])
  assert.equal(cm.onRemote({ type: 'projection', sessionId: 's2', seq: 2, key: 'title', value: 'ok' }).length, 1)

  // A late baseline containing both deleted s1 and retained s2 must drop s1 while emitting s2.
  const lateBaseline = cm.onRemote({
    type: 'baseline',
    value: {
      projections: {
        s1: {
          asOfSeq: 5,
          values: {
            title: 'resurrected',
            workingDirectoryHost: { id: 'ssh-alpha', cwd: '/remote/alpha' },
          },
        },
        s2: {
          asOfSeq: 5,
          values: {
            title: 'alive',
            workingDirectoryHost: { id: 'ssh-beta', cwd: '/remote/beta' },
          },
        },
      },
    },
  })
  assert.equal(lateBaseline.some((f) => f.sessionId === V('s1')), false, 'late baseline must drop deleted session')
  assert.equal(
    lateBaseline.some((f) => f.sessionId === V('s2') && f.key === 'title' && f.value === 'alive'),
    true,
    'late baseline must keep retained session title',
  )
  assert.equal(
    lateBaseline.some((f) => f.sessionId === V('s2') && f.key === 'workingDirectoryHost'),
    true,
    'late baseline must keep retained session workingDirectoryHost',
  )
})
