/**
 * Transport-agnostic turn host (QueryEngine analogue).
 * HTTP / stdio / ACP adapters call this; persistence still uses server/session.
 */
import {
  createSessionHookRunner,
  submitUserPrompt,
} from '../core/hooks/session-hooks.js'
import type {
  Session,
  RunAgentFn,
  ChatInputPart,
  Message,
  IEventBus,
  UserFileAttachment,
} from '../core/types.js'
import type { QueryStopReason } from '../core/query/types.js'
import { offloadChatImageRefs } from '../utils/chat-uploads.js'
import {
  IMAGE_REFERENCE_PRELUDE,
  userImageUpload,
} from '../session/user-input.js'
import { createMetaUserMessage } from '../core/message-factory.js'
import { GENERATE_IMAGE_TOOL_NAME } from '../constants/tool_names.js'
import { getImageGenerationConfig } from '../services/image-generation/config.js'
import { createGenerateImageTool } from '../tools/GenerateImageTool/GenerateImageTool.js'
import { createSaveImageTool } from '../tools/GenerateImageTool/SaveImageTool.js'
import { isRoleMessage } from '../core/types.js'
import type { ModelRegistry } from '../services/llm/index.js'
import { EventBus } from '../core/event-bus.js'
import {
  createModelRegistry,
  resolveSidePathModel,
} from '../services/llm/index.js'
import {
  resolveSettings,
  resolveAutoMemoryConfig,
} from '../utils/settings/manager.js'
import { isRemoteWorkspace } from '../execution/index.js'
import {
  cloudSandboxSeesSessionFiles,
  type WorkspaceContext,
} from '../services/cloud-workspaces/turn-scope.js'
import { generateSessionTitle } from '../services/sessionTitle.js'
import {
  setSessionTitle,
  appendMessage,
  appendTurnTiming,
  appendModeChange,
  getSessionTranscriptPath,
} from '../session/index.js'
import { prepareChatTurn } from './prepare-chat-turn.js'
import { createCanUseTool } from '../utils/permissions/can-use-tool.js'
import { createTurnProfiler, profileSpan } from '../utils/startupProfiler.js'
import {
  bindSystemTurns,
  createTurnPromptResolver,
} from './turn-system-prompt.js'
import { withModeGate } from '../utils/permissions/mode-restrictions.js'
import { isToolReadOnly } from '../core/tool-definition.js'
import { createMemoryLifecycleHooks } from './memory-lifecycle.js'
import { stampTurnTiming } from './turn-timing.js'
import { getInvokedSkillsForAgent } from '../skills/invoked-skills.js'
import {
  consumeImmediateMemoryPrefetch,
  consumeMemoryPrefetchWithTimeout,
  resetMemorySelector,
  resolveMemoryRecallDecision,
  startRelevantMemoryPrefetch,
} from '../services/auto-memory/index.js'
import {
  compactIfNeeded,
  getActiveModelMessages,
  isSummarizingCompactSource,
  tokenCountWithEstimation,
} from '../services/compact/index.js'
import {
  extractSessionMemory,
  getSessionMemoryPath,
} from '../services/session-memory/index.js'
import { createCacheSafeParams } from '../core/forked-agent.js'
import { defaultRegistry } from '../tools.js'
import { Middleware, createTimingMiddleware } from '../core/middleware/index.js'
import { createPlanModeGuardMiddleware } from '../utils/permissions/plan-mode-guard.js'
import { applyPluginHooks, hasPluginHooks } from '../services/plugins/index.js'
import { attachUsageTelemetry, flushUsage } from '../server/telemetry.js'
import { accountBackgroundUsage } from '../server/background-usage.js'
import { createWireEmitter } from '../core/wire-emitter.js'
import {
  buildInitMessage,
  modeChangedMessage,
} from '../core/protocol-messages.js'
import {
  handlePlanModeTransition,
  isValidExternalMode,
  transitionPermissionMode,
} from '../utils/permissions/permission-mode.js'
import type { SSETransport } from '../core/types.js'
import { respondSkillFork } from '../skills/respond-fork.js'
import {
  abortReasonFromSignal,
  abortTurn,
  clearTurnAbort,
  isTurnAbortReason,
  registerTurnAbort,
  type TurnAbortReason,
} from '../core/turn-abort-registry.js'
import {
  resolveChatAttachments,
  type ChatAttachmentRef,
} from '../utils/attachments/from-chat-upload.js'
import { createShellAttachmentStager } from '../utils/attachments/stage-for-shell.js'
import {
  chatCommandText,
  projectChatInput,
} from '../utils/attachments/chat-input.js'
import {
  checkpointDurableRun,
  prepareDurableRunOpening,
} from '../services/runs/run-manager.js'
import { runSessionTurn } from '../core/agent.js'
import { fileHistoryMakeSnapshot } from '../utils/fileHistory.js'
import { isUserQueuedMessage } from '../utils/attachments/queued-commands.js'

