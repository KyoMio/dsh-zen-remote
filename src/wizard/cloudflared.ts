/**
 * cloudflared process lifecycle (GW-7, 路 C's last mile). The tunnel's
 * connector runs in the foreground (`tunnel run`) as a child of the DSH
 * host, managed through the same subprocess service as the gateway child
 * and the managed Caddy.
 *
 * The connector secret NEVER touches argv (visible to every process on
 * the machine via ps) and is never an environment variable either — it is
 * written to `<DSH_HOME>/zen-remote-ingress/tunnel-token`, mode 0600,
 * through a temp-file-then-rename so a crash mid-write can never leave a
 * half token at the real path, and handed to cloudflared with
 * `--token-file`.
 *
 * Idempotency and cleanup mirror caddy-process.ts: a live child refuses a
 * second start (stop first to switch tunnels), stop is idempotent, and an
 * exited child clears its own slot. The host wiring hands stop to
 * ctx.effect so the row's disposal kills cloudflared too.
 */

import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureBinary, BinaryDownloadError, type DownloadProgress } from './binary-io.js'
import { ingressDir, type BinaryPlatform } from './binary.js'
import type { SubprocessServiceLike, SubprocessHandleLike } from './caddy-process.js'

export function tunnelTokenPath(dshHome: string): string {
  return join(ingressDir(dshHome), 'tunnel-token')
}

/** Whether a non-empty tunnel-token file exists (the projection's boolean
 * only — GW-fix-4/M1: the manager's EXISTENCE says nothing about whether a
 * token has been stored). */
export function tunnelTokenConfigured(dshHome: string): boolean {
  try {
    return statSync(tunnelTokenPath(dshHome)).isFile() && readFileSync(tunnelTokenPath(dshHome), 'utf8').trim() !== ''
  } catch {
    return false
  }
}

/**
 * Persist the tunnel connector secret: 0600, atomic (write the `.part`
 * sibling, then rename over the real path).
 */
export function writeTunnelTokenFile(dshHome: string, token: string): string {
  const finalPath = tunnelTokenPath(dshHome)
  const partPath = `${finalPath}.part`
  try {
    mkdirSync(ingressDir(dshHome), { recursive: true })
    writeFileSync(partPath, token, { mode: 0o600 })
    try { chmodSync(partPath, 0o600) } catch {}
    try {
      renameSync(partPath, finalPath)
    } catch {
      writeFileSync(finalPath, token, { mode: 0o600 })
      try { chmodSync(finalPath, 0o600) } catch {}
      rmSync(partPath, { force: true })
    }
  } catch (error) {
    rmSync(partPath, { force: true })
    throw error
  }
  return finalPath
}

export function readTunnelTokenFile(dshHome: string): string | undefined {
  try {
    const token = readFileSync(tunnelTokenPath(dshHome), 'utf8')
    return token.trim() === '' ? undefined : token
  } catch {
    return undefined
  }
}

export interface CloudflaredManagerOptions {
  subprocess: SubprocessServiceLike
  dshHome: string
  fetchImpl?: typeof fetch
  platform?: BinaryPlatform
  onProgress?: DownloadProgress
  maxLogBytes?: number
  autoRestart?: boolean
  onCrashLoop?: (detail: string) => void
}

export type CloudflaredStartResult =
  | { ok: true; binaryPath: string; tokenFile: string; alreadyRunning: false }
  | {
    ok: false
    error: 'already-running' | 'missing-token' | 'download-failed' | 'spawn-failed'
    detail?: string
    installUrl?: string
  }

export interface CloudflaredManager {
  start(input: { tunnelToken: unknown }): Promise<CloudflaredStartResult>
  stop(): void
  isRunning(): boolean
  hasStarted(): boolean
}

export function createCloudflaredManager(options: CloudflaredManagerOptions): CloudflaredManager {
  const { subprocess, dshHome } = options
  const maxLogBytes = options.maxLogBytes ?? 64 * 1024
  let handle: SubprocessHandleLike | null = null
  let startedOnce = false
  let lastInput: { tunnelToken: unknown } | undefined
  let stopped = false
  let restartTimer: ReturnType<typeof setTimeout> | null = null
  let crashTimes: number[] = []
  let consecutiveCrashes = 0

  const clearRestartTimer = (): void => {
    if (restartTimer === null) return
    clearTimeout(restartTimer)
    restartTimer = null
  }

  const childEnv = (): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = {}
    for (const key of [
      'PATH', 'HOME', 'TMPDIR', 'LANG', 'TZ',
      'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR',
      'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'TEMP', 'TMP',
    ]) {
      if (process.env[key] !== undefined) env[key] = process.env[key]
    }
    return env
  }

  const spawnChild = (argv: string[]): SubprocessHandleLike =>
    subprocess.spawn({
      argv,
      cwd: dshHome,
      env: childEnv(),
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: maxLogBytes },
        stderr: { maxBytes: maxLogBytes },
      },
      graceMs: 3000,
    })

  const clearSlot = (child: SubprocessHandleLike): void => {
    if (handle === child) handle = null
  }

  let selfManager: CloudflaredManager
  return selfManager = {
    async start(input) {
      stopped = false
      clearRestartTimer()
      if (handle !== null) return { ok: false, error: 'already-running' }
      const tunnelToken = typeof input.tunnelToken === 'string' && input.tunnelToken.trim() !== '' ? input.tunnelToken : undefined
      if (tunnelToken === undefined) return { ok: false, error: 'missing-token' }
      lastInput = { tunnelToken }

      let binaryPath: string
      try {
        binaryPath = (await ensureBinary(dshHome, 'cloudflared', {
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

      let tokenFile: string
      try {
        tokenFile = writeTunnelTokenFile(dshHome, tunnelToken)
      } catch (error) {
        return { ok: false, error: 'spawn-failed', detail: String((error as Error)?.message ?? error) }
      }

      try {
        const child = spawnChild([binaryPath, 'tunnel', 'run', '--token-file', tokenFile])
        handle = child
        startedOnce = true
        const spawnedAt = Date.now()
        const onExit = () => {
          const unexpected = !stopped && handle === child
          clearSlot(child)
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
        return { ok: true, binaryPath, tokenFile, alreadyRunning: false }
      } catch (error) {
        handle = null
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
      try {
        void child.terminate()
      } catch {
      }
    },

    isRunning: () => handle !== null,
    hasStarted: () => startedOnce,
  }
}
