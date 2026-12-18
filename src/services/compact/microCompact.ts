/**
 * Micro-compaction: cheap, no-LLM pass that clears old tool results.
 *
 * Keep every tool call intact. Replacing Write/Edit arguments with a marker
 * would teach the model to repeat an invalid call on subsequent turns.
 *
 * When Read results are cleared, matching entries are dropped from
 * `readFileState` so cleared text is no longer treated as visible to the model.
 */
import * as fs from 'fs'
import * as path from 'path'
import type { Message, ToolMessage, ToolResultPart } from '../../core/types.js'
import { isRoleMessage } from '../../core/types.js'
import type { ReadFileState } from '../../utils/read/types.js'
import { invalidateReadPaths } from '../../utils/read/read-file-state.js'
import { resolveFileInCwd } from '../../utils/read/index.js'
import {
  BASH_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  FILE_READ_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  BROWSER_TOOL_NAMES,
} from '../../constants/tool_names.js'
import { estimateMessageTokens, estimateToolResultTokens } from './tokens.js'
import {
  isPersistedReference,
  offloadReferenceForCompact,
  relocatePersistedReference,
} from '../tool-storage/index.js'
import {
  countOutputImages,
  isToolResultError,
  toolResultOutputToText,
} from '../../utils/tool-result-content.js'
import {
  findLastCompactBoundaryIndex,
  getMessagesAfterCompactBoundary,
} from '../../core/messages/compact-boundary.js'
import {
  getCachedSessionLocation,
  getToolResultFilePath,
  sessionDataDir,
} from '../../session/paths.js'

const MICRO_COMPACT_MARKER = '[Old tool result content cleared to save context]'

const CLEARABLE_TOOL_RESULTS = new Set<string>([
  BASH_TOOL_NAME,
  'shell',
  POWERSHELL_TOOL_NAME,
  GLOB_TOOL_NAME,
  GREP_TOOL_NAME,
  FILE_READ_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
  EDIT_FILE_TOOL_NAME,
  WEB_FETCH_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  // Browser YAML snapshots fill the window in a few dozen clicks; drop old
  // ones in micro-compact so fill loops do not full-LLM-compact every minute.
  ...BROWSER_TOOL_NAMES,
])

const MIN_RESULT_CHARS = 64
const OTHER_TOOL_MIN_CHARS = 2_000

function compactableResult(
  part: ToolResultPart,
  text = toolResultOutputToText(part.output),
) {
  const images = countOutputImages(part.output)
  const minChars = CLEARABLE_TOOL_RESULTS.has(part.toolName)
    ? MIN_RESULT_CHARS
    : OTHER_TOOL_MIN_CHARS
  if (
    (!images && text.length < minChars) ||
    isToolResultError(part, text) ||
    text === MICRO_COMPACT_MARKER ||
    isPersistedReference(text)
  )
    return undefined
  const tokens = estimateToolResultTokens(part.toolName, text, images)
  return {
    text,
    savings: (replacement: string) =>
      tokens - estimateToolResultTokens(part.toolName, replacement),
  }
}

export interface MicroCompactResult {
  messages: Message[]
  tokensFreed: number
  cleared: number
  /** Absolute paths whose Read results were cleared (for readFileState sync). */
  clearedReadAbsPaths: string[]
}

type ClearedToolResult = {
  messageUuid: string
  toolCallId: string
  replacement: string
}

function replacementForSession(
  sessionId: string,
  saved: ClearedToolResult,
): string {
  if (!isPersistedReference(saved.replacement)) return saved.replacement
  return relocatePersistedReference(
    saved.replacement,
    getToolResultFilePath(sessionId, saved.toolCallId),
  )
}

type MicroCompactState = {
  boundaryUuid?: string
  results: Map<string, ClearedToolResult>
  /** Last usage measured before restoring legacy tool arguments or results. */
  staleUsageThrough?: string
}

const sessionMicroCompactState = new Map<string, MicroCompactState>()
/** Sessions whose on-disk projection has already been read this process. */
const loadedFromDisk = new Set<string>()

const STATE_FILE_NAME = 'micro-compact.json'
const STATE_FILE_VERSION = 1

type PersistedMicroCompactState = {
  version: number
  boundaryUuid?: string
  results: ClearedToolResult[]
  staleUsageThrough?: string
  /** Legacy v1 only. Never replay or write these input clears. */
  inputs?: Pick<ClearedToolResult, 'messageUuid' | 'toolCallId'>[]
}

function currentBoundaryUuid(messages: readonly Message[]): string | undefined {
  const index = findLastCompactBoundaryIndex(messages)
  return index >= 0 ? messages[index]!.uuid : undefined
}

