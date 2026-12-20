import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { glob } from 'glob'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { grepFallback, ripGrepFallback } from './ripgrep-fallback.js'

vi.mock('glob', { spy: true })

const base = ['--hidden', '--no-follow', '--crlf', '--max-columns', '500']
const content = ['--json', '-n']
const count = ['-c', '-H', '--null']
const list = ['-l', '--null']
const multi = ['-U', '--multiline-dotall']
let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'grep-fallback-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(root, { recursive: true, force: true })
})

function file(name: string, text: string) {
  const path = join(root, name)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return path
}

function scan(target: string, pattern: string, ...options: string[]) {
  return grepFallback(
    [...base, ...options, '-e', pattern],
    target,
    new AbortController().signal,
  )
}

describe('grepFallback', () => {
  it('returns raw absolute rows, merging context without prefixes or separators', async () => {
    const long = '白泽'.repeat(300)
    const path = file(
      'a-b.txt',
      `before\r\nHIT\r\n${long}\r\nhit\r\n\r\nskip\r\nlast\r\nhit\r\n`,
    )
    const { files, rows } = await scan(
      relative(process.cwd(), path),
      '^hit$',
      ...content,
      '-i',
      '-C',
      '1',
    )
    expect(files).toEqual([])
    expect(rows).toEqual([
      { path, lineNo: 1, kind: 'context', text: 'before' },
      { path, lineNo: 2, kind: 'match', text: 'HIT' },
      { path, lineNo: 3, kind: 'context', text: long },
      { path, lineNo: 4, kind: 'match', text: 'hit' },
      { path, lineNo: 5, kind: 'context', text: '' },
      { path, lineNo: 7, kind: 'context', text: 'last' },
      { path, lineNo: 8, kind: 'match', text: 'hit' },
    ])
    expect((await scan(path, '白泽', ...content)).rows[0].text).toBe(long)
  })

  it('expands every nonempty -o fragment, including spaces, with context once', async () => {
    const path = file('中.txt', '前\r\n白泽  白泽🙂\r\n后')
    const result = await scan(
      path,
      '白泽| +|🙂',
      ...content,
      '-o',
      '-A',
      '1',
      '-B',
      '1',
    )
    expect(result.rows).toEqual([
      { path, lineNo: 1, kind: 'context', text: '前' },
      { path, lineNo: 2, kind: 'match', text: '白泽' },
      { path, lineNo: 2, kind: 'match', text: '  ' },
      { path, lineNo: 2, kind: 'match', text: '白泽' },
      { path, lineNo: 2, kind: 'match', text: '🙂' },
      { path, lineNo: 3, kind: 'context', text: '后' },
    ])
  })

  it('maps multiline matches to complete lines or fragments without a phantom last line', async () => {
    const path = file('sample', '前\r\nab始\r\n中\r\n终xy 始终\r\n后\r\n')
    const pattern = '始.*?终'
    const whole = await scan(path, pattern, ...content, ...multi, '-C', '1')
    expect(whole.rows.map(r => [r.lineNo, r.kind, r.text])).toEqual([
      [1, 'context', '前'],
      [2, 'match', 'ab始'],
      [3, 'match', '中'],
      [4, 'match', '终xy 始终'],
      [5, 'context', '后'],
    ])
    const parts = await scan(path, pattern, ...content, ...multi, '-o')
    expect(parts.rows.map(r => [r.lineNo, r.text])).toEqual([
      [2, '始'],
      [3, '中'],
      [4, '终'],
      [4, '始终'],
    ])
    expect((await scan(path, pattern, ...count, ...multi)).files).toEqual([
      { path, matchCount: 2 },
    ])
    expect((await scan(path, '后\\r?\\n', ...content, ...multi)).rows).toEqual([
      { path, lineNo: 5, kind: 'match', text: '后' },
    ])
  })

  it('counts ordinary matching lines and stops at one hit for -l', async () => {
    const path = file('matches', '-x -x\r\nmiss\r\n-x\r\n')
    for (const flags of [[], ['-o']]) {
      expect(await scan(path, '-x', ...count, ...flags)).toEqual({
        files: [{ path, matchCount: 2 }],
        rows: [],
      })
      expect(await scan(path, '^-x', ...list, ...flags)).toEqual({
        files: [{ path, matchCount: 1 }],
        rows: [],
      })
    }
    expect((await scan(path, 'miss\\s+-x', ...list)).files).toEqual([])
  })

  it('handles zero-width matches and never searches a synthetic empty line', async () => {
    const path = file('unicode', '🙂白泽\n\n')
    expect((await scan(path, '^', ...count)).files).toEqual([
      { path, matchCount: 2 },
    ])
    for (const flags of [[], multi]) {
      expect(
        (await scan(path, '^', ...content, ...flags)).rows.map(row => row.text),
      ).toEqual(['🙂白泽', ''])
      expect(
        (await scan(path, '白*', ...content, ...flags, '-o')).rows,
      ).toEqual([{ path, lineNo: 1, kind: 'match', text: '白' }])
    }
    expect((await scan(file('empty', ''), '^', ...list)).files).toEqual([])
  })

  it('filters brace globs, exclusions, hidden paths, types and binary content', async () => {
    const first = file('.hidden.ts', 'ok')
    const second = file('sub/page.tsx', 'ok')
    const js = file('sub/page.js', 'ok')
    file('sub/ignored.ts', 'ok')
    file('binary.ts', 'ok\0')
    const hits = await scan(
      root,
      'ok',
      ...list,
      '--glob',
      '**/*.{ts,tsx}',
      '--glob',
      '!ignored.*',
    )
    expect(new Set(hits.files.map(f => f.path))).toEqual(
      new Set([first, second]),
    )
    expect((await scan(root, 'ok', ...list, '--type', 'js')).files).toEqual([
      { path: js, matchCount: 1 },
    ])
  })

  it.skipIf(process.platform === 'win32')(
    'skips symbolic links during traversal',
    async () => {
      const path = file('real', 'ok')
      symlinkSync(path, join(root, 'link'))
      const result = await scan(root, 'ok', ...list, '--no-ignore')
      expect(result.files).toEqual([{ path, matchCount: 1 }])
    },
  )

  it('marks oversized file skips without discarding valid hits', async () => {
    file('large', 'x'.repeat(2 * 1024 * 1024 + 1))
    const path = file('small', 'x')
    expect(await scan(root, 'x', ...list, '--no-ignore')).toEqual({
      files: [{ path, matchCount: 1 }],
      rows: [],
      incomplete: true,
    })
  })

  it('marks scans cut off at 50,000 candidates', async () => {
    file('late.ts', 'ok')
    vi.mocked(glob).mockResolvedValueOnce([
      ...Array<string>(50_000).fill('skip.js'),
      'late.ts',
    ])
    expect(
      await scan(root, 'ok', ...list, '--no-ignore', '--glob', '*.ts'),
    ).toEqual({
      files: [],
      rows: [],
      incomplete: true,
    })
  })

  it.each([
    ['[', [], /regex/i],
    ['(?=foo)', [], /lookaround/i],
    ['(foo)\\1', [], /backreference/i],
    ['foo\\nbar', [], /multiline/i],
    ['ok', ['--glob', '*.{ts,tsx'], /glob/i],
    ['ok', ['--glob', '[z-a]'], /glob/i],
    ['ok', ['--glob', '[abc'], /glob/i],
    ['ok', ['--type', '__proto__'], /type/i],
    ['ok', ['--unknown'], /unsupported/i],
  ] as const)(
    'rejects invalid or unsupported syntax before enumeration: %s %j',
    async (pattern, options, message) => {
      await expect(scan(root, pattern, ...content, ...options)).rejects.toThrow(
        message,
      )
    },
  )

  it('honors cancellation before and during a scan', async () => {
    const path = file('input', 'ok')
    const args = [...base, ...content, '-e', 'ok']
    await expect(
      grepFallback(args, path, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: 'AbortError' })
    const controller = new AbortController()
    const pending = grepFallback(args, path, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('preserves legacy glob, positional pattern and string count behavior', async () => {
    const path = file('sample.ts', 'x x\n')
    file('other.js', 'x')
    expect(
      await ripGrepFallback(['--files', '--no-ignore', '--glob', '*.ts'], root),
    ).toEqual(['sample.ts'])
    expect(await ripGrepFallback(['-c', 'x'], path)).toEqual([`${path}:2`])
    expect(await ripGrepFallback(['-n', 'x'], path)).toEqual([`${path}:1:x x`])
    expect(await ripGrepFallback(['-e', '['], path)).toEqual([])
  })
})
