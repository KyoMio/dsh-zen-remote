'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const ROOT = join(__dirname, '..')
const stripJsxComments = (src) => src.replace(/\{\/\*[\s\S]*?\*\//g, '')
const source = stripJsxComments(readFileSync(join(ROOT, 'src', 'client', 'settings', 'SettingsSection.tsx'), 'utf8'))
const wizardSrc = stripJsxComments(readFileSync(join(ROOT, 'src', 'client', 'wizard', 'GatewayWizard.tsx'), 'utf8'))
  + '\n'
  + stripJsxComments(readFileSync(join(ROOT, 'src', 'client', 'wizard', 'PeerAdvancedJoin.tsx'), 'utf8'))
const css = readFileSync(join(ROOT, 'src', 'client', 'settings', 'settings-css.ts'), 'utf8')
const locales = readFileSync(join(ROOT, 'src', 'client', 'locales.ts'), 'utf8')

function fnBody(name) {
  const at = source.indexOf(`const ${name} = async`)
  assert.notEqual(at, -1, `${name} exists`)
  const next = source.slice(at + 1).search(/\n\s+const /)
  return next === -1 ? source.slice(at) : source.slice(at, at + 1 + next)
}

test('T57: device name renders once in the ROLE card before host-only groups, not in share card', () => {
  const renders = (source.match(/text\(\s*form\.serverName/g) ?? []).length
  assert.equal(renders, 1, `the name field renders exactly once (found ${renders})`)

  const roleTitleAt = source.indexOf("t('settings.roleTitle')")
  const renderAt = source.search(/text\(\s*form\.serverName/)
  const gatewayAt = source.indexOf("t('settings.gatewayTitle')")
  const shareAt = source.indexOf("t('settings.shareTitle')")
  const idleAt = source.indexOf('text(form.idleHours')
  for (const [label, at] of [['roleTitle', roleTitleAt], ['the field', renderAt], ['gatewayTitle', gatewayAt], ['shareTitle', shareAt], ['idleHours', idleAt]]) {
    assert.notEqual(at, -1, `${label} present`)
  }
  assert.ok(renderAt > roleTitleAt && renderAt < gatewayAt)
  assert.ok(shareAt > renderAt && idleAt > shareAt)

  const shareBranch = source.slice(shareAt, source.indexOf('</SettingsForm>', shareAt))
  assert.ok(!shareBranch.includes('form.serverName'))
  assert.ok(source.includes("clientRole ? 'settings.fieldServerNameHintClient' : 'settings.fieldServerNameHint'"))
})

test('T57/T60/MS-7: pairing area has no separate name box, runClaim sends claimDeviceNameOf and does not write row', () => {
  assert.ok(!source.includes('zr-settings-client-name'))
  assert.ok(!source.includes('pairName'))
  assert.ok(!source.includes('shouldFollowServerDeviceName'))
  assert.ok(!source.includes('followServerDeviceName'))
  assert.ok(!source.includes('rowDeviceName'))
  assert.ok(!source.includes('writeDeviceName'))
  assert.ok(!source.includes('config.writeClientPairing('))
  assert.ok(!source.includes('claimWriteFailed'))
  assert.ok(!source.includes('body.token'))
  assert.ok(!locales.includes("'settings.client.deviceName'"))
  assert.ok(!locales.includes("'settings.client.failWrite'"))

  const claimAt = source.indexOf('const claimName = claimDeviceNameOf(')
  assert.notEqual(claimAt, -1)
  const claimLine = source.slice(claimAt, source.indexOf(')', claimAt) + 1)
  assert.ok(claimLine.includes('form.serverName.text'))
  assert.ok(claimLine.includes("'settings.client.deviceNameDefault'"))
  assert.notEqual(source.indexOf('name: claimName,', claimAt), -1)

  const runClaimAt = source.indexOf('const runClaim = async')
  assert.notEqual(runClaimAt, -1)
  const okAt = source.indexOf('body.ok === true', runClaimAt)
  const claimEnd = source.indexOf('const runUnpair', runClaimAt)
  const successBlock = source.slice(okAt, claimEnd)
  assert.ok(successBlock.includes("setPairCode('')"))
  assert.ok(successBlock.includes('loadClientStatus()'))
  const reloadAt = source.indexOf('shouldReloadAfterClientActivation({', runClaimAt)
  assert.notEqual(reloadAt, -1)
  assert.ok(source.slice(runClaimAt, reloadAt).includes('streamInterceptAlreadyActive'))

  const allowedAt = source.indexOf('canSubmitClientPairing({')
  assert.notEqual(allowedAt, -1)
  assert.ok(source.slice(allowedAt, source.indexOf('})', allowedAt)).includes('deviceNameInvalid: form.serverName.invalid'))
  assert.ok(source.includes('limit-reached'))

  const buttonAt = source.indexOf("t('settings.client.pair')}")
  const hintAt = source.indexOf("t('settings.client.fixDeviceName')")
  assert.ok(buttonAt !== -1 && hintAt !== -1 && hintAt > buttonAt)
  assert.ok(source.includes("form.serverName.invalid ? t('settings.client.fixDeviceName') : null"))
})

test('T59: backend volatile-update listener broadcasts committed serverName once', () => {
  const index = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf8')
  const watcherAt = index.indexOf("'dsh-zen-remote: relay credentials watcher'")
  assert.notEqual(watcherAt, -1)
  const effectSource = index.slice(index.indexOf("ctx.on('loader/volatile-update'"), watcherAt)
  assert.ok(effectSource.includes('volatileUpdateTouchesServerName(paths)'))
  assert.ok(effectSource.includes('queueDeviceNameAll'))
  assert.ok(effectSource.includes('unwrapVolatile(row.serverName)'))
  assert.equal(index.split('relayPool.queueDeviceNameAll(').length - 1, 1)
})

test('push switches use Switch and disable dependent switches when pushEnabled is off', () => {
  assert.ok(!source.includes('type="checkbox"'))
  assert.ok(source.includes("const pushOff = form.pushEnabled.text !== 'true'"))
  assert.ok(source.includes("checked={!parentDisabled && state.text === 'true'}"))
  for (const field of ['pushSessionName', 'pushSummary', 'pushTurnEnd', 'pushTool']) {
    assert.match(source, new RegExp(`bool\\(form\\.${field},\\s*'${field}',[^\\n]+,\\s*pushOff\\)`))
  }
})

test('MS-7: pool header, red limit alert, paired-server rows, per-row actions, and diagnostics', () => {
  assert.ok(source.includes("t('settings.client.poolCount'"))
  assert.ok(source.includes("t('settings.client.poolCapNote'"))
  assert.notEqual(source.indexOf('zr-settings-limit-alert'), -1)
  assert.ok(source.includes('limitReached === true'))

  const ruleAt = css.indexOf('.zr-settings-limit-alert')
  assert.notEqual(ruleAt, -1)
  const rule = css.slice(ruleAt, css.indexOf('}', ruleAt))
  assert.ok(rule.includes('font-weight: 700'))
  assert.ok(rule.includes('--dsw-alias-state-error-primary'))
  assert.notEqual(css.indexOf('.zr-settings-badge[data-invalid="true"]'), -1)

  assert.ok(source.includes("t('settings.client.serversTitle'"))
  assert.ok(source.includes("t('settings.client.serversEmpty'"))
  assert.ok(source.includes('className="zr-settings-device" key={server.entryId}'))
  assert.ok(source.includes('clientView?.servers ?? []'))
  assert.ok(source.includes('server.displayName'))
  assert.ok(source.includes('server.serverUrl'))

  const reconnect = fnBody('runEntryReconnect')
  assert.ok(reconnect.includes('CLIENT_RECONNECT_ROUTE'))
  assert.ok(reconnect.includes('JSON.stringify({ entryId })'))
  assert.ok(source.includes('runEntryReconnect(server.entryId)'))
  assert.ok(source.includes('server.nextRetryAt === undefined'))

  const repairAt = source.indexOf('const repurposeServer')
  assert.notEqual(repairAt, -1)
  const repairBlock = source.slice(repairAt, repairAt + 600)
  assert.ok(repairBlock.includes('setPairUrl(server.serverUrl)'))
  assert.ok(repairBlock.includes("setPairCode('')"))
  assert.ok(repairBlock.includes('.focus()'))

  const remove = fnBody('runUnpairEntry')
  assert.ok(remove.includes('confirmDialog('))
  assert.ok(remove.includes("t('settings.client.unpairServerConfirm')"))
  assert.ok(remove.includes('CLIENT_UNPAIR_ROUTE'))
  assert.ok(remove.includes('JSON.stringify({ entryId })'))
  assert.ok(remove.includes('loadClientStatus()'))
  assert.ok(source.includes('runUnpairEntry(server.entryId)'))

  const removeAll = fnBody('runUnpairAllServers')
  assert.ok(removeAll.includes('confirmDialog('))
  assert.ok(removeAll.includes("t('settings.client.unpairAllServersConfirm')"))
  assert.ok(removeAll.includes('JSON.stringify({ all: true })'))
  assert.ok(source.includes("t('settings.client.unpairAllServers')"))
  assert.ok(source.includes('serverRows.length > 0 && ('))

  assert.ok(source.includes("t('settings.client.diagInterceptInstalled')"))
  assert.ok(source.includes("t('settings.client.diagRemoteDrop'"))
  assert.ok(source.includes("t('settings.client.diagUploadRedirect'"))
  assert.ok(source.includes("t('settings.client.serverDiagTitle'"))
  const diagAt = source.indexOf("t('settings.client.serverDiagTitle'")
  const serverDiagBlock = source.slice(diagAt)
  assert.ok(serverDiagBlock.includes('server.lastError'))
  assert.ok(serverDiagBlock.includes('server.compat'))
  assert.ok(serverDiagBlock.includes('server.pluginBridge'))
  assert.ok(source.includes('legacyTopDiag'))
})

test('PAS-6b & T6: peer revoked banner, email login, logLevel select, no local RTT field in SettingsSection & GatewayWizard', () => {
  assert.equal(source.includes('CLIENT_PEER_DISMISS_REVOKED_ROUTE'), true)
  assert.equal(source.includes('wizard.peer.revokedBanner'), true)
  assert.equal(source.includes('wizard.peer.gatewayEmail'), true)
  assert.equal(source.includes('settings.fieldLogLevel'), true)
  assert.equal(source.includes('settings.fieldPeerDirectMaxRttMs'), false)
  assert.equal(source.includes('wizard.peer.devicePathRelayDemoted'), true)
  assert.equal(wizardSrc.includes('CLIENT_PEER_DISMISS_REVOKED_ROUTE'), true)
  assert.equal(wizardSrc.includes('wizard.peer.revokedBanner'), true)
  assert.equal(wizardSrc.includes('wizard.peer.gatewayEmail'), true)
})

test('alpha.4: allowRemoteEnvironments toggle is wired in both SettingsSection and GatewayWizard', () => {
  assert.equal(source.includes("bool(form.allowRemoteEnvironments, 'allowRemoteEnvironments'"), true)
  assert.equal(wizardSrc.includes('allowRemoteEnvironments'), true)
  assert.equal(wizardSrc.includes("t('wizard.allowRemoteEnvironments')"), true)
  assert.equal(wizardSrc.includes("t('settings.fieldAllowRemoteEnvironments')"), true)
})

test('Unit 5: allowRemoteWorkspaceManage and remoteWorkspaceRoots render in host/peer share block with validation and reset', () => {
  const shareTitleAt = source.indexOf("t('settings.shareTitle')")
  const clientGateAt = source.lastIndexOf('{!clientRole && (', shareTitleAt)
  const bridgeTitleAt = source.indexOf("t('settings.bridge.title')", shareTitleAt)
  assert.ok(clientGateAt !== -1 && shareTitleAt > clientGateAt && bridgeTitleAt > shareTitleAt)

  const shareBlock = source.slice(shareTitleAt, bridgeTitleAt)
  assert.ok(shareBlock.includes("bool(form.allowRemoteWorkspaceManage, 'allowRemoteWorkspaceManage'"))
  assert.ok(shareBlock.includes("textarea(form.remoteWorkspaceRoots, 'remoteWorkspaceRoots'"))
  assert.ok(shareBlock.includes("form.allowRemoteWorkspaceManage.text !== 'true'"))
  assert.ok(shareBlock.includes("t('settings.invalidWorkspaceRoots')"))

  const textareaFnAt = source.indexOf('const textarea = (')
  assert.notEqual(textareaFnAt, -1)
  const textareaFn = source.slice(textareaFnAt, source.indexOf('const bool = (', textareaFnAt))
  assert.ok(textareaFn.includes('config.resetField(field)'))
  assert.ok(textareaFn.includes('config.stage(field, e.currentTarget.value)'))
  assert.ok(textareaFn.includes('zr-settings-textarea'))
  assert.ok(css.includes('.zr-settings-textarea'))
  assert.ok(textareaFn.includes('headExtra='))

  assert.ok(wizardSrc.includes('allowRemoteWorkspaceManage'))
  assert.ok(wizardSrc.includes('remoteWorkspaceRoots'))
  assert.ok(wizardSrc.includes("t('wizard.allowRemoteWorkspaceManage')"))
  assert.ok(wizardSrc.includes("t('settings.fieldAllowRemoteWorkspaceManage')"))
  assert.ok(wizardSrc.includes("t('settings.fieldRemoteWorkspaceRoots')"))
  assert.ok(wizardSrc.includes("t('settings.invalidWorkspaceRoots')"))
})

test('SettingsSection: hosted URL & ticket copy handle failure, retry, network-switch reset, and regeneration disable/reset', async (t) => {
  const {
    createHookRuntime,
    findAll,
    findOne,
    loadClientModule,
    makeJsxRuntime,
    textOf,
  } = await import('./helpers/client-bundle-harness.mjs')
  const { ZenRemoteSettingsForm } = await import('../src/client-data/settings-form.ts')
  const { zh } = await import('../src/client/locales.ts')

  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const savedIsSecureContext = Object.getOwnPropertyDescriptor(globalThis, 'isSecureContext')
  const savedFetch = globalThis.fetch
  let runtime = null
  let form = null
  t.after(() => {
    form?.dispose()
    runtime?.cleanup()
    const restore = (key, desc) => {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
    restore('document', savedDocument)
    restore('navigator', savedNavigator)
    restore('isSecureContext', savedIsSecureContext)
    globalThis.fetch = savedFetch
  })

  let clipboardShouldSucceed = false
  let execCommandCalls = 0
  const copiedTexts = []
  Object.defineProperty(globalThis, 'isSecureContext', { value: true, configurable: true, writable: true })
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      clipboard: {
        writeText: async (text) => {
          copiedTexts.push(text)
          if (!clipboardShouldSucceed) throw new Error('clipboard denied')
        },
      },
    },
    configurable: true,
    writable: true,
  })
  const docStub = {
    visibilityState: 'visible',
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
    execCommand(cmd) {
      if (cmd === 'copy') execCommandCalls += 1
      return false
    },
  }
  Object.defineProperty(globalThis, 'document', { value: docStub, configurable: true, writable: true })

  let currentNetworkId = 'net-A'
  let ticketDeferred = null
  const makeDeferred = () => {
    let resolve
    const promise = new Promise((r) => { resolve = r })
    return { promise, resolve }
  }
  globalThis.fetch = async (url) => {
    const target = String(url)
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
            networkId: currentNetworkId,
            routeId: `route-${currentNetworkId}`,
            fqdn: `d-${currentNetworkId}.example.test`,
          },
        },
        config: { values: { role: 'peer' }, sources: {} },
      }), { status: 200 })
    }
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'n1',
        gatewayState: 'authorized',
        networkId: currentNetworkId,
        gatewayOrigin: 'https://self.example.test',
        peers: [],
      }), { status: 200 })
    }
    if (target.endsWith('/admin/hosted-ticket')) {
      ticketDeferred = makeDeferred()
      return await ticketDeferred.promise
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  runtime = createHookRuntime({ expand: new Set(['SettingsSectionPage']) })
  const localData = new Map()
  const intervals = new Map()
  let nextIntervalId = 1
  const win = {
    setInterval: (fn) => {
      const id = nextIntervalId++
      intervals.set(id, fn)
      return id
    },
    clearInterval: (id) => { intervals.delete(id) },
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    confirm: () => true,
    localStorage: {
      getItem: (k) => (localData.has(k) ? localData.get(k) : null),
      setItem: (k, v) => { localData.set(k, String(v)) },
      removeItem: (k) => { localData.delete(k) },
    },
    location: { reload() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const mod = loadClientModule('./client/settings/SettingsSection.js', {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: 'Button',
      Switch: 'Switch',
      SettingsValueField: 'SettingsValueField',
      SettingsForm: 'SettingsForm',
    },
  }, win)

  const rowValue = { role: 'peer' }
  form = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const render = () => runtime.render(() => {
    const rootEl = mod.SettingsSection({
      view: 'full',
      runtime: { status: 'ready', writable: true },
      config: form,
      shares,
      t: (key) => zh[key] ?? key,
    })
    return rootEl.type(rootEl.props)
  })

  await runtime.settle(render, 10)
  let tree = render()
  const isBtn = (n) => (n.type === 'button' || n.type === 'Button') && typeof n.props?.onClick === 'function'
  const findBtn = (label) => findOne(tree, (n) => isBtn(n) && textOf(n) === label)
  const copyErrorHints = () => findAll(
    tree,
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && n.props?.role === 'alert' && textOf(n) === zh['wizard.card.copyFailed'],
  )

  // 1) Hosted URL copy failure shows error alert (and actually runs execCommand fallback).
  const urlCopyBtn = findBtn(zh['wizard.peer.pwaCopyUrl'])
  assert.ok(urlCopyBtn, 'SettingsSection renders hosted URL copy button')
  urlCopyBtn.props.onClick()
  await runtime.settle(render, 10)
  tree = render()
  assert.equal(execCommandCalls, 1)
  assert.equal(copyErrorHints().length, 1, 'SettingsSection renders error hint when hostedUrlCopy fails')

  // 2) Minting a hosted ticket and clicking ticket copy when clipboard fails shows ticket error hint.
  const mintBtn = findBtn(zh['wizard.peer.pwaDirectQr'])
  assert.ok(mintBtn)
  mintBtn.props.onClick()
  await runtime.settle(render, 6)
  ticketDeferred.resolve(new Response(JSON.stringify({
    ok: true,
    loginUrl: 'https://d-net-A.example.test/lan-gate/hosted/redeem?ticket=t1',
    expiresAt: Date.now() + 60_000,
    networkId: 'net-A',
    routeId: 'route-net-A',
  }), { status: 200 }))
  await runtime.settle(render, 10)
  tree = render()
  const ticketBox = () => findOne(tree, (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket')
  assert.ok(ticketBox(), 'hosted ticket box renders')
  const ticketCopyBtn = () => findOne(
    ticketBox(),
    (n) => isBtn(n) && (textOf(n) === zh['wizard.peer.pwaTicketCopy'] || textOf(n) === zh['wizard.card.copied']),
  )
  ticketCopyBtn().props.onClick()
  await runtime.settle(render, 10)
  tree = render()
  assert.equal(copiedTexts.at(-1), 'https://d-net-A.example.test/lan-gate/hosted/redeem?ticket=t1')
  const ticketErrors = () => findAll(
    ticketBox(),
    (n) => n.props?.className === 'zr-settings-hint' && n.props?.['data-invalid'] === 'true' && n.props?.role === 'alert' && textOf(n) === zh['wizard.card.copyFailed'],
  )
  assert.equal(ticketErrors().length, 1, 'SettingsSection renders error hint when hostedTicketCopy fails')

  // 3) Retry succeeds -> copied state; then regenerate ticket -> copy button disabled during busy and reset when new ticket arrives (M3).
  clipboardShouldSucceed = true
  ticketCopyBtn().props.onClick()
  await runtime.settle(render, 10)
  tree = render()
  assert.equal(ticketErrors().length, 0)
  assert.equal(textOf(ticketCopyBtn()), zh['wizard.card.copied'])

  findBtn(zh['wizard.peer.pwaDirectQr']).props.onClick()
  await runtime.settle(render, 6)
  tree = render()
  assert.equal(ticketCopyBtn().props.disabled, true, 'old ticket copy button is disabled while regenerating')
  ticketDeferred.resolve(new Response(JSON.stringify({
    ok: true,
    loginUrl: 'https://d-net-A.example.test/lan-gate/hosted/redeem?ticket=t2',
    expiresAt: Date.now() + 60_000,
    networkId: 'net-A',
    routeId: 'route-net-A',
  }), { status: 200 }))
  await runtime.settle(render, 10)
  tree = render()
  assert.equal(textOf(ticketCopyBtn()), zh['wizard.peer.pwaTicketCopy'], 'new ticket must not show stale copied state')
  assert.equal(ticketCopyBtn().props.disabled, false)

  // 4) Switching network resets hostedUrlCopy error feedback (M4).
  assert.equal(copyErrorHints().length, 1, 'hostedUrlCopy error still active on net-A')
  currentNetworkId = 'net-B'
  for (const fn of [...intervals.values()]) fn()
  await runtime.settle(render, 12)
  tree = render()
  assert.equal(copyErrorHints().length, 0, 'switching from net-A to net-B clears stale hostedUrlCopy error')
})

test('MF-7 & MF-9: SettingsSection keeps 5000ms peer admin-status polling when hosted gateway is disabled, recovers automatically, and rejects non-HTTP(S)/cross-origin loginUrl', async (t) => {
  const {
    createHookRuntime,
    findAll,
    findOne,
    loadClientModule,
    makeJsxRuntime,
    textOf,
  } = await import('./helpers/client-bundle-harness.mjs')
  const { ZenRemoteSettingsForm } = await import('../src/client-data/settings-form.ts')
  const { zh } = await import('../src/client/locales.ts')

  const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const savedFetch = globalThis.fetch
  let runtime = null
  let form = null
  t.after(() => {
    form?.dispose()
    runtime?.cleanup()
    if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument)
    else delete globalThis.document
    globalThis.fetch = savedFetch
  })

  Object.defineProperty(globalThis, 'document', {
    value: {
      visibilityState: 'visible',
      body: { appendChild(n) { return n }, removeChild(n) { return n } },
      activeElement: null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
    },
    configurable: true,
    writable: true,
  })

  let hostedEnabled = false
  let adminStatusFetches = 0
  let nextTicketLoginUrl = 'javascript:alert(1)'
  globalThis.fetch = async (url) => {
    const target = String(url)
    if (target.endsWith('/admin/status')) {
      adminStatusFetches += 1
      return new Response(JSON.stringify({
        ok: true,
        gatewayReachable: true,
        viaGateway: false,
        gateway: {
          devices: [],
          hosted: hostedEnabled
            ? {
                enabled: true,
                ready: true,
                networkId: 'net-recover',
                routeId: 'route-recover',
                fqdn: 'd-recover.example.test',
                publicUrl: 'https://d-recover.example.test',
              }
            : { enabled: false, ready: false, networkId: null },
        },
        hostedGuidance: hostedEnabled
          ? {
              mode: 'gateway-tls',
              status: 'ready',
              reason: null,
              tlsMode: 'native',
              baseDomain: 'example.test',
              suggestedBaseDomain: null,
              tutorialUrl: null,
              networkId: 'net-recover',
              gatewayConsoleUrl: 'https://gw.example.test',
            }
          : {
              mode: 'gateway-tls',
              status: 'disabled',
              reason: 'disabled_by_user',
              tlsMode: null,
              baseDomain: null,
              suggestedBaseDomain: null,
              tutorialUrl: null,
              networkId: 'net-recover',
              gatewayConsoleUrl: 'https://gw.example.test',
            },
        config: { values: { role: 'peer' }, sources: {} },
      }), { status: 200 })
    }
    if (target.endsWith('/client/peer/status')) {
      return new Response(JSON.stringify({
        configured: true,
        nodeId: 'n1',
        gatewayState: 'authorized',
        networkId: 'net-recover',
        gatewayOrigin: 'https://gw.example.test',
        peers: [],
      }), { status: 200 })
    }
    if (target.endsWith('/admin/hosted-ticket')) {
      return new Response(JSON.stringify({
        ok: true,
        loginUrl: nextTicketLoginUrl,
        expiresAt: Date.now() + 60_000,
        networkId: 'net-recover',
        routeId: 'route-recover',
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  runtime = createHookRuntime({ expand: new Set(['SettingsSectionPage']) })
  const intervals = new Map()
  let nextIntervalId = 1
  const win = {
    setInterval: (fn, delay) => {
      const id = nextIntervalId++
      intervals.set(id, { fn, delay })
      return id
    },
    clearInterval: (id) => { intervals.delete(id) },
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
    confirm: () => true,
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    location: { reload() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const mod = loadClientModule('./client/settings/SettingsSection.js', {
    react: runtime.react,
    'react/jsx-runtime': makeJsxRuntime(),
    '@deepseek-ai/dsh-client-ui-primitives': {
      Button: 'Button',
      Switch: 'Switch',
      SettingsValueField: 'SettingsValueField',
      SettingsForm: 'SettingsForm',
    },
  }, win)

  const rowValue = { role: 'peer' }
  form = new ZenRemoteSettingsForm({
    getSnapshot: () => ({ status: 'ready', value: rowValue, base: {}, user: rowValue, revision: 1, writable: true }),
    subscribe: () => () => {},
    mutate: async () => true,
  })
  const shares = {
    subscribe: () => () => {},
    getSnapshot: () => ({ ready: true, role: 'peer', entries: [] }),
    unshare: async () => ({ ok: true }),
    unshareAll: async () => ({ ok: true }),
  }
  const render = () => runtime.render(() => {
    const rootEl = mod.SettingsSection({
      view: 'full',
      runtime: { status: 'ready', writable: true },
      config: form,
      shares,
      t: (key) => zh[key] ?? key,
    })
    return rootEl.type(rootEl.props)
  })

  await runtime.settle(render, 10)
  let tree = render()
  assert.ok(findOne(tree, (n) => n.props?.['data-zen-remote'] === 'pwa-hosted-guidance'), 'initial disabled guidance renders')
  assert.equal(findAll(tree, (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready').length, 0)
  const delaysBefore = [...intervals.values()].map((i) => i.delay)
  assert.ok(delaysBefore.filter((d) => d === 5000).length >= 2, 'peer SettingsSection must keep 5000ms admin-status polling alongside 5000ms peer-status polling when hosted gateway is disabled')

  // Flip backend to recovered ready state and tick intervals -> must recover without manual reload
  hostedEnabled = true
  const fetchesBeforeTick = adminStatusFetches
  for (const { fn } of [...intervals.values()]) fn()
  await runtime.settle(render, 12)
  tree = render()
  assert.ok(adminStatusFetches > fetchesBeforeTick, 'admin status polling tick must re-fetch /admin/status')
  assert.ok(findOne(tree, (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ready'), 'SettingsSection must automatically show ready state on recovery')
  assert.ok([...intervals.values()].some((i) => i.delay === 2500), 'polling accelerates to 2500ms once hosted gateway is enabled')

  // MF-9: poisoned loginUrl (javascript:, data:, cross-origin) rejected; valid HTTPS ticket URL accepted
  const isBtn = (n) => (n.type === 'button' || n.type === 'Button') && typeof n.props?.onClick === 'function'
  const mintBtn = () => findOne(tree, (n) => isBtn(n) && textOf(n) === zh['wizard.peer.pwaDirectQr'])
  for (const badUrl of [
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'https://evil.example.test/lan-gate/hosted/redeem?ticket=bad',
  ]) {
    nextTicketLoginUrl = badUrl
    mintBtn().props.onClick()
    await runtime.settle(render, 10)
    tree = render()
    assert.equal(findAll(tree, (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket').length, 0, `must reject unsafe loginUrl: ${badUrl}`)
  }

  nextTicketLoginUrl = 'https://d-recover.example.test/lan-gate/hosted/redeem?ticket=valid-1#frag=ok'
  mintBtn().props.onClick()
  await runtime.settle(render, 10)
  tree = render()
  const ticketBox = findOne(tree, (n) => n.props?.['data-zen-remote'] === 'settings-hosted-ticket')
  assert.ok(ticketBox, 'valid HTTPS ticket URL must render settings-hosted-ticket')
  assert.ok(textOf(ticketBox).includes(nextTicketLoginUrl))
})
