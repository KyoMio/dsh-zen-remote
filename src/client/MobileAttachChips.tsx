import { useEffect } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { IconCloseFillRegular, IconPaperclipOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import { NS } from './locales.ts'
import {
  draftWithoutMention,
  leafOf,
  mentionsIn,
  middleEllipsis,
  originalNameFor,
  releaseThumbnailsExcept,
  thumbnailFor,
} from './attach-upload.ts'

/** Full props for the attachment preview row. */
export type MobileAttachChipsProps =
  & PropsRuntime<'conversation.input.dock'>
  & PropsLocale<typeof NS>

export function MobileAttachChips({ t, useInput, inputActions }: MobileAttachChipsProps) {
  const draft = useInput((state) => state.draft)

  useEffect(() => {
    releaseThumbnailsExcept(mentionsIn(draft))
  }, [draft])

  const attachments = mentionsIn(draft)
  if (attachments.length === 0) return null

  return (
    <div data-mobile-nav="attach-chips">
      {attachments.map((relPath) => {
        const name = originalNameFor(relPath) ?? leafOf(relPath)
        const preview = thumbnailFor(relPath)
        return (
          <span
            key={relPath}
            data-mobile-nav="attach-chip"
            data-kind={preview === undefined ? 'file' : 'image'}
            title={name}
          >
            <span data-mobile-nav="attach-chip-art">
              <IconPaperclipOutlineRegular size={16} />
              {preview === undefined ? null : <img src={preview} alt="" />}
            </span>
            {preview === undefined ? <span data-mobile-nav="attach-chip-name">{middleEllipsis(name)}</span> : null}
            <button
              type="button"
              data-mobile-nav="attach-chip-remove"
              aria-label={t('attachRemove', { name })}
              // Removal stays on setDraft even where the host has appendDraft
              // (DSH 0.2.1-rc.3+): append can only add text, and the public
              // inputActions face has no span-replace verb, so lifting one
              // token out still means writing the whole next draft.
              onClick={() => inputActions.setDraft(draftWithoutMention(draft, relPath))}
            >
              <IconCloseFillRegular size={14} />
            </button>
          </span>
        )
      })}
    </div>
  )
}
