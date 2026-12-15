import { afterEach, describe, expect, it, vi } from 'vitest'
import { query, queryEvents } from './query.js'
import { stopHookBlockCap } from './query/stop-hooks.js'
import {
  enqueue,
  enqueuePendingNotification,
  getCommandQueue,
  resetCommandQueue,
  setBetweenTurnProcessing,
} from '../utils/messageQueueManager.js'
import { createQueryHarness, type StepScript } from './query-test-harness.js'
import type { HookRunner } from './hooks/hooks.js'
import type { AggregatedHookResult } from './hooks/types.js'
import type { IProvider } from '../services/llm/types.js'
import type {
  AnyTool,
  AttachmentMessage,
  CompactionConfig,
  TodoItem,
} from './types.js'

const toolStep = (toolName: string): StepScript => ({
  toolCalls: [{ toolCallId: `call-${toolName}`, toolName, input: {} }],
})

const openTodos: TodoItem[] = [
  { id: 't1', content: 'write report', status: 'in_progress' },
  { id: 't2', content: 'send report', status: 'pending' },
]

const subtypes = (events: Array<Record<string, unknown>>) =>
  events.map(event => event.subtype)

describe('query loop: approved plan', () => {
  it('pushes the model to implement when it only replies with text', async () => {
    const h = createQueryHarness()
    h.scriptSteps(
      [toolStep('ExitPlanMode'), { text: 'Plan approved.' }, { text: 'Done.' }],
      index => {
        if (index === 0) h.eventBus.emit('plan_ready', { approved: true })
      },
    )

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(result.transitions).toEqual([
      { reason: 'next_turn' },
      { reason: 'plan_build_kickoff' },
    ])
    // The reminder sits between the text-only reply and the final step.
    expect(result.messages.at(-2)).toMatchObject({
      role: 'user',
      content: expect.stringContaining('The user approved your plan'),
    })
    expect(result.finalText).toBe('Done.')
  })

  it('sends no reminder once an implementation tool has run', async () => {
    const h = createQueryHarness()
    h.scriptSteps(
      [toolStep('ExitPlanMode'), toolStep('Write'), { text: 'Done.' }],
      index => {
        if (index === 0) h.eventBus.emit('plan_ready', { approved: true })
      },
    )

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(result.transitions).toEqual([
      { reason: 'next_turn' },
      { reason: 'next_turn' },
    ])
  })

  it('sends no reminder when the approving step also started implementing', async () => {
    const h = createQueryHarness()
    h.scriptSteps(
      [
        {
          toolCalls: [
            ...toolStep('ExitPlanMode').toolCalls!,
            ...toolStep('TodoWrite').toolCalls!,
          ],
        },
        { text: 'Done.' },
      ],
      index => {
        if (index === 0) h.eventBus.emit('plan_ready', { approved: true })
      },
    )

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(result.transitions).toEqual([{ reason: 'next_turn' }])
  })

  it('ignores a plan that was not approved', async () => {
    const h = createQueryHarness()
    h.scriptSteps([toolStep('ExitPlanMode'), { text: 'Revising.' }], index => {
      if (index === 0) h.eventBus.emit('plan_ready', { approved: false })
    })

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(result.transitions).toEqual([{ reason: 'next_turn' }])
  })
})

describe('query loop: abort', () => {
  it('stops before the first step when already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const h = createQueryHarness({ abortSignal: controller.signal })
    h.scriptSteps([])

    const result = await query(h.options)

    expect(result.reason).toBe('aborted')
    expect(result.terminal).toEqual({ reason: 'aborted_streaming' })
    expect(h.deps.preTurn).not.toHaveBeenCalled()
    expect(h.deps.runStep).not.toHaveBeenCalled()
    expect(h.resultEvents()).toHaveLength(0)
  })

  it('stops after compaction without calling the model', async () => {
    const controller = new AbortController()
    const h = createQueryHarness({ abortSignal: controller.signal })
    h.scriptSteps([])
    h.deps.preTurn.mockImplementation(async ({ messages }) => {
      controller.abort()
      return messages
    })

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'aborted_streaming' })
    expect(h.deps.preTurn).toHaveBeenCalledTimes(1)
    expect(h.deps.runStep).not.toHaveBeenCalled()
    expect(h.resultEvents()).toHaveLength(0)
  })

  it('stops when the step reports an abort and leaves todos open', async () => {
    const h = createQueryHarness()
    h.scriptSteps(
      [{ text: 'Partial ans', aborted: true, abortPhase: 'streaming' }],
      () => {
        h.eventBus.emit('todo_update', { todos: openTodos })
      },
    )

    const result = await query(h.options)

    expect(result.reason).toBe('aborted')
    expect(result.terminal).toEqual({ reason: 'aborted_streaming' })
    expect(result.finalText).toBe('Partial ans')
    expect(h.deps.postTurn).not.toHaveBeenCalled()
    expect(h.resultEvents()).toHaveLength(0)
    expect(h.todoUpdates).toHaveLength(1)
  })

  it('tells an abort after the tools ran from one mid-response', async () => {
    const h = createQueryHarness()
    h.scriptSteps([{ ...toolStep('Bash'), aborted: true, abortPhase: 'tools' }])

    const result = await query(h.options)

    expect(result.reason).toBe('aborted')
    expect(result.terminal).toEqual({ reason: 'aborted_tools' })
  })
})

