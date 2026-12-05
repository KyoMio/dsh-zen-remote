/* Dual-endpoint catalog compatibility matrix (`models/catalog` vs legacy
 * `session/modelCatalog`), routed by relay handshake `capabilities`.
 */
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { invokeCatalogCompat, isEndpointMissingError, CATALOG_V2_CAPABILITY } = require('../lib/catalog-compat.js')
const { installIntercept } = require('../lib/intercept.js')
const { toVirtual } = require('../lib/virtual-id.js')
const {
  SERVER_ID,
  FakeTypertGateway,
  createFakeRelay,
  install,
} = require('./helpers/intercept-harness.cjs')

const missing = () => {
  const error = new Error(`no active Remote method exports this endpoint`)
  error.code = 'gateway/invocation-unavailable'
  return error
}

const CATALOG = {
  default: { provider: 'p', model: 'm' },
  routableProviders: ['p'],
  groups: [{ id: 'g', name: 'G', models: [{ id: 'm', name: 'M' }] }],
  failures: [],
}

// ---------- 单元层：能力路由 ----------

test('isEndpointMissingError: 带前缀与裸码都认，其他码不认', () => {
  for (const code of ['gateway/invocation-unavailable', 'invocation-unavailable', 'gateway/method-unavailable', 'method-unavailable']) {
    assert.equal(isEndpointMissingError({ code }), true, code)
  }
  for (const code of ['gateway/arguments-invalid', 'offline', 'internal', 'forbidden-method']) {
    assert.equal(isEndpointMissingError({ code }), false, code)
  }
  assert.equal(isEndpointMissingError(new Error('plain')), false)
  assert.equal(isEndpointMissingError(null), false)
})

test('无 capabilities（旧 relay）直接打旧端点，零前探新端点', async () => {
  // 新客户端连旧 relay 时，盲目前探会撞 403 forbidden-method；
  // 按握手能力路由直接走旧端点，一次调用即可。
  const calls = []
  const invoke = (ns, m) => {
    calls.push(`${ns}/${m}`)
    return Promise.resolve(CATALOG)
  }
  for (const caps of [undefined, [], ['some/other-capability']]) {
    calls.length = 0
    const { endpoint } = await invokeCatalogCompat(invoke, {}, undefined, caps)
    assert.equal(endpoint, 'session/modelCatalog')
    assert.deepEqual(calls, ['session/modelCatalog'], `caps=${JSON.stringify(caps)} never probes the new endpoint`)
  }
})

test('声明 models/catalog 能力：新端点一次命中，不问旧端点', async () => {
  const calls = []
  const invoke = (ns, m) => {
    calls.push(`${ns}/${m}`)
    return Promise.resolve(CATALOG)
  }
  const { value, endpoint } = await invokeCatalogCompat(invoke, {}, undefined, [CATALOG_V2_CAPABILITY])
  assert.equal(endpoint, 'models/catalog')
  assert.deepEqual(value, CATALOG)
  assert.deepEqual(calls, ['models/catalog'])
})

test('声明能力但宿主缺词（自定义/裁剪宿主）：确切缺失码触发回退', async () => {
  const calls = []
  const invoke = (ns, m) => {
    calls.push(`${ns}/${m}`)
    if (ns === 'models') return Promise.reject(missing())
    return Promise.resolve(CATALOG)
  }
  const { endpoint } = await invokeCatalogCompat(invoke, {}, undefined, [CATALOG_V2_CAPABILITY])
  assert.equal(endpoint, 'session/modelCatalog')
  assert.deepEqual(calls, ['models/catalog', 'session/modelCatalog'])
})

test('权限/业务错误不回退：forbidden-method 与其他业务码一次穿透', async () => {
  // forbidden-method 不在缺失码表里，绝不能当成「端点不存在」触发回退。
  for (const code of ['forbidden-method', 'models/provider-models-unavailable', 'not-shared']) {
    const calls = []
    const bizError = new Error('refused')
    bizError.code = code
    const invoke = (ns, m) => {
      calls.push(`${ns}/${m}`)
      return Promise.reject(bizError)
    }
    await assert.rejects(
      invokeCatalogCompat(invoke, {}, undefined, [CATALOG_V2_CAPABILITY]),
      (error) => error === bizError,
    )
    assert.deepEqual(calls, ['models/catalog'], `${code}: exactly one call, no fallback`)
  }
})

test('双端均不可用：抛旧端点那次的错误', async () => {
  const calls = []
  const invoke = (ns, m) => {
    calls.push(`${ns}/${m}`)
    return Promise.reject(missing())
  }
  await assert.rejects(
    invokeCatalogCompat(invoke, {}, undefined, [CATALOG_V2_CAPABILITY]),
    (error) => error.code === 'gateway/invocation-unavailable',
  )
  assert.deepEqual(calls, ['models/catalog', 'session/modelCatalog'])
})

// ---------- 合并层矩阵 ----------

