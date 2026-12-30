/**
 * Title-row remote CONNECTION icon for the sub-client (T34) — one
 * `conversation.session.header.actions` entry beside the T33b share icon,
 * drawn entirely off the shared remote-status store: lit (brand colour) =
 * the relay is online, grey = the link is down (offline / connecting /
 * incompatible), dim grey = `revoked` / `unpaired` — states of their own
 * (T34-fix): the hover and the click say the precise word, never
 * "reconnecting", because neither recovers without a user action — and
 * yellow = online but the interface fingerprints differ. The native `title`
 * carries the hover prompt; clicking closes the session's remote access from
 * THIS machine behind a `window.confirm` (the backend forwards it to the
 * server as an unshare with reason `client`). While the link is not serving
 * the click only explains itself — there is nothing to reach.
 *
 * Renders NOTHING on a local session (the id is not a virtual id), so the
 * two roles' icons never appear at once, and nothing before the store's
 * first answered GET. A local session also never SUBSCRIBES
 * (subscribeIfVirtual): the subscription is what keeps the store polling,
 * so a page showing only local sessions never sends a remote-status
 * request.
 *
 * On the phone shell no rule of its own is needed: the mobile stylesheet
 * blanket-hides every `conversation.session.header.actions` entry that is
 * not the phone header's own (styles/header.css.ts), so this icon is a
 * desktop(-browser) surface, exactly like the T33b share icon beside it.
 */

import { useCallback, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { describeRemoteStatus, subscribeIfVirtual } from '../client-data/remote-status.ts'
import type { RemoteStatusStore } from '../client-data/remote-status.ts'
import { isVirtual } from '../virtual-id.js'
import { NS } from './locales.ts'
import { alertDialog, confirmDialog } from './ConfirmDialog.tsx'
import { RemoteBadgeIcon } from './RemoteBadgeIcon.tsx'
import type { RemoteBadgeShape } from './RemoteBadgeIcon.tsx'

export function statusBadgeFor(state: string): RemoteBadgeShape {
  if (state === 'online') return 'dot'
  if (state === 'mismatch') return 'warning'
  return 'slash'
}

export interface RemoteStatusIconProps extends PropsRuntime<'conversation.session.header.actions'>, PropsLocale<typeof NS> {
  status: RemoteStatusStore
}

export function RemoteStatusIcon({ sessionId, status, t }: RemoteStatusIconProps) {
  const snap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeIfVirtual(status, sessionId, onStoreChange),
      [status, sessionId],
    ),
    () => status.getSnapshot(),
  )
  if (!isVirtual(sessionId) || !snap.ready) return null
  // MS-6: the session's virtual id picks its OWN server's entry — with
  // several servers paired, A online and B offline light and grey their own
  // sessions independently.
  const description = describeRemoteStatus(snap.view, t, sessionId)
  const close = (): void => {
    if (description.state === 'offline') {
      void alertDialog({
        title: t('infoRemoteAccess'),
        body: t(snap.view?.peerMode ? 'remoteStatusPeerOfflineClick' : 'remoteStatusOfflineClick'),
        confirmLabel: t('confirmDialog.ok'),
      })
      return
    }
    if (description.state === 'revoked' || description.state === 'unpaired') {
      void alertDialog({
        title: t('infoRemoteAccess'),
        body: description.hoverText,
        confirmLabel: t('confirmDialog.ok'),
      })
      return
    }
    void confirmDialog({
      title: t('shareRemoteOff'),
      body: t('remoteStatusUnshareConfirm'),
      confirmLabel: t('shareRemoteOff'),
      cancelLabel: t('confirmDialog.cancel'),
      tone: 'danger',
    }).then((confirmed) => {
      if (!confirmed) return
      void status.unshare(sessionId).then((outcome) => {
        if (outcome.ok) return
        void alertDialog({
          title: t('confirmDialog.noticeTitle'),
          body: outcome.code === undefined
            ? t('remoteStatusUnshareFail')
            : t('remoteStatusUnshareFailCode', { code: outcome.code }),
          confirmLabel: t('confirmDialog.ok'),
        })
      })
    })
  }
  return (
    <button
      type="button"
      className="zr-remote-status"
      data-zen-remote="remote-status"
      data-state={description.state}
      title={description.hoverText}
      aria-label={description.hoverText}
      onClick={close}
    >
      <RemoteBadgeIcon badge={statusBadgeFor(description.state)} size={16} />
    </button>
  )
}
