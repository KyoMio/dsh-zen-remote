/* dsh-zen-remote · Shared CLI test harness
 *
 * 统一承载 test/cli-*.test.cjs 的临时目录、IPC 服务、标准输出捕获、交互提示与
 * 罐装委托脚手架。非 Windows 平台在 /tmp 下建短前缀 SCRATCH_ROOT（Windows 用
 * os.tmpdir()），确保 macOS 下 Unix socket 路径不超过 104 字节 sun_path 上限，
 * 并在进程退出时兜底清理。
 */
'use strict'
const assert = require('node:assert')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const IPC_SERVER_URL = pathToFileURL(path.join(__dirname, '..', '..', 'lib', 'cli', 'ipc-server.js')).href

const IS_WIN = process.platform === 'win32'

const SCRATCH_ROOT = fs.mkdtempSync(path.join(IS_WIN ? os.tmpdir() : '/tmp', 'dshzr-'))
process.on('exit', () => {
  try { fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true }) } catch {}
})

let homeSeq = 0

function makeHome(_tag) {
  const dir = path.join(SCRATCH_ROOT, `h${++homeSeq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function cleanup(home) {
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
}

function mkdirIn(home, ...parts) {
  const dir = path.join(home, ...parts)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function captureStdout() {
  const lines = []
  return { lines, write: (text) => lines.push(text), text: () => lines.join('') }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, timeoutMs, message, intervalMs = 20) {
  const deadline = performance.now() + timeoutMs
  let lastError
  while (performance.now() < deadline) {
    try {
      if (await fn()) return
    } catch (error) {
      lastError = error
    }
    await sleep(intervalMs)
  }
  const ok = await Promise.resolve().then(fn).catch((error) => {
    lastError = error
    return false
  })
  assert.ok(ok, `${message}${lastError === undefined ? '' : ` (last error: ${lastError})`}`)
}

async function loadModules(...urls) {
  const mods = await Promise.all(urls.flat().map((url) => import(url)))
  return Object.assign({}, ...mods)
}

/** 罐装 delegate：admin/wizard/client 三张路由表，表项是 `{ status, body }` 或
 * `(res, seen) => void`，`body` 可以是 `(seen) => body`（状态轮询用）；所有
 * 请求（含 POST 体与时间戳）记进 requests；写配置记进 writes 并支持
 * `getRole` + `flipRole` 角色切换联动。 */
function cannedDelegate(overrides = {}) {
  const requests = []
  const json = (res, status, body) => {
    const bytes = Buffer.from(JSON.stringify(body))
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(bytes.length) })
    res.end(bytes)
  }
  const makeHandler = (routes) => async (req, res) => {
    const routePath = String(req.url).split('?')[0]
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bodyText = Buffer.concat(chunks).toString('utf8')
    const seen = { method: req.method, path: routePath, at: Date.now(), body: bodyText === '' ? undefined : JSON.parse(bodyText) }
    requests.push(seen)
    const entry = routes?.[routePath]
    if (entry === undefined) { json(res, 404, { ok: false, error: { code: 'not-found' } }); return }
    if (typeof entry === 'function') { entry(res, seen); return }
    json(res, entry.status ?? 200, typeof entry.body === 'function' ? entry.body(seen) : entry.body)
  }
  const writes = []
  const writeConfig = (input) => {
    writes.push({ seq: requests.length, set: input.set })
    if (overrides.flipRole !== undefined && input.set?.role !== undefined) overrides.flipRole(input.set.role)
    return { ok: true, values: {} }
  }
  return {
    requests,
    writes,
    delegate: {
      role: () => (overrides.getRole !== undefined ? overrides.getRole() : overrides.role ?? 'host'),
      serverName: () => overrides.serverName ?? 'test-host',
      profileName: () => overrides.profileName,
      pluginVersion: () => '9.9.9-test',
      writeConfig: overrides.writeConfig ?? writeConfig,
      wizardHandler: makeHandler(overrides.wizard),
      adminHandler: makeHandler(overrides.admin),
      clientHandler: makeHandler(overrides.client),
    },
  }
}

/** 真实 IPC server + 罐装 delegate，返回 `{ handle, canned }`。 */
async function startIpcServer(home, overrides = {}) {
  const ipc = await import(IPC_SERVER_URL)
  const canned = cannedDelegate(overrides)
  const handle = await ipc.createCliIpcServer({ dshHome: home, delegate: canned.delegate })
  return { handle, canned }
}

/** 真实 IPC server + 最小 ping delegate（可挂真实 clientHandler），直接返回 `handle`。 */
async function startMinimalIpcServer(home, overrides = {}) {
  const ipc = await import(IPC_SERVER_URL)
  const delegate = {
    role: () => overrides.role ?? 'host',
    serverName: () => overrides.serverName ?? 'test-host',
    profileName: () => overrides.profileName,
    pluginVersion: () => '9.9.9-test',
    writeConfig: overrides.writeConfig ?? (() => ({ ok: true, values: {} })),
    ...(overrides.clientHandler === undefined ? {} : { clientHandler: overrides.clientHandler }),
  }
  return ipc.createCliIpcServer({ dshHome: home, delegate })
}

/** fake prompter：按序吐出预置答案，并把每次提问记录下来供断言。 */
function fakePrompter({ inputs = [], secrets = [], confirms = [], selects = [], multi = { indices: [0], customNames: [] } } = {}) {
  const calls = []
  let inputIndex = 0
  let secretIndex = 0
  let confirmIndex = 0
  let selectIndex = 0
  return {
    calls,
    async inputText(question) {
      calls.push({ kind: 'input', question })
      const value = inputs[inputIndex++]
      assert.notEqual(value, undefined, `unexpected extra inputText prompt: ${question}`)
      return value
    },
    async inputSecret(question) {
      calls.push({ kind: 'secret', question })
      const value = secrets[secretIndex++]
      assert.notEqual(value, undefined, `unexpected extra inputSecret prompt: ${question}`)
      return value
    },
    async confirm(question) {
      calls.push({ kind: 'confirm', question })
      const value = confirms[confirmIndex++]
      assert.notEqual(value, undefined, 'unexpected extra confirm prompt')
      return value
    },
    async selectOne(question, choices, defaultIndex) {
      calls.push({ kind: 'select', question, choices, defaultIndex })
      const value = selects[selectIndex++]
      assert.notEqual(value, undefined, 'unexpected extra selectOne prompt')
      return value
    },
    async selectMulti(question, choices, defaultIndices, allowCustomInput) {
      calls.push({ kind: 'multi', question, choices, defaultIndices, allowCustomInput })
      return multi
    },
    close() {},
  }
}

/** 组装 CliExecutionContext：真 IPC client 连真 socket。 */
function makeCtx(mods, { argv, ipc, lang = 'zh', interactive = false, prompter, stdout = captureStdout(), stderr, now, pollIntervalMs, cwd, abortSignal }) {
  return {
    args: mods.parseCliArgs(argv),
    ipc,
    t: mods.createTranslator(lang),
    interactive,
    ...(prompter === undefined ? {} : { prompter }),
    stdout,
    ...(stderr === undefined ? {} : { stderr }),
    ...(now === undefined ? {} : { now }),
    ...(pollIntervalMs === undefined ? {} : { pollIntervalMs }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(abortSignal === undefined ? {} : { abortSignal }),
  }
}

/** 向 IPC socket 发一个 HTTP 请求并收完整响应。
 * 不带 Origin / Sec-Fetch-Site —— 与真实 CLI 客户端一致，也正好走
 * sameOriginPost 的「两头都缺 → 放行」通道（桌面端同形）。 */
function sockRequest(socketPath, method, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const headers = {}
    if (payload !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = String(Buffer.byteLength(payload))
    }
    const req = http.request({ socketPath, method, path: reqPath, headers, agent: false }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }))
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

/** ping 必须失败（server 已关 / socket 已清理）——返回触发错误而不是抛出。 */
async function sockRequestError(socketPath, method, reqPath) {
  try {
    const out = await sockRequest(socketPath, method, reqPath)
    return { error: null, status: out.status }
  } catch (error) {
    return { error, status: null }
  }
}

module.exports = {
  IS_WIN,
  SCRATCH_ROOT,
  makeHome,
  cleanup,
  mkdirIn,
  captureStdout,
  sleep,
  waitFor,
  loadModules,
  cannedDelegate,
  startIpcServer,
  startMinimalIpcServer,
  fakePrompter,
  makeCtx,
  sockRequest,
  sockRequestError,
}
