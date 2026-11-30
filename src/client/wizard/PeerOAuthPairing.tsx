import { useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'

import { CLIENT_PEER_LEAVE_ROUTE, CLIENT_PEER_PAIRING_ROUTE, CLIENT_PEER_STATUS_ROUTE } from '../../client-data/settings-form.ts'
import type { NS } from '../locales.ts'

declare const __zrOfficialPairingOrigin: string
const OFFICIAL_GATEWAY = typeof __zrOfficialPairingOrigin === 'string' ? __zrOfficialPairingOrigin : ''
type Network = { id: string; name: string; admissionMode: 'key' | 'manual' | 'both' }
type RelayProbe = { relayId: string; rttMs: number | null }
type Stage = 'input' | 'authorize' | 'select' | 'joining' | 'online'
type LiveStatus = { nodeId?: string; natType?: string; mountedCount?: number; gatewayState?: string }

async function pairing<T>(action: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const res = await fetch(CLIENT_PEER_PAIRING_ROUTE, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...input }), signal: signal ?? null,
  })
  const data = await res.json()
  if (!res.ok || data?.ok !== true) throw new Error(data?.error?.code ?? 'network')
  return data as T
}

function accountLinks(gateway: string): string {
  try {
    const url = new URL(gateway.trim())
    if (url.protocol === 'https:' || (url.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      if (!url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin
    }
  } catch { /* The address field accepts incomplete text. */ }
  return ''
}

export function PeerOAuthPairing({ t, prepare, onStep, onDone }: PropsLocale<typeof NS> & {
  prepare: () => Promise<void>; onStep: (step: number) => void; onDone: () => void
}) {
  const [stage, setStage] = useState<Stage>('input')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [userCode, setUserCode] = useState('')
  const [gateway, onGatewayChange] = useState(OFFICIAL_GATEWAY)
  const linksOrigin = accountLinks(gateway)
  const [account, setAccount] = useState('')
  const [networks, setNetworks] = useState<Network[]>([])
  const [selected, setSelected] = useState('')
  const [name, setName] = useState('')
  const [rename, setRename] = useState('')
  const [renaming, setRenaming] = useState('')
  const [creating, setCreating] = useState(false)
  const [admissionMode, setAdmissionMode] = useState<'both' | 'manual'>('both')
  const [pending, setPending] = useState(false)
  const [route, setRoute] = useState('')
  const [probes, setProbes] = useState<RelayProbe[]>([])
  const [preview, setPreview] = useState<RelayProbe[] | null>(null)
  const [retest, setRetest] = useState(0)
  const [live, setLive] = useState<LiveStatus>({})
  const started = useRef(false)
  const flow = useRef<AbortController | null>(null)

  const errorText = error === 'expired' || error === 'expired_token'
    ? (t('wizard.peer.pairing.timeout'))
    : error === 'denied'
      ? (t('wizard.peer.pairing.denied'))
      : error === 'oauth-unavailable'
        ? (t('wizard.peer.pairing.unavailable'))
        : error === 'missing-gateway'
          ? (t('wizard.peer.pairing.missingGateway'))
          : (t('wizard.peer.pairing.failed'))

  useEffect(() => () => {
    flow.current?.abort()
    if (started.current) void pairing('cancel').catch(() => {})
  }, [])

  useEffect(() => {
    onStep(stage === 'online' ? 2 : stage === 'select' || stage === 'joining' ? 1 : 0)
  }, [onStep, stage])

  useEffect(() => {
    setPreview(null)
    if (stage !== 'select' || selected === '') return
    const abort = new AbortController()
    void pairing<{ relays: { relayId: string; origin: string }[] }>('relays', { networkId: selected }, abort.signal)
      .then(async ({ relays }) => {
        const samples = await Promise.all(relays.map(async ({ relayId, origin }): Promise<RelayProbe> => {
          try {
            const url = new URL(origin)
            if (!/^https?:$/.test(url.protocol) || url.origin !== origin) return { relayId, rttMs: null }
            const start = performance.now()
            const response = await fetch(new URL('/edge/v1/ping', url), {
              credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
              cache: 'no-store', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(1500)]),
            })
            return { relayId, rttMs: response.ok ? Math.round(performance.now() - start) : null }
          } catch { return { relayId, rttMs: null } }
        }))
        if (!abort.signal.aborted) setPreview(samples)
      }).catch(() => { if (!abort.signal.aborted) setPreview([]) })
    return () => abort.abort()
  }, [stage, selected, retest])

  useEffect(() => {
    if (stage !== 'authorize' && stage !== 'joining' && stage !== 'online') return
    const abort = new AbortController()
    let interval: ReturnType<typeof setTimeout> | undefined
    const deadline = Date.now() + 10 * 60_000
    const poll = async () => {
      try {
        if (stage === 'authorize') {
          const { state } = await pairing<{ state: string }>('status', {}, abort.signal)
          if (abort.signal.aborted) return
          if (state === 'ready') {
            const result = await pairing<{ networks: Network[] }>('networks', {}, abort.signal)
            if (abort.signal.aborted) return
            const profile = await pairing<{ email: string }>('profile', {}, abort.signal).catch(() => null)
            if (abort.signal.aborted) return
            setAccount(profile?.email ?? '')
            setNetworks(result.networks)
            setSelected(result.networks[0]?.id ?? '')
            setStage('select')
            return
          }
          if (state !== 'pending') throw new Error(state)
        } else {
          const res = await fetch(CLIENT_PEER_STATUS_ROUTE, { signal: abort.signal, cache: 'no-store' })
          const status = res.ok ? await res.json() : null
          if (abort.signal.aborted) return
          if (stage === 'online') {
            if (status !== null) setLive(status)
            if (status?.networkId === selected && status?.gatewayState === 'authorized') {
              setRoute(typeof status.relayRoute === 'string' ? status.relayRoute : '')
              setProbes(Array.isArray(status.relayEdgeProbes) ? status.relayEdgeProbes : [])
            } else if (status !== null && (status.networkId !== selected ||
              ['revoked', 'incompatible', 'paused', 'mismatch'].includes(status.gatewayState))) {
              throw new Error('denied')
            }
            interval = setTimeout(() => void poll(), 1000)
            return
          }
          if (status?.networkId === selected && status?.gatewayState === 'authorized' && status.nodeId) {
            setRoute(typeof status.relayRoute === 'string' ? status.relayRoute : '')
            setLive(status)
            setStage('online')
            return
          }
          if (status?.gatewayState === 'revoked' || status?.gatewayState === 'incompatible' || status?.gatewayState === 'paused' || status?.gatewayState === 'mismatch') throw new Error('denied')
          setPending(status?.gatewayState === 'pending-approval')
        }
        if (Date.now() >= deadline) throw new Error('expired')
        interval = setTimeout(() => void poll(), 1000)
      } catch (err) {
        if (abort.signal.aborted) return
        if (stage === 'online' && (!(err instanceof Error) || err.message !== 'denied')) {
          interval = setTimeout(() => void poll(), 1000)
          return
        }
        setError(err instanceof Error ? err.message : 'network')
        setStage(stage === 'joining' || stage === 'online' ? 'select' : 'input')
      }
    }
    void poll()
    return () => { abort.abort(); if (interval !== undefined) clearTimeout(interval) }
  }, [stage, selected])

  const run = async (effect: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try { await effect() }
    catch (err) { setError(err instanceof Error ? err.message : 'network') }
    finally { setBusy(false) }
  }

  const start = (mode: 'browser' | 'device') => {
    const browser = mode === 'browser' ? window.open('about:blank', '_blank') : null
    if (browser !== null) browser.opener = null
    void run(async () => {
      const abort = new AbortController()
      flow.current = abort
      const close = () => browser?.close()
      abort.signal.addEventListener('abort', close, { once: true })
      try {
        await prepare()
        if (abort.signal.aborted) return
        started.current = true
        const result = await pairing<{ authorizationUrl: string; userCode?: string }>('start', { mode, gateway: gateway.trim() }, abort.signal)
        if (abort.signal.aborted) return
        if (browser !== null && !browser.closed) browser.location.replace(result.authorizationUrl)
        setAuthorizationUrl(result.authorizationUrl)
        setUserCode(result.userCode ?? '')
        setStage('authorize')
        abort.signal.removeEventListener('abort', close)
      } catch (err) {
        close()
        throw err
      }
    })
  }

  const cancel = () => run(async () => {
    if (stage === 'joining') {
      await fetch(CLIENT_PEER_LEAVE_ROUTE, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
    }
    await pairing('cancel')
    started.current = false
    setStage('input')
  })

  const best = preview?.reduce<RelayProbe | undefined>((current, probe) =>
    probe.rttMs !== null && (current?.rttMs == null || probe.rttMs < current.rttMs) ? probe : current, undefined)
  const chipList = (values: RelayProbe[], recommended?: string) => <ul className="zr-wizard-relayChips">
    {values.map(({ relayId, rttMs }) => <li key={relayId} data-recommended={recommended === relayId}>
      {relayId}: {rttMs === null ? (t('wizard.peer.pairing.unreachable')) : `${rttMs} ms`}
    </li>)}
  </ul>
  const begin = (mode: 'browser' | 'device') => {
    if (gateway.trim() === '') {
      setError('missing-gateway')
      document.getElementById('zr-pairing-gateway')?.focus()
    } else start(mode)
  }
  const gatewayField = <div className="zr-wizard-field">
    <label className="zr-wizard-label" htmlFor="zr-pairing-gateway">{t('wizard.peer.pairing.gateway')}</label>
    <input id="zr-pairing-gateway" className="zr-wizard-input" type="url" inputMode="url" placeholder="https://gateway.example" value={gateway} onChange={(e) => onGatewayChange(e.target.value)} disabled={busy} />
  </div>

  return (
    <div className="zr-wizard-formStack">
      {error !== '' && <p className="zr-wizard-notice" data-tone="error" role="alert">{errorText}</p>}
      {stage === 'input' && (
        <>
          <h3>{t('wizard.peer.pairing.title')}</h3>
          {OFFICIAL_GATEWAY === '' && gatewayField}
          <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy} onClick={() => begin('browser')}>{t('wizard.peer.pairing.authorize')}</button>
          <div className="zr-wizard-row">
            <a href={linksOrigin ? linksOrigin + '/signin?mode=signup' : undefined} aria-disabled={!linksOrigin} target="_blank" rel="noopener noreferrer">{t('wizard.peer.pairing.signup')}</a>
            <a href={linksOrigin ? linksOrigin + '/signin?mode=reset' : undefined} aria-disabled={!linksOrigin} target="_blank" rel="noopener noreferrer">{t('wizard.peer.pairing.reset')}</a>
            <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => begin('device')}>{t('wizard.peer.pairing.device')}</button>
          </div>
          {OFFICIAL_GATEWAY !== '' && <details className="zr-wizard-field">
            <summary>{t('wizard.peer.pairing.alternative')}</summary>
            {gatewayField}
          </details>}
          <p>{t('wizard.peer.pairing.intro')}</p>
          <details>
            <summary>{t('wizard.peer.pairing.cliTitle')}</summary>
            <p>{t('wizard.peer.pairing.cliHint')}</p>
            <code className="zr-wizard-input zr-wizard-deviceCommand">npx dsh-zen-remote peer join https://gateway.example --oauth-device</code>
          </details>
        </>
      )}
      {stage === 'authorize' && (
        <div>
          <p role="status">{userCode !== ''
            ? (t('wizard.peer.pairing.deviceInstructions'))
            : (t('wizard.peer.pairing.browserInstructions'))}</p>
          {userCode !== '' && <code className="zr-wizard-input zr-wizard-deviceCommand">{userCode}</code>}
          <a className="zr-wizard-btn zr-wizard-btnPrimary" href={authorizationUrl} target="_blank" rel="noopener noreferrer">{t('wizard.peer.pairing.openBrowser')}</a>
        </div>
      )}
      {stage === 'select' && (
        <>
          <p className="zr-wizard-notice">{t('wizard.peer.pairing.account')}: {account || (t('wizard.peer.pairing.noAccount'))}</p>
          <h3>{t('wizard.peer.pairing.networks')}</h3>
          <div className="zr-wizard-networkGrid">
            {networks.map((network) => <div className="zr-wizard-networkCard" data-selected={network.id === selected} key={network.id}>
              <label className="zr-wizard-row">
                <input type="radio" name="zr-oauth-network" checked={network.id === selected} disabled={busy} onChange={() => setSelected(network.id)} />
                <strong>{network.name}</strong>
              </label>
              <p>{network.admissionMode === 'manual' ? (t('wizard.peer.pairing.manual')) :
                network.admissionMode === 'both' ? (t('wizard.peer.pairing.both')) :
                  (t('wizard.peer.pairing.passphrase'))}</p>
              {renaming === network.id ? <form className="zr-wizard-field" onSubmit={(e) => {
                e.preventDefault()
                if (busy || rename.trim() === '') return
                void run(async () => {
                  const result = await pairing<{ network: Network }>('rename', { networkId: network.id, name: rename.trim() })
                  setNetworks((current) => current.map((item) => item.id === result.network.id ? result.network : item))
                  setRenaming('')
                })
              }}>
                <input aria-label={t('wizard.peer.pairing.name')} className="zr-wizard-input" value={rename} maxLength={32} disabled={busy} onChange={(e) => setRename(e.target.value)} />
                <div className="zr-wizard-row">
                  <button className="zr-wizard-btn" disabled={busy || rename.trim() === ''}>{t('wizard.peer.pairing.save')}</button>
                  <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => setRenaming('')}>{t('wizard.peer.pairing.cancel')}</button>
                </div>
              </form> : <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => { setRename(network.name); setRenaming(network.id) }}>{t('wizard.peer.pairing.rename')}</button>}
            </div>)}
          </div>
          {!creating && <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => setCreating(true)}>{t('wizard.peer.pairing.showCreate')}</button>}
          {creating && <div className="zr-wizard-field zr-wizard-networkCard">
            <label className="zr-wizard-label" htmlFor="zr-pairing-network-name">{t('wizard.peer.pairing.newName')}</label>
            <input id="zr-pairing-network-name" className="zr-wizard-input" value={name} maxLength={32} disabled={busy} onChange={(e) => setName(e.target.value)} />
            <label className="zr-wizard-label" htmlFor="zr-pairing-admission">{t('wizard.peer.pairing.admission')}</label>
            <select id="zr-pairing-admission" className="zr-wizard-select" value={admissionMode} disabled={busy} onChange={(e) => setAdmissionMode(e.target.value === 'manual' ? 'manual' : 'both')}>
              <option value="both">{t('wizard.peer.pairing.automatic')}</option>
              <option value="manual">{t('wizard.peer.pairing.manualAdmin')}</option>
            </select>
            <button type="button" className="zr-wizard-btn" disabled={busy || name.trim() === ''} onClick={() => void run(async () => {
              const { network } = await pairing<{ network: Network }>('create', { name: name.trim(), admissionMode })
              setNetworks((current) => [...current, network])
              setSelected(network.id)
              setName('')
              setCreating(false)
            })}>{t('wizard.peer.pairing.create')}</button>
            <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => setCreating(false)}>{t('wizard.peer.pairing.cancel')}</button>
          </div>}
          {selected !== '' && <section className="zr-wizard-networkCard">
            <h3>{t('wizard.peer.pairing.latency')}</h3>
            {preview === null ? <p role="status">{t('wizard.peer.pairing.measuring')}</p> : preview.length === 0
              ? <p>{t('wizard.peer.pairing.noMeasurements')}</p>
              : chipList(preview, best?.relayId)}
            {best !== undefined && <p>{t('wizard.peer.pairing.recommended')}: {best.relayId}</p>}
            <button type="button" className="zr-wizard-btn" onClick={() => setRetest((value) => value + 1)}>{t('wizard.peer.pairing.retest')}</button>
          </section>}
          <div className="zr-wizard-row">
            <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>{t('wizard.peer.pairing.backRoles')}</button>
            <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy || selected === ''} onClick={() => void run(async () => {
              await pairing('join', { networkId: selected })
              setPending(false)
              setStage('joining')
            })}>{t('wizard.peer.pairing.join')}</button>
          </div>
        </>
      )}
      {stage === 'joining' && <p role="status">{pending ? (t('wizard.peer.pairing.pending')) : (t('wizard.peer.pairing.connecting'))}</p>}
      {stage === 'online' && <div className="zr-wizard-formStack">
        <p role="status" className="zr-wizard-peerSuccess">{t('wizard.peer.pairing.online')} · {networks.find((network) => network.id === selected)?.name}</p>
        <div className="zr-wizard-statusCards">
          <div><strong>{t('wizard.peer.pairing.relay')}</strong><p>{route || (t('wizard.peer.pairing.primary'))}</p></div>
          <div><strong>STUN / NAT</strong><p>{live.natType || (t('wizard.peer.pairing.unknown'))}</p></div>
          <div><strong>{t('wizard.peer.pairing.controlPlane')}</strong><p>{live.gatewayState === 'authorized' ? (t('wizard.peer.pairing.connected')) : (t('wizard.peer.pairing.reconnecting'))}</p></div>
        </div>
        {probes.length > 0 && chipList(probes)}
        <details className="zr-wizard-networkCard">
          <summary>{t('wizard.peer.pairing.status')}</summary>
          <p>{t('wizard.peer.pairing.nodeId')}: {live.nodeId}</p>
          <p>{t('wizard.peer.pairing.mounted')}: {live.mountedCount ?? '—'}</p>
        </details>
        <div className="zr-wizard-row">
          <button type="button" className="zr-wizard-btn" onClick={() => setStage('select')}>{t('wizard.peer.pairing.backNetworks')}</button>
          <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={onDone}>{t('wizard.peer.pairing.done')}</button>
        </div>
      </div>}
      {(stage === 'authorize' || stage === 'joining') && <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>{t('wizard.peer.pairing.cancel')}</button>}
    </div>
  )
}
