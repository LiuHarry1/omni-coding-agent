import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { APICallError, tool } from 'ai'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { isPersistedReference } from '../../services/tool-storage/index.js'
import { runWithRequestScope } from '../../utils/workspace/request-scope.js'
import { EventBus } from '../event-bus.js'
import { createHookRunner } from '../hooks/hooks.js'
import type { HooksConfig } from '../hooks/types.js'
import { query } from '../query.js'
import { createQueryHarness } from '../query-test-harness.js'
import type { IProvider } from '../../services/llm/types.js'
import { registerSessionLocation } from '../../session/paths.js'
import { sessionToUIMessages } from '../../server/session-ui.js'
import { definition as editFile } from '../../tools/FileEditTool/FileEditTool.js'
import { definition as writeFile } from '../../tools/FileWriteTool/FileWriteTool.js'
import { definition as readFile } from '../../tools/FileReadTool/FileReadTool.js'
import { instantiateTool } from '../tool-definition.js'
import type { Message } from '../types.js'
import { noopWireEmitter } from '../wire-emitter.js'
import { MAX_REQUEST_RETRIES } from '../../services/llm/with-retry.js'
import { createTurnPromptResolver } from '../../turn/turn-system-prompt.js'
import { postTurn } from './post-turn.js'
import { runStep, withExecutorToolCalls, type RunStepArgs } from './run-step.js'

type DoStream = NonNullable<
  ConstructorParameters<typeof MockLanguageModelV3>[0]
>['doStream']
type CallOptions = Parameters<
  Extract<DoStream, (...args: never[]) => unknown>
>[0]

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 1, text: 1, reasoning: 0 },
}

/** A model stream with text but no tool blocks. */
function textStream(
  text: string,
  finishReason = { unified: 'stop', raw: 'stop' },
) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'stream-start', warnings: [] },
        { type: 'text-start', id: 't1' },
        { type: 'text-delta', id: 't1', delta: text },
        { type: 'text-end', id: 't1' },
        {
          type: 'finish',
          finishReason,
          usage,
        },
      ] as never,
    }),
  }
}

function refusal(message: string): APICallError {
  return new APICallError({
    message,
    url: 'https://llm.test/v1/messages',
    requestBodyValues: {},
    statusCode: 400,
    isRetryable: false,
  })
}

/** `runStep` arguments over a mock model that answers through `respond`. */
function stepArgs(
  respond: (options: CallOptions) => ReturnType<typeof textStream>,
  overrides: Partial<RunStepArgs> = {},
) {
  const requests: CallOptions[] = []
  const model = new MockLanguageModelV3({
    doStream: (async (options: CallOptions) => {
      requests.push(options)
      return respond(options)
    }) as never,
  })
  const provider: IProvider = {
    chatModel: () => model,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'test-model',
    describe: () => 'test',
  }
  const messages: Message[] = [{ role: 'user', content: 'hello' }]
  const args: RunStepArgs = {
    messages,
    tools: {},
    systemPrompt: 'system',
    provider,
    resolvedModel: 'test-model',
    eventBus: new EventBus(),
    wire: noopWireEmitter,
    step: 0,
    stepStart: Date.now(),
    currentTodos: [],
    concurrencyPolicy: () => false,
    compaction: { maxOutputTokens: 16_384 } as RunStepArgs['compaction'],
    ...overrides,
  }
  return { args, requests, messages }
}

it.each(['session_memory', 'compact'] as const)(
  'propagates real context overflow from %s without compacting recursively',
  async querySource => {
    const error = refusal('context_length_exceeded')
    const { args, requests } = stepArgs(
      () => {
        throw error
      },
      { querySource },
    )
    const reactive = vi.fn()
    args.eventBus.on('compaction_reactive', reactive)
    await expect(runStep(args)).rejects.toBe(error)
    expect(requests).toHaveLength(1)
    expect(reactive).not.toHaveBeenCalled()
  },
)

it('does not replay an unchanged turn when reactive compaction cannot make room', async () => {
  const { args, requests } = stepArgs(() => {
    throw refusal('context_length_exceeded')
  })
  const result = await runStep(args)
  expect(requests).toHaveLength(1)
  expect(result.completedCleanly).toBe(false)
  expect(result.completionError).toContain('compaction could not make room')
})

