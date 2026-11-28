/**
 * Pure lenient Markdown-subset parser for the share card's assistant text
 * (ticket 09, PLAN §5.1 v1.2).
 *
 * Scope = the constructs assistant transcripts actually use: ATX headings,
 * paragraphs, ```/~~~ fenced code (with the language tag), 4-space indented
 * code, blockquotes, ordered/unordered lists (two indent levels, 2-space
 * multiples), GFM pipe tables with an alignment row, thematic breaks, and
 * own-line image placeholders; inline bold/italic/strikethrough/code/link with
 * backslash escapes. Nothing else — no HTML passthrough, no reference links,
 * no setext headings, no syntax highlighting (PLAN §8 scope discipline).
 *
 * Leniency beats strictness ON PURPOSE (PLAN §5.1): a share image that shows
 * stray asterisks is worse than one that shows plain text. Every marker pair
 * must CLOSE before it counts — unclosed, empty or implausible markers fall
 * back to their literal characters, so arbitrary prose round-trips as itself.
 * The parser is also total: any input yields a tree (empty input yields []).
 * Totality is enforced, not assumed: recursion (nested quotes, emphasis inside
 * link text) carries a depth counter and a pathological 5000-deep "> > > …"
 * degrades to literal paragraphs instead of overflowing the stack; one inline
 * run longer than {@link INLINE_PLAIN_MAX} skips inline parsing entirely —
 * every close-scan is then bounded, so no amount of unclosed markers can
 * regress past linear time.
 *
 * Hard rule for this file: no imports, no JSX, no DOM, no module side effects.
 * scripts/check-share-image.mjs loads it through Node type stripping, which
 * EXECUTES every value import, and the client bundler inlines it next to
 * share-card without new externals.
 */

/** One inline run. Emphasis nests by recursion; code/link leaves are atomic. */
export type MdSpan =
  | { kind: 'text'; text: string }
  | { kind: 'bold'; spans: MdSpan[] }
  | { kind: 'italic'; spans: MdSpan[] }
  | { kind: 'strike'; spans: MdSpan[] }
  | { kind: 'code'; text: string }
  | { kind: 'link'; spans: MdSpan[]; href: string }

/** One list item: inline content plus one nested level (the parser's cap). */
export interface MdListItem {
  spans: MdSpan[]
  /** Ordered item number as written (undefined for bullets). */
  number: number | undefined
  children: MdListItem[]
}

/** Column alignment from the delimiter row (null = unspecified/left). */
export type MdAlign = 'left' | 'center' | 'right' | null

/** One recognized block. The renderer switches on `kind` only. */
export type MdBlock =
  | { kind: 'heading'; level: number; spans: MdSpan[] }
  | { kind: 'para'; spans: MdSpan[] }
  | { kind: 'code'; lang: string | undefined; lines: string[] }
  | { kind: 'quote'; children: MdBlock[] }
  | { kind: 'list'; ordered: boolean; items: MdListItem[] }
  | { kind: 'table'; align: MdAlign[]; header: MdSpan[][]; rows: MdSpan[][][] }
  | { kind: 'hr' }
  | { kind: 'image'; alt: string; src: string }

function isWs(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '\n'
}

const ESCAPABLE = new Set<string>('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~'.split(''))

const MAX_DEPTH = 64

const INLINE_PLAIN_MAX = 4096

