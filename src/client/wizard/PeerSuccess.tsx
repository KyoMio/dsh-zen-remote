import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import {
  sanitizeHostedReadyUrl,
  ticketMatchesReadyUrl,
  type GatewayHostedStatus,
  type HostedPwaPresentation,
  type HostedSuccessTicket,
  type PeerStatusView,
} from '../../client-data/settings-form.ts'
export { ticketMatchesReadyUrl, type HostedSuccessTicket }
import { pairingSecondsLeft } from '../../client-data/wizard.ts'
import { useCopyFeedback } from '../use-copy-feedback.ts'
import { FormError, useAnnouncer } from '../LiveRegion.tsx'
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
          aria-pressed={selected == null}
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
            aria-pressed={selected === relayId}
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

/** Displays active peer Hosted PWA handoff QR hero, issuing status, and collapsed node diagnostics. */
export function PeerSuccess({
  t,
  status,
  networkLabel,
  backLabel,
  onBack,
  onDone,
  onRetest,
  onSelectRelay,
  retestBusy,
  hideActions,
  hideEdgeSelector,
  hostedStatus,
  hostedStatusNetworkId,
  hostedPresentation,
  hostedTicket,
  hostedTicketBusy,
  hostedTicketFailed,
  onMintHostedTicket,
  disabled,
}: PropsLocale<typeof NS> & {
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
  hostedStatus?: GatewayHostedStatus | null | undefined
  hostedStatusNetworkId?: string | null | undefined
  hostedPresentation?: HostedPwaPresentation | undefined
  hostedTicket?: HostedSuccessTicket | null | undefined
  hostedTicketBusy?: boolean | undefined
  hostedTicketFailed?: boolean | undefined
  onMintHostedTicket?: (() => void) | undefined
  disabled?: boolean | undefined
}) {
  const controlState = status.gatewayState === 'authorized'
    ? t('wizard.peer.pairing.connected')
    : t('wizard.peer.pairing.reconnecting')
  const [now, setNow] = useState(() => Date.now())
  const { announce, announcer } = useAnnouncer()
  const ticketCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const urlCopy = useCopyFeedback({ resetMs: 1800, onCopied: () => announce(t('wizard.card.copied')) })
  const mintedScopeRef = useRef<string | null>(null)
  const hostedMatchesNetwork = hostedStatusNetworkId === undefined
    || (status.networkId !== undefined && status.networkId !== '' && hostedStatusNetworkId === status.networkId)
  const rawReadyUrl = hostedMatchesNetwork ? (hostedPresentation?.readyUrl ?? null) : null
  const readyUrl = rawReadyUrl !== null && sanitizeHostedReadyUrl(rawReadyUrl) !== null
    ? rawReadyUrl
    : null
  const activeRouteId = hostedMatchesNetwork ? (hostedStatus?.routeId ?? null) : null
  const scopeKey = readyUrl === null ? null : `${status.networkId ?? ''}|${activeRouteId ?? ''}|${readyUrl}`
  const ticketMatches = ticketMatchesReadyUrl(hostedTicket, readyUrl, status.networkId, activeRouteId)
  const activeTicket = ticketMatches && hostedTicket !== null && hostedTicket !== undefined && hostedTicket.expiresAt > now
    ? hostedTicket
    : null

  const showFallbackUrl = readyUrl !== null && activeTicket === null

  useEffect(() => {
    ticketCopy.reset()
  }, [activeTicket?.loginUrl, status.networkId, activeRouteId, ticketCopy.reset])

  useEffect(() => {
    if (hostedTicketBusy === true) ticketCopy.reset()
  }, [hostedTicketBusy, ticketCopy.reset])

  useEffect(() => {
    urlCopy.reset()
  }, [readyUrl, showFallbackUrl, status.networkId, activeRouteId, urlCopy.reset])

  useEffect(() => {
    if (!ticketMatches || hostedTicket === null || hostedTicket === undefined || hostedTicket.expiresAt <= Date.now()) return
    setNow(Date.now())
    const handle = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(handle)
  }, [ticketMatches, hostedTicket])

  useEffect(() => {
    if (!hostedMatchesNetwork || readyUrl === null || scopeKey === null) {
      mintedScopeRef.current = null
      return
    }
    if (
      onMintHostedTicket === undefined
      || disabled === true
      || hostedTicketBusy === true
    ) {
      return
    }
    if (ticketMatches && hostedTicket !== null && hostedTicket !== undefined && hostedTicket.expiresAt > Date.now()) {
      mintedScopeRef.current = scopeKey
      return
    }
    if (mintedScopeRef.current === scopeKey) return
    mintedScopeRef.current = scopeKey
    onMintHostedTicket()
  }, [hostedMatchesNetwork, readyUrl, scopeKey, ticketMatches, hostedTicket, hostedTicketBusy, disabled, onMintHostedTicket])

  const guidanceOriginMatches = (() => {
    const guidanceUrl = hostedPresentation?.guidance?.gatewayConsoleUrl
    const peerOrigin = status.gatewayOrigin
    if (!guidanceUrl || !peerOrigin) return true
    try {
      return new URL(guidanceUrl).origin.toLowerCase() === new URL(peerOrigin).origin.toLowerCase()
    } catch {
      return true
    }
  })()
  const guidanceNetworkId = hostedPresentation?.guidance?.networkId
  const hasExplicitGuidanceNetworkId = typeof guidanceNetworkId === 'string' && guidanceNetworkId !== ''
  const guidanceMatchesNetwork = hasExplicitGuidanceNetworkId
    ? (status.networkId !== undefined && status.networkId !== '' && guidanceNetworkId === status.networkId)
    : (hostedMatchesNetwork || hostedStatusNetworkId === null)
  const guidanceApplicable = hostedPresentation?.guidanceReasonKey != null
    && guidanceMatchesNetwork
    && guidanceOriginMatches
  const effectiveGuidance = guidanceApplicable ? hostedPresentation : undefined
  const showIssuingHero = readyUrl === null
    && effectiveGuidance?.guidanceReasonKey == null
    && (!hostedMatchesNetwork || hostedStatus?.enabled === true || !hideEdgeSelector)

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
    {readyUrl !== null ? (
      <div className="zr-wizard-peerHero" data-zen-remote="peer-success-handoff" data-state="ready">
        <div className="zr-wizard-peerHeroHead">
          <p className="zr-wizard-peerHeroTitle">{t('wizard.peer.success.qrHeroTitle')}</p>
          <p className="zr-wizard-hint" style={{ margin: 0 }}>{t('wizard.peer.success.qrHeroHint')}</p>
        </div>
        {activeTicket !== null ? (
          <div className="zr-wizard-pairPanel">
            {activeTicket.qrDataUrl !== null ? (
              <img
                className="zr-wizard-qr"
                data-usable="true"
                src={activeTicket.qrDataUrl}
                alt={t('wizard.peer.success.qrHeroTitle')}
                width={156}
                height={156}
              />
            ) : null}
            <div className="zr-wizard-pairMeta">
              <span className="zr-wizard-countdown">
                {t('wizard.pairingSeconds', { seconds: String(pairingSecondsLeft(activeTicket.expiresAt, now)) })}
              </span>
              <p className="zr-wizard-urlChip">{activeTicket.loginUrl}</p>
              <div className="zr-wizard-row">
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={hostedTicketBusy === true}
                  onClick={() => {
                    if (hostedTicketBusy === true) return
                    void ticketCopy.copy(activeTicket.loginUrl)
                  }}
                >
                  {ticketCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaTicketCopy')}
                </button>
                {onMintHostedTicket !== undefined && (
                  <button
                    type="button"
                    className="zr-wizard-btn"
                    disabled={disabled || hostedTicketBusy}
                    onClick={onMintHostedTicket}
                  >
                    {hostedTicketBusy ? t('settings.pairingGenerating') : t('wizard.peer.success.qrRefreshBtn')}
                  </button>
                )}
              </div>
              {ticketCopy.failed && (
                <p className="zr-wizard-notice" data-tone="error" role="alert">
                  {t('wizard.card.copyFailed')}
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="zr-wizard-formStack">
            {hostedTicketBusy === true ? (
              <div className="zr-wizard-row" role="status">
                <span className="zr-wizard-spinner" aria-hidden="true" />
                <span>{t('settings.pairingGenerating')}</span>
              </div>
            ) : null}
            <p className="zr-wizard-urlChip">{readyUrl}</p>
            <div className="zr-wizard-row">
              {onMintHostedTicket !== undefined && (
                <button
                  type="button"
                  className="zr-wizard-btn zr-wizard-btnPrimary"
                  disabled={disabled || hostedTicketBusy}
                  onClick={onMintHostedTicket}
                >
                  {hostedTicketBusy ? t('settings.pairingGenerating') : t('wizard.peer.success.qrMintBtn')}
                </button>
              )}
              <button
                type="button"
                className="zr-wizard-btn"
                onClick={() => {
                  void urlCopy.copy(readyUrl)
                }}
              >
                {urlCopy.copied ? t('wizard.card.copied') : t('wizard.peer.pwaCopyUrl')}
              </button>
            </div>
            {urlCopy.failed && (
              <p className="zr-wizard-notice" data-tone="error" role="alert">
                {t('wizard.card.copyFailed')}
              </p>
            )}
          </div>
        )}
        <FormError className="zr-wizard-notice" data-tone="error">
          {hostedTicketFailed ? t('wizard.peer.actionFailed') : null}
        </FormError>
      </div>
    ) : showIssuingHero ? (
      <div className="zr-wizard-peerHero" data-zen-remote="peer-success-handoff" data-state="issuing">
        <div className="zr-wizard-row" role="status">
          <span className="zr-wizard-spinner" aria-hidden="true" />
          <strong>{t('wizard.peer.success.issuingProgress')}</strong>
        </div>
        <p className="zr-wizard-hint" style={{ margin: 0 }}>{t('wizard.peer.success.issuingSubHint')}</p>
      </div>
    ) : effectiveGuidance?.guidanceReasonKey !== null && effectiveGuidance?.guidanceReasonKey !== undefined ? (
      <div
        className="zr-wizard-notice zr-wizard-guidance"
        data-zen-remote="pwa-hosted-guidance"
        data-tone={effectiveGuidance.guidance?.status === 'misconfigured' ? 'warn' : undefined}
      >
        {effectiveGuidance.guidanceTitleKey !== null ? (
          <strong>{t(effectiveGuidance.guidanceTitleKey)}</strong>
        ) : null}
        <p style={{ margin: 0 }}>
          {effectiveGuidance.guidanceReasonKey === 'wizard.peer.pwaGuideRouteLimitReached'
            && effectiveGuidance.hostedRoutesUsed !== null
            && effectiveGuidance.hostedRoutesLimit !== null
            ? t('wizard.peer.pwaGuideRouteLimitReachedWithCount', {
                used: String(effectiveGuidance.hostedRoutesUsed),
                limit: String(effectiveGuidance.hostedRoutesLimit),
              })
            : t(effectiveGuidance.guidanceReasonKey)}
        </p>
        {!effectiveGuidance.showSelfHostedTutorial && effectiveGuidance.consoleUrl !== null ? (
          <div className="zr-wizard-row">
            <a
              className="zr-wizard-btn zr-wizard-btnPrimary"
              href={effectiveGuidance.consoleUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('wizard.peer.pwaOpenConsole')}
            </a>
          </div>
        ) : null}
      </div>
    ) : null}
    <details className="zr-wizard-statusDetails">
      <summary>{t('wizard.peer.success.diagnosticsSummary')}</summary>
      <div className="zr-wizard-statusDetailsBody">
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
    {announcer}
  </div>
}
