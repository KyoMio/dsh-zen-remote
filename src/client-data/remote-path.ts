export type RemotePlatform = 'win32' | 'darwin' | 'linux' | (string & {})

export interface DirectoryCrumb {
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

export type SegmentValidationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string }

interface ParsedAbsolutePath {
  readonly rootPrefix: string
  readonly rootDisplay: string
  readonly sep: '/' | '\\'
  readonly segments: readonly string[]
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const WIN32_DRIVE_FQ_RE = /^[A-Za-z]:[\\/]/
const WIN32_DEVICE_NS_RE = /^[\\/]{2}[.?][\\/]/
const WIN32_UNC_FQ_RE = /^[\\/]{2}([^\\/]+)[\\/]+([^\\/]+)/
const WIN32_INVALID_SEGMENT_CHARS_RE = /[<>:"|?*]/
const WIN32_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9\u00b9\u00b2\u00b3]|LPT[1-9\u00b9\u00b2\u00b3])(?:\..*)?$/i
const SEGMENT_INVALID_CHARS_RE = /[/\\\u0000-\u001f\u007f]/
let utf8Encoder: TextEncoder | undefined

function isWin32(platform?: RemotePlatform): boolean {
  return platform === 'win32'
}

function isCaseInsensitivePlatform(platform?: RemotePlatform): boolean {
  return platform === 'win32' || platform === 'darwin'
}

export function isFullyQualifiedPath(input: string, platform?: RemotePlatform): boolean {
  if (typeof input !== 'string' || input.length === 0 || CONTROL_CHAR_RE.test(input)) {
    return false
  }
  if (isWin32(platform)) {
    if (WIN32_DEVICE_NS_RE.test(input)) return false
    if (WIN32_DRIVE_FQ_RE.test(input)) return true
    const unc = WIN32_UNC_FQ_RE.exec(input)
    if (!unc) return false
    const server = unc[1]
    return server !== undefined && server !== '.' && server !== '..' && server !== '?'
  }
  return input.startsWith('/')
}

/** Whether a workspace root entry is an absolute path on POSIX or Windows.
 * Shared by src/config.ts and src/client-data/settings-form.ts. */
export function isValidWorkspaceRootSyntax(entry: string): boolean {
  if (entry.startsWith('//')) return isFullyQualifiedPath(entry, 'win32')
  return isFullyQualifiedPath(entry, 'posix') || isFullyQualifiedPath(entry, 'win32')
}

export function validateDirectorySegment(name: string, platform?: RemotePlatform): SegmentValidationResult {
  if (typeof name !== 'string') {
    return { ok: false, reason: 'Directory name must be a string' }
  }
  if (name.length === 0 || name.trim().length === 0) {
    return { ok: false, reason: 'Directory name cannot be empty' }
  }
  if (name === '.' || name === '..') {
    return { ok: false, reason: 'Directory name cannot be "." or ".."' }
  }
  if (SEGMENT_INVALID_CHARS_RE.test(name)) {
    return { ok: false, reason: 'Directory name contains invalid characters' }
  }
  utf8Encoder ??= new TextEncoder()
  if (utf8Encoder.encode(name).byteLength > 255) {
    return { ok: false, reason: 'Directory name exceeds 255 UTF-8 bytes' }
  }
  if (isWin32(platform)) {
    if (WIN32_INVALID_SEGMENT_CHARS_RE.test(name)) {
      return { ok: false, reason: 'Directory name contains reserved Windows characters' }
    }
    if (name.endsWith('.') || name.endsWith(' ')) {
      return { ok: false, reason: 'Directory name cannot end with a dot or space on Windows' }
    }
    if (WIN32_RESERVED_NAME_RE.test(name)) {
      return { ok: false, reason: 'Directory name is reserved on Windows' }
    }
  }
  return { ok: true }
}