describe('query loop: step limit', () => {
  it('returns the forced summary when one is produced', async () => {
    const h = createQueryHarness({ maxSteps: 2 })
    h.scriptSteps([toolStep('Read'), toolStep('Read')], index => {
      if (index === 0) h.eventBus.emit('todo_update', { todos: openTodos })
    })
    h.deps.forceFinalAnswerOnMaxSteps.mockResolvedValue('Summary so far.')

    const result = await query(h.options)

    expect(result.reason).toBe('max_steps')
    expect(result.terminal).toEqual({
      reason: 'max_turns',
      turnCount: 3,
      summarized: true,
    })
    expect(result.finalText).toBe('Summary so far.')
    expect(h.deps.runStep).toHaveBeenCalledTimes(2)
    expect(h.deps.forceFinalAnswerOnMaxSteps).toHaveBeenCalledTimes(1)
    expect(subtypes(h.resultEvents())).toEqual(['success'])
    // Only the seed update: running out of steps does not finish the work.
    expect(h.todoUpdates).toHaveLength(1)
  })

  it('reports an error when no summary is produced', async () => {
    const h = createQueryHarness({ maxSteps: 1 })
    h.scriptSteps([toolStep('Read')], () => {
      h.eventBus.emit('todo_update', { todos: openTodos })
    })

    const result = await query(h.options)

    expect(result.reason).toBe('max_steps')
    expect(result.terminal).toEqual({
      reason: 'max_turns',
      turnCount: 2,
      summarized: false,
    })
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({
        subtype: 'error',
        error: 'Reached max steps (1)',
      }),
    ])
    expect(h.todoUpdates).toHaveLength(1)
  })

  it('does not force a summary when the last allowed step finishes the turn', async () => {
    const h = createQueryHarness({ maxSteps: 2 })
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }])

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(h.deps.forceFinalAnswerOnMaxSteps).not.toHaveBeenCalled()
  })
})

describe('query loop: failed request', () => {
  const failed: StepScript = {
    completedCleanly: false,
    completionError: 'Upstream stream failed: 502. Try again.',
  }

  it('reports one error and leaves todos open', async () => {
    const h = createQueryHarness()
    h.scriptSteps([toolStep('TodoWrite'), failed], index => {
      if (index === 0) h.eventBus.emit('todo_update', { todos: openTodos })
    })

    const result = await query(h.options)

    expect(result.reason).toBe('error')
    expect(result.terminal).toEqual({
      reason: 'model_error',
      error: 'Upstream stream failed: 502. Try again.',
    })
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({
        subtype: 'error',
        error: 'Upstream stream failed: 502. Try again.',
      }),
    ])
    expect(h.todoUpdates).toHaveLength(1)
  })

  it('counts as an abort when the user stopped the turn meanwhile', async () => {
    const controller = new AbortController()
    const h = createQueryHarness({ abortSignal: controller.signal })
    h.scriptSteps([failed], () => controller.abort())

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'aborted_streaming' })
    expect(h.resultEvents()).toHaveLength(0)
  })
})

describe('query loop: permission mode change', () => {
  const tool = {} as AnyTool

  it('keeps the tool set and refreshes the system prompt for the next step', async () => {
    const h = createQueryHarness({
      tools: { Read: tool, Write: tool },
      refreshSystemPrompt: async () => 'plan-mode system',
    })
    h.scriptSteps([toolStep('EnterPlanMode'), { text: 'Done.' }], index => {
      if (index === 0) h.eventBus.emit('mode_changed', { mode: 'plan' })
    })

    await query(h.options)

    const prompts = h.deps.runStep.mock.calls.map(([args]) => args.systemPrompt)
    expect(prompts).toEqual(['system', 'plan-mode system'])
    const toolsPerStep = h.deps.runStep.mock.calls.map(([args]) =>
      Object.keys(args.tools).sort(),
    )
    expect(toolsPerStep).toEqual([
      ['Read', 'Write'],
      ['Read', 'Write'],
    ])
  })

  const promptsAfterModeChange = async (
    refreshSystemPrompt: () => Promise<string>,
  ) => {
    const h = createQueryHarness({ refreshSystemPrompt })
    h.scriptSteps(
      [toolStep('EnterPlanMode'), toolStep('Read'), { text: 'Done.' }],
      index => {
        if (index === 0) h.eventBus.emit('mode_changed', { mode: 'plan' })
      },
    )
    const result = await query(h.options)
    return {
      result,
      prompts: h.deps.runStep.mock.calls.map(([args]) => args.systemPrompt),
      preTurnPrompts: h.deps.preTurn.mock.calls.map(
        ([args]) => args.systemPrompt,
      ),
    }
  }

  it('waits for a slow system prompt refresh before the next request', async () => {
    let refreshes = 0
    const { prompts, preTurnPrompts } = await promptsAfterModeChange(
      async () => {
        refreshes++
        await new Promise(resolve => setTimeout(resolve, 20))
        return 'plan-mode system'
      },
    )

    expect(prompts).toEqual(['system', 'plan-mode system', 'plan-mode system'])
    expect(preTurnPrompts).toEqual(prompts)
    expect(refreshes).toBe(1)
  })

  it('keeps the previous system prompt when the refresh fails', async () => {
    const { result, prompts } = await promptsAfterModeChange(async () => {
      throw new Error('settings unreadable')
    })

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(prompts).toEqual(['system', 'system', 'system'])
  })
})

