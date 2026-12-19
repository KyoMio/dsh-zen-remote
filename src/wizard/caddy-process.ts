/**
 * Managed-Caddy process lifecycle (GW-3). The Caddyfile's content is
 * caddy.ts's job; this module owns everything with a heartbeat:
 *
 *   start: ensureBinary (GW-2, cached after the first download) →
 *          generateCaddyfile (typed refusals) → write the Caddyfile as a
 *          `.part` sibling → `caddy validate --config <part> --adapter
 *          caddyfile` → only on a clean validate rename it to the real
 *          path → `caddy run --config <Caddyfile>`. The ticket's "validate
 *          before write" is honored as validate-before-PUBLISH: the final
 *          Caddyfile on disk only ever holds bytes Caddy accepted, and a
 *          failed validate leaves neither a start nor a published file.
 *
 *   The Cloudflare API token travels in the child's ENVIRONMENT
 *   (`CF_API_TOKEN`, what the generated `{env.CF_API_TOKEN}` placeholder
 *   reads) — never in argv, which other processes on the machine can see.
 *
 *   Idempotency: start with a live process refuses (`already-running`) —
 *   switching configuration stops first (design: 切换路时先停旧进程再启新的).
 *   stop is idempotent; an exited child clears its own slot so a later
 *   start works. The host wiring hands stop to ctx.effect, so the row's
 *   disposal kills Caddy too.
 *
 * The subprocess service is structural (the tests feed a recorder), and
 * `fetch` is injectable for the ensureBinary step.
 */

import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { renameWithRetrySync } from '../fs-atomic.js'
import { ensureBinary, BinaryDownloadError, type DownloadProgress } from './binary-io.js'
import { caddyDataDir, caddyfilePath, ingressDir, type BinaryPlatform } from './binary.js'
import { generateCaddyfile, type CaddyfileInput } from './caddy.js'

/** The slice of DSH's subprocess service the manager drives (structural so
 * tests record instead of exec). */
export interface SubprocessHandleLike {
  terminate(): unknown
  done: Promise<{ exitCode?: number | null; signal?: string | null }>
}

export interface SubprocessServiceLike {
  spawn(options: {
    argv: string[]
    cwd?: string
    env?: NodeJS.ProcessEnv
    stdio?: unknown
    graceMs?: number
  }): SubprocessHandleLike
}

export interface CaddyManagerOptions {
  subprocess: SubprocessServiceLike
  dshHome: string
  fetchImpl?: typeof fetch
  platform?: BinaryPlatform
  onProgress?: DownloadProgress
  maxLogBytes?: number
  autoRestart?: boolean
  onCrashLoop?: (detail: string) => void
}

export type CaddyStartResult =
  | { ok: true; binaryPath: string; caddyfile: string; alreadyRunning: false }
  | {
    ok: false
    error: 'already-running' | 'missing-token' | 'bad-config' | 'download-failed' | 'validate-failed' | 'spawn-failed'
    detail?: string
    installUrl?: string
  }

export interface CaddyManager {
  start(input: Omit<CaddyfileInput, 'storageDir'> & { cfToken: unknown }): Promise<CaddyStartResult>
  stop(): void
  isRunning(): boolean
  runningCaddyfile(): string | undefined
  hasStarted(): boolean
}

