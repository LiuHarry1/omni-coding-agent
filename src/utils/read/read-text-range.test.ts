import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { contentHash } from './file-version.js'
import { readTextRange } from './read-text-range.js'

describe('bounded text range reader', () => {
  let dir: string
  let path: string
  beforeEach(() => {
    dir = fs.mkdtempSync(join(tmpdir(), 'read-range-'))
    path = join(dir, 'sample.log')
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('preserves empty lines, CRLF, negative offsets and out-of-range offsets', async () => {
    for (const text of ['', '\n', 'abc', '一\r\n二\n\n3\n']) {
      fs.writeFileSync(path, text)
      const lines = text ? text.split('\n') : []
      for (const offset of [-10, -2, -1, 0, 1, 2, 5, 99]) {
        const start =
          offset < 0
            ? Math.max(0, lines.length + offset)
            : Math.max(0, offset - 1)
        const selection = lines.slice(start, start + 2)
        expect(
          await readTextRange(path, { offset, limit: 2, maxBytes: 64 }),
        ).toEqual({
          content: selection.join('\n'),
          startLine: start + 1,
          totalLines: lines.length,
          numLines: selection.length,
          contentHash: contentHash(text),
          mtimeMs: expect.any(Number),
        })
      }
    }
  })

  it('bounds selected bytes and decodes UTF-8 split between chunks', async () => {
    const line = 'x'.repeat(256 * 1024 - 1) + '汉字'
    fs.writeFileSync(path, `${line}\n${'y'.repeat(10 * 1024 * 1024)}\n末尾`)
    const maxBytes = Buffer.byteLength(line)
    expect((await readTextRange(path, { limit: 1, maxBytes })).content).toBe(
      line,
    )
    await expect(
      readTextRange(path, { limit: 1, maxBytes: maxBytes - 1 }),
    ).rejects.toThrow(/Selected range/)
    expect(
      (await readTextRange(path, { offset: -1, limit: 1, maxBytes: 6 }))
        .content,
    ).toBe('末尾')
    await expect(readTextRange(path, { offset: 3, maxBytes })).rejects.toThrow(
      /allow_large/,
    )
    const controller = new AbortController()
    const pending = readTextRange(
      path,
      { limit: 1, maxBytes },
      controller.signal,
    )
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})
