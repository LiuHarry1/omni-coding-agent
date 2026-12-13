/**
 * Turn-end auto-memory extraction.
 *
 * - Trigger only when last assistant has no tool_calls (caller enforces)
 * - Skip if main agent already wrote memdir since cursor
 * - Throttle every N eligible turns
 * - Queue lock by memdir path (multi-session same repo)
 * - Optional wait if session-memory extract is in-flight
 */
import * as path from 'path'
import type {
  AutoMemoryConfig,
  IProvider,
  MemoryVocabulary,
  Message,
  RunAgentFn,
} from '../../core/types.js'
import { isRoleMessage } from '../../core/types.js'
import { isUserQueuedMessage } from '../../utils/attachments/queued-commands.js'
import { isInterruptMessage } from '../../utils/interrupt.js'
import { isSystemReminderContent } from '../../utils/system-reminder.js'
import {
  createFilesystemPermissionContext,
  type FilesystemPermissionContext,
} from '../../utils/permissions/filesystem.js'
import {
  resolveToolFilePath,
  runForkedAgent,
  type CacheSafeParams,
  type CanUseToolFn,
} from '../../core/forked-agent.js'
import {
  EDIT_FILE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  FILE_READ_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../constants/tool_names.js'
import {
  ensureMessageUuids,
  getMessageUuid,
} from '../session-memory/messageUuid.js'
import { enqueueKeyedExtract } from '../session-memory/extractQueue.js'
import { waitForSessionMemoryExtraction } from '../session-memory/state.js'
import { buildExistingMemoriesManifest } from './inject.js'
import { ensureAutoMemDir, getAutoMemPath, isAutoMemPath } from './paths.js'
import { buildExtractAutoMemoryPrompt } from './prompts.js'
import {
  ensureIndexEntry,
  readEntrypointRaw,
  repairMemoryFrontmatterFiles,
  scanMemoryFiles,
} from './scan.js'
import { getAutoMemoryState } from './state.js'
import { createAutoMemoryWriteTools } from './memoryTools.js'

const AUTO_MEMORY_MAX_STEPS = 5

const proseSegmenter = new Intl.Segmenter('zh', { granularity: 'word' })

function hasEnoughWords(text: string): boolean {
  if (isSystemReminderContent(text)) return false
  if (text.trim().split(/\s+/u, 3).length === 3) return true
  if (!/\p{Script=Han}/u.test(text)) return false
  let words = 0
  for (const part of proseSegmenter.segment(text)) {
    if (part.isWordLike && ++words >= 3) return true
  }
  return false
}

function hasUserProse(message: Message): boolean {
  // The attachment wrapper is always meta, even for a human follow-up.
  if (isUserQueuedMessage(message))
    return hasEnoughWords(message.attachment.prompt)
  if (
    !isRoleMessage(message) ||
    message.role !== 'user' ||
    message.isMeta ||
    message.isCompactSummary ||
    message.continuation ||
    isInterruptMessage(message)
  )
    return false

  // Never combine captions across images or count the expanded Skill prompt.
  const input =
    message.displayParts ?? message.displayContent ?? message.content
  const hasAttachment =
    message.files?.length ||
    (Array.isArray(message.content) &&
      message.content.some(p => p.type === 'image' || p.type === 'file'))
  const qualifies = (text: string) =>
    !(hasAttachment && /^\(attached .+\)$/u.test(text)) && hasEnoughWords(text)
  return typeof input === 'string'
    ? qualifies(input)
    : input.some(part => part.type === 'text' && qualifies(part.text))
}

function messagesSince(messages: Message[], uuid?: string): Message[] {
  // Compaction can remove the cursor. In that case scan the active context.
  return uuid
    ? messages.slice(messages.findIndex(m => getMessageUuid(m) === uuid) + 1)
    : messages
}

function getWrittenFilePath(block: {
  type: string
  toolCallId?: string
  toolName?: string
  input?: Record<string, unknown>
}): { toolCallId: string; filePath: string } | undefined {
  if (block.type !== 'tool-call') return undefined
  if (
    block.toolName !== EDIT_FILE_TOOL_NAME &&
    block.toolName !== WRITE_FILE_TOOL_NAME
  ) {
    return undefined
  }
  const fp = block.input?.file_path
  return typeof block.toolCallId === 'string' && typeof fp === 'string'
    ? { toolCallId: block.toolCallId, filePath: fp }
    : undefined
}

function isSuccessfulToolResult(part: {
  type: string
  isError?: boolean
  output?: { type?: string; value?: unknown }
}): boolean {
  if (part.type !== 'tool-result' || part.isError === true) return false
  // Backward compatibility for transcripts persisted before isError was
  // consistently recorded.
  return !(
    part.output?.type === 'text' &&
    typeof part.output.value === 'string' &&
    part.output.value.startsWith('Error:')
  )
}

/**
 * Paths successfully written under memdir after the cursor. Requested,
 * denied, interrupted, or failed writes are excluded.
 */
export function getSuccessfulMemoryWritePathsSince(
  messages: Message[],
  sinceUuid: string | undefined,
  memPath: string,
  cwd?: string,
): string[] {
  const writePathsByCallId = new Map<string, string>()
  const successfulResultIds = new Set<string>()

  for (const message of messagesSince(messages, sinceUuid)) {
    if (!isRoleMessage(message) || !Array.isArray(message.content)) continue
    if (message.role === 'assistant') {
      for (const block of message.content) {
        const write = getWrittenFilePath(block)
        if (write) writePathsByCallId.set(write.toolCallId, write.filePath)
      }
    } else if (message.role === 'tool') {
      for (const part of message.content) {
        if (isSuccessfulToolResult(part)) {
          successfulResultIds.add(part.toolCallId)
        }
      }
    }
  }

  const successfulPaths = new Set<string>()
  for (const toolCallId of successfulResultIds) {
    const filePath = writePathsByCallId.get(toolCallId)
    if (!filePath) continue
    const abs = resolveToolFilePath(filePath, cwd)
    if (isAutoMemPath(abs, memPath)) successfulPaths.add(abs)
  }
  return [...successfulPaths]
}

function pathAllowedForRead(
  absPath: string,
  workspaceRoot: string,
  memPath: string,
): boolean {
  const resolved = path.resolve(absPath)
  if (isAutoMemPath(resolved, memPath)) return true
  const root = path.resolve(workspaceRoot)
  const rel = path.relative(root, resolved)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * Allow Read/Grep/Glob (workspace ∪ memdir); Edit/Write only memdir.
 */
export function createAutoMemCanUseTool(
  memoryDir: string,
  workspaceRoot: string,
): CanUseToolFn {
  const memPath = path.resolve(memoryDir)
  const cwd = path.resolve(workspaceRoot)

  return (toolName, input) => {
    if (
      toolName === FILE_READ_TOOL_NAME ||
      toolName === GREP_TOOL_NAME ||
      toolName === GLOB_TOOL_NAME
    ) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'file_path' in input &&
        typeof (input as { file_path: unknown }).file_path === 'string'
      ) {
        const abs = resolveToolFilePath(
          (input as { file_path: string }).file_path,
          cwd,
        )
        if (!pathAllowedForRead(abs, cwd, memPath)) {
          return {
            behavior: 'deny',
            message: `read limited to workspace and ${memPath}`,
          }
        }
      }
      // Glob/Grep may use path/pattern fields — allow; execute still sandboxed.
      return { behavior: 'allow', updatedInput: input }
    }

    if (
      (toolName === EDIT_FILE_TOOL_NAME || toolName === WRITE_FILE_TOOL_NAME) &&
      typeof input === 'object' &&
      input !== null &&
      'file_path' in input &&
      typeof (input as { file_path: unknown }).file_path === 'string'
    ) {
      const abs = resolveToolFilePath(
        (input as { file_path: string }).file_path,
        cwd,
      )
      if (isAutoMemPath(abs, memPath)) {
        return { behavior: 'allow', updatedInput: input }
      }
      return {
        behavior: 'deny',
        message: `only ${EDIT_FILE_TOOL_NAME}/${WRITE_FILE_TOOL_NAME} within ${memPath} are allowed`,
      }
    }

    return {
      behavior: 'deny',
      message: `only ${FILE_READ_TOOL_NAME}, ${GREP_TOOL_NAME}, ${GLOB_TOOL_NAME}, and ${EDIT_FILE_TOOL_NAME}/${WRITE_FILE_TOOL_NAME} within ${memPath} are allowed`,
    }
  }
}

