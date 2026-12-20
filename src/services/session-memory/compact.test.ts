import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import {
  instantiateTool,
  validateToolCall,
} from '../../core/tool-definition.js'
import type {
  IProvider,
  Message,
  RunAgentFn,
  ToolContext,
} from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import { createSession, forgetSession } from '../../session/store.js'
import { definition as edit } from '../../tools/FileEditTool/FileEditTool.js'
import { EDIT_READ_REQUIRED } from '../../utils/read/read-file-state.js'
import { DEFAULTS } from '../../utils/settings/manager.js'
import { StreamingToolExecutor } from '../tools/StreamingToolExecutor.js'
import { compactIfNeeded } from '../compact/autoCompact.js'
import {
  attachTokenUsage,
  tokenCountWithEstimation,
} from '../compact/tokens.js'
import { extractSessionMemory, shouldExtractSessionMemory } from './extract.js'
import { calculateMessagesToKeepIndex } from './keepIndex.js'
import { getSessionMemoryDir, getSessionMemoryPath } from './paths.js'
import { evictSessionMemoryState, getSessionMemoryState } from './state.js'
import { DEFAULT_SESSION_MEMORY_TEMPLATE } from './template.js'

const config = {
  ...DEFAULTS.sessionMemory,
  enabled: true,
  minimumTokensBetweenUpdate: 5000,
  toolCallsBetweenUpdates: 3,
  compactMinTokens: 1,
  compactMinTextMessages: 1,
}
const provider = {} as IProvider
const notes = DEFAULT_SESSION_MEMORY_TEMPLATE + 'Prior notes\n'

function reply(uuid: string, tokens: number, calls = 0): Message {
  const message: Message = {
    role: 'assistant',
    uuid,
    id: uuid,
    content: calls
      ? Array.from({ length: calls }, (_, i) => ({
          type: 'tool-call' as const,
          toolName: 'Read',
          toolCallId: `${uuid}-${i}`,
          input: {},
        }))
      : [{ type: 'text', text: 'Done' }],
  }
  attachTokenUsage(message, { inputTokens: tokens })
  return message
}