function splitAbsolutePath(input: string, platform?: RemotePlatform): ParsedAbsolutePath | null {
  if (!isFullyQualifiedPath(input, platform)) return null
  if (isWin32(platform)) {
    const normalized = input.replace(/\//g, '\\')
    let rootPrefix: string
    let rootDisplay: string
    let rest: string
    if (WIN32_DRIVE_FQ_RE.test(normalized)) {
      rootPrefix = `${normalized.slice(0, 2)}\\`
      rootDisplay = rootPrefix
      rest = normalized.slice(3)
    } else {
      const unc = WIN32_UNC_FQ_RE.exec(normalized)
      if (!unc || unc[1] === undefined || unc[2] === undefined) return null
      rootDisplay = `\\\\${unc[1]}\\${unc[2]}`
      rootPrefix = `${rootDisplay}\\`
      rest = normalized.slice(unc[0].length)
    }
    const segments: string[] = []
    for (const part of rest.split('\\')) {
      if (part === '' || part === '.') continue
      if (part === '..') {
        segments.pop()
      } else {
        segments.push(part)
      }
    }
    return { rootPrefix, rootDisplay, sep: '\\', segments }
  }

  const segments: string[] = []
  for (const part of input.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return { rootPrefix: '/', rootDisplay: '/', sep: '/', segments }
}

function formatNormalizedPath(parsed: ParsedAbsolutePath): string {
  if (parsed.segments.length === 0) return parsed.rootPrefix
  return parsed.rootPrefix + parsed.segments.join(parsed.sep)
}

export function isPathContained(candidate: string, root: string, platform?: RemotePlatform): boolean {
  const parsedCandidate = splitAbsolutePath(candidate, platform)
  const parsedRoot = splitAbsolutePath(root, platform)
  if (!parsedCandidate || !parsedRoot) return false

  const fold = isCaseInsensitivePlatform(platform)
    ? (value: string) => value.toLowerCase()
    : (value: string) => value

  const normCandidate = fold(formatNormalizedPath(parsedCandidate))
  const normRoot = fold(formatNormalizedPath(parsedRoot))
  if (normCandidate === normRoot) return true

  const normRootWithSep = normRoot.endsWith(parsedRoot.sep) ? normRoot : normRoot + parsedRoot.sep
  return normCandidate.startsWith(normRootWithSep)
}

export function abbreviateRemotePath(
  targetPath: string,
  remoteHome?: string | undefined,
  remotePlatform?: RemotePlatform | undefined,
): string {
  if (typeof targetPath !== 'string' || targetPath.length === 0) return targetPath
  if (typeof remoteHome !== 'string' || remoteHome.length === 0) return targetPath

  const parsedTarget = splitAbsolutePath(targetPath, remotePlatform)
  const parsedHome = splitAbsolutePath(remoteHome, remotePlatform)
  if (!parsedTarget || !parsedHome || parsedHome.segments.length === 0) return targetPath

  const fold = isCaseInsensitivePlatform(remotePlatform)
    ? (value: string) => value.toLowerCase()
    : (value: string) => value

  if (fold(parsedTarget.rootPrefix) !== fold(parsedHome.rootPrefix)) return targetPath
  if (parsedTarget.segments.length < parsedHome.segments.length) return targetPath

  for (let i = 0; i < parsedHome.segments.length; i += 1) {
    const targetSeg = parsedTarget.segments[i]
    const homeSeg = parsedHome.segments[i]
    if (targetSeg === undefined || homeSeg === undefined || fold(targetSeg) !== fold(homeSeg)) {
      return targetPath
    }
  }

  const remainder = parsedTarget.segments.slice(parsedHome.segments.length)
  if (remainder.length === 0) return '~'
  return `~${parsedTarget.sep}${remainder.join(parsedTarget.sep)}`
}

export function buildPathCrumbs(
  targetPath: string,
  platform?: RemotePlatform | undefined,
): readonly DirectoryCrumb[] {
  const parsed = splitAbsolutePath(targetPath, platform)
  if (!parsed) return []

  const crumbs: DirectoryCrumb[] = [
    { name: parsed.rootDisplay, path: parsed.rootPrefix, hidden: false },
  ]
  let current = parsed.rootPrefix
  for (const segment of parsed.segments) {
    current = current.endsWith(parsed.sep) ? `${current}${segment}` : `${current}${parsed.sep}${segment}`
    crumbs.push({
      name: segment,
      path: current,
      hidden: segment.startsWith('.'),
    })
  }
  return crumbs
}
