/**
 * Announce deferred tools through `deferred_tools_delta` attachments
 * (system-reminder) instead of the ToolSearch description, as Claude Code
 * does — the ToolSearch schema stays stable as tools load or MCP servers
 * come and go, so the prompt cache survives.
 */
import { TOOL_SEARCH_TOOL_NAME } from '../../constants/tool_names.js'
import { getMessagesAfterCompactBoundary } from '../../core/messages/compact-boundary.js'
import type { Message, ToolUseContext } from '../../core/types.js'
import { isAttachmentMessage } from '../../core/types.js'
import type { DeferredToolsDeltaAttachment } from '../../utils/attachments/types.js'

/** Names announced in the active view; compaction drops earlier ones. */
function reconstructAnnouncedDeferredTools(
  messages: readonly Message[] | undefined,
): Set<string> {
  const announced = new Set<string>()
  for (const msg of getMessagesAfterCompactBoundary(messages ?? [])) {
    if (!isAttachmentMessage(msg)) continue
    if (msg.attachment.type !== 'deferred_tools_delta') continue
    for (const n of msg.attachment.addedNames) announced.add(n)
    for (const n of msg.attachment.removedNames) announced.delete(n)
  }
  return announced
}

/**
 * Diff the deferred pool against what the conversation has announced.
 * A name that was announced and has since been loaded is not reported as
 * removed: it is callable directly, so "no longer available" would be wrong.
 */
export function getDeferredToolsDelta(
  deferredNames: readonly string[],
  loadedNames: readonly string[],
  messages: readonly Message[] | undefined,
): DeferredToolsDeltaAttachment | null {
  const announced = reconstructAnnouncedDeferredTools(messages)
  const deferred = new Set(deferredNames)
  const loaded = new Set(loadedNames)

  const added = [...deferred].filter(n => !announced.has(n)).sort()
  const removed = [...announced]
    .filter(n => !deferred.has(n) && !loaded.has(n))
    .sort()
  if (added.length === 0 && removed.length === 0) return null

  return {
    type: 'deferred_tools_delta',
    addedNames: added,
    addedLines: added,
    removedNames: removed,
  }
}

export function getDeferredToolsDeltaAttachments(
  toolUseContext: ToolUseContext,
  messages: readonly Message[] | undefined,
): DeferredToolsDeltaAttachment[] {
  const loadedNames = Object.keys(toolUseContext.options.tools)
  // The reminder says "available via ToolSearch"; without it, say nothing.
  if (!loadedNames.includes(TOOL_SEARCH_TOOL_NAME)) return []
  const delta = getDeferredToolsDelta(
    toolUseContext.deferredToolNames ?? [],
    loadedNames,
    messages,
  )
  return delta ? [delta] : []
}