describe('session memory across compact boundaries', () => {
  let cwd: string
  let sessionId: string
  let history: Message[]
  let path: string
  beforeEach(() => {
    cwd = fs.mkdtempSync(join(tmpdir(), 'sm-compact-'))
    sessionId = createSession({ agentHome: cwd, cwd }).id
    path = getSessionMemoryPath(sessionId)
    fs.mkdirSync(getSessionMemoryDir(sessionId), { recursive: true })
    fs.writeFileSync(path, notes)
    history = [
      { role: 'user', content: 'Inspect the project' },
      reply('covered', 160_000),
      { role: 'user', content: 'Never edit the database' },
      reply('latest', 170_000),
    ]
    Object.assign(getSessionMemoryState(sessionId), {
      initialized: true,
      tokensAtLastExtraction: 160_000,
      lastTriggerMessageId: 'covered',
      lastSummarizedMessageId: 'covered',
    })
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    forgetSession(sessionId)
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  function cacheParams(messages: Message[]) {
    return {
      provider,
      model: 'test',
      tools: { Edit: instantiateTool(edit, cwd, {} as ToolContext) },
      systemPrompt: 'test',
      forkContextMessages: messages,
    }
  }

  function compact(
    messages: Message[],
    options: {
      instructions?: string
      runAgent?: RunAgentFn
      auto?: boolean
    } = {},
  ) {
    return compactIfNeeded(
      messages,
      new EventBus(),
      noopWireEmitter,
      'test',
      cwd,
      [],
      {
        force: !options.auto,
        trigger: options.auto ? 'auto' : 'manual',
        instructions: options.instructions,
        sessionMemory: config,
        runAgent:
          options.runAgent ?? (async () => '<summary>Full summary</summary>'),
        cacheSafeParams: cacheParams(messages),
      },
      undefined,
      provider,
      sessionId,
    )
  }

  function extract(messages: Message[], runAgent: RunAgentFn) {
    return extractSessionMemory({
      sessionId,
      messages,
      config,
      provider,
      modelId: 'test',
      cwd,
      force: true,
      runAgent,
      cacheSafeParams: cacheParams(messages),
    })
  }

  const editNotes: RunAgentFn = async (_, options) => {
    const result = await options.tools.Edit!.execute!(
      {
        file_path: path,
        old_string: 'Prior notes',
        new_string: 'Never edit the database',
      },
      { toolCallId: 'edit', messages: [] },
    )
    expect(result).toMatch(/^Edited /)
    return 'updated'
  }

  it.each([true, false])(
    'passes the request window to session memory without enabling nested compaction (cacheSafe=%s)',
    async cacheSafe => {
      const compaction = {
        ...DEFAULTS.compaction,
        enabled: true,
        contextWindow: 262_144,
        maxOutputTokens: 16_384,
      }
      const runAgent = vi.fn(editNotes)
      const result = await extractSessionMemory({
        cwd,
        sessionId,
        messages: history,
        config: { ...config, cacheSafe },
        compaction,
        provider,
        modelId: 'test',
        force: !cacheSafe,
        cacheSafeParams: cacheSafe ? cacheParams(history) : undefined,
        runAgent,
      })
      expect(result.ok).toBe(true)
      expect(runAgent.mock.calls[0]![1]).toMatchObject({
        querySource: 'session_memory',
        logLabel: cacheSafe ? 'session_memory' : 'session_memory_manual',
        compaction: { ...compaction, enabled: false },
      })
      expect(compaction.enabled).toBe(true)
    },
  )

  it('validates cache-safe edits against the private notes draft, not the parent or stale disk text', async () => {
    const model = 'qwen3.8-27b'
    const cache = { ...cacheParams(history), model }
    const parent = cache.tools.Edit
    const input = {
      file_path: path,
      old_string: 'Prior notes',
      new_string: 'First draft',
    }
    const results: string[] = []
    const result = await extractSessionMemory({
      cwd,
      sessionId,
      messages: history,
      config: { ...config, cacheSafe: true },
      provider,
      modelId: model,
      cacheSafeParams: cache,
      runAgent: async (_, options) => {
        expect(options.tools.Edit!.inputSchema).toBe(parent.inputSchema)
        expect(options.tools.Edit!.description).toBe(parent.description)
        const executor = new StreamingToolExecutor(options.canUseTool!, {
          tools: options.tools,
          modelId: model,
          wire: noopWireEmitter,
          abortController: new AbortController(),
          concurrencyPolicy: () => false,
        })
        executor.addTool({ toolName: 'Edit', toolCallId: 'first', input })
        executor.addTool({
          toolName: 'Edit',
          toolCallId: 'second',
          input: {
            ...input,
            old_string: 'First draft',
            new_string: 'Final notes',
          },
        })
        for await (const call of executor.getRemainingResults())
          results.push(call.result)
        expect(fs.readFileSync(path, 'utf8')).toBe(notes)
        expect(
          await options.canUseTool!('Edit', {
            ...input,
            file_path: path + '.other',
          }),
        ).toMatchObject({ behavior: 'deny' })
        return 'updated'
      },
    })
    expect(results).toEqual([
      expect.stringMatching(/^Edited /),
      expect.stringMatching(/^Edited /),
    ])
    expect(result).toEqual({ ok: true, memoryPath: path })
    expect(fs.readFileSync(path, 'utf8')).toBe(
      notes.replace('Prior notes', 'Final notes'),
    )
    expect(getSessionMemoryState(sessionId).notesGeneration).toBe(1)
    expect(await validateToolCall(parent, input, model)).toEqual({
      result: false,
      message: EDIT_READ_REQUIRED,
    })
  })

  it.each(['session_memory', 'full'])(
    'rebases growth and tool counting after %s, including reload',
    async source => {
      const result = await compact(history, {
        instructions: source === 'full' ? 'focus' : undefined,
      })
      expect(result.source).toBe(source)
      const active = result.messages
      const base = tokenCountWithEstimation(active).total
      expect(base).toBeLessThan(5000)
      evictSessionMemoryState(sessionId)
      const state = getSessionMemoryState(sessionId)
      expect(state.tokensAtLastExtraction).toBe(base)
      expect(state.lastTriggerMessageId).toBe(active.at(-1)!.uuid)
      expect(state.lastSummarizedMessageId).toBeUndefined()
      const triggers = (growth: number, calls: number) =>
        shouldExtractSessionMemory(
          [...active, reply('new', base + growth, calls)],
          sessionId,
          config,
        )
      expect(triggers(4999, 0)).toBe(false)
      expect(triggers(5000, 2)).toBe(false)
      expect(triggers(5000, 3)).toBe(true)
    },
  )

  it('sends the uncovered constraint to full compaction until a fresh Edit establishes coverage', async () => {
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '167000')
    const first = await compact(history, { auto: true })
    expect(first.source).toBe('session_memory')
    const next = [...first.messages, reply('next', 90_000)]
    expect(shouldExtractSessionMemory(next, sessionId, config)).toBe(true)
    expect((await extract(next, async () => 'no edit')).ok).toBe(false)
    const summarize = vi.fn<RunAgentFn>(
      async () => '<summary>Never edit the database</summary>',
    )
    const second = await compact(next, { runAgent: summarize })
    expect(second.source).toBe('full')
    expect(summarize.mock.calls[0]![1].messages).toContain(history[2])
    const fresh = [...second.messages, reply('fresh', 8000)]
    expect((await extract(fresh, editNotes)).ok).toBe(true)
    expect(getSessionMemoryState(sessionId).lastSummarizedMessageId).toBe(
      'fresh',
    )
    expect((await compact(fresh)).source).toBe('session_memory')
  })

  it('leaves the previous baseline and coverage intact if no summary is produced', async () => {
    const before = { ...getSessionMemoryState(sessionId) }
    const result = await compact(history.slice(0, 1), { instructions: 'focus' })
    expect(result.source).toBe('none')
    expect(getSessionMemoryState(sessionId)).toEqual(before)
  })

  it('rejects absent and pre-boundary cursors instead of keeping only a budgeted tail', async () => {
    const { messages } = await compact(history)
    const all = [...history, ...messages]
    const budget = { minTokens: 1, minTextMessages: 1, maxTokens: 40_000 }
    for (const cursor of [undefined, 'missing', 'covered']) {
      expect(calculateMessagesToKeepIndex(all, cursor, budget)).toBe(-1)
    }
  })

  it('does not let a timed-out Edit or a queued snapshot publish across a compact', async () => {
    vi.stubEnv('SM_EXTRACT_WAIT_TIMEOUT_MS', '10')
    let started!: () => void
    let release!: () => void
    const edited = new Promise<void>(resolve => {
      started = resolve
    })
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const running = extract(history, async (prompt, options) => {
      await editNotes(prompt, options)
      started()
      await gate
      return 'late'
    })
    await edited
    const queued = vi.fn(editNotes)
    const pending = extract(history, queued)
    const result = await compact(history)
    release()
    expect(result.source).toBe('session_memory')
    expect(JSON.stringify(result.appendMessages)).toContain('Prior notes')
    expect(await Promise.all([running, pending])).toEqual([
      { ok: false, error: 'cancelled' },
      { ok: false, error: 'cancelled' },
    ])
    expect(queued).not.toHaveBeenCalled()
    expect(fs.readFileSync(path, 'utf8')).toBe(notes)
    const state = getSessionMemoryState(sessionId)
    expect(state.lastSummarizedMessageId).toBeUndefined()
    expect(state.tokensAtLastExtraction).toBe(
      tokenCountWithEstimation(result.messages).total,
    )
    expect(state.notesGeneration).toBe(0)
  })
})
