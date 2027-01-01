import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createCleanupStack, patchGlobals } from './helpers/cleanup.cjs'
import {
  caddyFailureCopy,
  configureReadiness,
  tunnelCheckCopy,
  tunnelFailureCopy,
  caddySnippetText,
  deriveClientServerLights,
  deriveClientWizardLights,
  derivePeerDiscoveryLight,
  derivePeerOverviewSummary,
  derivePeerWizardLights,
  deriveWizardLights,
  formSeedOf,
  WIZARD_CF_TOKEN_ROUTE,
  WIZARD_CADDY_START_ROUTE,
  WIZARD_CADDY_STATUS_ROUTE,
  WIZARD_CADDY_STOP_ROUTE,
  WIZARD_RELAY_PROBE_ROUTE,
  WIZARD_TUNNEL_CHECK_ROUTE,
  WIZARD_TUNNEL_SETUP_ROUTE,
  WIZARD_TUNNEL_STATUS_ROUTE,
  WIZARD_TUNNEL_STOP_ROUTE,
  WIZARD_TUNNEL_TOKEN_ROUTE,
  initialStep,
  isWizardConfigured,
  isValidHostname,
  isValidPort,
  luckyStepTexts,
  isVerifyPairingForUrl,
  normalizeVerifyUrl,
  resolveActiveVerifyPairing,
  nginxSnippetText,
  pairingSecondsLeft,
  publicUrlFrom,
  targetHostSaveRole,
  upstreamPortOf,
} from '../src/client-data/wizard.ts'
import { luckySteps, nginxSnippet, caddySnippet } from '../lib/wizard/proxy-snippets.js'
import { qrMatrix } from '../src/client-data/qr.ts'
import { ZenRemoteSettingsForm } from '../src/client-data/settings-form.ts'
import {
  WIZARD_CF_TOKEN_ROUTE as HOST_CF_TOKEN_ROUTE,
  WIZARD_CADDY_START_ROUTE as HOST_CADDY_START_ROUTE,
  WIZARD_CADDY_STOP_ROUTE as HOST_CADDY_STOP_ROUTE,
  WIZARD_CADDY_STATUS_ROUTE as HOST_CADDY_STATUS_ROUTE,
  WIZARD_RELAY_PROBE_ROUTE as HOST_RELAY_PROBE_ROUTE,
  WIZARD_TUNNEL_TOKEN_ROUTE as HOST_TUNNEL_TOKEN_ROUTE,
  WIZARD_TUNNEL_CHECK_ROUTE as HOST_TUNNEL_CHECK_ROUTE,
  WIZARD_TUNNEL_SETUP_ROUTE as HOST_TUNNEL_SETUP_ROUTE,
  WIZARD_TUNNEL_STATUS_ROUTE as HOST_TUNNEL_STATUS_ROUTE,
  WIZARD_TUNNEL_STOP_ROUTE as HOST_TUNNEL_STOP_ROUTE,
} from '../lib/wizard/routes.js'
import { en, zh } from '../src/client/locales.ts'
import { derivePeerStatusView } from '../src/client-data/settings-form.ts'
import { registerGatewayWizard, WIZARD_BUNDLE_KEY } from '../src/client/wizard/register-wizard.ts'
import { WIZARD_CSS } from '../src/client/wizard/wizard-css.ts'

const CLIENT_BUNDLE = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const COMPONENT_FACTORY_CACHE = new Map()

function getComponentBundleFactory(entry) {
  let factory = COMPONENT_FACTORY_CACHE.get(entry)
  if (!factory) {
    const patched = CLIENT_BUNDLE.replace(
      '__modules["client/index.js"](__localRequire, module, module.exports);',
      `return __localRequire(${JSON.stringify(entry)});`,
    )
    factory = new Function('window', patched)
    COMPONENT_FACTORY_CACHE.set(entry, factory)
  }
  return factory
}

test('official Step 1 renders dynamic OFFICIAL_GATEWAY OAuth links without hardcoded host literals', () => {
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  assert.match(pairing, /OFFICIAL_GATEWAY \+ '\/signin\?mode=signup'/)
  assert.match(pairing, /OFFICIAL_GATEWAY \+ '\/signin\?mode=reset'/)
  assert.match(pairing, /wizard\.peer\.pairing\.device/)
  assert.doesNotMatch(pairing, /gateway\.example/)
  assert.doesNotMatch(pairing, /zen-remote\.com/)
  assert.match(en['wizard.peer.pairing.cliTitle'], /Use a device code/)
  assert.match(zh['wizard.peer.pairing.cliTitle'], /设备码/)
})

test('the Device Code block uses zr-wizard-code with copy action inside wizard-modal', () => {
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  assert.match(pairing, /<code className="zr-wizard-code">\{userCode\}<\/code>/)
  assert.match(WIZARD_CSS, /\[data-zen-remote="wizard-modal"\] \.zr-wizard-code\s*\{/)
})

test('OAuth pairing uses the injected gateway and exposes network edits and edge measurements', () => {
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  assert.match(pairing, /<option value="manual">/)
  assert.match(pairing, /'create', \{ name: name\.trim\(\), admissionMode \}/)
  assert.match(pairing, /'rename', \{ networkId: network\.id, name: rename\.trim\(\) \}/)
  const success = readFileSync(new URL('../src/client/wizard/PeerSuccess.tsx', import.meta.url), 'utf8')
  assert.match(success, /values\.map\(\(\{ relayId, name, rttMs \}\)/)
  assert.match(success, /\{name \|\| relayId\}/)
  assert.match(success, /<RelayProbeChips[\s\S]*values=\{status\.relayEdgeProbes\}[\s\S]*recommended=\{status\.relayRoute\}[\s\S]*selected=\{status\.preferredRelayId \?\? null\}[\s\S]*onSelect=\{onSelectRelay\}/)
  assert.doesNotMatch(success, /gatewayHostname|controlHost/)
  assert.match(pairing, /hostname\.replace\(\/\^console\\\.\//)
  assert.match(pairing, /data-done=\{stepThreeDone\}/)
  assert.match(pairing, /const stepThreeDone = stage === 'online' && live\?\.gatewayState === 'authorized'/)
  assert.equal(zh['wizard.peer.pairing.controlPlane'], '网关')
  assert.equal(en['wizard.peer.pairing.controlPlane'], 'Gateway')
  assert.equal(zh['wizard.peer.pairing.latency'], '节点选择')
  assert.equal(en['wizard.peer.pairing.latency'], 'Edge node')
  assert.ok(zh['wizard.peer.pairing.latencyNote'].includes('测速仅供参考'))
  assert.ok(en['wizard.peer.pairing.latencyNote'].includes('reference only'))
  assert.match(pairing, /const OFFICIAL_GATEWAY = typeof __zrOfficialPairingOrigin === 'string' \? __zrOfficialPairingOrigin : ''/)
  assert.match(pairing, /'start', \{ mode \}/)
  assert.doesNotMatch(pairing, /gatewayField|zr-pairing-gateway|onGatewayChange/)
  assert.match(pairing, /stage !== 'select' \|\| selected === ''/)
  assert.match(pairing, /credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'/)
  assert.match(WIZARD_CSS, /88fr\).*12fr\)/)
  assert.match(WIZARD_CSS, /12fr\).*88fr\)/)
})

test('only an injected build shows the official pane, and inactive slide layers cannot receive input', () => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /const hasOfficialGateway = OFFICIAL_GATEWAY !== ''/)
  assert.match(wizard, /const showSelfHosted = !hasOfficialGateway \|\| peerSelfHosted/)
  assert.match(wizard, /data-focused=\{!hasOfficialGateway \|\| peerStep > 0\}/)
  assert.match(wizard, /data-selected=\{wizardRole === 'peer'\}/)
  assert.match(wizard, /\{hasOfficialGateway && <div className="zr-wizard-peerPane" data-side="official">/)
  assert.match(wizard, /element\.inert = !active/)
  assert.match(wizard, /setPeerLayerActive\(element, active\)/)
  assert.match(wizard, /setPeerLayerActive\(element, !showSelfHosted\)/)
  assert.match(wizard, /setPeerLayerActive\(element, showSelfHosted\)/)
  assert.match(pairing, /flow\.current\?\.abort\(\)[\s\S]*void pairing\('cancel', \{ onlyIfPending: true \}\)[\s\S]*\}, \[active, selectedRole\]\)/)
  assert.match(WIZARD_CSS, /420ms cubic-bezier\(0\.22, 1, 0\.36, 1\)/)
  assert.match(WIZARD_CSS, /opacity 240ms ease, transform 300ms/)
})

test('the rejoin and self-hosted result back actions return to peer configuration without duplicate management buttons', () => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /resumePeerSelect:\s*true[\s\S]{0,400}wizard\.peer\.rejoin/)
  assert.match(pairing, /stageRef\.current === 'authorize'/)
  assert.match(pairing, /resumeToSelect/)
  assert.match(pairing, /backToStart/)
  assert.match(wizard, /backLabel=\{t\(peerJoinMode === 'gateway' \? 'wizard\.peer\.pairing\.backSelfHosted' : 'wizard\.peer\.pairing\.backInvite'\)\}\s+onBack=\{\(\) => \{\s+setStep\('pick'\)\s+setPeerSelfHosted\(true\)/)
  // Each overview renders its management trigger once in tile 4 header, not duplicated in footer.
  assert.equal(wizard.match(/t\('wizard\.overview\.manageServers'\)/g)?.length, 1)
  assert.equal(wizard.match(/t\('wizard\.overview\.manageDevices'\)/g)?.length, 1)
  assert.equal(wizard.match(/t\('wizard\.peer\.devicesModalTitle'\)/g)?.length, 3)
})

test('PeerOAuthPairing does not kick joining or online back to select when initial props update during GatewayWizard polling', async (t) => {
  const cleanup = createCleanupStack(t)
  const bundle = CLIENT_BUNDLE
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    'return __localRequire("./client/wizard/PeerOAuthPairing.js");',
  )

  let peerStatusPollCount = 0
  let finishJoinStatus = false
  cleanup.add(patchGlobals({
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/pairing')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready' }), { status: 200 })
        if (body.action === 'networks') {
          return new Response(JSON.stringify({
            ok: true,
            networks: [{ id: 'net-1', name: 'Main', admissionMode: 'both' }],
          }), { status: 200 })
        }
        if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
        if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
        if (body.action === 'join') return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/status')) {
        peerStatusPollCount += 1
        return new Response(JSON.stringify(finishJoinStatus ? {
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          preferredRelayId: 'tw-1',
          peers: [],
        } : {
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'connecting',
          preferredRelayId: 'tw-1',
          peers: [],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: false }), { status: 404 })
    },
  }))

  const states = []
  const refs = []
  const effects = []
  const cleanups = []
  const callbacks = []
  let hookIdx = 0
  let dirty = false

  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    return next.some((v, i) => !Object.is(v, prev[i]))
  }

  const stubs = {
    react: {
      useState(init) {
        const i = hookIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        const setState = (next) => {
          const val = typeof next === 'function' ? next(states[i]) : next
          if (!Object.is(val, states[i])) {
            states[i] = val
            dirty = true
          }
        }
        return [states[i], setState]
      },
      useRef(init) {
        const i = hookIdx++
        if (!(i in refs)) refs[i] = { current: init }
        return refs[i]
      },
      useCallback(fn, deps) {
        const i = hookIdx++
        const prev = callbacks[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) callbacks[i] = { fn, deps }
        return callbacks[i].fn
      },
      useEffect(fn, deps) {
        const i = hookIdx++
        const prev = effects[i]
        const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
        effects[i] = { fn, deps, shouldRun }
      },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
  }

  let mod
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        mod = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })

  let lastUiState
  let currentProps = {
    t: (k) => k,
    active: true,
    resumeToSelect: true,
    initialNetworkId: 'net-1',
    initialPreferredRelayId: 'sj-1',
    prepare: async () => {},
    onStep: () => {},
    onDone: () => {},
    actionsRef: { current: null },
    onStateChange: (s) => { lastUiState = s },
  }

  const renderCycle = (nextProps = currentProps) => {
    currentProps = nextProps
    hookIdx = 0
    dirty = false
    mod.PeerOAuthPairing(currentProps)
    for (let i = 0; i < effects.length; i++) {
      if (effects[i]?.shouldRun) {
        effects[i].shouldRun = false
        cleanups[i]?.()
        cleanups[i] = effects[i].fn()
      }
    }
  }

  const settle = async (nextProps = currentProps) => {
    for (let tick = 0; tick < 12; tick++) {
      renderCycle(nextProps)
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (!dirty) break
    }
    renderCycle(nextProps)
  }

  cleanup.add(() => {
    for (const fn of cleanups) fn?.()
  })

  await settle()
  assert.equal(lastUiState?.stage, 'select')

  currentProps.actionsRef.current.join()
  await settle()
  assert.equal(lastUiState?.stage, 'joining')
  assert.ok(peerStatusPollCount >= 1)

  // Simulate GatewayWizard's 5s poll delivering the updated preferredRelayId while joining.
  await settle({ ...currentProps, initialPreferredRelayId: 'tw-1' })
  assert.equal(lastUiState?.stage, 'joining')

  finishJoinStatus = true
  for (let i = 0; i < 60 && lastUiState?.stage !== 'online'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 50))
    renderCycle()
  }
  assert.equal(lastUiState?.stage, 'online')

  // Simulate Step 3 relay selection updating initialPreferredRelayId while online.
  await settle({ ...currentProps, initialPreferredRelayId: 'uk-1' })
  assert.equal(lastUiState?.stage, 'online')
})

test('active split pane uses fixed desktop height and inline self-hosted join uses compact input with inline advanced panel', () => {
  const panel = readFileSync(new URL('../src/client/wizard/PeerAdvancedJoin.tsx', import.meta.url), 'utf8')
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  assert.match(WIZARD_CSS, /\.zr-wizard-peerSplit\[data-focused="false"\]\s*\{[^}]*block-size:\s*232px;/)
  assert.match(WIZARD_CSS, /\.zr-wizard-peerSplit\[data-focused="false"\]:has\(\[data-zen-remote="official-gateway-block"\]\)\s*\{[^}]*block-size:\s*auto;\s*min-block-size:\s*232px;/)
  assert.match(WIZARD_CSS, /\.zr-wizard-peerFull\[data-active="true"\]\s*\{[^}]*position:\s*relative;/)
  assert.doesNotMatch(panel, /showModal\(|<dialog|<WizardCard/)
  assert.match(panel, /<input[\s\S]*id="zr-wizard-peer-invite"/)
  assert.match(panel, /export function PeerAdvancedPanel/)
  assert.match(panel, /<p role="alert"/)
  assert.doesNotMatch(wizard, /peerOAuthUi\.selectedName/)
  assert.doesNotMatch(wizard, /zr-wizard-stepTag/)
  assert.doesNotMatch(wizard, /<PeerAdvancedModal/)
})

test('the self-hosted result uses the shared success view only after authorization, while OAuth can return to selection', () => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  const success = readFileSync(new URL('../src/client/wizard/PeerSuccess.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /peerView\?\.configured === true && peerView\.gatewayState === 'authorized' \? \(\s+<PeerSuccess[\s\S]*?hideEdgeSelector/)
  assert.doesNotMatch(wizard, /onRetest=\{[\s\S]*checkingPeerResult/)
  assert.match(success, /if \(hideEdgeSelector\) return t\('wizard\.peer\.pairing\.primary'\)/)
  assert.match(success, /!hideEdgeSelector && \(\(status\.relayEdgeProbes/)
  assert.match(pairing, /selected !== '' && \(preview === null \|\| preview\.length > 0\)/)
  assert.match(pairing, /stage === 'online' && live !== undefined && <PeerSuccess[\s\S]*onBack=\{\(\) => \{\s*onNetworkContextChange\?\.\(null\)\s*setStage\('select'\)\s*\}\}/)
  assert.match(wizard, /sessionStorage\.setItem\(PEER_JOIN_RESUME, peerJoinMode\)[\s\S]*window\.location\.reload\(\)/)
  assert.doesNotMatch(wizard, /PEER_LIGHT_ORDER/)
})

test('initialStep and isWizardConfigured', () => {
  assert.equal(initialStep(undefined), 'pick')
  assert.equal(initialStep({ ok: true, mode: 'off' }), 'pick')
  for (const mode of ['caddy', 'external', 'cloudflared']) {
    assert.equal(initialStep({ ok: true, mode }), 'verify')
  }

  const baseWizardStatus = {
    ok: true, mode: 'off', domain: '', httpsPort: 443, publicUrl: '',
    cfTokenConfigured: false, tunnelTokenConfigured: false, caddyRunning: false,
    cloudflaredRunning: false, gatewayActualPort: 3088,
    lastHostProbe: null, lastExternalVerification: null, lastForwardedSource: null,
  }
  const base = {
    effectiveClient: false,
    wizardStatus: baseWizardStatus,
    pairedDeviceCount: 0,
    hasSavedHostConfig: false,
    tokenConfigured: false,
    clientServerUrl: '',
    clientState: undefined,
  }
  assert.equal(isWizardConfigured(base), false)
  assert.equal(isWizardConfigured({ ...base, wizardStatus: { ...baseWizardStatus, mode: 'external', publicUrl: 'https://dsh.example.com' } }), true)
  assert.equal(isWizardConfigured({ ...base, pairedDeviceCount: 1 }), true)
  assert.equal(isWizardConfigured({ ...base, hasSavedHostConfig: true }), true)
  assert.equal(isWizardConfigured({ ...base, effectiveClient: true, wizardStatus: undefined }), false)
  assert.equal(isWizardConfigured({ ...base, effectiveClient: true, wizardStatus: undefined, tokenConfigured: true, clientServerUrl: 'https://dsh.example.com', clientState: 'connected' }), true)
  assert.equal(isWizardConfigured({ ...base, effectiveClient: true, wizardStatus: undefined, pairedServerCount: 2 }), true)
  assert.equal(isWizardConfigured({ ...base, effectiveClient: true, wizardStatus: undefined, pairedServerCount: 0 }), false)
})

test('hostname/port validation, configureReadiness, and publicUrlFrom', () => {
  for (const ok of ['dsh.example.com', 'mybox', '192.168.1.10', 'a-b.cd']) {
    assert.equal(isValidHostname(ok), true, ok)
  }
  for (const bad of ['https://x', 'x/y', 'a b', 'a\nb', 'x{}', 'x:443', '-x', 'x-', '']) {
    assert.equal(isValidHostname(bad), false, bad)
  }
  assert.equal(isValidPort('443'), true)
  assert.equal(isValidPort('1'), true)
  assert.equal(isValidPort('65535'), true)
  for (const bad of ['0', '65536', '-1', '4.5', 'abc', '', '0443 ']) {
    assert.equal(isValidPort(bad), false, bad)
  }
  assert.equal(publicUrlFrom('dsh.example.com', 443), 'https://dsh.example.com')
  assert.equal(publicUrlFrom('dsh.example.com', 8443), 'https://dsh.example.com:8443')

  const caddy = { path: 'caddy', form: { domain: 'dsh.example.com', httpsPort: '8443', cfToken: 'tok', serverUrl: '' } }
  assert.deepEqual(configureReadiness(caddy.path, caddy.form), { ok: true, publicUrl: 'https://dsh.example.com:8443', httpsPort: 8443 })
  assert.equal(configureReadiness('caddy', { ...caddy.form, cfToken: '  ' }).error, 'missing-token')
  assert.equal(configureReadiness('cloudflared', { ...caddy.form, cfToken: '' }).error, 'missing-token')
  assert.equal(configureReadiness('caddy', { ...caddy.form, domain: 'a b' }).error, 'bad-domain')
  assert.equal(configureReadiness('caddy', { ...caddy.form, httpsPort: '0' }).error, 'bad-port')
  assert.deepEqual(
    configureReadiness('external', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'https://dsh.example.com/' }),
    { ok: true, publicUrl: 'https://dsh.example.com', httpsPort: 443 },
  )
  assert.equal(configureReadiness('external', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'http://dsh.example.com' }).error, 'bad-server-url')
  assert.equal(configureReadiness('external', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'https://x/app' }).error, 'bad-server-url')
  assert.equal(configureReadiness('external', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'not a url' }).error, 'bad-server-url')
  assert.deepEqual(
    configureReadiness('lan', { domain: '', httpsPort: '', cfToken: '', serverUrl: '' }),
    { ok: true, publicUrl: '', httpsPort: 443 },
  )
  assert.deepEqual(
    configureReadiness('lan', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'http://192.168.1.10:3088/' }),
    { ok: true, publicUrl: 'http://192.168.1.10:3088', httpsPort: 443 },
  )
  assert.equal(configureReadiness('lan', { domain: '', httpsPort: '', cfToken: '', serverUrl: 'ftp://192.168.1.10' }).error, 'bad-server-url')
})

test('deriveClientWizardLights, derivePeerDiscoveryLight, derivePeerWizardLights, derivePeerOverviewSummary, deriveClientServerLights', () => {
  assert.deepEqual(deriveClientWizardLights({ tokenConfigured: false, clientState: undefined }), { credential: 'pending', connection: 'pending', sync: 'pending' })
  assert.deepEqual(deriveClientWizardLights({ tokenConfigured: true, clientState: 'connected' }), { credential: 'pass', connection: 'pass', sync: 'pass' })
  assert.deepEqual(deriveClientWizardLights({ tokenConfigured: false, clientState: 'revoked' }), { credential: 'fail', connection: 'fail', sync: 'pending' })
  assert.deepEqual(deriveClientWizardLights({ tokenConfigured: true, clientState: 'unreachable' }), { credential: 'pass', connection: 'fail', sync: 'pending' })

  const light = (gatewayState, sync, mismatchCount = 0, limitReached) =>
    derivePeerDiscoveryLight({
      gatewayState,
      mismatchCount,
      ...(limitReached !== undefined ? { limitReached } : {}),
      ...(sync !== undefined ? { sync } : {}),
    })

  assert.deepEqual(light('authorized', { readyCount: 2, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }), { light: 'pass', copyKey: 'wizard.peer.syncReady' })
  assert.deepEqual(light('authorized', { readyCount: 0, mountedCandidateCount: 0, candidateCount: 0, ignoredCount: 0, mismatchCount: 0 }), { light: 'pass', copyKey: 'wizard.peer.syncWaitingPeers' })
  assert.deepEqual(light('authorized', { readyCount: 0, mountedCandidateCount: 0, candidateCount: 0, ignoredCount: 2, mismatchCount: 0 }), { light: 'pass', copyKey: 'wizard.peer.syncIgnored' })
  assert.deepEqual(light('authorized', { readyCount: 1, mountedCandidateCount: 1, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }, 0, true), { light: 'pass', copyKey: 'wizard.peer.syncReady' })
  assert.deepEqual(light('authorized', { readyCount: 0, mountedCandidateCount: 0, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }, 0, true), { light: 'pass', copyKey: 'wizard.peer.syncReady' })
  assert.deepEqual(light('authorized', { readyCount: 1, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }), { light: 'pending', copyKey: 'wizard.peer.syncPartialReady', copyParams: { ready: '1', total: '2' } })
  assert.deepEqual(light('authorized', { readyCount: 0, mountedCandidateCount: 0, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }, 0, false), { light: 'pending', copyKey: 'wizard.peer.syncPartialReady', copyParams: { ready: '0', total: '2' } })
  assert.deepEqual(light('authorized', { readyCount: 1, mountedCandidateCount: 1, candidateCount: 1, ignoredCount: 0, mismatchCount: 1 }, 1), { light: 'pass', copyKey: 'wizard.peer.syncReady' })
  assert.deepEqual(light('authorized', { readyCount: 0, mountedCandidateCount: 0, candidateCount: 0, ignoredCount: 0, mismatchCount: 1 }, 1), { light: 'fail', copyKey: 'wizard.peer.syncBlocked' })
  assert.equal(light('authorized', undefined, 1).light, 'fail')
  for (const gateway of ['connecting', 'pending-approval', 'mismatch', 'paused', 'revoked', 'offline', 'identity-error']) {
    assert.deepEqual(light(gateway, { readyCount: 2, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 }), { light: 'pending', copyKey: 'wizard.peer.syncGatewayHold' })
  }
  assert.deepEqual(light('authorized', undefined), { light: 'pending', copyKey: 'wizard.peer.syncGatewayHold' })
  assert.equal(light('unconfigured', undefined).copyKey, 'wizard.peer.notJoined')

  assert.equal(derivePeerWizardLights({ identityReady: false, gatewayState: 'unconfigured', mismatchCount: 0 }).identity, 'pending')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'unconfigured', mismatchCount: 0 }).identity, 'pass')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0 }).admission, 'pass')
  for (const amber of ['pending-approval', 'connecting', 'offline', 'unconfigured']) {
    assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: amber, mismatchCount: 0 }).admission, 'pending')
  }
  for (const red of ['mismatch', 'revoked', 'paused', 'identity-error']) {
    assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: red, mismatchCount: 0 }).admission, 'fail')
  }
  assert.deepEqual(derivePeerWizardLights({ identityReady: false, gatewayState: 'identity-error', mismatchCount: 0 }), { identity: 'fail', admission: 'fail', discovery: 'pending' })
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0, sync: { readyCount: 2, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 } }).discovery, 'pass')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0, sync: { readyCount: 1, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 } }).discovery, 'pending')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0, sync: { readyCount: 0, mountedCandidateCount: 0, candidateCount: 0, ignoredCount: 0, mismatchCount: 0 } }).discovery, 'pass')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0, sync: { readyCount: 0, mountedCandidateCount: 0, candidateCount: 0, ignoredCount: 0, mismatchCount: 1 } }).discovery, 'fail')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 0 }).discovery, 'pending')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'authorized', mismatchCount: 1 }).discovery, 'fail')
  assert.equal(derivePeerWizardLights({ identityReady: true, gatewayState: 'connecting', mismatchCount: 0, sync: { readyCount: 2, mountedCandidateCount: 2, candidateCount: 2, ignoredCount: 0, mismatchCount: 0 } }).discovery, 'pending')

  const pRow = (path, over = {}) => ({
    nodeId: over.nodeId ?? 'aaaa1111', name: over.name ?? '书房电脑',
    mounted: over.mounted ?? true, path, rttMs: over.rttMs ?? 3, ...over,
  })
  assert.deepEqual(derivePeerOverviewSummary([], {}), {
    totalCount: 0, directCount: 0, relayCount: 0, mismatchCount: 0, offlineCount: 0,
    mountedCount: undefined, maxServers: undefined, maxPeers: undefined, limitReached: undefined,
    connectionLight: 'pending', devicesLight: 'pending',
  })
  const mix = derivePeerOverviewSummary([
    pRow('lan', { nodeId: 'a' }), pRow('p2p', { nodeId: 'b', mounted: false }),
    pRow('relay', { nodeId: 'c' }), pRow('offline', { nodeId: 'd', mounted: false, rttMs: null }),
  ], { maxPeers: 16, maxServers: 3, mountedCount: 2, limitReached: false })
  assert.equal(mix.totalCount, 4)
  assert.equal(mix.directCount, 2)
  assert.equal(mix.relayCount, 1)
  assert.equal(mix.offlineCount, 1)
  assert.equal(mix.mountedCount, 2)
  assert.equal(mix.maxServers, 3)
  assert.equal(mix.maxPeers, 16)
  assert.equal(mix.limitReached, false)
  assert.equal(mix.connectionLight, 'pending')
  assert.equal(mix.devicesLight, 'pass')
  assert.equal(derivePeerOverviewSummary([pRow('lan', { nodeId: 'a' }), pRow('p2p', { nodeId: 'b' }), pRow('relay', { nodeId: 'c' })], { maxPeers: 8, maxServers: 3, mountedCount: 1, limitReached: false }).connectionLight, 'pass')
  const full = derivePeerOverviewSummary(Array.from({ length: 3 }, (_, i) => pRow('lan', { nodeId: `node${i}` })), { maxPeers: 16, maxServers: 3, mountedCount: 3, limitReached: true })
  assert.equal(full.limitReached, true)
  assert.equal(full.devicesLight, 'fail')
  assert.equal(full.connectionLight, 'pass')
  assert.equal(derivePeerOverviewSummary([pRow('lan'), pRow('lan', { nodeId: 'b' }), pRow('lan', { nodeId: 'c', mounted: false })], { maxPeers: 16, maxServers: 2, mountedCount: 2, limitReached: true }).devicesLight, 'fail')
  const overCap = derivePeerOverviewSummary(Array.from({ length: 5 }, (_, i) => pRow('lan', { nodeId: `node${i}` })), { maxPeers: 16, maxServers: 3, mountedCount: 5, limitReached: true })
  assert.equal(overCap.limitReached, true)
  assert.equal(overCap.mountedCount, 5)
  assert.equal(overCap.devicesLight, 'fail')
  const unknown = derivePeerOverviewSummary([pRow('lan')], {})
  assert.equal(unknown.mountedCount, undefined)
  assert.equal(unknown.maxServers, undefined)
  assert.equal(unknown.limitReached, undefined)
  assert.equal(unknown.devicesLight, 'pending')
  assert.equal(derivePeerOverviewSummary([], { mountedCount: 2, maxServers: 3 }).limitReached, false)
  assert.equal(derivePeerOverviewSummary([], { mountedCount: 3, maxServers: 3 }).limitReached, true)
  assert.equal(derivePeerOverviewSummary([], { mountedCount: 2 }).limitReached, undefined)
  const blocked = derivePeerOverviewSummary([pRow('lan', { nodeId: 'a' }), pRow('mismatch', { nodeId: 'b', mounted: false, rttMs: null })], {})
  assert.equal(blocked.mismatchCount, 1)
  assert.equal(blocked.devicesLight, 'fail')
  assert.equal(blocked.connectionLight, 'fail')
  const soloJoined = derivePeerOverviewSummary([], { maxPeers: 8, maxServers: 3, mountedCount: 0, limitReached: false }, { includeSelf: true })
  assert.equal(soloJoined.totalCount, 1)
  assert.equal(soloJoined.devicesLight, 'pass')
  assert.equal(soloJoined.connectionLight, 'pending')
  assert.equal(soloJoined.limitReached, false)
  assert.equal(soloJoined.mountedCount, 0)

  const sRow = (state, extra = {}) => ({
    entryId: 'e1', serverId: 's1', serverUrl: 'http://x.local:3088', serverName: 'srv',
    displayName: 'srv', state, nextRetryAt: undefined, lastError: '', compat: undefined, pluginBridge: [], ...extra,
  })
  assert.deepEqual(deriveClientServerLights(undefined), { credential: 'pending', connection: 'pending', sync: 'pending' })
  assert.deepEqual(deriveClientServerLights(sRow('connected')), { credential: 'pass', connection: 'pass', sync: 'pass' })
  assert.deepEqual(deriveClientServerLights(sRow('connected', { compat: { mismatchedGroups: ['session'], recentCalls: [] } })), { credential: 'pass', connection: 'pass', sync: 'fail' })
  assert.deepEqual(deriveClientServerLights(sRow('revoked')), { credential: 'fail', connection: 'fail', sync: 'pending' })
  assert.deepEqual(deriveClientServerLights(sRow('unreachable')), { credential: 'pass', connection: 'fail', sync: 'pending' })
  assert.deepEqual(deriveClientServerLights(sRow('incompatible')), { credential: 'pass', connection: 'fail', sync: 'pending' })
})

test('formSeedOf, upstreamPortOf, deriveWizardLights, failure copies, route constants, pairingSecondsLeft, registerGatewayWizard, targetHostSaveRole', () => {
  const configured = {
    ok: true, mode: 'caddy', domain: 'dsh.example.com', httpsPort: 8443,
    publicUrl: 'https://dsh.example.com:8443', cfTokenConfigured: true, tunnelTokenConfigured: false,
    caddyRunning: false, cloudflaredRunning: false, gatewayActualPort: 4088,
    lastHostProbe: null, lastExternalVerification: null, lastForwardedSource: null,
  }
  assert.deepEqual(formSeedOf(configured), {
    domain: 'dsh.example.com', httpsPort: '8443', serverUrl: 'https://dsh.example.com:8443', path: 'caddy',
  })
  assert.deepEqual(formSeedOf({ ...configured, mode: 'off', domain: '', httpsPort: 443, publicUrl: '' }), {
    domain: '', httpsPort: '', serverUrl: '', path: undefined,
  })
  assert.deepEqual(formSeedOf(undefined).path, undefined)

  assert.equal(upstreamPortOf(undefined), 3088)
  assert.equal(upstreamPortOf({ ...configured, gatewayActualPort: null }), 3088)
  assert.equal(upstreamPortOf({ ...configured, gatewayActualPort: 4088 }), 4088)
  assert.equal(upstreamPortOf({ ...configured, gatewayActualPort: 0 }), 3088)

  assert.deepEqual(deriveWizardLights({ gatewayReachable: false, poll: undefined }), { gateway: 'fail', publicUrl: 'pending', pairing: 'pending' })
  assert.deepEqual(deriveWizardLights({ gatewayReachable: true, poll: undefined }), { gateway: 'pass', publicUrl: 'pending', pairing: 'pending' })
  for (const result of ['not-started', 'pending', 'stale', 'code-expired']) {
    const lights = deriveWizardLights({ gatewayReachable: true, poll: { result } })
    assert.equal(lights.publicUrl, 'pending')
    assert.equal(lights.pairing, 'pending')
  }
  assert.deepEqual(deriveWizardLights({ gatewayReachable: true, poll: { result: 'pass', deviceId: 'd1', at: 1 } }), { gateway: 'pass', publicUrl: 'pass', pairing: 'pass' })
  assert.deepEqual(deriveWizardLights({ gatewayReachable: true, poll: { result: 'cookie-insecure', deviceId: 'd1' } }), { gateway: 'pass', publicUrl: 'fail', pairing: 'fail' })
  assert.deepEqual(deriveWizardLights({ gatewayReachable: true, poll: { result: 'pending' }, startResult: { ok: true, pairingCode: 'ABCD1234', publicUrl: 'https://dsh.example.com', expiresAt: 1000 } }), { gateway: 'pass', publicUrl: 'pass', pairing: 'pending' })
  assert.deepEqual(deriveWizardLights({ gatewayReachable: true, poll: undefined, startResult: { ok: false, reason: 'probe-failed', detail: { kind: 'reached', root: 'unexpected-401', admin: 'gateway-admin-403' } } }), { gateway: 'pass', publicUrl: 'fail', pairing: 'pending' })

  assert.equal(caddyFailureCopy('missing-token').key, 'wizard.caddy.failMissingToken')
  assert.equal(caddyFailureCopy('already-running').key, 'wizard.caddy.failAlreadyRunning')
  assert.deepEqual(caddyFailureCopy('bad-config', 'bad-domain'), { key: 'wizard.caddy.failBadConfig', params: { detail: 'bad-domain' } })
  const download = caddyFailureCopy('download-failed', undefined, 'https://caddyserver.com/download')
  assert.equal(download.key, 'wizard.caddy.failDownload')
  assert.equal(download.installUrl, 'https://caddyserver.com/download')
  assert.equal(caddyFailureCopy('validate-failed').key, 'wizard.caddy.failValidate')
  assert.equal(caddyFailureCopy('spawn-failed').key, 'wizard.caddy.failSpawn')
  assert.equal(caddyFailureCopy('something-new').key, 'wizard.caddy.failSpawn')

  assert.equal(WIZARD_CF_TOKEN_ROUTE, HOST_CF_TOKEN_ROUTE)
  assert.equal(WIZARD_RELAY_PROBE_ROUTE, HOST_RELAY_PROBE_ROUTE)
  assert.equal(WIZARD_CADDY_START_ROUTE, HOST_CADDY_START_ROUTE)
  assert.equal(WIZARD_CADDY_STOP_ROUTE, HOST_CADDY_STOP_ROUTE)
  assert.equal(WIZARD_CADDY_STATUS_ROUTE, HOST_CADDY_STATUS_ROUTE)
  assert.equal(WIZARD_TUNNEL_TOKEN_ROUTE, HOST_TUNNEL_TOKEN_ROUTE)
  assert.equal(WIZARD_TUNNEL_CHECK_ROUTE, HOST_TUNNEL_CHECK_ROUTE)
  assert.equal(WIZARD_TUNNEL_SETUP_ROUTE, HOST_TUNNEL_SETUP_ROUTE)
  assert.equal(WIZARD_TUNNEL_STATUS_ROUTE, HOST_TUNNEL_STATUS_ROUTE)
  assert.equal(WIZARD_TUNNEL_STOP_ROUTE, HOST_TUNNEL_STOP_ROUTE)

  for (const [reason, key] of [
    ['tunnel-conflict', 'wizard.tunnel.conflict'],
    ['zone-not-found', 'wizard.tunnel.zoneNotFound'],
    ['dns-conflict', 'wizard.tunnel.dnsConflict'],
    ['auth', 'wizard.tunnel.auth'],
    ['network', 'wizard.tunnel.network'],
    ['no-token', 'wizard.tunnel.noToken'],
    ['bad-domain', 'wizard.tunnel.badDomain'],
    ['spawn-failed', 'wizard.tunnel.spawnFailed'],
  ]) {
    const copy = tunnelFailureCopy(reason, 'd')
    assert.equal(copy.key, key)
    if (reason === 'spawn-failed' || reason === 'dns-conflict') assert.deepEqual(copy.params, { detail: 'd' })
  }
  assert.deepEqual(tunnelFailureCopy('anything-new'), { key: 'wizard.tunnel.api', params: { detail: 'anything-new' } })
  assert.deepEqual(tunnelCheckCopy({ ok: true, onCloudflare: true, zoneId: 'z' }), { key: 'wizard.check.okOnCf', tone: 'ok' })
  assert.equal(tunnelCheckCopy({ ok: true, onCloudflare: false, zoneId: null }).tone, 'error')
  assert.equal(tunnelCheckCopy({ ok: false, reason: 'network' }).key, 'wizard.check.failed')

  const now = 1_000_000
  assert.equal(pairingSecondsLeft(now + 59_500, now), 60)
  assert.equal(pairingSecondsLeft(now + 1000, now), 1)
  assert.equal(pairingSecondsLeft(now, now), 0)
  assert.equal(pairingSecondsLeft(now - 5000, now), 0)

  const slotsInjected = []
  const slotsRegistered = []
  let formsCallback
  registerGatewayWizard({
    effect: () => () => {},
    inject(services, cb) { if (services.includes('configForms')) formsCallback = cb },
  }, () => null)
  assert.equal(typeof formsCallback, 'function')
  const formsEffects = []
  formsCallback({
    effect(producer, label) { formsEffects.push({ label, producer }); return () => {} },
    configForms: { get: () => ({ getSnapshot: () => ({ status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true }), subscribe: () => () => {}, mutate: async () => true }) },
    slots: {
      inject(name, factory) { slotsInjected.push(name); factory(); return () => {} },
      register(options, component) { slotsRegistered.push({ options, component }); return () => {} },
    },
  })
  const sectionEffect = formsEffects.find((entry) => entry.label === 'dsh-zen-remote: wizard section')
  assert.ok(sectionEffect !== undefined)
  sectionEffect.producer()
  assert.deepEqual(slotsInjected, ['plugins.bundle.config'])
  assert.equal(slotsRegistered.length, 1)
  assert.equal(slotsRegistered[0].options.name, 'plugins.bundle.config')
  assert.equal(slotsRegistered[0].options.key, WIZARD_BUNDLE_KEY)
  assert.equal(slotsRegistered[0].options.key, 'dsh-zen-remote')

  assert.equal(targetHostSaveRole(false), 'host')
  assert.equal(targetHostSaveRole(true), 'peer')
})

test('zh/en carry identical key sets, wizard keys + card step contracts + retired keys + banned copy', () => {
  const WIZARD_KEYS = [
    'wizard.title', 'wizard.subtitle', 'wizard.off',
    'wizard.step.pick', 'wizard.step.configure', 'wizard.step.verify',
    'wizard.path.caddy', 'wizard.path.caddyDesc', 'wizard.path.external', 'wizard.path.externalDesc',
    'wizard.path.cloudflared', 'wizard.path.cloudflaredDesc',
    'wizard.next', 'wizard.back', 'wizard.domain', 'wizard.domainHint', 'wizard.httpsPort',
    'wizard.cfToken', 'wizard.cfTokenHint', 'wizard.cfTokenHowTo', 'wizard.serverUrl', 'wizard.serverUrlHint',
    'wizard.proxySnippet', 'wizard.badDomain', 'wizard.badPort', 'wizard.missingToken', 'wizard.badServerUrl',
    'wizard.verify.gateway', 'wizard.verify.public', 'wizard.verify.pairing',
    'wizard.light.pass', 'wizard.light.pending', 'wizard.light.fail',
    'wizard.startVerify', 'wizard.reverify', 'wizard.pairingCode', 'wizard.pairingSeconds', 'wizard.qrHint',
    'wizard.verifyPass', 'wizard.verifyCookieInsecure', 'wizard.verifyExpired', 'wizard.verifyStale',
    'wizard.verifyPending', 'wizard.verifyNotStarted',
    'wizard.startFailed', 'wizard.startFailedProbe', 'wizard.startFailedRuntime', 'wizard.startFailedGateway',
    'wizard.startFailedPair', 'wizard.startFailedUrl',
    'wizard.remoteOnly', 'wizard.notWired',
    'wizard.card.proxyTitle', 'wizard.card.proxyCheck', 'wizard.card.tokenTitle', 'wizard.card.copy',
    'wizard.card.copied', 'wizard.card.close',
    'wizard.card.tokenStep1', 'wizard.card.tokenStep2', 'wizard.card.tokenStep3', 'wizard.card.tokenStep4',
    'wizard.card.tokenStep5', 'wizard.card.tokenStep6', 'wizard.card.tokenStep7', 'wizard.card.tokenStep8',
    'wizard.card.tokenPerms', 'wizard.card.tokenPermDns', 'wizard.card.tokenPermDnsWhy',
    'wizard.card.tokenPermTunnel', 'wizard.card.tokenPermTunnelWhy',
    'wizard.card.tokenPermAccount', 'wizard.card.tokenPermAccountWhy',
    'wizard.card.tokenPermZoneRead', 'wizard.card.tokenPermZoneReadWhy',
    'wizard.card.tokenPaste', 'wizard.card.tokenUse',
    'wizard.ingress',
    'wizard.caddy.start', 'wizard.caddy.stop', 'wizard.caddy.running', 'wizard.caddy.stopped',
    'wizard.caddy.neverStarted', 'wizard.caddy.startOk', 'wizard.caddy.startFailed',
    'wizard.caddy.failDownload', 'wizard.caddy.failValidate', 'wizard.caddy.failAlreadyRunning',
    'wizard.caddy.failMissingToken', 'wizard.caddy.failNoDomain', 'wizard.caddy.failBadConfig',
    'wizard.caddy.failSpawn',
    'wizard.token.saved', 'wizard.token.saveFailed',
    'wizard.tunnel.setup', 'wizard.tunnel.stop', 'wizard.tunnel.running', 'wizard.tunnel.stopped',
    'wizard.tunnel.neverStarted', 'wizard.tunnel.ok', 'wizard.tunnel.conflict', 'wizard.tunnel.useExisting',
    'wizard.tunnel.zoneNotFound', 'wizard.tunnel.dnsConflict', 'wizard.tunnel.auth', 'wizard.tunnel.network', 'wizard.tunnel.api',
    'wizard.tunnel.spawnFailed', 'wizard.tunnel.noToken', 'wizard.tunnel.badDomain', 'wizard.tunnel.checking',
    'wizard.check.okOnCf', 'wizard.check.okNotOnCf', 'wizard.check.failed',
    'wizard.card.migrateTitle', 'wizard.card.migrateRecheck',
    'wizard.card.migrateStep1', 'wizard.card.migrateStep2', 'wizard.card.migrateStep3',
    'wizard.card.migrateStep4', 'wizard.card.migrateStep5', 'wizard.card.migrateStep6',
    'wizard.card.portForwardTitle',
    'wizard.card.portForwardStep1', 'wizard.card.portForwardStep2', 'wizard.card.portForwardStep3',
    'wizard.card.portForwardStep4',
    'wizard.portForwardEntry', 'wizard.migrateEntry', 'wizard.caddy.starting',
    'wizard.overview.roleLabel', 'wizard.overview.gatewayLabel', 'wizard.overview.gatewayReady',
    'wizard.overview.gatewayDown', 'wizard.overview.ingressLabel', 'wizard.overview.devicesLabel',
    'wizard.overview.devicesSummary', 'wizard.overview.devicesNone', 'wizard.overview.clientCredLabel',
    'wizard.overview.clientConnLabel', 'wizard.overview.clientServerLabel', 'wizard.overview.startSetup',
    'wizard.overview.reconfigure', 'wizard.overview.pairPhone', 'wizard.overview.pairDesktop',
    'wizard.overview.clientDetail', 'wizard.overview.emptyIntro',
    'wizard.modal.title', 'wizard.modal.stepTag', 'wizard.modal.step1Desc', 'wizard.modal.step2Desc',
    'wizard.modal.step3Desc', 'wizard.modal.selectedPlan', 'wizard.modal.cancel',
    'wizard.modal.saveAndNext', 'wizard.modal.finish',
    'wizard.light.probing', 'wizard.overview.manageDevices',
    'wizard.devicesModal.title', 'wizard.devicesModal.subtitle', 'wizard.devicesModal.retest',
    'wizard.overview.clientSyncLabel', 'wizard.overview.syncOk', 'wizard.overview.syncBad', 'wizard.overview.syncPending',
    'wizard.overview.clientOnlineCount', 'wizard.overview.clientOfflineCount', 'wizard.overview.clientRevokedCount',
    'wizard.overview.clientAllOnline', 'wizard.overview.clientServersLabel', 'wizard.overview.clientPairedFull',
    'wizard.overview.clientPairedNames', 'wizard.overview.limitNote',
    'wizard.overview.manageServers', 'wizard.overview.addServer',
    'wizard.serversModal.title', 'wizard.serversModal.subtitle', 'wizard.serversModal.viewStatus',
    'wizard.client.poolCapNote', 'wizard.client.continueAdd', 'wizard.client.serverPicker',
    'wizard.desktop.addressFallback', 'wizard.desktop.copiedText',
    'wizard.role.peer', 'wizard.role.peerDesc', 'wizard.role.peerPickNote',
    'wizard.peer.modeInvite', 'wizard.peer.modeGateway',
    'wizard.peer.inviteUri', 'wizard.peer.inviteUriHint', 'wizard.peer.inviteUriPlaceholder',
    'wizard.peer.gatewayUrl', 'wizard.peer.gatewayUrlHint', 'wizard.peer.gatewayUrlPlaceholder',
    'wizard.peer.selectNetwork', 'wizard.peer.selectNetworkHint', 'wizard.peer.requestJoin',
    'wizard.peer.advancedSummary', 'wizard.peer.advancedGateway', 'wizard.peer.advancedGatewayPlaceholder',
    'wizard.peer.advancedGatewayHint', 'wizard.peer.advancedNetworkId', 'wizard.peer.advancedNetworkIdPlaceholder',
    'wizard.peer.advancedNetworkIdHint', 'wizard.peer.advancedJoinKey', 'wizard.peer.advancedJoinKeyHint',
    'wizard.peer.advancedBadGateway', 'wizard.peer.advancedBadNetworkId',
    'wizard.peer.advancedBadJoinKey', 'wizard.peer.joinMethod', 'wizard.peer.modeAdvanced', 'wizard.peer.saveAdvanced',
    'wizard.peer.join', 'wizard.peer.joining', 'wizard.peer.rejoin', 'wizard.peer.leave',
    'wizard.peer.leaveConfirm',
    'wizard.peer.lightIdentity', 'wizard.peer.lightAdmission', 'wizard.peer.lightDiscovery',
    'wizard.peer.pendingApproval', 'wizard.peer.joinFailed', 'wizard.peer.joinInvalid',
    'wizard.peer.joinGatewayInvalid', 'wizard.peer.joinGatewayUnreachable',
    'wizard.peer.joinNoNetwork', 'wizard.peer.joinManualDisabled',
    'wizard.peer.gatewayEmail', 'wizard.peer.gatewayEmailPlaceholder',
    'wizard.peer.gatewayPassword', 'wizard.peer.gatewayPasswordPlaceholder',
    'wizard.peer.joinCredentialsRequired', 'wizard.peer.joinAuthFailed',
    'wizard.peer.joinSelectionExpired', 'wizard.peer.joinRateLimited',
    'wizard.peer.revokedBanner', 'wizard.peer.dismissRevoked', 'wizard.peer.leaveOfflineNote',
    'wizard.peer.connecting', 'wizard.peer.offline', 'wizard.peer.revoked', 'wizard.peer.mismatch',
    'wizard.peer.notJoined',
    'wizard.overview.peerNodeLabel', 'wizard.overview.peerNetworkLabel', 'wizard.overview.peerNetworkNone',
    'wizard.overview.peerConnLabel', 'wizard.overview.peerConnSummary', 'wizard.overview.peerConnNone',
    'wizard.overview.peerDevicesLabel',
    'wizard.overview.peerMountCount', 'wizard.overview.peerNetworkCount', 'wizard.overview.peerMountedCount',
    'wizard.overview.peerMountFull',
    'wizard.overview.peerNetworkCapNote', 'wizard.overview.peerMountedDiscovered', 'wizard.overview.peerDiscoveredCount',
    'wizard.peer.devicesModalTitle', 'wizard.peer.devicesModalSubtitle', 'wizard.peer.devicesModalEmpty',
    'wizard.peer.pairing.latency', 'wizard.peer.pairing.latencyNote',
    'wizard.peer.devicePathLan', 'wizard.peer.devicePathP2p', 'wizard.peer.devicePathRelay',
    'wizard.peer.devicePathRelayDemoted',
    'wizard.peer.devicePathOffline', 'wizard.peer.devicePathMismatch', 'wizard.peer.deviceRtt',
    'wizard.peer.deviceMount', 'wizard.peer.deviceIgnore',
    'wizard.peer.mismatchNote', 'wizard.peer.trustNew', 'wizard.peer.trustOk', 'wizard.peer.actionFailed',
    'wizard.peer.pwaSectionTitle', 'wizard.peer.switchRole', 'wizard.peer.pairPhone',
    'wizard.peer.configurePhoneAccess', 'wizard.peer.managePairedDevices',
    'settings.peer.title', 'settings.peer.subtitle', 'settings.peer.notConfigured',
  ]

  for (const [prefix, expected] of Object.entries({ tokenStep: 8, migrateStep: 6, portForwardStep: 4 })) {
    const keys = Object.keys(zh).filter((key) => key.startsWith(`wizard.card.${prefix}`))
    assert.equal(keys.length, expected)
    for (let i = 1; i <= expected; i++) assert.ok(keys.includes(`wizard.card.${prefix}${i}`))
  }
  assert.ok(zh['wizard.card.portForwardStep3'].includes('{port}'))
  assert.ok(en['wizard.card.portForwardStep3'].includes('{port}'))

  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort())
  for (const key of WIZARD_KEYS) {
    assert.equal(typeof zh[key], 'string', `zh missing ${key}`)
    assert.equal(typeof en[key], 'string', `en missing ${key}`)
  }

  for (const [locale, dict] of [['zh', zh], ['en', en]]) {
    for (const key of ['wizard.overview.peerDevicesCount', 'wizard.overview.peerDevicesFull']) {
      assert.ok(!(key in dict), `${locale} must not carry retired ${key}`)
    }
    for (const [key, value] of Object.entries(dict)) {
      assert.ok(!String(value).includes('互通端'), `${locale} ${key} uses banned word`)
    }
  }
})

test('browser snippet mirrors are byte-identical to host templates', () => {
  const SNIPPET_INPUT = { domain: 'dsh.example.com', upstreamHost: '127.0.0.1', upstreamPort: 4088 }
  assert.equal(nginxSnippetText(SNIPPET_INPUT), nginxSnippet(SNIPPET_INPUT).text)
  assert.equal(caddySnippetText(SNIPPET_INPUT), caddySnippet(SNIPPET_INPUT).text)
  assert.deepEqual(luckyStepTexts(SNIPPET_INPUT), luckySteps(SNIPPET_INPUT).steps)
  const enInput = { ...SNIPPET_INPUT, lang: 'en' }
  assert.equal(nginxSnippetText(enInput), nginxSnippet(enInput).text)
  assert.equal(caddySnippetText(enInput), caddySnippet(enInput).text)
  assert.deepEqual(luckyStepTexts(enInput), luckySteps(enInput).steps)
  for (const bad of [{ ...SNIPPET_INPUT, domain: 'a b' }, { ...SNIPPET_INPUT, upstreamHost: 'x/y' }, { ...SNIPPET_INPUT, upstreamPort: 0 }]) {
    assert.equal(nginxSnippetText(bad), null)
    assert.equal(caddySnippetText(bad), null)
    assert.equal(luckyStepTexts(bad), null)
  }
})

test('QR encoder produces decodable RS + BCH symbols across versions', () => {
  const EXP = new Uint8Array(512)
  const LOG = new Uint8Array(256)
  let x = 1
  for (let i = 0; i < 255; i++) {
    EXP[i] = x
    LOG[x] = i
    x <<= 1
    if (x & 0x100) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]])
  const syndromes = (codewords, eccLen) => {
    const out = []
    for (let i = 0; i < eccLen; i++) {
      let sum = 0
      for (const byte of codewords) sum = gfMul(sum, EXP[i]) ^ byte
      out.push(sum)
    }
    return out
  }
  const BLOCK_SPEC = {
    21: { blocks: 1, dataPerBlock: 19, eccPerBlock: 7 },
    25: { blocks: 1, dataPerBlock: 34, eccPerBlock: 10 },
    29: { blocks: 1, dataPerBlock: 55, eccPerBlock: 15 },
    33: { blocks: 1, dataPerBlock: 80, eccPerBlock: 20 },
    37: { blocks: 1, dataPerBlock: 108, eccPerBlock: 26 },
    41: { blocks: 2, dataPerBlock: 68, eccPerBlock: 18 },
    45: { blocks: 2, dataPerBlock: 78, eccPerBlock: 20 },
    49: { blocks: 2, dataPerBlock: 97, eccPerBlock: 24 },
  }

  for (const text of [
    'https://dsh.example.com',
    'HELLO',
    'x'.repeat(106),
    'https://d-c9e50f7a1a0524b7.pwa.example.test/lan-gate/hosted/redeem?ticket=53d5f4c105a40bcda5da9baa64bf12dc547f3a8c1e48fa30',
    'y'.repeat(192),
    'a',
  ]) {
    const matrix = qrMatrix(text)
    assert.ok(matrix !== null, `expected matrix for length ${text.length}`)
    const n = matrix.length
    assert.ok([21, 25, 29, 33, 37, 41, 45, 49].includes(n))

    const FINDER = [
      [1, 1, 1, 1, 1, 1, 1],
      [1, 0, 0, 0, 0, 0, 1],
      [1, 0, 1, 1, 1, 0, 1],
      [1, 0, 1, 1, 1, 0, 1],
      [1, 0, 1, 1, 1, 0, 1],
      [1, 0, 0, 0, 0, 0, 1],
      [1, 1, 1, 1, 1, 1, 1],
    ]
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let dr = 0; dr < 7; dr++) {
        for (let dc = 0; dc < 7; dc++) {
          assert.equal(matrix[r0 + dr][c0 + dc], FINDER[dr][dc] === 1)
        }
      }
    }
    for (let i = 8; i < n - 8; i++) assert.equal(matrix[6][i], i % 2 === 0)
    for (let i = 8; i < n - 8; i++) assert.equal(matrix[i][6], i % 2 === 0)
    assert.equal(matrix[n - 8][8], true)

    const decodeFormat = (bits) => {
      let value = 0
      for (let i = 0; i < 15; i++) value |= (bits[i] ? 1 : 0) << i
      assert.equal(value, 0x77c4)
      const unmasked = value ^ 0x5412
      const data = unmasked >> 10
      let rem = data << 10
      for (let i = 4; i >= 0; i--) if ((rem >>> (i + 10)) & 1) rem ^= 0x537 << i
      assert.equal(((data << 10) | rem) ^ 0x5412, value)
      assert.equal(data >> 3, 0b01)
      assert.equal(data & 0b111, 0)
    }
    const formatBits = []
    for (let i = 0; i <= 5; i++) formatBits[14 - i] = matrix[8][i]
    formatBits[8] = matrix[8][7]
    formatBits[7] = matrix[8][8]
    formatBits[6] = matrix[7][8]
    for (let i = 9; i <= 14; i++) formatBits[14 - i] = matrix[14 - i][8]
    decodeFormat(formatBits)
    const formatBits2 = []
    for (let i = 0; i <= 6; i++) formatBits2[14 - i] = matrix[n - 1 - i][8]
    for (let i = 7; i <= 14; i++) formatBits2[14 - i] = matrix[8][n - 15 + i]
    assert.deepEqual(formatBits2, formatBits)

    const reserved = Array.from({ length: n }, () => new Array(n).fill(false))
    const mark = (r, c) => { if (r >= 0 && r < n && c >= 0 && c < n) reserved[r][c] = true }
    for (let i = 0; i < 9; i++) { mark(8, i); mark(i, 8) }
    for (let i = 0; i < 8; i++) { mark(n - 1 - i, 8); mark(8, n - 1 - i) }
    mark(n - 8, 8)
    for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) mark(r0 + dr, c0 + dc)
      }
    }
    for (let i = 0; i < n; i++) { mark(6, i); mark(i, 6) }
    const CENTERS = { 25: [6, 18], 29: [6, 22], 33: [6, 26], 37: [6, 30], 41: [6, 34], 45: [6, 22, 38], 49: [6, 24, 42] }[n]
    if (CENTERS !== undefined) {
      const windows = [[0, 0], [0, n - 7], [n - 7, 0]].map(([r0, c0]) => [r0 - 1, r0 + 7, c0 - 1, c0 + 7])
      for (const r of CENTERS) {
        for (const c of CENTERS) {
          if (windows.some(([r1, r2, c1, c2]) => r >= r1 && r <= r2 && c >= c1 && c <= c2)) continue
          for (let dr = -2; dr <= 2; dr++) {
            for (let dc = -2; dc <= 2; dc++) mark(r + dr, c + dc)
          }
        }
      }
    }
    if (n >= 45) {
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 3; j++) {
          mark(i, n - 11 + j)
          mark(n - 11 + j, i)
        }
      }
    }

    const stream = []
    let inc = -1
    let row = n - 1
    for (let right = n - 1; right >= 0; right -= 2) {
      if (right === 6) right = 5
      while (true) {
        for (let c = 0; c < 2; c++) {
          if (!reserved[row][right - c]) {
            const bit = matrix[row][right - c]
            stream.push((row + (right - c)) % 2 === 0 ? !bit : bit)
          }
        }
        row += inc
        if (row < 0 || row >= n) { row -= inc; inc = -inc; break }
      }
    }
    const codewords = []
    for (let i = 0; i + 8 <= stream.length; i += 8) {
      let byte = 0
      for (let j = 0; j < 8; j++) byte = (byte << 1) | (stream[i + j] ? 1 : 0)
      codewords.push(byte)
    }
    const spec = BLOCK_SPEC[n]
    assert.equal(codewords.length, spec.blocks * (spec.dataPerBlock + spec.eccPerBlock))
    const totalData = spec.blocks * spec.dataPerBlock
    const recoveredData = []
    for (let b = 0; b < spec.blocks; b++) {
      const blk = []
      for (let col = 0; col < spec.dataPerBlock; col++) {
        const byte = codewords[col * spec.blocks + b]
        blk.push(byte)
        recoveredData[b * spec.dataPerBlock + col] = byte
      }
      for (let col = 0; col < spec.eccPerBlock; col++) {
        blk.push(codewords[totalData + col * spec.blocks + b])
      }
      for (const s of syndromes(blk, spec.eccPerBlock)) assert.equal(s, 0)
    }

    let bitIndex = 0
    const readBit = () => {
      const byte = recoveredData[bitIndex >> 3]
      const bit = (byte >> (7 - (bitIndex & 7))) & 1
      bitIndex += 1
      return bit
    }
    const readBits = (count) => {
      let value = 0
      for (let i = 0; i < count; i++) value = (value << 1) | readBit()
      return value
    }
    assert.equal(readBits(4), 0b0100)
    const length = readBits(8)
    const payload = new TextDecoder().decode(Uint8Array.from({ length }, () => readBits(8)))
    assert.equal(payload, text)
  }

  assert.equal(qrMatrix('x'.repeat(193)), null)
})

test('T7 pure helpers: shouldShowLegacyGatewayModal / shouldShowPeerVersionPrompt / versionDismissKey', async () => {
  const {
    derivePeerStatusView,
    versionDismissKey,
    shouldShowPeerVersionPrompt,
    shouldShowLegacyGatewayModal,
  } = await import('../src/client-data/settings-form.ts')

  assert.equal(
    versionDismissKey('gateway', 'https://gw.example.com:19393/path#secret', 'v0.2.0'),
    'zr:version-dismiss:gateway:https://gw.example.com:19393:0.2.0',
  )
  assert.equal(
    versionDismissKey('plugin', '', '2.6.0'),
    'zr:version-dismiss:plugin:global:2.6.0',
  )

  const legacyView = derivePeerStatusView({
    configured: true,
    nodeId: 'abcd1234',
    gatewayState: 'authorized',
    peers: [],
    versionSync: {
      pluginVersion: '2.5.1',
      gatewayVersion: '0.1.0',
      recommendedGatewayVersion: '0.2.0',
      wireCompatLevel: 1,
      gatewayOutdated: true,
      pluginOutdated: false,
      newerPluginVersion: null,
      inferredLegacyGateway: true,
      gatewayConsoleUrl: 'https://gw.example.com:19393',
    },
  })
  assert.equal(
    shouldShowLegacyGatewayModal(legacyView, { sessionDismissed: false, permanentDismissed: false }),
    true,
  )
  assert.equal(
    shouldShowLegacyGatewayModal(legacyView, { sessionDismissed: true, permanentDismissed: false }),
    false,
  )
  assert.equal(
    shouldShowLegacyGatewayModal(legacyView, { sessionDismissed: false, permanentDismissed: true }),
    false,
  )
  assert.equal(
    shouldShowLegacyGatewayModal(
      { ...legacyView, gatewayState: 'connecting' },
      { sessionDismissed: false, permanentDismissed: false },
    ),
    false,
  )

  const modernOutdatedView = derivePeerStatusView({
    configured: true,
    nodeId: 'abcd1234',
    gatewayState: 'authorized',
    peers: [],
    versionSync: {
      pluginVersion: '2.5.1',
      gatewayVersion: '0.2.0',
      recommendedGatewayVersion: '0.3.0',
      wireCompatLevel: 1,
      gatewayOutdated: true,
      pluginOutdated: true,
      newerPluginVersion: '2.6.0',
      inferredLegacyGateway: false,
      gatewayConsoleUrl: 'https://gw.example.com:19393',
    },
  })
  // >= 0.2.0 must NEVER trigger the legacy modal!
  assert.equal(
    shouldShowLegacyGatewayModal(modernOutdatedView, { sessionDismissed: false, permanentDismissed: false }),
    false,
  )

  // Gentle peer version prompt in settings / wizard respects per-version dismiss key
  const dismissed = new Set()
  const firstPrompt = shouldShowPeerVersionPrompt(modernOutdatedView, (k) => dismissed.has(k))
  assert.equal(firstPrompt.showGateway, true)
  assert.equal(firstPrompt.showPlugin, true)
  assert.equal(firstPrompt.gatewayTarget, '0.3.0')
  assert.equal(firstPrompt.pluginTarget, '2.6.0')
  dismissed.add(firstPrompt.gatewayDismissKey)
  const afterGwDismiss = shouldShowPeerVersionPrompt(modernOutdatedView, (k) => dismissed.has(k))
  assert.equal(afterGwDismiss.showGateway, false)
  assert.equal(afterGwDismiss.showPlugin, true)
})

test('T7 locales symmetry: all keys in zh and en match identically', () => {
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(enKeys, zhKeys)
})

test('derivePeerStatusView parses pauseReason and relayQuotaExhausted and wizard/settings render quota notices', () => {
  const pausedView = derivePeerStatusView({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'paused',
    pauseReason: 'quota',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    peers: [],
  })
  assert.equal(pausedView.pauseReason, 'quota')
  assert.equal(pausedView.relayQuotaExhausted, undefined)

  const exhaustedView = derivePeerStatusView({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    relayQuotaExhausted: true,
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://gw.example.com',
    peers: [],
  })
  assert.equal(exhaustedView.relayQuotaExhausted, true)

  const quotaView = derivePeerStatusView({
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    gatewayOrigin: 'https://gw.example.com',
    relayQuotaState: {
      level: 'warning',
      pct: 82,
      usedBytes: 8200,
      baseQuotaBytes: 10000,
      packRemainingBytes: 0,
      softThrottled: false,
      hardStopped: false,
      actionUrl: 'https://gw.example.com/topup',
      actionKind: 'topup',
    },
    peers: [],
  })
  assert.equal(quotaView.relayQuotaState.level, 'warning')
  assert.equal(quotaView.relayQuotaState.actionUrl, 'https://gw.example.com/topup')

  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const settings = readFileSync(new URL('../src/client/settings/SettingsSection.tsx', import.meta.url), 'utf8')
  const pairing = readFileSync(new URL('../src/client/wizard/PeerOAuthPairing.tsx', import.meta.url), 'utf8')
  const success = readFileSync(new URL('../src/client/wizard/PeerSuccess.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /wizard\.peer\.pausedQuota/)
  assert.match(wizard, /wizard\.peer\.relayQuotaExhaustedBanner/)
  assert.match(settings, /wizard\.peer\.pausedQuota/)
  assert.match(settings, /relayQuotaCopyParts/)
  assert.match(settings, /relay-quota-pill/)
  assert.match(settings, /deriveRelayQuotaWarning/)
  assert.match(settings, /quota\.meta\.usedBase/)
  assert.match(settings, /quota\.action\.topup/)
  assert.match(pairing, /ENTITLEMENT_REQUIRED/)
  assert.match(pairing, /QUOTA_EXCEEDED/)
  assert.match(pairing, /wizard\.peer\.pairing\.frozenBadge/)
  assert.match(success, /wizard\.peer\.relayQuotaExhaustedBanner/)
})

test('wizard consolidates secondary switches into Advanced Options modal and avoids background poll refresh flicker', async (t) => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  const advStart = wizard.indexOf('{advancedModalOpen ? (')
  assert.ok(advStart > 0, 'expected Advanced Options modal block in GatewayWizard.tsx')
  const overviewPart = wizard.slice(0, advStart)
  const advModalPart = wizard.slice(advStart)

  assert.equal(wizard.match(/label=\{t\('settings\.fieldAllowRemoteEnvironments'\)\}/g)?.length, 1)
  assert.equal(overviewPart.includes("t('settings.fieldAllowRemoteEnvironments')"), false)
  assert.equal(overviewPart.includes("t('wizard.peer.pwaAutoApprove')"), false)
  assert.equal(overviewPart.includes("t('settings.bridge.title')"), false)
  assert.equal(advModalPart.includes("t('settings.fieldAllowRemoteEnvironments')"), true)
  assert.equal(advModalPart.includes("t('wizard.peer.pwaAutoApprove')"), true)
  assert.equal(advModalPart.includes("t('settings.bridge.title')"), true)
  assert.equal(wizard.match(/t\('wizard\.advancedOptions'\)/g)?.length, 3)
  assert.match(wizard, /useVisibilityPolling\(loadPeerStatus,\s*peerStatusIntervalMs,/)
  assert.match(wizard, /useVisibilityPolling\(loadClientStatus,\s*5000,/)
  assert.match(WIZARD_CSS, /\[data-zen-remote="wizard"\] \.zr-wizard-lightName\s*\{[^}]*font-size:\s*13px;/)

  const cleanup = createCleanupStack(t)
  const intervals = []
  let nextIntervalId = 1
  const docListeners = new Map()
  let deferredPeerResolve = null
  let deferNextPeerFetch = false
  let adminDshVersion = '0.2.3-alpha.4'
  let adminRemoteEnvsSupported = true
  cleanup.add(patchGlobals({
    document: {
      addEventListener(type, fn) {
        const set = docListeners.get(type) ?? new Set()
        set.add(fn)
        docListeners.set(type, set)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    },
    setInterval: (fn, ms) => {
      const id = nextIntervalId++
      intervals.push({ id, fn, ms, cleared: false })
      return id
    },
    clearInterval: (id) => {
      const item = intervals.find((entry) => entry.id === id)
      if (item) item.cleared = true
    },
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        if (deferNextPeerFetch) {
          deferNextPeerFetch = false
          return await new Promise((resolve) => {
            deferredPeerResolve = () => resolve(new Response(JSON.stringify({
              configured: true,
              networkId: 'net-1',
              nodeId: 'node-1',
              gatewayState: 'authorized',
              peers: [],
            }), { status: 200 }))
          })
        }
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          dshVersion: adminDshVersion,
          remoteEnvironmentsSupported: adminRemoteEnvsSupported,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              certLoaded: true,
              fqdn: 'd-test.pwa.example.com',
              autoApproveSameAccount: true,
              pendingApprovals: [],
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({
          value: {
            plugins: [{ plugin: 'dsh-better-sidebar', version: '1.0.0', hasServerScope: true, consent: true, adapted: false }],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  }))

  const states = []
  const refs = []
  const memos = []
  const effects = []
  const cleanups = []
  const callbacks = []
  let hookIdx = 0
  let dirty = false
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    return next.some((v, i) => !Object.is(v, prev[i]))
  }
  const SwitchStub = (props) => ({ type: 'SwitchStub', props })
  const stubs = {
    react: {
      useState(init) {
        const i = hookIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
        const setState = (next) => {
          const val = typeof next === 'function' ? next(states[i]) : next
          if (!Object.is(val, states[i])) {
            states[i] = val
            dirty = true
          }
        }
        return [states[i], setState]
      },
      useRef(init) {
        const i = hookIdx++
        if (!(i in refs)) refs[i] = { current: init }
        return refs[i]
      },
      useCallback(fn, deps) {
        const i = hookIdx++
        const prev = callbacks[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) callbacks[i] = { fn, deps }
        return callbacks[i].fn
      },
      useMemo(fn, deps) {
        const i = hookIdx++
        const prev = memos[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) memos[i] = { value: fn(), deps }
        return memos[i].value
      },
      useEffect(fn, deps) {
        const i = hookIdx++
        const prev = effects[i]
        const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
        effects[i] = { fn, deps, shouldRun }
      },
      useSyncExternalStore(_sub, getSnapshot) {
        return getSnapshot()
      },
      useId() {
        return `:r${hookIdx++}:`
      },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Switch: SwitchStub,
    },
  }

  let mod
  getComponentBundleFactory('./client/wizard/GatewayWizard.js')({
    __ModuleLoader__: {
      load(reg) {
        mod = reg.factory((id) => stubs[id] ?? {})
      },
    },
  })

  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const configMock = {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => true,
    rowRoleKnown: () => true,
    rowValue: (key) => {
      if (key === 'serverName') return 'mac-mini'
      if (key === 'autoShareNewSessions') return true
      if (key === 'allowRemoteEnvironments') return false
      if (key === 'role') return 'peer'
      return undefined
    },
  }
  const wizardProps = {
    t: (k) => k,
    config: configMock,
    saveRowFields: async () => {},
  }

  const collectNodes = (node, predicate, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) collectNodes(child, predicate, out)
      return out
    }
    if (predicate(node)) out.push(node)
    if (node.props?.children !== undefined) collectNodes(node.props.children, predicate, out)
    return out
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children)
    return ''
  }

  let tree = null
  const renderCycle = () => {
    hookIdx = 0
    dirty = false
    tree = mod.GatewayWizard(wizardProps)
    for (let i = 0; i < effects.length; i++) {
      if (effects[i]?.shouldRun) {
        effects[i].shouldRun = false
        cleanups[i]?.()
        cleanups[i] = effects[i].fn()
      }
    }
  }
  const settle = async () => {
    for (let tick = 0; tick < 12; tick++) {
      renderCycle()
      await new Promise((resolve) => setTimeout(resolve, 15))
      if (!dirty) break
    }
    renderCycle()
  }
  cleanup.add(() => {
    for (const fn of cleanups) fn?.()
  })

  await settle()

  const overviewSwitches = collectNodes(tree, (n) => n.type === SwitchStub)
  assert.equal(overviewSwitches.length, 0, 'overview must not render inline switches')

  const refreshBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n) === 'settings.client.statusRefresh')[0]
  assert.ok(refreshBtn, 'expected Refresh button on peer overview')
  assert.equal(refreshBtn.props.disabled, false)

  const peerPoll = intervals.find((entry) => !entry.cleared && entry.ms === 5000)
  assert.ok(peerPoll, 'expected 5000ms background poll interval')
  deferNextPeerFetch = true
  peerPoll.fn()
  renderCycle()
  const duringBgRefreshBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n).startsWith('settings.client.statusRefresh'))[0]
  assert.equal(textOf(duringBgRefreshBtn), 'settings.client.statusRefresh', 'background poll must not swap button label')
  assert.equal(duringBgRefreshBtn.props.disabled, false, 'background poll must not disable Refresh button')
  deferredPeerResolve?.()
  deferredPeerResolve = null
  await settle()

  deferNextPeerFetch = true
  const currentRefreshBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n) === 'settings.client.statusRefresh')[0]
  currentRefreshBtn.props.onClick()
  renderCycle()
  const duringManualRefreshBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n).startsWith('settings.client.statusRefresh'))[0]
  assert.equal(textOf(duringManualRefreshBtn), 'settings.client.statusRefreshing')
  assert.equal(duringManualRefreshBtn.props.disabled, true)
  deferredPeerResolve?.()
  deferredPeerResolve = null
  await settle()
  const afterManualRefreshBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n) === 'settings.client.statusRefresh')[0]
  assert.equal(afterManualRefreshBtn.props.disabled, false)

  const advBtn = collectNodes(tree, (n) => n.type === 'button' && textOf(n) === 'wizard.advancedOptions')[0]
  assert.ok(advBtn, 'expected Advanced options button in overview footer')
  advBtn.props.onClick()
  await settle()

  const advDialog = collectNodes(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
  assert.ok(advDialog, 'expected Advanced options modal dialog when opened')
  const modalSwitches = collectNodes(advDialog, (n) => n.type === SwitchStub)
  const switchLabels = modalSwitches.map((s) => s.props.label)
  assert.equal(switchLabels.filter((l) => l === 'settings.fieldAllowRemoteEnvironments').length, 1)
  assert.equal(switchLabels.includes('wizard.peer.pwaAutoApprove'), true)
  assert.equal(switchLabels.includes('dsh-better-sidebar · settings.bridge.consentToggle'), true)
  const supportedBadge = collectNodes(advDialog, (n) => textOf(n) === 'settings.remoteEnvsMinVersionBadge')
  assert.ok(supportedBadge.length >= 1, 'expected DSH 0.2.3-alpha.4+ version badge in modal')
  const supportedRemoteEnvSwitch = modalSwitches.find((s) => s.props.label === 'settings.fieldAllowRemoteEnvironments')
  assert.equal(supportedRemoteEnvSwitch.props.disabled, false)

  adminDshVersion = '0.2.3-alpha.3'
  adminRemoteEnvsSupported = false
  currentRefreshBtn.props.onClick()
  await settle()
  const unsupportedDialog = collectNodes(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
  const unsupportedSwitch = collectNodes(unsupportedDialog, (n) => n.type === SwitchStub).find((s) => s.props.label === 'settings.fieldAllowRemoteEnvironments')
  assert.equal(unsupportedSwitch, undefined, 'older hosts must hide the remote environments row')
  assert.doesNotMatch(textOf(unsupportedDialog), /settings\.(fieldAllowRemoteEnvironments|remoteEnvs)|wizard\.allowRemoteEnvironments/)

  for (const listener of docListeners.get('keydown') ?? []) listener({ key: 'Escape' })
  await settle()
  const closedAdvDialog = collectNodes(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')
  assert.equal(closedAdvDialog.length, 0, 'Escape should close Advanced options modal')
})

function createComponentHarness(t, opts) {
  const savedFetch = globalThis.fetch
  const savedSetInterval = globalThis.setInterval
  const savedClearInterval = globalThis.clearInterval
  const savedDocument = globalThis.document
  const intervals = []
  let nextIntervalId = 1
  const docListeners = new Map()
  globalThis.document = {
    addEventListener(type, fn) {
      const set = docListeners.get(type) ?? new Set()
      set.add(fn)
      docListeners.set(type, set)
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn)
    },
    visibilityState: 'visible',
  }
  globalThis.setInterval = (fn, ms) => {
    const id = nextIntervalId++
    intervals.push({ id, fn, ms, cleared: false })
    return id
  }
  globalThis.clearInterval = (id) => {
    const item = intervals.find((entry) => entry.id === id)
    if (item) item.cleared = true
  }
  let disposed = false
  const cleanups = []
  globalThis.fetch = opts.fetch
  const dispose = () => {
    if (disposed) return
    disposed = true
    if (confirmModalHooks !== null) cleanupHooks(confirmModalHooks)
    cleanupHooks(confirmHooks)
    if (childHooks !== null) cleanupHooks(childHooks)
    cleanupHooks(mainHooks)
    for (const cleanup of cleanups) cleanup?.()
    globalThis.fetch = savedFetch
    globalThis.setInterval = savedSetInterval
    globalThis.clearInterval = savedClearInterval
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  }
  t.after(dispose)

  const makeHooks = () => ({
    states: [],
    refs: [],
    memos: [],
    effects: [],
    callbacks: [],
    ids: [],
    cleanups: [],
    hookIdx: 0,
  })
  const mainHooks = makeHooks()
  let childHooks = null
  const confirmHooks = makeHooks()
  let confirmModalHooks = null
  let activeHooks = mainHooks
  let dirty = false
  const depsChanged = (prev, next) => {
    if (prev === undefined || next === undefined) return true
    if (prev.length !== next.length) return true
    return next.some((v, i) => !Object.is(v, prev[i]))
  }
  const renderWithHooks = (hooks, render) => {
    activeHooks = hooks
    hooks.hookIdx = 0
    const result = render()
    activeHooks = mainHooks
    return result
  }
  const flushHooks = (hooks, onRun) => {
    for (let i = 0; i < hooks.effects.length; i++) {
      if (!hooks.effects[i]?.shouldRun) continue
      hooks.effects[i].shouldRun = false
      hooks.cleanups[i]?.()
      onRun?.()
      hooks.cleanups[i] = hooks.effects[i].fn()
    }
  }
  const cleanupHooks = (hooks) => {
    for (let i = 0; i < hooks.cleanups.length; i++) {
      hooks.cleanups[i]?.()
      hooks.cleanups[i] = null
    }
    for (const effect of hooks.effects) if (effect) effect.shouldRun = false
  }
  const SwitchStub = (props) => ({ type: 'SwitchStub', props })
  const ButtonStub = (props) => ({ type: 'ButtonStub', props })
  const SettingsValueFieldStub = (props) => ({ type: 'SettingsValueFieldStub', props })
  const SettingsFormStub = (props) => ({ type: 'SettingsFormStub', props })
  const stubs = {
    react: {
      useState(init) {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        if (!(i in hooks.states)) hooks.states[i] = typeof init === 'function' ? init() : init
        const setState = (next) => {
          const val = typeof next === 'function' ? next(hooks.states[i]) : next
          if (!Object.is(val, hooks.states[i])) {
            hooks.states[i] = val
            dirty = true
          }
        }
        return [hooks.states[i], setState]
      },
      useRef(init) {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        if (!(i in hooks.refs)) hooks.refs[i] = { current: init }
        return hooks.refs[i]
      },
      useCallback(fn, deps) {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        const prev = hooks.callbacks[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) hooks.callbacks[i] = { fn, deps }
        return hooks.callbacks[i].fn
      },
      useMemo(fn, deps) {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        const prev = hooks.memos[i]
        if (prev === undefined || depsChanged(prev.deps, deps)) hooks.memos[i] = { value: fn(), deps }
        return hooks.memos[i].value
      },
      useEffect(fn, deps) {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        const prev = hooks.effects[i]
        const shouldRun = prev === undefined || depsChanged(prev.deps, deps)
        hooks.effects[i] = { fn, deps, shouldRun }
      },
      useId() {
        const hooks = activeHooks
        const i = hooks.hookIdx++
        if (!(i in hooks.ids)) hooks.ids[i] = `zr-wizard-${i}`
        return hooks.ids[i]
      },
      useSyncExternalStore(_sub, getSnapshot) {
        return getSnapshot()
      },
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
    '@deepseek-ai/dsh-client-ui-primitives': {
      Switch: SwitchStub,
      Button: ButtonStub,
      SettingsValueField: SettingsValueFieldStub,
      SettingsForm: SettingsFormStub,
    },
  }

  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const extraEntries = (opts.extraEntries ?? []).map((entry) => JSON.stringify(entry)).join(', ')
  const patched = bundle.replace(
    '__modules["client/index.js"](__localRequire, module, module.exports);',
    `return { entry: __localRequire(${JSON.stringify(opts.entry)}), focusTrap: __localRequire("./client/a11y/useFocusTrap.js"), confirmDialog: __localRequire("./client/ConfirmDialog.js"), extras: [${extraEntries}].map((id) => __localRequire(id)) };`,
  )
  let mod
  let focusTrapMod
  let confirmDialogMod
  let extraModules = []
  new Function('window', patched)({
    __ModuleLoader__: {
      load(reg) {
        const loaded = reg.factory((id) => stubs[id] ?? {})
        mod = loaded.entry
        focusTrapMod = loaded.focusTrap
        confirmDialogMod = loaded.confirmDialog
        extraModules = loaded.extras
      },
    },
    setInterval: (...args) => globalThis.setInterval(...args),
    clearInterval: (id) => globalThis.clearInterval(id),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    open: (...args) => (typeof opts.windowOpen === 'function' ? opts.windowOpen(...args) : null),
    confirm: (...args) => (typeof opts.confirm === 'function' ? opts.confirm(...args) : (globalThis.window?.confirm?.(...args) ?? true)),
    dispatchEvent(event) {
      return globalThis.window?.dispatchEvent?.(event) ?? true
    },
  })

  const collectNodes = (node, predicate, out = []) => {
    if (node === null || node === undefined || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const child of node) collectNodes(child, predicate, out)
      return out
    }
    if (typeof node.type === 'function' && node.type.name === 'FormField') {
      return collectNodes(node.type(node.props), predicate, out)
    }
    if (predicate(node)) out.push(node)
    if (node.props?.children !== undefined) collectNodes(node.props.children, predicate, out)
    return out
  }
  const textOf = (node) => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object' && typeof node.type === 'function' && node.type.name === 'FormField') {
      return textOf(node.type(node.props))
    }
    if (node && typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children)
    return ''
  }

  let tree = null
  let childTree = null
  let confirmTree = null
  const renderCycle = () => {
    dirty = false
    tree = renderWithHooks(mainHooks, () => opts.render(mod))
    if (opts.childEffectsBeforeParent === true && opts.child) {
      const childProps = opts.child.select(tree, { collectNodes, extraModules })
      if (childProps !== null && childProps !== undefined) {
        if (childHooks === null) childHooks = makeHooks()
        childTree = renderWithHooks(childHooks, () => opts.child.render(childProps, { extraModules }))
        flushHooks(childHooks, opts.onEffectFlush ? () => opts.onEffectFlush('child') : undefined)
      } else if (childHooks !== null) {
        cleanupHooks(childHooks)
        childHooks = null
        childTree = null
      }
      flushHooks(mainHooks, opts.onEffectFlush ? () => opts.onEffectFlush('parent') : undefined)
    } else {
      flushHooks(mainHooks)
      if (opts.child) {
        const childProps = opts.child.select(tree, { collectNodes, extraModules })
        if (childProps !== null && childProps !== undefined) {
          if (childHooks === null) childHooks = makeHooks()
          childTree = renderWithHooks(childHooks, () => opts.child.render(childProps, { extraModules }))
          flushHooks(childHooks)
        } else if (childHooks !== null) {
          cleanupHooks(childHooks)
          childHooks = null
          childTree = null
        }
      }
    }
    if (confirmDialogMod?.ConfirmDialogHost) {
      const hostEl = renderWithHooks(confirmHooks, () => confirmDialogMod.ConfirmDialogHost())
      flushHooks(confirmHooks)
      if (hostEl !== null && hostEl !== undefined && typeof hostEl.type === 'function') {
        if (confirmModalHooks === null) confirmModalHooks = makeHooks()
        confirmTree = renderWithHooks(confirmModalHooks, () => hostEl.type(hostEl.props))
        flushHooks(confirmModalHooks)
      } else {
        if (confirmModalHooks !== null) {
          cleanupHooks(confirmModalHooks)
          confirmModalHooks = null
        }
        confirmTree = hostEl ?? null
      }
    }
  }
  const flushAsync = async () => {
    await Promise.resolve()
    await new Promise((resolve) => setImmediate(resolve))
    await Promise.resolve()
  }
  const settle = async () => {
    for (let tick = 0; tick < 14; tick++) {
      renderCycle()
      await flushAsync()
      if (!dirty) break
    }
    renderCycle()
  }
  const clickConfirmAction = async (action) => {
    renderCycle()
    const btn = collectNodes(confirmTree, (n) => n.type === 'button' && n.props?.['data-confirm-action'] === action)[0]
    assert.ok(btn, `expected confirm dialog button data-confirm-action="${action}"`)
    btn.props.onClick()
    await settle()
  }

  return {
    SwitchStub,
    collectNodes,
    textOf,
    getTree: () => tree,
    getChildTree: () => childTree,
    getConfirmTree: () => confirmTree,
    acceptConfirm: () => clickConfirmAction('confirm'),
    cancelConfirm: () => clickConfirmAction('cancel'),
    confirmDialogMod,
    getActiveFocusTrapCount: () => focusTrapMod?.getActiveFocusTrapCount?.() ?? -1,
    settle,
    renderCycle,
    docListeners,
    runIntervals: () => {
      for (const entry of [...intervals]) {
        if (!entry.cleared) entry.fn()
      }
    },
    dispose,
  }
}

test('GatewayWizard only shows allowRemoteEnvironments after the host confirms the service', async (t) => {
  let adminResponseMode = 'missing-fields'
  const savedCalls = []
  let allowRemoteEnvsRow = false

  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        if (adminResponseMode === 'failed') {
          return new Response(JSON.stringify({ ok: false }), { status: 500 })
        }
        const extra = adminResponseMode === 'missing-fields'
          ? {}
          : adminResponseMode === 'old-version'
            ? { dshVersion: '0.2.3-alpha.3', remoteEnvironmentsSupported: false }
            : adminResponseMode === 'alpha4-no-service'
              ? { dshVersion: '0.2.3-alpha.4', remoteEnvironmentsSupported: false }
              : { dshVersion: '0.2.3-alpha.4', remoteEnvironmentsSupported: true }
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          ...extra,
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (key) => {
          if (key === 'serverName') return 'mac-mini'
          if (key === 'autoShareNewSessions') return true
          if (key === 'allowRemoteEnvironments') return allowRemoteEnvsRow
          if (key === 'role') return 'peer'
          return undefined
        },
      },
      saveRowFields: async (patch) => {
        savedCalls.push(patch)
        if (typeof patch.allowRemoteEnvironments === 'boolean') allowRemoteEnvsRow = patch.allowRemoteEnvironments
      },
    }),
  })

  await h.settle()
  const advBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.advancedOptions')[0]
  advBtn.props.onClick()
  await h.settle()

  const readModalSwitch = () => {
    const dialog = h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
    const sw = h.collectNodes(dialog, (n) => n.type === h.SwitchStub).find((s) => s.props.label === 'settings.fieldAllowRemoteEnvironments')
    return { dialog, sw }
  }
  const refreshHost = async () => {
    const btn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'settings.client.statusRefresh')[0]
    btn.props.onClick()
    await h.settle()
  }

  for (const mode of ['missing-fields', 'failed', 'old-version', 'alpha4-no-service']) {
    adminResponseMode = mode
    await refreshHost()
    const { dialog, sw } = readModalSwitch()
    assert.ok(dialog)
    assert.equal(sw, undefined, `expected remote environments hidden for ${mode}`)
    assert.doesNotMatch(h.textOf(dialog), /settings\.(fieldAllowRemoteEnvironments|remoteEnvs)|wizard\.allowRemoteEnvironments/)
    assert.equal(savedCalls.length, 0, `must not submit true when mode=${mode}`)
  }

  adminResponseMode = 'alpha4-supported'
  await refreshHost()
  const supported = readModalSwitch()
  assert.equal(supported.sw.props.disabled, false)
  assert.equal(supported.sw.props.checked, false)
  await supported.sw.props.onChange(true)
  await h.settle()
  assert.deepEqual(savedCalls, [{ allowRemoteEnvironments: true }])

  adminResponseMode = 'failed'
  await refreshHost()
  assert.equal(readModalSwitch().sw, undefined)
})

test('GatewayWizard hides saved allowRemoteEnvironments until the DSH execution host is enabled again', async (t) => {
  const adminDshVersion = '0.3.0-rc.1'
  let adminSupported = false
  let allowRemoteEnvsRow = true
  const savedCalls = []
  const scopeListeners = new Set()
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }

  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          dshVersion: adminDshVersion,
          remoteEnvironmentsSupported: adminSupported,
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: (cb) => {
          scopeListeners.add(cb)
          return () => scopeListeners.delete(cb)
        },
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (key) => {
          if (key === 'serverName') return 'mac-mini'
          if (key === 'autoShareNewSessions') return true
          if (key === 'allowRemoteEnvironments') return allowRemoteEnvsRow
          if (key === 'role') return 'peer'
          return undefined
        },
      },
      saveRowFields: async (patch) => {
        savedCalls.push(patch)
        if (typeof patch.allowRemoteEnvironments === 'boolean') {
          allowRemoteEnvsRow = patch.allowRemoteEnvironments
          for (const cb of scopeListeners) cb()
        }
      },
    }),
  })

  await h.settle()
  const advBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.advancedOptions')[0]
  advBtn.props.onClick()
  await h.settle()

  const readModal = () => {
    const dialog = h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
    const sw = h.collectNodes(dialog, (n) => n.type === h.SwitchStub).find((s) => s.props.label === 'settings.fieldAllowRemoteEnvironments')
    return { dialog, sw }
  }

  const initial = readModal()
  assert.ok(initial.dialog)
  assert.equal(initial.sw, undefined)
  assert.doesNotMatch(h.textOf(initial.dialog), /settings\.(fieldAllowRemoteEnvironments|remoteEnvs)|wizard\.allowRemoteEnvironments/)
  assert.deepEqual(savedCalls, [])

  adminSupported = true
  const refreshBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'settings.client.statusRefresh')[0]
  refreshBtn.props.onClick()
  await h.settle()

  const afterRecovery = readModal()
  assert.equal(afterRecovery.sw.props.checked, true)
  assert.equal(afterRecovery.sw.props.disabled, false)
  await afterRecovery.sw.props.onChange(false)
  await h.settle()
  assert.deepEqual(savedCalls, [{ allowRemoteEnvironments: false }])
  assert.equal(readModal().sw.props.checked, false)

  adminSupported = false
  refreshBtn.props.onClick()
  await h.settle()
  assert.equal(readModal().sw, undefined)
})

test('SettingsSection hides allowRemoteEnvironments and excludes hidden edits from saves until DSH enables it', async (t) => {
  const rowValue = { role: 'host', allowRemoteEnvironments: true, autoShareNewSessions: false }
  const saved = []
  const scopeListeners = new Set()
  const scope = {
    getSnapshot: () => ({
      status: 'ready',
      value: rowValue,
      base: {},
      user: rowValue,
      revision: 1,
      writable: true,
    }),
    subscribe: (cb) => {
      scopeListeners.add(cb)
      return () => scopeListeners.delete(cb)
    },
    mutate: async (ops) => { saved.push(ops); return true },
  }
  const form = new ZenRemoteSettingsForm(scope)
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'host', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }

  const mount = (supported) => createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          dshVersion: '0.3.0-rc.1',
          remoteEnvironmentsSupported: supported,
          gateway: { devices: [] },
          config: { values: rowValue, sources: { allowRemoteEnvironments: 'row' } },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })

  const findSwitch = (h) => h.collectNodes(h.getTree(), (n) => n.type === h.SwitchStub && n.props.label === 'settings.fieldAllowRemoteEnvironments')[0]
  for (const supported of [undefined, false]) {
    const h = mount(supported)
    h.renderCycle()
    assert.equal(findSwitch(h), undefined)
    await h.settle()
    assert.equal(findSwitch(h), undefined)
    assert.doesNotMatch(h.textOf(h.getTree()), /settings\.(fieldAllowRemoteEnvironments|remoteEnvs)/)
    assert.match(h.textOf(h.getTree()), /settings\.fieldAutoShare/)
    h.dispose()
  }

  const active = mount(true)
  await active.settle()
  const sw = findSwitch(active)
  assert.equal(sw.props.checked, true)
  assert.equal(sw.props.disabled, false)
  const row = active.collectNodes(active.getTree(), (n) => n.props?.className === 'zr-settings-field' && active.textOf(n).includes('settings.fieldAllowRemoteEnvironments'))[0]
  const reset = active.collectNodes(row, (n) => n.type === 'button' && active.textOf(n) === 'settings.reset')[0]
  assert.equal(reset.props.disabled, false)
  assert.match(active.textOf(active.getTree()), /settings\.fieldAllowRemoteEnvironmentsHint/)
  sw.props.onChange(false)
  await active.settle()
  assert.equal(findSwitch(active).props.checked, false)
  active.dispose()

  const hidden = mount(false)
  await hidden.settle()
  assert.equal(findSwitch(hidden), undefined)
  const autoShare = hidden.collectNodes(hidden.getTree(), (n) => n.type === hidden.SwitchStub && n.props.label === 'settings.fieldAutoShare')[0]
  autoShare.props.onChange(true)
  assert.equal(await form.save(), true)
  assert.deepEqual(saved, [[{ op: 'set', path: ['autoShareNewSessions'], value: true }]])
})

test('GatewayWizard through a paired browser keeps PWA and peer connectivity separate', async (t) => {
  const admin = { ok: true, viaGateway: true, gatewayReachable: true, gateway: { port: 48329, devices: [] } }
  const calls = []
  let hosted = false
  const mount = (role) => createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      calls.push(String(url))
      if (hosted && String(url).endsWith('/admin/status')) {
        return Response.json({ ok: false, reason: 'hosted-forbidden' }, { status: 403 })
      }
      if (hosted && String(url).endsWith('/client/remote-status')) {
        return admin.ok
          ? Response.json({ peerMode: true, state: 'online', peerOverview: admin.peerOverview })
          : Response.json({}, { status: 401 })
      }
      return String(url).endsWith('/admin/status')
        ? Response.json({ ...admin, config: { values: { role } } })
        : Response.json({ error: { code: 'via-gateway' } }, { status: 403 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k, args) => [k, ...Object.values(args ?? {})].join(' '),
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => role === 'peer',
        rowRoleKnown: () => true,
        rowValue: (key) => key === 'role' ? role : undefined,
      },
      saveRowFields: async () => {},
    }),
  })
  const host = mount('host')
  await host.settle()
  assert.match(host.textOf(host.getTree()), /wizard\.overview\.gatewayReady 48329/)
  assert.doesNotMatch(host.textOf(host.getTree()), /3088|wizard\.path\.caddy|wizard\.desktop\.addressFallback/)
  host.dispose()

  let h = mount('peer')
  const text = () => h.textOf(h.getTree())
  const refresh = async () => {
    h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'settings.client.statusRefresh')[0].props.onClick()
    await h.settle()
  }
  await h.settle()
  assert.match(text(), /wizard\.pwaConnected/)
  assert.doesNotMatch(text(), /notJoined|peerNetworkNone|peerConnNone|pwaAwaitingGateway/)
  admin.peerOverview = { gatewayState: 'authorized', directCount: 1, relayCount: 2, peerCount: 3, mountedCount: 1 }
  calls.length = 0
  await refresh()
  assert.deepEqual(calls, ['/_dsh/zen-remote/admin/status'])
  assert.match(text(), /wizard\.peer\.pairing\.online/)
  assert.match(text(), /wizard\.overview\.peerConnDirect 1/)
  assert.match(text(), /wizard\.overview\.peerConnRelay 2/)
  assert.match(text(), /wizard\.overview\.peerNetworkCount 4/)
  assert.match(text(), /wizard\.overview\.peerMountedCount 1/)
  assert.doesNotMatch(text(), /notJoined|pwaAwaitingGateway/)
  admin.peerOverview = { gatewayState: 'offline', directCount: 0, relayCount: 0, peerCount: 3, mountedCount: 1 }
  await refresh()
  assert.match(text(), /wizard\.peer\.offline/)
  assert.match(text(), /wizard\.pwaConnected/)
  assert.match(text(), /wizard\.overview\.peerConnNone/)
  assert.doesNotMatch(text(), /wizard\.overview\.peerNetworkCount/)
  assert.doesNotMatch(text(), /wizard\.peer\.pairing\.online/)
  admin.ok = false
  await refresh()
  assert.match(text(), /settings\.refreshFailed/)
  assert.doesNotMatch(text(), /wizard\.pwaConnected/)
  h.dispose()

  hosted = true
  admin.ok = true
  admin.peerOverview = { gatewayState: 'authorized', directCount: 1, relayCount: 0, peerCount: 1, mountedCount: 1 }
  h = mount('peer')
  await h.settle()
  assert.match(text(), /wizard\.pwaConnected/)
  assert.match(text(), /wizard\.remoteOnly/)
  assert.match(text(), /wizard\.overview\.peerConnDirect 1/)
  assert.match(text(), /wizard\.overview\.peerConnRelay 0/)
  assert.match(text(), /wizard\.overview\.peerNetworkCount 2/)
  assert.doesNotMatch(text(), /statusUnavailable|pwaAwaitingGateway/)
  calls.length = 0
  admin.ok = false
  await refresh()
  assert.deepEqual(calls, ['/_dsh/zen-remote/client/remote-status'])
  assert.match(text(), /settings\.refreshFailed/)
  assert.doesNotMatch(text(), /pwaConnected|peerConnDirect|peerConnRelay|peer\.pairing\.online/)
  admin.ok = true
  admin.peerOverview = { gatewayState: 'unconfigured', directCount: 0, relayCount: 0, peerCount: 0, mountedCount: 0 }
  await refresh()
  assert.match(text(), /wizard\.pwaConnected/)
  assert.match(text(), /wizard\.overview\.peerNetworkNone/)
  assert.doesNotMatch(text(), /statusUnavailable|refreshFailed/)
  h.dispose()
})

test('GatewayWizard ignores delayed JSON body from superseded peer status refresh', async (t) => {
  let peerFetchCount = 0
  let releaseFirstBody = null
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        peerFetchCount += 1
        if (peerFetchCount === 1) {
          return {
            ok: true,
            status: 200,
            async json() {
              await new Promise((resolve) => { releaseFirstBody = resolve })
              return {
                configured: true,
                networkId: 'net-old',
                nodeId: 'node-1',
                gatewayState: 'authorized',
                peers: [],
              }
            },
          }
        }
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-new',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          dshVersion: '0.2.3-alpha.4',
          remoteEnvironmentsSupported: true,
          gateway: { devices: [] },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (key) => (key === 'role' ? 'peer' : undefined),
      },
      saveRowFields: async () => {},
    }),
  })

  await h.settle()
  assert.ok(releaseFirstBody, 'expected first peer status fetch to be waiting on json()')

  const refreshBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'settings.client.statusRefresh')[0]
  refreshBtn.props.onClick()
  await h.settle()

  const subsAfterSecond = h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-overviewSub').map((n) => h.textOf(n))
  assert.ok(subsAfterSecond.includes('net-new'), `expected net-new in overview, got ${JSON.stringify(subsAfterSecond)}`)

  releaseFirstBody()
  await h.settle()

  const subsAfterLateFirst = h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-overviewSub').map((n) => h.textOf(n))
  assert.ok(subsAfterLateFirst.includes('net-new'), `expected net-new after late first body, got ${JSON.stringify(subsAfterLateFirst)}`)
  assert.equal(subsAfterLateFirst.includes('net-old'), false)
})

test('GatewayWizard Advanced Options modal renders grouped Display, Remote Sharing, Push, and Bridge settings and saves each cleanly', async (t) => {
  const rowStore = {
    role: 'peer',
    serverName: 'mac-mini',
    idleHours: 48,
    autoShareNewSessions: false,
    allowRemoteEnvironments: false,
    pushEnabled: true,
    pushSessionName: false,
    pushSummary: false,
    pushTurnEnd: false,
    pushTool: true,
    pushDebounceMs: 15000,
    lang: 'auto',
    hideInactiveRemoteWorkspaces: true,
    pluginBridgeConsent: {},
  }
  const savedCalls = []
  const listeners = new Set()
  const configEvents = []
  const savedWindow = globalThis.window
  const savedCustomEvent = globalThis.CustomEvent
  globalThis.CustomEvent = class MockCustomEvent {
    constructor(type) { this.type = type }
  }
  globalThis.window = {
    dispatchEvent(event) {
      configEvents.push(event.type)
      return true
    },
  }
  t.after(() => {
    if (savedWindow === undefined) delete globalThis.window
    else globalThis.window = savedWindow
    if (savedCustomEvent === undefined) delete globalThis.CustomEvent
    else globalThis.CustomEvent = savedCustomEvent
  })

  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-1',
          nodeId: 'node-1',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          dshVersion: '0.2.3-alpha.4',
          remoteEnvironmentsSupported: true,
          gateway: { devices: [] },
          config: {
            values: { ...rowStore },
            sources: { idleHours: 'row', pushDebounceMs: 'row', pushEnabled: 'env' },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        const bsConsent = Object.hasOwn(rowStore.pluginBridgeConsent, 'dsh-better-sidebar')
          ? rowStore.pluginBridgeConsent['dsh-better-sidebar'] === true
          : true
        const otherConsent = Object.hasOwn(rowStore.pluginBridgeConsent, 'other-panel')
          ? rowStore.pluginBridgeConsent['other-panel'] === true
          : false
        return new Response(JSON.stringify({
          value: {
            plugins: [
              { plugin: 'dsh-better-sidebar', version: '0.25.0', hasServerScope: true, consent: bsConsent, adapted: true },
              { plugin: 'other-panel', version: '1.0.0', hasServerScope: true, consent: otherConsent, adapted: false },
            ],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: (cb) => {
          listeners.add(cb)
          return () => listeners.delete(cb)
        },
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (key) => rowStore[key],
      },
      saveRowFields: async (fields, options) => {
        savedCalls.push({ fields, options })
        Object.assign(rowStore, fields)
        for (const k of options?.unset ?? []) delete rowStore[k]
        for (const cb of listeners) cb()
      },
    }),
  })

  await h.settle()
  const advBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.advancedOptions')[0]
  advBtn.props.onClick()
  await h.settle()

  const getDialog = () => h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
  const dialog = getDialog()
  assert.ok(dialog)

  const groups = h.collectNodes(dialog, (n) => n.props?.className === 'zr-wizard-advGroup').map((g) => g.props['data-group'])
  assert.deepEqual(groups, ['display', 'share', 'push', 'bridge', 'privacy'])

  const switches = () => h.collectNodes(getDialog(), (n) => n.type === h.SwitchStub)
  const findSwitch = (label) => switches().find((s) => s.props.label === label)

  // Env lock on pushEnabled must reflect in disabled state and source badge
  const pushMaster = findSwitch('settings.fieldPushEnabled')
  assert.equal(pushMaster.props.disabled, true)
  assert.ok(h.collectNodes(getDialog(), (n) => h.textOf(n) === 'settings.sourceEnvBadge').length >= 1)

  // Hide inactive remote workspaces saves false + notifies client config listeners
  const hideSwitch = findSwitch('settings.fieldHideInactiveRemoteWorkspaces')
  assert.equal(hideSwitch.props.checked, true)
  await hideSwitch.props.onChange(false)
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { hideInactiveRemoteWorkspaces: false }, options: undefined })
  assert.ok(configEvents.includes('zr:client-config-changed'))
  assert.equal(findSwitch('settings.fieldHideInactiveRemoteWorkspaces').props.checked, false)

  // Auto-share saves boolean
  await findSwitch('settings.fieldAutoShare').props.onChange(true)
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { autoShareNewSessions: true }, options: undefined })

  // Numeric validation & save on idleHours (invalid never saves; valid saves on Enter)
  const readInput = (id) => h.collectNodes(getDialog(), (n) => n.props?.id === id)[0]
  const countBeforeBad = savedCalls.length
  readInput('zr-wizard-idleHours').props.onChange({ currentTarget: { value: '0' } })
  await h.settle()
  assert.ok(h.collectNodes(getDialog(), (n) => h.textOf(n) === 'settings.invalidHours').length === 1)
  await readInput('zr-wizard-idleHours').props.onBlur()
  await h.settle()
  assert.equal(savedCalls.length, countBeforeBad)

  readInput('zr-wizard-idleHours').props.onChange({ currentTarget: { value: '24' } })
  await h.settle()
  await readInput('zr-wizard-idleHours').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { idleHours: 24 }, options: undefined })

  // Numeric unset on empty string
  readInput('zr-wizard-idleHours').props.onChange({ currentTarget: { value: '' } })
  await h.settle()
  await readInput('zr-wizard-idleHours').props.onBlur()
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: {}, options: { unset: ['idleHours'] } })

  // Push debounce validation & save; lang select save
  const countBeforeDebounceBad = savedCalls.length
  readInput('zr-wizard-pushDebounceMs').props.onChange({ currentTarget: { value: '-5' } })
  await h.settle()
  assert.ok(h.collectNodes(getDialog(), (n) => h.textOf(n) === 'settings.invalidNonNegativeInt').length === 1)
  assert.equal(savedCalls.length, countBeforeDebounceBad)

  readInput('zr-wizard-pushDebounceMs').props.onChange({ currentTarget: { value: '5000' } })
  await h.settle()
  await readInput('zr-wizard-pushDebounceMs').props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { pushDebounceMs: 5000 }, options: undefined })

  const langSelect = h.collectNodes(getDialog(), (n) => n.props?.id === 'zr-wizard-lang')[0]
  await langSelect.props.onChange({ currentTarget: { value: 'en' } })
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { lang: 'en' }, options: undefined })

  // Plugin bridge defaults: dsh-better-sidebar ON, other-panel OFF; toggle writes plain object (not JSON string)
  const bsSwitch = findSwitch('dsh-better-sidebar · settings.bridge.consentToggle')
  const otherSwitch = findSwitch('other-panel · settings.bridge.consentToggle')
  assert.equal(bsSwitch.props.checked, true)
  assert.equal(otherSwitch.props.checked, false)
  await bsSwitch.props.onChange(false)
  await h.settle()
  assert.deepEqual(savedCalls.at(-1), { fields: { pluginBridgeConsent: { 'dsh-better-sidebar': false } }, options: undefined })
  assert.equal(findSwitch('dsh-better-sidebar · settings.bridge.consentToggle').props.checked, false)
})

test('GatewayWizard exposes Display group in Client role, omits it in Host role, and disables dependent push toggles when pushEnabled is false', async (t) => {
  await t.test('Host role omits Display group and disables dependent push toggles when pushEnabled is false', async (st) => {
    const hostCalls = []
    const hostHarness = createComponentHarness(st, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const target = String(url)
        if (target.endsWith('/wizard/status')) return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
        if (target.endsWith('/admin/status')) {
          return new Response(JSON.stringify({
            ok: true,
            gatewayReachable: true,
            viaGateway: false,
            dshVersion: '0.2.3-alpha.4',
            remoteEnvironmentsSupported: true,
            gateway: { devices: [] },
          }), { status: 200 })
        }
        if (target.endsWith('/admin/plugin-bridge')) return new Response(JSON.stringify({ value: { plugins: [] } }), { status: 200 })
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k) => k,
        config: {
          subscribe: () => () => {},
          getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
          savedRoleIsClient: () => false,
          savedRoleIsPeer: () => false,
          rowRoleKnown: () => true,
          rowValue: (key) => {
            if (key === 'role') return 'host'
            if (key === 'pushEnabled') return false
            if (key === 'pushTool') return true
            return undefined
          },
        },
        saveRowFields: async (fields) => { hostCalls.push(fields) },
      }),
    })
    await hostHarness.settle()
    hostHarness.collectNodes(hostHarness.getTree(), (n) => n.type === 'button' && hostHarness.textOf(n) === 'wizard.advancedOptions')[0].props.onClick()
    await hostHarness.settle()
    const hostDialog = hostHarness.collectNodes(hostHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.deepEqual(
      hostHarness.collectNodes(hostDialog, (n) => n.props?.className === 'zr-wizard-advGroup').map((g) => g.props['data-group']),
      ['share', 'push', 'bridge', 'privacy'],
    )
    for (const label of ['settings.fieldPushSessionName', 'settings.fieldPushSummary', 'settings.fieldPushTurnEnd', 'settings.fieldPushTool']) {
      const sw = hostHarness.collectNodes(hostDialog, (n) => n.type === hostHarness.SwitchStub && n.props.label === label)[0]
      assert.equal(sw.props.disabled, true, `host modal ${label} disabled when pushEnabled=false`)
      assert.equal(sw.props.checked, false, `host modal ${label} unchecked when pushEnabled=false`)
    }
    assert.equal(hostCalls.length, 0)
  })

  await t.test('Client role exposes Advanced options button and renders Display group', async (st) => {
    const clientCalls = []
    const clientHarness = createComponentHarness(st, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const target = String(url)
        if (target.endsWith('/client/status')) {
          return new Response(JSON.stringify({
            configured: true,
            servers: [{ entryId: 'srv-1', serverUrl: 'https://dsh.example.com', serverName: 'mac-mini', state: 'connected' }],
          }), { status: 200 })
        }
        if (target.endsWith('/mobile-nav/client-config')) {
          return new Response(JSON.stringify({ hideInactiveRemoteWorkspaces: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k) => k,
        config: {
          subscribe: () => () => {},
          getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
          savedRoleIsClient: () => true,
          savedRoleIsPeer: () => false,
          rowRoleKnown: () => true,
          rowValue: (key) => (key === 'role' ? 'client' : undefined),
        },
        saveRowFields: async (fields) => { clientCalls.push(fields) },
      }),
    })
    await clientHarness.settle()
    const clientAdvBtn = clientHarness.collectNodes(clientHarness.getTree(), (n) => n.type === 'button' && clientHarness.textOf(n) === 'wizard.advancedOptions')[0]
    assert.ok(clientAdvBtn, 'client overview must also expose Advanced options')
    clientAdvBtn.props.onClick()
    await clientHarness.settle()
    const clientDialog = clientHarness.collectNodes(clientHarness.getTree(), (n) => n.props?.role === 'dialog')[0]
    assert.deepEqual(
      clientHarness.collectNodes(clientDialog, (n) => n.props?.className === 'zr-wizard-advGroup').map((g) => g.props['data-group']),
      ['display', 'privacy'],
    )
    const clientHideSwitch = clientHarness.collectNodes(clientDialog, (n) => n.type === clientHarness.SwitchStub && n.props.label === 'settings.fieldHideInactiveRemoteWorkspaces')[0]
    assert.equal(clientHideSwitch.props.checked, true)
    await clientHideSwitch.props.onChange(false)
    await clientHarness.settle()
    assert.deepEqual(clientCalls, [{ hideInactiveRemoteWorkspaces: false }])
  })
})

test('SettingsSection uses effective bridge row consent default (dsh-better-sidebar ON, other plugins OFF) when unset in pluginBridgeConsent', async (t) => {
  let rowValue = { role: 'host' }
  const listeners = new Set()
  const scope = {
    getSnapshot: () => ({
      status: 'ready',
      value: rowValue,
      base: {},
      user: rowValue,
      revision: 1,
      writable: true,
    }),
    subscribe: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    mutate: async () => true,
  }
  const form = new ZenRemoteSettingsForm(scope)
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'host', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }

  const h = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { devices: [] },
          config: { values: rowValue, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/plugin-bridge')) {
        return new Response(JSON.stringify({
          value: {
            plugins: [
              { plugin: 'dsh-better-sidebar', version: '0.25.0', hasServerScope: true, consent: true, adapted: true },
              { plugin: 'other-panel', version: '1.0.0', hasServerScope: true, consent: false, adapted: false },
            ],
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })

  await h.settle()
  const consentSwitches = () => h.collectNodes(h.getTree(), (n) => n.type === h.SwitchStub && n.props.label === 'settings.bridge.consentToggle')
  const initial = consentSwitches()
  assert.equal(initial.length, 2)
  assert.equal(initial[0].props.checked, true, 'dsh-better-sidebar defaults ON when unset in pluginBridgeConsent')
  assert.equal(initial[1].props.checked, false, 'other-panel defaults OFF when unset in pluginBridgeConsent')

  // Staging one plugin leaves the other plugin at its own default
  initial[1].props.onChange(true)
  await h.settle()
  const afterEnableOther = consentSwitches()
  assert.equal(afterEnableOther[0].props.checked, true)
  assert.equal(afterEnableOther[1].props.checked, true)

  afterEnableOther[0].props.onChange(false)
  await h.settle()
  const afterDisableSidebar = consentSwitches()
  assert.equal(afterDisableSidebar[0].props.checked, false)
  assert.equal(afterDisableSidebar[1].props.checked, true)
})

test('GatewayWizard leaves first-run privacy choices to Advanced options and never auto-confirms telemetry', async (t) => {
  const savedCalls = []
  const ackCalls = []
  let previewRequested = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/telemetry-preview')) {
        previewRequested = true
        return new Response(JSON.stringify({
          ok: true,
          enabled: true,
          effectiveEnabled: true,
          prompted: false,
          envDisabled: false,
          endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
          recentPayloads: [],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/client/telemetry-ack')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        ackCalls.push(body)
        return new Response(JSON.stringify({
          ok: true,
          enabled: body.enabled,
          effectiveEnabled: body.enabled,
          prompted: body.disclosed === true,
          envDisabled: false,
          endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
          recentPayloads: [],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { devices: [] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => zh[k] ?? k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => (key === 'role' ? 'host' : key === 'telemetryEnabled' ? true : undefined),
      },
      saveRowFields: async (fields) => { savedCalls.push(fields) },
    }),
  })

  await h.settle()
  assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-telemetry-banner').length, 0)
  assert.ok(!h.textOf(h.getTree()).includes(zh['settings.telemetry.hint']))
  assert.equal(previewRequested, false)
  assert.deepEqual(ackCalls, [])
  assert.deepEqual(savedCalls, [])

  const advanced = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.advancedOptions'])[0]
  advanced.props.onClick()
  await h.settle()
  const privacy = h.collectNodes(h.getTree(), (n) => n.props?.['data-group'] === 'privacy')[0]
  assert.match(h.textOf(privacy), /不含任何会话数据/)
  const policy = h.collectNodes(privacy, (n) => n.type === 'a' && h.textOf(n).includes('隐私政策'))[0]
  assert.equal(policy?.props.href, 'https://zen-remote.com/legal/privacy')
  assert.equal(previewRequested, true)
  assert.deepEqual(ackCalls, [])
  assert.deepEqual(savedCalls, [])
  const toggle = h.collectNodes(privacy, (n) => n.type === h.SwitchStub && n.props.label === zh['settings.telemetry.toggle'])[0]
  assert.equal(toggle.props.checked, true)
  toggle.props.onChange(false)
  await h.settle()

  assert.deepEqual(ackCalls, [{ enabled: false, persist: true }])
  assert.deepEqual(savedCalls, [{ telemetryEnabled: false }])
  h.dispose()
})

test('SettingsSection renders Privacy & Telemetry switch + preview modal and locks when envDisabled', async (t) => {
  const opsLog = []
  let ackCount = 0
  const form = new ZenRemoteSettingsForm({
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      revision: 1,
      writable: true,
      value: { role: 'host', telemetryEnabled: true },
      user: { role: 'host', telemetryEnabled: true },
    }),
    mutate: async (ops) => {
      opsLog.push(...ops)
      return true
    },
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'host', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }

  let envDisabledMode = false
  const h = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/telemetry-preview')) {
        return new Response(JSON.stringify({
          ok: true,
          enabled: !envDisabledMode,
          effectiveEnabled: !envDisabledMode,
          prompted: true,
          envDisabled: envDisabledMode,
          ...(envDisabledMode ? { envDisabledReason: 'ZR_TELEMETRY' } : {}),
          endpoint: envDisabledMode ? null : 'https://pairing.example.com/api/v1/telemetry/events',
          recentPayloads: [],
          pendingCount: 37,
          nextSampleBatch: { schemaVersion: 1, installHash: '0123456789abcdef', events: [] },
        }), { status: 200 })
      }
      if (target.endsWith('/client/telemetry-ack')) {
        ackCount += 1
        const body = JSON.parse(String(init?.body ?? '{}'))
        return new Response(JSON.stringify({
          ok: true,
          enabled: body.enabled,
          effectiveEnabled: body.enabled,
          prompted: true,
          envDisabled: false,
          recentPayloads: [],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          role: 'host',
          viaGateway: false,
          gatewayReachable: true,
          config: { values: { role: 'host', telemetryEnabled: true }, sources: {} },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => en[k] ?? k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })

  await h.settle()
  const card = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-telemetry')[0]
  assert.ok(card, 'SettingsSection must render Privacy & Telemetry card')
  const policy = h.collectNodes(card, (n) => n.type === 'a' && h.textOf(n).includes('Privacy Policy'))[0]
  assert.equal(policy?.props.href, 'https://zen-remote.com/en/legal/privacy')
  const toggle = h.collectNodes(card, (n) => n.type === h.SwitchStub && n.props.label === en['settings.telemetry.toggle'])[0]
  assert.equal(toggle.props.checked, true)
  await toggle.props.onChange(false)
  await h.settle()
  assert.deepEqual(opsLog, [{ op: 'set', path: ['telemetryEnabled'], value: false }])
  assert.equal(ackCount, 1)

  const previewBtn = h.collectNodes(card, (n) => typeof n.props?.onClick === 'function' && h.textOf(n) === en['settings.telemetry.preview'])[0]
  assert.ok(previewBtn)
  previewBtn.props.onClick()
  await h.settle()
  const dialog = h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === en['settings.telemetry.previewTitle'])[0]
  assert.ok(dialog, 'Telemetry preview modal must open')
  assert.ok(h.textOf(dialog).includes(en['settings.telemetry.previewSample']))
  assert.ok(!h.textOf(dialog).includes(en['settings.telemetry.previewEmpty']))
  assert.doesNotMatch(h.textOf(dialog), /endpoint|pending|queue|pairing\.example\.com|37/i)
  assert.match(h.textOf(dialog), /0123456789abcdef/)
  h.dispose()

  // Verify envDisabled locks toggle and shows reason
  envDisabledMode = true
  const hLocked = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/telemetry-preview')) {
        return new Response(JSON.stringify({
          ok: true,
          enabled: true,
          effectiveEnabled: false,
          prompted: true,
          envDisabled: true,
          envDisabledReason: 'ZR_TELEMETRY',
          endpoint: null,
          recentPayloads: [],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          role: 'host',
          viaGateway: false,
          gatewayReachable: true,
          config: { values: { role: 'host', telemetryEnabled: true }, sources: {} },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })
  await hLocked.settle()
  const lockedCard = hLocked.collectNodes(hLocked.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-telemetry')[0]
  const lockedToggle = hLocked.collectNodes(lockedCard, (n) => hLocked.SwitchStub && n.type === hLocked.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
  assert.equal(lockedToggle.props.disabled, true)
  assert.equal(lockedToggle.props.checked, false)
  assert.ok(hLocked.collectNodes(lockedCard, (n) => hLocked.textOf(n) === 'settings.telemetry.envDisabled').length === 1)
  hLocked.dispose()
})

test('GatewayWizard & SettingsSection show errors and retain state when telemetry-ack returns 500 or applied:false; preview renders outcome', async (t) => {
  // 1. A failed opt-out in Advanced options keeps the effective switch state.
  const savedOnFail = []
  const hw = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/telemetry-preview')) {
        return new Response(JSON.stringify({
          ok: true,
          enabled: true,
          effectiveEnabled: true,
          prompted: false,
          envDisabled: false,
          endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
          recentPayloads: [],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/client/telemetry-ack')) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'telemetry-persist-failed', message: 'Failed to persist telemetry setting' },
          data: {
            ok: true,
            enabled: true,
            effectiveEnabled: true,
            prompted: false,
            envDisabled: false,
            persisted: false,
            applied: false,
            recentPayloads: [],
            pendingCount: 0,
            nextSampleBatch: null,
          },
        }), { status: 500 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => (key === 'role' ? 'host' : key === 'telemetryEnabled' ? true : undefined),
      },
      saveRowFields: async (fields) => { savedOnFail.push(fields) },
    }),
  })
  await hw.settle()
  const advanced = hw.collectNodes(hw.getTree(), (n) => n.type === 'button' && hw.textOf(n) === 'wizard.advancedOptions')[0]
  advanced.props.onClick()
  await hw.settle()
  const wizardToggle = () => hw.collectNodes(hw.getTree(), (n) => n.type === hw.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
  wizardToggle().props.onChange(false)
  await hw.settle()
  assert.equal(savedOnFail.length, 0, 'failed ack must not write the row')
  assert.equal(wizardToggle().props.checked, true)
  assert.ok(hw.textOf(hw.getTree()).includes('settings.telemetry.saveFailed'))
  hw.dispose()

  // 2. SettingsSection shows error on 500 ack & renders outcome in preview modal
  const form = new ZenRemoteSettingsForm({
    subscribe: () => () => {},
    getSnapshot: () => ({
      status: 'ready',
      revision: 1,
      writable: true,
      value: { role: 'host', telemetryEnabled: true },
      user: { role: 'host', telemetryEnabled: true },
    }),
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'host', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const hs = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/telemetry-preview')) {
        return new Response(JSON.stringify({
          ok: true,
          enabled: true,
          effectiveEnabled: true,
          prompted: true,
          envDisabled: false,
          endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
          recentPayloads: [
            {
              sentAt: 1765368000000,
              endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
              outcome: 'http_error',
              httpStatus: 503,
              batch: { schemaVersion: 1, installHash: '0123456789abcdef', events: [] },
            },
            {
              sentAt: 1765367000000,
              endpoint: 'https://pairing.example.com/api/v1/telemetry/events',
              outcome: 'network_error',
              batch: { schemaVersion: 1, installHash: '0123456789abcdef', events: [] },
            },
          ],
          pendingCount: 0,
          nextSampleBatch: null,
        }), { status: 200 })
      }
      if (target.endsWith('/client/telemetry-ack')) {
        return new Response(JSON.stringify({
          ok: false,
          error: { code: 'telemetry-persist-failed', message: 'Failed to persist telemetry setting' },
          data: {
            ok: true,
            enabled: true,
            effectiveEnabled: false,
            prompted: true,
            envDisabled: false,
            persisted: false,
            applied: false,
            recentPayloads: [],
            pendingCount: 0,
            nextSampleBatch: null,
          },
        }), { status: 500 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          role: 'host',
          viaGateway: false,
          gatewayReachable: true,
          config: { values: { role: 'host', telemetryEnabled: true }, sources: {} },
          gateway: { devices: [] },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })
  await hs.settle()
  const card = hs.collectNodes(hs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-telemetry')[0]
  const toggle = hs.collectNodes(card, (n) => n.type === hs.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
  await toggle.props.onChange(false)
  await hs.settle()
  const cardAfter = hs.collectNodes(hs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-telemetry')[0]
  const toggleAfter = hs.collectNodes(cardAfter, (n) => n.type === hs.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
  assert.equal(toggleAfter.props.checked, false, 'toggle must match effectiveEnabled=false when optOutLatch stops process')
  assert.ok(hs.collectNodes(cardAfter, (n) => hs.textOf(n) === 'settings.telemetry.saveFailed').length === 1)

  const previewBtn = hs.collectNodes(cardAfter, (n) => typeof n.props?.onClick === 'function' && hs.textOf(n) === 'settings.telemetry.preview')[0]
  previewBtn.props.onClick()
  await hs.settle()
  const dialog = hs.collectNodes(hs.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'settings.telemetry.previewTitle')[0]
  const dialogText = hs.textOf(dialog)
  assert.match(dialogText, /settings\.telemetry\.outcomeHttpError/)
  assert.match(dialogText, /settings\.telemetry\.outcomeNetworkError/)
  assert.match(dialogText, /0123456789abcdef/)
  assert.doesNotMatch(dialogText, /endpoint|pending|queue|previewSample/i)
  hs.dispose()
})

test('registerGatewayWizard saveRowFields rejects on mutate=false; GatewayWizard banner hides while opted out; Wizard & Settings handle row revision conflict on telemetry opt-out and re-enable', async (t) => {
  // 1. registerGatewayWizard saveRowFields must throw when scope.mutate returns false (revision conflict)
  let capturedWizardProps
  let formsCb
  registerGatewayWizard({
    effect: () => () => {},
    inject(services, cb) { if (services.includes('configForms')) formsCb = cb },
  }, () => null)
  formsCb({
    effect(producer) { producer(); return () => {} },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', value: { telemetryEnabled: true }, base: {}, user: {}, revision: 7, writable: true }),
        subscribe: () => () => {},
        mutate: async () => false,
      }),
    },
    slots: {
      inject(_name, factory) { factory(); return () => {} },
      register(options) { capturedWizardProps = options.inject(); return () => {} },
    },
  })
  await assert.rejects(
    () => capturedWizardProps.saveRowFields({ telemetryEnabled: false }),
    /row-save-failed/,
  )

  const telemetryClientMod = await import('../lib/telemetry/client.js')
  const clientRoutesMod = await import('../lib/client-routes.js')
  const stateStoreMod = await import('../lib/state-store.js')

  // Helper: deterministic fake clock for TelemetryClient
  const makeFakeClock = (startMs) => {
    let nowMs = startMs
    let nextId = 1
    const timers = new Map()
    const runDue = async () => {
      while (true) {
        let earliest = null
        for (const item of timers.values()) {
          if (item.at <= nowMs && (earliest === null || item.at < earliest.at)) earliest = item
        }
        if (earliest === null) break
        if (earliest.intervalMs !== undefined) earliest.at = nowMs + earliest.intervalMs
        else timers.delete(earliest.id)
        earliest.fn()
        await Promise.resolve()
        await Promise.resolve()
      }
    }
    return {
      clock: {
        now: () => nowMs,
        setTimeout: (fn, ms) => {
          const id = nextId++
          timers.set(id, { id, fn, at: nowMs + Math.max(0, ms) })
          return id
        },
        clearTimeout: (id) => { timers.delete(id) },
        setInterval: (fn, ms) => {
          const id = nextId++
          timers.set(id, { id, fn, at: nowMs + Math.max(1, ms), intervalMs: Math.max(1, ms) })
          return id
        },
        clearInterval: (id) => { timers.delete(id) },
      },
      advanceBy: async (ms) => {
        nowMs += ms
        await runDue()
      },
    }
  }

  const realFetch = globalThis.fetch
  const startTelemetryHost = async ({ stateFile, rowState, fake, onOutbound, timeline }) => {
    let fileEnabled = true
    const tc = telemetryClientMod.createTelemetryClient({
      stateFile,
      env: {},
      officialOrigin: 'https://pairing.example.com',
      getEnabled: () => (rowState.telemetryEnabled === false ? false : fileEnabled),
      setEnabled: (enabled) => {
        fileEnabled = enabled
        return true
      },
      getSnapshot: () => ({
        pluginVersion: '3.0.2',
        dshMinor: '0.3',
        platform: 'darwin',
        arch: 'arm64',
        role: 'host',
        gatewayKind: 'none',
        ingressMode: 'off',
        flags: {
          pushEnabled: true,
          pushTurnEnd: false,
          pushSummary: false,
          pushTool: true,
          autoShareNewSessions: false,
          allowRemoteEnvironments: false,
          hostedAutoApproveSameAccount: false,
          hasPluginBridgeConsent: false,
          hasMobilePaired: false,
          hasDesktopClientPaired: false,
        },
        buckets: { pairedServers: '0', sharedSessions: '0', peerDevices: '0' },
      }),
      fetchImpl: async (url, init) => {
        onOutbound({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) })
        return new Response('{}', { status: 202 })
      },
      clock: fake.clock,
      initialHeartbeatDelayMs: 500,
    })
    tc.start()
    const handler = clientRoutesMod.createClientHandler({
      admit: () => ({ peer: {} }),
      getRowConfig: () => ({ role: 'host', telemetryEnabled: rowState.telemetryEnabled }),
      remoteStatusOnly: true,
      telemetry: tc,
    })
    const server = http.createServer((req, res) => {
      const u = String(req.url).split('?')[0]
      if (u === clientRoutesMod.CLIENT_TELEMETRY_ACK_ROUTE) timeline?.push('telemetry-ack')
      void handler(req, res)
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const baseUrl = `http://127.0.0.1:${port}`
    return {
      tc,
      port,
      fetchAdapter: async (url, init) => {
        const target = String(url)
        if (target.startsWith('/_dsh/zen-remote/client/telemetry-')) {
          const res = await realFetch(`${baseUrl}${target}`, {
            ...init,
            headers: {
              ...(init?.headers ?? {}),
              origin: baseUrl,
            },
          })
          return res
        }
        if (target.endsWith('/wizard/status')) {
          return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
        }
        if (target.endsWith('/admin/status')) {
          return new Response(JSON.stringify({
            ok: true,
            role: 'host',
            viaGateway: false,
            gatewayReachable: true,
            config: { values: { role: 'host', telemetryEnabled: rowState.telemetryEnabled }, sources: {} },
            gateway: { devices: [] },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      close: async () => {
        tc.stop()
        await new Promise((resolve) => server.close(resolve))
      },
    }
  }

  // 2. Fresh install opted out via CLI (prompted: false, optedOut: true) -> Wizard hides banner, Settings shows hint & switch OFF, toggling ON in UI sends disclosed: true
  {
    const dir = mkdtempSync(path.join(tmpdir(), 'zr-ui-optout-'))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const outbound = []
    const rowState = { telemetryEnabled: true }
    const host1 = await startTelemetryHost({ stateFile, rowState, fake, onOutbound: (e) => outbound.push(e) })
    try {
      await host1.tc.ack({ enabled: false, persist: true, disclosed: false })
      assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryPrompted, false)
      assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryOptOut, true)

      const hw = createComponentHarness(t, {
        entry: './client/wizard/GatewayWizard.js',
        fetch: host1.fetchAdapter,
        render: (mod) => mod.GatewayWizard({
          t: (k) => k,
          config: {
            subscribe: () => () => {},
            getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
            savedRoleIsClient: () => false,
            savedRoleIsPeer: () => false,
            rowRoleKnown: () => true,
            rowValue: (key) => (key === 'role' ? 'host' : key === 'telemetryEnabled' ? rowState.telemetryEnabled : undefined),
          },
          saveRowFields: async (fields) => {
            Object.assign(rowState, fields)
          },
        }),
      })
      await hw.settle()
      assert.equal(
        hw.collectNodes(hw.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-telemetry-banner').length,
        0,
        'fresh install opted out via CLI must NOT show disclosure banner while disabled',
      )

      const advBtn = hw.collectNodes(hw.getTree(), (n) => n.type === 'button' && hw.textOf(n) === 'wizard.advancedOptions')[0]
      advBtn.props.onClick()
      await hw.settle()
      const dialog = hw.collectNodes(hw.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
      assert.ok(hw.textOf(dialog).includes('settings.telemetry.hint'), 'Advanced modal must show disclosure hint next to toggle')
      assert.ok(hw.collectNodes(dialog, (n) => n.type === 'a' && n.props.href === 'settings.telemetry.privacyPolicyUrl').length)
      // The saved row is true until the local HTTP preview returns the CLI override.
      let sw
      await t.waitFor(() => {
        hw.renderCycle()
        sw = hw.collectNodes(hw.getTree(), (n) => n.type === hw.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
        assert.equal(sw.props.checked, false, 'Wizard switch must bind to effectiveEnabled=false even when row still has true')
      }, { interval: 15 })

      await sw.props.onChange(true)
      await t.waitFor(() => {
        hw.renderCycle()
        const currentSw = hw.collectNodes(hw.getTree(), (n) => n.type === hw.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0]
        assert.equal(currentSw.props.disabled, false)
      }, { interval: 15 })
      await hw.settle()
      await fake.advanceBy(1_000)
      assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryPrompted, true)
      assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryOptOut, false)
      assert.ok(outbound.length >= 1, 'enabling from UI after CLI off must mark disclosed/prompted and resume sending')
      hw.dispose()
    } finally {
      await host1.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }

  // 3. GatewayWizard Advanced modal AND SettingsSection opt-out with row revision conflict -> ACK runs FIRST, optOut persists across restart, switch shows false, re-enable works
  const changeTelemetry = async (ui, enabled) => {
    ui.findToggle().toggle.props.onChange(enabled)
    // The switch stays disabled until the HTTP response and row write settle.
    await t.waitFor(() => {
      ui.h.renderCycle()
      assert.equal(ui.findToggle().toggle.props.disabled, false)
    }, { interval: 15 })
  }
  for (const surface of ['wizard', 'settings']) {
    const dir = mkdtempSync(path.join(tmpdir(), `zr-ui-rev-${surface}-`))
    const stateFile = path.join(dir, 'zen-remote-state.json')
    const fake = makeFakeClock(Date.parse('2026-12-10T10:00:00Z'))
    const outbound = []
    const timeline = []
    const rowState = { telemetryEnabled: true }
    let conflictOnMutate = true

    stateStoreMod.markTelemetryPrompted(stateFile, true)
    const host1 = await startTelemetryHost({ stateFile, rowState, fake, onOutbound: (e) => outbound.push(e), timeline })
    try {
      const mountSurface = async (host) => {
        if (surface === 'wizard') {
          let registeredInject
          let formsCbLocal
          registerGatewayWizard({
            effect: () => () => {},
            inject(services, cb) { if (services.includes('configForms')) formsCbLocal = cb },
          }, () => null)
          formsCbLocal({
            effect(producer) { producer(); return () => {} },
            configForms: {
              get: () => ({
                getSnapshot: () => ({ status: 'ready', value: { role: 'host', telemetryEnabled: rowState.telemetryEnabled }, base: {}, user: {}, revision: 1, writable: true }),
                subscribe: () => () => {},
                mutate: async (ops) => {
                  timeline.push('row-mutate')
                  if (conflictOnMutate) return false
                  for (const op of ops) {
                    if (op.op === 'set' && op.path.length === 1) rowState[op.path[0]] = op.value
                  }
                  return true
                },
              }),
            },
            slots: {
              inject(_name, factory) { factory(); return () => {} },
              register(options) { registeredInject = options.inject(); return () => {} },
            },
          })
          const h = createComponentHarness(t, {
            entry: './client/wizard/GatewayWizard.js',
            fetch: host.fetchAdapter,
            render: (mod) => mod.GatewayWizard({
              t: (k) => k,
              config: registeredInject.config,
              saveRowFields: registeredInject.saveRowFields,
            }),
          })
          await h.settle()
          const advBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.advancedOptions')[0]
          advBtn.props.onClick()
          await h.settle()
          const findToggle = () => {
            const dlg = h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title')[0]
            return {
              container: dlg,
              toggle: h.collectNodes(dlg, (n) => n.type === h.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0],
            }
          }
          return { h, findToggle }
        }

        const form = new ZenRemoteSettingsForm({
          subscribe: () => () => {},
          getSnapshot: () => ({
            status: 'ready',
            revision: 1,
            writable: true,
            value: { role: 'host', telemetryEnabled: rowState.telemetryEnabled },
            user: { role: 'host', telemetryEnabled: rowState.telemetryEnabled },
          }),
          mutate: async (ops) => {
            timeline.push('row-mutate')
            if (conflictOnMutate) return false
            for (const op of ops) {
              if (op.op === 'set' && op.path.length === 1) rowState[op.path[0]] = op.value
            }
            return true
          },
        })
        const shares = {
          subscribe: () => () => {},
          getSnapshot: () => ({ ready: true, role: 'host', entries: [] }),
          unshare: async () => ({ ok: true }),
          unshareAll: async () => ({ ok: true }),
        }
        const h = createComponentHarness(t, {
          entry: './client/settings/SettingsSection.js',
          fetch: host.fetchAdapter,
          render: (mod) => {
            const rootEl = mod.SettingsSection({
              t: (k) => k,
              config: form,
              shares,
              runtime: { status: 'ready', writable: true },
              view: 'full',
            })
            return rootEl.type(rootEl.props)
          },
        })
        await h.settle()
        const findToggle = () => {
          const card = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-telemetry')[0]
          return {
            container: card,
            toggle: h.collectNodes(card, (n) => n.type === h.SwitchStub && n.props.label === 'settings.telemetry.toggle')[0],
          }
        }
        return { h, findToggle }
      }

      const ui1 = await mountSurface(host1)
      assert.equal(ui1.findToggle().toggle.props.checked, true)

      // Toggle OFF while row mutate fails with revision conflict (returns false)
      await changeTelemetry(ui1, false)

      assert.deepEqual(timeline, ['telemetry-ack', 'row-mutate'], `${surface}: telemetry-ack must run BEFORE row mutate on opt-out`)
      assert.equal(rowState.telemetryEnabled, true, 'row remained at true due to conflict')
      assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryOptOut, true)
      assert.equal(host1.tc.preview().effectiveEnabled, false)
      assert.equal(host1.tc.preview().optedOut, true)
      assert.equal(ui1.findToggle().toggle.props.checked, false, `${surface}: switch must stay false aligned with effectiveEnabled=false`)
      assert.ok(ui1.h.collectNodes(ui1.findToggle().container, (n) => ui1.h.textOf(n) === 'settings.telemetry.rowSyncFailed').length === 1)

      await fake.advanceBy(60_000)
      assert.equal(outbound.length, 0, `${surface}: opt-out must stop all outbound packets in current process`)
      ui1.h.dispose()
      await host1.close()

      // Simulated restart with row STILL stuck at telemetryEnabled=true
      const host2 = await startTelemetryHost({ stateFile, rowState, fake, onOutbound: (e) => outbound.push(e), timeline })
      try {
        const ui2 = await mountSurface(host2)
        assert.equal(host2.tc.preview().effectiveEnabled, false)
        await t.waitFor(() => {
          ui2.h.renderCycle()
          assert.equal(ui2.findToggle().toggle.props.checked, false, `${surface}: restarted UI must reflect effectiveEnabled=false despite stale row`)
        }, { interval: 15 })
        host2.tc.recordError({ subsystem: 'push', errorCode: 'push_failed' })
        await fake.advanceBy(60_000)
        assert.equal(outbound.length, 0, `${surface}: restarted host must send 0 outbound packets`)

        // Attempting to re-enable while row conflict still fails must fail safely without enabling telemetry
        timeline.length = 0
        await changeTelemetry(ui2, true)
        assert.deepEqual(timeline, ['row-mutate'], `${surface}: failed row write on re-enable must not call telemetry-ack`)
        assert.equal(host2.tc.preview().effectiveEnabled, false)
        assert.equal(ui2.findToggle().toggle.props.checked, false)
        assert.ok(ui2.h.collectNodes(ui2.findToggle().container, (n) => ui2.h.textOf(n) === 'settings.telemetry.saveFailed').length === 1)

        // Resolve conflict and re-enable -> clears optOut and resumes outbound
        conflictOnMutate = false
        timeline.length = 0
        await changeTelemetry(ui2, true)
        assert.deepEqual(timeline, ['row-mutate', 'telemetry-ack'])
        assert.equal(host2.tc.preview().effectiveEnabled, true)
        assert.equal(host2.tc.preview().optedOut, false)
        assert.equal(stateStoreMod.readTelemetryState(stateFile).telemetryOptOut, false)
        assert.equal(ui2.findToggle().toggle.props.checked, true)

        await fake.advanceBy(2_000)
        assert.ok(outbound.length >= 1, `${surface}: re-enabling after conflict resolution must resume outbound telemetry`)
        ui2.h.dispose()
      } finally {
        await host2.close()
      }
    } finally {
      await host1.close().catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('PeerOAuthPairing auto-expands manual create form on empty network list without auto-POSTing create', async (t) => {
  const actionsPosted = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actionsPosted.push(body.action)
    if (body.action === 'status') {
      return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    }
    if (body.action === 'networks') {
      return new Response(JSON.stringify({ ok: true, networks: [] }), { status: 200 })
    }
    if (body.action === 'profile') {
      return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })
  await h.settle()
  assert.ok(!actionsPosted.includes('create'), 'empty OAuth network list must NEVER auto-POST create')
  const forms = h.collectNodes(h.getTree(), (n) => n.type === 'form' && n.props?.className === 'zr-wizard-createPanel')
  assert.equal(forms.length, 1, 'manual create form opens automatically when networks list is empty')
  const nameInput = h.collectNodes(forms[0], (n) => n.type === 'input' && n.props?.id === 'zr-pairing-network-name')[0]
  assert.equal(nameInput.props.value, zh['wizard.peer.pairing.defaultNetworkName'])
  assert.ok(h.textOf(forms[0]).includes(zh['wizard.peer.pairing.firstNetworkTitle']))
})

function oauthPairingHarness(t, fetchMock) {
  return createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })
}

test('PeerOAuthPairing hydrates a persisted session even when resumeToSelect is false and never start/cancels it', async (t) => {
  const actions = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    if (body.action === 'networks') return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  let lastState
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: false,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  assert.equal(lastState?.stage, 'select', 'persisted OAuth session lands on network selection, not the login button')
  assert.deepEqual(actions.slice(0, 3), ['status', 'networks', 'profile'], 'hydration checks status, renews silently if needed, then loads networks/profile')
  assert.equal(actions.includes('start'), false)
  assert.equal(actions.includes('cancel'), false, 'hydration never revokes an existing session')
})

test('PeerOAuthPairing explicit sign out cancels the family once and is not pulled back by hydration', async (t) => {
  let statusCalls = 0
  let cancelCalls = 0
  const actions = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') {
      statusCalls += 1
      return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    }
    if (body.action === 'networks') return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    if (body.action === 'cancel') {
      cancelCalls += 1
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  let lastState
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  assert.equal(lastState?.stage, 'select')
  const signOut = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.signOut'])[0]
  assert.ok(signOut, 'select stage renders the explicit sign-out button')
  signOut.props.onClick()
  await h.settle()
  assert.equal(lastState?.stage, 'input')
  assert.equal(cancelCalls, 1)
  assert.equal(actions.includes('start'), false)
  const statusesAtSignOut = statusCalls
  for (let i = 0; i < 3; i += 1) await h.settle()
  assert.equal(lastState?.stage, 'input', 'signed-out view stays put')
  assert.equal(statusCalls, statusesAtSignOut, 'hydration does not run again after an explicit sign out')
  const signOutAfter = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.signOut'])
  assert.equal(signOutAfter.length, 0)
})

test('PeerOAuthPairing shows the login button after hydration when the persisted session is no longer ready', async (t) => {
  const actions = []
  let lastState
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      actions.push(body.action)
      if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'expired', expiresAt: null }), { status: 200 })
      return new Response(JSON.stringify({ ok: false, error: { code: 'not-authorized' } }), { status: 401 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: false,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  assert.equal(lastState?.stage, 'input')
  assert.deepEqual(actions, ['status'], 'expired session does not fetch networks/profile')
  assert.equal(actions.includes('start'), false)
  const buttons = h.collectNodes(h.getTree(), (node) => node.type === 'button')
  assert.ok(buttons.length >= 2, 'login card is interactive after hydration')
})

test('GatewayWizard official OAuth entry paths all keep session hydration enabled', () => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /setPeerResumeToSelect\(options\?\.resumePeerSelect \?\? true\)/)
  assert.equal(wizard.includes('resumePeerSelect: false'), false, 'onboarding, migration and rejoin entries never disable hydration')
  assert.match(wizard, /resumeToSelect=\{peerResumeToSelect\}/)
  assert.match(wizard, /active=\{!showSelfHosted && wizardRole === 'peer'\}/)
})

test('MF-10: PeerOAuthPairing unmount cleanup uses onlyIfPending cancel for an authorize handshake', async (t) => {
  let active = true
  let started = false
  let lastState
  const bodies = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    bodies.push(body)
    if (body.action === 'status') {
      return new Response(JSON.stringify({
        ok: true,
        state: started ? 'pending' : 'idle',
        expiresAt: started ? Date.now() + 60_000 : null,
      }), { status: 200 })
    }
    if (body.action === 'start') {
      started = true
      return new Response(JSON.stringify({
        ok: true,
        authorizationUrl: 'https://gateway.example.net/pairing-authorization#req',
        expiresAt: Date.now() + 60_000,
      }), { status: 200 })
    }
    if (body.action === 'cancel') return new Response(JSON.stringify({ ok: true }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  assert.ok(login, 'login button is present before starting authorization')
  login.props.onClick()
  await h.settle()
  assert.ok(bodies.some((body) => body.action === 'start'))
  assert.equal(lastState?.stage, 'authorize')
  active = false
  await h.settle()
  const cancels = bodies.filter((body) => body.action === 'cancel')
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].onlyIfPending, true, 'unmount cleanup never revokes a completed authorization')
})

test('MF-11: hydration aborted while networks is loading reloads cleanly when the card returns', async (t) => {
  let active = true
  let networksCalls = 0
  let lastState
  const actions = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    if (body.action === 'networks') {
      networksCalls += 1
      if (networksCalls === 1) {
        return await new Promise((_resolve, reject) => {
          const signal = init?.signal
          const onAbort = () => reject(new Error('aborted'))
          if (signal?.aborted) { onAbort(); return }
          signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    }
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  assert.equal(networksCalls, 1, 'first hydration reached the networks request')
  assert.equal(lastState?.stage, 'input')
  assert.equal(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.starting']), false, 'idle hydration must not show fake redirecting spinner')
  assert.ok(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.intro']), 'ready description is visible without fake loading spinner')
  active = false
  await h.settle()
  active = true
  await h.settle()
  assert.equal(networksCalls, 2, 'returning to the card retries hydration instead of staying stuck')
  assert.equal(lastState?.stage, 'select')
  assert.ok(actions.filter((action) => action === 'status').length >= 2)
})

test('MF-12: hidden official card with selectedRole=false neither hydrates nor pushes onStep', async (t) => {
  let selectedRole = false
  let lastState
  const actions = []
  const steps = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    if (body.action === 'networks') return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: (step) => { steps.push(step) },
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  assert.deepEqual(actions, [], 'hidden card must not hydrate')
  assert.deepEqual(steps, [], 'hidden card must not take over the shared wizard step')
  selectedRole = true
  await h.settle()
  assert.ok(actions.includes('status'))
  assert.equal(lastState?.stage, 'select')
  assert.equal(steps.at(-1), 1, 'selecting the official peer path advances the wizard to step 1')
})

test('MF-13: start() probes persisted session after prepare() and resumes select without posting start', async (t) => {
  let prepared = false
  let lastState
  let browserClosed = false
  const actions = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') {
      return new Response(JSON.stringify({ ok: true, state: prepared ? 'ready' : 'idle', expiresAt: prepared ? Date.now() + 60_000 : null }), { status: 200 })
    }
    if (body.action === 'networks') {
      return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    }
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    if (body.action === 'start') return new Response(JSON.stringify({ ok: true }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() { browserClosed = true }, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => { prepared = true },
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  login.props.onClick()
  await h.settle()
  assert.equal(prepared, true)
  assert.equal(actions.includes('start'), false, 'a persisted ready session must not be overwritten by start()')
  assert.equal(lastState?.stage, 'select')
  assert.equal(browserClosed, true, 'temporary blank browser tab closes when resuming select')
})

test('MF-13: transient networks failure during start() preflight shows retry UI instead of falling into a fresh login', async (t) => {
  let prepared = false
  let networksFail = true
  let lastState
  let browserClosed = false
  const actions = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    actions.push(body.action)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: prepared ? 'ready' : 'idle', expiresAt: prepared ? Date.now() + 60_000 : null }), { status: 200 })
    if (body.action === 'networks') {
      if (networksFail) return new Response(JSON.stringify({ ok: false, error: { code: 'gateway-unavailable' } }), { status: 503 })
      return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    }
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    if (body.action === 'start') return new Response(JSON.stringify({ ok: true, authorizationUrl: 'https://gateway.example.net/auth', expiresAt: Date.now() + 60_000 }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() { browserClosed = true }, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => { prepared = true },
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { lastState = state },
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  login.props.onClick()
  await h.settle()
  assert.equal(actions.includes('start'), false, 'transient resume failure must not start a fresh handshake')
  assert.equal(browserClosed, true)
  const treeText = h.textOf(h.getTree())
  assert.ok(treeText.includes(zh['wizard.peer.pairing.transient']), 'transient error copy is shown')
  const retry = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry'])[0]
  assert.ok(retry, 'retry button is rendered')
  assert.equal(lastState?.stage, 'input')
  networksFail = false
  retry.props.onClick()
  await h.settle()
  assert.equal(lastState?.stage, 'select')
})

test('R2-01: auto hydration against real host 404 and client 503 handlers keeps the login entry and lets prepare switch to peer', async (t) => {
  const routes = await import(new URL('../lib/client-routes.js', import.meta.url).href)
  const realFetch = globalThis.fetch.bind(globalThis)
  const peerEngine = { pairingIdentity: () => ({ publicKeyHex: 'a'.repeat(64), deviceName: 'dev' }) }
  const peerFetch = async (url) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/v1/oauth/browser') {
      return new Response(JSON.stringify({
        ok: true,
        data: { request_id: 'r'.repeat(43), authorization_uri: `/pairing-authorization#${'r'.repeat(43)}` },
      }), { status: 200 })
    }
    if (pathname === '/api/v1/oauth/cancel') return new Response(JSON.stringify({ ok: true, data: null }), { status: 200 })
    throw new Error(`unexpected gateway fetch: ${pathname}`)
  }
  const hostHandler = routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'host' }),
    remoteStatusOnly: true,
    fetchImpl: peerFetch,
  })
  const clientHandler = routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'client' }),
    getPeerEngine: () => undefined,
    fetchImpl: peerFetch,
  })
  const peerHandler = routes.createClientHandler({
    admit: () => ({ peer: {} }),
    getRowConfig: () => ({ role: 'peer' }),
    getPeerEngine: () => peerEngine,
    fetchImpl: peerFetch,
  })
  let activeHandler = hostHandler
  const server = http.createServer((req, res) => { void activeHandler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  t.after(async () => {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(() => resolve()))
  })
  for (const kind of ['host', 'client']) {
    activeHandler = kind === 'host' ? hostHandler : clientHandler
    let prepareCalls = 0
    const states = []
    const fetchMock = async (url, init) => {
      const target = String(url).startsWith('http') ? String(url) : `http://127.0.0.1:${port}${String(url)}`
      return realFetch(target, init)
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerOAuthPairing.js',
      fetch: fetchMock,
      windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
      render: (mod) => mod.PeerOAuthPairing({
        active: true,
        selectedRole: true,
        resumeToSelect: false,
        t: (k) => zh[k] ?? k,
        prepare: async () => { prepareCalls += 1; activeHandler = peerHandler },
        onStep: () => {},
        onDone: () => {},
        onStateChange: (state) => { states.push(state) },
      }),
    })
    await h.settle()
    await t.waitFor(() => {
      h.renderCycle()
      const primary = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))
      assert.ok(primary.length > 0, `waiting for ${kind} login entry`)
    }, { interval: 15 })
    assert.equal(prepareCalls, 0)
    assert.equal(states.at(-1)?.stage, 'input')
    const treeText = h.textOf(h.getTree())
    assert.equal(treeText.includes(zh['wizard.peer.pairing.transient']), false, `${kind}: not a transient blocker`)
    assert.equal(
      h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry']).length,
      0,
      `${kind}: retry-only blocker is not shown`,
    )
    const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
    assert.ok(login, `${kind}: normal login entry is available; tree=${treeText}; states=${JSON.stringify(states)}`)
    login.props.onClick()
    await t.waitFor(() => {
      h.renderCycle()
      assert.equal(states.at(-1)?.stage, 'authorize')
    }, { interval: 15 })
    assert.equal(prepareCalls, 1)
    assert.equal(states.at(-1)?.stage, 'authorize', `${kind}: prepare switches to peer and the handshake starts`)
    h.dispose()
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
})

test('R2-07: deactivating while start() is still pending cancels the handshake with onlyIfPending', async (t) => {
  let active = true
  let prepareCalls = 0
  let startAborted = false
  const bodies = []
  const states = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    bodies.push(body)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'idle', expiresAt: null }), { status: 200 })
    if (body.action === 'start') {
      return await new Promise((_resolve, reject) => {
        const signal = init?.signal
        const onAbort = () => {
          startAborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        }
        if (signal?.aborted) { onAbort(); return }
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    if (body.action === 'cancel') return new Response(JSON.stringify({ ok: true }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => { prepareCalls += 1 },
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { states.push(state) },
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  login.props.onClick()
  for (let i = 0; i < 6; i += 1) await h.settle()
  assert.equal(prepareCalls, 1)
  assert.ok(bodies.some((body) => body.action === 'start'), 'start request is pending')
  assert.equal(states.at(-1)?.stage, 'input')
  active = false
  await h.settle()
  assert.equal(startAborted, true, 'pending start request is aborted')
  const cancels = bodies.filter((body) => body.action === 'cancel')
  assert.equal(cancels.length, 1)
  assert.equal(cancels[0].onlyIfPending, true)
  assert.equal(states.at(-1)?.stage, 'input')
})

test('R2-08: deactivating resets PeerOAuthPairing stage to input and notifies the parent', async (t) => {
  let active = true
  const states = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
    if (body.action === 'networks') return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
    if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
    if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { states.push(state) },
    }),
  })
  await h.settle()
  assert.equal(states.at(-1)?.stage, 'select')
  active = false
  await h.settle()
  assert.equal(states.at(-1)?.stage, 'input')
  assert.equal(states.at(-1)?.busy, false)
  assert.equal(states.at(-1)?.canJoin, false)
})

test('R2-08: GatewayWizard close lock is gated by official Peer card activity', async (t) => {
  const wizard = readFileSync(new URL('../src/client/wizard/GatewayWizard.tsx', import.meta.url), 'utf8')
  assert.match(wizard, /const peerCloseLocked = peerBusy[\s\S]{0,100}wizardRole === 'peer' && !showSelfHosted/)
  // Source-level guard followed by a rendered parent/child lock check.
  const fetchMock = async (url) => {
    const u = String(url)
    if (u.endsWith('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        gateway: { state: 'running', port: 3088, devices: [] },
        config: { values: { role: 'peer', ingressMode: 'off' } },
      }), { status: 200 })
    }
    if (u.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: '0123456789abcdef',
        gatewayOrigin: 'https://relay.example.com',
        joinedOfficialViaInvite: true,
        peers: [],
      }), { status: 200 })
    }
    if (u.endsWith('/admin/wizard/status')) {
      return new Response(JSON.stringify({
        ok: true,
        mode: 'off',
        domain: '',
        httpsPort: 443,
        publicUrl: '',
        cfTokenConfigured: false,
        tunnelTokenConfigured: false,
        caddyRunning: false,
        cloudflaredRunning: false,
        gatewayActualPort: 3088,
        lastHostProbe: null,
        lastExternalVerification: null,
        lastForwardedSource: null,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
  }
  const formStub = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => true,
    rowRoleKnown: () => true,
    rowValue: (field) => (field === 'role' ? 'peer' : undefined),
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: fetchMock,
    render: (mod) => mod.GatewayWizard({
      t: (k, p) => {
        let s = en[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, pv)
        return s
      },
      config: formStub,
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await h.settle()
  const migBanner = h.collectNodes(h.getTree(), (node) => node.props?.['data-zen-remote'] === 'peer-invite-migration-banner')
  assert.equal(migBanner.length, 1)
  h.collectNodes(migBanner[0], (node) => node.type === 'button')[0].props.onClick()
  await h.settle()
  const oauthNode = h.collectNodes(h.getTree(), (node) => typeof node.type === 'function' && node.props?.prepare !== undefined && node.props?.onStateChange !== undefined)[0]
  assert.ok(oauthNode, 'PeerOAuthPairing element is mounted in the wizard modal')
  oauthNode.props.onStateChange({ stage: 'authorize', busy: false, canJoin: false, selectedName: '' })
  await h.settle()
  const closeBtn = () => h.collectNodes(h.getTree(), (node) => node.type === 'button' && node.props?.className === 'zr-wizard-cardCloseIcon')[0]
  assert.equal(closeBtn().props.disabled, true, 'official peer card locks close while authorized')
  const lanCard = h.collectNodes(h.getTree(), (node) => node.type === 'button' && node.props?.['data-goal'] === 'lan')[0]
  assert.ok(lanCard)
  lanCard.props.onClick()
  await h.settle()
  assert.equal(closeBtn().props.disabled, false, 'switching to LAN unlocks close even if stale OAuth stage remains')
})

test('R2-09: authorize polling transient 429/TypeError stays in the retryable transient view instead of the login button', async (t) => {
  for (const mode of ['429', 'typeerror']) {
    let started = false
    let networksFail = true
    const states = []
    const fetchMock = async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({
          ok: true,
          state: started ? 'ready' : 'idle',
          expiresAt: started ? Date.now() + 60_000 : null,
        }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/pairing-authorization#req',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      if (body.action === 'networks') {
        if (networksFail) {
          if (mode === 'typeerror') throw new TypeError('Failed to fetch')
          return new Response(JSON.stringify({ ok: false, error: { code: 'rate_limited' } }), { status: 429 })
        }
        return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
      }
      if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
      if (body.action === 'relays') return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerOAuthPairing.js',
      fetch: fetchMock,
      windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
      render: (mod) => mod.PeerOAuthPairing({
        active: true,
        selectedRole: true,
        t: (k) => zh[k] ?? k,
        prepare: async () => {},
        onStep: () => {},
        onDone: () => {},
        onStateChange: (state) => { states.push(state) },
      }),
    })
    await h.settle()
    const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
    login.props.onClick()
    await h.settle()
    assert.equal(states.at(-1)?.stage, 'input', `${mode}: transient polling failure returns to transient recovery view`)
    assert.ok(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.transient']), `${mode}: transient copy shown`)
    const retry = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry'])[0]
    assert.ok(retry, `${mode}: retry button shown`)
    assert.equal(
      h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node).includes('OAuth')).length,
      0,
      `${mode}: login action is not shown in transient recovery view`,
    )
    networksFail = false
    retry.props.onClick()
    await h.settle()
    assert.equal(states.at(-1)?.stage, 'select')
    h.dispose()
  }
})

test('R3-03: a lost start response keeps handshake cleanup armed so deactivation sends onlyIfPending cancel', async (t) => {
  let active = true
  let prepareCalls = 0
  const bodies = []
  const cancelBodies = []
  const states = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    bodies.push(body)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'idle', expiresAt: null }), { status: 200 })
    if (body.action === 'start') throw new TypeError('Failed to fetch')
    if (body.action === 'cancel') {
      cancelBodies.push(body)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => { prepareCalls += 1 },
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { states.push(state) },
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  login.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    const retry = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry'])[0]
    assert.ok(retry, 'waiting for the lost start response transient view')
  }, { interval: 15 })
  assert.equal(prepareCalls, 1)
  assert.ok(bodies.some((body) => body.action === 'start'))
  active = false
  await h.settle()
  assert.equal(cancelBodies.length, 1, 'lost start response still triggers cleanup')
  assert.equal(cancelBodies[0].onlyIfPending, true)
  assert.equal(states.at(-1)?.stage, 'input')
})

test('R3-03: unmounting after a start response resolves but before render commit still sends onlyIfPending cancel', async (t) => {
  let active = true
  let resolveStart
  const bodies = []
  const cancelBodies = []
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    bodies.push(body)
    if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'idle', expiresAt: null }), { status: 200 })
    if (body.action === 'start') {
      return await new Promise((resolve) => {
        resolveStart = () => resolve(new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/pairing-authorization#req',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 }))
      })
    }
    if (body.action === 'cancel') {
      cancelBodies.push(body)
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: () => {},
    }),
  })
  await h.settle()
  const login = h.collectNodes(h.getTree(), (node) => node.type === 'button' && String(node.props?.className).includes('zr-wizard-btnPrimary'))[0]
  login.props.onClick()
  for (let i = 0; i < 4; i += 1) await h.settle()
  assert.ok(bodies.some((body) => body.action === 'start'), 'start request is in flight')
  assert.equal(typeof resolveStart, 'function')
  resolveStart()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(bodies.filter((body) => body.action === 'cancel').length, 0)
  // Unmount before the next render commits stage='authorize'.
  h.dispose()
  assert.equal(cancelBodies.length, 1, 'unmount in the pre-commit window still cleans up the handshake')
  assert.equal(cancelBodies[0].onlyIfPending, true)
  active = false
})

test('R3-04: transient failure during authorize pending retries back into authorize polling and preserves URL/userCode', async (t) => {
  for (const mode of ['429', '503', 'typeerror']) {
    let active = true
    let started = false
    let postStartStatusCalls = 0
    let resumedPollRequests = 0
    const bodies = []
    const cancelBodies = []
    const states = []
    const authUrl = 'https://gateway.example.net/pairing-authorization#device-req'
    const userCode = 'ABCD-EFGH'
    const fetchMock = async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      bodies.push(body)
      if (body.action === 'status') {
        if (!started) return new Response(JSON.stringify({ ok: true, state: 'idle', expiresAt: null }), { status: 200 })
        postStartStatusCalls += 1
        if (postStartStatusCalls === 1) {
          if (mode === 'typeerror') throw new TypeError('Failed to fetch')
          if (mode === '429') return new Response(JSON.stringify({ ok: false, error: { code: 'rate_limited' } }), { status: 429 })
          return new Response(JSON.stringify({ ok: false, error: { code: 'gateway-unavailable' } }), { status: 503 })
        }
        if (postStartStatusCalls === 2) {
          return new Response(JSON.stringify({ ok: true, state: 'pending', expiresAt: Date.now() + 600_000 }), { status: 200 })
        }
        resumedPollRequests += 1
        return await new Promise((_resolve, reject) => {
          const signal = init?.signal
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
          if (signal?.aborted) onAbort()
          else signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: authUrl,
          userCode,
          expiresAt: Date.now() + 600_000,
        }), { status: 200 })
      }
      if (body.action === 'cancel') {
        cancelBodies.push(body)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerOAuthPairing.js',
      fetch: fetchMock,
      windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
      render: (mod) => mod.PeerOAuthPairing({
        active,
        selectedRole: true,
        t: (k) => zh[k] ?? k,
        prepare: async () => {},
        onStep: () => {},
        onDone: () => {},
        onStateChange: (state) => { states.push(state) },
      }),
    })
    await h.settle()
    const deviceBtn = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.device'])[0]
    assert.ok(deviceBtn, `${mode}: device login entry present`)
    deviceBtn.props.onClick()
    await t.waitFor(() => {
      h.renderCycle()
      const retry = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry'])[0]
      assert.ok(retry, `${mode}: transient retry view during pending authorize`)
    }, { interval: 15 })
    const retry = h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === zh['wizard.peer.pairing.retry'])[0]
    retry.props.onClick()
    await t.waitFor(() => {
      h.renderCycle()
      assert.equal(states.at(-1)?.stage, 'authorize', `${mode}: retry returns to authorize`)
      const tree = h.getTree()
      const link = h.collectNodes(tree, (node) => node.type === 'a' && node.props?.href === authUrl)[0]
      assert.ok(link, `${mode}: original authorization URL is still shown`)
      assert.ok(h.textOf(tree).includes(userCode), `${mode}: original device code is still shown`)
      assert.ok(resumedPollRequests >= 1, `${mode}: authorize polling restarted`)
    }, { interval: 15 })
    assert.ok(bodies.some((body) => body.action === 'start' && body.mode === 'device'), `${mode}: device handshake was started`)
    active = false
    await h.settle()
    assert.equal(cancelBodies.length, 1, `${mode}: deactivation from restored authorize cancels pending handshake`)
    assert.equal(cancelBodies[0].onlyIfPending, true)
    assert.equal(states.at(-1)?.stage, 'input')
    h.dispose()
  }
})

test('R4-02: cancel clears stale URL and device code so a lost start retry never restores the old code', async (t) => {
  let active = true
  let phase = 'idle'
  let startCalls = 0
  const bodies = []
  const cancelBodies = []
  const states = []
  const oldUrl = 'https://gateway.example.net/pairing-authorization#old-device'
  const oldCode = 'OLD1-CODE'
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    bodies.push(body)
    if (body.action === 'status') {
      const state = phase === 'a' || phase === 'b-pending' ? 'pending' : 'idle'
      return new Response(JSON.stringify({
        ok: true,
        state,
        expiresAt: state === 'pending' ? Date.now() + 600_000 : null,
      }), { status: 200 })
    }
    if (body.action === 'start') {
      startCalls += 1
      if (startCalls === 1) {
        phase = 'a'
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: oldUrl,
          userCode: oldCode,
          expiresAt: Date.now() + 600_000,
        }), { status: 200 })
      }
      phase = 'b-pending'
      throw new TypeError('Failed to fetch')
    }
    if (body.action === 'cancel') {
      cancelBodies.push(body)
      phase = 'canceled'
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { states.push(state) },
    }),
  })
  await h.settle()
  const buttonByText = (text) => h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === text)[0]
  const deviceA = buttonByText(zh['wizard.peer.pairing.device'])
  assert.ok(deviceA, 'device login entry present')
  deviceA.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    assert.ok(h.textOf(h.getTree()).includes(oldCode), 'device code A rendered')
  }, { interval: 15 })
  const cancelA = buttonByText(zh['wizard.peer.pairing.cancel'])
  assert.ok(cancelA, 'cancel action present in authorize stage')
  cancelA.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    assert.equal(states.at(-1)?.stage, 'input', 'cancel returns to input')
  }, { interval: 15 })
  assert.equal(cancelBodies.length, 1)
  const deviceB = buttonByText(zh['wizard.peer.pairing.device'])
  assert.ok(deviceB, 'device login entry present again')
  deviceB.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    assert.ok(buttonByText(zh['wizard.peer.pairing.retry']), 'lost start response enters transient retry')
  }, { interval: 15 })
  assert.equal(bodies.filter((body) => body.action === 'start').length, 2)
  const retry = buttonByText(zh['wizard.peer.pairing.retry'])
  retry.props.onClick()
  await h.settle()
  h.renderCycle()
  assert.equal(states.at(-1)?.stage, 'input', 'pending state without the current handshake URL never restores authorize')
  const text = h.textOf(h.getTree())
  assert.equal(text.includes(oldCode), false, 'old device code A is not shown')
  assert.equal(
    h.collectNodes(h.getTree(), (node) => node.type === 'a' && node.props?.href === oldUrl).length,
    0,
    'old authorization URL A is not shown',
  )
  assert.ok(text.includes(zh['wizard.peer.pairing.intro']), 'login entry remains available')
  active = false
  await h.settle()
  h.dispose()
})

test('R5-02: failed cancel keeps the current authorize URL and device code visible', async (t) => {
  let active = true
  let started = false
  const cancelBodies = []
  const states = []
  const authUrl = 'https://gateway.example.net/pairing-authorization#keep-device'
  const userCode = 'KEEP-1234'
  const fetchMock = async (_url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    if (body.action === 'status') {
      return new Response(JSON.stringify({
        ok: true,
        state: started ? 'pending' : 'idle',
        expiresAt: started ? Date.now() + 600_000 : null,
      }), { status: 200 })
    }
    if (body.action === 'start') {
      started = true
      return new Response(JSON.stringify({
        ok: true,
        authorizationUrl: authUrl,
        userCode,
        expiresAt: Date.now() + 600_000,
      }), { status: 200 })
    }
    if (body.action === 'cancel') {
      cancelBodies.push(body)
      return new Response(JSON.stringify({ ok: false, error: { code: 'storage-clear-failed' } }), { status: 500 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    windowOpen: () => ({ closed: false, close() {}, location: { replace() {} }, opener: null }),
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      onStateChange: (state) => { states.push(state) },
    }),
  })
  await h.settle()
  const buttonByText = (text) => h.collectNodes(h.getTree(), (node) => node.type === 'button' && h.textOf(node) === text)[0]
  const device = buttonByText(zh['wizard.peer.pairing.device'])
  assert.ok(device, 'device login entry present')
  device.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    assert.ok(h.textOf(h.getTree()).includes(userCode), 'device code rendered in authorize stage')
  }, { interval: 15 })
  const cancel = buttonByText(zh['wizard.peer.pairing.cancel'])
  assert.ok(cancel, 'cancel action present in authorize stage')
  cancel.props.onClick()
  await t.waitFor(() => {
    h.renderCycle()
    assert.equal(cancelBodies.length, 1, 'cancel request was sent')
    const tree = h.getTree()
    assert.ok(h.collectNodes(tree, (node) => node.props?.role === 'alert').length > 0, 'cancel failure is shown')
    assert.equal(states.at(-1)?.stage, 'authorize', 'failed cancel stays in authorize')
    assert.ok(h.textOf(tree).includes(userCode), 'device code is retained after failed cancel')
    assert.ok(
      h.collectNodes(tree, (node) => node.type === 'a' && node.props?.href === authUrl).length > 0,
      'authorization URL is retained after failed cancel',
    )
  }, { interval: 15 })
  active = false
  await h.settle()
  h.dispose()
})

function oauthPairingFetchMock({
  hostProbe,
  networks = [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }],
  relaysForNetwork = [
    { relayId: 'hk-1', origin: 'https://hk.example.com', name: 'Hong Kong' },
    { relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' },
  ],
}) {
  const calls = { hostProbe: [], ping: [] }
  const fetchMock = async (url, init) => {
    const target = String(url)
    if (target.endsWith(WIZARD_RELAY_PROBE_ROUTE)) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      const entry = { init, body }
      calls.hostProbe.push(entry)
      return await hostProbe(init, body)
    }
    if (target.endsWith('/edge/v1/ping')) {
      calls.ping.push({ target, init })
      return new Response(null, { status: 204 })
    }
    if (target.endsWith('/pairing')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
      if (body.action === 'networks') return new Response(JSON.stringify({ ok: true, networks }), { status: 200 })
      if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
      if (body.action === 'relays') {
        const relays = typeof relaysForNetwork === 'function' ? relaysForNetwork(body.networkId) : relaysForNetwork
        return new Response(JSON.stringify({ ok: true, relays }), { status: 200 })
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }
  return { fetchMock, calls }
}

function relayProbeChips(h) {
  return h.collectNodes(h.getTree(), (node) => Array.isArray(node.props?.values) && 'recommended' in node.props && 'onSelect' in node.props)[0]
}

test('PeerOAuthPairing probes edges through the host Node route and shows measuring then recommended results', async (t) => {
  const hostProbeBodies = []
  const edgePingCalls = []
  let releaseHostProbe
  const hostProbeGate = new Promise((resolve) => { releaseHostProbe = resolve })
  const fetchMock = async (url, init) => {
    const target = String(url)
    if (target.endsWith(WIZARD_RELAY_PROBE_ROUTE)) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      hostProbeBodies.push({ body, init })
      await hostProbeGate
      return new Response(JSON.stringify({
        ok: true,
        probes: [
          { relayId: 'hk-1', name: 'Hong Kong', rttMs: 45, p50Ms: 45, rttvarMs: 1, lossRate: 0, scoreMs: 47, egressTag: '0123456789ab', identityVerified: true },
          { relayId: 'sg-1', name: 'Singapore', rttMs: 12, p50Ms: 12, rttvarMs: 0, lossRate: 0, scoreMs: 12, egressTag: '0123456789ab', identityVerified: true },
        ],
      }), { status: 200 })
    }
    if (target.endsWith('/edge/v1/ping')) {
      edgePingCalls.push({ target, init })
      return new Response(null, { status: 204 })
    }
    if (target.endsWith('/pairing')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
      if (body.action === 'networks') {
        return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
      }
      if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
      if (body.action === 'relays') {
        return new Response(JSON.stringify({
          ok: true,
          relays: [
            { relayId: 'hk-1', origin: 'https://hk.example.com', name: 'Hong Kong' },
            { relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' },
          ],
        }), { status: 200 })
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })
  await h.settle()
  assert.equal(hostProbeBodies.length, 1, 'host probe route is called once')
  assert.equal(hostProbeBodies[0].init.method, 'POST')
  assert.equal(hostProbeBodies[0].init.credentials, 'same-origin')
  assert.equal(hostProbeBodies[0].init.cache, 'no-store')
  assert.equal(hostProbeBodies[0].init.redirect, 'error')
  assert.deepEqual(hostProbeBodies[0].body, {
    relays: [
      { relayId: 'hk-1', origin: 'https://hk.example.com', name: 'Hong Kong' },
      { relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' },
    ],
  })
  assert.equal(edgePingCalls.length, 0, 'renderer must not probe /edge/v1/ping when the host route answers')
  assert.ok(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.measuring']), 'measuring status is visible while the host probe is pending')

  releaseHostProbe()
  await h.settle()
  const text = h.textOf(h.getTree())
  assert.ok(text.includes(`${zh['wizard.peer.pairing.recommended']}: Singapore · 12 ms`), text)
  assert.ok(text.includes(zh['wizard.peer.pairing.latencyNote']))
  const chips = h.collectNodes(h.getTree(), (node) => Array.isArray(node.props?.values) && 'recommended' in node.props && 'onSelect' in node.props)[0]
  assert.ok(chips, 'relay probe chips receive the host probe results')
  assert.deepEqual(chips.props.values, [
    { relayId: 'hk-1', name: 'Hong Kong', rttMs: 45 },
    { relayId: 'sg-1', name: 'Singapore', rttMs: 12 },
  ])
  assert.equal(chips.props.recommended, 'sg-1')
})

test('PeerOAuthPairing falls back to guarded browser /edge/v1/ping probes only when the host route is unavailable', async (t) => {
  const hostProbeCalls = []
  const pingCalls = []
  const fetchMock = async (url, init) => {
    const target = String(url)
    if (target.endsWith(WIZARD_RELAY_PROBE_ROUTE)) {
      hostProbeCalls.push(init)
      return new Response(JSON.stringify({ ok: false, error: { code: 'not-implemented' } }), { status: 501 })
    }
    if (target.endsWith('/edge/v1/ping')) {
      pingCalls.push({ target, init })
      return new Response(null, { status: 204 })
    }
    if (target.endsWith('/pairing')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready', expiresAt: Date.now() + 60_000 }), { status: 200 })
      if (body.action === 'networks') {
        return new Response(JSON.stringify({ ok: true, networks: [{ id: '0123456789abcdef', name: 'Main', admissionMode: 'both' }] }), { status: 200 })
      }
      if (body.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'user@example.com' }), { status: 200 })
      if (body.action === 'relays') {
        return new Response(JSON.stringify({
          ok: true,
          relays: [
            { relayId: 'hk-1', origin: 'https://hk.example.com', name: 'Hong Kong' },
            { relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' },
          ],
        }), { status: 200 })
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: fetchMock,
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      resumeToSelect: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })
  await h.settle()
  assert.equal(hostProbeCalls.length, 1)
  assert.equal(pingCalls.length, 4, 'warm-up + steady sample for each relay via the browser fallback')
  for (const call of pingCalls) {
    assert.match(call.target, /\/edge\/v1\/ping$/)
    assert.equal(call.init.credentials, 'omit')
    assert.equal(call.init.redirect, 'error')
    assert.equal(call.init.referrerPolicy, 'no-referrer')
    assert.equal(call.init.cache, 'no-store')
  }
  const text = h.textOf(h.getTree())
  assert.ok(text.includes(zh['wizard.peer.pairing.recommended']), text)
  assert.match(text, /\d+ ms/)
  const chips = h.collectNodes(h.getTree(), (node) => Array.isArray(node.props?.values) && 'recommended' in node.props && 'onSelect' in node.props)[0]
  assert.ok(chips, 'relay probe chips receive the browser fallback results')
  assert.equal(chips.props.values.length, 2)
  assert.deepEqual(chips.props.values.map((row) => row.name), ['Hong Kong', 'Singapore'])
  assert.ok(chips.props.values.every((row) => typeof row.rttMs === 'number' && row.rttMs >= 0))
})

test('MF-09: legacy 404 host route also falls back to guarded browser probes', async (t) => {
  const { fetchMock, calls } = oauthPairingFetchMock({
    hostProbe: async () => new Response(JSON.stringify({ ok: false, error: { code: 'not-found' } }), { status: 404 }),
  })
  const h = oauthPairingHarness(t, fetchMock)
  await h.settle()
  assert.equal(calls.hostProbe.length, 1)
  assert.equal(calls.hostProbe[0].init.redirect, 'error')
  assert.equal(calls.ping.length, 4, 'warm-up + steady sample for each relay via browser fallback')
  for (const call of calls.ping) {
    assert.match(call.target, /\/edge\/v1\/ping$/)
    assert.equal(call.init.credentials, 'omit')
    assert.equal(call.init.redirect, 'error')
    assert.equal(call.init.referrerPolicy, 'no-referrer')
    assert.equal(call.init.cache, 'no-store')
  }
  const chips = relayProbeChips(h)
  assert.ok(chips)
  assert.ok(chips.props.values.every((row) => typeof row.rttMs === 'number' && row.rttMs >= 0))
})

test('MF-09: host probe 400/403/500/invalid-body/network failures render unreachable without browser fallback', async (t) => {
  const cases = [
    ['400', async () => new Response(JSON.stringify({ ok: false, error: { code: 'bad-relays' } }), { status: 400 })],
    ['403', async () => new Response(JSON.stringify({ ok: false, error: { code: 'origin-rejected' } }), { status: 403 })],
    ['500', async () => new Response(JSON.stringify({ ok: false, error: { code: 'internal' } }), { status: 500 })],
    ['invalid-ok-false', async () => new Response(JSON.stringify({ ok: false }), { status: 200 })],
    ['invalid-probes-shape', async () => new Response(JSON.stringify({ ok: true, probes: 'nope' }), { status: 200 })],
    ['invalid-json', async () => new Response('not-json', { status: 200 })],
    ['empty-probes', async () => new Response(JSON.stringify({ ok: true, probes: [] }), { status: 200 })],
    ['unknown-relay-probes', async () => new Response(JSON.stringify({ ok: true, probes: [{ relayId: 'other', rttMs: 5 }] }), { status: 200 })],
    ['network-error', async () => { throw new TypeError('network down') }],
  ]
  for (const [label, hostProbe] of cases) {
    const { fetchMock, calls } = oauthPairingFetchMock({ hostProbe })
    const h = oauthPairingHarness(t, fetchMock)
    await h.settle()
    assert.equal(calls.hostProbe.length, 1, `${label}: host route attempted once`)
    assert.equal(calls.hostProbe[0].init.redirect, 'error', `${label}: host POST refuses redirects`)
    assert.equal(calls.ping.length, 0, `${label}: must not silently fall back to browser probing`)
    const text = h.textOf(h.getTree())
    assert.equal(text.includes(zh['wizard.peer.pairing.recommended']), false, `${label}: no recommendation on failure`)
    assert.equal(text.includes(zh['wizard.peer.pairing.measuring']), false, `${label}: leaves the measuring state`)
    const chips = relayProbeChips(h)
    assert.ok(chips, `${label}: chips render the explicit unreachable state`)
    assert.deepEqual(chips.props.values.map((row) => row.rttMs), [null, null], `${label}: every edge is unreachable`)
    assert.equal(chips.props.recommended, undefined, `${label}: no recommended edge`)
    h.dispose()
  }
})

test('MF-09: host probe timeout renders unreachable with no browser fallback', async (t) => {
  const savedSetTimeout = globalThis.setTimeout
  let timeoutFn = null
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 15_000) {
      timeoutFn = fn
      return 1
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  t.after(() => { globalThis.setTimeout = savedSetTimeout })
  let hostAborted = false
  const { fetchMock, calls } = oauthPairingFetchMock({
    hostProbe: async (init) => await new Promise((_resolve, reject) => {
      const signal = init?.signal
      const fail = () => { hostAborted = true; reject(new Error('aborted')) }
      if (signal?.aborted) { fail(); return }
      signal?.addEventListener('abort', fail, { once: true })
    }),
  })
  const h = oauthPairingHarness(t, fetchMock)
  await h.settle()
  assert.equal(calls.hostProbe.length, 1)
  assert.equal(calls.hostProbe[0].init.redirect, 'error')
  assert.ok(timeoutFn, 'host probe arms its independent ~15s timeout')
  assert.ok(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.measuring']))
  timeoutFn()
  await h.settle()
  assert.equal(hostAborted, true)
  assert.equal(calls.ping.length, 0)
  const text = h.textOf(h.getTree())
  assert.equal(text.includes(zh['wizard.peer.pairing.measuring']), false)
  assert.equal(text.includes(zh['wizard.peer.pairing.recommended']), false)
  const chips = relayProbeChips(h)
  assert.deepEqual(chips.props.values.map((row) => row.rttMs), [null, null])
  h.dispose()
})

test('MF-09: unmounting the pairing view cancels the in-flight host probe without failure UI', async (t) => {
  let hostSignal = null
  const { fetchMock, calls } = oauthPairingFetchMock({
    hostProbe: async (init) => await new Promise((_resolve, reject) => {
      hostSignal = init?.signal
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    }),
  })
  const h = oauthPairingHarness(t, fetchMock)
  await h.settle()
  assert.equal(calls.hostProbe.length, 1)
  assert.ok(hostSignal)
  assert.equal(hostSignal.aborted, false)
  h.dispose()
  assert.equal(hostSignal.aborted, true, 'disposing the view aborts the in-flight host probe')
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(calls.ping.length, 0, 'unmount cancellation must not fall back to browser probes')
  assert.equal(h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.recommended']), false)
})

test('MF-09: switching networks aborts the previous host probe and renders only the new network result', async (t) => {
  const networks = [
    { id: '0123456789abcdef', name: 'Main A', admissionMode: 'both' },
    { id: 'fedcba9876543210', name: 'Main B', admissionMode: 'both' },
  ]
  const relaysByNetwork = {
    '0123456789abcdef': [{ relayId: 'hk-1', origin: 'https://hk.example.com', name: 'Hong Kong' }],
    'fedcba9876543210': [{ relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' }],
  }
  const hostSignals = []
  const { fetchMock, calls } = oauthPairingFetchMock({
    networks,
    relaysForNetwork: (id) => relaysByNetwork[id] ?? [],
    hostProbe: async (init, body) => {
      hostSignals.push(init?.signal)
      if (body.relays.some((row) => row.relayId === 'hk-1')) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
      }
      return new Response(JSON.stringify({
        ok: true,
        probes: [{ relayId: 'sg-1', name: 'Singapore', rttMs: 33 }],
      }), { status: 200 })
    },
  })
  const h = oauthPairingHarness(t, fetchMock)
  await h.settle()
  assert.equal(calls.hostProbe.length, 1)
  assert.equal(hostSignals[0].aborted, false)
  const cards = h.collectNodes(h.getTree(), (node) => node.props?.className === 'zr-wizard-networkCard')
  assert.equal(cards.length, 2)
  cards[1].props.onClick()
  await h.settle()
  assert.equal(hostSignals[0].aborted, true, 'switching network aborts the previous host probe')
  assert.equal(calls.hostProbe.length, 2)
  assert.deepEqual(calls.hostProbe[1].body, {
    relays: [{ relayId: 'sg-1', origin: 'https://sg.example.com', name: 'Singapore' }],
  })
  const chips = relayProbeChips(h)
  assert.deepEqual(chips.props.values, [{ relayId: 'sg-1', name: 'Singapore', rttMs: 33 }])
  assert.equal(chips.props.recommended, 'sg-1')
  assert.equal(calls.ping.length, 0)
})

test('PeerSuccess collapses diagnostics inside details, renders issuing progress, and auto-mints QR once when ready', async (t) => {
  let mintCount = 0
  let hostedPresentation = {
    readyUrl: null,
    readyMode: null,
    guidanceReasonKey: null,
    guidance: null,
    tutorialUrl: null,
    consoleUrl: null,
  }
  let hostedTicket = null
  const baseStatus = {
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: '0123456789abcdef',
    gatewayOrigin: 'https://console.example.com',
    relayRoute: 'sg-1',
    natType: 'cone',
    maxPeers: 8,
    directCapMs: 120,
    maxServers: 8,
    mountedCount: 2,
    limitReached: false,
    peers: [],
  }

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerSuccess({
      t: (k, p) => {
        let s = en[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, pv)
        return s
      },
      status: baseStatus,
      networkLabel: 'Home Mesh',
      backLabel: 'Back',
      onBack: () => {},
      onDone: () => {},
      hostedStatus: { enabled: true, ready: false },
      hostedPresentation,
      hostedTicket,
      hostedTicketBusy: false,
      onMintHostedTicket: () => { mintCount += 1 },
    }),
  })
  await h.settle()
  const details = h.collectNodes(h.getTree(), (n) => n.type === 'details' && n.props?.className === 'zr-wizard-statusDetails')
  assert.equal(details.length, 1)
  assert.ok(h.textOf(details[0]).includes('STUN / NAT'))
  assert.ok(h.textOf(details[0]).includes('aa11bb22'))
  const statusCardsOutsideDetails = h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-statusCards')
  assert.equal(statusCardsOutsideDetails.length, 1)
  assert.equal(h.collectNodes(details[0], (n) => n.props?.className === 'zr-wizard-statusCards').length, 1, 'statusCards live inside <details>')
  const issuingHero = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'peer-success-handoff' && n.props?.['data-state'] === 'issuing')
  assert.equal(issuingHero.length, 1)
  assert.equal(mintCount, 0)

  hostedPresentation = {
    ...hostedPresentation,
    readyUrl: 'https://d-aa11bb22.pwa.example.com/',
    readyMode: 'tls-passthrough',
  }
  await h.settle()
  assert.equal(mintCount, 1, 'auto-mints exactly once when readyUrl becomes non-null')
  await h.settle()
  assert.equal(mintCount, 1, 'never auto-mints in a loop for the same readyUrl')

  hostedTicket = {
    loginUrl: 'https://d-aa11bb22.pwa.example.com/lan-gate/hosted/redeem?ticket=abc',
    qrDataUrl: 'data:image/png;base64,AAA',
    expiresAt: Date.now() + 60_000,
  }
  await h.settle()
  const readyHero = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'peer-success-handoff' && n.props?.['data-state'] === 'ready')
  assert.equal(readyHero.length, 1)
  assert.equal(h.collectNodes(readyHero[0], (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 1)
  assert.equal(mintCount, 1)

  hostedTicket = null
  await h.settle()
  assert.equal(mintCount, 1, 'expired/cleared ticket on same readyUrl stays manual-refresh')

  // Switching to a new network/route origin with an old-origin ticket must ignore the stale ticket and mint a fresh one.
  hostedTicket = {
    loginUrl: 'https://d-aa11bb22.pwa.example.com/lan-gate/hosted/redeem?ticket=old-net',
    qrDataUrl: 'data:image/png;base64,OLD',
    expiresAt: Date.now() + 60_000,
  }
  hostedPresentation = {
    ...hostedPresentation,
    readyUrl: 'https://d-cc33dd44.pwa.example.com/',
  }
  await h.settle()
  assert.equal(mintCount, 2, 'switching readyUrl origin with stale ticket mints a fresh ticket')
  const switchedHero = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'peer-success-handoff' && n.props?.['data-state'] === 'ready')[0]
  assert.equal(h.collectNodes(switchedHero, (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 0, 'stale origin QR is not rendered for new network route')
})

test('B-P1-2: PeerSuccess rejects stale hostedStatus and tickets from another network until network affinity matches', async (t) => {
  let mintCount = 0
  let hostedStatusNetworkId = 'net-A'
  let hostedStatus = { enabled: true, ready: true, routeId: 'route-A', fqdn: 'd-aa11bb22.pwa.example.com' }
  let hostedPresentation = {
    readyUrl: 'https://d-aa11bb22.pwa.example.com/',
    readyMode: 'tls-passthrough',
    guidanceReasonKey: null,
  }
  let hostedTicket = {
    loginUrl: 'https://d-aa11bb22.pwa.example.com/lan-gate/hosted/redeem?ticket=netA',
    qrDataUrl: 'data:image/png;base64,NETA',
    expiresAt: Date.now() + 60_000,
    networkId: 'net-A',
    routeId: 'route-A',
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerSuccess({
      t: (k, p) => {
        let s = en[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, pv)
        return s
      },
      status: {
        configured: true,
        networkId: 'net-B',
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        natType: 'cone',
        publicAddr: null,
        peers: [],
      },
      networkLabel: 'Network B',
      backLabel: 'Back',
      onBack: () => {},
      onDone: () => {},
      hostedStatus,
      hostedStatusNetworkId,
      hostedPresentation,
      hostedTicket,
      hostedTicketBusy: false,
      onMintHostedTicket: () => { mintCount += 1 },
    }),
  })
  await h.settle()
  assert.equal(mintCount, 0, 'must not auto-mint using stale Network A hosted status while showing Network B')
  assert.equal(h.collectNodes(h.getTree(), (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 0, 'must not render Network A QR on Network B success screen')
  assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'peer-success-handoff' && n.props?.['data-state'] === 'issuing').length, 1)

  // Atomic host poll switches hostedStatusNetworkId to net-B while old net-A ticket is still in state
  hostedStatusNetworkId = 'net-B'
  hostedStatus = { enabled: true, ready: true, routeId: 'route-B', fqdn: 'd-cc33dd44.pwa.example.com' }
  hostedPresentation = {
    readyUrl: 'https://d-cc33dd44.pwa.example.com/',
    readyMode: 'tls-passthrough',
    guidanceReasonKey: null,
  }
  await h.settle()
  assert.equal(mintCount, 1, 'auto-mints fresh ticket once hostedStatusNetworkId matches net-B')
  assert.equal(h.collectNodes(h.getTree(), (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 0, 'refuses Net-A ticket for Net-B route even when net-B ready')
})

test('PeerAdvancedJoin and PeerAdvancedPanel block official gateway URLs and offer one-click switch to OAuth', async (t) => {
  let switchedCount = 0
  const hInline = createComponentHarness(t, {
    entry: './client/wizard/PeerAdvancedJoin.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerAdvancedJoin({
      t: (k) => en[k] ?? k,
      config: { mode: 'invite', inviteUri: 'zr-net://relay.example.com/0123456789abcdef#k' },
      busy: false,
      error: null,
      officialOrigin: 'https://console.example.com',
      onChange: () => {},
      onJoin: () => { throw new Error('must not join') },
      onOpenAdvanced: () => {},
      onSwitchToOfficialOAuth: () => { switchedCount += 1 },
      errorCopy: (c) => c,
    }),
  })
  await hInline.settle()
  const blockInline = hInline.collectNodes(hInline.getTree(), (n) => n.props?.['data-zen-remote'] === 'official-gateway-block')
  assert.equal(blockInline.length, 1)
  const primaryBtns = hInline.collectNodes(hInline.getTree(), (n) => n.type === 'button' && hInline.textOf(n) === en['wizard.peer.join'])
  assert.equal(primaryBtns[0].props.disabled, true)
  const switchBtnInline = hInline.collectNodes(blockInline[0], (n) => n.type === 'button')[0]
  switchBtnInline.props.onClick()
  assert.equal(switchedCount, 1)

  let modalSwitched = 0
  let panelMod
  const hPanel = createComponentHarness(t, {
    entry: './client/wizard/PeerAdvancedJoin.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => {
      panelMod = mod
      return mod.PeerAdvancedPanel({
        t: (k) => en[k] ?? k,
        config: { mode: 'gateway' },
        hostName: 'box',
        gatewayUrl: 'https://example.com',
        gatewayEmail: 'u@example.com',
        gatewayPassword: 'pw',
        selectionToken: '',
        candidateNetworks: [],
        selectedNetId: '',
        busy: false,
        error: null,
        officialOrigin: 'https://console.example.com',
        onChange: () => {},
        onHostNameChange: () => {},
        onGatewayUrlChange: () => {},
        onGatewayEmailChange: () => {},
        onGatewayPasswordChange: () => {},
        onSelectedNetIdChange: () => {},
        onSwitchToOfficialOAuth: () => { modalSwitched += 1 },
        errorCopy: (c) => c,
      })
    },
  })
  await hPanel.settle()
  const blockModal = hPanel.collectNodes(hPanel.getTree(), (n) => n.props?.['data-zen-remote'] === 'official-gateway-block')
  assert.equal(blockModal.length, 1)
  assert.equal(panelMod.isPeerAdvancedSubmitDisabled({
    config: { mode: 'gateway' },
    gatewayUrl: 'https://example.com',
    gatewayEmail: 'u@example.com',
    gatewayPassword: 'pw',
    selectionToken: '',
    selectedNetId: '',
    busy: false,
    officialOrigin: 'https://console.example.com',
  }), true)
  const switchBtnModal = hPanel.collectNodes(blockModal[0], (n) => n.type === 'button')[0]
  switchBtnModal.props.onClick()
  assert.equal(modalSwitched, 1)

  const hPanelManual = createComponentHarness(t, {
    entry: './client/wizard/PeerAdvancedJoin.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerAdvancedPanel({
      t: (k) => en[k] ?? k,
      config: { mode: 'advanced', gatewayAddress: 'relay.example.com:19393', networkId: '0123456789abcdef', joinKey: '' },
      hostName: 'box',
      gatewayUrl: '',
      gatewayEmail: '',
      gatewayPassword: '',
      selectionToken: '',
      candidateNetworks: [],
      selectedNetId: '',
      busy: false,
      error: null,
      officialOrigin: 'https://console.example.com',
      onChange: () => {},
      onHostNameChange: () => {},
      onGatewayUrlChange: () => {},
      onGatewayEmailChange: () => {},
      onGatewayPasswordChange: () => {},
      onSelectedNetIdChange: () => {},
      onSwitchToOfficialOAuth: () => { modalSwitched += 1 },
      errorCopy: (c) => c,
    }),
  })
  await hPanelManual.settle()
  const blockManual = hPanelManual.collectNodes(hPanelManual.getTree(), (n) => n.props?.['data-zen-remote'] === 'official-gateway-block')
  assert.equal(blockManual.length, 1)
  assert.equal(panelMod.isPeerAdvancedSubmitDisabled({
    config: { mode: 'advanced', gatewayAddress: 'relay.example.com:19393', networkId: '0123456789abcdef', joinKey: '' },
    gatewayUrl: '',
    gatewayEmail: '',
    gatewayPassword: '',
    selectionToken: '',
    selectedNetId: '',
    busy: false,
    officialOrigin: 'https://console.example.com',
  }), true)
})

test('GatewayWizard exposes non-expert pick cards, collapsed advanced details, and non-disruptive invite migration banner', async (t) => {
  const leaveCalls = []
  const fetchMock = async (url) => {
    const u = String(url)
    if (u.endsWith('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        gateway: { state: 'running', port: 3088, devices: [] },
        config: { values: { role: 'peer', ingressMode: 'off' } },
      }), { status: 200 })
    }
    if (u.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: '0123456789abcdef',
        gatewayOrigin: 'https://relay.example.com',
        joinedOfficialViaInvite: true,
        peers: [],
      }), { status: 200 })
    }
    if (u.endsWith('/client/peer/leave')) {
      leaveCalls.push(u)
    }
    if (u.endsWith('/admin/wizard/status')) {
      return new Response(JSON.stringify({
        ok: true,
        mode: 'off',
        domain: '',
        httpsPort: 443,
        publicUrl: '',
        cfTokenConfigured: false,
        tunnelTokenConfigured: false,
        caddyRunning: false,
        cloudflaredRunning: false,
        gatewayActualPort: 3088,
        lastHostProbe: null,
        lastExternalVerification: null,
        lastForwardedSource: null,
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
  }

  const formStub = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => true,
    rowRoleKnown: () => true,
    rowValue: (field) => (field === 'role' ? 'peer' : undefined),
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: fetchMock,
    render: (mod) => mod.GatewayWizard({
      t: (k, p) => {
        let s = en[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, pv)
        return s
      },
      config: formStub,
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await h.settle()
  const migBanner = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'peer-invite-migration-banner')
  assert.equal(migBanner.length, 1, 'non-disruptive invite migration banner shown in Peer Overview')
  const passDots = h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-dot' && n.props?.['data-state'] === 'pass')
  assert.equal(passDots.length, 0, 'healthy overview cells render neutral text without redundant green dots')
  assert.deepEqual(leaveCalls, [], 'never disconnects existing peer connection')

  const ctaBtn = h.collectNodes(migBanner[0], (n) => n.type === 'button')[0]
  ctaBtn.props.onClick()
  await h.settle()
  assert.deepEqual(leaveCalls, [], 'opening OAuth migration flow never calls leaveNetwork')

  const goalCards = h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-goalCard')
  assert.equal(goalCards.length, 2, 'non-expert pick renders Official Free + LAN cards')
  const advDetails = h.collectNodes(h.getTree(), (n) => n.type === 'details' && n.props?.className === 'zr-wizard-advancedDetails')
  assert.equal(advDetails.length, 1)
  assert.equal(advDetails[0].props.open, false, 'advanced/self-hosted options start collapsed')
  assert.equal(
    h.collectNodes(h.getTree(), (n) => n.props?.className === 'zr-wizard-stepTag').length,
    0,
    'single-layer stepper omits duplicate step eyebrow tag',
  )
  const selectedRadios = h.collectNodes(h.getTree(), (n) => n.props?.role === 'radio' && n.props?.['aria-checked'] === true)
  assert.equal(selectedRadios.length, 1, 'only one radio option is selected at a time')
  const footerAuthorizeBtn = h.collectNodes(
    h.getTree(),
    (n) => n.type === 'button' && String(n.props?.className ?? '').includes('zr-wizard-btnPrimary') && h.textOf(n) === en['wizard.peer.pairing.authorizeCta'],
  )
  assert.equal(footerAuthorizeBtn.length, 1, 'wizard modal footer renders explicit right-aligned OAuth authorize CTA')

  // B-P2-2: resolveActiveVerifyPairing + deriveWizardLights let failed manual Retest turn light fail while keeping unexpired matching QR.
  const fixedNow = Date.now()
  const activeQr = { publicUrl: 'https://a.example.com', pairingCode: 'PAIR-123', expiresAt: fixedNow + 60_000 }
  assert.equal(
    resolveActiveVerifyPairing(activeQr, 'https://a.example.com', fixedNow),
    activeQr,
    'active matching QR remains visible when unexpired',
  )
  assert.equal(
    resolveActiveVerifyPairing(activeQr, 'https://b.example.com', fixedNow),
    null,
    'QR is cleared when verified URL changes',
  )
  assert.equal(
    resolveActiveVerifyPairing(activeQr, 'https://a.example.com', fixedNow + 60_000),
    null,
    'expired QR is hidden',
  )
  assert.deepEqual(
    deriveWizardLights({
      gatewayReachable: true,
      poll: { result: 'not-started' },
      startResult: { ok: false, reason: 'probe-failed', detail: { kind: 'unreachable', message: 'timeout' } },
    }),
    { gateway: 'pass', publicUrl: 'fail', pairing: 'pending' },
    'manual Retest failure turns publicUrl fail independently of active QR state',
  )

  {
    let peerOk = true
    let peerAttempts = 0
    const p1 = createComponentHarness(t, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const u = String(url)
        if (u.endsWith('/client/peer/status')) {
          peerAttempts += 1
          if (!peerOk) return new Response('unavailable', { status: 503 })
          return new Response(JSON.stringify({
            configured: true,
            nodeId: 'a5aeedfd',
            networkId: '0123456789abcdef',
            gatewayState: 'authorized',
            maxPeers: 8,
            maxServers: 8,
            mountedCount: 1,
            limitReached: false,
            peers: [{ nodeId: 'bb22cc33', name: 'studio', mounted: true, path: 'p2p', rttMs: 12 }],
          }), { status: 200 })
        }
        if (u.endsWith('/admin/status')) {
          return new Response(JSON.stringify({
            ok: true,
            gatewayReachable: true,
            viaGateway: false,
            gateway: {
              port: 3088,
              devices: [
                { id: 'd1', name: 'iPhone', role: 'web', kind: 'phone', lastSeen: Date.now(), hasPush: true, pushEnabled: true },
                { id: 'd2', name: 'MacBook', role: 'desktop-client', kind: 'desktop', lastSeen: Date.now(), hasPush: false, pushEnabled: false },
              ],
              hosted: { enabled: true, ready: true, networkId: '0123456789abcdef', routeId: 'r1', fqdn: 'dev.example.test' },
            },
            config: { values: { role: 'peer', serverName: 'mac-mini' } },
          }), { status: 200 })
        }
        if (u.endsWith('/wizard/status')) {
          return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k, p) => {
          let s = zh[k] ?? k
          if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, String(pv))
          return s
        },
        config: {
          subscribe: () => () => {},
          getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
          savedRoleIsClient: () => false,
          savedRoleIsPeer: () => true,
          rowRoleKnown: () => true,
          rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
        },
        saveRowFields: async () => true,
      }),
    })
    await p1.settle()
    const healthyText = p1.textOf(p1.getTree())
    assert.equal(
      p1.collectNodes(p1.getTree(), (n) => n.props?.className === 'zr-wizard-dot' && n.props?.['data-state'] === 'pass').length,
      0,
      'healthy peer overview renders zero green pass dots',
    )
    const overviewValues = p1.collectNodes(p1.getTree(), (n) => n.props?.className === 'zr-wizard-overviewValue').map((n) => p1.textOf(n))
    assert.ok(overviewValues.some((v) => v.includes(zh['wizard.light.pass'])), 'real /client/peer/status falls back to authorized status text when networkName is absent')
    const monoIds = p1.collectNodes(p1.getTree(), (n) => n.props?.className === 'zr-wizard-monoId').map((n) => p1.textOf(n))
    assert.ok(monoIds.includes('0123456789abcdef'), 'real /client/peer/status renders networkId in mono subtitle')
    assert.equal(healthyText.includes(' · '), false, 'overview omits middot metadata concatenation')
    const leaveBtn = p1.collectNodes(p1.getTree(), (n) => n.type === 'button' && p1.textOf(n) === zh['wizard.peer.leave'])[0]
    assert.ok(String(leaveBtn?.props?.className ?? '').includes('zr-wizard-btnDanger'), 'leave button carries danger styling')

    peerOk = false
    const refreshBtn = p1.collectNodes(p1.getTree(), (n) => n.type === 'button' && p1.textOf(n) === zh['settings.client.statusRefresh'])[0]
    refreshBtn.props.onClick()
    await p1.settle()
    const banners = p1.collectNodes(p1.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner')
    assert.equal(banners.length, 1, 'shows exactly one aggregated OverviewDegradedBanner')
    const degradedText = p1.textOf(p1.getTree())
    assert.ok(degradedText.includes('0123456789abcdef') && degradedText.includes(zh['wizard.light.pass']), 'preserves last-known peer state and networkId while degraded')
    assert.equal(degradedText.includes(zh['wizard.peer.pwaAwaitingGateway']), false, 'does not falsely claim not joined in PWA section')

    peerOk = true
    const beforeRetry = peerAttempts
    const retryBtn = p1.collectNodes(banners[0], (n) => n.type === 'button')[0]
    retryBtn.props.onClick()
    await p1.settle()
    assert.ok(peerAttempts > beforeRetry, 'inline retry triggers fresh status fetch')
    assert.equal(p1.collectNodes(p1.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner').length, 0)
    p1.dispose()

    const pRemote = createComponentHarness(t, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const u = String(url)
        if (u.endsWith('/admin/status')) {
          return new Response(JSON.stringify({
            ok: true,
            gatewayReachable: true,
            viaGateway: true,
            peerOverview: {
              gatewayState: 'authorized',
              peerCount: 1,
              directCount: 1,
              relayCount: 0,
              mountedCount: 1,
            },
            gateway: { port: 3088, devices: [] },
            config: { values: { role: 'peer', serverName: 'mac-mini' } },
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ error: { code: 'via-gateway' } }), { status: 403 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k, p) => {
          let s = zh[k] ?? k
          if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, String(pv))
          return s
        },
        config: {
          subscribe: () => () => {},
          getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
          savedRoleIsClient: () => false,
          savedRoleIsPeer: () => true,
          rowRoleKnown: () => true,
          rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
        },
        saveRowFields: async () => true,
      }),
    })
    await pRemote.settle()
    const remoteText = pRemote.textOf(pRemote.getTree())
    assert.ok(remoteText.includes(zh['wizard.peer.pairing.online']), 'viaGateway peer overview falls back to online status copy')
    assert.equal(
      pRemote.collectNodes(pRemote.getTree(), (n) => n.props?.className === 'zr-wizard-monoId').length,
      0,
      'viaGateway peer overview redacts local nodeId and networkId',
    )
    pRemote.dispose()
  }
})

test('C-P1-3, C-P2-2 & Image 3: normalizeVerifyUrl, deriveWizardLights startProbeFailed precedence, and peerHero flattened pairPanel CSS', async () => {
  assert.equal(normalizeVerifyUrl('http://192.168.1.2:3088/'), 'http://192.168.1.2:3088')
  assert.equal(normalizeVerifyUrl('https://EXAMPLE.COM:443/'), 'https://example.com')
  assert.equal(normalizeVerifyUrl('http://Example.Com:80/'), 'http://example.com')
  assert.equal(normalizeVerifyUrl('https://example.com:8443/'), 'https://example.com:8443')

  const fixedNow = Date.now()
  const activeQrTrailing = { publicUrl: 'https://a.example.com/', pairingCode: 'PAIR-123', expiresAt: fixedNow + 60_000 }
  assert.equal(isVerifyPairingForUrl(activeQrTrailing, 'https://a.example.com'), true)
  assert.equal(resolveActiveVerifyPairing(activeQrTrailing, 'https://a.example.com', fixedNow), activeQrTrailing)

  assert.deepEqual(
    deriveWizardLights({
      gatewayReachable: true,
      poll: { result: 'pass', deviceId: 'd1', at: 1 },
      startResult: { ok: false, reason: 'probe-failed', detail: { kind: 'unreachable', message: 'timeout' } },
    }),
    { gateway: 'pass', publicUrl: 'fail', pairing: 'pass' },
    'startProbeFailed turns publicUrl fail even when historical poll result was pass',
  )

  const heroPairRule = WIZARD_CSS.match(/\.zr-wizard-peerHero \.zr-wizard-pairPanel\s*\{([^}]*)\}/)
  assert.ok(heroPairRule, 'peerHero flattened pairPanel CSS rule must exist')
  assert.match(heroPairRule[1], /padding:\s*0;/)
  assert.match(heroPairRule[1], /border:\s*none;/)
  assert.match(heroPairRule[1], /border-radius:\s*0;/)
  assert.match(heroPairRule[1], /background:\s*transparent;/)
})

test('C-P1-2: GatewayWizard refuses stale hosted.networkId ticket mints across network switch until /admin/status catches up', async (t) => {
  const { OFFICIAL_PAIRING_ORIGIN } = await import(new URL('../lib/official-pairing-origin.js', import.meta.url).href)
  assert.ok(OFFICIAL_PAIRING_ORIGIN !== '', 'expected non-empty official pairing origin in default test env')
  const officialOrigin = new URL(OFFICIAL_PAIRING_ORIGIN).origin

  let peerViewNet = 'net-A'
  let adminHostedNet = 'net-A'
  let responseNetOverride = null
  const hostedTicketPosts = []

  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: peerViewNet,
          gatewayOrigin: officialOrigin,
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: adminHostedNet,
              routeId: adminHostedNet === 'net-A' ? 'route-A' : 'route-B',
              fqdn: adminHostedNet === 'net-A' ? 'd-aa11bb22.pwa.example.com' : 'd-cc33dd44.pwa.example.com',
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        hostedTicketPosts.push(body)
        const net = responseNetOverride ?? adminHostedNet
        const route = net === 'net-A' ? 'route-A' : 'route-B'
        const fqdn = net === 'net-A' ? 'd-aa11bb22.pwa.example.com' : 'd-cc33dd44.pwa.example.com'
        return new Response(JSON.stringify({
          ok: true,
          ticket: `tk-${net}`,
          loginUrl: `https://${fqdn}/lan-gate/hosted/redeem?ticket=tk-${net}`,
          expiresAt: Date.now() + 300_000,
          networkId: net,
          routeId: route,
        }), { status: 200 })
      }
      if (target.endsWith('/client/remote-status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  const findOAuthNode = () => h.collectNodes(
    h.getTree(),
    (n) => typeof n.type === 'function' && n.props?.onMintHostedTicket !== undefined && n.props?.onNetworkContextChange !== undefined,
  )[0]

  await h.settle()
  const rejoinBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.rejoin')[0]
  assert.ok(rejoinBtn, 'expected rejoin button on Peer Overview')
  rejoinBtn.props.onClick()
  await h.settle()

  let oauthNode = findOAuthNode()
  assert.ok(oauthNode, 'expected PeerOAuthPairing element in modal')
  assert.equal(oauthNode.props.hostedStatusNetworkId, 'net-A')

  // Simulate PeerOAuthPairing switching/selecting net-B while /admin/status still reports hosted.networkId=net-A
  peerViewNet = 'net-B'
  oauthNode.props.onNetworkContextChange('net-B')
  await h.settle()
  oauthNode = findOAuthNode()
  assert.equal(oauthNode.props.hostedStatusNetworkId, 'net-A', 'hostedStatusNetworkId stays authoritatively bound to hosted.networkId')

  oauthNode.props.onMintHostedTicket()
  await h.settle()
  assert.deepEqual(hostedTicketPosts, [], 'mintInlineHostedTicket refuses to POST /admin/hosted-ticket while hostedStatus.networkId !== net-B')

  // First test mismatched response rejection even once /admin/status flips to net-B
  adminHostedNet = 'net-B'
  h.runIntervals()
  await h.settle()
  oauthNode = findOAuthNode()
  assert.equal(oauthNode.props.hostedStatusNetworkId, 'net-B')

  responseNetOverride = 'net-A'
  oauthNode.props.onMintHostedTicket()
  await h.settle()
  assert.deepEqual(hostedTicketPosts, [{ networkId: 'net-B', routeId: 'route-B' }])
  oauthNode = findOAuthNode()
  assert.equal(oauthNode.props.hostedTicket, null, 'requestHostedTicket discards ticket whose response networkId mismatches expected scope')

  // Now server returns matching networkId=net-B
  responseNetOverride = null
  oauthNode.props.onMintHostedTicket()
  await h.settle()
  oauthNode = findOAuthNode()
  assert.equal(oauthNode.props.hostedTicket?.networkId, 'net-B')
  assert.equal(oauthNode.props.hostedTicket?.routeId, 'route-B')
})

test('C-P2-1: GatewayWizard runs bounded post-expiry verification poll after QR hides on late pass or bounded retry cap', async (t) => {
  const hostConfig = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => false,
    rowRoleKnown: () => true,
    rowValue: (field) => {
      if (field === 'role') return 'host'
      if (field === 'ingressMode') return 'caddy'
      if (field === 'ingressDomain') return 'dsh.example.com'
      if (field === 'ingressHttpsPort') return '443'
      if (field === 'ingressCfToken') return 'tok'
      if (field === 'ingressPublicUrl') return 'https://dsh.example.com'
      return undefined
    },
  }
  const renderHostWizard = (mod) => mod.GatewayWizard({
    t: (k) => k,
    config: hostConfig,
    snapshot: () => ({
      status: 'ready',
      value: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
      base: {},
      user: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
      revision: 1,
      writable: true,
    }),
    roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
    saveRowFields: async () => true,
    reconcileClientConfig: () => {},
  })

  const wizardStatusOk = {
    ok: true,
    mode: 'caddy',
    domain: 'dsh.example.com',
    httpsPort: 443,
    publicUrl: 'https://dsh.example.com',
    gatewayActualPort: 3088,
  }

  // Subcase A: late terminal pass arrives on the post-expiry check after visible QR has hidden.
  let subAExpiresAt = 0
  let subAPollResult = { result: 'pending' }
  const hA = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify(wizardStatusOk), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      if (new URL(target, 'http://localhost').pathname.endsWith('/admin/wizard/verify')) {
        if ((init?.method ?? 'GET') === 'POST') {
          subAExpiresAt = Date.now() + 260
          return new Response(JSON.stringify({
            ok: true,
            pairingCode: 'PAIR-EXP',
            desktopPairingCode: 'DESK-1',
            publicUrl: 'https://dsh.example.com/',
            expiresAt: subAExpiresAt,
          }), { status: 200 })
        }
        return new Response(JSON.stringify(subAPollResult), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: renderHostWizard,
  })
  await hA.settle()
  hA.collectNodes(hA.getTree(), (n) => n.type === 'button' && hA.textOf(n) === 'wizard.overview.pairPhone')[0].props.onClick()
  await hA.settle()
  hA.collectNodes(hA.getTree(), (n) => n.type === 'button' && hA.textOf(n) === 'wizard.startVerify')[0].props.onClick()
  await hA.settle()
  assert.ok(hA.textOf(hA.getTree()).includes('PAIR-EXP'), 'trailing-slash verify response displays active QR code before expiry')

  subAPollResult = { result: 'pass', deviceId: 'dev-late', at: Date.now() }
  const waitMsA = Math.max(20, subAExpiresAt + 140 - Date.now())
  await new Promise((r) => setTimeout(r, waitMsA))
  hA.runIntervals()
  await hA.settle()
  assert.equal(hA.textOf(hA.getTree()).includes('PAIR-EXP'), false, 'expired QR code is hidden past expiresAt')
  assert.ok(hA.textOf(hA.getTree()).includes('wizard.verifyPass'), 'post-expiry poll receives terminal pass after QR hides')
  hA.dispose()

  // Subcase B: forever-pending verify stops cleanly with code-expired after 2 bounded post-expiry attempts.
  let subBExpiresAt = 0
  let getCount = 0
  const hB = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify(wizardStatusOk), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      if (new URL(target, 'http://localhost').pathname.endsWith('/admin/wizard/verify')) {
        if ((init?.method ?? 'GET') === 'POST') {
          subBExpiresAt = Date.now() + 260
          return new Response(JSON.stringify({
            ok: true,
            pairingCode: 'PAIR-EXP',
            desktopPairingCode: 'DESK-1',
            publicUrl: 'https://dsh.example.com/',
            expiresAt: subBExpiresAt,
          }), { status: 200 })
        }
        getCount += 1
        return new Response(JSON.stringify({ result: 'pending' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: renderHostWizard,
  })
  await hB.settle()
  hB.collectNodes(hB.getTree(), (n) => n.type === 'button' && hB.textOf(n) === 'wizard.overview.pairPhone')[0].props.onClick()
  await hB.settle()
  hB.collectNodes(hB.getTree(), (n) => n.type === 'button' && hB.textOf(n) === 'wizard.startVerify')[0].props.onClick()
  await hB.settle()
  assert.ok(hB.textOf(hB.getTree()).includes('PAIR-EXP'))

  const waitMsB = Math.max(20, subBExpiresAt + 140 - Date.now())
  await new Promise((r) => setTimeout(r, waitMsB))
  await hB.settle()
  hB.runIntervals()
  await hB.settle()
  assert.ok(hB.textOf(hB.getTree()).includes('wizard.verifyExpired'), 'caps post-expiry attempts at 2 and emits code-expired')
  const countAtExpiry = getCount
  hB.runIntervals()
  await hB.settle()
  assert.equal(getCount, countAtExpiry, 'must stop polling once code-expired is reached')
})

test('D-P2-1: Overview hostedTicketModal and SettingsSection settings-hosted-ticket clear across network switch and reject delayed responses', async (t) => {
  // Part 1: GatewayWizard Overview hostedTicketModal clears when peer/hosted switches net-A -> net-B.
  let peerNet = 'net-A'
  let adminNet = 'net-A'
  const gwPosts = []
  const hGw = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: peerNet,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: adminNet,
              routeId: adminNet === 'net-A' ? 'route-A' : 'route-B',
              fqdn: adminNet === 'net-A' ? 'd-neta.example.test' : 'd-netb.example.test',
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        gwPosts.push(body)
        const net = adminNet
        const route = net === 'net-A' ? 'route-A' : 'route-B'
        const fqdn = net === 'net-A' ? 'd-neta.example.test' : 'd-netb.example.test'
        return new Response(JSON.stringify({
          ok: true,
          ticket: `tk-${net}`,
          loginUrl: `https://${fqdn}/lan-gate/hosted/redeem?ticket=tk-${net}`,
          expiresAt: Date.now() + 300_000,
          networkId: net,
          routeId: route,
        }), { status: 200 })
      }
      if (target.endsWith('/client/remote-status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k, p) => {
        let s = k
        if (p) for (const [pk, pv] of Object.entries(p)) s += `:${pk}=${pv}`
        return s
      },
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  await hGw.settle()
  const directQrBtn = hGw.collectNodes(hGw.getTree(), (n) => n.type === 'button' && hGw.textOf(n) === 'wizard.peer.pwaDirectQr')[0]
  assert.ok(directQrBtn, 'expected Overview Direct QR button')
  directQrBtn.props.onClick()
  await hGw.settle()
  assert.deepEqual(gwPosts, [{ networkId: 'net-A', routeId: 'route-A' }])
  assert.equal(hGw.collectNodes(hGw.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-modal').length, 1)
  assert.ok(hGw.textOf(hGw.getTree()).includes('ticket=tk-net-A'))

  peerNet = 'net-B'
  adminNet = 'net-B'
  hGw.collectNodes(hGw.getTree(), (n) => n.type === 'button' && hGw.textOf(n) === 'settings.client.statusRefresh')[0].props.onClick()
  await hGw.settle()
  assert.ok(hGw.textOf(hGw.getTree()).includes('d-netb.example.test'))
  assert.equal(hGw.collectNodes(hGw.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-modal').length, 0, 'stale net-A modal must close immediately on switch to net-B')
  assert.equal(hGw.textOf(hGw.getTree()).includes('ticket=tk-net-A'), false)
  hGw.dispose()

  // Part 2: SettingsSection scopes POST body, clears across switch, and drops delayed response from superseded network.
  let ssPeerNet = 'net-A'
  let ssAdminNet = 'net-A'
  const ssPosts = []
  let delayedTicketGate = null
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const form = new ZenRemoteSettingsForm(scope)
  const shares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }

  const hSs = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: ssPeerNet,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: ssAdminNet,
              routeId: `route-${ssAdminNet}`,
              fqdn: `d-${ssAdminNet}.example.test`,
            },
          },
          config: { values: { role: 'peer' }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        ssPosts.push(body)
        const snapNet = ssAdminNet
        if (delayedTicketGate !== null) await delayedTicketGate.promise
        return new Response(JSON.stringify({
          ok: true,
          ticket: `tk-${snapNet}`,
          loginUrl: `https://d-${snapNet}.example.test/lan-gate/hosted/redeem?ticket=tk-${snapNet}`,
          expiresAt: Date.now() + 300_000,
          networkId: snapNet,
          routeId: `route-${snapNet}`,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ t: (k) => k, config: form, shares, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })

  await hSs.settle()
  const ssReady = hSs.collectNodes(hSs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready')[0]
  hSs.collectNodes(ssReady, (n) => n.type === hSs.ButtonStub || (n.type === 'button') ? hSs.textOf(n) === 'wizard.peer.pwaDirectQr' : false)[0]?.props.onClick()
    ?? hSs.collectNodes(ssReady, (n) => hSs.textOf(n) === 'wizard.peer.pwaDirectQr' && n.props?.onClick)[0].props.onClick()
  await hSs.settle()
  assert.deepEqual(ssPosts, [{ networkId: 'net-A', routeId: 'route-net-A' }])
  assert.equal(hSs.collectNodes(hSs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket').length, 1)

  // Switch A -> B: previous settings-hosted-ticket hides
  ssPeerNet = 'net-B'
  ssAdminNet = 'net-B'
  hSs.runIntervals()
  await hSs.settle()
  assert.equal(hSs.collectNodes(hSs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket').length, 0)

  // Start slow mint on B, switch B -> C before resolving B's response
  let resolveSlowB
  delayedTicketGate = { promise: new Promise((r) => { resolveSlowB = r }) }
  const ssReadyB = hSs.collectNodes(hSs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready')[0]
  hSs.collectNodes(ssReadyB, (n) => hSs.textOf(n) === 'wizard.peer.pwaDirectQr' && n.props?.onClick)[0].props.onClick()
  ssPeerNet = 'net-C'
  ssAdminNet = 'net-C'
  hSs.runIntervals()
  await hSs.settle()
  resolveSlowB()
  await hSs.settle()
  assert.equal(hSs.collectNodes(hSs.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket').length, 0, 'SettingsSection discards delayed net-B ticket after switching to net-C')
})

test('D-P2-2: GatewayWizard serializes post-expiry verify polling, preserves late pass, and caps hanging ticks at 2', async (t) => {
  const hostConfig = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => false,
    rowRoleKnown: () => true,
    rowValue: (field) => {
      if (field === 'role') return 'host'
      if (field === 'ingressMode') return 'caddy'
      if (field === 'ingressDomain') return 'dsh.example.com'
      if (field === 'ingressHttpsPort') return '443'
      if (field === 'ingressCfToken') return 'tok'
      if (field === 'ingressPublicUrl') return 'https://dsh.example.com'
      return undefined
    },
  }
  const renderHostWizard = (mod) => mod.GatewayWizard({
    t: (k) => k,
    config: hostConfig,
    snapshot: () => ({
      status: 'ready',
      value: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
      base: {},
      user: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
      revision: 1,
      writable: true,
    }),
    roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
    saveRowFields: async () => true,
    reconcileClientConfig: () => {},
  })
  const wizardStatusOk = {
    ok: true,
    mode: 'caddy',
    domain: 'dsh.example.com',
    httpsPort: 443,
    publicUrl: 'https://dsh.example.com',
    gatewayActualPort: 3088,
  }

  // Case A: delayed pass arrives after 5 extra interval ticks during in-flight post-expiry fetch
  let expA = 0
  let postCountA = 0
  let inFlightA = 0
  let maxConcurrentA = 0
  let resolveSlowPassA
  const slowPassEnteredA = new Promise((resolve) => { resolveSlowPassA = { notify: resolve } })
  let finishSlowPassA
  const slowPassGateA = new Promise((resolve) => { finishSlowPassA = resolve })

  const hA = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) return new Response(JSON.stringify(wizardStatusOk), { status: 200 })
      if (target.endsWith('/admin/status')) return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      if (new URL(target, 'http://localhost').pathname.endsWith('/admin/wizard/verify')) {
        if ((init?.method ?? 'GET') === 'POST') {
          expA = Date.now() + 260
          return new Response(JSON.stringify({
            ok: true,
            pairingCode: 'PAIR-SLOW',
            desktopPairingCode: 'DESK-1',
            publicUrl: 'https://dsh.example.com/',
            expiresAt: expA,
          }), { status: 200 })
        }
        if (Date.now() < expA) {
          return new Response(JSON.stringify({ result: 'pending' }), { status: 200 })
        }
        postCountA += 1
        inFlightA += 1
        maxConcurrentA = Math.max(maxConcurrentA, inFlightA)
        try {
          resolveSlowPassA.notify()
          return await slowPassGateA
        } finally {
          inFlightA -= 1
        }
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: renderHostWizard,
  })
  await hA.settle()
  hA.collectNodes(hA.getTree(), (n) => n.type === 'button' && hA.textOf(n) === 'wizard.overview.pairPhone')[0].props.onClick()
  await hA.settle()
  hA.collectNodes(hA.getTree(), (n) => n.type === 'button' && hA.textOf(n) === 'wizard.startVerify')[0].props.onClick()
  await hA.settle()

  const waitA = Math.max(20, expA + 140 - Date.now())
  await new Promise((r) => setTimeout(r, waitA))
  await slowPassEnteredA
  for (let i = 0; i < 5; i += 1) hA.runIntervals()
  await hA.settle()
  assert.equal(maxConcurrentA, 1, 'must serialize verify polls without concurrent requests')
  assert.equal(postCountA, 1, 'must not spawn additional fetches while first post-expiry request is in flight')
  assert.equal(hA.textOf(hA.getTree()).includes('wizard.verifyExpired'), false, 'must not declare expired before in-flight check resolves')

  finishSlowPassA(new Response(JSON.stringify({ result: 'pass', deviceId: 'dev-slow', at: Date.now() }), { status: 200 }))
  await hA.settle()
  assert.ok(hA.textOf(hA.getTree()).includes('wizard.verifyPass'), 'delayed pass from serialized in-flight check is preserved')
  hA.dispose()

  // Case B: slow pending ticks strictly cap at 2 post-expiry requests total
  let expB = 0
  let postCountB = 0
  let inFlightB = 0
  let maxConcurrentB = 0
  const waitersB = []
  const hB = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) return new Response(JSON.stringify(wizardStatusOk), { status: 200 })
      if (target.endsWith('/admin/status')) return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      if (new URL(target, 'http://localhost').pathname.endsWith('/admin/wizard/verify')) {
        if ((init?.method ?? 'GET') === 'POST') {
          expB = Date.now() + 260
          return new Response(JSON.stringify({
            ok: true,
            pairingCode: 'PAIR-SLOW2',
            desktopPairingCode: 'DESK-1',
            publicUrl: 'https://dsh.example.com/',
            expiresAt: expB,
          }), { status: 200 })
        }
        if (Date.now() < expB) {
          return new Response(JSON.stringify({ result: 'pending' }), { status: 200 })
        }
        postCountB += 1
        inFlightB += 1
        maxConcurrentB = Math.max(maxConcurrentB, inFlightB)
        try {
          return await new Promise((resolve) => waitersB.push(resolve))
        } finally {
          inFlightB -= 1
        }
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: renderHostWizard,
  })
  await hB.settle()
  hB.collectNodes(hB.getTree(), (n) => n.type === 'button' && hB.textOf(n) === 'wizard.overview.pairPhone')[0].props.onClick()
  await hB.settle()
  hB.collectNodes(hB.getTree(), (n) => n.type === 'button' && hB.textOf(n) === 'wizard.startVerify')[0].props.onClick()
  await hB.settle()

  await new Promise((r) => setTimeout(r, Math.max(20, expB + 140 - Date.now())))
  for (let i = 0; i < 5; i += 1) hB.runIntervals()
  assert.equal(postCountB, 1)
  assert.equal(waitersB.length, 1)
  waitersB.shift()(new Response(JSON.stringify({ result: 'pending' }), { status: 200 }))
  await hB.settle()
  assert.equal(postCountB, 2, 'coalesced pendingBeat dispatches exactly one 2nd post-expiry retry')
  waitersB.shift()(new Response(JSON.stringify({ result: 'pending' }), { status: 200 }))
  await hB.settle()
  assert.ok(hB.textOf(hB.getTree()).includes('wizard.verifyExpired'))
  for (let i = 0; i < 3; i += 1) hB.runIntervals()
  await hB.settle()
  assert.equal(maxConcurrentB, 1)
  assert.equal(postCountB, 2, 'total post-expiry requests never exceed 2 even with coalesced pending ticks')
})

test('D-P2-3: PeerSuccess renders disabled/unconfigured self-hosted guidance when hostedStatusNetworkId is null, while rejecting stale origin/other-network guidance', async (t) => {
  const { resolveHostedPwaPresentation } = await import(new URL('../src/client-data/settings-form.ts', import.meta.url).href)

  const mountSuccess = ({ statusOverrides = {}, hostedStatus, hostedStatusNetworkId, hostedGuidance }) => createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerSuccess({
      t: (k) => k,
      status: {
        configured: true,
        networkId: 'net-A',
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        gatewayOrigin: 'https://gw-a.example.test',
        natType: 'cone',
        publicAddr: null,
        peers: [],
        ...statusOverrides,
      },
      networkLabel: 'Self Hosted',
      backLabel: 'Back',
      onBack: () => {},
      onDone: () => {},
      hostedStatus,
      hostedStatusNetworkId,
      hostedPresentation: resolveHostedPwaPresentation({ role: 'peer', hostedStatus, hostedGuidance }),
    }),
  })

  // 1. Disabled self-hosted gateway -> shows pwaGuideDisabled instead of infinite issuing spinner
  const hDisabled = mountSuccess({
    hostedStatus: { enabled: false, ready: false, networkId: null },
    hostedStatusNetworkId: null,
    hostedGuidance: {
      status: 'disabled',
      mode: 'tls-passthrough',
      reason: 'disabled',
      gatewayConsoleUrl: 'https://gw-a.example.test',
      tutorialUrl: 'https://example.test/docs',
    },
  })
  await hDisabled.settle()
  assert.ok(hDisabled.textOf(hDisabled.getTree()).includes('wizard.peer.pwaGuideDisabled'))
  assert.equal(hDisabled.collectNodes(hDisabled.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 0)
  hDisabled.dispose()

  // 2. Unconfigured external domain -> shows pwaGuideExternalUnconfigured
  const hExt = mountSuccess({
    hostedStatus: { enabled: true, ready: false, networkId: null },
    hostedStatusNetworkId: null,
    hostedGuidance: {
      status: 'unconfigured_external',
      mode: 'gateway-tls',
      reason: 'external_domain_required',
      gatewayConsoleUrl: 'https://gw-a.example.test',
      tutorialUrl: 'https://example.test/docs',
    },
  })
  await hExt.settle()
  assert.ok(hExt.textOf(hExt.getTree()).includes('wizard.peer.pwaGuideExternalUnconfigured'))
  assert.equal(hExt.collectNodes(hExt.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 0)
  hExt.dispose()

  // 3. Stale guidance from old self-hosted origin is suppressed
  const hStaleOrigin = mountSuccess({
    hostedStatus: { enabled: false, ready: false, networkId: null },
    hostedStatusNetworkId: null,
    hostedGuidance: {
      status: 'disabled',
      mode: 'tls-passthrough',
      reason: 'disabled',
      gatewayConsoleUrl: 'https://stale-old-gw.example.test',
      tutorialUrl: 'https://example.test/docs',
    },
  })
  await hStaleOrigin.settle()
  assert.equal(hStaleOrigin.textOf(hStaleOrigin.getTree()).includes('wizard.peer.pwaGuideDisabled'), false)
  assert.equal(hStaleOrigin.collectNodes(hStaleOrigin.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 1)
  hStaleOrigin.dispose()

  // 4. Non-null mismatched networkId (net-B vs net-A) suppresses guidance
  const hOtherNet = mountSuccess({
    hostedStatus: { enabled: false, ready: false, networkId: 'net-B' },
    hostedStatusNetworkId: 'net-B',
    hostedGuidance: {
      status: 'disabled',
      mode: 'tls-passthrough',
      reason: 'disabled',
      gatewayConsoleUrl: 'https://gw-a.example.test',
      tutorialUrl: 'https://example.test/docs',
    },
  })
  await hOtherNet.settle()
  assert.equal(hOtherNet.textOf(hOtherNet.getTree()).includes('wizard.peer.pwaGuideDisabled'), false)
  assert.equal(hOtherNet.collectNodes(hOtherNet.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 1)
  hOtherNet.dispose()

  // 5. hosted_route_limit_reached -> renders count message + primary console link, omits self-hosted tutorial
  const hLimit = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerSuccess({
      t: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
      status: {
        configured: true,
        networkId: 'net-A',
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        gatewayOrigin: 'https://gw-a.example.test',
        natType: 'cone',
        publicAddr: null,
        peers: [],
      },
      networkLabel: 'Gateway',
      backLabel: 'Back',
      onBack: () => {},
      onDone: () => {},
      hostedStatus: { enabled: true, ready: false, certLoaded: false, networkId: null },
      hostedStatusNetworkId: null,
      hostedPresentation: resolveHostedPwaPresentation({
        role: 'peer',
        hostedStatus: { enabled: true, ready: false, certLoaded: false, networkId: null },
        hostedGuidance: {
          status: 'disabled',
          mode: 'tls-passthrough',
          reason: 'hosted_route_limit_reached',
          gatewayConsoleUrl: 'https://gw-a.example.test',
          hostedRoutesUsed: 1,
          hostedRoutesLimit: 1,
        },
      }),
    }),
  })
  await hLimit.settle()
  const limitText = hLimit.textOf(hLimit.getTree())
  assert.ok(limitText.includes('wizard.peer.pwaRouteLimitTitle'))
  assert.ok(limitText.includes('wizard.peer.pwaGuideRouteLimitReachedWithCount:{"used":"1","limit":"1"}'))
  assert.ok(limitText.includes('wizard.peer.pwaOpenConsole'))
  assert.equal(limitText.includes('wizard.peer.pwaOpenTutorial'), false)
  assert.equal(hLimit.collectNodes(hLimit.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 0)
  const limitLinks = hLimit.collectNodes(hLimit.getTree(), (n) => n.type === 'a')
  assert.equal(limitLinks.length, 1)
  assert.equal(limitLinks[0].props.href, 'https://gw-a.example.test')
  hLimit.dispose()

  // 6. disabled_by_user -> renders disabled-by-user guidance + primary console link, omits self-hosted tutorial
  const hDisabledUser = mountSuccess({
    hostedStatus: { enabled: true, ready: false, certLoaded: false, networkId: null },
    hostedStatusNetworkId: null,
    hostedGuidance: {
      status: 'disabled',
      mode: 'tls-passthrough',
      reason: 'disabled_by_user',
      gatewayConsoleUrl: 'https://gw-a.example.test',
    },
  })
  await hDisabledUser.settle()
  const disabledUserText = hDisabledUser.textOf(hDisabledUser.getTree())
  assert.ok(disabledUserText.includes('wizard.peer.pwaDisabledByUserTitle'))
  assert.ok(disabledUserText.includes('wizard.peer.pwaGuideDisabledByUser'))
  assert.ok(disabledUserText.includes('wizard.peer.pwaOpenConsole'))
  assert.equal(disabledUserText.includes('wizard.peer.pwaOpenTutorial'), false)
  assert.equal(hDisabledUser.collectNodes(hDisabledUser.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 0)
  hDisabledUser.dispose()
})

test('E-P2-1: GatewayWizard timeout >= 7s + real AbortSignal drop recovers pass via ?code= from real createVerificationManager', async (t) => {
  const { createVerificationManager } = await import(new URL('../lib/wizard/verify.js', import.meta.url).href)

  let nowOffsetMs = 0
  const devices = []
  let lastWebClaim = null
  let blockNextStatusRead = false
  let notifyStatusReadBlocked
  const statusReadBlocked = new Promise((resolve) => { notifyStatusReadBlocked = resolve })
  let finishBlockedStatusRead
  const blockedStatusGate = new Promise((resolve) => { finishBlockedStatusRead = resolve })
  const abortTimeouts = []

  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (ms === 8000 || ms === 4500) {
      abortTimeouts.push({ fn, ms })
      return origSetTimeout(() => {}, 60_000)
    }
    return origSetTimeout(fn, ms, ...rest)
  }
  t.after(() => { globalThis.setTimeout = origSetTimeout })

  const verifyMgr = createVerificationManager({
    gatewayBase: 'http://127.0.0.1:19999',
    now: () => Date.now() + nowOffsetMs,
    probe: async () => ({ kind: 'reached', root: 'gateway-pairing-page', admin: 'gateway-admin-403', ms: 1 }),
    getValues: () => ({
      role: 'host',
      port: 3088,
      host: '127.0.0.1',
      ingressMode: 'caddy',
      ingressDomain: 'dsh.example.com',
      ingressHttpsPort: 443,
      ingressPublicUrl: '',
      trustedProxies: '',
    }),
    fetchImpl: async (url, init) => {
      const pathname = new URL(String(url)).pathname
      if (pathname === '/lan-gate/pair' && (init?.method ?? 'GET') === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          code: 'PAIR-TIMEOUT',
          expiresAt: Date.now() + nowOffsetMs + 500,
          role: 'web',
        }), { status: 200 })
      }
      if (pathname === '/lan-gate/status') {
        if (blockNextStatusRead) {
          blockNextStatusRead = false
          notifyStatusReadBlocked()
          await blockedStatusGate
        }
        return new Response(JSON.stringify({ state: 'running', port: 3088, devices, lastWebClaim }), { status: 200 })
      }
      return new Response('{}', { status: 404 })
    },
  })

  const hostConfig = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => false,
    rowRoleKnown: () => true,
    rowValue: (field) => {
      if (field === 'role') return 'host'
      if (field === 'ingressMode') return 'caddy'
      if (field === 'ingressDomain') return 'dsh.example.com'
      if (field === 'ingressHttpsPort') return '443'
      if (field === 'ingressCfToken') return 'tok'
      if (field === 'ingressPublicUrl') return 'https://dsh.example.com'
      return undefined
    },
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const parsed = new URL(String(url), 'http://localhost')
      if (parsed.pathname.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'caddy',
          domain: 'dsh.example.com',
          httpsPort: 443,
          publicUrl: 'https://dsh.example.com',
          gatewayActualPort: 3088,
        }), { status: 200 })
      }
      if (parsed.pathname.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      if (parsed.pathname.endsWith('/admin/wizard/verify')) {
        if ((init?.method ?? 'GET') === 'POST') {
          const startRes = await verifyMgr.start({ publicUrl: 'https://dsh.example.com' })
          return new Response(JSON.stringify(startRes), { status: 200 })
        }
        const code = parsed.searchParams.get('code') ?? undefined
        const checkPromise = verifyMgr.check(code ? { code } : undefined)
        const raced = await new Promise((resolve, reject) => {
          if (init?.signal?.aborted) {
            reject(new DOMException('Aborted', 'AbortError'))
            return
          }
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
          void checkPromise.then(resolve, reject)
        })
        return new Response(JSON.stringify(raced), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: hostConfig,
      snapshot: () => ({
        status: 'ready',
        value: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
        base: {},
        user: { role: 'host', ingressMode: 'caddy', ingressDomain: 'dsh.example.com', ingressHttpsPort: 443, ingressCfToken: 'tok' },
        revision: 1,
        writable: true,
      }),
      roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  await h.settle()
  h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.overview.pairPhone')[0].props.onClick()
  await h.settle()
  h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.startVerify')[0].props.onClick()
  await h.settle()
  assert.ok(abortTimeouts.length >= 1)
  assert.ok(abortTimeouts[0].ms >= 7000, `client verify poll timeout must exceed 5s backend timeout, got ${abortTimeouts[0].ms}ms`)

  // Advance clock past expiry and block backend status read on post-expiry attempt #1
  nowOffsetMs = 600
  blockNextStatusRead = true
  h.runIntervals()
  await statusReadBlocked

  // Trigger real AbortSignal on the in-flight client fetch before backend finishes
  const latestTimer = abortTimeouts.at(-1)
  latestTimer.fn()

  // Backend finishes slightly later with valid claim -> clears session = null on pass
  devices.push({ id: 'dev-abort-race', role: 'web' })
  lastWebClaim = { id: 'dev-abort-race', secure: true, at: Date.now() }
  finishBlockedStatusRead()
  await h.settle()
  assert.equal(verifyMgr.hasSession(), false)

  // Client post-expiry retry #2 passes ?code=PAIR-TIMEOUT and recovers pass instead of expired
  h.runIntervals()
  await h.settle()
  assert.ok(h.textOf(h.getTree()).includes('wizard.verifyPass'), 'client must recover terminal pass after abort race')
  assert.equal(h.textOf(h.getTree()).includes('wizard.verifyExpired'), false)
})

test('E-P2-2: legacy hosted gateway omitting networkId works end-to-end across GatewayWizard and PeerSuccess while still dropping mismatched responses', async (t) => {
  const { OFFICIAL_PAIRING_ORIGIN } = await import(new URL('../lib/official-pairing-origin.js', import.meta.url).href)
  assert.ok(OFFICIAL_PAIRING_ORIGIN !== '')
  const officialOrigin = new URL(OFFICIAL_PAIRING_ORIGIN).origin

  const postedBodies = []
  let forcedResponseNet = null
  const gwFetch = async (url, init) => {
    const target = String(url)
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: 'net-A',
        gatewayOrigin: officialOrigin,
        peers: [],
      }), { status: 200 })
    }
    if (target.endsWith('/wizard/status')) {
      return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
    }
    if (target.endsWith('/admin/status')) {
      // Legacy gateway payload deliberately omits networkId
      return new Response(JSON.stringify({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        gateway: {
          devices: [],
          hosted: {
            enabled: true,
            ready: true,
            routeId: 'route-legacy',
            fqdn: 'd-legacy.pwa.example.com',
          },
        },
      }), { status: 200 })
    }
    if (target.endsWith('/admin/hosted-ticket')) {
      const body = JSON.parse(String(init?.body ?? '{}'))
      postedBodies.push(body)
      return new Response(JSON.stringify({
        ok: true,
        ticket: 'tk-legacy',
        loginUrl: 'https://d-legacy.pwa.example.com/lan-gate/hosted/redeem?ticket=tk-legacy',
        expiresAt: Date.now() + 300_000,
        ...(forcedResponseNet !== null ? { networkId: forcedResponseNet } : {}),
      }), { status: 200 })
    }
    if (target.endsWith('/client/remote-status')) {
      return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer' } } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
  }
  const hGw = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: gwFetch,
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  await hGw.settle()
  hGw.collectNodes(hGw.getTree(), (n) => n.type === 'button' && hGw.textOf(n) === 'wizard.peer.rejoin')[0].props.onClick()
  await hGw.settle()

  const getOAuthProps = () => hGw.collectNodes(
    hGw.getTree(),
    (n) => typeof n.type === 'function' && n.props?.onMintHostedTicket !== undefined,
  )[0].props

  const initialProps = getOAuthProps()
  assert.equal(initialProps.hostedStatusNetworkId, undefined)

  const hPeer = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: gwFetch,
    render: (mod) => {
      const latest = getOAuthProps()
      return mod.PeerSuccess({
        t: (k) => k,
        status: {
          configured: true,
          networkId: 'net-A',
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          natType: 'cone',
          publicAddr: null,
          peers: [],
        },
        networkLabel: 'Network A',
        backLabel: 'Back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus: latest.hostedStatus,
        hostedStatusNetworkId: latest.hostedStatusNetworkId,
        hostedPresentation: latest.hostedPresentation,
        hostedTicket: latest.hostedTicket,
        hostedTicketBusy: latest.hostedTicketBusy,
        onMintHostedTicket: latest.onMintHostedTicket,
      })
    },
  })

  await hPeer.settle()
  await hGw.settle()
  await hPeer.settle()

  assert.deepEqual(postedBodies, [{ routeId: 'route-legacy' }], 'auto-mints legacy ticket without sending undefined networkId')
  assert.equal(hPeer.collectNodes(hPeer.getTree(), (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 1)

  // Manual click while server returns mismatched networkId=net-B drops the ticket rather than poisoning net-A
  forcedResponseNet = 'net-B'
  const prevTicket = getOAuthProps().hostedTicket
  const refreshBtn = hPeer.collectNodes(hPeer.getTree(), (n) => n.type === 'button' && hPeer.textOf(n) === 'wizard.peer.success.qrRefreshBtn')[0]
  assert.ok(refreshBtn, 'expected manual QR refresh button in PeerSuccess')
  refreshBtn.props.onClick()
  await hGw.settle()
  await hPeer.settle()
  assert.equal(postedBodies.length, 2)
  assert.equal(getOAuthProps().hostedTicket, prevTicket, 'mismatched response networkId=net-B is rejected')
  hPeer.dispose()
  hGw.dispose()
})

test('MF-02A: same-commit Advanced options and live ticket keep DOM-top and focus-trap-top aligned', async (t) => {
  const NOW = 1_700_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const ticketGates = []
  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  }
  const releaseTicket = async () => {
    const release = ticketGates.shift()
    assert.ok(release, 'expected a pending hosted ticket request')
    release()
    await flushMicrotasks()
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: 'net-A',
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: 'net-A',
              routeId: 'route-A',
              fqdn: 'd-neta.example.test',
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        await new Promise((resolve) => ticketGates.push(resolve))
        return new Response(JSON.stringify({
          ok: true,
          ticket: 'tk-live',
          loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=tk-live',
          expiresAt: Date.now() + 300_000,
          networkId: 'net-A',
          routeId: 'route-A',
        }), { status: 200 })
      }
      if (target.endsWith('/client/remote-status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  const isAdvancedOpen = () => h.collectNodes(
    h.getTree(),
    (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.advancedModal.title',
  ).length === 1
  const isTicketOpen = () => h.collectNodes(
    h.getTree(),
    (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.peer.pwaTicketTitle',
  ).length === 1
  const closeWithEscape = () => {
    for (const listener of h.docListeners.get('keydown') ?? []) listener({ key: 'Escape' })
  }

  await h.settle()
  const directQrBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.pwaDirectQr')[0]
  assert.ok(directQrBtn, 'expected Direct QR trigger in the overview')
  directQrBtn.props.onClick()
  assert.equal(ticketGates.length, 1, 'Direct QR request is pending before Advanced options opens')

  // Open Advanced options while the ticket request is still pending, then
  // release the response BEFORE the next render so both modals activate in
  // the same commit.
  const advancedBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.advancedOptions')[0]
  assert.ok(advancedBtn, 'expected Advanced options trigger')
  advancedBtn.props.onClick()
  await releaseTicket()
  await h.settle()

  assert.equal(isAdvancedOpen(), true, 'Advanced options is open')
  assert.equal(isTicketOpen(), true, 'the released ticket renders its dialog in the same commit')
  assert.equal(h.getActiveFocusTrapCount(), 2, 'both overlays own an active focus trap')

  const dialogs = h.collectNodes(h.getTree(), (n) => n.props?.role === 'dialog')
  const labels = dialogs.map((n) => n.props?.['aria-label'])
  const advancedIndex = labels.indexOf('wizard.advancedModal.title')
  const ticketIndex = labels.indexOf('wizard.peer.pwaTicketTitle')
  assert.ok(advancedIndex !== -1 && ticketIndex !== -1)
  assert.ok(advancedIndex < ticketIndex, 'ticket dialog paints after Advanced options (visually on top)')

  // Same-commit activation must put the ticket trap on top of Advanced
  // options; if the hooks were ordered the other way around Escape would
  // close Advanced options first.
  closeWithEscape()
  await h.settle()
  assert.equal(isTicketOpen(), false, 'first Escape closes the topmost ticket modal')
  assert.equal(isAdvancedOpen(), true, 'Advanced options survives the ticket Escape')
  assert.equal(h.getActiveFocusTrapCount(), 1, 'closing the ticket pops only its trap')

  // Reopen a valid ticket while Advanced options stays open, then let the
  // controlled clock pass its real future expiresAt. The ticket DOM must
  // unmount and its trap must pop before Escape reaches Advanced options.
  const directQrAgain = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.pwaDirectQr')[0]
  assert.ok(directQrAgain, 'expected Direct QR trigger after closing the first ticket')
  directQrAgain.props.onClick()
  await releaseTicket()
  await h.settle()
  assert.equal(isTicketOpen(), true)
  assert.equal(h.getActiveFocusTrapCount(), 2)

  t.mock.timers.tick(300_001)
  h.runIntervals()
  await h.settle()
  assert.equal(isTicketOpen(), false, 'expired ticket unmounts its dialog DOM')
  assert.equal(isAdvancedOpen(), true, 'Advanced options still open after the ticket expires')
  assert.equal(h.getActiveFocusTrapCount(), 1, 'expired ticket leaves the focus-trap stack')

  closeWithEscape()
  await h.settle()
  assert.equal(isAdvancedOpen(), false, 'Escape reaches Advanced options after the expired ticket trap is gone')
  assert.equal(h.getActiveFocusTrapCount(), 0)
  h.dispose()
})

test('MF-02B: inline self-hosted advanced view switches in-place without modal stacking and blocks late ticket hijack', async (t) => {
  const NOW = 1_700_000_000_000
  t.mock.timers.enable({ apis: ['Date'], now: NOW })
  const ticketGates = []
  const flushMicrotasks = async () => {
    for (let i = 0; i < 12; i += 1) await Promise.resolve()
  }
  const releaseTicket = async () => {
    const release = ticketGates.shift()
    assert.ok(release, 'expected a pending hosted ticket request')
    release()
    await flushMicrotasks()
  }
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    extraEntries: ['./client/wizard/PeerAdvancedJoin.js'],
    child: {
      select: (tree, { collectNodes }) => {
        const node = collectNodes(
          tree,
          (n) => typeof n.type === 'function'
            && typeof n.props?.onHostNameChange === 'function'
            && typeof n.props?.onGatewayUrlChange === 'function',
        )[0]
        return node?.props ?? null
      },
      render: (props, { extraModules }) => {
        const [peerMod] = extraModules
        return peerMod.PeerAdvancedPanel(props)
      },
    },
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: 'net-A',
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: 'net-A',
              routeId: 'route-A',
              fqdn: 'd-neta.example.test',
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        await new Promise((resolve) => ticketGates.push(resolve))
        return new Response(JSON.stringify({
          ok: true,
          ticket: 'tk-late',
          loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=tk-late',
          expiresAt: Date.now() + 300_000,
          networkId: 'net-A',
          routeId: 'route-A',
        }), { status: 200 })
      }
      if (target.endsWith('/client/remote-status')) {
        return new Response(JSON.stringify({ ok: true, config: { values: { role: 'peer' } } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  const findPeerAdvancedJoin = () => h.collectNodes(
    h.getTree(),
    (n) => typeof n.type === 'function' && typeof n.props?.onOpenAdvanced === 'function',
  )[0]
  const findPeerAdvancedPanel = () => h.collectNodes(
    h.getTree(),
    (n) => typeof n.type === 'function'
      && typeof n.props?.onHostNameChange === 'function'
      && typeof n.props?.onGatewayUrlChange === 'function',
  )[0]
  const isTicketOpen = () => h.collectNodes(
    h.getTree(),
    (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.peer.pwaTicketTitle',
  ).length === 1
  const isWizardModalOpen = () => h.collectNodes(
    h.getTree(),
    (n) => n.props?.['data-zen-remote'] === 'wizard-modal' && n.props?.role !== 'dialog',
  ).length > 0

  await h.settle()
  const directQrBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.pwaDirectQr')[0]
  assert.ok(directQrBtn, 'expected Direct QR trigger')
  directQrBtn.props.onClick()
  assert.equal(ticketGates.length, 1, 'Direct QR request is pending')

  const rejoinBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.rejoin')[0]
  assert.ok(rejoinBtn, 'expected peer rejoin button')
  rejoinBtn.props.onClick()
  await h.settle()
  const peerJoin = findPeerAdvancedJoin()
  assert.ok(peerJoin, 'expected PeerAdvancedJoin in the peer configure modal')
  peerJoin.props.onOpenAdvanced()
  await h.settle()
  assert.ok(findPeerAdvancedPanel(), 'inline self-hosted advanced panel is rendered inside the single modal')
  const panelTree = h.getChildTree()
  assert.ok(panelTree, 'PeerAdvancedPanel rendered inline')
  assert.equal(h.collectNodes(panelTree, (n) => n.props?.role === 'dialog').length, 0, 'no second stacked dialog modal')
  assert.equal(h.getActiveFocusTrapCount(), 1, 'single wizard modal owns the single focus trap')

  await releaseTicket()
  await h.settle()
  assert.ok(findPeerAdvancedPanel(), 'inline advanced panel stays open after late ticket resolves')
  assert.equal(isTicketOpen(), false, 'late ticket renders no dialog over the open advanced view')
  assert.equal(h.textOf(h.getTree()).includes('ticket=tk-late'), false, 'late ticket URL is not rendered')
  assert.equal(h.getActiveFocusTrapCount(), 1, 'late ticket does not push a second focus trap')

  for (const listener of h.docListeners.get('keydown') ?? []) listener({ key: 'Escape' })
  await h.settle()
  assert.equal(findPeerAdvancedPanel(), undefined, 'first Escape leaves inline advanced view')
  assert.ok(findPeerAdvancedJoin(), 'first Escape returns to inline self-hosted invite form')
  assert.equal(isWizardModalOpen(), true, 'wizard modal stays open after first Escape')
  assert.equal(h.getActiveFocusTrapCount(), 1)

  for (const listener of h.docListeners.get('keydown') ?? []) listener({ key: 'Escape' })
  await h.settle()
  assert.equal(isWizardModalOpen(), false, 'second Escape closes the wizard modal')
  assert.equal(h.getActiveFocusTrapCount(), 0)
  h.dispose()
})

test('keyboard ARIA: roving primitives, TabList/TabPanel, RadioGroup, ProxyCard, PeerAdvancedModal, RelayProbeChips, ShareRangeSheet, and GatewayWizard', async (t) => {
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const loadClientModule = (entry, reactStub) => {
    const patched = bundle.replace(
      '__modules["client/index.js"](__localRequire, module, module.exports);',
      `return __localRequire(${JSON.stringify(entry)});`,
    )
    const stubs = {
      react: reactStub,
      'react/jsx-runtime': {
        jsx: (type, props) => ({ type, props }),
        jsxs: (type, props) => ({ type, props }),
        Fragment: Symbol('Fragment'),
      },
      '@deepseek-ai/dsh-client-ui-primitives': {
        Switch: (props) => ({ type: 'switch', props }),
        IconCheckOutlineRegular: () => null,
        IconCloseOutlineRegular: () => null,
      },
    }
    let exported
    new Function('window', patched)({
      __ModuleLoader__: {
        load(reg) {
          exported = reg.factory((id) => stubs[id] ?? {})
        },
      },
    })
    return exported
  }

  const createTreeRenderer = () => {
    const instances = new Map()
    let currentKey = ''
    let hookIdx = 0
    const reactStub = {
      useState(init) {
        const inst = instances.get(currentKey)
        const i = hookIdx++
        if (!(i in inst.states)) {
          inst.states[i] = typeof init === 'function' ? init() : init
        }
        const setState = (next) => {
          inst.states[i] = typeof next === 'function' ? next(inst.states[i]) : next
        }
        return [inst.states[i], setState]
      },
      useRef(init) {
        const inst = instances.get(currentKey)
        const i = hookIdx++
        if (!(i in inst.refs)) inst.refs[i] = { current: init }
        return inst.refs[i]
      },
      useCallback(fn) {
        return fn
      },
      useMemo(fn) {
        return fn()
      },
      useEffect() {},
      useId() {
        const inst = instances.get(currentKey)
        const i = hookIdx++
        if (!(i in inst.ids)) inst.ids[i] = `${currentKey}:id${i}`
        return inst.ids[i]
      },
      useSyncExternalStore(_sub, getSnapshot) {
        return getSnapshot()
      },
    }
    const expand = (node, pathKey = 'root') => {
      if (node === null || node === undefined || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map((child, idx) => expand(child, `${pathKey}.${idx}`))
      if (typeof node.type === 'function') {
        const key = `${pathKey}:${node.type.name || 'fn'}`
        if (!instances.has(key)) instances.set(key, { states: [], refs: [], ids: [] })
        const prevKey = currentKey
        const prevIdx = hookIdx
        currentKey = key
        hookIdx = 0
        const rendered = node.type(node.props ?? {})
        currentKey = prevKey
        hookIdx = prevIdx
        return expand(rendered, key)
      }
      if (node.props && 'children' in node.props) {
        return { ...node, props: { ...node.props, children: expand(node.props.children, pathKey) } }
      }
      return node
    }
    const collect = (node, predicate, out = []) => {
      if (node === null || node === undefined || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const child of node) collect(child, predicate, out)
        return out
      }
      if (predicate(node)) out.push(node)
      if (node.props?.children !== undefined) collect(node.props.children, predicate, out)
      return out
    }
    const attachMockRefs = (tree) => {
      const focused = []
      const buttons = collect(tree, (n) => n.type === 'button' && typeof n.props?.ref === 'function')
      for (const btn of buttons) {
        const fakeEl = {
          id: btn.props.id ?? '',
          role: btn.props.role ?? '',
          focus() {
            focused.push(btn)
          },
        }
        btn.props.ref(fakeEl)
      }
      return focused
    }
    const assertNoDanglingAriaControls = (tree, label) => {
      const ids = new Set(
        collect(tree, (n) => typeof n.props?.id === 'string' && n.props.id !== '').map((n) => n.props.id),
      )
      const controllers = collect(tree, (n) => typeof n.props?.['aria-controls'] === 'string')
      assert.ok(controllers.length > 0, `${label}: expected active aria-controls`)
      for (const ctrl of controllers) {
        const targetId = ctrl.props['aria-controls']
        assert.ok(ids.has(targetId), `${label}: dangling aria-controls="${targetId}"`)
      }
    }
    const makeKeyEvent = (key, modifiers = {}) => {
      let prevented = false
      return {
        key,
        altKey: modifiers.altKey === true,
        ctrlKey: modifiers.ctrlKey === true,
        metaKey: modifiers.metaKey === true,
        preventDefault() { prevented = true },
        get prevented() { return prevented },
      }
    }
    return { reactStub, expand, collect, attachMockRefs, assertNoDanglingAriaControls, makeKeyEvent }
  }

  // 1. Pure roving helpers: ArrowLeft/Right/Up/Down, Home/End, wrapping, disabled skipping, null active fallback
  {
    const r = createTreeRenderer()
    const rovingMod = loadClientModule('./client/a11y/roving.js', r.reactStub)
    const items = [
      { value: 'a', disabled: false },
      { value: 'b', disabled: true },
      { value: 'c', disabled: false },
      { value: 'd', disabled: false },
    ]
    assert.equal(rovingMod.nextRovingIndex(items, 0, 'ArrowRight'), 2, 'ArrowRight skips disabled index 1')
    assert.equal(rovingMod.nextRovingIndex(items, 2, 'ArrowLeft'), 0, 'ArrowLeft skips disabled index 1')
    assert.equal(rovingMod.nextRovingIndex(items, 3, 'ArrowDown'), 0, 'ArrowDown wraps around')
    assert.equal(rovingMod.nextRovingIndex(items, 0, 'ArrowUp'), 3, 'ArrowUp wraps to last enabled')
    assert.equal(rovingMod.nextRovingIndex(items, 2, 'Home'), 0, 'Home jumps to first enabled')
    assert.equal(rovingMod.nextRovingIndex(items, 0, 'End'), 3, 'End jumps to last enabled')
    assert.equal(rovingMod.nextRovingIndex(items, 0, 'Enter'), -1, 'non-navigation keys ignored')
    assert.equal(rovingMod.resolveRovingActiveIndex(items, null), 0, 'null active falls back to first enabled')
    assert.equal(rovingMod.resolveRovingActiveIndex(items, 'b'), 0, 'disabled active falls back to first enabled')
    assert.equal(rovingMod.resolveRovingActiveIndex(items, 'c'), 2, 'enabled active keeps its index')
    assert.equal(
      rovingMod.nextRovingIndex([{ value: 'x', disabled: true }], 0, 'ArrowRight'),
      -1,
      'all disabled returns -1',
    )
    const defaultPanel = r.expand({ type: rovingMod.TabPanel, props: { idPrefix: 'x', value: 'a', children: null } })
    assert.equal(defaultPanel.props.role, 'tabpanel')
    assert.equal(defaultPanel.props.tabIndex, 0, 'TabPanel defaults to tabIndex=0 so static content stays reachable')
    const overridePanel = r.expand({ type: rovingMod.TabPanel, props: { idPrefix: 'x', value: 'a', tabIndex: -1, children: null } })
    assert.equal(overridePanel.props.tabIndex, -1, 'TabPanel honors an explicit tabIndex override')
  }

  // 2. ProxyCard: TabList + TabPanel ARIA, roving tabIndex, Arrow/Home/End, data-selected, zero dangling aria-controls
  {
    const r = createTreeRenderer()
    const proxyMod = loadClientModule('./client/wizard/cards/ProxyCard.js', r.reactStub)
    const props = { t: (k) => k, domain: 'example.com', upstreamPort: 3080, onCheck: () => {}, onClose: () => {} }
    let tree = r.expand({ type: proxyMod.ProxyCard, props })
    const tablist = r.collect(tree, (n) => n.props?.role === 'tablist')[0]
    assert.ok(tablist, 'ProxyCard renders role="tablist"')
    assert.equal(tablist.props['aria-label'], 'wizard.card.proxyTitle')
    let tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.equal(tabs.length, 3)
    assert.deepEqual(tabs.map((x) => x.props.tabIndex), [0, -1, -1])
    assert.deepEqual(tabs.map((x) => x.props['aria-selected']), [true, false, false])
    assert.deepEqual(tabs.map((x) => x.props['data-selected']), [true, false, false])
    assert.equal(tabs[1].props['aria-controls'], undefined, 'inactive tab omits aria-controls')
    assert.equal(tabs[2].props['aria-controls'], undefined, 'inactive tab omits aria-controls')
    r.assertNoDanglingAriaControls(tree, 'ProxyCard initial')
    const panel = r.collect(tree, (n) => n.props?.role === 'tabpanel')[0]
    assert.ok(panel, 'ProxyCard renders role="tabpanel"')
    assert.equal(panel.props.id, tabs[0].props['aria-controls'])
    assert.equal(panel.props['aria-labelledby'], tabs[0].props.id)
    assert.equal(panel.props.tabIndex, 0, 'ProxyCard tabpanel is a tab stop for its non-focusable snippet content')

    let focused = r.attachMockRefs(tree)
    const evRight = r.makeKeyEvent('ArrowRight')
    tabs[0].props.onKeyDown(evRight)
    assert.equal(evRight.prevented, true)
    assert.equal(focused[0], tabs[1], 'ArrowRight focuses caddy tab')

    tree = r.expand({ type: proxyMod.ProxyCard, props })
    tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.deepEqual(tabs.map((x) => x.props.tabIndex), [-1, 0, -1])
    assert.deepEqual(tabs.map((x) => x.props['data-selected']), [false, true, false])
    r.assertNoDanglingAriaControls(tree, 'ProxyCard after ArrowRight')

    focused = r.attachMockRefs(tree)
    const evEnd = r.makeKeyEvent('End')
    tabs[1].props.onKeyDown(evEnd)
    assert.equal(evEnd.prevented, true)
    assert.equal(focused[0], tabs[2], 'End focuses lucky tab')

    tree = r.expand({ type: proxyMod.ProxyCard, props })
    tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.deepEqual(tabs.map((x) => x.props['aria-selected']), [false, false, true])
    r.assertNoDanglingAriaControls(tree, 'ProxyCard after End')
  }

  // 2b. Modifier chords belong to the browser and the OS: Alt/Ctrl/Meta plus
  // ArrowRight/Home/End must not preventDefault, move focus, or change selection.
  {
    const r = createTreeRenderer()
    const proxyMod = loadClientModule('./client/wizard/cards/ProxyCard.js', r.reactStub)
    const props = { t: (k) => k, domain: 'example.com', upstreamPort: 3080, onCheck: () => {}, onClose: () => {} }
    for (const modifier of ['altKey', 'ctrlKey', 'metaKey']) {
      for (const key of ['ArrowRight', 'Home', 'End']) {
        const label = `${modifier}+${key}`
        const tree = r.expand({ type: proxyMod.ProxyCard, props })
        const tabs = r.collect(tree, (n) => n.props?.role === 'tab')
        const focused = r.attachMockRefs(tree)
        const ev = r.makeKeyEvent(key, { [modifier]: true })
        tabs[0].props.onKeyDown(ev)
        assert.equal(ev.prevented, false, `${label} must reach the browser untouched`)
        assert.equal(focused.length, 0, `${label} must not move focus`)
        const after = r.collect(r.expand({ type: proxyMod.ProxyCard, props }), (n) => n.props?.role === 'tab')
        assert.deepEqual(after.map((x) => x.props['aria-selected']), [true, false, false], `${label} keeps the selected tab`)
        assert.deepEqual(after.map((x) => x.props.tabIndex), [0, -1, -1], `${label} keeps the roving tab stop`)
      }
    }
  }

  {
    const r = createTreeRenderer()
    const advMod = loadClientModule('./client/wizard/PeerAdvancedJoin.js', r.reactStub)
    let cfg = { mode: 'advanced', gatewayAddress: '', networkId: '', joinKey: '' }
    const makeProps = (busy) => ({
      t: (k) => k,
      config: cfg,
      hostName: 'mac',
      gatewayUrl: '',
      gatewayEmail: '',
      gatewayPassword: '',
      selectionToken: '',
      candidateNetworks: [],
      selectedNetId: '',
      busy,
      error: null,
      onChange: (next) => { cfg = next },
      onHostNameChange: () => {},
      onGatewayUrlChange: () => {},
      onGatewayEmailChange: () => {},
      onGatewayPasswordChange: () => {},
      onSelectedNetIdChange: () => {},
      errorCopy: (e) => e,
    })
    let tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    const tablist = r.collect(tree, (n) => n.props?.role === 'tablist')[0]
    assert.equal(tablist.props['aria-label'], 'wizard.peer.advancedModalTitle')
    let tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.deepEqual(tabs.map((x) => x.props.tabIndex), [0, -1])
    assert.deepEqual(tabs.map((x) => x.props['data-selected']), [true, false])
    r.assertNoDanglingAriaControls(tree, 'PeerAdvancedPanel initial')

    const focused = r.attachMockRefs(tree)
    tabs[0].props.onKeyDown(r.makeKeyEvent('ArrowRight'))
    assert.equal(focused[0], tabs[1])
    assert.equal(cfg.mode, 'gateway')

    tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.deepEqual(tabs.map((x) => x.props['aria-selected']), [false, true])
    assert.deepEqual(tabs.map((x) => x.props.tabIndex), [-1, 0])
    r.assertNoDanglingAriaControls(tree, 'PeerAdvancedPanel gateway')

    // When busy=true, all tabs are disabled and ArrowLeft does not switch mode
    const busyTree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(true) })
    const busyTabs = r.collect(busyTree, (n) => n.props?.role === 'tab')
    assert.deepEqual(busyTabs.map((x) => x.props.disabled), [true, true])
    busyTabs[1].props.onKeyDown(r.makeKeyEvent('ArrowLeft'))
    assert.equal(cfg.mode, 'gateway', 'disabled tabs do not change selection on ArrowLeft')

    // Tab switches preserve the manual form draft: type the three manual
    // fields, switch to the gateway tab and back, and find them untouched.
    cfg = { mode: 'advanced', gatewayAddress: '', networkId: '', joinKey: '' }
    tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    const typeInto = (id, value) => {
      const input = r.collect(tree, (n) => n.type === 'input' && n.props?.id === id)[0]
      assert.ok(input, `expected input #${id}`)
      input.props.onChange({ currentTarget: { value }, target: { value } })
      tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    }
    typeInto('zr-wizard-peer-adv-gateway', 'relay.example.com:19393')
    typeInto('zr-wizard-peer-adv-net', '0123456789abcdef')
    typeInto('zr-wizard-peer-adv-key', 'join-secret')
    assert.deepEqual(cfg, {
      mode: 'advanced',
      gatewayAddress: 'relay.example.com:19393',
      networkId: '0123456789abcdef',
      joinKey: 'join-secret',
    })
    tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    tabs[0].props.onKeyDown(r.makeKeyEvent('ArrowRight'))
    assert.equal(cfg.mode, 'gateway', 'ArrowRight switches to the gateway tab')
    tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    tabs = r.collect(tree, (n) => n.props?.role === 'tab')
    assert.deepEqual(tabs.map((x) => x.props['aria-selected']), [false, true])
    tabs[1].props.onKeyDown(r.makeKeyEvent('ArrowLeft'))
    assert.equal(cfg.mode, 'advanced', 'ArrowLeft switches back to the manual tab')
    assert.equal(cfg.gatewayAddress, 'relay.example.com:19393', 'manual gateway address survives the tab round-trip')
    assert.equal(cfg.networkId, '0123456789abcdef', 'manual network id survives the tab round-trip')
    assert.equal(cfg.joinKey, 'join-secret', 'manual join key survives the tab round-trip')
    tree = r.expand({ type: advMod.PeerAdvancedPanel, props: makeProps(false) })
    const advPanel = r.collect(tree, (n) => n.props?.role === 'tabpanel')[0]
    assert.equal(advPanel.props.tabIndex, 0, 'PeerAdvancedPanel tabpanel is a tab stop for its static content')
    assert.deepEqual(
      r.collect(tree, (n) => n.type === 'input')
        .filter((n) => typeof n.props.id === 'string' && n.props.id.startsWith('zr-wizard-peer-adv-'))
        .map((n) => [n.props.id, n.props.value]),
      [
        ['zr-wizard-peer-adv-gateway', 'relay.example.com:19393'],
        ['zr-wizard-peer-adv-net', '0123456789abcdef'],
        ['zr-wizard-peer-adv-key', 'join-secret'],
      ],
      'manual inputs still show the typed draft after Right then Left',
    )
  }

  // 4. RelayProbeChips in PeerSuccess.tsx: aria-pressed + data-selected preservation
  {
    const r = createTreeRenderer()
    const successMod = loadClientModule('./client/wizard/PeerSuccess.js', r.reactStub)
    const probes = [
      { relayId: 'hk-1', name: 'Hong Kong', rttMs: 32 },
      { relayId: 'sg-1', name: 'Singapore', rttMs: 55 },
    ]
    const treeAuto = r.expand({
      type: successMod.RelayProbeChips,
      props: { t: (k) => k, values: probes, recommended: 'hk-1', selected: null, onSelect: () => {} },
    })
    const autoBtns = r.collect(treeAuto, (n) => n.type === 'button')
    assert.equal(autoBtns.length, 3)
    assert.deepEqual(autoBtns.map((b) => b.props['aria-pressed']), [true, false, false])
    assert.deepEqual(autoBtns.map((b) => b.props['data-selected']), ['true', undefined, undefined])

    const treeRelay = r.expand({
      type: successMod.RelayProbeChips,
      props: { t: (k) => k, values: probes, recommended: 'hk-1', selected: 'sg-1', onSelect: () => {} },
    })
    const relayBtns = r.collect(treeRelay, (n) => n.type === 'button')
    assert.deepEqual(relayBtns.map((b) => b.props['aria-pressed']), [false, false, true])
    assert.deepEqual(relayBtns.map((b) => b.props['data-selected']), [undefined, undefined, 'true'])
  }

  // 5. ShareRangeSheet: RadioGroup roving tabIndex, ArrowDown/End, Left/Right, data-selected preservation
  {
    const r = createTreeRenderer()
    const shareMod = loadClientModule('./client/share/share-sheet.js', r.reactStub)
    const props = { t: (k) => k, busy: false, onConfirm: () => {}, onClose: () => {} }
    let tree = r.expand({ type: shareMod.ShareRangeSheet, props })
    const group = r.collect(tree, (n) => n.props?.role === 'radiogroup')[0]
    assert.ok(group, 'ShareRangeSheet renders role="radiogroup"')
    assert.equal(group.props['aria-label'], 'sharePickerTitle')
    let radios = r.collect(tree, (n) => n.props?.role === 'radio')
    assert.ok(radios.length >= 2)
    assert.equal(radios[0].props.tabIndex, 0)
    assert.equal(radios[1].props.tabIndex, -1)
    assert.equal(radios[0].props['aria-checked'], true)
    assert.equal(radios[0].props['data-selected'], '', 'preserves empty-string data-selected on active share option')
    assert.equal(radios[1].props['data-selected'], undefined)

    const focused = r.attachMockRefs(tree)
    const evRight = r.makeKeyEvent('ArrowRight')
    radios[0].props.onKeyDown(evRight)
    assert.equal(evRight.prevented, true, 'ArrowRight is handled by the share radio group')
    assert.equal(focused[0], radios[1], 'ArrowRight moves focus to the next option')

    tree = r.expand({ type: shareMod.ShareRangeSheet, props })
    radios = r.collect(tree, (n) => n.props?.role === 'radio')
    assert.equal(radios[0].props.tabIndex, -1)
    assert.equal(radios[1].props.tabIndex, 0)
    assert.equal(radios[1].props['aria-checked'], true)
    assert.equal(radios[1].props['data-selected'], '')

    const focusedAfterRight = r.attachMockRefs(tree)
    const evLeft = r.makeKeyEvent('ArrowLeft')
    radios[1].props.onKeyDown(evLeft)
    assert.equal(evLeft.prevented, true, 'ArrowLeft is handled by the share radio group')
    assert.equal(focusedAfterRight[0], radios[0], 'ArrowLeft moves focus back to the previous option')

    tree = r.expand({ type: shareMod.ShareRangeSheet, props })
    radios = r.collect(tree, (n) => n.props?.role === 'radio')
    assert.equal(radios[0].props.tabIndex, 0)
    assert.equal(radios[1].props.tabIndex, -1)
    assert.equal(radios[0].props['aria-checked'], true)
    assert.equal(radios[0].props['data-selected'], '')

    const focusedForDown = r.attachMockRefs(tree)
    const evDown = r.makeKeyEvent('ArrowDown')
    radios[0].props.onKeyDown(evDown)
    assert.equal(evDown.prevented, true)
    assert.equal(focusedForDown[0], radios[1])

    tree = r.expand({ type: shareMod.ShareRangeSheet, props })
    radios = r.collect(tree, (n) => n.props?.role === 'radio')
    assert.equal(radios[1].props.tabIndex, 0)
    assert.equal(radios[1].props['aria-checked'], true)

    const focusedForEnd = r.attachMockRefs(tree)
    const evEnd = r.makeKeyEvent('End')
    radios[1].props.onKeyDown(evEnd)
    assert.equal(evEnd.prevented, true)
    assert.equal(focusedForEnd[0], radios.at(-1), 'End focuses the last share option')

    tree = r.expand({ type: shareMod.ShareRangeSheet, props })
    radios = r.collect(tree, (n) => n.props?.role === 'radio')
    assert.equal(radios.at(-1).props.tabIndex, 0)
    assert.equal(radios.at(-1).props['aria-checked'], true)
  }

  // 6. GatewayWizard: goal cards RadioGroup (roving tabIndex + data-selected + onDoubleClick)
  {
    const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
    const formStub = {
      subscribe: () => () => {},
      getSnapshot: () => snapshot,
      savedRoleIsClient: () => false,
      savedRoleIsPeer: () => false,
      rowRoleKnown: () => false,
      rowValue: () => undefined,
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const u = String(url)
        if (u.includes('/peer/status')) {
          return new Response(JSON.stringify({ configured: false }), { status: 200 })
        }
        if (u.endsWith('/admin/wizard/status')) {
          return new Response(JSON.stringify({
            ok: true,
            mode: 'off',
            domain: '',
            httpsPort: 443,
            publicUrl: '',
            cfTokenConfigured: false,
            tunnelTokenConfigured: false,
            caddyRunning: false,
            cloudflaredRunning: false,
            gatewayActualPort: 3088,
            lastHostProbe: null,
            lastExternalVerification: null,
            lastForwardedSource: null,
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k) => k,
        config: formStub,
        saveRowFields: async () => true,
      }),
    })
    await h.settle()
    const startBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.overview.startSetup')[0]
    assert.ok(startBtn, 'expected Start Setup button')
    startBtn.props.onClick()
    await h.settle()

    const goalCards = h.collectNodes(h.getTree(), (n) => n.type === 'button' && n.props?.className === 'zr-wizard-goalCard')
    assert.equal(goalCards.length, 2)
    assert.equal(goalCards[0].props.role, 'radio')
    assert.equal(goalCards[1].props.role, 'radio')
    assert.equal(goalCards[0].props.tabIndex, 0, 'first goal card is the single Tab stop')
    assert.equal(goalCards[1].props.tabIndex, -1, 'second goal card has roving tabIndex=-1')
    assert.equal(typeof goalCards[1].props.onDoubleClick, 'function', 'LAN goal card preserves onDoubleClick')
    assert.equal(goalCards[0].props['data-selected'], true)
    assert.equal(goalCards[1].props['data-selected'], false)

    // ArrowRight moves selection to LAN card and updates roving tabIndex + data-selected
    let prevented = false
    goalCards[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() { prevented = true } })
    assert.equal(prevented, true)
    await h.settle()
    const updatedGoalCards = h.collectNodes(h.getTree(), (n) => n.type === 'button' && n.props?.className === 'zr-wizard-goalCard')
    assert.equal(updatedGoalCards[0].props.tabIndex, -1)
    assert.equal(updatedGoalCards[1].props.tabIndex, 0)
    assert.equal(updatedGoalCards[1].props['aria-checked'], true)
    assert.equal(updatedGoalCards[1].props['data-selected'], true)
    h.dispose()
  }
})

test('GatewayWizard verify-step TabPanels keep the zr-wizard-formStack class', async (t) => {
  const readTabPanels = (harness) => harness.collectNodes(
    harness.getTree(),
    (n) => typeof n.type === 'function' && n.type.name === 'TabPanel',
  ).map((panel) => panel.type(panel.props))

  // Host verify step: the pair-target panel holding the web / desktop tabs.
  {
    const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
    const host = createComponentHarness(t, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const target = String(url)
        if (target.endsWith('/admin/wizard/verify')) {
          return new Response(JSON.stringify({ ok: false, reason: 'no-public-url' }), { status: 200 })
        }
        if (target.endsWith('/admin/status')) {
          return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
        }
        if (target.endsWith('/wizard/status')) {
          return new Response(JSON.stringify({
            ok: true,
            mode: 'caddy',
            domain: 'dsh.example.com',
            httpsPort: 443,
            publicUrl: 'https://dsh.example.com',
            gatewayActualPort: 3088,
          }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k) => k,
        config: {
          subscribe: () => () => {},
          getSnapshot: () => snapshot,
          savedRoleIsClient: () => false,
          savedRoleIsPeer: () => false,
          rowRoleKnown: () => true,
          rowValue: (key) => {
            if (key === 'role') return 'host'
            if (key === 'ingressMode') return 'caddy'
            if (key === 'ingressDomain') return 'dsh.example.com'
            if (key === 'ingressHttpsPort') return '443'
            if (key === 'ingressPublicUrl') return 'https://dsh.example.com'
            return undefined
          },
        },
        saveRowFields: async () => true,
        reconcileClientConfig: () => {},
      }),
    })
    await host.settle()
    const pairPhone = host.collectNodes(host.getTree(), (n) => n.type === 'button' && host.textOf(n) === 'wizard.overview.pairPhone')[0]
    assert.ok(pairPhone, 'host overview exposes the Pair Phone entry into the verify step')
    pairPhone.props.onClick()
    await host.settle()
    const pairTargetPanel = readTabPanels(host).find((panel) => panel.props.id === 'zr-wizard-pair-target-panel-web')
    assert.ok(pairTargetPanel, 'verify step renders the pair-target tabpanel')
    assert.equal(pairTargetPanel.props.role, 'tabpanel')
    assert.equal(
      pairTargetPanel.props.className,
      'zr-wizard-formStack',
      'pair-target tabpanel keeps the flex-column stack its children spaced by',
    )
    assert.equal(pairTargetPanel.props.tabIndex, 0, 'pair-target tabpanel is a keyboard tab stop')
    host.dispose()
  }

  // Client verify step: the server-picker panel, rendered only with 2+ servers.
  {
    const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
    const servers = [
      { entryId: 'srv-a', serverUrl: 'https://a.example.com', serverName: 'mac-mini', state: 'connected' },
      { entryId: 'srv-b', serverUrl: 'https://b.example.com', serverName: 'studio', state: 'unreachable' },
    ]
    const client = createComponentHarness(t, {
      entry: './client/wizard/GatewayWizard.js',
      fetch: async (url) => {
        const target = String(url)
        if (target.endsWith('/admin/wizard/verify')) {
          return new Response(JSON.stringify({ ok: false, reason: 'no-public-url' }), { status: 200 })
        }
        if (target.endsWith('/client/status')) {
          return new Response(JSON.stringify({ state: 'connected', servers, maxServers: 8 }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      },
      render: (mod) => mod.GatewayWizard({
        t: (k) => k,
        config: {
          subscribe: () => () => {},
          getSnapshot: () => snapshot,
          savedRoleIsClient: () => true,
          savedRoleIsPeer: () => false,
          rowRoleKnown: () => true,
          rowValue: (key) => (key === 'role' ? 'client' : undefined),
        },
        saveRowFields: async () => true,
        reconcileClientConfig: () => {},
      }),
    })
    await client.settle()
    const manageServers = client.collectNodes(client.getTree(), (n) => n.type === 'button' && client.textOf(n) === 'wizard.overview.manageServers')[0]
    assert.ok(manageServers, 'client overview exposes Manage Servers')
    manageServers.props.onClick()
    await client.settle()
    const viewStatus = client.collectNodes(client.getTree(), (n) => n.type === 'button' && client.textOf(n) === 'wizard.serversModal.viewStatus')[0]
    assert.ok(viewStatus, 'servers modal exposes View Status into the verify step')
    viewStatus.props.onClick()
    await client.settle()
    const serverPanel = readTabPanels(client).find((panel) => panel.props.id === 'zr-wizard-client-server-panel-srv-a')
    assert.ok(serverPanel, 'verify step renders the server-picker tabpanel')
    assert.equal(serverPanel.props.role, 'tabpanel')
    assert.equal(
      serverPanel.props.className,
      'zr-wizard-formStack',
      'server-picker tabpanel keeps the flex-column stack its children spaced by',
    )
    assert.equal(serverPanel.props.tabIndex, 0, 'server-picker tabpanel is a keyboard tab stop')
    client.dispose()
  }
})

test('Unit 5: GatewayWizard renders and saves allowRemoteWorkspaceManage and remoteWorkspaceRoots', async (t) => {
  const savedOps = []
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const rowValues = {
    role: 'host',
    allowRemoteWorkspaceManage: true,
    remoteWorkspaceRoots: ['/Users/alice/projects'],
  }
  const host = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'caddy',
          domain: 'dsh.example.com',
          httpsPort: 443,
          publicUrl: 'https://dsh.example.com',
          gatewayActualPort: 3088,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          viaGateway: false,
          gatewayReachable: true,
          gatewayStatus: 200,
          gateway: { state: 'running', port: 3088, devices: [] },
          config: {
            values: {
              role: 'host',
              allowRemoteWorkspaceManage: true,
              remoteWorkspaceRoots: ['/Users/alice/projects'],
            },
            sources: {
              role: 'row',
              allowRemoteWorkspaceManage: 'row',
              remoteWorkspaceRoots: 'row',
            },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => rowValues[key],
      },
      saveRowFields: async (fields, options) => {
        savedOps.push({ fields, options })
      },
      reconcileClientConfig: () => {},
    }),
  })
  await host.settle()

  const advBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.advancedOptions'),
  )[0]
  assert.ok(advBtn, 'advanced options button renders on host overview')
  advBtn.props.onClick()
  await host.settle()

  const rootsTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  assert.ok(rootsTextarea, 'remoteWorkspaceRoots textarea renders in advanced modal')
  assert.equal(rootsTextarea.props.value, '/Users/alice/projects')

  rootsTextarea.props.onChange({ currentTarget: { value: 'relative/bad' } })
  await host.settle()
  const invalidTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  assert.equal(invalidTextarea.props['data-invalid'], 'true')
  invalidTextarea.props.onBlur()
  await host.settle()
  assert.equal(savedOps.length, 0, 'invalid roots must not save')

  invalidTextarea.props.onChange({ currentTarget: { value: '/Users/alice/projects\nC:\\work' } })
  await host.settle()
  const validTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  validTextarea.props.onBlur()
  await host.settle()
  assert.deepEqual(savedOps[0], {
    fields: { remoteWorkspaceRoots: ['/Users/alice/projects', 'C:\\work'] },
    options: undefined,
  })

  const equivTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  equivTextarea.props.onChange({ currentTarget: { value: '/Users/alice/projects, C:\\work' } })
  await host.settle()
  const rootsSaveButtons = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n) === 'settings.save',
  )
  assert.equal(rootsSaveButtons.length, 0, 'equivalent parsed array must not mark remoteWorkspaceRoots dirty')

  const clearedTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  clearedTextarea.props.onChange({ currentTarget: { value: '' } })
  await host.settle()
  const clearedRef = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  clearedRef.props.onBlur()
  await host.settle()
  assert.deepEqual(savedOps[1], {
    fields: {},
    options: { unset: ['remoteWorkspaceRoots'] },
  })

  const wsManageSwitch = host.collectNodes(
    host.getTree(),
    (n) => n.props?.label === 'settings.fieldAllowRemoteWorkspaceManage' && typeof n.props?.onChange === 'function',
  )[0]
  assert.ok(wsManageSwitch, 'allowRemoteWorkspaceManage switch renders in advanced modal')
  assert.equal(wsManageSwitch.props.checked, true)
  wsManageSwitch.props.onChange(false)
  await host.settle()
  assert.deepEqual(savedOps[2], {
    fields: { allowRemoteWorkspaceManage: false },
    options: undefined,
  })

  const disabledTextarea = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  assert.equal(disabledTextarea.props.disabled, true, 'turning off allowRemoteWorkspaceManage disables roots textarea')

  host.dispose()
})

test('MF-05 & MF-09: Host setup step hydrates file-sourced allowRemoteWorkspaceManage=false without clobbering and saves remoteWorkspaceRoots', async (t) => {
  const savedOps = []
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const rowValues = { role: 'host', host: '0.0.0.0' }
  const host = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'caddy',
          domain: 'dsh.example.com',
          httpsPort: 443,
          publicUrl: 'https://dsh.example.com',
          gatewayActualPort: 3088,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          viaGateway: false,
          gatewayReachable: true,
          gatewayStatus: 200,
          gateway: { state: 'running', port: 3088, devices: [] },
          config: {
            values: {
              role: 'host',
              allowRemoteWorkspaceManage: false,
              remoteWorkspaceRoots: ['/from/file'],
            },
            sources: {
              role: 'row',
              allowRemoteWorkspaceManage: 'file',
              remoteWorkspaceRoots: 'file',
            },
          },
        }), { status: 200 })
      }
      if (target.includes('/verify')) {
        return new Response(JSON.stringify({ ok: false, reason: 'gateway-unreachable' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => rowValues[key],
      },
      saveRowFields: async (fields, options) => {
        savedOps.push({ fields, options })
      },
      reconcileClientConfig: () => {},
    }),
  })
  await host.settle()

  const editConfigBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.overview.reconfigure'),
  )[0]
  assert.ok(editConfigBtn, 'reconfigure button opens Host configure step')
  editConfigBtn.props.onClick()
  await host.settle()

  const lanPickBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.pick.lanTitle'),
  )[0]
  assert.ok(lanPickBtn, 'LAN option advances pick step to Host configure step')
  lanPickBtn.props.onDoubleClick()
  await host.settle()

  const getWsCheckbox = () => host.collectNodes(host.getTree(), (n) => n.type === 'input' && n.props?.type === 'checkbox')[1]
  const getHostRoots = () => host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-host-remoteWorkspaceRoots',
  )[0]
  const getSaveNextBtn = () => host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.modal.saveAndNext'),
  )[0]

  const wsCheckbox = getWsCheckbox()
  assert.ok(wsCheckbox, 'allowRemoteWorkspaceManage checkbox renders on Host setup step')
  assert.equal(wsCheckbox.props.checked, false, 'file-sourced allowRemoteWorkspaceManage=false hydrates unchecked')

  const hostRootsArea = getHostRoots()
  assert.ok(hostRootsArea, 'Host setup step renders remoteWorkspaceRoots textarea')
  assert.equal(hostRootsArea.props.value, '/from/file')
  assert.equal(hostRootsArea.props.disabled, true)

  const saveNextBtn = getSaveNextBtn()
  assert.ok(saveNextBtn, 'wizard.modal.saveAndNext button renders on Host setup step')
  saveNextBtn.props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 1, 'host save runs without touching workspace manage fields')
  assert.equal(
    Object.hasOwn(savedOps[0].fields, 'allowRemoteWorkspaceManage'),
    false,
    'untouched file-sourced allowRemoteWorkspaceManage=false must not be overwritten',
  )
  assert.equal(
    Object.hasOwn(savedOps[0].fields, 'remoteWorkspaceRoots'),
    false,
    'untouched remoteWorkspaceRoots must not be overwritten',
  )

  const backToConfig = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await host.settle()
    const backBtn = host.collectNodes(
      host.getTree(),
      (n) => n.type === 'button' && host.textOf(n).includes('wizard.back'),
    )[0]
    assert.ok(backBtn, 'back button returns to configure step')
    assert.equal(getWsCheckbox(), undefined, 'wizard transitioned to verify step before going back')
    backBtn.props.onClick()
  }

  await backToConfig()
  await host.settle()
  getWsCheckbox().props.onChange({ target: { checked: true } })
  await host.settle()
  assert.equal(getHostRoots().props.disabled, false, 'enabling allowRemoteWorkspaceManage enables roots textarea')
  getHostRoots().props.onChange({ currentTarget: { value: 'relative/bad' } })
  await host.settle()
  assert.equal(getHostRoots().props['data-invalid'], 'true')
  getSaveNextBtn().props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 1, 'invalid remoteWorkspaceRoots while enabled blocks host save')

  getHostRoots().props.onChange({ currentTarget: { value: '/new/root\n/other/root' } })
  await host.settle()
  getSaveNextBtn().props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 2, 'valid edited roots save')
  assert.equal(savedOps[1].fields.allowRemoteWorkspaceManage, true)
  assert.deepEqual(savedOps[1].fields.remoteWorkspaceRoots, ['/new/root', '/other/root'])

  await backToConfig()
  await host.settle()
  getHostRoots().props.onChange({ currentTarget: { value: 'relative/ignored' } })
  await host.settle()
  getWsCheckbox().props.onChange({ target: { checked: false } })
  await host.settle()
  assert.equal(getHostRoots().props.disabled, true)
  getSaveNextBtn().props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 3, 'disabled invalid draft must not block saving allowRemoteWorkspaceManage=false')
  assert.equal(savedOps[2].fields.allowRemoteWorkspaceManage, false)
  assert.equal(Object.hasOwn(savedOps[2].fields, 'remoteWorkspaceRoots'), false)

  host.dispose()
})

test('R2-02: token 404 fallback validates remoteWorkspaceRoots and normal save maps workspace root error cleanly', async (t) => {
  const savedOps = []
  let tokenPostCount = 0
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const rowValues = { role: 'client', serverUrl: 'https://old.example' }
  const host = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/cf-token')) {
        tokenPostCount += 1
        return new Response(JSON.stringify({ ok: false }), { status: 404 })
      }
      if (target.endsWith('/client/status')) {
        return new Response(JSON.stringify({ state: 'unpaired', servers: [], maxServers: 8 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => true,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => rowValues[key],
      },
      saveRowFields: async (fields, options) => {
        savedOps.push({ fields, options })
      },
      reconcileClientConfig: () => {},
    }),
  })
  await host.settle()

  const editBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.overview.reconfigure'),
  )[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  await host.settle()

  const hostRoleBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.role.host'),
  )[0]
  assert.ok(hostRoleBtn)
  hostRoleBtn.props.onClick()
  await host.settle()

  const caddyBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.path.caddy'),
  )[0]
  assert.ok(caddyBtn)
  caddyBtn.props.onDoubleClick()
  await host.settle()

  const getHostRoots = () => host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-host-remoteWorkspaceRoots',
  )[0]
  const getFormErrors = () => host.collectNodes(
    host.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error',
  ).map((n) => host.textOf(n)).join('\n')

  getHostRoots().props.onChange({ currentTarget: { value: 'relative/bad' } })
  await host.settle()

  const tokenHowToBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.cfTokenHowTo'),
  )[0]
  assert.ok(tokenHowToBtn)
  tokenHowToBtn.props.onClick()
  await host.settle()

  const tokenCard = host.collectNodes(
    host.getTree(),
    (n) => typeof n.type === 'function' && n.type.name === 'TokenCard',
  )[0]
  assert.ok(tokenCard, 'TokenCard opens from wizard.cfTokenHowTo')
  tokenCard.props.onUse('cf-test-token')
  await host.settle()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await host.settle()

  assert.equal(tokenPostCount, 1, '404 fallback must not retry token POST on invalid workspace roots')
  assert.equal(savedOps.length, 0, '404 fallback must not call saveRowFields on invalid workspace roots')
  assert.equal(getHostRoots().props['data-invalid'], 'true')
  assert.ok(getFormErrors().includes('settings.invalidWorkspaceRoots'))
  assert.equal(getFormErrors().includes('wizard.badServerUrl'), false)

  getHostRoots().props.onChange({ currentTarget: { value: '/valid/root' } })
  await host.settle()
  assert.equal(getFormErrors().includes('settings.invalidWorkspaceRoots'), false)

  host.dispose()
})

test('R2-02 & R2-03: normal host save maps bad roots, clears stale error, and stays on configure when saveRowFields rejects', async (t) => {
  const savedOps = []
  const stopCalls = []
  let shouldReject = true
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const rowValues = { role: 'host', host: '0.0.0.0' }
  const host = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/caddy/stop') || target.endsWith('/tunnel/stop')) {
        stopCalls.push(target)
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'off',
          domain: '',
          httpsPort: 443,
          publicUrl: '',
          gatewayActualPort: 3088,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          viaGateway: false,
          gatewayReachable: true,
          gatewayStatus: 200,
          gateway: { state: 'running', port: 3088, devices: [] },
          config: {
            values: {
              role: 'host',
              allowRemoteWorkspaceManage: true,
              remoteWorkspaceRoots: ['/from/file'],
            },
            sources: {
              role: 'row',
              allowRemoteWorkspaceManage: 'file',
              remoteWorkspaceRoots: 'file',
            },
          },
        }), { status: 200 })
      }
      if (target.includes('/verify')) {
        return new Response(JSON.stringify({ ok: false, reason: 'gateway-unreachable' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => rowValues[key],
      },
      saveRowFields: async (fields, options) => {
        savedOps.push({ fields, options })
        if (shouldReject) throw new Error('row-save-failed')
      },
      reconcileClientConfig: () => {},
    }),
  })
  await host.settle()

  const editBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.overview.reconfigure'),
  )[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  await host.settle()

  const lanBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.pick.lanTitle'),
  )[0]
  assert.ok(lanBtn)
  lanBtn.props.onDoubleClick()
  await host.settle()

  const getWsCheckbox = () => host.collectNodes(host.getTree(), (n) => n.type === 'input' && n.props?.type === 'checkbox')[1]
  const getHostRoots = () => host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-host-remoteWorkspaceRoots',
  )[0]
  const getSaveNextBtn = () => host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.modal.saveAndNext'),
  )[0]
  const getFormErrors = () => host.collectNodes(
    host.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error',
  ).map((n) => host.textOf(n)).join('\n')

  getHostRoots().props.onChange({ currentTarget: { value: 'relative/bad' } })
  await host.settle()
  getSaveNextBtn().props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 0)
  assert.ok(getFormErrors().includes('settings.invalidWorkspaceRoots'))
  assert.equal(getFormErrors().includes('wizard.badServerUrl'), false)

  getWsCheckbox().props.onChange({ target: { checked: false } })
  await host.settle()
  assert.equal(getFormErrors().includes('settings.invalidWorkspaceRoots'), false, 'disabling workspace manage clears bad-workspace-roots error')

  getWsCheckbox().props.onChange({ target: { checked: true } })
  await host.settle()
  getHostRoots().props.onChange({ currentTarget: { value: '/draft/kept' } })
  await host.settle()
  getSaveNextBtn().props.onClick()
  await host.settle()
  await new Promise((resolve) => setTimeout(resolve, 0))
  await host.settle()

  assert.equal(savedOps.length, 1)
  assert.ok(getHostRoots(), 'wizard must stay on configure step when saveRowFields rejects')
  assert.equal(getHostRoots().props.value, '/draft/kept', 'draft must be preserved after save rejection')
  assert.ok(getFormErrors().includes('settings.saveFailed'))
  assert.equal(getFormErrors().includes('wizard.badServerUrl'), false)
  assert.deepEqual(stopCalls, [], 'ingress stop must not run when saveRowFields rejects')

  shouldReject = false
  getWsCheckbox().props.onChange({ target: { checked: false } })
  await host.settle()
  assert.equal(getFormErrors().includes('settings.saveFailed'), false)

  getWsCheckbox().props.onChange({ target: { checked: true } })
  await host.settle()
  getSaveNextBtn().props.onClick()
  await host.settle()
  assert.equal(savedOps.length, 2)
  assert.deepEqual(savedOps[1].fields.remoteWorkspaceRoots, ['/draft/kept'], 'touched draft survives rejection and saves on retry')

  host.dispose()
})

test('R2-04: invalid row remoteWorkspaceRoots does not shadow effective file value in Host setup or Advanced options', async (t) => {
  const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
  const rowValues = {
    role: 'host',
    allowRemoteWorkspaceManage: true,
    remoteWorkspaceRoots: ['/work', 'relative'],
  }
  const host = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'caddy',
          domain: 'dsh.example.com',
          httpsPort: 443,
          publicUrl: 'https://dsh.example.com',
          gatewayActualPort: 3088,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          viaGateway: false,
          gatewayReachable: true,
          gatewayStatus: 200,
          gateway: { state: 'running', port: 3088, devices: [] },
          config: {
            values: {
              role: 'host',
              allowRemoteWorkspaceManage: true,
              remoteWorkspaceRoots: ['/active'],
            },
            sources: {
              role: 'row',
              allowRemoteWorkspaceManage: 'row',
              remoteWorkspaceRoots: 'file',
            },
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => snapshot,
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (key) => rowValues[key],
      },
      saveRowFields: async () => {},
      reconcileClientConfig: () => {},
    }),
  })
  await host.settle()

  const advBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.advancedOptions'),
  )[0]
  assert.ok(advBtn)
  advBtn.props.onClick()
  await host.settle()

  const advRoots = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
  )[0]
  assert.ok(advRoots)
  assert.equal(advRoots.props.value, '/active', 'Advanced options hydrates effective file value instead of invalid row value')

  const closeAdvBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.card.close'),
  )[0]
  assert.ok(closeAdvBtn)
  closeAdvBtn.props.onClick()
  await host.settle()

  const editBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.overview.reconfigure'),
  )[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  await host.settle()

  const lanBtn = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'button' && host.textOf(n).includes('wizard.pick.lanTitle'),
  )[0]
  assert.ok(lanBtn)
  lanBtn.props.onDoubleClick()
  await host.settle()

  const hostRoots = host.collectNodes(
    host.getTree(),
    (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-host-remoteWorkspaceRoots',
  )[0]
  assert.ok(hostRoots)
  assert.equal(hostRoots.props.value, '/active', 'Host setup step hydrates effective file value instead of invalid row value')

  host.dispose()
})

test('R2-05: Advanced options normalizes whitespace/empty array items and leaves comma-containing paths untouched on blur', async (t) => {
  for (const [label, rootsValue, expectedText] of [
    ['whitespace and empty', [' /a ', '', '/b'], '/a\n/b'],
    ['comma in path', ['/work,/folder'], '/work,/folder'],
  ]) {
    await t.test(label, async (st) => {
      const savedOps = []
      const snapshot = { scopeStatus: 'ready', deviceToken: { configured: false } }
      const rowValues = {
        role: 'host',
        allowRemoteWorkspaceManage: true,
        remoteWorkspaceRoots: rootsValue,
      }
      const host = createComponentHarness(st, {
        entry: './client/wizard/GatewayWizard.js',
        fetch: async (url) => {
          const target = String(url)
          if (target.endsWith('/wizard/status')) {
            return new Response(JSON.stringify({
              ok: true,
              mode: 'caddy',
              domain: 'dsh.example.com',
              httpsPort: 443,
              publicUrl: 'https://dsh.example.com',
              gatewayActualPort: 3088,
            }), { status: 200 })
          }
          if (target.endsWith('/admin/status')) {
            return new Response(JSON.stringify({
              ok: true,
              viaGateway: false,
              gatewayReachable: true,
              gatewayStatus: 200,
              gateway: { state: 'running', port: 3088, devices: [] },
              config: {
                values: {
                  role: 'host',
                  allowRemoteWorkspaceManage: true,
                  remoteWorkspaceRoots: rootsValue,
                },
                sources: {
                  role: 'row',
                  allowRemoteWorkspaceManage: 'row',
                  remoteWorkspaceRoots: 'row',
                },
              },
            }), { status: 200 })
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        },
        render: (mod) => mod.GatewayWizard({
          t: (k) => k,
          config: {
            subscribe: () => () => {},
            getSnapshot: () => snapshot,
            savedRoleIsClient: () => false,
            savedRoleIsPeer: () => false,
            rowRoleKnown: () => true,
            rowValue: (key) => rowValues[key],
          },
          saveRowFields: async (fields, options) => {
            savedOps.push({ fields, options })
          },
          reconcileClientConfig: () => {},
        }),
      })
      await host.settle()

      const advBtn = host.collectNodes(
        host.getTree(),
        (n) => n.type === 'button' && host.textOf(n).includes('wizard.advancedOptions'),
      )[0]
      assert.ok(advBtn)
      advBtn.props.onClick()
      await host.settle()

      const advRoots = host.collectNodes(
        host.getTree(),
        (n) => n.type === 'textarea' && n.props.id === 'zr-wizard-remoteWorkspaceRoots',
      )[0]
      assert.ok(advRoots)
      assert.equal(advRoots.props.value, expectedText)

      const saveButtons = host.collectNodes(
        host.getTree(),
        (n) => n.type === 'button' && host.textOf(n) === 'settings.save',
      )
      assert.equal(saveButtons.length, 0, 'untouched roots must not render Save button')

      advRoots.props.onBlur()
      await host.settle()
      assert.equal(savedOps.length, 0, 'blurring untouched roots must trigger zero saveRowFields calls')

      host.dispose()
    })
  }
})

test('Inline error feedback: SettingsSection shows and clears FormError for hosted ticket, reconnect, and legacy unpair', async (t) => {
  // Part 1: Hosted direct QR failure (500, incomplete payload, network throw) + retry clear + network switch clear
  let peerNet = 'net-A'
  let ticketMode = 'http-500'
  let pendingTicket = null
  const peerScope = {
    getSnapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const peerForm = new ZenRemoteSettingsForm(peerScope)
  const peerShares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }

  const hPeer = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: peerNet,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: peerNet,
              routeId: `route-${peerNet}`,
              fqdn: `d-${peerNet}.example.test`,
            },
          },
          config: { values: { role: 'peer' }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        if (ticketMode === 'http-500') return new Response(JSON.stringify({ ok: false }), { status: 500 })
        if (ticketMode === 'incomplete') return new Response(JSON.stringify({ ok: true }), { status: 200 })
        if (ticketMode === 'throw') throw new Error('network down')
        if (ticketMode === 'pending') {
          return await new Promise((resolve) => { pendingTicket = resolve })
        }
        return new Response(JSON.stringify({
          ok: true,
          loginUrl: `https://d-${peerNet}.example.test/lan-gate/hosted/redeem?ticket=ok1`,
          expiresAt: Date.now() + 300_000,
          networkId: peerNet,
          routeId: `route-${peerNet}`,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ config: peerForm, shares: peerShares, t: (k) => k, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })

  await hPeer.settle()
  const hostedCard = () => hPeer.collectNodes(hPeer.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready')[0]
  const hostedAlerts = () => hPeer.collectNodes(
    hostedCard(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && hPeer.textOf(n) === 'wizard.peer.actionFailed',
  )
  const clickDirectQr = () => {
    const btn = hPeer.collectNodes(hostedCard(), (n) => hPeer.textOf(n) === 'wizard.peer.pwaDirectQr' && n.props?.onClick)[0]
    assert.ok(btn, 'expected Direct QR button in SettingsSection')
    btn.props.onClick()
  }

  // 500 shows inline error
  clickDirectQr()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 1)
  assert.equal(hPeer.textOf(hostedAlerts()[0]), 'wizard.peer.actionFailed')

  // Clicking retry immediately clears stale error while request is in-flight
  ticketMode = 'pending'
  clickDirectQr()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 0, 'retrying hosted ticket must clear previous error')
  pendingTicket(new Response(JSON.stringify({ ok: true }), { status: 200 }))
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 1, 'incomplete 200 payload must show inline error')

  // Network throw shows error; retry ok renders actual ticket box and clears error; network switch clears error
  ticketMode = 'throw'
  clickDirectQr()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 1)

  ticketMode = 'ok'
  clickDirectQr()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 0, 'successful hosted ticket retry must clear error')
  const ticketBox = hPeer.collectNodes(hPeer.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket')
  assert.equal(ticketBox.length, 1, 'successful hosted ticket retry must render settings-hosted-ticket box')
  const ticketImg = hPeer.collectNodes(ticketBox[0], (n) => n.type === 'img')
  assert.equal(ticketImg.length, 1)
  assert.ok(String(ticketImg[0].props?.src).startsWith('data:image/png;base64,'))
  assert.ok(hPeer.textOf(ticketBox[0]).includes('https://d-net-A.example.test/lan-gate/hosted/redeem?ticket=ok1'))

  ticketMode = 'throw'
  clickDirectQr()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 1)

  peerNet = 'net-B'
  hPeer.runIntervals()
  await hPeer.settle()
  assert.equal(hostedAlerts().length, 0, 'network switch must clear hosted ticket error')
  hPeer.dispose()

  // Part 2: Client reconnect (409 / throw) and legacy unpair (clearDeviceToken false / direct rejection)
  let reconnectMode = 'http-409'
  let clearMode = 'false'
  const clientScope = {
    getSnapshot: () => ({
      status: 'ready',
      value: { role: 'client', deviceToken: 'tok-123' },
      base: {},
      user: { role: 'client', deviceToken: 'tok-123' },
      revision: 1,
      writable: true,
    }),
    subscribe: () => () => {},
    mutate: async () => clearMode === 'true',
  }
  const clientForm = new ZenRemoteSettingsForm(clientScope, () => true)
  clientForm.clearDeviceToken = async () => {
    if (clearMode === 'throw') throw new Error('storage error')
    return clearMode === 'true'
  }
  const clientShares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: 'client', entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }

  const hClient = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    confirm: () => true,
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'offline',
          serverUrl: 'https://host.example.test',
          servers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/reconnect')) {
        if (reconnectMode === 'http-409') return new Response(JSON.stringify({ ok: false }), { status: 409 })
        if (reconnectMode === 'throw') throw new Error('offline')
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: false, viaGateway: false, config: { values: { role: 'client' }, sources: {} } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ config: clientForm, shares: clientShares, t: (k) => k, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })

  await hClient.settle()
  const actionFailAlerts = () => hClient.collectNodes(
    hClient.getTree(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && hClient.textOf(n) === 'settings.actionFail',
  )
  const reconnectBtn = () => hClient.collectNodes(hClient.getTree(), (n) => hClient.textOf(n) === 'settings.client.reconnect' && n.props?.onClick)[0]
  const unpairBtn = () => hClient.collectNodes(hClient.getTree(), (n) => hClient.textOf(n) === 'settings.client.unpair' && n.props?.onClick)[0]

  // Reconnect 409 -> shows settings.actionFail
  assert.ok(reconnectBtn())
  reconnectBtn().props.onClick()
  await hClient.settle()
  assert.equal(actionFailAlerts().length, 1, 'reconnect 409 must show inline settings.actionFail')

  // Reconnect throw -> still shows error; retry 200 -> clears error
  reconnectMode = 'throw'
  reconnectBtn().props.onClick()
  await hClient.settle()
  assert.equal(actionFailAlerts().length, 1)

  reconnectMode = 'ok'
  reconnectBtn().props.onClick()
  await hClient.settle()
  assert.equal(actionFailAlerts().length, 0, 'successful reconnect retry must clear inline error')

  // Legacy unpair returning false -> shows settings.actionFail, no unpairDone
  assert.ok(unpairBtn())
  unpairBtn().props.onClick()
  await hClient.settle()
  await hClient.acceptConfirm()
  assert.equal(actionFailAlerts().length, 1, 'clearDeviceToken() === false must show inline settings.actionFail')
  assert.equal(hClient.textOf(hClient.getTree()).includes('settings.client.unpairDone'), false)

  // Legacy unpair throwing -> shows settings.actionFail
  clearMode = 'throw'
  unpairBtn().props.onClick()
  await hClient.settle()
  await hClient.acceptConfirm()
  assert.equal(actionFailAlerts().length, 1, 'clearDeviceToken() throw must show inline settings.actionFail')

  // Legacy unpair succeeding -> clears error and shows unpairDone
  clearMode = 'true'
  unpairBtn().props.onClick()
  await hClient.settle()
  await hClient.acceptConfirm()
  assert.equal(actionFailAlerts().length, 0, 'successful unpair retry must clear inline error')
  assert.equal(hClient.textOf(hClient.getTree()).includes('settings.client.unpairDone'), true)
  hClient.dispose()
})

test('Inline error feedback: GatewayWizard and PeerSuccess show and clear FormError for hosted ticket, web pair, desktop pair, and legacy client unpair', async (t) => {
  // Part 1: Overview hosted ticket & hosted web pair failures + retry/network-switch clear
  let peerNet = 'net-A'
  let ticketMode = 'http-500'
  let pairMode = 'http-500'
  const hOverview = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: peerNet,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: peerNet,
              routeId: `route-${peerNet}`,
              fqdn: `d-${peerNet}.example.test`,
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        if (ticketMode === 'http-500') return new Response(JSON.stringify({ ok: false }), { status: 500 })
        if (ticketMode === 'throw') throw new Error('network down')
        return new Response(JSON.stringify({
          ok: true,
          loginUrl: `https://d-${peerNet}.example.test/lan-gate/hosted/redeem?ticket=tk1`,
          expiresAt: Date.now() + 300_000,
          networkId: peerNet,
          routeId: `route-${peerNet}`,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/pair')) {
        if (pairMode === 'http-500') return new Response(JSON.stringify({ ok: false }), { status: 500 })
        if (pairMode === 'throw') throw new Error('network down')
        return new Response(JSON.stringify({ ok: true, code: '123456', expiresAt: Date.now() + 300_000 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  await hOverview.settle()
  const overviewErrors = () => hOverview.collectNodes(
    hOverview.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hOverview.textOf(n) === 'wizard.peer.actionFailed',
  )
  const clickOverviewQr = () => hOverview.collectNodes(hOverview.getTree(), (n) => n.type === 'button' && hOverview.textOf(n) === 'wizard.peer.pwaDirectQr')[0].props.onClick()
  const clickOverviewWebPair = () => hOverview.collectNodes(hOverview.getTree(), (n) => n.type === 'button' && hOverview.textOf(n) === 'wizard.peer.pwaPairCode')[0].props.onClick()

  // Hosted ticket 500 -> shows error; retry ok -> clears error
  clickOverviewQr()
  await hOverview.settle()
  assert.equal(overviewErrors().length, 1, 'overview hosted ticket 500 must show inline error')

  ticketMode = 'ok'
  clickOverviewQr()
  await hOverview.settle()
  assert.equal(overviewErrors().length, 0, 'successful hosted ticket retry must clear error')

  // Verify the hosted ticket QR modal actually opened with QR image and loginUrl, then close it
  const ticketModal = () => hOverview.collectNodes(
    hOverview.getTree(),
    (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'wizard.peer.pwaTicketTitle',
  )
  assert.equal(ticketModal().length, 1, 'successful hosted ticket retry must open the QR modal')
  const qrImgs = hOverview.collectNodes(ticketModal()[0], (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr')
  assert.equal(qrImgs.length, 1, 'opened QR modal must render QR image')
  assert.ok(String(qrImgs[0].props?.src).startsWith('data:image/png;base64,'))
  assert.ok(hOverview.textOf(ticketModal()[0]).includes('https://d-net-A.example.test/lan-gate/hosted/redeem?ticket=tk1'))
  const closeTicketBtn = hOverview.collectNodes(
    ticketModal()[0],
    (n) => n.type === 'button' && n.props?.['aria-label'] === 'wizard.card.close',
  )[0]
  assert.ok(closeTicketBtn, 'QR modal must have wizard.card.close button')
  closeTicketBtn.props.onClick()
  await hOverview.settle()
  assert.equal(ticketModal().length, 0, 'clicking wizard.card.close must close the QR modal')

  // Hosted web pair 500 -> shows error; network switch -> clears error
  clickOverviewWebPair()
  await hOverview.settle()
  assert.equal(overviewErrors().length, 1, 'hosted web pair 500 must show inline error')

  peerNet = 'net-B'
  hOverview.collectNodes(hOverview.getTree(), (n) => n.type === 'button' && hOverview.textOf(n) === 'settings.client.statusRefresh')[0].props.onClick()
  await hOverview.settle()
  assert.equal(overviewErrors().length, 0, 'network switch must clear overview hosted error')
  hOverview.dispose()

  // Part 2: End-to-end GatewayWizard -> PeerOAuthPairing -> PeerSuccess inline hosted ticket failure, retry, and expiry
  let inlineTicketMode = 'http-500'
  let inlineTicketExpiresAt = Date.now() + 300_000
  const gwInlineFetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: 'net-A',
        gatewayOrigin: 'https://self.example.test',
        peers: [],
      }), { status: 200 })
    }
    if (target.endsWith('/wizard/status')) {
      return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
    }
    if (target.endsWith('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        gateway: {
          devices: [],
          hosted: {
            enabled: true,
            ready: true,
            networkId: 'net-A',
            routeId: 'route-A',
            fqdn: 'd-neta.example.test',
          },
        },
      }), { status: 200 })
    }
    if (target.endsWith('/admin/hosted-ticket')) {
      if (inlineTicketMode === 'http-500') return new Response(JSON.stringify({ ok: false }), { status: 500 })
      return new Response(JSON.stringify({
        ok: true,
        loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=inline1',
        expiresAt: inlineTicketExpiresAt,
        networkId: 'net-A',
        routeId: 'route-A',
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
  }
  const hGwInline = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: gwInlineFetch,
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hGwInline.settle()
  hGwInline.collectNodes(hGwInline.getTree(), (n) => n.type === 'button' && hGwInline.textOf(n) === 'wizard.peer.rejoin')[0].props.onClick()
  await hGwInline.settle()

  const getOAuthProps = () => hGwInline.collectNodes(
    hGwInline.getTree(),
    (n) => typeof n.type === 'function' && n.props?.onMintHostedTicket !== undefined && n.props?.onNetworkContextChange !== undefined,
  )[0]?.props

  assert.ok(getOAuthProps(), 'expected PeerOAuthPairing rendered inside GatewayWizard modal')
  getOAuthProps().onNetworkContextChange('net-A')
  await hGwInline.settle()

  const hPeerSuccess = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: gwInlineFetch,
    render: (mod) => {
      const latest = getOAuthProps()
      return mod.PeerSuccess({
        t: (k) => k,
        status: {
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: 'net-A',
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        },
        backLabel: 'back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus: latest.hostedStatus,
        hostedStatusNetworkId: latest.hostedStatusNetworkId,
        hostedPresentation: latest.hostedPresentation,
        hostedTicket: latest.hostedTicket,
        hostedTicketBusy: latest.hostedTicketBusy,
        hostedTicketFailed: latest.hostedTicketFailed,
        onMintHostedTicket: latest.onMintHostedTicket,
      })
    },
  })
  await hPeerSuccess.settle()
  await hGwInline.settle()
  await hPeerSuccess.settle()

  const inlineErrors = () => hPeerSuccess.collectNodes(
    hPeerSuccess.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hPeerSuccess.textOf(n) === 'wizard.peer.actionFailed',
  )
  // Auto-mint returned 500 -> GatewayWizard sets inlineHostedTicketFailed -> PeerSuccess renders FormError
  assert.equal(getOAuthProps().hostedTicketFailed, true, 'GatewayWizard must pass hostedTicketFailed=true to PeerOAuthPairing')
  assert.equal(inlineErrors().length, 1, 'failed auto-mint must propagate inlineHostedTicketFailed to PeerSuccess')

  // Retry succeeds -> error clears and QR image + loginUrl render
  inlineTicketMode = 'ok'
  const retryInlineBtn = hPeerSuccess.collectNodes(hPeerSuccess.getTree(), (n) => n.type === 'button' && hPeerSuccess.textOf(n) === 'wizard.peer.success.qrMintBtn')[0]
  assert.ok(retryInlineBtn, 'expected manual QR mint retry button after failure')
  retryInlineBtn.props.onClick()
  await hGwInline.settle()
  await hPeerSuccess.settle()
  assert.equal(getOAuthProps().hostedTicketFailed, false)
  assert.equal(inlineErrors().length, 0, 'successful inline retry must clear FormError')
  assert.equal(hPeerSuccess.collectNodes(hPeerSuccess.getTree(), (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 1)
  assert.ok(hPeerSuccess.textOf(hPeerSuccess.getTree()).includes('https://d-neta.example.test/lan-gate/hosted/redeem?ticket=inline1'))

  // Expired ticket: refresh returns expired ticket -> QR disappears; subsequent failed refresh shows FormError again
  inlineTicketExpiresAt = Date.now() - 1000
  const refreshInlineBtn = hPeerSuccess.collectNodes(hPeerSuccess.getTree(), (n) => n.type === 'button' && hPeerSuccess.textOf(n) === 'wizard.peer.success.qrRefreshBtn')[0]
  assert.ok(refreshInlineBtn, 'expected refresh QR button when ticket is active')
  refreshInlineBtn.props.onClick()
  await hGwInline.settle()
  await hPeerSuccess.settle()
  assert.equal(hPeerSuccess.collectNodes(hPeerSuccess.getTree(), (n) => n.type === 'img' && n.props?.className === 'zr-wizard-qr').length, 0, 'expired inline ticket must not render QR')

  inlineTicketMode = 'http-500'
  const mintAfterExpiryBtn = hPeerSuccess.collectNodes(hPeerSuccess.getTree(), (n) => n.type === 'button' && hPeerSuccess.textOf(n) === 'wizard.peer.success.qrMintBtn')[0]
  assert.ok(mintAfterExpiryBtn, 'expected QR mint button after ticket expires')
  mintAfterExpiryBtn.props.onClick()
  await hGwInline.settle()
  await hPeerSuccess.settle()
  assert.equal(inlineErrors().length, 1, 'failed refresh after expiry must show FormError')

  hPeerSuccess.dispose()
  hGwInline.dispose()

  // Part 3: Desktop pair failure in GatewayWizard verify step
  let desktopPairMode = 'http-500'
  const hDesktop = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({
          ok: true,
          mode: 'lan',
          gatewayActualPort: 3088,
          lanAddress: '192.168.1.10',
          publicUrl: 'http://192.168.1.10:3088',
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      if (target.endsWith('/admin/pair')) {
        if (desktopPairMode === 'http-500') return new Response(JSON.stringify({ ok: false }), { status: 500 })
        return new Response(JSON.stringify({ ok: true, code: '654321', expiresAt: Date.now() + 300_000 }), { status: 200 })
      }
      if (target.endsWith('/wizard/verify')) {
        return new Response(JSON.stringify({ ok: false, reason: 'gateway-unreachable' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'host' : field === 'publicUrl' ? 'http://192.168.1.10:3088' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'host' }, base: {}, user: { role: 'host' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hDesktop.settle()
  // Open wizard directly to desktop pair verify step
  const pairDesktopBtn = hDesktop.collectNodes(hDesktop.getTree(), (n) => n.type === 'button' && hDesktop.textOf(n) === 'wizard.overview.pairDesktop')[0]
  assert.ok(pairDesktopBtn, 'expected Pair Desktop button on host overview')
  pairDesktopBtn.props.onClick()
  await hDesktop.settle()
  const genDesktopBtn = hDesktop.collectNodes(hDesktop.getTree(), (n) => n.type === 'button' && hDesktop.textOf(n) === 'wizard.desktop.generate')[0]
  assert.ok(genDesktopBtn, 'expected Generate desktop pair code button')
  genDesktopBtn.props.onClick()
  await hDesktop.settle()
  const desktopErrors = () => hDesktop.collectNodes(
    hDesktop.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hDesktop.textOf(n) === 'wizard.peer.actionFailed',
  )
  assert.equal(desktopErrors().length, 1, 'desktop pair 500 must show inline FormError')

  desktopPairMode = 'ok'
  genDesktopBtn.props.onClick()
  await hDesktop.settle()
  assert.equal(desktopErrors().length, 0, 'successful desktop pair retry must clear inline FormError')
  hDesktop.dispose()

  // Part 4: Legacy client unpair failure (clearDeviceToken false / throw) must show FormError and NOT jump to configure
  let legacyClearMode = 'false'
  const hLegacyClient = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/status')) {
        return new Response(JSON.stringify({
          state: 'offline',
          serverUrl: 'https://host.example.test',
          servers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: true } }),
        savedRoleIsClient: () => true,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'client' : field === 'clientServerUrl' ? 'https://host.example.test' : undefined),
        clearDeviceToken: async () => {
          if (legacyClearMode === 'throw') throw new Error('clear failed')
          return legacyClearMode === 'true'
        },
      },
      snapshot: () => ({ status: 'ready', value: { role: 'client', deviceToken: 'tok-legacy' }, base: {}, user: { role: 'client', deviceToken: 'tok-legacy' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'client', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: true } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hLegacyClient.settle()
  // Open wizard modal on client overview, then jump from configure to verify step
  const addServerBtn = hLegacyClient.collectNodes(
    hLegacyClient.getTree(),
    (n) => n.type === 'button' && hLegacyClient.textOf(n) === 'wizard.overview.addServer',
  )[0]
  assert.ok(addServerBtn, 'expected Add Server button on client overview')
  addServerBtn.props.onClick()
  await hLegacyClient.settle()
  const skipToStatusBtn = hLegacyClient.collectNodes(
    hLegacyClient.getTree(),
    (n) => n.type === 'button' && hLegacyClient.textOf(n) === 'wizard.client.skipToStatus',
  )[0]
  assert.ok(skipToStatusBtn, 'expected skipToStatus button on client configure step')
  skipToStatusBtn.props.onClick()
  await hLegacyClient.settle()
  const legacyUnpairBtn = () => hLegacyClient.collectNodes(
    hLegacyClient.getTree(),
    (n) => n.type === 'button' && hLegacyClient.textOf(n) === 'settings.client.unpair',
  )[0]
  assert.ok(legacyUnpairBtn(), 'expected legacy unpair button on client verify step')

  const legacyErrors = () => hLegacyClient.collectNodes(
    hLegacyClient.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hLegacyClient.textOf(n) === 'wizard.peer.actionFailed',
  )

  // clearDeviceToken() returns false -> shows error and stays on verify step (button still rendered)
  legacyUnpairBtn().props.onClick()
  await hLegacyClient.settle()
  assert.equal(legacyErrors().length, 1, 'clearDeviceToken() === false must show inline FormError in GatewayWizard')
  assert.ok(legacyUnpairBtn(), 'failed legacy unpair must NOT jump away from verify step')

  // clearDeviceToken() throws -> shows error and stays on verify step
  legacyClearMode = 'throw'
  legacyUnpairBtn().props.onClick()
  await hLegacyClient.settle()
  assert.equal(legacyErrors().length, 1, 'clearDeviceToken() throw must show inline FormError in GatewayWizard')
  assert.ok(legacyUnpairBtn(), 'throwing legacy unpair must NOT jump away from verify step')

  // clearDeviceToken() returns true -> clears error and advances to configure step
  legacyClearMode = 'true'
  legacyUnpairBtn().props.onClick()
  await hLegacyClient.settle()
  assert.equal(legacyErrors().length, 0, 'successful legacy unpair must clear inline FormError')
  assert.equal(legacyUnpairBtn(), undefined, 'successful legacy unpair must advance to configure step')
  hLegacyClient.dispose()
})

test('M1–M3 async race guards: stale responses never pollute reopened modals, switched networks, refreshed status, or switched roles', async (t) => {
  const createDeferred = () => {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }

  // --- M1a: GatewayWizard runDesktopPair pending -> close modal -> reopen -> old 500 must be ignored ---
  let desktopPairDeferred = null
  const hDesktopRace = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'lan', gatewayActualPort: 3088, lanAddress: '192.168.1.10', publicUrl: 'http://192.168.1.10:3088' }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] } }), { status: 200 })
      }
      if (target.endsWith('/admin/pair')) {
        desktopPairDeferred = createDeferred()
        return await desktopPairDeferred.promise
      }
      if (target.endsWith('/wizard/verify')) {
        return new Response(JSON.stringify({ ok: false, reason: 'gateway-unreachable' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'host' : field === 'publicUrl' ? 'http://192.168.1.10:3088' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'host' }, base: {}, user: { role: 'host' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hDesktopRace.settle()
  const openDesktopWizard = async () => {
    const btn = hDesktopRace.collectNodes(hDesktopRace.getTree(), (n) => n.type === 'button' && hDesktopRace.textOf(n) === 'wizard.overview.pairDesktop')[0]
    assert.ok(btn)
    btn.props.onClick()
    await hDesktopRace.settle()
  }
  const closeMainModal = async (h) => {
    const closeBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && n.props?.['aria-label'] === 'wizard.card.close')[0]
    assert.ok(closeBtn, 'expected modal close button')
    closeBtn.props.onClick()
    await h.settle()
  }
  await openDesktopWizard()
  hDesktopRace.collectNodes(hDesktopRace.getTree(), (n) => n.type === 'button' && hDesktopRace.textOf(n) === 'wizard.desktop.generate')[0].props.onClick()
  await hDesktopRace.settle()
  assert.ok(desktopPairDeferred, 'expected in-flight desktop pair request')
  const staleDesktopPair = desktopPairDeferred
  await closeMainModal(hDesktopRace)
  await openDesktopWizard()
  staleDesktopPair.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }))
  await hDesktopRace.settle()
  const reopenedDesktopErrors = hDesktopRace.collectNodes(
    hDesktopRace.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hDesktopRace.textOf(n) === 'wizard.peer.actionFailed',
  )
  assert.equal(reopenedDesktopErrors.length, 0, 'stale runDesktopPair 500 must not pollute reopened modal')
  const genBtnAfterReopen = hDesktopRace.collectNodes(hDesktopRace.getTree(), (n) => n.type === 'button' && hDesktopRace.textOf(n) === 'wizard.desktop.generate')[0]
  assert.ok(genBtnAfterReopen && !genBtnAfterReopen.props.disabled, 'desktop pair button must not remain stuck busy after modal reopen')
  hDesktopRace.dispose()

  // --- M1b/c/d: GatewayWizard runClientUnpair pending -> close & reopen to verify -> stale false/true/loadClientStatus must not show error or jump to configure ---
  let unpairDeferred = null
  let holdNextClientStatus = false
  let clientStatusDeferred = null
  const hUnpairRace = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/status')) {
        if (holdNextClientStatus) {
          holdNextClientStatus = false
          clientStatusDeferred = createDeferred()
          return await clientStatusDeferred.promise
        }
        return new Response(JSON.stringify({ state: 'offline', serverUrl: 'https://host.example.test', servers: [] }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: true } }),
        savedRoleIsClient: () => true,
        savedRoleIsPeer: () => false,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'client' : field === 'clientServerUrl' ? 'https://host.example.test' : undefined),
        clearDeviceToken: async () => {
          unpairDeferred = createDeferred()
          return await unpairDeferred.promise
        },
      },
      snapshot: () => ({ status: 'ready', value: { role: 'client', deviceToken: 'tok-legacy' }, base: {}, user: { role: 'client', deviceToken: 'tok-legacy' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'client', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: true } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hUnpairRace.settle()
  const openClientVerify = async () => {
    hUnpairRace.collectNodes(hUnpairRace.getTree(), (n) => n.type === 'button' && hUnpairRace.textOf(n) === 'wizard.overview.addServer')[0].props.onClick()
    await hUnpairRace.settle()
    hUnpairRace.collectNodes(hUnpairRace.getTree(), (n) => n.type === 'button' && hUnpairRace.textOf(n) === 'wizard.client.skipToStatus')[0].props.onClick()
    await hUnpairRace.settle()
  }
  const getWizardUnpairBtn = () => hUnpairRace.collectNodes(hUnpairRace.getTree(), (n) => n.type === 'button' && hUnpairRace.textOf(n) === 'settings.client.unpair')[0]
  const getWizardUnpairErrors = () => hUnpairRace.collectNodes(
    hUnpairRace.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hUnpairRace.textOf(n) === 'wizard.peer.actionFailed',
  )

  // M1b: stale false after close/reopen
  await openClientVerify()
  getWizardUnpairBtn().props.onClick()
  await hUnpairRace.settle()
  const staleUnpairFalse = unpairDeferred
  await closeMainModal(hUnpairRace)
  await openClientVerify()
  staleUnpairFalse.resolve(false)
  await hUnpairRace.settle()
  assert.equal(getWizardUnpairErrors().length, 0, 'stale runClientUnpair false must not pollute reopened modal')
  assert.ok(getWizardUnpairBtn(), 'reopened modal must stay on verify step')

  // M1c: stale true after close/reopen must NOT force step back to configure
  getWizardUnpairBtn().props.onClick()
  await hUnpairRace.settle()
  const staleUnpairTrue = unpairDeferred
  await closeMainModal(hUnpairRace)
  await openClientVerify()
  staleUnpairTrue.resolve(true)
  await hUnpairRace.settle()
  assert.ok(getWizardUnpairBtn(), 'stale runClientUnpair true must NOT force reopened modal to configure step')

  // M1d: clearDeviceToken resolves true while open, then modal closes/reopens while loadClientStatus is pending
  holdNextClientStatus = true
  getWizardUnpairBtn().props.onClick()
  await hUnpairRace.settle()
  unpairDeferred.resolve(true)
  await hUnpairRace.settle()
  assert.ok(clientStatusDeferred, 'expected pending loadClientStatus inside runClientUnpair')
  const staleLoadStatus = clientStatusDeferred
  await closeMainModal(hUnpairRace)
  await openClientVerify()
  staleLoadStatus.resolve(new Response(JSON.stringify({ state: 'offline', serverUrl: 'https://host.example.test', servers: [] }), { status: 200 }))
  await hUnpairRace.settle()
  assert.ok(getWizardUnpairBtn(), 'stale loadClientStatus after close/reopen must NOT force step back to configure')
  hUnpairRace.dispose()

  // --- M2: mintHostedWebPair cross-network 500 + old hostedTicket 500 after hostedWebPair succeeds ---
  let m2Net = 'net-A'
  let m2TicketDeferred = null
  let m2PairDeferred = null
  let m2PairMode = 'deferred'
  const hM2 = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: m2Net,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: m2Net,
              routeId: `route-${m2Net}`,
              fqdn: `d-${m2Net}.example.test`,
            },
          },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        m2TicketDeferred = createDeferred()
        return await m2TicketDeferred.promise
      }
      if (target.endsWith('/admin/pair')) {
        if (m2PairMode === 'ok') {
          return new Response(JSON.stringify({ ok: true, code: '778899', expiresAt: Date.now() + 300_000 }), { status: 200 })
        }
        m2PairDeferred = createDeferred()
        return await m2PairDeferred.promise
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hM2.settle()
  const m2Errors = () => hM2.collectNodes(
    hM2.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hM2.textOf(n) === 'wizard.peer.actionFailed',
  )
  // M2a: net-A starts mintHostedWebPair -> switches to net-B -> net-A resolves 500 -> net-B has 0 errors
  hM2.collectNodes(hM2.getTree(), (n) => n.type === 'button' && hM2.textOf(n) === 'wizard.peer.pwaPairCode')[0].props.onClick()
  await hM2.settle()
  const stalePairNetA = m2PairDeferred
  m2Net = 'net-B'
  hM2.collectNodes(hM2.getTree(), (n) => n.type === 'button' && hM2.textOf(n) === 'settings.client.statusRefresh')[0].props.onClick()
  await hM2.settle()
  stalePairNetA.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }))
  await hM2.settle()
  assert.equal(m2Errors().length, 0, 'stale net-A mintHostedWebPair 500 must not pollute net-B')

  // M2b: start QR ticket (pending) -> succeed web pair (778899) -> old QR resolves 500 -> pair code stays, 0 errors
  m2PairMode = 'ok'
  hM2.collectNodes(hM2.getTree(), (n) => n.type === 'button' && hM2.textOf(n) === 'wizard.peer.pwaDirectQr')[0].props.onClick()
  await hM2.settle()
  const staleQrReq = m2TicketDeferred
  hM2.collectNodes(hM2.getTree(), (n) => n.type === 'button' && hM2.textOf(n) === 'wizard.peer.pwaPairCode')[0].props.onClick()
  await hM2.settle()
  assert.ok(hM2.textOf(hM2.getTree()).includes('778899'), 'expected web pair code 778899')
  staleQrReq.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }))
  await hM2.settle()
  assert.ok(hM2.textOf(hM2.getTree()).includes('778899'), 'web pair code must remain visible')
  assert.equal(m2Errors().length, 0, 'stale QR failure must not write into shared error area after web pair succeeded')
  hM2.dispose()

  // --- M3a/b/c: SettingsSection runReconnect (manual refresh & role switch) and runUnpair (external token clear) ---
  let m3Role = 'client'
  let m3HasToken = true
  let m3ClientState = 'offline'
  let m3ClientStatusCalls = 0
  let m3ReconnectDeferred = null
  let m3UnpairDeferred = null
  const m3Listeners = new Set()
  const m3Scope = {
    getSnapshot: () => ({
      status: 'ready',
      value: { role: m3Role, ...(m3HasToken ? { deviceToken: 'tok-m3' } : {}) },
      base: {},
      user: { role: m3Role, ...(m3HasToken ? { deviceToken: 'tok-m3' } : {}) },
      revision: 1,
      writable: true,
    }),
    subscribe: (cb) => {
      m3Listeners.add(cb)
      return () => { m3Listeners.delete(cb) }
    },
    mutate: async () => true,
  }
  const emitM3Scope = () => {
    for (const cb of m3Listeners) cb()
  }
  const m3Form = new ZenRemoteSettingsForm(m3Scope, () => m3HasToken)
  m3Form.clearDeviceToken = async () => {
    m3UnpairDeferred = createDeferred()
    return await m3UnpairDeferred.promise
  }
  const m3Shares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: m3Role, entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }
  const hM3Client = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    confirm: () => true,
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/status')) {
        m3ClientStatusCalls += 1
        return new Response(JSON.stringify({ state: m3ClientState, serverUrl: 'https://host.example.test', servers: [] }), { status: 200 })
      }
      if (target.endsWith('/client/reconnect')) {
        m3ReconnectDeferred = createDeferred()
        return await m3ReconnectDeferred.promise
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: false, viaGateway: false, config: { values: { role: m3Role }, sources: {} } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ config: m3Form, shares: m3Shares, t: (k) => k, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })
  await hM3Client.settle()
  const m3ActionFails = () => hM3Client.collectNodes(
    hM3Client.getTree(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && hM3Client.textOf(n) === 'settings.actionFail',
  )
  const m3ReconnectBtn = () => hM3Client.collectNodes(hM3Client.getTree(), (n) => hM3Client.textOf(n) === 'settings.client.reconnect' && n.props?.onClick)[0]
  const m3RefreshBtn = () => hM3Client.collectNodes(hM3Client.getTree(), (n) => hM3Client.textOf(n) === 'settings.client.statusRefresh' && n.props?.onClick)[0]
  const m3UnpairBtn = () => hM3Client.collectNodes(hM3Client.getTree(), (n) => hM3Client.textOf(n) === 'settings.client.unpair' && n.props?.onClick)[0]

  // M3a: reconnect pending -> manual refresh shows connected -> old reconnect 409 ignored
  m3ReconnectBtn().props.onClick()
  await hM3Client.settle()
  const staleReconnect1 = m3ReconnectDeferred
  m3ClientState = 'online'
  m3RefreshBtn().props.onClick()
  await hM3Client.settle()
  staleReconnect1.resolve(new Response(JSON.stringify({ ok: false }), { status: 409 }))
  await hM3Client.settle()
  assert.equal(m3ActionFails().length, 0, 'stale reconnect 409 after manual refresh must not show settings.actionFail')

  // M3b: reconnect pending -> switch client -> host -> client -> old reconnect 500 ignored
  m3ClientState = 'offline'
  m3RefreshBtn().props.onClick()
  await hM3Client.settle()
  m3ReconnectBtn().props.onClick()
  await hM3Client.settle()
  const staleReconnect2 = m3ReconnectDeferred
  m3Role = 'host'
  emitM3Scope()
  await hM3Client.settle()
  m3Role = 'client'
  emitM3Scope()
  await hM3Client.settle()
  staleReconnect2.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }))
  await hM3Client.settle()
  assert.equal(m3ActionFails().length, 0, 'stale reconnect 500 after role round-trip must not show settings.actionFail')

  // M3c: unpair pending -> token cleared externally -> old clearDeviceToken returns false -> no residual error
  m3UnpairBtn().props.onClick()
  await hM3Client.settle()
  await hM3Client.acceptConfirm()
  const staleUnpair = m3UnpairDeferred
  m3HasToken = false
  emitM3Scope()
  await hM3Client.settle()
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.tokenSet'), false, 'token badge and unpair row must disappear once token is cleared')
  staleUnpair.resolve(false)
  await hM3Client.settle()
  assert.equal(m3ActionFails().length, 0, 'stale unpair false after token cleared must not leave settings.actionFail')

  // M3-2 path 1: runUnpair pending -> manual refresh shows connected -> old runUnpair resolves false -> no settings.actionFail
  m3HasToken = true
  m3ClientState = 'offline'
  emitM3Scope()
  m3RefreshBtn().props.onClick()
  await hM3Client.settle()
  m3UnpairBtn().props.onClick()
  await hM3Client.settle()
  await hM3Client.acceptConfirm()
  const staleUnpairAfterRefresh = m3UnpairDeferred
  m3ClientState = 'online'
  m3RefreshBtn().props.onClick()
  await hM3Client.settle()
  staleUnpairAfterRefresh.resolve(false)
  await hM3Client.settle()
  assert.equal(m3ActionFails().length, 0, 'stale unpair false after manual refresh must not show settings.actionFail')

  // M3-1 + M3-2 path 2: runReconnect pending -> normal runUnpair publishes configured:false snapshot BEFORE resolving true -> unpairDone + loadClientStatus() run, and late reconnect 409 is ignored
  m3HasToken = true
  m3ClientState = 'offline'
  emitM3Scope()
  m3RefreshBtn().props.onClick()
  await hM3Client.settle()
  assert.ok(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.statusUnreachable'), 'precondition: offline client displays unreachable status')
  m3ReconnectBtn().props.onClick()
  await hM3Client.settle()
  const staleReconnectBeforeUnpair = m3ReconnectDeferred

  m3UnpairBtn().props.onClick()
  await hM3Client.settle()
  await hM3Client.acceptConfirm()
  const realUnpairDeferred = m3UnpairDeferred
  // Host config controller publishes configured:false snapshot BEFORE clearDeviceToken() resolves true
  m3HasToken = false
  m3ClientState = 'unpaired'
  emitM3Scope()
  await hM3Client.settle()
  const statusCallsBeforeResolve = m3ClientStatusCalls
  // Now resolve clearDeviceToken() -> true
  realUnpairDeferred.resolve(true)
  await hM3Client.settle()
  assert.ok(m3ClientStatusCalls > statusCallsBeforeResolve, 'runUnpair must actively call loadClientStatus() after clearDeviceToken() resolves true')
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.tokenSet'), false, 'token badge must disappear after unpair')
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.unpairDone'), true, 'unpairDone must remain visible when configured:false snapshot precedes clearDeviceToken() true')
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.statusUnpaired'), true, 'loadClientStatus() must run after unpair to transition status from unreachable to unpaired')
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.statusUnreachable'), false, 'page must not remain stuck on unreachable after normal unpair')
  // Late reconnect 409 arriving after unpair + token clear must be ignored
  staleReconnectBeforeUnpair.resolve(new Response(JSON.stringify({ ok: false }), { status: 409 }))
  await hM3Client.settle()
  assert.equal(m3ActionFails().length, 0, 'late reconnect 409 after unpair/token clear must not show settings.actionFail')
  assert.equal(hM3Client.textOf(hM3Client.getTree()).includes('settings.client.unpairDone'), true, 'unpairDone must still be visible after stale reconnect 409 is ignored')
  hM3Client.dispose()

  // --- M3-2a: real ZenRemoteSettingsForm.clearDeviceToken() + deferred scope.mutate() ---
  // Manual refresh invalidates unpairSeqRef & resets unpairBusy, but form.saving must keep the unpair button disabled
  // and guard runUnpair until the in-flight host mutate() releases directWrite()'s write lock, after which retry works.
  let m3aHasToken = true
  let m3aClientState = 'offline'
  let m3aConfirmCalls = 0
  let m3aMutateCalls = 0
  let m3aMutateDeferred = null
  const m3aListeners = new Set()
  const m3aScope = {
    getSnapshot: () => ({
      status: 'ready',
      value: { role: 'client', ...(m3aHasToken ? { deviceToken: 'tok-m3a' } : {}) },
      base: {},
      user: { role: 'client', ...(m3aHasToken ? { deviceToken: 'tok-m3a' } : {}) },
      revision: 1,
      writable: true,
    }),
    subscribe: (cb) => {
      m3aListeners.add(cb)
      return () => { m3aListeners.delete(cb) }
    },
    mutate: async () => {
      m3aMutateCalls += 1
      m3aMutateDeferred = createDeferred()
      return await m3aMutateDeferred.promise
    },
  }
  const emitM3aScope = () => {
    for (const cb of m3aListeners) cb()
  }
  // Keep the real ZenRemoteSettingsForm.clearDeviceToken() -> directWrite() lock path intact.
  const m3aForm = new ZenRemoteSettingsForm(m3aScope, () => m3aHasToken)
  const m3aShares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: 'client', entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }
  const hM3a = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/status')) {
        return new Response(JSON.stringify({ state: m3aClientState, serverUrl: 'https://host.example.test', servers: [] }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: false, viaGateway: false, config: { values: { role: 'client' }, sources: {} } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ config: m3aForm, shares: m3aShares, t: (k) => k, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })
  await hM3a.settle()
  const m3aActionFails = () => hM3a.collectNodes(
    hM3a.getTree(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && hM3a.textOf(n) === 'settings.actionFail',
  )
  const m3aRefreshBtn = () => hM3a.collectNodes(hM3a.getTree(), (n) => hM3a.textOf(n) === 'settings.client.statusRefresh' && n.props?.onClick)[0]
  const m3aUnpairBtn = () => hM3a.collectNodes(
    hM3a.getTree(),
    (n) => (hM3a.textOf(n) === 'settings.client.unpair' || hM3a.textOf(n) === 'settings.client.unpairBusy') && n.props?.onClick,
  )[0]

  // 1) Start unpair: host scope.mutate() is now pending and form.saving === true.
  m3aUnpairBtn().props.onClick()
  await hM3a.settle()
  assert.ok(hM3a.getConfirmTree(), 'clicking unpair opens in-app ConfirmDialog')
  m3aConfirmCalls += 1
  await hM3a.acceptConfirm()
  assert.equal(m3aConfirmCalls, 1)
  assert.equal(m3aMutateCalls, 1)
  assert.equal(m3aForm.getSnapshot().saving, true, 'real directWrite() must hold form.saving while scope.mutate() is pending')
  assert.equal(m3aUnpairBtn().props.disabled, true, 'unpair button must be disabled while unpair is in-flight')
  const firstMutate = m3aMutateDeferred

  // 2) Manual refresh resets unpairBusy and invalidates unpairSeqRef, but form.saving is still true.
  m3aClientState = 'online'
  m3aRefreshBtn().props.onClick()
  await hM3a.settle()
  assert.equal(m3aForm.getSnapshot().saving, true, 'manual refresh must not clear host write lock')
  assert.equal(m3aUnpairBtn().props.disabled, true, 'unpair button must remain disabled after manual refresh while form.saving is true')
  // Even a direct onClick invocation must be ignored by runUnpair without confirming or triggering settings.actionFail.
  m3aUnpairBtn().props.onClick()
  await hM3a.settle()
  assert.equal(hM3a.getConfirmTree(), null, 'runUnpair must ignore clicks without opening ConfirmDialog while form.saving is true')
  assert.equal(m3aConfirmCalls, 1, 'runUnpair must ignore clicks while form.saving is true')
  assert.equal(m3aMutateCalls, 1, 'runUnpair must not re-enter clearDeviceToken() while directWrite() lock is held')
  assert.equal(m3aActionFails().length, 0, 'manual refresh during in-flight mutate() must not allow duplicate confirm to trigger settings.actionFail')

  // 3) First host mutate() finishes with failure -> stale unpair is ignored, write lock releases, and button re-enables for retry.
  firstMutate.resolve(false)
  await hM3a.settle()
  assert.equal(m3aForm.getSnapshot().saving, false, 'form.saving must return to false once scope.mutate() settles')
  assert.equal(m3aActionFails().length, 0, 'invalidated first unpair failure after manual refresh must not show settings.actionFail')
  assert.equal(m3aUnpairBtn().props.disabled, false, 'unpair button must re-enable for retry once failed write settles')

  // 4) Retry unpair succeeds with real controller ordering (configured:false snapshot before mutate resolves true).
  m3aUnpairBtn().props.onClick()
  await hM3a.settle()
  assert.ok(hM3a.getConfirmTree(), 'retrying unpair opens in-app ConfirmDialog again')
  m3aConfirmCalls += 1
  await hM3a.acceptConfirm()
  assert.equal(m3aConfirmCalls, 2)
  assert.equal(m3aMutateCalls, 2)
  const retryMutate = m3aMutateDeferred
  m3aHasToken = false
  m3aClientState = 'unpaired'
  emitM3aScope()
  await hM3a.settle()
  retryMutate.resolve(true)
  await hM3a.settle()
  assert.equal(m3aForm.getSnapshot().saving, false)
  assert.equal(m3aActionFails().length, 0, 'successful retry after failed write must not show settings.actionFail')
  assert.equal(hM3a.textOf(hM3a.getTree()).includes('settings.client.unpairDone'), true, 'successful retry must display unpairDone')
  assert.equal(hM3a.textOf(hM3a.getTree()).includes('settings.client.statusUnpaired'), true, 'successful retry must refresh client status to unpaired')
  hM3a.dispose()

  // --- M3d: SettingsSection hosted ticket pending in peer -> switch to host with identical network/route/readyUrl -> old 500 ignored ---
  let m3dRole = 'peer'
  let m3dTicketDeferred = null
  const m3dListeners = new Set()
  const m3dScope = {
    getSnapshot: () => ({
      status: 'ready',
      value: { role: m3dRole },
      base: {},
      user: { role: m3dRole },
      revision: 1,
      writable: true,
    }),
    subscribe: (cb) => {
      m3dListeners.add(cb)
      return () => { m3dListeners.delete(cb) }
    },
    mutate: async () => true,
  }
  const m3dForm = new ZenRemoteSettingsForm(m3dScope)
  const m3dShares = { subscribe: () => () => {}, getSnapshot: () => ({ ready: true, role: m3dRole, entries: [] }), unshare: async () => ({ ok: true }), unshareAll: async () => ({ ok: true }) }
  const hM3d = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: 'net-same',
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: 'net-same',
              routeId: 'route-same',
              fqdn: 'd-same.example.test',
            },
          },
          config: { values: { role: m3dRole }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        m3dTicketDeferred = createDeferred()
        return await m3dTicketDeferred.promise
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({ config: m3dForm, shares: m3dShares, t: (k) => k, runtime: { status: 'ready', writable: true }, view: 'full' })
      return rootEl.type(rootEl.props)
    },
  })
  await hM3d.settle()
  const m3dHostedCard = () => hM3d.collectNodes(hM3d.getTree(), (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready')[0]
  hM3d.collectNodes(m3dHostedCard(), (n) => hM3d.textOf(n) === 'wizard.peer.pwaDirectQr' && n.props?.onClick)[0].props.onClick()
  await hM3d.settle()
  const stalePeerTicket = m3dTicketDeferred
  m3dRole = 'host'
  for (const cb of m3dListeners) cb()
  await hM3d.settle()
  stalePeerTicket.resolve(new Response(JSON.stringify({ ok: false }), { status: 500 }))
  await hM3d.settle()
  const hostHostedAlerts = hM3d.collectNodes(
    m3dHostedCard(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && hM3d.textOf(n) === 'wizard.peer.actionFailed',
  )
  assert.equal(hostHostedAlerts.length, 0, 'stale peer hosted ticket 500 must not pollute host view even with same network/route/readyUrl')
  hM3d.dispose()
})

test('PeerOAuthPairing device-code copy uses execCommand fallback when navigator.clipboard is unavailable', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedHTMLElement = globalThis.HTMLElement
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const copyTimers = []
  let nextTimerId = 10_000
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 1500) {
      const id = nextTimerId++
      copyTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const entry = copyTimers.find((item) => item.id === id)
    if (entry) {
      entry.cleared = true
      return
    }
    savedClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
    if (savedHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = savedHTMLElement
  })

  let started = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: 'ABCD-1234',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  class MockHTMLElement {}
  globalThis.HTMLElement = MockHTMLElement
  Object.defineProperty(globalThis, 'navigator', { value: { clipboard: undefined }, configurable: true, writable: true })

  let copiedValue = ''
  let execCalls = 0
  let appendedTextarea = null
  const bodyNode = {
    appendChild(el) {
      el.parentNode = bodyNode
      appendedTextarea = el
    },
    removeChild(el) {
      if (el.parentNode === bodyNode) el.parentNode = null
    },
  }
  globalThis.document.body = bodyNode
  globalThis.document.activeElement = null
  globalThis.document.createElement = () => ({
    value: '',
    style: {},
    parentNode: null,
    setAttribute() {},
    focus() {},
    select() {},
    setSelectionRange() {},
  })
  globalThis.document.execCommand = (cmd) => {
    execCalls += 1
    assert.equal(cmd, 'copy')
    copiedValue = appendedTextarea?.value ?? ''
    return true
  }

  await h.settle()
  const deviceBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  assert.ok(deviceBtn, 'device code button is rendered')
  deviceBtn.props.onClick()
  await h.settle()

  const copyBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  assert.ok(copyBtn, 'copy code button is rendered in authorize stage')
  assert.equal(h.textOf(copyBtn), zh['wizard.peer.pairing.copyCode'])

  copyBtn.props.onClick()
  await h.settle()

  assert.equal(execCalls, 1, 'fallback document.execCommand("copy") was invoked')
  assert.equal(copiedValue, 'ABCD-1234', 'fallback textarea received userCode')
  assert.equal(appendedTextarea?.parentNode, null, 'offscreen textarea is removed after copy')

  const copyBtnAfter = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  assert.equal(h.textOf(copyBtnAfter), zh['wizard.peer.pairing.copiedCode'])
  const errorNotices = h.collectNodes(h.getTree(), (n) => n.type === 'p' && n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error')
  assert.equal(errorNotices.length, 0, 'no error notice when fallback copy succeeds')

  assert.equal(copyTimers.length, 1)
  copyTimers[0].fn()
  await h.settle()
  const copyBtnReset = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  assert.equal(h.textOf(copyBtnReset), zh['wizard.peer.pairing.copyCode'], 'button label resets after 1500ms')
  h.dispose()
})

test('PeerOAuthPairing device-code copy shows inline error notice when both native clipboard and execCommand fail', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedHTMLElement = globalThis.HTMLElement
  t.after(() => {
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
    if (savedHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = savedHTMLElement
  })

  let started = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: 'WXYZ-9876',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  class MockHTMLElement {}
  globalThis.HTMLElement = MockHTMLElement
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: async () => { throw new Error('clipboard denied') },
      },
    },
    configurable: true,
    writable: true,
  })

  let allowExecCopy = false
  const bodyNode = {
    appendChild(el) { el.parentNode = bodyNode },
    removeChild(el) { if (el.parentNode === bodyNode) el.parentNode = null },
  }
  globalThis.document.body = bodyNode
  globalThis.document.activeElement = null
  globalThis.document.createElement = () => ({
    value: '',
    style: {},
    parentNode: null,
    setAttribute() {},
    focus() {},
    select() {},
    setSelectionRange() {},
  })
  globalThis.document.execCommand = () => allowExecCopy

  await h.settle()
  const deviceBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  deviceBtn.props.onClick()
  await h.settle()

  const copyBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  copyBtn.props.onClick()
  await h.settle()

  const copyBtnAfterFail = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  assert.equal(h.textOf(copyBtnAfterFail), zh['wizard.peer.pairing.copyCode'], 'failed copy does not falsely show copied label')
  const errorNotices = h.collectNodes(
    h.getTree(),
    (n) => n.type === 'p' && n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && n.props?.role === 'alert',
  )
  assert.equal(errorNotices.length, 1, 'inline copy failure notice is rendered')
  assert.equal(h.textOf(errorNotices[0]), zh['wizard.peer.pairing.copyCodeFailed'])

  allowExecCopy = true
  copyBtnAfterFail.props.onClick()
  await h.settle()
  const copyBtnAfterRetry = h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  assert.equal(h.textOf(copyBtnAfterRetry), zh['wizard.peer.pairing.copiedCode'])
  const remainingErrors = h.collectNodes(
    h.getTree(),
    (n) => n.type === 'p' && n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error',
  )
  assert.equal(remainingErrors.length, 0, 'error notice clears once copy succeeds')
  h.dispose()
})

test('PeerOAuthPairing clears copy reset timer and resets prior copied state when a repeated click stays pending', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const copyTimers = []
  let nextTimerId = 20_000
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 1500) {
      const id = nextTimerId++
      copyTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const entry = copyTimers.find((item) => item.id === id)
    if (entry) {
      entry.cleared = true
      return
    }
    savedClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
  })

  let pendingWrite = null
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: () => {
          if (pendingWrite !== null) return pendingWrite.promise
          return Promise.resolve()
        },
      },
    },
    configurable: true,
    writable: true,
  })

  let started = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: 'TIMER-0001',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  await h.settle()
  const deviceBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  deviceBtn.props.onClick()
  await h.settle()

  const getCopyBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]

  getCopyBtn().props.onClick()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'])
  assert.equal(copyTimers.length, 1, 'first click schedules 1500ms reset timer')
  assert.equal(copyTimers[0].cleared, false)

  // Click again within 1500ms while the second native clipboard request stays pending.
  let resolveSecond
  pendingWrite = { promise: new Promise((resolve) => { resolveSecond = resolve }) }
  getCopyBtn().props.onClick()
  await h.settle()
  assert.equal(copyTimers[0].cleared, true, 'repeated click clears previous reset timer immediately')
  assert.equal(copyTimers.length, 1, 'pending second click does not schedule a timer yet')
  assert.equal(
    h.textOf(getCopyBtn()),
    zh['wizard.peer.pairing.copyCode'],
    'prior copied state is synchronously cleared while second copy is still pending',
  )

  resolveSecond()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'])
  assert.equal(copyTimers.length, 2, 'second click schedules a fresh 1500ms timer after succeeding')
  assert.equal(copyTimers[1].cleared, false)

  copyTimers[1].fn()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copyCode'], 'second timer resets copied label')
  h.dispose()
})

test('PeerOAuthPairing ignores out-of-order stale copy completions and skips stale execCommand fallback', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedHTMLElement = globalThis.HTMLElement
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const copyTimers = []
  let nextTimerId = 21_000
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 1500) {
      const id = nextTimerId++
      copyTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const entry = copyTimers.find((item) => item.id === id)
    if (entry) {
      entry.cleared = true
      return
    }
    savedClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
    if (savedHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = savedHTMLElement
  })

  const deferredWrites = []
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: () => {
          let resolve
          let reject
          const promise = new Promise((res, rej) => {
            resolve = res
            reject = rej
          })
          deferredWrites.push({ resolve, reject })
          return promise
        },
      },
    },
    configurable: true,
    writable: true,
  })

  let started = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: 'RACE-0001',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  class MockHTMLElement {}
  globalThis.HTMLElement = MockHTMLElement
  let execCalls = 0
  let createElementCalls = 0
  let allowExecCopy = false
  const bodyNode = {
    appendChild(el) { el.parentNode = bodyNode },
    removeChild(el) { if (el.parentNode === bodyNode) el.parentNode = null },
  }
  globalThis.document.body = bodyNode
  globalThis.document.activeElement = null
  globalThis.document.createElement = () => {
    createElementCalls += 1
    return {
      value: '',
      style: {},
      parentNode: null,
      setAttribute() {},
      focus() {},
      select() {},
      setSelectionRange() {},
    }
  }
  globalThis.document.execCommand = () => {
    execCalls += 1
    return allowExecCopy
  }

  await h.settle()
  const deviceBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  deviceBtn.props.onClick()
  await h.settle()

  const getCopyBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  const getErrorNotices = () => h.collectNodes(
    h.getTree(),
    (n) => n.type === 'p' && n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && n.props?.role === 'alert',
  )

  // Pair 1: attempt #1 and #2 both pending; #2 succeeds first, then #1 rejects late.
  getCopyBtn().props.onClick()
  getCopyBtn().props.onClick()
  assert.equal(deferredWrites.length, 2)

  deferredWrites[1].resolve()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'])
  assert.equal(getErrorNotices().length, 0)
  assert.equal(copyTimers.length, 1)

  deferredWrites[0].reject(new Error('stale write rejected'))
  await h.settle()
  assert.equal(execCalls, 0, 'stale rejected attempt does not invoke execCommand fallback')
  assert.equal(createElementCalls, 0, 'stale rejected attempt does not touch DOM')
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'], 'stale rejection does not overwrite newer success')
  assert.equal(getErrorNotices().length, 0, 'stale rejection does not render error notice')

  // Pair 2: attempt #3 and #4 both pending; #4 fails (native + fallback), then #3 resolves late.
  getCopyBtn().props.onClick()
  getCopyBtn().props.onClick()
  assert.equal(deferredWrites.length, 4)

  deferredWrites[3].reject(new Error('latest write denied'))
  await h.settle()
  assert.equal(execCalls, 1, 'latest attempt falls back to execCommand')
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copyCode'])
  assert.equal(getErrorNotices().length, 1, 'latest failure displays inline alert')
  assert.equal(copyTimers.length, 1)

  deferredWrites[2].resolve()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copyCode'], 'stale success does not overwrite newer failure')
  assert.equal(getErrorNotices().length, 1, 'stale success does not clear newer error notice')
  assert.equal(copyTimers.length, 1, 'stale success does not schedule a new reset timer')
  h.dispose()
})

test('PeerOAuthPairing clears active copy reset timer on cancel and on direct unmount', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const copyTimers = []
  let nextTimerId = 22_000
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 1500) {
      const id = nextTimerId++
      copyTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const entry = copyTimers.find((item) => item.id === id)
    if (entry) {
      entry.cleared = true
      return
    }
    savedClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
  })

  Object.defineProperty(globalThis, 'navigator', {
    value: { clipboard: { writeText: async () => {} } },
    configurable: true,
    writable: true,
  })

  let started = false
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: 'UNMT-0001',
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      if (body.action === 'cancel') {
        started = false
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active: true,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  await h.settle()
  const getDeviceBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  const getCopyBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  const getCancelBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.cancel'])[0]

  // Part 1: cancelling while a 1500ms timer is active clears that timer.
  getDeviceBtn().props.onClick()
  await h.settle()
  getCopyBtn().props.onClick()
  await h.settle()
  assert.equal(copyTimers.length, 1)
  assert.equal(copyTimers[0].cleared, false)

  getCancelBtn().props.onClick()
  await h.settle()
  assert.equal(copyTimers[0].cleared, true, 'cancelling pairing clears active 1500ms copy timer')

  // Part 2: unmounting directly while a 1500ms timer is active clears that timer.
  getDeviceBtn().props.onClick()
  await h.settle()
  getCopyBtn().props.onClick()
  await h.settle()
  assert.equal(copyTimers.length, 2)
  assert.equal(copyTimers[1].cleared, false, 'second timer is active right before unmount')

  h.dispose()
  assert.equal(copyTimers[1].cleared, true, 'direct unmount clears active 1500ms copy timer')
})

test('PeerOAuthPairing skips execCommand fallback when stale copy rejects after code change, deactivation, or unmount', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedHTMLElement = globalThis.HTMLElement
  const savedDocument = globalThis.document
  const savedSetTimeout = globalThis.setTimeout
  const savedClearTimeout = globalThis.clearTimeout
  const copyTimers = []
  let nextTimerId = 23_000
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 1500) {
      const id = nextTimerId++
      copyTimers.push({ id, fn, ms, cleared: false })
      return id
    }
    return savedSetTimeout(fn, ms, ...args)
  }
  globalThis.clearTimeout = (id) => {
    const entry = copyTimers.find((item) => item.id === id)
    if (entry) {
      entry.cleared = true
      return
    }
    savedClearTimeout(id)
  }
  t.after(() => {
    globalThis.setTimeout = savedSetTimeout
    globalThis.clearTimeout = savedClearTimeout
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
    if (savedHTMLElement === undefined) delete globalThis.HTMLElement
    else globalThis.HTMLElement = savedHTMLElement
    if (savedDocument === undefined) delete globalThis.document
    else globalThis.document = savedDocument
  })

  const pendingByCode = new Map()
  let deferNextWrite = true
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: (text) => {
          if (!deferNextWrite) return Promise.resolve()
          let resolve
          let reject
          const promise = new Promise((res, rej) => {
            resolve = res
            reject = rej
          })
          pendingByCode.set(text, { resolve, reject })
          return promise
        },
      },
    },
    configurable: true,
    writable: true,
  })

  let started = false
  let active = true
  let codeSeq = 0
  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (_url, init) => {
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
      if (body.action === 'status') {
        return new Response(JSON.stringify({ ok: true, state: started ? 'pending' : 'idle', expiresAt: Date.now() + 60_000 }), { status: 200 })
      }
      if (body.action === 'start') {
        started = true
        codeSeq += 1
        return new Response(JSON.stringify({
          ok: true,
          authorizationUrl: 'https://gateway.example.net/device',
          userCode: `CODE-${codeSeq}`,
          expiresAt: Date.now() + 60_000,
        }), { status: 200 })
      }
      if (body.action === 'cancel') {
        started = false
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      active,
      selectedRole: true,
      t: (k) => zh[k] ?? k,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
    }),
  })

  class MockHTMLElement {}
  globalThis.HTMLElement = MockHTMLElement
  let execCalls = 0
  let createElementCalls = 0
  const execCopiedValues = []
  let lastTextarea = null
  const bodyNode = {
    appendChild(el) {
      el.parentNode = bodyNode
      lastTextarea = el
    },
    removeChild(el) {
      if (el.parentNode === bodyNode) el.parentNode = null
    },
  }
  const installFallbackDom = (doc) => {
    doc.body = bodyNode
    doc.activeElement = null
    doc.createElement = () => {
      createElementCalls += 1
      return {
        value: '',
        style: {},
        parentNode: null,
        setAttribute() {},
        focus() {},
        select() {},
        setSelectionRange() {},
      }
    }
    doc.execCommand = () => {
      execCalls += 1
      execCopiedValues.push(lastTextarea?.value ?? '')
      return true
    }
  }
  installFallbackDom(globalThis.document)

  await h.settle()
  const getDeviceBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.device'])[0]
  const getCopyBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && String(n.props?.className).includes('zr-wizard-linkBtn'))[0]
  const getCancelBtn = () => h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['wizard.peer.pairing.cancel'])[0]

  // Subcase 1: CODE-1 pending -> cancel & re-authorize -> CODE-2 copied -> CODE-1 rejects late.
  getDeviceBtn().props.onClick()
  await h.settle()
  deferNextWrite = true
  getCopyBtn().props.onClick()
  assert.ok(pendingByCode.has('CODE-1'))

  getCancelBtn().props.onClick()
  await h.settle()
  getDeviceBtn().props.onClick()
  await h.settle()
  deferNextWrite = false
  getCopyBtn().props.onClick()
  await h.settle()
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'])

  pendingByCode.get('CODE-1').reject(new Error('late CODE-1 failure'))
  await h.settle()
  assert.equal(execCalls, 0, 'stale CODE-1 rejection must not run execCommand fallback over CODE-2')
  assert.equal(createElementCalls, 0, 'stale CODE-1 rejection must not create fallback textarea')
  assert.deepEqual(execCopiedValues, [])
  assert.equal(h.textOf(getCopyBtn()), zh['wizard.peer.pairing.copiedCode'])

  // Subcase 2: CODE-2 pending -> deactivate (active = false) -> CODE-2 rejects late.
  deferNextWrite = true
  getCopyBtn().props.onClick()
  assert.ok(pendingByCode.has('CODE-2'))

  active = false
  await h.settle()
  pendingByCode.get('CODE-2').reject(new Error('late deactivation failure'))
  await h.settle()
  assert.equal(execCalls, 0, 'stale rejection after deactivation must not run execCommand fallback')
  assert.equal(createElementCalls, 0, 'stale rejection after deactivation must not touch DOM')

  // Subcase 3: CODE-3 pending -> unmount while document remains intact -> CODE-3 rejects late.
  active = true
  started = false
  await h.settle()
  getDeviceBtn().props.onClick()
  await h.settle()
  deferNextWrite = true
  getCopyBtn().props.onClick()
  assert.ok(pendingByCode.has('CODE-3'))

  const timersBeforeUnmount = copyTimers.length
  const liveDocumentAfterUnmount = {}
  installFallbackDom(liveDocumentAfterUnmount)
  h.dispose()
  globalThis.document = liveDocumentAfterUnmount

  pendingByCode.get('CODE-3').reject(new Error('late unmount failure'))
  await Promise.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  await Promise.resolve()
  assert.equal(execCalls, 0, 'stale rejection after unmount must not run execCommand fallback even when document remains')
  assert.equal(createElementCalls, 0, 'stale rejection after unmount must not create DOM elements')
  assert.equal(copyTimers.length, timersBeforeUnmount, 'stale rejection after unmount must not schedule timers')
})

test('Clipboard copy failure feedback: WizardCard, PeerSuccess, and GatewayWizard render visible error notices and clear on retry', async (t) => {
  const savedNavigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedSecureDesc = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
  let clipboardShouldSucceed = false
  Object.defineProperty(globalThis, 'isSecureContext', {
    value: true,
    configurable: true,
    writable: true,
  })
  const createDeferred = () => {
    let resolve
    let reject
    const promise = new Promise((res, rej) => {
      resolve = res
      reject = rej
    })
    return { promise, resolve, reject }
  }
  let clipboardHandler = async () => {
    if (!clipboardShouldSucceed) throw new Error('clipboard denied')
  }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: (text) => clipboardHandler(text),
      },
    },
    configurable: true,
    writable: true,
  })
  t.after(() => {
    if (savedNavigatorDesc) Object.defineProperty(globalThis, 'navigator', savedNavigatorDesc)
    else delete globalThis.navigator
    if (savedSecureDesc) Object.defineProperty(globalThis, 'isSecureContext', savedSecureDesc)
    else delete globalThis.isSecureContext
  })

  let execCommandCalls = 0
  const installFallbackDeny = () => {
    const doc = globalThis.document
    doc.body = { appendChild(n) { return n }, removeChild(n) { return n } }
    doc.activeElement = null
    doc.querySelectorAll = () => []
    doc.createElement = (tag) => {
      if (tag === 'textarea') {
        return {
          value: '',
          readOnly: false,
          style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
          setAttribute() {},
          focus() {},
          select() {},
          setSelectionRange() {},
        }
      }
      return { style: {}, setAttribute() {} }
    }
    doc.execCommand = (cmd) => {
      if (cmd === 'copy') execCommandCalls += 1
      return false
    }
  }

  // 1. WizardCard (runtime): failure runs execCommand fallback, displays error notice, retry clears it, changing copyText resets it.
  let currentCopyText = 'server { listen 443; }'
  const hCard = createComponentHarness(t, {
    entry: './client/wizard/WizardCard.js',
    render(mod) {
      return mod.WizardCard({
        title: 'Reverse Proxy',
        children: 'snippet',
        copyText: currentCopyText,
        copyLabel: zh['wizard.card.copy'],
        copiedLabel: zh['wizard.card.copied'],
        copyFailedLabel: zh['wizard.card.copyFailed'],
        closeLabel: zh['wizard.card.close'],
        onClose() {},
      })
    },
  })
  installFallbackDeny()
  await hCard.settle()
  const cardCopyBtn = () => hCard.collectNodes(
    hCard.getTree(),
    (n) => n.type === 'button' && (hCard.textOf(n) === zh['wizard.card.copy'] || hCard.textOf(n) === zh['wizard.card.copied']),
  )[0]
  const cardErrorNotices = () => hCard.collectNodes(
    hCard.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hCard.textOf(n) === zh['wizard.card.copyFailed'],
  )

  assert.equal(cardErrorNotices().length, 0)
  const execBeforeCard = execCommandCalls
  cardCopyBtn().props.onClick()
  await hCard.settle()
  assert.equal(execCommandCalls, execBeforeCard + 1, 'WizardCard failure actually executes execCommand fallback')
  assert.equal(cardErrorNotices().length, 1, 'WizardCard renders visible error notice when copy fails')
  assert.equal(hCard.textOf(cardCopyBtn()), zh['wizard.card.copy'])

  // Switching snippet text (e.g. nginx -> caddy tab) clears stale failure notice.
  currentCopyText = 'example.com { reverse_proxy 127.0.0.1:3080 }'
  await hCard.settle()
  assert.equal(cardErrorNotices().length, 0, 'WizardCard clears failure notice when copyText changes')

  // Failing again then retrying with clipboard succeeding clears error and shows copied label.
  cardCopyBtn().props.onClick()
  await hCard.settle()
  assert.equal(cardErrorNotices().length, 1)
  clipboardShouldSucceed = true
  cardCopyBtn().props.onClick()
  await hCard.settle()
  assert.equal(cardErrorNotices().length, 0, 'WizardCard clears error notice after successful retry')
  assert.equal(hCard.textOf(cardCopyBtn()), zh['wizard.card.copied'])
  hCard.dispose()

  // 2. ProxyCard (runtime, M7): copy failure selects <pre class="zr-wizard-cardCode">, and stale failure after tab switch does not select new tab.
  {
    const {
      createHookRuntime,
      findAll,
      loadClientModule,
      makeJsxRuntime,
      textOf: harnessTextOf,
    } = await import('./helpers/client-bundle-harness.mjs')
    clipboardShouldSucceed = false
    let removeRangeCalls = 0
    const selectedNodes = []
    let addedRanges = 0
    const proxyCodeNode = { tagName: 'PRE', isConnected: true }
    const savedWindowDesc = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const savedDocDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    const proxyDoc = {
      body: { appendChild(n) { return n }, removeChild(n) { return n } },
      activeElement: null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      createElement(tag) {
        if (tag === 'textarea') {
          return {
            value: '',
            readOnly: false,
            style: { position: '', top: '', left: '', opacity: '', pointerEvents: '' },
            setAttribute() {},
            focus() {},
            select() {},
            setSelectionRange() {},
          }
        }
        return { style: {}, setAttribute() {} }
      },
      createRange() {
        return {
          node: null,
          selectNodeContents(node) { this.node = node },
        }
      },
      execCommand(cmd) {
        if (cmd === 'copy') execCommandCalls += 1
        return false
      },
    }
    const proxyWin = {
      getSelection: () => ({
        removeAllRanges() { removeRangeCalls += 1 },
        addRange(range) { addedRanges += 1; selectedNodes.push(range.node) },
      }),
      setTimeout: (...args) => globalThis.setTimeout(...args),
      clearTimeout: (id) => globalThis.clearTimeout(id),
      addEventListener() {},
      removeEventListener() {},
    }
    Object.defineProperty(globalThis, 'window', { value: proxyWin, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'document', { value: proxyDoc, configurable: true, writable: true })
    const proxyRuntime = createHookRuntime({ expand: new Set(['WizardCard', 'ModalDialog', 'TabList', 'TabPanel']) })
    try {
      const proxyMod = loadClientModule('./client/wizard/cards/ProxyCard.js', {
        react: proxyRuntime.react,
        'react/jsx-runtime': makeJsxRuntime(),
      }, proxyWin)
      let proxyTree = null
      const renderProxy = () => {
        proxyTree = proxyRuntime.render(proxyMod.ProxyCard, {
          t: (k) => zh[k] ?? k,
          domain: 'remote.example.test',
          upstreamPort: 3080,
          onCheck() {},
          onClose() {},
        })
        const pre = findAll(proxyTree, (n) => n.type === 'pre' && n.props?.className === 'zr-wizard-cardCode')[0]
        if (pre?.props?.ref) pre.props.ref.current = proxyCodeNode
        return proxyTree
      }
      await proxyRuntime.settle(renderProxy, 6)
      const proxyCopyBtn = () => findAll(
        proxyTree,
        (n) => n.type === 'button' && (harnessTextOf(n) === zh['wizard.card.copy'] || harnessTextOf(n) === zh['wizard.card.copied']),
      )[0]
      const proxyErrorNotices = () => findAll(
        proxyTree,
        (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && harnessTextOf(n) === zh['wizard.card.copyFailed'],
      )
      assert.ok(proxyCopyBtn(), 'ProxyCard renders Copy button via WizardCard')
      proxyCopyBtn().props.onClick()
      await proxyRuntime.settle(renderProxy, 6)
      assert.equal(proxyErrorNotices().length, 1, 'ProxyCard renders error notice on copy failure')
      assert.equal(removeRangeCalls, 1)
      assert.equal(addedRanges, 1, 'ProxyCard selects code block via selection.addRange on copy failure')
      assert.equal(selectedNodes[0], proxyCodeNode)

      // Stale request from nginx tab resolving after switching to caddy must NOT select caddy code block or set error.
      const pendingProxyCopy = createDeferred()
      clipboardHandler = () => pendingProxyCopy.promise
      proxyCopyBtn().props.onClick()
      const caddyTab = findAll(proxyTree, (n) => n.type === 'button' && harnessTextOf(n) === 'caddy')[0]
      assert.ok(caddyTab)
      caddyTab.props.onClick()
      await proxyRuntime.settle(renderProxy, 6)
      const addedBeforeStale = addedRanges
      const execBeforeStale = execCommandCalls
      pendingProxyCopy.reject(new Error('stale nginx copy failed'))
      await proxyRuntime.settle(renderProxy, 6)
      assert.equal(execCommandCalls, execBeforeStale, 'stale ProxyCard attempt after tab switch aborts execCommand fallback')
      assert.equal(addedRanges, addedBeforeStale, 'stale ProxyCard attempt after tab switch must not select new tab code')
      assert.equal(proxyErrorNotices().length, 0, 'switching ProxyCard tab clears error notice')
    } finally {
      proxyRuntime.cleanup()
      clipboardHandler = async () => {
        if (!clipboardShouldSucceed) throw new Error('clipboard denied')
      }
      if (savedWindowDesc) Object.defineProperty(globalThis, 'window', savedWindowDesc)
      else delete globalThis.window
      if (savedDocDesc) Object.defineProperty(globalThis, 'document', savedDocDesc)
      else delete globalThis.document
    }
  }

  // 3. PeerSuccess (runtime, M4): ticketCopy & urlCopy error/retry, plus urlCopy error clears when hidden by activeTicket and ticket later expires.
  clipboardShouldSucceed = false
  let currentTicket = {
    loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=t1',
    qrDataUrl: null,
    expiresAt: Date.now() + 60_000,
    readyUrl: 'https://d-neta.example.test',
    networkId: 'net-1',
    routeId: 'route-1',
  }
  const hSuccess = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    render(mod) {
      return mod.PeerSuccess({
        t: (key) => zh[key] ?? key,
        status: {
          configured: true,
          nodeId: 'n1',
          networkId: 'net-1',
          networkName: 'MyNet',
          gatewayState: 'authorized',
          peers: [],
          relayEdgeProbes: [],
        },
        hostedStatus: { enabled: true, routeId: 'route-1' },
        hostedStatusNetworkId: 'net-1',
        hostedPresentation: { readyUrl: 'https://d-neta.example.test' },
        hostedTicket: currentTicket,
        hostedTicketBusy: false,
        hostedTicketFailed: false,
      })
    },
  })
  installFallbackDeny()
  await hSuccess.settle()
  const successErrorNotices = () => hSuccess.collectNodes(
    hSuccess.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hSuccess.textOf(n) === zh['wizard.card.copyFailed'],
  )
  const ticketCopyBtn = () => hSuccess.collectNodes(
    hSuccess.getTree(),
    (n) => n.type === 'button' && (hSuccess.textOf(n) === zh['wizard.peer.pwaTicketCopy'] || hSuccess.textOf(n) === zh['wizard.card.copied']),
  )[0]
  ticketCopyBtn().props.onClick()
  await hSuccess.settle()
  assert.equal(successErrorNotices().length, 1, 'PeerSuccess renders error notice when ticketCopy fails')

  clipboardShouldSucceed = true
  ticketCopyBtn().props.onClick()
  await hSuccess.settle()
  assert.equal(successErrorNotices().length, 0, 'PeerSuccess clears error notice when ticketCopy succeeds on retry')
  assert.equal(hSuccess.textOf(ticketCopyBtn()), zh['wizard.card.copied'])

  // Fallback URL branch (no activeTicket): urlCopy fails -> ticket arrives (hiding URL branch) -> ticket expires -> URL branch must NOT reshow stale error (M4).
  clipboardShouldSucceed = false
  currentTicket = null
  await hSuccess.settle()
  const urlCopyBtn = () => hSuccess.collectNodes(
    hSuccess.getTree(),
    (n) => n.type === 'button' && (hSuccess.textOf(n) === zh['wizard.peer.pwaCopyUrl'] || hSuccess.textOf(n) === zh['wizard.card.copied']),
  )[0]
  urlCopyBtn().props.onClick()
  await hSuccess.settle()
  assert.equal(successErrorNotices().length, 1, 'PeerSuccess renders error notice when urlCopy fails')

  currentTicket = {
    loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=t2',
    qrDataUrl: null,
    expiresAt: Date.now() + 60_000,
    readyUrl: 'https://d-neta.example.test',
    networkId: 'net-1',
    routeId: 'route-1',
  }
  await hSuccess.settle()
  assert.equal(successErrorNotices().length, 0)

  currentTicket = { ...currentTicket, expiresAt: Date.now() - 1000 }
  await hSuccess.settle()
  assert.equal(successErrorNotices().length, 0, 'PeerSuccess must not reshow stale urlCopy error after ticket expires')
  hSuccess.dispose()

  // 4. GatewayWizard (runtime, M2 + M3 + M4 + M8): hostedTicket modal close aborts fallback, hostedWebPair regen disables/resets, overview network switch clears hostedUrlCopy error.
  let regenPairDef = null
  let regenNet = 'net-A'
  const peerGwForm = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const hGwM23 = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: regenNet,
          gatewayOrigin: 'https://self.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: {
              enabled: true,
              ready: true,
              networkId: regenNet,
              routeId: `route-${regenNet}`,
              fqdn: `d-${regenNet}.example.test`,
            },
          },
          config: { values: { role: 'peer' }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        return new Response(JSON.stringify({
          ok: true,
          loginUrl: `https://d-${regenNet}.example.test/lan-gate/hosted/redeem?ticket=m2-t1`,
          expiresAt: Date.now() + 60_000,
          networkId: regenNet,
          routeId: `route-${regenNet}`,
        }), { status: 200 })
      }
      if (target.endsWith('/admin/pair')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (body.role === 'web') {
          if (regenPairDef !== null) return await regenPairDef.promise
          return new Response(JSON.stringify({ ok: true, code: '123456', expiresAt: Date.now() + 60_000 }), { status: 200 })
        }
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => zh[k] ?? k,
      config: peerGwForm,
      disabled: false,
    }),
  })
  installFallbackDeny()
  await hGwM23.settle()
  const btnM23 = (label) => hGwM23.collectNodes(hGwM23.getTree(), (n) => n.type === 'button' && hGwM23.textOf(n) === label)[0]

  // M3: generate 123456, copy succeeds, start regenerate (deferred), verify button disabled, resolve 654321, verify copied reset.
  clipboardShouldSucceed = true
  btnM23(zh['wizard.peer.pwaPairCode']).props.onClick()
  await hGwM23.settle()
  const pairCardM23 = () => hGwM23.collectNodes(hGwM23.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-hosted-pair-code')[0]
  const pairCopyBtnM23 = () => hGwM23.collectNodes(
    pairCardM23(),
    (n) => n.type === 'button' && (hGwM23.textOf(n) === zh['wizard.card.copy'] || hGwM23.textOf(n) === zh['wizard.card.copied']),
  )[0]
  pairCopyBtnM23().props.onClick()
  await hGwM23.settle()
  assert.equal(hGwM23.textOf(pairCopyBtnM23()), zh['wizard.card.copied'])

  regenPairDef = createDeferred()
  btnM23(zh['wizard.peer.pwaPairCode']).props.onClick()
  await hGwM23.settle()
  assert.equal(pairCopyBtnM23().props.disabled, true, 'hostedWebPair copy button disabled while regenerating')
  regenPairDef.resolve(new Response(JSON.stringify({ ok: true, code: '654321', expiresAt: Date.now() + 60_000 }), { status: 200 }))
  regenPairDef = null
  await hGwM23.settle()
  assert.equal(hGwM23.textOf(pairCopyBtnM23()), zh['wizard.card.copy'], 'new pair code 654321 must not show stale copied state')
  assert.equal(pairCopyBtnM23().props.disabled, false)

  // M2: open hosted ticket modal, click copy (pending writeText), close modal, then reject writeText -> execCommand('copy') must NOT execute!
  btnM23(zh['wizard.peer.pwaDirectQr']).props.onClick()
  await hGwM23.settle()
  const ticketModalCopyBtn = () => hGwM23.collectNodes(
    hGwM23.getTree(),
    (n) => n.type === 'button' && (hGwM23.textOf(n) === zh['wizard.peer.pwaTicketCopy'] || hGwM23.textOf(n) === zh['wizard.card.copied']),
  )[0]
  assert.ok(ticketModalCopyBtn(), 'hosted ticket modal opens')
  const pendingTicketWrite = createDeferred()
  clipboardHandler = () => pendingTicketWrite.promise
  ticketModalCopyBtn().props.onClick()
  const closeTicketBtn = hGwM23.collectNodes(
    hGwM23.getTree(),
    (n) => n.type === 'button' && n.props?.className === 'zr-wizard-cardCloseIcon' && n.props?.['aria-label'] === zh['wizard.card.close'],
  )[0]
  assert.ok(closeTicketBtn)
  const execBeforeModalClose = execCommandCalls
  closeTicketBtn.props.onClick()
  pendingTicketWrite.reject(new Error('late reject after ticket modal closed'))
  await hGwM23.settle()
  assert.equal(execCommandCalls, execBeforeModalClose, 'closing ticket modal aborts late execCommand fallback (M2)')

  // M4: overview hostedUrlCopy error clears when switching network net-A -> net-B.
  clipboardShouldSucceed = false
  clipboardHandler = async () => {
    if (!clipboardShouldSucceed) throw new Error('clipboard denied')
  }
  btnM23(zh['wizard.peer.pwaCopyUrl']).props.onClick()
  await hGwM23.settle()
  const m23Errors = () => hGwM23.collectNodes(
    hGwM23.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hGwM23.textOf(n) === zh['wizard.card.copyFailed'],
  )
  assert.equal(m23Errors().length, 1)
  regenNet = 'net-B'
  hGwM23.runIntervals()
  await hGwM23.settle()
  assert.equal(m23Errors().length, 0, 'switching overview network net-A -> net-B clears hostedUrlCopy error (M4)')
  hGwM23.dispose()
  peerGwForm.dispose()

  // 5. GatewayWizard desktop pairing (runtime, M3 + M4): error clears on modal close/reopen and on code expiry; copy button disabled while regenerating.
  let desktopPairDef = null
  let desktopPairExpiresAt = Date.now() + 60_000
  let desktopPairCode = '111222'
  const hostGwForm = new ZenRemoteSettingsForm({
    getSnapshot: () => ({
      status: 'ready',
      value: { role: 'host', publicUrl: 'http://192.168.1.10:3088' },
      base: {},
      user: { role: 'host', publicUrl: 'http://192.168.1.10:3088' },
      revision: 1,
      writable: true,
    }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const hDesktop = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'lan', lanAddress: '192.168.1.10', publicUrl: 'http://192.168.1.10:3088', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({ ok: true, gatewayReachable: true, viaGateway: false, gateway: { devices: [] }, config: { values: { role: 'host' }, sources: {} } }), { status: 200 })
      }
      if (target.endsWith('/admin/pair')) {
        const body = init?.body ? JSON.parse(String(init.body)) : {}
        if (body.role === 'desktop-client') {
          if (desktopPairDef !== null) return await desktopPairDef.promise
          return new Response(JSON.stringify({ ok: true, code: desktopPairCode, expiresAt: desktopPairExpiresAt }), { status: 200 })
        }
      }
      if (target.endsWith('/wizard/verify')) {
        return new Response(JSON.stringify({ ok: true, publicUrl: 'http://192.168.1.10:3088' }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => zh[k] ?? k,
      config: hostGwForm,
      roleSnapshot: { role: { effective: 'host', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      disabled: false,
    }),
  })
  installFallbackDeny()
  await hDesktop.settle()
  const btnDesk = (label) => hDesktop.collectNodes(hDesktop.getTree(), (n) => n.type === 'button' && hDesktop.textOf(n) === label)[0]
  const deskErrors = () => hDesktop.collectNodes(
    hDesktop.getTree(),
    (n) => n.props?.className === 'zr-wizard-notice' && n.props?.['data-tone'] === 'error' && hDesktop.textOf(n) === zh['wizard.card.copyFailed'],
  )

  // Open desktop pairing modal -> generate code -> fail copy -> close & reopen modal -> error must be cleared (M4).
  const openPairBtn = btnDesk(zh['wizard.overview.pairDesktop'])
  assert.ok(openPairBtn, 'host overview renders pair desktop button')
  openPairBtn.props.onClick()
  await hDesktop.settle()
  btnDesk(zh['wizard.desktop.generate']).props.onClick()
  await hDesktop.settle()
  const deskCopyBtn = () => hDesktop.collectNodes(
    hDesktop.getTree(),
    (n) => n.type === 'button' && (hDesktop.textOf(n) === zh['wizard.desktop.copyInfo'] || hDesktop.textOf(n) === zh['wizard.card.copied']),
  )[0]
  clipboardShouldSucceed = false
  deskCopyBtn().props.onClick()
  await hDesktop.settle()
  assert.equal(deskErrors().length, 1, 'desktop copy failure renders error notice')

  const closeMainBtn = hDesktop.collectNodes(
    hDesktop.getTree(),
    (n) => n.type === 'button' && n.props?.className === 'zr-wizard-cardCloseIcon',
  )[0]
  closeMainBtn.props.onClick()
  await hDesktop.settle()
  btnDesk(zh['wizard.overview.pairDesktop']).props.onClick()
  await hDesktop.settle()
  assert.equal(deskErrors().length, 0, 'closing and reopening desktop pairing modal clears stale copy error (M4)')

  // Regenerating disables desktop copy button and resets copied state on new code (M3).
  clipboardShouldSucceed = true
  deskCopyBtn().props.onClick()
  await hDesktop.settle()
  assert.equal(hDesktop.textOf(deskCopyBtn()), zh['wizard.card.copied'])
  desktopPairDef = createDeferred()
  btnDesk(zh['wizard.desktop.regenerate']).props.onClick()
  await hDesktop.settle()
  assert.equal(deskCopyBtn().props.disabled, true, 'desktop copy button disabled while regenerating (M3)')
  desktopPairDef.resolve(new Response(JSON.stringify({ ok: true, code: '333444', expiresAt: Date.now() + 60_000 }), { status: 200 }))
  desktopPairDef = null
  await hDesktop.settle()
  assert.equal(hDesktop.textOf(deskCopyBtn()), zh['wizard.desktop.copyInfo'], 'new desktop code resets copied state (M3)')

  // Desktop pairing code expiry hides stale desktopCopy error notice (M4).
  clipboardShouldSucceed = false
  deskCopyBtn().props.onClick()
  await hDesktop.settle()
  assert.equal(deskErrors().length, 1)
  const realDateNow = Date.now
  Date.now = () => realDateNow() + 120_000
  try {
    hDesktop.runIntervals()
    await hDesktop.settle()
    assert.equal(deskErrors().length, 0, 'expired desktop pairing code must not retain stale copy error notice (M4)')
  } finally {
    Date.now = realDateNow
  }
  hDesktop.dispose()
  hostGwForm.dispose()
})

test('P5: unified in-app ConfirmDialog, right-aligned modal footers, and settings.fieldRemoteWorkspaceRoots wording', async (t) => {
  assert.equal(zh['settings.fieldRemoteWorkspaceRoots'], '允许访问的根目录')
  assert.equal(en['settings.fieldRemoteWorkspaceRoots'], 'Allowed workspace root directories')

  let leaveCalls = 0
  const hPeer = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          networkId: 'net-p5',
          networkName: 'Studio Mesh',
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        leaveCalls += 1
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted/status')) {
        return new Response(JSON.stringify({ configured: false }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            port: 3088,
            devices: [{ id: 'dev-1', name: 'My iPhone', role: 'web', kind: 'phone', pushEnabled: true, hasPush: true, lastSeen: Date.now() }],
          },
          config: { values: { role: 'peer', serverName: 'mac-mini' }, sources: {} },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k, p) => {
        let s = zh[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, String(pv))
        return s
      },
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
      },
      saveRowFields: async () => true,
    }),
  })
  await hPeer.settle()

  const leaveBtn = hPeer.collectNodes(hPeer.getTree(), (n) => n.type === 'button' && hPeer.textOf(n) === zh['wizard.peer.leave'])[0]
  assert.ok(leaveBtn)
  leaveBtn.props.onClick()
  await hPeer.settle()
  const dlg = hPeer.getConfirmTree()
  assert.ok(dlg, 'ConfirmDialogHost renders modal on leave click')
  assert.ok(hPeer.textOf(dlg).includes(zh['wizard.peer.leaveConfirm']))
  const footerBtns = hPeer.collectNodes(dlg, (n) => n.type === 'button')
  assert.deepEqual(footerBtns.map((b) => b.props['data-confirm-action']), ['cancel', 'confirm'])
  assert.ok(String(footerBtns[1].props.className).includes('zr-confirm-btnDanger'))

  await hPeer.cancelConfirm()
  assert.equal(hPeer.getConfirmTree(), null)
  assert.equal(leaveCalls, 0)

  leaveBtn.props.onClick()
  await hPeer.settle()
  assert.ok(hPeer.getConfirmTree())
  for (const listener of hPeer.docListeners.get('keydown') ?? []) {
    listener({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
  }
  await hPeer.settle()
  assert.equal(hPeer.getConfirmTree(), null)
  assert.equal(leaveCalls, 0)

  leaveBtn.props.onClick()
  await hPeer.settle()
  await hPeer.acceptConfirm()
  assert.equal(hPeer.getConfirmTree(), null)
  assert.equal(leaveCalls, 1)

  let noticeDone = false
  const noticePromise = hPeer.confirmDialogMod.alertDialog({
    title: zh['confirmDialog.noticeTitle'],
    body: 'Test alert body',
    confirmLabel: zh['confirmDialog.ok'],
  }).then(() => { noticeDone = true })
  await hPeer.settle()
  const alertTree = hPeer.getConfirmTree()
  assert.ok(alertTree)
  const alertBtns = hPeer.collectNodes(alertTree, (n) => n.type === 'button')
  assert.deepEqual(alertBtns.map((b) => b.props['data-confirm-action']), ['confirm'])
  await hPeer.acceptConfirm()
  await noticePromise
  assert.equal(noticeDone, true)

  const manageBtn = hPeer.collectNodes(hPeer.getTree(), (n) => n.type === 'button' && hPeer.textOf(n) === zh['wizard.peer.managePairedDevices'])[0]
  assert.ok(manageBtn)
  manageBtn.props.onClick()
  await hPeer.settle()
  const devicesFooter = hPeer.collectNodes(hPeer.getTree(), (n) => n.props?.className === 'zr-wizard-modalFooter').pop()
  assert.ok(devicesFooter)
  const rightGroup = devicesFooter.props.children[1]
  const rightBtns = hPeer.collectNodes(rightGroup, (n) => n.type === 'button')
  assert.deepEqual(
    rightBtns.map((b) => hPeer.textOf(b)),
    [zh['wizard.card.close'], zh['wizard.overview.pairDesktop'], zh['wizard.overview.pairPhone']],
    'devices modal right footer group places secondary actions left and primary CTA rightmost',
  )
  assert.ok(String(rightBtns[rightBtns.length - 1].props.className).includes('zr-wizard-btnPrimary'))

  hPeer.dispose()
})

test('PeerOAuthPairing aborts slow auto-resume on manual auth and never reverts selected network B to A', async (t) => {
  let resolveAutoStatus
  let autoStatusSignal = null
  let statusCalls = 0
  let networksCalls = 0
  const actionsRef = { current: null }

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (!target.endsWith('/client/peer/pairing')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      const body = JSON.parse(String(init?.body ?? '{}'))
      if (body.action === 'status') {
        statusCalls += 1
        if (statusCalls === 1) {
          autoStatusSignal = init?.signal ?? null
          return await new Promise((resolve) => {
            resolveAutoStatus = () => resolve(new Response(JSON.stringify({ ok: true, state: 'ready' }), { status: 200 }))
          })
        }
        return new Response(JSON.stringify({ ok: true, state: 'ready' }), { status: 200 })
      }
      if (body.action === 'networks') {
        networksCalls += 1
        if (networksCalls === 1) {
          return new Response(JSON.stringify({
            ok: true,
            networks: [
              { id: 'net-a', name: 'Network A', admissionMode: 'both' },
              { id: 'net-b', name: 'Network B', admissionMode: 'both' },
            ],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          ok: true,
          networks: [
            { id: 'net-a', name: 'Stale Auto A', admissionMode: 'both' },
          ],
        }), { status: 200 })
      }
      if (body.action === 'profile') {
        return new Response(JSON.stringify({ ok: true, email: 'alice@example.com' }), { status: 200 })
      }
      if (body.action === 'relays') {
        return new Response(JSON.stringify({ ok: true, relays: [] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      t: (k) => en[k] ?? k,
      active: true,
      selectedRole: true,
      prepare: async () => {},
      onStep: () => {},
      onDone: () => {},
      actionsRef,
    }),
  })

  await h.settle()
  assert.equal(statusCalls, 1, 'auto-resume starts initial status probe')
  assert.ok(autoStatusSignal && !autoStatusSignal.aborted, 'auto-resume signal is live before manual start')

  actionsRef.current.startBrowser()
  await h.settle()
  assert.equal(autoStatusSignal.aborted, true, 'manual start aborts in-flight auto-resume controller')

  const radios = () => h.collectNodes(h.getTree(), (n) => n.type === 'input' && n.props?.type === 'radio' && n.props?.name === 'zr-oauth-network')
  assert.equal(radios().length, 2, 'manual auth populated both networks')
  assert.equal(radios()[0].props.checked, true)
  radios()[1].props.onChange()
  await h.settle()
  assert.equal(radios()[1].props.checked, true, 'user selected network B')

  resolveAutoStatus()
  await h.settle()

  const afterRadios = radios()
  assert.equal(afterRadios.length, 2, 'late auto-resume does not overwrite networks list')
  assert.equal(afterRadios[1].props.checked, true, 'late auto-resume does not revert selected network B back to A')
  assert.equal(h.textOf(h.getTree()).includes('Stale Auto A'), false)
  h.dispose()
})

test('GatewayWizard and SettingsSection guard ConfirmDialog peer leave against network switch and 409 network-changed', async (t) => {
  let currentNetworkId = 'net-a'
  let leaveStatus = 200
  const leavePayloads = []
  let peerStatusCount = 0

  const hWiz = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        peerStatusCount += 1
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          networkId: currentNetworkId,
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        leavePayloads.push(JSON.parse(String(init?.body ?? '{}')))
        if (leaveStatus === 409) {
          return new Response(JSON.stringify({
            ok: false,
            error: { code: 'network-changed', currentNetworkId: 'net-b' },
          }), { status: 409 })
        }
        return new Response(JSON.stringify({ ok: true, gatewaySynced: true }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { port: 3088, devices: [] },
          config: { values: { role: 'peer', serverName: 'mac-mini' }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => zh[k] ?? k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
      },
      saveRowFields: async () => true,
    }),
  })
  await hWiz.settle()

  const overviewLeaveBtn = () => hWiz.collectNodes(hWiz.getTree(), (n) => n.type === 'button' && hWiz.textOf(n) === zh['wizard.peer.leave'])[0]
  overviewLeaveBtn().props.onClick()
  await hWiz.settle()
  assert.ok(hWiz.getConfirmTree(), 'overview leave opens ConfirmDialog')

  currentNetworkId = 'net-b'
  hWiz.runIntervals()
  await hWiz.settle()

  const statusBeforeConfirm = peerStatusCount
  await hWiz.acceptConfirm()
  assert.deepEqual(leavePayloads, [], 'aborts leave without POST when networkId changed during ConfirmDialog')
  assert.ok(peerStatusCount > statusBeforeConfirm, 'refreshes peer status after target-change abort')
  assert.ok(hWiz.textOf(hWiz.getTree()).includes(zh['wizard.peer.actionFailed']), 'surfaces peerActionFailed on target-change abort')

  overviewLeaveBtn().props.onClick()
  await hWiz.settle()
  leaveStatus = 409
  await hWiz.acceptConfirm()
  assert.deepEqual(leavePayloads, [{ expectedNetworkId: 'net-b' }], 'POSTs captured expectedNetworkId')
  assert.ok(hWiz.textOf(hWiz.getTree()).includes(zh['wizard.peer.actionFailed']), 'surfaces peerActionFailed on 409 network-changed')
  hWiz.dispose()

  let modalLeaveStatus = 409
  const modalLeavePayloads = []
  let peerGatewayState = 'pending-approval'
  const hModal = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          networkId: 'net-modal',
          gatewayOrigin: 'http://10.0.0.1:4088',
          gatewayState: peerGatewayState,
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/join')) {
        return new Response(JSON.stringify({ ok: true, networkId: 'net-modal', manualApproval: true }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        modalLeavePayloads.push(JSON.parse(String(init?.body ?? '{}')))
        if (modalLeaveStatus === 409) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'network-changed', currentNetworkId: 'net-other' } }), { status: 409 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { port: 3088, devices: [] },
          config: { values: { role: 'peer', serverName: 'mac-mini' }, sources: {} },
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => zh[k] ?? k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
      },
      saveRowFields: async () => true,
    }),
  })
  await hModal.settle()
  const rejoinBtn = hModal.collectNodes(hModal.getTree(), (n) => n.type === 'button' && hModal.textOf(n) === zh['wizard.peer.rejoin'])[0]
  assert.ok(rejoinBtn)
  rejoinBtn.props.onClick()
  await hModal.settle()
  const advJoin = hModal.collectNodes(hModal.getTree(), (n) => typeof n.type === 'function' && n.type.name === 'PeerAdvancedJoin')[0]
  assert.ok(advJoin, 'expected PeerAdvancedJoin in modal')
  advJoin.props.onChange({ mode: 'invite', inviteUri: 'zr-net://10.0.0.1:4088/0123456789abcdef' })
  await hModal.settle()
  hModal.collectNodes(hModal.getTree(), (n) => typeof n.type === 'function' && n.type.name === 'PeerAdvancedJoin')[0].props.onJoin()
  await hModal.settle()

  const wizardModal = () => hModal.collectNodes(hModal.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-modal')[0]
  assert.ok(wizardModal(), 'wizard modal is open on verify step')
  const modalLeaveBtn = () => hModal.collectNodes(wizardModal(), (n) => n.type === 'button' && hModal.textOf(n) === zh['wizard.peer.leave'])[0]
  assert.ok(modalLeaveBtn(), 'verify modal renders leave button while pending approval')

  modalLeaveBtn().props.onClick()
  await hModal.settle()
  await hModal.acceptConfirm()
  assert.deepEqual(modalLeavePayloads, [{ expectedNetworkId: 'net-modal' }])
  assert.ok(wizardModal(), 'verify modal stays open when runPeerLeave fails with 409')
  assert.ok(hModal.textOf(wizardModal()).includes(zh['wizard.peer.actionFailed']))

  modalLeaveStatus = 200
  modalLeaveBtn().props.onClick()
  await hModal.settle()
  await hModal.acceptConfirm()
  assert.equal(wizardModal(), undefined, 'verify modal closes once runPeerLeave succeeds')
  hModal.dispose()

  let settingsNetId = 'net-s1'
  const settingsLeavePayloads = []
  const rowValue = { role: 'peer', serverName: 'mac-mini' }
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const form = new ZenRemoteSettingsForm(scope)
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const hSettings = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'cc33dd44',
          networkId: settingsNetId,
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        settingsLeavePayloads.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { devices: [] },
          config: { values: rowValue, sources: {} },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (k) => zh[k] ?? k,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })
  await hSettings.settle()
  const settingsLeaveBtn = () => hSettings.collectNodes(
    hSettings.getTree(),
    (n) => typeof n.props?.onClick === 'function' && hSettings.textOf(n) === zh['wizard.peer.leave'],
  )[0]
  assert.ok(settingsLeaveBtn(), 'SettingsSection renders peer leave button')

  settingsLeaveBtn().props.onClick()
  await hSettings.settle()
  settingsNetId = 'net-s2'
  hSettings.runIntervals()
  await hSettings.settle()
  await hSettings.acceptConfirm()
  assert.deepEqual(settingsLeavePayloads, [], 'SettingsSection aborts leave without POST when networkId changed')
  assert.ok(hSettings.textOf(hSettings.getTree()).includes(zh['wizard.peer.actionFailed']))

  settingsLeaveBtn().props.onClick()
  await hSettings.settle()
  await hSettings.acceptConfirm()
  assert.deepEqual(settingsLeavePayloads, [{ expectedNetworkId: 'net-s2' }], 'SettingsSection POSTs expectedNetworkId on matching leave')
  hSettings.dispose()
})

test('GatewayWizard local peer overview shows degraded banner and stale PWA hint when /admin/status fails initially or after success', async (t) => {
  let adminOk = false
  let adminAttempts = 0
  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'a5aeedfd',
          networkId: '0123456789abcdef',
          gatewayState: 'authorized',
          maxPeers: 8,
          maxServers: 8,
          mountedCount: 0,
          limitReached: false,
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        adminAttempts += 1
        if (!adminOk) return new Response('service unavailable', { status: 503 })
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            port: 3088,
            devices: [],
            hosted: { enabled: true, ready: true, networkId: '0123456789abcdef', routeId: 'r1', fqdn: 'dev.example.test' },
          },
          config: { values: { role: 'peer', serverName: 'mac-mini' } },
        }), { status: 200 })
      }
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k, p) => {
        let s = zh[k] ?? k
        if (p) for (const [pk, pv] of Object.entries(p)) s = s.replace(`{${pk}}`, String(pv))
        return s
      },
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : field === 'serverName' ? 'mac-mini' : undefined),
      },
      saveRowFields: async () => true,
    }),
  })

  await h.settle()
  const initialBanners = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner')
  assert.equal(initialBanners.length, 1, 'initial /admin/status 503 surfaces overview degraded banner')
  assert.ok(h.textOf(initialBanners[0]).includes(zh['settings.refreshFailed']))
  const initialPhone = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-phone')[0]
  assert.ok(h.textOf(initialPhone).includes(zh['wizard.overview.degradedPwaNote']))
  assert.equal(h.textOf(initialPhone).includes(zh['wizard.peer.pwaAwaitingGateway']), false)

  adminOk = true
  const beforeRecovery = adminAttempts
  h.collectNodes(initialBanners[0], (n) => n.type === 'button')[0].props.onClick()
  await h.settle()
  assert.ok(adminAttempts > beforeRecovery)
  assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner').length, 0)
  const readyPhone = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-phone')[0]
  assert.ok(h.textOf(readyPhone).includes('https://dev.example.test/'))
  assert.equal(h.collectNodes(readyPhone, (n) => n.props?.['data-zen-remote'] === 'wizard-phone-degraded-note').length, 0)

  adminOk = false
  const refreshBtn = h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === zh['settings.client.statusRefresh'])[0]
  refreshBtn.props.onClick()
  await h.settle()
  const staleBanners = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner')
  assert.equal(staleBanners.length, 1, 'subsequent /admin/status 503 surfaces degraded banner')
  assert.ok(h.textOf(staleBanners[0]).includes(zh['settings.refreshFailed']))
  const stalePhone = h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-phone')[0]
  assert.ok(h.textOf(stalePhone).includes('https://dev.example.test/'), 'preserves last-known hosted URL')
  const staleNotes = h.collectNodes(stalePhone, (n) => n.props?.['data-zen-remote'] === 'wizard-phone-degraded-note')
  assert.equal(staleNotes.length, 1, 'displays degradedPwaNote alongside cached URL when /admin/status fails')
  assert.ok(h.textOf(staleNotes[0]).includes(zh['wizard.overview.degradedPwaNote']))

  adminOk = true
  h.collectNodes(staleBanners[0], (n) => n.type === 'button')[0].props.onClick()
  await h.settle()
  assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'overview-degraded-banner').length, 0)
  assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'wizard-phone-degraded-note').length, 0)
  h.dispose()
})

test('ConfirmDialogHost promotes backdrop into Top Layer via manual popover to escape shell.overlay without react-dom', async () => {
  const { loadClientModule } = await import('./helpers/client-bundle-harness.mjs')

  let idSeq = 0
  const refs = []
  let refIdx = 0
  const mod = loadClientModule('client/ConfirmDialog.js', {
    react: {
      useId: () => `cd-${idSeq++}`,
      useRef: (init) => {
        const i = refIdx++
        if (!(i in refs)) refs[i] = { current: init }
        return refs[i]
      },
      useCallback: (fn) => fn,
      useSyncExternalStore: (_sub, getSnapshot) => getSnapshot(),
    },
    'react/jsx-runtime': {
      jsx: (type, props) => ({ type, props }),
      jsxs: (type, props) => ({ type, props }),
      Fragment: Symbol('Fragment'),
    },
  })

  assert.match(mod.CONFIRM_DIALOG_CSS, /z-index:\s*2000;/, 'ConfirmDialog layers above GatewayWizard (z-index: 950)')
  assert.match(mod.CONFIRM_DIALOG_CSS, /width:\s*100%;[\s\S]*height:\s*100%;[\s\S]*margin:\s*0;[\s\S]*border:\s*0;/, 'resets UA [popover] box sizing and borders')
  const wizardZ = Number(WIZARD_CSS.match(/\[data-zen-remote="wizard-modal"\]\s*\{[^}]*z-index:\s*(\d+)/)?.[1] ?? 0)
  assert.ok(wizardZ > 0 && 2000 > wizardZ, `ConfirmDialog z-index 2000 must exceed wizard-modal (${wizardZ})`)

  const pending = mod.confirmDialog({
    title: 'Leave',
    body: 'Confirm leave?',
    confirmLabel: 'Leave',
    cancelLabel: 'Cancel',
    tone: 'danger',
  })

  refIdx = 0
  const el = mod.ConfirmDialogHost()
  assert.equal(el.props.backdropProps['data-zen-remote'], 'confirm-dialog')
  assert.equal(typeof el.props.backdropRef, 'function')

  const ops = []
  const attrs = new Map()
  const topLayerEl = {
    getAttribute: (k) => attrs.get(k) ?? null,
    setAttribute: (k, v) => { attrs.set(k, v); ops.push(`set:${k}=${v}`) },
    removeAttribute: (k) => { attrs.delete(k); ops.push(`rm:${k}`) },
    showPopover: () => { ops.push('show') },
    hidePopover: () => { ops.push('hide') },
  }
  el.props.backdropRef(topLayerEl)
  assert.deepEqual(ops, ['set:popover=manual', 'hide', 'show'], 'promotes dialog into Top Layer via manual popover')
  assert.equal(attrs.get('popover'), 'manual')

  el.props.backdropRef(null)
  assert.deepEqual(ops, ['set:popover=manual', 'hide', 'show', 'hide'], 'hides popover cleanly on unmount')

  const failingAttrs = new Map()
  const failingEl = {
    getAttribute: (k) => failingAttrs.get(k) ?? null,
    setAttribute: (k, v) => { failingAttrs.set(k, v) },
    removeAttribute: (k) => { failingAttrs.delete(k) },
    showPopover: () => { throw new Error('InvalidStateError') },
  }
  el.props.backdropRef(failingEl)
  assert.equal(failingAttrs.has('popover'), false, 'removes popover attribute if showPopover rejects so fixed fallback stays visible')

  const plainEl = {
    getAttribute: () => null,
    setAttribute: () => { throw new Error('should not set popover without showPopover') },
    removeAttribute: () => {},
  }
  el.props.backdropRef(plainEl)

  el.props.onClose()
  assert.equal(await pending, false)
})

test('M2 follow-up: canceling PeerOAuthPairing during joining binds expectedNetworkId and preserves OAuth session on 409 network-changed', async (t) => {
  const leaveBodies = []
  let pairingCancelCalls = 0
  let statusPolls = 0
  let currentNetworkId = 'net-a'
  const actionsRef = { current: null }
  const observedStates = []
  const contextChanges = []

  const h = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/pairing')) {
        const payload = JSON.parse(String(init?.body ?? '{}'))
        if (payload.action === 'status') {
          return new Response(JSON.stringify({ ok: true, state: 'ready' }), { status: 200 })
        }
        if (payload.action === 'networks') {
          return new Response(JSON.stringify({
            ok: true,
            networks: [
              { id: 'net-a', name: 'Network A', admissionMode: 'both', frozen: false },
              { id: 'net-b', name: 'Network B', admissionMode: 'both', frozen: false },
            ],
          }), { status: 200 })
        }
        if (payload.action === 'profile') {
          return new Response(JSON.stringify({ ok: true, email: 'ops@example.test' }), { status: 200 })
        }
        if (payload.action === 'join') {
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        if (payload.action === 'cancel') {
          pairingCancelCalls += 1
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/client/peer/status')) {
        statusPolls += 1
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'bb22cc33',
          networkId: currentNetworkId,
          gatewayState: 'authorized',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        const body = JSON.parse(String(init?.body ?? '{}'))
        leaveBodies.push(body)
        if (body.expectedNetworkId !== currentNetworkId) {
          return new Response(
            JSON.stringify({ ok: false, error: { code: 'network-changed', currentNetworkId } }),
            { status: 409 },
          )
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      t: (k) => zh[k] ?? k,
      active: true,
      selectedRole: true,
      prepare: async () => {},
      onStep: () => {},
      onNetworkContextChange: (id) => { contextChanges.push(id) },
      onStateChange: (s) => { observedStates.push(s) },
      actionsRef,
      hideInlineActions: true,
    }),
  })
  await h.settle()
  assert.equal(observedStates.at(-1)?.stage, 'select')

  // Host switches to Network B while user starts joining Network A
  currentNetworkId = 'net-b'
  actionsRef.current.join()
  await h.settle()
  assert.equal(observedStates.at(-1)?.stage, 'joining')

  const pollsBeforeCancel = statusPolls
  actionsRef.current.cancel()
  await h.settle()

  assert.deepEqual(leaveBodies, [{ expectedNetworkId: 'net-a' }], 'sends expectedNetworkId bound at join time')
  assert.equal(pairingCancelCalls, 0, 'does not revoke OAuth session when leave returns 409 network-changed')
  assert.ok(statusPolls > pollsBeforeCancel, 'refreshes peer status after 409 network-changed')
  assert.equal(contextChanges.at(-1), 'net-b', 'syncs refreshed network context')
  assert.equal(observedStates.at(-1)?.stage, 'select', 'returns to select instead of resetting OAuth to input')
  assert.ok(
    h.textOf(h.getTree()).includes(zh['wizard.peer.pairing.networkChanged']),
    'surfaces networkChanged error alert',
  )
  h.dispose()

  // Network exception thrown by fetch during leave must also preserve OAuth session, refresh status, and exit joining.
  let throwLeaveCancelCalls = 0
  let throwLeaveStatusPolls = 0
  const throwLeaveActionsRef = { current: null }
  const throwLeaveStates = []
  const throwLeaveContexts = []
  const hErr = createComponentHarness(t, {
    entry: './client/wizard/PeerOAuthPairing.js',
    fetch: async (url, init) => {
      const target = String(url)
      if (target.endsWith('/client/peer/pairing')) {
        const payload = JSON.parse(String(init?.body ?? '{}'))
        if (payload.action === 'status') return new Response(JSON.stringify({ ok: true, state: 'ready' }), { status: 200 })
        if (payload.action === 'networks') {
          return new Response(JSON.stringify({
            ok: true,
            networks: [{ id: 'net-a', name: 'Network A', admissionMode: 'both', frozen: false }],
          }), { status: 200 })
        }
        if (payload.action === 'profile') return new Response(JSON.stringify({ ok: true, email: 'ops@example.test' }), { status: 200 })
        if (payload.action === 'join') return new Response(JSON.stringify({ ok: true }), { status: 200 })
        if (payload.action === 'cancel') {
          throwLeaveCancelCalls += 1
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      if (target.endsWith('/client/peer/status')) {
        throwLeaveStatusPolls += 1
        return new Response(JSON.stringify({
          configured: false,
          nodeId: 'bb22cc33',
          networkId: null,
          gatewayState: 'unconfigured',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/client/peer/leave')) {
        throw new TypeError('Failed to fetch')
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.PeerOAuthPairing({
      t: (k) => zh[k] ?? k,
      active: true,
      selectedRole: true,
      prepare: async () => {},
      onStep: () => {},
      onNetworkContextChange: (id) => { throwLeaveContexts.push(id) },
      onStateChange: (s) => { throwLeaveStates.push(s) },
      actionsRef: throwLeaveActionsRef,
      hideInlineActions: true,
    }),
  })
  await hErr.settle()
  assert.equal(throwLeaveStates.at(-1)?.stage, 'select')
  throwLeaveActionsRef.current.join()
  await hErr.settle()
  assert.equal(throwLeaveStates.at(-1)?.stage, 'joining')
  const pollsBeforeThrow = throwLeaveStatusPolls
  throwLeaveActionsRef.current.cancel()
  await hErr.settle()
  assert.equal(throwLeaveCancelCalls, 0, 'does not revoke OAuth session when leave fetch throws')
  assert.ok(throwLeaveStatusPolls > pollsBeforeThrow, 'refreshes peer status after leave fetch throws')
  assert.equal(throwLeaveContexts.at(-1), null, 'syncs cleared network context after leave fetch throws')
  assert.equal(throwLeaveStates.at(-1)?.stage, 'select', 'exits joining back to select so modal unlocks')
  hErr.dispose()
})

test('SettingsSection renders all six relay quota states and filters quick links by configured origins', async (t) => {
  const baseQuota = {
    level: 'warning',
    pct: 82,
    usedBytes: 8200,
    baseQuotaBytes: 10000,
    packRemainingBytes: 512,
    softThrottled: false,
    hardStopped: false,
  }
  const versionSync = {
    pluginVersion: '3.1.12',
    gatewayVersion: '0.2.13',
    recommendedGatewayVersion: '0.2.13',
    wireCompatLevel: 1,
    gatewayOutdated: false,
    pluginOutdated: false,
    newerPluginVersion: null,
    inferredLegacyGateway: false,
    gatewayConsoleUrl: 'https://console.example.test',
  }
  let currentBody = {
    configured: true,
    nodeId: 'aa11bb22',
    gatewayState: 'authorized',
    networkId: 'net-1',
    gatewayOrigin: 'https://gw.example.test',
    versionSync,
    relayQuotaState: {
      ...baseQuota,
      actionUrl: 'https://gw.example.test/topup',
      actionKind: 'topup',
    },
    peers: [],
  }
  const scope = {
    getSnapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const form = new ZenRemoteSettingsForm(scope)
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const h = createComponentHarness(t, {
    entry: './client/settings/SettingsSection.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/client/peer/status')) return new Response(JSON.stringify(currentBody), { status: 200 })
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { devices: [] },
          config: { values: { role: 'peer' }, sources: {} },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, value: { plugins: [] } }), { status: 200 })
    },
    render: (mod) => {
      const rootEl = mod.SettingsSection({
        t: (key) => key,
        config: form,
        shares,
        runtime: { status: 'ready', writable: true },
        view: 'full',
      })
      return rootEl.type(rootEl.props)
    },
  })
  const pill = () => h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'relay-quota-pill')[0]
  const link = () => {
    const p = pill()
    return p === undefined ? undefined : h.collectNodes(p, (n) => n.type === 'a')[0]
  }
  const refresh = async (relayQuotaState, relayQuotaExhausted = false) => {
    currentBody = { ...currentBody, relayQuotaState }
    if (relayQuotaExhausted) currentBody.relayQuotaExhausted = true
    else delete currentBody.relayQuotaExhausted
    if (relayQuotaState === undefined) delete currentBody.relayQuotaState
    h.runIntervals()
    await h.settle()
  }
  await h.settle()

  // 1. warning with same-origin quick link and positive traffic pack
  assert.ok(pill(), 'warning renders quota pill')
  assert.equal(pill().props['data-tone'], 'caution')
  assert.equal(pill().props['data-pool'], 'base')
  assert.equal(link().props.href, 'https://gw.example.test/topup')
  assert.equal(h.textOf(link()), 'quota.action.topup')
  assert.match(h.textOf(pill()), /quota\.meta\.usedBase/)
  assert.match(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 1b. base warning with packRemainingBytes === 0 hides packRemaining completely
  await refresh({ ...baseQuota, packRemainingBytes: 0 })
  assert.equal(pill().props['data-pool'], 'base')
  assert.match(h.textOf(pill()), /quota\.meta\.usedBase/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 1c. pack warning with packTotalBytes shows traffic-pack progress bar and single pack detail line
  await refresh({
    ...baseQuota,
    level: 'warning',
    pct: 84,
    usedBytes: 10000,
    baseQuotaBytes: 10000,
    packRemainingBytes: 1600,
    packTotalBytes: 10000,
    actionUrl: 'https://gw.example.test/topup',
    actionKind: 'topup',
  })
  assert.equal(pill().props['data-tone'], 'caution')
  assert.equal(pill().props['data-pool'], 'pack')
  const packBar = h.collectNodes(pill(), (n) => n.props?.role === 'progressbar')[0]
  assert.equal(packBar.props['aria-valuenow'], 84)
  assert.equal(packBar.props['aria-label'], 'quota.pill.packWarning')
  assert.match(h.textOf(pill()), /quota\.pill\.packWarning/)
  assert.match(h.textOf(pill()), /quota\.meta\.baseUsedPackOf/)
  assert.equal(h.textOf(pill()).split('quota.meta.baseUsedPackOf').length - 1, 1)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.usedBase/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 1d. pack critical fallback when older gateway omits packTotalBytes
  await refresh({
    ...baseQuota,
    level: 'critical',
    pct: 95,
    usedBytes: 12000,
    baseQuotaBytes: 10000,
    packRemainingBytes: 500,
  })
  assert.equal(pill().props['data-tone'], 'caution')
  assert.equal(pill().props['data-pool'], 'pack')
  const packCritBar = h.collectNodes(pill(), (n) => n.props?.role === 'progressbar')[0]
  assert.equal(packCritBar.props['aria-label'], 'quota.pill.packCritical')
  assert.match(h.textOf(pill()), /quota\.pill\.packCritical/)
  assert.match(h.textOf(pill()), /quota\.meta\.baseUsedPackOnly/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.usedBase/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 2. critical with console-origin link
  await refresh({ ...baseQuota, level: 'critical', pct: 96, actionUrl: 'https://console.example.test/plans', actionKind: 'upgrade' })
  assert.equal(pill().props['data-tone'], 'caution')
  assert.equal(pill().props['data-pool'], 'base')
  assert.equal(link().props.href, 'https://console.example.test/plans')
  assert.equal(h.textOf(link()), 'quota.action.upgrade')

  // 3. soft throttle with third-party link stripped and 0 pack remaining hidden
  await refresh({
    ...baseQuota,
    level: 'exhausted',
    pct: 100,
    packRemainingBytes: 0,
    softThrottled: true,
    hardStopped: false,
    softThrottleRateKbps: 128,
    actionUrl: 'https://evil.example/topup',
  })
  assert.equal(pill().props['data-tone'], 'danger')
  assert.equal(pill().props['data-pool'], 'exhausted')
  assert.equal(link(), undefined, 'third-party link is hidden')
  assert.match(h.textOf(pill()), /quota\.meta\.softThrottle/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 4. hard stop with javascript: link stripped and 0 pack remaining hidden
  await refresh({
    ...baseQuota,
    level: 'exhausted',
    pct: 100,
    packRemainingBytes: 0,
    softThrottled: false,
    hardStopped: true,
    actionUrl: 'javascript:alert(1)',
  })
  assert.equal(pill().props['data-tone'], 'danger')
  assert.equal(pill().props['data-pool'], 'exhausted')
  assert.equal(link(), undefined, 'javascript action link is hidden')
  assert.match(h.textOf(pill()), /quota\.meta\.hardStop/)
  assert.doesNotMatch(h.textOf(pill()), /quota\.meta\.packRemaining/)

  // 5. legacy gateway exhaustion without quotaState
  await refresh(undefined, true)
  assert.equal(pill().props['data-tone'], 'danger')
  assert.equal(link(), undefined)
  assert.match(h.textOf(pill()), /wizard\.peer\.relayQuotaExhaustedBanner/)

  // 6. level ok clears the region
  await refresh({ ...baseQuota, level: 'ok', pct: 0, usedBytes: 0 }, false)
  assert.equal(pill(), undefined, 'level ok hides the quota region')
})

test('MF-5: PeerSuccess evaluates hostedStatus and hostedGuidance networkId independently in both directions', async (t) => {
  const { resolveHostedPwaPresentation } = await import(new URL('../src/client-data/settings-form.ts', import.meta.url).href)

  // 1. Active Network B + stale Network A ready hostedStatus + Network B limit/disabled guidance -> renders Network B guidance (NOT ready and NOT issuing)
  for (const reason of ['hosted_route_limit_reached', 'disabled_by_user']) {
    const hostedStatus = {
      enabled: true,
      ready: true,
      certLoaded: true,
      networkId: 'net-A',
      routeId: 'route-A',
      fqdn: 'd-neta.example.test',
      publicUrl: 'https://d-neta.example.test',
    }
    const hostedGuidance = {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason,
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      networkId: 'net-B',
      gatewayConsoleUrl: 'https://gw.example.test',
      hostedRoutesUsed: reason === 'hosted_route_limit_reached' ? 1 : null,
      hostedRoutesLimit: reason === 'hosted_route_limit_reached' ? 1 : null,
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerSuccess.js',
      fetch: async () => new Response('{}', { status: 200 }),
      render: (mod) => mod.PeerSuccess({
        t: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
        status: {
          configured: true,
          networkId: 'net-B',
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          gatewayOrigin: 'https://gw.example.test',
          natType: 'cone',
          publicAddr: null,
          peers: [],
        },
        networkLabel: 'Network B',
        backLabel: 'Back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus,
        hostedStatusNetworkId: 'net-A',
        hostedPresentation: resolveHostedPwaPresentation({
          role: 'peer',
          peerNetworkId: 'net-B',
          hostedStatus,
          hostedGuidance,
        }),
      }),
    })
    await h.settle()
    const txt = h.textOf(h.getTree())
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-state'] === 'ready').length, 0, 'stale net-A ready must never render on net-B')
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 0, 'net-B guidance must NOT be dropped in favor of issuing spinner')
    assert.ok(
      txt.includes(reason === 'hosted_route_limit_reached' ? 'wizard.peer.pwaGuideRouteLimitReachedWithCount' : 'wizard.peer.pwaGuideDisabledByUser'),
      `expected net-B guidance for ${reason}`,
    )
    h.dispose()
  }

  // 2. Reverse direction: Active Network B + Network B ready hostedStatus + stale Network A disabled guidance -> renders Network B ready handoff
  {
    const hostedStatus = {
      enabled: true,
      ready: true,
      certLoaded: true,
      networkId: 'net-B',
      routeId: 'route-B',
      fqdn: 'd-netb.example.test',
      publicUrl: 'https://d-netb.example.test',
    }
    const hostedGuidance = {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'disabled_by_user',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      networkId: 'net-A',
      gatewayConsoleUrl: 'https://gw.example.test',
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerSuccess.js',
      fetch: async () => new Response('{}', { status: 200 }),
      render: (mod) => mod.PeerSuccess({
        t: (k) => k,
        status: {
          configured: true,
          networkId: 'net-B',
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          gatewayOrigin: 'https://gw.example.test',
          natType: 'cone',
          publicAddr: null,
          peers: [],
        },
        networkLabel: 'Network B',
        backLabel: 'Back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus,
        hostedStatusNetworkId: 'net-B',
        hostedPresentation: resolveHostedPwaPresentation({
          role: 'peer',
          peerNetworkId: 'net-B',
          hostedStatus,
          hostedGuidance,
        }),
      }),
    })
    await h.settle()
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-state'] === 'ready').length, 1, 'net-B ready must render despite stale net-A guidance')
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'pwa-hosted-guidance').length, 0)
    h.dispose()
  }

  // 3. Reverse direction (issuing): Active Network B + null hostedStatus + stale Network A guidance -> drops net-A guidance and renders issuing
  {
    const hostedStatus = { enabled: true, ready: false, certLoaded: false, networkId: null }
    const hostedGuidance = {
      mode: 'tls-passthrough',
      status: 'disabled',
      reason: 'hosted_route_limit_reached',
      tlsMode: null,
      baseDomain: null,
      suggestedBaseDomain: null,
      tutorialUrl: null,
      networkId: 'net-A',
      gatewayConsoleUrl: 'https://gw.example.test',
      hostedRoutesUsed: 1,
      hostedRoutesLimit: 1,
    }
    const h = createComponentHarness(t, {
      entry: './client/wizard/PeerSuccess.js',
      fetch: async () => new Response('{}', { status: 200 }),
      render: (mod) => mod.PeerSuccess({
        t: (k) => k,
        status: {
          configured: true,
          networkId: 'net-B',
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          gatewayOrigin: 'https://gw.example.test',
          natType: 'cone',
          publicAddr: null,
          peers: [],
        },
        networkLabel: 'Network B',
        backLabel: 'Back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus,
        hostedStatusNetworkId: null,
        hostedPresentation: resolveHostedPwaPresentation({
          role: 'peer',
          peerNetworkId: 'net-B',
          hostedStatus,
          hostedGuidance,
        }),
      }),
    })
    await h.settle()
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-state'] === 'issuing').length, 1)
    assert.equal(h.collectNodes(h.getTree(), (n) => n.props?.['data-zen-remote'] === 'pwa-hosted-guidance').length, 0)
    h.dispose()
  }
})

test('MF-8 & MF-9: GatewayWizard + PeerSuccess clear inlineHostedTicket and reset mintedScopeRef on ready -> disabled -> ready, re-mint fresh ticket, and reject unsafe loginUrl/readyUrl', async (t) => {
  let hostedPhase = 'ready'
  let ticketCounter = 0
  let nextLoginUrlOverride = null
  let pendingTicketResolve = null
  let holdNextTicket = false
  let mintRequests = 0

  const gwFetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/wizard/status')) {
      return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
    }
    if (target.endsWith('/admin/status')) {
      return new Response(JSON.stringify({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        gateway: {
          devices: [],
          hosted: hostedPhase === 'ready'
            ? {
                enabled: true,
                ready: true,
                networkId: 'net-A',
                routeId: 'route-A',
                fqdn: 'd-neta.example.test',
                publicUrl: 'https://d-neta.example.test',
              }
            : { enabled: true, ready: false, networkId: null },
        },
        hostedGuidance: hostedPhase === 'ready'
          ? {
              mode: 'tls-passthrough',
              status: 'ready',
              reason: null,
              tlsMode: null,
              baseDomain: null,
              suggestedBaseDomain: null,
              tutorialUrl: null,
              networkId: 'net-A',
              gatewayConsoleUrl: 'https://gw.example.test',
            }
          : {
              mode: 'tls-passthrough',
              status: 'disabled',
              reason: 'disabled_by_user',
              tlsMode: null,
              baseDomain: null,
              suggestedBaseDomain: null,
              tutorialUrl: null,
              networkId: 'net-A',
              gatewayConsoleUrl: 'https://gw.example.test',
            },
      }), { status: 200 })
    }
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: 'net-A',
        gatewayOrigin: 'https://gw.example.test',
        peers: [],
      }), { status: 200 })
    }
    if (target.endsWith('/admin/hosted-ticket')) {
      mintRequests += 1
      if (holdNextTicket) {
        holdNextTicket = false
        return await new Promise((resolve) => { pendingTicketResolve = resolve })
      }
      ticketCounter += 1
      const loginUrl = nextLoginUrlOverride ?? `https://d-neta.example.test/lan-gate/hosted/redeem?ticket=fresh-${ticketCounter}#v=${ticketCounter}`
      nextLoginUrlOverride = null
      return new Response(JSON.stringify({
        ok: true,
        loginUrl,
        expiresAt: Date.now() + 60_000,
        networkId: 'net-A',
        routeId: 'route-A',
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const hGw = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: gwFetch,
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hGw.settle()
  hGw.collectNodes(hGw.getTree(), (n) => n.type === 'button' && hGw.textOf(n) === 'wizard.peer.rejoin')[0].props.onClick()
  await hGw.settle()

  const getOAuthProps = () => hGw.collectNodes(
    hGw.getTree(),
    (n) => typeof n.type === 'function' && n.props?.onMintHostedTicket !== undefined && n.props?.onNetworkContextChange !== undefined,
  )[0]?.props
  assert.ok(getOAuthProps())
  getOAuthProps().onNetworkContextChange('net-A')
  await hGw.settle()

  const hPeer = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: gwFetch,
    render: (mod) => {
      const latest = getOAuthProps()
      return mod.PeerSuccess({
        t: (k) => k,
        status: {
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: 'net-A',
          gatewayOrigin: 'https://gw.example.test',
          peers: [],
        },
        backLabel: 'back',
        onBack: () => {},
        onDone: () => {},
        hostedStatus: latest.hostedStatus,
        hostedStatusNetworkId: latest.hostedStatusNetworkId,
        hostedPresentation: latest.hostedPresentation,
        hostedTicket: latest.hostedTicket,
        hostedTicketBusy: latest.hostedTicketBusy,
        hostedTicketFailed: latest.hostedTicketFailed,
        onMintHostedTicket: latest.onMintHostedTicket,
      })
    },
  })
  await hPeer.settle()
  await hGw.settle()
  await hPeer.settle()

  // 1. Initial ready state auto-mints Ticket #1 with valid query & hash preserved
  assert.equal(mintRequests, 1)
  assert.ok(hPeer.textOf(hPeer.getTree()).includes('https://d-neta.example.test/lan-gate/hosted/redeem?ticket=fresh-1#v=1'))

  // 2. Start a manual refresh that stays in-flight, then transition to disabled -> clears inlineHostedTicket & invalidates in-flight mint
  holdNextTicket = true
  const refreshBtn = hPeer.collectNodes(hPeer.getTree(), (n) => n.type === 'button' && hPeer.textOf(n) === 'wizard.peer.success.qrRefreshBtn')[0]
  refreshBtn.props.onClick()
  await hGw.settle()
  assert.equal(mintRequests, 2)

  hostedPhase = 'disabled'
  hGw.runIntervals()
  await hGw.settle()
  await hPeer.settle()
  assert.equal(getOAuthProps().hostedTicket, null, 'leaving ready must immediately clear inlineHostedTicket')
  assert.ok(hPeer.textOf(hPeer.getTree()).includes('wizard.peer.pwaGuideDisabledByUser'))

  // Resolve the invalidated in-flight mint after disabled -> must be discarded!
  pendingTicketResolve(new Response(JSON.stringify({
    ok: true,
    loginUrl: 'https://d-neta.example.test/lan-gate/hosted/redeem?ticket=stale-inflight',
    expiresAt: Date.now() + 60_000,
    networkId: 'net-A',
    routeId: 'route-A',
  }), { status: 200 }))
  await hGw.settle()
  await hPeer.settle()
  assert.equal(getOAuthProps().hostedTicket, null, 'stale in-flight mint resolving after disable must be ignored')

  // 3. Re-enable same route -> mintedScopeRef reset allows automatic fresh Ticket #2 mint
  hostedPhase = 'ready'
  hGw.runIntervals()
  await hGw.settle()
  await hPeer.settle()
  await hGw.settle()
  await hPeer.settle()
  assert.equal(mintRequests, 3, 'returning to ready on the same route must auto-mint a fresh ticket')
  assert.ok(hPeer.textOf(hPeer.getTree()).includes('https://d-neta.example.test/lan-gate/hosted/redeem?ticket=fresh-2#v=2'))
  assert.equal(hPeer.textOf(hPeer.getTree()).includes('fresh-1'), false, 'old invalidated ticket must not be displayed')

  // 4. MF-9: GatewayWizard rejects javascript: / data: loginUrl returned by /admin/hosted-ticket
  for (const badUrl of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
    nextLoginUrlOverride = badUrl
    const btn = hPeer.collectNodes(
      hPeer.getTree(),
      (n) => n.type === 'button' && (hPeer.textOf(n) === 'wizard.peer.success.qrRefreshBtn' || hPeer.textOf(n) === 'wizard.peer.success.qrMintBtn'),
    )[0]
    btn.props.onClick()
    await hGw.settle()
    await hPeer.settle()
    assert.equal(getOAuthProps().hostedTicketFailed, true, `GatewayWizard must reject unsafe loginUrl: ${badUrl}`)
    assert.equal(hPeer.textOf(hPeer.getTree()).includes(badUrl), false)
  }

  hPeer.dispose()
  hGw.dispose()

  // 5. MF-9: PeerSuccess directly rejects poisoned javascript: readyUrl & loginUrl
  const hUnsafe = createComponentHarness(t, {
    entry: './client/wizard/PeerSuccess.js',
    fetch: async () => new Response('{}', { status: 200 }),
    render: (mod) => mod.PeerSuccess({
      t: (k) => k,
      status: {
        configured: true,
        nodeId: 'aa11bb22',
        gatewayState: 'authorized',
        networkId: 'net-A',
        peers: [],
      },
      backLabel: 'back',
      onBack: () => {},
      onDone: () => {},
      hostedStatus: { enabled: true, ready: true, networkId: 'net-A', routeId: 'route-A' },
      hostedStatusNetworkId: 'net-A',
      hostedPresentation: {
        readyUrl: 'javascript:alert(1)',
        readyMode: 'gateway-tls',
        guidanceReasonKey: null,
        guidanceTitleKey: null,
        showSelfHostedTutorial: false,
        hostedRoutesUsed: null,
        hostedRoutesLimit: null,
        guidance: null,
        tutorialUrl: null,
        consoleUrl: null,
      },
      hostedTicket: {
        loginUrl: 'javascript:alert(1)',
        qrDataUrl: 'data:image/png;base64,AA==',
        expiresAt: Date.now() + 60_000,
        networkId: 'net-A',
        routeId: 'route-A',
      },
    }),
  })
  await hUnsafe.settle()
  assert.equal(hUnsafe.collectNodes(hUnsafe.getTree(), (n) => n.props?.['data-state'] === 'ready').length, 0, 'PeerSuccess must reject javascript: readyUrl')
  assert.equal(hUnsafe.textOf(hUnsafe.getTree()).includes('javascript:'), false)
  hUnsafe.dispose()
})

test('R2 Item 5 (MF-5): GatewayWizard via-gateway preserves valid network-scoped guidance without peerView, while explicit left-network peerView hides stale guidance', async (t) => {
  const peerConfig = {
    subscribe: () => () => {},
    getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
    savedRoleIsClient: () => false,
    savedRoleIsPeer: () => true,
    rowRoleKnown: () => true,
    rowValue: (field) => (field === 'role' ? 'peer' : undefined),
  }
  const peerSnapshot = () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true })
  const peerRoleSnapshot = { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } }

  // 1. via-gateway: /client/peer/status is not polled (peerView stays undefined), valid guidance with networkId renders!
  let viaPeerStatusCalls = 0
  const hVia = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: false }), { status: 403 })
      }
      if (target.endsWith('/client/peer/status')) {
        viaPeerStatusCalls += 1
        return new Response(JSON.stringify({ ok: false }), { status: 403 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: true,
          peerOverview: {
            gatewayState: 'authorized',
            peerCount: 1,
            directCount: 1,
            relayCount: 0,
            mountedCount: 1,
          },
          gateway: { devices: [], hosted: { enabled: false, ready: false, networkId: null } },
          hostedGuidance: {
            mode: 'tls-passthrough',
            status: 'disabled',
            reason: 'hosted_route_limit_reached',
            tlsMode: null,
            baseDomain: null,
            suggestedBaseDomain: null,
            tutorialUrl: null,
            networkId: 'net-via-A',
            gatewayConsoleUrl: 'https://gw.example.test',
            hostedRoutesUsed: 1,
            hostedRoutesLimit: 1,
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k, vars) => (vars ? `${k}:${JSON.stringify(vars)}` : k),
      config: peerConfig,
      snapshot: peerSnapshot,
      roleSnapshot: peerRoleSnapshot,
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hVia.settle()
  assert.equal(hVia.collectNodes(hVia.getTree(), (n) => n.props?.['data-zen-remote'] === 'pwa-hosted-guidance').length, 1, 'via-gateway must preserve valid guidance with networkId')
  assert.ok(hVia.textOf(hVia.getTree()).includes('wizard.peer.pwaGuideRouteLimitReachedWithCount'))
  const callsAfterVia = viaPeerStatusCalls
  hVia.runIntervals()
  await hVia.settle()
  assert.equal(viaPeerStatusCalls, callsAfterVia, 'via-gateway must not poll local /client/peer/status once viaGateway is detected')
  hVia.dispose()

  // 2. Local view with explicit left-network (peerView loaded with configured: false, networkId: null): stale guidance with networkId MUST be hidden!
  const hLeft = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: false,
          nodeId: 'aa11bb22',
          gatewayState: 'unconfigured',
          networkId: null,
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: { devices: [], hosted: { enabled: false, ready: false, networkId: null } },
          hostedGuidance: {
            mode: 'tls-passthrough',
            status: 'disabled',
            reason: 'disabled_by_user',
            tlsMode: null,
            baseDomain: null,
            suggestedBaseDomain: null,
            tutorialUrl: null,
            networkId: 'net-stale-A',
            gatewayConsoleUrl: 'https://gw.example.test',
          },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: peerConfig,
      snapshot: peerSnapshot,
      roleSnapshot: peerRoleSnapshot,
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })
  await hLeft.settle()
  assert.equal(hLeft.collectNodes(hLeft.getTree(), (n) => n.props?.['data-zen-remote'] === 'pwa-hosted-guidance').length, 0, 'explicit left-network must hide stale guidance with networkId')
  hLeft.dispose()
})

test('R2 Item 7 (MF-8): mounted single-tree GatewayWizard + PeerSuccess with real React child-before-parent useEffect order preserves fresh ticket on ready -> disabled -> ready and direct network switch', async (t) => {
  let hostedPhase = 'ready'
  let currentNet = 'net-A'
  let currentRoute = 'route-A'
  let currentHost = 'd-neta.example.test'
  let ticketCounter = 0
  let mintRequests = 0
  const events = []

  const h = createComponentHarness(t, {
    entry: './client/wizard/GatewayWizard.js',
    extraEntries: ['./client/wizard/PeerSuccess.js'],
    childEffectsBeforeParent: true,
    onEffectFlush: (who) => { events.push(`effect:${who}`) },
    child: {
      select: (tree, { collectNodes }) => {
        const oauth = collectNodes(
          tree,
          (n) => typeof n.type === 'function' && n.props?.onMintHostedTicket !== undefined && n.props?.onNetworkContextChange !== undefined,
        )[0]
        if (!oauth) return null
        return oauth.props
      },
      render: (latest, { extraModules }) => {
        const [peerMod] = extraModules
        return peerMod.PeerSuccess({
          t: (k) => k,
          status: {
            configured: true,
            nodeId: 'aa11bb22',
            gatewayState: 'authorized',
            networkId: currentNet,
            gatewayOrigin: 'https://gw.example.test',
            peers: [],
          },
          backLabel: 'back',
          onBack: () => {},
          onDone: () => {},
          hostedStatus: latest.hostedStatus,
          hostedStatusNetworkId: latest.hostedStatusNetworkId,
          hostedPresentation: latest.hostedPresentation,
          hostedTicket: latest.hostedTicket,
          hostedTicketBusy: latest.hostedTicketBusy,
          hostedTicketFailed: latest.hostedTicketFailed,
          onMintHostedTicket: () => {
            events.push(`mint:${currentNet}`)
            latest.onMintHostedTicket()
          },
        })
      },
    },
    fetch: async (url) => {
      const target = String(url)
      if (target.endsWith('/wizard/status')) {
        return new Response(JSON.stringify({ ok: true, mode: 'off', gatewayActualPort: 3088 }), { status: 200 })
      }
      if (target.endsWith('/client/peer/status')) {
        return new Response(JSON.stringify({
          configured: true,
          nodeId: 'aa11bb22',
          gatewayState: 'authorized',
          networkId: currentNet,
          gatewayOrigin: 'https://gw.example.test',
          peers: [],
        }), { status: 200 })
      }
      if (target.endsWith('/admin/status')) {
        return new Response(JSON.stringify({
          ok: true,
          gatewayReachable: true,
          viaGateway: false,
          gateway: {
            devices: [],
            hosted: hostedPhase === 'ready'
              ? {
                  enabled: true,
                  ready: true,
                  networkId: currentNet,
                  routeId: currentRoute,
                  fqdn: currentHost,
                  publicUrl: `https://${currentHost}`,
                }
              : { enabled: true, ready: false, networkId: null },
          },
          hostedGuidance: hostedPhase === 'ready'
            ? {
                mode: 'tls-passthrough',
                status: 'ready',
                reason: null,
                tlsMode: null,
                baseDomain: null,
                suggestedBaseDomain: null,
                tutorialUrl: null,
                networkId: currentNet,
                gatewayConsoleUrl: 'https://gw.example.test',
              }
            : {
                mode: 'tls-passthrough',
                status: 'disabled',
                reason: 'disabled_by_user',
                tlsMode: null,
                baseDomain: null,
                suggestedBaseDomain: null,
                tutorialUrl: null,
                networkId: currentNet,
                gatewayConsoleUrl: 'https://gw.example.test',
              },
        }), { status: 200 })
      }
      if (target.endsWith('/admin/hosted-ticket')) {
        mintRequests += 1
        ticketCounter += 1
        return new Response(JSON.stringify({
          ok: true,
          loginUrl: `https://${currentHost}/lan-gate/hosted/redeem?ticket=fresh-${currentNet}-${ticketCounter}`,
          expiresAt: Date.now() + 60_000,
          networkId: currentNet,
          routeId: currentRoute,
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
    render: (mod) => mod.GatewayWizard({
      t: (k) => k,
      config: {
        subscribe: () => () => {},
        getSnapshot: () => ({ scopeStatus: 'ready', deviceToken: { configured: false } }),
        savedRoleIsClient: () => false,
        savedRoleIsPeer: () => true,
        rowRoleKnown: () => true,
        rowValue: (field) => (field === 'role' ? 'peer' : undefined),
      },
      snapshot: () => ({ status: 'ready', value: { role: 'peer' }, base: {}, user: { role: 'peer' }, revision: 1, writable: true }),
      roleSnapshot: { role: { effective: 'peer', fromEnv: false }, host: { effective: '127.0.0.1' }, port: { effective: 3088 }, deviceToken: { configured: false } },
      saveRowFields: async () => true,
      reconcileClientConfig: () => {},
    }),
  })

  // Open wizard modal so parent GatewayWizard and child PeerSuccess mount together in one tree
  await h.settle()
  h.collectNodes(h.getTree(), (n) => n.type === 'button' && h.textOf(n) === 'wizard.peer.rejoin')[0].props.onClick()
  await h.settle()

  // 1. Initial ready state mints fresh-net-A-1 even when child effect runs before parent effect on the same commit
  assert.equal(mintRequests, 1)
  assert.ok(h.textOf(h.getChildTree()).includes('ticket=fresh-net-A-1'), 'initial ready ticket must survive child-before-parent effect order')

  // 2. Transition ready -> disabled: clears inlineHostedTicket and shows disabled guidance
  hostedPhase = 'disabled'
  h.runIntervals()
  await h.settle()
  assert.equal(h.textOf(h.getChildTree()).includes('ticket=fresh-net-A-1'), false, 'disabled transition must clear ticket')
  assert.ok(h.textOf(h.getChildTree()).includes('wizard.peer.pwaGuideDisabledByUser'))

  // 3. Transition disabled -> ready: child PeerSuccess useEffect runs BEFORE parent GatewayWizard useEffect on the same commit!
  events.length = 0
  hostedPhase = 'ready'
  h.runIntervals()
  await h.settle()
  const mintIdx = events.indexOf('mint:net-A')
  const parentAfterMintIdx = events.indexOf('effect:parent', mintIdx + 1)
  assert.ok(mintIdx >= 0, 'child PeerSuccess must trigger mint on recovery commit')
  assert.ok(parentAfterMintIdx > mintIdx, `expected parent useEffect to run AFTER child mint on the same commit, got ${JSON.stringify(events)}`)
  assert.equal(mintRequests, 2)
  assert.ok(
    h.textOf(h.getChildTree()).includes('ticket=fresh-net-A-2'),
    'freshly minted recovery ticket must NOT be dropped when parent useEffect runs after child useEffect',
  )

  // 4. Direct switch ready(net-A) -> ready(net-B) in one commit without intermediate disabled frame
  events.length = 0
  currentNet = 'net-B'
  currentRoute = 'route-B'
  currentHost = 'd-netb.example.test'
  h.runIntervals()
  await h.settle()
  assert.ok(events.includes('mint:net-B'), 'child PeerSuccess must trigger fresh mint for net-B')
  assert.equal(mintRequests, 3)
  assert.ok(
    h.textOf(h.getChildTree()).includes('ticket=fresh-net-B-3'),
    'fresh net-B ticket must survive child-before-parent effect order on direct ready(A) -> ready(B) switch',
  )
  assert.equal(h.textOf(h.getChildTree()).includes('fresh-net-A-2'), false, 'old net-A ticket must not remain')
  h.dispose()
})


