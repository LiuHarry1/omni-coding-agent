import { createUserMessage } from '../../core/message-factory.js'
import {
  contextTokenGap,
  isContextLengthError,
} from '../../core/stream-errors.js'
import {
  isAttachmentMessage,
  isRoleMessage,
  type Message,
} from '../../core/types.js'
import {
  adjustIndexToPreserveToolPairs,
  latestApiRoundStart,
  pendingInputStart,
} from '../session-memory/keepIndex.js'
import { estimateConversationTokens, estimateMessageTokens } from './tokens.js'

const MAX_HEAD_CUTS = 3
const TRUNCATION = '[earlier conversation truncated for compaction retry]'

// The preamble is a separate group. Streaming fragments with one response
// ID stay together, even when results arrive between assistant messages.
function rounds(messages: Message[]) {
  const groups: { start: number; tokens: number }[] = []
  let id: string | undefined
  for (const [start, row] of messages.entries()) {
    const assistant = isRoleMessage(row) && row.role === 'assistant'
    if (!start || (assistant && (!id || row.id !== id))) {
      groups.push({ start, tokens: 0 })
    }
    if (assistant) id = row.id
    groups[groups.length - 1]!.tokens += estimateMessageTokens(row)
  }
  return groups
}

// Peel whole rounds into the retained suffix. A short intervening round
// must not use up one retry by itself if the measured excess is much larger.
function shorterPrefix(messages: Message[], gap?: number): number | undefined {
  const groups = rounds(messages)
  const target =
    gap ?? Math.ceil(groups.reduce((sum, g) => sum + g.tokens, 0) / 10)
  let moved = 0
  let keep = Math.ceil(groups.length / 2)
  for (let i = groups.length - 1; i > 1; i--) {
    moved += groups[i]!.tokens
    if (moved >= target) {
      keep = i
      break
    }
  }
  if (keep >= groups.length) return
  const end = adjustIndexToPreserveToolPairs(messages, groups[keep]!.start)
  if (
    end >= 2 &&
    messages.slice(0, end).some(m => isRoleMessage(m) && m.role === 'assistant')
  )
    return end
}

function dropHead(messages: Message[], gap?: number): number | undefined {
  const groups = rounds(messages)
  if (groups.length < 2) return
  let count = Math.max(1, Math.floor(groups.length / 5))
  if (gap !== undefined) {
    count = 0
    let dropped = 0
    while (count < groups.length - 1 && dropped < gap) {
      dropped += groups[count++]!.tokens
    }
  }
  const cut = adjustIndexToPreserveToolPairs(messages, groups[count]!.start)
  return cut || undefined
}

/** Only a blocked request can lose history. The retry marker belongs to
 * the summary request, never the transcript or the round size calculation. */
export async function summarizeWithRecovery(
  messages: Message[],
  end: number,
  blocked: boolean,
  summarize: (prefix: Message[]) => Promise<string>,
) {
  let start = 0
  let headCuts = 0
  while (true) {
    const prefix = messages.slice(start, end)
    const request = start
      ? [createUserMessage(TRUNCATION, { isMeta: true }), ...prefix]
      : prefix
    try {
      const summary = await summarize(request)
      return { summary, end, truncated: start > 0 }
    } catch (error) {
      if (!isContextLengthError(error)) throw error
      let gap = contextTokenGap(error)
      if (!start) {
        const latest = latestApiRoundStart(messages)
        const pending = pendingInputStart(messages, latest)
        if (!blocked || end <= latest) {
          const smaller = shorterPrefix(prefix, gap)
          if (smaller !== undefined) {
            end = smaller
            continue
          }
        }
        if (
          !blocked ||
          latest === messages.length ||
          messages
            .slice(latest)
            .some(
              m =>
                isAttachmentMessage(m) &&
                m.attachment.type === 'queued_command',
            )
        ) {
          throw error
        }
        // The final attempt brings the previously preserved rounds back
        // into the summary. Account for their cost, excluding pending input.
        if (gap !== undefined && pending > end) {
          gap += estimateConversationTokens(messages.slice(end, pending))
        }
        end = pending
      }
      if (headCuts >= MAX_HEAD_CUTS) throw error
      const cut = dropHead(messages.slice(start, end), gap)
      if (!cut) throw error
      start += cut
      headCuts++
    }
  }
}
