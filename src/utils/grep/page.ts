import { stat } from 'node:fs/promises'
import { displayPathFromCwd } from '../workspace/path.js'
import { grepContext, MAX_COLUMNS } from './args.js'
import {
  DEFAULT_HEAD_LIMIT,
  type GrepArgs,
  type GrepFileHit,
  type GrepOutput,
  type GrepRequest,
  type GrepRow,
  type GrepScan,
} from './types.js'

function byPath(a: { path: string }, b: { path: string }) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0
}

async function newestFirst(files: GrepFileHit[], signal: AbortSignal) {
  const mtime = new Map<string, number>()
  // Avoid queuing hundreds of thousands of stat calls at once.
  for (let i = 0; i < files.length; i += 128) {
    signal.throwIfAborted()
    await Promise.all(
      files.slice(i, i + 128).map(async ({ path }) => {
        const info = await stat(path).catch(() => undefined)
        mtime.set(path, info?.mtimeMs ?? 0)
      }),
    )
  }
  files.sort((a, b) => mtime.get(b.path)! - mtime.get(a.path)! || byPath(a, b))
}

function page<T>(
  items: T[],
  { offset = 0, head_limit = DEFAULT_HEAD_LIMIT }: GrepArgs,
) {
  const end = head_limit ? offset + head_limit : items.length
  return {
    entries: items.slice(offset, end),
    pagination: {
      ...(end < items.length && { appliedLimit: head_limit }),
      ...(offset && { appliedOffset: offset }),
    },
  }
}

function contentPage(
  { cwd, args }: GrepRequest,
  scan: GrepScan,
  directory: boolean,
): GrepOutput {
  const { before, after } = grepContext(args)
  const lines: (GrepRow | null)[] = []
  let previous: GrepRow | undefined
  let totalFiles = 0
  for (const row of scan.rows.sort(byPath)) {
    const newFile = previous?.path !== row.path
    if (newFile) totalFiles++
    if (
      (before || after) &&
      previous &&
      (newFile || row.lineNo > previous.lineNo + 1)
    ) {
      lines.push(null) // rg's "--" group separator is also a display line
    }
    lines.push(row)
    previous = row
  }
  const { entries, pagination } = page(lines, args)
  const rows: GrepRow[] = []
  const hits = new Map<string, number>()
  let numMatches = 0
  const content = entries
    .map(row => {
      if (!row) return '--'
      const path = displayPathFromCwd(cwd, row.path)
      const match = row.kind === 'match'
      const text =
        Buffer.byteLength(row.text) > MAX_COLUMNS
          ? `[Omitted long ${match ? 'matching' : 'context'} line]`
          : row.text
      rows.push({ ...row, path, text })
      if (match) numMatches++
      hits.set(path, (hits.get(path) ?? 0) + Number(match))
      const sep = match ? ':' : '-'
      const prefix = directory ? path + sep : ''
      return prefix + (args['-n'] === false ? '' : row.lineNo + sep) + text
    })
    .join('\n')
  return {
    mode: 'content',
    rows,
    content: entries.length
      ? content
      : lines.length
        ? 'No entries at this offset'
        : 'No matches found',
    numMatches,
    numLines: entries.length,
    totalLines: lines.length,
    numFiles: hits.size,
    totalFiles,
    files: Array.from(hits, ([path, matchCount]) => ({ path, matchCount })),
    filenames: [...hits.keys()],
    ...pagination,
  }
}

export async function grepPage(
  request: GrepRequest,
  scan: GrepScan,
  directory: boolean,
  signal: AbortSignal,
): Promise<GrepOutput> {
  const { args, cwd } = request
  const mode = args.output_mode ?? 'files_with_matches'
  const { files: all, rows: _rows, ...status } = scan
  if (mode === 'content')
    return { ...contentPage(request, scan, directory), ...status }
  if (mode === 'count') all.sort(byPath)
  else await newestFirst(all, signal)
  const { entries, pagination } = page(all, args)
  const files = entries.map(hit => ({
    ...hit,
    path: displayPathFromCwd(cwd, hit.path),
  }))
  const base = {
    files,
    filenames: files.map(f => f.path),
    totalFiles: all.length,
    ...pagination,
    ...status,
  }
  if (mode === 'files_with_matches')
    return { mode, ...base, numFiles: files.length }
  return {
    mode,
    ...base,
    numMatches: all.reduce((total, hit) => total + hit.matchCount, 0),
    numFiles: all.length,
    content:
      files.map(f => `${f.path}:${f.matchCount}`).join('\n') ||
      (all.length ? 'No entries at this offset' : 'No matches found'),
  }
}
