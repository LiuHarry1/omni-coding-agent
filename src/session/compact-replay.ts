import { randomUUID } from 'node:crypto'
import { createToolMessage } from '../core/message-factory.js'
import type { Message, ToolResultPart } from '../core/types.js'
import { isAttachmentMessage, isRoleMessage } from '../core/types.js'
import {
  createCompactBoundaryMessage,
  getMessagesAfterCompactBoundary,
  isCompactBoundaryMessage,
} from '../core/messages/compact-boundary.js'
import { reviveBuffersInMessages } from './json-serialize.js'

type JsonlRow = Record<string, unknown>

export type MessageUuidMigration = {
  eventIndex: number
  uuid: string
}

function messageFromLine(line: JsonlRow): Message {
  const {
    type: _,
    timestamp: __,
    parentUuid: ___,
    messageType,
    messageTimestamp,
    ...stored
  } = line
  const message =
    messageType === 'system'
      ? { type: 'system', ...stored, timestamp: messageTimestamp }
      : stored
  return reviveBuffersInMessages([message as unknown as Message], {
    preserveUploads: true,
  })[0]!
}

function attachmentFromLine(line: JsonlRow): Message {
  const { timestamp, messageTimestamp, parentUuid: _, ...stored } = line
  return reviveBuffersInMessages([
    {
      ...stored,
      timestamp:
        typeof messageTimestamp === 'string'
          ? messageTimestamp
          : new Date(
              typeof timestamp === 'number' ? timestamp : Date.now(),
            ).toISOString(),
    } as unknown as Message,
  ])[0]!
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue)
  if (!value || typeof value !== 'object') return value
  const output: Record<string, unknown> = {}
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    if (key === 'uuid' || key === 'timestamp' || key === 'usage') continue
    output[key] = stableValue((value as Record<string, unknown>)[key])
  }
  return output
}

/** Stable across usage/timestamp enrichment and JSON property ordering. */
export function compactReplayFingerprint(message: Message): string {
  return JSON.stringify(stableValue(message))
}

function isCompactSummary(message: Message): boolean {
  return (
    isRoleMessage(message) &&
    message.role === 'user' &&
    (message.isCompactSummary === true ||
      (typeof message.content === 'string' &&
        message.content.startsWith(
          '[Previous conversation compacted — context continues below]',
        )))
  )
}

function findLegacyMatch(
  candidates: readonly Message[],
  snapshot: Message,
  used: Set<Message>,
): Message | undefined {
  if (snapshot.uuid) {
    const byUuid = candidates.find(
      message => !used.has(message) && message.uuid === snapshot.uuid,
    )
    if (byUuid) return byUuid
  }
  const fingerprint = compactReplayFingerprint(snapshot)
  for (let i = candidates.length - 1; i >= 0; i--) {
    const candidate = candidates[i]!
    if (
      !used.has(candidate) &&
      compactReplayFingerprint(candidate) === fingerprint
    ) {
      return candidate
    }
  }
  return undefined
}

/**
 * Convert a legacy active-snapshot checkpoint to append-only in-memory events.
 * Every role/tool snapshot entry is retained: matching originals are reused,
 * while entries missing from old JSONL are inserted immediately pre-boundary.
 */