function permissionContextWithMemdir(
  cwd: string,
  memPath: string,
): FilesystemPermissionContext {
  const base = createFilesystemPermissionContext(cwd)
  return {
    ...base,
    extraReadRoots: [...base.extraReadRoots, path.resolve(memPath)],
    extraWriteRoots: [...(base.extraWriteRoots ?? []), path.resolve(memPath)],
  }
}

/**
 * After extract: ensure each topic file has an index line.
 */
export function verifyAndRepairIndex(memPath: string): {
  topics: number
  repaired: number
  indexLines: number
} {
  const files = scanMemoryFiles(memPath)
  let repaired = 0
  for (const f of files) {
    const title = f.name ?? f.relPath.replace(/\.md$/i, '')
    if (ensureIndexEntry(memPath, f.relPath, title, f.description)) {
      repaired++
    }
  }
  const raw = readEntrypointRaw(memPath)
  const indexLines = raw
    .split('\n')
    .filter(l => l.trim().startsWith('-')).length
  return { topics: files.length, repaired, indexLines }
}

export type ExtractAutoMemoryArgs = {
  messages: Message[]
  sessionId: string
  provider: IProvider
  modelId: string
  config: AutoMemoryConfig
  runAgent: RunAgentFn
  cwd: string
  force?: boolean
  cacheSafeParams?: CacheSafeParams
  trustedDirectory?: string
  /** Explicit write target from MemoryBinding.writeDir. Overrides getAutoMemPath. */
  memoryDir?: string
  vocabulary?: MemoryVocabulary
}

