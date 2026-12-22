import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const root = join(dirname(__filename), '..')
const testDir = join(root, 'test')

// Longest-Processing-Time (LPT) static priority list so the heaviest test files
// start first and avoid straggler tails under bounded concurrency.
export const SLOW_TEST_PRIORITY = [
  'gateway.test.cjs',
  'architecture-guardrails.test.cjs',
  'relay-server.test.cjs',
  'peer-engine.test.cjs',
  'wizard-ui.test.mjs',
  'peer-punch.test.cjs',
  'relay-client.test.cjs',
  'excuse-comments-guard.test.cjs',
  'sw.test.cjs',
  'hosted-pwa-manager.test.cjs',
  'admin-routes.test.cjs',
  'peer-edge-relay.test.mjs',
  'oauth-vapid-shared.test.cjs',
  'cli-bootstrap.test.cjs',
  'relay-stream.test.cjs',
  'plugin-bridge-e2e.test.cjs',
  'auth.test.cjs',
  'gateway-hardening.test.cjs',
]

export const DEFAULT_TEST_TIMEOUT_MS = 120_000

export function isCiEnv(env = process.env) {
  const ciValue = (env.CI ?? '').trim().toLowerCase()
  return ciValue !== '' && ciValue !== 'false' && ciValue !== '0'
}

export function resolveConcurrency({
  env = process.env,
  platform = process.platform,
  parallelism = os.availableParallelism(),
} = {}) {
  const rawConcurrency = Number(env.ZR_TEST_CONCURRENCY)
  if (Number.isFinite(rawConcurrency) && rawConcurrency >= 1) {
    return Math.floor(rawConcurrency)
  }
  const ciEnabled = isCiEnv(env)
  const cap = ciEnabled ? (platform === 'win32' ? 2 : 4) : 6
  return Math.max(1, Math.min(parallelism, cap))
}

export function resolveTimeoutMs(env = process.env) {
  const raw = env.ZR_TEST_TIMEOUT_MS
  if (raw !== undefined && String(raw).trim() !== '') {
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed === 0) return 0
    if (Number.isFinite(parsed) && parsed >= 1) return Math.floor(parsed)
  }
  return DEFAULT_TEST_TIMEOUT_MS
}

export function orderTestFiles(fileNames, priorityList = SLOW_TEST_PRIORITY) {
  const available = new Set(fileNames)
  const ordered = []
  for (const name of priorityList) {
    if (available.has(name)) {
      ordered.push(name)
      available.delete(name)
    }
  }
  const remaining = [...available].sort()
  return [...ordered, ...remaining]
}

export function buildNodeTestArgs({
  concurrency,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  extraArgs = [],
  testFiles = [],
}) {
  const hasExplicitTimeout = extraArgs.some(
    (arg) => arg === '--test-timeout' || arg.startsWith('--test-timeout='),
  )
  const args = ['--test', `--test-concurrency=${concurrency}`]
  if (!hasExplicitTimeout && timeoutMs > 0) {
    args.push(`--test-timeout=${timeoutMs}`)
  }
  args.push(...extraArgs, ...testFiles)
  return args
}

function main() {
  if (!existsSync(join(root, 'lib', 'index.js')) || !existsSync(join(root, 'lib', 'client.js'))) {
    console.error('✗ 缺少 lib/ 编译产物（lib/index.js 或 lib/client.js 不存在），请先运行 pnpm build 再执行 pnpm test。')
    process.exit(1)
  }

  const concurrency = resolveConcurrency()
  const timeoutMs = resolveTimeoutMs()
  const discovered = readdirSync(testDir)
    .filter((name) => name.endsWith('.test.cjs') || name.endsWith('.test.mjs'))
  const testFiles = orderTestFiles(discovered).map((name) => join('test', name))

  const extraArgs = process.argv.slice(2)
  const nodeArgs = buildNodeTestArgs({ concurrency, timeoutMs, extraArgs, testFiles })
  const testRun = spawnSync(process.execPath, nodeArgs, { cwd: root, stdio: 'inherit' })
  if (testRun.status !== 0) process.exit(testRun.status ?? 1)
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(__filename)) {
  main()
}
