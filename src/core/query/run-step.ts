import { streamText, type LanguageModel } from 'ai'
import {
  attachTokenUsage,
  compactIfNeeded,
  compactionLimits,
  tokenCountWithEstimation,
  toAttachedUsage,
} from '../../services/compact/index.js'
import { ReadBudget } from '../../utils/read/read-budget.js'
import {
  checkResponseForCacheBreak,
  recordPromptState,
} from '../../services/api/prompt-cache-break-detection.js'
import type {
  AttachedTokenUsage,
  CompactEnrichment,
} from '../../services/compact/index.js'
import {
  ensureMessageUuid,
  ensureMessageUuids,
} from '../../services/session-memory/index.js'
import {
  isContextLengthError,
  failedAttemptCount,
  isInvalidRequestError,
  isOverloadedError,
  parseMaxTokensContextOverflowError,
} from '../stream-errors.js'
import type {
  AgentOptions,
  AssistantMessage,
  Message,
  RoleMessage,
  RunAgentFn,
  TodoItem,
} from '../types.js'
import { createCacheSafeParams } from '../forked-agent.js'
import type { IProvider } from '../../services/llm/types.js'
import { StreamIdleTimeoutError } from '../../services/llm/stream-watchdog.js'
import { createAssistantMessage } from '../message-factory.js'
import { sanitizeReasoningParts } from '../agent/messageSanitize.js'
import { prepareRequestMessages } from '../agent/prepareMessagesForApi.js'
import { systemWithCacheBreakpoint } from '../agent/cacheControl.js'
import { consumeStream, type StreamResult } from '../agent/streamConsumer.js'
import type { WireEmitter } from '../wire-emitter.js'
import { stripToolExecute } from '../agent/prepareTools.js'
import { buildToolMessage } from '../../services/tools/tool_execution.js'
import { enforceToolResultBudget } from '../../services/tool-storage/message-budget.js'
import { StreamingToolExecutor } from '../../services/tools/StreamingToolExecutor.js'
import {
  allowAllTools,
  type CanUseToolFn,
} from '../../utils/permissions/can-use-tool.js'
import type { ToolUseContext } from '../agent/tool-use-context.js'
import { createAbortController } from '../../utils/abortController.js'
import {
  appendUserInterruption,
  commitPartialStreamToHistory,
  partialAssistantContent,
} from '../../utils/interrupt.js'
import { abortReasonFromSignal } from '../turn-abort-registry.js'
import { profileCheckpoint } from '../../utils/startupProfiler.js'
import {
  createDumpPromptsRecorder,
  createNoopDumpPromptsRecorder,
  isDumpPromptsEnabled,
  toolsForDump,
  type DumpPromptsRecorder,
} from '../../services/api/dumpPrompts.js'
import type { ConcurrencyPolicyFn } from '../concurrency-policy.js'
import type { HookRunner } from '../hooks/hooks.js'
import type { AnyTool } from '../types.js'
import {
  agentLogTag,
  getMaxOutputTokens,
  maxTokensOverrideFromError,
  MAX_OVERFLOW_RETRIES,
  MAX_OVERLOADED_RETRIES,
} from './helpers.js'
import {
  MAX_REQUEST_RETRIES,
  MAX_RETRY_WAIT_MS,
  isRetryableRequestError,
  retryDelayMs,
  sleep,
} from '../../services/llm/with-retry.js'
import { applyCompactOutcome, getQueryMessages } from './pre-turn.js'

