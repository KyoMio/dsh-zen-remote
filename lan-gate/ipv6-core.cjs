'use strict'

/**
 * Parse an IPv6 address string into its 8 16-bit numeric groups.
 *
 * Options:
 *   - allowZone (default: true): strip `%zone` suffix instead of rejecting.
 *   - allowEmbeddedIpv4 (default: true): expand trailing `a.b.c.d` into 2 groups.
 */
function parseIpv6Groups(address, options) {
  const opts = options || {}
  const allowZone = opts.allowZone !== false
  const allowEmbeddedIpv4 = opts.allowEmbeddedIpv4 !== false
  let raw = String(address || '').toLowerCase()
  if (!raw) return null
  const pct = raw.indexOf('%')
  if (pct >= 0) {
    if (!allowZone) return null
    raw = raw.slice(0, pct)
    if (!raw) return null
  }
  if (!allowEmbeddedIpv4 && raw.indexOf('.') >= 0) return null
  const dbl = raw.indexOf('::')
  if (dbl >= 0 && raw.indexOf('::', dbl + 2) >= 0) return null
  const leftStr = dbl >= 0 ? raw.slice(0, dbl) : raw
  const rightStr = dbl >= 0 ? raw.slice(dbl + 2) : ''
  const leftParts = leftStr ? leftStr.split(':') : []
  const rightParts = rightStr ? rightStr.split(':') : []

  function expandPart(part, isLast) {
    if (allowEmbeddedIpv4 && isLast && part.indexOf('.') >= 0) {
      const m4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part)
      if (!m4) return null
      const a = Number(m4[1])
      const b = Number(m4[2])
      const c = Number(m4[3])
      const d = Number(m4[4])
      if (a > 255 || b > 255 || c > 255 || d > 255) return null
      return [(a << 8) | b, (c << 8) | d]
    }
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null
    return [Number.parseInt(part, 16)]
  }

  const left = []
  for (let i = 0; i < leftParts.length; i += 1) {
    const expandedL = expandPart(leftParts[i], dbl < 0 && i === leftParts.length - 1)
    if (!expandedL) return null
    for (let li = 0; li < expandedL.length; li += 1) left.push(expandedL[li])
  }
  const right = []
  for (let j = 0; j < rightParts.length; j += 1) {
    const expandedR = expandPart(rightParts[j], j === rightParts.length - 1)
    if (!expandedR) return null
    for (let ri = 0; ri < expandedR.length; ri += 1) right.push(expandedR[ri])
  }
  if (dbl < 0) {
    return left.length === 8 ? left : null
  }
  const missing = 8 - (left.length + right.length)
  if (missing < 1) return null
  const out = left.slice()
  for (let z = 0; z < missing; z += 1) out.push(0)
  for (let k = 0; k < right.length; k += 1) out.push(right[k])
  return out
}

module.exports = {
  parseIpv6Groups,
}
