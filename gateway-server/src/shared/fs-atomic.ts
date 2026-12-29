import { randomBytes } from 'node:crypto';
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
} from 'node:fs';
import { dirname } from 'node:path';

const TRANSIENT_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const DEFAULT_MAX_RETRIES = 5;
const DEFAULT_BASE_DELAY_MS = 10;

function defaultSleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isTransientRenameError(error: unknown): boolean {
  if (error === null || typeof error !== 'object' || !('code' in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && TRANSIENT_RENAME_CODES.has(code);
}

interface RenameRetryOptions {
  platform?: NodeJS.Platform;
  maxRetries?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => void;
  renameFn?: (srcPath: string, destPath: string) => void;
}

export function renameWithRetrySync(
  srcPath: string,
  destPath: string,
  options: RenameRetryOptions = {},
): void {
  const platform = options.platform ?? process.platform;
  const renameFn = options.renameFn ?? renameSync;
  if (platform !== 'win32') {
    renameFn(srcPath, destPath);
    return;
  }
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const sleepFn = options.sleepFn ?? defaultSleepSync;
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameFn(srcPath, destPath);
      return;
    } catch (error) {
      if (attempt >= maxRetries || !isTransientRenameError(error)) throw error;
      sleepFn(baseDelayMs * (2 ** attempt));
    }
  }
}

interface AtomicWriteOptions extends RenameRetryOptions {
  mode?: number;
  fsync?: boolean;
  strictChmod?: boolean;
  fallbackDirectWrite?: boolean;
}

export function atomicWriteFileSync(
  filePath: string,
  content: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const mode = options.mode ?? 0o600;
  const platform = options.platform ?? process.platform;
  const strictChmod = options.strictChmod ?? false;
  const fallbackDirectWrite = options.fallbackDirectWrite ?? false;
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmpPath, 'w', mode);
  try {
    try {
      if (typeof content === 'string') {
        writeSync(fd, content, undefined, 'utf8');
      } else {
        writeSync(fd, content, 0, content.byteLength);
      }
      if (options.fsync === true) fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      chmodSync(tmpPath, mode);
    } catch (error) {
      if (strictChmod && platform !== 'win32') throw error;
    }
    try {
      renameWithRetrySync(tmpPath, filePath, options);
    } catch (error) {
      if (fallbackDirectWrite && platform === 'win32' && isTransientRenameError(error)) {
        writeFileSync(filePath, content, typeof content === 'string' ? { encoding: 'utf8', mode } : { mode });
        try { chmodSync(filePath, mode); } catch {}
        try { unlinkSync(tmpPath); } catch {}
        return;
      }
      throw error;
    }
  } catch (error) {
    try { unlinkSync(tmpPath); } catch {}
    throw error;
  }
}
