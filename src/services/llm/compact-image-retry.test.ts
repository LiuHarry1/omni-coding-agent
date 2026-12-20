import { tool as defineTool } from 'ai'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runAgent } from '../../core/agent.js'
import { createCacheSafeParams } from '../../core/forked-agent.js'
import type { Message } from '../../core/types.js'
import { compactConversation } from '../compact/compact.js'
import {
  fetchWithSummaryMediaRetry,
  withSummaryMediaRetry,
} from './compact-image-retry.js'
import { openaiCompatibleStrategy } from './strategies/openai-compatible.js'

const url = 'https://llm.invalid/v1'
const image = (data: string) => ({
  type: 'image',
  source: { type: 'base64', data, media_type: 'image/png' },
})
const photo = {
  type: 'image',
  source: { type: 'url', url: 'https://example.invalid/file' },
}
const tool = {
  type: 'tool_result',
  tool_use_id: 'read',
  content: [
    image('a'),
    { ...image('b'), cache_control: { type: 'ephemeral' } },
  ],
}
const body = {
  messages: [
    { role: 'user', content: [image('b'), photo] },
    { role: 'user', content: [tool, image('c')] },
  ],
}
const reject = (message: string, status = 400, details?: unknown) =>
  Response.json({ error: { message, details } }, { status })
const placeholder = { type: 'text', text: '[image]' }

function mockRequests(...responses: Response[]) {
  const sent: string[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(String(init.body))
    return responses.shift() ?? Response.json({ ok: true })
  })
  return sent
}
const send = (payload: unknown = body) =>
  withSummaryMediaRetry(() =>
    fetchWithSummaryMediaRetry(url, { body: JSON.stringify(payload) }),
  )

afterEach(() => vi.unstubAllGlobals())

describe('summary-only media retries on final HTTP bodies', () => {
  it('uses the exact nested path without disturbing tool IDs, other images or cache hints', async () => {
    const sent = mockRequests(
      reject(
        'messages[1].content[0].tool_result.content[1].image.source: invalid',
      ),
    )
    await send()
    expect(sent).toHaveLength(2)
    expect(JSON.parse(sent[1]!).messages[1].content).toEqual([
      {
        ...tool,
        content: [
          image('a'),
          { ...placeholder, cache_control: { type: 'ephemeral' } },
        ],
      },
      image('c'),
    ])
    expect(JSON.parse(sent[1]!).messages[0]).toEqual(body.messages[0])
    expect(JSON.stringify(body)).toBe(sent[0])
  })

  it('removes every copy of a source identified by structured dimension details', async () => {
    const sent = mockRequests(
      reject('bad image', 400, {
        error_code: 'image_dimensions_too_large',
        paths: ['messages.0.content.0'],
        max_side_length_pixels: 1000,
      }),
    )
    await send()
    const { messages } = JSON.parse(sent[1]!)
    expect(messages[0].content).toEqual([placeholder, photo])
    expect(messages[1].content[0].content[1].text).toBe('[image]')
    expect(messages[1].content[0].content[0]).toEqual(image('a'))
  })

  it('measures inline images only and keeps images exactly at the limit', async () => {
    function png(width: number) {
      const data = Buffer.alloc(24)
      Buffer.from('89504e470d0a1a0a', 'hex').copy(data)
      data.writeUInt32BE(width, 16)
      data.writeUInt32BE(1, 20)
      return image(data.toString('base64'))
    }
    const sent = mockRequests(
      reject(
        'base64.data: At least one of the image dimensions exceed max allowed size: 1000 pixels',
      ),
    )
    await send({
      messages: [{ role: 'user', content: [png(1000), png(1001), photo] }],
    })
    expect(sent).toHaveLength(2)
    expect(JSON.parse(sent[1]!).messages[0].content).toEqual([
      png(1000),
      placeholder,
      photo,
    ])
  })

  it('falls back to the most recent inline images, then all media for HTTP 413', async () => {
    const sent = mockRequests(
      reject('could not process image'),
      reject('too large', 413),
    )
    await send()
    expect(JSON.parse(sent[1]!).messages[0]).toEqual(body.messages[0])
    expect(JSON.parse(sent[1]!).messages[1].content[1]).toEqual(placeholder)
    expect(JSON.parse(sent[2]!).messages[0].content).toEqual([
      placeholder,
      placeholder,
    ])
  })

  it('preserves Responses API input types and the output of other tools', async () => {
    const sent = mockRequests(
      reject('input.1.output.0.input_image: invalid image'),
    )
    const part = {
      type: 'input_image',
      image_url: 'data:image/png;base64,AAAA',
    }
    const input = [
      { role: 'user', content: [part] },
      { type: 'function_call_output', call_id: 'id', output: [part] },
    ]
    await send({ input })
    expect(JSON.parse(sent[1]!).input).toEqual([
      input[0],
      { ...input[1], output: [{ type: 'input_text', text: '[image]' }] },
    ])
  })

  it('does not repair normal turns, authentication, rate limits or unrelated 400s', async () => {
    const sent = mockRequests(
      reject('could not process image'),
      reject('invalid image', 403),
      reject('image too large', 429),
      reject('tools must have names'),
    )
    expect(
      (await fetchWithSummaryMediaRetry(url, { body: JSON.stringify(body) }))
        .status,
    ).toBe(400)
    for (const status of [403, 429, 400])
      expect((await send()).status).toBe(status)
    expect(sent).toHaveLength(4)
  })
})

