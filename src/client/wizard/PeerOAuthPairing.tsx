import { useEffect, useRef, useState } from 'react'

import { CLIENT_PEER_LEAVE_ROUTE, CLIENT_PEER_PAIRING_ROUTE, CLIENT_PEER_STATUS_ROUTE } from '../../client-data/settings-form.ts'

type Network = { id: string; name: string }
type RelayProbe = { relayId: string; rttMs: number | null }
type Stage = 'input' | 'authorize' | 'select' | 'joining' | 'online'

async function pairing<T>(action: string, input: Record<string, unknown> = {}, signal?: AbortSignal): Promise<T> {
  const res = await fetch(CLIENT_PEER_PAIRING_ROUTE, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...input }), signal: signal ?? null,
  })
  const data = await res.json()
  if (!res.ok || data?.ok !== true) throw new Error(data?.error?.code ?? 'network')
  return data as T
}

export function PeerOAuthPairing({ prepare, onOnline, gateway, onGatewayChange }: {
  prepare: () => Promise<void>; onOnline: () => void; gateway: string; onGatewayChange: (value: string) => void
}) {
  const zh = (document.documentElement.lang || navigator.language).toLowerCase().startsWith('zh')
  const [stage, setStage] = useState<Stage>('input')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [authorizationUrl, setAuthorizationUrl] = useState('')
  const [networks, setNetworks] = useState<Network[]>([])
  const [selected, setSelected] = useState('')
  const [name, setName] = useState('')
  const [rename, setRename] = useState('')
  const [admissionMode, setAdmissionMode] = useState<'both' | 'manual'>('both')
  const [pending, setPending] = useState(false)
  const [route, setRoute] = useState('')
  const [probes, setProbes] = useState<RelayProbe[]>([])
  const started = useRef(false)
  const flow = useRef<AbortController | null>(null)

  const errorText = error === 'expired' || error === 'expired_token'
    ? (zh ? '请求已超时，请重新开始。' : 'The request timed out. Start again.')
    : error === 'denied'
      ? (zh ? '授权或入网请求已被拒绝。' : 'Authorization or network access was denied.')
      : error === 'oauth-unavailable'
        ? (zh ? '此网关不支持浏览器授权。请使用自建网关或邀请链接加入。' : 'This gateway does not support browser authorization. Use your own gateway or an invite link instead.')
        : error === 'missing-gateway'
          ? (zh ? '请输入网关地址。' : 'Enter a gateway address.')
          : (zh ? '操作未完成，请检查网关地址与连接后重试。' : 'The operation did not complete. Check the gateway address and connection, then retry.')

  useEffect(() => () => {
    flow.current?.abort()
    if (started.current) void pairing('cancel').catch(() => {})
  }, [])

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
            if (status?.networkId === selected) {
              setRoute(typeof status.relayRoute === 'string' ? status.relayRoute : '')
              setProbes(Array.isArray(status.relayEdgeProbes) ? status.relayEdgeProbes : [])
            }
            interval = setTimeout(() => void poll(), 1000)
            return
          }
          if (status?.networkId === selected && status?.gatewayState === 'authorized' && status.nodeId) {
            setRoute(typeof status.relayRoute === 'string' ? status.relayRoute : '')
            setStage('online')
            void pairing('cancel').catch(() => {})
            started.current = false
            return
          }
          if (status?.gatewayState === 'revoked' || status?.gatewayState === 'incompatible' || status?.gatewayState === 'paused' || status?.gatewayState === 'mismatch') throw new Error('denied')
          setPending(status?.gatewayState === 'pending-approval')
        }
        if (Date.now() >= deadline) throw new Error('expired')
        interval = setTimeout(() => void poll(), 1000)
      } catch (err) {
        if (abort.signal.aborted) return
        if (stage === 'online') {
          interval = setTimeout(() => void poll(), 1000)
          return
        }
        setError(err instanceof Error ? err.message : 'network')
        setStage(stage === 'joining' ? 'select' : 'input')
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

  const start = () => run(async () => {
    const abort = new AbortController()
    flow.current = abort
    await prepare()
    if (abort.signal.aborted) return
    started.current = true
    const result = await pairing<{ authorizationUrl: string }>('start', { mode: 'browser', gateway: gateway.trim() }, abort.signal)
    if (abort.signal.aborted) return
    setAuthorizationUrl(result.authorizationUrl)
    setStage('authorize')
  })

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

  return (
    <div className="zr-wizard-formStack">
      {error !== '' && <p className="zr-wizard-notice" data-tone="error" role="alert">{errorText}</p>}
      {stage === 'input' && (
        <>
          <div className="zr-wizard-field">
            <label className="zr-wizard-label" htmlFor="zr-pairing-gateway">{zh ? '网关地址' : 'Gateway address'}</label>
            <input id="zr-pairing-gateway" className="zr-wizard-input" type="url" inputMode="url" placeholder="https://gateway.example" value={gateway} onChange={(e) => onGatewayChange(e.target.value)} disabled={busy} />
            <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy} onClick={() => {
              if (gateway.trim() === '') {
                setError('missing-gateway')
                document.getElementById('zr-pairing-gateway')?.focus()
                return
              }
              void start()
            }}>{zh ? '开始授权' : 'Start authorization'}</button>
          </div>
          <details>
            <summary>{zh ? '设备没有浏览器？使用设备码' : 'No browser on the device? Use a device code'}</summary>
            <p>{zh ? '在要配对的设备上运行下方命令，把示例地址替换为你的网关地址。然后在另一台设备的浏览器中打开终端显示的网址，输入设备码并确认。' : 'Run this command on the device you want to pair, replacing the example address with your gateway address. On another device, open the URL shown in the terminal, enter the device code, and confirm.'}</p>
            <code className="zr-wizard-input zr-wizard-deviceCommand">npx dsh-zen-remote peer join https://gateway.example --oauth-device</code>
          </details>
        </>
      )}
      {stage === 'authorize' && (
        <div>
          <p role="status">{zh ? '请在运行此设备的电脑上打开浏览器并确认登录。' : 'Open the browser on the computer running this device and confirm your sign-in.'}</p>
          <a className="zr-wizard-btn zr-wizard-btnPrimary" href={authorizationUrl} target="_blank" rel="noopener noreferrer">{zh ? '在浏览器授权' : 'Authorize in browser'}</a>
        </div>
      )}
      {stage === 'select' && (
        <>
          {networks.length > 0 && <div className="zr-wizard-field">
            <label className="zr-wizard-label" htmlFor="zr-pairing-network">{zh ? '选择你的网络' : 'Choose your network'}</label>
            <select id="zr-pairing-network" className="zr-wizard-select" value={selected} disabled={busy} onChange={(e) => {
              setSelected(e.target.value)
              setRename('')
            }}>
              {networks.map((network) => <option key={network.id} value={network.id}>{network.name}</option>)}
            </select>
            <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" disabled={busy || selected === ''} onClick={() => void run(async () => {
              await pairing('join', { networkId: selected })
              setPending(false)
              setStage('joining')
            })}>{zh ? '申请加入' : 'Request access'}</button>
            <label className="zr-wizard-label" htmlFor="zr-pairing-rename">{zh ? '重命名所选网络' : 'Rename selected network'}</label>
            <input id="zr-pairing-rename" className="zr-wizard-input" value={rename} maxLength={32} disabled={busy} onChange={(e) => setRename(e.target.value)} />
            <button type="button" className="zr-wizard-btn" disabled={busy || selected === '' || rename.trim() === ''} onClick={() => void run(async () => {
              const { network } = await pairing<{ network: Network }>('rename', { networkId: selected, name: rename.trim() })
              setNetworks((current) => current.map((item) => item.id === network.id ? network : item))
              setRename('')
            })}>{zh ? '保存名称' : 'Save name'}</button>
          </div>}
          <div className="zr-wizard-field">
            <label className="zr-wizard-label" htmlFor="zr-pairing-network-name">{zh ? '新网络名称' : 'New network name'}</label>
            <input id="zr-pairing-network-name" className="zr-wizard-input" value={name} maxLength={32} disabled={busy} onChange={(e) => setName(e.target.value)} />
            <label className="zr-wizard-label" htmlFor="zr-pairing-admission">{zh ? '设备入网方式' : 'Device admission'}</label>
            <select id="zr-pairing-admission" className="zr-wizard-select" value={admissionMode} disabled={busy} onChange={(e) => setAdmissionMode(e.target.value === 'manual' ? 'manual' : 'both')}>
              <option value="both">{zh ? '按授权自动加入' : 'Automatic for authorized devices'}</option>
              <option value="manual">{zh ? '由管理员人工审批' : 'Manual administrator approval'}</option>
            </select>
            <button type="button" className="zr-wizard-btn" disabled={busy || name.trim() === ''} onClick={() => void run(async () => {
              const { network } = await pairing<{ network: Network }>('create', { name: name.trim(), admissionMode })
              setNetworks((current) => [...current, network])
              setSelected(network.id)
              setName('')
              setRename('')
            })}>{zh ? '新建网络' : 'Create network'}</button>
          </div>
        </>
      )}
      {stage === 'joining' && <p role="status">{pending ? (zh ? '等待网络管理员批准。' : 'Waiting for the network administrator to approve.') : (zh ? '正在等待设备上线…' : 'Waiting for the device to come online…')}</p>}
      {stage === 'online' && <div>
        <p role="status">{zh ? '设备已上线。' : 'The device is online.'} {route === '' ? (zh ? '当前走主站。' : 'Currently using the primary gateway.') : route}</p>
        {probes.length > 0 && <>
          <p>{zh ? '中继节点测速' : 'Relay latency measurements'}</p>
          <ul>{probes.map(({ relayId, rttMs }) => (
            <li key={relayId}>{relayId}: {rttMs === null ? (zh ? '不可达' : 'Unreachable') : `${rttMs} ms`}</li>
          ))}</ul>
        </>}
        <button type="button" className="zr-wizard-btn zr-wizard-btnPrimary" onClick={onOnline}>{zh ? '查看网络状态' : 'View network status'}</button>
      </div>}
      {stage !== 'input' && stage !== 'online' && <button type="button" className="zr-wizard-btn" disabled={busy} onClick={() => void cancel()}>{zh ? '取消' : 'Cancel'}</button>}
    </div>
  )
}
