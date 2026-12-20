import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { tool } from 'ai'
import { MockLanguageModelV3, simulateReadableStream } from 'ai/test'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { runAgent } from '../../core/agent.js'
import {
  createCacheSafeParams,
  runForkedAgent,
} from '../../core/forked-agent.js'
import { createCompactBoundaryMessage } from '../../core/messages/compact-boundary.js'
import type {
  AgentLifecycleSnapshot,
  IProvider,
  Message,
} from '../../core/types.js'
import {
  getToolResultFilePath,
  registerSessionLocation,
  unregisterSessionLocation,
} from '../../session/paths.js'
import { DEFAULTS } from '../../utils/settings/manager.js'
import { compactConversation } from './compact.js'
import {
  getActiveModelMessages,
  microCompact,
  rebaseMicroCompactState,
  resetMicroCompactState,
} from './microCompact.js'

const usage = {
  inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 3, text: 3, reasoning: 0 },
}

// Use the real runAgent → query → runStep path, including the seeded prompt.
function fixture(
  text: string,
  finish: 'stop' | 'tool-calls' | 'length' = 'stop',
) {
  const history: Message[] = [
    { role: 'user', uuid: 'u', content: 'Inspect only. Do not submit.' },
    {
      role: 'assistant',
      uuid: 'a',
      content: [{ type: 'text', text: '12 of 32 checked.' }],
    },
  ]
  const execute = vi.fn(async () => 'must not run')
  const tools = { Read: tool({ inputSchema: z.object({}), execute }) }
  const model = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start', warnings: [] },
          ...(text
            ? ([
                { type: 'text-start', id: 't' },
                { type: 'text-delta', id: 't', delta: text },
                { type: 'text-end', id: 't' },
              ] as const)
            : []),
          ...(finish === 'tool-calls'
            ? ([
                {
                  type: 'tool-call',
                  toolName: 'Read',
                  toolCallId: 'r',
                  input: '{}',
                },
              ] as const)
            : []),
          {
            type: 'finish',
            finishReason: { unified: finish, raw: finish },
            usage,
          },
        ],
      }),
    }),
    doGenerate: async () => ({
      content: [{ type: 'text', text: '<summary>Fallback summary</summary>' }],
      finishReason: { unified: 'stop', raw: 'stop' },
      usage,
      warnings: [],
    }),
  })
  const provider: IProvider = {
    chatModel: () => model,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'test',
    describe: () => 'test',
  }
  const cacheSafeParams = createCacheSafeParams({
    provider,
    tools,
    systemPrompt: 'system',
    messages: history,
    model: 'test',
  })
  const ctx = {
    cwd: process.cwd(),
    todos: [],
    fileRestore: { maxFiles: 0, maxTokensPerFile: 0, totalBudget: 0 },
    provider,
    cacheSafeParams,
    runAgent,
  }
  return { history, ctx, model, execute }
}

describe('fork compaction isolation', () => {
  it.for([undefined, 'session_memory', 'auto_memory', 'compact'] as const)(
    'keeps the captured prefix across two requests for %s',
    async (querySource, { onTestFinished }) => {
      const sessionId = 'fork-snapshot'
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-snapshot-'))
      registerSessionLocation(sessionId, {
        projectKey: 'test',
        agentHome: root,
      })
      onTestFinished(() => {
        resetMicroCompactState(sessionId)
        unregisterSessionLocation(sessionId)
        fs.rmSync(root, { recursive: true, force: true })
      })

      const { ctx, model, execute } = fixture('Done')
      const first = fixture('', 'tool-calls').model
      const stream = vi
        .spyOn(model, 'doStream')
        .mockImplementationOnce(options => first.doStream(options))
      const calls = ['A', 'B'].map(toolCallId => ({
        toolName: 'Read',
        toolCallId,
      }))
      const history: Message[] = [
        { role: 'user', content: 'Inspect these files' },
        {
          role: 'assistant',
          uuid: 'calls',
          content: calls.map(call => ({
            type: 'tool-call',
            ...call,
            input: { file_path: call.toolCallId },
          })),
        },
        {
          role: 'tool',
          uuid: 'results',
          content: calls.map(call => ({
            type: 'tool-result',
            ...call,
            output: { type: 'text', value: call.toolCallId.repeat(3000) },
          })),
        },
      ]
      const original = structuredClone(history)
      const snapshot = microCompact(history, 1, sessionId).messages
      const boundary = createCompactBoundaryMessage('auto', 1000)
      const parent = [boundary, ...history.slice(1)]
      // Advance the parent between requests. Test both a new clear on the
      // same boundary and a stale fork finishing after a boundary change.
      const rebase =
        querySource === 'session_memory' || querySource === 'compact'
      execute.mockImplementationOnce(async () => {
        microCompact(snapshot, 0, sessionId)
        if (rebase) rebaseMicroCompactState(sessionId, history.slice(1), parent)
        return 'fork-only result'
      })
      const snapshots: AgentLifecycleSnapshot[] = []
      const collect = (snap: AgentLifecycleSnapshot) => {
        snapshots.push(snap)
      }
      const result = await runForkedAgent({
        querySource,
        sessionId,
        prompt: 'Continue',
        maxSteps: 2,
        compaction: {
          ...DEFAULTS.compaction,
          enabled: true,
          contextWindow: 170_000,
        },
        cacheSafeParams: {
          ...ctx.cacheSafeParams,
          forkContextMessages: snapshot,
        },
        runAgent: (prompt, options) => {
          expect(options.querySource).toBe(querySource ?? 'fork')
          expect(options.compaction).toMatchObject({
            enabled: false,
            contextWindow: 170_000,
          })
          return runAgent(prompt, {
            ...options,
            onAfterStep: collect,
            onTurnEnd: collect,
          })
        },
      })
      expect(result.text).toBe('Done')
      expect(history).toEqual(original)
      expect(stream).toHaveBeenCalledTimes(2)
      expect(snapshots).toHaveLength(3)
      const a = getToolResultFilePath(sessionId, 'A')
      const b = getToolResultFilePath(sessionId, 'B')
      for (const [request] of stream.mock.calls) {
        const prompt = JSON.stringify(request.prompt)
        expect(prompt).toContain(a)
        expect(prompt).toContain('B'.repeat(3000))
        expect(prompt).not.toContain(b)
      }
      expect(JSON.stringify(stream.mock.calls[1]![0].prompt)).toContain(
        'fork-only result',
      )
      for (const snap of snapshots) {
        expect(snap.sessionId).toBe(sessionId)
        expect(snap.messages[2]).toEqual(snapshot[2])
      }
      const parentView = () =>
        JSON.stringify(
          getActiveModelMessages(rebase ? parent : history, sessionId),
        )
      expect(parentView()).toContain(b)
      resetMicroCompactState(sessionId)
      expect(parentView()).toContain(b)
    },
  )
})

