/**
 * Bound the screenshots resent with every request.
 *
 * Tool-result images past the newest few are replaced with a text
 * placeholder in batches, so the request prefix stays byte-identical (and
 * cached) between prunes instead of shifting on every new screenshot. The
 * decision is a pure function of the history, so every request of a turn
 * prunes the same images.
 *
 * A byte budget covers endpoints that cap the request body regardless of
 * image count: copilot-api answers 413 somewhere between 4.2MB and 5MB.
 */
import type { RoleMessage, ToolResultOutputContentPart } from '../types.js'

export const KEEP_RECENT_TOOL_IMAGES = 3
export const TOOL_IMAGE_PRUNE_BATCH = 10
/** Base64 characters across all kept tool-result images. */
export const TOOL_IMAGE_BASE64_BUDGET = 3_500_000
/** Budget pruning rounds up to this many images to limit cache misses. */
const BUDGET_PRUNE_STEP = 5

export const PRUNED_TOOL_IMAGE_TEXT =
  '[Older screenshot removed to save context]'

/**
 * How many of the oldest images to drop, given each image's base64 length
 * in history order. The newest image is always kept.
 */
export function countToolImagesToPrune(sizes: number[]): number {
  const total = sizes.length
  const overKeep = total - KEEP_RECENT_TOOL_IMAGES
  let prune =
    overKeep >= TOOL_IMAGE_PRUNE_BATCH
      ? Math.floor(overKeep / TOOL_IMAGE_PRUNE_BATCH) * TOOL_IMAGE_PRUNE_BATCH
      : 0

  let kept = sizes.slice(prune).reduce((sum, n) => sum + n, 0)
  if (kept <= TOOL_IMAGE_BASE64_BUDGET) return prune

  let needed = prune
  while (needed < total - 1 && kept > TOOL_IMAGE_BASE64_BUDGET) {
    kept -= sizes[needed]!
    needed++
  }
  prune = Math.ceil(needed / BUDGET_PRUNE_STEP) * BUDGET_PRUNE_STEP
  return Math.min(prune, total - 1)
}

function isImagePart(
  part: ToolResultOutputContentPart,
): part is Extract<ToolResultOutputContentPart, { type: 'image-data' }> {
  return part.type === 'image-data'
}

export function pruneToolResultImages(messages: RoleMessage[]): RoleMessage[] {
  const sizes: number[] = []
  for (const m of messages) {
    if (m.role !== 'tool') continue
    for (const p of m.content) {
      if (p.type !== 'tool-result' || p.output?.type !== 'content') continue
      for (const part of p.output.value) {
        if (isImagePart(part)) sizes.push(part.data.length)
      }
    }
  }

  const prune = countToolImagesToPrune(sizes)
  if (prune === 0) return messages

  let seen = 0
  return messages.map(m => {
    if (m.role !== 'tool' || seen >= prune) return m
    let changed = false
    const content = m.content.map(p => {
      if (p.type !== 'tool-result' || p.output?.type !== 'content') return p
      if (!p.output.value.some(isImagePart)) return p
      const value = p.output.value.map(part => {
        if (!isImagePart(part) || seen >= prune) return part
        seen++
        changed = true
        return { type: 'text' as const, text: PRUNED_TOOL_IMAGE_TEXT }
      })
      return { ...p, output: { type: 'content' as const, value } }
    })
    return changed ? { ...m, content } : m
  })
}
