import { readFileConfig, resolveConfig } from './lib/config.js'
import { resolveUpstreamTokenUrl } from './lib/upstream-token.js'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

export const name = 'dsh-zen-remote-gateway'
// `connection` (both DSH versions provide it — unlike 0.1.2-only services such
// as uiWorkspace) lets the host side read the browser-auth token URL, so
// adding it here does not stop the plugin activating on 0.1.1.
// `webServer`（0.1.7）提供实际监听端口——网关的转发目标。写成必需依赖：
// cordis 4.0.4 的 ctx.get 对未声明服务严格，懒查会在服务进入 ACTIVE 前拿到
// undefined；而 port 要监听成功后才赋值。没有 Web 服务的 profile 本就用不上网关。
export const inject = ['subprocess', 'connection', 'webServer']

const here = dirname(fileURLToPath(import.meta.url))
const serverFile = join(here, 'lan-gate-server.cjs')

const CONFIG_ENV = {
  port: 'LAN_GATE_PORT',
  host: 'LAN_GATE_HOST',
  targetPort: 'LAN_GATE_TARGET_PORT',
  rateLimit: 'LAN_GATE_RATE_LIMIT',
  trustedProxies: 'LAN_GATE_TRUSTED_PROXIES',
  vapidSubject: 'LAN_GATE_VAPID_SUBJECT',
  lang: 'LAN_GATE_LANG',
}

function resolveTargetProtocol(webServer) {
  if (!webServer) return undefined
  return (typeof webServer.protocol === 'string' && webServer.protocol) ? webServer.protocol : undefined
}

function normalizeTargetProtocol(value) {
  return String(value || '').toLowerCase() === 'https:' ? 'https:' : 'http:'
}

function unbracketTargetHost(raw) {
  const trimmed = String(raw || '').trim()
  return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
}

// Inline on purpose — dsh-host-webserver exports isWildcardHost() only from
// 0.2.x, and the peer range still admits 0.1.7 hosts where importing that
// named export would throw at load time.
function resolveTargetHost(webServer) {
  const raw = (webServer && typeof webServer.host === 'string') ? webServer.host.trim() : ''
  const unbracketed = unbracketTargetHost(raw)
  if (!unbracketed) return ''
  if (unbracketed === '*' || unbracketed === '0.0.0.0') return '127.0.0.1'
  if (unbracketed === '::' || unbracketed === '::0' || unbracketed === '0:0:0:0:0:0:0:0') return '::1'
  return unbracketed
}

function fileTargetHost(fileConfig) {
  if (!fileConfig || fileConfig.targetHost === undefined || fileConfig.targetHost === null) return ''
  return unbracketTargetHost(fileConfig.targetHost)
}

function fileTargetProtocol(fileConfig) {
  if (!fileConfig || fileConfig.targetProtocol === undefined || fileConfig.targetProtocol === null) return undefined
  return String(fileConfig.targetProtocol)
}

