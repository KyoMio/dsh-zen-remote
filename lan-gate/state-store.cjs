'use strict'

const os = require('node:os')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { renameWithRetrySync } = require('./fs-atomic-core.cjs')

// Windows pins the working directory. lan-gate-server.cjs releases the plugin
// directory after startup (see releasePackageCwd there), so a relative DSH_HOME
// must stay anchored to the original launch directory, which is the package root.
const STATE_PKG_ROOT = path.resolve(__dirname, '..')
const releasePackageCwd = process.platform === 'win32' && path.relative(process.cwd(), STATE_PKG_ROOT) === ''
function launchPath(file) { return releasePackageCwd ? path.resolve(STATE_PKG_ROOT, file) : file }

function dshHome() {
  return launchPath(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
}

function stateFile() {
  return path.join(dshHome(), 'lan-gate-state.json')
}

function runtimePortFile() {
  return path.join(dshHome(), 'lan-gate-runtime.json')
}

function replaceLoneSurrogates(s) {
  var out = ''
  for (var i = 0; i < s.length; i++) {
    var code = s.charCodeAt(i)
    var isHigh = code >= 0xD800 && code <= 0xDBFF
    var isLow = code >= 0xDC00 && code <= 0xDFFF
    if (isHigh && i + 1 < s.length) {
      var next = s.charCodeAt(i + 1)
      if (next >= 0xDC00 && next <= 0xDFFF) { out += s.charAt(i) + s.charAt(i + 1); i += 1; continue }
    }
    if (isHigh || isLow) { out += '\uFFFD' } else { out += s.charAt(i) }
  }
  return out
}

function sanitizeDeviceName(raw) {
  var s = String(raw == null ? '' : raw).trim()
  var chars = Array.from(s)
  if (chars.length > 40) s = chars.slice(0, 40).join('')
  if (typeof s.toWellFormed === 'function') return s.toWellFormed()
  return replaceLoneSurrogates(s)
}

function createStateStore(ctx) {
  function writeRuntimePort(port) {
    var tmp = null
    try {
      fs.mkdirSync(dshHome(), { recursive: true })
      tmp = runtimePortFile() + '.tmp.' + process.pid + '.' + Date.now()
      var payload = { pid: process.pid, port: port, host: ctx.listenHost, updatedAt: Date.now() }
      var hostedPort = ctx.getHostedBoundPort()
      if (hostedPort !== null) payload.hostedPort = hostedPort
      fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 })
      try { fs.chmodSync(tmp, 0o600) } catch (e) {}
      renameWithRetrySync(tmp, runtimePortFile())
    } catch (e) {
      if (tmp) { try { fs.unlinkSync(tmp) } catch (e2) {} }
    }
  }

  function removeRuntimePort() {
    try {
      var cur = JSON.parse(fs.readFileSync(runtimePortFile(), 'utf8'))
      if (cur && cur.pid === process.pid) fs.unlinkSync(runtimePortFile())
    } catch (e) {}
  }

  function saveState(snapshot) {
    var tmp = null
    try {
      fs.mkdirSync(dshHome(), { recursive: true })
      var sf = stateFile()
      tmp = sf + '.tmp.' + process.pid + '.' + Date.now() + '.' + crypto.randomBytes(4).toString('hex')
      fs.writeFileSync(tmp, JSON.stringify(snapshot || ctx.getState(), null, 2), { encoding: 'utf8', mode: 0o600 })
      try { fs.chmodSync(tmp, 0o600) } catch (e) {}
      renameWithRetrySync(tmp, sf)
    } catch (e) {
      if (tmp) { try { fs.unlinkSync(tmp) } catch (e2) {} }
      console.error('[lan-gate] saveState failed:', e && e.message ? e.message : e)
    }
  }

  function loadState() {
    var sf = stateFile()
    var content = null
    try { content = fs.readFileSync(sf, 'utf8') } catch (e) { content = null }
    var raw = null
    if (content !== null) {
      try {
        raw = JSON.parse(content)
      } catch (e) {
        var backup = sf + '.corrupt.' + Date.now()
        try { renameWithRetrySync(sf, backup); console.error('[lan-gate] corrupt state backed up to ' + backup) } catch (e2) {}
        raw = null
      }
    }
    if (raw && typeof raw === 'object' && raw.version === 2) {
      var devices = (raw.devices && typeof raw.devices === 'object') ? raw.devices : {}
      var rolesPatched = false
      var namesSanitized = false
      for (var rid in devices) {
        var rd = devices[rid]
        if (rd && typeof rd === 'object') {
          if (rd.role !== 'web' && rd.role !== 'desktop-client') { rd.role = 'web'; rolesPatched = true }
          var clean = sanitizeDeviceName(rd.name)
          if (clean !== rd.name) { rd.name = clean; namesSanitized = true }
        }
      }
      var cleanHandoffs = {}
      var handoffsPruned = false
      if (raw.installHandoffs !== undefined) {
        if (raw.installHandoffs && typeof raw.installHandoffs === 'object' && !Array.isArray(raw.installHandoffs)) {
          var nowMs = Date.now()
          for (var tok in raw.installHandoffs) {
            var rec = raw.installHandoffs[tok]
            var owner = rec && typeof rec === 'object' && typeof rec.deviceId === 'string' ? devices[rec.deviceId] : null
            if (tok && rec && typeof rec.expiresAt === 'number' && rec.expiresAt > nowMs && owner && owner.role !== 'desktop-client') {
              cleanHandoffs[tok] = { deviceId: rec.deviceId, expiresAt: rec.expiresAt }
            } else {
              handoffsPruned = true
            }
          }
        } else {
          handoffsPruned = true
        }
      }
      var loaded = {
        version: 2,
        devices: devices,
        vapid: (raw.vapid && raw.vapid.publicKey && raw.vapid.privateKey) ? raw.vapid : null,
        pushSubscriptions: (raw.pushSubscriptions && typeof raw.pushSubscriptions === 'object') ? raw.pushSubscriptions : {},
        installHandoffs: cleanHandoffs
      }
      if (rolesPatched || namesSanitized || handoffsPruned) saveState(loaded)
      return loaded
    }
    if (raw && typeof raw === 'object' && raw.decisions) {
      try { renameWithRetrySync(sf, sf + '.v1.bak'); console.log('[lan-gate] archived v1 state to lan-gate-state.json.v1.bak') } catch (e) {}
    }
    return { version: 2, devices: {}, vapid: null, pushSubscriptions: {}, installHandoffs: {} }
  }

  return {
    writeRuntimePort,
    removeRuntimePort,
    loadState,
    saveState,
  }
}

module.exports = {
  dshHome,
  stateFile,
  runtimePortFile,
  replaceLoneSurrogates,
  sanitizeDeviceName,
  createStateStore,
}
