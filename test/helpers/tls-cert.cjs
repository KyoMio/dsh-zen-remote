'use strict'

const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const certCache = new Map()

function generateCachedCert(cn, days) {
  const cacheKey = `${cn}:${days}`
  const existing = certCache.get(cacheKey)
  if (existing) return existing

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zr-tls-cert-'))
  try {
    const keyPath = path.join(tempDir, 'leaf.key.pem')
    const certPath = path.join(tempDir, 'leaf.cert.pem')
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
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * Returns a self-signed EC (prime256v1) test certificate for `cn`, cached per
 * `(cn, days)` in-process to avoid redundant `openssl` spawns.
 *
 * When `dir` is provided, writes `keyFile` and `certFile` into `dir` and returns
 * `{ keyPath, certPath, keyPem, certPem }` (or `certPem` string if `options.pemOnly` is true).
 */
function makeTestCert(dir, cn, options = {}) {
  const days = options.days ?? 60
  const keyFile = options.keyFile ?? 'leaf.key.pem'
  const certFile = options.certFile ?? 'leaf.cert.pem'
  const { keyPem, certPem } = generateCachedCert(cn, days)

  let keyPath
  let certPath
  if (dir) {
    keyPath = path.join(dir, keyFile)
    certPath = path.join(dir, certFile)
    fs.writeFileSync(keyPath, keyPem)
    fs.writeFileSync(certPath, certPem)
  }

  if (options.pemOnly) return certPem
  return { keyPath, certPath, keyPem, certPem }
}

module.exports = {
  makeTestCert,
}
