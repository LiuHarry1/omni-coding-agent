/**
 * Session readFileState helpers — Read dedup + Edit/Write bookkeeping.
 *
 * Dedup only applies to entries with `offset !== undefined` (came from Read).
 * Edit/Write set offset/limit to undefined so they never false-stub against
 * pre-edit Read content.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'fs'
import { isBinaryContent } from '../../constants/files.js'
import type { ToolContext } from '../../core/types.js'
import type { ReadFileState, ReadFileStateEntry } from './types.js'
import { FILE_UNCHANGED_STUB } from './boundary-reminders.js'
import { contentHash, FILE_CHANGED } from './file-version.js'

export { FILE_UNCHANGED_STUB }

/**
 * Fork-local map installed by `runForkedAgent`.
 *
 * Side-path forks (Auto Memory / Session Memory extract, full compact) reuse
 * the parent's bound tool instances, and a tool's `execute` closed over the
 * ToolContext it was created with — so its reads would otherwise land in the
 * main session map. Anything in that map is treated as already-in-context by
 * Auto Memory prefetch, which silently kills later recall.
 *
 * Routing every file tool through `activeReadFileState` gives a fork its own
 * clone without rebuilding the tool set, and leaves the session map untouched
 * even while the main loop runs concurrently (extracts are not awaited).
 */
const forkedReadFileState = new AsyncLocalStorage<ReadFileState>()

/** Run `fn` with file tools reading/writing `state` instead of the session map. */
export function runWithForkedReadFileState<T>(
  state: ReadFileState,
  fn: () => Promise<T>,
): Promise<T> {
  return forkedReadFileState.run(state, fn)
}

/** The fork-local map when inside a fork scope, else the session map. */
export function activeReadFileState(
  sessionState: ReadFileState | undefined,
): ReadFileState | undefined {
  return forkedReadFileState.getStore() ?? sessionState
}

export function toolFileState(context: ToolContext): ReadFileState {
  const owner = context.session ?? context
  return (
    activeReadFileState(owner.readFileState) ??
    (owner.readFileState = new Map())
  )
}

export function isFullFileRead(entry: ReadFileStateEntry): boolean {
  const offset = entry.offset ?? 1
  return (
    !entry.isPartialView &&
    !entry.contentNotInModelContext &&
    (offset === 0 || offset === 1) &&
    entry.limit === undefined
  )
}

/** Edit compares logical text; Write and the final disk check use raw bytes. */
export function sameFileText(a: string, b: string): boolean {
  return a === b || a.replaceAll('\r\n', '\n') === b.replaceAll('\r\n', '\n')
}

export function hasEditBase(
  entry: ReadFileStateEntry | undefined,
  environmentId?: string,
): entry is ReadFileStateEntry {
  return (
    !!entry?.contentHash &&
    entry.environmentId === environmentId &&
    !entry.contentNotInModelContext &&
    !entry.isPartialView
  )
}

export const EDIT_READ_REQUIRED =
  'Error: Read the file before modifying it. A change notification, truncated attachment or automatic excerpt is not a Read. Read the target range with offset and limit or read the entire file.'

/** Only a full Read can establish that a newer mtime was just a touch. */
export function editConflict(
  state: ReadFileState,
  file: string,
  current: string,
  environmentId?: string,
): string | undefined {
  const entry = state.get(file)
  if (!hasEditBase(entry, environmentId)) return EDIT_READ_REQUIRED
  // Stat after reading the text. A worker provides the full text but no mtime.
  if (environmentId === undefined) {
    if (Math.floor(fs.statSync(file).mtimeMs) <= entry.timestamp) return
    if (!isFullFileRead(entry)) return `Error: ${FILE_CHANGED}`
  }
  if (contentHash(current) === entry.contentHash) return
  if (environmentId === undefined && sameFileText(entry.content, current))
    return
  return `Error: ${FILE_CHANGED}`
}

/** Normalize Read offset for cache keys (1-based; undefined → 1). */
export function normalizeReadOffset(offset?: number): number {
  if (offset == null) return 1
  return offset
}

export function rangeEquals(
  entry: ReadFileStateEntry,
  offset: number | undefined,
  limit: number | undefined,
): boolean {
  if (entry.offset === undefined) return false
  return entry.offset === normalizeReadOffset(offset) && entry.limit === limit
}

/**
 * If same path+range was Read and mtime matches, return true (caller should stub).
 */
