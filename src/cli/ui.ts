import type { CliLang } from './i18n.js'

/** Raised when the user cancels an interactive TTY prompt via Ctrl-C. */
export class PromptAbortedError extends Error {
  constructor() {
    super('Prompt aborted by user')
    this.name = 'PromptAbortedError'
  }
}

export interface CliTheme {
  readonly enabled: boolean
  bold(text: string): string
  dim(text: string): string
  cyan(text: string): string
  green(text: string): string
  yellow(text: string): string
  red(text: string): string
  underline(text: string): string
  inverse(text: string): string
}

export function shouldUseColor(
  out: { isTTY?: boolean } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false
  if (env.FORCE_COLOR === '0') return false
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '') return true
  if (env.TERM === 'dumb') return false
  return out?.isTTY === true
}

function wrapAnsi(enabled: boolean, open: string, close: string): (text: string) => string {
  if (!enabled) return (text) => text
  return (text) => `${open}${text}${close}`
}

export function createCliTheme(
  out?: { isTTY?: boolean; write(text: string): void },
  env: NodeJS.ProcessEnv = process.env,
): CliTheme {
  const enabled = shouldUseColor(out, env)
  return {
    enabled,
    bold: wrapAnsi(enabled, '\x1b[1m', '\x1b[22m'),
    dim: wrapAnsi(enabled, '\x1b[2m', '\x1b[22m'),
    cyan: wrapAnsi(enabled, '\x1b[36m', '\x1b[39m'),
    green: wrapAnsi(enabled, '\x1b[32m', '\x1b[39m'),
    yellow: wrapAnsi(enabled, '\x1b[33m', '\x1b[39m'),
    red: wrapAnsi(enabled, '\x1b[31m', '\x1b[39m'),
    underline: wrapAnsi(enabled, '\x1b[4m', '\x1b[24m'),
    inverse: wrapAnsi(enabled, '\x1b[7m', '\x1b[27m'),
  }
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/gu

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '')
}

function isWideCodePoint(cp: number): boolean {
  if (cp < 0x1100) return false
  return (
    (cp >= 0x1100 && cp <= 0x115f)
    || cp === 0x2329
    || cp === 0x232a
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3040 && cp <= 0x3247)
    || (cp >= 0x3250 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe10 && cp <= 0xfe19)
    || (cp >= 0xfe30 && cp <= 0xfe6b)
    || (cp >= 0xff01 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd)
  )
}

export function displayWidth(text: string): number {
  const plain = stripAnsi(text)
  let width = 0
  for (const ch of plain) {
    const cp = ch.codePointAt(0)
    if (cp === undefined) continue
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) continue
    width += isWideCodePoint(cp) ? 2 : 1
  }
  return width
}

function padRightDisplay(text: string, targetWidth: number): string {
  const pad = Math.max(0, targetWidth - displayWidth(text))
  return `${text}${' '.repeat(pad)}`
}

export type BoxTone = 'brand' | 'ok' | 'warn' | 'err'

function borderColorOf(theme: CliTheme, tone: BoxTone): (text: string) => string {
  switch (tone) {
    case 'ok': return theme.green
    case 'warn': return theme.yellow
    case 'err': return theme.red
    default: return theme.cyan
  }
}

export function renderBox(
  theme: CliTheme,
  title: string | undefined,
  lines: readonly string[],
  tone: BoxTone = 'brand',
): string {
  const border = borderColorOf(theme, tone)
  const titleText = title === undefined || title === '' ? '' : ` ${title} `
  const titleWidth = titleText === '' ? 0 : displayWidth(titleText) + 2
  const contentWidth = Math.max(
    24,
    titleWidth,
    ...lines.map((line) => displayWidth(line)),
  )
  const top = titleText === ''
    ? `╭${'─'.repeat(contentWidth + 2)}╮`
    : `╭─${titleText}${'─'.repeat(Math.max(1, contentWidth + 1 - displayWidth(titleText)))}╮`
  const bottom = `╰${'─'.repeat(contentWidth + 2)}╯`
  const out = [border(top)]
  for (const line of lines) {
    out.push(`${border('│')} ${padRightDisplay(line, contentWidth)} ${border('│')}`)
  }
  out.push(border(bottom))
  return out.join('\n')
}

export function renderBanner(theme: CliTheme, name: string, version: string, subtitle: string): string {
  const ver = version !== '' && version !== 'unknown' ? `v${version}` : ''
  const head = `${theme.cyan('◆')}  ${theme.bold(name)}${ver === '' ? '' : `  ${theme.dim(ver)}`}`
  const body = subtitle === '' ? [head] : [head, theme.dim(subtitle)]
  return renderBox(theme, undefined, body, 'brand')
}

export function renderStepHeader(theme: CliTheme, title: string): string {
  const width = displayWidth(title)
  const trail = '─'.repeat(Math.max(4, 56 - width))
  return `\n${theme.cyan('┌─')} ${theme.bold(title)} ${theme.dim(trail)}`
}

export function formatLatency(theme: CliTheme, rttMs: number | null, unavailableLabel: string): string {
  if (rttMs === null) return theme.dim(unavailableLabel)
  const text = `${rttMs} ms`
  if (rttMs < 80) return theme.green(text)
  if (rttMs <= 200) return theme.yellow(text)
  return theme.red(text)
}

export interface CliSpinner {
  update(text: string): void
  succeed(text: string): void
  fail(text: string): void
  stop(clear?: boolean): void
}

const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const

export function createSpinner(
  out: { isTTY?: boolean; write(text: string): void },
  theme: CliTheme,
  initialText: string,
): CliSpinner {
  const animated = theme.enabled && out.isTTY === true
  let text = initialText
  let frame = 0
  let stopped = false
  let timer: ReturnType<typeof setInterval> | undefined

  const renderFrame = (): void => {
    const glyph = theme.cyan(SPINNER_FRAMES[frame % SPINNER_FRAMES.length] ?? '⠋')
    out.write(`\r\x1b[2K${glyph} ${text}`)
  }

  if (animated) {
    out.write('\x1b[?25l')
    renderFrame()
    timer = setInterval(() => {
      if (stopped) return
      frame += 1
      renderFrame()
    }, 90)
    timer.unref()
  } else {
    out.write(`${initialText}\n`)
  }

  const finish = (symbol: string, finalText?: string): void => {
    if (stopped) return
    stopped = true
    if (timer !== undefined) clearInterval(timer)
    if (animated) {
      out.write('\r\x1b[2K\x1b[?25h')
      if (finalText !== undefined) out.write(`${symbol} ${finalText}\n`)
    } else if (finalText !== undefined) {
      out.write(`${symbol} ${finalText}\n`)
    }
  }

  return {
    update(nextText: string): void {
      if (stopped) return
      text = nextText
      if (animated) renderFrame()
    },
    succeed(finalText: string): void {
      finish(theme.green('✓'), finalText)
    },
    fail(finalText: string): void {
      finish(theme.red('✗'), finalText)
    },
    stop(clear = true): void {
      if (stopped) return
      stopped = true
      if (timer !== undefined) clearInterval(timer)
      if (animated) {
        out.write(clear ? '\r\x1b[2K\x1b[?25h' : '\n\x1b[?25h')
      }
    },
  }
}

export function isExplicitLangOption(langFlag: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = langFlag?.trim().toLowerCase()
  if (flag === 'zh' || flag === 'en') return true
  const envLang = env.ZEN_REMOTE_LANG?.trim().toLowerCase()
  return envLang === 'zh' || envLang === 'en'
}

export function langLabel(lang: CliLang): string {
  return lang === 'zh' ? '简体中文 (Chinese)' : 'English'
}
