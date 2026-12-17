import { getInvokedSkillsForAgent } from '../skills/invoked-skills.js'
import type { CompactEnrichment } from '../services/compact/index.js'
import { ensureMessageUuid } from '../services/session-memory/index.js'
import {
  createAttachmentMessage,
  createMetaUserMessage,
} from './message-factory.js'
import { extractPartialResult } from '../tools/AgentTool/finalizeAgentTool.js'
import { getDeferredToolsDeltaAttachments } from '../tools/ToolSearchTool/deferredToolsDelta.js'
import { finalizeInterruptedTurn } from '../utils/interrupt.js'
import { wrapInSystemReminder } from '../utils/system-reminder.js'
import type { TodoItem } from './types.js'
import type { IProvider } from '../services/llm/types.js'
import type { ConcurrencyPolicyFn } from './concurrency-policy.js'
import type {
  QueryOptions,
  QueryResult,
  QueryStopReason,
} from './query/types.js'
import {
  MAX_TRUNCATION_RECOVERIES,
  agentLogTag,
  buildTruncationReminder,
  escalatedMaxOutputTokens,
  getMaxOutputTokens,
} from './query/helpers.js'
import {
  hookResultMessages,
  hookStopNotice,
  hookStoppedMessage,
} from './hooks/messages.js'
import { productionDeps } from './query/deps.js'
import type { StreamResult } from './agent/streamConsumer.js'
import type { ToolUseSummary } from '../services/toolUseSummary/toolUseSummaryGenerator.js'
import { emitTurnEnd } from './query/post-turn.js'
import { getQueryMessages } from './query/pre-turn.js'
import { createDumpRecorder } from './query/run-step.js'
import { stopHookBlockCap, stopHookBlockWarning } from './query/stop-hooks.js'
import type { Continue, Terminal } from './query/transitions.js'
import {
  BASH_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../constants/tool_names.js'
import {
  compactionLimits,
  createAutoCompactTracking,
  RAPID_REFILL_ERROR,
  tokenCountWithEstimation,
} from '../services/compact/index.js'
import {
  noticeFromBusEvent,
  tapEventBus,
  usageFromBusEvent,
  type QueryEvent,
  type SystemNotice,
} from './query/events.js'
import {
  isUserQueuedMessage,
  takeQueuedCommands,
} from '../utils/attachments/queued-commands.js'

const MALFORMED_TOOL_RETRY_LIMIT = 2

/** Plan approved — any of these in the same turn counts as implementation started. */
const PLAN_IMPLEMENTATION_TOOLS = new Set([
  WRITE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  BASH_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
])

/** Cross-iteration state. Each transition starts from nextStep, not stale state. */
type State = {
  /** 1-based; the step index on the wire and in logs is `turnCount - 1`. */
  turnCount: number
  /** Consecutive steps that stopped at the output token limit. */
  maxOutputTokensRecoveryCount: number
  /** Raised output cap for continuations; undefined uses the default. */
  maxOutputTokensOverride: number | undefined
  /** The endpoint refused a raised cap; continuations stay at the default. */
  outputCapRejected: boolean
  /** The main model stayed overloaded; requests go to the fallback model. */
  usingFallbackModel: boolean
  /** The user approved a plan and no implementation tool has run since. */
  planBuildPending: boolean
  /** Matches the current model, mode and tool capabilities. */
  systemPrompt: string
  /** Text of the latest step that produced any. */
  finalText: string
  /**
   * The model is answering Stop hook feedback. Passed to the next Stop hook
   * as `stop_hook_active` so it can let the turn end instead of looping.
   */
  stopHookActive: boolean
  /**
   * The label being written for the previous step's tool calls. It is
   * collected once the next step is done, so the small model works while
   * the main one does.
   */
  pendingToolUseSummary: Promise<ToolUseSummary | null> | undefined
  /** Why the previous iteration continued; undefined on the first. */
  transition: Continue | undefined
}

function stopReasonOf(terminal: Terminal): QueryStopReason {
  switch (terminal.reason) {
    case 'completed':
    case 'hook_stopped':
    case 'stop_hook_prevented':
      return 'completed'
    case 'aborted_streaming':
    case 'aborted_tools':
      return 'aborted'
    case 'max_turns':
      return 'max_steps'
    case 'model_error':
    case 'max_output_tokens':
    case 'blocking_limit':
    case 'rapid_refill_breaker':
      return 'error'
  }
}

/** Runs {@link queryEvents} to the end and returns its result. */
export async function query(opts: QueryOptions): Promise<QueryResult> {
  const events = queryEvents(opts)
  while (true) {
    const next = await events.next()
    if (next.done) return next.value
  }
}

/**
 * Unified agent query loop. Callers seed `messages` before invoking;
 * `runAgent` appends the user turn. Everything appended to `messages` is
 * also yielded, in order, as a `message` event.
 */
export async function* queryEvents(
  opts: QueryOptions,
): AsyncGenerator<QueryEvent, QueryResult> {
  const {
    tools,
    systemPrompt,
    eventBus,
    wire,
    messages,
    maxSteps,
    model,
    subagentNames,
    deferredToolPool,
    getToolDefinition,
    canUseTool,
    hooks,
    concurrencyPolicy,
    sessionId,
    toolUseContext,
    refreshSystemPrompt,
    provider: configuredProvider,
    cwd,
    compaction,
    sessionMemory,
    onFullCompaction,
    onAfterStep,
    onStepCommitted,
    onTurnEnd,
    logLabel,
    abortSignal,
    memoryPrefetch,
    runAgent,
    turnProfiler,
  } = opts
  const deps = opts.deps ?? productionDeps()

  // Callers checkpoint at their own boundary (e.g. once for all Stop feedback).
  function appendMetaMessage(content: string): void {
    messages.push(ensureMessageUuid(createMetaUserMessage(content)))
  }

  const pendingQueryEvents: QueryEvent[] = []
  function reportNotice(notice: SystemNotice): void {
    // Shown right away: a retry notice is only useful while the retry waits.
    wire.notice(notice)
    pendingQueryEvents.push({ type: 'notice', notice })
  }

  // Only what this loop's own phases report; the session bus is shared.
  const loopBus = tapEventBus(eventBus, (event, data) => {
    if (event === 'usage') {
      pendingQueryEvents.push({ type: 'usage', usage: usageFromBusEvent(data) })
      return
    }
    const notice = noticeFromBusEvent(event, data)
    if (notice) reportNotice(notice)
  })
  const onCompacted: QueryOptions['onFullCompaction'] = rows => {
    pendingQueryEvents.push({ type: 'compaction', messages: rows })
    onFullCompaction?.(rows)
  }
  // The fork's input prefix is for cache reuse, never a source of answers.
  // Unlike the event cursor, this boundary also excludes the seeded prompt.
  const outputStart = messages.length
  const partialResult = () =>
    extractPartialResult(
      opts.querySource ? messages.slice(outputStart) : messages,
    )
  let emittedUpTo = opts.newMessagesFrom ?? outputStart
  function* flush(): Generator<QueryEvent> {
    while (pendingQueryEvents.length > 0) yield pendingQueryEvents.shift()!
    while (emittedUpTo < messages.length) {
      yield { type: 'message', message: messages[emittedUpTo++]! }
    }
  }

  if (!configuredProvider) {
    throw new Error('query requires a request-scoped provider')
  }
  const provider = configuredProvider
  const resolvedModel = model ?? provider.defaultModelId()
  const fallback = opts.fallbackProvider
    ? {
        provider: opts.fallbackProvider,
        model: opts.fallbackProvider.defaultModelId(),
      }
    : undefined
  /** The model requests go to: the fallback once the loop has switched to it. */
  const modelFor = (
    usingFallbackModel: boolean,
  ): { provider: IProvider; model: string } =>
    usingFallbackModel && fallback
      ? fallback
      : { provider, model: resolvedModel }

  let currentTodos: TodoItem[] = toolUseContext?.session.todos ?? []
  const unsubTodo = eventBus.on('todo_update', data => {
    currentTodos = (data as { todos: TodoItem[] }).todos
  })

  let activeTools = { ...tools }
  if (toolUseContext) {
    toolUseContext.options.tools = activeTools
  }
  let pool = deferredToolPool ? { ...deferredToolPool } : undefined
  const toolPolicy: ConcurrencyPolicyFn = concurrencyPolicy ?? (() => false)

  const compactEnrichment: CompactEnrichment | undefined = toolUseContext
    ? {
        get toolNames() {
          return Object.keys(activeTools)
        },
        getDeferredToolNames: () => Object.keys(pool ?? {}),
        getInvokedSkills: () =>
          getInvokedSkillsForAgent(toolUseContext.session, null),
      }
    : undefined

  /**
   * Raised by tools while a step runs. The handlers only take notes; the
   * loop folds them into `state` when the next iteration starts.
   */
  const pendingEvents: { planApproved: boolean; mode: string | undefined } = {
    planApproved: false,
    mode: undefined,
  }

  const unsubPlanReady = eventBus.on('plan_ready', data => {
    if ((data as { approved?: boolean }).approved) {
      pendingEvents.planApproved = true
    }
  })

  const unsubMode = eventBus.on('mode_changed', data => {
    const newMode = (data as { mode?: string }).mode
    if (!newMode) return
    pendingEvents.mode = newMode
  })

  const promptContext = (usingFallback: boolean) => ({
    modelId: modelFor(usingFallback).model,
    usingFallback,
    tools: activeTools,
    deferredToolPool: pool,
  })

  const refreshCurrentPrompt = async (current: State): Promise<string> => {
    if (!refreshSystemPrompt) return current.systemPrompt
    try {
      return await refreshSystemPrompt(
        promptContext(current.usingFallbackModel),
      )
    } catch (err) {
      console.warn(
        `[${agentLogTag(logLabel)}] system prompt refresh failed -- keeping the previous prompt: ${err instanceof Error ? err.message : String(err)}`,
      )
      return current.systemPrompt
    }
  }

  const applyPendingEvents = async (current: State): Promise<State> => {
    const { planApproved, mode } = pendingEvents
    if (!planApproved && mode === undefined) return current
    pendingEvents.planApproved = false
    pendingEvents.mode = undefined

    return {
      ...current,
      planBuildPending: current.planBuildPending || planApproved,
      systemPrompt:
        mode !== undefined
          ? await refreshCurrentPrompt(current)
          : current.systemPrompt,
    }
  }

  const stepLimit =
    typeof maxSteps === 'number' && maxSteps > 0
      ? maxSteps
      : Number.POSITIVE_INFINITY

  const dumpPrompts = createDumpRecorder(sessionId, logLabel)
  let autoCompactTracking = createAutoCompactTracking()
  // Only a completed tool round replenishes these independent retry budgets.
  let malformedToolRetries = 0
  let retriedEmptyResponse = false
  let consecutiveStopBlocks = 0

  let state: State = {
    turnCount: 1,
    maxOutputTokensRecoveryCount: 0,
    maxOutputTokensOverride: undefined,
    outputCapRejected: false,
    usingFallbackModel: false,
    planBuildPending: false,
    systemPrompt,
    finalText: '',
    stopHookActive: false,
    pendingToolUseSummary: undefined,
    transition: undefined,
  }
  const transitions: Continue[] = []

  /** Asks the small model for a label; settles to null when it has none. */
  const summarizeToolUse = (
    stepResult: StreamResult,
    summarizer: NonNullable<QueryOptions['toolUseSummary']>,
  ): Promise<ToolUseSummary | null> => {
    const precedingToolUseIds = stepResult.toolCalls.map(tc => tc.toolCallId)
    return deps
      .generateToolUseSummary({
        tools: stepResult.toolCalls.map(tc => ({
          name: tc.toolName,
          input: tc.input,
          output:
            stepResult.toolResults.find(tr => tr.toolCallId === tc.toolCallId)
              ?.result ?? null,
        })),
        provider: summarizer.provider,
        model: summarizer.model,
        signal: abortSignal,
        lastAssistantText: stepResult.text || undefined,
      })
      .then(summary => (summary ? { summary, precedingToolUseIds } : null))
      .catch(() => null)
  }

  /**
   * The only way out of the loop. Emits the turn's single result event (an
   * abort has its interrupt marker instead) and returns the outcome. Todos
   * are left as the model last wrote them on every exit.
   */
  function* finish(
    terminal: Terminal,
    text: string,
  ): Generator<QueryEvent, QueryResult> {
    // Only terminal errors belong in history, not recoverable retry notices.
    function reportError(message: string) {
      messages.push(createAttachmentMessage({ type: 'turn_error', message }))
      wire.error(message)
    }

    switch (terminal.reason) {
      case 'completed':
        wire.done()
        break
      case 'hook_stopped':
      case 'stop_hook_prevented':
        // Say why the turn ended here; nothing else on screen would.
        wire.textDelta(`\n\n${terminal.notice}`)
        wire.done()
        break
      case 'max_turns':
        if (terminal.summarized) wire.done()
        else if (!opts.querySource)
          reportError(`Reached max steps (${stepLimit})`)
        break
      case 'model_error':
        reportError(terminal.error)
        break
      case 'rapid_refill_breaker':
        reportError(RAPID_REFILL_ERROR)
        break
      case 'blocking_limit':
        reportError(
          `The conversation (~${terminal.currentTokens.toLocaleString()} tokens) no longer fits this model's context ` +
            `(limit ${terminal.blockingLimit.toLocaleString()}). Run /compact or start a new conversation.`,
        )
        break
      case 'max_output_tokens': {
        const hits = state.maxOutputTokensRecoveryCount + 1
        reportError(
          `The response stopped at the output token limit ${hits} times in a row and is incomplete. ` +
            'Ask for the remaining part, or split the task into smaller pieces.' +
            (state.maxOutputTokensOverride === undefined &&
            !state.outputCapRejected
              ? ' To allow longer responses, set maxOutputTokens on the model in settings.json.'
              : ''),
        )
        break
      }
      case 'aborted_streaming':
      case 'aborted_tools':
        // The interrupt marker was written where the abort was noticed.
        break
    }
    const reason = stopReasonOf(terminal)
    emitTurnEnd(
      sessionId,
      onTurnEnd,
      {
        messages: getQueryMessages({
          messages,
          sessionId,
          querySource: opts.querySource,
        }),
        systemPrompt: state.systemPrompt,
        tools: { ...activeTools },
        ...modelFor(state.usingFallbackModel),
        sessionId,
        cwd,
      },
      reason,
    )
    yield* flush()
    return { finalText: text, messages, reason, terminal, transitions }
  }

  // Preserve the valid transcript prefix, including any completed tool pairs.
  async function* finishModelError(error: string, text: string) {
    await onStepCommitted?.(messages)
    return yield* finish({ reason: 'model_error', error }, text)
  }

  try {
    while (true) {
      state = await applyPendingEvents(state)
      yield* flush()
      const {
        turnCount,
        maxOutputTokensRecoveryCount,
        maxOutputTokensOverride,
        outputCapRejected: capRejectedBefore,
        usingFallbackModel,
        planBuildPending,
        finalText: priorText,
        stopHookActive,
        pendingToolUseSummary,
        transition,
      } = state
      if (transition) transitions.push(transition)
      const step = turnCount - 1
      const requestModel = modelFor(usingFallbackModel)

      /** Abort noticed between requests: nothing in flight to salvage. */
      const finishInterrupted = () =>
        finish(
          { reason: 'aborted_streaming' },
          finalizeInterruptedTurn(messages, wire, {
            toolUse: false,
            finalText: priorText,
            signal: abortSignal,
          }),
        )

      if (turnCount > stepLimit) {
        // Forks have a hard turn budget. A generic progress report is not a
        // compact summary, and memory forks cannot edit with tools disabled.
        if (opts.querySource) {
          return yield* finish(
            { reason: 'max_turns', turnCount, summarized: false },
            '',
          )
        }
        const text = partialResult() ?? priorText
        console.log(
          `[agent] maxSteps=${stepLimit} reached — forcing final answer (tools disabled)`,
        )
        const summary = await deps.forceFinalAnswerOnMaxSteps({
          messages,
          systemPrompt: state.systemPrompt,
          provider: requestModel.provider,
          resolvedModel: requestModel.model,
          eventBus: loopBus,
          wire,
          step: stepLimit,
          currentTodos,
          readFileState: toolUseContext?.readFileState,
          cwd,
          compaction,
          sessionMemory,
          sessionId,
          onFullCompaction: onCompacted,
          compactEnrichment,
        })
        return yield* finish(
          { reason: 'max_turns', turnCount, summarized: summary !== '' },
          summary || text,
        )
      }

      if (abortSignal?.aborted) return yield* finishInterrupted()
      wire.stepStart(step)
      const stepStart = Date.now()

      // Never change the executor's catalog while a step is in flight.
      const refreshed = opts.refreshTools?.()
      if (refreshed) {
        activeTools = { ...refreshed.tools }
        pool = refreshed.deferredToolPool
          ? { ...refreshed.deferredToolPool }
          : undefined
        state.systemPrompt = await refreshCurrentPrompt(state)
        if (toolUseContext) {
          toolUseContext.options.tools = activeTools
          toolUseContext.deferredToolNames = Object.keys(pool ?? {})
          for (const delta of getDeferredToolsDeltaAttachments(
            toolUseContext,
            messages,
          )) {
            messages.push(createAttachmentMessage(delta))
          }
        }
      }

      const activeMessages = await deps.preTurn({
        messages,
        querySource: opts.querySource,
        abortSignal,
        autoCompactTracking,
        eventBus: loopBus,
        wire,
        step,
        resolvedModel: requestModel.model,
        provider: requestModel.provider,
        currentTodos,
        cwd,
        compaction,
        sessionMemory,
        sessionId,
        onFullCompaction: onCompacted,
        compactEnrichment,
        logLabel,
        readFileState: toolUseContext?.readFileState,
        runAgent,
        systemPrompt: state.systemPrompt,
        tools: activeTools,
      })

      yield* flush()
      if (abortSignal?.aborted) return yield* finishInterrupted()
      if (activeMessages === 'rapid_refill_breaker') {
        return yield* finish({ reason: activeMessages }, priorText)
      }

      // Don't repeat a failed summary via reactive compaction. After a
      // successful micro pass the last API usage still includes old tool
      // payloads, so don't use that stale baseline to veto the smaller turn.
      // Summary forks need the prefix that triggered compaction. Let the
      // provider decide whether it fits instead of blocking them on an estimate.
      const limits = compactionLimits(compaction, requestModel.provider)
      if (
        opts.querySource !== 'session_memory' &&
        opts.querySource !== 'compact' &&
        (!limits.autoCompactEnabled ||
          autoCompactTracking.consecutiveFailures > 0)
      ) {
        const currentTokens = tokenCountWithEstimation(activeMessages).total
        if (currentTokens >= limits.blockingLimit) {
          reportNotice({
            kind: 'context_blocked',
            current_tokens: currentTokens,
            blocking_limit: limits.blockingLimit,
          })
          return yield* finish(
            {
              reason: 'blocking_limit',
              currentTokens,
              blockingLimit: limits.blockingLimit,
            },
            priorText,
          )
        }
      }

      wire.turnState('requesting', 'model.request', 'Waiting for model')
      const requestPool = pool
      const stepResult = await deps.runStep({
        messages,
        modelMessages: activeMessages,
        expectVisibleResponse: opts.expectVisibleResponse,
        tools: activeTools,
        systemPrompt: state.systemPrompt,
        provider: requestModel.provider,
        resolvedModel: requestModel.model,
        fallback: usingFallbackModel ? undefined : fallback,
        getFallbackSystemPrompt:
          !usingFallbackModel && fallback && refreshSystemPrompt
            ? () => refreshSystemPrompt(promptContext(true))
            : undefined,
        eventBus: loopBus,
        wire,
        subagentNames,
        step,
        stepStart,
        currentTodos,
        concurrencyPolicy: toolPolicy,
        isolateToolFailures: opts.isolateToolFailures,
        getToolDefinition,
        getDeferredTool: requestPool ? name => requestPool[name] : undefined,
        canUseTool,
        hooks,
        cwd,
        compaction,
        querySource: opts.querySource,
        sessionMemory,
        sessionId,
        onFullCompaction: rows => {
          // A successful reactive recovery starts a fresh automatic chain.
          autoCompactTracking = createAutoCompactTracking()
          onCompacted(rows)
        },
        compactEnrichment,
        logLabel,
        agentId: opts.agentId,
        abortSignal,
        readFileState: toolUseContext?.readFileState,
        dumpPrompts,
        runAgent,
        turnProfiler,
        maxOutputTokensOverride,
      })
      yield* flush()

      if (stepResult.aborted) {
        return yield* finish(
          {
            reason:
              stepResult.abortPhase === 'tools'
                ? 'aborted_tools'
                : 'aborted_streaming',
          },
          partialResult() ?? (priorText || stepResult.text || ''),
        )
      }

      // The switch holds for the rest of the query. What was learned about
      // the main model's output cap says nothing about the fallback's.
      const fellBack = stepResult.modelFallback === true
      const onFallbackModel = usingFallbackModel || fellBack
      const stepModel = modelFor(onFallbackModel)
      // Recorded at once so an exit from this very step reports the model
      // that actually answered.
      if (fellBack) {
        state = {
          ...state,
          usingFallbackModel: true,
          systemPrompt: stepResult.fallbackSystemPrompt ?? state.systemPrompt,
        }
      }
      const activeSystemPrompt = state.systemPrompt

      // A truncated step is recoverable even when a tool input was cut off:
      // fall through so the committed prefix gets a continuation nudge below.
      if (!stepResult.completedCleanly && !stepResult.truncated) {
        // An abort that raced the failure is still an abort.
        if (abortSignal?.aborted) return yield* finishInterrupted()
        return yield* finishModelError(
          stepResult.completionError ??
            'Upstream stream ended before the response completed.',
          partialResult() ?? (priorText || stepResult.text || ''),
        )
      }

      // Tools are settled; show planning while the step is committed so the UI
      // has no status gap between the last tool row and the next request.
      if (stepResult.toolCalls.length > 0) wire.thinking()

      // The label for the previous step's tools had this whole step to be
      // written. It goes to the UI and, for reloads, into the transcript.
      if (pendingToolUseSummary) {
        const summary = await pendingToolUseSummary
        if (summary) {
          wire.toolUseSummary(summary.summary, summary.precedingToolUseIds)
          messages.push(
            createAttachmentMessage({ type: 'tool_use_summary', ...summary }),
          )
        }
      }

      const { toolCalls } = stepResult
      const emptyResponse =
        opts.expectVisibleResponse && stepResult.emptyResponse
      const finalText =
        emptyResponse || stepResult.missingToolCall
          ? priorText
          : stepResult.text || priorText
      const outputCapRejected =
        !fellBack &&
        (capRejectedBefore || stepResult.outputCapRejected === true)

      // Reset one-step overrides and consumed summaries. Each branch must
      // explicitly decide what happens to the pending plan and Stop feedback.
      const nextStep = {
        turnCount: turnCount + 1,
        maxOutputTokensRecoveryCount: 0,
        maxOutputTokensOverride: undefined,
        outputCapRejected,
        usingFallbackModel: onFallbackModel,
        systemPrompt: activeSystemPrompt,
        finalText,
        pendingToolUseSummary: undefined,
      }

      // Recover in the same step, before after-step callbacks and Stop hooks.
      // A pending plan already has a more specific implementation reminder.
      const retryEmpty =
        emptyResponse && !retriedEmptyResponse && !planBuildPending
      if (stepResult.missingToolCall || retryEmpty) {
        if (abortSignal?.aborted) return yield* finishInterrupted()
        if (retryEmpty) {
          retriedEmptyResponse = true
          appendMetaMessage(
            wrapInSystemReminder(
              '[Your previous response had no visible output. Please continue and produce a user-visible response.]',
            ),
          )
        } else {
          if (malformedToolRetries >= MALFORMED_TOOL_RETRY_LIMIT) {
            return yield* finishModelError(
              `The model reported a tool call but returned none after ${MALFORMED_TOOL_RETRY_LIMIT} retries.`,
              priorText,
            )
          }
          malformedToolRetries++
          appendMetaMessage(
            wrapInSystemReminder(
              'The previous response failed to produce a valid tool call. Please retry the tool call now.',
            ),
          )
        }
        await onStepCommitted?.(messages)
        wire.thinking()
        state = {
          ...nextStep,
          turnCount,
          maxOutputTokensRecoveryCount: retryEmpty
            ? maxOutputTokensRecoveryCount
            : 0,
          maxOutputTokensOverride:
            retryEmpty && !fellBack && !outputCapRejected
              ? maxOutputTokensOverride
              : undefined,
          planBuildPending,
          stopHookActive,
          transition: retryEmpty
            ? { reason: 'empty_response_retry' }
            : { reason: 'malformed_tool_use_retry' },
        }
        continue
      }

      await deps.postTurn({
        step,
        stepResult,
        messages,
        activeTools,
        deferredPool: pool,
        eventBus: loopBus,
        memoryPrefetch,
        toolUseContext,
        sessionId,
        querySource: opts.querySource,
        onAfterStep,
        activeSystemPrompt,
        provider: stepModel.provider,
        resolvedModel: stepModel.model,
        cwd,
        logLabel,
      })
      await onStepCommitted?.(messages)

      // A PreToolUse / PostToolUse hook answered `continue: false`. The tool
      // results are committed; the model is not asked again.
      if (stepResult.hookStopped !== undefined) {
        return yield* finish(
          {
            reason: 'hook_stopped',
            notice: hookStopNotice(stepResult.hookStopped),
          },
          partialResult() ?? finalText,
        )
      }

      // Implementation has begun, so no kickoff is owed -- also when the
      // approval arrived during this very step and is still waiting in
      // `pendingEvents`.
      const implementing = toolCalls.some(tc =>
        PLAN_IMPLEMENTATION_TOOLS.has(tc.toolName),
      )
      if (implementing && (planBuildPending || pendingEvents.planApproved)) {
        pendingEvents.planApproved = false
        console.log(
          '[agent] plan approved -- implementation tool called, skipping build kickoff',
        )
      }
      const kickoffOwed = planBuildPending && !implementing

      // A cut that only followed complete tool calls needs no nudge: their
      // results carry the turn forward like any other tool step.
      const cutOff =
        stepResult.truncated &&
        (toolCalls.length === 0 || !!stepResult.truncatedToolNames?.length)
      if (cutOff) {
        if (maxOutputTokensRecoveryCount >= MAX_TRUNCATION_RECOVERIES) {
          console.warn(
            `[${agentLogTag(logLabel)}] output token limit hit ${maxOutputTokensRecoveryCount + 1} times in a row -- giving up`,
          )
          return yield* finish(
            { reason: 'max_output_tokens' },
            partialResult() ?? finalText,
          )
        }
        const attempt = maxOutputTokensRecoveryCount + 1
        const override = outputCapRejected
          ? undefined
          : ((fellBack ? undefined : maxOutputTokensOverride) ??
            escalatedMaxOutputTokens(
              compaction?.maxOutputTokens ?? getMaxOutputTokens(),
              stepModel.provider.maxOutputTokenCap?.(),
            ))
        messages.push(buildTruncationReminder(stepResult.truncatedToolNames))
        console.log(
          `[${agentLogTag(logLabel)}] output token limit hit -- continuation ${attempt}/${MAX_TRUNCATION_RECOVERIES}` +
            (stepResult.truncatedToolNames?.length
              ? ` (dropped tool input: ${stepResult.truncatedToolNames.join(', ')})`
              : '') +
            (override ? `, maxOutputTokens=${override}` : ''),
        )
        wire.thinking()
        state = {
          ...nextStep,
          maxOutputTokensRecoveryCount: attempt,
          maxOutputTokensOverride: override,
          planBuildPending: kickoffOwed,
          stopHookActive,
          transition: { reason: 'max_output_tokens_recovery', attempt },
        }
        continue
      }

      if (toolCalls.length === 0) {
        if (!kickoffOwed) {
          // After a second empty reply, don't pick up an earlier turn's answer.
          const answer = emptyResponse
            ? priorText
            : (partialResult() ?? finalText)
          // The model is done. Stop hooks may end the turn with a reason of
          // their own, or send it back to work with feedback.
          if (hooks?.has('Stop')) {
            wire.turnState('tool-use', 'hooks.stop', 'Running Stop hooks')
            const stop = await hooks.stop(stopHookActive, abortSignal)
            if (abortSignal?.aborted) return yield* finishInterrupted()
            const notes = hookResultMessages(stop)
            for (const note of notes) {
              messages.push(ensureMessageUuid(note))
            }
            if (notes.length > 0) await onStepCommitted?.(messages)
            if (stop.preventContinuation) {
              return yield* finish(
                {
                  reason: 'stop_hook_prevented',
                  notice: hookStopNotice(hookStoppedMessage(stop)),
                },
                answer,
              )
            }
            if (stop.blockingErrors.length > 0) {
              // Count blocked rounds, not errors. If both limits hit, the
              // existing maxSteps path at the top of the loop takes priority.
              consecutiveStopBlocks++
              const cap = stopHookBlockCap()
              if (
                nextStep.turnCount <= stepLimit &&
                cap > 0 &&
                consecutiveStopBlocks > cap
              ) {
                reportNotice(stopHookBlockWarning(consecutiveStopBlocks))
                return yield* finish({ reason: 'completed' }, answer)
              }
              for (const { blockingError } of stop.blockingErrors) {
                appendMetaMessage(`Stop hook feedback:\n${blockingError}`)
              }
              await onStepCommitted?.(messages)
              console.log(
                `[${agentLogTag(logLabel)}] Stop hook blocked the ending -- continuing with its feedback`,
              )
              wire.thinking()
              state = {
                ...nextStep,
                planBuildPending: false,
                stopHookActive: true,
                transition: { reason: 'stop_hook_blocking' },
              }
              continue
            }
          }
          return yield* finish({ reason: 'completed' }, answer)
        }
        appendMetaMessage(`<system-reminder>
The user approved your plan and expects implementation to start now.
Do not reply with a summary or status update only -- call TodoWrite, Write, Edit, or Bash to make the first code change from the approved plan.
</system-reminder>`)
        console.log(
          '[agent] plan approved but no tools called -- forcing implementation step',
        )
        wire.thinking()
        state = {
          ...nextStep,
          planBuildPending: false,
          stopHookActive: false,
          transition: { reason: 'plan_build_kickoff' },
        }
        continue
      }

      // One completed tool round, regardless of parallel calls or request retries.
      malformedToolRetries = 0
      retriedEmptyResponse = false
      consecutiveStopBlocks = 0 // The hook's stop_hook_active flag stays set.
      if (autoCompactTracking.turnsSinceCompact !== undefined) {
        autoCompactTracking.turnsSinceCompact++
      }

      // Hand over what was queued while the tools ran: messages the user
      // sent during the turn and anything else marked for the next round.
      // Task notifications ('later') wait for the turn to end, unless the
      // host has no queue processor to answer them then. The main agent
      // takes what is addressed to nobody, a subagent only what is
      // addressed to it.
      // A forced final report cannot act on a new request. Leave it
      // unacknowledged so the host can deliver it on the next normal turn.
      const drainsQueue =
        nextStep.turnCount <= stepLimit &&
        (toolUseContext !== undefined || opts.agentId)
      if (sessionId && drainsQueue && !abortSignal?.aborted) {
        const { commands: queuedCommands, messages: queuedMessages } =
          takeQueuedCommands(sessionId, opts.agentId)
        if (queuedCommands.length > 0) {
          messages.push(...queuedMessages)
          if (!opts.agentId) {
            // A message the user typed is one they can rewind to: say which
            // transcript message it became.
            const savedAs = new Map(
              queuedMessages
                .filter(isUserQueuedMessage)
                .map(message => [message.attachment.source_uuid, message.uuid]),
            )
            for (const command of queuedCommands) {
              wire.queuedCommand(
                command,
                command.uuid ? savedAs.get(command.uuid) : undefined,
              )
            }
          }
          await onStepCommitted?.(messages)
          console.log(
            `[${agentLogTag(logLabel)}] ${queuedCommands.length} queued command(s) handed over between tool rounds`,
          )
        }
      }

      // Start the label for this step's tools without waiting for it: the
      // next request goes out now.
      const nextPendingToolUseSummary =
        opts.toolUseSummary && !abortSignal?.aborted
          ? summarizeToolUse(stepResult, opts.toolUseSummary)
          : undefined

      state = {
        ...nextStep,
        planBuildPending: kickoffOwed,
        stopHookActive,
        pendingToolUseSummary: nextPendingToolUseSummary,
        transition: { reason: 'next_turn' },
      }
    }
  } catch (err) {
    // What was appended before the failure still belongs to the transcript.
    yield* flush()
    throw err
  } finally {
    unsubPlanReady()
    unsubMode()
    unsubTodo()
  }
}
