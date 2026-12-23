'use strict'

const dgram = require('node:dgram')
const { EventEmitter } = require('node:events')

function bindUdp4(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4')
    sock.unref?.()
    const onError = (err) => {
      sock.removeListener('listening', onListen)
      void closeSocket(sock).then(() => reject(err))
    }
    const onListen = () => {
      sock.removeListener('error', onError)
      sock.on('error', () => {})
      resolve(sock)
    }
    sock.once('error', onError)
    sock.once('listening', onListen)
    sock.bind(0, host)
  })
}

function closeSocket(sock) {
  return new Promise((resolve) => {
    if (!sock) { resolve(); return }
    try {
      sock.close(() => resolve())
    } catch {
      resolve()
    }
  })
}

/**
 * In-process simulated NAT middlebox backed by real local UDP sockets.
 *
 * Supported NAT types:
 * - 'full-cone': endpoint-independent mapping, endpoint-independent filtering
 * - 'address-restricted-cone': endpoint-independent mapping, address-dependent filtering
 * - 'port-restricted-cone': endpoint-independent mapping, address+port-dependent filtering
 * - 'symmetric': endpoint-dependent mapping (distinct external port per destination),
 *                address+port-dependent filtering
 *
 * Also supports mid-session mapping expiry with external port rebind via
 * `expireMappings()` or optional `mappingTtlMs` with injectable `now`.
 */
class SimulatedNat {
  constructor(options = {}) {
    const type = options.type || 'port-restricted-cone'
    if (
      type !== 'full-cone' &&
      type !== 'address-restricted-cone' &&
      type !== 'port-restricted-cone' &&
      type !== 'symmetric'
    ) {
      throw new TypeError(`unsupported NAT type: ${type}`)
    }
    this.type = type
    this.bindHost = options.bindHost || '127.0.0.1'
    this.now = options.now || Date.now
    this.mappingTtlMs = typeof options.mappingTtlMs === 'number' && options.mappingTtlMs > 0
      ? options.mappingTtlMs
      : 0
    this.logicalHostFor = typeof options.logicalHostFor === 'function'
      ? options.logicalHostFor
      : (address) => address
    this.mappings = new Map()
    this.pendingAllocations = new Map()
    this.pendingTasks = new Set()
    this.clientSockets = new Set()
    this.closed = false
    this._closePromise = null
    this.stats = {
      outboundPackets: 0,
      inboundAllowed: 0,
      inboundDropped: 0,
      mappingsCreated: 0,
      rebinds: 0,
      clientSocketsOpen: 0,
    }
  }

  _mappingKey(clientKey, dstHost, dstPort) {
    if (this.type === 'symmetric') {
      return `${clientKey}|${dstHost}:${dstPort}`
    }
    return clientKey
  }

  _isExpired(mapping) {
    return this.mappingTtlMs > 0 && (this.now() - mapping.lastActiveAt) >= this.mappingTtlMs
  }

  _trackTask(promise) {
    this.pendingTasks.add(promise)
    const cleanup = () => { this.pendingTasks.delete(promise) }
    promise.then(cleanup, cleanup)
    return promise
  }

  async _ensureMapping(client, dstHost, dstPort) {
    if (this.closed) return null
    const key = this._mappingKey(client.key, dstHost, dstPort)
    const existing = this.mappings.get(key)
    if (existing) {
      if (!this._isExpired(existing)) {
        existing.lastActiveAt = this.now()
        return existing
      }
      this.mappings.delete(key)
      this.stats.rebinds += 1
      await this._trackTask(closeSocket(existing.extSocket))
      if (this.closed) return null
    }

    const inflight = this.pendingAllocations.get(key)
    if (inflight) return inflight

    const allocPromise = this._trackTask((async () => {
      const extSocket = await bindUdp4(this.bindHost)
      if (this.closed) {
        await closeSocket(extSocket)
        return null
      }
      const extPort = extSocket.address().port
      const mapping = {
        key,
        client,
        extSocket,
        extHost: this.bindHost,
        extPort,
        allowedHosts: new Set(),
        allowedEndpoints: new Set(),
        lastActiveAt: this.now(),
      }
      extSocket.on('message', (buf, rinfo) => {
        if (this.closed || this.mappings.get(key) !== mapping) return
        if (this._isExpired(mapping)) {
          this.stats.inboundDropped += 1
          return
        }
        const remoteHost = this.logicalHostFor(rinfo.address, rinfo.port)
        const remoteEp = `${rinfo.address}:${rinfo.port}`
        let allowed = false
        if (this.type === 'full-cone') {
          allowed = true
        } else if (this.type === 'address-restricted-cone') {
          allowed = mapping.allowedHosts.has(remoteHost)
        } else {
          // port-restricted-cone and symmetric
          allowed = mapping.allowedEndpoints.has(remoteEp)
        }
        if (!allowed) {
          this.stats.inboundDropped += 1
          return
        }
        mapping.lastActiveAt = this.now()
        this.stats.inboundAllowed += 1
        client.deliverInbound(buf, rinfo)
      })
      this.mappings.set(key, mapping)
      this.stats.mappingsCreated += 1
      return mapping
    })())

    this.pendingAllocations.set(key, allocPromise)
    try {
      return await allocPromise
    } finally {
      if (this.pendingAllocations.get(key) === allocPromise) {
        this.pendingAllocations.delete(key)
      }
    }
  }

