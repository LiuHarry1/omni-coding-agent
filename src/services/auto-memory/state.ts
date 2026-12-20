/**
 * Per-session auto-memory runtime state. Never part of the main transcript.
 */
import type { MemoryFileMeta } from './scan.js'

export type SelectorMessage = { role: 'user' | 'assistant'; content: string }

export type MemoryDirectoryState = {
  memories: MemoryFileMeta[]
  byFilename: Map<string, MemoryFileMeta>
  messages: SelectorMessage[]
}

export type MemorySelector = {
  stateByDir: Map<string, MemoryDirectoryState>
}

export function createMemorySelector(): MemorySelector {
  return { stateByDir: new Map() }
}

export type AutoMemoryRuntimeState = {
  selector: MemorySelector
  /** Last message covered by an extraction or a deliberate skip. */
  lastAutoMemoryMessageUuid?: string
  /** A throttled turn remains past the cursor; don't count its prose twice. */
  lastCountedProseUuid?: string
  /** Eligible turn-ends since the last cursor advance. */
  turnsSinceExtract: number
}

const bySession = new Map<string, AutoMemoryRuntimeState>()

function emptyState(): AutoMemoryRuntimeState {
  return { turnsSinceExtract: 0, selector: createMemorySelector() }
}

export function getAutoMemoryState(sessionId: string): AutoMemoryRuntimeState {
  let s = bySession.get(sessionId)
  if (!s) {
    s = emptyState()
    bySession.set(sessionId, s)
  }
  return s
}

/** Detach in-flight lookups without changing the extraction cursor or throttle. */
export function resetMemorySelector(sessionId: string): void {
  const state = bySession.get(sessionId)
  if (state) state.selector.stateByDir = new Map()
}

export function resetAutoMemoryState(sessionId: string): void {
  resetMemorySelector(sessionId)
  bySession.delete(sessionId)
}

/** Test helper. */
export function clearAllAutoMemoryState(): void {
  for (const id of bySession.keys()) resetMemorySelector(id)
  bySession.clear()
}