export type ExtractAutoMemoryResult = {
  ok: boolean
  error?: string
  memoryPath?: string
  written?: number
}

function lastMessageUuid(messages: Message[]): string | undefined {
  const last = messages[messages.length - 1]
  return last ? getMessageUuid(last) : undefined
}

function advanceCursor(sessionId: string, messages: Message[]): void {
  const state = getAutoMemoryState(sessionId)
  const uuid = lastMessageUuid(messages)
  if (uuid) state.lastAutoMemoryMessageUuid = uuid
  state.lastCountedProseUuid = undefined
  state.turnsSinceExtract = 0
}

/** Count each eligible turn once. Failed attempts remain eligible for retry. */
export function shouldExtractAutoMemory(
  sessionId: string,
  cfg: AutoMemoryConfig,
  force?: boolean,
  proseUuid?: string,
): boolean {
  if (force) return true
  const every = Math.max(1, cfg.extractEveryNTurns ?? 1)
  const state = getAutoMemoryState(sessionId)
  if (!proseUuid || proseUuid !== state.lastCountedProseUuid) {
    state.turnsSinceExtract += 1
    state.lastCountedProseUuid = proseUuid
  }
  if (state.turnsSinceExtract < every) {
    console.log(
      `[auto-memory] throttle skip turns=${state.turnsSinceExtract}/${every} session=${sessionId}`,
    )
    return false
  }
  return true
}

