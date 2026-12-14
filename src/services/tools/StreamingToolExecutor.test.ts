import { tool } from 'ai'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import type { ToolUseContext } from '../../core/agent/tool-use-context.js'
import {
  answerQuestion,
  rejectQuestion,
} from '../../core/brokers/question-broker.js'
import type { CanUseToolFn } from '../../utils/permissions/can-use-tool.js'
import { instantiateTool } from '../../core/tool-definition.js'
import type { HookRunner } from '../../core/hooks/hooks.js'
import type { AggregatedHookResult } from '../../core/hooks/types.js'
import type {
  AnyTool,
  AttachmentMessage,
  ToolContext,
  ToolDefinition,
} from '../../core/types.js'
import { noopWireEmitter, WireEmitter } from '../../core/wire-emitter.js'
import { definition as ask } from '../../tools/AskUserQuestionTool/AskUserQuestionTool.js'
import { definition as bash } from '../../tools/BashTool/BashTool.js'
import { definition as exitPlan } from '../../tools/ExitPlanModeTool/ExitPlanModeTool.js'
import { StreamingToolExecutor } from './StreamingToolExecutor.js'
import type { ExecutedToolResult } from './tool_execution.js'

function setup(
  deferredTools: Record<string, AnyTool> = {},
  overrides: Partial<ToolUseContext> = {},
) {
  const execute = vi.fn(async ({ command }: { command: string }) => {
    return `ran ${command}`
  })
  const tools = {
    Bash: tool({
      description: 'Run a command',
      inputSchema: z.object({ command: z.string() }),
      execute,
    }),
  } as unknown as Record<string, AnyTool>
  const events: Array<Record<string, unknown>> = []
  const wire = new WireEmitter(
    {
      emit(message) {
        events.push(message as unknown as Record<string, unknown>)
      },
    },
    'test-session',
  )
  const canUseTool = vi.fn<CanUseToolFn>(() => ({ behavior: 'allow' }))
  const ctx: ToolUseContext = {
    tools,
    wire,
    getDeferredTool: name => deferredTools[name],
    abortController: new AbortController(),
    concurrencyPolicy: () => false,
    ...overrides,
  }
  const executor = new StreamingToolExecutor(canUseTool, ctx)
  const settle = async (): Promise<ExecutedToolResult[]> => {
    const results: ExecutedToolResult[] = []
    for await (const result of executor.getRemainingResults()) {
      results.push(result)
    }
    return results
  }
  const toolResultEvents = () =>
    events.filter(event => event.type === 'tool_result')
  return { executor, ctx, tools, execute, canUseTool, settle, toolResultEvents }
}

const emptyHookResult = (hookName: string): AggregatedHookResult => ({
  hookName,
  blockingErrors: [],
  additionalContexts: [],
  outputs: [],
  preventContinuation: false,
  systemMessages: [],
})

