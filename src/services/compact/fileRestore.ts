/**
 * Re-inject recently-read file contents after compaction (SM + full paths).
 */
import { isUtf8 } from 'node:buffer'
import * as fs from 'fs'
import * as path from 'path'
import type { Message } from '../../core/types.js'
import { isRoleMessage } from '../../core/types.js'
import { isBinaryContent } from '../../constants/files.js'
import { FILE_READ_TOOL_NAME } from '../../constants/tool_names.js'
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

export function extractRecentlyReadFiles(
  messages: readonly Message[],
  maxFiles = 8,
): string[] {
  const files: string[] = []
  for (let i = messages.length - 1; i >= 0 && files.length < maxFiles; i--) {
    const m = messages[i]
    if (!isRoleMessage(m) || m.role !== 'assistant') continue
    for (const part of m.content) {
      if (part.type !== 'tool-call' || part.toolName !== FILE_READ_TOOL_NAME)
        continue
      const filePath =
        ((part.input as Record<string, unknown>)?.file_path as
          string | undefined) ??
        ((part.input as Record<string, unknown>)?.path as string | undefined)
      if (filePath && !files.includes(filePath)) {
        files.push(filePath)
      }
    }
  }
  return files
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