describe('query loop: model fallback', () => {
  const fallbackProvider = {
    defaultModelId: () => 'fallback-model',
  } as unknown as IProvider

  it('stays on the fallback model once a step has switched to it', async () => {
    const turnEnds: Array<{ model: string }> = []
    const h = createQueryHarness({
      fallbackProvider,
      sessionId: 'test-session',
      onTurnEnd: snapshot => turnEnds.push(snapshot),
    })
    h.scriptSteps([
      { ...toolStep('Read'), modelFallback: true },
      toolStep('Read'),
      { text: 'Done.' },
    ])

    await query(h.options)

    const requests = h.deps.runStep.mock.calls.map(([args]) => ({
      model: args.resolvedModel,
      canFallBack: args.fallback !== undefined,
    }))
    expect(requests).toEqual([
      { model: 'test-model', canFallBack: true },
      { model: 'fallback-model', canFallBack: false },
      { model: 'fallback-model', canFallBack: false },
    ])
    // The step that switched is committed under the model that answered it.
    expect(
      h.deps.postTurn.mock.calls.map(([args]) => args.resolvedModel),
    ).toEqual(['fallback-model', 'fallback-model', 'fallback-model'])
    expect(turnEnds.map(snapshot => snapshot.model)).toEqual(['fallback-model'])
  })

  it('keeps the fallback model for mode and late tool refreshes before preTurn', async () => {
    const tool = {} as AnyTool
    let refreshes = 0
    const h = createQueryHarness({
      fallbackProvider,
      tools: { Read: tool },
      refreshTools: () =>
        ++refreshes === 3
          ? {
              tools: { Read: tool, ToolSearch: tool },
              deferredToolPool: { mcp: tool },
            }
          : undefined,
      refreshSystemPrompt: ({
        modelId,
        usingFallback,
        tools,
        deferredToolPool,
      }) =>
        `${modelId}:${usingFallback}:${Object.keys(tools)}:${Object.keys(deferredToolPool ?? {})}`,
    })
    h.scriptSteps(
      [
        {
          ...toolStep('EnterPlanMode'),
          modelFallback: true,
          fallbackSystemPrompt: 'fallback system',
        },
        toolStep('Read'),
        { text: 'Done.' },
      ],
      index => {
        if (index === 0) h.eventBus.emit('mode_changed', { mode: 'plan' })
      },
    )
    await query(h.options)
    const prompts = [
      'system',
      'fallback-model:true:Read:',
      'fallback-model:true:Read,ToolSearch:mcp',
    ]
    expect(h.deps.preTurn.mock.calls.map(([a]) => a.systemPrompt)).toEqual(
      prompts,
    )
    expect(h.deps.runStep.mock.calls.map(([a]) => a.systemPrompt)).toEqual(
      prompts,
    )
    expect(h.deps.postTurn.mock.calls[0]![0].activeSystemPrompt).toBe(
      'fallback system',
    )
  })

  it('reports the fallback model when the switching step ends the turn', async () => {
    const turnEnds: Array<{ model: string }> = []
    const h = createQueryHarness({
      fallbackProvider,
      sessionId: 'test-session',
      onTurnEnd: snapshot => turnEnds.push(snapshot),
    })
    h.scriptSteps([{ text: 'Done.', modelFallback: true }])

    await query(h.options)

    expect(turnEnds.map(snapshot => snapshot.model)).toEqual(['fallback-model'])
  })

  it('sizes a continuation for the fallback model, not the one left behind', async () => {
    const h = createQueryHarness({
      fallbackProvider: {
        defaultModelId: () => 'fallback-model',
        maxOutputTokenCap: () => 32_000,
      } as unknown as IProvider,
      provider: { maxOutputTokenCap: () => 128_000 },
    })
    h.scriptSteps([
      { text: 'part one', truncated: true },
      { text: 'part two', truncated: true, modelFallback: true },
      { text: 'part three' },
    ])

    await query(h.options)

    expect(
      h.deps.runStep.mock.calls.map(([args]) => args.maxOutputTokensOverride),
    ).toEqual([undefined, 65_536, 32_000])
  })

  it('offers no fallback when none is configured', async () => {
    const h = createQueryHarness()
    h.scriptSteps([{ text: 'Done.' }])

    await query(h.options)

    expect(h.deps.runStep.mock.calls[0]![0].fallback).toBeUndefined()
  })
})

describe('query loop: completion', () => {
  it('reports success once and leaves open todos as the model wrote them', async () => {
    const h = createQueryHarness()
    h.scriptSteps([toolStep('TodoWrite'), { text: 'All done.' }], index => {
      if (index === 0) h.eventBus.emit('todo_update', { todos: openTodos })
    })

    const result = await query(h.options)

    expect(result.reason).toBe('completed')
    expect(result.finalText).toBe('All done.')
    expect(subtypes(h.resultEvents())).toEqual(['success'])
    expect(h.todoUpdates).toEqual([openTodos])
  })

  it('numbers steps from zero and runs post-turn for each', async () => {
    const h = createQueryHarness()
    h.scriptSteps([toolStep('Read'), toolStep('Read'), { text: 'Done.' }])

    await query(h.options)

    expect(h.deps.runStep.mock.calls.map(([args]) => args.step)).toEqual([
      0, 1, 2,
    ])
    expect(h.deps.postTurn.mock.calls.map(([args]) => args.step)).toEqual([
      0, 1, 2,
    ])
  })
})