it('shares allow_large only within one model response, including after an API retry', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-room-'))
  vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '67000')
  try {
    const files = ['a.txt', 'b.txt']
    for (const name of files)
      fs.writeFileSync(path.join(dir, name), 'x'.repeat(120_000))
    let calls = 0
    const { args, requests } = stepArgs(
      () => {
        if (++calls === 1)
          throw refusal('max_tokens: 65536 > 32000, the maximum for this model')
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              ...files.map(name => ({
                type: 'tool-call',
                toolCallId: name,
                toolName: 'Read',
                input: JSON.stringify({
                  file_path: name,
                  allow_large: true,
                  limit: 1,
                }),
              })),
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                usage,
              },
            ] as never,
          }),
        }
      },
      {
        maxOutputTokensOverride: 65_536,
        tools: {
          Read: instantiateTool(readFile, dir, {
            eventBus: new EventBus(),
            wire: noopWireEmitter,
          }),
        },
        concurrencyPolicy: () => true,
        getToolDefinition: () => readFile,
      },
    )
    const result = await runStep(args)
    expect(requests).toHaveLength(2)
    expect(result.toolResults.filter(r => !r.isError)).toHaveLength(1)
    expect(result.toolResults.find(r => r.isError)?.result).toContain('tokens')
    expect(args.messages.map(m => 'role' in m && m.role)).toEqual([
      'user',
      'assistant',
      'tool',
    ])
  } finally {
    vi.unstubAllEnvs()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('query with an empty response', () => {
  it.each(['no blocks', 'whitespace', 'reasoning'])(
    'requests visible text once after %s without resending the empty assistant turn',
    async kind => {
      const type = kind === 'reasoning' ? 'reasoning' : 'text'
      const { args, requests } = stepArgs(() => {
        if (requests.length > 1) return textStream('Recovered.')
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              ...(kind === 'no blocks'
                ? []
                : [
                    { type: `${type}-start`, id: 'a' },
                    {
                      type: `${type}-delta`,
                      id: 'a',
                      delta: kind === 'reasoning' ? 'Planning' : ' \n ',
                    },
                    { type: `${type}-end`, id: 'a' },
                  ]),
              {
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'end_turn' },
                usage,
              },
            ] as never,
          }),
        }
      })
      const h = createQueryHarness({
        provider: args.provider,
        expectVisibleResponse: true,
        maxSteps: 1,
      })
      h.deps.runStep.mockImplementation(runStep)
      const result = await query(h.options)

      expect(result.finalText).toBe('Recovered.')
      expect(result.transitions).toEqual([{ reason: 'empty_response_retry' }])
      expect(h.deps.runStep.mock.calls.map(([a]) => a.step)).toEqual([0, 0])
      expect(requests).toHaveLength(2)
      expect(requests[1]!.prompt.some(m => m.role === 'assistant')).toBe(false)
      expect(JSON.stringify(requests[1]!.prompt)).toContain('no visible output')
      expect(result.messages.at(-2)).toMatchObject({
        role: 'user',
        isMeta: true,
        uuid: expect.any(String),
        content: expect.stringContaining('<system-reminder>'),
      })
      expect(h.deps.postTurn).toHaveBeenCalledTimes(1)
      expect(h.resultEvents()).toHaveLength(1)
    },
  )

  it('resets the retry after a tool round without replaying the tool', async () => {
    const execute = vi.fn(async () => 'read-once')
    const { args, requests } = stepArgs(() => {
      if (requests.length === 1 || requests.length === 3) return textStream(' ')
      if (requests.length > 3) return textStream('Done.')
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'r1',
              toolName: 'Read',
              input: '{}',
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage,
            },
          ] as never,
        }),
      }
    })
    const h = createQueryHarness({
      provider: args.provider,
      expectVisibleResponse: true,
      maxSteps: 2,
      tools: {
        Read: tool({ inputSchema: z.object({}), execute }),
      } as unknown as RunStepArgs['tools'],
    })
    h.deps.runStep.mockImplementation(runStep)
    const result = await query(h.options)

    expect(result.finalText).toBe('Done.')
    expect(h.deps.runStep.mock.calls.map(([a]) => a.step)).toEqual([0, 0, 1, 1])
    expect(execute).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(4)
    expect(JSON.stringify(requests[3]!.prompt)).toContain('read-once')
  })
})