describe('cache-safe summary output isolation', () => {
  it('sends the parent prefix but returns only the new assistant message', async () => {
    const { history, ctx, model } = fixture('Fresh summary')
    const result = await runForkedAgent({
      prompt: 'Summarize',
      runAgent,
      cacheSafeParams: ctx.cacheSafeParams,
      querySource: 'compact',
      maxSteps: 1,
    })
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain(
      '12 of 32 checked.',
    )
    expect(result.messages).toMatchObject([
      { role: 'assistant', content: [{ type: 'text', text: 'Fresh summary' }] },
    ])
    expect(result.text).toBe('Fresh summary')
    expect(history).toHaveLength(2)
  })

  it('uses the emitted answer rather than a stale runner return value', async () => {
    const { history, ctx, model } = fixture('<summary>Fresh answer</summary>')
    const result = await compactConversation(history, 'test', {
      ...ctx,
      runAgent: async (prompt, options) => {
        await runAgent(prompt, options)
        return '12 of 32 checked.'
      },
    })
    expect(result?.summary).toBe('Fresh answer')
    expect(model.doGenerateCalls).toHaveLength(0)
  })

  it('isolates even an unlabelled fork that emits no answer', async () => {
    const { ctx } = fixture('')
    const result = await runForkedAgent({
      prompt: 'Summarize',
      runAgent,
      cacheSafeParams: ctx.cacheSafeParams,
    })
    expect(result.text).toBe('')
    expect(result.messages).toEqual([])
  })

  it.each([
    ['', 'tool-calls'],
    ['Let me check.', 'tool-calls'],
    ['', 'stop'],
    ['Incomplete progress', 'length'],
    ['<summary>unfinished', 'stop'],
  ] as const)(
    'falls back for %j (%s) without a forced final report',
    async (text, finish) => {
      const { history, ctx, model, execute } = fixture(text, finish)
      const original = structuredClone(history)
      const result = await compactConversation(history, 'test', ctx)
      expect(model.doStreamCalls).toHaveLength(1)
      expect(model.doGenerateCalls).toHaveLength(1)
      expect(execute).not.toHaveBeenCalled()
      expect(result?.summary).toBe('Fallback summary')
      expect(history).toEqual(original)
    },
  )

  it('creates no boundary when the dedicated fallback also runs out of output', async () => {
    const { history, ctx, model } = fixture('', 'tool-calls')
    vi.spyOn(model, 'doGenerate').mockResolvedValue({
      content: [{ type: 'text', text: 'Partial fallback' }],
      finishReason: { unified: 'length', raw: 'length' },
      usage,
      warnings: [],
    })
    expect(await compactConversation(history, 'test', ctx)).toBeNull()
    expect(history).toHaveLength(2)
  })

  it('propagates cancellation without retrying or accepting a late answer', async () => {
    const { history, ctx, model } = fixture('Late answer')
    const controller = new AbortController()
    const summary = compactConversation(history, 'test', {
      ...ctx,
      abortSignal: controller.signal,
      runAgent: async (_, options) => {
        expect(options.abortSignal).toBe(controller.signal)
        controller.abort()
        return 'Late answer'
      },
    })
    await expect(summary).rejects.toMatchObject({ name: 'AbortError' })
    expect(model.doGenerateCalls).toHaveLength(0)
  })
})