export function replayLegacyCompaction(history: Message[], raw: unknown): void {
  if (!Array.isArray(raw)) return
  const snapshot = reviveBuffersInMessages(raw as Message[], {
    preserveUploads: true,
  })
  const summary = snapshot.find(isCompactSummary)
  if (summary && !summary.uuid) summary.uuid = randomUUID()

  const tail = snapshot.filter(
    message =>
      message !== summary &&
      !isAttachmentMessage(message) &&
      !isCompactBoundaryMessage(message),
  )
  const active = getMessagesAfterCompactBoundary(history)
  const used = new Set<Message>()
  const preserved: Message[] = []
  for (const snapshotMessage of tail) {
    let match = findLegacyMatch(active, snapshotMessage, used)
    if (!match) match = findLegacyMatch(history, snapshotMessage, used)
    if (match) {
      used.add(match)
      if (!match.uuid) match.uuid = snapshotMessage.uuid ?? randomUUID()
      preserved.push(match)
    } else {
      if (!snapshotMessage.uuid) snapshotMessage.uuid = randomUUID()
      history.push(snapshotMessage)
      preserved.push(snapshotMessage)
    }
  }

  const previous = history.at(-1)
  const boundary = createCompactBoundaryMessage(
    'auto',
    0,
    previous?.uuid,
    undefined,
    Math.max(0, active.length - tail.length),
  )
  if (summary?.uuid && preserved.length > 0) {
    boundary.compactMetadata.preservedSegment = {
      headUuid: preserved[0]!.uuid!,
      anchorUuid: summary.uuid,
      tailUuid: preserved.at(-1)!.uuid!,
      preservedUuids: preserved.map(message => message.uuid!),
    }
  }
  history.push(boundary)
  if (summary) history.push(summary)

  const seen = new Set(history.map(message => message.uuid).filter(Boolean))
  for (const attachment of snapshot.filter(isAttachmentMessage)) {
    if (!attachment.uuid) attachment.uuid = randomUUID()
    if (seen.has(attachment.uuid)) continue
    history.push(attachment)
    seen.add(attachment.uuid)
  }
}

type TranscriptLink = {
  parentUuid: string | null | undefined
  timestamp: number
  sidechain: boolean
  afterRewind: boolean
}

const PARENT_FALLBACK_WINDOW_MS = 5_000

/** Only earlier rows can be parents. Strict comparison keeps ties in file order. */
function parentByTimestamp(
  messages: readonly Message[],
  links: ReadonlyMap<Message, TranscriptLink>,
  index: number,
  child: TranscriptLink,
): number {
  if (!Number.isFinite(child.timestamp)) return -1
  let closest = -1
  let bestDelta = Infinity
  for (let i = 0; i < index; i++) {
    const candidate = links.get(messages[i]!)
    if (!candidate || candidate.sidechain !== child.sidechain) continue
    const delta = child.timestamp - candidate.timestamp
    if (delta >= 0 && delta <= PARENT_FALLBACK_WINDOW_MS && delta < bestDelta) {
      closest = i
      bestDelta = delta
    }
  }
  return closest
}

/** Walk backwards from the last surviving row. Never rewrite persisted links. */
function activeBranch(
  messages: readonly Message[],
  links: ReadonlyMap<Message, TranscriptLink>,
): Message[] {
  const indexByUuid = new Map<string, number>()
  messages.forEach((m, i) => {
    if (m.uuid) indexByUuid.set(m.uuid, i)
  })
  const chain: Message[] = []
  let index = messages.length - 1
  while (index >= 0) {
    const message = messages[index]!
    chain.push(message)
    const link = links.get(message)
    if (link?.parentUuid === null) break
    if (link?.parentUuid === undefined) {
      // Legacy rows predate parentUuid. Resume following links when available.
      index--
      continue
    }
    const parentIndex = indexByUuid.get(link.parentUuid)
    if (parentIndex === undefined || parentIndex >= index) {
      // A rewind identifies the next row's parent even after a long pause.
      // Otherwise a missing, self or forward link needs a bounded guess.
      index = link.afterRewind
        ? index - 1
        : parentByTimestamp(messages, links, index, link)
      continue
    }
    // Messages rebuilt from a legacy `compacted` row have no row of their
    // own; a link that jumps over them cannot say where they belong.
    if (
      parentIndex < index - 1 &&
      messages.slice(parentIndex + 1, index).some(m => !links.has(m))
    ) {
      index--
      continue
    }
    index = parentIndex
  }
  return chain.reverse()
}

/**
 * Shared store/UI transcript replay. Missing UUIDs are restored from
 * append-only migration rows, or assigned once and returned for persistence.
 */
