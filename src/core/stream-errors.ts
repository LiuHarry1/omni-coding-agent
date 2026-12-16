/**
 * Error classification for stream/API failures.
 * Separated from compaction — used by the agent retry loop.
 */

export function streamErrorText(err: unknown): string {
  if (!err) return ''
  const parts: string[] = []
  const seen = new Set<unknown>()
  const walk = (value: unknown, depth: number): void => {
    if (value == null || depth > 5 || seen.has(value)) return
    if (typeof value === 'object') seen.add(value)
    if (typeof value === 'string') {
      parts.push(value)
      return
    }
    if (typeof value === 'object') {
      // Read only error fields. Never classify a request based on text in
      // the original conversation (requestBodyValues).
      const e = value as Record<string, unknown>
      for (const key of ['message', 'code', 'type']) {
        if (typeof e[key] === 'string') parts.push(e[key])
      }
      walk(e.lastError, depth + 1)
      walk(e.cause, depth + 1)
      walk(e.error, depth + 1)
      if (e.data && typeof e.data === 'object') walk(e.data, depth + 1)
      else if (typeof e.responseBody === 'string') {
        try {
          walk(JSON.parse(e.responseBody), depth + 1)
        } catch {
          /* Ignore non-JSON gateway responses. */
        }
      }
    }
  }
  walk(err, 0)
  return parts.join(' ')
}

export type MaxTokensContextOverflow = {
  inputTokens: number
  maxTokens: number
  contextLimit: number
  /**
   * `inputTokens` is only a floor (`contextLimit - maxTokens + 1`), not the
   * real prompt size, so it cannot size a smaller max_tokens.
   */
  inputIsLowerBound?: boolean
}

/**
 * Parse provider errors where input + `max_tokens` exceeds the context limit.
 * Anthropic: "input length and `max_tokens` exceed context limit: 188059 + 20000 > 200000"
 * LiteLLM:  "maximum context length is 262144 ... requested 128000 output tokens
 *            ... prompt contains at least 134145 input tokens"
 * vLLM behind LiteLLM reports "at least" as `limit - max_tokens + 1` whatever
 * the real prompt size is.
 */
