import { useRef } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import { assembleInviteUri, isOfficialGatewayHost, parseInviteUri, type AssembleInviteErrorCode } from '../../peer/invite.ts'
import { TabList, TabPanel } from '../a11y/roving.tsx'
import type { NS } from '../locales.ts'

declare const __zrOfficialPairingOrigin: unknown

function resolveOfficialOrigin(explicit?: string): string {
  if (typeof explicit === 'string') return explicit
  return typeof __zrOfficialPairingOrigin === 'string' ? __zrOfficialPairingOrigin : ''
}

function renderOfficialGatewayBlock({
  t,
  onSwitchToOfficialOAuth,
}: {
  t: PropsLocale<typeof NS>['t']
  onSwitchToOfficialOAuth?: (() => void) | undefined
}) {
  return (
    <div className="zr-wizard-notice" data-tone="warn" role="alert" data-zen-remote="official-gateway-block">
      <p style={{ margin: '0 0 4px', fontWeight: 600 }}>{t('wizard.peer.officialBlockTitle')}</p>
      <p style={{ margin: onSwitchToOfficialOAuth ? '0 0 8px' : 0 }}>{t('wizard.peer.officialBlockBody')}</p>
      {onSwitchToOfficialOAuth ? (
        <button
          type="button"
          className="zr-wizard-btn zr-wizard-btnPrimary"
          onClick={onSwitchToOfficialOAuth}
        >
          {t('wizard.peer.officialBlockCta')}
        </button>
      ) : null}
    </div>
  )
}

export type PeerJoinMode = 'gateway' | 'invite' | 'advanced'
export type PeerJoinConfig =
  | { mode: 'gateway' }
  | { mode: 'invite'; inviteUri: string }
  | { mode: 'advanced'; gatewayAddress: string; networkId: string; joinKey: string }

const EXAMPLE_INVITE_URI = 'zr-net://gateway.example:19393/0123456789abcdef?tls=1'

export function emptyPeerJoin(mode: PeerJoinMode): PeerJoinConfig {
  if (mode === 'invite') return { mode, inviteUri: '' }
  if (mode === 'advanced') return { mode, gatewayAddress: '', networkId: '', joinKey: '' }
  return { mode }
}

export function validatePeerJoin(config: PeerJoinConfig): AssembleInviteErrorCode | 'invalid-invite' | null {
  if (config.mode === 'invite') return parseInviteUri(config.inviteUri) === null ? 'invalid-invite' : null
  if (config.mode === 'advanced') {
    const result = assembleInviteUri(config)
    return result.ok ? null : result.code
  }
  return null
}

/** Compact inline zr-net:// invite form for the fixed-height self-hosted split pane. */
export function PeerAdvancedJoin({ t, config, busy, error, onChange, onJoin, onOpenAdvanced, onSwitchToOfficialOAuth, officialOrigin, errorCopy }: PropsLocale<typeof NS> & {
  config: PeerJoinConfig
  busy: boolean
  error: string | null
  onChange: (config: PeerJoinConfig) => void
  onJoin: () => void
  onOpenAdvanced: () => void
  onSwitchToOfficialOAuth?: (() => void) | undefined
  officialOrigin?: string | undefined
  errorCopy: (error: string) => string
}) {
  const invite = config.mode === 'invite' ? config.inviteUri : ''
  const resolvedOfficialOrigin = resolveOfficialOrigin(officialOrigin)
  const officialHostBlocked = resolvedOfficialOrigin !== '' && isOfficialGatewayHost(invite, resolvedOfficialOrigin)

  return <div className="zr-wizard-formStack">
    <div className="zr-wizard-field">
      <div className="zr-wizard-labelRow">
        <label className="zr-wizard-label" htmlFor="zr-wizard-peer-invite">{t('wizard.peer.inviteUri')}</label>
        <button
          type="button"
          className="zr-wizard-linkBtn"
          disabled={busy}
          onClick={() => onChange({ mode: 'invite', inviteUri: EXAMPLE_INVITE_URI })}
        >
          {t('wizard.peer.pairing.example')}
        </button>
      </div>
      <input
        id="zr-wizard-peer-invite"
        className="zr-wizard-input zr-wizard-monoInput"
        type="text"
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        disabled={busy}
        placeholder={t('wizard.peer.inviteUriPlaceholder')}
        value={invite}
        onChange={(event) => onChange({ mode: 'invite', inviteUri: event.currentTarget.value })}
      />
      <span className="zr-wizard-hint">{t('wizard.peer.inviteUriHint')}</span>
    </div>
    <div className="zr-wizard-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
      <button
        type="button"
        className="zr-wizard-btn zr-wizard-btnPrimary"
        disabled={busy || invite.trim() === '' || officialHostBlocked}
        onClick={onJoin}
      >
        {busy ? t('wizard.peer.joining') : t('wizard.peer.join')}
      </button>
      <button
        type="button"
        className="zr-wizard-linkBtn"
        data-zen-remote="peer-advanced"
        disabled={busy}
        onClick={onOpenAdvanced}
      >
        {t('wizard.peer.advancedOpenBtn')}
      </button>
    </div>
    {officialHostBlocked && renderOfficialGatewayBlock({ t, onSwitchToOfficialOAuth })}
    {error !== null && <p role="alert" className="zr-wizard-notice" data-tone="error">{errorCopy(error)}</p>}
  </div>
}

