import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import type { PeerStatusView } from '../../client-data/settings-form.ts'
import type { NS } from '../locales.ts'

type RelayProbe = { relayId: string; rttMs: number | null }

export function RelayProbeChips({ t, values, recommended }: PropsLocale<typeof NS> & {
  values: readonly RelayProbe[]; recommended?: string | undefined
}) {
  return <ul className="zr-wizard-relayChips">
    {values.map(({ relayId, rttMs }) => <li key={relayId} data-recommended={recommended === relayId}>
      {relayId}: {rttMs === null ? t('wizard.peer.pairing.unreachable') : `${rttMs} ms`}
    </li>)}
  </ul>
}

export function PeerSuccess({ t, status, networkLabel, backLabel, onBack, onDone }: PropsLocale<typeof NS> & {
  status: PeerStatusView
  networkLabel?: string | undefined
  backLabel: string
  onBack: () => void
  onDone: () => void
}) {
  return <div className="zr-wizard-formStack">
    <p role="status" className="zr-wizard-peerSuccess">{t('wizard.peer.pairing.online')}{networkLabel ? ` · ${networkLabel}` : ''}</p>
    <div className="zr-wizard-statusCards">
      <div><strong>{t('wizard.peer.pairing.relay')}</strong><p>{status.relayRoute || t('wizard.peer.pairing.primary')}</p></div>
      <div><strong>STUN / NAT</strong><p>{!status.natType || status.natType === 'unknown' ? t('wizard.peer.pairing.unknown') : status.natType}</p></div>
      <div><strong>{t('wizard.peer.pairing.controlPlane')}</strong><p>{status.gatewayState === 'authorized' ? t('wizard.peer.pairing.connected') : t('wizard.peer.pairing.reconnecting')}</p></div>
    </div>
    {status.relayEdgeProbes && status.relayEdgeProbes.length > 0 && <RelayProbeChips t={t} values={status.relayEdgeProbes} />}
    <details className="zr-wizard-networkCard">
      <summary>{t('wizard.peer.pairing.status')}</summary>
      <p>{t('wizard.peer.pairing.nodeId')}: {status.nodeId}</p>
      <p>{t('wizard.peer.pairing.mounted')}: {status.mountedCount ?? '—'}</p>
    </details>
    <div className="zr-wizard-row">
      <button type="button" className="zr-wizard-btn" onClick={onBack}>{backLabel}</button>
      <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={onDone}>{t('wizard.peer.pairing.done')}</button>
    </div>
  </div>
}
