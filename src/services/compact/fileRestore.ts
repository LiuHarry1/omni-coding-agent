/**
 * Restore recent file contents automatically, or just paths after /compact.
 */
import { isUtf8 } from 'node:buffer'
import * as fs from 'fs'
import * as path from 'path'
import type { Message } from '../../core/types.js'
import { isRoleMessage } from '../../core/types.js'
import { isBinaryContent } from '../../constants/files.js'
import {
  EDIT_FILE_TOOL_NAME,
  FILE_READ_TOOL_NAME,
  WRITE_FILE_TOOL_NAME,
} from '../../constants/tool_names.js'
import { isFileUnchangedStub } from '../../utils/read/boundary-reminders.js'
import { recordReadInState } from '../../utils/read/read-file-state.js'
import type { ReadFileState } from '../../utils/read/types.js'
import { toolResultOutputToText } from '../../utils/tool-result-content.js'

export type FileRestoreBudget = {
  maxFiles: number
  maxTokensPerFile: number
  totalBudget: number
}

export type FileRestoreConfig = FileRestoreBudget & {
  /** A tool-call path alone does not establish a successful local read. */
  localPaths?: ReadonlySet<string>
  /** Previously mentioned local paths without a complete Read snapshot. */
  references?: ReadonlySet<string>
  /** Staged for this summary only, never the live session map. */
  restoredReads?: ReadFileState
}

function* recentFilePaths(
  messages: readonly Message[],
  includeChanges: boolean,
  skipIds?: ReadonlySet<string>,
) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!isRoleMessage(m) || m.role !== 'assistant') continue
    for (const part of m.content) {
      if (part.type !== 'tool-call' || skipIds?.has(part.toolCallId)) continue
      const changed =
        part.toolName === EDIT_FILE_TOOL_NAME ||
        part.toolName === WRITE_FILE_TOOL_NAME
      if (part.toolName !== FILE_READ_TOOL_NAME && !(includeChanges && changed))
        continue
      const input = part.input as Record<string, unknown> | undefined
      const filePath = input?.file_path ?? input?.path
      if (typeof filePath === 'string' && filePath) yield filePath
    }
  }
}

export function extractRecentlyReadFiles(
  messages: readonly Message[],
  maxFiles = 8,
): string[] {
  const files = new Set<string>()
  if (maxFiles <= 0) return []
  // A legacy stub in the preserved tail cannot stand in for a compacted Read.
  const stubIds = new Set<string>()
  for (const message of messages) {
    if (!isRoleMessage(message) || message.role !== 'tool') continue
    for (const result of message.content) {
      if (result.toolName !== FILE_READ_TOOL_NAME) continue
      const data = result.toolUseResult
      if (
        (data &&
          typeof data === 'object' &&
          'type' in data &&
          data.type === 'file_unchanged') ||
        isFileUnchangedStub(toolResultOutputToText(result.output))
      ) {
        stubIds.add(result.toolCallId)
      }
    }
  }
  for (const file of recentFilePaths(messages, false, stubIds)) {
    files.add(file)
    if (files.size >= maxFiles) break
  }
  return [...files]
}

// A filename must remain quoted data, even with newlines or reminder tags.
function quotedPath(filename: string): string {
  const chars = Array.from(filename)
  const short =
    chars.length > 256
      ? `${chars.slice(0, 128).join('')}…${chars.slice(-128).join('')}`
      : filename
  return JSON.stringify(short).replace(
    /[<>&`\u007f-\u009f\u2028\u2029]|\p{Default_Ignorable_Code_Point}/gu,
    c => `&#x${c.codePointAt(0)!.toString(16)};`,
  )
}

export function compactFileSection(
  messages: readonly Message[],
  cwd: string,
  config: FileRestoreConfig,
  preserved: readonly Message[],
  trigger: 'manual' | 'auto' = 'auto',
): string {
  const manual = trigger === 'manual'
  if (manual && !config.localPaths?.size) return ''
  return restoreRecentFiles(
    recentFilePaths(messages, manual),
    cwd,
    config,
    preserved,
    manual,
  )
}

/**
 * Re-inject file contents after compaction.
 *
 * Files the model can still see as Read results in `preservedMessages` are
 * skipped: the preserved tail already carries that content, so restoring it
 * again is pure duplication.
 */
export function restoreRecentFiles(
  recentPaths: Iterable<string>,
  cwd: string,
  config: FileRestoreConfig,
  preservedMessages: readonly Message[] = [],
  manual = false,
): string {
  if (config.maxFiles <= 0 || config.totalBudget <= 0) return ''

  const resolve = (p: string) => path.resolve(cwd, p)
  const preserved = new Set(
    extractRecentlyReadFiles(preservedMessages, Number.POSITIVE_INFINITY).map(
      resolve,
    ),
  )

  const maxBytes = Math.min(config.maxTokensPerFile * 4, 512 * 1024)
  let remaining = config.totalBudget * 4
  const sections: string[] = []
  const paths: string[] = []
  const seen = new Set<string>()

  // A previous summary may have replaced the original Read tool call.
  for (const filePath of [...recentPaths, ...(config.references ?? [])]) {
    if (sections.length + paths.length >= config.maxFiles) break
    const abs = resolve(filePath)
    if (seen.has(abs)) continue
    seen.add(abs)
    const referenceOnly = config.references?.has(abs)
    if (!referenceOnly && config.localPaths && !config.localPaths.has(abs))
      continue
    try {
      const stat = fs.lstatSync(abs)
      if (!stat.isFile()) continue
      const shown = quotedPath(path.relative(cwd, abs))
      if (
        manual ||
        referenceOnly ||
        stat.size > Math.min(maxBytes, remaining)
      ) {
        if (!preserved.has(abs)) {
          const size = Buffer.byteLength(shown)
          if (size > remaining) continue
          paths.push(shown)
          remaining -= size
        }
        if (!manual) {
          config.restoredReads?.set(abs, {
            content: '',
            timestamp: Math.floor(stat.mtimeMs),
            compactReference: true,
            isPartialView: true,
            contentNotInModelContext: true,
            needsReadForWrite: true,
          })
        }
        continue
      }
      if (preserved.has(abs)) continue

      const bytes = fs.readFileSync(abs)
      if (
        bytes.length !== stat.size ||
        !isUtf8(bytes) ||
        isBinaryContent(bytes)
      )
        continue
      const text = bytes.toString('utf8')
      remaining -= bytes.length
      sections.push(`### ${shown}\n\`\`\`\n${text}\n\`\`\``)
      // Pair the exact text sent to the model with the pre-read timestamp.
      recordReadInState(
        config.restoredReads,
        abs,
        text,
        1,
        undefined,
        stat.mtimeMs,
      )
    } catch {
      continue
    }
  }

  return [
    sections.length
      ? `## Restored File Contents\nThese files were recently accessed. Their current content is included so you can continue working immediately.\n\n${sections.join('\n\n')}`
      : '',
    paths.length
      ? `These files were read or changed before this conversation was summarized. Their contents are not included here; use ${FILE_READ_TOOL_NAME} if needed. Paths may be escaped or shortened in the middle.\n${paths.join('\n')}`
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}
