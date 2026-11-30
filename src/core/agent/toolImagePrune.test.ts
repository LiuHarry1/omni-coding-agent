import { describe, expect, it } from 'vitest'
import type { RoleMessage, ToolMessage } from '../types.js'
import {
  KEEP_RECENT_TOOL_IMAGES,
  PRUNED_TOOL_IMAGE_TEXT,
  TOOL_IMAGE_BASE64_BUDGET,
  TOOL_IMAGE_PRUNE_BATCH,
  countToolImagesToPrune,
  pruneToolResultImages,
} from './toolImagePrune.js'

function shot(id: string, data = 'AAAA'): ToolMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: id,
        toolName: 'cua-driver_get_window_state',
        output: {
          type: 'content',
          value: [
            { type: 'text', text: `capture ${id}` },
            { type: 'image-data', data, mediaType: 'image/jpeg' },
          ],
        },
      },
    ],
  }
}

function imagesLeft(messages: RoleMessage[]): string[] {
  return messages.flatMap(m =>
    m.role !== 'tool'
      ? []
      : m.content.flatMap(p =>
          p.output.type === 'content' &&
          p.output.value.some(v => v.type === 'image-data')
            ? [p.toolCallId]
            : [],
        ),
  )
}

const small = (n: number) => Array.from({ length: n }, () => 100)

describe('countToolImagesToPrune', () => {
  it('keeps everything until a full batch is past the recent window', () => {
    const limit = KEEP_RECENT_TOOL_IMAGES + TOOL_IMAGE_PRUNE_BATCH
    expect(countToolImagesToPrune(small(limit - 1))).toBe(0)
    expect(countToolImagesToPrune(small(limit))).toBe(TOOL_IMAGE_PRUNE_BATCH)
  })

  it('holds the same prune count between batches so the prefix stays cached', () => {
    const limit = KEEP_RECENT_TOOL_IMAGES + TOOL_IMAGE_PRUNE_BATCH
    const counts = [limit, limit + 1, limit + TOOL_IMAGE_PRUNE_BATCH - 1].map(
      n => countToolImagesToPrune(small(n)),
    )
    expect(counts).toEqual([
      TOOL_IMAGE_PRUNE_BATCH,
      TOOL_IMAGE_PRUNE_BATCH,
      TOOL_IMAGE_PRUNE_BATCH,
    ])
  })

  it('drops old images early when the bytes exceed the budget', () => {
    const big = Math.ceil(TOOL_IMAGE_BASE64_BUDGET / 2)
    expect(countToolImagesToPrune([big, big, big])).toBe(2)
  })

  it('always keeps the newest image', () => {
    const huge = TOOL_IMAGE_BASE64_BUDGET * 2
    expect(countToolImagesToPrune([huge, huge])).toBe(1)
    expect(countToolImagesToPrune([huge])).toBe(0)
  })
})

describe('pruneToolResultImages', () => {
  it('replaces the oldest images with a placeholder and keeps their text', () => {
    const total = KEEP_RECENT_TOOL_IMAGES + TOOL_IMAGE_PRUNE_BATCH
    const messages = Array.from({ length: total }, (_, i) => shot(`t${i}`))
    const out = pruneToolResultImages(messages)

    expect(imagesLeft(out)).toEqual(
      messages.slice(TOOL_IMAGE_PRUNE_BATCH).map(m => m.content[0]!.toolCallId),
    )
    expect((out[0] as ToolMessage).content[0]!.output).toEqual({
      type: 'content',
      value: [
        { type: 'text', text: 'capture t0' },
        { type: 'text', text: PRUNED_TOOL_IMAGE_TEXT },
      ],
    })
    expect(imagesLeft(messages)).toHaveLength(total)
  })

  it('returns the same array when nothing needs pruning', () => {
    const messages = [shot('a'), shot('b')]
    expect(pruneToolResultImages(messages)).toBe(messages)
  })
})