describe('StreamingToolExecutor same-response dialogs', () => {
  const question = {
    toolCallId: 'ask',
    toolName: ask.name,
    input: {
      questions: [
        {
          question: 'Which?',
          header: 'Choice',
          options: [
            { label: 'A', description: 'First' },
            { label: 'B', description: 'Second' },
          ],
        },
      ],
    },
  }
  const plan = { toolCallId: 'exit', toolName: exitPlan.name, input: {} }
  const shell = {
    toolCallId: 'shell',
    toolName: 'Bash',
    input: { command: 'npm test' },
  }

  function dialogs(mode: 'agent' | 'plan' = 'plan') {
    let show!: (id: string) => void
    const shown = new Promise<string>(resolve => {
      show = resolve
    })
    const askUserQuestion = vi.fn(show)
    const showPlan = vi.fn(async () => 'Plan shown')
    const context = {
      wire: { askUserQuestion },
      session: { permissionMode: { mode } },
      cwd: '/repo',
    } as unknown as ToolContext
    const hooks: HookRunner = {
      has: () => true,
      preToolUse: vi.fn(async () => emptyHookResult('PreToolUse')),
      postToolUse: vi.fn(async () => emptyHookResult('PostToolUse')),
      userPromptSubmit: async () => emptyHookResult('UserPromptSubmit'),
      stop: async () => emptyHookResult('Stop'),
    }
    const h = setup(
      { [ask.name]: instantiateTool(ask, '/repo', context) },
      {
        hooks,
        getDefinition: name => [ask, exitPlan].find(def => def.name === name),
        concurrencyPolicy: name => name === 'Read',
      },
    )
    // Keep the real plan validation but avoid reading a plan from disk.
    h.tools[exitPlan.name] = Object.assign(
      instantiateTool(exitPlan, '/repo', context),
      { execute: showPlan },
    )
    h.tools.Read = h.tools.Bash
    return { ...h, hooks, shown, askUserQuestion, showPlan }
  }

  it.each(['answered', 'cancelled', 'timeout'])(
    'skips queued and late calls exactly once when the question is %s',
    async outcome => {
      vi.useFakeTimers()
      try {
        const h = dialogs()
        h.executor.addTool(question)
        h.executor.addTool(shell)
        h.executor.addTool(plan)
        const id = await h.shown
        if (outcome === 'answered') {
          expect(answerQuestion(id, { answers: { 'Which?': 'B' } })).toBe(true)
        } else if (outcome === 'cancelled') {
          expect(rejectQuestion(id, new Error('cancelled'))).toBe(true)
        } else {
          await vi.advanceTimersByTimeAsync(5 * 60 * 1000)
        }
        const results = await h.settle()
        h.executor.addTool({ toolCallId: 'late', toolName: 'Read', input: {} })
        results.push(...(await h.settle()))
        expect(results[0]).toMatchObject({
          toolCallId: 'ask',
          toolUseResult: { answered: outcome === 'answered' },
        })
        const skipped = ['shell', 'exit', 'late']
        expect(results.slice(1)).toEqual(
          skipped.map(toolCallId =>
            expect.objectContaining({
              toolCallId,
              result: expect.stringContaining('Tool call skipped'),
              isError: true,
            }),
          ),
        )
        expect(h.toolResultEvents().map(e => e.tool_use_id)).toEqual([
          'ask',
          ...skipped,
        ])
        expect(h.execute).not.toHaveBeenCalled()
        expect(h.showPlan).not.toHaveBeenCalled()
        expect(h.hooks.preToolUse).toHaveBeenCalledTimes(1)
        expect(h.hooks.postToolUse).toHaveBeenCalledTimes(1)
        expect(h.canUseTool).toHaveBeenCalledTimes(1)

        const next = new StreamingToolExecutor(h.canUseTool, h.ctx)
        next.addTool(plan)
        expect((await next.getRemainingResults().next()).value).toMatchObject({
          toolCallId: 'exit',
          result: 'Plan shown',
        })
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('honors a queued plan before a question, without pausing other calls', async () => {
    const h = dialogs()
    h.executor.addTool(shell)
    h.executor.addTool(plan)
    h.executor.addTool(question)
    h.executor.addTool({ ...shell, toolCallId: 'later' })
    expect(await h.settle()).toMatchObject([
      { toolCallId: 'shell' },
      { toolCallId: 'exit', result: 'Plan shown' },
      {
        toolCallId: 'ask',
        isError: true,
        result: expect.stringContaining('same message as ExitPlanMode'),
      },
      { toolCallId: 'later', result: 'ran npm test' },
    ])
    expect(h.askUserQuestion).not.toHaveBeenCalled()
    expect(h.hooks.preToolUse).toHaveBeenCalledTimes(3)
    expect(h.canUseTool).toHaveBeenCalledTimes(3)
  })

  it('does not pause for a registered but unavailable question tool', async () => {
    const h = setup(
      {},
      { getDefinition: name => (name === ask.name ? ask : undefined) },
    )
    h.executor.addTool(question)
    h.executor.addTool(shell)
    expect(await h.settle()).toMatchObject([
      { toolCallId: 'ask', result: expect.stringContaining('Unknown tool') },
      { toolCallId: 'shell', result: 'ran npm test' },
    ])
  })

  it.each([
    ['plan', 'same message as AskUserQuestion'],
    ['agent', 'only available in plan mode'],
  ] as const)(
    'retains validation precedence after an invalid question in %s mode',
    async (mode, error) => {
      const h = dialogs(mode)
      h.executor.addTool({ ...question, input: {}, unvalidated: true })
      expect(await h.settle()).toMatchObject([
        {
          isError: true,
          result: expect.stringContaining('`questions` is missing'),
        },
      ])
      h.executor.addTool(plan)
      h.executor.addTool(shell)
      expect(await h.settle()).toMatchObject([
        { isError: true, result: expect.stringContaining(error) },
        { toolCallId: 'shell', result: 'ran npm test' },
      ])
      expect(h.askUserQuestion).not.toHaveBeenCalled()
      expect(h.showPlan).not.toHaveBeenCalled()
      expect(h.hooks.preToolUse).toHaveBeenCalledTimes(1)
      expect(h.canUseTool).toHaveBeenCalledTimes(1)
    },
  )
})

describe('StreamingToolExecutor Bash failure isolation', () => {
  const shell = {
    toolCallId: 'shell',
    toolName: 'Bash',
    input: { command: 'npm test' },
  }
  const read = { toolCallId: 'read', toolName: 'Read', input: {} }

  it.each([
    ['timeout', true, true],
    ['spawnError', true, true],
    ['timeout', undefined, false],
    ['failure', undefined, true],
  ] as const)(
    'handles %s with isolation=%s (queued Read runs=%s)',
    async (outcome, isolateToolFailures, runs) => {
      const exec = vi.fn(async () => {
        if (outcome === 'spawnError') throw new Error('spawn failed')
        return {
          code: 7,
          stdout: '',
          stderr: '',
          timedOut: outcome === 'timeout',
        }
      })
      const h = setup(
        {},
        {
          isolateToolFailures,
          getDefinition: name => (name === 'Bash' ? bash : undefined),
        },
      )
      h.tools.Bash = instantiateTool(bash, '/repo', {
        wire: noopWireEmitter,
        execution: { exec },
      } as unknown as ToolContext)
      const execute = vi.fn(async () => 'file contents')
      h.tools.Read = { execute } as unknown as AnyTool
      h.executor.addTool(shell)
      h.executor.addTool(read)

      const results = await h.settle()
      expect(exec).toHaveBeenCalledTimes(1)
      expect(results[0]?.toolUseResult).toMatchObject({ outcome })
      expect(!!results[0]?.isError).toBe(outcome !== 'failure')
      expect(execute).toHaveBeenCalledTimes(runs ? 1 : 0)
      expect(results[1]?.result).toContain(
        runs ? 'file contents' : 'Cancelled: parallel tool call',
      )
      expect(h.toolResultEvents().map(e => e.tool_use_id)).toEqual([
        'shell',
        'read',
      ])
    },
  )

  it('keeps an in-flight Read alive after a concurrent Bash error', async () => {
    const h = setup(
      {},
      { isolateToolFailures: true, concurrencyPolicy: () => true },
    )
    let finishRead!: (value: string) => void
    const pending = new Promise<string>(resolve => {
      finishRead = resolve
    })
    const execute = vi.fn(
      (_input: unknown, _opts: { abortSignal: AbortSignal }) => pending,
    )
    h.tools.Read = { execute } as unknown as AnyTool
    h.execute.mockRejectedValueOnce(new Error('spawn failed'))
    h.executor.addTool(read)
    h.executor.addTool(shell)
    const stream = h.executor.getRemainingResults()
    expect((await stream.next()).value).toMatchObject({
      toolCallId: 'shell',
      isError: true,
    })
    expect(execute.mock.calls[0]?.[1].abortSignal.aborted).toBe(false)
    finishRead('file contents')
    expect((await stream.next()).value).toMatchObject({
      toolCallId: 'read',
      result: 'file contents',
    })
    expect((await stream.next()).done).toBe(true)
    expect(h.toolResultEvents()).toHaveLength(2)
  })

  it('checks later Edit and Bash calls independently after a Bash error', async () => {
    const h = setup({}, { isolateToolFailures: true })
    const edit = vi.fn(async () => 'edited')
    h.tools.Edit = { execute: edit } as unknown as AnyTool
    h.execute.mockRejectedValueOnce(new Error('spawn failed'))
    h.executor.addTool(shell)
    expect(await h.settle()).toMatchObject([
      { toolCallId: 'shell', isError: true },
    ])
    h.canUseTool.mockReturnValueOnce({
      behavior: 'deny',
      message: 'Edit refused',
    })
    h.executor.addTool({ toolCallId: 'edit', toolName: 'Edit', input: {} })
    h.executor.addTool({
      ...shell,
      toolCallId: 'later',
      input: { command: 'pwd' },
    })
    expect(await h.settle()).toMatchObject([
      { toolCallId: 'edit', isError: true, result: 'Edit refused' },
      { toolCallId: 'later', result: 'ran pwd' },
    ])
    expect(edit).not.toHaveBeenCalled()
  })

  it('still stops a queued call when the user cancels the turn', async () => {
    const abortController = new AbortController()
    const h = setup({}, { isolateToolFailures: true, abortController })
    h.execute.mockImplementationOnce(async () => {
      abortController.abort()
      return 'Error: interrupted'
    })
    h.executor.addTool(shell)
    h.executor.addTool({ ...shell, toolCallId: 'later' })
    const results = await h.settle()
    expect(h.execute).toHaveBeenCalledTimes(1)
    expect(results[1]?.result).toContain('user interrupted')
  })
})

describe('StreamingToolExecutor with calls the SDK rejected', () => {
  it('reports invalid arguments without asking permission or running', async () => {
    const { executor, execute, canUseTool, settle, toolResultEvents } = setup()
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'Bash',
      input: { cmd: 'ls' },
      unvalidated: true,
    })

    const results = await settle()

    expect(execute).not.toHaveBeenCalled()
    expect(canUseTool).not.toHaveBeenCalled()
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolCallId: 'c1', isError: true })
    expect(results[0]!.result).toContain('`command` is missing')
    expect(toolResultEvents()).toEqual([
      expect.objectContaining({ tool_use_id: 'c1', is_error: true }),
    ])
  })

  it('runs a misspelled tool name once its arguments check out', async () => {
    const { executor, execute, settle } = setup()
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'bash',
      input: { command: 'ls' },
      unvalidated: true,
    })

    const results = await settle()

    expect(execute).toHaveBeenCalledTimes(1)
    expect(results).toEqual([
      expect.objectContaining({
        toolCallId: 'c1',
        toolName: 'Bash',
        result: 'ran ls',
      }),
    ])
  })

  it('reports an unknown tool on the wire', async () => {
    const { executor, settle, toolResultEvents } = setup()
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'Teleport',
      input: {},
      unvalidated: true,
    })

    const results = await settle()

    expect(results).toEqual([
      {
        toolCallId: 'c1',
        toolName: 'Teleport',
        result: 'Error: No such tool available: Teleport',
        isError: true,
      },
    ])
    expect(toolResultEvents()).toEqual([
      expect.objectContaining({
        tool_use_id: 'c1',
        result: 'Error: No such tool available: Teleport',
        is_error: true,
      }),
    ])
  })

  function deferredHotkey() {
    const execute = vi.fn(async ({ keys }: { keys: string[] }) => {
      return `pressed ${keys.join('+')}`
    })
    const hotkey = tool({
      description: 'Press a key combination',
      inputSchema: z.object({ keys: z.array(z.string()) }),
      execute,
    }) as unknown as AnyTool
    return { execute, deferredTools: { 'cua-driver_hotkey': hotkey } }
  }

  it('runs a deferred tool called before ToolSearch loaded it', async () => {
    const hotkey = deferredHotkey()
    const { executor, canUseTool, settle } = setup(hotkey.deferredTools)
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'cua-driver_hotkey',
      input: { keys: ['return'] },
      unvalidated: true,
    })

    const results = await settle()

    expect(hotkey.execute).toHaveBeenCalledTimes(1)
    expect(canUseTool).toHaveBeenCalledTimes(1)
    expect(results).toEqual([
      expect.objectContaining({
        toolCallId: 'c1',
        toolName: 'cua-driver_hotkey',
        result: 'pressed return',
      }),
    ])
  })

  it('says the schema was not sent when a deferred call has bad arguments', async () => {
    const hotkey = deferredHotkey()
    const { executor, canUseTool, settle } = setup(hotkey.deferredTools)
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'cua-driver_hotkey',
      input: { keys: 'return' },
    })

    const results = await settle()

    expect(hotkey.execute).not.toHaveBeenCalled()
    expect(canUseTool).not.toHaveBeenCalled()
    expect(results[0]).toMatchObject({ toolCallId: 'c1', isError: true })
    expect(results[0]!.result).toContain('`keys`')
    expect(results[0]!.result).toContain(
      'was called before it was loaded, so its parameter schema was not in your prompt',
    )
  })
})

