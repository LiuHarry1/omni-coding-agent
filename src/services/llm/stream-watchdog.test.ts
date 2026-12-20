import { tool } from 'ai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { query } from '../../core/query.js'
import { runStep } from '../../core/query/run-step.js'
import { createQueryHarness } from '../../core/query-test-harness.js'
import { INTERRUPT_MESSAGE } from '../../utils/interrupt.js'
import { anthropicStrategy } from './strategies/anthropic.js'
import { watchAnthropicResponse } from './stream-watchdog.js'

const baseURL = 'https://api.anthropic.com/v1'
const model = 'claude-sonnet-4-20250514'
const headers = {
  'content-type': 'text/event-stream',
  'request-id': 'req_test',
}

function source() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
    cancel,
  })
  const response = new Response(body, { headers, status: 201 })
  Object.defineProperty(response, 'url', { value: `${baseURL}/messages` })
  const send = (chunk: string) =>
    controller.enqueue(new TextEncoder().encode(chunk))
  const event = (type: string, fields = {}) =>
    send(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`)
  return { controller, response, cancel, send, event }
}

beforeEach(() => {
  vi.useFakeTimers()
  for (const key of [
    'CLAUDE_ENABLE_STREAM_WATCHDOG',
    'CLAUDE_ENABLE_BYTE_WATCHDOG',
    'CLAUDE_STREAM_IDLE_TIMEOUT_MS',
    'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK',
  ])
    vi.stubEnv(key, undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('Anthropic SSE watchdogs', () => {
  it('only watches direct Anthropic SSE by default and respects an explicit opt-out', () => {
    const { response } = source()
    const json = Response.json({})
    expect(watchAnthropicResponse(json, baseURL)).toBe(json)
    vi.stubEnv('CLAUDE_ENABLE_BYTE_WATCHDOG', '1')
    expect(watchAnthropicResponse(response, 'https://proxy.example/v1')).toBe(
      response,
    )
    vi.stubEnv('CLAUDE_ENABLE_BYTE_WATCHDOG', 'off')
    expect(watchAnthropicResponse(response, baseURL)).toBe(response)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('preserves response metadata and renews the 300s minimum on heartbeat bytes', async () => {
    vi.stubEnv('CLAUDE_STREAM_IDLE_TIMEOUT_MS', '100')
    const { response, send, cancel } = source()
    const watched = watchAnthropicResponse(response, baseURL)
    expect(watched.url).toBe(response.url)
    expect(watched.status).toBe(201)
    expect(watched.headers.get('request-id')).toBe('req_test')
    const reader = watched.body!.getReader()
    await vi.advanceTimersByTimeAsync(299_999)
    send(': keepalive\n\n')
    expect((await reader.read()).value).toEqual(
      new TextEncoder().encode(': keepalive\n\n'),
    )
    const expired = expect(reader.read()).rejects.toMatchObject({
      tier: 'byte',
      idleMs: 300_000,
    })
    await vi.advanceTimersByTimeAsync(299_999)
    expect(cancel).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expired
    expect(cancel).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'StreamIdleTimeoutError' }),
    )
    expect(vi.getTimerCount()).toBe(0)
  })

  it('resets event idle only on complete model events, not comments, pings or partial frames', async () => {
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', 'yes')
    const { response, send, event, cancel } = source()
    const reader = watchAnthropicResponse(response, baseURL).body!.getReader()
    await vi.advanceTimersByTimeAsync(40_000)
    send('event: content_block_delta\r\n')
    await reader.read()
    send('data: {"type":"content_block_delta"}\r\n\r\n')
    await reader.read()
    await vi.advanceTimersByTimeAsync(80_000)
    send(': heartbeat\n\n')
    await reader.read()
    event('ping')
    await reader.read()
    send('event: message_delta\ndata: {')
    await reader.read()
    const expired = expect(reader.read()).rejects.toMatchObject({
      tier: 'event',
      idleMs: 90_000,
    })
    await vi.advanceTimersByTimeAsync(10_000)
    await expired
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['close', 'cancel', 'error'])('clears timers on %s', async mode => {
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', '1')
    const { response, controller } = source()
    const reader = watchAnthropicResponse(response, baseURL).body!.getReader()
    if (mode === 'cancel') await reader.cancel()
    else if (mode === 'close') {
      controller.close()
      await reader.read()
    } else {
      controller.error(new Error('disconnected'))
      await expect(reader.read()).rejects.toThrow('disconnected')
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(0)
  })
})

// Real Anthropic adapter, SDK parser and query loop; only HTTP is mocked.
function startQuery(budget?: number) {
  const sse = source()
  const abort = new AbortController()
  const requests: boolean[] = []
  const payloads: Record<string, unknown>[] = []
  const message = {
    id: 'msg_test',
    type: 'message',
    role: 'assistant',
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 4, output_tokens: 1 },
  }
  vi.stubGlobal('fetch', async (_url: unknown, init: RequestInit) => {
    const payload = JSON.parse(String(init.body))
    payloads.push(payload)
    const streaming = !!payload.stream
    requests.push(streaming)
    if (!streaming)
      return Response.json({
        ...message,
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'Recovered' }],
      })
    init.signal?.addEventListener(
      'abort',
      () => sse.controller.error(init.signal?.reason),
      { once: true },
    )
    return sse.response
  })
  const execute = vi.fn(async () => 'saved')
  const h = createQueryHarness({
    provider: anthropicStrategy.build({
      provider: 'anthropic',
      baseURL,
      model: budget ? 'claude-3-7-sonnet-20250219' : model,
      apiKey: 'test',
      thinking: budget ? { mode: 'budget', tokens: budget } : { mode: 'off' },
    }),
    tools: {
      Save: tool({ description: 'Save', inputSchema: z.object({}), execute }),
    },
    abortSignal: abort.signal,
  })
  h.deps.runStep.mockImplementation(runStep)
  return {
    ...sse,
    message,
    requests,
    payloads,
    execute,
    abort,
    pending: query(h.options),
  }
}

describe('idle timeout recovery', () => {
  it.each([false, true])(
    'handles silence before the first byte (fallback disabled: %s)',
    async disabled => {
      if (disabled)
        vi.stubEnv('CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK', 'true')
      const q = startQuery()
      await vi.advanceTimersByTimeAsync(300_001)
      const result = await q.pending
      expect(q.requests).toEqual(disabled ? [true] : [true, false])
      expect(q.cancel).toHaveBeenCalledTimes(1)
      if (disabled) {
        expect(result.terminal).toMatchObject({
          reason: 'model_error',
          error: expect.stringContaining('idle timeout'),
        })
        expect(result.messages).toMatchObject([
          { role: 'user' },
          {
            attachment: {
              type: 'turn_error',
              message: expect.stringContaining('idle timeout'),
            },
          },
        ])
      } else {
        expect(result.finalText).toBe('Recovered')
        expect(result.messages).toMatchObject([
          { role: 'user' },
          { role: 'assistant' },
        ])
      }
    },
  )

  it('recovers from heartbeat-only traffic before message_start', async () => {
    vi.stubEnv('CLAUDE_ENABLE_BYTE_WATCHDOG', '0')
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', '1')
    vi.stubEnv('CLAUDE_STREAM_IDLE_TIMEOUT_MS', '1000')
    const q = startQuery()
    await vi.advanceTimersByTimeAsync(600)
    q.event('ping')
    await vi.advanceTimersByTimeAsync(400)
    expect((await q.pending).finalText).toBe('Recovered')
    expect(q.requests).toEqual([true, false])
  })

  it('bounds the non-streaming token cap including explicit thinking', async () => {
    const q = startQuery(70_000)
    await vi.advanceTimersByTimeAsync(300_001)
    expect((await q.pending).finalText).toBe('Recovered')
    expect(q.payloads[1]).toMatchObject({
      max_tokens: 64_000,
      thinking: { type: 'enabled', budget_tokens: 63_999 },
    })
  })

  it('never replays a delivered tool call or reports idle as user interruption', async () => {
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', '1')
    const q = startQuery()
    q.event('message_start', { message: q.message })
    q.event('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: 'save1', name: 'Save', input: {} },
    })
    q.event('content_block_delta', {
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{}' },
    })
    q.event('content_block_stop', { index: 0 })
    await vi.advanceTimersByTimeAsync(90_001)
    const result = await q.pending
    expect(q.execute).toHaveBeenCalledTimes(1)
    expect(q.requests).toEqual([true])
    expect(result.terminal).toMatchObject({
      reason: 'model_error',
      error: expect.stringContaining('idle timeout'),
    })
    expect(result.messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ toolCallId: 'save1' }] },
      {
        role: 'tool',
        content: [{ toolCallId: 'save1', output: { value: 'saved' } }],
      },
      {
        attachment: {
          type: 'turn_error',
          message: expect.stringContaining('idle timeout'),
        },
      },
    ])
  })

  it('saves unfinished text exactly once when Stop aborts with a string reason', async () => {
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', '1')
    const q = startQuery()
    q.event('message_start', { message: q.message })
    q.event('content_block_start', {
      index: 0,
      content_block: { type: 'text', text: '' },
    })
    q.event('content_block_delta', {
      index: 0,
      delta: { type: 'text_delta', text: 'Still writing' },
    })
    await vi.advanceTimersByTimeAsync(10)
    q.abort.abort('user-cancel')
    const result = await q.pending
    expect(result.reason).toBe('aborted')
    expect(result.messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ type: 'text', text: 'Still writing' }] },
      { role: 'user', content: INTERRUPT_MESSAGE },
    ])
    expect(q.requests).toEqual([true])
  })

  it('never falls back on user cancellation', async () => {
    vi.stubEnv('CLAUDE_ENABLE_STREAM_WATCHDOG', '1')
    const q = startQuery()
    q.event('message_start', { message: q.message })
    await vi.advanceTimersByTimeAsync(10)
    q.abort.abort()
    await vi.advanceTimersByTimeAsync(300_000)
    expect((await q.pending).reason).toBe('aborted')
    expect(q.requests).toEqual([true])
  })
})
