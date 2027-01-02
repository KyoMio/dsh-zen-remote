import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateBackendFiles, validateSurfaceExtractor } from './plugin-adapter-core.js'

/** Resolve the wire-surface digest an adapter must offer for the installed
 * version: unlisted versions and adapters declaring generation-gated
 * (`requiresSurface`) routes need one, while a listed adapter without gated
 * routes needs none. Reading the file and validating the result stays here so
 * every failure warns and yields no digest, leaving normalizeAdapter to fail
 * closed rather than bridging a partial route table. */
export function resolveAdapterSurfaceDigest(
  adapter: {
    plugin: string
    versions: readonly string[]
    routes: readonly { requiresSurface?: unknown }[]
    surfaceExtractor?: unknown
    backendFiles?: unknown
  },
  installedVersion: string,
  found: { dir?: unknown } | undefined,
  warn: (text: string) => void,
): string | undefined {
  const unlisted = !adapter.versions.includes(installedVersion)
  const hasBackendFiles = Array.isArray(adapter.backendFiles) && adapter.backendFiles.length > 0
  const needsSurface =
    unlisted
    || adapter.routes.some((route) => route.requiresSurface !== undefined)
    || (hasBackendFiles && adapter.surfaceExtractor !== undefined)
  if (!needsSurface) return undefined
  const extractor = validateSurfaceExtractor(adapter.surfaceExtractor)
  if (extractor === undefined) {
    warn(`${adapter.plugin}: version ${installedVersion} ${unlisted ? 'is unlisted' : 'declares requiresSurface routes'} and has no surface extractor`)
    return undefined
  }
  const dir = typeof found?.dir === 'string' && found.dir !== '' ? found.dir : undefined
  if (dir === undefined) {
    warn(`${adapter.plugin}: version ${installedVersion} is ${unlisted ? 'unlisted' : 'listed'} and packageOf gave no dir; no surface digest to offer`)
    return undefined
  }
  const entryPath = join(dir, extractor.entryFile)
  let source: string
  try {
    source = readFileSync(entryPath, 'utf8')
  } catch (error) {
    warn(`${adapter.plugin}: cannot read ${entryPath} for a surface digest: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  let result: unknown
  try {
    result = extractor.extract(source)
  } catch (error) {
    warn(`${adapter.plugin}: surface extractor threw on ${entryPath}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (result === null || typeof result !== 'object') {
    warn(`${adapter.plugin}: surface extractor returned ${result === null ? 'null' : typeof result} instead of a result object — treating as unknown surface`)
    return undefined
  }
  const record = result as { ok?: unknown; digest?: unknown; reason?: unknown }
  const ok = record.ok
  if (ok === false) {
    const reason = typeof record.reason === 'string' && record.reason !== '' ? record.reason : 'unhealthy surface'
    warn(`${adapter.plugin}: ${reason} — treating as unknown surface`)
    return undefined
  }
  if (ok !== true) {
    const shownOk = typeof ok === 'string' ? JSON.stringify(ok) : `(type ${typeof ok})`
    warn(`${adapter.plugin}: surface extractor returned invalid ok ${shownOk} — treating as unknown surface`)
    return undefined
  }
  const digest = record.digest
  if (typeof digest !== 'string' || !/^[0-9a-f]{16}$/u.test(digest)) {
    const shownDigest = typeof digest === 'string' ? JSON.stringify(digest) : `(type ${typeof digest})`
    warn(`${adapter.plugin}: surface extractor returned invalid digest ${shownDigest} — treating as unknown surface`)
    return undefined
  }
  return digest
}

export function resolveAdapterBackendDigest(
  adapter: {
    plugin: string
    backendFiles?: unknown
  },
  found: { dir?: unknown } | undefined,
  warn: (text: string) => void,
): string | undefined {
  if (adapter.backendFiles === undefined) return undefined
  let files: readonly string[] | undefined
  try {
    files = validateBackendFiles(adapter.backendFiles)
  } catch (error) {
    warn(`${adapter.plugin}: invalid backendFiles descriptor: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  if (files === undefined || files.length === 0) return undefined
  const dir = typeof found?.dir === 'string' && found.dir !== '' ? found.dir : undefined
  if (dir === undefined) {
    warn(`${adapter.plugin}: packageOf gave no dir; no backend digest to offer`)
    return undefined
  }
  const entries: Array<{ relPath: string; buf: Buffer }> = []
  const primaryRel = files[0]!
  const primaryPath = join(dir, primaryRel)
  try {
    entries.push({ relPath: primaryRel, buf: readFileSync(primaryPath) })
  } catch (error) {
    warn(`${adapter.plugin}: cannot read primary backend file ${primaryPath}: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
  for (const relPath of files.slice(1)) {
    const filePath = join(dir, relPath)
    try {
      entries.push({ relPath, buf: readFileSync(filePath) })
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') continue
      warn(`${adapter.plugin}: cannot read backend file ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
  const hash = createHash('sha256')
  for (const entry of entries) {
    hash.update(entry.relPath, 'utf8')
    hash.update('\0', 'utf8')
    hash.update(String(entry.buf.byteLength), 'utf8')
    hash.update('\0', 'utf8')
    hash.update(entry.buf)
  }
  return hash.digest('hex').slice(0, 16)
}
