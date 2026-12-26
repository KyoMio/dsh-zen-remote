/**
 * File save/share actions for the remote file surfaces.
 *
 * Four session-scoped slots share one implementation:
 *
 * - `deliverables.file.actions` and `deliverables.review.file.actions` render a
 *   single compact smart button. It shares small platform-allowed files by
 *   Web Share when available and otherwise streams/downloads the file; a
 *   `NotAllowedError` switches it to the ready "Tap to share" state for 60
 *   seconds so the next click can invoke `navigator.share()` inside the
 *   gesture.
 * - `sidebar.right.tab.document.actions` and
 *   `sidebar.right.tab.document.unpreviewable` render clear Share + Download
 *   buttons when this browser/platform can share the file, otherwise the
 *   Download button alone.
 *
 * Every entry mounts only for a virtual Session or inside the Zen Remote PWA
 * gateway context, so a local direct page stays untouched.
 */
import { useEffect, useRef, useState } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from './compat/types.ts'
import { isVirtual } from '../virtual-id.ts'
import { isPwaGatewayContext, isViaGatewayContext } from './pwa-install-guide.ts'
import { NS } from './locales.ts'
import { useAnnouncer } from './LiveRegion.tsx'
import {
  WEB_SHARE_NOT_ALLOWED_TTL_MS,
  canWebShareFileName,
  createReviewPathResolver,
  documentActionLayoutFor,
  downloadFileNameOf,
  downloadPathFromCard,
  documentHeaderShareAvailable,
} from './remote-file-save.ts'
import type { RemoteFileActions, ReviewPathResolver, SaveRemoteFile, ShareNavigatorLike } from './remote-file-save.ts'

/**
 * Structural mirrors of the four host slot contracts. Only the fields these
 * entries read are declared; the document slots receive the resolved file
 * path from their owner, while the card/review slots resolve it from the
 * host-rendered DOM contract on click.
 */
declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'deliverables.file.actions': {
      kind: 'list'
      scope: 'session'
      owner: {
        actionUrl: string
        available: boolean
        pending: boolean
        onAction: (action: string, application?: string) => unknown
      }
    }
    'deliverables.review.file.actions': {
      kind: 'list'
      scope: 'session'
      owner: {
        actionUrl: string
        available: boolean
        pending: boolean
        onAction: (action: string, application?: string) => unknown
      }
    }
    'sidebar.right.tab.document.actions': {
      kind: 'list'
      scope: 'session'
      owner: { absolutePath: string; hostId?: string }
    }
    'sidebar.right.tab.document.unpreviewable': {
      kind: 'list'
      scope: 'session'
      owner: { absolutePath: string; hostId?: string }
    }
  }
}

type Translate = PropsLocale<typeof NS>['t']
type ActionMode = 'download' | 'share' | 'smart'
type PathSource = 'absolute' | 'card' | 'review'
type ActionPhase = 'idle' | 'busy' | 'ready' | 'error'

interface FileActionInjected {
  fileActions?: RemoteFileActions | undefined
  saveFile?: SaveRemoteFile | undefined
}

function fileSlotOpen(sessionId: SessionId): boolean {
  if (isVirtual(sessionId)) return true
  const win = typeof window === 'undefined' ? undefined : window
  const doc = typeof document === 'undefined' ? undefined : document
  return isPwaGatewayContext(win, doc) && isViaGatewayContext(win, doc)
}

function currentWindow(): Window | undefined {
  return typeof window === 'undefined' ? undefined : window
}

function currentDocument(): Document | undefined {
  return typeof document === 'undefined' ? undefined : document
}

function currentShareNavigator(): ShareNavigatorLike | undefined {
  return typeof navigator === 'undefined' ? undefined : navigator as unknown as ShareNavigatorLike
}

function resolveActions(fileActions: RemoteFileActions | undefined, saveFile: SaveRemoteFile | undefined): RemoteFileActions | undefined {
  if (fileActions !== undefined) return fileActions
  if (saveFile === undefined) return undefined
  const download = async (sessionId: SessionId, path: string, hostId?: string) => {
    await saveFile(sessionId, path, hostId)
    return 'downloaded' as const
  }
  return {
    download,
    share: download,
    smart: download,
    dispose: () => {},
  }
}

/** Read the selected changed file path from the review tab's selector button. */
function pathFromReviewTab(button: HTMLButtonElement | null): string | undefined {
  const root = button?.closest('[data-changes-review]')
  const selector = root?.querySelector('button[data-review-file]')
  const raw = selector?.getAttribute('data-review-file')?.trim()
  return raw === undefined || raw === '' ? undefined : raw
}