function stateKey(messageUuid: string, toolCallId: string): string {
  return `${messageUuid}\0${toolCallId}`
}

function stateFilePath(sessionId: string): string | undefined {
  const loc = getCachedSessionLocation(sessionId)
  return loc
    ? path.join(sessionDataDir(loc, sessionId), STATE_FILE_NAME)
    : undefined
}

/**
 * The real-usage token baseline is measured on the projected view, so losing
 * the projection on restart would send raw payloads while the estimate still
 * reports the small projected size. Persist it next to the transcript.
 */
function persistState(sessionId: string): void {
  const filePath = stateFilePath(sessionId)
  if (!filePath) return
  const state = sessionMicroCompactState.get(sessionId)
  let tempPath: string | undefined
  try {
    if (!state) {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
      return
    }
    const data: PersistedMicroCompactState = {
      version: STATE_FILE_VERSION,
      boundaryUuid: state.boundaryUuid,
      results: [...state.results.values()],
      staleUsageThrough: state.staleUsageThrough,
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tempPath, JSON.stringify(data), {
      encoding: 'utf-8',
      flag: 'wx',
    })
    fs.renameSync(tempPath, filePath)
    tempPath = undefined
  } catch (err) {
    if (tempPath) {
      try {
        fs.unlinkSync(tempPath)
      } catch {
        // Best-effort cleanup; preserve the original state file.
      }
    }
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[compact] micro-compact state persist failed: ${msg}`)
  }
}

function loadState(
  sessionId: string,
  messages?: readonly Message[],
): MicroCompactState | undefined {
  const cached = sessionMicroCompactState.get(sessionId)
  if (cached || loadedFromDisk.has(sessionId)) return cached
  const filePath = stateFilePath(sessionId)
  if (!filePath) return undefined
  try {
    if (!fs.existsSync(filePath)) {
      loadedFromDisk.add(sessionId)
      return undefined
    }
    const data = JSON.parse(
      fs.readFileSync(filePath, 'utf-8'),
    ) as PersistedMicroCompactState
    if (data.version !== STATE_FILE_VERSION) {
      loadedFromDisk.add(sessionId)
      return undefined
    }
    // A stale snapshot must not mark the real boundary's migration as done.
    if (messages && data.boundaryUuid !== currentBoundaryUuid(messages)) {
      return undefined
    }
    const state: MicroCompactState = {
      boundaryUuid: data.boundaryUuid,
      results: new Map(
        (data.results ?? []).map(r => [
          stateKey(r.messageUuid, r.toolCallId),
          r,
        ]),
      ),
      staleUsageThrough: data.staleUsageThrough,
    }
    sessionMicroCompactState.set(sessionId, state)
    loadedFromDisk.add(sessionId)
    if (messages) {
      // Older projections could hide failed writes or inflate small receipts.
      // Discard those entries once, along with obsolete argument clears.
      const inputs = new Set(data.inputs?.map(r => r.messageUuid))
      let restored = false
      for (const message of messages) {
        if (!message.uuid) continue
        if (inputs.has(message.uuid)) restored = true
        if (!isRoleMessage(message) || message.role !== 'tool') continue
        for (const part of message.content) {
          const key = stateKey(message.uuid, part.toolCallId)
          const saved = state.results.get(key)
          if (!saved) continue
          const text = toolResultOutputToText(part.output)
          if (text === saved.replacement || isPersistedReference(text)) continue
          const original = compactableResult(part, text)
          if (
            !original ||
            original.savings(replacementForSession(sessionId, saved)) <= 0
          ) {
            state.results.delete(key)
            restored = true
          }
        }
      }
      // Pin the cutoff once so later requests can use fresh usage baselines.
      if (restored) {
        for (let i = messages.length - 1; i >= 0; i--) {
          const m = messages[i]!
          if (isRoleMessage(m) && m.role === 'assistant' && m.usage && m.uuid) {
            state.staleUsageThrough = m.uuid
            break
          }
        }
        persistState(sessionId)
      }
    }
    return state
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn(`[compact] micro-compact state load failed: ${msg}`)
    return undefined
  }
}

function dropState(sessionId: string): void {
  sessionMicroCompactState.delete(sessionId)
  persistState(sessionId)
}

/**
 * Forget a session's in-process micro-compaction projection. The on-disk
 * copy is kept so the projection is reloaded on next use.
 */
export function resetMicroCompactState(sessionId?: string): void {
  if (!sessionId) return
  sessionMicroCompactState.delete(sessionId)
  loadedFromDisk.delete(sessionId)
}

/**
 * Move clears that belong to a preserved compact tail onto its new boundary.
 * Clears outside the tail are discarded with the summarized head.
 */
export function rebaseMicroCompactState(
  sessionId: string | undefined,
  preservedTail: readonly Message[],
  compactedMessages: readonly Message[],
): void {
  if (!sessionId) return
  if (preservedTail.length === 0) {
    dropState(sessionId)
    return
  }
  // The preserved tail alone does not include the previous boundary.
  const state = loadState(sessionId)
  if (!state) return
  const kept = new Set(
    preservedTail.map(message => message.uuid).filter(Boolean) as string[],
  )
  for (const [key, value] of state.results) {
    if (!kept.has(value.messageUuid)) state.results.delete(key)
  }
  // The new boundary already excludes usage from the preserved tail.
  delete state.staleUsageThrough
  state.boundaryUuid = currentBoundaryUuid(compactedMessages)
  if (state.results.size === 0) {
    dropState(sessionId)
    return
  }
  persistState(sessionId)
}

/**
 * Reapply prior micro-clears to a freshly reconstructed active model view.
 * A reader can hold an older snapshot. Only a successful compaction may
 * migrate or discard the session's projection.
 */
export function applyMicroCompactProjection(
  messages: Message[],
  sessionId?: string,
): Message[] {
  if (!sessionId) return messages
  const state = loadState(sessionId, messages)
  if (!state || state.boundaryUuid !== currentBoundaryUuid(messages))
    return messages

  const cutoff = state.staleUsageThrough
    ? messages.findIndex(m => m.uuid === state.staleUsageThrough)
    : -1
  let changed = false
  const projected = messages.map((message, index) => {
    if (!isRoleMessage(message) || !message.uuid) return message
    if (index <= cutoff && message.role === 'assistant' && message.usage) {
      // Only mask the projected copy; preserve accounting in the transcript.
      changed = true
      return { ...message, usage: undefined }
    }
    if (message.role === 'tool') {
      let touched = false
      const content = message.content.map(part => {
        const cleared = state.results.get(
          stateKey(message.uuid!, part.toolCallId),
        )
        if (!cleared) return part
        touched = true
        const replacement = replacementForSession(sessionId, cleared)
        return {
          ...part,
          output: { type: 'text' as const, value: replacement },
        }
      })
      if (touched) {
        changed = true
        return { ...message, content } as ToolMessage
      }
    }
    return message
  })
  return changed ? projected : messages
}

/** Canonical active model/lifecycle view: latest boundary plus micro clears. */
export function getActiveModelMessages(
  messages: readonly Message[],
  sessionId?: string,
): Message[] {
  return applyMicroCompactProjection(
    getMessagesAfterCompactBoundary(messages),
    sessionId,
  )
}

function collectReadAbsByToolCallId(
  messages: Message[],
  cwd?: string,
): Map<string, string> {
  const map = new Map<string, string>()
  for (const m of messages) {
    if (!isRoleMessage(m) || m.role !== 'assistant') continue
    for (const part of m.content) {
      if (part.type !== 'tool-call') continue
      if (part.toolName !== FILE_READ_TOOL_NAME) continue
      const fp = part.input?.file_path
      if (typeof fp !== 'string' || !fp) continue
      if (cwd) {
        const resolved = resolveFileInCwd(cwd, fp)
        if (!('error' in resolved)) {
          map.set(part.toolCallId, resolved.abs)
          continue
        }
      }
      map.set(part.toolCallId, path.isAbsolute(fp) ? fp : path.resolve(fp))
    }
  }
  return map
}

function absFromToolUseResult(tur: unknown, cwd?: string): string | undefined {
  if (!tur || typeof tur !== 'object') return undefined
  const file = (tur as { file?: { filePath?: string } }).file
  const fp = file?.filePath
  if (typeof fp !== 'string' || !fp) return undefined
  if (cwd) {
    const resolved = resolveFileInCwd(cwd, fp)
    if (!('error' in resolved)) return resolved.abs
  }
  return path.isAbsolute(fp) ? fp : path.resolve(fp)
}

/**
 * Ordered ids of tool results micro-compaction is allowed to clear.
 *
 * Granularity is one id per tool call, not one per tool message. A step that
 * issues four parallel Reads lands in a single `tool` message, so counting
 * messages would treat the whole batch as one recent item and never clear any
 * of it. Keeping the last N compactable tool ids avoids that.
 */
function collectCompactableToolIds(messages: Message[]): string[] {
  const ids = new Set<string>()
  const eligible = new Set<string>()
  for (const m of messages) {
    if (!isRoleMessage(m)) continue
    // Record invocation order before we know the size of MCP results.
    // Short built-in receipts still count towards the recent-call window.
    if (m.role === 'assistant') {
      for (const part of m.content) {
        if (part.type !== 'tool-call') continue
        ids.add(part.toolCallId)
        if (CLEARABLE_TOOL_RESULTS.has(part.toolName))
          eligible.add(part.toolCallId)
      }
      continue
    }
    // Also support standalone results and large outputs from other tools.
    if (m.role !== 'tool') continue
    for (const part of m.content) {
      ids.add(part.toolCallId)
      if (
        CLEARABLE_TOOL_RESULTS.has(part.toolName) ||
        compactableResult(part)
      ) {
        eligible.add(part.toolCallId)
      }
    }
  }
  return [...ids].filter(id => eligible.has(id))
}

export function microCompact(
  messages: Message[],
  keepRecent: number,
  sessionId?: string,
  opts?: { cwd?: string; readFileState?: ReadFileState; preserveFrom?: number },
): MicroCompactResult {
  const compactableIds = collectCompactableToolIds(messages)
  const keep = Math.max(0, keepRecent)
  if (compactableIds.length <= keep) {
    return { messages, tokensFreed: 0, cleared: 0, clearedReadAbsPaths: [] }
  }

  const clearSet = new Set(
    compactableIds.slice(0, compactableIds.length - keep),
  )
  const readAbsById = collectReadAbsByToolCallId(messages, opts?.cwd)
  const clearedReadAbsPaths = new Set<string>()

  let tokensFreed = 0
  let cleared = 0

  const out = messages.map((m, index) => {
    // The latest parallel batch can contain more calls than keepRecent.
    if (opts?.preserveFrom !== undefined && index >= opts.preserveFrom) return m
    if (!isRoleMessage(m) || m.role !== 'tool') return m
    let touched = false
    const content = m.content.map(part => {
      if (!clearSet.has(part.toolCallId)) return part
      const original = compactableResult(part)
      if (!original) return part
      const replacement = offloadReferenceForCompact(
        sessionId,
        part.toolCallId,
        part.toolName,
        original.text,
        MICRO_COMPACT_MARKER,
        text => original.savings(text) > 0,
      )
      if (!replacement) return part
      if (part.toolName === FILE_READ_TOOL_NAME) {
        const abs =
          absFromToolUseResult(part.toolUseResult, opts?.cwd) ??
          readAbsById.get(part.toolCallId)
        if (abs) clearedReadAbsPaths.add(abs)
      }
      tokensFreed += original.savings(replacement)
      cleared++
      touched = true
      return { ...part, output: { type: 'text' as const, value: replacement } }
    })
    return touched ? { ...m, content } : m
  })

  if (clearedReadAbsPaths.size > 0) {
    invalidateReadPaths(opts?.readFileState, clearedReadAbsPaths)
  }

  if (sessionId && cleared > 0) {
    rememberMicroCompactProjection(sessionId, messages, out)
  }

  return {
    messages: cleared ? out : messages,
    tokensFreed,
    cleared,
    clearedReadAbsPaths: [...clearedReadAbsPaths],
  }
}

function rememberMicroCompactProjection(
  sessionId: string,
  original: Message[],
  projected: Message[],
): void {
  const boundaryUuid = currentBoundaryUuid(original)
  let state = loadState(sessionId, original)
  if (!state || state.boundaryUuid !== boundaryUuid) {
    state = {
      boundaryUuid,
      results: new Map(),
    }
    sessionMicroCompactState.set(sessionId, state)
  }

  for (let i = 0; i < original.length; i++) {
    const before = original[i]
    const after = projected[i]
    if (
      !before ||
      !after ||
      !isRoleMessage(before) ||
      !isRoleMessage(after) ||
      !before.uuid
    ) {
      continue
    }
    if (before.role === 'tool' && after.role === 'tool') {
      for (let j = 0; j < before.content.length; j++) {
        const priorPart = before.content[j]
        const nextPart = after.content[j]
        if (!priorPart || !nextPart || priorPart === nextPart) continue
        state.results.set(stateKey(before.uuid, priorPart.toolCallId), {
          messageUuid: before.uuid,
          toolCallId: priorPart.toolCallId,
          replacement: toolResultOutputToText(nextPart.output),
        })
      }
    }
  }
  persistState(sessionId)
}

/**
 * Re-estimate token count after micro-compaction. Avoids full
 * re-estimation if we know how many tokens were freed.
 */
export function estimateAfterMicroCompact(
  messages: Message[],
  priorTotal: number,
  freed: number,
): number {
  if (freed > 0) return priorTotal - freed
  let t = 0
  for (const m of messages) t += estimateMessageTokens(m)
  return t
}