function parseInline(raw: string, depth = 0): MdSpan[] {
  if (depth >= MAX_DEPTH || raw.length > INLINE_PLAIN_MAX) {
    return raw === '' ? [] : [{ kind: 'text', text: raw }]
  }
  const spans: MdSpan[] = []
  let buf = ''
  const flush = (): void => {
    if (buf !== '') {
      spans.push({ kind: 'text', text: buf })
      buf = ''
    }
  }
  const n = raw.length
  let i = 0
  while (i < n) {
    const ch = raw[i]!

    if (ch === '\\') {
      const next = raw[i + 1]
      if (next !== undefined && ESCAPABLE.has(next)) {
        buf += next
        i += 2
      } else {
        buf += '\\'
        i += 1
      }
      continue
    }

    if (ch === '`') {
      const run = tickRun(raw, i)
      const close = findTickRun(raw, i + run, run)
      if (close !== -1) {
        flush()
        spans.push({ kind: 'code', text: raw.slice(i + run, close) })
        i = close + run
      } else {
        buf += '`'
        i += 1
      }
      continue
    }

    if (ch === '*') {
      const run = starRun(raw, i)
      const lengths = run >= 3 ? [3, 2, 1] : run === 2 ? [2, 1] : [1]
      let matched = false
      for (const len of lengths) {
        if (matched) break
        if (isWs(raw[i + len])) continue
        const close = findStarClose(raw, i + len, len)
        if (close === -1) continue
        const content = raw.slice(i + len, close)
        if (content.trim() === '') continue
        flush()
        const inner = parseInline(content, depth + 1)
        if (len === 3) spans.push({ kind: 'bold', spans: [{ kind: 'italic', spans: inner }] })
        else if (len === 2) spans.push({ kind: 'bold', spans: inner })
        else spans.push({ kind: 'italic', spans: inner })
        i = close + len
        matched = true
      }
      if (!matched) {
        buf += '*'
        i += 1
      }
      continue
    }

    if (ch === '~' && raw[i + 1] === '~') {
      const close = findStrikeClose(raw, i + 2)
      if (close !== -1 && raw.slice(i + 2, close).trim() !== '') {
        flush()
        spans.push({ kind: 'strike', spans: parseInline(raw.slice(i + 2, close), depth + 1) })
        i = close + 2
        continue
      }
      buf += '~'
      i += 1
      continue
    }

    if (ch === '[') {
      const link = tryLink(raw, i, depth)
      if (link !== undefined) {
        flush()
        spans.push(link.span)
        i = link.end
        continue
      }
      buf += '['
      i += 1
      continue
    }

    buf += ch
    i += 1
  }
  flush()
  return spans
}

function tickRun(raw: string, start: number): number {
  let n = 0
  while (raw[start + n] === '`') n += 1
  return n
}

function starRun(raw: string, start: number): number {
  let n = 0
  while (raw[start + n] === '*') n += 1
  return n
}

function findTickRun(raw: string, from: number, len: number): number {
  let j = from
  while (j + len <= raw.length) {
    if (raw[j] !== '`') {
      j += 1
      continue
    }
    let k = 0
    while (k < len && raw[j + k] === '`') k += 1
    if (k === len && raw[j + len] !== '`') return j
    while (raw[j] === '`') j += 1
  }
  return -1
}

function findStarClose(raw: string, from: number, len: number): number {
  let j = from
  while (j + len <= raw.length) {
    if (raw[j] === '\\') {
      j += 2
      continue
    }
    if (raw[j] === '*') {
      let k = 0
      while (k < len && raw[j + k] === '*') k += 1
      if (k === len && raw[j + len] !== '*' && raw[j - 1] !== undefined && !isWs(raw[j - 1]!)) return j
      while (raw[j] === '*') j += 1
      continue
    }
    j += 1
  }
  return -1
}

function findStrikeClose(raw: string, from: number): number {
  let j = from
  while (j + 2 <= raw.length) {
    if (raw[j] === '\\') {
      j += 2
      continue
    }
    if (raw[j] === '~') {
      if (raw[j + 1] === '~' && raw[j + 2] !== '~' && raw[j - 1] !== undefined && !isWs(raw[j - 1]!)) return j
      while (raw[j] === '~') j += 1
      continue
    }
    j += 1
  }
  return -1
}

