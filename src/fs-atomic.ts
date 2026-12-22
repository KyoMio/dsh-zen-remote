import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import {
  chmod,
  mkdir,
  open,
  rename,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { dirname } from 'node:path'

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const DEFAULT_MAX_RETRIES = 5
const DEFAULT_BASE_DELAY_MS = 10

function defaultSleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function defaultSleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isTransientRenameError(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code)
}

export interface RenameRetryOptions {
  platform?: NodeJS.Platform
  maxRetries?: number
  baseDelayMs?: number
  sleepFn?: (ms: number) => void
  renameFn?: (srcPath: string, destPath: string) => void
}

export interface AsyncRenameRetryOptions {
  platform?: NodeJS.Platform
  maxRetries?: number
  baseDelayMs?: number
  sleepFn?: (ms: number) => Promise<void>
  renameFn?: (srcPath: string, destPath: string) => Promise<void>
}

export async function renameWithRetry(
  srcPath: string,
  destPath: string,
  options: AsyncRenameRetryOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const renameFn = options.renameFn ?? rename
  if (platform !== 'win32') {
    await renameFn(srcPath, destPath)
    return
  }
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const sleepFn = options.sleepFn ?? defaultSleepAsync
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameFn(srcPath, destPath)
      return
    } catch (error) {
      if (attempt >= maxRetries || !isTransientRenameError(error)) throw error
      await sleepFn(baseDelayMs * (2 ** attempt))
    }
  }
}

export interface AsyncAtomicWriteOptions extends AsyncRenameRetryOptions {
  mode?: number
  fsync?: boolean
  strictChmod?: boolean
  fallbackDirectWrite?: boolean
}

export async function atomicWriteFile(
  filePath: string,
  content: string | Uint8Array,
  options: AsyncAtomicWriteOptions = {},
): Promise<void> {
  const mode = options.mode ?? 0o600
  const platform = options.platform ?? process.platform
  const strictChmod = options.strictChmod ?? false
  const fallbackDirectWrite = options.fallbackDirectWrite ?? false
  await mkdir(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const handle = await open(tmpPath, 'w', mode)
  try {
    try {
      if (typeof content === 'string') {
        await handle.writeFile(content, { encoding: 'utf8' })
      } else {
        await handle.writeFile(content)
      }
      if (options.fsync === true) await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await chmod(tmpPath, mode)
    } catch (error) {
      if (strictChmod && platform !== 'win32') throw error
    }
    try {
      await renameWithRetry(tmpPath, filePath, options)
    } catch (error) {
      if (fallbackDirectWrite && platform === 'win32' && isTransientRenameError(error)) {
        await writeFile(filePath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode })
        try { await chmod(filePath, mode) } catch {}
        try { await unlink(tmpPath) } catch {}
        return
      }
      throw error
    }
  } catch (error) {
    try { await unlink(tmpPath) } catch {}
    throw error
  }
}

export function renameWithRetrySync(
  srcPath: string,
  destPath: string,
  options: RenameRetryOptions = {},
): void {
  const platform = options.platform ?? process.platform
  const renameFn = options.renameFn ?? renameSync
  if (platform !== 'win32') {
    renameFn(srcPath, destPath)
    return
  }
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const sleepFn = options.sleepFn ?? defaultSleepSync
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(srcPath, destPath)
      return
    } catch (error) {
      if (attempt >= maxRetries || !isTransientRenameError(error)) throw error
      sleepFn(baseDelayMs * (2 ** attempt))
    }
  }
}

export interface AtomicWriteOptions extends RenameRetryOptions {
  mode?: number
  fsync?: boolean
  strictChmod?: boolean
  fallbackDirectWrite?: boolean
}

export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const mode = options.mode ?? 0o600
  const platform = options.platform ?? process.platform
  const strictChmod = options.strictChmod ?? false
  const fallbackDirectWrite = options.fallbackDirectWrite ?? false
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`
  const fd = openSync(tmpPath, 'w', mode)
  try {
    try {
      if (typeof content === 'string') {
        writeSync(fd, content, undefined, 'utf8')
      } else {
        writeSync(fd, content, 0, content.byteLength)
      }
      if (options.fsync === true) fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    try {
      chmodSync(tmpPath, mode)
    } catch (error) {
      if (strictChmod && platform !== 'win32') throw error
    }
    try {
      renameWithRetrySync(tmpPath, filePath, options)
    } catch (error) {
      if (fallbackDirectWrite && platform === 'win32' && isTransientRenameError(error)) {
        writeFileSync(filePath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode })
        try { chmodSync(filePath, mode) } catch {}
        try { unlinkSync(tmpPath) } catch {}
        return
      }
      throw error
    }
  } catch (error) {
    try { unlinkSync(tmpPath) } catch {}
    throw error
  }
}