export interface RunChatTurnInput {
  message: string
  inputParts?: ChatInputPart[]
  session: Session
  /** Resolved once by the entry point; see resolveWorkspaceContext. */
  workspace: WorkspaceContext
  runAgent: RunAgentFn
  /** Protocol sink -- use noop transport when the client wants buffered JSON. */
  transport: SSETransport
  images?: string[]
  /** Composer attachments (pdf / csv / binary as well as images). */
  attachments?: ChatAttachmentRef[]
  /** System-generated turn (scheduled tasks). */
  isMeta?: boolean
  mode?: string
  /** When false, skip system/init (multi-turn stdio). Default true. */
  emitHandshake?: boolean
  /** Durable cloud Run owning this turn, when invoked by the HTTP run host. */
  durableRunId?: string
  /**
   * External cancel (ACP / POST /chat/cancel), passed to runAgent.
   * Transport disconnects intentionally do not own the turn lifecycle.
   */
  abortSignal?: AbortSignal
  /** When set, caller owns telemetry/quota subscriptions on this bus. */
  eventBus?: IEventBus
}

export interface RunChatTurnResult {
  finalText: string
  error: Error | null
  reason?:
    | 'compact'
    | 'slash_command'
    | 'skill_fork'
    | TurnAbortReason
    | QueryStopReason
  queryReason?: QueryStopReason
  interrupted?: boolean
}

const noopTransport: SSETransport = {
  emit() {},
  end() {},
}

/** Buffered JSON responses -- wire emits are dropped. */
export function createNoopTransport(): SSETransport {
  return noopTransport
}

/**
 * Fire-and-forget title generation on the first user turn.
 * Failures keep the heuristic preview from the first message.
 */
function maybeGenerateSessionTitle(
  session: Session,
  message: string,
  models: ModelRegistry,
): void {
  if (session.title?.trim()) return
  const userTurns = session.messages.filter(
    m => isRoleMessage(m) && m.role === 'user',
  ).length
  // Current turn's user message is not yet appended; 0 prior user msgs = first turn.
  if (userTurns !== 0) return
  const text = message.trim()
  if (!text) return

  const small = models.provider('small')
  const modelId = models.profile('small').model
  void generateSessionTitle(text, small, modelId)
    .then(title => {
      if (title) setSessionTitle(session.id, title)
    })
    .catch(() => {})
}

/**
 * Run one user turn and stream `@ai-agent/protocol` messages on `transport`.
 * Shared by HTTP `/chat` (SSE or JSON) and headless stdio CLI.
 */
