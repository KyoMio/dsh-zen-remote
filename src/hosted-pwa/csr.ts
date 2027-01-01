import { X509Certificate, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../fs-atomic.js'

function encodeDerLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  const bytes: number[] = []
  let v = len
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v >>>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function derTlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeDerLength(value.length), value])
}

function derSequence(parts: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(parts))
}

function derSet(parts: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(parts))
}

function derOid(arcs: number[]): Buffer {
  const body: number[] = [40 * arcs[0] + arcs[1]]
  for (let i = 2; i < arcs.length; i += 1) {
    let val = arcs[i]
    const octets: number[] = []
    do {
      octets.unshift(val & 0x7f)
      val >>>= 7
    } while (val > 0)
    for (let j = 0; j < octets.length - 1; j += 1) octets[j] |= 0x80
    body.push(...octets)
  }
  return derTlv(0x06, Buffer.from(body))
}

function derBitString(content: Buffer): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([0x00]), content]))
}

function derWrapPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64')
  const lines: string[] = []
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64))
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

export function buildEcdsaCsrPem(privateKeyPem: string, fqdn: string): string {
  const cleanFqdn = fqdn.trim().toLowerCase()
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(cleanFqdn)) {
    throw new Error(`invalid FQDN for CSR: ${fqdn}`)
  }
  const spkiDer = createPublicKey(privateKeyPem).export({ type: 'spki', format: 'der' }) as Buffer
  const version = derTlv(0x02, Buffer.from([0x00]))
  const cnAttr = derSequence([derOid([2, 5, 4, 3]), derTlv(0x0c, Buffer.from(cleanFqdn, 'utf8'))])
  const subject = derSequence([derSet([cnAttr])])

  const sanExtValue = derSequence([derTlv(0x82, Buffer.from(cleanFqdn, 'ascii'))])
  const sanExt = derSequence([derOid([2, 5, 29, 17]), derTlv(0x04, sanExtValue)])
  const extReqAttr = derSequence([
    derOid([1, 2, 840, 113549, 1, 9, 14]),
    derSet([derSequence([sanExt])]),
  ])
  const attributes = derTlv(0xa0, extReqAttr)

  const certReqInfo = derSequence([version, subject, spkiDer, attributes])
  const signature = sign('sha256', certReqInfo, privateKeyPem)
  const sigAlg = derSequence([derOid([1, 2, 840, 10045, 4, 3, 2])])
  const csrDer = derSequence([certReqInfo, sigAlg, derBitString(signature)])
  return derWrapPem('CERTIFICATE REQUEST', csrDer)
}

export function writeFileAtomic0600(filePath: string, content: string): void {
  atomicWriteFileSync(filePath, content, { mode: 0o600 })
}

export interface HostedCertKeyMaterial {
  dir: string
  keyPath: string
  certPath: string
  metaPath: string
  keyPem: string
  certPem: string | null
  networkId: string | null
  routeId: string | null
  fqdn: string | null
  certId: string | null
  ariId: string | null
}

export function ensureHostedKeyMaterial(dshHome: string): HostedCertKeyMaterial {
  const dir = join(dshHome, 'hosted-pwa')
  const keyPath = join(dir, 'leaf.key.pem')
  const certPath = join(dir, 'leaf.cert.pem')
  const metaPath = join(dir, 'cert-meta.json')

  let keyPem: string | null = null
  if (existsSync(keyPath)) {
    try {
      const existing = readFileSync(keyPath, 'utf8')
      if (existing.includes('PRIVATE KEY')) {
        createPublicKey(existing)
        keyPem = existing
      }
    } catch {
      keyPem = null
    }
  }
  if (keyPem === null) {
    const generated = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    })
    keyPem = generated.privateKey
    writeFileAtomic0600(keyPath, keyPem)
  }

  let certPem: string | null = null
  let networkId: string | null = null
  let routeId: string | null = null
  let fqdn: string | null = null
  let certId: string | null = null
  let ariId: string | null = null
  if (existsSync(certPath)) {
    try {
      const c = readFileSync(certPath, 'utf8')
      if (c.includes('BEGIN CERTIFICATE')) certPem = c
    } catch { certPem = null }
  }
  if (existsSync(metaPath)) {
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
        networkId?: unknown
        routeId?: unknown
        fqdn?: unknown
        certId?: unknown
        ariId?: unknown
      }
      if (typeof meta.networkId === 'string' && meta.networkId !== '') networkId = meta.networkId
      if (typeof meta.routeId === 'string' && meta.routeId !== '') routeId = meta.routeId
      if (typeof meta.fqdn === 'string') fqdn = meta.fqdn
      if (typeof meta.certId === 'string') certId = meta.certId
      if (typeof meta.ariId === 'string') ariId = meta.ariId
    } catch { /* ignore */ }
  }
  return { dir, keyPath, certPath, metaPath, keyPem, certPem, networkId, routeId, fqdn, certId, ariId }
}

export function loadCertMatchingFqdn(
  material: Pick<HostedCertKeyMaterial, 'certPem' | 'fqdn'> & Partial<Pick<HostedCertKeyMaterial, 'networkId' | 'routeId'>>,
  expectedFqdn: string,
  expectedScope?: { networkId?: string | null; routeId?: string | null },
): string | null {
  const expected = expectedFqdn.trim().toLowerCase()
  if (!expected) return null
  if (material.certPem === null || material.fqdn === null) return null
  if (material.fqdn.trim().toLowerCase() !== expected) return null
  if (
    expectedScope?.networkId !== undefined
    && expectedScope.networkId !== null
    && expectedScope.networkId !== ''
    && material.networkId !== expectedScope.networkId
  ) {
    return null
  }
  if (
    expectedScope?.routeId !== undefined
    && expectedScope.routeId !== null
    && expectedScope.routeId !== ''
    && material.routeId !== expectedScope.routeId
  ) {
    return null
  }
  try {
    const cert = new X509Certificate(material.certPem)
    if (cert.checkHost(expected) === undefined) return null
  } catch {
    return null
  }
  return material.certPem
}
