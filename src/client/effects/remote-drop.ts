import type { ClientContext } from '../compat/types.ts'
import { decideRemoteDrop, decideRemoteIntake, isRemoteSessionId, rewrapFiles } from '../../client-data/remote-drop.ts'
import type { RemoteDropItemDescriptor, RemoteIntakeDescriptor } from '../../client-data/remote-drop.ts'
import { CURRENT_SESSION_STORAGE_KEY, parseCurrentSessionStorage } from '../../client-data/current-session.ts'
import { en, zh } from '../locales.ts'

interface StorageLike {
  getItem(key: string): string | null
}

type IntakeEntry = 'drop' | 'picker' | 'paste'

export interface RemoteDropEntryCounts {
  drop: number
  picker: number
  paste: number
}

export interface RemoteDropDiagnostics {
  installed: boolean
  notInstalledReason: string | undefined
  intercepted: number
  redispatched: number
  blockedDirectories: number
  passthrough: number
  rewrapFailed: number
  interceptedBy: RemoteDropEntryCounts
  redirectedBy: RemoteDropEntryCounts
  blockedBy: RemoteDropEntryCounts
  passthroughBy: RemoteDropEntryCounts
}

let diagnostics: RemoteDropDiagnostics = freshDiagnostics()

function freshDiagnostics(): RemoteDropDiagnostics {
  return {
    installed: false,
    notInstalledReason: undefined,
    intercepted: 0,
    redispatched: 0,
    blockedDirectories: 0,
    passthrough: 0,
    rewrapFailed: 0,
    interceptedBy: { drop: 0, picker: 0, paste: 0 },
    redirectedBy: { drop: 0, picker: 0, paste: 0 },
    blockedBy: { drop: 0, picker: 0, paste: 0 },
    passthroughBy: { drop: 0, picker: 0, paste: 0 },
  }
}

export function remoteDropDiagnostics(): RemoteDropDiagnostics {
  return {
    ...diagnostics,
    interceptedBy: { ...diagnostics.interceptedBy },
    redirectedBy: { ...diagnostics.redirectedBy },
    blockedBy: { ...diagnostics.blockedBy },
    passthroughBy: { ...diagnostics.passthroughBy },
  }
}

function bump(counts: RemoteDropEntryCounts, entry: IntakeEntry): void {
  counts[entry] += 1
}

/** The contextBridge global's existence only — never touched otherwise
 * (it is deep-frozen and must stay unwrapped). */
function hostPathsOf(): unknown {
  return (globalThis as { __DSH_HOST_PATHS__?: unknown }).__DSH_HOST_PATHS__
}

/** The bridge's `pathFor` — the preload's `webUtils.getPathForFile`. A
 * non-empty string means the File still carries its disk path, the exact
 * fact the host's zero-copy branch keys on. Anything else (bridge shape,
 * non-string answer, a throw) reads as "no path" — the conservative
 * direction: the file is treated as already byte-uploading and stays
 * untouched. */
function bridgePathFor(bridge: unknown, file: File): string {
  if (bridge === null || typeof bridge !== 'object') return ''
  const pathFor = (bridge as { pathFor?: unknown }).pathFor
  if (typeof pathFor !== 'function') return ''
  try {
    const result = (pathFor as (file: File) => unknown).call(bridge, file)
    return typeof result === 'string' ? result : ''
  } catch {
    return ''
  }
}

function readCurrentSessionId(): string | undefined {
  let raw: string | null
  try {
    const storage = (globalThis as { localStorage?: StorageLike | null }).localStorage
    raw = storage === null || storage === undefined ? null : storage.getItem(CURRENT_SESSION_STORAGE_KEY)
  } catch {
    return undefined
  }
  const report = parseCurrentSessionStorage(raw)
  return report.kind === 'open' ? report.sessionId : undefined
}

function collectItems(transfer: DataTransfer): RemoteDropItemDescriptor[] | undefined {
  const out: RemoteDropItemDescriptor[] = []
  for (const item of Array.from(transfer.items)) {
    if (item.kind !== 'file') continue
    if (typeof item.webkitGetAsEntry !== 'function') return undefined
    const entry = item.webkitGetAsEntry()
    out.push({ kind: 'file', isDirectory: entry?.isDirectory === true })
  }
  return out
}

function toastText(language: string | undefined): string {
  const key = 'remoteDropFolderBlocked' as const
  return typeof language === 'string' && language.startsWith('zh') ? zh[key] : en[key]
}

/** Take the host's「拖拽文件到此处添加」drop overlay back down after this
 * guard has stopped a drop outright. The overlay's own state machine
 * (`dsh-client-ui-attachment` drop-events.ts) closes on the reset() inside
 * its DOCUMENT-level bubble `drop` handler — which this guard's capture
 * stopPropagation deliberately prevents from running — or on `dragend` at
 * `window` level, a channel it reads without isTrust-checking. An OS-file
 * drag never delivers a native dragend (the drag source is the OS, not a
 * page element), so a branch that eats the drop must fire a synthetic one
 * itself or the overlay stays up forever. Only the folder-block branch
 * calls this: the redispatch branch's synthetic drop reaches the host's
 * bubble handler, whose own reset brings the overlay down. */
