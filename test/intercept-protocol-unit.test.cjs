'use strict'

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const PROTOCOL_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'intercept', 'protocol.js')).href
const VIRTUAL_ID_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'virtual-id.js')).href
const SESSION_REF_URL = pathToFileURL(path.join(__dirname, '..', 'lib', 'session-reference.js')).href

const SRV_A = 'a1b2c3d4'
const SRV_B = '12345678'

async function loadModules() {
  const [protocol, virtualId, sessionRef] = await Promise.all([
    import(PROTOCOL_URL),
    import(VIRTUAL_ID_URL),
    import(SESSION_REF_URL),
  ])
  return { protocol, virtualId, sessionRef }
}

describe('intercept/protocol pure helpers', () => {
  it('classifies read vs write endpoints via isRemoteWrite', async () => {
    const { protocol } = await loadModules()
    assert.equal(protocol.isRemoteWrite('session/list'), false)
    assert.equal(protocol.isRemoteWrite('session/follow'), false)
    assert.equal(protocol.isRemoteWrite('session/page'), false)
    assert.equal(protocol.isRemoteWrite('session/projections'), false)
    assert.equal(protocol.isRemoteWrite('models/catalog'), false)
    assert.equal(protocol.isRemoteWrite('session/prompt'), true)
    assert.equal(protocol.isRemoteWrite('session/create'), true)
    assert.equal(protocol.isRemoteWrite('session/cancel'), true)
    assert.equal(protocol.isRemoteWrite('unknown/custom'), true)
  })

  it('collects and restores virtual session ids on registered client fields', async () => {
    const { protocol, virtualId } = await loadModules()
    const fields = protocol.allClientFields('session/prompt')
    assert.ok(fields && fields.length > 0)

    const v1 = virtualId.toVirtual(SRV_A, 'sess-1')
    const args = { request: { sessionId: v1, content: [{ type: 'text', text: 'hello' }] } }
    const collected = protocol.collectVirtuals(fields, args)
    assert.deepEqual(collected, [{ serverId: SRV_A, id: 'sess-1' }])

    const cloned = structuredClone(args)
    protocol.restoreRegisteredFields(fields, cloned)
    assert.equal(cloned.request.sessionId, 'sess-1')
  })

  it('rewrites session/follow, job/list, and job/follow frames with virtual ids', async () => {
    const { protocol, virtualId } = await loadModules()

    const followSnap = {
      type: 'snapshot',
      header: { id: 's-1', parentSession: 's-parent', title: 'demo' },
    }
    const rewrittenFollow = protocol.rewriteFrame('session/follow', followSnap, SRV_A)
    assert.equal(rewrittenFollow.header.id, virtualId.toVirtual(SRV_A, 's-1'))
    assert.equal(rewrittenFollow.header.parentSession, virtualId.toVirtual(SRV_A, 's-parent'))
    assert.equal(followSnap.header.id, 's-1', 'original frame must not be mutated')

    const jobListFrame = {
      type: 'rows',
      jobs: [{ id: 'j1', owner: 's-1' }, { id: 'j2', owner: 123 }],
    }
    const rewrittenJobs = protocol.rewriteFrame('job/list', jobListFrame, SRV_A)
    assert.equal(rewrittenJobs.jobs[0].owner, virtualId.toVirtual(SRV_A, 's-1'))
    assert.equal(rewrittenJobs.jobs[1].owner, 123)

    const jobFollowFrame = { job: { id: 'j1', owner: 's-2' } }
    const rewrittenJobFollow = protocol.rewriteFrame('job/follow', jobFollowFrame, SRV_A)
    assert.equal(rewrittenJobFollow.job.owner, virtualId.toVirtual(SRV_A, 's-2'))

    const passthrough = { type: 'event', event: { seq: 1 } }
    assert.strictEqual(protocol.rewriteFrame('session/follow', passthrough, SRV_A), passthrough)
  })

  it('rewrites session/create, session/fork, rewind/rewind, and workspace/pinSession results', async () => {
    const { protocol, virtualId } = await loadModules()

    const created = protocol.rewriteResult('session/create', { sessionId: 'real-1', agentPreset: 'preset-a' }, SRV_B)
    assert.equal(created.sessionId, virtualId.toVirtual(SRV_B, 'real-1'))
    assert.equal(created.agentPreset, virtualId.toVirtual(SRV_B, 'preset-a'))

    const forked = protocol.rewriteResult('session/fork', { sessionId: 'real-2' }, SRV_B)
    assert.equal(forked.sessionId, virtualId.toVirtual(SRV_B, 'real-2'))

    const rewound = protocol.rewriteResult('rewind/rewind', { newSessionId: 'real-3' }, SRV_B)
    assert.equal(rewound.newSessionId, virtualId.toVirtual(SRV_B, 'real-3'))

    const pinned = protocol.rewriteResult('workspace/pinSession', { pinnedSessionIds: ['real-1', 'real-2'] }, SRV_B)
    assert.deepEqual(pinned.pinnedSessionIds, [
      virtualId.toVirtual(SRV_B, 'real-1'),
      virtualId.toVirtual(SRV_B, 'real-2'),
    ])
  })

  it('rewrites forwardable remote event frames and drops ready or malformed frames', async () => {
    const { protocol, virtualId } = await loadModules()

    assert.equal(protocol.rewriteRemoteEventFrame({ type: 'ready' }, SRV_A), null)
    assert.equal(protocol.rewriteRemoteEventFrame({ type: 'unknown' }, SRV_A), null)

    const cancel = protocol.rewriteRemoteEventFrame({ type: 'cancel', eventId: 'tok.ev-1' }, SRV_A)
    assert.deepEqual(cancel, { type: 'cancel', eventId: virtualId.toVirtual(SRV_A, 'tok.ev-1') })

    const waterfall = protocol.rewriteRemoteEventFrame({
      type: 'waterfall',
      event: 'tool/approval',
      eventId: 'tok.ev-2',
      agentId: 'sess-real',
      request: { toolName: 'bash', callId: 'c1' },
    }, SRV_A)
    assert.deepEqual(waterfall, {
      type: 'waterfall',
      event: 'tool/approval',
      eventId: virtualId.toVirtual(SRV_A, 'tok.ev-2'),
      agentId: virtualId.toVirtual(SRV_A, 'sess-real'),
      request: { toolName: 'bash', callId: 'c1' },
    })

    const statusEmit = protocol.rewriteRemoteEventFrame({
      type: 'emit',
      event: 'api-session/status',
      args: ['sess-real', true],
    }, SRV_A)
    assert.deepEqual(statusEmit, {
      type: 'emit',
      event: 'api-session/status',
      args: [virtualId.toVirtual(SRV_A, 'sess-real'), true],
    })
  })

  it('restores same-server dsh-session references and rejects cross-server or local references', async () => {
    const { protocol, virtualId, sessionRef } = await loadModules()
    const sameUri = sessionRef.encodeSessionReferenceUri(virtualId.toVirtual(SRV_A, 'abc-123'))
    const restoredUri = sessionRef.encodeSessionReferenceUri('abc-123')
    const otherUri = sessionRef.encodeSessionReferenceUri(virtualId.toVirtual(SRV_B, 'xyz-999'))
    const localUri = sessionRef.encodeSessionReferenceUri('local-only')

    const okRes = protocol.restoreSessionReferences(
      { request: { sessionId: 'abc-123', content: [{ type: 'text', text: `see ${sameUri} now` }] } },
      'session',
      'prompt',
      SRV_A,
    )
    assert.equal(okRes.ok, true)
    assert.equal(okRes.args.request.content[0].text, `see ${restoredUri} now`)

    const crossRes = protocol.restoreSessionReferences(
      { request: { sessionId: 'abc-123', content: [{ type: 'text', text: `see ${otherUri}` }] } },
      'session',
      'prompt',
      SRV_A,
    )
    assert.equal(crossRes.ok, false)

    const localRes = protocol.restoreSessionReferences(
      { request: { sessionId: 'abc-123', content: [{ type: 'text', text: `see ${localUri}` }] } },
      'session',
      'prompt',
      SRV_A,
    )
    assert.equal(localRes.ok, false)
  })

  it('matches file paths against workspace cwd without prefix-collision false positives', async () => {
    const { protocol } = await loadModules()
    assert.equal(protocol.pathMatchesCwd('/work/app/src/index.ts', '/work/app'), true)
    assert.equal(protocol.pathMatchesCwd('/work/app', '/work/app'), true)
    assert.equal(protocol.pathMatchesCwd('/work/app2/src/index.ts', '/work/app'), false)
    assert.equal(protocol.pathMatchesCwd('C:\\Users\\Dev\\Proj\\a.txt', 'c:/users/dev/proj'), true)
    assert.equal(protocol.pathMatchesCwd('C:\\Users\\Dev\\Proj2\\a.txt', 'c:/users/dev/proj'), false)
    assert.equal(protocol.pathMatchesCwd('/work/app/file.ts', ''), false)
  })

  it('handles contiguous follow deltas, assistant revision offset, snapshot prep, and frame channels', async () => {
    const { protocol } = await loadModules()

    const delta = protocol.extractContiguousDelta(
      [{ seq: 2 }, { type: 'event', event: { seq: 3 } }, { seq: 4 }],
      2,
      4,
    )
    assert.deepEqual(delta, [
      { type: 'event', event: { seq: 3 } },
      { type: 'event', event: { seq: 4 } },
    ])
    assert.equal(protocol.extractContiguousDelta([{ seq: 4 }], 2, 4), undefined)

    const shifted = protocol.adjustAssistantRevision(
      { type: 'assistant-stream', frame: { revision: 3, text: 'hi' } },
      5,
    )
    assert.equal(shifted.frame.revision, 8)

    const prepped = protocol.prepareSnapshotForYield({ header: { id: 'a' } }, true)
    assert.deepEqual(prepped.assistantStream, { revision: 0 })

    assert.equal(protocol.deepEqualJson({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), true)
    assert.equal(protocol.deepEqualJson({ a: 1 }, { a: 2 }), false)

    const ch = protocol.createFrameChannel()
    ch.push('f1')
    ch.push('f2')
    ch.end()
    assert.deepEqual(await ch.next(), { value: 'f1', done: false })
    assert.deepEqual(await ch.next(), { value: 'f2', done: false })
    assert.deepEqual(await ch.next(), { value: undefined, done: true })
  })
})