export function replayTranscriptMessages(lines: readonly JsonlRow[]): {
  messages: Message[]
  migrations: MessageUuidMigration[]
  /** The last message read from a row: the parent of the next row written. */
  leafUuid: string | null
} {
  const existingMigrations = new Map<number, string>()
  for (const line of lines) {
    if (
      line.type === 'message_uuid_migrated' &&
      typeof line.eventIndex === 'number' &&
      typeof line.uuid === 'string'
    ) {
      existingMigrations.set(line.eventIndex, line.uuid)
    }
  }

  let messages: Message[] = []
  const migrations: MessageUuidMigration[] = []
  const links = new Map<Message, TranscriptLink>()
  let afterRewind = false
  let eventIndex = 0
  for (const line of lines) {
    let message: Message | undefined
    if (line.type === 'message') message = messageFromLine(line)
    else if (line.type === 'attachment') message = attachmentFromLine(line)
    else if (line.type === 'compacted') {
      replayLegacyCompaction(messages, line.messages)
      continue
    } else if (line.type === 'rewind') {
      // Prune before any recovery so even a broken link cannot revive a
      // discarded branch. Migration indices still count every original row.
      const leaf = line.leafUuid
      let keep = 0
      if (leaf !== null) {
        if (typeof leaf !== 'string') continue
        // Walk only the discarded suffix, not the whole history per rewind.
        keep = messages.length
        while (keep && messages[keep - 1]!.uuid !== leaf) keep--
        if (!keep) continue
      }
      messages.length = keep
      afterRewind = true
      continue
    } else {
      continue
    }

    if (!message.uuid) {
      const migrated = existingMigrations.get(eventIndex)
      message.uuid = migrated ?? randomUUID()
      if (!migrated) migrations.push({ eventIndex, uuid: message.uuid })
    }
    messages.push(message)
    links.set(message, {
      parentUuid:
        typeof line.parentUuid === 'string' || line.parentUuid === null
          ? line.parentUuid
          : undefined,
      timestamp:
        typeof line.timestamp === 'number'
          ? line.timestamp
          : typeof line.timestamp === 'string'
            ? Date.parse(line.timestamp)
            : NaN,
      sidechain: line.isSidechain === true,
      afterRewind,
    })
    afterRewind = false
    eventIndex++
  }
  messages = activeBranch(messages, links)
  const leafUuid = messages.at(-1)?.uuid ?? null

  const byUuid = new Map(
    messages
      .filter(message => typeof message.uuid === 'string')
      .map(message => [message.uuid!, message]),
  )
  for (const line of lines) {
    if (
      line.type !== 'turn_timing' ||
      typeof line.messageUuid !== 'string' ||
      typeof line.startTime !== 'number' ||
      typeof line.endTime !== 'number'
    ) {
      continue
    }
    const message = byUuid.get(line.messageUuid)
    if (!message || !isRoleMessage(message) || message.role !== 'user') continue
    message.turnStartTime = line.startTime
    message.turnEndTime = line.endTime
  }

  for (const line of lines) {
    if (
      line.type !== 'tool_outcome_unknown' ||
      typeof line.assistantMessageUuid !== 'string' ||
      typeof line.toolMessageUuid !== 'string' ||
      !Array.isArray(line.results)
    ) {
      continue
    }
    const assistantIndex = messages.findIndex(
      message => message.uuid === line.assistantMessageUuid,
    )
    if (assistantIndex < 0) continue
    const results = line.results.filter(
      (part): part is ToolResultPart =>
        !!part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'tool-result' &&
        typeof (part as { toolCallId?: unknown }).toolCallId === 'string',
    )
    if (results.length === 0) continue
    const next = messages[assistantIndex + 1]
    if (next && isRoleMessage(next) && next.role === 'tool') {
      const existing = new Set(
        next.content
          .filter(part => part.type === 'tool-result')
          .map(part => part.toolCallId),
      )
      next.content.push(
        ...results.filter(part => !existing.has(part.toolCallId)),
      )
    } else {
      messages.splice(
        assistantIndex + 1,
        0,
        createToolMessage(results, { uuid: line.toolMessageUuid }),
      )
    }
  }
  return { messages, migrations, leafUuid }
}
