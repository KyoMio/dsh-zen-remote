import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { Interface as ReadlineInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import { createCliIpcClient, discoverCliSockets } from './ipc-client.js'
import type { CliIpcClient, CliPingResponse, DiscoveredLive, DiscoveredSockets } from './ipc-client.js'
import { createTranslator, resolveCliLang } from './i18n.js'
import type { CliTranslator } from './i18n.js'

export interface CliMultiSelection {
  indices: number[]
  customNames: string[]
}

export interface CliPrompter {
  selectOne(question: string, choices: readonly string[], defaultIndex: number): Promise<number>
  selectMulti(question: string, choices: readonly string[], defaultIndices: readonly number[], allowCustomInput?: boolean): Promise<CliMultiSelection>
  inputText(question: string, defaultValue?: string, validate?: (value: string) => string | undefined): Promise<string>
  inputSecret?(question: string): Promise<string>
  confirm(question: string, defaultYes?: boolean): Promise<boolean>
  close(): void
}

/** Raised when a required value is missing in a run that must not prompt
 * (`!isTTY` or `--yes`). Carries the option name so the top level can render
 * one precise bilingual line instead of a stack trace. */
export class MissingRequiredOptionError extends Error {
  readonly optionName: string

  constructor(optionName: string) {
    super(`missing required option: --${optionName}`)
    this.name = 'MissingRequiredOptionError'
    this.optionName = optionName
  }
}

export function isInteractiveSession(args: { options: { yes: boolean } }, isTty: boolean): boolean {
  return isTty && !args.options.yes
}

export async function promptOrFail<T>(params: {
  optionName: string
  interactive: boolean
  provided: T | undefined
  ask: () => Promise<T>
}): Promise<T> {
  if (params.provided !== undefined) return params.provided
  if (!params.interactive) throw new MissingRequiredOptionError(params.optionName)
  return params.ask()
}

export function createReadlinePrompter(input?: Readable, output?: Writable, t?: CliTranslator): CliPrompter {
  const translator = t ?? createTranslator(resolveCliLang(undefined))
  const out = output ?? process.stdout
  const rl: ReadlineInterface = createInterface({ input: input ?? process.stdin, output: out })
  const write = (text: string): void => { out.write(text) }
  const ask = async (prompt: string): Promise<string> => (await rl.question(prompt)).trim()

  return {
    async selectOne(question, choices, defaultIndex) {
      write(`\n? ${question}\n`)
      choices.forEach((choice, i) => write(`  ${i + 1}. ${choice}${i === defaultIndex ? `（${translator('prompt.defaultLabel')}）` : ''}\n`))
      while (true) {
        const line = await ask(translator('prompt.selectOne', { max: choices.length, default: defaultIndex + 1 }))
        if (line === '') return defaultIndex
        const picked = Number.parseInt(line, 10)
        if (Number.isInteger(picked) && picked >= 1 && picked <= choices.length) return picked - 1
        write(`${translator('prompt.invalid', { value: line })}\n`)
      }
    },

    async selectMulti(question, choices, defaultIndices, allowCustomInput = false) {
      write(`\n? ${question}\n`)
      const defaults = new Set(defaultIndices)
      choices.forEach((choice, i) => write(`  ${defaults.has(i) ? '[x]' : '[ ]'} ${i + 1}. ${choice}\n`))
      if (allowCustomInput) write(`${translator('prompt.customEntryLine', { entry: translator('install.customEntry') })}\n`)
      while (true) {
        const line = await ask(allowCustomInput ? translator('prompt.multiInputCustom') : translator('prompt.multiInputPlain'))
        if (line === '') return { indices: [...defaultIndices], customNames: [] }
        const indices: number[] = []
        let wantsCustom = false
        let valid = true
        for (const token of line.split(/[,\s]+/u).filter((part) => part !== '')) {
          if (allowCustomInput && /^[aA]$/u.test(token)) {
            wantsCustom = true
            continue
          }
          const picked = Number.parseInt(token, 10)
          if (!Number.isInteger(picked) || picked < 1 || picked > choices.length) {
            valid = false
            break
          }
          if (!indices.includes(picked - 1)) indices.push(picked - 1)
        }
        if (!valid) {
          write(`${translator('prompt.invalid', { value: line })}\n`)
          continue
        }
        const customNames: string[] = []
        if (wantsCustom) {
          while (true) {
            const name = await ask(translator('prompt.customName'))
            if (name === '') break
            if (!customNames.includes(name)) customNames.push(name)
          }
        }
        return { indices, customNames }
      }
    },

    async inputText(question, defaultValue, validate) {
      write('\n')
      while (true) {
        const suffix = defaultValue === undefined ? '' : `（${translator('prompt.defaultLabel')}：${defaultValue}）`
        const line = await ask(`? ${question}${suffix} `)
        const value = line === '' ? (defaultValue ?? '') : line
        const problem = validate?.(value)
        if (problem !== undefined) {
          write(`${problem}\n`)
          continue
        }
        if (value === '' && defaultValue === undefined) {
          write(`${translator('prompt.requiredEmpty')}\n`)
          continue
        }
        return value
      }
    },

    async inputSecret(question) {
      const ttyIn = (input ?? process.stdin) as Partial<NodeJS.ReadStream>
      if (ttyIn.isTTY !== true) {
        return await this.inputText(question)
      }
      write('\n')
      while (true) {
        write(`? ${question} `)
        const rlInternal = rl as unknown as { _writeToOutput?: (chunk: string) => void }
        const originalWrite = rlInternal._writeToOutput
        let value = ''
        try {
          if (originalWrite !== undefined) {
            rlInternal._writeToOutput = () => {}
          }
          value = await rl.question('')
        } finally {
          if (originalWrite !== undefined) {
            rlInternal._writeToOutput = originalWrite
          }
          write('\n')
        }
        if (value === '') {
          write(`${translator('prompt.requiredEmpty')}\n`)
          continue
        }
        return value
      }
    },

    async confirm(question, defaultYes = true) {
      write('\n')
      while (true) {
        const line = await ask(`? ${question} ${defaultYes ? translator('prompt.confirmY') : translator('prompt.confirmN')} `)
        if (line === '') return defaultYes
        const lower = line.toLowerCase()
        if (lower === 'y' || lower === 'yes') return true
        if (lower === 'n' || lower === 'no') return false
        write(`${translator('prompt.invalid', { value: line })}\n`)
      }
    },

    close() {
      rl.close()
    },
  }
}

export interface CandidateProfile {
  name: string
  installed: boolean
}

function profileHasPlugin(profileDir: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    if (parsed === null || typeof parsed !== 'object') return false
    const pkg = parsed as {
      dependencies?: Record<string, unknown>
      dsh?: { profile?: { bundles?: unknown } }
    }
    if (pkg.dependencies !== undefined && typeof pkg.dependencies === 'object' && 'dsh-zen-remote' in pkg.dependencies) return true
    const bundles = pkg.dsh?.profile?.bundles
    if (Array.isArray(bundles) && bundles.includes('dsh-zen-remote')) return true
    if (bundles !== null && typeof bundles === 'object' && !Array.isArray(bundles) && 'dsh-zen-remote' in bundles) return true
  } catch {}
  return false
}