export interface RunStepArgs {
  /** Complete transcript. New assistant/tool messages are appended here. */
  messages: Message[]
  /** Optional precomputed active projection for this request. */
  modelMessages?: Message[]
  tools: Record<string, AnyTool>
  toolChoice?: 'auto' | 'none' | 'required'
  expectVisibleResponse?: boolean
  systemPrompt: string
  provider: IProvider
  resolvedModel: string
  eventBus: AgentOptions['eventBus']
  wire: WireEmitter
  subagentNames?: Set<string>
  step: number
  stepStart: number
  currentTodos: TodoItem[]
  concurrencyPolicy: ConcurrencyPolicyFn
  isolateToolFailures?: boolean
  getToolDefinition?: AgentOptions['getToolDefinition']
  getDeferredTool?: (name: string) => AnyTool | undefined
  canUseTool?: CanUseToolFn
  cwd?: string
  compaction?: AgentOptions['compaction']
  querySource?: AgentOptions['querySource']
  sessionMemory?: AgentOptions['sessionMemory']
  sessionId?: string
  onFullCompaction?: AgentOptions['onFullCompaction']
  compactEnrichment?: CompactEnrichment
  logLabel?: string
  abortSignal?: AbortSignal
  readFileState?: import('../../utils/read/types.js').ReadFileState
  dumpPrompts?: DumpPromptsRecorder
  runAgent?: RunAgentFn
  turnProfiler?: AgentOptions['turnProfiler']
  /** Starting max_tokens for this step (raised after an output-limit cut). */
  maxOutputTokensOverride?: number
  /** Model to switch to when `provider` stays overloaded. */
  fallback?: { provider: IProvider; model: string }
  /** Resolve lazily, before the first request to the fallback endpoint. */
  getFallbackSystemPrompt?: () => string | Promise<string>
  /** User-configured hooks for this step's tool calls. */
  hooks?: HookRunner
  /** Set for subagents; keeps their prompt-cache tracking apart. */
  agentId?: string
}

/** A response cut off before any visible output must not leave empty text blocks. */
function withoutEmptyAssistantContent(msgs: RoleMessage[]): RoleMessage[] {
  return msgs.flatMap((m): RoleMessage[] => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return [m]
    const content = m.content.filter(p => !(p.type === 'text' && !p.text))
    if (content.length === 0) return []
    return content.length === m.content.length ? [m] : [{ ...m, content }]
  })
}

/**
 * The step's tool calls in stream order, as the executor ran them (it may
 * have resolved a misspelled name). Calls the consumer settled itself, such
 * as ones with unparsed arguments, never reach the executor and are kept.
 */
export function withExecutorToolCalls(
  streamed: StreamResult['toolCalls'],
  executed: StreamResult['toolCalls'],
): StreamResult['toolCalls'] {
  const executedById = new Map(executed.map(tc => [tc.toolCallId, tc]))
  return streamed.map(tc => executedById.get(tc.toolCallId) ?? tc)
}

export function shouldAttemptReactiveCompaction(
  contextLengthAttempts: number,
  error: unknown,
): boolean {
  return contextLengthAttempts === 0 && isContextLengthError(error)
}

/** A late failure is terminal, not a request for a continuation or a retry. */
function failAfterOutput(result: StreamResult, error: unknown): void {
  result.completedCleanly = false
  delete result.truncated
  delete result.missingToolCall
  delete result.emptyResponse
  result.completionError ??= `Upstream stream failed after partial output: ${String(error)}`
}

/**
 * One LLM round-trip, including reactive compaction / transient retry.
 */
