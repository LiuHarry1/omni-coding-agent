import { randomUUID } from 'node:crypto'
import type {
  AssistantMessage,
  Attachment,
  AttachmentMessage,
  ToolMessage,
  UserMessage,
} from './types.js'

// The transcript owner assigns role-message UUIDs. Temporary API projections need none.
export function createUserMessage(
  content: UserMessage['content'],
  fields: Omit<UserMessage, 'role' | 'content'> = {},
): UserMessage {
  return { role: 'user', content, ...fields }
}

/** Metadata and <system-reminder> formatting are independent. */
export function createMetaUserMessage(
  content: UserMessage['content'],
): UserMessage {
  return createUserMessage(content, { isMeta: true })
}

/** For locally assembled messages only; keep SDK responses intact. */
export function createAssistantMessage(
  content: AssistantMessage['content'],
  fields: Omit<AssistantMessage, 'role' | 'content'> = {},
): AssistantMessage {
  return { role: 'assistant', content, ...fields }
}

export function createToolMessage(
  content: ToolMessage['content'],
  fields: Omit<ToolMessage, 'role' | 'content'> = {},
): ToolMessage {
  return { role: 'tool', content, ...fields }
}

/** Attachments are stored as their own rows, before any API expansion. */
export function createAttachmentMessage(
  attachment: Attachment,
): AttachmentMessage {
  return {
    type: 'attachment',
    attachment,
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    isMeta: true,
  }
}
