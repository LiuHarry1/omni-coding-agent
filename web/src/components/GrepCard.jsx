import { useMemo } from 'react'
import CopyButton from './CopyButton.jsx'
import ToolChrome from './ToolChrome.jsx'
import { FileIcon } from './workspace-ide/icons.jsx'
import { useToolDensityExpand } from '../lib/use-tool-density-expand.js'
import { useWorkspaceIdeStore } from '../stores/workspace-ide-store.js'
import {
  fileName,
  shortDisplayPath,
  shortGlobPattern,
  truncateEnd,
} from '../lib/utils.js'
import { toolActionLabel, toolErrorDetails } from '../lib/tool-action-labels.js'

/**
 * Grep — compact file hit list.
 * files_with_matches and count: filename + directory and per-file totals
 * content: path header + match/context lines (path + line + snippet)
 */

function splitPathParts(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/')
  const base = fileName(norm) || norm
  const dir = norm.includes('/')
    ? norm.slice(0, norm.length - base.length).replace(/\/$/, '')
    : ''
  return { base, dir, full: norm }
}

/**
 * Parse one ripgrep content line (match `:` or context `-`).
 *   path:line:text | path:line-text | path-line-text | line:text | line-text
 */
function parseRgContentLine(raw, fallbackPath) {
  const m =
    raw.match(/^(?:(.+?):)?(\d+)([:-])(.*)$/) ||
    raw.match(/^(.+?)-(\d+)(-)(.*)$/)
  if (!m) return null
  const filePath = m[1] || fallbackPath || '(file)'
  return {
    path: filePath,
    lineNo: m[2],
    kind: m[3] === ':' ? 'match' : 'context',
    text: m[4] ?? '',
  }
}

function contentPage(output, fallbackPath) {
  // Even an empty structured page is authoritative. Old transcripts only
  // have formatted text, sometimes without parseable line numbers.
  let rows = output.rows
  let rawContent
  if (!Array.isArray(rows)) {
    const lines = (output.content || '')
      .split(/\r?\n/)
      .filter(
        line =>
          line &&
          line !== '--' &&
          line !== 'No matches found' &&
          !line.startsWith('[Showing results with pagination'),
      )
    rows = lines
      .map(line => parseRgContentLine(line, fallbackPath))
      .filter(Boolean)
    if (!rows.length) rawContent = lines.join('\n')
  }

  const groups = new Map()
  for (const row of rows) {
    if (!groups.has(row.path)) {
      groups.set(row.path, { path: row.path, matchCount: 0, rows: [] })
    }
    const group = groups.get(row.path)
    group.rows.push(row)
    if (row.kind === 'match') group.matchCount++
  }
  return {
    files: [...groups.values()],
    rawContent,
    pageSize: output.numLines ?? rows.length,
    total: output.totalLines,
  }
}

function filePage(output) {
  const isCount = output.mode === 'count'
  const files = Array.isArray(output.files)
    ? output.files
    : (output.filenames || []).map(path => ({ path }))
  // Only count reports numFiles before pagination.
  return {
    files,
    pageSize: isCount ? files.length : (output.numFiles ?? files.length),
    total: isCount ? (output.numFiles ?? output.totalFiles) : output.totalFiles,
  }
}

function hitLabel(matches, files) {
  const fileLabel = `${files} ${files === 1 ? 'file' : 'files'}`
  return matches > 0
    ? `${matches} ${matches === 1 ? 'match' : 'matches'} in ${fileLabel}`
    : fileLabel
}

function fromToolUseResult(output, fallbackPath, offset) {
  if (!output || typeof output !== 'object') return null
  const warning = output.timedOut
    ? 'Search timed out'
    : output.incomplete
      ? 'Results incomplete'
      : null
  const isContent = output.mode === 'content'
  const isCount = output.mode === 'count'
  if (
    !isContent &&
    !warning &&
    !Array.isArray(output.files) &&
    !Array.isArray(output.filenames)
  ) {
    return null
  }

  const { files, rawContent, pageSize, total } = isContent
    ? contentPage(output, fallbackPath)
    : filePage(output)
  const pageMatches = files.reduce((n, f) => n + (f.matchCount ?? 0), 0)
  let countLabel
  if (isCount && (total || files.length)) {
    countLabel = hitLabel(
      output.numMatches ?? pageMatches,
      total ?? files.length,
    )
    if (total > pageSize) countLabel += ` · ${pageSize} shown`
  } else if (total > pageSize) {
    const unit = isContent ? 'line' : 'file'
    countLabel = `${pageSize} of ${total} ${unit}${total === 1 ? '' : 's'}`
  } else if (isContent && files.length && !pageMatches) {
    countLabel = `${pageSize} context ${pageSize === 1 ? 'line' : 'lines'}`
  } else if (files.length) {
    countLabel = hitLabel(isContent || !warning ? pageMatches : 0, files.length)
  }

  const noRows = !files.length && !rawContent
  const emptyPage =
    noRows &&
    (total > 0 || (total == null && (output.appliedOffset ?? offset) > 0))
  const notice = warning || (emptyPage ? 'No results on this page' : null)
  return { files, rawContent, countLabel, notice, noRows }
}

/** Secondary: `dir -- N matches` | `N matches` | `dir` */
function fileSecondary(dir, matchCount) {
  const n = typeof matchCount === 'number' ? matchCount : 0
  const matchPart = n > 0 ? `${n} ${n === 1 ? 'match' : 'matches'}` : null
  if (dir && matchPart) return `${dir} -- ${matchPart}`
  if (matchPart) return matchPart
  return dir || null
}

