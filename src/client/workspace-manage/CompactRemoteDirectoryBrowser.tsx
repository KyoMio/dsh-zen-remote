import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { ModalDialog } from '../a11y/ModalDialog.tsx'
import type { MobileNavKey } from '../locales.ts'
import type { DirectoryListing } from '../../client-data/workspace-manage.ts'

export interface DirectoryBrowserDialogProps {
  readonly open: boolean
  readonly title?: string | undefined
  readonly busy: boolean
  readonly listDirectory: (path: string | undefined, signal?: AbortSignal) => Promise<DirectoryListing>
  readonly createDirectory?: ((parentPath: string, name: string) => Promise<string>) | undefined
  readonly onOpen: (path: string) => void
  readonly onClose: () => void
}

export type WorkspaceManageTranslator = (
  key: MobileNavKey,
  params?: Record<string, string | number>,
) => string

export interface CompactRemoteDirectoryBrowserProps extends DirectoryBrowserDialogProps {
  readonly t: WorkspaceManageTranslator
  readonly isLocal?: boolean | undefined
}

function readRpcErrorMessage(error: unknown): string {
  if (error !== null && typeof error === 'object') {
    const rpcErr = (error as { rpcError?: unknown }).rpcError
    if (rpcErr !== null && typeof rpcErr === 'object') {
      const msg = (rpcErr as { message?: unknown }).message
      if (typeof msg === 'string' && msg !== '') return msg
    }
  }
  if (error instanceof Error && error.message !== '') return error.message
  return String(error)
}

