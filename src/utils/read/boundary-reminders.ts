import { wrapInSystemReminder } from '../system-reminder.js'

/** Legacy transcript output only. Explicit Reads now return current contents. */
export const FILE_UNCHANGED_STUB =
  'File unchanged since last read. Refer to the earlier Read result or Restored File Contents in the conversation summary.'

/** Old BaiX and Claude Code placeholders point to a Read that may be gone. */
export function isFileUnchangedStub(content: string): boolean {
  return (
    content.startsWith(FILE_UNCHANGED_STUB) ||
    content.startsWith(
      'File unchanged since last read. The content from the earlier Read tool_result in this conversation is still current — refer to that instead of re-reading.',
    ) ||
    content.startsWith(
      'Wasted call — file unchanged since your last Read. Refer to that earlier tool_result instead.',
    ) ||
    content.startsWith('<system-reminder>This file is already in your context')
  )
}

/** Model-facing stub when the file exists but has no bytes/lines. */
export const EMPTY_FILE_READ_REMINDER =
  'Warning: the file exists but the contents are empty.'

/** Model-facing stub when offset is past EOF. */
export function offsetBeyondEofReminder(
  startLine: number,
  totalLines: number,
): string {
  return `Warning: the file exists but is shorter than the provided offset (${startLine}). The file has ${totalLines} lines.`
}

/**
 * Map an empty-content text Read into a short system-reminder for the model.
 * UI keeps structured Out (numLines=0); only the LLM path gets this string.
 */
export function formatTextReadBoundaryReminder(file: {
  startLine: number
  totalLines: number
}): string {
  if (file.totalLines === 0) {
    return wrapInSystemReminder(EMPTY_FILE_READ_REMINDER)
  }
  return wrapInSystemReminder(
    offsetBeyondEofReminder(file.startLine, file.totalLines),
  )
}
