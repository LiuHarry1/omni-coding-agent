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
import { recordReadInState } from '../../utils/read/read-file-state.js'
import type { ReadFileState } from '../../utils/read/types.js'

export type FileRestoreBudget = {
  maxFiles: number
  maxTokensPerFile: number
  totalBudget: number
}

export type FileRestoreConfig = FileRestoreBudget & {
  /** A tool-call path alone does not establish a successful local read. */
  localPaths?: ReadonlySet<string>
  /** Staged for this summary only, never the live session map. */
  restoredReads?: ReadFileState
}

function* recentFilePaths(
  messages: readonly Message[],
  includeChanges: boolean,
) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (!isRoleMessage(m) || m.role !== 'assistant') continue
    for (const part of m.content) {
      if (part.type !== 'tool-call') continue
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
  for (const file of recentFilePaths(messages, false)) {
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
  if (trigger !== 'manual') {
    return restoreRecentFiles(
      extractRecentlyReadFiles(messages),
      cwd,
      config,
      preserved,
    )
  }

  // Only name known local files. Don't open their contents or seed Read
  // deduplication: the model must be able to request the actual file later.
  if (!config.localPaths?.size || !config.maxFiles || !config.totalBudget)
    return ''
  const seen = new Set(
    extractRecentlyReadFiles(preserved, Infinity).map(p =>
      path.resolve(cwd, p),
    ),
  )
  const paths: string[] = []
  let remaining = config.totalBudget * 4
  for (const file of recentFilePaths(messages, true)) {
    const abs = path.resolve(cwd, file)
    if (seen.has(abs) || !config.localPaths.has(abs)) continue
    seen.add(abs)
    try {
      if (!fs.lstatSync(abs).isFile()) continue
    } catch {
      continue
    }
    const shown = quotedPath(path.relative(cwd, abs))
    if (shown.length > remaining) continue
    paths.push(shown)
    remaining -= shown.length
    if (paths.length >= config.maxFiles) break
  }
  if (!paths.length) return ''
  return `These files were read or changed before this conversation was summarized. Their contents are not included here; use ${FILE_READ_TOOL_NAME} if needed. Paths may be escaped or shortened in the middle.\n${paths.join('\n')}`
}

/**
 * Re-inject file contents after compaction.
 *
 * Files the model can still see as Read results in `preservedMessages` are
 * skipped: the preserved tail already carries that content, so restoring it
 * again is pure duplication.
 */
export function restoreRecentFiles(
  recentPaths: string[],
  cwd: string,
  config: FileRestoreConfig,
  preservedMessages: readonly Message[] = [],
): string {
  if (recentPaths.length === 0) return ''

  const resolve = (p: string) => path.resolve(cwd, p)
  const preserved = new Set(
    extractRecentlyReadFiles(preservedMessages, Number.POSITIVE_INFINITY).map(
      resolve,
    ),
  )

  const maxCharPerFile = config.maxTokensPerFile * 4
  const totalCharBudget = config.totalBudget * 4
  let usedChars = 0
  const sections: string[] = []

  for (const filePath of recentPaths.slice(0, config.maxFiles)) {
    const abs = resolve(filePath)
    if (preserved.has(abs)) continue
    if (config.localPaths && !config.localPaths.has(abs)) continue
    try {
      const stat = fs.lstatSync(abs)
      if (!stat.isFile() || stat.size > 512 * 1024) continue

      const bytes = fs.readFileSync(abs)
      if (!isUtf8(bytes) || isBinaryContent(bytes)) continue
      const text = bytes.toString('utf8')
      const truncated = text.length > maxCharPerFile
      const content = truncated
        ? text.slice(0, maxCharPerFile) + '\n[... truncated for compaction]'
        : text

      if (usedChars + content.length > totalCharBudget) break
      usedChars += content.length

      sections.push(`### ${filePath}\n\`\`\`\n${content}\n\`\`\``)
      // Pair the exact text sent to the model with the pre-read timestamp.
      if (!truncated) {
        recordReadInState(
          config.restoredReads,
          abs,
          text,
          1,
          undefined,
          stat.mtimeMs,
        )
      }
    } catch {
      continue
    }
  }

  if (sections.length === 0) return ''
  return `## Restored File Contents\nThese files were recently accessed. Their current content is included so you can continue working immediately.\n\n${sections.join('\n\n')}`
}
