import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BadOptionValueError, parseCliArgs } from './args.js'
import type { ParsedCliArgs } from './args.js'
import { createReadlinePrompter, ensureDshRunning, isInteractiveSession, MissingRequiredOptionError } from './bootstrap.js'
import type { CliPrompter, ExecProbe } from './bootstrap.js'
import { discoverCliSockets } from './ipc-client.js'
import { CLI_PROTOCOL_VERSION } from './ipc-server.js'
import { createTranslator, resolveCliLang } from './i18n.js'
import type { CliTranslator } from './i18n.js'
import { runStatusCommand, runTelemetryCommand } from './commands-status.js'
import { runClientListCommand, runClientPairCommand, runClientUnpairCommand } from './commands-client.js'
import {
  runPeerJoinCommand,
  runPeerLeaveCommand,
  runPeerStatusCommand,
  runPeerTrustCommand,
} from './commands-peer.js'
import {
  runHostDeviceListCommand,
  runHostDevicePairCommand,
  runHostDeviceRevokeCommand,
  runHostIngressSnippetCommand,
  runHostIngressStartCommand,
  runHostIngressStopCommand,
  runHostIngressVerifyCommand,
} from './commands-host.js'
import { runSetupCommand } from './command-setup.js'
import type { SetupCommandContext } from './command-setup.js'
import { runBridgeCheckCommand, runBridgeInitCommand } from './commands-bridge.js'
import type { BridgeCommandContext } from './commands-bridge.js'
import { createCliTheme, PromptAbortedError } from './ui.js'
import type { CliTheme } from './ui.js'

export interface CliRuntimeDeps {
  env?: NodeJS.ProcessEnv
  dshHome?: string
  isTty?: boolean
  stdout?: { isTTY?: boolean; write(text: string): void }
  prompter?: CliPrompter
  packageVersion?: string
  platform?: NodeJS.Platform
  uid?: number
  macosAppPath?: string
  systemUnitDir?: string
  discover?: typeof discoverCliSockets
  spawnCommand?: (command: string, args: readonly string[]) => Promise<number>
  execProbe?: ExecProbe
  now?: () => Date
  cwd?: string
  pollIntervalMs?: number
  abortSignal?: AbortSignal
  fetchImpl?: typeof fetch
  openBrowser?: (url: string) => Promise<boolean>
  theme?: CliTheme
  builtInAdapters?: readonly unknown[]
}

function readPackageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json'), 'utf8'))
    if (parsed !== null && typeof parsed === 'object') {
      const version = (parsed as { version?: unknown }).version
      if (typeof version === 'string') return version
    }
  } catch {}
  return 'unknown'
}

function formatHelpLine(theme: CliTheme, raw: string): string {
  const split = raw.indexOf('  ')
  if (split === -1) return `  ${raw}`
  return `  ${theme.cyan(raw.slice(0, split))}${raw.slice(split)}`
}

function printHelp(t: CliTranslator, out: { write(text: string): void }, theme: CliTheme): void {
  const lines = [
    theme.bold(theme.cyan(t('help.title'))),
    '',
    theme.bold(t('help.usage')),
    '',
    theme.dim(t('help.description')),
    '',
    theme.bold(t('help.commands')),
    ...([
      'setup', 'status', 'telemetry', 'hostDevice', 'hostIngress', 'clientPair', 'clientUnpair', 'clientList', 'peerFamily',
      'bridgeInit', 'bridgeCheck',
    ] as const).map((cmd) => formatHelpLine(theme, t(`help.command.${cmd}`))),
    '',
    theme.bold(t('help.options')),
    ...([
      'lang', 'json', 'socket', 'wait', 'yes', 'noWait', 'debug', 'role', 'profile',
      'ingress', 'domain', 'cfToken', 'email', 'httpsPort', 'publicUrl', 'tunnelId',
      'proxy', 'deviceRole', 'hostUrl', 'code', 'name', 'invite',
      'oauth', 'oauthBrowser', 'oauthDevice', 'network', 'relay', 'all', 'telemetry', 'telemetryPreview',
      'plugin', 'pluginVersion', 'prefix', 'scope', 'locator', 'manifest', 'adapter', 'policy', 'out', 'force',
    ] as const).map((option) => formatHelpLine(theme, t(`help.option.${option}`))),
    '',
    theme.bold(t('help.examplesTitle')),
    `  ${theme.dim(t('help.example.setup'))}`,
    `  ${theme.dim(t('help.example.peer'))}`,
    `  ${theme.dim(t('help.example.oauthDevice'))}`,
    `  ${theme.dim(t('help.example.status'))}`,
    '',
    theme.dim(t('help.footer')),
  ]
  out.write(`${lines.join('\n')}\n`)
}