export function scanCandidateProfiles(dshHome: string): CandidateProfile[] {
  const found: CandidateProfile[] = []
  let entries: ReadonlyArray<{ name: string; isDirectory(): boolean }> = []
  try {
    entries = readdirSync(join(dshHome, 'profiles'), { withFileTypes: true })
  } catch {}
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'desktop' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue
    found.push({ name: entry.name, installed: profileHasPlugin(join(dshHome, 'profiles', entry.name)) })
  }
  const webIndex = found.findIndex((profile) => profile.name === 'web')
  if (webIndex > 0) {
    const [web] = found.splice(webIndex, 1)
    if (web !== undefined) found.unshift(web)
  } else if (webIndex === -1) {
    found.unshift({ name: 'web', installed: false })
  }
  return found
}

function pickPreferredProfile(profiles: readonly string[]): string | undefined {
  return profiles.includes('web') ? 'web' : profiles[0]
}

export function spawnDshPluginAdd(command: string, args: readonly string[]): Promise<number> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: 120_000 }, (error) => {
      if (!error) {
        resolve(0)
        return
      }
      const code = (error as NodeJS.ErrnoException & { code?: number | string }).code
      resolve(typeof code === 'number' ? code : 1)
    })
  })
}

export interface EnsurePluginInstalledOptions {
  dshHome: string
  profileFlag?: readonly string[]
  interactive?: boolean
  prompter?: CliPrompter
  spawnCommand?: (command: string, args: readonly string[]) => Promise<number>
  stdout?: { write(text: string): void }
  t?: CliTranslator
}