interface FileActionButtonProps {
  sessionId: SessionId
  t: Translate
  actions: RemoteFileActions
  mode: ActionMode
  source: PathSource
  absolutePath?: string | undefined
  hostId?: string | undefined
  actionUrl?: string | undefined
  ownerKey?: string | undefined
  idleLabelOverride?: string | undefined
  compact?: boolean
}

function FileActionButton({
  sessionId, t, actions, mode, source, absolutePath, hostId, actionUrl, ownerKey, idleLabelOverride, compact,
}: FileActionButtonProps) {
  const [phase, setPhase] = useState<ActionPhase>('idle')
  const [failure, setFailure] = useState<string | undefined>(undefined)
  const [resolvedPath, setResolvedPath] = useState<string | undefined>(absolutePath)
  const { announce, announcer } = useAnnouncer()
  const prevPhaseRef = useRef<ActionPhase>('idle')
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const actionUrlRef = useRef<string | undefined>(actionUrl)
  actionUrlRef.current = actionUrl
  const reviewResolverRef = useRef<ReviewPathResolver | null>(null)
  if (source === 'review' && reviewResolverRef.current === null) {
    reviewResolverRef.current = createReviewPathResolver({
      readRawPath: () => pathFromReviewTab(buttonRef.current),
      readActionUrl: () => actionUrlRef.current,
    })
  }

  const resolvePathSync = (): string | undefined => {
    if (source === 'absolute') return absolutePath
    if (source === 'card') return downloadPathFromCard(buttonRef.current)
    return reviewResolverRef.current?.sync()
  }

  const resolvePathAsync = async (): Promise<string | undefined> => {
    if (source === 'absolute') return absolutePath
    if (source === 'card') return downloadPathFromCard(buttonRef.current)
    return reviewResolverRef.current?.resolve()
  }

  useEffect(() => {
    setFailure(undefined)
    setPhase((current) => (current === 'busy' ? current : 'idle'))
    if (source === 'absolute') {
      setResolvedPath(absolutePath)
      return
    }
    if (source === 'review') {
      setResolvedPath(pathFromReviewTab(buttonRef.current))
      void reviewResolverRef.current?.prefetch().catch(() => {})
      return
    }
    setResolvedPath(resolvePathSync())
  }, [source, absolutePath, hostId, ownerKey])

  useEffect(() => {
    if (phase !== 'ready') return
    const timer = setTimeout(() => {
      setPhase((current) => (current === 'ready' ? 'idle' : current))
    }, WEB_SHARE_NOT_ALLOWED_TTL_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [phase])

  useEffect(() => {
    const prev = prevPhaseRef.current
    prevPhaseRef.current = phase
    if (prev === phase) return
    if (phase === 'ready') {
      announce(t('fileActionShareReady'))
    } else if (phase === 'error') {
      announce(`${t('fileActionFailed')}${failure === undefined ? '' : ` (${failure})`}`)
    }
  }, [phase, failure, announce, t])

  const onClick = async (): Promise<void> => {
    if (phase === 'busy') return
    setFailure(undefined)
    let path = resolvePathSync()
    if (path === undefined) {
      setPhase('busy')
      try {
        path = await resolvePathAsync()
      } catch (error) {
        const reason = (error instanceof Error ? error.message : String(error)).trim()
        setFailure((reason === '' ? 'review-turn-cwd-unavailable' : reason).slice(0, 22))
        setPhase('error')
        return
      }
    }
    if (path === undefined || path === '') {
      setFailure('no-path')
      setPhase('error')
      return
    }
    setPhase('busy')
    try {
      const outcome = mode === 'download'
        ? await actions.download(sessionId, path, hostId)
        : mode === 'share'
          ? await actions.share(sessionId, path, hostId)
          : await actions.smart(sessionId, path, hostId)
      setPhase(outcome === 'ready' ? 'ready' : 'idle')
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).trim()
      console.error('[dsh-zen-remote] remote file action failed:', path, error)
      setFailure(reason === '' ? 'unknown' : reason.slice(0, 22))
      setPhase('error')
    }
  }

  const labelPath = source === 'absolute' ? absolutePath : resolvedPath
  const shareAvailable = labelPath !== undefined
    && labelPath !== ''
    && canWebShareFileName(downloadFileNameOf(labelPath), currentShareNavigator())
  const idleLabel = idleLabelOverride !== undefined
    ? idleLabelOverride
    : mode === 'download'
      ? t('fileActionDownload')
      : mode === 'share'
        ? t('fileActionShare')
        : shareAvailable ? t('fileActionShare') : t('fileActionDownload')
  const label = phase === 'busy'
    ? t('fileActionBusy')
    : phase === 'ready'
      ? t('fileActionShareReady')
      : phase === 'error'
        ? `${t('fileActionFailed')}${failure === undefined ? '' : ` (${failure})`}`
        : idleLabel
  const className = `zr-download-action zr-file-action${compact === true ? ' zr-file-action-compact' : ''}`
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className={className}
        data-phase={phase}
        data-zr-file-action={mode}
        aria-busy={phase === 'busy'}
        aria-label={label}
        title={failure === undefined ? label : `${label} — ${failure}`}
        onClick={() => {
          void onClick()
        }}
      >
        {label}
      </button>
      {announcer}
    </>
  )
}

