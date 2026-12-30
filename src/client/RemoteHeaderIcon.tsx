/**
 * Title-row remote-status icon (T33b entry 2) — one
 * `conversation.session.header.actions` entry drawn entirely off the shared
 * shares store: grey = not shared, brand colour = shared, brand colour plus
 * a green dot = a desktop client is currently viewing (`viewers > 0`). The
 * native `title` carries the hover prompt (idle time left, or the busy
 * copy); clicking toggles the share behind a `window.confirm` — the desktop
 * app is the main server, and Electron answers confirm (its missing dialog
 * method is prompt, not confirm — the settings page's confirms run there).
 * A refused action (subagent child, contentless session, anything else)
 * alerts the mapped reason (shareFailText).
 *
 * Renders NOTHING while the table has never answered, on a non-host role
 * (the registration wires the store's role from the same two-level decision
 * the settings page makes — row document first, client-config probe as the
 * fallback), and on a subagent session, which the server refuses to share
 * alone (T33b-fix: same rule as the menu item).
 *
 * On the phone shell (a non-desktop-shell viewport at or under 767px) the
 * mobile stylesheet blanket-hides every `conversation.session.header.actions`
 * entry that is not the phone header's own (styles/header.css.ts), so this
 * icon would never be seen — it does not SUBSCRIBE there either
 * (subscribeIfNotPhoneShell): the subscription is what keeps the shares
 * store polling, so the phone shell never sends the 30 s admin/shares GET
 * through the gateway. On a desktop shell the phone CSS never applies
 * (apply's gate returns before installing it), so the icon stays a live
 * surface at any window width there.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { describeShare, shareFailText, subscribeIfNotPhoneShell } from '../client-data/shares.ts'
import type { SharesStore } from '../client-data/shares.ts'
import { isVirtual } from '../virtual-id.ts'
import { isDesktopShell } from './compat/desktop.ts'
import { NS } from './locales.ts'
import { alertDialog, confirmDialog } from './ConfirmDialog.tsx'
import { RemoteBadgeIcon } from './RemoteBadgeIcon.tsx'
import type { RemoteBadgeShape } from './RemoteBadgeIcon.tsx'

export function shareBadgeFor(state: string): RemoteBadgeShape {
  if (state === 'watched') return 'dot'
  if (state === 'on') return 'check'
  return 'none'
}

export interface RemoteHeaderIconProps extends PropsRuntime<'conversation.session.header.actions'>, PropsLocale<typeof NS> {
  shares: SharesStore
}

/** The same breakpoint the phone stylesheet scopes itself to (styles/header.css.ts). */
const PHONE_QUERY = '(max-width: 767px)'

/** Live phone-shell flag. The desktop shell never carries the phone CSS, so
 * its answer is a constant false; a plain browser tracks the breakpoint so
 * a window dragged across 767px flips the subscription with it. */
function usePhoneShell(): boolean {
  const [phone, setPhone] = useState(() => !isDesktopShell() && window.matchMedia(PHONE_QUERY).matches)
  useEffect(() => {
    if (isDesktopShell()) return
    const query = window.matchMedia(PHONE_QUERY)
    const sync = (): void => { setPhone(query.matches) }
    sync()
    query.addEventListener('change', sync)
    return () => { query.removeEventListener('change', sync) }
  }, [])
  return phone
}

export function RemoteHeaderIcon({ sessionId, shares, useSessions, t }: RemoteHeaderIconProps) {
  const phoneShell = usePhoneShell()
  const virtual = isVirtual(sessionId)
  const snap = useSyncExternalStore(
    useCallback(
      (onStoreChange: () => void) => subscribeIfNotPhoneShell(shares, phoneShell || virtual, onStoreChange),
      [shares, phoneShell, virtual],
    ),
    () => shares.getSnapshot(),
  )
  const row = useSessions((sessions) => sessions.byId[sessionId])
  // Hooks stay above the gate: both subscriptions exist on every render
  // path, the button only on a host with a ready table (never on a virtual
  // zr~ remote session, which renders RemoteStatusIcon instead).
  if (virtual || !snap.ready || snap.role !== 'host' || row?.origin === 'subagent') return null
  const entry = snap.entries.find((candidate) => candidate.sessionId === sessionId)
  const description = describeShare(entry, Date.now(), t)
  const detail = description.viewerText !== undefined
    ? `${description.viewerText} · ${description.remainingText}`
    : description.remainingText
  const toggle = (): void => {
    if (entry === undefined) {
      void confirmDialog({
        title: t('shareRemoteOn'),
        body: t('shareRemoteConfirmOn'),
        confirmLabel: t('shareRemoteOn'),
        cancelLabel: t('confirmDialog.cancel'),
        tone: 'default',
      }).then((confirmed) => {
        if (!confirmed) return
        void shares.share(sessionId).then((outcome) => {
          if (!outcome.ok) {
            void alertDialog({
              title: t('confirmDialog.noticeTitle'),
              body: shareFailText(outcome, 'share', t),
              confirmLabel: t('confirmDialog.ok'),
            })
          }
        })
      })
    } else {
      void confirmDialog({
        title: t('shareRemoteOff'),
        body: t('shareRemoteConfirmOff'),
        confirmLabel: t('shareRemoteOff'),
        cancelLabel: t('confirmDialog.cancel'),
        tone: 'danger',
      }).then((confirmed) => {
        if (!confirmed) return
        void shares.unshare(sessionId).then((outcome) => {
          if (!outcome.ok) {
            void alertDialog({
              title: t('confirmDialog.noticeTitle'),
              body: shareFailText(outcome, 'unshare', t),
              confirmLabel: t('confirmDialog.ok'),
            })
          }
        })
      })
    }
  }
  return (
    <button
      type="button"
      className="zr-remote-toggle"
      data-zen-remote="remote-toggle"
      data-state={description.state}
      title={detail}
      aria-label={t('infoRemoteAccess')}
      aria-description={detail}
      aria-pressed={description.state !== 'off'}
      onClick={toggle}
    >
      <RemoteBadgeIcon
        badge={shareBadgeFor(description.state)}
        tone={description.state === 'watched' ? 'ok' : 'inherit'}
        size={16}
      />
    </button>
  )
}
