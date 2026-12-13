import { describe, expect, it } from 'vitest'
import { ReadBudget } from '../../utils/read/read-budget.js'
import {
  formatTextReadForModel,
  readFormattingLength,
} from '../../utils/read/format-for-model.js'
import { textReadPolicy } from './text-policy.js'

const file = {
  filePath: 'a.txt',
  content: 'x'.repeat(119_975),
  startLine: 1,
  totalLines: 1,
  numLines: 1,
}

describe('Read budget per model response', () => {
  it.each([1, 9999, 99999, 1000000])(
    'accounts for line number widths from %d',
    startLine => {
      const range = {
        ...file,
        startLine,
        numLines: 3,
        content: 'one\ntwo\nthree',
      }
      expect(range.content.length + readFormattingLength(range)).toBe(
        formatTextReadForModel(range).length,
      )
    },
  )

  it('rechecks parallel reads after I/O and only charges successful raised reads', () => {
    const room = new ReadBudget(167_000 - 100_000)
    const a = textReadPolicy(1, 1, room)
    const b = textReadPolicy(1, 1, room)
    expect(room.available).toBe(46_900)
    expect(textReadPolicy(undefined, undefined, room).range.maxBytes).toBe(
      562_800,
    )
    expect(() => a.apply({ ...file, content: 'x'.repeat(200_000) })).toThrow(
      /tokens/,
    )
    expect(room.available).toBe(46_900)
    const text = formatTextReadForModel(file)
    const sample = {
      ...file,
      content: 'x'.repeat(120_000 - (text.length - file.content.length)),
    }
    expect(a.apply(sample).file.content).toBe(sample.content)
    expect(room.available).toBe(25_900)
    expect(() => b.apply(sample)).toThrow(/25900/)
    expect(
      textReadPolicy(1, undefined, room).apply(sample).file.truncatedByTokenCap,
    ).toBe(true)
    expect(room.available).toBe(25_900)
    expect(new ReadBudget(67_000).available).toBe(46_900)
  })

  it('keeps defaults without room and never silently cuts a requested range', () => {
    for (const context of [undefined, new ReadBudget(30_000)]) {
      expect(textReadPolicy(1, undefined, context).range.maxBytes).toBe(
        256 * 1024,
      )
      expect(() => textReadPolicy(1, 1, context).apply(file)).toThrow(/25000/)
      expect(() => textReadPolicy(-1, undefined, context).apply(file)).toThrow(
        /25000/,
      )
    }
  })
})
