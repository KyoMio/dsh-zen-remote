'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const IS_WIN = process.platform === 'win32'

/**
 * Creates a temporary DSH home directory with a short prefix under `/tmp`
 * (or `os.tmpdir()` on Windows) to stay under macOS's 104-byte Unix socket
 * `sun_path` limit.
 */
function makeHome(tag = 't', prefix = 'dshzr') {
  return fs.mkdtempSync(path.join(IS_WIN ? os.tmpdir() : '/tmp', `${prefix}-${tag}-`))
}

function cleanup(home) {
  try {
    fs.rmSync(home, { recursive: true, force: true })
  } catch {}
}

function captureStdout() {
  const lines = []
  return {
    lines,
    write: (text) => lines.push(text),
    text: () => lines.join(''),
  }
}

async function loadModules(...urls) {
  const mods = await Promise.all(urls.map((url) => import(url)))
  return Object.assign({}, ...mods)
}

/**
 * Canned CLI IPC delegate with route tables for `admin`, `wizard`, and `client`.
 * Each route entry is either `{ status?, body }` (where `body` may be a value or
 * `(seen) => value`) or a custom handler `(res, seen) => void`.
 * Records all requests in `requests` and config writes in `writes`.
 */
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
    const seen = {
      method: req.method,
      path: routePath,
      at: Date.now(),
      body: bodyText === '' ? undefined : JSON.parse(bodyText),
    }
    requests.push(seen)
    const entry = routes?.[routePath]
    if (entry === undefined) {
      json(res, 404, { ok: false, error: { code: 'not-found' } })
      return
    }
    if (typeof entry === 'function') {
      entry(res, seen)
      return
    }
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
      pluginVersion: () => overrides.pluginVersion ?? '9.9.9-test',
      writeConfig: overrides.writeConfig ?? writeConfig,
      wizardHandler: makeHandler(overrides.wizard),
      adminHandler: makeHandler(overrides.admin),
      clientHandler: makeHandler(overrides.client),
    },
  }
}

/**
 * Fake interactive prompter that replays scripted answers and records every call.
 */
function fakePrompter({
  inputs = [],
  secrets = [],
  confirms = [],
  selects = [],
  multi = { indices: [0], customNames: [] },
} = {}) {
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

module.exports = {
  makeHome,
  cleanup,
  captureStdout,
  loadModules,
  cannedDelegate,
  fakePrompter,
}