export function isPeerAdvancedSubmitDisabled({
  config,
  gatewayUrl,
  gatewayEmail,
  gatewayPassword,
  selectionToken,
  selectedNetId,
  busy,
  officialOrigin,
}: {
  config: PeerJoinConfig
  gatewayUrl: string
  gatewayEmail: string
  gatewayPassword: string
  selectionToken: string
  selectedNetId: string
  busy: boolean
  officialOrigin?: string | undefined
}): boolean {
  const tab: 'advanced' | 'gateway' = config.mode === 'gateway' ? 'gateway' : 'advanced'
  const address = config.mode === 'advanced' ? config.gatewayAddress : ''
  const resolvedOfficialOrigin = resolveOfficialOrigin(officialOrigin)
  const officialHostBlocked = resolvedOfficialOrigin !== '' && isOfficialGatewayHost(
    tab === 'gateway' ? gatewayUrl : address,
    resolvedOfficialOrigin,
  )
  return busy || officialHostBlocked || (tab === 'gateway' && (
    selectionToken !== ''
      ? selectedNetId.trim() === ''
      : (gatewayUrl.trim() === '' || gatewayEmail.trim() === '' || gatewayPassword === '')
  ))
}

/** Inline view inside the single wizard modal for manual self-hosted fields and gateway sign-in. */
export function PeerAdvancedPanel({
  t,
  config,
  hostName,
  gatewayUrl,
  gatewayEmail,
  gatewayPassword,
  selectionToken,
  candidateNetworks,
  selectedNetId,
  busy,
  error,
  onChange,
  onHostNameChange,
  onGatewayUrlChange,
  onGatewayEmailChange,
  onGatewayPasswordChange,
  onSelectedNetIdChange,
  onSwitchToOfficialOAuth,
  officialOrigin,
  errorCopy,
}: PropsLocale<typeof NS> & {
  config: PeerJoinConfig
  hostName: string
  gatewayUrl: string
  gatewayEmail: string
  gatewayPassword: string
  selectionToken: string
  candidateNetworks: readonly { id: string; name: string }[]
  selectedNetId: string
  busy: boolean
  error: string | null
  onChange: (config: PeerJoinConfig) => void
  onHostNameChange: (name: string) => void
  onGatewayUrlChange: (value: string) => void
  onGatewayEmailChange: (value: string) => void
  onGatewayPasswordChange: (value: string) => void
  onSelectedNetIdChange: (value: string) => void
  onSwitchToOfficialOAuth?: (() => void) | undefined
  officialOrigin?: string | undefined
  errorCopy: (error: string) => string
}) {
  const tab: 'advanced' | 'gateway' = config.mode === 'gateway' ? 'gateway' : 'advanced'
  const address = config.mode === 'advanced' ? config.gatewayAddress : ''
  const networkId = config.mode === 'advanced' ? config.networkId : ''
  const joinKey = config.mode === 'advanced' ? config.joinKey : ''
  const manualDraftRef = useRef({ gatewayAddress: address, networkId, joinKey })
  if (tab === 'advanced') {
    manualDraftRef.current = { gatewayAddress: address, networkId, joinKey }
  }
  const resolvedOfficialOrigin = resolveOfficialOrigin(officialOrigin)
  const officialHostBlocked = resolvedOfficialOrigin !== '' && isOfficialGatewayHost(
    tab === 'gateway' ? gatewayUrl : address,
    resolvedOfficialOrigin,
  )

  return <div className="zr-wizard-formStack" data-zen-remote="peer-advanced-panel">
    <div className="zr-wizard-inlineHeader">
      <h2 className="zr-wizard-inlineTitle">{t('wizard.peer.advancedModalTitle')}</h2>
    </div>
    <TabList
      idPrefix="zr-wizard-peer-advanced"
      ariaLabel={t('wizard.peer.advancedModalTitle')}
      className="zr-wizard-cardTabs"
      tabClassName="zr-wizard-cardTab"
      disabled={busy}
      value={tab}
      tabs={[
        { value: 'advanced', label: t('wizard.peer.advancedTabManual') },
        { value: 'gateway', label: t('wizard.peer.advancedTabGateway') },
      ]}
      onChange={(nextTab) => {
        if (nextTab === tab) return
        if (nextTab === 'advanced') {
          const draft = manualDraftRef.current
          onChange({ mode: 'advanced', gatewayAddress: draft.gatewayAddress, networkId: draft.networkId, joinKey: draft.joinKey })
        } else {
          onChange({ mode: 'gateway' })
        }
      }}
    />
    <TabPanel idPrefix="zr-wizard-peer-advanced" value={tab} className="zr-wizard-formStack" tabIndex={0}>
      {tab === 'advanced' ? (
        <>
          <label className="zr-wizard-field">
            <span className="zr-wizard-label">{t('wizard.peer.advancedGateway')}</span>
            <input
              id="zr-wizard-peer-adv-gateway"
              className="zr-wizard-input"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              disabled={busy}
              placeholder={t('wizard.peer.advancedGatewayPlaceholder')}
              value={address}
              onChange={(event) => onChange({ mode: 'advanced', gatewayAddress: event.currentTarget.value, networkId, joinKey })}
            />
            <span className="zr-wizard-hint">{t('wizard.peer.advancedGatewayHint')}</span>
          </label>
          <div className="zr-wizard-fieldGrid2">
            <label className="zr-wizard-field">
              <span className="zr-wizard-label">{t('wizard.peer.advancedNetworkId')}</span>
              <input
                id="zr-wizard-peer-adv-net"
                className="zr-wizard-input"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                placeholder={t('wizard.peer.advancedNetworkIdPlaceholder')}
                value={networkId}
                onChange={(event) => onChange({ mode: 'advanced', gatewayAddress: address, networkId: event.currentTarget.value, joinKey })}
              />
            </label>
            <label className="zr-wizard-field">
              <span className="zr-wizard-label">{t('wizard.peer.advancedJoinKey')}</span>
              <input
                id="zr-wizard-peer-adv-key"
                className="zr-wizard-input"
                type="password"
                autoComplete="off"
                disabled={busy}
                value={joinKey}
                onChange={(event) => onChange({ mode: 'advanced', gatewayAddress: address, networkId, joinKey: event.currentTarget.value })}
              />
            </label>
          </div>
        </>
      ) : (
        <>
          <div className="zr-wizard-field">
            <label className="zr-wizard-label" htmlFor="zr-wizard-peer-gateway">{t('wizard.peer.gatewayUrl')}</label>
            <input
              id="zr-wizard-peer-gateway"
              className="zr-wizard-input"
              type="text"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t('wizard.peer.gatewayUrlPlaceholder')}
              value={gatewayUrl}
              disabled={busy}
              onChange={(event) => onGatewayUrlChange(event.target.value)}
            />
            <p className="zr-wizard-hint">{t('wizard.peer.gatewayUrlHint')}</p>
          </div>
          <div className="zr-wizard-field">
            <label className="zr-wizard-label" htmlFor="zr-wizard-peer-gw-email">{t('wizard.peer.gatewayEmail')}</label>
            <input
              id="zr-wizard-peer-gw-email"
              className="zr-wizard-input"
              type="email"
              autoComplete="username"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={t('wizard.peer.gatewayEmailPlaceholder')}
              value={gatewayEmail}
              disabled={busy}
              onChange={(event) => onGatewayEmailChange(event.target.value)}
            />
          </div>
          {selectionToken === '' ? (
            <div className="zr-wizard-field">
              <label className="zr-wizard-label" htmlFor="zr-wizard-peer-gw-password">{t('wizard.peer.gatewayPassword')}</label>
              <input
                id="zr-wizard-peer-gw-password"
                className="zr-wizard-input"
                type="password"
                autoComplete="current-password"
                placeholder={t('wizard.peer.gatewayPasswordPlaceholder')}
                value={gatewayPassword}
                disabled={busy}
                onChange={(event) => onGatewayPasswordChange(event.target.value)}
              />
            </div>
          ) : null}
          {candidateNetworks.length > 1 ? (
            <div className="zr-wizard-field">
              <label className="zr-wizard-label" htmlFor="zr-wizard-peer-network">{t('wizard.peer.selectNetwork')}</label>
              <select
                id="zr-wizard-peer-network"
                className="zr-wizard-select"
                disabled={busy}
                value={selectedNetId}
                onChange={(event) => onSelectedNetIdChange(event.currentTarget.value)}
              >
                {candidateNetworks.map((net) => (
                  <option key={net.id} value={net.id}>
                    {net.name} ({net.id})
                  </option>
                ))}
              </select>
              <p className="zr-wizard-hint">{t('wizard.peer.selectNetworkHint')}</p>
            </div>
          ) : null}
        </>
      )}
      <label className="zr-wizard-field">
        <span className="zr-wizard-label">{t('wizard.hostName')}</span>
        <input
          id="zr-wizard-peer-host-name"
          className="zr-wizard-input"
          maxLength={40}
          disabled={busy}
          placeholder={t('wizard.hostNamePlaceholder')}
          value={hostName}
          onChange={(event) => onHostNameChange(event.currentTarget.value)}
        />
      </label>
      {officialHostBlocked && renderOfficialGatewayBlock({ t, onSwitchToOfficialOAuth })}
      {error !== null && <p role="alert" className="zr-wizard-notice" data-tone="error">{errorCopy(error)}</p>}
    </TabPanel>
  </div>
}
