import { useEffect, useRef, useState } from 'react'
import type { ChangeEvent } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconPaperclipOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SessionId } from './compat/types.ts'
import { NS } from './locales.ts'
import { NoticeIcon } from './notifications/NoticeIcon.tsx'
import {
  appendDraftOf,
  parseUploadResponse,
  rememberOriginalName,
  rememberThumbnail,
  uploadErrorSummary,
  uploadUrl,
  writeMention,
} from './attach-upload.ts'

export type MobileAttachButtonProps =
  & PropsRuntime<'conversation.input.left'>
  & PropsLocale<typeof NS>

/**
 * Locate the enclosing composer's host file input (`input[type="file"]` under
 * `_tools`). Continuable subagents restrict attachments to inline images via
 * this host input rather than `.dsh-uploads/` file mentions.
 * @param anchor - element inside `[data-slot="conversation.composer.bar"]`.
 * @returns the host file input, or null when absent.
 */
export function findHostFileInput(anchor: Element | null): HTMLInputElement | null {
  return (
    anchor
      ?.closest('[data-slot="conversation.composer.bar"]')
      ?.querySelector<HTMLInputElement>('[class$="_tools"] > input[type="file"]') ?? null
  )
}

async function uploadFile(sessionId: SessionId, file: File): Promise<string> {
  const response = await fetch(uploadUrl(sessionId, file.name), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': file.type === '' ? 'application/octet-stream' : file.type },
    body: file,
  })
  return parseUploadResponse(response)
}

/**
 * Composer attachment button (S7).
 *
 * Renders into `conversation.input.left`, which CSS orders to the leftmost
 * seat of the phone composer's bottom row (and hides at >= 768px, where the
 * official picker on the host machine is the right answer). Tapping it opens
 * the CLIENT's picker — no `accept` attribute on purpose, so iOS offers the
 * full 相册 / 拍照 / 选取文件 sheet rather than one of them.
 *
 * DSH 0.1.5 gave the official tool row its own paperclip, and this button
 * used to stand down whenever that flow's hidden `<input type="file">` was
 * probed in the composer (that probe file is deleted with #31), keeping one
 * attach control per composer. DSH 0.2.x then removed the standalone
 * paperclip (the file action moved into the `+` command menu) while KEEPING
 * the hidden input, so the probe matched on every host and the phone composer
 * was left with no attach affordance at all. The phone shell now always
 * renders this button — its picker is the CLIENT's (相册 / 拍照 / 选取文件),
 * and every attachment takes the same `@.dsh-uploads/` draft-token path on
 * every DSH version. On DSH ≤ 0.1.5, which still ships the second official
 * paperclip, composer.css.ts hides it below 768px so the row keeps exactly
 * one attach control. Subagent sessions stay buttonless, mirroring the host:
 * the official InputBar disables its own file input while
 * `subagent !== null`.
 *
 * Every picked file takes the SAME path: upload to the node half, then append
 * `@.dsh-uploads/name` to the draft through the official write path — no DOM
 * value poking: `inputActions.appendDraft` where the running DSH exposes it
 * (0.2.1-rc.3+ editor runtime; keeps the user's text and inline references),
 * else `inputActions.setDraft` with the whole next draft (attach-upload.ts
 * `writeMention`). S7.1 removed the split that used
 * to send inlineable images straight into the session with `session.prompt`:
 * one behaviour for every attachment, and the user always presses send.
 * MobileAttachChips renders the preview row off those same draft tokens.
 *
 * Files upload one at a time: a phone uplink gains nothing from parallelism
 * and a serial loop keeps the mentions in pick order.
 */
export function MobileAttachButton({ t, sessionId, useInput, inputActions, useSessions }: MobileAttachButtonProps) {
  const picker = useRef<HTMLInputElement>(null)
  const probeRef = useRef<HTMLSpanElement>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<{ label: string; detail: string } | null>(null)
  const [hostPickerReady, setHostPickerReady] = useState(false)
  const [phoneViewport, setPhoneViewport] = useState(() =>
    typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia('(max-width: 767px)').matches,
  )
  const draft = useInput((state) => state.draft)
  const row = useSessions((sessions) => sessions.byId[sessionId])
  const isSubagent = row?.origin === 'subagent'
  const liveDraft = useRef(draft)
  liveDraft.current = draft

  useEffect(() => {
    if (!phoneViewport || !isSubagent) {
      setHostPickerReady(false)
      return undefined
    }
    const sync = (): void => {
      const input = findHostFileInput(probeRef.current)
      setHostPickerReady(input !== null && !input.disabled)
    }
    sync()
    const target = probeRef.current?.closest('[data-slot="conversation.composer.bar"]') ?? document.body
    const observer = new MutationObserver(sync)
    observer.observe(target, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'accept'],
    })
    return () => {
      observer.disconnect()
    }
  }, [phoneViewport, isSubagent, sessionId])

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(max-width: 767px)')
    const onChange = (event: MediaQueryListEvent): void => setPhoneViewport(event.matches)
    setPhoneViewport(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])

  if (!phoneViewport) return null

  if (isSubagent) {
    if (!hostPickerReady) {
      return <span ref={probeRef} data-mobile-nav="attach-anchor" hidden />
    }
    return (
      <>
        <span ref={probeRef} data-mobile-nav="attach-anchor" hidden />
        <button
          type="button"
          data-mobile-nav="attach"
          aria-label={t('attach')}
          title={t('attach')}
          onClick={() => {
            findHostFileInput(probeRef.current)?.click()
          }}
        >
          <IconPaperclipOutlineRegular size={16} />
        </button>
      </>
    )
  }

  const pick = async (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (files.length === 0) return

    setBusy(true)
    setError(null)
    const appends = appendDraftOf(inputActions) !== undefined
    let written = liveDraft.current
    try {
      for (const file of files) {
        const relPath = await uploadFile(sessionId, file)
        rememberThumbnail(relPath, file)
        rememberOriginalName(relPath, file.name)
        written = writeMention(inputActions, (appends || liveDraft.current === written) ? written : liveDraft.current, relPath)
      }
    } catch (cause) {
      setError({
        label: uploadErrorSummary(cause, t),
        detail: cause instanceof Error ? cause.message : String(cause),
      })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <input
        ref={picker}
        type="file"
        multiple
        data-mobile-nav="attach-picker"
        onChange={(event) => { void pick(event) }}
      />
      <div data-mobile-nav="attach-wrap">
        <button
          type="button"
          data-mobile-nav="attach"
          data-busy={busy ? '' : undefined}
          aria-label={t('attach')}
          aria-busy={busy}
          title={error?.detail ?? (busy ? t('attachBusy') : t('attach'))}
          onClick={() => {
            setError(null)
            picker.current?.click()
          }}
        >
          <IconPaperclipOutlineRegular size={16} />
        </button>
        {error === null ? null : (
          <div data-mobile-nav="attach-error" data-tone="danger" role="status">
            <NoticeIcon kind="danger" />
            <span data-mobile-nav="attach-error-text">{error.label}</span>
            <button
              type="button"
              data-mobile-nav="attach-error-dismiss"
              aria-label={t('attachErrorDismiss')}
              title={t('attachErrorDismiss')}
              onClick={() => setError(null)}
            >
              <span aria-hidden="true">✕</span>
            </button>
          </div>
        )}
      </div>
    </>
  )
}
