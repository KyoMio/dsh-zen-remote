import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')

export const DEFAULT_TEST_TIMEOUT_MS = 300000
const MAX_TIMER_TIMEOUT_MS = 2147483647
const DEFAULT_KILL_GRACE_MS = 2000

export const LPT_PRIORITY_FILES = [
  'test/excuse-comments-guard.test.cjs',
  'test/architecture-guardrails.test.cjs',
  'test/peer-engine.test.cjs',
  'test/wizard-ui.test.mjs',
  'test/gateway.test.cjs',
  'test/sw.test.cjs',
  'test/relay-client.test.cjs',
  'test/gateway-hardening.test.cjs',
  'test/telemetry.test.cjs',
]

function normalizePath(filePath, cwd = root) {
  const slashed = String(filePath).replace(/\\/g, '/')
  const absolute = resolve(cwd, slashed)
  const relativePath = relative(cwd, absolute).replace(/\\/g, '/')
  return relativePath === '' ? '.' : relativePath
}

export function resolveConcurrency({
  env = process.env,
  platform = process.platform,
  availableParallelism = os.availableParallelism(),
} = {}) {
  const rawConcurrency = Number(env.ZR_TEST_CONCURRENCY)
  if (Number.isFinite(rawConcurrency) && rawConcurrency >= 1 && rawConcurrency <= MAX_TIMER_TIMEOUT_MS) {
    return Math.floor(rawConcurrency)
  }
  const ciValue = (env.CI ?? '').trim().toLowerCase()
  const ciEnabled = ciValue !== '' && ciValue !== 'false' && ciValue !== '0'
  const defaultLimit = ciEnabled ? (platform === 'win32' ? 2 : 4) : 6
  return Math.max(1, Math.min(availableParallelism, defaultLimit))
}

export function resolveTestTimeoutMs(env = process.env) {
  const raw = (env.ZR_TEST_TIMEOUT_MS ?? '').trim()
  if (raw === '') return DEFAULT_TEST_TIMEOUT_MS
  const lowered = raw.toLowerCase()
  if (lowered === '0' || lowered === 'false' || lowered === 'off') return null
  const parsed = Number(raw)
  if (Number.isFinite(parsed)) {
    const floored = Math.floor(parsed)
    if (Number.isInteger(floored) && floored >= 1 && floored <= MAX_TIMER_TIMEOUT_MS) return floored
  }
  return DEFAULT_TEST_TIMEOUT_MS
}

export function hasTestTimeoutArg(args = []) {
  return args.some((arg) => flagBaseName(arg) === '--test-timeout')
}

export function orderTestFiles(discoveredFiles, priorityFiles = LPT_PRIORITY_FILES, cwd = root) {
  const byNormalized = new Map()
  for (const file of discoveredFiles) {
    const key = normalizePath(file, cwd)
    if (!byNormalized.has(key)) byNormalized.set(key, key)
  }

  const ordered = []
  for (const priority of priorityFiles) {
    const key = normalizePath(priority, cwd)
    if (byNormalized.has(key)) {
      ordered.push(key)
      byNormalized.delete(key)
    }
  }

  const remaining = [...byNormalized.keys()]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  return [...ordered, ...remaining]
}

export function buildNodeTestArgs({
  concurrency,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  extraArgs = [],
  testFiles = [],
}) {
  const args = ['--test', `--test-concurrency=${concurrency}`]
  if (timeoutMs != null && !hasTestTimeoutArg(extraArgs)) {
    args.push(`--test-timeout=${timeoutMs}`)
  }
  return [...args, ...extraArgs, ...testFiles]
}

const VALUE_FLAGS = new Set([
  '-C',
  '-pe',
  '-r',
  '-e',
  '--allow-fs-read',
  '--allow-fs-write',
  '--build-snapshot-config',
  '--conditions',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--debug-port',
  '--diagnostic-dir',
  '--disable-proto',
  '--disable-warning',
  '--dns-result-order',
  '--env-file',
  '--env-file-if-exists',
  '--eval',
  '--experimental-config-file',
  '--experimental-default-config-file',
  '--experimental-loader',
  '--experimental-package-map',
  '--experimental-sea-config',
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--icu-data-dir',
  '--import',
  '--input-type',
  '--inspect-port',
  '--inspect-publish-uid',
  '--loader',
  '--localstorage-file',
  '--max-http-header-size',
  '--max-old-space-size',
  '--max-old-space-size-percentage',
  '--max-semi-space-size',
  '--network-family-autoselection-attempt-timeout',
  '--openssl-config',
  '--redirect-warnings',
  '--report-directory',
  '--report-dir',
  '--report-filename',
  '--report-signal',
  '--require',
  '--run',
  '--security-revert',
  '--security-reverts',
  '--secure-heap',
  '--secure-heap-min',
  '--snapshot-blob',
  '--stack-trace-limit',
  '--stack-size',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-timeout',
  '--title',
  '--tls-cipher-list',
  '--tls-keylog',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--unhandled-rejections',
  '--use-largepages',
  '--v8-pool-size',
  '--watch-kill-signal',
  '--watch-path',
])

