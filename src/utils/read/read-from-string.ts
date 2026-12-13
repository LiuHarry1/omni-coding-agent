/**
 * Apply the model's token budget to a selected text range. Legacy attachment
 * readers below still have their own line limit and never return tool pages.
 */
import * as path from 'path'
import {
  bytesPerTokenForFileType,
  roughTokenCountEstimation,
  roughTokenCountEstimationForFileType,
} from '../../services/tokenEstimation.js'
import { DEFAULT_FILE_READ_MAX_TOKENS, MAX_LINES_TO_READ } from './limits.js'
import type { ReadTextOutput } from './types.js'
import {
  MaxFileReadLinesExceededError,
  MaxFileReadTokenExceededError,
} from './types.js'

export function roughTokenEstimate(text: string): number {
  return roughTokenCountEstimation(text)
}

function boundaryOrRawText(
  displayPath: string,
  selectedLines: string[],
  startLine: number,
  totalLines: number,
): ReadTextOutput {
  if (totalLines === 0) {
    return {
      type: 'text',
      file: {
        filePath: displayPath,
        content: '',
        numLines: 0,
        startLine: 1,
        totalLines: 0,
      },
    }
  }
  if (selectedLines.length === 0) {
    return {
      type: 'text',
      file: {
        filePath: displayPath,
        content: '',
        numLines: 0,
        startLine,
        totalLines,
      },
    }
  }

  return {
    type: 'text',
    file: {
      filePath: displayPath,
      content: selectedLines.join('\n'),
      numLines: selectedLines.length,
      startLine,
      totalLines,
    },
  }
}

function charsPerToken(displayPath: string): number {
  return bytesPerTokenForFileType(
    path.extname(displayPath).toLowerCase().slice(1),
  )
}

export function estimateReadTokens(
  file: ReadTextOutput['file'],
  extraChars: number,
): number {
  return Math.ceil(
    (file.content.length + extraChars) / charsPerToken(file.filePath),
  )
}

/** Only a whole-file request may be substituted with a partial first page. */
export function firstPage(
  file: ReadTextOutput['file'],
  tokens: number,
): ReadTextOutput {
  const cap = DEFAULT_FILE_READ_MAX_TOKENS
  const { content, totalLines } = file
  let n = Math.max(1, Math.floor(((totalLines * cap) / tokens) * 0.85))
  // Invert the same fixed-ratio estimator used by estimateReadTokens. Only
  // split a bounded prefix, including the newline after the last allowed char.
  const charLimit = cap * charsPerToken(file.filePath)
  const lines = content.slice(0, charLimit + 1).split('\n', n + 1)
  const complete = lines.length - 1
  while (n > complete && n > 1) n = Math.max(1, Math.floor(n * 0.7))
  let prefix: string
  if (complete > 0) {
    prefix = lines.slice(0, n).join('\n')
  } else {
    // A single long line cannot be paged by line number.
    let cut = Math.floor(charLimit * 0.85)
    if (/[\uD800-\uDBFF]/.test(content.charAt(cut - 1))) cut--
    prefix = content.slice(0, cut)
  }
  return {
    type: 'text',
    file: {
      ...file,
      content: prefix,
      numLines: n,
      truncatedByTokenCap: true,
      ...(!complete && { truncatedMidLine: true }),
    },
  }
}

function assertOutputTokenBudget(content: string, displayPath: string): void {
  const ext = path.extname(displayPath).toLowerCase().slice(1)
  const tokens = roughTokenCountEstimationForFileType(content, ext)
  if (tokens > DEFAULT_FILE_READ_MAX_TOKENS) {
    throw new MaxFileReadTokenExceededError(
      tokens,
      DEFAULT_FILE_READ_MAX_TOKENS,
    )
  }
}

export type ReadTextFromStringOptions = {
  offset?: number
  limit?: number
  /**
   * When false, skip whole-file line-count gate (caller already ranged, or
   * truncated attachment path). Default true.
   */
  enforceWholeFileLineGate?: boolean
}

/**
 * Parse UTF-8 text into dual-channel Read Out.
 * Applies line/token gates; does not check on-disk byte size.
 */
export function readTextFromString(
  text: string,
  displayPath: string,
  options?: ReadTextFromStringOptions,
): ReadTextOutput {
  if (text.length === 0) {
    return boundaryOrRawText(displayPath, [], 1, 0)
  }

  const hasRange =
    options?.limit != null || (options?.offset != null && options.offset > 1)
  const enforceLineGate = options?.enforceWholeFileLineGate !== false

  let lines = text.split('\n')
  const totalLines = lines.length

  if (enforceLineGate && !hasRange && totalLines > MAX_LINES_TO_READ) {
    throw new MaxFileReadLinesExceededError(totalLines, MAX_LINES_TO_READ)
  }

  let startLine = 1
  const { offset, limit } = options ?? {}
  if (offset != null && offset < 0) {
    startLine = Math.max(1, totalLines + offset + 1)
    lines = lines.slice(startLine - 1)
  } else if (offset != null && offset > 0) {
    startLine = offset
    lines = lines.slice(offset - 1)
  }

  const effectiveLimit =
    limit != null && limit > 0
      ? Math.min(limit, MAX_LINES_TO_READ)
      : hasRange
        ? MAX_LINES_TO_READ
        : undefined
  if (effectiveLimit != null) lines = lines.slice(0, effectiveLimit)

  const out = boundaryOrRawText(displayPath, lines, startLine, totalLines)
  assertOutputTokenBudget(out.file.content, displayPath)
  return out
}
