/**
 * Incremental O(N) NDJSON byte-line accumulator for relay streams.
 *
 * Yields each newline-delimited frame immediately as it is found within a
 * chunk so consumers can process valid frames or terminate on an `end` frame
 * before subsequent bytes in the same read are scanned.
 */
export class NdjsonLineAccumulator {
  private pendingChunks: Uint8Array[] = []
  private pendingBytes = 0

  constructor(
    private readonly maxLineBytes: number,
    private readonly createLimitError: (maxBytes: number) => Error,
  ) {}

  public *pushChunk(value: Uint8Array): Generator<Uint8Array> {
    let pos = 0
    while (pos < value.byteLength) {
      const nl = value.indexOf(0x0a, pos)
      if (nl === -1) {
        const tailLen = value.byteLength - pos
        if (this.pendingBytes + tailLen > this.maxLineBytes) {
          throw this.createLimitError(this.maxLineBytes)
        }
        // Copy tail into an independent short buffer so V8 does not pin a multi-MB parent ArrayBuffer.
        this.pendingChunks.push(value.slice(pos))
        this.pendingBytes += tailLen
        break
      }
      const segLen = nl - pos
      if (this.pendingBytes + segLen > this.maxLineBytes) {
        throw this.createLimitError(this.maxLineBytes)
      }
      const lineBytes = this.assembleLine(value, pos, nl, segLen)
      pos = nl + 1
      yield lineBytes
    }
  }

  public flushTail(): Uint8Array | undefined {
    if (this.pendingBytes === 0) return undefined
    let tailBytes: Uint8Array
    if (this.pendingChunks.length === 1) {
      tailBytes = this.pendingChunks[0]!
    } else {
      tailBytes = new Uint8Array(this.pendingBytes)
      let offset = 0
      for (const chunk of this.pendingChunks) {
        tailBytes.set(chunk, offset)
        offset += chunk.byteLength
      }
    }
    this.pendingChunks = []
    this.pendingBytes = 0
    if (tailBytes.byteLength > 0 && tailBytes[tailBytes.byteLength - 1] === 0x0d) {
      tailBytes = tailBytes.subarray(0, tailBytes.byteLength - 1)
    }
    return tailBytes
  }

  private assembleLine(value: Uint8Array, pos: number, nl: number, segLen: number): Uint8Array {
    if (this.pendingChunks.length === 0) {
      const end = segLen > 0 && value[nl - 1] === 0x0d ? nl - 1 : nl
      return value.subarray(pos, end)
    }
    const total = this.pendingBytes + segLen
    const combined = new Uint8Array(total)
    let offset = 0
    for (const chunk of this.pendingChunks) {
      combined.set(chunk, offset)
      offset += chunk.byteLength
    }
    if (segLen > 0) combined.set(value.subarray(pos, nl), offset)
    this.pendingChunks = []
    this.pendingBytes = 0
    const end = total > 0 && combined[total - 1] === 0x0d ? total - 1 : total
    return end === total ? combined : combined.subarray(0, end)
  }
}