  async sendFromClient(client, buf, dstPort, dstHost, cb) {
    if (this.closed) {
      if (typeof cb === 'function') cb(new Error('NAT closed'))
      return
    }
    try {
      const mapping = await this._ensureMapping(client, dstHost, dstPort)
      if (!mapping || this.closed) {
        if (typeof cb === 'function') cb(new Error('NAT closed'))
        return
      }
      mapping.allowedHosts.add(this.logicalHostFor(dstHost, dstPort))
      mapping.allowedEndpoints.add(`${dstHost}:${dstPort}`)
      mapping.lastActiveAt = this.now()
      this.stats.outboundPackets += 1
      mapping.extSocket.send(buf, dstPort, dstHost, (err) => {
        if (typeof cb === 'function') cb(err || null)
      })
    } catch (err) {
      if (typeof cb === 'function') cb(err)
    }
  }

  /** Return all currently mapped external endpoints (`ip:port`). */
  externalEndpoints() {
    const out = []
    for (const mapping of this.mappings.values()) {
      out.push(`${mapping.extHost}:${mapping.extPort}`)
    }
    return out
  }

  /**
   * Simulate mid-session NAT mapping expiry + port rebind:
   * closes all active external UDP ports so subsequent outbound packets
   * allocate brand-new external ports.
   */
  async expireMappings() {
    return this._trackTask((async () => {
      const active = [...this.mappings.values()]
      this.mappings.clear()
      if (active.length > 0) this.stats.rebinds += 1
      await Promise.all(active.map((m) => closeSocket(m.extSocket)))
    })())
  }

  /**
   * Create a `dgram.Socket`-compatible wrapper bound behind this NAT middlebox.
   * Compatible with `probeStunNatType`, `PeerPunchManager`, and `createPeerEngine`.
   */
  async createClientSocket(clientId) {
    if (this.closed) throw new Error('NAT closed')
    const lanSocket = await this._trackTask((async () => {
      const sock = await bindUdp4(this.bindHost)
      if (this.closed) {
        await closeSocket(sock)
        throw new Error('NAT closed')
      }
      return sock
    })())
    const lanPort = lanSocket.address().port
    const key = clientId || `${this.bindHost}:${lanPort}`
    const wrapper = new EventEmitter()
    let closed = false
    let closePromise = null

    const closeClient = () => {
      if (closePromise !== null) return closePromise
      closed = true
      this.clientSockets.delete(entry)
      this.stats.clientSocketsOpen -= 1
      closePromise = this._trackTask(new Promise((resolve) => {
        try {
          lanSocket.close(() => {
            wrapper.emit('close')
            resolve()
          })
        } catch {
          resolve()
        }
      }))
      return closePromise
    }
    const entry = { close: closeClient }
    this.clientSockets.add(entry)
    this.stats.clientSocketsOpen += 1

    const client = {
      key,
      deliverInbound(buf, rinfo) {
        if (closed) return
        wrapper.emit('message', buf, rinfo)
      },
    }

    wrapper.address = () => {
      if (closed) throw new Error('socket closed')
      return { address: this.bindHost, family: 'IPv4', port: lanPort }
    }
    wrapper.bind = (_opts, cb) => {
      if (typeof _opts === 'function') cb = _opts
      if (typeof cb === 'function') queueMicrotask(() => cb())
      queueMicrotask(() => wrapper.emit('listening'))
      return wrapper
    }
    wrapper.send = (msg, port, host, cb) => {
      if (typeof host === 'function') {
        cb = host
        host = '127.0.0.1'
      }
      if (closed) {
        if (typeof cb === 'function') cb(new Error('socket closed'))
        return
      }
      const payload = Buffer.isBuffer(msg) ? msg : Buffer.from(msg)
      void this.sendFromClient(client, payload, port, host || '127.0.0.1', cb)
    }
    wrapper.unref = () => {
      lanSocket.unref?.()
      return wrapper
    }
    wrapper.close = (cb) => {
      void closeClient().then(() => {
        if (typeof cb === 'function') cb()
      })
    }
    return wrapper
  }

  async close() {
    if (this._closePromise !== null) return this._closePromise
    this.closed = true
    this._closePromise = (async () => {
      while (
        this.pendingTasks.size > 0 ||
        this.pendingAllocations.size > 0 ||
        this.mappings.size > 0 ||
        this.clientSockets.size > 0
      ) {
        const tasks = [...this.pendingTasks].map((p) => Promise.resolve(p).catch(() => null))
        const pending = [...this.pendingAllocations.values()].map((p) => Promise.resolve(p).catch(() => null))
        const active = [...this.mappings.values()]
        this.mappings.clear()
        const clients = [...this.clientSockets]
        await Promise.allSettled([
          ...tasks,
          ...pending,
          ...active.map((m) => closeSocket(m.extSocket)),
          ...clients.map((entry) => entry.close()),
        ])
      }
    })()
    return this._closePromise
  }
}

module.exports = { SimulatedNat }