export function CompactRemoteDirectoryBrowser({
  open,
  title,
  busy,
  listDirectory,
  createDirectory,
  onOpen,
  onClose,
  t,
  isLocal = false,
}: CompactRemoteDirectoryBrowserProps): ReactNode {
  const headingId = useId()
  const seqRef = useRef(0)
  const createSeqRef = useRef(0)
  const openRef = useRef(open)
  openRef.current = open
  const abortRef = useRef<AbortController | null>(null)
  const listDirRef = useRef(listDirectory)
  listDirRef.current = listDirectory

  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const [creating, setCreating] = useState(false)
  const [mkdirError, setMkdirError] = useState<string | null>(null)

  const loadDirectory = useCallback((targetPath: string | undefined, selectAfter?: string) => {
    const seq = ++seqRef.current
    abortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    abortRef.current = controller
    setLoading(true)
    setError(null)
    void listDirRef.current(targetPath, controller?.signal).then(
      (next) => {
        if (seq !== seqRef.current || controller?.signal.aborted) return
        setListing(next)
        setSelectedPath(selectAfter ?? null)
        setPathDraft(next.path)
        setEditingPath(false)
        setLoading(false)
      },
      (err: unknown) => {
        if (seq !== seqRef.current || controller?.signal.aborted) return
        setSelectedPath(null)
        setMkdirOpen(false)
        setError(readRpcErrorMessage(err))
        setLoading(false)
      },
    )
  }, [])

  useEffect(() => {
    openRef.current = open
    if (!open) {
      seqRef.current += 1
      createSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      return
    }
    setListing(null)
    setSelectedPath(null)
    setError(null)
    setShowHidden(false)
    setEditingPath(false)
    setPathDraft('')
    setMkdirOpen(false)
    setMkdirName('')
    setCreating(false)
    setMkdirError(null)
    loadDirectory(undefined)
    return () => {
      openRef.current = false
      seqRef.current += 1
      createSeqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [open, loadDirectory])

  if (!open) return null

  const locked = busy || creating
  const visibleEntries = listing !== null
    ? listing.entries.filter((entry) => showHidden || !entry.hidden)
    : []

  const handlePathSubmit = (event: FormEvent): void => {
    event.preventDefault()
    const target = pathDraft.trim()
    if (target === '' || locked) return
    loadDirectory(target)
  }

  const canCreateFolder = createDirectory !== undefined
    && !locked
    && !loading
    && error === null
    && listing !== null
    && listing.path !== ''

  const handleCreateDirectory = (event: FormEvent): void => {
    event.preventDefault()
    if (!canCreateFolder || listing === null) return
    const name = mkdirName.trim()
    if (name === '') return
    const parentPath = listing.path
    const openSeq = seqRef.current
    const createSeq = ++createSeqRef.current
    setCreating(true)
    setMkdirError(null)
    void createDirectory(parentPath, name).then(
      (createdPath) => {
        if (!openRef.current || openSeq !== seqRef.current || createSeq !== createSeqRef.current) return
        setCreating(false)
        setMkdirOpen(false)
        setMkdirName('')
        loadDirectory(parentPath, createdPath)
      },
      (err: unknown) => {
        if (!openRef.current || openSeq !== seqRef.current || createSeq !== createSeqRef.current) return
        setCreating(false)
        setMkdirError(readRpcErrorMessage(err))
      },
    )
  }

  const effectiveTarget = selectedPath ?? (listing?.path ?? '')
  const canConfirm = !locked && !loading && listing !== null && error === null && effectiveTarget !== ''

  return (
    <ModalDialog
      aria-labelledby={headingId}
      onClose={onClose}
      closeDisabled={locked}
      backdropProps={{ 'data-zen-remote': 'compact-dir-browser-backdrop' }}
      dialogProps={{ 'data-zen-remote': 'compact-dir-browser' }}
    >
      <div className="zr-dir-head">
        <h2 id={headingId} className="zr-dir-title">
          {title ?? t(isLocal ? 'wsManage.localDirBrowserTitle' : 'wsManage.dirBrowserTitle')}
        </h2>
        <button
          type="button"
          className="zr-dir-close"
          aria-label={t('wsManage.close')}
          disabled={locked}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <div className="zr-dir-nav">
        {editingPath ? (
          <form className="zr-dir-pathForm" onSubmit={handlePathSubmit}>
            <input
              type="text"
              className="zr-dir-input"
              value={pathDraft}
              placeholder={t(isLocal ? 'wsManage.localDirPathPlaceholder' : 'wsManage.dirPathPlaceholder')}
              aria-label={t(isLocal ? 'wsManage.localDirPathPlaceholder' : 'wsManage.dirPathPlaceholder')}
              disabled={locked}
              onChange={(e) => setPathDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation()
                  setEditingPath(false)
                  setPathDraft(listing?.path ?? '')
                }
              }}
            />
            <button type="submit" className="zr-dir-btn" disabled={locked || pathDraft.trim() === ''}>
              {t('wsManage.dirGo')}
            </button>
          </form>
        ) : (
          <>
            <nav className="zr-dir-crumbs" aria-label={t(isLocal ? 'wsManage.localPathLabel' : 'wsManage.folderLabel')}>
              {listing?.crumbs.map((crumb, idx) => {
                const isHome = listing.home !== '' && crumb.path === listing.home
                const label = isHome ? t('wsManage.dirHome') : crumb.name
                return (
                  <Fragment key={crumb.path}>
                    {idx > 0 ? <span className="zr-dir-sep" aria-hidden="true">/</span> : null}
                    <button
                      type="button"
                      className="zr-dir-crumb"
                      title={crumb.path}
                      disabled={locked}
                      onClick={() => loadDirectory(crumb.path)}
                    >
                      {label}
                    </button>
                  </Fragment>
                )
              })}
            </nav>
            <button
              type="button"
              className="zr-dir-btn"
              disabled={locked}
              onClick={() => {
                setPathDraft(listing?.path ?? '')
                setEditingPath(true)
              }}
            >
              {t('wsManage.dirEditPath')}
            </button>
          </>
        )}
      </div>

      <div className="zr-dir-body">
        {error !== null ? (
          <p className="zr-dir-notice" data-tone="error" role="alert">
            {error}
          </p>
        ) : null}
        {loading ? (
          <p className="zr-dir-notice" role="status">{t('wsManage.dirLoading')}</p>
        ) : null}
        {!loading && listing !== null && visibleEntries.length === 0 && error === null ? (
          <p className="zr-dir-notice">{t('wsManage.dirEmpty')}</p>
        ) : null}
        {!loading && visibleEntries.length > 0 ? (
          <ul className="zr-dir-list" role="listbox" aria-label={t(isLocal ? 'wsManage.localPathLabel' : 'wsManage.folderLabel')}>
            {visibleEntries.map((entry) => {
              const selected = selectedPath === entry.path
              return (
                <li
                  key={entry.path}
                  className="zr-dir-entry"
                  data-selected={selected ? 'true' : 'false'}
                  role="option"
                  aria-selected={selected}
                >
                  <button
                    type="button"
                    className="zr-dir-entryMain"
                    title={entry.path}
                    disabled={locked}
                    onClick={() => setSelectedPath(entry.path)}
                    onDoubleClick={() => loadDirectory(entry.path)}
                  >
                    <span className="zr-dir-entryName">{entry.name}</span>
                  </button>
                  <button
                    type="button"
                    className="zr-dir-entryEnter"
                    aria-label={t('wsManage.dirEnterFolder', { name: entry.name })}
                    title={t('wsManage.dirEnterFolder', { name: entry.name })}
                    disabled={locked}
                    onClick={() => loadDirectory(entry.path)}
                  >
                    ›
                  </button>
                </li>
              )
            })}
          </ul>
        ) : null}
        {listing?.truncated ? (
          <p className="zr-dir-notice" data-tone="warn">{t('wsManage.dirTruncated')}</p>
        ) : null}
      </div>

      {createDirectory !== undefined && listing !== null && mkdirOpen ? (
        <form className="zr-dir-mkdir" onSubmit={handleCreateDirectory}>
          <div className="zr-dir-mkdirRow">
            <input
              type="text"
              className="zr-dir-input"
              value={mkdirName}
              placeholder={t('wsManage.dirNewFolderPlaceholder')}
              aria-label={t('wsManage.dirNewFolderPlaceholder')}
              disabled={locked || loading || listing.path === ''}
              onChange={(e) => setMkdirName(e.target.value)}
            />
            <button
              type="submit"
              className="zr-dir-btn"
              data-variant="primary"
              disabled={!canCreateFolder || mkdirName.trim() === ''}
            >
              {creating ? t('wsManage.dirCreatingFolder') : t('wsManage.dirCreateFolder')}
            </button>
          </div>
          {mkdirError !== null ? (
            <p className="zr-dir-notice" data-tone="error" role="alert">
              {mkdirError}
            </p>
          ) : null}
        </form>
      ) : null}

      <div className="zr-dir-foot">
        <div className="zr-dir-footLeft">
          {createDirectory !== undefined && listing !== null ? (
            <button
              type="button"
              className="zr-dir-btn"
              disabled={!canCreateFolder}
              onClick={() => {
                setMkdirOpen((prev) => !prev)
                setMkdirError(null)
              }}
            >
              {t('wsManage.dirNewFolder')}
            </button>
          ) : null}
          <label className="zr-dir-toggle">
            <input
              type="checkbox"
              checked={showHidden}
              disabled={locked}
              onChange={(e) => {
                const nextShow = e.target.checked
                setShowHidden(nextShow)
                if (!nextShow && selectedPath !== null && listing !== null) {
                  const selectedEntry = listing.entries.find((entry) => entry.path === selectedPath)
                  if (selectedEntry?.hidden) {
                    setSelectedPath(null)
                  }
                }
              }}
            />
            <span>{t('wsManage.dirShowHidden')}</span>
          </label>
        </div>
        <button type="button" className="zr-dir-btn" disabled={locked} onClick={onClose}>
          {t('wsManage.cancel')}
        </button>
        <button
          type="button"
          className="zr-dir-btn"
          data-variant="primary"
          disabled={!canConfirm}
          onClick={() => {
            if (canConfirm && effectiveTarget !== '') onOpen(effectiveTarget)
          }}
        >
          {t('wsManage.dirOpen')}
        </button>
      </div>
    </ModalDialog>
  )
}
