import { createRequire } from 'node:module'

export interface RenameRetryOptions {
  platform?: NodeJS.Platform
  maxRetries?: number
  baseDelayMs?: number
  sleepFn?: (ms: number) => void
  renameFn?: (srcPath: string, destPath: string) => void
}

export interface AtomicWriteOptions extends RenameRetryOptions {
  mode?: number
  fsync?: boolean
  strictChmod?: boolean
  fallbackDirectWrite?: boolean
}

interface FsAtomicCore {
  isTransientRenameError(error: unknown): boolean
  renameWithRetrySync(srcPath: string, destPath: string, options?: RenameRetryOptions): void
  atomicWriteFileSync(filePath: string, content: string | Uint8Array, options?: AtomicWriteOptions): void
}

const loadCjs = createRequire(import.meta.url)
const fsAtomicCore = loadCjs('../lan-gate/fs-atomic-core.cjs') as FsAtomicCore

export function isTransientRenameError(error: unknown): boolean {
  return fsAtomicCore.isTransientRenameError(error)
}

export function renameWithRetrySync(
  srcPath: string,
  destPath: string,
  options: RenameRetryOptions = {},
): void {
  fsAtomicCore.renameWithRetrySync(srcPath, destPath, options)
}

export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  fsAtomicCore.atomicWriteFileSync(filePath, content, options)
}
