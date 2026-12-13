/**
 * Per-session auto-memory runtime state (cursor + throttle).
 */

export type AutoMemoryRuntimeState = {
  /** Last message covered by an extraction or a deliberate skip. */
  lastAutoMemoryMessageUuid?: string
  /** A throttled turn remains past the cursor; don't count its prose twice. */
  lastCountedProseUuid?: string
  /** Eligible turn-ends since the last cursor advance. */
  turnsSinceExtract: number
}

const bySession = new Map<string, AutoMemoryRuntimeState>()

function emptyState(): AutoMemoryRuntimeState {
  return { turnsSinceExtract: 0 }
}

export function getAutoMemoryState(sessionId: string): AutoMemoryRuntimeState {
  let s = bySession.get(sessionId)
  if (!s) {
    s = emptyState()
    bySession.set(sessionId, s)
  }
  return s
}

export function resetAutoMemoryState(sessionId: string): void {
  bySession.set(sessionId, emptyState())
}

/** Test helper. */
export function clearAllAutoMemoryState(): void {
  bySession.clear()
}
