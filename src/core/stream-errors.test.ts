import { APICallError, RetryError } from 'ai'
import { describe, expect, it } from 'vitest'
import {
  contextTokenGap,
  failedAttemptCount,
  isContextLengthError,
  isOverloadedError,
  isTransientStreamError,
} from './stream-errors.js'

function apiError(statusCode: number, message: string): APICallError {
  return new APICallError({
    message,
    url: 'https://llm.test/v1/messages',
    requestBodyValues: {},
    statusCode,
  })
}

describe('context rejection', () => {
  it('recognizes a structured SDK refusal without inspecting the request', () => {
    const wrapped = {
      lastError: {
        statusCode: 400,
        message: 'Invalid request',
        data: { error: { code: 'context_length_exceeded' } },
      },
    }
    expect(isContextLengthError(wrapped)).toBe(true)
    expect(
      isContextLengthError({
        statusCode: 400,
        requestBodyValues: wrapped.lastError.data,
      }),
    ).toBe(false)
    expect(
      isContextLengthError({ cause: apiError(413, 'payload too large') }),
    ).toBe(true)
  })

  it.each([401, 403, 429, 503])('does not shrink after HTTP %i', status => {
    expect(
      isContextLengthError({
        lastError: apiError(status, 'context length exceeded'),
      }),
    ).toBe(false)
  })

  it('rejects rate limits and lower bounds, accepts measured context gaps', () => {
    expect(isContextLengthError('Too many tokens per minute')).toBe(false)
    expect(
      contextTokenGap(
        'input length and `max_tokens` exceed context limit: 188059 + 20000 > 200000',
      ),
    ).toBe(8059)
    expect(
      contextTokenGap(
        'maximum context length is 262144 requested 128000 output tokens, prompt contains at least 134145 input tokens',
      ),
    ).toBeUndefined()
    expect(
      contextTokenGap(
        'maximum context length is 128,000 tokens, messages resulted in 135,600 tokens',
      ),
    ).toBe(7600)
  })
})

describe('isOverloadedError', () => {
  it('recognises a 529', () => {
    expect(isOverloadedError(apiError(529, 'upstream error'))).toBe(true)
  })

  it('recognises an overloaded_error reported mid-stream without a status', () => {
    const streamed = new Error(
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
    )

    expect(isOverloadedError(streamed)).toBe(true)
  })

  it("recognises the SDK's retry error around a 529", () => {
    const last = apiError(529, 'upstream error')
    const retry = new RetryError({
      message: 'Failed after 4 attempts.',
      reason: 'maxRetriesExceeded',
      errors: [last, last, last, last],
    })

    expect(isOverloadedError(retry)).toBe(true)
    expect(failedAttemptCount(retry)).toBe(4)
  })

  it('does not match rate limits or bad requests', () => {
    expect(isOverloadedError(apiError(429, 'rate limit exceeded'))).toBe(false)
    expect(isOverloadedError(apiError(400, 'roles must alternate'))).toBe(false)
  })

  it('is retried like other transient failures', () => {
    expect(isTransientStreamError(apiError(529, 'upstream error'))).toBe(true)
  })
})

describe('failedAttemptCount', () => {
  it('is one for an error that was not retried', () => {
    expect(failedAttemptCount(apiError(529, 'Overloaded'))).toBe(1)
  })
})