export async function runChatTurn(
  input: RunChatTurnInput,
): Promise<RunChatTurnResult> {
  const {
    message,
    inputParts,
    session,
    workspace,
    runAgent,
    transport,
    images,
    attachments,
    isMeta,
    mode,
    emitHandshake = true,
    durableRunId,
    eventBus: externalBus,
    abortSignal: externalAbort,
  } = input
  const turnStartTime = Date.now()
  const turnProfile = createTurnProfiler(session.id, turnStartTime)
  const wire = createWireEmitter(transport, session.id)
  wire.turnState('preparing', 'turn.accepted', 'Preparing request')
  turnProfile.checkpoint('first_status_emitted', {
    remote: isRemoteWorkspace(session.workspace) ? 1 : 0,
  })
  const { cwd } = workspace
  const resolvedSettings = resolveSettings(workspace.settingsCwd)
  const models = createModelRegistry(resolvedSettings.config.models, {
    fallbackTier: resolvedSettings.config.fallbackModelTier,
  })
  const baseProvider = models.provider('large')

  if (!session.permissionMode) {
    session.permissionMode = { mode: 'agent' }
  }
  if (session.agentType === undefined) {
    session.agentType = null
  }

  if (
    mode &&
    isValidExternalMode(mode) &&
    mode !== session.permissionMode.mode
  ) {
    const from = session.permissionMode.mode
    handlePlanModeTransition(from, mode, session)
    session.permissionMode = transitionPermissionMode(
      from,
      mode,
      session.permissionMode,
    )
    if (mode === 'ask' || mode === 'plan') {
      session.agentType = null
    }
    appendModeChange(session.id, session)
  }

  const eventBus = externalBus ?? new EventBus()
  const turnAbort = registerTurnAbort(session.id)
  if (externalAbort) {
    const forwardExternalAbort = () => {
      const reason = isTurnAbortReason(externalAbort.reason)
        ? externalAbort.reason
        : 'external'
      abortTurn(session.id, reason)
    }
    if (externalAbort.aborted) forwardExternalAbort()
    else
      externalAbort.addEventListener('abort', forwardExternalAbort, {
        once: true,
      })
  }

  const finish = <T extends RunChatTurnResult>(result: T): T => {
    clearTurnAbort(session.id, turnAbort)
    return result
  }

  // OpenClaw claim-check: persist bytes under uploads/, keep short URLs in history.
  let imageRefs: string[] | undefined
  let attachmentPrelude: Message[] | undefined
  let attachmentFiles: UserFileAttachment[] | undefined
  try {
    wire.turnState('preparing', 'attachments.resolve', 'Preparing attachments')
    const refs = await offloadChatImageRefs(session.id, images)
    // Non-image attachments become meta messages ahead of the user turn;
    // images join the legacy ref list and ride on the user turn itself.
    const orderedImages = inputParts?.filter(p => p.type === 'image')
    const resolved = await resolveChatAttachments(
      orderedImages?.length
        ? [...orderedImages, ...(attachments ?? [])]
        : attachments,
      {
        sessionId: session.id,
        provider: baseProvider,
        stageForShell: cloudSandboxSeesSessionFiles(
          session.workspace,
          session.id,
        )
          ? undefined
          : createShellAttachmentStager(session.workspace, session.id),
      },
    )
    // Degraded attachments already carry an explanation in their prelude
    // message, so the model can tell the user; the log is for operators.
    for (const warning of resolved.warnings) {
      console.warn(`[attachments] ${warning}`)
    }
    const allImageRefs = [...refs, ...resolved.imageRefs]
    imageRefs = allImageRefs.length ? allImageRefs : undefined
    attachmentPrelude = resolved.preludeMessages.length
      ? resolved.preludeMessages
      : undefined
    attachmentFiles = resolved.files.length ? resolved.files : undefined
    turnProfile.checkpoint('attachments_ready')
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    wire.error(msg)
    if (transport !== noopTransport) transport.end()
    return finish({ finalText: '', error: e as Error })
  }

  let unsubTelemetry: (() => void) | undefined
  if (!externalBus) {
    const telemetryCtx = {
      sessionId: session.id,
      userEmail: session.ownerEmail,
    }
    unsubTelemetry = attachUsageTelemetry(eventBus, telemetryCtx)
  }

  const middleware = new Middleware()
  middleware.use('afterTool', createTimingMiddleware(wire).afterTool)
  middleware.use('beforeTool', createPlanModeGuardMiddleware(session, cwd))
  if (hasPluginHooks()) applyPluginHooks(middleware, eventBus)

  // Credentials and availability belong to this user/turn, never the global registry.
  const registry = defaultRegistry.fork()
  const imageConfig = getImageGenerationConfig(
    resolvedSettings.config.imageGeneration,
  )
  if (!isMeta && imageConfig.enabled) {
    registry.register(createGenerateImageTool(imageConfig))
    registry.register(createSaveImageTool())
  }
  const prepared = await profileSpan('turn_prepare', () =>
    prepareChatTurn({
      message: chatCommandText(message, inputParts),
      workspace,
      session,
      registry,
      config: resolvedSettings.config,
      provider: baseProvider,
      models,
      eventBus,
      middleware,
      runAgent,
      wire,
      turnProfiler: turnProfile,
    }),
  )
  // Vision messages contain pixels, not the URL needed for a subsequent edit.
  // Include refs even when the chat model itself cannot accept images.
  if (prepared.tools[GENERATE_IMAGE_TOOL_NAME]) {
    const refs = new Set(imageRefs)
    for (const part of [...(inputParts ?? []), ...(attachments ?? [])]) {
      if ('url' in part && userImageUpload(part.url, session.id))
        refs.add(part.url)
    }
    if (refs.size) {
      attachmentPrelude ??= []
      attachmentPrelude.push(
        createMetaUserMessage(
          IMAGE_REFERENCE_PRELUDE + JSON.stringify([...refs]),
        ),
      )
    }
  }
  const projected = projectChatInput(
    message,
    inputParts,
    prepared.forkSkill?.text ?? prepared.effectiveMessage,
    imageRefs,
  )
  prepared.effectiveMessage = projected.text
  turnProfile.checkpoint('turn_prepared')

  // Title via small model after the first real user turn.
  maybeGenerateSessionTitle(session, message, models)

  prepared.toolContext.wire = wire
  prepared.toolContext.accountBackgroundUsage = bus =>
    accountBackgroundUsage(bus, session)

  if (prepared.forkSkill) {
    const result = await respondSkillFork({
      stdioTransport: transport,
      skill: prepared.forkSkill.entry.def,
      combined: projected.text,
      inputParts: projected.inputParts,
      cwd,
      runAgent,
      provider: baseProvider,
      models,
      config: resolvedSettings.config,
      wantsStream: true,
      sessionId: session.id,
      activeAgents: prepared.toolUseContext.agentDefinitions!.activeAgents,
      registry: prepared.toolContext.registry,
      permissionContext: prepared.toolContext.permissionContext,
      execution: prepared.toolContext.execution,
    })
    unsubTelemetry?.()
    void flushUsage()
    transport.end()
    return finish({
      finalText: result ?? '',
      error: null,
      reason: 'skill_fork',
    })
  }

  if (emitHandshake && transport !== noopTransport) {
    wire.emit(
      buildInitMessage({
        session_id: session.id,
        permission_mode: session.permissionMode.mode,
        cwd,
      }),
    )
    wire.emit(
      modeChangedMessage(session.permissionMode.mode, {
        session_id: session.id,
      }),
    )
  }

  if (prepared.modeChanged) {
    appendModeChange(session.id, session)
    wire.emit(
      modeChangedMessage(session.permissionMode.mode, {
        session_id: session.id,
      }),
    )
  }

  const unsubMode = eventBus.on('mode_changed', data => {
    const newMode = (data as { mode: string }).mode
    if (newMode && isValidExternalMode(newMode)) {
      appendModeChange(session.id, session)
      wire.emit(modeChangedMessage(newMode, { session_id: session.id }))
    }
  })

  const mainModel = models.profile('large')
  const mainModelId = mainModel.model
  const provider = await bindSystemTurns(
    baseProvider,
    mainModel,
    cwd,
    turnStartTime,
  )
  const fallbackTier = resolvedSettings.config.fallbackModelTier
  const fallback = models.fallbackProvider('large')
  const fallbackProvider =
    fallback && fallbackTier
      ? await bindSystemTurns(
          fallback,
          models.profile(fallbackTier),
          cwd,
          turnStartTime,
        )
      : undefined
  const refreshSystemPrompt = createTurnPromptResolver({
    session,
    cwd,
    prepared,
    activeAgents: prepared.toolUseContext.agentDefinitions?.activeAgents ?? [],
    primary: mainModel.promptProfile,
    primaryTurns: provider.systemTurns,
    fallbackTurns: fallbackProvider?.systemTurns,
    fallback: fallbackTier
      ? models.profile(fallbackTier).promptProfile
      : undefined,
  })
  const initialPrompt = () =>
    refreshSystemPrompt({
      modelId: mainModelId,
      usingFallback: false,
      tools: prepared.tools,
      deferredToolPool: prepared.deferredToolPool,
    })

  if (prepared.manualCompact) {
    const instructions = prepared.manualCompact.instructions.trim()
    const msgsBefore = session.messages.length
    const manualActiveMessages = getActiveModelMessages(
      session.messages,
      session.id,
    )
    const tokensBefore = tokenCountWithEstimation(manualActiveMessages).total
    let replyText: string
    try {
      const model = mainModelId
      const compactSystemPrompt = await initialPrompt()
      const cacheSafeParams = createCacheSafeParams({
        systemPrompt: compactSystemPrompt,
        tools: prepared.tools,
        provider,
        model,
        messages: manualActiveMessages,
      })
      const outcome = await compactIfNeeded(
        manualActiveMessages,
        eventBus,
        wire,
        model,
        cwd,
        [],
        {
          force: true,
          trigger: 'manual',
          abortSignal: turnAbort.signal,
          instructions: instructions || undefined,
          enrichment: {
            toolNames: Object.keys(prepared.tools),
            getDeferredToolNames: () =>
              Object.keys(prepared.deferredToolPool ?? {}),
            getInvokedSkills: () => getInvokedSkillsForAgent(session, null),
          },
          sessionMemory: resolvedSettings.config.sessionMemory,
          readFileState: session.readFileState as
            import('../utils/read/types.js').ReadFileState | undefined,
          runAgent,
          cacheSafeParams,
        },
        resolvedSettings.config.compaction,
        provider,
        session.id,
      )
      if (
        isSummarizingCompactSource(outcome.source) &&
        outcome.appendMessages?.length
      ) {
        resetMemorySelector(session.id)
        session.messages.push(...outcome.appendMessages)
        for (const message of outcome.appendMessages) {
          appendMessage(session.id, message)
        }
        const activeMessages = getActiveModelMessages(
          session.messages,
          session.id,
        )
        const tokensAfter = tokenCountWithEstimation(activeMessages).total
        const tokenLine = `~${tokensBefore.toLocaleString()} -> ~${tokensAfter.toLocaleString()} tokens`
        replyText =
          `Compacted: ${msgsBefore} transcript messages, ${activeMessages.length} active messages` +
          ` (kept ${outcome.keptMessageCount} recent), ${tokenLine}.` +
          (instructions ? `\nFocus: ${instructions}` : '')
      } else {
        replyText =
          msgsBefore < 2
            ? 'Nothing to compact yet -- the conversation is too short.'
            : 'Compaction did not reduce the conversation (summarizer returned no change).'
      }
    } catch (e) {
      replyText = `Compaction failed: ${(e as Error).message}`
    }

    wire.textDelta(replyText)
    wire.finish('compact')
    unsubMode()
    unsubTelemetry?.()
    void flushUsage()
    if (transport !== noopTransport) transport.end()
    return finish({ finalText: replyText, error: null, reason: 'compact' })
  }

  if (prepared.forceSummary) {
    const sm = resolvedSettings.config.sessionMemory
    let replyText: string
    if (!sm.enabled) {
      replyText = 'Session memory is disabled in settings.'
    } else {
      const systemPrompt = await initialPrompt()
      const side = resolveSidePathModel({
        models,
        cacheSafe: sm.cacheSafe,
        modelTier: sm.modelTier,
        mainProvider: provider,
        mainModelId,
      })
      const activeMemoryMessages = getActiveModelMessages(
        session.messages,
        session.id,
      )
      const cacheSafeParams = side.cacheSafe
        ? createCacheSafeParams({
            systemPrompt,
            tools: prepared.tools,
            provider: side.provider,
            model: side.modelId,
            messages: activeMemoryMessages,
          })
        : undefined
      const result = await extractSessionMemory({
        messages: activeMemoryMessages,
        sessionId: session.id,
        provider: side.provider,
        modelId: side.modelId,
        config: sm,
        compaction: resolvedSettings.config.compaction,
        force: true,
        runAgent,
        cwd,
        cacheSafeParams,
      })
      const memPath = getSessionMemoryPath(session.id)
      replyText = result.ok
        ? `Session memory updated.\n${memPath}`
        : `Session memory update skipped: ${result.error ?? 'unknown'}`
    }
    wire.textDelta(replyText)
    wire.finish('slash_command')
    unsubMode()
    unsubTelemetry?.()
    void flushUsage()
    if (transport !== noopTransport) transport.end()
    return finish({
      finalText: replyText,
      error: null,
      reason: 'slash_command',
    })
  }

  if (prepared.immediateReply !== null) {
    wire.textDelta(prepared.immediateReply)
    wire.finish('slash_command')
    unsubMode()
    unsubTelemetry?.()
    void flushUsage()
    if (transport !== noopTransport) transport.end()
    return finish({
      finalText: prepared.immediateReply,
      error: null,
      reason: 'slash_command',
    })
  }

  const unsubDiscover = eventBus.on('tools_discovered', data => {
    const names = (data as { tools: string[] }).tools
    if (!session.discoveredTools) session.discoveredTools = new Set()
    for (const n of names) session.discoveredTools.add(n)
  })

  const messagesBefore = session.messages.length
  const persisted = new Set<Message>()
  let finalText = ''
  let runError: Error | null = null
  let queryReason: QueryStopReason | undefined

  const turnMessages = () => session.messages.slice(messagesBefore)
  const openingTurnMessage = () =>
    turnMessages().find(
      message =>
        isRoleMessage(message) &&
        message.role === 'user' &&
        !!message.isMeta === !!isMeta,
    )
  const updateRunCheckpoint = () => {
    if (!durableRunId) return
    const messages = turnMessages()
    const lastMessageUuid = [...messages]
      .reverse()
      .find(message => typeof message.uuid === 'string')?.uuid
    checkpointDurableRun(durableRunId, {
      openingMessageUuid: openingTurnMessage()?.uuid,
      lastMessageUuid,
    })
  }
  /** Writes what the engine did not, e.g. when the turn failed early. */
  const persistRemainingMessages = () => {
    for (const message of turnMessages()) {
      if (persisted.has(message)) continue
      appendMessage(session.id, message)
      persisted.add(message)
    }
    updateRunCheckpoint()
  }

  wire.turnState('preparing', 'prompt.resolve', 'Preparing context')
  const systemPrompt = await initialPrompt()
  turnProfile.checkpoint('prompt_ready')

  try {
    const sessionMemorySide = resolveSidePathModel({
      models,
      cacheSafe: resolvedSettings.config.sessionMemory.cacheSafe,
      modelTier: resolvedSettings.config.sessionMemory.modelTier,
      mainProvider: provider,
      mainModelId,
    })
    const autoMemoryConfig = resolveAutoMemoryConfig(resolvedSettings.config)
    const autoMemorySide = resolveSidePathModel({
      models,
      cacheSafe: autoMemoryConfig.cacheSafe,
      modelTier: autoMemoryConfig.modelTier,
      mainProvider: provider,
      mainModelId,
      defaultTier: 'medium',
    })
    const prefetchSide = resolveSidePathModel({
      models,
      cacheSafe: false,
      modelTier: autoMemoryConfig.prefetchModelTier,
      mainProvider: provider,
      mainModelId,
      defaultTier: 'small',
    })
    const memoryHooks = createMemoryLifecycleHooks({
      compaction: resolvedSettings.config.compaction,
      sessionMemory: resolvedSettings.config.sessionMemory,
      sessionMemoryModelId: sessionMemorySide.modelId,
      sessionMemoryProvider: sessionMemorySide.provider,
      autoMemory: prepared.memoryBinding.extract.enabled
        ? autoMemoryConfig
        : { ...autoMemoryConfig, enabled: false },
      autoMemoryModelId: autoMemorySide.modelId,
      autoMemoryProvider: autoMemorySide.provider,
      runAgent,
      memoryDir: prepared.memoryBinding.writeDir,
      extractEnabled: prepared.memoryBinding.extract.enabled,
      vocabulary: prepared.memoryBinding.prompt.vocabulary,
    })

    const prefetchDirs = prepared.memoryBinding.readDirs
    const memoryPrefetch =
      !isMeta &&
      prefetchDirs.length > 0 &&
      autoMemoryConfig.prefetchEnabled !== false
        ? startRelevantMemoryPrefetch(session.messages, {
            config: autoMemoryConfig,
            memPath: prefetchDirs[0]!,
            memPaths: prefetchDirs,
            provider: prefetchSide.provider,
            modelId: prefetchSide.modelId,
            readFileState: prepared.toolUseContext.readFileState,
            queryText: prepared.effectiveMessage,
            abortSignal: turnAbort.signal,
            sessionId: session.id,
          })
        : undefined

    // Memories recalled before the first request. The loop adds them to the
    // conversation ahead of the user message, so they are written in order.
    const recalledMemories: Message[] = []
    try {
      if (memoryPrefetch) {
        const recallDecision = resolveMemoryRecallDecision(
          prepared.effectiveMessage,
          memoryPrefetch.immediateStrong,
        )
        const immediateAttachments = consumeImmediateMemoryPrefetch(
          memoryPrefetch,
          prepared.toolUseContext.readFileState,
          0,
        )
        recalledMemories.push(...immediateAttachments)
        if (immediateAttachments.length > 0) {
          console.log(
            `[agent:main] memory recall decision=fast-hit attached=${immediateAttachments.length} before=step0`,
          )
        } else if (recallDecision === 'recall') {
          const semantic = await consumeMemoryPrefetchWithTimeout(
            memoryPrefetch,
            prepared.toolUseContext.readFileState,
            0,
          )
          recalledMemories.push(...semantic.attachments)
          console.log(
            semantic.timedOut
              ? '[agent:main] memory recall decision=semantic-timeout before=step0'
              : `[agent:main] memory recall decision=semantic-ready attached=${semantic.attachments.length} before=step0`,
          )
        } else {
          console.log(
            '[agent:main] memory recall decision=no-intent semantic=async',
          )
        }
      }
      const canUseTool = createCanUseTool({
        cwd,
        getDefinition: prepared.getToolDefinition,
        permissionContext: prepared.toolContext.permissionContext,
        session,
        wire,
        abortSignal: turnAbort.signal,
        // A scheduled turn has nobody watching it.
        interactive: !isMeta,
      })
      // Subagents ask through the same gate as the main agent. The mode
      // limits only the main thread; subagents have their own tool lists.
      prepared.toolContext.canUseTool = canUseTool
      const mainThreadCanUseTool = withModeGate(
        canUseTool,
        () => session.permissionMode.mode,
        name => isToolReadOnly(prepared.getToolDefinition(name)),
      )

      const hooks = createSessionHookRunner({
        hooks: resolvedSettings.config.hooks,
        remote: isRemoteWorkspace(session.workspace),
        cwd,
        sessionId: session.id,
        transcriptPath: getSessionTranscriptPath(session.id) ?? undefined,
        getPermissionMode: () => session.permissionMode?.mode,
      })
      prepared.toolContext.hooks = hooks
      // UserPromptSubmit hooks see what the user typed before the model does.
      // A scheduled turn has no user prompt to submit.
      // A refusal throws: the prompt never reaches the model or the
      // transcript, and the reason is the turn's error.
      const afterUserMessages =
        hooks && !isMeta
          ? await submitUserPrompt(hooks, message, turnAbort.signal)
          : undefined
      const result = await runSessionTurn(
        session.id,
        prepared.effectiveMessage,
        {
          tools: prepared.tools,
          systemPrompt,
          eventBus,
          wire,
          provider,
          fallbackProvider,
          toolUseSummary:
            resolvedSettings.config.toolUseSummaries === false
              ? undefined
              : {
                  provider: models.provider('small'),
                  model: models.profile('small').model,
                },
          cwd,
          compaction: resolvedSettings.config.compaction,
          sessionMemory: resolvedSettings.config.sessionMemory,
          messages: session.messages,
          images: inputParts ? undefined : imageRefs,
          inputParts: projected.inputParts,
          displayParts: projected.displayParts,
          leadingMessages: recalledMemories,
          attachmentPrelude,
          afterUserMessages,
          attachmentFiles,
          displayUserMessage: message,
          isMeta,
          expectVisibleResponse: !isMeta,
          subagentNames: prepared.subagentNames,
          deferredToolPool: prepared.deferredToolPool,
          refreshTools: prepared.refreshTools,
          getToolDefinition: prepared.getToolDefinition,
          canUseTool: mainThreadCanUseTool,
          hooks,
          concurrencyPolicy: prepared.concurrencyPolicy,
          isolateToolFailures: !isMeta,
          sessionId: session.id,
          turnProfiler: turnProfile,
          toolUseContext: prepared.toolUseContext,
          refreshSystemPrompt,
          memoryPrefetch,
          onFullCompaction: () => resetMemorySelector(session.id),
          abortSignal: turnAbort.signal,
          onAfterStep: memoryHooks.onAfterStep,
          onTurnEnd: memoryHooks.onTurnEnd,
        },
        {
          onSeeded: () => {
            const opening = openingTurnMessage()
            if (!opening) return
            if (durableRunId && opening.uuid) {
              prepareDurableRunOpening(durableRunId, opening.uuid)
            }
            if (!isMeta && opening.uuid) {
              fileHistoryMakeSnapshot(session.id, opening.uuid)
              wire.userMessageSaved(opening.uuid)
            }
            stampTurnTiming(turnMessages(), {
              isMeta: !!isMeta,
              startTime: turnStartTime,
              endTime: turnStartTime,
            })
          },
          onPersisted: message => {
            persisted.add(message)
            // A message the user sent during the turn can be rewound to as
            // well: what the agent changes from here on is backed up under it.
            if (isUserQueuedMessage(message) && message.uuid) {
              fileHistoryMakeSnapshot(session.id, message.uuid)
            }
            updateRunCheckpoint()
          },
        },
      )
      finalText = result.finalText
      queryReason = result.reason
    } finally {
      memoryPrefetch?.dispose()
    }
  } catch (e) {
    runError = e as Error
  } finally {
    unsubDiscover()
    unsubMode()
    unsubTelemetry?.()
    prepared.toolContext.execution?.dispose?.()
    void flushUsage()
  }

  const turnEndTime = Date.now()
  turnProfile.checkpoint('turn_complete')
  stampTurnTiming(turnMessages(), {
    isMeta: !!isMeta,
    startTime: turnStartTime,
    endTime: turnEndTime,
  })
  const opening = openingTurnMessage()
  if (opening?.uuid) {
    appendTurnTiming(session.id, opening.uuid, turnStartTime, turnEndTime)
  }
  persistRemainingMessages()

  // A turn ends with one result event. query() emits it for every exit but
  // an abort; fill in only when it stayed silent or never got to run.
  const queryReported = queryReason !== undefined && queryReason !== 'aborted'
  if (!queryReported) {
    if (runError) wire.error(runError.message)
    else wire.done()
  }
  if (transport !== noopTransport) transport.end()

  return finish({
    finalText,
    error: runError,
    reason: turnAbort.signal.aborted
      ? abortReasonFromSignal(turnAbort.signal)
      : queryReason === 'completed'
        ? undefined
        : queryReason,
    queryReason,
    interrupted:
      turnAbort.signal.aborted || queryReason === 'aborted' || undefined,
  })
}