const SHARD_FLAG = '--test-shard'
const SPECIAL_VALUE_FLAGS = new Set([SHARD_FLAG, '--test-timeout', '--test-concurrency'])

export function normalizeFlagName(flag) {
  if (typeof flag !== 'string' || !flag.startsWith('--')) return flag
  const eqIndex = flag.indexOf('=')
  const name = eqIndex === -1 ? flag : flag.slice(0, eqIndex)
  const normalizedName = `--${name.slice(2).replace(/_/g, '-')}`
  return eqIndex === -1 ? normalizedName : `${normalizedName}${flag.slice(eqIndex)}`
}

function flagBaseName(flag) {
  const normalized = normalizeFlagName(flag)
  const eqIndex = normalized.indexOf('=')
  return eqIndex === -1 ? normalized : normalized.slice(0, eqIndex)
}

function isKnownValueFlag(token) {
  if (typeof token !== 'string' || !token.startsWith('-')) return false
  const base = flagBaseName(token)
  return VALUE_FLAGS.has(base) || SPECIAL_VALUE_FLAGS.has(base)
}

function parseShardValue(value) {
  const match = /^(\d+)\/(\d+)$/.exec(value ?? '')
  if (match === null) throw new Error(`非法 --test-shard 参数：${value ?? ''}（应为 <分片>/<总分片>）`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || total < 1 || index > total) {
    throw new Error(`非法 --test-shard 参数：${value}（要求 1 <= 分片 <= 总分片）`)
  }
  return { index, total }
}

function looksLikeTestFile(token) {
  return typeof token === 'string' && /\.test\.(?:cjs|mjs)$/.test(token)
}

export function parseRunnerArgs(argv = []) {
  const extraArgs = []
  const explicitFiles = []
  let shard = null
  let afterDoubleDash = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && flagBaseName(arg) === SHARD_FLAG) {
      const eqIndex = arg.indexOf('=')
      const value = eqIndex === -1 ? argv[++i] : arg.slice(eqIndex + 1)
      shard = parseShardValue(value)
      continue
    }
    if (afterDoubleDash || !arg.startsWith('-')) {
      explicitFiles.push(arg)
      continue
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      extraArgs.push(arg)
      continue
    }
    extraArgs.push(arg)
    if (VALUE_FLAGS.has(flagBaseName(arg))) {
      if (i + 1 >= argv.length) throw new Error(`选项 ${arg} 缺少参数值`)
      if (isKnownValueFlag(argv[i + 1])) throw new Error(`选项 ${arg} 缺少参数值`)
      extraArgs.push(argv[i + 1])
      i += 1
      continue
    }
    if (i + 1 < argv.length) {
      const next = argv[i + 1]
      if (!next.startsWith('-') && !looksLikeTestFile(next)) {
        extraArgs.push(next)
        i += 1
      }
    }
  }

  return { extraArgs, explicitFiles, shard }
}

export function selectRunnerFiles({
  discoveredFiles = [],
  explicitFiles = [],
  shard = null,
  priorityFiles = LPT_PRIORITY_FILES,
  cwd = root,
}) {
  const base = explicitFiles.length > 0
    ? orderTestFiles(explicitFiles, priorityFiles, cwd)
    : orderTestFiles(discoveredFiles, priorityFiles, cwd)
  if (shard === null) return base
  return base.filter((_, index) => index % shard.total === shard.index - 1)
}

function normalizeOutputChunk(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
}

function childTestEnv(env) {
  const nextEnv = { ...env }
  delete nextEnv.NODE_TEST_CONTEXT
  if (nextEnv.ZR_TEST_ALLOW_TELEMETRY !== '1') {
    nextEnv.ZR_TELEMETRY = '0'
  }
  return nextEnv
}

export function buildWindowsTaskkillArgs(pid) {
  return ['/pid', String(pid), '/T', '/F']
}