export function shouldDedupRead(
  readFileState: ReadFileState | undefined,
  absPath: string,
  offset: number | undefined,
  limit: number | undefined,
): boolean {
  if (!readFileState) return false
  const existing = readFileState.get(absPath)
  if (
    !existing ||
    existing.isPartialView ||
    existing.contentNotInModelContext ||
    existing.environmentId ||
    existing.offset === undefined
  )
    return false
  if (!rangeEquals(existing, offset, limit)) return false
  try {
    const mtimeMs = Math.floor(fs.statSync(absPath).mtimeMs)
    return mtimeMs === existing.timestamp
  } catch {
    return false
  }
}

/** Record a successful text Read (enables later dedup). */
export function recordReadInState(
  readFileState: ReadFileState | undefined,
  absPath: string,
  content: string,
  offset: number | undefined,
  limit: number | undefined,
  mtimeMs?: number,
  snapshot?: {
    environmentId?: string
    text?: string
    contentHash?: string
    isPartialView?: boolean
  },
): void {
  if (!readFileState) return
  let ts = mtimeMs
  if (ts === undefined) {
    try {
      ts = fs.statSync(absPath).mtimeMs
    } catch {
      return
    }
  }
  const entry: ReadFileStateEntry = {
    content,
    // No usable edit or compaction snapshot for an automatic excerpt.
    ...(snapshot?.isPartialView
      ? { isPartialView: true }
      : {
          contentHash:
            snapshot?.contentHash ?? contentHash(snapshot?.text ?? content),
        }),
    environmentId: snapshot?.environmentId,
    timestamp: Math.floor(ts),
    offset: normalizeReadOffset(offset),
    limit,
  }
  if (!isFullFileRead(entry) && readFileState.get(absPath)?.needsReadForWrite) {
    entry.needsReadForWrite = true
  }
  readFileState.set(absPath, entry)
}

/**
 * After Edit/Write: refresh mtime snapshot but clear offset/limit so Read
 * dedup will not point at pre-edit content. Bind the optional post-hook
 * refresh to the exact local write, including the fork's map and resolved path.
 */
export function recordWriteInState(
  readFileState: ReadFileState | undefined,
  absPath: string,
  content = '',
  environmentId?: string,
  contentNotInModelContext = false,
): (() => string | undefined) | undefined {
  if (!readFileState) return
  try {
    const mtimeMs = environmentId ? 0 : Math.floor(fs.statSync(absPath).mtimeMs)
    const written: ReadFileStateEntry = {
      content,
      contentHash: contentHash(content),
      environmentId,
      ...(contentNotInModelContext && { contentNotInModelContext: true }),
      timestamp: mtimeMs,
      // offset/limit intentionally omitted — not eligible for Read dedup
    }
    // An intervening targeted Edit is not a full Read either.
    const previous = readFileState.get(absPath)
    if (previous && (previous.needsReadForWrite || !isFullFileRead(previous)))
      written.needsReadForWrite = true
    readFileState.set(absPath, written)
    if (!environmentId)
      return () => refreshAfterHook(readFileState, absPath, written)
  } catch {
    readFileState.delete(absPath)
  }
}

function refreshAfterHook(
  state: ReadFileState,
  file: string,
  written: ReadFileStateEntry,
): string | undefined {
  if (state.get(file) !== written) return
  try {
    const stat = fs.lstatSync(file)
    if (!stat.isFile()) return
    // A fast formatter may finish in the same millisecond as the tool.
    const bytes = fs.readFileSync(file)
    if (isBinaryContent(bytes)) return
    const timestamp = Math.floor(stat.mtimeMs)
    const hash = contentHash(bytes)
    if (hash === written.contentHash) {
      if (timestamp !== written.timestamp)
        state.set(file, { ...written, timestamp })
      return
    }
    // A hook and an editor can write concurrently. Use the new snapshot for
    // targeted edits but never grant an unseen whole-file overwrite.
    state.set(file, {
      content: bytes.toString('utf8'),
      contentHash: hash,
      timestamp,
      ...(written.contentNotInModelContext && {
        contentNotInModelContext: true,
      }),
      needsReadForWrite: true,
    })
    return `${file} changed during PostToolUse (possibly a formatter). The Edit snapshot was refreshed. Read the file before editing a reformatted region or overwriting it with Write.`
  } catch {
    // A missing or unreadable file must not turn a successful write into a failure.
    return
  }
}

/** Drop cache entries for absolute paths (e.g. after microcompact cleared those Reads). */
export function invalidateReadPaths(
  readFileState: ReadFileState | undefined,
  absPaths: Iterable<string>,
): number {
  if (!readFileState) return 0
  let n = 0
  for (const p of absPaths) {
    if (readFileState.delete(p)) n++
  }
  return n
}

export function clearReadFileState(
  readFileState: ReadFileState | undefined,
): void {
  readFileState?.clear()
}
