import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { prepareMessagesForApi } from '../../core/agent/prepareMessagesForApi.js'
import { EventBus } from '../../core/event-bus.js'
import { createAttachmentMessage } from '../../core/message-factory.js'
import { getMessagesAfterCompactBoundary } from '../../core/messages/compact-boundary.js'
import { applyCompactOutcome } from '../../core/query/pre-turn.js'
import type { IProvider, Message } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import { DEFAULTS } from '../../utils/settings/manager.js'
import {
  compactIfNeeded,
  createAutoCompactTracking,
  type CompactOptions,
} from './autoCompact.js'
import { attachTokenUsage, tokenCountWithEstimation } from './tokens.js'

function reply(id: string): Message {
  return { role: 'assistant', id, content: [{ type: 'text', text: id }] }
}

function reads(id: string, ...ids: string[]): Message[] {
  const calls = ids.map(toolCallId => ({ toolCallId, toolName: 'Read' }))
  return [
    {
      role: 'assistant',
      id,
      content: calls.map(call => ({
        type: 'tool-call',
        ...call,
        input: { file_path: call.toolCallId },
      })),
    },
    {
      role: 'tool',
      content: calls.map(call => ({
        type: 'tool-result',
        ...call,
        output: { type: 'text', value: `payload-${call.toolCallId}` },
      })),
    },
  ]
}

const prompt = (): Message => ({ role: 'user', content: 'Inspect the layout' })
const upload = (): Message => ({
  role: 'user',
  content: [
    { type: 'text', text: 'Match this screenshot' },
    { type: 'image', image: 'iVBORw0KGgo=', mediaType: 'image/png' },
    { type: 'text', text: 'Only change CSS' },
  ],
})