export function parseMaxTokensContextOverflowError(
  err: unknown,
): MaxTokensContextOverflow | undefined {
  const msg = streamErrorText(err)
  if (!msg) return undefined

  const anthropic = msg.match(
    /input length and [`']?max_tokens[`']? exceed context limit:\s*(\d+)\s*\+\s*(\d+)\s*>\s*(\d+)/i,
  )
  if (anthropic?.[1] && anthropic[2] && anthropic[3]) {
    const inputTokens = parseInt(anthropic[1], 10)
    const maxTokens = parseInt(anthropic[2], 10)
    const contextLimit = parseInt(anthropic[3], 10)
    if (
      Number.isFinite(inputTokens) &&
      Number.isFinite(maxTokens) &&
      Number.isFinite(contextLimit)
    ) {
      return { inputTokens, maxTokens, contextLimit }
    }
  }

  const litellm = msg.match(
    /maximum context length is (\d+)[\s\S]*?requested (\d+) output tokens[\s\S]*?prompt contains (at least )?(\d+) input tokens/i,
  )
  if (litellm?.[1] && litellm[2] && litellm[4]) {
    const contextLimit = parseInt(litellm[1], 10)
    const maxTokens = parseInt(litellm[2], 10)
    const inputTokens = parseInt(litellm[4], 10)
    if (
      Number.isFinite(inputTokens) &&
      Number.isFinite(maxTokens) &&
      Number.isFinite(contextLimit)
    ) {
      const inputIsLowerBound =
        !!litellm[3] && inputTokens + maxTokens === contextLimit + 1
      return {
        inputTokens,
        maxTokens,
        contextLimit,
        ...(inputIsLowerBound ? { inputIsLowerBound } : {}),
      }
    }
  }

  return undefined
}

/**
 * Heuristic: did this error come from the model rejecting the prompt as
 * too long? Covers OpenAI, Anthropic (413), Gemini, and proxy variants.
 */
export function isContextLengthError(err: unknown): boolean {
  if (!err) return false
  const status = requestErrorStatus(err)
  if (status === 413) return true
  if (status !== undefined && status !== 400 && status !== 422) return false
  const msg = streamErrorText(err).toLowerCase()
  // Rate-limit errors from gateways often mention tokens too ("too many
  // tokens per minute", "token limit exceeded") — those need a retry/backoff,
  // NOT compaction. Misclassifying them fires a full LLM summarization on
  // every throttled turn.
  if (RATE_LIMIT.test(msg)) return false
  return (
    !!parseMaxTokensContextOverflowError(err) ||
    msg.includes('context length') ||
    msg.includes('context_length') ||
    msg.includes('context window') ||
    msg.includes('prompt is too long') ||
    msg.includes('prompt too long') ||
    msg.includes('maximum context') ||
    msg.includes('too many tokens') ||
    msg.includes('token count exceeds') ||
    msg.includes('token limit')
  )
}

const RATE_LIMIT =
  /rate[ _-]limit|tokens? per (?:minute|second|day)|\btpm\b|\b429\b.*too many requests/i

export function isRateLimitError(err: unknown): boolean {
  return (
    requestErrorStatus(err) === 429 || RATE_LIMIT.test(streamErrorText(err))
  )
}

export function requestErrorStatus(error: unknown): number | undefined {
  for (let depth = 0; error && depth < 6; depth++) {
    const e = error as {
      statusCode?: number
      status?: number
      cause?: unknown
      lastError?: unknown
    }
    const status = e.statusCode ?? e.status
    if (typeof status === 'number') return status
    error = e.lastError ?? e.cause
  }
  return undefined
}

/** Only use an actual measured excess, not a proxy's lower bound. */
export function contextTokenGap(error: unknown): number | undefined {
  const overflow = parseMaxTokensContextOverflowError(error)
  if (overflow && !overflow.inputIsLowerBound) {
    const excess =
      overflow.inputTokens + overflow.maxTokens - overflow.contextLimit
    if (excess > 0) return excess
  }
  const text = streamErrorText(error).replace(/(\d),(?=\d{3}\b)/g, '$1')
  const direct =
    /(\d+)\s*(?:tokens?)?\s*>\s*(\d+)\s*(?:maximum|max|tokens?|limit|$)/i.exec(
      text,
    )
  const openai =
    /maximum context length (?:is|of) (\d+) tokens?[\s\S]*?(?:requested|resulted in|contains?) (\d+) tokens?/i.exec(
      text,
    )
  const gap = direct
    ? Number(direct[1]) - Number(direct[2])
    : openai
      ? Number(openai[2]) - Number(openai[1])
      : 0
  return Number.isSafeInteger(gap) && gap > 0 ? gap : undefined
}

/**
 * Heuristic: did the request fail because the upstream socket was closed
 * mid-flight (proxy timeout, ECONNRESET, undici "terminated", flaky 5xx)?
 * For these the right move is to retry the same request, not to compact.
 */
/** The endpoint refused the request itself (400/422), not its size or rate. */
export function isInvalidRequestError(err: unknown): boolean {
  const e = err as { statusCode?: number; status?: number } | null | undefined
  const status = e?.statusCode ?? e?.status
  return status === 400 || status === 422
}

/**
 * The provider is over capacity for this model (Anthropic 529
 * `overloaded_error`, or a gateway's wording of the same).
 */
export function isOverloadedError(err: unknown): boolean {
  if (!err) return false
  let current: unknown = err
  for (let depth = 0; depth < 5 && current; depth++) {
    const e = current as {
      statusCode?: number
      status?: number
      lastError?: unknown
      cause?: unknown
    }
    if ((e.statusCode ?? e.status) === 529) return true
    current = e.lastError ?? e.cause
  }
  return streamErrorText(err).toLowerCase().includes('overloaded')
}

/**
 * How many failed requests one surfaced error stands for: the SDK retries a
 * request before giving up and reports every attempt on its retry error.
 */
export function failedAttemptCount(err: unknown): number {
  const attempts = (err as { errors?: unknown } | null)?.errors
  return Array.isArray(attempts) && attempts.length > 0 ? attempts.length : 1
}

export function isTransientStreamError(err: unknown): boolean {
  if (!err) return false
  if (isOverloadedError(err)) return true
  const e = err as {
    statusCode?: number
    status?: number
    code?: string
    message?: string
    cause?: { message?: string; code?: string }
  }
  const status = e.statusCode ?? e.status
  if (status === 502 || status === 503 || status === 504) return true
  // Rate limits are retryable-with-backoff, never compactable (see
  // isContextLengthError above).
  if (status === 429) return true
  const code = e.code ?? e.cause?.code ?? ''
  if (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET'
  ) {
    return true
  }
  const msg = ((e.message ?? '') + ' ' + (e.cause?.message ?? '')).toLowerCase()
  return (
    msg.includes('rate limit') ||
    msg.includes('rate_limit') ||
    msg.includes('terminated') ||
    msg.includes('other side closed') ||
    msg.includes('socket hang up') ||
    msg.includes('connection reset') ||
    msg.includes('network error') ||
    msg.includes('fetch failed') ||
    msg.includes('no output generated')
  )
}
