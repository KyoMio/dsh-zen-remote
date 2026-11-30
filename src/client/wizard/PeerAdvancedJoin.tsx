import { useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import { assembleInviteUri, parseInviteUri, type AssembleInviteErrorCode } from '../../peer/invite.ts'
import type { NS } from '../locales.ts'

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

/** Inline form for joining a self-hosted gateway via zr-net:// invite link or manual fields. */
export function PeerAdvancedJoin({ t, config, hostName, busy, error, onChange, onHostNameChange, onSwitchGateway, errorCopy }: PropsLocale<typeof NS> & {
  config: PeerJoinConfig
  hostName: string
  busy: boolean
  error: string | null
  onChange: (config: PeerJoinConfig) => void
  onHostNameChange: (name: string) => void
  onSwitchGateway: () => void
  errorCopy: (error: string) => string
}) {
  const [manualOpen, setManualOpen] = useState(config.mode === 'advanced')
  const invite = config.mode === 'invite' ? config.inviteUri : ''
  const address = config.mode === 'advanced' ? config.gatewayAddress : ''
  const networkId = config.mode === 'advanced' ? config.networkId : ''
  const joinKey = config.mode === 'advanced' ? config.joinKey : ''

  const toggleManual = () => {
    if (!manualOpen) {
      const parsed = parseInviteUri(invite)
      if (parsed !== null) {
        onChange({
          mode: 'advanced',
          gatewayAddress: `${parsed.defaultTls ? 'https' : 'http'}://${parsed.rawHost}:${parsed.port}`,
          networkId: parsed.networkId,
          joinKey: parsed.joinKey ?? '',
        })
      } else {
        onChange({ mode: 'advanced', gatewayAddress: address, networkId, joinKey })
      }
      setManualOpen(true)
      return
    }
    if (address !== '' && networkId !== '') {
      const assembled = assembleInviteUri({ gatewayAddress: address, networkId, joinKey })
      if (assembled.ok) {
        onChange({ mode: 'invite', inviteUri: assembled.inviteUri })
      } else {
        onChange({ mode: 'invite', inviteUri: invite })
      }
    } else {
      onChange({ mode: 'invite', inviteUri: invite })
    }
    setManualOpen(false)
  }

  return <div className="zr-wizard-formStack">
    {!manualOpen ? (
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
        <textarea
          id="zr-wizard-peer-invite"
          className="zr-wizard-input zr-wizard-textarea"
          rows={2}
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
    ) : (
      <div className="zr-wizard-manualGrid">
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
      </div>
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
    <div className="zr-wizard-inlineLinks" style={{ justifyContent: 'space-between' }}>
      <button type="button" className="zr-wizard-linkBtn" data-zen-remote="peer-advanced" disabled={busy} onClick={toggleManual}>
        {manualOpen ? t('wizard.peer.switchToInviteUri') : t('wizard.peer.manualFieldsToggle')}
      </button>
      <button type="button" className="zr-wizard-linkBtn" disabled={busy} onClick={onSwitchGateway}>
        {t('wizard.peer.switchToGatewayLogin')}
      </button>
    </div>
    {error !== null && <p role="alert" className="zr-wizard-notice" data-tone="error">{errorCopy(error)}</p>}
  </div>
}
