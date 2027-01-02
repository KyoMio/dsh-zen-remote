/* dsh-zen-remote · T22a-fix relay access control (src/relay-access.ts)
 *
 * The registry is the security boundary now, so these tests pin BOTH halves
 * of it: every REGISTERED method must authorize strictly along its declared
 * fields (and only those), and every UNREGISTERED method must refuse before
 * an id is even read — including the reviewer's three decoy bypasses, where
 * a shared id smuggled into an unused `request.sessionId` field must buy
 * nothing. `isAccessible` is a stub the test controls; the real store wiring
 * is covered by relay-server.test.cjs.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { decideHttpRoute, decideInvoke, decideStream, decideUploadQuery } = require('../lib/relay-access.js')

const yes = () => true
const no = () => false
const only = (shared) => (id) => shared.includes(id)

test('decideInvoke: the three reviewer bypass requests are forbidden-method, decoy or not', () => {
  // exp2.mjs reproduction, at the decision layer: a shared session id
  // ('S-shared') padded into fields the method does not own must not matter,
  // because the METHODS are not registered at all.
  assert.deepEqual(
    decideInvoke('schedule', 'update', { request: { id: 's1', sessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: false, reason: 'forbidden-method' },
    'schedule/update is not registered, even with a decoy shared sessionId',
  )
  assert.deepEqual(
    decideInvoke('dynamicCordisRunner', 'invoke', { agentId: 'VICTIM', request: { sessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: false, reason: 'forbidden-method' },
    'dynamicCordisRunner/invoke is located by a top-level agentId — still unregistered (no ownership story)',
  )
})

test('decideInvoke: any unregistered method refuses, with or without a request object', () => {
  for (const [namespace, method, args] of [
    ['settings', 'update', { ns: 'x', patch: {} }],
    // T41a / API-2 registered the goals bar, commands, the preset switches,
    // the workspace-files group and the whole terminal half — the REST of those
    // namespaces stay closed (global data, third-party surfaces, or calls
    // the panels do not make remotely).
    ['goals', 'remove', { agentId: 'VICTIM', request: {} }],
    ['permissionPresets', 'catalog', {}],
    ['dynamicCordisRunner', 'invoke', { agentId: 'VICTIM', request: {} }],
    ['schedule', 'delete', { request: { id: 's1', sessionId: 'S-shared' } }],
    ['anything', 'atAll', 'garbage'],
    ['nope', 'x', undefined],
  ]) {
    assert.deepEqual(
      decideInvoke(namespace, method, args, yes),
      { allow: false, reason: 'forbidden-method' },
      `${namespace}/${method} is not registered`,
    )
  }
})

test('decideInvoke: officeToPdf/render is owned by the workspaceFileScopeId (session id)', () => {
  // The SAME lookup the workspace-files group uses: the first argument is the
  // session's file scope, so a shared SESSION (not a path) authorizes it.
  assert.deepEqual(
    decideInvoke('officeToPdf', 'render', { workspaceFileScopeId: 'S-shared' }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('officeToPdf', 'render', { workspaceFileScopeId: 'S-other' }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  // ONLY one read, and a missing one is a 400, never a forward.
  assert.deepEqual(
    decideInvoke('officeToPdf', 'render', { request: { path: '/etc/passwd' } }, yes),
    { allow: false, reason: 'no-session' },
  )
  assert.deepEqual(
    decideInvoke('officeToPdf', 'render', { workspaceFileScopeId: 'S-shared', path: '/etc/passwd' }, only(['S-shared'])),
    { allow: true },
    'extra fields are never read (the registry discipline)',
  )
})

test('decideInvoke: officeToPdf/generation stays unregistered (answers locally, never relayed)', () => {
  // Field-less, so the client's interception never sees a virtual id and
  // never forwards it; a direct relay call must still be refused.
  assert.deepEqual(decideInvoke('officeToPdf', 'generation', {}, yes), { allow: false, reason: 'forbidden-method' })
})

test('decideInvoke: officeKit/render is owned by the workspaceFileScopeId (session id)', () => {
  // Same lookup as officeToPdf/render and the workspace-files group. The
  // official document-preview plugin now calls officeKit.render; officeToPdf
  // stays registered so a 0.2.2-rc.1 host (npm latest) keeps working.
  assert.deepEqual(
    decideInvoke('officeKit', 'render', { workspaceFileScopeId: 'S-shared' }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('officeKit', 'render', { workspaceFileScopeId: 'S-other' }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideInvoke('officeKit', 'render', { request: { path: '/etc/passwd' } }, yes),
    { allow: false, reason: 'no-session' },
  )
  assert.deepEqual(
    decideInvoke('officeKit', 'render', { workspaceFileScopeId: 'S-shared', path: '/etc/passwd' }, only(['S-shared'])),
    { allow: true },
    'extra fields are never read (the registry discipline)',
  )
})

test('decideInvoke: officeKit/generation stays unregistered (answers locally, never relayed)', () => {
  assert.deepEqual(decideInvoke('officeKit', 'generation', {}, yes), { allow: false, reason: 'forbidden-method' })
})

test('decideInvoke: a stream-only entry is forbidden on the invoke route', () => {
  const shared = ['S-shared']
  assert.deepEqual(
    decideInvoke('session', 'follow', { request: { address: { kind: 'session', sessionId: 'S-shared' } } }, only(shared)),
    { allow: false, reason: 'forbidden-method' },
    'session/follow is stream-only; the stream route serves it',
  )
  for (const [namespace, method, args] of [
    ['job', 'list', { request: { sessionId: 'S-shared' } }],
    ['job', 'follow', { request: { sessionId: 'S-shared', jobId: 'j1' } }],
    // stream route; riding them through invoke stays forbidden.
    ['workspace', 'follow', {}],
    ['session', 'control', {}],
  ]) {
    assert.deepEqual(
      decideInvoke(namespace, method, args, only(shared)),
      { allow: false, reason: 'forbidden-method' },
      `${namespace}/${method} is stream-only`,
    )
  }
})

test('decideInvoke: session/list is allowed without any session field, result marked session-list', () => {
  // No session fields to check: the access decision does not depend on the
  // share table at all — the RESULT filter (relay-filter.ts) is what keeps
  // unshared sessions out of the client's list.
  assert.deepEqual(decideInvoke('session', 'list', { _request: {} }, no), { allow: true, filter: 'session-list' })
  assert.deepEqual(decideInvoke('session', 'list', { _request: { cursor: 'c1' } }, yes), {
    allow: true,
    filter: 'session-list',
  })
  assert.deepEqual(decideInvoke('session', 'list', {}, no), { allow: true, filter: 'session-list' })
  // Ordinary registered methods carry NO filter marker (strict deep-equal on
  // purpose: an undefined-valued key would be a different decision object).
  assert.deepEqual(decideInvoke('session', 'rename', { request: { sessionId: 'S-a', title: 'x' } }, yes), {
    allow: true,
  })
})

test('decideInvoke: session/modelCatalog is allowed without any session field, result marked model-catalog', () => {
  // The method has NO parameters (RT dsh-api-session-controller
  // lib/typert.remote-client.js:1019) and its result is the provider
  // directory — group/model ids and names only, nothing session-scoped. The
  // result filter (T52-fix) only EMPTIES `failures`: the host's per-group
  // error texts may carry endpoint or credential details the client never
  // shows (it keeps its own local failures instead).
  assert.deepEqual(decideInvoke('session', 'modelCatalog', {}, no), { allow: true, filter: 'model-catalog' })
  assert.deepEqual(decideInvoke('session', 'modelCatalog', undefined, no), { allow: true, filter: 'model-catalog' })
  // any other invoke entry.
  assert.deepEqual(decideStream('session', 'modelCatalog', {}, yes), { allow: false, reason: 'forbidden-method' })
})

test('decideInvoke: models/catalog 与旧端点同构放行，result 同标 model-catalog', () => {
  // DSH 0.2.3-alpha.4+ 客户端调用 models/catalog，
  // 形状同构、无参、同一 failures 清空过滤器——决策必须与 session/modelCatalog 完全一致。
  assert.deepEqual(decideInvoke('models', 'catalog', {}, no), { allow: true, filter: 'model-catalog' })
  assert.deepEqual(decideInvoke('models', 'catalog', undefined, no), { allow: true, filter: 'model-catalog' })
  assert.deepEqual(decideStream('models', 'catalog', {}, yes), { allow: false, reason: 'forbidden-method' })
  // 其余 models/* 不开：settings 面全局数据不经 relay
  assert.deepEqual(decideInvoke('models', 'initializeDefaultModel', {}, yes), { allow: false, reason: 'forbidden-method' })
})

test('decideStream: the global streams allow unconditionally and carry their filter', () => {
  assert.deepEqual(decideStream('workspace', 'follow', {}, no), { allow: true, filter: 'workspace', sessionIds: [] })
  assert.deepEqual(decideStream('session', 'control', {}, no), { allow: true, filter: 'control', sessionIds: [] })
  // Garbage args ride through too — DSH's own argument validation answers
  // them as a business error on the stream, which the relay forwards.
  assert.deepEqual(decideStream('workspace', 'follow', { junk: 1 }, no), {
    allow: true,
    filter: 'workspace',
    sessionIds: [],
  })
})

test('decideStream: scoped streams follow the decideInvoke field rules verbatim', () => {
  const shared = ['S-a']
  assert.deepEqual(
    decideStream('session', 'follow', { request: { address: { kind: 'session', sessionId: 'S-a' } } }, only(shared)),
    { allow: true, sessionIds: ['S-a'] },
  )
  assert.deepEqual(
    decideStream('job', 'list', { request: { sessionId: 'S-a' } }, only(shared)),
    { allow: true, sessionIds: ['S-a'] },
  )
  assert.deepEqual(
    decideStream('job', 'follow', { request: { sessionId: 'S-a', jobId: 'j1' } }, only(shared)),
    { allow: true, sessionIds: ['S-a'] },
  )
  assert.deepEqual(
    decideStream('session', 'follow', { request: { address: { kind: 'session', sessionId: 'S-victim' } } }, only(shared)),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(decideStream('session', 'follow', { request: {} }, yes), { allow: false, reason: 'no-session' })
})

test('decideStream: non-stream and unregistered methods are forbidden-method', () => {
  for (const [namespace, method, args] of [
    ['session', 'list', { _request: {} }],
    ['session', 'page', { request: { address: { kind: 'session', sessionId: 'S-a' } } }],
    ['job', 'kill', { request: { sessionId: 'S-a', jobId: 'j1' } }],
    ['session', 'projections', { request: { sessionId: 'S-a' } }],
    // The T31 entries are all invoke-delivered (their results travel as one
    // envelope; none of them streams).
    ['session', 'create', { request: { workspaceId: 'w' } }],
    ['session', 'fork', { request: { sessionId: 'S-a' } }],
    ['subagents', 'prompt', { request: { parentSessionId: 'S-a', childSessionId: 'C' } }],
    ['subagents', 'interruptByParent', { parentSessionId: 'S-a', childSessionId: 'C', mode: 'continuable' }],
    ['subagents', 'interruptByUser', { childSessionId: 'C' }],
    ['fileUploads', 'upload', { agentId: 'S-a', request: { data: 'x' } }],
    ['fileReferences', 'list', { agentId: 'S-a', query: 'q' }],
    ['settings', 'update', {}],
    ['anything', 'atAll', 'garbage'],
  ]) {
    assert.deepEqual(
      decideStream(namespace, method, args, yes),
      { allow: false, reason: 'forbidden-method' },
      `${namespace}/${method} is not stream-delivered`,
    )
  }
})

test('decideInvoke: request.sessionId methods authorize strictly on that field', () => {
  const shared = ['S-a', 'S-b']
  const cases = [
    ['session', 'projections', { request: { sessionId: 'S-a' } }],
    ['session', 'prompt', { request: { requestId: 'r', sessionId: 'S-a', mode: 'queue', content: [] } }],
    ['session', 'cancel', { request: { sessionId: 'S-a' } }],
    ['session', 'rename', { request: { sessionId: 'S-b', title: 'x' } }],
    ['session', 'selectModel', { request: { sessionId: 'S-b', provider: 'p', model: 'm' } }],
    ['session', 'updateQueue', { request: { sessionId: 'S-b', itemId: 'i', action: 'x' } }],
    ['session', 'attachment', { request: { sessionId: 'S-b', attachmentId: 'f' } }],
    ['job', 'kill', { request: { sessionId: 'S-b', jobId: 'j' } }],
    ['skills', 'list', { request: { sessionId: 'S-b' } }],
    ['messageFeedback', 'list', { request: { sessionId: 'S-b' } }],
    ['messageFeedback', 'put', { request: { sessionId: 'S-b', messageId: 'm', rating: 'up' } }],
    ['messageFeedback', 'delete', { request: { sessionId: 'S-b', messageId: 'm' } }],
    ['schedule', 'list', { request: { sessionId: 'S-b' } }],
    ['workspace', 'pinSession', { request: { sessionId: 'S-b' } }],
    ['workspace', 'unpinSession', { request: { sessionId: 'S-b' } }],
    ['workspace', 'archiveSession', { request: { sessionId: 'S-b', stopActivity: true } }],
    ['workspace', 'unarchiveSession', { request: { sessionId: 'S-b' } }],
    ['workspace', 'deleteSession', { request: { sessionId: 'S-b' } }],
  ]
  for (const [namespace, method, args] of cases) {
    assert.deepEqual(decideInvoke(namespace, method, args, only(shared)), { allow: true }, `${namespace}/${method} with a shared id`)
    assert.deepEqual(
      decideInvoke(namespace, method, args, only([])),
      { allow: false, reason: 'not-shared' },
      `${namespace}/${method} with an unshared id`,
    )
  }
})

test('decideInvoke: a decoy NEXT to the real field does not unlock anything', () => {
  // Even on a registered method the extra id is dead weight: authorization
  // reads the declared field, nothing else — an unshared REAL id refuses
  // regardless of what decoys ride along.
  const args = { request: { sessionId: 'VICTIM', extra: 'S-shared' } }
  assert.deepEqual(decideInvoke('session', 'rename', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('session', 'rename', args, only(['S-shared'])), { allow: false, reason: 'not-shared' })
})

test('decideInvoke: missing, empty, or non-string field values are no-session', () => {
  for (const args of [
    { request: {} },
    { request: { sessionId: '' } },
    { request: { sessionId: 42 } },
    { request: { sessionId: null } },
    { request: 'not-an-object' },
    {},
    'garbage',
    null,
    undefined,
    7,
  ]) {
    assert.deepEqual(
      decideInvoke('session', 'projections', args, yes),
      { allow: false, reason: 'no-session' },
      JSON.stringify(args) + ' claims no session through the registered field',
    )
  }
})

test('decideInvoke: address kind session uses sessionId, subagent checks childSessionId + optional parentSessionId', () => {
  const shared = ['S-parent', 'S-direct']
  const family = (roots, child) => (id) => roots.includes(id) || id === child
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'session', sessionId: 'S-direct' }, throughSeq: 5 } }, only(shared)),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'subagent', parentSessionId: 'S-parent', childSessionId: 'S-child', mode: 'continuable' } } }, family(shared, 'S-child')),
    { allow: true },
    'both parent and child are accessible when child inherits parent share',
  )
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'subagent', childSessionId: 'S-child' } } }, family(shared, 'S-child')),
    { allow: true },
    '0.2.2-rc.2 subagent address may omit parentSessionId and checks childSessionId',
  )
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'subagent', parentSessionId: 'S-parent', childSessionId: 'S-foreign', mode: 'continuable' } } }, family(shared, 'S-child')),
    { allow: false, reason: 'not-shared' },
    'shared parent cannot smuggle a foreign child in address',
  )
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'subagent', parentSessionId: 'VICTIM', childSessionId: 'S-child' } } }, family(shared, 'S-child')),
    { allow: false, reason: 'not-shared' },
    'when parentSessionId is supplied, it is still share-checked',
  )
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'session', sessionId: 'VICTIM' } } }, only(shared)),
    { allow: false, reason: 'not-shared' },
  )
})

test('decideInvoke: unknown address kinds and missing address ids are no-session', () => {
  for (const address of [
    { kind: 'direct', sessionId: 'S-x' },
    { kind: 'workspace', workspaceId: 'w' },
    { sessionId: 'S-x' },
    {},
    { kind: 'session' },
    { kind: 'subagent', parentSessionId: 'S-parent' },
    { kind: 'subagent', childSessionId: '' },
    { kind: 'subagent', parentSessionId: '', childSessionId: 'S-child' },
    { kind: 'subagent', parentSessionId: 3, childSessionId: 'S-child' },
  ]) {
    assert.deepEqual(
      decideInvoke('session', 'page', { request: { address } }, yes),
      { allow: false, reason: 'no-session' },
      'address ' + JSON.stringify(address),
    )
  }
  assert.deepEqual(decideInvoke('session', 'page', { request: {} }, yes), { allow: false, reason: 'no-session' })
})

test('decideInvoke: session/create is gated on a PRESENT workspaceId, never share-checked', () => {
  // The workspace id is not a share-table id: presence is the table's whole
  // demand — the route validates existence and auto-shares the result.
  assert.deepEqual(decideInvoke('session', 'create', { request: { workspaceId: 'W-not-shared' } }, no), { allow: true })
  assert.deepEqual(
    decideInvoke('session', 'create', { request: { workspaceId: 'W', cwd: '/x', sessionId: 'S' } }, no),
    { allow: true },
    'cwd/sessionId ride along; the route deletes them',
  )
  for (const args of [{ request: {} }, { request: { workspaceId: '' } }, { request: { workspaceId: 7 } }, {}]) {
    assert.deepEqual(
      decideInvoke('session', 'create', args, yes),
      { allow: false, reason: 'no-session' },
      JSON.stringify(args) + ' names no workspace',
    )
  }
})

test('decideInvoke: session/fork judges by the SOURCE session id', () => {
  const args = { request: { sessionId: 'S-src', atSeq: 4 } }
  assert.deepEqual(decideInvoke('session', 'fork', args, only(['S-src'])), { allow: true })
  assert.deepEqual(decideInvoke('session', 'fork', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('session', 'fork', { request: { atSeq: 1 } }, yes), { allow: false, reason: 'no-session' })
})

test('decideInvoke: subagents/prompt checks parent AND child (child via ancestor inheritance)', () => {
  const args = { request: { requestId: 'r', parentSessionId: 'S-parent', childSessionId: 'S-child', mode: 'continuable', delivery: 'queue', content: [] } }
  // The stub stands for store.isAccessible AFTER the parentOf walk: a real
  // child is not in the table but borrows its parent's share, so with only
  // 'S-parent' shared BOTH ids come back accessible. The inheritance itself
  // is store behavior (relay-server's parentOf wiring test); what is pinned
  // here is that BOTH registered fields are read and BOTH checked.
  const family = (shared, child) => (id) => shared.includes(id) || id === child
  assert.deepEqual(decideInvoke('subagents', 'prompt', args, family(['S-parent'], 'S-child')), { allow: true })
  assert.deepEqual(decideInvoke('subagents', 'prompt', args, only([])), { allow: false, reason: 'not-shared' })
  // The task's decoy: a shared parent with a child that belongs to nobody
  // (its own ancestor walk finds nothing shared) refuses.
  assert.deepEqual(
    decideInvoke('subagents', 'prompt', { request: { requestId: 'r', parentSessionId: 'S-parent', childSessionId: 'S-foreign', mode: 'continuable', delivery: 'queue', content: [] } }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'not-shared' },
    'a shared parent cannot smuggle a foreign child through',
  )
  assert.deepEqual(
    decideInvoke('subagents', 'prompt', { request: { parentSessionId: 'VICTIM', childSessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(decideInvoke('subagents', 'prompt', { request: { childSessionId: 'S-child' } }, family(['S-parent'], 'S-child')), { allow: true })
  assert.deepEqual(decideInvoke('subagents', 'prompt', { request: { childSessionId: 'S-foreign' } }, family(['S-parent'], 'S-child')), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('subagents', 'prompt', { request: { childSessionId: 'C', parentSessionId: '' } }, yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideInvoke('subagents', 'prompt', { request: { parentSessionId: 'S-parent' } }, yes), { allow: false, reason: 'no-session' })
})

test('decideInvoke: subagents/interruptByParent reads BOTH top-level ids', () => {
  // Top-level arguments — no request envelope at all. Same family stub as
  const family = (shared, child) => (id) => shared.includes(id) || id === child
  const args = { childSessionId: 'S-child', parentSessionId: 'S-parent', mode: 'continuable' }
  assert.deepEqual(decideInvoke('subagents', 'interruptByParent', args, family(['S-parent'], 'S-child')), { allow: true })
  assert.deepEqual(decideInvoke('subagents', 'interruptByParent', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(
    decideInvoke('subagents', 'interruptByParent', { childSessionId: 'S-foreign', parentSessionId: 'S-parent', mode: 'continuable' }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'not-shared' },
    'a foreign child refuses',
  )
  assert.deepEqual(
    decideInvoke('subagents', 'interruptByParent', { childSessionId: 'C', mode: 'continuable' }, yes),
    { allow: false, reason: 'no-session' },
  )
})

test('decideInvoke: subagents/interruptByUser (0.2.2-rc.2) reads only the top-level childSessionId', () => {
  // DSH 0.2.2-rc.2 renamed interruptByParent → interruptByUser and dropped
  // parentSessionId / mode. The child still borrows its ancestor's share
  // through parentOf; a foreign child refuses. A decoy parentSessionId is
  // not a registered field and is not read. interruptByParent stays for
  // 0.2.2-rc.1 (npm latest).
  const family = (shared, child) => (id) => shared.includes(id) || id === child
  const args = { childSessionId: 'S-child' }
  assert.deepEqual(decideInvoke('subagents', 'interruptByUser', args, family(['S-parent'], 'S-child')), { allow: true })
  assert.deepEqual(decideInvoke('subagents', 'interruptByUser', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(
    decideInvoke('subagents', 'interruptByUser', { childSessionId: 'S-foreign' }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'not-shared' },
    'a foreign child refuses',
  )
  assert.deepEqual(
    decideInvoke('subagents', 'interruptByUser', { childSessionId: 'S-child', parentSessionId: 'VICTIM' }, family(['S-parent'], 'S-child')),
    { allow: true },
    'unregistered fields are never read',
  )
  assert.deepEqual(
    decideInvoke('subagents', 'interruptByUser', { parentSessionId: 'S-parent' }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'no-session' },
  )
})

test('decideInvoke: subagents/selectModelByUser reads request.childSessionId', () => {
  const family = (shared, child) => (id) => shared.includes(id) || id === child
  const args = { request: { childSessionId: 'S-child', provider: 'deepseek', model: 'deepseek-chat' } }
  assert.deepEqual(decideInvoke('subagents', 'selectModelByUser', args, family(['S-parent'], 'S-child')), { allow: true })
  assert.deepEqual(decideInvoke('subagents', 'selectModelByUser', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(
    decideInvoke('subagents', 'selectModelByUser', { request: { childSessionId: 'S-foreign', provider: 'deepseek', model: 'm' } }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideInvoke('subagents', 'selectModelByUser', { request: { provider: 'deepseek', model: 'm' } }, family(['S-parent'], 'S-child')),
    { allow: false, reason: 'no-session' },
  )
})

test('decideInvoke: fileUploads/upload and fileReferences/list are gated on the top-level agentId', () => {
  const upload = { agentId: 'S-a', request: { data: 'Zm9v', name: 'x.png' } }
  const refs = { agentId: 'S-a', query: 'src' }
  assert.deepEqual(decideInvoke('fileUploads', 'upload', upload, only(['S-a'])), { allow: true })
  assert.deepEqual(decideInvoke('fileReferences', 'list', refs, only(['S-a'])), { allow: true })
  assert.deepEqual(decideInvoke('fileUploads', 'upload', upload, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('fileReferences', 'list', refs, only([])), { allow: false, reason: 'not-shared' })
  // The reviewer's decoy, replayed on the registered method: a SHARED id
  // padded into request.sessionId buys nothing while the registered field
  // points at an unshared session.
  const decoy = { agentId: 'VICTIM', request: { data: 'Zm9v', sessionId: 'S-shared' } }
  assert.deepEqual(decideInvoke('fileUploads', 'upload', decoy, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('fileReferences', 'list', { agentId: 'VICTIM', query: 'q', request: { sessionId: 'S-shared' } }, only(['S-shared'])), {
    allow: false,
    reason: 'not-shared',
  })
  for (const args of [{ request: { data: 'x' } }, { agentId: '' }, { agentId: 9 }]) {
    assert.deepEqual(
      decideInvoke('fileUploads', 'upload', args, yes),
      { allow: false, reason: 'no-session' },
      JSON.stringify(args) + ' claims no agent',
    )
  }
})

test('decideStream: $zr/events is the special events entry — no fields, no session check', () => {
  assert.deepEqual(decideStream('$zr', 'events', {}, no), { allow: true, sessionIds: [], events: true })
  // namespace/method at all — both refuse like anything unlisted.
  assert.deepEqual(decideInvoke('$zr', 'events', {}, yes), { allow: false, reason: 'forbidden-method' })
  assert.deepEqual(decideStream('events', 'result', {}, yes), { allow: false, reason: 'forbidden-method' })
})

test('parseEventResultBody: eventId + object result, everything else undefined', () => {
  const { parseEventResultBody } = require('../lib/relay-access.js')
  assert.deepEqual(parseEventResultBody({ eventId: 'evt-1', result: { kind: 'next' } }), { eventId: 'evt-1', result: { kind: 'next' } })
  assert.deepEqual(parseEventResultBody({ eventId: 'evt-1', result: { kind: 'result', value: { approve: true } } }), {
    eventId: 'evt-1',
    result: { kind: 'result', value: { approve: true } },
  })
  // The outcome travels verbatim: its RT validation (kinds next/result/
  // rejected, exact keys) is the GATEWAY's job, and a malformed one comes
  // back as the gateway's 200 error envelope.
  assert.deepEqual(parseEventResultBody({ eventId: 'evt-1', result: { kind: 'nonsense' } }), {
    eventId: 'evt-1',
    result: { kind: 'nonsense' },
  })
  for (const body of [
    undefined,
    null,
    'x',
    [],
    {},
    { eventId: '' , result: { kind: 'next' } },
    { eventId: 3, result: { kind: 'next' } },
    { eventId: 'evt-1' },
    { eventId: 'evt-1', result: 'next' },
    { eventId: 'evt-1', result: null },
  ]) {
    assert.equal(parseEventResultBody(body), undefined, JSON.stringify(body))
  }
})

test('decideInvoke: the T41a agentId group authorizes strictly on the top-level agentId', () => {
  const shared = ['S-a']
  const cases = [
    ['goals', 'get', { agentId: 'S-a' }],
    ['goals', 'edit', { agentId: 'S-a', ref: { id: 'g1', revision: 2 }, request: { objective: 'x' } }],
    ['goals', 'pause', { agentId: 'S-a', ref: { id: 'g1', revision: 2 } }],
    ['goals', 'resume', { agentId: 'S-a', ref: { id: 'g1', revision: 2 } }],
    ['goals', 'clear', { agentId: 'S-a', ref: { id: 'g1', revision: 3 } }],
    ['commands', 'list', { agentId: 'S-a' }],
    ['commands', 'execute', { agentId: 'S-a', line: '/model deepseek-chat', submittedAttachments: [] }],
    ['agentPresets', 'select', { agentId: 'S-a', agentPreset: 'default' }],
    ['sessionReferenceResolver', 'candidates', { agentId: 'S-a', query: '调试' }],
  ]
  for (const [namespace, method, args] of cases) {
    // candidates carries a resultFilter marker: its answer is narrowed to
    // accessible rows before it travels (relay-server.ts).
    const allowed =
      namespace === 'sessionReferenceResolver'
        ? { allow: true, filter: 'session-reference-candidates' }
        : { allow: true }
    assert.deepEqual(decideInvoke(namespace, method, args, only(shared)), allowed, `${namespace}/${method} with a shared id`)
    assert.deepEqual(
      decideInvoke(namespace, method, args, only([])),
      { allow: false, reason: 'not-shared' },
      `${namespace}/${method} with an unshared id`,
    )
  }
  const decoy = { agentId: 'VICTIM', line: '/permission acceptEdits', request: { sessionId: 'S-shared' } }
  assert.deepEqual(decideInvoke('commands', 'execute', decoy, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('goals', 'get', { agentId: 'VICTIM', request: { sessionId: 'S-shared' } }, only(['S-shared'])), {
    allow: false,
    reason: 'not-shared',
  })
  for (const args of [{ agentId: '' }, { agentId: 42 }, {}, 'garbage', undefined]) {
    assert.deepEqual(
      decideInvoke('commands', 'list', args, yes),
      { allow: false, reason: 'no-session' },
      JSON.stringify(args) + ' claims no agent',
    )
  }
})

test('decideInvoke: sessionFeedback/record is a plain request.sessionId method', () => {
  const args = { request: { sessionId: 'S-a', category: 'task-result', text: '慢' } }
  assert.deepEqual(decideInvoke('sessionFeedback', 'record', args, only(['S-a'])), { allow: true })
  assert.deepEqual(decideInvoke('sessionFeedback', 'record', args, only([])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(
    decideInvoke('sessionFeedback', 'record', { request: { sessionId: 'VICTIM' }, extra: { sessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(decideInvoke('sessionFeedback', 'record', { request: {} }, yes), { allow: false, reason: 'no-session' })
})

test('decideInvoke: workspaceFiles reads read share-check the top-level workspaceFileScopeId', () => {
  const shared = ['S-a']
  const cases = [
    ['workspaceFiles', 'list', { workspaceFileScopeId: 'S-a', path: 'src' }],
    ['workspaceFiles', 'read', { workspaceFileScopeId: 'S-a', path: 'src/index.ts', range: { offset: 0 } }],
    ['workspaceFiles', 'readBytes', { workspaceFileScopeId: 'S-a', path: 'logo.png', options: {} }],
    ['workspaceFiles', 'stat', { workspaceFileScopeId: 'S-a', path: '.' }],
    ['workspaceFiles', 'search', { workspaceFileScopeId: 'S-a', request: { query: 'foo', excludedPaths: [], includeHidden: false, respectGitignore: true } }],
  ]
  for (const [namespace, method, args] of cases) {
    assert.deepEqual(decideInvoke(namespace, method, args, only(shared)), { allow: true }, `${namespace}/${method} with a shared scope`)
    assert.deepEqual(
      decideInvoke(namespace, method, args, only([])),
      { allow: false, reason: 'not-shared' },
      `${namespace}/${method} with an unshared scope`,
    )
  }
  // The scope field is the ONLY thing checked: a shared id padded into
  assert.deepEqual(
    decideInvoke('workspaceFiles', 'read', { workspaceFileScopeId: 'VICTIM', path: 'x', request: { sessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  for (const args of [{ workspaceFileScopeId: '' }, { workspaceFileScopeId: 7 }, { path: 'x' }, {}]) {
    assert.deepEqual(
      decideInvoke('workspaceFiles', 'stat', args, yes),
      { allow: false, reason: 'no-session' },
      JSON.stringify(args) + ' claims no scope',
    )
  }
})

test('decideInvoke: the terminal agentId half authorizes on the top-level agentId', () => {
  const shared = ['S-a']
  const cases = [
    ['terminal', 'environment', { agentId: 'S-a' }],
    ['terminal', 'shells', { agentId: 'S-a' }],
    ['terminal', 'create', { agentId: 'S-a', request: { id: 'term-1', cols: 80, rows: 24 } }],
    ['terminal', 'write', { agentId: 'S-a', id: 'term-1', attachmentId: 'att-1', data: 'ls\n' }],
    ['terminal', 'resize', { agentId: 'S-a', id: 'term-1', attachmentId: 'att-1', cols: 100, rows: 30 }],
    ['terminal', 'rename', { agentId: 'S-a', id: 'term-1', title: '构建' }],
    ['terminal', 'close', { agentId: 'S-a', id: 'term-1' }],
  ]
  for (const [namespace, method, args] of cases) {
    assert.deepEqual(decideInvoke(namespace, method, args, only(shared)), { allow: true }, `${namespace}/${method} with a shared id`)
    assert.deepEqual(
      decideInvoke(namespace, method, args, only([])),
      { allow: false, reason: 'not-shared' },
      `${namespace}/${method} with an unshared id`,
    )
  }
  // The client-generated terminal/attachment ids are dead weight: a shared id
  const decoy = { agentId: 'VICTIM', id: 'S-shared', attachmentId: 'S-shared' }
  assert.deepEqual(decideInvoke('terminal', 'write', decoy, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('terminal', 'create', { agentId: '' }, yes), { allow: false, reason: 'no-session' })
})

test('decideInvoke: terminal/list reads the TOP-LEVEL sessionId (retain is stream-only)', () => {
  const list = { sessionId: 'S-a' }
  assert.deepEqual(decideInvoke('terminal', 'list', list, only(['S-a'])), { allow: true }, 'terminal/list with a shared id')
  assert.deepEqual(decideInvoke('terminal', 'list', list, only([])), { allow: false, reason: 'not-shared' }, 'terminal/list with an unshared id')
  // top-level sessionId is read.
  assert.deepEqual(decideInvoke('terminal', 'list', { sessionId: 'VICTIM', id: 'S-shared' }, only(['S-shared'])), {
    allow: false,
    reason: 'not-shared',
  })
  assert.deepEqual(decideInvoke('terminal', 'list', {}, yes), { allow: false, reason: 'no-session' })
})

test('decideStream: the T41a scoped streams claim their ids and refuse the invoke route', () => {
  const shared = ['S-a']
  // Allowed on the stream route; the claimed ids ride back so the relay kills
  assert.deepEqual(
    decideStream('workspaceFiles', 'changes', { workspaceFileScopeId: 'S-a', path: '.' }, only(shared)),
    { allow: true, sessionIds: ['S-a'] },
  )
  assert.deepEqual(
    decideStream('terminal', 'follow', { agentId: 'S-a', id: 'term-1', attachmentId: 'att-1' }, only(shared)),
    { allow: true, sessionIds: ['S-a'] },
  )
  assert.deepEqual(decideStream('terminal', 'retain', { sessionId: 'S-a', id: 'term-1' }, only(shared)), {
    allow: true,
    sessionIds: ['S-a'],
  })
  // 0.2.2-rc.2: live Agent-terminal roster, same sessionId as retain/list.
  assert.deepEqual(decideStream('terminal', 'watch', { sessionId: 'S-a' }, only(shared)), {
    allow: true,
    sessionIds: ['S-a'],
  })
  assert.deepEqual(
    decideStream('workspaceFiles', 'changes', { workspaceFileScopeId: 'VICTIM', path: '.' }, only(shared)),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(decideStream('terminal', 'follow', { agentId: 'VICTIM', id: 't', attachmentId: 'a' }, only(shared)), {
    allow: false,
    reason: 'not-shared',
  })
  assert.deepEqual(decideStream('terminal', 'retain', { sessionId: '' }, yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideStream('terminal', 'watch', { sessionId: 'VICTIM' }, only(shared)), {
    allow: false,
    reason: 'not-shared',
  })
  assert.deepEqual(decideStream('terminal', 'watch', {}, yes), { allow: false, reason: 'no-session' })
  for (const [namespace, method, args] of [
    ['workspaceFiles', 'changes', { workspaceFileScopeId: 'S-a', path: '.' }],
    ['terminal', 'follow', { agentId: 'S-a', id: 't', attachmentId: 'a' }],
    ['terminal', 'retain', { sessionId: 'S-a', id: 't' }],
    ['terminal', 'watch', { sessionId: 'S-a' }],
  ]) {
    assert.deepEqual(
      decideInvoke(namespace, method, args, yes),
      { allow: false, reason: 'forbidden-method' },
      `${namespace}/${method} is stream-only`,
    )
  }
})

test('decideStream: terminal/attach allows with the uplink marker, refuses unshared and on invoke', () => {
  const args = { agentId: 'S-a', id: 'term-1', window: { cols: 80, rows: 24 } }
  // DSH 0.2.2 merged follow+write+resize into one duplex stream: the decision
  // carries `uplink: true` so the route arms the /v1/stream-uplink channel.
  assert.deepEqual(decideStream('terminal', 'attach', args, only(['S-a'])), {
    allow: true,
    sessionIds: ['S-a'],
    uplink: true,
  })
  assert.deepEqual(decideStream('terminal', 'attach', { agentId: 'VICTIM', id: 'term-1' }, only(['S-a'])), {
    allow: false,
    reason: 'not-shared',
  })
  assert.deepEqual(decideInvoke('terminal', 'attach', args, yes), { allow: false, reason: 'forbidden-method' })
  assert.deepEqual(decideStream('terminal', 'follow', { agentId: 'S-a', id: 'term-1' }, only(['S-a'])), {
    allow: true,
    sessionIds: ['S-a'],
  })
  assert.deepEqual(decideStream('terminal', 'attach', { id: 'term-1' }, yes), { allow: false, reason: 'no-session' })
})

test('decideHttpRoute: only the two registered routes allow, everything else is unknown-route', () => {
  assert.deepEqual(decideHttpRoute('changes.summary', 'sessionId=S1&seq=1', yes), { allow: true, query: 'sessionId=S1&seq=1' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S1&seq=1&index=0', yes), { allow: true, query: 'sessionId=S1&seq=1&index=0' })
  assert.deepEqual(decideHttpRoute('session.export', 'sessionId=S1', yes), { allow: false, reason: 'unknown-route' })
  assert.deepEqual(decideHttpRoute('changes.open', 'sessionId=S1&seq=1&index=0', yes), { allow: false, reason: 'unknown-route' })
  assert.deepEqual(decideHttpRoute('present.host', '', yes), { allow: false, reason: 'unknown-route' })
  // A prototype key name from the wire must not resolve through the object
  assert.deepEqual(decideHttpRoute('constructor', 'sessionId=S1', yes), { allow: false, reason: 'unknown-route' })
  assert.deepEqual(decideHttpRoute('__proto__', 'sessionId=S1', yes), { allow: false, reason: 'unknown-route' })
  assert.deepEqual(decideHttpRoute(undefined, 'sessionId=S1', yes), { allow: false, reason: 'unknown-route' })
})

test('decideHttpRoute: the session field must be present, single, and shared', () => {
  assert.deepEqual(decideHttpRoute('changes.summary', 'seq=1', yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideHttpRoute('changes.summary', 'sessionId=&seq=1', yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideHttpRoute('changes.summary', 'sessionId=S1&sessionId=S2', yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideHttpRoute('changes.summary', undefined, yes), { allow: false, reason: 'no-session' })
  // The share-table discipline, verbatim from decideInvoke: an unshared id
  // refuses even when everything else is well-formed.
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S-secret&seq=1&index=0', no), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S-shared&seq=1&index=0', only(['S-shared'])), { allow: true, query: 'sessionId=S-shared&seq=1&index=0' })
})

test('decideHttpRoute: control characters in key names cannot split a parameter past the check', () => {
  // The reviewed bypass: URLSearchParams kept the tab inside `session\tId`,
  // the WHATWG URL parser strips it when the synthetic Request URL is built,
  // and the serving route's get('sessionId') then read the FIRST parameter —
  // the secret. The decision now rebuilds the query, so what was checked is
  // what dispatches: only the APPROVED id travels.
  for (const query of [
    'session\tId=S-secret&sessionId=S-shared&seq=1&index=0',
    'session\rId=S-secret&sessionId=S-shared&seq=1&index=0',
    'session\nId=S-secret&sessionId=S-shared&seq=1&index=0',
    'session\t\r\nId=S-secret&sessionId=S-shared&seq=1&index=0',
  ]) {
    const decision = decideHttpRoute('changes.diff', query, only(['S-shared']))
    assert.deepEqual(decision, { allow: true, query: 'sessionId=S-shared&seq=1&index=0' }, query)
    assert.equal(new URLSearchParams(decision.allow ? decision.query : '').getAll('sessionId').join(), 'S-shared')
    assert.ok(!decision.allow || !decision.query.includes('S-secret'), query)
  }
})

test('decideHttpRoute: whitelisted parameters only, fixed order, garbage coordinates refuse', () => {
  assert.deepEqual(decideHttpRoute('changes.summary', '?sessionId=S1&foo=bar&seq=5', yes), { allow: true, query: 'sessionId=S1&seq=5' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S1&seq=1%2F..%2F', yes), { allow: false, reason: 'bad-query' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S1&seq=1#/../../session.export', yes), { allow: false, reason: 'bad-query' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S1&seq=1&seq=2', yes), { allow: false, reason: 'bad-query' })
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S1&index=-1', yes), { allow: false, reason: 'bad-query' })
  // Percent-encoded key names decode like any other query text: two reads
  assert.deepEqual(decideHttpRoute('changes.diff', 'sessionId=S-shared&%73essionId=S-secret&seq=1', yes), { allow: false, reason: 'no-session' })
})

test('API-2: P0 session-scoped endpoints enforce invoke/stream mode and session ownership', () => {
  for (const [ns, method, args] of [
    ['agentTeams', 'setEnabled', { agentId: 'S-shared', enabled: true }],
    ['userQuestions', 'answer', { agentId: 'S-shared', callId: 'c1', answer: {} }],
    ['userQuestions', 'holdTimeout', { agentId: 'S-shared', id: 'q1' }],
    ['actionCards', 'act', { agentId: 'S-shared', callId: 'c1', verb: 'confirm' }],
    ['pluginRecommendations', 'describe', { agentId: 'S-shared', callId: 'c1' }],
    ['goals', 'create', { agentId: 'S-shared', request: { title: 'g' } }],
    ['goals', 'complete', { agentId: 'S-shared', ref: { id: 'g1' } }],
  ]) {
    assert.deepEqual(decideInvoke(ns, method, args, only(['S-shared'])), { allow: true }, `${ns}/${method}`)
    assert.deepEqual(decideInvoke(ns, method, args, only([])), { allow: false, reason: 'not-shared' }, `${ns}/${method} unshared`)
    assert.deepEqual(decideStream(ns, method, args, yes), { allow: false, reason: 'forbidden-method' }, `${ns}/${method} stream`)
  }
  for (const [ns, method, args] of [
    ['userQuestions', 'attachWait', { agentId: 'S-shared', callId: 'c1' }],
    ['userQuestions', 'watchTimeout', { agentId: 'S-shared', id: 'q1' }],
    ['toolResults', 'watch', { request: { sessionId: 'S-shared', toolCallId: 'c1' } }],
  ]) {
    assert.deepEqual(decideStream(ns, method, args, only(['S-shared'])), { allow: true, sessionIds: ['S-shared'] }, `${ns}/${method}`)
    assert.deepEqual(decideStream(ns, method, args, only([])), { allow: false, reason: 'not-shared' }, `${ns}/${method} unshared`)
    assert.deepEqual(decideInvoke(ns, method, args, yes), { allow: false, reason: 'forbidden-method' }, `${ns}/${method} invoke`)
  }
})

test('API-4: 31 session-scoped forgePanel endpoints validate top-level sessionId and mode', () => {
  const shared = { sessionId: 'S-shared' }
  const secret = { sessionId: 'S-secret' }
  assert.deepEqual(decideStream('forgePanel', 'follow', shared, only(['S-shared'])), { allow: true, sessionIds: ['S-shared'] })
  assert.deepEqual(decideStream('forgePanel', 'follow', secret, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('forgePanel', 'follow', shared, yes), { allow: false, reason: 'forbidden-method' })

  const unary = [
    'branches',
    'diffBases',
    'localCommits',
    'localDiff',
    'localText',
    'localWrite',
    'changeRequestChecks',
    'changeRequestCommits',
    'changeRequestDiff',
    'changeRequestReview',
    'changeRequestText',
    'changeRequestViewed',
    'reviewerCandidates',
    'requestWorktree',
    'cancelWorktree',
    'continueInProject',
    'restoreWorktree',
    'retryWorktree',
    'stopCreation',
    'worktreeCleanup',
    'refresh',
    'track',
    'dismiss',
    'setFileViewed',
    'changeRequestReviewWrite',
    'submitReview',
    'requestReviews',
    'rerunChecks',
    'markReady',
    'updateBranch',
    'merge',
    'setAutoMerge',
  ]
  assert.equal(unary.length, 32)
  for (const method of unary) {
    assert.deepEqual(decideInvoke('forgePanel', method, shared, only(['S-shared'])), { allow: true }, method)
    assert.deepEqual(decideInvoke('forgePanel', method, secret, only(['S-shared'])), { allow: false, reason: 'not-shared' }, `${method} unshared`)
    assert.deepEqual(decideInvoke('forgePanel', method, { request: shared }, yes), { allow: false, reason: 'no-session' }, `${method} wrong nesting`)
    assert.deepEqual(decideStream('forgePanel', method, shared, yes), { allow: false, reason: 'forbidden-method' }, `${method} stream`)
  }
})

test('API-6: workspace/insertSessionBefore, session/search, and agentPresets/list|read access decisions', () => {
  assert.deepEqual(
    decideInvoke('workspace', 'insertSessionBefore', { request: { workspaceId: 'w-1', sessionId: 'S-a' } }, only(['S-a'])),
    { allow: true, filter: 'workspace-value' },
  )
  assert.deepEqual(
    decideInvoke('workspace', 'insertSessionBefore', { request: { workspaceId: 'w-1', sessionId: 'S-a', beforeSessionId: 'S-b' } }, only(['S-a', 'S-b'])),
    { allow: true, filter: 'workspace-value' },
  )
  assert.deepEqual(
    decideInvoke('workspace', 'insertSessionBefore', { request: { workspaceId: 'w-1', sessionId: 'S-a', beforeSessionId: 'S-secret' } }, only(['S-a'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideInvoke('workspace', 'insertSessionBefore', { request: { sessionId: 'S-a' } }, yes),
    { allow: false, reason: 'no-session' },
  )

  assert.deepEqual(
    decideInvoke('session', 'search', { request: { query: 'auth' } }, no),
    { allow: true, filter: 'session-search' },
  )
  assert.deepEqual(decideInvoke('agentPresets', 'list', {}, no), { allow: true })
  assert.deepEqual(decideInvoke('agentPresets', 'read', { agentPreset: 'standard' }, no), { allow: true })
})

test('decideUploadQuery: whitelists optional single valid MIME mediaType and drops unknown params', () => {
  assert.deepEqual(
    decideUploadQuery('sessionId=S-a&name=photo.png&mediaType=image%2Fpng&extra=ignored', only(['S-a'])),
    {
      allow: true,
      sessionId: 'S-a',
      name: 'photo.png',
      mediaType: 'image/png',
      query: 'sessionId=S-a&name=photo.png&mediaType=image%2Fpng',
    },
  )
  assert.deepEqual(
    decideUploadQuery('sessionId=S-a&mediaType=%20application%2Fvnd.ms-excel%20', only(['S-a'])),
    {
      allow: true,
      sessionId: 'S-a',
      name: undefined,
      mediaType: 'application/vnd.ms-excel',
      query: 'sessionId=S-a&mediaType=application%2Fvnd.ms-excel',
    },
  )
  assert.deepEqual(
    decideUploadQuery('sessionId=S-a&mediaType=', only(['S-a'])),
    {
      allow: true,
      sessionId: 'S-a',
      name: undefined,
      mediaType: undefined,
      query: 'sessionId=S-a',
    },
  )
  assert.deepEqual(
    decideUploadQuery('sessionId=S-a&mediaType=image/png&mediaType=image/jpeg', yes),
    { allow: false, reason: 'bad-query' },
  )
  for (const bad of ['image', 'image/', '/png', 'image/png;charset=utf-8', 'image/png\r\nX:1', `${'a'.repeat(120)}/${'b'.repeat(10)}`]) {
    assert.deepEqual(
      decideUploadQuery(`sessionId=S-a&mediaType=${encodeURIComponent(bad)}`, yes),
      { allow: false, reason: 'bad-query' },
      `bad mediaType ${JSON.stringify(bad)}`,
    )
  }
})

test('D23-5: sessionStatus/mark and sessionStatus/follow access control', () => {
  assert.deepEqual(
    decideInvoke('sessionStatus', 'mark', { sessionId: 'S-shared', action: { type: 'unread' } }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('sessionStatus', 'mark', { sessionId: 'S-secret', action: { type: 'unread' } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideInvoke('sessionStatus', 'mark', { request: { sessionId: 'S-shared' } }, yes),
    { allow: false, reason: 'no-session' },
  )
  assert.deepEqual(
    decideStream('sessionStatus', 'mark', { sessionId: 'S-shared' }, yes),
    { allow: false, reason: 'forbidden-method' },
  )
  assert.deepEqual(
    decideStream('sessionStatus', 'follow', {}, no),
    { allow: true, filter: 'session-status', sessionIds: [] },
  )
  assert.deepEqual(
    decideInvoke('sessionStatus', 'follow', {}, yes),
    { allow: false, reason: 'forbidden-method' },
  )
})

test('D23-6: forgePanel/{worktreeBases,revisit,reviewStage,changesLens} enforce sessionId and mode while review*/extensions stay unregistered', () => {
  const shared = { sessionId: 'S-shared' }
  const secret = { sessionId: 'S-secret' }
  for (const method of ['worktreeBases', 'revisit', 'reviewStage']) {
    assert.deepEqual(decideInvoke('forgePanel', method, shared, only(['S-shared'])), { allow: true }, method)
    assert.deepEqual(decideInvoke('forgePanel', method, secret, only(['S-shared'])), { allow: false, reason: 'not-shared' }, `${method} unshared`)
    assert.deepEqual(decideInvoke('forgePanel', method, { request: shared }, yes), { allow: false, reason: 'no-session' }, `${method} wrong nesting`)
    assert.deepEqual(decideStream('forgePanel', method, shared, yes), { allow: false, reason: 'forbidden-method' }, `${method} stream`)
  }

  assert.deepEqual(decideStream('forgePanel', 'changesLens', shared, only(['S-shared'])), { allow: true, sessionIds: ['S-shared'] })
  assert.deepEqual(decideStream('forgePanel', 'changesLens', secret, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideStream('forgePanel', 'changesLens', { request: shared }, yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideInvoke('forgePanel', 'changesLens', shared, yes), { allow: false, reason: 'forbidden-method' })

  for (const [method, args] of [
    ['extensions', {}],
    ['review', shared],
    ['reviewFollow', shared],
  ]) {
    assert.deepEqual(decideInvoke('forgePanel', method, args, yes), { allow: false, reason: 'forbidden-method' }, `${method} invoke`)
    assert.deepEqual(decideStream('forgePanel', method, args, yes), { allow: false, reason: 'forbidden-method' }, `${method} stream`)
  }
})

