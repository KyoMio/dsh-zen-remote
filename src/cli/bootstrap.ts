import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join } from 'node:path'
import { emitKeypressEvents } from 'node:readline'
import type { Key } from 'node:readline'
import { createInterface } from 'node:readline/promises'
import type { Interface as ReadlineInterface } from 'node:readline/promises'
import type { Readable, Writable } from 'node:stream'
import { createCliIpcClient, discoverCliSockets } from './ipc-client.js'
import type { CliIpcClient, CliPingResponse, DiscoveredLive, DiscoveredSockets } from './ipc-client.js'
import { createTranslator, resolveCliLang } from './i18n.js'
import type { CliTranslator } from './i18n.js'
import { createCliTheme, displayWidth, PromptAbortedError } from './ui.js'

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
  setTranslator?(t: CliTranslator): void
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

type RawKeyStream = Readable & {
  isTTY?: boolean
  isRaw?: boolean
  setRawMode?: (mode: boolean) => void
}

type TtyOutStream = Writable & {
  isTTY?: boolean
  columns?: number
}

function renderedRowCount(lines: readonly string[], columns: number): number {
  const width = Math.max(20, columns)
  let rows = 0
  for (const line of lines) {
    const w = displayWidth(line)
    rows += Math.max(1, Math.ceil(w / width))
  }
  return rows
}

function clearRenderedRows(out: TtyOutStream, rows: number): void {
  if (rows <= 0) return
  if (rows > 1) out.write(`\x1b[${rows - 1}A`)
  out.write('\r\x1b[J')
}

function runRawKeyLoop(
  ttyIn: RawKeyStream,
  ttyOut: TtyOutStream,
  hideCursor: boolean,
  onKey: (str: string | undefined, key: Key) => 'done' | 'abort' | 'redraw',
  render: () => number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    emitKeypressEvents(ttyIn)
    const prevRaw = Boolean(ttyIn.isRaw)
    if (hideCursor) ttyOut.write('\x1b[?25l')
    ttyIn.setRawMode?.(true)
    ttyIn.resume()

    let rows = render()
    const cleanup = (): void => {
      ttyIn.removeListener('keypress', handleKeypress)
      try {
        ttyIn.setRawMode?.(prevRaw)
      } catch {}
      ttyIn.pause()
      if (hideCursor) ttyOut.write('\x1b[?25h')
    }

    const handleKeypress = (str: string | undefined, key: Key = {}): void => {
      if (key.ctrl === true && key.name === 'c') {
        clearRenderedRows(ttyOut, rows)
        cleanup()
        reject(new PromptAbortedError())
        return
      }
      const action = onKey(str, key)
      if (action === 'abort') {
        clearRenderedRows(ttyOut, rows)
        cleanup()
        reject(new PromptAbortedError())
        return
      }
      if (action === 'done') {
        clearRenderedRows(ttyOut, rows)
        cleanup()
        resolve()
        return
      }
      clearRenderedRows(ttyOut, rows)
      rows = render()
    }

    ttyIn.on('keypress', handleKeypress)
  })
}