describe('StreamingToolExecutor and a tool that checks its own input', () => {
  function setupWithValidation(
    validateInput: NonNullable<ToolDefinition['validateInput']>,
  ) {
    const execute = vi.fn(async () => 'edited')
    const definition: ToolDefinition = {
      name: 'Edit',
      description: 'Edit a file',
      validateInput,
      create: () =>
        tool({
          description: 'Edit a file',
          inputSchema: z.object({ file_path: z.string() }),
          execute,
        }) as unknown as AnyTool,
    }
    const order: string[] = []
    const canUseTool = vi.fn(async () => {
      order.push('permission')
      return { behavior: 'allow' as const }
    })
    const executor = new StreamingToolExecutor(
      canUseTool as unknown as CanUseToolFn,
      {
        tools: {
          Edit: instantiateTool(definition, '/repo', {} as ToolContext),
        },
        wire: new WireEmitter({ emit() {} }, 'test-session'),
        abortController: new AbortController(),
        concurrencyPolicy: () => false,
      } as unknown as ToolUseContext,
    )
    const settle = async (): Promise<ExecutedToolResult[]> => {
      const results: ExecutedToolResult[] = []
      for await (const result of executor.getRemainingResults()) {
        results.push(result)
      }
      return results
    }
    return { executor, execute, canUseTool, settle, order }
  }

  it('returns the reason without asking permission or running', async () => {
    const { executor, execute, canUseTool, settle } = setupWithValidation(
      () => ({ result: false, message: 'Error: file not found: a.ts' }),
    )
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'Edit',
      input: { file_path: 'a.ts' },
    })

    const results = await settle()

    expect(canUseTool).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(results).toEqual([
      expect.objectContaining({
        toolCallId: 'c1',
        isError: true,
        result: 'Error: file not found: a.ts',
      }),
    ])
  })

  it('checks the input before the permission prompt', async () => {
    const { executor, execute, settle, order } = setupWithValidation(() => {
      order.push('validate')
      return { result: true }
    })
    executor.addTool({
      toolCallId: 'c1',
      toolName: 'Edit',
      input: { file_path: 'a.ts' },
    })

    await settle()

    expect(order).toEqual(['validate', 'permission'])
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('StreamingToolExecutor with hooks', () => {
  /** A Bash tool behind hooks whose answers the test supplies. */
  function setupWithHooks(answers: {
    pre?: Partial<AggregatedHookResult>
    post?: Partial<AggregatedHookResult>
    execute?: (input: { command: string }) => Promise<string>
  }) {
    const order: string[] = []
    const execute = vi.fn(async (input: { command: string }) => {
      order.push('execute')
      if (answers.execute) return answers.execute(input)
      return `ran ${input.command}`
    })
    const canUseTool = vi.fn(async () => {
      order.push('permission')
      return { behavior: 'allow' as const }
    })
    const hooks: HookRunner = {
      has: event =>
        (event === 'PreToolUse' && answers.pre !== undefined) ||
        (event === 'PostToolUse' && answers.post !== undefined),
      preToolUse: vi.fn(async () => {
        order.push('pre')
        return { ...emptyHookResult('PreToolUse:Bash'), ...answers.pre }
      }),
      postToolUse: vi.fn(async () => {
        order.push('post')
        return { ...emptyHookResult('PostToolUse:Bash'), ...answers.post }
      }),
      userPromptSubmit: async () => emptyHookResult('UserPromptSubmit'),
      stop: async () => emptyHookResult('Stop'),
    }
    const executor = new StreamingToolExecutor(
      canUseTool as unknown as CanUseToolFn,
      {
        tools: {
          Bash: tool({
            description: 'Run a command',
            inputSchema: z.object({ command: z.string() }),
            execute,
          }),
        },
        wire: new WireEmitter({ emit() {} }, 'test-session'),
        abortController: new AbortController(),
        concurrencyPolicy: () => false,
        hooks,
      } as unknown as ToolUseContext,
    )
    const run = async (command = 'npm test'): Promise<ExecutedToolResult> => {
      executor.addTool({
        toolCallId: 'c1',
        toolName: 'Bash',
        input: { command },
      })
      const results: ExecutedToolResult[] = []
      for await (const result of executor.getRemainingResults()) {
        results.push(result)
      }
      return results[0]!
    }
    return { run, execute, canUseTool, hooks, order }
  }

  const attachments = (result: ExecutedToolResult) =>
    (result.followUpMessages ?? []).map(
      message => (message as AttachmentMessage).attachment,
    )

  it('runs PreToolUse before the permission check and PostToolUse after the tool', async () => {
    const { run, hooks, order } = setupWithHooks({ pre: {}, post: {} })

    const result = await run()

    expect(order).toEqual(['pre', 'permission', 'execute', 'post'])
    expect(hooks.preToolUse).toHaveBeenCalledWith(
      {
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        toolUseId: 'c1',
      },
      expect.anything(),
    )
    expect(hooks.postToolUse).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        toolResponse: 'ran npm test',
      }),
      expect.anything(),
    )
    expect(result).toMatchObject({ result: 'ran npm test' })
    expect(result.isError).toBeFalsy()
    expect(result.followUpMessages).toBeUndefined()
  })

  it('does not run a tool a PreToolUse hook blocked', async () => {
    const { run, execute, canUseTool } = setupWithHooks({
      pre: {
        blockingErrors: [
          { blockingError: '[guard]: no tests on Friday', command: 'guard' },
        ],
      },
    })

    const result = await run()

    expect(canUseTool).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      isError: true,
      result: 'PreToolUse:Bash hook error: [guard]: no tests on Friday',
    })
    expect(result.preventContinuation).toBeUndefined()
  })

  it('does not run a tool a PreToolUse hook denied', async () => {
    const { run, execute } = setupWithHooks({
      pre: { permissionBehavior: 'deny', permissionReason: 'not in CI' },
    })

    const result = await run()

    expect(execute).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      isError: true,
      result: 'PreToolUse:Bash hook error: not in CI',
    })
  })

  it('runs the tool with the input a PreToolUse hook rewrote', async () => {
    const { run, execute, canUseTool } = setupWithHooks({
      pre: { updatedInput: { command: 'npm test -- --run' } },
    })

    const result = await run()

    // The permission check sees what will actually run.
    expect(canUseTool).toHaveBeenCalledWith(
      'Bash',
      { command: 'npm test -- --run' },
      expect.anything(),
    )
    expect(execute).toHaveBeenCalledWith(
      { command: 'npm test -- --run' },
      expect.anything(),
    )
    expect(result.result).toBe('ran npm test -- --run')
  })

  it('refuses rewritten input that does not fit the tool', async () => {
    const { run, execute, canUseTool } = setupWithHooks({
      pre: { updatedInput: { cmd: 'npm test' } },
    })

    const result = await run()

    expect(canUseTool).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(result.isError).toBe(true)
  })

  it.each(['allow', 'ask'] as const)(
    'hands a hook decision of %s to the permission check',
    async behavior => {
      const { run, canUseTool } = setupWithHooks({
        pre: { permissionBehavior: behavior, permissionReason: 'policy' },
      })

      await run()

      expect(canUseTool).toHaveBeenCalledWith(
        'Bash',
        { command: 'npm test' },
        {
          toolUseId: 'c1',
          hookPermission: { behavior, reason: 'policy' },
        },
      )
    },
  )

  it('ends the turn without running the tool when PreToolUse says stop', async () => {
    const { run, execute } = setupWithHooks({
      pre: { preventContinuation: true, stopReason: 'Budget used up' },
    })

    const result = await run()

    expect(execute).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      isError: true,
      preventContinuation: 'Budget used up',
    })
    expect(attachments(result)).toEqual([
      {
        type: 'hook_stopped_continuation',
        hookName: 'PreToolUse:Bash',
        message: 'Budget used up',
      },
    ])
  })

  it('puts PreToolUse context after the tool result', async () => {
    const { run } = setupWithHooks({
      pre: { additionalContexts: ['Tests take about a minute.'] },
    })

    const result = await run()

    expect(result.result).toBe('ran npm test')
    expect(attachments(result)).toEqual([
      {
        type: 'hook_additional_context',
        hookName: 'PreToolUse:Bash',
        content: ['Tests take about a minute.'],
      },
    ])
  })

  it('keeps the tool result and adds what a PostToolUse hook objected to', async () => {
    const { run } = setupWithHooks({
      post: {
        blockingErrors: [
          { blockingError: '[lint]: 2 errors in a.ts', command: 'lint' },
        ],
        additionalContexts: ['Run the formatter before committing.'],
      },
    })

    const result = await run()

    expect(result.result).toBe('ran npm test')
    expect(result.isError).toBeFalsy()
    expect(attachments(result)).toEqual([
      {
        type: 'hook_blocking_error',
        hookName: 'PostToolUse:Bash',
        blockingError: {
          blockingError: '[lint]: 2 errors in a.ts',
          command: 'lint',
        },
      },
      {
        type: 'hook_additional_context',
        hookName: 'PostToolUse:Bash',
        content: ['Run the formatter before committing.'],
      },
    ])
  })

  it('ends the turn after the tool when PostToolUse says stop', async () => {
    const { run } = setupWithHooks({
      post: { preventContinuation: true },
    })

    const result = await run()

    expect(result.result).toBe('ran npm test')
    expect(result.preventContinuation).toBe('Execution stopped by hook')
  })

  it('skips PostToolUse for a tool that failed', async () => {
    const { run, hooks } = setupWithHooks({
      post: {},
      execute: async () => {
        throw new Error('command not found')
      },
    })

    const result = await run()

    expect(result.isError).toBe(true)
    expect(hooks.postToolUse).not.toHaveBeenCalled()
  })

  it('skips PostToolUse when permission was refused', async () => {
    const { run, hooks, canUseTool, execute } = setupWithHooks({ post: {} })
    canUseTool.mockResolvedValueOnce({
      behavior: 'deny',
      message: 'User rejected Bash command npm test.',
    } as never)

    const result = await run()

    expect(execute).not.toHaveBeenCalled()
    expect(hooks.postToolUse).not.toHaveBeenCalled()
    expect(result.result).toBe('User rejected Bash command npm test.')
  })
})