export async function runStep(args: RunStepArgs): Promise<StreamResult> {
  const {
    messages,
    tools,
    toolChoice,
    eventBus,
    wire,
    subagentNames,
    step,
    stepStart,
    concurrencyPolicy,
    getToolDefinition,
    canUseTool,
    cwd,
    compaction,
    sessionId,
    logLabel,
    abortSignal,
    turnProfiler,
  } = args

  let { provider, resolvedModel, systemPrompt } = args
  let nonStreamingModel: LanguageModel | undefined
  let consecutiveOverloaded = 0
  let fellBack = false

  const dumpPrompts = args.dumpPrompts ?? createNoopDumpPromptsRecorder()
  // Short-lived forks have nothing earlier to compare against.
  const cacheTrackingKey =
    sessionId && (args.agentId || !logLabel)
      ? `${sessionId}:${args.agentId ?? 'main'}`
      : undefined
  const apiTools = stripToolExecute(tools)
  const executors = tools

  let ctxLengthAttempt = 0
  let overflowAttempt = 0
  let lastOverflowTotal: number | undefined
  // The raised cap comes from settings and may be more than this endpoint
  // accepts; it is dropped for the rest of the step if a request is refused.
  let raisedOutputCap = args.maxOutputTokensOverride
  let maxTokensOverride: number | undefined = raisedOutputCap
  let outputCapRejected = false
  /** What this step learned about the endpoint, for the steps after it. */
  const requestOutcome = (): Pick<
    StreamResult,
    'outputCapRejected' | 'modelFallback' | 'fallbackSystemPrompt'
  > => ({
    ...(outputCapRejected ? { outputCapRejected: true } : {}),
    ...(fellBack
      ? { modelFallback: true, fallbackSystemPrompt: systemPrompt }
      : {}),
  })
  let transientAttempt = 0
  let reactiveCompacted = false
  let requestStart = Date.now()
  let activeModelMessages = args.modelMessages ?? getQueryMessages(args)

  const toolAbortController = createAbortController()
  if (abortSignal) {
    if (abortSignal.aborted) {
      toolAbortController.abort(abortSignal.reason)
    } else {
      abortSignal.addEventListener(
        'abort',
        () => toolAbortController.abort(abortSignal.reason),
        { once: true },
      )
    }
  }

  let streamingExecutor: StreamingToolExecutor | null = null
  const createStreamingExecutor = (): StreamingToolExecutor => {
    // The current stream's final usage arrives after tool execution. Use the
    // latest known usage plus subsequent active messages, including on retries.
    const { threshold } = compactionLimits(compaction, provider)
    const used = tokenCountWithEstimation(activeModelMessages).total
    const toolUseContext: ToolUseContext = {
      tools: executors,
      modelId: resolvedModel,
      readBudget: new ReadBudget(threshold - used),
      wire,
      sessionId,
      logLabel,
      getDefinition: getToolDefinition,
      getDeferredTool: args.getDeferredTool,
      abortController: toolAbortController,
      concurrencyPolicy,
      isolateToolFailures: args.isolateToolFailures,
      hooks: args.hooks,
    }
    return new StreamingToolExecutor(
      canUseTool ?? allowAllTools,
      toolUseContext,
    )
  }
  streamingExecutor = createStreamingExecutor()

  function interrupted(): StreamResult {
    appendUserInterruption(messages, wire, {
      toolUse: false,
      signal: abortSignal,
      reason: abortReasonFromSignal(abortSignal),
    })
    return {
      text: '',
      toolCalls: [],
      toolResults: [],
      completedCleanly: false,
      aborted: true,
      abortPhase: 'streaming',
    }
  }

  while (true) {
    let delivered: StreamResult | undefined
    try {
      // Resolve on every attempt: even the first fallback may speak a different protocol.
      const turns =
        systemPrompt && provider.systemTurns?.modelId === resolvedModel
          ? provider.systemTurns
          : undefined
      const apiMessages = prepareRequestMessages(
        activeModelMessages,
        provider,
        turns,
      )

      const dumpTs = dumpPrompts.dumpRequest({
        model: resolvedModel,
        system: systemPrompt,
        messages: apiMessages,
        tools: toolsForDump(apiTools),
        ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
        provider: provider.describe(),
        step,
        logLabel: logLabel ?? 'main',
      })

      if (cacheTrackingKey) {
        recordPromptState({
          key: cacheTrackingKey,
          system: systemPrompt,
          tools: apiTools,
          model: resolvedModel,
          messages: activeModelMessages,
        })
      }

      const stream = streamText({
        model: nonStreamingModel ?? provider.chatModel(resolvedModel),
        system: systemWithCacheBreakpoint(systemPrompt, provider),
        messages: apiMessages,
        allowSystemInMessages: !!turns,
        tools: apiTools,
        ...(toolChoice !== undefined ? { toolChoice } : {}),
        // Precedence: retry override > call override > model default.
        // Do not cap against a local prompt estimate on the first request.
        maxOutputTokens:
          maxTokensOverride ??
          compaction?.maxOutputTokens ??
          getMaxOutputTokens(),
        // Retries happen below, where backoff, retry-after and the fallback
        // model are handled together.
        maxRetries: 0,
        ...(abortSignal ? { abortSignal } : {}),
        ...provider.streamTextExtras(turns),
      })

      // streamText is lazy — the request goes out when consumeStream pulls.
      profileCheckpoint('turn_api_request_sent')
      turnProfiler?.checkpoint('api_request', { step })
      const timing = { firstEventMs: 0 }
      const stepResult = await consumeStream(
        stream,
        wire,
        timing,
        subagentNames,
        {
          abortSignal,
          streamingExecutor: streamingExecutor ?? undefined,
        },
      )
      if (stepResult.hasCompletedBlock || stepResult.text)
        delivered = stepResult
      const ttftMs = timing.firstEventMs
        ? timing.firstEventMs - requestStart
        : -1
      profileCheckpoint(`turn_stream_done_ttft=${ttftMs}ms`)
      turnProfiler?.checkpoint('stream_complete', {
        step,
        ttft_ms: ttftMs,
      })

      if (stepResult.aborted) {
        if (streamingExecutor) {
          for await (const result of streamingExecutor.getRemainingResults()) {
            stepResult.toolResults.push(result)
          }
        }
        commitPartialStreamToHistory(messages, stepResult, wire)
        appendUserInterruption(messages, wire, {
          toolUse: false,
          signal: abortSignal,
        })
        return {
          ...stepResult,
          aborted: true,
          abortPhase: 'streaming',
          toolCalls: [],
          toolResults: [],
        }
      }

      if (streamingExecutor) {
        for await (const result of streamingExecutor.getRemainingResults()) {
          stepResult.toolResults.push(result)
        }
        stepResult.toolCalls = withExecutorToolCalls(
          stepResult.toolCalls,
          streamingExecutor.getAllToolCalls(),
        )
      }

      // A broken transport can also reject the SDK's final response promise.
      // Rebuild just the assistant row; actual tool results, budgets and hook
      // messages still go through the normal commit path below.
      let sdkMessages: RoleMessage[]
      let roundId: string | undefined
      try {
        const response = await stream.response
        roundId = response.id
        sdkMessages = withoutEmptyAssistantContent(
          (response.messages as unknown as RoleMessage[]).filter(
            m => m.role !== 'tool',
          ),
        )
      } catch (err) {
        if (!delivered) throw err
        failAfterOutput(stepResult, err)
        const content = partialAssistantContent(stepResult)
        sdkMessages = content.length ? [createAssistantMessage(content)] : []
      }
      sanitizeReasoningParts(sdkMessages)
      const receivedAt = Date.now()
      for (const m of sdkMessages) {
        if (m.role === 'assistant') {
          if (roundId) (m as AssistantMessage).id = roundId
          ;(m as AssistantMessage).timestamp = receivedAt
        }
      }
      // The wire already saw any preamble. Keep usage and diagnostics, but
      // don't feed a failed tool turn or an empty answer back to the model.
      if (
        !stepResult.missingToolCall &&
        !(args.expectVisibleResponse && stepResult.emptyResponse)
      ) {
        messages.push(...sdkMessages)
        ensureMessageUuids(sdkMessages)
      }

      if (stepResult.toolResults.length > 0) {
        // These results become one message; bound them together before it is
        // committed, so what the model sees never changes afterwards.
        stepResult.toolResults = enforceToolResultBudget(
          stepResult.toolResults,
          sessionId,
        )
        messages.push(
          ensureMessageUuid(buildToolMessage(stepResult.toolResults)),
        )
        for (const tr of stepResult.toolResults) {
          if (tr.followUpMessages?.length) {
            for (const fm of tr.followUpMessages) {
              messages.push(ensureMessageUuid(fm))
            }
          }
          if (tr.preventContinuation !== undefined) {
            stepResult.hookStopped ??= tr.preventContinuation
          }
        }
      }

      if (abortSignal?.aborted) {
        appendUserInterruption(messages, wire, {
          toolUse: true,
          signal: abortSignal,
        })
        return { ...stepResult, aborted: true, abortPhase: 'tools' }
      }

      let usage: AttachedTokenUsage = {}
      try {
        usage = toAttachedUsage(await stream.usage)
      } catch {
        // telemetry optional
      }
      if (cacheTrackingKey && usage.cachedInputTokens !== undefined) {
        const cacheBreak = checkResponseForCacheBreak(
          cacheTrackingKey,
          usage.cachedInputTokens,
          usage.cacheWriteTokens ?? 0,
        )
        if (cacheBreak) {
          console.warn(
            `[${agentLogTag(logLabel)}] prompt cache break: ${cacheBreak.reason} ` +
              `(cache read ${cacheBreak.previousCacheReadTokens} → ${cacheBreak.cacheReadTokens}, ` +
              `write ${cacheBreak.cacheWriteTokens})`,
          )
        }
      }
      if (usage.inputTokens != null || usage.totalTokens != null) {
        for (let i = sdkMessages.length - 1; i >= 0; i--) {
          if (sdkMessages[i].role === 'assistant') {
            attachTokenUsage(sdkMessages[i], usage)
            break
          }
        }
      }

      dumpPrompts.dumpResponse(dumpTs, {
        messages: sdkMessages,
        usage,
        toolCalls: stepResult.toolCalls.map(tc => ({
          toolName: tc.toolName,
          toolCallId: tc.toolCallId,
          input: tc.input,
        })),
        step,
        logLabel: logLabel ?? 'main',
      })

      logStepCompletion({
        step,
        stepStart,
        requestStart,
        firstEventMs: timing.firstEventMs,
        sdkMessages,
        toolCallsLen: stepResult.toolCalls.length,
        usage,
        reactiveCompacted,
        eventBus,
        model: resolvedModel,
        provider: provider.describe(),
        sessionId,
        logLabel,
      })
      return { ...stepResult, ...requestOutcome() }
    } catch (err) {
      if (
        abortSignal?.aborted ||
        (err instanceof Error && err.name === 'AbortError')
      ) {
        return interrupted()
      }
      // No retry path (including reactive compaction or model fallback) may
      // replay a request once its output has reached the agent.
      if (delivered) {
        failAfterOutput(delivered, err)
        return { ...delivered, ...requestOutcome() }
      }
      if (
        err instanceof StreamIdleTimeoutError &&
        !nonStreamingModel &&
        provider.nonStreamingFallback
      ) {
        nonStreamingModel = provider.nonStreamingFallback(resolvedModel)
        wire.turnState(
          'requesting',
          'model.retry',
          `${err.message}. Retrying without streaming.`,
        )
        requestStart = Date.now()
        streamingExecutor?.discard()
        streamingExecutor = createStreamingExecutor()
        continue
      }
      consecutiveOverloaded = isOverloadedError(err)
        ? consecutiveOverloaded + failedAttemptCount(err)
        : 0
      // First shrink max_tokens and retry the same request. If the remaining
      // output budget is below the floor, or retries are exhausted, fall
      // through to reactive compaction instead of failing a recoverable turn.
      const contextOverflow = isContextLengthError(err)
      const overflow = contextOverflow
        ? parseMaxTokensContextOverflowError(err)
        : undefined
      if (overflow) {
        // A shrink that leaves the reported total unchanged means the input
        // figure tracks our max_tokens rather than the prompt; stop shrinking.
        const total = overflow.inputTokens + overflow.maxTokens
        const stalled = lastOverflowTotal === total
        lastOverflowTotal = total
        const adjusted = stalled ? undefined : maxTokensOverrideFromError(err)
        if (adjusted !== undefined && overflowAttempt < MAX_OVERFLOW_RETRIES) {
          overflowAttempt++
          const errMsg = err instanceof Error ? err.message : String(err)
          console.warn(
            `[${agentLogTag(logLabel)}] step ${step} max_tokens overflow -> retry with maxOutputTokens=${adjusted} (attempt ${overflowAttempt}/${MAX_OVERFLOW_RETRIES}). ${errMsg}`,
          )
          maxTokensOverride = adjusted
          requestStart = Date.now()
          streamingExecutor?.discard()
          streamingExecutor = createStreamingExecutor()
          continue
        }
      }
      // Only the summary caller can shorten its prefix. Memory forks must
      // never reactively compact the parent session on a real API rejection.
      if (args.querySource && contextOverflow) {
        streamingExecutor?.discard()
        throw err
      }
      if (shouldAttemptReactiveCompaction(ctxLengthAttempt, err)) {
        const errMsg = err instanceof Error ? err.message : String(err)
        console.warn(
          `[${agentLogTag(logLabel)}] step ${step} hit context-length error -> reactive aggressive compaction. ${errMsg}`,
        )
        eventBus.emit('compaction_reactive', { error: errMsg })
        const cacheSafeParams = args.runAgent
          ? createCacheSafeParams({
              systemPrompt,
              tools,
              provider,
              model: resolvedModel,
              messages: activeModelMessages,
            })
          : undefined
        const recompacted = await compactIfNeeded(
          activeModelMessages,
          eventBus,
          wire,
          resolvedModel,
          cwd ?? process.cwd(),
          args.currentTodos,
          {
            force: true,
            aggressive: true,
            abortSignal,
            enrichment: args.compactEnrichment,
            sessionMemory: args.sessionMemory,
            readFileState: args.readFileState,
            runAgent: args.runAgent,
            cacheSafeParams,
          },
          compaction,
          provider,
          sessionId,
        )
        if (abortSignal?.aborted) {
          streamingExecutor?.discard()
          return interrupted()
        }
        if (recompacted.source === 'none') {
          streamingExecutor?.discard()
          return {
            text: '',
            toolCalls: [],
            toolResults: [],
            completedCleanly: false,
            completionError: `Context limit reached and compaction could not make room: ${errMsg}`,
          }
        }
        activeModelMessages = applyCompactOutcome(
          messages,
          recompacted,
          args.currentTodos,
          args.onFullCompaction,
          sessionId,
        )
        maxTokensOverride = raisedOutputCap
        overflowAttempt = 0
        lastOverflowTotal = undefined
        ctxLengthAttempt++
        reactiveCompacted = true
        requestStart = Date.now()
        streamingExecutor?.discard()
        streamingExecutor = createStreamingExecutor()
        continue
      }
      if (
        args.fallback &&
        !fellBack &&
        consecutiveOverloaded >= MAX_OVERLOADED_RETRIES
      ) {
        const originalModel = resolvedModel
        if (args.getFallbackSystemPrompt) {
          try {
            systemPrompt = await args.getFallbackSystemPrompt()
          } catch (error) {
            return {
              text: '',
              toolCalls: [],
              toolResults: [],
              completedCleanly: false,
              completionError: `Cannot prepare fallback system prompt: ${String(error)}`,
            }
          }
        }
        ;({ provider, model: resolvedModel } = args.fallback)
        nonStreamingModel = undefined
        fellBack = true
        console.warn(
          `[${agentLogTag(logLabel)}] step ${step} ${originalModel} overloaded ${consecutiveOverloaded} times in a row -> switching to ${resolvedModel}`,
        )
        eventBus.emit('model_fallback', {
          originalModel,
          fallbackModel: resolvedModel,
        })
        wire.turnState(
          'requesting',
          'model.fallback',
          `Switched to ${resolvedModel} due to high demand for ${originalModel}`,
        )
        // The raised cap was sized for the model that was left behind.
        raisedOutputCap = undefined
        maxTokensOverride = undefined
        overflowAttempt = 0
        lastOverflowTotal = undefined
        consecutiveOverloaded = 0
        transientAttempt = 0
        requestStart = Date.now()
        streamingExecutor?.discard()
        streamingExecutor = createStreamingExecutor()
        continue
      }
      const message = err instanceof Error ? err.message : String(err)
      const backoffMs =
        transientAttempt < MAX_REQUEST_RETRIES && isRetryableRequestError(err)
          ? Math.ceil(retryDelayMs(transientAttempt + 1, err))
          : undefined
      if (backoffMs !== undefined && backoffMs <= MAX_RETRY_WAIT_MS) {
        transientAttempt++
        console.warn(
          `[${agentLogTag(logLabel)}] step ${step} request failed (attempt ${transientAttempt}/${MAX_REQUEST_RETRIES}), retrying in ${backoffMs}ms: ${message}`,
        )
        eventBus.emit('transient_retry', {
          attempt: transientAttempt,
          max: MAX_REQUEST_RETRIES,
          backoffMs,
          error: message,
        })
        wire.turnState(
          'requesting',
          'model.retry',
          `Request failed, retrying in ${Math.ceil(backoffMs / 1000)}s (attempt ${transientAttempt}/${MAX_REQUEST_RETRIES})`,
        )
        await sleep(backoffMs, abortSignal)
        requestStart = Date.now()
        streamingExecutor?.discard()
        streamingExecutor = createStreamingExecutor()
        continue
      }
      if (
        backoffMs === undefined &&
        raisedOutputCap !== undefined &&
        isInvalidRequestError(err)
      ) {
        console.warn(
          `[${agentLogTag(logLabel)}] step ${step} request refused with maxOutputTokens=${raisedOutputCap} -> retrying at the default. ` +
            `If this repeats, lower maxOutputTokens for this model in settings.json. ${message}`,
        )
        raisedOutputCap = undefined
        outputCapRejected = true
        maxTokensOverride = undefined
        overflowAttempt = 0
        lastOverflowTotal = undefined
        requestStart = Date.now()
        streamingExecutor?.discard()
        streamingExecutor = createStreamingExecutor()
        continue
      }
      if (args.querySource === 'compact') {
        streamingExecutor?.discard()
        throw err
      }
      const cause =
        err instanceof Error && err.cause instanceof Error
          ? ` (${err.cause.message})`
          : ''
      const hint =
        backoffMs !== undefined
          ? `Automatic retry skipped: the server requested a delay of ${backoffMs / 1000}s, exceeding the ${MAX_RETRY_WAIT_MS / 1000}s limit.`
          : 'Try again or check your proxy logs.'
      console.error(
        `[${agentLogTag(logLabel)}] step ${step} failed: ${message}${cause}. ${hint}`,
      )
      // The caller ends the turn and reports this; nothing was committed.
      return {
        text: '',
        toolCalls: [],
        toolResults: [],
        completedCleanly: false,
        completionError: `Upstream stream failed: ${message}${cause}. ${hint}`,
        ...requestOutcome(),
      }
    }
  }
}