export function createCaddyManager(options: CaddyManagerOptions): CaddyManager {
  const { subprocess, dshHome } = options
  const maxLogBytes = options.maxLogBytes ?? 64 * 1024
  let handle: SubprocessHandleLike | null = null
  let caddyfileArg: string | undefined
  let startedOnce = false
  let lastInput: (Omit<CaddyfileInput, 'storageDir'> & { cfToken: unknown }) | undefined
  let stopped = false
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let crashTimes: number[] = []
  let consecutiveCrashes = 0

  const clearRestartTimer = (): void => {
    if (restartTimer === null) return
    clearTimeout(restartTimer)
    restartTimer = null
  }

  // GW-fix-2/L3: a WHITELIST, not the host's full environment — the host
  // process carries the relay secret and DSH's own credentials in env, and
  // a child that only needs to reach the internet and the local disk has
  // no business inheriting them. Include Windows system/profile variables so
  // Go's TLS root-cert store and winsock initialize cleanly on Windows.
  const childEnv = (cfToken: string): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {}
    for (const key of [
      'PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ',
      'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR',
      'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP',
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    // The one secret this child needs, by env only (the Caddyfile reads
    // {env.CF_API_TOKEN}) — never argv.
    env.CF_API_TOKEN = cfToken
    return env
  }

  const spawnChild = (argv: string[], env: NodeJS.ProcessEnv): SubprocessHandleLike =>
    subprocess.spawn({
      argv,
      cwd: dshHome,
      env,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: maxLogBytes },
        stderr: { maxBytes: maxLogBytes },
      },
      graceMs: 3000,
    })

  let selfManager: CaddyManager
  return selfManager = {
    async start(input) {
      stopped = false
      clearRestartTimer()
      if (handle !== null) return { ok: false, error: 'already-running' }
      const cfToken = typeof input.cfToken === 'string' && input.cfToken.trim() !== '' ? input.cfToken : undefined
      if (cfToken === undefined) return { ok: false, error: 'missing-token' }
      const generated = generateCaddyfile({ ...input, storageDir: caddyDataDir(dshHome) })
      if (!generated.ok) return { ok: false, error: 'bad-config', detail: generated.error }
      lastInput = { ...input, cfToken }

      let binaryPath: string
      try {
        binaryPath = (await ensureBinary(dshHome, 'caddy', {
          fetchImpl: options.fetchImpl,
          platform: options.platform,
          onProgress: options.onProgress,
        })).path
      } catch (error) {
        if (error instanceof BinaryDownloadError) {
          return { ok: false, error: 'download-failed', detail: error.message, installUrl: error.installUrl }
        }
        return { ok: false, error: 'download-failed', detail: String((error as Error)?.message ?? error) }
      }

      const finalPath = caddyfilePath(dshHome)
      const partPath = `${finalPath}.part`
      try {
        mkdirSync(ingressDir(dshHome), { recursive: true })
        writeFileSync(partPath, generated.caddyfile, { mode: 0o600 })
        const validate = spawnChild([binaryPath, 'validate', '--config', partPath, '--adapter', 'caddyfile'], childEnv(cfToken))
        const outcome = await validate.done
        if ((outcome.exitCode ?? 1) !== 0) {
          rmSync(partPath, { force: true })
          return { ok: false, error: 'validate-failed' }
        }
        renameWithRetrySync(partPath, finalPath)
      } catch (error) {
        rmSync(partPath, { force: true })
        return { ok: false, error: 'spawn-failed', detail: String((error as Error)?.message ?? error) }
      }

      const env = childEnv(cfToken)
      try {
        const child = spawnChild([binaryPath, 'run', '--config', finalPath], env)
        handle = child
        caddyfileArg = finalPath
        startedOnce = true
        const spawnedAt = Date.now()
        const onExit = () => {
          const unexpected = !stopped && handle === child
          if (handle === child) {
            handle = null
            caddyfileArg = undefined
          }
          if (!unexpected || options.autoRestart !== true || lastInput === undefined) return
          const now = Date.now()
          if (now - spawnedAt >= 30_000) consecutiveCrashes = 0
          consecutiveCrashes += 1
          crashTimes = crashTimes.filter((t) => now - t < 60_000)
          crashTimes.push(now)
          if (crashTimes.length >= 5) {
            options.onCrashLoop?.(`${crashTimes.length} exits in 60s`)
            return
          }
          const delays = [1000, 2000, 4000, 8000, 15000]
          const delayMs = delays[Math.min(consecutiveCrashes - 1, delays.length - 1)]!
          clearRestartTimer()
          const savedInput = lastInput
          restartTimer = setTimeout(() => {
            restartTimer = null
            if (!stopped) void selfManager.start(savedInput).catch(() => {})
          }, delayMs)
          restartTimer.unref?.()
        }
        void child.done.then(onExit).catch(onExit)
        return { ok: true, binaryPath, caddyfile: finalPath, alreadyRunning: false }
      } catch (error) {
        handle = null
        caddyfileArg = undefined
        return { ok: false, error: 'spawn-failed', detail: String((error as Error)?.message ?? error) }
      }
    },

    stop() {
      stopped = true
      clearRestartTimer()
      consecutiveCrashes = 0
      if (handle === null) return
      const child = handle
      handle = null
      caddyfileArg = undefined
      try {
        void child.terminate()
      } catch {
      }
    },

    isRunning: () => handle !== null,
    runningCaddyfile: () => caddyfileArg,
    hasStarted: () => startedOnce,
  }
}

export { caddyDataDir, caddyfilePath, ingressDir }
