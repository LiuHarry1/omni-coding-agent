import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { useToolDensityExpand } from '../lib/use-tool-density-expand.js'
import GrepCard from './GrepCard.jsx'

// Vitest compiles the web JSX without the Vite React plugin.
vi.stubGlobal('React', React)
vi.mock('../stores/workspace-ide-store.js', () => ({
  useWorkspaceIdeStore: () => undefined,
}))
vi.mock('../lib/use-tool-density-expand.js', () => ({
  useToolDensityExpand: vi.fn(() => [true, () => {}, { showChevron: true }]),
}))

function card(toolUseResult, args = {}, nested = false) {
  const part = {
    status: 'done',
    args,
    toolUseResult,
    result: toolUseResult.content,
  }
  return renderToStaticMarkup(React.createElement(GrepCard, { part, nested }))
}

describe('GrepCard', () => {
  const content = {
    mode: 'content',
    content: 'wrong.js:1:not the data source',
    rows: [
      { path: 'a/file.js', lineNo: 37, kind: 'context', text: 'before' },
      { path: 'b/file.js', lineNo: 2, kind: 'match', text: 'other' },
      { path: 'a/file.js', lineNo: 38, kind: 'match', text: 'a:1:b' },
    ],
    numLines: 3,
    totalLines: 12,
  }

  it('groups structured rows by full path and preserves line numbers and kinds', () => {
    const html = card(content)
    expect(html).not.toContain('wrong.js')
    expect(html).toContain('3 of 12 lines')
    expect(html).toContain('grep-match-line--context" title="a/file.js:37"')
    expect(html).toContain('grep-match-line--match" title="a/file.js:38"')
    expect(html).toContain('grep-match-line-no">38<')
    expect(html).toContain('a -- 1 match')
    expect(html).toContain('b -- 1 match')
    expect(html).toMatch(/>before<.*>a:1:b<.*>other</)
  })

  it('hides line numbers without losing paths or parsing the text', () => {
    const html = card(
      { ...content, content: 'Error: source text' },
      { '-n': false },
    )
    expect(html).not.toContain('grep-match-line-no')
    expect(html).not.toContain('a/file.js:37')
    expect(html).toContain('title="a/file.js"')
    expect(html).toContain('title="b/file.js"')
    expect(html).toContain('>a:1:b<')
  })

  it('shows a context-only page even when the match list is empty', () => {
    const html = card({
      ...content,
      rows: [content.rows[0]],
      numLines: 1,
      numMatches: 0,
      numFiles: 0,
      files: [],
    })
    expect(html).toContain('1 of 12 lines')
    expect(html).toContain('>before<')
    expect(html).not.toContain('No matches')
    expect(html).not.toContain('No results')
  })

  it('parses numbered history without rows, including single-file output', () => {
    const html = card(
      {
        mode: 'content',
        content:
          '7-before\n8:hit\n--\ndir/foo.js-16-before\ndir/foo.js:17:hit\n\n[Showing results with pagination = limit: 4]',
      },
      { path: 'dir/bar.js' },
    )
    expect(html).toContain('2 matches in 2 files')
    expect(html).toContain('grep-match-line--context" title="dir/bar.js:7"')
    expect(html).toContain('grep-match-line--context" title="dir/foo.js:16"')
    expect(html).toContain('title="dir/foo.js:17"')
    expect(html).not.toContain('Showing results')
  })

  it('keeps count totals independent of the displayed files', () => {
    const html = card({
      mode: 'count',
      numMatches: 19,
      numFiles: 5,
      files: [{ path: 'a/file.js', matchCount: 2 }],
    })
    expect(html).toContain('19 matches in 5 files · 1 shown')
    expect(html).toContain('a -- 2 matches')
  })

  it('retains unnumbered historical text without inventing locations', () => {
    const html = card(
      { mode: 'content', content: 'some text\n--\nanother line' },
      { '-n': false },
    )
    expect(html).toContain('some text\nanother line')
    expect(html).not.toContain('grep-match-line-no')
    expect(html).not.toContain('No matches')
  })

  it('keeps per-file counts for completed file lists', () => {
    const html = card({
      mode: 'files_with_matches',
      numFiles: 1,
      totalFiles: 1,
      files: [{ path: 'a/file.js', matchCount: 3 }],
    })
    expect(html).toContain('3 matches in 1 file')
    expect(html).toContain('a -- 3 matches')
  })

  it('does not present an incomplete file list presence marker as a count', () => {
    const html = card({
      mode: 'files_with_matches',
      incomplete: true,
      numFiles: 1,
      totalFiles: 7,
      files: [{ path: 'a/file.js', matchCount: 1 }],
    })
    expect(html).toContain('1 of 7 files')
    expect(html).toContain('title="a/file.js"')
    expect(html).not.toContain('1 match')
  })

  it.each([
    { ...content, numLines: 0, rows: [] },
    { ...content, numLines: 1, rows: [], content: '--' },
    { mode: 'count', numMatches: 19, numFiles: 5, files: [] },
    { mode: 'files_with_matches', numFiles: 0, totalFiles: 7, files: [] },
  ])('distinguishes an empty $mode page from no matches', output => {
    const html = card(output)
    expect(html).toContain('No results on this page')
    expect(html).not.toContain('wrong.js')
    expect(html).not.toContain('No matches')
    expect(html).not.toContain('tool-row-status--empty')
  })

  it('recognizes a confirmed zero total even with an offset', () => {
    const html = card({
      ...content,
      rows: [],
      totalLines: 0,
      numLines: 0,
      appliedOffset: 9,
    })
    expect(html).toContain('No matches')
    expect(html).toContain('tool-row-status--empty')
  })

  it('keeps warnings visible when collapsed under Explored', () => {
    useToolDensityExpand.mockReturnValueOnce([false, () => {}, {}])
    const html = card({ files: [], timedOut: true }, {}, true)
    expect(html).toContain('Search timed out')
    expect(html).not.toContain('No matches')
  })

  it.each([
    [{ timedOut: true, incomplete: true }, 'Search timed out'],
    [{ incomplete: true }, 'Results incomplete'],
  ])('warns for %o with or without partial results', (flags, warning) => {
    const empty = card({ mode: 'content', rows: [], ...flags })
    expect(empty).toContain(warning)
    expect(empty).not.toContain('No matches')
    expect(empty).not.toContain('tool-row-status--empty')
    const partial = card({ ...content, ...flags }, {}, true)
    expect(partial).toContain(warning)
    expect(partial).toContain('>before<')
  })
})
