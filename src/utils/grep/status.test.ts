import { afterEach, describe, expect, it, vi } from 'vitest'
import { ripGrepWithStatus } from '../ripgrep.js'
import { runGrepSearch } from './search.js'
import type { GrepArgs } from './types.js'

const exec = vi.hoisted(() => vi.fn())
vi.mock('child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFile: exec,
}))

const timeout = { killed: true, signal: 'SIGKILL' }
const overflow = { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', ...timeout }
const event =
  JSON.stringify({
    type: 'match',
    data: {
      path: { text: 'a:b' },
      lines: { bytes: Buffer.from('你好\r\n').toString('base64') },
      line_number: 2,
      submatches: [],
    },
  }) + '\n'

function run(
  output_mode: GrepArgs['output_mode'],
  signal = new AbortController().signal,
) {
  return ripGrepWithStatus(
    { pattern: 'hit', output_mode },
    '/workspace',
    signal,
    false,
  )
}

function respond(error: object | null, stdout: string, stderr = '') {
  exec.mockImplementationOnce((_cmd, _argv, _options, done) =>
    done(error, stdout, stderr),
  )
}

afterEach(() => {
  vi.unstubAllEnvs()
  exec.mockReset()
})

describe('Grep subprocess status and record boundaries', () => {
  it('discards matches when the end event reports a binary file', async () => {
    respond(
      null,
      event +
        '{"type":"end","data":{"path":{"text":"a:b"},"binary_offset":125}}\n',
    )
    expect((await run('content')).rows).toEqual([])
  })

  it('preserves file names if the optional card count pass times out', async () => {
    const cwd = process.cwd()
    respond(null, `${cwd}/sample.txt\0`)
    respond(timeout, '')
    expect(
      await runGrepSearch(
        { cwd, target: cwd, args: { pattern: 'hit' } },
        undefined,
        false,
      ),
    ).toMatchObject({
      filenames: ['sample.txt'],
      incomplete: true,
      timedOut: true,
    })
  })

  it('retains a complete match ending exactly at a timeout', async () => {
    respond(timeout, event)
    expect(await run('content')).toMatchObject({
      rows: [{ path: 'a:b', lineNo: 2, text: '你好' }],
      timedOut: true,
      incomplete: true,
    })
  })

  it('does not count partial filenames or numbers', async () => {
    respond(timeout, 'a:b\nc\0incompl')
    expect((await run('files_with_matches')).files).toEqual([
      { path: 'a:b\nc', matchCount: 1 },
    ])
    respond(timeout, 'a:b\nc\0' + '12\npartial\0' + '9')
    expect((await run('count')).files).toEqual([
      { path: 'a:b\nc', matchCount: 12 },
    ])
  })

  it('does not confuse overflow with timeout or keep a partial JSON row', async () => {
    respond(overflow, event + '{"type":"match"')
    const result = await run('content')
    expect(result.rows).toHaveLength(1)
    expect(result.incomplete).toBe(true)
    expect(result.timedOut).toBeUndefined()
    respond(overflow, '{"type":"begin"}\n{"type":"match"')
    await expect(run('content')).rejects.toThrow(/20MB/)
  })

  it('reports the configured timeout when no usable result was emitted', async () => {
    vi.stubEnv('RG_TIMEOUT_SECONDS', '7')
    respond(timeout, '{"type":"begin"}\n')
    await expect(run('content')).rejects.toThrow(/timed out after 7 seconds/)
  })

  it('propagates cancellation even after a complete record', async () => {
    const controller = new AbortController()
    respond(timeout, event)
    const pending = run('content', controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('retries an exhausted thread pool once, never turns other failures into no matches', async () => {
    respond({ code: 2 }, '', 'Resource temporarily unavailable')
    respond(null, event)
    expect((await run('content')).rows).toHaveLength(1)
    expect(exec.mock.calls[1][1].slice(0, 2)).toEqual(['-j', '1'])
    respond({ code: 2 }, '', 'unrelated diagnostic')
    await expect(run('content')).rejects.toThrow(/could not read/)
    respond({ code: 1 }, '')
    expect((await run('content')).rows).toEqual([])
  })
})
