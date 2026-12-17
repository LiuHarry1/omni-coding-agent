/**
 * Unit tests for session-memory keep-index + SM compact (no live LLM).
 * Run: npx tsx src/tests/test-session-memory.ts
 */
import * as fs from 'fs'
import { tmpdir } from 'node:os'
import * as path from 'path'
import { fileURLToPath } from 'url'
import { randomUUID } from 'crypto'
import type {
  AnyTool,
  IProvider,
  Message,
  RunAgentFn,
  SessionMemoryConfig,
} from '../core/types.js'
import { isRoleMessage } from '../core/types.js'
import { EventBus } from '../core/event-bus.js'
import { noopWireEmitter } from '../core/wire-emitter.js'
import {
  adjustIndexToPreserveToolPairs,
  adjustIndexToPreserveAssistantResponse,
  calculateMessagesToKeepIndex,
  ensureMessageUuid,
  evictSessionMemoryState,
  getSessionMemoryPath,
  getSessionMemoryStatePath,
  persistSessionMemoryState,
  trySessionMemoryCompaction,
  DEFAULT_SESSION_MEMORY_TEMPLATE,
} from '../services/session-memory/index.js'
import {
  createCompactBoundaryMessage,
  getMessagesAfterCompactBoundary,
  isCompactBoundaryMessage,
} from '../core/messages/compact-boundary.js'
import { getSessionMemoryState } from '../services/session-memory/state.js'
import {
  repairSessionMemoryStructure,
  validateSessionMemoryStructure,
} from '../services/session-memory/template.js'
import {
  computeProjectKey,
  registerSessionLocation,
  unregisterSessionLocation,
} from '../session/paths.js'
import { resolveAgentHome } from '../utils/workspace/request-scope.js'
import { compactIfNeeded } from '../services/compact/index.js'
import {
  attachTokenUsage,
  estimateConversationTokens,
} from '../services/compact/tokens.js'
import { extractSessionMemory } from '../services/session-memory/extract.js'
import {
  enqueueKeyedExtract,
  enqueueSessionExtract,
  resetExtractQueues,
  withSessionExtractsPaused,
} from '../services/session-memory/extractQueue.js'
import {
  createSession,
  deleteSession,
  tryBeginTurn,
  endTurn,
} from '../session/store.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SESSION_ID = `sm-test-${randomUUID()}`
const SM_CONFIG: SessionMemoryConfig = {
  enabled: true,
  minimumTokensToInit: 1,
  minimumTokensBetweenUpdate: 1,
  toolCallsBetweenUpdates: 1,
  cacheSafe: true,
  modelTier: 'medium',
  compactMinTokens: 1,
  compactMaxTokens: 100_000,
  compactMinTextMessages: 1,
}

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`[FAIL] ${msg}`)
    process.exit(1)
  }
  console.log(`[PASS] ${msg}`)
}

function user(text: string): Message {
  return ensureMessageUuid({ role: 'user', content: text })
}

function assistantText(text: string): Message {
  return ensureMessageUuid({
    role: 'assistant',
    content: [{ type: 'text', text }],
  })
}

function assistantTool(id: string, name = 'Bash'): Message {
  return ensureMessageUuid({
    role: 'assistant',
    content: [
      {
        type: 'tool-call',
        toolCallId: id,
        toolName: name,
        input: {},
      },
    ],
  })
}

function toolResult(id: string, name = 'Bash'): Message {
  return ensureMessageUuid({
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: name,
        output: { type: 'text', value: 'ok' },
      },
    ],
  })
}