test('alpha.4: sidechat/fork enforces request.sessionId while workspace/archiveAllSessions stays unregistered', () => {
  assert.deepEqual(decideInvoke('sidechat', 'fork', { request: { sessionId: 'S-shared' } }, only(['S-shared'])), { allow: true })
  assert.deepEqual(decideInvoke('sidechat', 'fork', { request: { sessionId: 'S-secret' } }, only(['S-shared'])), { allow: false, reason: 'not-shared' })
  assert.deepEqual(decideInvoke('sidechat', 'fork', { sessionId: 'S-shared' }, yes), { allow: false, reason: 'no-session' })
  assert.deepEqual(decideStream('sidechat', 'fork', { request: { sessionId: 'S-shared' } }, yes), { allow: false, reason: 'forbidden-method' })
  assert.deepEqual(decideInvoke('workspace', 'archiveAllSessions', { request: { workspaceId: 'W-1' } }, yes), { allow: false, reason: 'forbidden-method' })

  for (const method of ['state', 'setSelection', 'clearSelection']) {
    assert.deepEqual(decideInvoke('environmentOption', method, { sessionId: 'S-shared' }, only(['S-shared'])), { allow: true }, method)
    assert.deepEqual(decideInvoke('environmentOption', method, { sessionId: 'S-secret' }, only(['S-shared'])), { allow: false, reason: 'not-shared' }, method)
    assert.deepEqual(decideInvoke('environmentOption', method, {}, yes), { allow: false, reason: 'no-session' }, method)
    assert.deepEqual(decideStream('environmentOption', method, { sessionId: 'S-shared' }, yes), { allow: false, reason: 'forbidden-method' }, method)
  }
  assert.deepEqual(decideInvoke('environmentOption', 'listDirectories', { handle: 'ssh-1', path: '/srv' }, no), { allow: true })
  assert.deepEqual(decideStream('environmentOption', 'listDirectories', { handle: 'ssh-1', path: '/srv' }, yes), { allow: false, reason: 'forbidden-method' })
})

