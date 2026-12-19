import { describe, expect, it } from 'vitest'
import { findEditMatch } from './edit-match.js'

describe('file and memory edit matching', () => {
  it('counts non-overlapping matches and rejects empty searches', () => {
    expect(findEditMatch('aaaaa', 'aa')).toEqual({
      search: 'aa',
      matchCount: 2,
    })
    expect(findEditMatch('abc', '')).toBeNull()
  })

  it('preserves original whitespace and counts repeats after a fuzzy match', () => {
    const block = '  one\n    two '
    const content = `${block}\n${block}`
    expect(findEditMatch(content, 'one\ntwo\n')).toEqual({
      search: block,
      matchCount: 2,
    })
    expect(findEditMatch(content, 'one\ntwo\n', true)).toBeNull()
  })

  it('prefers an exact match over an earlier whitespace-only variation', () => {
    expect(findEditMatch('  a\n  b\na\nb', 'a\nb')).toEqual({
      search: 'a\nb',
      matchCount: 1,
    })
  })
})
