import {
  estimateReadTokens,
  firstPage,
} from '../../utils/read/read-from-string.js'
import { readFormattingLength } from '../../utils/read/format-for-model.js'
import { ReadBudget } from '../../utils/read/read-budget.js'
import {
  MaxFileReadTokenExceededError,
  type ReadTextOutput,
} from '../../utils/read/types.js'
import {
  DEFAULT_FILE_READ_MAX_TOKENS,
  MAX_OUTPUT_SIZE_BYTES,
} from './limits.js'

export function textReadPolicy(
  offset?: number,
  limit?: number,
  context?: unknown,
) {
  if (offset !== undefined && !Number.isSafeInteger(offset))
    throw new Error('offset must be an integer')
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0))
    throw new Error('limit must be a positive integer')

  const budget =
    context instanceof ReadBudget &&
    context.available > DEFAULT_FILE_READ_MAX_TOKENS
      ? context
      : undefined
  // Byte ceilings protect I/O; they are not a substitute for token checks.
  const maxBytes = Math.max(
    limit === undefined
      ? MAX_OUTPUT_SIZE_BYTES
      : DEFAULT_FILE_READ_MAX_TOKENS * 128,
    budget ? budget.available * 12 : 0,
  )
  const whole =
    limit === undefined && (offset == null || offset === 0 || offset === 1)

  return {
    range: { offset, limit, maxBytes },
    apply(file: ReadTextOutput['file']): ReadTextOutput {
      const tokens = estimateReadTokens(
        file,
        budget ? readFormattingLength(file) : 0,
      )
      const fits = budget
        ? budget.tryClaim(tokens)
        : tokens <= DEFAULT_FILE_READ_MAX_TOKENS
      if (!fits) {
        if (whole) return firstPage(file, tokens)
        throw new MaxFileReadTokenExceededError(
          tokens,
          budget?.available ?? DEFAULT_FILE_READ_MAX_TOKENS,
        )
      }
      return { type: 'text', file }
    },
  }
}
