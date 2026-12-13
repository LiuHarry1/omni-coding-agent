import { tool } from 'ai'
import { AGENT_TOOL_NAME, GREP_TOOL_NAME } from '../../constants/tool_names.js'
import type { DualChannelToolResult, ToolDefinition } from '../../core/types.js'
import { readsFromAgentHost } from '../../execution/fs-route.js'
import { isWorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import { runGrepSearch } from '../../utils/grep/search.js'
import {
  GrepInputSchema,
  GrepOutputSchema,
  type GrepOutput,
} from '../../utils/grep/types.js'
import {
  assertAccessibleResolved,
  checkReadPermissionForTool,
  filePathFromInput,
  policyFromContext,
} from '../../utils/permissions/filesystem.js'
import { getAvailableShellToolNames } from '../../utils/shell/shell-utils.js'
import { resolvePath } from '../utils.js'

export {
  GrepOutputSchema,
  GrepFileHitSchema,
  type GrepOutput,
  type GrepFileHit,
} from '../../utils/grep/types.js'

function getDescription(): string {
  const shellAvoid = getAvailableShellToolNames()
    .map(name => `\`${name}\``)
    .join(' or ')
  return `Search files using ripgrep.
  - ALWAYS use ${GREP_TOOL_NAME} for search tasks. NEVER invoke \`grep\` or \`rg\` as a ${shellAvoid} command.
  - Rust regex syntax: escape literal braces, e.g. \`interface\\{\\}\`. Lookaround and backreferences are not supported.
  - Filter with glob (e.g. "*.{ts,tsx},*.js") or type (e.g. "py"). Use multiline: true for patterns spanning lines.
  - Default: matching file paths. Use output_mode: "count" for matching line counts, or "content" for matching lines.
  - For very long lines, use output_mode: "content", "-o": true with a bounded pattern such as \`.{0,40}keyword.{0,40}\`.
  - Use ${AGENT_TOOL_NAME} for open-ended searches requiring multiple rounds.`
}

function modelText(output: GrepOutput): string {
  const {
    mode,
    content,
    filenames,
    numFiles,
    numMatches = 0,
    appliedLimit,
    appliedOffset,
  } = output
  const limit = [
    appliedLimit && `limit: ${appliedLimit}`,
    appliedOffset && `offset: ${appliedOffset}`,
  ]
    .filter(Boolean)
    .join(', ')
  let text: string
  if (mode === 'files_with_matches') {
    const total = output.totalFiles ?? numFiles
    text = filenames.length
      ? `Found ${total} ${total === 1 ? 'file' : 'files'}\n${filenames.join('\n')}`
      : total
        ? 'No entries at this offset'
        : 'No files found'
  } else {
    text = content || (output.numLines ? '[Empty line]' : 'No matches found')
    if (mode === 'count') {
      text += `\n\nFound ${numMatches} total ${numMatches === 1 ? 'occurrence' : 'occurrences'} across ${numFiles} ${numFiles === 1 ? 'file' : 'files'}.`
    }
  }
  if (limit) text += `\n\n[Showing results with pagination = ${limit}]`
  if (output.timedOut || output.incomplete) {
    const reason = output.timedOut ? 'Search timed out. ' : ''
    const prefix = `[${reason}Results are incomplete. Narrow the path or pattern.]`
    // A fallback scan may have skipped every file due to scan limits.
    if (!output.totalFiles && !numFiles && !output.numLines) return prefix
    text = `${prefix}\n\n${text}`
  }
  return text
}

export const definition: ToolDefinition = {
  name: GREP_TOOL_NAME,
  description: 'Regex search across files (ripgrep)',
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  outputSchema: GrepOutputSchema,
  checkPermissions(input, ctx) {
    return checkReadPermissionForTool(
      ctx.cwd,
      ctx.permissionContext,
      input,
      ['path'],
      ctx.cwd,
      GREP_TOOL_NAME,
    )
  },
  getPath(input) {
    return filePathFromInput(input, ['path'])
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      type: 'tool_result',
      tool_use_id: toolUseID,
      content: modelText(output as GrepOutput),
    }
  },
  create(cwd, toolContext) {
    return tool({
      description: getDescription(),
      inputSchema: GrepInputSchema,
      execute: async (
        rawArgs,
        options,
      ): Promise<DualChannelToolResult<GrepOutput> | string> => {
        // Direct tool invocations can bypass SDK validation.
        const parsed = GrepInputSchema.safeParse(rawArgs)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]
          return `Error: Invalid Grep ${issue.path.join('.')}: ${issue.message}`
        }
        const args = parsed.data
        const signal = options?.abortSignal
        signal?.throwIfAborted()
        const execution = toolContext.execution
        const inputPath = args.path ?? '.'
        try {
          // Remote workspaces still keep harness files on the agent host.
          if (
            execution &&
            !(
              isWorkerExecutionBackend(execution) &&
              execution.environmentId === 'local'
            ) &&
            !readsFromAgentHost(inputPath)
          ) {
            const target = execution.resolve(cwd, inputPath)
            execution.assertInWorkspace(cwd, target, 'read')
            return {
              data: await execution.grep({ cwd, target, args }, { signal }),
            }
          }
          const resolved = resolvePath(cwd, inputPath)
          if ('error' in resolved)
            return `Error: ${resolved.error || 'Invalid path'}`
          const target = resolved.abs
          assertAccessibleResolved(
            target,
            policyFromContext(cwd, toolContext.permissionContext),
            'read',
          )
          return { data: await runGrepSearch({ cwd, target, args }, signal) }
        } catch (err) {
          signal?.throwIfAborted()
          if (err instanceof Error && err.name === 'AbortError') throw err
          return `Error: ${err instanceof Error ? err.message : String(err)}`
        }
      },
    })
  },
}