async function main(): Promise<void> {
  registerSessionLocation(SESSION_ID, {
    projectKey: computeProjectKey(undefined, process.cwd()),
    agentHome: resolveAgentHome(),
  })

  // Tool-pair preservation: keep must not start mid tool-result without call.
  const msgs: Message[] = [
    user('hi'),
    assistantTool('t1'),
    toolResult('t1'),
    user('next'),
    assistantText('done'),
  ]
  const adjusted = adjustIndexToPreserveToolPairs(msgs, 2)
  assert(
    adjusted === 1,
    `adjustIndex pulls back to tool-call (got ${adjusted})`,
  )

  const fragmented: Message[] = [
    ensureMessageUuid({
      role: 'assistant',
      id: 'response-1',
      content: [{ type: 'reasoning', text: 'thinking' }],
    }),
    ensureMessageUuid({
      role: 'assistant',
      id: 'response-1',
      content: [{ type: 'text', text: 'answer' }],
    }),
    user('next'),
  ]
  assert(
    adjustIndexToPreserveAssistantResponse(fragmented, 1) === 0,
    'keep boundary does not split assistant response fragments',
  )

  const oldCall = assistantTool('before-boundary')
  const compactBoundary = createCompactBoundaryMessage('auto', 100)
  const crossBoundary: Message[] = [
    oldCall,
    compactBoundary,
    toolResult('before-boundary'),
  ]
  assert(
    adjustIndexToPreserveToolPairs(crossBoundary, 2) === 2,
    'tool-pair adjustment never crosses the latest compact boundary',
  )

  const keepCfg = {
    minTokens: 1,
    maxTokens: 100_000,
    minTextMessages: 1,
  }
  const last = msgs[msgs.length - 1]!
  const lastUuid = (last as { uuid?: string }).uuid!
  const start = calculateMessagesToKeepIndex(msgs, lastUuid, keepCfg)
  // Cursor at last → initially keep empty, then expand back for minTokens/minText.
  assert(
    start >= 0 && start < msgs.length,
    `cursor at last msg → expand keep into recent history (got ${start})`,
  )

  // Missing cursor → -1
  const missing = calculateMessagesToKeepIndex(msgs, 'no-such-id', keepCfg)
  assert(missing === -1, 'missing cursor returns -1')

  // The ceiling limits how far we expand into already summarized history.
  const budget = { minTokens: 10_000, maxTokens: 40_000, minTextMessages: 5 }
  const covered = assistantText('Already summarized')
  const atLimit = user('x'.repeat(160_000))
  assert(
    calculateMessagesToKeepIndex([covered, atLimit], covered.uuid, budget) ===
      1,
    'at exactly 40K, stop expanding even if the text minimum is unmet',
  )
  assert(
    calculateMessagesToKeepIndex(
      [covered, atLimit, user('next')],
      atLimit.uuid,
      budget,
    ) === 1,
    'keep the entire message that crosses 40K during backward expansion',
  )
  const call = assistantTool('uncovered-result')
  assert(
    calculateMessagesToKeepIndex(
      [covered, call, toolResult('uncovered-result'), atLimit],
      call.uuid,
      budget,
    ) === 1,
    'an oversized tail still pulls in the matching tool call',
  )
  const constraint = user('Only change the frontend. Never edit the database.')
  const tail = [
    constraint,
    assistantText('Understood'),
    user('x'.repeat(140_000)),
    assistantText('y'.repeat(140_000)),
    user('Continue'),
  ]
  const history = [user('Initial task'), covered, ...tail]
  assert(
    calculateMessagesToKeepIndex(history, covered.uuid, budget) === 2,
    'never drop an uncovered user constraint from a 70K tail',
  )

  // SM compact with filled notes
  const memPath = getSessionMemoryPath(SESSION_ID)
  fs.mkdirSync(path.dirname(memPath), { recursive: true })
  const filled = DEFAULT_SESSION_MEMORY_TEMPLATE.replace(
    '# Current State\n_What is actively being worked on right now? Pending tasks not yet completed. Immediate next steps._\n',
    '# Current State\n_What is actively being worked on right now? Pending tasks not yet completed. Immediate next steps._\nWorking on session-memory tests.\n',
  )
  fs.writeFileSync(memPath, filled)

  const malformed = filled.replace('# Key results', 'undefined')
  const repaired = repairSessionMemoryStructure(malformed, filled)
  assert(!!repaired, 'repairs a model edit with a missing section header')
  assert(
    validateSessionMemoryStructure(repaired!),
    'repaired Session Memory preserves required structure',
  )
  assert(
    !repaired!.split('\n').some(line => line.trim() === 'undefined'),
    'repair removes a bare undefined edit artifact',
  )

  const state = getSessionMemoryState(SESSION_ID)
  state.lastSummarizedMessageId = (msgs[2] as { uuid?: string }).uuid

  const sm = await trySessionMemoryCompaction({
    messages: msgs,
    sessionId: SESSION_ID,
    config: SM_CONFIG,
    estimateTokens: () => 100,
  })
  assert(!!sm, 'SM compact succeeds with notes file')
  assert(sm!.source === 'session_memory', 'source is session_memory')
  assert(
    sm!.messages.some(
      m =>
        isRoleMessage(m) &&
        m.role === 'user' &&
        typeof m.content === 'string' &&
        !!m.isCompactSummary,
    ),
    'includes compact summary message',
  )
  assert(sm!.messagesToKeep.length > 0, 'preserves messagesToKeep')
  const smBoundary = sm!.appendMessages.find(isCompactBoundaryMessage)
  assert(!!smBoundary, 'SM compact appends a compact boundary')
  assert(
    !!smBoundary!.compactMetadata.preservedSegment,
    'SM boundary references the preserved pre-boundary tail',
  )
  const keptUuids = new Set(
    sm!.messagesToKeep.map(message =>
      'uuid' in message ? message.uuid : undefined,
    ),
  )
  assert(
    !sm!.appendMessages.some(
      message => 'uuid' in message && keptUuids.has(message.uuid),
    ),
    'SM append events do not physically duplicate preserved messages',
  )

  // An extract that outlives the wait must not disable SM compact: notes and
  // the cursor are published together, so the previous generation is usable.
  state.lastSummarizedMessageId = (msgs[2] as { uuid?: string }).uuid
  state.inFlight = true
  state.extractionStartedAt = Date.now()
  process.env.SM_EXTRACT_WAIT_TIMEOUT_MS = '10'
  let smInFlight: Awaited<ReturnType<typeof trySessionMemoryCompaction>> = null
  try {
    smInFlight = await trySessionMemoryCompaction({
      messages: msgs,
      sessionId: SESSION_ID,
      config: SM_CONFIG,
      estimateTokens: () => 100,
    })
  } finally {
    delete process.env.SM_EXTRACT_WAIT_TIMEOUT_MS
    state.inFlight = false
    state.extractionStartedAt = undefined
  }
  assert(
    smInFlight?.source === 'session_memory',
    'SM compact proceeds while an extract is still in flight',
  )
  assert(
    (smInFlight?.messagesToKeep.length ?? 0) > 0,
    'in-flight SM compact still preserves a tail',
  )

  const provider: IProvider = {
    chatModel: () => ({}) as ReturnType<IProvider['chatModel']>,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'test-model',
    describe: () => 'test',
  }
  const runAgent: RunAgentFn = async () =>
    '<summary>manually steered full summary</summary>'
  const compactTools = { Bash: {} as AnyTool }
  // Exercise the automatic and API-overflow paths with the same 70K tail.
  // Cached usage drives the initial trigger, not the post-compact estimate.
  attachTokenUsage(tail.at(-2)!, { inputTokens: 170_000 })
  const oldThreshold = process.env.COMPACT_THRESHOLD_OVERRIDE
  try {
    for (const [threshold, aggressive, expected] of [
      [167_000, false, 'session_memory'],
      [60_000, false, 'full'],
      [60_000, true, 'full'],
    ] as const) {
      state.lastSummarizedMessageId = covered.uuid
      process.env.COMPACT_THRESHOLD_OVERRIDE = String(threshold)
      const prefixes: Message[][] = []
      const outcome = await compactIfNeeded(
        history.slice(),
        new EventBus(),
        noopWireEmitter,
        'test-model',
        process.cwd(),
        [],
        {
          force: aggressive,
          aggressive,
          sessionMemory: { ...SM_CONFIG, compactMaxTokens: budget.maxTokens },
          runAgent: async (_prompt, opts) => {
            prefixes.push(opts.messages ?? [])
            return '<summary>Only change the frontend. Never edit the database.</summary>'
          },
          cacheSafeParams: {
            systemPrompt: 'main',
            tools: compactTools,
            provider,
            model: 'test-model',
            forkContextMessages: history,
          },
        },
        undefined,
        provider,
        SESSION_ID,
      )
      assert(
        outcome.source === expected,
        `70K uncovered at ${threshold} (aggressive=${aggressive}) → ${expected}`,
      )
      const replay = getMessagesAfterCompactBoundary([
        ...history,
        ...(outcome.appendMessages ?? []),
      ])
      if (expected === 'session_memory') {
        assert(
          prefixes.length === 0 &&
            estimateConversationTokens(tail) > 70_000 &&
            replay.length === tail.length + 2 &&
            tail.every((m, i) => replay[i + 2] === m),
          'session memory preserves every uncovered message on replay without an LLM call',
        )
      } else {
        assert(
          prefixes.length === 1 &&
            prefixes[0]!.includes(constraint) &&
            replay.at(-1) === tail.at(-1),
          'oversized candidate routes the original constraint to full summarization and keeps pending input',
        )
      }
    }
  } finally {
    if (oldThreshold === undefined)
      delete process.env.COMPACT_THRESHOLD_OVERRIDE
    else process.env.COMPACT_THRESHOLD_OVERRIDE = oldThreshold
  }

  // Manual semantics: plain /compact may use SM; steering forces Full.
  state.lastSummarizedMessageId = msgs[2]!.uuid
  const plainManual = await compactIfNeeded(
    [...msgs],
    new EventBus(),
    noopWireEmitter,
    'test-model',
    process.cwd(),
    [],
    { force: true, trigger: 'manual', sessionMemory: SM_CONFIG },
    undefined,
    provider,
    SESSION_ID,
  )
  assert(
    plainManual.source === 'session_memory',
    'plain manual compact prefers Session Memory',
  )
  assert(
    plainManual.keptMessageCount === sm!.messagesToKeep.length,
    'manual Session Memory counts only the preserved original messages',
  )

  state.lastSummarizedMessageId = (msgs[2] as { uuid?: string }).uuid
  const steeredManual = await compactIfNeeded(
    [...msgs],
    new EventBus(),
    noopWireEmitter,
    'test-model',
    process.cwd(),
    [],
    {
      force: true,
      trigger: 'manual',
      instructions: 'focus on failures',
      sessionMemory: SM_CONFIG,
      runAgent,
      cacheSafeParams: {
        systemPrompt: 'main',
        tools: compactTools,
        provider,
        model: 'test-model',
        forkContextMessages: msgs,
      },
    },
    undefined,
    provider,
    SESSION_ID,
  )
  assert(
    steeredManual.source === 'full',
    'manual compact with instructions bypasses Session Memory',
  )
  assert(
    steeredManual.keptMessageCount === 0,
    'manual full compact does not count new transcript events as kept messages',
  )

  fs.rmSync(memPath)
  const smFallback = await compactIfNeeded(
    [...msgs],
    new EventBus(),
    noopWireEmitter,
    'test-model',
    process.cwd(),
    [],
    {
      force: true,
      trigger: 'manual',
      sessionMemory: SM_CONFIG,
      runAgent,
      cacheSafeParams: {
        systemPrompt: 'main',
        tools: compactTools,
        provider,
        model: 'test-model',
        forkContextMessages: msgs,
      },
    },
    undefined,
    provider,
    SESSION_ID,
  )
  assert(
    smFallback.source === 'full',
    'missing Session Memory falls back to Full compact',
  )
  fs.writeFileSync(memPath, filled)

  // Memory Edit tool path lock
  const { createMemoryFileEditTool } =
    await import('../services/session-memory/memoryEditTool.js')
  const edit = createMemoryFileEditTool(memPath)
  const denied = await (
    edit as unknown as { execute: (a: unknown) => Promise<string> }
  ).execute({
    file_path: '/tmp/not-allowed.md',
    old_string: 'a',
    new_string: 'b',
  })
  assert(
    typeof denied === 'string' && denied.includes('only'),
    'Edit tool denies other paths',
  )
  const allowed = await (
    edit as unknown as { execute: (a: unknown) => Promise<string> }
  ).execute({
    file_path: memPath,
    old_string: 'Working on session-memory tests.',
    new_string: 'Working on session-memory tests (edited).',
  })
  assert(
    typeof allowed === 'string' && allowed.startsWith('Edited'),
    'Edit tool allows memory path',
  )
  const afterEdit = fs.readFileSync(memPath, 'utf-8')
  assert(
    afterEdit.includes('Working on session-memory tests (edited).'),
    'Edit tool wrote memory file',
  )

  // Extract queue: sequential + latest-wins coalesce
  resetExtractQueues()
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>(r => {
    release = r
  })
  type TagArgs = { sessionId: string; tag: string }
  const runTagged = async (args: TagArgs) => {
    if (args.tag === 'a') {
      order.push(`start:${args.tag}`)
      await gate
      order.push(`end:${args.tag}`)
    } else {
      order.push(`run:${args.tag}`)
    }
    return { ok: true }
  }
  const slow = enqueueSessionExtract(
    { sessionId: SESSION_ID, tag: 'a' },
    false,
    runTagged,
  )
  await new Promise(r => setTimeout(r, 10))
  const mid = enqueueSessionExtract(
    { sessionId: SESSION_ID, tag: 'b' },
    false,
    runTagged,
  )
  const late = enqueueSessionExtract(
    { sessionId: SESSION_ID, tag: 'c' },
    false,
    runTagged,
  )
  release()
  const [ra, rb, rc] = await Promise.all([slow, mid, late])
  assert(ra.ok === true, 'first extract runs')
  assert(rb.error === 'coalesced', 'middle auto extract coalesced')
  assert(rc.ok === true, 'latest auto extract runs after first')
  assert(
    order.includes('run:c') && !order.includes('run:b'),
    `latest-wins ran c not b (order=${order.join(',')})`,
  )
  resetExtractQueues()

  await testDeletionBarrier()

  // Runtime cursor survives process/cache restart; transient locks do not.
  state.initialized = true
  state.tokensAtLastExtraction = 4321
  state.lastTriggerMessageId = (msgs[1] as { uuid?: string }).uuid
  state.lastSummarizedMessageId = (msgs[2] as { uuid?: string }).uuid
  state.notesGeneration = 7
  state.inFlight = true
  state.extractionEpoch = 9
  persistSessionMemoryState(SESSION_ID)
  assert(
    fs.existsSync(getSessionMemoryStatePath(SESSION_ID)),
    'writes persistent session-memory state',
  )
  evictSessionMemoryState(SESSION_ID)
  const restored = getSessionMemoryState(SESSION_ID)
  assert(restored.initialized, 'restores initialized state')
  assert(
    restored.tokensAtLastExtraction === 4321,
    'restores token extraction baseline',
  )
  assert(
    restored.lastTriggerMessageId === state.lastTriggerMessageId,
    'restores extraction trigger cursor',
  )
  assert(
    restored.lastSummarizedMessageId === state.lastSummarizedMessageId,
    'restores compaction cursor',
  )
  assert(restored.notesGeneration === 7, 'restores notes generation')
  assert(
    !restored.inFlight && restored.extractionEpoch === 0,
    'does not restore stale process-local extraction lock',
  )

  // Cleanup
  try {
    fs.rmSync(path.join(path.dirname(memPath), '..'), {
      recursive: true,
      force: true,
    })
  } catch {
    // ignore
  }
  unregisterSessionLocation(SESSION_ID)
  console.log('\nAll session-memory unit checks passed.')
}

