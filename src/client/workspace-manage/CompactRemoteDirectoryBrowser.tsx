import { Fragment, useCallback, useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react'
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

function isElementDisabled(element: HTMLElement): boolean {
  const maybeDisabled = element as HTMLElement & { disabled?: unknown }
  if (maybeDisabled.disabled === true) return true
  if (typeof element.hasAttribute === 'function' && element.hasAttribute('disabled')) return true
  return false
}

function safeFocus(element: HTMLElement | null | undefined): boolean {
  if (element === null || element === undefined || typeof element.focus !== 'function') return false
  if (isElementDisabled(element)) return false
  element.focus()
  return true
}

function isElementInside(container: HTMLElement | null | undefined, target: unknown): boolean {
  if (container === null || container === undefined || target === null || target === undefined) return false
  if (container === target) return true
  if (typeof container.contains === 'function') {
    return container.contains(target as Node)
  }
  return false
}

function getEntryKey(entry: { readonly name: string; readonly path: string }): string {
  return `${entry.name}\0${entry.path}`
}

interface LoadDirectoryOptions {
  readonly selectAfter?: { readonly path: string; readonly name?: string } | undefined
  readonly fromPathEdit?: boolean | undefined
  readonly exitPathEdit?: boolean | undefined
}

function isFocusOnBodyOrOutsideDialog(bodyEl: HTMLElement | null): {
  readonly focusOnContainer: boolean
  readonly focusOutsideDialog: boolean
  readonly focusOnBody: boolean
} {
  const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
  const dialogEl =
    bodyEl !== null && typeof bodyEl.closest === 'function'
      ? bodyEl.closest<HTMLElement>('[role="dialog"]')
      : (bodyEl?.parentElement ?? null)
  const docBody = typeof document !== 'undefined' ? document.body : null
  const focusOnBody = bodyEl !== null && activeEl === bodyEl
  const focusOnDialog = dialogEl !== null && activeEl === dialogEl
  const focusOnContainer = focusOnBody || focusOnDialog
  const focusOutsideDialog =
    activeEl === null
    || activeEl === docBody
    || (dialogEl !== null && !isElementInside(dialogEl, activeEl))
  return { focusOnContainer, focusOutsideDialog, focusOnBody }
}

function isImeComposing(event: ReactKeyboardEvent<HTMLElement>): boolean {
  const native = event.nativeEvent as { isComposing?: boolean; keyCode?: number } | undefined
  return native?.isComposing === true || event.keyCode === 229 || native?.keyCode === 229
}

function stopEscapePropagation(event: ReactKeyboardEvent<HTMLElement>): void {
  if (typeof event.stopPropagation === 'function') event.stopPropagation()
  const native = event.nativeEvent as { stopPropagation?: () => void } | undefined
  if (native !== undefined && typeof native.stopPropagation === 'function') {
    native.stopPropagation()
  }
}

function stopEscapeEvent(event: ReactKeyboardEvent<HTMLElement>): void {
  if (typeof event.preventDefault === 'function') event.preventDefault()
  stopEscapePropagation(event)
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

  const bodyRef = useRef<HTMLDivElement | null>(null)
  const pathInputRef = useRef<HTMLInputElement | null>(null)
  const editPathBtnRef = useRef<HTMLButtonElement | null>(null)
  const mkdirInputRef = useRef<HTMLInputElement | null>(null)
  const mkdirTriggerRef = useRef<HTMLButtonElement | null>(null)
  const entryMainRefs = useRef<Map<string, HTMLButtonElement>>(new Map())

  const prevMkdirOpenRef = useRef(false)
  const prevEditingPathRef = useRef(false)
  const restoreEditPathFocusRef = useRef(false)
  const pathEditSeqRef = useRef(0)
  const editingPathRef = useRef(false)
  const inFlightPathJumpRef = useRef(false)
  const prevCreatingRef = useRef(false)
  const lastHandledLoadDoneSeqRef = useRef(0)

  const [listing, setListing] = useState<DirectoryListing | null>(null)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [activeKey, setActiveKey] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadDoneSeq, setLoadDoneSeq] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const [editingPath, setEditingPath] = useState(false)
  const [pathDraft, setPathDraft] = useState('')
  const [mkdirOpen, setMkdirOpen] = useState(false)
  const [mkdirName, setMkdirName] = useState('')
  const [creating, setCreating] = useState(false)
  const [mkdirError, setMkdirError] = useState<string | null>(null)

  const visibleEntries = listing !== null
    ? listing.entries.filter((entry) => showHidden || !entry.hidden)
    : []

  const effectiveActiveIndex = (() => {
    if (visibleEntries.length === 0) return -1
    if (activeKey !== null) {
      const idx = visibleEntries.findIndex((entry) => getEntryKey(entry) === activeKey)
      if (idx !== -1) return idx
    }
    if (selectedKey !== null) {
      const idx = visibleEntries.findIndex((entry) => getEntryKey(entry) === selectedKey)
      if (idx !== -1) return idx
    }
    return 0
  })()

  const loadDirectory = useCallback((targetPath: string | undefined, options?: LoadDirectoryOptions) => {
    const seq = ++seqRef.current
    const startedEditSeq = pathEditSeqRef.current
    const fromPathEdit = options?.fromPathEdit === true
    const exitPathEdit = options?.exitPathEdit === true
    const selectAfter = options?.selectAfter
    abortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    abortRef.current = controller
    inFlightPathJumpRef.current = fromPathEdit
    const activeEl = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null
    if (isElementInside(bodyRef.current, activeEl)) {
      safeFocus(bodyRef.current)
    }
    setLoading(true)
    setError(null)
    void listDirRef.current(targetPath, controller?.signal).then(
      (next) => {
        if (seq !== seqRef.current || controller?.signal.aborted) return
        inFlightPathJumpRef.current = false
        const matchedEntry = selectAfter !== undefined
          ? (selectAfter.name !== undefined
              ? next.entries.find((entry) => entry.name === selectAfter.name && entry.path === selectAfter.path)
              : undefined)
            ?? next.entries.find((entry) => entry.path === selectAfter.path)
          : undefined
        const matchedKey = matchedEntry !== undefined ? getEntryKey(matchedEntry) : null
        setListing(next)
        if (matchedEntry?.hidden) {
          setShowHidden(true)
        }
        setSelectedKey(matchedKey)
        setActiveKey(matchedKey)
        const belongsToEditSession = startedEditSeq === pathEditSeqRef.current
        const shouldSyncPathEdit = (fromPathEdit || exitPathEdit) && belongsToEditSession
        if (!editingPathRef.current || shouldSyncPathEdit) {
          setPathDraft(next.path)
          if (shouldSyncPathEdit) {
            editingPathRef.current = false
            setEditingPath(false)
          }
        }
        setLoading(false)
        setLoadDoneSeq((n) => n + 1)
      },
      (err: unknown) => {
        if (seq !== seqRef.current || controller?.signal.aborted) return
        inFlightPathJumpRef.current = false
        setSelectedKey(null)
        setActiveKey(null)
        setMkdirOpen(false)
        setError(readRpcErrorMessage(err))
        setLoading(false)
        setLoadDoneSeq((n) => n + 1)
      },
    )
  }, [])

  useEffect(() => {
    openRef.current = open
    if (!open) {
      seqRef.current += 1
      createSeqRef.current += 1
      pathEditSeqRef.current += 1
      editingPathRef.current = false
      inFlightPathJumpRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
      prevMkdirOpenRef.current = false
      prevEditingPathRef.current = false
      restoreEditPathFocusRef.current = false
      prevCreatingRef.current = false
      return
    }
    setListing(null)
    setSelectedKey(null)
    setActiveKey(null)
    setError(null)
    setShowHidden(false)
    setEditingPath(false)
    setPathDraft('')
    setMkdirOpen(false)
    setMkdirName('')
    setCreating(false)
    setMkdirError(null)
    pathEditSeqRef.current += 1
    editingPathRef.current = false
    inFlightPathJumpRef.current = false
    prevMkdirOpenRef.current = false
    prevEditingPathRef.current = false
    restoreEditPathFocusRef.current = false
    prevCreatingRef.current = false
    loadDirectory(undefined)
    return () => {
      openRef.current = false
      seqRef.current += 1
      createSeqRef.current += 1
      pathEditSeqRef.current += 1
      editingPathRef.current = false
      inFlightPathJumpRef.current = false
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [open, loadDirectory])

  useEffect(() => {
    const wasOpen = prevMkdirOpenRef.current
    prevMkdirOpenRef.current = mkdirOpen
    if (!wasOpen && mkdirOpen) {
      if (!safeFocus(mkdirInputRef.current)) {
        safeFocus(bodyRef.current)
      }
    }
  }, [mkdirOpen])

  useEffect(() => {
    const wasEditing = prevEditingPathRef.current
    prevEditingPathRef.current = editingPath
    if (!wasEditing && editingPath) {
      if (!safeFocus(pathInputRef.current)) {
        safeFocus(bodyRef.current)
      }
    } else if (wasEditing && !editingPath && restoreEditPathFocusRef.current) {
      restoreEditPathFocusRef.current = false
      if (!safeFocus(editPathBtnRef.current)) {
        safeFocus(bodyRef.current)
      }
    }
  }, [editingPath])

  useEffect(() => {
    const wasCreating = prevCreatingRef.current
    prevCreatingRef.current = creating
    if (!open || !wasCreating || creating || !mkdirOpen) return
    const bodyEl = bodyRef.current
    const { focusOnContainer, focusOutsideDialog } = isFocusOnBodyOrOutsideDialog(bodyEl)
    if (!focusOnContainer && !focusOutsideDialog) return
    if (!safeFocus(mkdirInputRef.current)) {
      safeFocus(bodyEl)
    }
  }, [open, creating, mkdirOpen])

  useEffect(() => {
    if (!open || loading || loadDoneSeq === lastHandledLoadDoneSeqRef.current) return
    lastHandledLoadDoneSeqRef.current = loadDoneSeq
    const bodyEl = bodyRef.current
    const { focusOnContainer, focusOutsideDialog, focusOnBody } = isFocusOnBodyOrOutsideDialog(bodyEl)
    if (!focusOnContainer && !focusOutsideDialog) return

    if (visibleEntries.length > 0) {
      const selectedTarget = selectedKey !== null ? entryMainRefs.current.get(selectedKey) : undefined
      const firstEntry = visibleEntries[0]
      const fallbackTarget = firstEntry !== undefined ? entryMainRefs.current.get(getEntryKey(firstEntry)) : undefined
      const focused = safeFocus(selectedTarget) || safeFocus(fallbackTarget)
      if (!focused) {
        safeFocus(bodyEl)
      }
    } else if (!focusOnBody) {
      safeFocus(bodyEl)
    }
  }, [open, loading, loadDoneSeq, listing, selectedKey, showHidden])

  if (!open) return null

  const locked = busy || creating

  const closeMkdirAndRestoreFocus = (): void => {
    setMkdirOpen(false)
    setMkdirError(null)
    if (!safeFocus(mkdirTriggerRef.current)) {
      safeFocus(bodyRef.current)
    }
  }

  const closePathEditAndRestoreFocus = (): void => {
    pathEditSeqRef.current += 1
    editingPathRef.current = false
    if (inFlightPathJumpRef.current) {
      inFlightPathJumpRef.current = false
      seqRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      setLoading(false)
    }
    restoreEditPathFocusRef.current = true
    setEditingPath(false)
    setPathDraft(listing?.path ?? '')
  }

  const handleDialogEscape = (): void => {
    if (locked) return
    if (mkdirOpen) {
      closeMkdirAndRestoreFocus()
      return
    }
    if (editingPath) {
      closePathEditAndRestoreFocus()
      return
    }
    onClose()
  }

  const handlePathKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape') return
    if (isImeComposing(event)) {
      stopEscapePropagation(event)
      return
    }
    stopEscapeEvent(event)
    if (locked) return
    closePathEditAndRestoreFocus()
  }

  const handleMkdirKeyDown = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape') return
    if (isImeComposing(event)) {
      stopEscapePropagation(event)
      return
    }
    stopEscapeEvent(event)
    if (locked) return
    closeMkdirAndRestoreFocus()
  }

  const handleEntryKeyDown = (
    event: ReactKeyboardEvent<HTMLElement>,
    index: number,
    entryPath: string,
  ): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    if (visibleEntries.length === 0) return
    let nextIndex: number | null = null
    if (event.key === 'ArrowDown') {
      nextIndex = Math.min(index + 1, visibleEntries.length - 1)
    } else if (event.key === 'ArrowUp') {
      nextIndex = Math.max(index - 1, 0)
    } else if (event.key === 'Home') {
      nextIndex = 0
    } else if (event.key === 'End') {
      nextIndex = visibleEntries.length - 1
    } else if (event.key === 'ArrowRight') {
      if (typeof event.preventDefault === 'function') event.preventDefault()
      if (!locked) loadDirectory(entryPath, { exitPathEdit: true })
      return
    }
    if (nextIndex === null) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    const targetEntry = visibleEntries[nextIndex]
    if (targetEntry === undefined) return
    const targetKey = getEntryKey(targetEntry)
    setActiveKey(targetKey)
    safeFocus(entryMainRefs.current.get(targetKey))
  }

  const handlePathSubmit = (event: FormEvent): void => {
    event.preventDefault()
    const target = pathDraft.trim()
    if (target === '' || locked) return
    loadDirectory(target, { fromPathEdit: true })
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
        loadDirectory(parentPath, { selectAfter: { path: createdPath, name } })
      },
      (err: unknown) => {
        if (!openRef.current || openSeq !== seqRef.current || createSeq !== createSeqRef.current) return
        setCreating(false)
        setMkdirError(readRpcErrorMessage(err))
      },
    )
  }

  const selectedEntry = selectedKey !== null && listing !== null
    ? listing.entries.find((entry) => getEntryKey(entry) === selectedKey) ?? null
    : null
  const effectiveTarget = selectedEntry?.path ?? (listing?.path ?? '')
  const canConfirm = !locked && !loading && listing !== null && error === null && effectiveTarget !== ''

  return (
    <ModalDialog
      aria-labelledby={headingId}
      onClose={onClose}
      onEscape={handleDialogEscape}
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
          <form
            className="zr-dir-pathForm"
            onSubmit={handlePathSubmit}
            onKeyDown={handlePathKeyDown}
          >
            <input
              ref={pathInputRef}
              type="text"
              className="zr-dir-input"
              value={pathDraft}
              placeholder={t(isLocal ? 'wsManage.localDirPathPlaceholder' : 'wsManage.dirPathPlaceholder')}
              aria-label={t(isLocal ? 'wsManage.localDirPathPlaceholder' : 'wsManage.dirPathPlaceholder')}
              disabled={locked}
              onChange={(e) => {
                pathEditSeqRef.current += 1
                setPathDraft(e.target.value)
              }}
              onKeyDown={handlePathKeyDown}
            />
            <button type="submit" className="zr-dir-btn" disabled={locked || pathDraft.trim() === ''}>
              {t('wsManage.dirGo')}
            </button>
            <button
              type="button"
              className="zr-dir-btn"
              disabled={locked}
              onClick={closePathEditAndRestoreFocus}
            >
              {t('wsManage.cancel')}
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
              ref={editPathBtnRef}
              type="button"
              className="zr-dir-btn"
              disabled={locked}
              onClick={() => {
                pathEditSeqRef.current += 1
                editingPathRef.current = true
                setPathDraft(listing?.path ?? '')
                setEditingPath(true)
              }}
            >
              {t('wsManage.dirEditPath')}
            </button>
          </>
        )}
      </div>

      <div ref={bodyRef} className="zr-dir-body" tabIndex={-1}>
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
          <ul className="zr-dir-list" role="list" aria-label={t(isLocal ? 'wsManage.localPathLabel' : 'wsManage.folderLabel')}>
            {visibleEntries.map((entry, idx) => {
              const entryKey = getEntryKey(entry)
              const selected = selectedKey === entryKey
              const rowTabIndex = idx === effectiveActiveIndex ? 0 : -1
              return (
                <li
                  key={entryKey}
                  className="zr-dir-entry"
                  data-selected={selected ? 'true' : 'false'}
                >
                  <button
                    ref={(el) => {
                      if (el !== null) entryMainRefs.current.set(entryKey, el)
                      else entryMainRefs.current.delete(entryKey)
                    }}
                    type="button"
                    className="zr-dir-entryMain"
                    title={entry.path}
                    aria-pressed={selected}
                    tabIndex={rowTabIndex}
                    disabled={locked}
                    onFocus={() => setActiveKey(entryKey)}
                    onClick={() => {
                      setSelectedKey(entryKey)
                      setActiveKey(entryKey)
                    }}
                    onDoubleClick={() => loadDirectory(entry.path, { exitPathEdit: true })}
                    onKeyDown={(e) => handleEntryKeyDown(e, idx, entry.path)}
                  >
                    <span className="zr-dir-entryName">{entry.name}</span>
                  </button>
                  <button
                    type="button"
                    className="zr-dir-entryEnter"
                    aria-label={t('wsManage.dirEnterFolder', { name: entry.name })}
                    title={t('wsManage.dirEnterFolder', { name: entry.name })}
                    tabIndex={rowTabIndex}
                    disabled={locked}
                    onFocus={() => setActiveKey(entryKey)}
                    onClick={() => loadDirectory(entry.path, { exitPathEdit: true })}
                    onKeyDown={(e) => handleEntryKeyDown(e, idx, entry.path)}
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
        <form
          className="zr-dir-mkdir"
          onSubmit={handleCreateDirectory}
          onKeyDown={handleMkdirKeyDown}
        >
          <div className="zr-dir-mkdirRow">
            <input
              ref={mkdirInputRef}
              type="text"
              className="zr-dir-input"
              value={mkdirName}
              placeholder={t('wsManage.dirNewFolderPlaceholder')}
              aria-label={t('wsManage.dirNewFolderPlaceholder')}
              disabled={locked || loading || listing.path === ''}
              onChange={(e) => setMkdirName(e.target.value)}
              onKeyDown={handleMkdirKeyDown}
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
              ref={mkdirTriggerRef}
              type="button"
              className="zr-dir-btn"
              aria-expanded={mkdirOpen}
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
                if (!nextShow && selectedKey !== null && listing !== null) {
                  const selected = listing.entries.find((entry) => getEntryKey(entry) === selectedKey)
                  if (selected?.hidden) {
                    setSelectedKey(null)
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