function GrepFileRow({ file, showLineNumbers, showCounts, onOpen }) {
  const { base, dir, full } = splitPathParts(file.path)
  // An interrupted -l scan can only confirm presence, not exact counts.
  const secondary = fileSecondary(dir, showCounts ? file.matchCount : null)
  const clickable = typeof onOpen === 'function'

  return (
    <li className={file.rows ? 'grep-content-group' : undefined}>
      <button
        type='button'
        className={`grep-file-row ${clickable ? 'grep-file-row--clickable' : ''}`}
        onClick={clickable ? () => onOpen(full) : undefined}
        title={full}
        disabled={!clickable}
      >
        <span className='grep-path'>
          <FileIcon size={12} />
          <span className='grep-file-name'>{base}</span>
          {secondary ? (
            <span className='grep-file-secondary'>{secondary}</span>
          ) : null}
        </span>
      </button>
      {file.rows && (
        <ul className='grep-match-lines'>
          {file.rows.map((row, i) => (
            <li
              key={`${row.lineNo}-${i}`}
              className={`grep-match-line grep-match-line--${row.kind}`}
              title={showLineNumbers ? `${full}:${row.lineNo}` : full}
              onClick={
                clickable
                  ? e => {
                      e.stopPropagation()
                      onOpen(full)
                    }
                  : undefined
              }
            >
              {showLineNumbers && (
                <span className='grep-match-line-no'>{row.lineNo}</span>
              )}
              <span className='grep-match-text'>{row.text}</span>
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

export default function GrepCard({ part, nested = false }) {
  const args = part.args || {}
  const result = part.result
  const isDone = part.status === 'done'
  const openFile = useWorkspaceIdeStore(s => s.openFile)

  const parsed = useMemo(
    () => fromToolUseResult(part.toolUseResult, args.path, args.offset),
    [part.toolUseResult, args.path, args.offset],
  )
  const isError =
    isDone &&
    (part.isError === true ||
      (!parsed && typeof result === 'string' && result.startsWith('Error:')))
  const page = isDone && !isError ? parsed : null
  const hasBody = isError || !!page

  const [expanded, toggleExpanded, chevron] = useToolDensityExpand(
    'explore-line',
    { isDone, isError, nested, hasBody },
  )

  const pattern = args.pattern || ''
  const displayPattern = pattern ? truncateEnd(pattern, 44) : ''
  const filterBits = []
  const shortGlob = shortGlobPattern(args.glob)
  const shortPath =
    args.path && args.path !== '.' ? shortDisplayPath(args.path) : null
  if (shortPath) filterBits.push(`in ${shortPath}`)
  if (shortGlob) filterBits.push(shortGlob)
  if (args.type) filterBits.push(`type:${args.type}`)

  const filterTooltip = [
    args.glob && `glob: ${args.glob}`,
    args.type && `type: ${args.type}`,
    args.path && args.path !== '.' && `path: ${args.path}`,
  ]
    .filter(Boolean)
    .join('\n')

  const subtitle = filterBits.length > 0 ? filterBits.join(' \u00B7 ') : null
  const emptyHint = page?.noRows && !page.notice ? 'No matches' : null

  const action = toolActionLabel('grep', {
    loading: !isDone,
    hasError: isError,
  })
  const title = isError
    ? toolErrorDetails(
        displayPattern ? `\u201C${displayPattern}\u201D` : 'grep\u2026',
        true,
      )
    : nested && displayPattern && shortPath
      ? `\u201C${displayPattern}\u201D in ${shortPath}`
      : displayPattern
        ? `\u201C${displayPattern}\u201D`
        : null

  const handleOpen = filePath => {
    if (typeof openFile !== 'function') return
    void openFile(filePath)
  }

  return (
    <ToolChrome
      variant='grep-card'
      nested={nested}
      isError={isError}
      isDone={isDone}
      expanded={expanded}
      onToggle={hasBody ? toggleExpanded : undefined}
      hasBody={hasBody}
      showChevron={chevron.showChevron}
      label={action}
      title={title}
      titlePlain
      titleTooltip={
        [pattern && `pattern: ${pattern}`, filterTooltip]
          .filter(Boolean)
          .join('\n') || undefined
      }
      subtitle={nested ? null : subtitle}
      subtitleTooltip={filterTooltip || undefined}
      meta={
        <>
          {!nested && page?.countLabel && (
            <span className='grep-count-label'>{page.countLabel}</span>
          )}
          {page?.notice && (!expanded || !page.noRows) && (
            <span className='tool-row-label'>{page.notice}</span>
          )}
        </>
      }
      duration={undefined}
      showSuccess={false}
      emptyHint={emptyHint}
      actions={
        expanded &&
        !nested &&
        isDone &&
        !isError &&
        typeof result === 'string' &&
        result.length > 0 ? (
          <CopyButton text={result} label='Copy' inline />
        ) : null
      }
    >
      {page?.files.length > 0 && (
        <ul className='grep-results'>
          {page.files.map(file => (
            <GrepFileRow
              key={file.path}
              file={file}
              showLineNumbers={args['-n'] !== false}
              showCounts={
                !!file.rows ||
                part.toolUseResult.mode === 'count' ||
                !page.notice
              }
              onOpen={handleOpen}
            />
          ))}
        </ul>
      )}

      {page?.rawContent && (
        <div className='tool-row-body'>{page.rawContent}</div>
      )}
      {page?.noRows && (
        <div className='grep-empty'>{page.notice || emptyHint}</div>
      )}

      {isError && (
        <div className='tool-row-body tool-row-body--error'>{result}</div>
      )}
    </ToolChrome>
  )
}