describe('query loop: hooks', () => {
  const hookResult = (
    hookName: string,
    overrides: Partial<AggregatedHookResult> = {},
  ): AggregatedHookResult => ({
    hookName,
    blockingErrors: [],
    additionalContexts: [],
    outputs: [],
    preventContinuation: false,
    systemMessages: [],
    ...overrides,
  })

  /** Hooks whose Stop answers come from a list, one per time the model ends. */
  function stopHooks(answers: Array<Partial<AggregatedHookResult>>) {
    const seenActive: boolean[] = []
    const hooks: HookRunner = {
      has: event => event === 'Stop',
      preToolUse: async () => hookResult('PreToolUse'),
      postToolUse: async () => hookResult('PostToolUse'),
      userPromptSubmit: async () => hookResult('UserPromptSubmit'),
      stop: async stopHookActive => {
        seenActive.push(stopHookActive)
        return hookResult('Stop', answers[seenActive.length - 1])
      },
    }
    return { hooks, seenActive }
  }

  const blocking = (text: string): Partial<AggregatedHookResult> => ({
    blockingErrors: [{ blockingError: text, command: 'check' }],
  })

  describe('consecutive Stop blocks', () => {
    const env = 'CLAUDE_CODE_STOP_HOOK_BLOCK_CAP'
    const block = blocking('try again')
    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('accepts finite numeric prefixes and truncates toward zero', () => {
      const values = [
        '',
        'abc',
        'Infinity',
        '1e1',
        '2abc',
        '2.9',
        '0.5',
        '-1.9',
      ]
      expect(values.map(value => stopHookBlockCap(value))).toEqual([
        8, 8, 8, 10, 2, 2, 0, -1,
      ])
    })

    it('warns on the ninth block by default and keeps the last answer', async () => {
      vi.stubEnv(env, undefined)
      const { hooks, seenActive } = stopHooks(Array(9).fill(block))
      const h = createQueryHarness({ hooks })
      h.scriptSteps(
        Array.from({ length: 9 }, (_, i) => ({ text: `A${i + 1}` })),
      )

      const result = await query(h.options)

      expect(result.terminal).toEqual({ reason: 'completed' })
      expect(result.finalText).toBe('A9')
      expect(result.messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: [{ type: 'text', text: 'A9' }],
      })
      expect(result.transitions).toEqual(
        Array(8).fill({ reason: 'stop_hook_blocking' }),
      )
      expect(seenActive).toEqual([false, ...Array(8).fill(true)])
      expect(h.deps.runStep).toHaveBeenCalledTimes(9)
      expect(h.deps.forceFinalAnswerOnMaxSteps).not.toHaveBeenCalled()
      expect(h.events.filter(e => e.subtype === 'notice')).toMatchObject([
        {
          notice: {
            kind: 'stop_hook_block_cap',
            count: 9,
            message: expect.stringMatching(
              /9 consecutive times.*stop_hook_active.*CLAUDE_CODE_STOP_HOOK_BLOCK_CAP/,
            ),
          },
        },
      ])
      expect(subtypes(h.resultEvents())).toEqual(['success'])
    })

    it('counts rounds per query, not individual errors or recovery requests', async () => {
      vi.stubEnv(env, '1')
      for (let i = 0; i < 2; i++) {
        const { hooks } = stopHooks([
          {
            blockingErrors: ['a', 'b'].map(blockingError => ({
              blockingError,
              command: 'check',
            })),
          },
          block,
        ])
        const h = createQueryHarness({ hooks })
        h.scriptSteps([
          { text: 'First' },
          { missingToolCall: true },
          { text: 'Last' },
        ])
        const notices = []
        for await (const event of queryEvents(h.options)) {
          if (event.type === 'notice') notices.push(event.notice)
        }
        expect(h.deps.runStep).toHaveBeenCalledTimes(3)
        expect(notices).toMatchObject([
          { kind: 'stop_hook_block_cap', count: 2 },
        ])
      }
    })

    it('resets after a tool round without clearing stop_hook_active', async () => {
      vi.stubEnv(env, '1')
      const { hooks, seenActive } = stopHooks([block, block, block])
      const h = createQueryHarness({ hooks })
      h.scriptSteps([
        { text: 'First' },
        toolStep('Read'),
        { text: 'Second' },
        { text: 'Last' },
      ])
      const result = await query(h.options)
      expect(result.finalText).toBe('Last')
      expect(seenActive).toEqual([false, true, true])
      expect(h.events.filter(e => e.subtype === 'notice')).toMatchObject([
        { notice: { kind: 'stop_hook_block_cap', count: 2 } },
      ])
    })

    it.each(['0', '-1', '1'])(
      'keeps maxSteps in force with cap %s',
      async cap => {
        vi.stubEnv(env, cap)
        const maxSteps = cap === '1' ? 2 : 10
        const { hooks } = stopHooks(Array(maxSteps).fill(block))
        const h = createQueryHarness({ hooks, maxSteps })
        h.scriptSteps(Array(maxSteps).fill({ text: 'Answer' }))
        h.deps.forceFinalAnswerOnMaxSteps.mockResolvedValue('Summary')
        const result = await query(h.options)
        expect(result.reason).toBe('max_steps')
        expect(result.finalText).toBe('Summary')
        expect(h.deps.runStep).toHaveBeenCalledTimes(maxSteps)
        expect(h.deps.forceFinalAnswerOnMaxSteps).toHaveBeenCalledOnce()
        expect(h.events.some(e => e.subtype === 'notice')).toBe(false)
      },
    )
  })

  it('stops after two empty replies without returning an earlier turn or running Stop twice', async () => {
    const { hooks, seenActive } = stopHooks([{}])
    const h = createQueryHarness({
      expectVisibleResponse: true,
      hooks,
      maxSteps: 1,
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: [{ type: 'text', text: 'Old answer' }] },
        { role: 'user', content: 'second' },
      ],
    })
    h.scriptSteps([{ emptyResponse: true }, { emptyResponse: true, text: ' ' }])
    const result = await query(h.options)

    expect(result.terminal.reason).toBe('completed')
    expect(result.finalText).toBe('')
    expect(result.transitions).toEqual([{ reason: 'empty_response_retry' }])
    expect(seenActive).toEqual([false])
    expect(h.deps.runStep).toHaveBeenCalledTimes(2)
    expect(h.resultEvents()).toHaveLength(1)
  })

  it('does not nudge a caller that accepts an empty response', async () => {
    const h = createQueryHarness()
    h.scriptSteps([{ emptyResponse: true }])
    const result = await query(h.options)
    expect(result.transitions).toEqual([])
    expect(result.reason).toBe('completed')
  })

  it('preserves the continuation and its raised token cap across an empty response', async () => {
    const h = createQueryHarness({
      expectVisibleResponse: true,
      provider: { maxOutputTokenCap: () => 128_000 },
      compaction: { maxOutputTokens: 16_384 } as CompactionConfig,
    })
    h.scriptSteps([
      { text: 'Hel', truncated: true },
      { emptyResponse: true },
      { text: 'lo' },
    ])
    const result = await query(h.options)
    expect(result.finalText).toBe('Hello')
    expect(
      h.deps.runStep.mock.calls.map(([a]) => a.maxOutputTokensOverride),
    ).toEqual([undefined, 65_536, 65_536])
  })

  it('keeps the empty reply budget separate from missing calls and Stop hook feedback', async () => {
    const { hooks, seenActive } = stopHooks([blocking('check it'), {}])
    const h = createQueryHarness({ hooks, expectVisibleResponse: true })
    h.scriptSteps([
      { emptyResponse: true },
      { missingToolCall: true },
      { text: 'Answer' },
      { emptyResponse: true },
    ])
    const result = await query(h.options)
    expect(result.transitions).toEqual([
      { reason: 'empty_response_retry' },
      { reason: 'malformed_tool_use_retry' },
      { reason: 'stop_hook_blocking' },
    ])
    expect(seenActive).toEqual([false, true])
    expect(result.finalText).toBe('Answer')
  })

  it('reports repeated missing tool calls once without invoking Stop or spending another step', async () => {
    const { hooks, seenActive } = stopHooks([{}])
    const checkpoints: number[] = []
    const h = createQueryHarness({
      hooks,
      maxSteps: 1,
      onStepCommitted: messages => {
        checkpoints.push(messages.length)
      },
    })
    h.scriptSteps(Array(3).fill({ missingToolCall: true }))

    const result = await query(h.options)

    expect(result.reason).toBe('error')
    expect(result.terminal.reason).toBe('model_error')
    expect(result.transitions).toEqual([
      { reason: 'malformed_tool_use_retry' },
      { reason: 'malformed_tool_use_retry' },
    ])
    expect(h.deps.runStep.mock.calls.map(([a]) => a.step)).toEqual([0, 0, 0])
    expect(h.deps.forceFinalAnswerOnMaxSteps).not.toHaveBeenCalled()
    expect(seenActive).toEqual([])
    expect(checkpoints).toEqual([2, 3, 3])
    expect(result.finalText).toBe('')
    const reminder = {
      role: 'user',
      isMeta: true,
      uuid: expect.any(String),
      content: expect.stringContaining('<system-reminder>'),
    }
    expect(result.messages.slice(1)).toMatchObject([
      reminder,
      reminder,
      {
        attachment: { type: 'turn_error', message: h.resultEvents()[0]!.error },
      },
    ])
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({
        subtype: 'error',
        error: expect.stringContaining('2 retries'),
      }),
    ])
  })

  it('does not replenish missing-call retries on an empty reply or output truncation', async () => {
    const h = createQueryHarness({ expectVisibleResponse: true })
    h.scriptSteps([
      { missingToolCall: true },
      { emptyResponse: true },
      { missingToolCall: true },
      { text: 'Partial', truncated: true },
      { missingToolCall: true },
    ])
    const result = await query(h.options)
    expect(result.terminal.reason).toBe('model_error')
    expect(result.finalText).toBe('Partial')
    expect(result.transitions).toEqual([
      { reason: 'malformed_tool_use_retry' },
      { reason: 'empty_response_retry' },
      { reason: 'malformed_tool_use_retry' },
      { reason: 'max_output_tokens_recovery', attempt: 1 },
    ])
  })

  it('keeps Stop feedback active through output recovery and a missing tool call', async () => {
    const { hooks, seenActive } = stopHooks([blocking('add a test'), {}])
    const h = createQueryHarness({ hooks, maxSteps: 3 })
    h.scriptSteps([
      { text: 'Done.' },
      { text: 'Adding', truncated: true },
      { missingToolCall: true },
      { text: 'Added a test.' },
    ])

    const result = await query(h.options)

    expect(result.terminal.reason).toBe('completed')
    expect(result.transitions).toEqual([
      { reason: 'stop_hook_blocking' },
      { reason: 'max_output_tokens_recovery', attempt: 1 },
      { reason: 'malformed_tool_use_retry' },
    ])
    expect(seenActive).toEqual([false, true])
  })

  it('ends the turn when the Stop hook has no objection', async () => {
    const { hooks, seenActive } = stopHooks([{}])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([{ text: 'Done.' }])

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(seenActive).toEqual([false])
    expect(h.deps.runStep).toHaveBeenCalledTimes(1)
  })

  it('sends the model back to work with the Stop hook feedback', async () => {
    const { hooks, seenActive } = stopHooks([
      blocking('[check]: tests are failing'),
      {},
    ])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([{ text: 'Done.' }, { text: 'Fixed the tests.' }])

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(result.transitions).toEqual([{ reason: 'stop_hook_blocking' }])
    expect(result.messages.at(-2)).toMatchObject({
      role: 'user',
      isMeta: true,
      content: 'Stop hook feedback:\n[check]: tests are failing',
    })
    expect(result.finalText).toBe('Fixed the tests.')
    // The second run of the hook is told it already sent the model back.
    expect(seenActive).toEqual([false, true])
    expect(h.resultEvents()).toHaveLength(1)
  })

  it('keeps telling the Stop hook it is active through the tool steps that follow its feedback', async () => {
    const { hooks, seenActive } = stopHooks([blocking('add a test'), {}, {}])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([
      { text: 'Done.' },
      toolStep('Write'),
      { text: 'Added a test.' },
    ])

    const result = await query(h.options)

    expect(result.transitions).toEqual([
      { reason: 'stop_hook_blocking' },
      { reason: 'next_turn' },
    ])
    // The tool step is still the model answering the hook's feedback.
    expect(seenActive).toEqual([false, true])
  })

  it('does not run the Stop hook after a step that called tools', async () => {
    const { hooks, seenActive } = stopHooks([{}])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }])

    await query(h.options)

    expect(seenActive).toEqual([false])
  })

  it('ends the turn with the reason when the Stop hook says stop', async () => {
    const { hooks } = stopHooks([
      { preventContinuation: true, stopReason: 'Budget used up' },
    ])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([{ text: 'Done.' }])

    const result = await query(h.options)

    expect(result.terminal).toEqual({
      reason: 'stop_hook_prevented',
      notice: 'Stopped by hook: Budget used up',
    })
    expect(result.reason).toBe('completed')
    expect(result.messages.at(-1)).toMatchObject({
      type: 'attachment',
      attachment: {
        type: 'hook_stopped_continuation',
        hookName: 'Stop',
        message: 'Budget used up',
      },
    })
    // The user is told why, then the turn ends once and successfully.
    expect(JSON.stringify(h.events)).toContain(
      'Stopped by hook: Budget used up',
    )
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({ subtype: 'success', reason: 'done' }),
    ])
  })

  it('stopping wins over feedback when a Stop hook gives both', async () => {
    const { hooks } = stopHooks([
      { ...blocking('keep going'), preventContinuation: true },
    ])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([{ text: 'Done.' }])

    const result = await query(h.options)

    expect(result.terminal.reason).toBe('stop_hook_prevented')
    expect(h.deps.runStep).toHaveBeenCalledTimes(1)
  })

  it('treats an abort during the Stop hook as an abort', async () => {
    const controller = new AbortController()
    const hooks: HookRunner = {
      ...stopHooks([]).hooks,
      stop: async () => {
        controller.abort()
        return hookResult('Stop', blocking('keep going'))
      },
    }
    const h = createQueryHarness({ hooks, abortSignal: controller.signal })
    h.scriptSteps([{ text: 'Done.' }])

    const result = await query(h.options)

    expect(result.reason).toBe('aborted')
    expect(h.deps.runStep).toHaveBeenCalledTimes(1)
  })

  it('ends the turn after a step in which a tool hook said stop', async () => {
    const { hooks, seenActive } = stopHooks([{}])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([{ ...toolStep('Bash'), hookStopped: 'Too many edits' }])

    const result = await query(h.options)

    expect(result.terminal).toEqual({
      reason: 'hook_stopped',
      notice: 'Stopped by hook: Too many edits',
    })
    expect(result.reason).toBe('completed')
    expect(h.deps.runStep).toHaveBeenCalledTimes(1)
    // The step is committed like any other before the turn ends.
    expect(h.deps.postTurn).toHaveBeenCalledTimes(1)
    expect(seenActive).toEqual([])
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({ subtype: 'success', reason: 'done' }),
    ])
  })

  it('hands the hooks to every step', async () => {
    const { hooks } = stopHooks([{}])
    const h = createQueryHarness({ hooks })
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }])

    await query(h.options)

    for (const [args] of h.deps.runStep.mock.calls) {
      expect(args.hooks).toBe(hooks)
    }
  })
})

