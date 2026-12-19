import type { ChatInputPart, UserMessage } from '../core/types.js'
import { chatUploadUrl, parseChatUploadUrl } from '../utils/chat-uploads.js'

export type UserInput = { prompt: string; parts?: ChatInputPart[] }

export const IMAGE_REFERENCE_PRELUDE =
  'Current image attachment references for GenerateImage edits or SaveImage (only if the user asks): '

export function userMessageText(
  content: UserMessage['content'] | ChatInputPart[],
): string {
  return typeof content === 'string'
    ? content
    : content
        .filter(p => p.type === 'text')
        .map(p => p.text)
        .join('')
}

/** Recover the composer text for skill turns stored before displayContent. */
function legacyExpandedSkillDisplayText(content: string): string | undefined {
  const match = content.match(
    /^Base directory for this skill:\s*([^\r\n]+)\r?\n/,
  )
  if (!match) return undefined
  const normalized = match[1]!.trim().replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  const name = segments.at(-1)
  if (segments.at(-2) !== 'skills') return undefined
  if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) return undefined
  const requestMarker = '\n\n---\n\nUser request: '
  const requestIndex = content.lastIndexOf(requestMarker)
  const request =
    requestIndex >= 0
      ? content.slice(requestIndex + requestMarker.length).trim()
      : ''
  return `/${name}${request ? ` ${request}` : ''}`
}

/** A malformed legacy ref must not break replay of the whole transcript. */
export function userImageUpload(ref: unknown, sessionId?: string) {
  if (typeof ref !== 'string') return null
  try {
    const upload = parseChatUploadUrl(ref)
    if (!upload || !/^[A-Za-z0-9_-]+$/.test(upload.sessionId)) return null
    if (sessionId !== undefined && upload.sessionId !== sessionId) return null
    return upload
  } catch {
    return null
  }
}

/** The same original composer input drives history, rewind and fork. */
export function userInputOf(
  msg: UserMessage,
  sessionId?: string,
  content = userMessageText(msg.content),
): UserInput {
  const source = msg.displayParts ?? msg.content
  const prompt = msg.displayParts
    ? userMessageText(msg.displayParts)
    : (msg.displayContent ?? legacyExpandedSkillDisplayText(content) ?? content)
  if (typeof source === 'string') return { prompt }

  const parts: ChatInputPart[] = []
  // Pre-displayParts skill turns stored one expanded text followed by images.
  const replaceText = !msg.displayParts && prompt !== content
  if (replaceText && prompt) parts.push({ type: 'text', text: prompt })
  for (const part of source) {
    if (part.type === 'text' && !replaceText) {
      parts.push({ type: 'text', text: part.text })
    } else if (part.type === 'image') {
      const upload = userImageUpload(
        'url' in part ? part.url : part.image,
        sessionId,
      )
      if (upload) {
        parts.push({
          type: 'image',
          url: chatUploadUrl(upload.sessionId, upload.fileName),
        })
      }
    }
  }
  return msg.displayParts || parts.some(p => p.type === 'image')
    ? { prompt, parts }
    : { prompt }
}