export function killProcessTree(child, signal, platform = process.platform, deps = {}) {
  const spawnSyncImpl = deps.spawnSyncImpl ?? spawnSync
  const processKillImpl = deps.processKillImpl ?? process.kill.bind(process)
  const childKillImpl = deps.childKillImpl ?? ((...args) => child.kill(...args))
  if (platform === 'win32') {
    if (typeof child.pid === 'number') {
      try {
        const result = spawnSyncImpl('taskkill', buildWindowsTaskkillArgs(child.pid), {
          stdio: 'ignore',
          windowsHide: true,
        })
        if (result !== null && result !== undefined && result.status === 0) return
      } catch {}
    }
    try {
      childKillImpl()
    } catch {}
    return
  }
  if (typeof child.pid === 'number') {
    try {
      processKillImpl(-child.pid, signal)
      return
    } catch (error) {
      if (error !== null && error !== undefined && error.code === 'ESRCH') return
    }
  }
  try {
    childKillImpl(signal)
  } catch (error) {
    if (error !== null && error !== undefined && error.code === 'ESRCH') return
  }
}

function runSingleTestFile({
  file,
  extraArgs,
  cwd,
  spawnImpl,
  timeoutMs,
  killGraceMs,
  platform,
  env,
  onSpawn = null,
  onSettle = null,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
}) {
  return new Promise((resolveResult) => {
    const startedAt = performance.now()
    let child
    let execution = null
    try {
      child = spawnImpl(process.execPath, ['--test', ...extraArgs, '--', file], {
        cwd,
        env,
        detached: platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolveResult({
        file,
        status: 'failed',
        exitCode: null,
        signal: null,
        timedOut: false,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        durationMs: Math.round(performance.now() - startedAt),
      })
      return
    }

    const stdoutChunks = []
    const stderrChunks = []
    let timedOut = false
    let killed = false
    let settled = false
    let timeoutTimer = null
    let killTimer = null

    execution = {
      child,
      terminate(signal) {
        killed = true
        killProcessTree(child, signal, platform)
      },
    }
    if (onSpawn !== null) onSpawn(execution)

    const cleanupTimers = () => {
      if (timeoutTimer !== null) {
        clearTimeoutImpl(timeoutTimer)
        timeoutTimer = null
      }
      if (killTimer !== null) {
        clearTimeoutImpl(killTimer)
        killTimer = null
      }
    }

    const finish = (exitCode, signal, error) => {
      if (settled) return
      settled = true
      cleanupTimers()
      if (killed) killProcessTree(child, 'SIGKILL', platform)
      if (onSettle !== null) onSettle(execution)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const baseStderr = Buffer.concat(stderrChunks).toString('utf8')
      const extraStderr = error === null ? '' : `${error instanceof Error ? error.message : String(error)}\n`
      resolveResult({
        file,
        status: timedOut ? 'timedOut' : exitCode === 0 ? 'passed' : 'failed',
        exitCode,
        signal,
        timedOut,
        stdout,
        stderr: baseStderr + extraStderr,
        durationMs: Math.round(performance.now() - startedAt),
      })
    }

    if (child.stdout !== undefined && child.stdout !== null) {
      child.stdout.on('data', (chunk) => {
        stdoutChunks.push(normalizeOutputChunk(chunk))
      })
    }
    if (child.stderr !== undefined && child.stderr !== null) {
      child.stderr.on('data', (chunk) => {
        stderrChunks.push(normalizeOutputChunk(chunk))
      })
    }

    child.on('error', (error) => {
      finish(null, null, error)
    })
    child.on('close', (code, signal) => {
      finish(code, signal ?? null, null)
    })

    if (timeoutMs != null) {
      timeoutTimer = setTimeoutImpl(() => {
        if (settled) return
        timedOut = true
        execution.terminate(platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
        if (platform !== 'win32') {
          killTimer = setTimeoutImpl(() => {
            execution.terminate('SIGKILL')
          }, killGraceMs)
          killTimer?.unref?.()
        }
      }, timeoutMs)
      timeoutTimer?.unref?.()
    }
  })
}

export async function runTestFiles({
  files = [],
  concurrency = 1,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  extraArgs = [],
  cwd = root,
  spawnImpl = spawn,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
  platform = process.platform,
  env = process.env,
  onResult = null,
  handleSignals = true,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
} = {}) {
  const results = new Array(files.length)
  const requestedConcurrency = Number.isFinite(concurrency)
    && concurrency >= 1
    && concurrency <= MAX_TIMER_TIMEOUT_MS
    ? Math.floor(concurrency)
    : 1
  const workerCount = Math.min(requestedConcurrency, files.length)
  const testEnv = childTestEnv(env)
  const active = new Set()
  let cancelled = false
  let cancelExitCode = 1
  let cancelForceTimer = null
  let installedSignalHandlers = false

  const removeSignalHandlers = () => {
    if (!installedSignalHandlers) return
    installedSignalHandlers = false
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
  }

  const terminateActive = (signal) => {
    for (const execution of active) {
      try {
        execution.terminate(signal)
      } catch {}
    }
  }

  const handleCancelSignal = (signalName, signalNumber) => {
    if (cancelled) return
    cancelled = true
    cancelExitCode = 128 + signalNumber
    terminateActive(platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
    if (platform !== 'win32' && active.size > 0) {
      cancelForceTimer = setTimeoutImpl(() => {
        terminateActive('SIGKILL')
      }, killGraceMs)
      cancelForceTimer?.unref?.()
    }
    if (active.size === 0) {
      removeSignalHandlers()
      process.exit(cancelExitCode)
    }
  }

  const onSigint = () => handleCancelSignal('SIGINT', 2)
  const onSigterm = () => handleCancelSignal('SIGTERM', 15)
  if (handleSignals) {
    installedSignalHandlers = true
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
  }
  let nextIndex = 0

  const runWorker = async () => {
    while (true) {
      if (cancelled) return
      const index = nextIndex
      if (index >= files.length) return
      nextIndex += 1
      const result = await runSingleTestFile({
        file: files[index],
        extraArgs,
        cwd,
        spawnImpl,
        timeoutMs,
        killGraceMs,
        platform,
        env: testEnv,
        onSpawn: (execution) => {
          active.add(execution)
        },
        onSettle: (execution) => {
          active.delete(execution)
        },
        setTimeoutImpl,
        clearTimeoutImpl,
      })
      results[index] = result
      if (cancelled) return
      if (onResult !== null) onResult(result)
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()))
  if (cancelForceTimer !== null) {
    clearTimeoutImpl(cancelForceTimer)
    cancelForceTimer = null
  }
  removeSignalHandlers()
  if (cancelled) process.exit(cancelExitCode)

  const summary = {
    total: results.length,
    passed: 0,
    failed: 0,
    timedOut: 0,
    results,
  }
  for (const result of results) {
    if (result.status === 'passed') summary.passed += 1
    else if (result.status === 'timedOut') summary.timedOut += 1
    else summary.failed += 1
  }
  return summary
}

function isMainModule(metaUrl, entryArg) {
  if (!entryArg) return false
  const currentPath = fileURLToPath(metaUrl)
  const resolvedEntry = resolve(entryArg)
  if (currentPath === resolvedEntry) return true
  try {
    return realpathSync(currentPath) === realpathSync(resolvedEntry)
  } catch {
    return false
  }
}

function printFileResult(result) {
  const stdout = result.stdout.trimEnd()
  const stderr = result.stderr.trimEnd()
  const label = result.status === 'passed'
    ? '通过'
    : result.status === 'timedOut'
      ? '整文件超时'
      : '失败'
  process.stdout.write(`\n── ${result.file} ──\n`)
  if (stdout !== '') process.stdout.write(`${stdout}\n`)
  if (stderr !== '') process.stderr.write(`${stderr}\n`)
  process.stdout.write(`${result.status === 'passed' ? '✓' : '✗'} ${result.file}：${label}（${result.durationMs}ms）\n`)
}

function printSummary(summary, elapsedMs) {
  process.stdout.write(
    `\n测试总览：${summary.total} 个文件，通过 ${summary.passed}，失败 ${summary.failed}，超时 ${summary.timedOut}（${elapsedMs}ms）\n`,
  )
  const unsuccessful = summary.results.filter((result) => result.status !== 'passed')
  if (unsuccessful.length > 0) {
    process.stdout.write(`未通过文件：${unsuccessful.map((result) => result.file).join(', ')}\n`)
  }
}

async function main() {
  if (!existsSync(join(root, 'lib', 'index.js')) || !existsSync(join(root, 'lib', 'client.js'))) {
    console.error('✗ 缺少 lib/ 编译产物（lib/index.js 或 lib/client.js 不存在），请先运行 pnpm build 再执行 pnpm test。')
    process.exit(1)
  }

  let parsedArgs
  try {
    parsedArgs = parseRunnerArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`✗ ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }

  const concurrency = resolveConcurrency()
  const timeoutMs = resolveTestTimeoutMs()
  const discoveredFiles = parsedArgs.explicitFiles.length > 0
    ? []
    : readdirSync(testDir)
      .filter((name) => name.endsWith('.test.cjs') || name.endsWith('.test.mjs'))
      .map((name) => join('test', name))
  const testFiles = selectRunnerFiles({
    discoveredFiles,
    explicitFiles: parsedArgs.explicitFiles,
    shard: parsedArgs.shard,
  })

  const startedAt = performance.now()
  const summary = await runTestFiles({
    files: testFiles,
    concurrency,
    timeoutMs,
    extraArgs: parsedArgs.extraArgs,
    cwd: root,
    onResult: printFileResult,
  })
  printSummary(summary, Math.round(performance.now() - startedAt))
  if (summary.failed > 0 || summary.timedOut > 0) {
    process.exitCode = 1
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