describe('query loop: tool use summaries', () => {
  const summarizer = {
    provider: { defaultModelId: () => 'small-model' } as IProvider,
    model: 'small-model',
  }

  const readStep = (id: string, file: string): StepScript => ({
    text: `Reading ${file}`,
    toolCalls: [
      { toolCallId: id, toolName: 'Read', input: { file_path: file } },
    ],
    toolResults: [
      { toolCallId: id, toolName: 'Read', result: `contents of ${file}` },
    ],
  })

  const summaryEvents = (events: Array<Record<string, unknown>>) =>
    events.filter(event => event.subtype === 'tool_use_summary')

  const summaryAttachments = (messages: unknown[]) =>
    (messages as AttachmentMessage[])
      .filter(message => message.attachment?.type === 'tool_use_summary')
      .map(message => message.attachment)

  it('labels each batch of tool calls and reports it before the turn ends', async () => {
    const h = createQueryHarness({ toolUseSummary: summarizer })
    h.deps.generateToolUseSummary.mockImplementation(
      async ({ tools }) =>
        `Read ${(tools[0]!.input as { file_path: string }).file_path}`,
    )
    h.scriptSteps([
      readStep('call-1', 'a.ts'),
      readStep('call-2', 'b.ts'),
      { text: 'Done.' },
    ])

    const result = await query(h.options)

    expect(h.deps.generateToolUseSummary).toHaveBeenCalledTimes(2)
    expect(h.deps.generateToolUseSummary.mock.calls[0]![0]).toMatchObject({
      tools: [
        {
          name: 'Read',
          input: { file_path: 'a.ts' },
          output: 'contents of a.ts',
        },
      ],
      provider: summarizer.provider,
      model: 'small-model',
      lastAssistantText: 'Reading a.ts',
    })
    expect(summaryEvents(h.events)).toMatchObject([
      { summary: 'Read a.ts', preceding_tool_use_ids: ['call-1'] },
      { summary: 'Read b.ts', preceding_tool_use_ids: ['call-2'] },
    ])
    // Kept for reloads, in the same order.
    expect(summaryAttachments(result.messages)).toEqual([
      {
        type: 'tool_use_summary',
        summary: 'Read a.ts',
        precedingToolUseIds: ['call-1'],
      },
      {
        type: 'tool_use_summary',
        summary: 'Read b.ts',
        precedingToolUseIds: ['call-2'],
      },
    ])
    // Nothing follows the result event.
    expect(h.events.at(-1)).toMatchObject({ type: 'result' })
  })

  it('does not hold the next request back while the label is written', async () => {
    const h = createQueryHarness({ toolUseSummary: summarizer })
    let finishLabel!: (label: string) => void
    h.deps.generateToolUseSummary.mockImplementation(
      () => new Promise<string | null>(resolve => (finishLabel = resolve)),
    )
    h.scriptSteps([readStep('call-1', 'a.ts'), { text: 'Done.' }], index => {
      if (index === 1) {
        // The second request is already running; the label arrives now.
        expect(summaryEvents(h.events)).toEqual([])
        finishLabel('Read a.ts')
      }
    })

    await query(h.options)

    expect(summaryEvents(h.events)).toMatchObject([{ summary: 'Read a.ts' }])
  })

  it('covers every call of a batch with one label', async () => {
    const h = createQueryHarness({ toolUseSummary: summarizer })
    h.deps.generateToolUseSummary.mockResolvedValue('Read two files')
    h.scriptSteps([
      {
        toolCalls: [
          ...readStep('call-1', 'a.ts').toolCalls!,
          ...readStep('call-2', 'b.ts').toolCalls!,
        ],
      },
      { text: 'Done.' },
    ])

    await query(h.options)

    expect(summaryEvents(h.events)).toMatchObject([
      {
        summary: 'Read two files',
        preceding_tool_use_ids: ['call-1', 'call-2'],
      },
    ])
  })

  it('writes no labels unless a summary model is given', async () => {
    const h = createQueryHarness()
    h.scriptSteps([readStep('call-1', 'a.ts'), { text: 'Done.' }])

    const result = await query(h.options)

    expect(h.deps.generateToolUseSummary).not.toHaveBeenCalled()
    expect(summaryEvents(h.events)).toEqual([])
    expect(summaryAttachments(result.messages)).toEqual([])
  })

  it.each([
    ['has nothing to say', async () => null],
    [
      'fails',
      async () => {
        throw new Error('small model unavailable')
      },
    ],
  ] as Array<[string, () => Promise<string | null>]>)(
    'carries on without a label when the summary model %s',
    async (_name, answer) => {
      const h = createQueryHarness({ toolUseSummary: summarizer })
      h.deps.generateToolUseSummary.mockImplementation(answer)
      h.scriptSteps([readStep('call-1', 'a.ts'), { text: 'Done.' }])

      const result = await query(h.options)

      expect(result.terminal).toEqual({ reason: 'completed' })
      expect(result.finalText).toBe('Done.')
      expect(summaryEvents(h.events)).toEqual([])
      expect(summaryAttachments(result.messages)).toEqual([])
    },
  )

  it('drops the label of a batch when the next step is aborted', async () => {
    const controller = new AbortController()
    const h = createQueryHarness({
      toolUseSummary: summarizer,
      abortSignal: controller.signal,
    })
    h.deps.generateToolUseSummary.mockResolvedValue('Read a.ts')
    h.scriptSteps([
      readStep('call-1', 'a.ts'),
      { aborted: true, abortPhase: 'streaming' },
    ])

    const result = await query(h.options)

    expect(result.reason).toBe('aborted')
    expect(summaryEvents(h.events)).toEqual([])
  })
})