export interface EnsurePluginInstalledResult {
  ok: boolean
  code: 'ok' | 'desktop-refused' | 'install-failed' | 'no-profiles'
  targets: string[]
  preferredProfile: string | undefined
  installedNow: string[]
  selectedBy: 'flag' | 'prompt' | 'default' | 'already-installed'
  failedProfile?: string
  manualCommand?: string
}

/**
 * Make sure `dsh-zen-remote` is installed into at least one usable profile:
 * explicit `--profile` wins; otherwise an already-installed profile ends the
 * flow; otherwise an interactive TTY multi-selects from the candidate scan
 * (default-checked `web`, manual names welcome) and a non-interactive run
 * defaults to `web`. Each selected profile gets
 * `dsh plugin --profile <name> add dsh-zen-remote`; a failure prints the
 * verbatim manual command and reports `install-failed`. `desktop` is
 * refused everywhere — the DeepSeek Harness app owns that profile.
 */
export async function ensurePluginInstalled(options: EnsurePluginInstalledOptions): Promise<EnsurePluginInstalledResult> {
  const t = options.t ?? createTranslator(resolveCliLang(undefined))
  const out = options.stdout ?? process.stdout
  const spawn = options.spawnCommand ?? spawnDshPluginAdd
  const interactive = options.interactive ?? false

  const desktopIn = (names: readonly string[]): string[] => names.filter((name) => name === 'desktop')
  const refused = (targets: string[], selectedBy: EnsurePluginInstalledResult['selectedBy']): EnsurePluginInstalledResult => {
    const offending = desktopIn(targets)
    out.write(`${t('err.desktopProfile', { profiles: offending.join(', ') })}\n`)
    return { ok: false, code: 'desktop-refused', targets, preferredProfile: pickPreferredProfile(targets), installedNow: [], selectedBy }
  }

  let targets: string[]
  let selectedBy: EnsurePluginInstalledResult['selectedBy']
  if (options.profileFlag !== undefined) {
    targets = options.profileFlag.map((name) => name.trim()).filter((name) => name !== '')
    selectedBy = 'flag'
    if (desktopIn(targets).length > 0) return refused(targets, selectedBy)
  } else {
    const candidates = scanCandidateProfiles(options.dshHome)
    const installed = candidates.filter((profile) => profile.installed).map((profile) => profile.name)
    if (installed.length > 0) {
      out.write(`${t('install.installed', { profiles: installed.join(', ') })}\n`)
      return { ok: true, code: 'ok', targets: installed, preferredProfile: pickPreferredProfile(installed), installedNow: [], selectedBy: 'already-installed' }
    }
    out.write(`${t('install.noneInstalled')}\n`)
    if (interactive && options.prompter !== undefined) {
      const selection = await options.prompter.selectMulti(
        t('install.selectQuestion'),
        candidates.map((profile) => profile.name),
        [0],
        true,
      )
      const chosen = selection.indices
        .map((index) => candidates[index]?.name)
        .filter((name): name is string => name !== undefined)
      const custom = selection.customNames.map((name) => name.trim()).filter((name) => name !== '')
      targets = [...chosen, ...custom]
      selectedBy = 'prompt'
    } else {
      targets = ['web']
      selectedBy = 'default'
    }
    if (desktopIn(targets).length > 0) return refused(targets, selectedBy)
    if (targets.length === 0) {
      return { ok: false, code: 'no-profiles', targets, preferredProfile: undefined, installedNow: [], selectedBy }
    }
  }

  const installedNow: string[] = []
  for (const profile of targets) {
    out.write(`${t('install.running', { profile })}\n`)
    let code: number
    try {
      code = await spawn('dsh', ['plugin', '--profile', profile, 'add', 'dsh-zen-remote'])
    } catch {
      code = 1
    }
    if (code !== 0) {
      const manualCommand = `dsh plugin --profile ${profile} add dsh-zen-remote`
      out.write(`${t('install.failed', { profile, code, command: manualCommand })}\n`)
      return { ok: false, code: 'install-failed', targets, preferredProfile: pickPreferredProfile(targets), installedNow, selectedBy, failedProfile: profile, manualCommand }
    }
    installedNow.push(profile)
  }
  out.write(`${t('install.done', { profiles: installedNow.join(', ') })}\n`)
  return { ok: true, code: 'ok', targets, preferredProfile: pickPreferredProfile(targets), installedNow, selectedBy }
}