async function runAutoMemoryExtract(
  args: ExtractAutoMemoryArgs,
  abortSignal: AbortSignal,
): Promise<ExtractAutoMemoryResult> {
  const {
    messages,
    sessionId,
    provider,
    modelId,
    config,
    runAgent,
    cwd,
    force,
    cacheSafeParams,
    trustedDirectory,
    memoryDir,
    vocabulary,
  } = args

  const memPath =
    memoryDir ??
    getAutoMemPath({
      cwd,
      trustedDirectory: trustedDirectory ?? config.directory,
    })
  // Check at dequeue time: an earlier extract may have advanced the cursor.
  const state = getAutoMemoryState(sessionId)
  const fresh = messagesSince(messages, state.lastAutoMemoryMessageUuid)
  const directWritePaths = getSuccessfulMemoryWritePathsSince(
    fresh,
    undefined,
    memPath,
    cwd,
  )
  if (!force && directWritePaths.length > 0) {
    const frontmatter = repairMemoryFrontmatterFiles(memPath, directWritePaths)
    advanceCursor(sessionId, messages)
    console.log(
      `[auto-memory] extract skipped (direct write) ` +
        `frontmatterRepaired=${frontmatter.repaired} ` +
        `frontmatterInvalid=${frontmatter.invalid} session=${sessionId}`,
    )
    return { ok: true, memoryPath: memPath, written: 0, error: 'skipped_wrote' }
  }

  if (!force) {
    let i = fresh.length - 1
    while (i >= 0 && !hasUserProse(fresh[i])) i--
    if (i < 0) {
      advanceCursor(sessionId, messages)
      return {
        ok: true,
        memoryPath: memPath,
        written: 0,
        error: 'skipped_no_prose',
      }
    }
    if (
      !shouldExtractAutoMemory(
        sessionId,
        config,
        false,
        getMessageUuid(fresh[i]),
      )
    ) {
      return { ok: false, error: 'throttle' }
    }
  }

  // Defer behind session-memory if that extract is mid-flight.
  try {
    await waitForSessionMemoryExtraction(sessionId, abortSignal)
  } catch {
    // A failed summary shouldn't prevent a separate long-term extraction.
  }
  if (abortSignal.aborted) return { ok: false, error: 'cancelled' }

  ensureAutoMemDir(memPath)
  const beforeScan = scanMemoryFiles(memPath)
  const beforeFiles = new Set(beforeScan.map(f => f.absPath))
  const beforeMtimes = new Map(beforeScan.map(f => [f.absPath, f.mtimeMs]))

  const existing = buildExistingMemoriesManifest(memPath)
  const skipIndex = config.prefetchEnabled !== false
  const userPrompt = buildExtractAutoMemoryPrompt({
    newMessageCount: Math.max(1, fresh.length),
    existingMemories: existing,
    memoryDir: memPath,
    skipIndex,
    vocabulary,
  })

  const canUseTool = createAutoMemCanUseTool(memPath, cwd)
  const permissionContext = permissionContextWithMemdir(cwd, memPath)
  const forkMessages = messages.slice()
  const useCacheSafe = config.cacheSafe !== false && !!cacheSafeParams
  const dedicatedWriteTools = createAutoMemoryWriteTools(memPath)

  try {
    if (useCacheSafe && cacheSafeParams) {
      const tools = { ...cacheSafeParams.tools }
      for (const name of [EDIT_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME]) {
        if (!tools[name]) tools[name] = dedicatedWriteTools[name]!
      }
      await runForkedAgent({
        prompt: userPrompt,
        abortSignal,
        runAgent,
        cacheSafeParams: {
          ...cacheSafeParams,
          tools,
          forkContextMessages: forkMessages,
        },
        canUseTool,
        forkLabel: force ? 'auto_memory_manual' : 'auto_memory',
        maxSteps: AUTO_MEMORY_MAX_STEPS,
        cwd,
        sessionId,
        contextOverrides: { permissionContext },
      })
    } else {
      // Restricted: only Read + Edit + Write schemas from parent tools if any.
      const tools = cacheSafeParams?.tools ?? {}
      const restricted: typeof tools = {}
      for (const name of [
        FILE_READ_TOOL_NAME,
        EDIT_FILE_TOOL_NAME,
        WRITE_FILE_TOOL_NAME,
        GREP_TOOL_NAME,
        GLOB_TOOL_NAME,
      ]) {
        if (tools[name]) restricted[name] = tools[name]!
      }
      for (const name of [EDIT_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME]) {
        if (!restricted[name]) restricted[name] = dedicatedWriteTools[name]!
      }
      if (Object.keys(restricted).length === 0) {
        return {
          ok: false,
          error: 'no_tools',
          memoryPath: memPath,
        }
      }
      await runForkedAgent({
        prompt: userPrompt,
        abortSignal,
        runAgent,
        systemPrompt:
          'You extract durable memories into the auto-memory directory. Follow the user prompt.',
        tools: restricted,
        provider,
        model: modelId,
        forkContextMessages: forkMessages,
        canUseTool,
        forkLabel: force ? 'auto_memory_manual' : 'auto_memory',
        maxSteps: AUTO_MEMORY_MAX_STEPS,
        cwd,
        sessionId,
        contextOverrides: { permissionContext },
      })
    }

    abortSignal.throwIfAborted()
    const unvalidatedAfter = scanMemoryFiles(memPath)
    const writtenPaths = unvalidatedAfter
      .filter(f => {
        if (!beforeFiles.has(f.absPath)) return true
        return beforeMtimes.get(f.absPath) !== f.mtimeMs
      })
      .map(f => f.absPath)
    const frontmatter = repairMemoryFrontmatterFiles(memPath, writtenPaths)
    const after =
      frontmatter.repaired > 0 ? scanMemoryFiles(memPath) : unvalidatedAfter
    const written = writtenPaths.length

    // Prefetch mode (default): do not maintain MEMORY.md index.
    const verify = skipIndex
      ? { topics: after.length, repaired: 0, indexLines: 0 }
      : verifyAndRepairIndex(memPath)
    advanceCursor(sessionId, messages)

    console.log(
      `[auto-memory] extract ran wrote=${written} topics=${verify.topics} ` +
        `indexLines=${verify.indexLines} repaired=${verify.repaired} ` +
        `frontmatterRepaired=${frontmatter.repaired} ` +
        `frontmatterInvalid=${frontmatter.invalid} ` +
        `skipIndex=${skipIndex ? 'yes' : 'no'} ` +
        `cacheSafe=${useCacheSafe ? 'yes' : 'no'} session=${sessionId}`,
    )
    return { ok: true, memoryPath: memPath, written }
  } catch (e) {
    if (abortSignal.aborted) return { ok: false, error: 'cancelled' }
    const msg = e instanceof Error ? e.message : String(e)
    console.warn(`[auto-memory] extract failed: ${msg}`)
    return { ok: false, error: msg, memoryPath: memPath }
  }
}

