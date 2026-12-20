import { ensureMessageUuid } from '../../services/session-memory/index.js'
import type {
  AnyTool,
  ChatInputPart,
  ImagePart,
  Message,
  TodoItem,
  UserContentPart,
  UserFileAttachment,
  UserMessage,
} from '../types.js'
import { isRoleMessage } from '../types.js'
import { createMetaUserMessage, createUserMessage } from '../message-factory.js'
import {
  EDIT_FILE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../constants/tool_names.js'
import { wrapInSystemReminder } from '../../utils/system-reminder.js'
import type { StreamResult } from '../agent/streamConsumer.js'
import {
  mediaTypeForExt,
  parseChatUploadUrl,
  parseDataUrl,
} from '../../utils/chat-uploads.js'
import {
  parseMaxTokensContextOverflowError,
  type MaxTokensContextOverflow,
} from '../stream-errors.js'
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  applyMaxTokensToChatBody,
  getMaxOutputTokens,
} from '../../services/llm/max-tokens.js'

export {
  DEFAULT_MAX_OUTPUT_TOKENS,
  applyMaxTokensToChatBody,
  getMaxOutputTokens,
}

/** Consecutive overloaded responses from the main model before falling back. */
export const MAX_OVERLOADED_RETRIES = 3
/** Max retry attempts for overflow max_tokens adjustment */
export const MAX_OVERFLOW_RETRIES = 2
/** Lowest max_tokens an output budget is ever shrunk to */
export const FLOOR_OUTPUT_TOKENS = 3_000
/** Headroom kept between the input tokens and the output budget */
export const OUTPUT_SAFETY_BUFFER = 1_000
/** Consecutive output-limit continuations before the turn errors out */
export const MAX_TRUNCATION_RECOVERIES = 3
/** max_tokens for continuation steps, clamped to the model's own ceiling */
export const ESCALATED_MAX_OUTPUT_TOKENS = 65_536

/**
 * max_tokens for the step after a truncation, or undefined to keep the
 * default. Only raises when the model declares a ceiling above the base.
 */
export function escalatedMaxOutputTokens(
  baseMaxOutputTokens: number,
  modelCap: number | undefined,
): number | undefined {
  if (!modelCap || modelCap <= baseMaxOutputTokens) return undefined
  return Math.min(ESCALATED_MAX_OUTPUT_TOKENS, modelCap)
}

/** Hidden user nudge appended after a response stopped at the output limit. */
export function buildTruncationReminder(toolNames?: string[]): UserMessage {
  const body = toolNames?.length
    ? `Your previous response reached the output token limit while writing the arguments for ${toolNames.join(', ')}. ` +
      `That call was dropped and did not run. Issue it again with smaller input: split large content across several calls ` +
      `(for example ${WRITE_FILE_TOOL_NAME} the first part, then ${EDIT_FILE_TOOL_NAME} to append the rest), and keep each response short enough to finish.`
    : `Your previous response reached the output token limit and was cut off. Continue exactly where it stopped, ` +
      `even mid-sentence or mid-code-block. Do not apologize, restate the request, or repeat text you already wrote. ` +
      `If much remains, split it into smaller pieces.`
  const reminder = createMetaUserMessage(wrapInSystemReminder(body))
  // Only a text cut resumes the same answer; a dropped call starts over.
  if (!toolNames?.length) reminder.continuation = 'max_output_tokens'
  return ensureMessageUuid(reminder)
}

/** Default / resolve console tag: `[agent:main]` or `[agent:session_memory]`. */
export function agentLogTag(logLabel?: string): string {
  return `agent:${logLabel ?? 'main'}`
}

/**
 * Shrink max_tokens so input + output fits the window.
 * Returns undefined when remaining budget is below FLOOR (we do not raise
 * max_tokens up to the floor) or when the input count is only a lower bound.
 */
export function adjustMaxTokensForContextOverflow(
  overflow: MaxTokensContextOverflow,
): number | undefined {
  if (overflow.inputIsLowerBound) return undefined
  const availableContext = Math.max(
    0,
    overflow.contextLimit - overflow.inputTokens - OUTPUT_SAFETY_BUFFER,
  )
  if (availableContext < FLOOR_OUTPUT_TOKENS) return undefined
  return Math.max(FLOOR_OUTPUT_TOKENS, availableContext)
}

export function maxTokensOverrideFromError(err: unknown): number | undefined {
  const overflow = parseMaxTokensContextOverflowError(err)
  if (!overflow) return undefined
  return adjustMaxTokensForContextOverflow(overflow)
}

function imagePart(ref: string): ImagePart {
  const upload = parseChatUploadUrl(ref)
  if (upload) {
    const ext = upload.fileName.split('.').pop() || 'png'
    return { type: 'image', image: ref, mediaType: mediaTypeForExt(ext) }
  }
  if (ref.startsWith('data:')) {
    return { type: 'image', image: ref, mediaType: parseDataUrl(ref).mediaType }
  }
  throw new Error(
    `Unsupported image ref in buildUserMessage: ${ref.slice(0, 120)}`,
  )
}