export interface ExecProbeResult {
  code: number
  stdout: string
}

export type ExecProbe = (command: string, args: readonly string[]) => Promise<ExecProbeResult>

export interface EnsureDshRunningOptions {
  dshHome: string
  targetRole?: 'host' | 'client'
  preferredProfile?: string
  waitSeconds?: number
  explicitSocket?: string
  platform?: NodeJS.Platform
  uid?: number
  execProbe?: ExecProbe
  discover?: typeof discoverCliSockets
  macosAppPath?: string
  systemUnitDir?: string
  stdout?: { write(text: string): void }
  t?: CliTranslator
}

export type EnsureDshRunningResult =
  | { started: true; client: CliIpcClient; socketPath: string; ping: CliPingResponse }
  | { started: false; outcome: 'permission-denied' | 'no-daemon' | 'timeout'; message: string }

const DEFAULT_WAIT_SECONDS = 20
const POLL_INTERVAL_MS = 300
const DEFAULT_MACOS_APP_PATH = '/Applications/DeepSeek Harness.app'
const DEFAULT_SYSTEM_UNIT_DIR = '/etc/systemd/system'
const MACOS_LAUNCHD_LABEL = 'ai.deepseek.dsh.web'

export function execProbeReal(command: string, args: readonly string[]): Promise<ExecProbeResult> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: 10_000 }, (error, stdout) => {
      if (!error) {
        resolve({ code: 0, stdout: String(stdout ?? '') })
        return
      }
      const code = (error as NodeJS.ErrnoException & { code?: number | string }).code
      resolve({ code: typeof code === 'number' ? code : 127, stdout: String((error as { stdout?: unknown }).stdout ?? '') })
    })
  })
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function listSystemUnits(dir: string): string | undefined {
  try {
    for (const name of readdirSync(dir)) {
      if (/^dsh[\w@.-]*\.service$/u.test(name)) return name
    }
  } catch {}
  return undefined
}

interface DaemonTriggerContext {
  execProbe: ExecProbe
  uid: number
  preferredProfile: string
  macosAppPath: string
  systemUnitDir: string
  out: { write(text: string): void }
  t: CliTranslator
}

/**
 * Try to bring a daemon-managed DSH up, strictly by EXISTING service units —
 * the CLI never daemonizes on its own (a second supervisor would fight the
 * user's own setup). Returns whether a start command ran and succeeded.
 *   Linux: systemd user unit `dsh*.service`, else a system-level one.
 *   macOS: the launchd label, else the app bundle in /Applications.
 *   Windows (and everything unmatched): nothing to try — manual guidance.
 */