test('0.3.0-alpha.1: execHostOption/*, rewind/rewind, sidechat/archiveUnused, agentPresets/composed, terminal/handBack and fail-closed endpoints', () => {
  for (const method of ['state', 'setSelection', 'clearSelection']) {
    assert.deepEqual(decideInvoke('execHostOption', method, { sessionId: 'S-shared' }, only(['S-shared'])), { allow: true }, method)
    assert.deepEqual(decideInvoke('execHostOption', method, { sessionId: 'S-secret' }, only(['S-shared'])), { allow: false, reason: 'not-shared' }, method)
    assert.deepEqual(decideInvoke('execHostOption', method, {}, yes), { allow: false, reason: 'no-session' }, method)
    assert.deepEqual(decideStream('execHostOption', method, { sessionId: 'S-shared' }, yes), { allow: false, reason: 'forbidden-method' }, method)
  }
  assert.deepEqual(decideInvoke('execHostOption', 'listDirectories', { handle: 'ssh-1', path: '/srv' }, no), { allow: true })
  assert.deepEqual(decideStream('execHostOption', 'listDirectories', { handle: 'ssh-1', path: '/srv' }, yes), { allow: false, reason: 'forbidden-method' })

  for (const [namespace, method, validArgs, unsharedArgs] of [
    ['sidechat', 'archiveUnused', { request: { sessionId: 'S-shared' } }, { request: { sessionId: 'S-secret' } }],
    ['rewind', 'rewind', { request: { sessionId: 'S-shared', retractedUserMessageId: 'm1' } }, { request: { sessionId: 'S-secret', retractedUserMessageId: 'm1' } }],
    ['agentPresets', 'composed', { agentId: 'S-shared' }, { agentId: 'S-secret' }],
    ['terminal', 'handBack', { agentId: 'S-shared', id: 't1', confirmed: true }, { agentId: 'S-secret', id: 't1', confirmed: true }],
  ]) {
    assert.deepEqual(decideInvoke(namespace, method, validArgs, only(['S-shared'])), { allow: true }, `${namespace}/${method} shared`)
    assert.deepEqual(decideInvoke(namespace, method, unsharedArgs, only(['S-shared'])), { allow: false, reason: 'not-shared' }, `${namespace}/${method} secret`)
    assert.deepEqual(decideInvoke(namespace, method, {}, yes), { allow: false, reason: 'no-session' }, `${namespace}/${method} missing`)
    assert.deepEqual(decideStream(namespace, method, validArgs, yes), { allow: false, reason: 'forbidden-method' }, `${namespace}/${method} stream`)
  }

  for (const [namespace, method, args] of [
    ['workspace', 'archiveAllSessions', { request: { workspaceId: 'W-1' } }],
    ['remoteConnection', 'status', {}],
    ['deviceHub', 'list', {}],
    ['forgePanel', 'providerHosts', { sessionId: 'S-shared' }],
    ['forgePanel', 'reviewChangeState', { url: 'https://github.com/org/repo/pull/1' }],
    ['connectors', 'list', {}],
    ['sessionAutoResume', 'status', {}],
  ]) {
    assert.deepEqual(decideInvoke(namespace, method, args, yes), { allow: false, reason: 'forbidden-method' }, `${namespace}/${method} invoke`)
    assert.deepEqual(decideStream(namespace, method, args, yes), { allow: false, reason: 'forbidden-method' }, `${namespace}/${method} stream`)
  }
})