/**
 * Build a user message. Image refs should already be durable upload URLs
 * (`/sessions/{id}/uploads/{file}`) from `offloadChatImageRefs`. Legacy data
 * URLs are accepted as a last resort (prefer offload so session JSONL never
 * embeds megabyte base64).
 *
 * Parts store short string refs — bytes are hydrated in `projectMessagesForApi`.
 */
export function buildUserMessage(
  text: string,
  images?: string[],
  isMeta?: boolean,
  files?: UserFileAttachment[],
  displayContent?: string,
  inputParts?: ChatInputPart[],
): UserMessage {
  const meta = {
    ...(isMeta ? { isMeta: true as const } : {}),
    ...(files?.length ? { files } : {}),
    ...(displayContent && displayContent !== text ? { displayContent } : {}),
  }
  const parts: UserContentPart[] | string = inputParts?.length
    ? inputParts.map(p => (p.type === 'image' ? imagePart(p.url) : p))
    : images?.length
      ? [{ type: 'text', text }, ...images.map(imagePart)]
      : text
  return ensureMessageUuid(createUserMessage(parts, meta))
}

function formatTodoReminder(todos: TodoItem[]): string {
  const lines = todos.map(t => `- [${t.status}] ${t.id}: ${t.content}`)
  return `[Active todo list -- update via ${TODO_WRITE_TOOL_NAME}(merge=true) as you complete items]\n${lines.join('\n')}`
}

export function attachTodoReminderAfterCompaction(
  messages: Message[],
  todos: TodoItem[],
): void {
  if (todos.length === 0) return
  const last = messages[messages.length - 1]
  if (
    !last ||
    !isRoleMessage(last) ||
    last.role !== 'assistant' ||
    !Array.isArray(last.content)
  )
    return
  const existing = last.content.find(p => p.type === 'text')
  const reminder = '\n\n' + formatTodoReminder(todos)
  if (existing && 'text' in existing) {
    existing.text += reminder
  } else {
    last.content.push({ type: 'text', text: reminder })
  }
}

export function activateDeferredTools(
  toolCalls: StreamResult['toolCalls'],
  pool: Record<string, AnyTool>,
  active: Record<string, AnyTool>,
  discovered: Set<string>,
  toolResults: StreamResult['toolResults'] = [],
): void {
  const searchMatches = new Map<string, string[]>()
  for (const r of toolResults) {
    const matches = (r.toolUseResult as { matches?: unknown } | undefined)
      ?.matches
    if (r.toolName === TOOL_SEARCH_TOOL_NAME && Array.isArray(matches)) {
      searchMatches.set(
        r.toolCallId,
        matches.map(m => (m as { name: string }).name),
      )
    }
  }

  for (const tc of toolCalls) {
    // A deferred tool called directly ran without its schema in the prompt;
    // load it so the next request sends the schema.
    if (tc.toolName !== TOOL_SEARCH_TOOL_NAME) {
      if (pool[tc.toolName] && !active[tc.toolName]) {
        active[tc.toolName] = pool[tc.toolName]!
        delete pool[tc.toolName]
        discovered.add(tc.toolName)
        console.log(
          `[agent] activated deferred tool on direct call: ${tc.toolName}`,
        )
      }
      continue
    }
    // Load exactly what ToolSearch reported; parse the query only when its
    // structured result is missing.
    const reported = searchMatches.get(tc.toolCallId)
    const query = (tc.input as { query?: string }).query
    if (!reported && !query) continue

    const trimmed = (query ?? '').trim()
    let names: string[] = []

    const prefixed = trimmed.toLowerCase().startsWith('select:')
    const rest = prefixed ? trimmed.slice(7) : trimmed
    const commaParts = rest
      .split(',')
      .map(n => n.trim())
      .filter(Boolean)
    const spaceParts = rest.split(/\s+/).filter(Boolean)
    if (reported) {
      names = reported
    } else if (
      prefixed ||
      (commaParts.length > 1 && commaParts.some(n => n in pool))
    ) {
      names = rest.split(/[\s,]+/).filter(Boolean)
    } else if (spaceParts.length > 1 && spaceParts.every(n => n in pool)) {
      names = spaceParts
    } else {
      const kw = trimmed.toLowerCase().split(/\s+/).filter(Boolean)
      for (const name of Object.keys(pool)) {
        if (kw.some(k => name.toLowerCase().includes(k))) {
          names.push(name)
        }
      }
    }

    for (const name of names) {
      if (pool[name] && !active[name]) {
        active[name] = pool[name]
        delete pool[name]
        discovered.add(name)
        console.log(`[agent] activated deferred tool: ${name}`)
      }
    }
  }
}
