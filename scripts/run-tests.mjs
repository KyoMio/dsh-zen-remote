import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, realpathSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')

export const DEFAULT_TEST_TIMEOUT_MS = 120000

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

function normalizePath(filePath) {
  return filePath.replace(/\\/g, '/')
}

export function resolveConcurrency({
  env = process.env,
  platform = process.platform,
  availableParallelism = os.availableParallelism(),
} = {}) {
  const rawConcurrency = Number(env.ZR_TEST_CONCURRENCY)
  if (Number.isFinite(rawConcurrency) && rawConcurrency >= 1) {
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
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  return DEFAULT_TEST_TIMEOUT_MS
}

export function hasTestTimeoutArg(args = []) {
  return args.some((arg) => arg === '--test-timeout' || arg.startsWith('--test-timeout='))
}

export function orderTestFiles(discoveredFiles, priorityFiles = LPT_PRIORITY_FILES) {
  const byNormalized = new Map()
  for (const file of discoveredFiles) {
    const key = normalizePath(file)
    if (!byNormalized.has(key)) byNormalized.set(key, file)
  }

  const ordered = []
  for (const priority of priorityFiles) {
    const key = normalizePath(priority)
    if (byNormalized.has(key)) {
      ordered.push(byNormalized.get(key))
      byNormalized.delete(key)
    }
  }

  const remaining = [...byNormalized.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, original]) => original)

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

function main() {
  if (!existsSync(join(root, 'lib', 'index.js')) || !existsSync(join(root, 'lib', 'client.js'))) {
    console.error('✗ 缺少 lib/ 编译产物（lib/index.js 或 lib/client.js 不存在），请先运行 pnpm build 再执行 pnpm test。')
    process.exit(1)
  }

  const concurrency = resolveConcurrency()
  const timeoutMs = resolveTestTimeoutMs()
  const discoveredFiles = readdirSync(testDir)
    .filter((name) => name.endsWith('.test.cjs') || name.endsWith('.test.mjs'))
    .map((name) => join('test', name))
  const testFiles = orderTestFiles(discoveredFiles)

  const extraArgs = process.argv.slice(2)
  const nodeArgs = buildNodeTestArgs({ concurrency, timeoutMs, extraArgs, testFiles })
  const testRun = spawnSync(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit' })
  if (testRun.status !== 0) process.exit(testRun.status ?? 1)
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main()
}