describe('query with a missing tool call', () => {
  const toolFinish = { unified: 'tool-calls', raw: 'tool_use' }

  it('recovers on the third request and resets the retry budget after executing the tool once', async () => {
    const execute = vi.fn(async () => 'file contents')
    const tools = {
      Read: tool({
        description: 'Read a file',
        inputSchema: z.object({ path: z.string() }),
        execute,
      }),
    } as unknown as RunStepArgs['tools']
    let attempt = 0
    const { args, requests } = stepArgs(() => {
      attempt++
      if (attempt > 5) return textStream('Done.')
      if (attempt !== 1 && attempt !== 3)
        return textStream(`Failed preamble ${attempt}`, toolFinish)
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...(attempt === 3
              ? [
                  {
                    type: 'tool-call',
                    toolCallId: 'read-1',
                    toolName: 'Read',
                    input: '{"path":"a.ts"}',
                  },
                ]
              : []),
            {
              type: 'finish',
              finishReason: toolFinish,
              usage,
            },
          ] as never,
        }),
      }
    })
    const h = createQueryHarness({
      provider: args.provider,
      tools,
      maxSteps: 2,
    })
    h.deps.runStep.mockImplementation(runStep)

    const result = await query(h.options)

    expect(result.finalText).toBe('Done.')
    expect(result.transitions).toEqual([
      { reason: 'malformed_tool_use_retry' },
      { reason: 'malformed_tool_use_retry' },
      { reason: 'next_turn' },
      { reason: 'malformed_tool_use_retry' },
      { reason: 'malformed_tool_use_retry' },
    ])
    expect(h.deps.runStep.mock.calls.map(([a]) => a.step)).toEqual([
      0, 0, 0, 1, 1, 1,
    ])
    expect(requests).toHaveLength(6)
    expect(JSON.stringify(requests[1]!.prompt)).toContain('Please retry')
    expect(JSON.stringify(requests[5]!.prompt)).toContain('file contents')
    expect(JSON.stringify(requests)).not.toContain('Failed preamble')
    expect(JSON.stringify(result.messages)).not.toContain('Failed preamble')
    expect(JSON.stringify(h.events)).toContain('Failed preamble 2')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(h.deps.postTurn).toHaveBeenCalledTimes(2)
    expect(h.resultEvents()).toHaveLength(1)
  })

  it('never returns failed preambles or a previous answer on exhaustion', async () => {
    const { args, requests } = stepArgs(() =>
      textStream('Checking.', toolFinish),
    )
    const h = createQueryHarness({
      provider: args.provider,
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] },
        { role: 'user', content: 'second' },
      ],
    })
    h.deps.runStep.mockImplementation(runStep)
    const result = await query(h.options)
    expect(requests).toHaveLength(3)
    expect(result.terminal.reason).toBe('model_error')
    expect(result.finalText).toBe('')
    expect(JSON.stringify(result.messages)).not.toContain('Checking.')
  })
})

describe('runStep with a raised output cap', () => {
  it('retries once at the default when the endpoint refuses the cap', async () => {
    const { args, requests, messages } = stepArgs(
      options => {
        if ((options.maxOutputTokens ?? 0) > 32_000) {
          throw refusal('max_tokens: 65536 > 32000, the maximum for this model')
        }
        return textStream('Done.')
      },
      { maxOutputTokensOverride: 65_536 },
    )

    const result = await runStep(args)

    expect(requests.map(r => r.maxOutputTokens)).toEqual([65_536, 16_384])
    expect(result).toMatchObject({
      text: 'Done.',
      completedCleanly: true,
      outputCapRejected: true,
    })
    expect(messages.at(-1)).toMatchObject({ role: 'assistant' })
  })

  it('does not flag a cap the endpoint accepted', async () => {
    const { args, requests } = stepArgs(() => textStream('Done.'), {
      maxOutputTokensOverride: 65_536,
    })

    const result = await runStep(args)

    expect(requests.map(r => r.maxOutputTokens)).toEqual([65_536])
    expect(result.outputCapRejected).toBeUndefined()
  })

  it('reports a refusal at the default cap without retrying', async () => {
    const { args, requests } = stepArgs(() => {
      throw refusal('messages: roles must alternate')
    })

    const result = await runStep(args)

    expect(requests).toHaveLength(1)
    expect(result.completedCleanly).toBe(false)
    expect(result.completionError).toContain('roles must alternate')
    expect(result.outputCapRejected).toBeUndefined()
  })
})

function overloaded(options: { retryable?: boolean } = {}): APICallError {
  return new APICallError({
    message: 'Overloaded',
    url: 'https://llm.test/v1/messages',
    requestBodyValues: {},
    statusCode: 529,
    isRetryable: options.retryable ?? false,
  })
}

/** A second model to fall back to, with the requests it received. */
function fallbackModel(text = 'From the fallback.') {
  const requests: CallOptions[] = []
  const model = new MockLanguageModelV3({
    doStream: (async (options: CallOptions) => {
      requests.push(options)
      return textStream(text)
    }) as never,
  })
  const provider: IProvider = {
    chatModel: () => model,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'fallback-model',
    describe: () => 'fallback',
  }
  return { fallback: { provider, model: 'fallback-model' }, requests }
}

/** Break the transport after the SDK has forwarded the supplied chunks. */
function disconnectedStream(
  chunks: unknown[],
  error = new Error('socket hang up'),
) {
  return {
    stream: new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] })
        for (const chunk of chunks) controller.enqueue(chunk)
        await new Promise(resolve => setTimeout(resolve, 1))
        controller.error(error)
      },
    }),
  }
}