function staticVerdict(parsed: ParsedCliArgs, t: CliTranslator, out: { write(text: string): void }, packageVersion: string, theme: CliTheme): number | undefined {
  if (parsed.command === 'help') {
    printHelp(t, out, theme)
    return 0
  }
  if (parsed.command === 'version') {
    out.write(`${packageVersion}\n`)
    return 0
  }
  if (parsed.options.roleIssue === 'invalid') {
    out.write(`${t('err.role.invalid', { value: parsed.options.role ?? '' })}\n`)
    return 1
  }
  if (parsed.command === 'unknown') {
    out.write(`${t('err.unknownCommand', { command: parsed.unknownCommand ?? '' })}\n`)
    return 1
  }
  return undefined
}

export async function runCli(argv: readonly string[], deps?: CliRuntimeDeps): Promise<number> {
  const d = deps ?? {}
  const env = d.env ?? process.env
  const out = d.stdout ?? process.stdout
  const langIdx = argv.indexOf('--lang')
  const preLang = langIdx !== -1 ? argv[langIdx + 1] : undefined
  let t = createTranslator(resolveCliLang(preLang, env))
  const theme = d.theme ?? createCliTheme(out, env)
  const dshHome = d.dshHome ?? env.DSH_HOME ?? join(homedir(), '.dsh')
  const packageVersion = d.packageVersion ?? readPackageVersion()

  // The default readline prompter is created lazily and owned by this run —
  // an unclosed one would hold stdin open after the answer is printed.
  let ownedPrompter: CliPrompter | undefined
  let interactive = false
  const prompterFor = (): CliPrompter | undefined => {
    if (!interactive) return undefined
    if (d.prompter !== undefined) return d.prompter
    if (ownedPrompter === undefined) ownedPrompter = createReadlinePrompter(undefined, undefined, t, env)
    return ownedPrompter
  }

  const controller = new AbortController()
  const onSigint = (): void => {
    if (controller.signal.aborted) {
      process.exit(130)
      return
    }
    controller.abort()
  }
  if (d.abortSignal === undefined) process.on('SIGINT', onSigint)
  const abortSignal = d.abortSignal ?? controller.signal

  try {
    const parsed = parseCliArgs(argv)
    t = createTranslator(resolveCliLang(parsed.options.lang, env))
    interactive = isInteractiveSession(parsed, d.isTty ?? process.stdin.isTTY === true)
    const verdict = staticVerdict(parsed, t, out, packageVersion, theme)
    if (verdict !== undefined) return verdict

    if (parsed.command === 'setup') {
      const setupCtx: SetupCommandContext = {
        args: parsed,
        dshHome,
        interactive,
        t,
        stdout: out,
        ...(interactive ? { prompter: prompterFor() } : {}),
        ...(d.pollIntervalMs === undefined ? {} : { pollIntervalMs: d.pollIntervalMs }),
        abortSignal,
        ...(d.now === undefined ? {} : { now: d.now }),
        ...(d.cwd === undefined ? {} : { cwd: d.cwd }),
        ...(d.discover === undefined ? {} : { discover: d.discover }),
        ...(d.spawnCommand === undefined ? {} : { spawnCommand: d.spawnCommand }),
        ...(d.execProbe === undefined ? {} : { execProbe: d.execProbe }),
        ...(d.platform === undefined ? {} : { platform: d.platform }),
        ...(d.uid === undefined ? {} : { uid: d.uid }),
        ...(d.macosAppPath === undefined ? {} : { macosAppPath: d.macosAppPath }),
        ...(d.systemUnitDir === undefined ? {} : { systemUnitDir: d.systemUnitDir }),
        env,
        ...(d.fetchImpl === undefined ? {} : { fetchImpl: d.fetchImpl }),
        ...(d.openBrowser === undefined ? {} : { openBrowser: d.openBrowser }),
        theme,
        packageVersion,
      }
      return await runSetupCommand(setupCtx)
    }

    if (parsed.command === 'bridge.init' || parsed.command === 'bridge.check') {
      const prompter = parsed.command === 'bridge.init' ? prompterFor() : undefined
      const bridgeCtx: BridgeCommandContext = {
        args: parsed,
        cwd: d.cwd ?? process.cwd(),
        interactive,
        ...(prompter === undefined ? {} : { prompter }),
        t,
        stdout: out,
        theme,
        builtInAdapters: d.builtInAdapters ?? [],
      }
      return parsed.command === 'bridge.init'
        ? await runBridgeInitCommand(bridgeCtx)
        : await runBridgeCheckCommand(bridgeCtx)
    }

    const discover = d.discover ?? discoverCliSockets
    const platform = d.platform ?? process.platform
    const found = await discover({
      dshHome,
      ...(parsed.options.socket === undefined ? {} : { explicitSocket: parsed.options.socket }),
      platform,
    })
    if (found.live.length === 0 && found.versionMismatch.length > 0) {
      const mismatched = found.versionMismatch[0]
      out.write(`${t('err.protocolVersion', {
        found: String(mismatched?.cliProtocolVersion ?? '?'),
        expected: CLI_PROTOCOL_VERSION,
      })}\n`)
      return 1
    }
    const quietDiscovery = parsed.options.telemetryPreview || parsed.command === 'telemetry.preview'
    const up = await ensureDshRunning({
      dshHome,
      waitSeconds: parsed.options.wait,
      ...(parsed.options.socket === undefined ? {} : { explicitSocket: parsed.options.socket }),
      ...(d.platform === undefined ? {} : { platform: d.platform }),
      ...(d.uid === undefined ? {} : { uid: d.uid }),
      ...(d.execProbe === undefined ? {} : { execProbe: d.execProbe }),
      discover,
      ...(d.macosAppPath === undefined ? {} : { macosAppPath: d.macosAppPath }),
      ...(d.systemUnitDir === undefined ? {} : { systemUnitDir: d.systemUnitDir }),
      stdout: quietDiscovery ? { write: () => {} } : out,
      t,
    })
    if (!up.started) {
      if (quietDiscovery && up.message !== '') out.write(`${up.message}\n`)
      return 1
    }
    const ipc = up.client
    const prompter = prompterFor()
    const ctx = {
      args: parsed,
      ipc,
      t,
      interactive,
      ...(prompter === undefined ? {} : { prompter }),
      stdout: out,
      ...(d.now === undefined ? {} : { now: d.now }),
      ...(d.cwd === undefined ? {} : { cwd: d.cwd }),
      ...(d.pollIntervalMs === undefined ? {} : { pollIntervalMs: d.pollIntervalMs }),
      abortSignal,
      env,
      platform,
      ...(d.fetchImpl === undefined ? {} : { fetchImpl: d.fetchImpl }),
      ...(d.openBrowser === undefined ? {} : { openBrowser: d.openBrowser }),
      theme,
    }
    switch (parsed.command) {
      case 'status': return await runStatusCommand(ctx)
      case 'telemetry.on': return await runTelemetryCommand(ctx, 'on')
      case 'telemetry.off': return await runTelemetryCommand(ctx, 'off')
      case 'telemetry.status': return await runTelemetryCommand(ctx, 'status')
      case 'telemetry.preview': return await runTelemetryCommand(ctx, 'preview')
      case 'host.device.pair': return await runHostDevicePairCommand(ctx)
      case 'host.device.list': return await runHostDeviceListCommand(ctx)
      case 'host.device.revoke': return await runHostDeviceRevokeCommand(ctx)
      case 'host.ingress.start': return await runHostIngressStartCommand(ctx)
      case 'host.ingress.stop': return await runHostIngressStopCommand(ctx)
      case 'host.ingress.verify': return await runHostIngressVerifyCommand(ctx)
      case 'host.ingress.snippet': return await runHostIngressSnippetCommand(ctx)
      case 'client.pair': return await runClientPairCommand(ctx)
      case 'client.unpair': return await runClientUnpairCommand(ctx)
      case 'client.list': return await runClientListCommand(ctx)
      case 'peer.join': return await runPeerJoinCommand(ctx)
      case 'peer.status': return await runPeerStatusCommand(ctx)
      case 'peer.trust': return await runPeerTrustCommand(ctx)
      case 'peer.leave': return await runPeerLeaveCommand(ctx)
      default: {
        out.write(`${t('err.unknownCommand', { command: parsed.unknownCommand ?? '' })}\n`)
        return 1
      }
    }
  } catch (error) {
    if (error instanceof BadOptionValueError) {
      out.write(`${t('err.badOptionValue', { option: error.optionName, value: error.value })}\n`)
      return 1
    }
    if (error instanceof PromptAbortedError) {
      out.write(`${theme.dim(t('common.cancelled'))}\n`)
      return 130
    }
    if (error instanceof MissingRequiredOptionError) {
      out.write(`${t('err.missingOption', { option: error.optionName })}\n`)
      return 1
    }
    out.write(`${t('err.internal', { error: error instanceof Error ? error.message : String(error) })}\n`)
    return 1
  } finally {
    if (d.abortSignal === undefined) process.removeListener('SIGINT', onSigint)
    ownedPrompter?.close()
  }
}