interface LogArgs {
  step: number
  stepStart: number
  requestStart: number
  firstEventMs: number
  sdkMessages: RoleMessage[]
  toolCallsLen: number
  usage: AttachedTokenUsage
  reactiveCompacted: boolean
  eventBus: AgentOptions['eventBus']
  model: string
  provider?: string
  sessionId?: string
  logLabel?: string
}

function logStepCompletion(a: LogArgs): void {
  const fmt = (n: number | undefined): string =>
    typeof n === 'number' ? n.toLocaleString() : '?'
  const totalMs = Date.now() - a.requestStart
  const ttfb = a.firstEventMs ? a.firstEventMs - a.requestStart : -1
  const generationMs = ttfb >= 0 ? totalMs - ttfb : -1
  const reasoningCount = a.sdkMessages.reduce(
    (n, m) =>
      n +
      (m.role === 'assistant' && Array.isArray(m.content)
        ? m.content.filter(p => p.type === 'reasoning').length
        : 0),
    0,
  )
  const usageParts = [
    `in=${fmt(a.usage.inputTokens)}`,
    `out=${fmt(a.usage.outputTokens)}`,
  ]
  if (
    typeof a.usage.reasoningTokens === 'number' &&
    a.usage.reasoningTokens > 0
  ) {
    usageParts.push(`reasoning=${fmt(a.usage.reasoningTokens)}`)
  }
  if (
    typeof a.usage.cachedInputTokens === 'number' &&
    a.usage.cachedInputTokens > 0
  ) {
    usageParts.push(`cached=${fmt(a.usage.cachedInputTokens)}`)
  }
  if (
    typeof a.usage.cacheWriteTokens === 'number' &&
    a.usage.cacheWriteTokens > 0
  ) {
    usageParts.push(`cache_write=${fmt(a.usage.cacheWriteTokens)}`)
  }
  const tag = agentLogTag(a.logLabel)
  console.log(
    `[${tag}] step ${a.step} done -- total=${totalMs}ms ` +
      `(ttfb=${ttfb}ms upstream-wait, gen=${generationMs}ms streaming), ` +
      `usage[${usageParts.join(' ')}], ` +
      `reasoning_blocks=${reasoningCount}, tool_calls=${a.toolCallsLen}, ` +
      `step_total=${Date.now() - a.stepStart}ms` +
      (a.reactiveCompacted ? ', reactive_compaction=yes' : ''),
  )

  a.eventBus.emit('usage', {
    step: a.step,
    sessionId: a.sessionId,
    model: a.model,
    provider: a.provider,
    inputTokens: a.usage.inputTokens ?? 0,
    outputTokens: a.usage.outputTokens ?? 0,
    cachedInputTokens: a.usage.cachedInputTokens ?? 0,
    cacheWriteTokens: a.usage.cacheWriteTokens ?? 0,
    reasoningTokens: a.usage.reasoningTokens ?? 0,
    totalTokens:
      a.usage.totalTokens ??
      (a.usage.inputTokens ?? 0) + (a.usage.outputTokens ?? 0),
    latencyMs: totalMs,
    ttfbMs: ttfb >= 0 ? ttfb : undefined,
    toolCalls: a.toolCallsLen,
  })
}

export function createDumpRecorder(
  sessionId: string | undefined,
  logLabel?: string,
): DumpPromptsRecorder {
  const dumpKey = logLabel
    ? `${sessionId ?? 'unknown'}__${logLabel}`
    : (sessionId ?? 'unknown')
  return isDumpPromptsEnabled()
    ? createDumpPromptsRecorder(dumpKey)
    : createNoopDumpPromptsRecorder()
}