describe('runStep request retries', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** Await `pending` while letting the retry backoffs elapse. */
  async function settled<T>(pending: Promise<T>): Promise<T> {
    let done = false
    const tracked = pending.finally(() => {
      done = true
    })
    while (!done) await vi.advanceTimersByTimeAsync(1_000)
    return tracked
  }

  function rateLimited(responseHeaders: Record<string, string>) {
    return new APICallError({
      message: 'Rate limit exceeded',
      url: 'https://llm.test/v1/messages',
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders,
    })
  }

  it('waits the full 60 seconds when the server asks for exactly the limit', async () => {
    const { args, requests } = stepArgs(() => {
      if (requests.length === 1) throw rateLimited({ 'retry-after': '60' })
      return textStream('Recovered.')
    })
    const retries = vi.fn()
    args.eventBus.on('transient_retry', retries)

    const pending = runStep(args)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(requests).toHaveLength(1)
    expect(retries).toHaveBeenCalledWith(
      expect.objectContaining({ backoffMs: 60_000 }),
      'transient_retry',
    )
    expect((await settled(pending)).text).toBe('Recovered.')
    expect(requests).toHaveLength(2)
  })

  it.each([
    ['retry-after', '61'],
    ['retry-after-ms', '60001'],
    ['retry-after', 'Wed, 01 Jan 2025 00:02:00 GMT'],
  ])(
    'skips retry without waiting or notifying for %s: %s',
    async (header, value) => {
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const { args, requests } = stepArgs(() => {
        if (requests.length === 1) throw rateLimited({ [header]: value })
        return textStream('Unexpected retry.')
      })
      const retries = vi.fn()
      args.eventBus.on('transient_retry', retries)

      const started = Date.now()
      const result = await settled(runStep(args))

      expect(requests).toHaveLength(1)
      expect(retries).not.toHaveBeenCalled()
      expect(Date.now() - started).toBeLessThanOrEqual(1_000)
      expect(result.completedCleanly).toBe(false)
      expect(result.completionError).toContain('Rate limit exceeded')
      expect(result.completionError).toContain('60s limit')
    },
  )

  it.each([0, 20])(
    'keeps a tool pair across a disconnect (tool delay: %i ms)',
    async delay => {
      const execute = vi.fn(async () => {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay))
        return 'saved'
      })
      const tools = {
        Save: tool({ description: 'Save', inputSchema: z.object({}), execute }),
      }
      const { args, requests } = stepArgs(() =>
        disconnectedStream([
          {
            type: 'tool-call',
            toolCallId: `save-${requests.length}`,
            toolName: 'Save',
            input: '{}',
          },
        ]),
      )
      const h = createQueryHarness({ provider: args.provider, tools })
      h.deps.runStep.mockImplementation(runStep)
      const result = await settled(query(h.options))

      expect(requests).toHaveLength(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(result.messages).toMatchObject([
        { role: 'user' },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', toolCallId: 'save-1' }],
        },
        {
          role: 'tool',
          content: [{ toolCallId: 'save-1', output: { value: 'saved' } }],
        },
        {
          attachment: {
            type: 'turn_error',
            message: h.resultEvents()[0]!.error,
          },
        },
      ])
      expect(h.resultEvents()).toMatchObject([
        { subtype: 'error', error: expect.stringContaining('socket hang up') },
      ])
    },
  )

  it('does not switch models after a complete text block on the third overload', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    const { args, requests, messages } = stepArgs(
      () => {
        if (requests.length < 3) throw overloaded()
        return disconnectedStream(
          [
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'Already delivered.' },
            { type: 'text-end', id: 't' },
          ],
          overloaded(),
        )
      },
      { fallback },
    )
    const result = await settled(runStep(args))

    expect(requests).toHaveLength(3)
    expect(fallbackRequests).toHaveLength(0)
    expect(result.completedCleanly).toBe(false)
    expect(result.completionError).toContain('Overloaded')
    expect(messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: [{ type: 'text', text: 'Already delivered.' }],
    })
  })

  it('does not replay a completed reasoning block even without visible text', async () => {
    const { args, requests } = stepArgs(() =>
      disconnectedStream([
        { type: 'reasoning-start', id: 'r' },
        { type: 'reasoning-delta', id: 'r', delta: 'Thinking.' },
        { type: 'reasoning-end', id: 'r' },
      ]),
    )
    const result = await settled(runStep(args))
    expect(requests).toHaveLength(1)
    expect(result.completionError).toContain('socket hang up')
  })

  it.each([
    {
      type: 'tool',
      chunks: [
        { type: 'tool-input-start', id: 'partial', toolName: 'Read' },
        { type: 'tool-input-delta', id: 'partial', delta: '{"path":' },
      ],
    },
    {
      type: 'text',
      chunks: [
        { type: 'text-start', id: 'partial' },
        { type: 'text-delta', id: 'partial', delta: 'Started' },
      ],
    },
  ])(
    'still retries a disconnect with only an unfinished $type block',
    async ({ chunks }) => {
      const { args, requests, messages } = stepArgs(() =>
        requests.length === 1
          ? disconnectedStream(chunks)
          : textStream('Recovered.'),
      )

      const result = await settled(runStep(args))
      expect(requests).toHaveLength(2)
      expect(result.text).toBe('Recovered.')
      expect(result.toolCalls).toEqual([])
      expect(messages).toHaveLength(2)
    },
  )

  it('keeps failure isolation across retries and sends all results to the fallback model', async () => {
    const main = stepArgs(() => {
      throw overloaded()
    })
    const fallback = stepArgs(() => {
      if (fallback.requests.length > 1) return textStream('Done.')
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...['Bash', 'Read', 'Grep'].map(toolName => ({
              type: 'tool-call',
              toolCallId: `id-${toolName}`,
              toolName,
              input: '{}',
            })),
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage,
            },
          ] as never,
        }),
      }
    })
    const stub = (result: string) =>
      tool({ inputSchema: z.object({}), execute: async () => result })
    const h = createQueryHarness({
      provider: main.args.provider,
      fallbackProvider: fallback.args.provider,
      isolateToolFailures: true,
      maxSteps: 2,
      tools: {
        Bash: stub('Error: timed out'),
        Read: stub('file contents'),
        Grep: stub('search match'),
      } as unknown as RunStepArgs['tools'],
    })
    h.deps.runStep.mockImplementation(runStep)
    const result = await settled(query(h.options))

    expect(result.finalText).toBe('Done.')
    expect(main.requests).toHaveLength(3)
    expect(fallback.requests).toHaveLength(2)
    const results = fallback.requests[1]!.prompt.flatMap(m =>
      m.role === 'tool' ? m.content : [],
    )
    expect(results).toMatchObject([
      { toolCallId: 'id-Bash', output: { value: 'Error: timed out' } },
      { toolCallId: 'id-Read', output: { value: 'file contents' } },
      { toolCallId: 'id-Grep', output: { value: 'search match' } },
    ])
  })

  it.each([
    ['claude-opus-5.5', 'qwen3.8', false],
    ['qwen3.8', 'claude-sonnet-5.5', true],
  ] as const)(
    'uses the actual model for Edit after %s falls back to %s',
    async (primary, model, allowed) => {
      const dir = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'edit-fallback-')),
      )
      try {
        const file = path.join(dir, 'a.txt')
        fs.writeFileSync(file, 'old')
        const fallback = stepArgs(() => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'edit',
                toolName: 'Edit',
                input: JSON.stringify({
                  file_path: 'a.txt',
                  old_string: 'old',
                  new_string: 'new',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                usage,
              },
            ] as never,
          }),
        }))
        const ctx = { wire: noopWireEmitter, eventBus: new EventBus() }
        const { args } = stepArgs(
          () => {
            throw overloaded()
          },
          {
            resolvedModel: primary,
            fallback: { model, provider: fallback.args.provider },
            tools: {
              Edit: instantiateTool(editFile, dir, ctx),
              Read: instantiateTool(readFile, dir, ctx),
            },
            getToolDefinition: name => (name === 'Edit' ? editFile : readFile),
          },
        )
        const result = await settled(runStep(args))
        expect(result.modelFallback).toBe(true)
        expect(result.toolResults[0]?.result).toMatch(
          allowed ? /^Edited/ : /Read the file/,
        )
        expect(fs.readFileSync(file, 'utf8')).toBe(allowed ? 'new' : 'old')
      } finally {
        fs.rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  it('uses the Qwen prompt on the first fallback request, subsequent steps and memory snapshots', async () => {
    const main = stepArgs(() => {
      throw overloaded()
    })
    const backup = stepArgs(() => {
      if (backup.requests.length > 1) return textStream('Done.')
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            {
              type: 'tool-call',
              toolCallId: 'r1',
              toolName: 'Read',
              input: '{}',
            },
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage,
            },
          ] as never,
        }),
      }
    })
    const tools = {
      Read: tool({ inputSchema: z.object({}), execute: async () => 'ok' }),
    } as unknown as RunStepArgs['tools']
    const model = 'claude-opus-5.5'
    const primaryTurns = {
      modelId: model,
      environment: 'Main environment',
      date: 'Today',
      describesTurns: true,
      effort: 'medium',
      betas: true,
    } as const
    const refreshSystemPrompt = createTurnPromptResolver({
      primaryTurns,
      cwd: process.cwd(),
      session: {
        id: 'fallback',
        permissionMode: { mode: 'agent' },
        agentType: null,
      },
      prepared: {
        projectRules: 'One rule',
        mainThreadProfile: null,
        memoryPromptSegment: '',
      },
      activeAgents: [],
    })
    const systemPrompt = await refreshSystemPrompt({
      modelId: model,
      usingFallback: false,
      tools,
    })
    const snapshots: { model: string; systemPrompt: string }[] = []
    const h = createQueryHarness({
      provider: { ...main.args.provider, systemTurns: primaryTurns },
      model,
      tools,
      systemPrompt,
      refreshSystemPrompt,
      fallbackProvider: {
        ...backup.args.provider,
        defaultModelId: () => 'qwen3.8',
      },
      sessionId: 'fallback',
      onAfterStep: snapshot => snapshots.push(snapshot),
      onTurnEnd: snapshot => snapshots.push(snapshot),
    })
    h.deps.runStep.mockImplementation(runStep)
    h.deps.postTurn.mockImplementation(postTurn)
    const result = await settled(query(h.options))
    expect(result.finalText).toBe('Done.')
    expect(systemPrompt).toContain('# Harness')
    expect(systemPrompt).toContain('Do build original games')
    expect(systemPrompt).toContain('mid-conversation system turns')
    for (const { prompt } of main.requests) {
      expect(prompt.at(-1)).toMatchObject({
        role: 'system',
        content: 'Main environment\n\nToday',
      })
    }
    for (const { prompt } of backup.requests) {
      expect(prompt.filter(m => m.role === 'system')).toHaveLength(1)
      expect(JSON.stringify(prompt)).not.toContain('Main environment')
    }
    expect(main.requests.map(r => r.prompt[0]?.content)).toEqual(
      Array(3).fill(systemPrompt),
    )
    const actual = backup.requests[0]!.prompt[0]!.content as string
    expect(actual).toContain('# Doing tasks')
    expect(actual).toContain('qwen3.8')
    expect(actual).not.toMatch(
      /# Harness|claude-opus|Do build original games|mid-conversation system turns|Baize/,
    )
    expect(actual.match(/One rule/g)).toHaveLength(1)
    expect(backup.requests.map(r => r.prompt[0]?.content)).toEqual([
      actual,
      actual,
    ])
    expect(snapshots.map(s => [s.model, s.systemPrompt])).toEqual(
      Array(3).fill(['qwen3.8', actual]),
    )
  })

  it('never sends the original instructions when fallback prompt assembly fails', async () => {
    const { fallback, requests } = fallbackModel()
    const { args } = stepArgs(
      () => {
        throw overloaded()
      },
      {
        fallback,
        getFallbackSystemPrompt: async () => {
          throw new Error('prompt unavailable')
        },
      },
    )
    const result = await settled(runStep(args))
    expect(requests).toHaveLength(0)
    expect(result.completedCleanly).toBe(false)
    expect(result.completionError).toContain('prompt unavailable')
  })

  it('switches to the fallback after three overloaded responses in a row', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    const fallbacks: unknown[] = []
    const { args, requests, messages } = stepArgs(
      () => {
        throw overloaded()
      },
      { fallback },
    )
    args.eventBus.on('model_fallback', data => fallbacks.push(data))

    const result = await settled(runStep(args))

    expect(requests).toHaveLength(3)
    expect(fallbackRequests).toHaveLength(1)
    expect(result).toMatchObject({
      text: 'From the fallback.',
      completedCleanly: true,
      modelFallback: true,
    })
    expect(fallbacks).toEqual([
      { originalModel: 'test-model', fallbackModel: 'fallback-model' },
    ])
    expect(messages.at(-1)).toMatchObject({ role: 'assistant' })
  })

  it('sends each attempt itself instead of leaving retries to the SDK', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    const { args, requests } = stepArgs(
      () => {
        throw overloaded({ retryable: true })
      },
      { fallback },
    )

    const result = await settled(runStep(args))

    expect(requests).toHaveLength(3)
    expect(fallbackRequests).toHaveLength(1)
    expect(result.modelFallback).toBe(true)
  })

  it('stays on the main model when it recovers', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    let calls = 0
    const { args } = stepArgs(
      () => {
        if (++calls <= 2) throw overloaded()
        return textStream('Recovered.')
      },
      { fallback },
    )

    const result = await settled(runStep(args))

    expect(fallbackRequests).toHaveLength(0)
    expect(result.text).toBe('Recovered.')
    expect(result.modelFallback).toBeUndefined()
  })

  it('starts the fallback at the default output cap', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    const { args } = stepArgs(
      () => {
        throw overloaded()
      },
      { fallback, maxOutputTokensOverride: 65_536 },
    )

    const result = await settled(runStep(args))

    expect(fallbackRequests.map(r => r.maxOutputTokens)).toEqual([16_384])
    expect(result.outputCapRejected).toBeUndefined()
  })

  it('retries then fails when no fallback is configured', async () => {
    const { args, requests } = stepArgs(() => {
      throw overloaded()
    })

    const result = await settled(runStep(args))

    expect(requests).toHaveLength(1 + MAX_REQUEST_RETRIES)
    expect(result.completedCleanly).toBe(false)
    expect(result.completionError).toContain('Overloaded')
    expect(result.modelFallback).toBeUndefined()
  })

  it('does not fall back on other failures', async () => {
    const { fallback, requests: fallbackRequests } = fallbackModel()
    const { args } = stepArgs(
      () => {
        throw refusal('messages: roles must alternate')
      },
      { fallback },
    )

    const result = await settled(runStep(args))

    expect(fallbackRequests).toHaveLength(0)
    expect(result.completedCleanly).toBe(false)
  })
})