describe('query loop: queued commands', () => {
  const SESSION = 'queue-loop-session'
  const mainThread = {
    sessionId: SESSION,
    toolUseContext: {
      cwd: '/workspace',
      session: { id: SESSION, todos: [] },
      readFileState: new Map(),
      options: { tools: {} },
    },
  } as unknown as Parameters<typeof createQueryHarness>[0]

  const queuedAttachments = (messages: unknown[]) =>
    (messages as AttachmentMessage[])
      .filter(message => message.attachment?.type === 'queued_command')
      .map(message => message.attachment)

  const queuedEvents = (events: Array<Record<string, unknown>>) =>
    events.filter(event => event.subtype === 'queued_command')

  afterEach(() => {
    resetCommandQueue()
  })

  it('hands a message sent during the turn to the model after the tool round', async () => {
    const h = createQueryHarness(mainThread)
    const seenByStep: number[] = []
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], (index, args) => {
      seenByStep.push(queuedAttachments(args.messages).length)
      if (index === 0) {
        enqueue(SESSION, { value: 'also fix b.ts', mode: 'prompt', uuid: 'q1' })
      }
    })

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    // Not there for the first request, there for the second.
    expect(seenByStep).toEqual([0, 1])
    expect(queuedAttachments(result.messages)).toEqual([
      {
        type: 'queued_command',
        prompt: 'also fix b.ts',
        source_uuid: 'q1',
        commandMode: 'prompt',
      },
    ])
    // With the id the message has in the conversation, to rewind to.
    const saved = (result.messages as AttachmentMessage[]).find(
      message => message.attachment?.type === 'queued_command',
    )!
    expect(saved.uuid).toBeTruthy()
    expect(queuedEvents(h.events)).toMatchObject([
      {
        prompt: 'also fix b.ts',
        command_mode: 'prompt',
        command_uuid: 'q1',
        message_uuid: saved.uuid,
      },
    ])
    expect(getCommandQueue(SESSION)).toEqual([])
  })

  it('only acknowledges prompts with a normal follow-up step, never a forced report', async () => {
    const h = createQueryHarness({ ...mainThread, maxSteps: 2 })
    const first = vi.fn()
    const last = vi.fn()
    h.scriptSteps([toolStep('Read'), toolStep('Edit')], index => {
      enqueue(SESSION, {
        mode: 'prompt',
        uuid: `q${index}`,
        value: index === 0 ? 'edit a.ts' : 'also edit b.ts',
        onConsumed: index === 0 ? first : last,
      })
    })
    h.deps.forceFinalAnswerOnMaxSteps.mockResolvedValue('Summary so far.')
    const result = await query(h.options)

    expect(result.reason).toBe('max_steps')
    expect(first).toHaveBeenCalledOnce()
    expect(last).not.toHaveBeenCalled()
    expect(queuedAttachments(result.messages)).toMatchObject([
      { source_uuid: 'q0' },
    ])
    expect(queuedEvents(h.events)).toMatchObject([{ command_uuid: 'q0' }])
    expect(getCommandQueue(SESSION)).toMatchObject([
      { uuid: 'q1', value: 'also edit b.ts' },
    ])
  })

  it('leaves a message in the queue when the turn ends without another tool round', async () => {
    const h = createQueryHarness(mainThread)
    h.scriptSteps([{ text: 'Done.' }], () => {
      enqueue(SESSION, { value: 'one more thing', mode: 'prompt', uuid: 'q1' })
    })

    const result = await query(h.options)

    expect(result.terminal).toEqual({ reason: 'completed' })
    expect(queuedAttachments(result.messages)).toEqual([])
    expect(queuedEvents(h.events)).toEqual([])
    expect(getCommandQueue(SESSION).map(c => c.uuid)).toEqual(['q1'])
  })

  it('keeps task notifications for after the turn', async () => {
    setBetweenTurnProcessing(true)
    const h = createQueryHarness(mainThread)
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], index => {
      if (index === 0) {
        enqueuePendingNotification(SESSION, {
          value: '<task-notification>done</task-notification>',
          mode: 'task-notification',
        })
        enqueuePendingNotification(SESSION, {
          value: '<task-notification>stalled</task-notification>',
          mode: 'task-notification',
          priority: 'next',
        })
      }
    })

    const result = await query(h.options)

    // Only the one marked for the next round interrupts the turn.
    expect(queuedAttachments(result.messages)).toMatchObject([
      {
        prompt: '<task-notification>stalled</task-notification>',
        commandMode: 'task-notification',
      },
    ])
    expect(getCommandQueue(SESSION).map(c => c.value)).toEqual([
      '<task-notification>done</task-notification>',
    ])
  })

  it('hands task notifications over mid-turn on a host that has no queue processor', async () => {
    const h = createQueryHarness(mainThread)
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], index => {
      if (index === 0) {
        enqueuePendingNotification(SESSION, {
          value: '<task-notification>done</task-notification>',
          mode: 'task-notification',
        })
      }
    })

    const result = await query(h.options)

    expect(queuedAttachments(result.messages)).toMatchObject([
      { prompt: '<task-notification>done</task-notification>' },
    ])
    expect(getCommandQueue(SESSION)).toEqual([])
  })

  it('leaves slash commands for a turn of their own', async () => {
    const h = createQueryHarness(mainThread)
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], index => {
      if (index === 0) enqueue(SESSION, { value: '/compact', mode: 'prompt' })
    })

    const result = await query(h.options)

    expect(queuedAttachments(result.messages)).toEqual([])
    expect(getCommandQueue(SESSION)).toHaveLength(1)
  })

  it('gives a subagent only what is addressed to it, without telling the client', async () => {
    const h = createQueryHarness({ sessionId: SESSION, agentId: 'agent-1' })
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], index => {
      if (index === 0) {
        enqueue(SESSION, { value: 'for the user turn', mode: 'prompt' })
        enqueue(SESSION, {
          value: 'narrow the search to src/',
          mode: 'prompt',
          agentId: 'agent-1',
          isMeta: true,
          origin: { kind: 'coordinator' },
        })
        enqueue(SESSION, {
          value: 'for someone else',
          mode: 'prompt',
          agentId: 'agent-2',
        })
      }
    })

    const result = await query(h.options)

    expect(queuedAttachments(result.messages)).toEqual([
      {
        type: 'queued_command',
        prompt: 'narrow the search to src/',
        commandMode: 'prompt',
        origin: { kind: 'coordinator' },
        isMeta: true,
      },
    ])
    expect(queuedEvents(h.events)).toEqual([])
    expect(getCommandQueue(SESSION).map(c => c.value)).toEqual([
      'for the user turn',
      'for someone else',
    ])
  })

  it('does not touch the queue from a loop that is neither the main agent nor a subagent', async () => {
    const h = createQueryHarness({ sessionId: SESSION })
    h.scriptSteps([toolStep('Read'), { text: 'Done.' }], index => {
      if (index === 0) enqueue(SESSION, { value: 'hello', mode: 'prompt' })
    })

    const result = await query(h.options)

    expect(queuedAttachments(result.messages)).toEqual([])
    expect(getCommandQueue(SESSION)).toHaveLength(1)
  })
})
