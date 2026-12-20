/**
 * Select relevant topic memory files for a user query.
 */
import type { IProvider } from '../llm/types.js'
import { FILE_READ_TOOL_NAME } from '../../constants/tool_names.js'
import { memoryHeader } from './memoryAge.js'
import {
  formatMemoryManifest,
  listMemoryFiles,
  readFileCapped,
  scanMemoryFiles,
  type MemoryFileMeta,
} from './scan.js'
import { selectedMemoriesJsonSchema, sideQueryJson } from './sideQuery.js'
import {
  createMemorySelector,
  type MemoryDirectoryState,
  type MemorySelector,
  type SelectorMessage,
} from './state.js'

export type RelevantMemory = {
  path: string
  mtimeMs: number
}

export type FastRelevantMemory = RelevantMemory & {
  score: number
}

export type FastRelevantResult = {
  matches: FastRelevantMemory[]
  strong: boolean
}

export type SurfacedMemory = {
  path: string
  content: string
  mtimeMs: number
  header: string
  limit?: number
}

export const MAX_MEMORY_LINES = 200
export const MAX_MEMORY_BYTES = 4096
export const MAX_SESSION_BYTES = 60 * 1024
const MAX_FAST_MEMORIES = 3
const FAST_STRONG_SCORE = 0.82
const FAST_MIN_MARGIN = 0.12
const FAST_SEGMENTER = new Intl.Segmenter(undefined, { granularity: 'word' })

const FAST_STOP_WORDS = new Set([
  'about',
  'and',
  'for',
  'from',
  'memory',
  'please',
  'that',
  'the',
  'this',
  'what',
  'with',
  '之前',
  '什么',
  '记忆',
  '这个',
  '那个',
])

