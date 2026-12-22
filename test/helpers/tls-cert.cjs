'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const certCache = new Map()

function generateCachedCert(cn, days = 2) {
  const cacheKey = `${cn}|${days}`
  const existing = certCache.get(cacheKey)
  if (existing) return existing

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-tls-cache-'))
  try {
    const keyPath = path.join(tmpDir, 'leaf.key.pem')
    const certPath = path.join(tmpDir, 'leaf.cert.pem')
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
      '-keyout', keyPath, '-out', certPath, '-days', String(days), '-nodes',
      '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`,
    ], { stdio: 'ignore' })
    const entry = {
      keyPem: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
    }
    certCache.set(cacheKey, entry)
    return entry
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {}
  }
}

function makeTestCert(dir, cn, options = {}) {
  const days = typeof options.days === 'number' ? options.days : 2
  const { keyPem, certPem } = generateCachedCert(cn, days)
  if (!dir) {
    return { keyPem, certPem }
  }
  const keyPath = path.join(dir, options.keyName || 'leaf.key.pem')
  const certPath = path.join(dir, options.certName || 'leaf.cert.pem')
  fs.writeFileSync(keyPath, keyPem, 'utf8')
  fs.writeFileSync(certPath, certPem, 'utf8')
  return { keyPath, certPath, keyPem, certPem }
}

module.exports = {
  makeTestCert,
}
