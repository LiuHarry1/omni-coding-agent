/**
 * Dual-channel helpers for tool cards.
 *
 * Channels:
 *   - args / livePreview / liveOutput — running
 *   - toolUseResult (TUR) — done success body (prefer this)
 *   - result — model text; errors / fallback only
 */

/** @param {{ toolUseResult?: unknown }} part */
export function getTur(part) {
  const tur = part?.toolUseResult
  if (tur && typeof tur === 'object') return tur
  return null
}
