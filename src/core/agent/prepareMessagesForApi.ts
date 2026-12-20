import type { IProvider } from '../../services/llm/types.js'
import {
  expandAttachmentMessagesForAPI,
  mergeAdjacentUserMessages,
  smooshSystemReminderSiblings,
} from '../../utils/messages.js'
import type { Message, RoleMessage } from '../types.js'
import { splitSystemTurns, type RequestMessage } from './systemTurns.js'
import { applyCacheControlBreakpoint } from './cacheControl.js'
import {
  ensureToolResultPairing,
  inlineReasoningAsText,
  projectMessagesForApi,
  regroupToolResults,
} from './messageSanitize.js'

/**
 * Request-only view shared by the query loop and compaction. Never persist it.
 * Regroup real results before repairing missing pairs; an attachment may have
 * expanded to a user message between a call and its result.
 */
export function prepareMessagesForApi(
  messages: Message[],
  provider: IProvider,
  systemTurns = false,
): RoleMessage[] {
  const reasoning = inlineReasoningAsText(messages, provider)
  const expanded = expandAttachmentMessagesForAPI(reasoning, systemTurns)
  const grouped = regroupToolResults(expanded)
  const merged = mergeAdjacentUserMessages(grouped)
  const reminders = smooshSystemReminderSiblings(merged)
  const paired = ensureToolResultPairing(reminders)
  return projectMessagesForApi(paired, provider)
}

/** Only the final SDK request may contain mid-conversation system roles. */
export function prepareRequestMessages(
  messages: Message[],
  provider: IProvider,
  turns: IProvider['systemTurns'],
): RequestMessage[] {
  const projected = prepareMessagesForApi(messages, provider, !!turns)
  if (!turns) return applyCacheControlBreakpoint(projected, provider)
  const request = splitSystemTurns(projected, turns)
  const last = request.length - 1
  const cacheAt =
    !turns.betas && request[last]?.role === 'system' ? last - 1 : last
  return applyCacheControlBreakpoint(request, provider, cacheAt)
}
