import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as full from '../services/compact/compact.js'
import * as memory from '../services/session-memory/index.js'
import { DEFAULTS } from '../utils/settings/manager.js'
import { createCompactBoundaryMessage } from './messages/compact-boundary.js'
import { query } from './query.js'
import { preTurn } from './query/pre-turn.js'
import { createQueryHarness, type StepScript } from './query-test-harness.js'
import type { Message } from './types.js'

const large = 'x'.repeat(8_000)
const tools = {
  toolCalls: ['a', 'b', 'c'].map(toolCallId => ({
    toolCallId,
    toolName: 'Read',
    input: {},
  })),
}
const refill = { ...tools, text: large }

// Model a small retained round so each refill has an older reply to summarize.
const reply = (): Message => ({
  role: 'assistant',
  content: [{ type: 'text', text: 'ok' }],
})

function summary() {
  const messages: Message[] = [
    createCompactBoundaryMessage('auto', 2_000),
    { role: 'user', content: 'summary', isCompactSummary: true },
    reply(),
  ]
  return { messages, appendMessages: messages, messagesToKeep: [] }
}

// Exercise the real pre-turn checks and transcript projection, not a mocked breaker.
function harness(steps: StepScript[], sessionId?: string) {
  const h = createQueryHarness({
    messages: [{ role: 'user', content: large }, reply(), reply()],
    provider: { describe: () => 'test' },
    sessionId,
  })
  h.deps.preTurn.mockImplementation(preTurn)
  h.scriptSteps(steps)
  return h
}

describe('query-local auto-compaction', () => {
  beforeEach(() => {
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '1000')
    vi.stubEnv('DISABLE_COMPACT', '0')
    vi.stubEnv('DISABLE_AUTO_COMPACT', '0')
    vi.spyOn(full, 'compactConversation').mockImplementation(async () => ({
      ...summary(),
      source: 'full',
      summary: 'summary',
      summaryLength: 7,
      estimatedTokensAfter: 2,
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('stops before a fourth summary or request after three rapid refills', async () => {
    const h = harness([refill, refill, refill, { text: 'unexpected' }])
    const result = await query(h.options)
    expect(result.terminal.reason).toBe('rapid_refill_breaker')
    expect(result.reason).toBe('error')
    expect(full.compactConversation).toHaveBeenCalledTimes(3)
    expect(h.deps.runStep).toHaveBeenCalledTimes(3)
    expect(h.events.filter(e => e.subtype === 'compaction_start')).toHaveLength(
      3,
    )
    expect(h.resultEvents()).toEqual([
      expect.objectContaining({
        subtype: 'error',
        error: expect.stringContaining('smaller'),
      }),
    ])
    expect(result.messages.slice(-2)).toMatchObject([
      { role: 'assistant' },
      {
        attachment: { type: 'turn_error', message: h.resultEvents()[0]!.error },
      },
    ])
  })

  it('resets the streak at exactly three completed tool rounds', async () => {
    const h = harness([
      refill,
      refill,
      tools,
      tools,
      refill,
      refill,
      refill,
      { text: 'done' },
    ])
    expect((await query(h.options)).reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(6)
  })

  it('counts two rounds as rapid even with multiple tools per round', async () => {
    const h = harness([tools, refill, tools, refill, tools, refill, {}])
    expect((await query(h.options)).terminal.reason).toBe(
      'rapid_refill_breaker',
    )
    expect(h.deps.runStep).toHaveBeenCalledTimes(6)
  })

  it('allows a turn when micro-compaction alone makes enough room', async () => {
    const h = harness([])
    h.scriptSteps(
      [refill, refill, { ...tools, text: 'next round' }, { text: 'done' }],
      (index, args) => {
        if (index !== 2) return
        args.messages.push({
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'a',
              toolName: 'Read',
              output: { type: 'text', value: large },
            },
          ],
        })
      },
    )
    const result = await query({
      ...h.options,
      compaction: { ...DEFAULTS.compaction, microCompactKeepRecent: 0 },
    })
    expect(result.reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(3)
    expect(
      h.deps.runStep.mock.calls[3]?.[0].modelMessages?.at(-2),
    ).toMatchObject({
      role: 'tool',
      content: [{ output: { value: expect.not.stringContaining(large) } }],
    })
  })

  it('starts a fresh streak after reactive overflow recovery', async () => {
    const h = harness([])
    h.scriptSteps([refill, refill, refill, { text: 'done' }], (index, args) => {
      if (index === 2) {
        const rows = summary().appendMessages
        args.messages.push(...rows)
        args.onFullCompaction?.(rows)
      }
    })
    expect((await query(h.options)).reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(4)
  })

  it('does not charge failed or empty summaries as rapid refills', async () => {
    const h = harness([])
    h.scriptSteps([refill, tools, tools, refill, {}], index => {
      if (index === 0) {
        vi.mocked(full.compactConversation)
          .mockRejectedValueOnce(new Error('offline'))
          .mockResolvedValueOnce(null)
      }
    })
    expect((await query(h.options)).reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(5)
  })

  it('counts session-memory summaries without falling back to the model', async () => {
    vi.spyOn(memory, 'rebaseSessionMemoryAfterCompact').mockImplementation(
      () => {},
    )
    const sm = vi
      .spyOn(memory, 'trySessionMemoryCompaction')
      .mockImplementation(async () => ({
        ...summary(),
        source: 'session_memory',
        summaryText: 'summary',
      }))
    const h = harness([refill, refill, refill, {}], 'rapid-refill-test')
    expect((await query(h.options)).terminal.reason).toBe(
      'rapid_refill_breaker',
    )
    expect(sm).toHaveBeenCalledTimes(3)
    expect(full.compactConversation).not.toHaveBeenCalled()
  })

  it('stops retrying failed summaries only for the affected query', async () => {
    vi.mocked(full.compactConversation).mockRejectedValue(new Error('offline'))
    const first = harness([tools, tools, tools, { text: 'done' }])
    expect((await query(first.options)).reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(3)
    const second = harness([{ text: 'new query' }])
    expect((await query(second.options)).reason).toBe('completed')
    expect(full.compactConversation).toHaveBeenCalledTimes(4)
  })
})