async function testDeletionBarrier() {
  const home = fs.mkdtempSync(path.join(tmpdir(), 'sm-delete-'))
  const { id } = createSession({ agentHome: home, cwd: home })
  const notes = getSessionMemoryPath(id)
  const summary = getSessionMemoryState(id)
  let started!: (signal: AbortSignal) => void
  const signalReady = new Promise<AbortSignal>(resolve => {
    started = resolve
  })
  let finish!: () => void
  const gate = new Promise<void>(resolve => {
    finish = resolve
  })
  const running = extractSessionMemory({
    sessionId: id,
    messages: [user('remember this preference')],
    provider: {} as IProvider,
    modelId: 'mock',
    config: SM_CONFIG,
    force: true,
    cwd: home,
    runAgent: async (_prompt, options) => {
      started(options.abortSignal!)
      await gate // a provider that ignores cancellation until released
      return 'late summary'
    },
  })
  const signal = await signalReady
  let releaseOther!: () => void
  const otherGate = new Promise<void>(resolve => {
    releaseOther = resolve
  })
  const other = enqueueKeyedExtract(
    home,
    { sessionId: 'B' },
    false,
    async (_, s) => {
      await otherGate
      assert(!s.aborted, 'shared-directory peer was not aborted')
      return { ok: true }
    },
  )
  const order: string[] = []
  const queue = (sessionId: string, label: string, force = false) =>
    enqueueKeyedExtract(home, { sessionId }, force, async () => {
      order.push(label)
      return { ok: true }
    })
  const peer = queue('B', 'peer')
  const first = queue('B', 'first', true)
  const pending = queue(id, 'pending')
  const manual = queue(id, 'manual', true)
  const second = queue('B', 'second', true)
  const timedOut = await withSessionExtractsPaused(
    id,
    () => {
      throw new Error('cleanup must not run on timeout')
    },
    10,
  )
  assert(
    !timedOut && signal.aborted && fs.existsSync(notes),
    'timeout preserves data and signals the running summary',
  )
  assert(
    (await pending).error === 'cancelled' &&
      (await manual).error === 'cancelled',
    'pending auto and manual jobs cancelled',
  )
  assert(tryBeginTurn(id), 'timeout releases admission')
  assert(!(await deleteSession(id)), 'active turn prevents deletion')
  endTurn(id)

  const deleting = deleteSession(id)
  assert(
    !tryBeginTurn(id) && !(await deleteSession(id)),
    'delete excludes new turns and competing deletes',
  )
  assert(
    (await queue(id, 'late')).error === 'cancelled',
    'delete blocks new memory jobs',
  )
  assert(fs.existsSync(notes), 'files remain until the fork settles')
  finish()
  assert(
    await deleting,
    'deletion completes without waiting for the other session',
  )
  assert(
    (await running).error === 'cancelled' && summary.notesGeneration === 0,
    'late summary result not committed',
  )
  assert(!fs.existsSync(notes), 'summary removed after cancellation')
  releaseOther()
  await Promise.all([other, first, second, peer])
  assert(
    order.join(',') === 'first,second,peer',
    'manual FIFO and pending peer survive shared-directory cancellation',
  )
  fs.rmSync(home, { recursive: true, force: true })
}

main().catch(e => {
  console.error(e)
  process.exit(1)
})