function normalizeFastText(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase()
    .replace(/\\/g, '/')
    .replace(/[^\p{L}\p{N}_./:-]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function fastTokens(value: string): string[] {
  const normalized = normalizeFastText(value)
  if (!normalized) return []
  const out = new Set<string>()
  for (const part of FAST_SEGMENTER.segment(normalized)) {
    if (!part.isWordLike) continue
    const token = part.segment.trim()
    if (
      [...token].length < 2 ||
      FAST_STOP_WORDS.has(token) ||
      /^\d+$/u.test(token)
    ) {
      continue
    }
    out.add(token)
  }
  return [...out]
}

function includesPhrase(haystack: string, needle: string): boolean {
  if ([...needle].length < 3) return false
  if (
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      needle,
    )
  ) {
    return haystack.includes(needle)
  }
  return (
    haystack === needle ||
    haystack.startsWith(`${needle} `) ||
    haystack.endsWith(` ${needle}`) ||
    haystack.includes(` ${needle} `)
  )
}

function overlapCount(
  left: readonly string[],
  right: readonly string[],
): number {
  const rightSet = new Set(right)
  return left.reduce((count, token) => count + Number(rightSet.has(token)), 0)
}

function scoreFastMemory(
  query: string,
  queryTokens: readonly string[],
  memory: MemoryFileMeta,
): { score: number; exact: boolean } {
  const normalizedQuery = normalizeFastText(query)
  const normalizedFilename = normalizeFastText(memory.filename)
  const basename = normalizedFilename.split('/').at(-1) ?? normalizedFilename
  const stem = basename.replace(/\.md$/u, '')
  const normalizedName = normalizeFastText(memory.name ?? '')

  if (
    includesPhrase(normalizedQuery, normalizedFilename) ||
    includesPhrase(normalizedQuery, basename) ||
    includesPhrase(normalizedQuery, stem) ||
    includesPhrase(normalizedQuery, normalizedName)
  ) {
    return { score: 1, exact: true }
  }

  const identityTokens = fastTokens(`${memory.filename} ${memory.name ?? ''}`)
  const descriptionTokens = fastTokens(memory.description ?? '')
  const identityOverlap = overlapCount(queryTokens, identityTokens)
  const descriptionOverlap = overlapCount(queryTokens, descriptionTokens)
  const queryTokenCount = Math.max(1, queryTokens.length)

  // Metadata overlap is intentionally conservative: descriptions rank a
  // candidate, but only two or more independent signals can become strong.
  const identityCoverage = identityOverlap / queryTokenCount
  const descriptionCoverage = descriptionOverlap / queryTokenCount
  const score = Math.min(
    0.9,
    identityCoverage * 0.62 +
      descriptionCoverage * 0.28 +
      Math.min(0.1, (identityOverlap + descriptionOverlap) * 0.025),
  )
  return { score, exact: false }
}

/** Keep the prompt prefix stable for additions and edits, but not missing names. */
function directoryState(selector: MemorySelector, dir: string) {
  const cached = selector.stateByDir.get(dir)
  let filenames: Set<string> | undefined
  if (cached) {
    try {
      const names = listMemoryFiles(dir)
      if (cached.memories.every(m => names.has(m.filename))) return cached
      filenames = names
    } catch {
      // Retry with a best-effort scan, never trust an unverified manifest.
    }
    selector.stateByDir.delete(dir)
  }
  const memories = scanMemoryFiles(dir, { headerOnly: true, filenames })
  // Do not freeze an empty directory before the first memory is written.
  if (!memories.length) return
  const messages: SelectorMessage[] = [
    {
      role: 'user',
      content: `Available memories:\n${formatMemoryManifest(memories)}`,
    },
  ]
  const state = {
    memories,
    byFilename: new Map(memories.map(m => [m.filename, m])),
    messages,
  }
  selector.stateByDir.set(dir, state)
  return state
}

/**
 * Deterministic metadata-only lane. It never reads memory bodies and only
 * reports a strong hit for an exact identity phrase or a uniquely leading
 * high-confidence metadata match.
 */
export function findFastRelevantMemories(
  query: string,
  memoryDir: string,
  alreadySurfaced: ReadonlySet<string> = new Set(),
  selector = createMemorySelector(),
): FastRelevantResult {
  const state = directoryState(selector, memoryDir)
  if (!state) return { matches: [], strong: false }
  const queryTokens = fastTokens(query)
  const ranked = state.memories
    .filter(memory => !alreadySurfaced.has(memory.filePath))
    .map(memory => ({
      memory,
      ...scoreFastMemory(query, queryTokens, memory),
    }))
    .filter(candidate => candidate.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.memory.mtimeMs - left.memory.mtimeMs ||
        left.memory.filename.localeCompare(right.memory.filename),
    )

  const exact = ranked.filter(candidate => candidate.exact)
  if (exact.length > 0) {
    return {
      matches: exact.slice(0, MAX_FAST_MEMORIES).map(candidate => ({
        path: candidate.memory.filePath,
        mtimeMs: candidate.memory.mtimeMs,
        score: candidate.score,
      })),
      strong: true,
    }
  }

  const first = ranked[0]
  const second = ranked[1]
  const uniquelyStrong =
    first != null &&
    first.score >= FAST_STRONG_SCORE &&
    (second == null || first.score - second.score >= FAST_MIN_MARGIN)
  if (!uniquelyStrong || !first) return { matches: [], strong: false }
  return {
    matches: [
      {
        path: first.memory.filePath,
        mtimeMs: first.memory.mtimeMs,
        score: first.score,
      },
    ],
    strong: true,
  }
}

const SELECT_MEMORIES_SYSTEM_PROMPT = `You are selecting memories that will be useful to the coding agent as it processes a user's query. The first message lists the available memory files with their filenames and descriptions. Subsequent user messages each contain one query.

Return a list of filenames for the memories that will clearly be useful as the agent processes the user's query (up to 5). Only include memories that you are certain will be helpful based on their name and description.
- Return only the exact relative filename, including any subdirectory and .md extension. Omit the list marker, type tag, timestamp and description. For example, for "[project] docs/login.md" return "docs/login.md".
- If you are unsure if a memory will be useful in processing the user's query, then do not include it in your list. Be selective and discerning.
- If there are no memories in the list that would clearly be useful, feel free to return an empty list.
- Be conservative with user profiles and project overviews. Match the subject of the query, not incidental keyword overlap.
- Do not re-select memories you already returned for an earlier query in this conversation.
`

export type SelectRelevantFn = (
  query: string,
  memories: MemoryFileMeta[],
  signal?: AbortSignal,
) => Promise<string[]>

export type FindRelevantOpts = {
  provider: IProvider
  modelId: string
  selector?: MemorySelector
  signal?: AbortSignal
  /** Reuse the fast lane's validated manifest and defer history until consumption. */
  prefetch?: {
    state: MemoryDirectoryState
    pendingHistory: Array<() => void>
  }
  /** Injected selector for tests. */
  selectFn?: SelectRelevantFn
}

/** Some models copy the manifest's type tag. A literal filename wins. */
function resolveSelection(
  name: string,
  byFilename: ReadonlyMap<string, MemoryFileMeta>,
): MemoryFileMeta | undefined {
  const exact = byFilename.get(name)
  if (exact) return exact
  const tagged = /^\[([a-z]+)\]\s+(.+)$/.exec(name)
  if (!tagged) return undefined
  const memory = byFilename.get(tagged[2]!)
  return memory?.type === tagged[1] ? memory : undefined
}

/**
 * Find up to 5 relevant topic files. Excludes MEMORY.md (via scan).
 * Filter after selection so the manifest stays byte-identical across turns.
 */
export async function findRelevantMemories(
  query: string,
  memoryDir: string,
  opts: FindRelevantOpts,
  alreadySurfaced: ReadonlySet<string> = new Set(),
): Promise<RelevantMemory[]> {
  if (opts.signal?.aborted) return []
  const selector = opts.selector ?? createMemorySelector()
  const state = opts.prefetch?.state ?? directoryState(selector, memoryDir)
  if (
    !state ||
    selector.stateByDir.get(memoryDir) !== state ||
    state.memories.every(m => alreadySurfaced.has(m.filePath))
  )
    return []
  const prompt: SelectorMessage = {
    role: 'user',
    content: `Select memories relevant to:\n${query}`,
  }
  const selected = opts.selectFn
    ? await opts.selectFn(query, state.memories, opts.signal)
    : (
        await sideQueryJson({
          provider: opts.provider,
          modelId: opts.modelId,
          system: SELECT_MEMORIES_SYSTEM_PROMPT,
          messages: [...state.messages, prompt],
          schema: selectedMemoriesJsonSchema,
          maxOutputTokens: 256,
          signal: opts.signal,
        })
      )?.selected_memories
  if (
    opts.signal?.aborted ||
    selector.stateByDir.get(memoryDir) !== state ||
    !Array.isArray(selected) ||
    !selected.every(name => typeof name === 'string')
  )
    return []

  // Normalize before deduplication and replay so the next query sees filenames
  // rather than learning to copy a previous response's type tags.
  const matches = new Set<MemoryFileMeta>()
  for (const name of selected) {
    const memory = resolveSelection(name, state.byFilename)
    if (memory && !alreadySurfaced.has(memory.filePath)) matches.add(memory)
    if (matches.size === 5) break
  }
  const memories = [...matches]
  const answer: SelectorMessage = {
    role: 'assistant',
    content: JSON.stringify({
      selected_memories: memories.map(m => m.filename),
    }),
  }
  const commit = () => {
    if (opts.signal?.aborted || selector.stateByDir.get(memoryDir) !== state)
      return
    state.messages.push(prompt, answer)
  }
  if (opts.prefetch) opts.prefetch.pendingHistory.push(commit)
  else commit()
  return memories.map(m => ({ path: m.filePath, mtimeMs: m.mtimeMs }))
}

export function readMemoriesForSurfacingSync(
  selected: ReadonlyArray<{ path: string; mtimeMs: number }>,
  signal?: AbortSignal,
): SurfacedMemory[] {
  const results: Array<SurfacedMemory | null> = selected.map(
    ({ path: filePath, mtimeMs }) => {
      if (signal?.aborted) return null
      try {
        const result = readFileCapped(
          filePath,
          MAX_MEMORY_LINES,
          MAX_MEMORY_BYTES,
        )
        const truncated =
          result.truncatedByLines ||
          result.truncatedByBytes ||
          result.totalLines > MAX_MEMORY_LINES
        const content = truncated
          ? result.content +
            `\n\n> This memory file was truncated (${result.truncatedByBytes ? `${MAX_MEMORY_BYTES} byte limit` : `first ${MAX_MEMORY_LINES} lines`}). Use the ${FILE_READ_TOOL_NAME} tool to view the complete file at: ${filePath}`
          : result.content
        const surfaced: SurfacedMemory = {
          path: filePath,
          content,
          mtimeMs: result.mtimeMs || mtimeMs,
          header: memoryHeader(filePath, result.mtimeMs || mtimeMs),
        }
        if (truncated) surfaced.limit = result.lineCount
        return surfaced
      } catch {
        return null
      }
    },
  )
  return results.filter((r): r is SurfacedMemory => r !== null)
}

export async function readMemoriesForSurfacing(
  selected: ReadonlyArray<{ path: string; mtimeMs: number }>,
  signal?: AbortSignal,
): Promise<SurfacedMemory[]> {
  return readMemoriesForSurfacingSync(selected, signal)
}
