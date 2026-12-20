import * as fs from 'fs'
import type {
  Message,
  SessionMemoryConfig,
  TodoItem,
} from '../../core/types.js'
import { ensureMessageUuid, findMessageIndexByUuid } from './messageUuid.js'
import {
  calculateMessagesToKeepIndex,
  sliceMessagesToKeep,
} from './keepIndex.js'
import { getSessionMemoryPath } from './paths.js'
import {
  formatCompactSummaryMessage,
  truncateSessionMemoryForCompact,
} from './prompts.js'
import {
  getSessionMemoryState,
  waitForSessionMemoryExtraction,
} from './state.js'
import { isEmptySessionMemoryTemplate } from './template.js'
import {
  createCompactBoundaryMessage,
  findLastCompactBoundaryIndex,
} from '../../core/messages/compact-boundary.js'

export type SessionMemoryCompactResult = {
  source: 'session_memory'
  /** Active model view after the boundary is applied. */
  messages: Message[]
  /** Boundary, summary, and attachments appended to the full transcript. */
  appendMessages: Message[]
  messagesToKeep: Message[]
  summaryText: string
}

export async function trySessionMemoryCompaction(input: {
  messages: Message[]
  sessionId: string
  config: SessionMemoryConfig
  autoCompactThreshold?: number
  /** A token budget may keep more history, but never trim the protected round. */
  latestKeepStart?: number
  /** A rapid refill needs notes covering the entire prefix, including the latest reply. */
  absorbLatest?: boolean
  attachmentMessages?: Message[]
  todos?: TodoItem[]
  /**
   * Post-compact file restore. Pass a builder so it can diff against the
   * preserved tail, which is only known once the keep index is computed.
   */
  fileSection?: string | ((preserved: readonly Message[]) => string)
  trigger?: 'manual' | 'auto'
  preTokens?: number
  estimateTokens: (msgs: Message[]) => number
}): Promise<SessionMemoryCompactResult | null> {
  const { messages, sessionId, config } = input
  if (!config.enabled) return null

  // Bounded wait for an in-flight extract; stale runs (>60s) are cleared inside.
  // On timeout, compact from the previous generation instead of skipping: notes
  // and lastSummarizedMessageId are both published at the end of a successful
  // extract, so what is on disk is a self-consistent pair. Compacting from it
  // keeps the tail after the previous summarized point — more messages than
  // strictly needed, but nothing is lost.
  const wait = await waitForSessionMemoryExtraction(sessionId)
  if (!wait.ready) {
    console.log(
      '[compact] session-memory extract still in flight — compacting from previous generation',
    )
  }

  const state = getSessionMemoryState(sessionId)
  const lastSummarizedMessageId = state.lastSummarizedMessageId
  // Notes survive a compact, but until a fresh extraction establishes
  // coverage they must not replace the new summary or its preserved tail.
  if (!lastSummarizedMessageId) return null

  const memoryPath = getSessionMemoryPath(sessionId)
  if (!fs.existsSync(memoryPath)) return null

  let raw: string
  try {
    raw = fs.readFileSync(memoryPath, 'utf-8')
  } catch {
    return null
  }
  if (!raw.trim() || isEmptySessionMemoryTemplate(raw)) return null

  // An extract landing between the wait and the read would pair fresh notes with
  // a stale cursor. In-flight on its own is fine — that pair is still consistent.
  if (state.notesGeneration !== wait.notesGeneration) {
    console.log(
      '[compact] session-memory compact skipped — notes changed while reading',
    )
    return null
  }
  let startIndex = input.latestKeepStart ?? messages.length
  if (input.absorbLatest) {
    // Stale notes must not silently replace a tool result they never saw.
    const covered = findMessageIndexByUuid(messages, lastSummarizedMessageId)
    if (
      covered <= findLastCompactBoundaryIndex(messages) ||
      covered < startIndex - 1
    ) {
      return null
    }
  } else {
    const budgetStart = calculateMessagesToKeepIndex(
      messages,
      lastSummarizedMessageId,
      {
        minTokens: config.compactMinTokens,
        maxTokens: config.compactMaxTokens,
        minTextMessages: config.compactMinTextMessages,
      },
    )
    // Cursor set but message gone → cannot trust boundary; fall back to full.
    if (budgetStart < 0) return null
    startIndex = Math.min(budgetStart, startIndex)
  }

  const messagesToKeep = sliceMessagesToKeep(messages, startIndex)
  const { truncatedContent, wasTruncated } =
    truncateSessionMemoryForCompact(raw)

  const fileSection =
    typeof input.fileSection === 'function'
      ? input.fileSection(messagesToKeep)
      : input.fileSection
  const content = formatCompactSummaryMessage(truncatedContent, {
    history: messages,
    fileSection,
    todos: input.todos,
    recentMessagesPreserved: messagesToKeep.length > 0,
    memoryPath: wasTruncated ? memoryPath : undefined,
  })

  const summaryMsg: Message = ensureMessageUuid({
    role: 'user' as const,
    content,
    isCompactSummary: true,
  })

  const lastMessage = messages[messages.length - 1]
  const lastUuid =
    lastMessage && 'uuid' in lastMessage ? lastMessage.uuid : undefined
  const firstKept = messagesToKeep[0]
  const lastKept = messagesToKeep[messagesToKeep.length - 1]
  const firstKeptUuid =
    firstKept && 'uuid' in firstKept ? firstKept.uuid : undefined
  const lastKeptUuid =
    lastKept && 'uuid' in lastKept ? lastKept.uuid : undefined
  const boundary = createCompactBoundaryMessage(
    input.trigger ?? 'auto',
    input.preTokens ?? input.estimateTokens(messages),
    lastUuid,
    undefined,
    startIndex,
  )
  if (firstKeptUuid && lastKeptUuid && summaryMsg.uuid) {
    boundary.compactMetadata.preservedSegment = {
      headUuid: firstKeptUuid,
      anchorUuid: summaryMsg.uuid,
      tailUuid: lastKeptUuid,
    }
  }

  const appendMessages: Message[] = [
    boundary,
    summaryMsg,
    ...(input.attachmentMessages ?? []),
  ]
  const built = [
    boundary,
    summaryMsg,
    ...messagesToKeep,
    ...(input.attachmentMessages ?? []),
  ]

  if (
    input.autoCompactThreshold !== undefined &&
    input.estimateTokens(built) >= input.autoCompactThreshold
  ) {
    return null
  }

  return {
    source: 'session_memory',
    messages: built,
    appendMessages,
    messagesToKeep,
    summaryText: truncatedContent,
  }
}