function formatHostForUrl(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

export function apply(ctx, config) {
  const timer = ctx.get('std:timer') ?? ctx.get('timer')
  let handle = null
  let running = false
  let currentHosted = Boolean(config && typeof config === 'object' && config.hostedActive)
  let desiredHosted = currentHosted
  let starting = false
  let generation = 0
  let restartTimer = null
  let crashTimes = []
  let consecutiveCrashes = 0
  let disposed = false

  const clearRestartTimer = () => {
    if (restartTimer === null) return
    try { clearTimeout(restartTimer) } catch (e) {}
    restartTimer = null
  }

  /* 子进程 env：宿主环境的副本，叠加本行的决策。不再写回宿主 process.env——
     插件行不该有进程级副作用（此前 config 翻译和端口回写都会泄给宿主和其它
     插件行）。上面的 values 是重新解析后的生效值，环境变量在解析层已经考虑过
     （非法的被跳过），所以有值就无条件覆盖宿主里的同名变量；值为 undefined
     的字段必须删掉子进程里的同名变量——宿主环境里残留的非法值（如
     LAN_GATE_TARGET_PORT=xyz）若原样漏过去，子进程鉴权地址会变成
     127.0.0.1:NaN。 */
  const childEnv = (hostedEnabled) => {
    const fileConfig = readFileConfig()
    const resolved = resolveConfig(config ?? {}, fileConfig, process.env)
    const values = resolved.values
    const env = { ...process.env }
    for (const [key, envName] of Object.entries(CONFIG_ENV)) {
      if (values[key] !== undefined) env[envName] = String(values[key])
      else delete env[envName]
    }
    // The main entry hands over resolved values, so re-resolving that object
    // always reports source 'row'; it exposes the real source as a
    // non-enumerable getter instead. Standalone rows (and tests) that pass
    // the raw row still resolve their own sources.
    const explicitVapidSubject = typeof config?.getVapidSubjectExplicit === 'function'
      ? Boolean(config.getVapidSubjectExplicit())
      : typeof config?.vapidSubjectExplicit === 'boolean'
        ? config.vapidSubjectExplicit
        : resolved.sources.vapidSubject !== 'default'
    env.LAN_GATE_VAPID_SUBJECT_EXPLICIT = explicitVapidSubject ? '1' : '0'
    const relaySecret = config && typeof config === 'object' ? config.relaySecret : undefined
    if (typeof relaySecret === 'string' && relaySecret !== '') env.LAN_GATE_RELAY_SECRET = relaySecret
    else delete env.LAN_GATE_RELAY_SECRET
    const hostedSecret = hostedEnabled && config && typeof config === 'object' ? config.hostedSecret : undefined
    if (typeof hostedSecret === 'string' && hostedSecret !== '') {
      env.LAN_GATE_HOSTED_SECRET = hostedSecret
      env.LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT = values.hostedAutoApproveSameAccount ? 'true' : 'false'
      const hostedVapid = typeof config.getHostedVapidSubject === 'function' ? config.getHostedVapidSubject() : undefined
      if (typeof hostedVapid === 'string' && hostedVapid.trim() !== '') {
        env.LAN_GATE_HOSTED_VAPID_SUBJECT = hostedVapid.trim()
      }
    } else {
      delete env.LAN_GATE_HOSTED_SECRET
      delete env.LAN_GATE_HOSTED_AUTO_APPROVE_SAME_ACCOUNT
      delete env.LAN_GATE_HOSTED_VAPID_SUBJECT
    }
    // 0.1.7 桌面版的 Web UI 端口可配置、甚至可为 0（OS 派发），
    // ctx.webServer.port 才是权威值（inject 已声明，apply 时监听已就绪）；
    // 拿不到有效数字时保持 3080 兜底。
    if (env.LAN_GATE_TARGET_PORT === undefined) {
      const hostPort = ctx.webServer && typeof ctx.webServer.port === 'number' ? ctx.webServer.port : undefined
      if (hostPort !== undefined && hostPort > 0) env.LAN_GATE_TARGET_PORT = String(hostPort)
    }
    const detectedProto = resolveTargetProtocol(ctx.webServer)
    const detectedHost = resolveTargetHost(ctx.webServer)
    if (env.LAN_GATE_TARGET_HOST === undefined && detectedHost) env.LAN_GATE_TARGET_HOST = detectedHost
    const fileProto = fileTargetProtocol(fileConfig)
    if (env.LAN_GATE_TARGET_PROTOCOL === undefined) {
      if (detectedProto !== undefined) env.LAN_GATE_TARGET_PROTOCOL = detectedProto
      else if (ctx.webServer && fileProto === undefined) env.LAN_GATE_TARGET_PROTOCOL = 'http:'
    }
    const targetProto = normalizeTargetProtocol(
      env.LAN_GATE_TARGET_PROTOCOL !== undefined ? env.LAN_GATE_TARGET_PROTOCOL : fileProto,
    )
    const targetHost = (env.LAN_GATE_TARGET_HOST !== undefined
      ? unbracketTargetHost(env.LAN_GATE_TARGET_HOST)
      : fileTargetHost(fileConfig)) || '127.0.0.1'
    const targetHostForUrl = formatHostForUrl(targetHost)
    if (typeof hostedSecret === 'string' && hostedSecret !== '') {
      const tp = Number(env.LAN_GATE_TARGET_PORT || 3080)
      if (env.LAN_GATE_HOSTED_GRANT_VERIFY_URL === undefined) {
        env.LAN_GATE_HOSTED_GRANT_VERIFY_URL = `${targetProto}//${targetHostForUrl}:${tp}/_dsh/zen-remote/hosted/redeem-grant`
      }
    } else {
      delete env.LAN_GATE_HOSTED_GRANT_VERIFY_URL
    }
    return { env, values, targetProto, targetHostForUrl }
  }

  const scheduleCrashRestart = (spawnedAt, outcome, hostedFlag, spawnedHandle, myGen) => {
    if (disposed || myGen !== generation || config?.autoRestart === false) return
    const supervised = Boolean(config && typeof config === 'object' && config.supervise === true)
    const crashed = outcome === null || (outcome.exitCode ?? 0) !== 0 || outcome.signal !== null
    if (!supervised && !crashed) return
    if (handle === spawnedHandle) handle = null
    const now = Date.now()
    if (now - spawnedAt >= 30_000) consecutiveCrashes = 0
    consecutiveCrashes += 1
    crashTimes = crashTimes.filter((t) => now - t < 60_000)
    crashTimes.push(now)
    if (crashTimes.length >= 5) {
      console.error(`[dsh-zen-remote-gateway] crash loop detected (${crashTimes.length} exits in 60s), pausing restarts`)
      try { config?.gatewayEvent?.('crash-loop', { crashes: crashTimes.length, generation: myGen }) } catch (e) {}
      return
    }
    const delays = [1000, 2000, 4000, 8000, 15000]
    const delayMs = delays[Math.min(consecutiveCrashes - 1, delays.length - 1)]
    clearRestartTimer()
    restartTimer = setTimeout(() => {
      restartTimer = null
      if (!disposed && myGen === generation) void start(hostedFlag)
    }, delayMs)
    if (typeof restartTimer.unref === 'function') restartTimer.unref()
  }

  const start = async (hostedFlag) => {
    clearRestartTimer()
    const myGen = ++generation
    starting = true
    currentHosted = hostedFlag
    try {
      // 0.1.2 起浏览器要签名 cookie 才能进；token 只有 `GET /?token=` 一处收。
      // authenticatedUrl 是 connection 服务的公开方法，0.1.1 没有它——用它是不是
      // 函数来判断跑在哪一版，比看版本号可靠。只把这个 URL 交给子进程，密钥一律
      // 不传。
      const { env, values, targetProto, targetHostForUrl } = childEnv(hostedFlag)
      const targetPort = Number(env.LAN_GATE_TARGET_PORT || 3080)
      const baseUrl = targetProto + '//' + targetHostForUrl + ':' + targetPort
      let tokenUrl = resolveUpstreamTokenUrl(ctx, ctx.webServer, baseUrl)
      if (tokenUrl === undefined && typeof ctx.connection?.authenticatedUrl !== 'function') {
        const loader = (typeof ctx.get === 'function' ? ctx.get('loader') : undefined) ?? ctx.reflect?.get?.('loader')
        if (typeof loader?.await === 'function') {
          await loader.await().catch(() => {})
          if (disposed) return
          tokenUrl = resolveUpstreamTokenUrl(ctx, ctx.webServer, baseUrl)
        }
        if (tokenUrl === undefined && typeof ctx.emit === 'function') {
          const warn = typeof ctx.logger?.warn === 'function'
            ? (...args) => ctx.logger.warn(...args)
            : console.warn
          warn('[dsh-zen-remote-gateway] webserver/entry-url returned no token for %s; check host-authentication-token', baseUrl)
        }
      }
      const resolvedNode = await ctx.subprocess.resolveExecutable('node').catch(() => process.execPath)
      if (disposed || myGen !== generation) return
      // Windows 桌面端下 PATH 最前面是 runtime/bin/node.cmd 批处理脚本；而
      // DSH Windows Job Runner 底层走 Win32 CreateProcessW 直接启动目标程序，
      // 传 .cmd/.bat 会立即报 Win32 error 193 (EFTYPE / %1 不是有效的 Win32 应用程序)
      // 导致网关子进程启动失败。此时改用宿主自带的二进制（DSH_DESKTOP_NODE_EXECUTABLE
      // 或 process.execPath）并显式置 ELECTRON_RUN_AS_NODE=1，与宿主自身子进程一致。
      const isBatchWrapper = /\.(cmd|bat)$/i.test(String(resolvedNode || ''))
      const nodePath = isBatchWrapper
        ? (process.env.DSH_DESKTOP_NODE_EXECUTABLE || process.execPath)
        : resolvedNode
      if (isBatchWrapper || nodePath === process.execPath) env['ELECTRON_RUN_AS_NODE'] = '1'
      if (tokenUrl !== undefined) env['LAN_GATE_UPSTREAM_TOKEN_URL'] = tokenUrl
      else delete env['LAN_GATE_UPSTREAM_TOKEN_URL']
      handle = ctx.subprocess.spawn({
        argv: [nodePath, serverFile],
        cwd: here,
        env,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: 131072 },
          stderr: { maxBytes: 131072 }
        },
        graceMs: 3000
      })
      if (disposed || myGen !== generation) {
        try { handle.terminate() } catch (e) {}
        handle = null
        running = false
        starting = false
        return
      }
      starting = false
      running = true
      const spawnedAt = Date.now()
      const spawnedHandle = handle
      try { config?.gatewayEvent?.('spawn', { port: values.port, generation: myGen }) } catch (e) {}
      handle.done.then((outcome) => {
        const active = handle === spawnedHandle && myGen === generation
        if (!active) return
        const unexpected = !disposed && running
        if (handle === spawnedHandle) running = false
        console.log(`[dsh-zen-remote-gateway] gateway exited code=${outcome.exitCode} signal=${outcome.signal}`)
        try { config?.gatewayEvent?.('exit', { code: outcome.exitCode, signal: outcome.signal, generation: myGen }) } catch (e) {}
        if (unexpected) scheduleCrashRestart(spawnedAt, outcome, hostedFlag, spawnedHandle, myGen)
      }).catch((err) => {
        const active = handle === spawnedHandle && myGen === generation
        if (!active) return
        const unexpected = !disposed && running
        if (handle === spawnedHandle) running = false
        console.error(`[dsh-zen-remote-gateway] spawn failed: ${String(err && err.message || err)}`)
        try { config?.gatewayEvent?.('exit', { error: String(err && err.message || err), generation: myGen }) } catch (e) {}
        if (unexpected) scheduleCrashRestart(spawnedAt, null, hostedFlag, spawnedHandle, myGen)
      })
      if (timer) {
        // 子进程输出读两拍（T17b-fix）：1.5s 的一拍是老习惯，但网关遇到端口
        // 被占会在同端口重试最多约 3 秒（lan-gate-server.cjs），最终的
        // `falling back to port N` / `listening on …:N` 都可能晚于它——桌面
        // 端不写日志文件，这条 console 是用户看到网关最终端口的唯一出口。
        // 所以 4.5s 再读一拍增量：用上一拍返回的 nextOffset 继续 readFrom
        // （dsh-subprocess-local OutputCollector 的全流字节坐标），已打印过
        // 的内容不会重复；offset 滑出内存尾窗口（lossy）时没有可靠增量，
        // 宁可跳过也不重印整段尾——网关输出量级（131072 上限）远达不到。
        const offsets = { stdout: 0, stderr: 0 }
        const drainOnce = () => {
          if (disposed || myGen !== generation || handle !== spawnedHandle) return
          const collected = spawnedHandle && spawnedHandle.collected
          if (!collected) return
          const streams = [
            ['stdout', (text) => console.log(`[dsh-zen-remote-gateway] ${text}`)],
            ['stderr', (text) => console.error(`[dsh-zen-remote-gateway] stderr: ${text}`)],
          ]
          for (const [stream, log] of streams) {
            const collector = collected[stream]
            if (!collector) continue
            const read = collector.readFrom(offsets[stream])
            if (read && read.text && !read.lossy) {
              log(read.text.trim())
              if (stream === 'stdout') {
                const m = read.text.match(/\[lan-gate\] listening on \S+:(\d+)/)
                if (m) {
                  if (disposed || myGen !== generation || handle !== spawnedHandle) return
                  const boundPort = Number(m[1])
                  try { config?.onGatewayPort?.(boundPort, myGen) } catch (e) {}
                }
              }
            }
            if (read && typeof read.nextOffset === 'number') offsets[stream] = read.nextOffset
          }
        }
        timer.timeout(drainOnce, 1500)
        timer.timeout(drainOnce, 4500)
      }
    } catch (err) {
      starting = false
      console.error(`[dsh-zen-remote-gateway] ${String(err && err.message || err)}`)
    }
  }

  const stopChild = () => {
    clearRestartTimer()
    const stoppedGen = generation
    generation += 1
    starting = false
    running = false
    currentHosted = false
    consecutiveCrashes = 0
    if (handle) {
      const h = handle
      handle = null
      try { h.terminate() } catch (e) {}
      try { config?.gatewayEvent?.('exit', { code: 0, signal: 'SIGTERM', generation: stoppedGen }) } catch (e) {}
    }
  }

  const ensureStarted = (opts) => {
    if (disposed) return
    const nextHosted = opts && typeof opts.hosted === 'boolean' ? opts.hosted : desiredHosted
    desiredHosted = nextHosted
    if ((running || starting) && currentHosted === nextHosted) return
    if (handle !== null || starting) stopChild()
    void start(nextHosted)
  }

  try {
    config?.onGatewayControl?.({
      ensureStarted,
      stop: stopChild,
      isRunning: () => running || starting,
    })
  } catch (e) {}

  if (!config?.deferStart) {
    void start(desiredHosted)
  }

  ctx.effect(() => {
    return () => {
      disposed = true
      stopChild()
    }
  })
}
