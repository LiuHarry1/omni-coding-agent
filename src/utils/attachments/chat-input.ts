import { open, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { z } from 'zod'
import type { ChatInputPart } from '../../core/types.js'
import {
  CHAT_ATTACHMENT_MAX_COUNT,
  classifyAttachment,
} from '../../constants/attachment-types.js'
import {
  assertChatUploadSize,
  chatUploadUrl,
  mediaTypeForExt,
  parseChatUploadUrl,
  resolveChatAttachmentAbsPath,
} from '../chat-uploads.js'
import { sniffImageType } from '../image/sniff-image.js'
import type { ChatAttachmentRef } from './from-chat-upload.js'

/** Only the leading text can invoke a slash command. Later captions are not arguments. */
export function chatCommandText(
  message: string,
  parts?: ChatInputPart[],
): string {
  if (!parts || !message.trimStart().startsWith('/')) return message
  return parts[0]?.type === 'text' ? parts[0].text : ''
}

export function projectChatInput(
  message: string,
  parts: ChatInputPart[] | undefined,
  expanded: string,
  imageRefs: string[] | undefined,
) {
  if (!parts) return { text: expanded }
  let inputParts = parts
  if (
    expanded !== chatCommandText(message, parts) &&
    parts[0]?.type === 'text'
  ) {
    inputParts = [{ type: 'text', text: expanded }, ...parts.slice(1)]
  }
  // The attachment resolver emits a separate explanation for skipped images.
  if (inputParts.some(p => p.type === 'image' && !imageRefs?.includes(p.url))) {
    inputParts = inputParts.filter(
      p => p.type === 'text' || imageRefs?.includes(p.url),
    )
  }
  const text = inputParts
    .filter(p => p.type === 'text')
    .map(p => p.text)
    .join('\n')
  return {
    text: text.trim() ? text : message,
    inputParts: inputParts.length ? inputParts : undefined,
    displayParts: inputParts !== parts ? parts : undefined,
  }
}

const partsSchema = z
  .array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('text'), text: z.string() }).strict(),
      z.object({ type: z.literal('image'), url: z.string() }).strict(),
    ]),
  )
  .nonempty()

async function checkImage(url: string, sessionId?: string): Promise<string> {
  const ref = parseChatUploadUrl(url)
  const path = sessionId && resolveChatAttachmentAbsPath(url, sessionId)
  if (!sessionId || !ref || !path)
    throw new Error('Invalid session image reference')
  const file = await open(path, 'r').catch(() => null)
  if (!file) throw new Error('Image upload not found')
  try {
    const info = await file.stat()
    if (!info.isFile()) throw new Error('Invalid image upload')
    assertChatUploadSize(info.size)
    const header = Buffer.alloc(12)
    await file.read(header, 0, header.length, 0)
    if (sniffImageType(header) !== mediaTypeForExt(extname(ref.fileName))) {
      throw new Error('Image content does not match its file type')
    }
  } finally {
    await file.close()
  }
  return chatUploadUrl(sessionId, ref.fileName)
}

/** Normalize after session authorization, before creating the durable run. */
export async function normalizeChatInput(
  input: unknown,
  sessionId?: string,
  images?: string[],
  attachments: ChatAttachmentRef[] = [],
): Promise<{ message: string; inputParts?: ChatInputPart[] }> {
  if (typeof input === 'string' && input) return { message: input }
  const parsed = partsSchema.safeParse(input)
  if (!parsed.success)
    throw new Error('Expected text or an ordered list of text and image parts')
  if (
    images?.length ||
    attachments.some(
      a =>
        parseChatUploadUrl(a.url) ||
        classifyAttachment(a.filename || a.url, a.mediaType) === 'image',
    )
  )
    throw new Error('Include images only in the ordered message')

  const inputParts = parsed.data
  const numImages = inputParts.filter(p => p.type === 'image').length
  if (numImages + attachments.length > CHAT_ATTACHMENT_MAX_COUNT) {
    throw new Error(`Too many attachments (max ${CHAT_ATTACHMENT_MAX_COUNT})`)
  }
  for (const attachment of attachments) {
    const path =
      sessionId && resolveChatAttachmentAbsPath(attachment.url, sessionId)
    if (!path || !(await stat(path).catch(() => null))?.isFile()) {
      throw new Error('Invalid session attachment reference')
    }
  }
  const text: string[] = []
  for (const part of inputParts) {
    if (part.type === 'image') part.url = await checkImage(part.url, sessionId)
    else text.push(part.text)
  }
  const message = text.join('\n')
  if (!message.trim() && !numImages) throw new Error('Empty message')
  // Keep a nonempty preview for titles and recovery, never add it to model parts.
  return {
    message: message.trim()
      ? message
      : `(attached ${numImages} image${numImages === 1 ? '' : 's'})`,
    inputParts,
  }
}