function fixture(overflows = 0, error = new Error('context length exceeded')) {
  const inputs: string[] = []
  const model = new MockLanguageModelV3({
    doGenerate: async ({ prompt }) => {
      inputs.push(JSON.stringify(prompt))
      if (inputs.length <= overflows) throw error
      return {
        content: [{ type: 'text', text: '<summary>Older work</summary>' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: {
            total: 100,
            noCache: 100,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
        warnings: [],
      }
    },
  })
  const provider: IProvider = {
    chatModel: () => model,
    streamTextExtras: () => ({}),
    defaultModelId: () => 'test',
    describe: () => 'test',
  }
  const compact = (messages: Message[], opts: CompactOptions = {}) =>
    compactIfNeeded(
      messages,
      new EventBus(),
      noopWireEmitter,
      'test',
      process.cwd(),
      [],
      opts,
      { ...DEFAULTS.compaction, contextWindow: 200_000, maxFilesToRestore: 0 },
      provider,
    )
  return { compact, inputs, provider }
}

describe('automatic compaction by API round', () => {
  beforeEach(() => {
    vi.stubEnv('COMPACT_CONTEXT_WINDOW', '200000')
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '117000')
    vi.stubEnv('DISABLE_AUTO_COMPACT', '0')
    vi.stubEnv('DISABLE_COMPACT', '0')
  })
  afterEach(() => vi.unstubAllEnvs())

  it.each([116_999, 117_000, 177_000])(
    'checks the threshold at %i and preserves the final response',
    async tokens => {
      const { compact, inputs } = fixture()
      const last = reply('latest')
      attachTokenUsage(last, { inputTokens: tokens })
      const messages = [prompt(), reply('earlier'), last]
      const outcome = await compact(messages)
      if (tokens < 117_000) {
        expect(outcome.source).toBe('none')
        expect(inputs).toHaveLength(0)
        return
      }
      expect(outcome.source).toBe('full')
      expect(inputs[0]).toContain('earlier')
      expect(inputs[0]).not.toContain('latest')
      expect(outcome.messages.at(-1)).toBe(last)
      expect(tokenCountWithEstimation(outcome.messages).total).toBeLessThan(
        1000,
      )
    },
  )

  it('still compacts when the latest usage reports zero input tokens', async () => {
    const { compact, inputs } = fixture()
    const earlier = reply('earlier')
    const last = reply('latest')
    attachTokenUsage(earlier, { inputTokens: 116_900, outputTokens: 30 })
    attachTokenUsage(last, { inputTokens: 0, outputTokens: 2, totalTokens: 2 })
    const outcome = await compact([
      prompt(),
      earlier,
      { role: 'user', content: 'abcdefgh'.repeat(500) },
      last,
    ])
    expect(outcome.source).toBe('full')
    expect(inputs).toHaveLength(1)
    expect(outcome.messages.at(-1)).toBe(last)
  })

  it('keeps interleaved chunks, all parallel results and pending images through reload and another compact', async () => {
    vi.stubEnv('COMPACT_MICRO_KEEP', '1')
    const { compact, inputs, provider } = fixture()
    const tail = [
      reply('same'),
      ...reads('same', 'a', 'b', 'c'),
      ...reads('same', 'd'),
      upload(),
    ]
    attachTokenUsage(tail[0]!, { inputTokens: 140_000 })
    const history = [prompt(), reply('prior'), ...tail]
    const outcome = await compact(history)
    expect(outcome.source).toBe('full')
    expect(outcome.keptMessageCount).toBe(tail.length)
    expect(inputs[0]).not.toMatch(/payload-|screenshot|Only change CSS/)
    expect(outcome.appendMessages).toHaveLength(2)
    expect(JSON.stringify(outcome.appendMessages)).toContain(
      '<tools-used-before-summary>Read</tools-used-before-summary>',
    )
    expect(JSON.stringify(outcome.appendMessages)).toContain('kept verbatim')
    const active = applyCompactOutcome(history, outcome, [])
    expect(active.slice(2)).toEqual(tail)
    const replay = getMessagesAfterCompactBoundary(
      JSON.parse(JSON.stringify(history)),
    )
    expect(replay).toEqual(active)
    const request = JSON.stringify(prepareMessagesForApi(replay, provider))
    for (const id of ['a', 'b', 'c', 'd']) {
      expect(request.split(`payload-${id}`)).toHaveLength(2)
    }
    expect(request).toContain('Only change CSS')
    expect(request).toContain('"type":"image"')

    const next = reply('next')
    attachTokenUsage(next, { inputTokens: 130_000 })
    history.push(next)
    const again = await compact(getMessagesAfterCompactBoundary(history))
    expect(again.source).toBe('full')
    expect(applyCompactOutcome(history, again, []).slice(2)).toEqual([next])
    expect(inputs[1]).toContain('Only change CSS')
  })

  it.each([1, 2, 3])(
    'selects the right suffix after %i completed tool rounds',
    async turns => {
      const { compact, inputs } = fixture()
      const tracking = createAutoCompactTracking()
      tracking.turnsSinceCompact = turns
      const pair = reads('latest', 'a', 'b')
      attachTokenUsage(pair[0]!, { inputTokens: 120_000 })
      const pending = upload()
      const result = await compact([prompt(), reply('old'), ...pair, pending], {
        tracking,
      })
      expect(result.source).toBe('full')
      expect(inputs[0]).not.toContain('Only change CSS')
      expect(result.messages.slice(2)).toEqual(
        turns < 3 ? [pending] : [...pair, pending],
      )
      expect(inputs[0]?.includes('payload-b')).toBe(turns < 3)
      expect(tracking.consecutiveRapidRefills).toBe(turns < 3 ? 1 : 0)
    },
  )

  it('absorbs a sole reply on rapid refill but keeps it on a first ordinary compact', async () => {
    const { compact, inputs } = fixture()
    const tracking = createAutoCompactTracking()
    const last = reply('only')
    attachTokenUsage(last, { inputTokens: 120_000 })
    const history = [prompt(), last]
    expect((await compact(history, { tracking })).source).toBe('none')
    tracking.turnsSinceCompact = 1
    const result = await compact(history, { tracking })
    expect(result.source).toBe('full')
    expect(result.messages).toEqual(result.appendMessages)
    expect(inputs[0]).toContain('only')
  })

  it('protects the latest round with a queue delivery or at the blocking limit', async () => {
    for (const queued of [true, false]) {
      const { compact, inputs } = fixture()
      const tracking = createAutoCompactTracking()
      tracking.turnsSinceCompact = 1
      const tail = reads('latest', 'a')
      attachTokenUsage(tail[0]!, { inputTokens: queued ? 120_000 : 177_000 })
      if (queued)
        tail.push(
          createAttachmentMessage({
            type: 'queued_command',
            commandMode: 'prompt',
            prompt: 'also fix b.ts',
          }),
        )
      const result = await compact([prompt(), reply('older'), ...tail], {
        tracking,
      })
      expect(result.messages.slice(2)).toEqual(tail)
      expect(inputs[0]).not.toMatch(/payload-a|also fix b.ts/)
    }
  })

  it('does not trip the refill breaker when a sole round has a queued command', async () => {
    const { compact, inputs } = fixture()
    const tracking = createAutoCompactTracking()
    tracking.turnsSinceCompact = 1
    tracking.consecutiveRapidRefills = 2
    const last = reply('only')
    attachTokenUsage(last, { inputTokens: 120_000 })
    const queued = createAttachmentMessage({
      type: 'queued_command',
      commandMode: 'prompt',
      prompt: 'continue',
    })
    const outcome = await compact([prompt(), last, queued], { tracking })
    expect(outcome.source).toBe('none')
    expect(outcome.rapidRefillBreakerTripped).toBeUndefined()
    expect(inputs).toHaveLength(0)
    expect(tracking.consecutiveFailures).toBe(0)
  })

  it('summarizes a sole reply at the hard limit, but never a first user upload by itself', async () => {
    const { compact, inputs } = fixture()
    const last = reply('only')
    attachTokenUsage(last, { inputTokens: 177_000 })
    const result = await compact([prompt(), last])
    expect(result.source).toBe('full')
    expect(result.messages).toEqual(result.appendMessages)
    expect(inputs[0]).toContain('only')
    const first = await compact([upload()], { force: true, aggressive: true })
    expect(first.source).toBe('none')
    expect(inputs).toHaveLength(1)
  })

  it.each([false, true])(
    'only summarizes a sole tool round under pressure and preserves pending input (reactive=%s)',
    async reactive => {
      const { compact, inputs } = fixture()
      const pair = reads('sole', 'one')
      if (!reactive) attachTokenUsage(pair[0]!, { inputTokens: 177_000 })
      const tail = [
        createAttachmentMessage({
          type: 'queued_command',
          commandMode: 'prompt',
          prompt: 'Also fix the header',
        }),
        upload(),
        { role: 'user' as const, content: 'reminder', isMeta: true },
      ]
      const outcome = await compact([prompt(), ...pair, ...tail], {
        force: reactive,
        aggressive: reactive,
      })
      expect(outcome.source).toBe('full')
      expect(inputs[0]).toContain('payload-one')
      expect(inputs[0]).not.toMatch(
        /screenshot|Also fix the header|Only change CSS/,
      )
      expect(outcome.messages.slice(2)).toEqual(tail)
    },
  )

  it('moves a whole round into the suffix on summary overflow instead of dropping older history', async () => {
    const { compact, inputs } = fixture(1)
    const latest = reply('latest')
    attachTokenUsage(latest, { inputTokens: 120_000 })
    const moved = reads('middle', 'm')
    const outcome = await compact([prompt(), reply('first'), ...moved, latest])
    expect(inputs).toHaveLength(2)
    expect(inputs[0]).toContain('payload-m')
    expect(inputs[1]).toContain('first')
    expect(inputs[1]).not.toContain('payload-m')
    expect(outcome.messages.slice(2)).toEqual([...moved, latest])
  })

  it.each([true, false])(
    'never trims history for a 429 (manual=%s)',
    async manual => {
      const { compact, inputs } = fixture(
        1,
        Object.assign(
          new Error('Rate limit exceeded: too many tokens per minute'),
          { statusCode: 429 },
        ),
      )
      const latest = reply('latest')
      attachTokenUsage(latest, { inputTokens: 120_000 })
      const result = await compact(
        [prompt(), reply('first'), prompt(), latest],
        manual ? { force: true, trigger: 'manual' } : {},
      )
      expect(inputs).toHaveLength(1)
      expect(result.source).toBe('none')
      expect(result.appendMessages).toBeUndefined()
    },
  )

  it.each([
    ['prompt is too long: 200001 tokens > 200000 maximum', 1],
    ['prompt is too long: 200,100 tokens > 200,000 maximum', 3],
    ['context_length_exceeded', 3],
  ] as const)(
    'moves whole rounds based on the gap: %s',
    async (message, moved) => {
      const { compact, inputs } = fixture(1, new Error(message))
      const last = reply('latest')
      attachTokenUsage(last, { inputTokens: 120_000 })
      const rounds = [
        reply('large'.repeat(600)),
        reply('middle'.repeat(120)),
        reply('a'),
        reply('b'),
      ]
      const result = await compact([prompt(), ...rounds, last])
      expect(inputs).toHaveLength(2)
      expect(inputs[1]).toContain('Inspect the layout')
      expect(result.messages.slice(2)).toEqual([...rounds.slice(-moved), last])
    },
  )

  it('only truncates on a hard limit, protects pending input, and discloses the gap', async () => {
    const { compact, inputs } = fixture(1)
    const pair = reads('only', 'a', 'b')
    const pending = upload()
    const original = [prompt(), ...pair, pending]
    const result = await compact(original, { force: true, aggressive: true })
    expect(result.source).toBe('full')
    expect(inputs).toHaveLength(2)
    expect(inputs[1]).toContain('earlier conversation truncated')
    expect(inputs[1]).toContain('payload-a')
    expect(inputs[1]).toContain('payload-b')
    expect(inputs.join('')).not.toContain('Only change CSS')
    expect(result.messages.slice(2)).toEqual([pending])
    expect(JSON.stringify(result.appendMessages)).toContain(
      'does not cover the entire history',
    )
    expect(JSON.stringify(original)).not.toContain('truncated')
  })

  it('stops after three head cuts without committing a false boundary', async () => {
    const { compact, inputs } = fixture(
      100,
      Object.assign(new Error('request too large'), { statusCode: 413 }),
    )
    const all = [
      prompt(),
      ...Array.from({ length: 7 }, (_, i) => reply(`round${i}`)),
    ]
    const last = all.at(-1)!
    attachTokenUsage(last, { inputTokens: 177_000 })
    const outcome = await compact(all)
    expect(outcome.source).toBe('none')
    expect(outcome.appendMessages).toBeUndefined()
    const cuts = inputs.filter(s =>
      s.includes('earlier conversation truncated'),
    )
    expect(cuts).toHaveLength(3)
    expect(new Set(inputs).size).toBe(inputs.length)
    expect(cuts.every(s => s.includes('round6'))).toBe(true)
    expect(
      cuts.every(s => s.match(/earlier conversation truncated/g)?.length === 1),
    ).toBe(true)
  })

  it('never drops the opening user message for a normal threshold', async () => {
    const { compact, inputs } = fixture(100)
    const last = reply('last')
    attachTokenUsage(last, { inputTokens: 120_000 })
    const result = await compact([prompt(), reply('old'), last])
    expect(result.source).toBe('none')
    expect(inputs).toHaveLength(1)
  })
})