export function createReadlinePrompter(
  input?: Readable,
  output?: Writable,
  t?: CliTranslator,
  env: NodeJS.ProcessEnv = process.env,
): CliPrompter {
  let translator = t ?? createTranslator(resolveCliLang(undefined, env))
  const inStream = (input ?? process.stdin) as RawKeyStream
  const out = (output ?? process.stdout) as TtyOutStream
  const theme = createCliTheme(out, env)
  const canRaw = inStream.isTTY === true && out.isTTY === true && typeof inStream.setRawMode === 'function'
  const rl: ReadlineInterface | undefined = canRaw ? undefined : createInterface({ input: inStream, output: out })
  const write = (text: string): void => { out.write(text) }
  const cols = (): number => out.columns ?? 80

  const askLine = async (prompt: string): Promise<string> => {
    if (rl !== undefined) return (await rl.question(prompt)).trim()
    const tempRl = createInterface({ input: inStream, output: out })
    let aborted = false
    const onSigint = (): void => {
      aborted = true
      tempRl.close()
    }
    tempRl.once('SIGINT', onSigint)
    try {
      const answer = await tempRl.question(prompt)
      return answer.trim()
    } catch (error) {
      if (aborted) throw new PromptAbortedError()
      throw error
    } finally {
      tempRl.removeListener('SIGINT', onSigint)
      tempRl.close()
      inStream.pause()
    }
  }

  const settledLine = (question: string, answer: string): string => (
    `${theme.green('✓')} ${theme.bold(question)}  ${theme.dim('›')}  ${theme.cyan(answer)}\n`
  )

  return {
    setTranslator(next: CliTranslator) {
      translator = next
    },

    async selectOne(question, choices, defaultIndex) {
      const safeDefault = Math.max(0, Math.min(choices.length - 1, defaultIndex))
      if (!canRaw || choices.length === 0) {
        write(`\n? ${question}\n`)
        choices.forEach((choice, i) => write(`  ${i + 1}. ${choice}${i === safeDefault ? `（${translator('prompt.defaultLabel')}）` : ''}\n`))
        while (true) {
          const line = await askLine(translator('prompt.selectOne', { max: choices.length, default: safeDefault + 1 }))
          if (line === '') return safeDefault
          const picked = Number.parseInt(line, 10)
          if (Number.isInteger(picked) && picked >= 1 && picked <= choices.length) return picked - 1
          write(`${translator('prompt.invalid', { value: line })}\n`)
        }
      }

      let cursor = safeDefault
      write('\n')
      await runRawKeyLoop(
        inStream,
        out,
        true,
        (str, key) => {
          if (key.name === 'up' || str === 'k') {
            cursor = (cursor - 1 + choices.length) % choices.length
            return 'redraw'
          }
          if (key.name === 'down' || str === 'j') {
            cursor = (cursor + 1) % choices.length
            return 'redraw'
          }
          if (key.name === 'return' || key.name === 'enter') return 'done'
          if (str !== undefined && /^[1-9]$/u.test(str) && choices.length <= 9) {
            const idx = Number.parseInt(str, 10) - 1
            if (idx >= 0 && idx < choices.length) {
              cursor = idx
              return 'done'
            }
          }
          return 'redraw'
        },
        () => {
          const hint = choices.length <= 9
            ? translator('prompt.keyHintSelectNum')
            : translator('prompt.keyHintSelect')
          const lines = [
            `${theme.cyan('◆')} ${theme.bold(question)} ${theme.dim(hint)}`,
            ...choices.map((choice, i) => {
              const active = i === cursor
              const pointer = active ? theme.cyan('❯') : ' '
              const label = active ? theme.bold(theme.cyan(choice)) : choice
              const def = i === safeDefault ? ` ${theme.dim(`(${translator('prompt.defaultLabel')})`)}` : ''
              return `  ${pointer} ${label}${def}`
            }),
          ]
          out.write(lines.join('\n'))
          return renderedRowCount(lines, cols())
        },
      )
      write(settledLine(question, choices[cursor] ?? ''))
      return cursor
    },

    async selectMulti(question, choices, defaultIndices, allowCustomInput = false) {
      if (!canRaw) {
        write(`\n? ${question}\n`)
        const defaults = new Set(defaultIndices)
        choices.forEach((choice, i) => write(`  ${defaults.has(i) ? '[x]' : '[ ]'} ${i + 1}. ${choice}\n`))
        if (allowCustomInput) write(`${translator('prompt.customEntryLine', { entry: translator('install.customEntry') })}\n`)
        while (true) {
          const line = await askLine(allowCustomInput ? translator('prompt.multiInputCustom') : translator('prompt.multiInputPlain'))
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
              const name = await askLine(translator('prompt.customName'))
              if (name === '') break
              if (!customNames.includes(name)) customNames.push(name)
            }
          }
          return { indices, customNames }
        }
      }

      const selected = new Set(defaultIndices.filter((i) => i >= 0 && i < choices.length))
      let cursor = 0
      let wantsCustom = false
      const totalRows = allowCustomInput ? choices.length + 1 : choices.length
      write('\n')
      await runRawKeyLoop(
        inStream,
        out,
        true,
        (str, key) => {
          if (key.name === 'up' || str === 'k') {
            cursor = (cursor - 1 + totalRows) % totalRows
            return 'redraw'
          }
          if (key.name === 'down' || str === 'j') {
            cursor = (cursor + 1) % totalRows
            return 'redraw'
          }
          if (key.name === 'space' || str === ' ') {
            if (cursor < choices.length) {
              if (selected.has(cursor)) selected.delete(cursor)
              else selected.add(cursor)
            } else if (allowCustomInput) {
              wantsCustom = !wantsCustom
            }
            return 'redraw'
          }
          if (allowCustomInput && (str === 'a' || str === 'A')) {
            wantsCustom = !wantsCustom
            return 'redraw'
          }
          if (key.name === 'return' || key.name === 'enter') return 'done'
          return 'redraw'
        },
        () => {
          const hint = allowCustomInput
            ? translator('prompt.keyHintMultiCustom')
            : translator('prompt.keyHintMulti')
          const lines = [
            `${theme.cyan('◆')} ${theme.bold(question)} ${theme.dim(hint)}`,
            ...choices.map((choice, i) => {
              const active = i === cursor
              const checked = selected.has(i)
              const pointer = active ? theme.cyan('❯') : ' '
              const mark = checked ? theme.green('◉') : theme.dim('◯')
              const label = active ? theme.bold(choice) : choice
              return `  ${pointer} ${mark} ${label}`
            }),
          ]
          if (allowCustomInput) {
            const active = cursor === choices.length
            const pointer = active ? theme.cyan('❯') : ' '
            const mark = wantsCustom ? theme.green('◉') : theme.dim('◯')
            lines.push(`  ${pointer} ${mark} ${theme.dim(translator('install.customEntry'))}`)
          }
          out.write(lines.join('\n'))
          return renderedRowCount(lines, cols())
        },
      )

      const indices = choices.map((_, i) => i).filter((i) => selected.has(i))
      const customNames: string[] = []
      if (wantsCustom) {
        while (true) {
          const name = await askLine(`${theme.cyan('◆')} ${translator('prompt.customName')}`)
          if (name === '') break
          if (!customNames.includes(name)) customNames.push(name)
        }
      }
      const summary = [
        ...indices.map((i) => choices[i]).filter((v): v is string => v !== undefined),
        ...customNames,
      ]
      write(settledLine(question, summary.length === 0 ? '—' : summary.join(', ')))
      return { indices, customNames }
    },

    async inputText(question, defaultValue, validate) {
      write('\n')
      while (true) {
        const suffix = defaultValue === undefined ? '' : ` ${theme.dim(`(${translator('prompt.defaultLabel')}: ${defaultValue})`)}`
        const promptLabel = canRaw
          ? `${theme.cyan('◆')} ${theme.bold(question)}${suffix} `
          : `? ${question}${defaultValue === undefined ? '' : `（${translator('prompt.defaultLabel')}：${defaultValue}）`} `
        const line = await askLine(promptLabel)
        const value = line === '' ? (defaultValue ?? '') : line
        const problem = validate?.(value)
        if (problem !== undefined) {
          write(`${theme.red(`✗ ${problem}`)}\n`)
          continue
        }
        if (value === '' && defaultValue === undefined) {
          write(`${theme.red(`✗ ${translator('prompt.requiredEmpty')}`)}\n`)
          continue
        }
        if (canRaw) write(settledLine(question, value))
        return value
      }
    },

    async inputSecret(question) {
      if (!canRaw) {
        if (inStream.isTTY !== true || rl === undefined) {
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
      }

      write('\n')
      while (true) {
        let buffer = ''
        await runRawKeyLoop(
          inStream,
          out,
          false,
          (str, key) => {
            if (key.name === 'return' || key.name === 'enter') return 'done'
            if (key.name === 'backspace' || key.name === 'delete') {
              if (buffer.length > 0) buffer = buffer.slice(0, -1)
              return 'redraw'
            }
            if (str !== undefined && !key.ctrl && !key.meta && str.length > 0 && str >= ' ') {
              buffer += str
            }
            return 'redraw'
          },
          () => {
            const masked = '*'.repeat(buffer.length)
            const line = `${theme.cyan('◆')} ${theme.bold(question)} ${theme.dim(masked)}`
            out.write(line)
            return renderedRowCount([line], cols())
          },
        )
        if (buffer === '') {
          write(`${theme.red(`✗ ${translator('prompt.requiredEmpty')}`)}\n`)
          continue
        }
        write(settledLine(question, '••••••••'))
        return buffer
      }
    },

    async confirm(question, defaultYes = true) {
      if (!canRaw) {
        write('\n')
        while (true) {
          const line = await askLine(`? ${question} ${defaultYes ? translator('prompt.confirmY') : translator('prompt.confirmN')} `)
          if (line === '') return defaultYes
          const lower = line.toLowerCase()
          if (lower === 'y' || lower === 'yes') return true
          if (lower === 'n' || lower === 'no') return false
          write(`${translator('prompt.invalid', { value: line })}\n`)
        }
      }

      let value = defaultYes
      write('\n')
      await runRawKeyLoop(
        inStream,
        out,
        true,
        (str, key) => {
          if (key.name === 'left' || key.name === 'right' || key.name === 'tab' || str === 'h' || str === 'l') {
            value = !value
            return 'redraw'
          }
          if (str === 'y' || str === 'Y') {
            value = true
            return 'done'
          }
          if (str === 'n' || str === 'N') {
            value = false
            return 'done'
          }
          if (key.name === 'return' || key.name === 'enter') return 'done'
          return 'redraw'
        },
        () => {
          const yesPill = value ? theme.bold(theme.green(`● ${translator('common.yes')}`)) : theme.dim(`○ ${translator('common.yes')}`)
          const noPill = !value ? theme.bold(theme.cyan(`● ${translator('common.no')}`)) : theme.dim(`○ ${translator('common.no')}`)
          const line = `${theme.cyan('◆')} ${theme.bold(question)}  ${yesPill}  ${theme.dim('/')}  ${noPill}  ${theme.dim(translator('prompt.keyHintConfirm'))}`
          out.write(line)
          return renderedRowCount([line], cols())
        },
      )
      write(settledLine(question, value ? translator('common.yes') : translator('common.no')))
      return value
    },

    close() {
      rl?.close()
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

const WIN_CMD_UNSAFE_RE = /[&|<>^%!"\r\n]/u

function isFileQuiet(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile()
  } catch {
    return false
  }
}

function orderedWinExts(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PATHEXT ?? env.Pathext ?? '.COM;.EXE;.BAT;.CMD'
  const seen = new Set<string>()
  const parsed: string[] = []
  for (const part of raw.split(';')) {
    const trimmed = part.trim()
    if (trimmed === '') continue
    const ext = trimmed.startsWith('.') ? trimmed : `.${trimmed}`
    const lower = ext.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    parsed.push(lower)
  }
  const preferred: string[] = []
  const middle: string[] = []
  const shims: string[] = []
  for (const ext of parsed) {
    const lower = ext.toLowerCase()
    if (lower === '.exe' || lower === '.com') preferred.push(ext)
    else if (lower === '.cmd' || lower === '.bat') shims.push(ext)
    else middle.push(ext)
  }
  for (const fallback of ['.exe', '.com', '.cmd', '.bat']) {
    if (!seen.has(fallback)) {
      if (fallback === '.exe' || fallback === '.com') preferred.push(fallback)
      else shims.push(fallback)
    }
  }
  return [...preferred, ...middle, ...shims]
}

export function resolveCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (command === '') return undefined
  const isWin = platform === 'win32'
  if (/[\\/]/u.test(command)) {
    if (isFileQuiet(command)) return command
    if (isWin && extname(command) === '') {
      for (const ext of orderedWinExts(env)) {
        const candidate = `${command}${ext}`
        if (isFileQuiet(candidate)) return candidate
      }
    }
    return undefined
  }
  const rawPath = isWin ? (env.PATH || env.Path || '') : (env.PATH || '')
  const sep = isWin ? ';' : ':'
  const dirs = rawPath
    .split(sep)
    .map((entry) => (isWin ? entry.trim().replace(/^"(.*)"$/u, '$1') : entry))
    .filter((entry) => entry !== '')
  const exts = isWin ? orderedWinExts(env) : ['']
  const cmdExt = isWin ? extname(command) : ''
  for (const dir of dirs) {
    if (isWin && cmdExt !== '') {
      const direct = join(dir, command)
      if (isFileQuiet(direct)) return direct
    }
    for (const ext of exts) {
      const candidate = join(dir, `${command}${ext}`)
      if (isFileQuiet(candidate)) return candidate
    }
  }
  return undefined
}

function quoteWinCmdToken(token: string): string {
  return token === '' || /\s/u.test(token) ? `"${token}"` : token
}

export interface SpawnDshPluginAddOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
}