interface DocumentActionsProps {
  sessionId: SessionId
  t: Translate
  actions: RemoteFileActions
  absolutePath: string
  hostId?: string | undefined
}

function DocumentFileActions({ sessionId, t, actions, absolutePath, hostId }: DocumentActionsProps) {
  const [canShare, setCanShare] = useState(() => absolutePath !== ''
    && canWebShareFileName(downloadFileNameOf(absolutePath), currentShareNavigator()))
  useEffect(() => {
    let active = true
    void documentHeaderShareAvailable(actions, sessionId, absolutePath, currentShareNavigator(), hostId)
      .then((available) => {
        if (active) setCanShare(available)
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [sessionId, absolutePath, hostId, actions])
  const layout = documentActionLayoutFor(canShare, currentWindow(), currentDocument(), currentShareNavigator())
  if (layout === 'download') {
    return <FileActionButton sessionId={sessionId} t={t} actions={actions} mode="download" source="absolute" absolutePath={absolutePath} hostId={hostId} />
  }
  if (layout === 'share-save') {
    return (
      <FileActionButton
        sessionId={sessionId}
        t={t}
        actions={actions}
        mode="share"
        idleLabelOverride={t('fileActionShareOrSave')}
        source="absolute"
        absolutePath={absolutePath}
        hostId={hostId}
      />
    )
  }
  return (
    <span className="zr-file-actions" data-zr-file-actions="">
      <FileActionButton sessionId={sessionId} t={t} actions={actions} mode="share" source="absolute" absolutePath={absolutePath} hostId={hostId} />
      <FileActionButton sessionId={sessionId} t={t} actions={actions} mode="download" source="absolute" absolutePath={absolutePath} hostId={hostId} />
    </span>
  )
}

export interface DeliverableDownloadProps
  extends PropsRuntime<'deliverables.file.actions'>, PropsLocale<typeof NS>, FileActionInjected {}

/** Compact smart action on a produced-file card. */
export function DeliverableDownload({ sessionId, t, fileActions, saveFile, actionUrl }: DeliverableDownloadProps) {
  const actions = resolveActions(fileActions, saveFile)
  if (!fileSlotOpen(sessionId) || actions === undefined) return null
  return <FileActionButton sessionId={sessionId} t={t} actions={actions} mode="smart" source="card" ownerKey={actionUrl} compact />
}

export interface ReviewFileDownloadProps
  extends PropsRuntime<'deliverables.review.file.actions'>, PropsLocale<typeof NS>, FileActionInjected {}

/** Compact smart action in the changed-file review tab. */
export function ReviewFileDownload({ sessionId, t, fileActions, saveFile, actionUrl }: ReviewFileDownloadProps) {
  const actions = resolveActions(fileActions, saveFile)
  if (!fileSlotOpen(sessionId) || actions === undefined) return null
  return <FileActionButton sessionId={sessionId} t={t} actions={actions} mode="smart" source="review" actionUrl={actionUrl} ownerKey={actionUrl} compact />
}

export interface DocumentDownloadProps
  extends PropsRuntime<'sidebar.right.tab.document.actions'>, PropsLocale<typeof NS>, FileActionInjected {}

/** Share + Download (or Download alone) on the document preview header. */
export function DocumentDownload({ sessionId, t, fileActions, saveFile, absolutePath, hostId }: DocumentDownloadProps) {
  const actions = resolveActions(fileActions, saveFile)
  if (!fileSlotOpen(sessionId) || actions === undefined) return null
  return <DocumentFileActions sessionId={sessionId} t={t} actions={actions} absolutePath={absolutePath} hostId={hostId} />
}

export interface DocumentUnpreviewableDownloadProps
  extends PropsRuntime<'sidebar.right.tab.document.unpreviewable'>, PropsLocale<typeof NS>, FileActionInjected {}

/** Share + Download (or Download alone) in the unpreviewable document empty state. */
export function DocumentUnpreviewableDownload({ sessionId, t, fileActions, saveFile, absolutePath, hostId }: DocumentUnpreviewableDownloadProps) {
  const actions = resolveActions(fileActions, saveFile)
  if (!fileSlotOpen(sessionId) || actions === undefined) return null
  return <DocumentFileActions sessionId={sessionId} t={t} actions={actions} absolutePath={absolutePath} hostId={hostId} />
}
