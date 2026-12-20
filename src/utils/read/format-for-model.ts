/**
 * Model-facing text formatting for Read (line numbers / range header).
 * Out / UI keep raw `file.content`; only mapToolResult uses these helpers.
 */
import { wrapInSystemReminder } from '../system-reminder.js'
import type { ReadTextOutput } from './types.js'

export function addLineNumbers(lines: string[], startLine: number): string {
  return lines
    .map((line, i) => `${String(startLine + i).padStart(4)}│${line}`)
    .join('\n')
}

function rangeHeader(file: ReadTextOutput['file']): string {
  const endLine = file.startLine + file.numLines - 1
  return `${file.filePath} (lines ${file.startLine}-${endLine} of ${file.totalLines})\n`
}

/** Count the header and padded line numbers without allocating a numbered
 * copy of a potentially enormous range before deciding if it fits. */
export function readFormattingLength(file: ReadTextOutput['file']): number {
  if (!file.numLines) return 0
  const end = file.startLine + file.numLines
  let chars = rangeHeader(file).length + 5 * file.numLines
  for (let power = 10_000; power < end; power *= 10) {
    chars += end - Math.max(file.startLine, power)
  }
  return chars
}

export function formatTextReadForModel(file: ReadTextOutput['file']): string {
  if (!file.content && !file.numLines) return ''
  const lines = file.content.split('\n')
  const text = rangeHeader(file) + addLineNumbers(lines, file.startLine)
  if (!file.truncatedByTokenCap) return text
  const hint = file.truncatedMidLine
    ? 'The last line is incomplete. Use Grep with output_mode: "content", "-o": true and a bounded regex such as .{0,40}keyword.{0,40} to extract just the relevant fragments, or allow_large if the entire file is needed.'
    : `Continue with Read offset=${file.startLine + file.numLines} limit=${file.numLines}, or use Grep to locate the relevant content.`
  return `${text}\n\n${wrapInSystemReminder(`Partial Read: the file exceeded the token budget. ${hint}`)}`
}
