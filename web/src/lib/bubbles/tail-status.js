import { thinkingBubbleId } from './ids.js'

const REQUEST_PHASES = new Set(['dispatching', 'preparing', 'requesting'])
const INLINE_PHASES = new Set(['tool-input', 'tool-use', 'responding'])

/**
 * null: another row owns progress; 'initial': show immediately; otherwise
 * identify the gap after a tool. Return a primitive for Zustand and keep the
 * same identity across thinking → step_start → requesting notifications.
 */
export function selectTailWait(s) {
  const { activeTurnId, turnState, bubbleOrder, bubblesById } = s
  if (
    !s.isStreaming ||
    !activeTurnId ||
    s.sessionLoading ||
    s.isAwaitingInteraction ||
    INLINE_PHASES.has(turnState)
  )
    return null

  // A real reasoning stream also uses the 'thinking' phase, but it replaces
  // the placeholder. Scheduled and resumed turns can start with just the latter.
  if (
    !REQUEST_PHASES.has(turnState) &&
    !bubblesById[thinkingBubbleId(activeTurnId)]
  ) {
    return null
  }

  let lastTool
  for (let i = bubbleOrder.length - 1; i >= 0; i--) {
    const bubble = bubblesById[bubbleOrder[i]]
    if (!bubble) continue
    if (bubble.turnId !== activeTurnId) break
    if (bubble.kind === 'tool') {
      // Parallel calls may settle out of order.
      if (bubble.status !== 'done') return null
      lastTool ??= bubble.id
    } else if (
      bubble.kind === 'error' ||
      (bubble.kind === 'reasoning' && bubble.status === 'streaming') ||
      (bubble.kind === 'assistant_text' && bubble.streaming && !lastTool)
    ) {
      return null
    }
  }
  return lastTool
    ? JSON.stringify([s.currentSessionId, activeTurnId, lastTool])
    : 'initial'
}