describe('runStep tool result budget', () => {
  const SESSION = 'run-step-budget'
  const previousAuth = process.env.AUTH_ENABLED
  const previousLimit = process.env.TOOL_RESULTS_PER_MESSAGE_CHARS
  let home: string | undefined

  afterEach(() => {
    const restore = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    restore('AUTH_ENABLED', previousAuth)
    restore('TOOL_RESULTS_PER_MESSAGE_CHARS', previousLimit)
    if (home) fs.rmSync(home, { recursive: true, force: true })
  })

  it('bounds the results of one step together before committing them', async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'run-step-budget-'))
    process.env.AUTH_ENABLED = 'true'
    process.env.TOOL_RESULTS_PER_MESSAGE_CHARS = '10000'
    registerSessionLocation(SESSION, { projectKey: 'test', agentHome: home })

    const sizes: Record<string, number> = { a: 8_000, b: 3_000, c: 6_000 }
    const tools = {
      Grep: tool({
        description: 'Search',
        inputSchema: z.object({ pattern: z.string() }),
        execute: async ({ pattern }) => 'x'.repeat(sizes[pattern]!),
      }),
    } as unknown as RunStepArgs['tools']
    const { args, messages } = stepArgs(
      () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: 'stream-start', warnings: [] },
            ...Object.keys(sizes).map(pattern => ({
              type: 'tool-call',
              toolCallId: `call-${pattern}`,
              toolName: 'Grep',
              input: JSON.stringify({ pattern }),
            })),
            {
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_use' },
              usage,
            },
          ] as never,
        }),
      }),
      { tools, sessionId: SESSION, concurrencyPolicy: () => true },
    )

    const result = await runWithRequestScope(
      { agentHome: home, cwd: home },
      () => runStep(args),
    )

    // 17k in one message against a 10k limit: the 8k result moves to disk.
    const inline = result.toolResults.map(r => !isPersistedReference(r.result))
    expect(inline).toEqual([false, true, true])
    const toolMessage = messages.at(-1) as Extract<Message, { role: 'tool' }>
    expect(toolMessage.role).toBe('tool')
    expect(
      toolMessage.content.map(part =>
        isPersistedReference(String((part.output as { value: string }).value)),
      ),
    ).toEqual([true, false, false])
  })
})

