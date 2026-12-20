import type { Attachment, UserMessage } from '../core/types.js'
import { isScheduledPromptText } from '../services/cron/scheduled-prompt.js'
import { isTaskNotificationText } from '../services/queue/queued-turn-prompt.js'
import { isQueuedCommandFromUser } from '../utils/attachments/queued-commands.js'
import { isInterruptMessage } from '../utils/interrupt.js'
import { isSystemReminderContent } from '../utils/system-reminder.js'

export const COMPACT_SUMMARY_PREFIX =
  '[Previous conversation compacted — context continues below]\n\n'

/** Classify stored messages, not the user messages expanded for the model. */
export function classifyUserMessage(msg: UserMessage, text: string) {
  if (msg.isMeta) {
    if (isTaskNotificationText(text)) return 'task_notification'
    if (!isScheduledPromptText(text)) return 'hidden_meta'
  }
  // Unlike an inline meta nudge, a standalone reminder ends the previous bubble.
  if (isSystemReminderContent(text)) return 'hidden_reminder'
  if (isInterruptMessage(msg)) return 'interrupted'
  if (msg.isCompactSummary || text.startsWith(COMPACT_SUMMARY_PREFIX))
    return 'compact_summary'
  return 'user'
}

/** Most attachments are model-only. The outer isMeta flag also covers queued human input. */
export function visibleAttachment(attachment: Attachment) {
  switch (attachment.type) {
    case 'turn_error':
    case 'tool_use_summary':
    case 'hook_stopped_continuation':
      return attachment
    case 'queued_command':
      return isQueuedCommandFromUser(attachment) ? attachment : undefined
    default:
      return undefined
  }
}