/**
 * Side-path auto-memory update. Fire-and-forget from turn-end only.
 */
export async function extractAutoMemories(
  args: ExtractAutoMemoryArgs,
): Promise<ExtractAutoMemoryResult> {
  if (!args.config.enabled) {
    return { ok: false, error: 'disabled' }
  }

  ensureMessageUuids(args.messages)

  const memPath =
    args.memoryDir ??
    getAutoMemPath({
      cwd: args.cwd,
      trustedDirectory: args.trustedDirectory ?? args.config.directory,
    })
  const lockKey = path.resolve(memPath)

  const parked: ExtractAutoMemoryArgs = {
    ...args,
    messages: args.messages.slice(),
    cacheSafeParams: args.cacheSafeParams
      ? {
          ...args.cacheSafeParams,
          forkContextMessages: args.messages.slice(),
        }
      : undefined,
  }

  return enqueueKeyedExtract(
    lockKey,
    parked,
    !!args.force,
    runAutoMemoryExtract,
    'auto-memory',
    (args.config.extractEveryNTurns ?? 1) <= 1,
  )
}

export function extractAutoMemoriesInBackground(
  args: ExtractAutoMemoryArgs,
): void {
  void extractAutoMemories(args).then(result => {
    if (result.error === 'coalesced') {
      console.log(
        `[auto-memory] extract superseded by newer pending memdir=${args.cwd}`,
      )
    }
  })
}
