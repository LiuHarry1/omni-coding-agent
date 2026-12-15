import { describe, expect, it } from 'vitest'
import { createCompactBoundaryMessage } from '../../core/messages/compact-boundary.js'
import type { Message } from '../../core/types.js'
import {
  attachTokenUsage,
  toAttachedUsage,
  tokenCountWithEstimation,
} from './tokens.js'

describe('toAttachedUsage', () => {
  it('keeps cache reads and writes from the usage details', () => {
    expect(
      toAttachedUsage({
        inputTokens: 12_000,
        outputTokens: 300,
        totalTokens: 12_300,
        inputTokenDetails: {
          noCacheTokens: 1_000,
          cacheReadTokens: 10_000,
          cacheWriteTokens: 1_000,
        },
        outputTokenDetails: { textTokens: 100, reasoningTokens: 200 },
      }),
    ).toEqual({
      inputTokens: 12_000,
      outputTokens: 300,
      totalTokens: 12_300,
      cachedInputTokens: 10_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 200,
    })
  })

  it('drops fields the provider did not report', () => {
    expect(
      toAttachedUsage({ inputTokens: 5, outputTokens: undefined }),
    ).toEqual({ inputTokens: 5 })
    expect(toAttachedUsage(undefined)).toEqual({})
  })
})

describe('tokenCountWithEstimation', () => {
  const reply = (text: string): Message => ({
    role: 'assistant',
    content: [{ type: 'text', text }],
  })

  it('estimates through invalid reports from the last valid input, including after reload', () => {
    const first = reply('first')
    attachTokenUsage(first, { inputTokens: 150_000, outputTokens: 1_000 })
    const last = reply('last')
    const history: Message[] = [
      first,
      { role: 'user', content: 'continue' },
      last,
    ]
    const expected = tokenCountWithEstimation(history)
    expect(expected.realBaseline).toBe(151_000)
    expect(expected.estimatedDelta).toBeGreaterThan(0)

    attachTokenUsage(last, { inputTokens: 0, outputTokens: 2, totalTokens: 2 })
    expect(tokenCountWithEstimation(history)).toEqual(expected)
    expect(
      tokenCountWithEstimation(JSON.parse(JSON.stringify(history))),
    ).toEqual(expected)
  })

  it('falls back to estimation without crossing the compact boundary', () => {
    const old = reply('old')
    attachTokenUsage(old, { inputTokens: 170_000 })
    const current = reply('current')
    const history: Message[] = [
      old,
      createCompactBoundaryMessage('auto', 170_000),
      { role: 'user', content: 'summary', isCompactSummary: true },
      current,
    ]
    const expected = tokenCountWithEstimation(history)
    expect(expected.source).toBe('est')
    attachTokenUsage(current, { inputTokens: 0, outputTokens: 500 })
    expect(tokenCountWithEstimation(history)).toEqual(expected)
  })

  it.each([
    { outputTokens: 2, totalTokens: 2 },
    { inputTokens: -1 },
    { inputTokens: NaN },
    { inputTokens: 100, totalTokens: Infinity },
  ])('does not anchor on an incomplete or invalid report: %o', usage => {
    const last = reply('last')
    attachTokenUsage(last, usage)
    expect(tokenCountWithEstimation([last]).source).toBe('est')
  })

  it.each([0, 12_000])(
    'counts cached input once with inputTokens=%i',
    inputTokens => {
      const last = reply('cached')
      attachTokenUsage(last, {
        inputTokens,
        cachedInputTokens: 10_000,
        cacheWriteTokens: 2_000,
        outputTokens: 5,
      })
      expect(tokenCountWithEstimation([last]).realBaseline).toBe(12_005)
    },
  )
})
