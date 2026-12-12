import type { IProvider } from '../../services/llm/types.js'
import {
  expandAttachmentMessagesForAPI,
  mergeAdjacentUserMessages,
  smooshSystemReminderSiblings,
} from '../../utils/messages.js'
import type { Message, RoleMessage } from '../types.js'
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
): RoleMessage[] {
  const reasoning = inlineReasoningAsText(messages, provider)
  const expanded = expandAttachmentMessagesForAPI(reasoning)
  const grouped = regroupToolResults(expanded)
  const merged = mergeAdjacentUserMessages(grouped)
  const reminders = smooshSystemReminderSiblings(merged)
  const paired = ensureToolResultPairing(reminders)
  return projectMessagesForApi(paired, provider)
}