test('0.4.0-alpha.1: workspace/updateEnvironment and workspace/checkResources stay local-only, and session/page stays retained', () => {
  // workspace/updateEnvironment stays local-only (consistent with workspace/rename, create, delete)
  assert.deepEqual(
    decideInvoke(
      'workspace',
      'updateEnvironment',
      { request: { environmentId: 'env-1', resources: [{ kind: 'dir', path: '/srv/w-1' }] } },
      yes,
    ),
    { allow: false, reason: 'forbidden-method' },
    'workspace/updateEnvironment is not relayed',
  )
  assert.deepEqual(
    decideStream('workspace', 'updateEnvironment', { request: { environmentId: 'env-1' } }, yes),
    { allow: false, reason: 'forbidden-method' },
    'workspace/updateEnvironment stream refused',
  )

  // workspace/checkResources carries only { resources } and stays local-only
  assert.deepEqual(
    decideInvoke(
      'workspace',
      'checkResources',
      { request: { resources: [{ kind: 'dir', path: '/srv/w-1' }] } },
      yes,
    ),
    { allow: false, reason: 'forbidden-method' },
    'workspace/checkResources is not relayed',
  )
  assert.deepEqual(
    decideStream('workspace', 'checkResources', { request: { resources: [] } }, yes),
    { allow: false, reason: 'forbidden-method' },
  )

  // Retain 0.3.x session/page compatibility and admit 0.4.0-alpha.1 session/events,
  // session/resumeQueue, agentPresets/label, and worktreeUi/*
  assert.deepEqual(
    decideInvoke('session', 'page', { request: { address: { kind: 'session', sessionId: 'S-shared' } } }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('session', 'events', { request: { address: { kind: 'session', sessionId: 'S-shared' } } }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('session', 'events', { request: { address: { kind: 'session', sessionId: 'S-secret' } } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideStream('session', 'events', { request: { address: { kind: 'session', sessionId: 'S-shared' } } }, yes),
    { allow: false, reason: 'forbidden-method' },
  )

  for (const [namespace, method, validArgs, unsharedArgs] of [
    ['session', 'resumeQueue', { request: { sessionId: 'S-shared' } }, { request: { sessionId: 'S-secret' } }],
    ['agentPresets', 'label', { agentId: 'S-shared' }, { agentId: 'S-secret' }],
    ['worktreeUi', 'revisit', { sessionId: 'S-shared' }, { sessionId: 'S-secret' }],
    ['worktreeUi', 'worktreeCleanup', { sessionId: 'S-shared', revision: null }, { sessionId: 'S-secret', revision: null }],
    ['worktreeUi', 'worktreeBases', { sessionId: 'S-shared', query: '' }, { sessionId: 'S-secret', query: '' }],
    ['worktreeUi', 'requestWorktree', { sessionId: 'S-shared', from: 'main', name: null }, { sessionId: 'S-secret', from: 'main', name: null }],
    ['worktreeUi', 'cancelWorktree', { sessionId: 'S-shared' }, { sessionId: 'S-secret' }],
    ['worktreeUi', 'stopCreation', { sessionId: 'S-shared' }, { sessionId: 'S-secret' }],
    ['worktreeUi', 'retryWorktree', { sessionId: 'S-shared', fetch: false }, { sessionId: 'S-secret', fetch: false }],
    ['worktreeUi', 'restoreWorktree', { sessionId: 'S-shared' }, { sessionId: 'S-secret' }],
    ['worktreeUi', 'continueInProject', { sessionId: 'S-shared' }, { sessionId: 'S-secret' }],
  ]) {
    assert.deepEqual(decideInvoke(namespace, method, validArgs, only(['S-shared'])), { allow: true }, `${namespace}/${method} shared`)
    assert.deepEqual(decideInvoke(namespace, method, unsharedArgs, only(['S-shared'])), { allow: false, reason: 'not-shared' }, `${namespace}/${method} secret`)
    assert.deepEqual(decideInvoke(namespace, method, {}, yes), { allow: false, reason: 'no-session' }, `${namespace}/${method} missing`)
    assert.deepEqual(decideStream(namespace, method, validArgs, yes), { allow: false, reason: 'forbidden-method' }, `${namespace}/${method} stream`)
  }

  assert.deepEqual(
    decideStream('worktreeUi', 'follow', { sessionId: 'S-shared' }, only(['S-shared'])),
    { allow: true, sessionIds: ['S-shared'] },
    'worktreeUi/follow shared stream',
  )
  assert.deepEqual(
    decideStream('worktreeUi', 'follow', { sessionId: 'S-secret' }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
    'worktreeUi/follow secret stream',
  )
  assert.deepEqual(
    decideInvoke('worktreeUi', 'follow', { sessionId: 'S-shared' }, yes),
    { allow: false, reason: 'forbidden-method' },
    'worktreeUi/follow invoke refused',
  )

  // New host-level execHostOption endpoints in 0.4.0 stay fail-closed
  for (const [method, args] of [
    ['watchHosts', {}],
    ['connect', { handle: 'ssh-1' }],
    ['createWorkspace', { handle: 'ssh-1', cwd: '/srv/app' }],
  ]) {
    assert.deepEqual(decideInvoke('execHostOption', method, args, yes), { allow: false, reason: 'forbidden-method' }, `execHostOption/${method} invoke`)
    assert.deepEqual(decideStream('execHostOption', method, args, yes), { allow: false, reason: 'forbidden-method' }, `execHostOption/${method} stream`)
  }
})

test('0.4.0-alpha.2 decideStream/decideInvoke: session/searchStream allowed as filtered stream and refused on invoke', () => {
  assert.deepEqual(
    decideStream('session', 'searchStream', { request: { query: 'hello' } }, no),
    { allow: true, filter: 'session-search', sessionIds: [] },
  )
  assert.deepEqual(
    decideStream('session', 'searchStream', {}, no),
    { allow: true, filter: 'session-search', sessionIds: [] },
  )
  assert.deepEqual(
    decideInvoke('session', 'searchStream', { request: { query: 'hello' } }, yes),
    { allow: false, reason: 'forbidden-method' },
  )
})

test('0.4.1-alpha.2 decideInvoke: workspace/deleteSession requires shared request.sessionId', () => {
  assert.deepEqual(
    decideInvoke('workspace', 'deleteSession', { request: { sessionId: 'S-shared' } }, only(['S-shared'])),
    { allow: true },
  )
  assert.deepEqual(
    decideInvoke('workspace', 'deleteSession', { request: { sessionId: 'S-secret' } }, only(['S-shared'])),
    { allow: false, reason: 'not-shared' },
  )
  assert.deepEqual(
    decideInvoke('workspace', 'deleteSession', { request: { sessionId: 'S-shared' } }, only([])),
    { allow: false, reason: 'not-shared' },
  )
  for (const args of [{ request: {} }, { request: { sessionId: '' } }, {}, null, undefined]) {
    assert.deepEqual(
      decideInvoke('workspace', 'deleteSession', args, yes),
      { allow: false, reason: 'no-session' },
      `missing/invalid request.sessionId must refuse as no-session: ${JSON.stringify(args)}`,
    )
  }
  assert.deepEqual(
    decideStream('workspace', 'deleteSession', { request: { sessionId: 'S-shared' } }, yes),
    { allow: false, reason: 'forbidden-method' },
  )
})
