import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import { assembleInviteUri, parseInviteUri, type AssembleInviteErrorCode } from '../../peer/invite.ts'
import type { NS } from '../locales.ts'

export type PeerJoinMode = 'gateway' | 'invite' | 'advanced'
export type PeerJoinConfig =
  | { mode: 'gateway' }
  | { mode: 'invite'; inviteUri: string }
  | { mode: 'advanced'; gatewayAddress: string; networkId: string; joinKey: string }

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

export function PeerAdvancedJoin({ t, config, hostName, error, onSave, onClose, errorCopy }: PropsLocale<typeof NS> & {
  config: PeerJoinConfig
  hostName: string
  error: string | null
  onSave: (config: PeerJoinConfig, hostName: string) => void
  onClose: () => void
  errorCopy: (error: string) => string
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const method = useRef<HTMLSelectElement>(null)
  const [mode, setMode] = useState(config.mode)
  const [name, setName] = useState(hostName)
  const [invite, setInvite] = useState(config.mode === 'invite' ? config.inviteUri : '')
  const [address, setAddress] = useState(config.mode === 'advanced' ? config.gatewayAddress : '')
  const [networkId, setNetworkId] = useState(config.mode === 'advanced' ? config.networkId : '')
  const [key, setKey] = useState(config.mode === 'advanced' ? config.joinKey : '')
  const [failure, setFailure] = useState(error)

  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    const opener = document.activeElement
    element.showModal()
    method.current?.focus()
    return () => {
      element.close()
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])

  return <dialog
    ref={dialog}
    className="zr-wizard-advancedDialog"
    aria-labelledby="zr-wizard-peer-advanced-title"
    onCancel={(event) => { event.preventDefault(); onClose() }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        return
      }
      if (event.key !== 'Tab') return
      const fields = event.currentTarget.querySelectorAll<HTMLElement>('button, input, select')
      const first = fields[0]
      const last = fields[fields.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first?.focus()
      }
    }}
  >
    <form className="zr-wizard-advancedForm" noValidate onSubmit={(event) => {
      event.preventDefault()
      const draft: PeerJoinConfig = mode === 'invite' ? { mode, inviteUri: invite.trim() }
        : mode === 'advanced' ? { mode, gatewayAddress: address.trim(), networkId: networkId.trim(), joinKey: key }
          : { mode }
      const code = validatePeerJoin(draft)
      setFailure(code)
      if (code === null) onSave(draft, name.trim())
    }}>
      <div className="zr-wizard-modalHeader">
        <h2 className="zr-wizard-modalTitle" id="zr-wizard-peer-advanced-title">{t('wizard.peer.advancedSummary')}</h2>
      </div>
      <div className="zr-wizard-advancedBody" onChange={() => setFailure(null)}>
        <label className="zr-wizard-field">
          <span className="zr-wizard-label">{t('wizard.peer.joinMethod')}</span>
          <select className="zr-wizard-select" ref={method} value={mode} onChange={(event) => {
            const next = event.currentTarget.value as PeerJoinMode
            if (next === 'advanced' && address === '' && networkId === '' && key === '') {
              const parsed = parseInviteUri(invite)
              if (parsed !== null) {
                setAddress(`${parsed.defaultTls ? 'https' : 'http'}://${parsed.rawHost}:${parsed.port}`)
                setNetworkId(parsed.networkId)
                setKey(parsed.joinKey ?? '')
              }
            }
            setMode(next)
          }}>
            <option value="gateway">{t('wizard.peer.modeGateway')}</option>
            <option value="invite">{t('wizard.peer.modeInvite')}</option>
            <option value="advanced">{t('wizard.peer.modeAdvanced')}</option>
          </select>
        </label>
        <label className="zr-wizard-field">
          <span className="zr-wizard-label">{t('wizard.hostName')}</span>
          <input className="zr-wizard-input" maxLength={40} placeholder={t('wizard.hostNamePlaceholder')} value={name}
            onChange={(event) => setName(event.currentTarget.value)} />
          <span className="zr-wizard-hint">{t('wizard.hostNameHint')}</span>
        </label>
        {mode === 'invite' && <div className="zr-wizard-field">
          <label className="zr-wizard-label" htmlFor="zr-wizard-peer-invite">{t('wizard.peer.inviteUri')}</label>
          <input id="zr-wizard-peer-invite" className="zr-wizard-input" type="password"
            autoComplete="off" spellCheck={false} placeholder={t('wizard.peer.inviteUriPlaceholder')} value={invite}
            onChange={(event) => setInvite(event.currentTarget.value)} />
          <span className="zr-wizard-hint">{t('wizard.peer.inviteUriHint')}</span>
          <button type="button" className="zr-wizard-btn" onClick={() => {
            setInvite('zr-net://gateway.example:19393/0123456789abcdef?tls=1')
            setFailure(null)
          }}>{t('wizard.peer.pairing.example')}</button>
        </div>}
        {mode === 'advanced' && <>
          <label className="zr-wizard-field">
            <span className="zr-wizard-label">{t('wizard.peer.advancedGateway')}</span>
            <input id="zr-wizard-peer-adv-gateway" className="zr-wizard-input" autoComplete="off"
              autoCapitalize="none" spellCheck={false} placeholder={t('wizard.peer.advancedGatewayPlaceholder')}
              value={address} onChange={(event) => setAddress(event.currentTarget.value)} />
            <span className="zr-wizard-hint">{t('wizard.peer.advancedGatewayHint')}</span>
          </label>
          <label className="zr-wizard-field">
            <span className="zr-wizard-label">{t('wizard.peer.advancedNetworkId')}</span>
            <input id="zr-wizard-peer-adv-net" className="zr-wizard-input" autoComplete="off"
              autoCapitalize="none" spellCheck={false} placeholder={t('wizard.peer.advancedNetworkIdPlaceholder')}
              value={networkId} onChange={(event) => setNetworkId(event.currentTarget.value)} />
            <span className="zr-wizard-hint">{t('wizard.peer.advancedNetworkIdHint')}</span>
          </label>
          <label className="zr-wizard-field">
            <span className="zr-wizard-label">{t('wizard.peer.advancedJoinKey')}</span>
            <input id="zr-wizard-peer-adv-key" className="zr-wizard-input" type="password" autoComplete="off"
              value={key} onChange={(event) => setKey(event.currentTarget.value)} />
            <span className="zr-wizard-hint">{t('wizard.peer.advancedJoinKeyHint')}</span>
          </label>
        </>}
        {failure !== null && <p role="alert" className="zr-wizard-notice" data-tone="error">{errorCopy(failure)}</p>}
      </div>
      <div className="zr-wizard-modalFooter">
        <button type="button" className="zr-wizard-btn" onClick={onClose}>{t('wizard.modal.cancel')}</button>
        <button type="submit" className="zr-wizard-btn zr-wizard-btnPrimary">{t('wizard.peer.saveAdvanced')}</button>
      </div>
    </form>
  </dialog>
}
