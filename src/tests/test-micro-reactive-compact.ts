/**
 * Micro projection lifetime and reactive tail-preserving compact tests.
 * Run: npx tsx src/tests/test-micro-reactive-compact.ts
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { LanguageModel } from 'ai'
import type { AnyTool, IProvider, Message, RunAgentFn } from '../core/types.js'
import { isRoleMessage } from '../core/types.js'
import { prepareRequestMessages } from '../core/agent/prepareMessagesForApi.js'
import { EventBus } from '../core/event-bus.js'
import { noopWireEmitter } from '../core/wire-emitter.js'
import {
  createCompactBoundaryMessage,
  getMessagesAfterCompactBoundary,
} from '../core/messages/compact-boundary.js'
import {
  applyMicroCompactProjection,
  attachTokenUsage,
  compactIfNeeded,
  estimateConversationTokens,
  getActiveModelMessages,
  microCompact,
  rebaseMicroCompactState,
  resetMicroCompactState,
  tokenCountWithEstimation,
} from '../services/compact/index.js'
import { BASH_TOOL_NAME } from '../constants/tool_names.js'
import { DEFAULTS } from '../utils/settings/manager.js'
import {
  createSession,
  deleteSession,
  setSessionWorkspace,
} from '../session/index.js'
import {
  getCachedSessionLocation,
  getToolResultFilePath,
  sessionDataDir,
} from '../session/paths.js'
import { shouldAttemptReactiveCompaction } from '../core/query/run-step.js'
import { maxTokensOverrideFromError } from '../core/query/helpers.js'
import { applyCompactOutcome } from '../core/query/pre-turn.js'

function toolOutput(
  messages: Message[],
  toolCallId: string,
): string | undefined {
  for (const message of messages) {
    if (!isRoleMessage(message) || message.role !== 'tool') continue
    const part = message.content.find(item => item.toolCallId === toolCallId)
    if (part?.output.type === 'text') return part.output.value
  }
  return undefined
}

function provider(): IProvider {
  return {
    chatModel: () => ({}) as LanguageModel,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'test-model',
    describe: () => 'test',
  }
}

function expenseHistory(): Message[] {
  const messages: Message[] = [{ role: 'user', content: 'Summarize receipts' }]
  function pair(id: string, name: string, input: Record<string, unknown>) {
    const call = { toolCallId: id, toolName: name }
    messages.push(
      {
        role: 'assistant',
        uuid: `call-${id}`,
        id,
        timestamp: Date.now() - 600_000,
        content: [{ type: 'tool-call', ...call, input }],
      },
      {
        role: 'tool',
        uuid: `result-${id}`,
        content: [
          {
            type: 'tool-result',
            ...call,
            output: { type: 'text', value: id.repeat(2_000) },
          },
        ],
      },
    )
  }
  const file_path = 'summary_rows.json'
  pair('write', 'Write', { file_path, content: 'receipt '.repeat(500) })
  pair('edit', 'Edit', { file_path, old_string: 'receipt', new_string: 'meal' })
  for (let i = 0; i < 6; i++) pair(`page${i}`, 'browser_snapshot', {})
  return messages
}

function requestCalls(messages: Message[]) {
  return prepareRequestMessages(messages, provider(), undefined).flatMap(m =>
    m.role === 'assistant' ? m.content.filter(p => p.type === 'tool-call') : [],
  )
}

function testParallelCallOrder(): void {
  const calls = ['first', 'second'].map(toolCallId => ({
    toolName: 'Write',
    toolCallId,
  }))
  const history: Message[] = [
    {
      role: 'assistant',
      content: calls.map(call => ({
        type: 'tool-call',
        ...call,
        input: { file_path: call.toolCallId, content: 'text' },
      })),
    },
    {
      role: 'tool',
      content: [...calls].reverse().map(call => ({
        type: 'tool-result',
        ...call,
        output: { type: 'text', value: 'x'.repeat(300) },
      })),
    },
  ]
  const { messages, cleared } = microCompact(history, 1)
  assert.equal(cleared, 1)
  assert.equal(messages[0], history[0])
  assert.equal(toolOutput(messages, 'second'), 'x'.repeat(300))
  assert.notEqual(toolOutput(messages, 'first'), 'x'.repeat(300))
  assert.equal(
    microCompact(history, 0, undefined, { preserveFrom: 0 }).cleared,
    0,
  )
}

async function testResultOnlyMicro(): Promise<void> {
  for (const idle of [false, true]) {
    const history = expenseHistory()
    const expected = structuredClone(requestCalls(history))
    assert.equal(expected.length, 8)
    attachTokenUsage(history.at(-2)!, { inputTokens: idle ? 30_000 : 115_000 })
    const outcome = await compactIfNeeded(
      history,
      new EventBus(),
      noopWireEmitter,
      'test-model',
      process.cwd(),
      [],
      {},
      {
        ...DEFAULTS.compaction,
        enabled: true,
        contextWindow: 160_000,
        maxOutputTokens: 20_000,
        microCompactKeepRecent: 5,
        timeBasedMicroEnabled: idle,
        timeBasedMicroGapMinutes: 5,
      },
      provider(),
    )
    assert.equal(outcome.source, 'micro')
    const active = outcome.messages
    assert.deepEqual(requestCalls(active), expected)
    for (const id of ['write', 'edit', 'page0']) {
      assert.ok(toolOutput(active, id)!.length < 200)
      assert.equal(toolOutput(history, id), id.repeat(2_000))
    }
    for (let i = 1; i <= 5; i++) {
      assert.equal(
        toolOutput(active, `page${i}`),
        toolOutput(history, `page${i}`),
      )
    }
    const repeated = microCompact(active, 5)
    assert.equal(repeated.cleared, 0)
    assert.equal(repeated.tokensFreed, 0)
    const direct = microCompact(history, 5)
    assert.equal(direct.cleared, 3)
    assert.equal(
      direct.tokensFreed,
      estimateConversationTokens(history) - estimateConversationTokens(active),
    )
  }
}

function testLegacyInputProjection(): void {
  const sessionId = createSession({ cwd: process.cwd() }).id
  try {
    const history = expenseHistory()
    attachTokenUsage(history[1]!, { inputTokens: 50 })
    attachTokenUsage(history.at(-2)!, { inputTokens: 100 })
    const loc = getCachedSessionLocation(sessionId)!
    const dir = sessionDataDir(loc, sessionId)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'micro-compact.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        inputs: [{ messageUuid: 'call-write', toolCallId: 'write' }],
        results: [
          {
            messageUuid: 'result-page0',
            toolCallId: 'page0',
            replacement: 'saved',
          },
        ],
      }),
    )
    const restored = getActiveModelMessages(history, sessionId)
    assert.deepEqual(requestCalls(restored), requestCalls(history))
    assert.equal(toolOutput(restored, 'page0'), 'saved')
    assert.equal(tokenCountWithEstimation(restored).source, 'est')
    assert.equal(tokenCountWithEstimation(history).realBaseline, 100)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).inputs, undefined)
    resetMicroCompactState(sessionId)
    assert.equal(
      tokenCountWithEstimation(getActiveModelMessages(history, sessionId))
        .source,
      'est',
    )
    history.push({
      role: 'assistant',
      uuid: 'new',
      content: [{ type: 'text', text: 'Done' }],
    })
    attachTokenUsage(history.at(-1)!, { inputTokens: 45_000 })
    resetMicroCompactState(sessionId)
    const fresh = getActiveModelMessages(history, sessionId)
    assert.equal(tokenCountWithEstimation(fresh).realBaseline, 45_000)
    assert.equal(toolOutput(fresh, 'page0'), 'saved')
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
  }
}

async function testMicroProjectionLifetime(): Promise<void> {
  const sessionId = createSession({ cwd: process.cwd() }).id
  const originalOutput = 'x'.repeat(3_000)
  const history: Message[] = [
    { role: 'user', content: 'run it', uuid: 'u1' },
    {
      role: 'assistant',
      uuid: 'a1',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'call-1',
          toolName: BASH_TOOL_NAME,
          input: { command: 'echo test' },
        },
      ],
    },
    {
      role: 'tool',
      uuid: 't1',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'call-1',
          toolName: BASH_TOOL_NAME,
          output: { type: 'text', value: originalOutput },
        },
      ],
    },
  ]

  try {
    const compacted = microCompact(history, 0, sessionId)
    assert.equal(toolOutput(history, 'call-1'), originalOutput)
    assert.notEqual(toolOutput(compacted.messages, 'call-1'), originalOutput)

    const nextStep = [
      ...history,
      { role: 'user' as const, content: 'continue', uuid: 'u2' },
    ]
    const projected = applyMicroCompactProjection(nextStep, sessionId)
    assert.notEqual(toolOutput(projected, 'call-1'), originalOutput)
    assert.equal(toolOutput(nextStep, 'call-1'), originalOutput)

    const boundary = createCompactBoundaryMessage('auto', 10, 'u2')
    const afterBoundary = applyMicroCompactProjection(
      [...nextStep, boundary],
      sessionId,
    )
    assert.equal(toolOutput(afterBoundary, 'call-1'), originalOutput)
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
  }
}

async function testReactiveTailPreservesToolPair(): Promise<void> {
  const messages: Message[] = [
    { role: 'user', content: 'old request', uuid: 'old-u' },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'old response' }],
      uuid: 'old-a',
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'tail-call',
          toolName: BASH_TOOL_NAME,
          input: { command: 'large output' },
        },
      ],
      uuid: 'tail-call-message',
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'tail-call',
          toolName: BASH_TOOL_NAME,
          output: { type: 'text', value: 'z'.repeat(39_000) },
        },
      ],
      uuid: 'tail-result-message',
    },
    ...Array.from({ length: 5 }, (_, index): Message => ({
      role: 'user',
      content: `recent-${index}-${'r'.repeat(1_000)}`,
      uuid: `recent-${index}`,
    })),
  ]
  let summarizedUuids: string[] = []
  const runAgent: RunAgentFn = async (_prompt, options) => {
    summarizedUuids = (options.messages ?? []).map(
      message => message.uuid ?? '',
    )
    return '<summary>reactive summary</summary>'
  }
  const tools = { Bash: {} as AnyTool }
  const testProvider = provider()
  const result = await compactIfNeeded(
    messages,
    new EventBus(),
    noopWireEmitter,
    'test-model',
    process.cwd(),
    [],
    {
      force: true,
      aggressive: true,
      runAgent,
      cacheSafeParams: {
        systemPrompt: 'test',
        tools,
        provider: testProvider,
        model: 'test-model',
        forkContextMessages: messages,
      },
    },
    undefined,
    testProvider,
  )

  assert.equal(result.source, 'full')
  assert.ok(result.appendMessages)
  assert.deepEqual(summarizedUuids, ['old-u', 'old-a'])
  assert.deepEqual(result.messages.slice(2), messages.slice(2))
  assert.equal(
    result.appendMessages.some(message => message.uuid === 'tail-call-message'),
    false,
  )
  const boundary = result.appendMessages[0]
  assert.ok('compactMetadata' in boundary)
  assert.deepEqual(boundary.compactMetadata.preservedSegment, {
    headUuid: 'tail-call-message',
    anchorUuid: result.appendMessages[1]?.uuid,
    tailUuid: 'recent-4',
  })
  const active = getMessagesAfterCompactBoundary([
    ...messages,
    ...result.appendMessages,
  ])
  assert.ok(active.some(message => message.uuid === 'tail-call-message'))
  assert.ok(active.some(message => message.uuid === 'tail-result-message'))
}

function testMicroProjectionRebasesToPreservedTail(): void {
  const sessionId = createSession({ cwd: process.cwd() }).id
  const assistant: Message = {
    role: 'assistant',
    uuid: 'rebase-assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: 'rebase-call',
        toolName: 'Write',
        input: { file_path: 'summary_rows.json', content: '[]' },
      },
    ],
  }
  const tool: Message = {
    role: 'tool',
    uuid: 'rebase-tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'rebase-call',
        toolName: 'Write',
        output: { type: 'text', value: 'p'.repeat(3_000) },
      },
    ],
  }
  const history: Message[] = [
    { role: 'user', content: 'run', uuid: 'rebase-user' },
    assistant,
    tool,
  ]
  try {
    const micro = microCompact(history, 0, sessionId)
    assert.notEqual(
      toolOutput(micro.messages, 'rebase-call'),
      'p'.repeat(3_000),
    )
    const boundary = createCompactBoundaryMessage('auto', 100, 'rebase-tool')
    boundary.uuid = 'rebase-boundary'
    boundary.compactMetadata.preservedSegment = {
      headUuid: 'rebase-assistant',
      anchorUuid: 'rebase-summary',
      tailUuid: 'rebase-tool',
    }
    const summary: Message = {
      role: 'user',
      content: 'summary',
      uuid: 'rebase-summary',
      isCompactSummary: true,
    }
    rebaseMicroCompactState(
      sessionId,
      [assistant, tool],
      [boundary, summary, assistant, tool],
    )
    resetMicroCompactState(sessionId)
    const rebuilt = getActiveModelMessages(
      [...history, boundary, summary],
      sessionId,
    )
    assert.deepEqual(requestCalls(rebuilt), requestCalls(history))
    assert.notEqual(toolOutput(rebuilt, 'rebase-call'), 'p'.repeat(3_000))

    const transcript = [...history]
    const active = applyCompactOutcome(
      transcript,
      {
        messages: [boundary, summary, assistant, tool],
        appendMessages: [boundary, summary],
        keptMessageCount: 2,
        source: 'session_memory',
      },
      [],
      undefined,
      sessionId,
    )
    assert.ok(active.some(m => m.uuid === 'rebase-tool'))
    assert.notEqual(
      toolOutput(active, 'rebase-call'),
      'p'.repeat(3_000),
      'compact outcome view must keep micro-clears on the preserved tail',
    )
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
  }
}

function testMicroProjectionSurvivesRestart(): void {
  const sessionId = createSession({ cwd: process.cwd() }).id
  const raw = 'r'.repeat(3_000)
  const history: Message[] = [
    { role: 'user', content: 'run', uuid: 'restart-user' },
    {
      role: 'assistant',
      uuid: 'restart-assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'restart-call',
          toolName: BASH_TOOL_NAME,
          input: { command: 'large output' },
        },
      ],
    },
    {
      role: 'tool',
      uuid: 'restart-tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'restart-call',
          toolName: BASH_TOOL_NAME,
          output: { type: 'text', value: raw },
        },
      ],
    },
  ]
  try {
    microCompact(history, 0, sessionId)
    // Drops only the in-process copy, as a process restart would.
    resetMicroCompactState(sessionId)
    const reloaded = getActiveModelMessages(history, sessionId)
    assert.notEqual(
      toolOutput(reloaded, 'restart-call'),
      raw,
      'micro-clears must be reloaded from disk after a restart',
    )
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
  }
}

function testCorruptProjectionCanBeRetried(): void {
  const sessionId = createSession({ cwd: process.cwd() }).id
  const raw = 'c'.repeat(3_000)
  const history: Message[] = [
    { role: 'user', content: 'run', uuid: 'corrupt-user' },
    {
      role: 'assistant',
      uuid: 'corrupt-assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'corrupt-call',
          toolName: BASH_TOOL_NAME,
          input: { command: 'large output' },
        },
      ],
    },
    {
      role: 'tool',
      uuid: 'corrupt-tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'corrupt-call',
          toolName: BASH_TOOL_NAME,
          output: { type: 'text', value: raw },
        },
      ],
    },
  ]
  try {
    microCompact(history, 0, sessionId)
    const loc = getCachedSessionLocation(sessionId)
    assert.ok(loc)
    const statePath = path.join(
      sessionDataDir(loc, sessionId),
      'micro-compact.json',
    )
    const validState = fs.readFileSync(statePath, 'utf-8')
    resetMicroCompactState(sessionId)
    fs.writeFileSync(statePath, '{', 'utf-8')
    assert.equal(
      toolOutput(getActiveModelMessages(history, sessionId), 'corrupt-call'),
      raw,
    )

    fs.writeFileSync(statePath, validState, 'utf-8')
    assert.notEqual(
      toolOutput(getActiveModelMessages(history, sessionId), 'corrupt-call'),
      raw,
      'a failed parse must not permanently suppress reloads',
    )
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
  }
}

function testProjectionFollowsSessionRelocation(): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-relocate-'))
  const oldCwd = path.join(root, 'old')
  const newCwd = path.join(root, 'new')
  fs.mkdirSync(oldCwd)
  fs.mkdirSync(newCwd)
  const sessionId = createSession({ cwd: oldCwd }).id
  const raw = 'm'.repeat(3_000)
  const history: Message[] = [
    { role: 'user', content: 'run', uuid: 'move-user' },
    {
      role: 'assistant',
      uuid: 'move-assistant',
      content: [
        {
          type: 'tool-call',
          toolCallId: 'move-call',
          toolName: BASH_TOOL_NAME,
          input: { command: 'large output' },
        },
      ],
    },
    {
      role: 'tool',
      uuid: 'move-tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'move-call',
          toolName: BASH_TOOL_NAME,
          output: { type: 'text', value: raw },
        },
      ],
    },
  ]
  try {
    microCompact(history, 0, sessionId)
    const oldPath = getToolResultFilePath(sessionId, 'move-call')
    setSessionWorkspace(sessionId, { environmentId: 'local', cwd: newCwd })
    const newPath = getToolResultFilePath(sessionId, 'move-call')
    assert.notEqual(newPath, oldPath)
    assert.ok(fs.existsSync(newPath))

    resetMicroCompactState(sessionId)
    const output = toolOutput(
      getActiveModelMessages(history, sessionId),
      'move-call',
    )
    assert.ok(output?.includes(newPath))
    assert.equal(output?.includes(oldPath), false)
  } finally {
    resetMicroCompactState(sessionId)
    deleteSession(sessionId)
    fs.rmSync(root, { recursive: true, force: true })
  }
}

function testReactiveRetryLimit(): void {
  const contextError = new Error('context length exceeded')
  assert.equal(shouldAttemptReactiveCompaction(0, contextError), true)
  assert.equal(shouldAttemptReactiveCompaction(1, contextError), false)
  assert.equal(
    shouldAttemptReactiveCompaction(0, new Error('ordinary failure')),
    false,
  )
  const belowFloorOverflow = new Error(
    'input length and `max_tokens` exceed context limit: 197500 + 16384 > 200000',
  )
  assert.equal(maxTokensOverrideFromError(belowFloorOverflow), undefined)
  assert.equal(
    shouldAttemptReactiveCompaction(0, belowFloorOverflow),
    true,
    'an overflow below the output floor must fall back to compaction',
  )
}

testParallelCallOrder()
await testResultOnlyMicro()
testLegacyInputProjection()
console.log(
  '[PASS] threshold and idle micro preserve request inputs and migrate legacy clears',
)
await testMicroProjectionLifetime()
await testReactiveTailPreservesToolPair()
testMicroProjectionRebasesToPreservedTail()
testMicroProjectionSurvivesRestart()
testCorruptProjectionCanBeRetried()
testProjectionFollowsSessionRelocation()
testReactiveRetryLimit()
console.log('[PASS] micro projection persists until compact boundary')
console.log('[PASS] reactive full compact references a paired recent tail')
console.log('[PASS] micro projection rebases onto preserved tail')
console.log('[PASS] micro projection survives a process restart')
console.log('[PASS] corrupt micro projection can be retried')
console.log('[PASS] micro projection follows session relocation')
console.log('[PASS] reactive context retry is limited to once per step')