const LOCAL_CATALOG = {
  default: { provider: 'deepseek-account', model: 'deepseek-chat', reasoningEffort: 'high' },
  routableProviders: ['deepseek-account', 'openai-custom'],
  groups: [
    { id: 'deepseek-account', name: 'DeepSeek 账号', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    { id: 'openai-custom', name: 'OpenAI 兼容', models: [{ id: 'gpt-4o', name: 'GPT-4o' }] },
  ],
  failures: [{ id: 'local-broken', name: '本机坏的', message: '本机坏了' }],
}

const SERVER_CATALOG = {
  default: { provider: 'codex', model: 'gpt-5.6-sol' },
  routableProviders: ['codex'],
  groups: [{ id: 'codex', name: 'Codex', models: [{ id: 'gpt-5.6-sol', name: 'GPT-5.6 Sol' }] }],
  failures: [],
}

async function mergedCatalogAnswer({ relayCapabilities, serverHasNew, serverHasOld, clientEndpoint }) {
  const gateway = new FakeTypertGateway()
  gateway.spec.rpc = { [clientEndpoint]: { ok: true, value: LOCAL_CATALOG } }
  const relay = createFakeRelay()
  if (relayCapabilities !== undefined) relay.handshakeInfo.capabilities = relayCapabilities
  relay.invokeValues = {}
  if (serverHasNew) relay.invokeValues['models/catalog'] = SERVER_CATALOG
  if (serverHasOld) relay.invokeValues['session/modelCatalog'] = SERVER_CATALOG
  relay.endpointMissing = [
    ...(serverHasNew ? [] : ['models/catalog']),
    ...(serverHasOld ? [] : ['session/modelCatalog']),
  ]
  const { handle } = install(gateway, relay)
  await new Promise((resolve) => setImmediate(resolve))
  relay.invokes.length = 0
  const envelope = await gateway.rpcBridge(clientEndpoint, { args: {} }, undefined, undefined)
  handle.uninstall()
  return { envelope, invokes: relay.invokes }
}

test('合并矩阵「新客户端+旧 relay」：旧词汇直达，远端模型组完整合并', async () => {
  // 分批升级的真实路径：relay 无 capabilities，客户端零前探打旧端点。
  const { envelope, invokes } = await mergedCatalogAnswer({
    relayCapabilities: undefined, serverHasNew: false, serverHasOld: true, clientEndpoint: 'models/catalog',
  })
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value.groups[2].id, toVirtual(SERVER_ID, 'codex'), 'remote group survives through legacy vocabulary')
  assert.equal(envelope.value.groups[2].name.endsWith('测试服务器 · Codex'), true)
  assert.deepEqual(envelope.value.default, LOCAL_CATALOG.default)
  assert.deepEqual(envelope.value.failures, LOCAL_CATALOG.failures)
  assert.deepEqual(envelope.value.routableProviders, ['deepseek-account', 'openai-custom', toVirtual(SERVER_ID, 'codex')])
  assert.deepEqual(invokes.map((c) => `${c.namespace}/${c.method}`), ['session/modelCatalog'], 'zero probing on the new endpoint')
})

test('合并矩阵「新+新」：声明能力的 relay 走新端点，合并语义不变', async () => {
  const { envelope, invokes } = await mergedCatalogAnswer({
    relayCapabilities: [CATALOG_V2_CAPABILITY], serverHasNew: true, serverHasOld: false, clientEndpoint: 'models/catalog',
  })
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value.groups[2].id, toVirtual(SERVER_ID, 'codex'))
  assert.deepEqual(invokes.map((c) => `${c.namespace}/${c.method}`), ['models/catalog'])
})

test('合并矩阵「新 relay+旧宿主」：声明能力但宿主缺词，探测回退后合并结果与「新+新」逐字节一致', async () => {
  const a = await mergedCatalogAnswer({ relayCapabilities: [CATALOG_V2_CAPABILITY], serverHasNew: true, serverHasOld: false, clientEndpoint: 'models/catalog' })
  const b = await mergedCatalogAnswer({ relayCapabilities: [CATALOG_V2_CAPABILITY], serverHasNew: false, serverHasOld: true, clientEndpoint: 'models/catalog' })
  assert.deepEqual(b.envelope.value, a.envelope.value, 'fallback merge is byte-identical to the direct merge')
  assert.deepEqual(
    b.invokes.map((c) => `${c.namespace}/${c.method}`),
    ['models/catalog', 'session/modelCatalog'],
    'capable relay: new first, legacy after the exact missing signal',
  )
})

test('合并矩阵「旧客户端打旧入口+旧 relay」：全旧组合走同一合并链', async () => {
  const { envelope, invokes } = await mergedCatalogAnswer({
    relayCapabilities: undefined, serverHasNew: false, serverHasOld: true, clientEndpoint: 'session/modelCatalog',
  })
  assert.equal(envelope.ok, true)
  assert.equal(envelope.value.groups[2].id, toVirtual(SERVER_ID, 'codex'))
  assert.deepEqual(invokes.map((c) => `${c.namespace}/${c.method}`), ['session/modelCatalog'])
})

test('合并矩阵「双端均不可用」（有能力声明）：走本机结果，不崩溃', async () => {
  const { envelope } = await mergedCatalogAnswer({
    relayCapabilities: [CATALOG_V2_CAPABILITY], serverHasNew: false, serverHasOld: false, clientEndpoint: 'models/catalog',
  })
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, LOCAL_CATALOG)
})

test('合并矩阵「双端均不可用」（旧 relay）：走本机结果，不崩溃且只问一次', async () => {
  const { envelope, invokes } = await mergedCatalogAnswer({
    relayCapabilities: undefined, serverHasNew: false, serverHasOld: false, clientEndpoint: 'models/catalog',
  })
  assert.equal(envelope.ok, true)
  assert.deepEqual(envelope.value, LOCAL_CATALOG)
  assert.deepEqual(invokes.map((c) => `${c.namespace}/${c.method}`), ['session/modelCatalog'], 'legacy relay: exactly one call')
})