async function triggerDaemon(platform: NodeJS.Platform, ctx: DaemonTriggerContext): Promise<boolean> {
  if (platform === 'linux') {
    const userUnits = await ctx.execProbe('systemctl', ['--user', 'list-unit-files', 'dsh*'])
    const unit = userUnits.code === 0
      ? /(?:^|\s)(dsh[\w@.-]*\.service)\b/u.exec(userUnits.stdout)?.[1]
      : undefined
    if (unit !== undefined) {
      ctx.out.write(`${ctx.t('launch.linuxUserUnit', { unit })}\n`)
      const started = await ctx.execProbe('systemctl', ['--user', 'start', unit])
      return started.code === 0
    }
    const systemUnit = listSystemUnits(ctx.systemUnitDir)
    if (systemUnit !== undefined) {
      ctx.out.write(`${ctx.t('launch.linuxSystemUnit', { unit: systemUnit })}\n`)
      const started = await ctx.execProbe('systemctl', ['start', systemUnit])
      return started.code === 0
    }
    return false
  }
  if (platform === 'darwin') {
    const target = `gui/${ctx.uid}/${MACOS_LAUNCHD_LABEL}`
    const printed = await ctx.execProbe('launchctl', ['print', target])
    if (printed.code === 0) {
      ctx.out.write(`${ctx.t('launch.macosService')}\n`)
      const kicked = await ctx.execProbe('launchctl', ['kickstart', '-k', target])
      return kicked.code === 0
    }
    if (existsSync(ctx.macosAppPath)) {
      ctx.out.write(`${ctx.t('launch.macosApp')}\n`)
      const opened = await ctx.execProbe('open', ['-a', ctx.macosAppPath])
      return opened.code === 0
    }
    return false
  }
  return false
}

export async function ensureDshRunning(options: EnsureDshRunningOptions): Promise<EnsureDshRunningResult> {
  const t = options.t ?? createTranslator(resolveCliLang(undefined))
  const out = options.stdout ?? process.stdout
  const execProbe = options.execProbe ?? execProbeReal
  const discover = options.discover ?? discoverCliSockets
  const platform = options.platform ?? process.platform
  const waitSeconds = options.waitSeconds ?? DEFAULT_WAIT_SECONDS
  const discoverOptions = {
    dshHome: options.dshHome,
    ...(options.explicitSocket === undefined ? {} : { explicitSocket: options.explicitSocket }),
    platform,
  }

  const pickLive = (found: DiscoveredSockets): DiscoveredLive | undefined => {
    if (options.targetRole !== undefined) {
      const match = found.live.find((entry) => entry.role === options.targetRole)
      if (match !== undefined) return match
    }
    return found.live[0]
  }
  const liveResult = (entry: DiscoveredLive): EnsureDshRunningResult => {
    out.write(`${t('launch.found', { role: entry.role, socketPath: entry.socketPath })}\n`)
    return { started: true, client: createCliIpcClient(entry.socketPath), socketPath: entry.socketPath, ping: entry }
  }
  const deniedResult = (): EnsureDshRunningResult => {
    const message = t('err.crossUserSocket')
    out.write(`${message}\n`)
    return { started: false, outcome: 'permission-denied', message }
  }

  const first = await discover(discoverOptions)
  const firstLive = pickLive(first)
  if (firstLive !== undefined) return liveResult(firstLive)
  if (first.permissionDenied.length > 0) return deniedResult()

  out.write(`${t('launch.probing')}\n`)
  const triggered = await triggerDaemon(platform, {
    execProbe,
    uid: options.uid ?? (typeof process.getuid === 'function' ? process.getuid() : 501),
    preferredProfile: options.preferredProfile ?? 'web',
    macosAppPath: options.macosAppPath ?? DEFAULT_MACOS_APP_PATH,
    systemUnitDir: options.systemUnitDir ?? DEFAULT_SYSTEM_UNIT_DIR,
    out,
    t,
  })

  if (!triggered) {
    const message = t('launch.manual', { profile: options.preferredProfile ?? 'web' })
    out.write(`${message}\n`)
    return { started: false, outcome: 'no-daemon', message }
  }

  out.write(`${t('launch.waiting', { seconds: waitSeconds })}\n`)
  const deadline = Date.now() + waitSeconds * 1000
  while (Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS)
    const found = await discover(discoverOptions)
    const live = pickLive(found)
    if (live !== undefined) return liveResult(live)
    if (found.permissionDenied.length > 0) return deniedResult()
  }
  const message = t('launch.timeout', { seconds: waitSeconds })
  out.write(`${message}\n`)
  return { started: false, outcome: 'timeout', message }
}