function tryLink(raw: string, start: number, depth: number): { span: MdSpan; end: number } | undefined {
  let j = start + 1
  while (j < raw.length && raw[j] !== ']') {
    j += raw[j] === '\\' ? 2 : 1
  }
  if (j >= raw.length || raw[j + 1] !== '(') return undefined
  let k = j + 2
  while (k < raw.length && raw[k] !== ')') {
    k += raw[k] === '\\' ? 2 : 1
  }
  if (k >= raw.length) return undefined
  const href = raw.slice(j + 2, k)
  if (/[\s()]/.test(href)) return undefined
  const text = raw.slice(start + 1, j)
  return {
    span: { kind: 'link', spans: parseInline(text === '' ? href : text, depth + 1), href },
    end: k + 1,
  }
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})[ \t]*(.*)$/
const INDENTED = /^(?: {4,}|\t)/
const HR = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
const IMAGE_LINE = /^ {0,3}!\[([^[\]]*)\]\(([^()[\]\s]*)\)[ \t]*$/
const QUOTE_PREFIX = /^ {0,3}>[ \t]?/
const LIST_ITEM = /^( {0,8})([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/
const DELIM_CELL = /^:?-+:?$/

function splitCells(line: string): string[] {
  let cells = line.split('|')
  if (cells.length > 1) {
    if (cells[0]!.trim() === '') cells = cells.slice(1)
    if (cells.length > 1 && cells[cells.length - 1]!.trim() === '') cells = cells.slice(0, -1)
  }
  return cells.map((cell) => cell.trim())
}

function isDelimiterRow(line: string): boolean {
  if (!line.includes('|')) return false
  const cells = splitCells(line)
  return cells.length > 0 && cells.every((cell) => cell !== '' && DELIM_CELL.test(cell))
}

function alignOf(cell: string): MdAlign {
  const left = cell.startsWith(':')
  const right = cell.endsWith(':')
  if (left && right) return 'center'
  if (right) return 'right'
  if (left) return 'left'
  return null
}

function matchListItem(line: string): { indent: number; ordered: boolean; number: number | undefined; text: string } | undefined {
  const m = line.match(LIST_ITEM)
  if (m === null) return undefined
  const marker = m[2]!
  const ordered = /^\d/.test(marker)
  return {
    indent: m[1]!.length,
    ordered,
    number: ordered ? Number.parseInt(marker, 10) : undefined,
    text: m[3] ?? '',
  }
}

function leadingSpaces(line: string): number {
  if (line.startsWith('\t')) return 4
  let n = 0
  while (line[n] === ' ') n += 1
  return n
}

function parseBlocks(lines: readonly string[], depth = 0): MdBlock[] {
  const blocks: MdBlock[] = []
  let para: string[] = []
  const flushPara = (): void => {
    if (para.length > 0) {
      blocks.push({ kind: 'para', spans: parseInline(para.join('\n'), depth) })
      para = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]!

    if (line.trim() === '') {
      flushPara()
      i += 1
      continue
    }

    const fence = line.match(FENCE_OPEN)
    if (fence !== null) {
      flushPara()
      const ch = fence[1]![0]!
      const close = ch === '`' ? /^ {0,3}`{3,}[ \t]*$/ : /^ {0,3}~{3,}[ \t]*$/
      const body: string[] = []
      i += 1
      while (i < lines.length && !close.test(lines[i]!)) {
        body.push(lines[i]!)
        i += 1
      }
      i += 1
      const info = fence[2]?.trim() ?? ''
      blocks.push({ kind: 'code', lang: info === '' ? undefined : info, lines: body })
      continue
    }

    if (para.length === 0 && INDENTED.test(line)) {
      const strip = (s: string): string => s.replace(/^(?: {4}|\t)/, '')
      const body: string[] = [strip(line)]
      i += 1
      while (i < lines.length) {
        const next = lines[i]!
        if (INDENTED.test(next)) {
          body.push(strip(next))
          i += 1
          continue
        }
        if (next.trim() === '' && INDENTED.test(lines[i + 1] ?? '')) {
          body.push('')
          i += 1
          continue
        }
        break
      }
      blocks.push({ kind: 'code', lang: undefined, lines: body })
      continue
    }

    if (HR.test(line)) {
      flushPara()
      blocks.push({ kind: 'hr' })
      i += 1
      continue
    }

    const heading = line.match(HEADING)
    if (heading !== null) {
      flushPara()
      blocks.push({ kind: 'heading', level: heading[1]!.length, spans: parseInline((heading[2] ?? '').trim(), depth) })
      i += 1
      continue
    }

    const image = line.match(IMAGE_LINE)
    if (image !== null) {
      flushPara()
      blocks.push({ kind: 'image', alt: image[1] ?? '', src: image[2] ?? '' })
      i += 1
      continue
    }

    if (line.includes('|') && isDelimiterRow(lines[i + 1] ?? '')) {
      flushPara()
      const headerCells = splitCells(line)
      const alignCells = splitCells(lines[i + 1]!)
      const align: MdAlign[] = headerCells.map((_, c) => (c < alignCells.length ? alignOf(alignCells[c]!) : null))
      i += 2
      const rows: string[][] = []
      while (i < lines.length) {
        const row = lines[i]!
        if (row.trim() === '' || !row.includes('|')) break
        rows.push(splitCells(row))
        i += 1
      }
      blocks.push({
        kind: 'table',
        align,
        header: headerCells.map((cell) => parseInline(cell, depth)),
        rows: rows.map((cells) => headerCells.map((_, c) => parseInline(cells[c] ?? '', depth))),
      })
      continue
    }

    if (/^ {0,3}>/.test(line)) {
      flushPara()
      const inner: string[] = []
      while (i < lines.length && /^ {0,3}>/.test(lines[i]!)) {
        inner.push(lines[i]!.replace(QUOTE_PREFIX, ''))
        i += 1
      }
      blocks.push(depth + 1 >= MAX_DEPTH
        ? { kind: 'para', spans: [{ kind: 'text', text: inner.join('\n') }] }
        : { kind: 'quote', children: parseBlocks(inner, depth + 1) })
      continue
    }

    {
      const item = matchListItem(line)
      if (item !== undefined && item.indent <= 3) {
        flushPara()
        const collected = collectList(lines, i, depth)
        blocks.push(collected.block)
        i = collected.next
        continue
      }
    }

    para.push(line)
    i += 1
  }
  flushPara()
  return blocks
}

interface RawItem {
  text: string[]
  number: number | undefined
  children: RawItem[]
}

function collectList(lines: readonly string[], start: number, depth: number): { block: MdBlock; next: number } {
  const ordered = matchListItem(lines[start]!)!.ordered
  const items: RawItem[] = []
  const deepest = (): RawItem | undefined => {
    const top = items[items.length - 1]
    if (top === undefined) return undefined
    return top.children[top.children.length - 1] ?? top
  }
  let i = start
  while (i < lines.length) {
    const line = lines[i]!
    if (line.trim() === '') {
      let j = i + 1
      while (j < lines.length && lines[j]!.trim() === '') j += 1
      const nextItem = j < lines.length ? matchListItem(lines[j]!) : undefined
      if (nextItem !== undefined && nextItem.ordered === ordered) {
        i = j
        continue
      }
      break
    }
    const m = matchListItem(line)
    if (m !== undefined) {
      if (m.ordered !== ordered) break
      const raw: RawItem = { text: [m.text], number: m.number, children: [] }
      if (m.indent >= 2 && items.length > 0) items[items.length - 1]!.children.push(raw)
      else items.push(raw)
      i += 1
      continue
    }
    if (leadingSpaces(line) >= 2) {
      const target = deepest()
      if (target !== undefined) {
        target.text.push(line.trim())
        i += 1
        continue
      }
    }
    break
  }
  const finish = (raw: RawItem): MdListItem => ({
    spans: parseInline(raw.text.join('\n'), depth),
    number: raw.number,
    children: raw.children.map(finish),
  })
  return { block: { kind: 'list', ordered, items: items.map(finish) }, next: i }
}

/**
 * Parse a raw text block into the share card's Markdown tree.
 * @param text - raw text-block content from the share-export route.
 * @returns blocks in reading order; `[]` for blank input.
 */
export function parseMarkdown(text: string): MdBlock[] {
  return parseBlocks(text.replace(/\r\n?/g, '\n').split('\n'))
}
