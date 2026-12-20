import { createHash } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { isBinaryContent } from '../../constants/files.js'
import { FILE_CHANGED } from './file-version.js'

export interface TextRange {
  offset?: number
  limit?: number
  maxBytes: number
}

export interface TextRangeResult {
  content: string
  startLine: number
  numLines: number
  totalLines: number
  mtimeMs: number
  contentHash: string
}

const STREAM_THRESHOLD = 10 * 1024 * 1024
const CHUNK_SIZE = 256 * 1024

/** Scan bytes rather than buffered lines: even an unselected line can be huge.
 * Count the trailing empty line like split('\\n') and preserve CRLF verbatim.
 * This module also runs inside the standalone Worker. */
export async function readTextRange(
  path: string,
  { offset = 1, limit, maxBytes }: TextRange,
  signal?: AbortSignal,
): Promise<TextRangeResult> {
  signal?.throwIfAborted()
  const before = await stat(path)
  if (before.isDirectory())
    throw new Error(`${path} is a directory, not a file`)
  if (!before.isFile()) throw new Error(`${path} is not a regular file`)
  if (limit === undefined && before.size > maxBytes) {
    throw new Error(
      `File content (${before.size} bytes) exceeds maximum allowed size (${maxBytes} bytes). Use offset and limit, Grep, or allow_large if you need the whole file.`,
    )
  }

  const handle = await open(path, 'r')
  try {
    const buffer = Buffer.allocUnsafe(
      before.size < STREAM_THRESHOLD ? before.size : CHUNK_SIZE,
    )
    const parts: Buffer[] = []
    const hash = createHash('sha256')
    let selectedBytes = 0

    // For negative offsets count first, then rescan the same descriptor.
    // A ring of the last N lines could otherwise retain an unbounded tail.
    async function scan(start?: number): Promise<number> {
      let line = before.size ? 1 : 0
      const last =
        start !== undefined && limit !== undefined
          ? start + limit - 1
          : Infinity
      for (let pos = 0; pos < before.size;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(
          buffer,
          0,
          Math.min(buffer.length, before.size - pos),
          pos,
        )
        if (!bytesRead) throw new Error(FILE_CHANGED)
        const chunk = buffer.subarray(0, bytesRead)
        if (pos === 0 && isBinaryContent(chunk))
          throw new Error(`binary file detected — cannot display ${path}`)
        if (start !== undefined) hash.update(chunk)

        let from = start !== undefined && line >= start && line <= last ? 0 : -1
        let to = chunk.length
        for (let i = 0; i < chunk.length; i++) {
          if (chunk[i] !== 10) continue
          if (line === last) to = i
          line++
          if (line === start) from = i + 1
        }
        if (from >= 0 && to > from) {
          selectedBytes += to - from
          if (selectedBytes > maxBytes)
            throw new Error(
              `Selected range exceeds ${maxBytes} bytes. Reduce limit or use Grep.`,
            )
          parts.push(Buffer.from(chunk.subarray(from, to)))
        }
        pos += bytesRead
      }
      return line
    }

    const startLine =
      offset < 0 ? Math.max(1, (await scan()) + offset + 1) : offset || 1
    const totalLines = await scan(startLine)
    const after = await stat(path)
    signal?.throwIfAborted()
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error(FILE_CHANGED)
    return {
      content: Buffer.concat(parts, selectedBytes).toString('utf8'),
      startLine,
      numLines: Math.max(
        0,
        Math.min(totalLines - startLine + 1, limit ?? Infinity),
      ),
      totalLines,
      mtimeMs: before.mtimeMs,
      contentHash: hash.digest('base64url'),
    }
  } finally {
    await handle.close()
  }
}