describe.skipIf(process.platform === 'win32')(
  'runStep with hook commands',
  () => {
    let dir: string

    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'run-step-hooks-'))
    })

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true })
    })

    /** A hook command running `body` with the event available as `input`. */
    const hookCommand = (name: string, body: string) => {
      const file = path.join(dir, `${name}.cjs`)
      fs.writeFileSync(
        file,
        `const input = JSON.parse(require('fs').readFileSync(0, 'utf8'))\n${body}\n`,
      )
      return {
        type: 'command' as const,
        command: `"${process.execPath}" "${file}"`,
      }
    }

    /** One step in which the model calls Bash with each of `commands`. */
    function bashStep(commands: string[], hooks: HooksConfig) {
      const ran: string[] = []
      const tools = {
        Bash: tool({
          description: 'Run a command',
          inputSchema: z.object({ command: z.string() }),
          execute: async ({ command }) => {
            ran.push(command)
            return `ran ${command}`
          },
        }),
      } as unknown as RunStepArgs['tools']
      const step = stepArgs(
        () => ({
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              ...commands.map((command, index) => ({
                type: 'tool-call',
                toolCallId: `call-${index}`,
                toolName: 'Bash',
                input: JSON.stringify({ command }),
              })),
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                usage,
              },
            ] as never,
          }),
        }),
        {
          tools,
          hooks: createHookRunner({ hooks, cwd: dir, sessionId: 'session-1' }),
        },
      )
      return { ...step, ran }
    }

    it('keeps one formatter attachment in history, one reminder in the next request and no extra bubble', async () => {
      const hooks = createHookRunner({
        cwd: dir,
        sessionId: 'formatter',
        hooks: {
          PostToolUse: [
            {
              matcher: 'Write',
              hooks: [
                hookCommand(
                  'format',
                  `require('fs').writeFileSync(input.tool_input.file_path, 'const port = 8080;\\n')`,
                ),
              ],
            },
          ],
        },
      })
      const Write = instantiateTool(writeFile, dir, {
        eventBus: new EventBus(),
        wire: noopWireEmitter,
      })
      let first = true
      const { args, requests } = stepArgs(() => {
        if (!first) return textStream('Done.')
        first = false
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: 'stream-start', warnings: [] },
              {
                type: 'tool-call',
                toolCallId: 'write-1',
                toolName: 'Write',
                input: JSON.stringify({
                  file_path: 'config.ts',
                  content: 'const port=8080',
                }),
              },
              {
                type: 'finish',
                finishReason: { unified: 'tool-calls', raw: 'tool_use' },
                usage,
              },
            ] as never,
          }),
        }
      })
      const h = createQueryHarness({
        provider: args.provider,
        tools: { Write },
        cwd: dir,
        hooks,
        getToolDefinition: name => (name === 'Write' ? writeFile : undefined),
      })
      h.deps.runStep.mockImplementation(runStep)
      const { messages } = await query(h.options)

      expect(messages).toMatchObject([
        { role: 'user', uuid: 'user-1' },
        { role: 'assistant' },
        {
          role: 'tool',
          content: [{ toolName: 'Write', toolCallId: 'write-1' }],
        },
        {
          type: 'attachment',
          uuid: expect.any(String),
          timestamp: expect.any(String),
          isMeta: true,
          attachment: {
            type: 'hook_additional_context',
            hookName: 'PostToolUse:Write',
          },
        },
        { role: 'assistant' },
      ])
      expect(requests).toHaveLength(2)
      const prompt = JSON.stringify(requests[1]!.prompt)
      expect(
        prompt.match(/PostToolUse:Write hook additional context/g),
      ).toHaveLength(1)
      expect(prompt).toContain('<system-reminder>')
      expect(prompt).not.toContain('toolUseResult')
      expect(sessionToUIMessages(messages)).toMatchObject([
        { type: 'user', messageId: 'user-1' },
        {
          type: 'assistant',
          parts: [{ type: 'tool_call' }, { type: 'text', content: 'Done.' }],
        },
      ])
    })

    it('lets a PreToolUse command stop one call and not the others', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { args, ran } = bashStep(['rm -rf build', 'npm test'], {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [
              hookCommand(
                'guard',
                `if (input.tool_input.command.startsWith('rm -rf')) {
                  console.error('rm -rf is not allowed here')
                  process.exit(2)
                }`,
              ),
            ],
          },
        ],
      })

      const result = await runStep(args)
      warn.mockRestore()

      expect(ran).toEqual(['npm test'])
      expect(result.toolResults).toMatchObject([
        {
          toolCallId: 'call-0',
          isError: true,
          result: expect.stringMatching(
            /^PreToolUse:Bash hook error: \[.*guard\.cjs"\]: rm -rf is not allowed here$/,
          ),
        },
        { toolCallId: 'call-1', result: 'ran npm test' },
      ])
      expect(result.hookStopped).toBeUndefined()
    })

    it('ends the turn when a PostToolUse command says not to continue', async () => {
      const { args, ran, messages } = bashStep(['npm test'], {
        PostToolUse: [
          {
            hooks: [
              hookCommand(
                'budget',
                `console.log(JSON.stringify({
                  continue: false,
                  stopReason: 'Saw ' + input.tool_response,
                }))`,
              ),
            ],
          },
        ],
      })

      const result = await runStep(args)

      expect(ran).toEqual(['npm test'])
      expect(result.hookStopped).toBe('Saw ran npm test')
      // The note follows the tool result it belongs to.
      expect(messages.at(-2)).toMatchObject({ role: 'tool' })
      expect(messages.at(-1)).toMatchObject({
        type: 'attachment',
        attachment: {
          type: 'hook_stopped_continuation',
          hookName: 'PostToolUse:Bash',
          message: 'Saw ran npm test',
        },
      })
    })
  },
)

describe('withExecutorToolCalls', () => {
  const call = (toolCallId: string, toolName: string) => ({
    toolCallId,
    toolName,
    input: {},
  })

  it('keeps stream order and takes the executor version of each call', () => {
    const streamed = [call('a', 'bash'), call('b', 'Write'), call('c', 'Read')]
    // The executor resolved the misspelled name and never saw `b`, whose
    // arguments did not parse.
    const executed = [call('c', 'Read'), call('a', 'Bash')]

    expect(withExecutorToolCalls(streamed, executed)).toEqual([
      call('a', 'Bash'),
      call('b', 'Write'),
      call('c', 'Read'),
    ])
  })
})