describe('summary through the real Chat Completions adapter', () => {
  function fixture() {
    const provider = openaiCompatibleStrategy.build({
      provider: 'openai-compatible',
      model: 'test',
      apiKey: 'test',
      baseURL: url,
      thinking: { mode: 'off' },
    })
    const messages: Message[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'before' },
          { type: 'image', image: 'iVBORw0KGgo=', mediaType: 'image/png' },
          { type: 'text', text: 'after' },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
    ]
    const ctx = {
      provider,
      cwd: process.cwd(),
      todos: [],
      fileRestore: { maxFiles: 0, totalBudget: 0, maxTokensPerFile: 0 },
    }
    return { provider, messages, ctx }
  }

  it('locates images after insertion of the system message; does not mutate the conversation', async () => {
    const { messages, ctx } = fixture()
    const original = structuredClone(messages)
    const sent = mockRequests(
      reject('messages.1.content.1.image_url: invalid'),
      Response.json({
        id: 'test',
        model: 'test',
        created: 1,
        object: 'chat.completion',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: '<summary>ok</summary>' },
            finish_reason: 'stop',
          },
        ],
      }),
    )
    const result = await compactConversation(messages, 'test', ctx)
    expect(result?.summary).toBe('ok')
    expect(sent).toHaveLength(2)
    const first = JSON.parse(sent[0]!)
    expect(first.messages[1].content[1].type).toBe('image_url')
    first.messages[1].content[1] = placeholder
    expect(JSON.parse(sent[1]!)).toEqual(first)
    expect(messages).toEqual(original)
  })

  it.each([400, 429])(
    'propagates HTTP %i from a real cache-sharing fork without a second generator',
    async status => {
      const { messages, provider, ctx } = fixture()
      const sent = mockRequests(
        Response.json(
          {
            error: {
              message:
                status === 429
                  ? 'Too many tokens per minute'
                  : 'context_length_exceeded',
            },
          },
          { status, headers: { 'retry-after': '86400' } },
        ),
      )
      const cacheSafeParams = createCacheSafeParams({
        messages,
        provider,
        systemPrompt: 'system',
        model: 'test',
        tools: {
          Read: defineTool({
            description: 'Read',
            inputSchema: z.object({ file_path: z.string() }),
          }),
        },
      })
      await expect(
        compactConversation(messages, 'test', {
          ...ctx,
          runAgent,
          cacheSafeParams,
        }),
      ).rejects.toMatchObject({ statusCode: status })
      expect(sent).toHaveLength(1)
      expect(JSON.parse(sent[0]!).stream).toBe(true)
    },
  )
})
