import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import type { PeerStatusView } from '../../client-data/settings-form.ts'
import type { NS } from '../locales.ts'

type RelayProbe = { relayId: string; name?: string | undefined; rttMs: number | null }

export function RelayProbeChips({ t, values, recommended, selected, onSelect, busy }: PropsLocale<typeof NS> & {
  values: readonly RelayProbe[]
  recommended?: string | undefined
  selected?: string | null | undefined
  onSelect?: ((relayId: string | null) => void) | undefined
  busy?: boolean | undefined
}) {
  if (onSelect !== undefined) {
    return <ul className="zr-wizard-relayChips" data-interactive="true">
      <li>
        <button
          type="button"
          className="zr-wizard-relayChipBtn"
          data-selected={selected == null ? 'true' : undefined}
          disabled={busy}
          onClick={() => onSelect(null)}
        >
          <span>{t('wizard.peer.pairing.autoSelect')}</span>
        </button>
      </li>
      {values.map(({ relayId, name, rttMs }) => (
        <li key={relayId}>
          <button
            type="button"
            className="zr-wizard-relayChipBtn"
            data-selected={selected === relayId ? 'true' : undefined}
            data-recommended={recommended === relayId ? 'true' : undefined}
            title={name ? `${name} (${relayId})` : relayId}
            disabled={busy}
            onClick={() => onSelect(selected === relayId ? null : relayId)}
          >
            <span className="zr-wizard-relayChipId">{name || relayId}</span>
            <span className="zr-wizard-relayChipRtt">
              {rttMs === null ? t('wizard.peer.pairing.unreachable') : `${rttMs} ms`}
            </span>
          </button>
        </li>
      ))}
    </ul>
  }
  return <ul className="zr-wizard-relayChips">
    {values.map(({ relayId, name, rttMs }) => (
      <li key={relayId} data-recommended={recommended === relayId ? 'true' : undefined} title={name ? `${name} (${relayId})` : relayId}>
        <span className="zr-wizard-relayChipId">{name || relayId}</span>
        <span className="zr-wizard-relayChipRtt">
          {rttMs === null ? t('wizard.peer.pairing.unreachable') : `${rttMs} ms`}
        </span>
      </li>
    ))}
  </ul>
}

function formatNatLabel(t: PropsLocale<typeof NS>['t'], natType: PeerStatusView['natType']): string {
  switch (natType) {
    case 'public':
      return t('wizard.peer.pairing.natPublic')
    case 'cone':
      return t('wizard.peer.pairing.natCone')
    case 'symmetric':
      return t('wizard.peer.pairing.natSymmetric')
    default:
      return t('wizard.peer.pairing.unknown')
  }
}

function formatRelayRoute(t: PropsLocale<typeof NS>['t'], status: PeerStatusView, hideEdgeSelector?: boolean): string {
  if (hideEdgeSelector) return t('wizard.peer.pairing.primary')
  const route = status.relayRoute || t('wizard.peer.pairing.primary')
  const probe = status.relayEdgeProbes?.find((entry) => entry.relayId === status.relayRoute)
  const label = probe?.name || route
  return probe && probe.rttMs !== null ? `${label} · ${probe.rttMs} ms` : label
}

/** Displays active peer relay path, NAT classification, edge probes, and node details. */
export function PeerSuccess({ t, status, networkLabel, backLabel, onBack, onDone, onRetest, onSelectRelay, retestBusy, hideActions, hideEdgeSelector }: PropsLocale<typeof NS> & {
  status: PeerStatusView
  networkLabel?: string | undefined
  backLabel: string
  onBack: () => void
  onDone: () => void
  onRetest?: (() => void) | undefined
  onSelectRelay?: ((relayId: string | null) => void) | undefined
  retestBusy?: boolean | undefined
  hideActions?: boolean | undefined
  hideEdgeSelector?: boolean | undefined
}) {
  const controlState = status.gatewayState === 'authorized'
    ? t('wizard.peer.pairing.connected')
    : t('wizard.peer.pairing.reconnecting')

  return <div className="zr-wizard-formStack">
    <p role="status" className="zr-wizard-peerSuccess">
      <span className="zr-wizard-liveDot" aria-hidden="true" />
      <span>{t('wizard.peer.pairing.online')}{networkLabel ? ` · ${networkLabel}` : ''}</span>
    </p>
    {status.relayQuotaExhausted === true && (
      <p className="zr-wizard-notice" data-tone="warn" role="status">
        {t('wizard.peer.relayQuotaExhaustedBanner')}
      </p>
    )}
    <div className="zr-wizard-statusCards">
      <div className="zr-wizard-statusCard">
        <span className="zr-wizard-statusLabel">{t('wizard.peer.pairing.relay')}</span>
        <strong className="zr-wizard-statusValue">{formatRelayRoute(t, status, hideEdgeSelector)}</strong>
      </div>
      <div className="zr-wizard-statusCard">
        <span className="zr-wizard-statusLabel">STUN / NAT</span>
        <strong className="zr-wizard-statusValue">{formatNatLabel(t, status.natType)}</strong>
      </div>
      <div className="zr-wizard-statusCard">
        <span className="zr-wizard-statusLabel">{t('wizard.peer.pairing.controlPlane')}</span>
        <strong className="zr-wizard-statusValue">{controlState}</strong>
      </div>
    </div>
    {!hideEdgeSelector && ((status.relayEdgeProbes && status.relayEdgeProbes.length > 0) || onRetest !== undefined) && (
      <div className="zr-wizard-probeBox">
        <div className="zr-wizard-probeHead">
          <span className="zr-wizard-probeTitle">{t('wizard.peer.pairing.latency')}</span>
          {onRetest !== undefined && (
            <button
              type="button"
              className="zr-wizard-linkBtn"
              disabled={retestBusy}
              onClick={onRetest}
            >
              {retestBusy ? t('wizard.peer.pairing.measuring') : t('wizard.peer.pairing.retest')}
            </button>
          )}
        </div>
        <p className="zr-wizard-probeNote">{t('wizard.peer.pairing.latencyNote')}</p>
        {status.relayEdgeProbes && status.relayEdgeProbes.length > 0 ? (
          <RelayProbeChips
            t={t}
            values={status.relayEdgeProbes}
            recommended={status.relayRoute}
            selected={status.preferredRelayId ?? null}
            onSelect={onSelectRelay}
            busy={retestBusy}
          />
        ) : (
          <p className="zr-wizard-hint">{t('wizard.peer.pairing.noMeasurements')}</p>
        )}
      </div>
    )}
    <details className="zr-wizard-statusDetails">
      <summary>{t('wizard.peer.pairing.status')}</summary>
      <div className="zr-wizard-statusDetailsBody">
        <p>{t('wizard.peer.pairing.nodeId')}: <code>{status.nodeId}</code></p>
        <p>{t('wizard.peer.pairing.mounted')}: <code>{status.mountedCount ?? '—'}</code></p>
      </div>
    </details>
    {!hideActions && (
      <div className="zr-wizard-row" style={{ justifyContent: 'space-between' }}>
        <button type="button" className="zr-wizard-btn" onClick={onBack}>{backLabel}</button>
        <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={onDone}>{t('wizard.peer.pairing.done')}</button>
      </div>
    )}
  </div>
}
