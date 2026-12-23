const EMPTY_BUFFER = Buffer.alloc(0)
const COMPACT_THRESHOLD = 64

function toBufferView(chunk: Uint8Array): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk
  return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
}

/**
 * Chunked FIFO byte queue that avoids quadratic `Buffer.concat` copies when
 * accumulating fragmented network frames or backpressured streams.
 *
 * Uses a head cursor with thresholded compaction instead of `Array.prototype.shift()`,
 * and returns zero-copy `Buffer.prototype.subarray` slices whenever a read or shift
 * falls within the current head chunk.
 */
export class ChunkedByteQueue {
  private chunks: Buffer[] = []
  private headIndex = 0
  private headOffset = 0
  private totalLength = 0

  get length(): number {
    return this.totalLength
  }

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return
    const buf = toBufferView(chunk)
    this.chunks.push(buf)
    this.totalLength += buf.length
  }

  /**
   * Read up to `byteLength` bytes from the front of the queue without consuming
   * them. Returns a zero-copy `subarray` when satisfied within the head chunk.
   */
  peekHeader(byteLength: number): Buffer {
    if (byteLength <= 0 || this.totalLength === 0) return EMPTY_BUFFER
    const count = Math.min(byteLength, this.totalLength)
    const headChunk = this.chunks[this.headIndex]
    if (headChunk.length - this.headOffset >= count) {
      return headChunk.subarray(this.headOffset, this.headOffset + count)
    }
    const out = Buffer.allocUnsafe(count)
    let copied = 0
    let idx = this.headIndex
    let offset = this.headOffset
    while (copied < count) {
      const chunk = this.chunks[idx]
      const take = Math.min(chunk.length - offset, count - copied)
      chunk.copy(out, copied, offset, offset + take)
      copied += take
      idx += 1
      offset = 0
    }
    return out
  }

  /**
   * Search for the first occurrence of `sequence` across chunk boundaries.
   * Returns the 0-based byte offset from the front of the queue, or `-1` if
   * not found.
   */
  indexOf(sequence: Uint8Array): number {
    const seqLen = sequence.byteLength
    if (seqLen === 0) return 0
    if (this.totalLength < seqLen) return -1

    let baseOffset = 0
    const chunkCount = this.chunks.length
    for (let i = this.headIndex; i < chunkCount; i += 1) {
      const chunk = this.chunks[i]
      const startOffset = i === this.headIndex ? this.headOffset : 0
      const avail = chunk.length - startOffset
      const view = startOffset === 0 ? chunk : chunk.subarray(startOffset)
      const inChunk = view.indexOf(sequence)
      if (inChunk !== -1) return baseOffset + inChunk

      if (seqLen > 1 && i + 1 < chunkCount) {
        const boundaryStart = Math.max(startOffset, chunk.length - (seqLen - 1))
        const firstByte = sequence[0]
        for (let s = boundaryStart; s < chunk.length; s += 1) {
          if (chunk[s] !== firstByte) continue
          let matched = true
          let cIdx = i
          let cPos = s + 1
          for (let k = 1; k < seqLen; k += 1) {
            while (cIdx < chunkCount && cPos >= this.chunks[cIdx].length) {
              cIdx += 1
              cPos = 0
            }
            if (cIdx >= chunkCount || this.chunks[cIdx][cPos] !== sequence[k]) {
              matched = false
              break
            }
            cPos += 1
          }
          if (matched) return baseOffset + (s - startOffset)
        }
      }

      baseOffset += avail
    }
    return -1
  }

  /**
   * Consume and return up to `byteLength` bytes from the front of the queue.
   * Returns a zero-copy `subarray` when satisfied within the head chunk, or a
   * single linear copy when spanning multiple chunks.
   */
  shift(byteLength: number): Buffer {
    if (byteLength <= 0 || this.totalLength === 0) return EMPTY_BUFFER
    const count = Math.min(byteLength, this.totalLength)
    const headChunk = this.chunks[this.headIndex]
    const headAvail = headChunk.length - this.headOffset
    if (headAvail >= count) {
      const slice = headChunk.subarray(this.headOffset, this.headOffset + count)
      this.headOffset += count
      this.totalLength -= count
      if (this.headOffset === headChunk.length) {
        this.chunks[this.headIndex] = EMPTY_BUFFER
        this.headIndex += 1
        this.headOffset = 0
        this.maybeCompact()
      }
      return slice
    }

    const out = Buffer.allocUnsafe(count)
    let written = 0
    while (written < count) {
      const chunk = this.chunks[this.headIndex]
      const avail = chunk.length - this.headOffset
      const take = Math.min(avail, count - written)
      chunk.copy(out, written, this.headOffset, this.headOffset + take)
      written += take
      this.headOffset += take
      this.totalLength -= take
      if (this.headOffset === chunk.length) {
        this.chunks[this.headIndex] = EMPTY_BUFFER
        this.headIndex += 1
        this.headOffset = 0
      }
    }
    this.maybeCompact()
    return out
  }

  /**
   * Discard up to `byteLength` bytes from the front of the queue without
   * allocating an output buffer. Returns the number of bytes discarded.
   */
  discard(byteLength: number): number {
    if (byteLength <= 0 || this.totalLength === 0) return 0
    const count = Math.min(byteLength, this.totalLength)
    let remaining = count
    while (remaining > 0) {
      const chunk = this.chunks[this.headIndex]
      const avail = chunk.length - this.headOffset
      if (avail > remaining) {
        this.headOffset += remaining
        this.totalLength -= remaining
        return count
      }
      remaining -= avail
      this.totalLength -= avail
      this.chunks[this.headIndex] = EMPTY_BUFFER
      this.headIndex += 1
      this.headOffset = 0
    }
    this.maybeCompact()
    return count
  }

  clear(): void {
    this.chunks.length = 0
    this.headIndex = 0
    this.headOffset = 0
    this.totalLength = 0
  }

  private maybeCompact(): void {
    if (this.headIndex >= this.chunks.length) {
      this.chunks.length = 0
      this.headIndex = 0
      this.headOffset = 0
    } else if (this.headIndex >= COMPACT_THRESHOLD && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex)
      this.headIndex = 0
    }
  }
}