function dismissHostDropOverlay(): void {
  try {
    window.dispatchEvent(new Event('dragend'))
  } catch {
  }
}

function buildDropPayload(files: readonly File[]): DataTransfer | undefined {
  const rewrapped = rewrapFiles(files)
  if (rewrapped.length === 0) return undefined
  const payload = new DataTransfer()
  for (const file of rewrapped) payload.items.add(file)
  return payload
}

/** Dispatch the host-shaped synthetic drop on document, bubble phase — the
 * host's own drop handler (mask reset, busy rejection, addFiles) digests it;
 * our capture listener skips it via the isTrusted gate. */
function dispatchSyntheticDrop(payload: DataTransfer): void {
  document.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: payload }))
}

export function mountRemoteDropGuard(ctx: ClientContext): void {
  ctx.effect(() => {
    diagnostics = freshDiagnostics()

    if (typeof DragEvent !== 'function') {
      diagnostics.notInstalledReason = 'drag-event-unavailable'
      return () => {}
    }
    try {
      new DataTransfer()
    } catch {
      diagnostics.notInstalledReason = 'datatransfer-unavailable'
      return () => {}
    }
    if (hostPathsOf() === undefined) {
      diagnostics.notInstalledReason = 'host-paths-unavailable'
      return () => {}
    }
    diagnostics.installed = true

    let toast: HTMLDivElement | undefined
    let toastTimer: ReturnType<typeof setTimeout> | undefined
    const removeToast = (): void => {
      if (toastTimer !== undefined) clearTimeout(toastTimer)
      toastTimer = undefined
      toast?.remove()
      toast = undefined
    }
    const showToast = (): void => {
      removeToast()
      const el = document.createElement('div')
      el.dataset.zenRemote = 'remote-drop-toast'
      el.textContent = toastText(navigator.language)
      el.style.cssText = [
        'position:fixed', 'left:50%', 'transform:translateX(-50%)',
        'bottom:calc(env(safe-area-inset-bottom, 0px) + 32px)',
        'z-index:2147483000',
        'background:rgba(0,0,0,.82)', 'color:#fff',
        'font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif',
        'padding:10px 16px', 'border-radius:10px', 'max-width:90vw', 'text-align:center',
        'pointer-events:none',
      ].join(';')
      document.body.appendChild(el)
      toast = el
      toastTimer = setTimeout(removeToast, 3000)
    }

    const onDrop = (event: DragEvent): void => {
      // Self-reentry guard first: the redispatched event is untrusted, and
      // this capture listener would otherwise see it again.
      if (!event.isTrusted) return
      const transfer = event.dataTransfer
      if (transfer === null || !transfer.types.includes('Files')) return
      const decision = decideRemoteDrop({
        hasHostPaths: hostPathsOf() !== undefined,
        currentSessionId: readCurrentSessionId(),
        trusted: event.isTrusted,
        items: collectItems(transfer),
      })
      if (decision.action === 'passthrough') {
        diagnostics.passthrough += 1
        bump(diagnostics.passthroughBy, 'drop')
        return
      }
      if (decision.action === 'block-directories') {
        event.preventDefault()
        event.stopPropagation()
        dismissHostDropOverlay()
        diagnostics.intercepted += 1
        bump(diagnostics.interceptedBy, 'drop')
        diagnostics.blockedDirectories += 1
        bump(diagnostics.blockedBy, 'drop')
        showToast()
        return
      }
      // redispatch: build the ENTIRE payload before stopping the original
      // event — any failure below releases the original untouched, so the
      // host still receives today's (path-chip) behavior instead of
      // nothing at all.
      try {
        const payload = buildDropPayload(Array.from(transfer.files))
        if (payload === undefined) {
          diagnostics.passthrough += 1
          bump(diagnostics.passthroughBy, 'drop')
          return
        }
        event.preventDefault()
        event.stopPropagation()
        diagnostics.intercepted += 1
        bump(diagnostics.interceptedBy, 'drop')
        // The host's drop handler sits on document, bubble phase (F4): a
        // bubbling synthetic drop on document reaches it. Its own handler
        // does the preventDefault / mask reset / addFiles work; our capture
        // listener skips this event via the isTrusted gate above.
        dispatchSyntheticDrop(payload)
        diagnostics.redispatched += 1
        bump(diagnostics.redirectedBy, 'drop')
      } catch {
        // A re-wrap or a single items.add threw (0-byte / exotic File):
        // count it and let the original event flow — 宁坏勿丢.
        diagnostics.rewrapFailed += 1
      }
    }
    document.addEventListener('drop', onDrop, true)

    // F1: the host composer's picker is an `input[type=file][multiple][hidden]`
    // with NO accept attribute, and its React onChange feeds intakeFiles →
    // addFiles — the same zero-copy branch the drop entry guards. Judged by
    // STRUCTURE, never by class names (hash classes cannot be anchored): an
    // input with an accept attribute (import / restore pickers), a visible
    // one, or a `webkitdirectory` folder picker (a third-party composition
    // could combine all four) is somebody else's and passes through. The
    // host composer has none of those, so the hit is unchanged.
    const onChange = (event: Event): void => {
      if (!event.isTrusted) return
      const input = event.target
      if (!(input instanceof HTMLInputElement)) return
      if (input.type !== 'file' || !input.multiple || !input.hidden || input.hasAttribute('accept') || input.webkitdirectory) return
      const files = Array.from(input.files ?? [])
      if (files.length === 0) return
      if (!isRemoteSessionId(readCurrentSessionId())) return
      const bridge = hostPathsOf()
      const items: RemoteIntakeDescriptor[] = files.map((file) => ({
        entry: 'picker',
        isDirectory: false,
        hasPath: bridgePathFor(bridge, file) !== '',
        isImage: file.type.startsWith('image/'),
      }))
      const decision = decideRemoteIntake({
        hasHostPaths: bridge !== undefined,
        currentSessionId: readCurrentSessionId(),
        trusted: event.isTrusted,
        items,
      })
      if (decision.action !== 'redirect') {
        diagnostics.passthrough += 1
        bump(diagnostics.passthroughBy, 'picker')
        return
      }
      try {
        const payload = buildDropPayload(files)
        if (payload === undefined) {
          diagnostics.passthrough += 1
          bump(diagnostics.passthroughBy, 'picker')
          return
        }
        // stopPropagation keeps the event from reaching React's delegated
        // onChange at the root container (F5); clearing the value lets the
        // SAME file trigger a later change again (the host's own onPickFiles
        // habit, applied here since the host's handler no longer runs).
        event.stopPropagation()
        input.value = ''
        diagnostics.intercepted += 1
        bump(diagnostics.interceptedBy, 'picker')
        dispatchSyntheticDrop(payload)
        diagnostics.redispatched += 1
        bump(diagnostics.redirectedBy, 'picker')
      } catch {
        diagnostics.rewrapFailed += 1
      }
    }
    document.addEventListener('change', onChange, true)

    // F2: the composer editor (a contenteditable root) reads file items off
    // clipboardData; a path-carrying non-image lands on the same zero-copy
    // branch. Pasting into any other target (settings fields, search) is not
    // ours. clipboardData is read-only, so a redirect can only re-dispatch
    // — preventDefault keeps the editor from inserting anything.
    const onPaste = (event: ClipboardEvent): void => {
      if (!event.isTrusted) return
      const transfer = event.clipboardData
      if (transfer === null) return
      const firstElement = event.composedPath().find((node): node is Element => node instanceof Element)
      if (firstElement === undefined || firstElement.closest('[contenteditable="true"]') === null) return
      if (!isRemoteSessionId(readCurrentSessionId())) return
      const bridge = hostPathsOf()
      const files: File[] = []
      const items: RemoteIntakeDescriptor[] = []
      for (const item of Array.from(transfer.items)) {
        if (item.kind !== 'file') continue
        const file = item.getAsFile()
        if (file === null) continue
        // Directory detection with the host's own default: no entry API
        // reads as "not a directory". Items without a File behind them never
        // reach the descriptors, so a plain-text paste arrives as an empty
        // list — the pure no-files passthrough.
        const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
        files.push(file)
        items.push({
          entry: 'paste',
          isDirectory: entry?.isDirectory === true,
          hasPath: bridgePathFor(bridge, file) !== '',
          isImage: file.type.startsWith('image/'),
        })
      }
      const decision = decideRemoteIntake({
        hasHostPaths: bridge !== undefined,
        currentSessionId: readCurrentSessionId(),
        trusted: event.isTrusted,
        items,
      })
      if (decision.action === 'block-directories') {
        event.preventDefault()
        event.stopPropagation()
        diagnostics.intercepted += 1
        bump(diagnostics.interceptedBy, 'paste')
        diagnostics.blockedDirectories += 1
        bump(diagnostics.blockedBy, 'paste')
        showToast()
        return
      }
      if (decision.action !== 'redirect') {
        diagnostics.passthrough += 1
        bump(diagnostics.passthroughBy, 'paste')
        return
      }
      try {
        const payload = buildDropPayload(files)
        if (payload === undefined) {
          diagnostics.passthrough += 1
          bump(diagnostics.passthroughBy, 'paste')
          return
        }
        event.preventDefault()
        event.stopPropagation()
        diagnostics.intercepted += 1
        bump(diagnostics.interceptedBy, 'paste')
        dispatchSyntheticDrop(payload)
        diagnostics.redispatched += 1
        bump(diagnostics.redirectedBy, 'paste')
      } catch {
        diagnostics.rewrapFailed += 1
      }
    }
    document.addEventListener('paste', onPaste, true)

    return () => {
      document.removeEventListener('drop', onDrop, true)
      document.removeEventListener('change', onChange, true)
      document.removeEventListener('paste', onPaste, true)
      removeToast()
      diagnostics.installed = false
    }
  }, 'dsh-zen-remote: remote drop guard')
}