export function spawnDshPluginAdd(
  command: string,
  args: readonly string[],
  options?: SpawnDshPluginAddOptions,
): Promise<number> {
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const resolved = platform === 'win32'
    ? (resolveCommandOnPath(command, env, platform) ?? command)
    : command
  const isBatchShim = platform === 'win32' && /\.(?:cmd|bat)$/iu.test(resolved)
  if (isBatchShim) {
    if (WIN_CMD_UNSAFE_RE.test(resolved) || args.some((arg) => WIN_CMD_UNSAFE_RE.test(arg))) {
      return Promise.resolve(1)
    }
    const comSpec = env.ComSpec || env.COMSPEC || 'cmd.exe'
    const cmdLine = [quoteWinCmdToken(resolved), ...args.map(quoteWinCmdToken)].join(' ')
    return new Promise((resolve) => {
      execFile(
        comSpec,
        ['/d', '/s', '/c', `"${cmdLine}"`],
        { timeout: 120_000, windowsVerbatimArguments: true, env },
        (error) => {
          if (!error) {
            resolve(0)
            return
          }
          const code = (error as NodeJS.ErrnoException & { code?: number | string }).code
          resolve(typeof code === 'number' ? code : 1)
        },
      )
    })
  }
  return new Promise((resolve) => {
    execFile(resolved, [...args], { timeout: 120_000, ...(options?.env === undefined ? {} : { env }) }, (error) => {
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
    const message = t(platform === 'win32' ? 'err.crossUserSocketWin' : 'err.crossUserSocket')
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
