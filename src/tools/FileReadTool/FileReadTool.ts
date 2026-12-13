import { tool } from 'ai'
import { z } from 'zod'
import * as fs from 'fs'
import type { DualChannelToolResult, ToolDefinition } from '../../core/types.js'
import {
  DESCRIPTION,
  FILE_READ_TOOL_NAME,
  buildReadToolDescription,
} from './prompt.js'
import { PDF_MAX_PAGES_PER_READ } from './limits.js'
import { textReadPolicy } from './text-policy.js'
import {
  readFileCore,
  formatReadOutputAsToolString,
  resolveFileInCwd,
  ReadOutputSchema,
  type ReadOutput,
  recordReadInState,
  shouldDedupRead,
  formatFileNotFoundMessage,
} from '../../utils/read/index.js'
import { toolFileState } from '../../utils/read/read-file-state.js'
import { readTextRange } from '../../utils/read/read-text-range.js'
import type { ExecutionBackend } from '../../execution/execution-backend.js'
import {
  needsNonTextRead,
  readRemoteFileViaHost,
} from '../../utils/read/read-remote.js'
import { readsFromAgentHost } from '../../execution/fs-route.js'
import {
  assertAccessibleResolved,
  checkReadPermissionForTool,
  filePathFromInput,
  policyFromContext,
} from '../../utils/permissions/filesystem.js'

function unchanged(file_path: string): DualChannelToolResult<ReadOutput> {
  return {
    data: { type: 'file_unchanged', file: { filePath: file_path } },
  }
}

/** FileReadTool — dual-channel: `{ data: ReadOutput }` + mapper. */
export const definition: ToolDefinition = {
  name: FILE_READ_TOOL_NAME,
  description: DESCRIPTION,
  isConcurrencySafe: () => true,
  isReadOnly: () => true,
  outputSchema: ReadOutputSchema,
  checkPermissions(input, ctx) {
    return checkReadPermissionForTool(
      ctx.cwd,
      ctx.permissionContext,
      input,
      ['file_path'],
      undefined,
      FILE_READ_TOOL_NAME,
    )
  },
  getPath(input) {
    return filePathFromInput(input, ['file_path'])
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: formatReadOutputAsToolString(output as ReadOutput),
    }
  },
  create(cwd, context) {
    return tool({
      description: buildReadToolDescription(),
      inputSchema: z.object({
        file_path: z
          .string()
          .describe(
            'The path to the file to read (absolute, or relative to the workspace cwd)',
          ),
        offset: z
          .number()
          .optional()
          .describe(
            'The line number to start reading from. Only provide if the file is too large to read at once. Negative counts from the end of the file.',
          ),
        limit: z
          .number()
          .optional()
          .describe(
            'The number of lines to read. Only provide if the file is too large to read at once.',
          ),
        allow_large: z
          .boolean()
          .optional()
          .describe(
            'Raise text limits within the remaining context only when the entire file or range is needed.',
          ),
        pages: z
          .string()
          .optional()
          .describe(
            `Page range for PDF files (e.g. "1-5", "3"). Max ${PDF_MAX_PAGES_PER_READ} pages per request.`,
          ),
      }),
      execute: async (
        {
          file_path,
          offset,
          limit,
          pages,
          allow_large,
        }: {
          file_path: string
          offset?: number
          limit?: number
          pages?: string
          allow_large?: boolean
        },
        options,
      ): Promise<DualChannelToolResult<ReadOutput> | string> => {
        const state = toolFileState(context)
        const execution = context.execution
        const signal = options?.abortSignal
        const readText = async (
          abs: string,
          filePath: string,
          worker?: ExecutionBackend,
        ) => {
          const read = textReadPolicy(
            offset,
            limit,
            allow_large === true ? options?.experimental_context : undefined,
          )
          const result = worker
            ? await worker.readTextRange(abs, read.range, signal)
            : await readTextRange(abs, read.range, signal)
          signal?.throwIfAborted()
          const { mtimeMs, contentHash, ...lines } = result
          const data = read.apply({ filePath, ...lines })
          recordReadInState(
            state,
            abs,
            data.file.content,
            offset,
            limit,
            mtimeMs,
            {
              environmentId: worker?.environmentId,
              contentHash,
              isPartialView: data.file.truncatedByTokenCap,
            },
          )
          return { data }
        }
        // Local worker still has real disk mtime — use the FS path below for
        // dedup + images/PDF. Only remote environments use Worker RPC.
        // Agent-host harness files (tool-results, uploads, …) are not in the
        // workspace; `readsFromAgentHost` sends them to the FS path below.
        if (execution && execution.environmentId !== 'local') {
          if (!readsFromAgentHost(file_path)) {
            try {
              const abs = execution.resolve(cwd, file_path)
              execution.assertInWorkspace(cwd, abs, 'read')
              if (needsNonTextRead(abs)) {
                const { output, followUpMessages } =
                  await readRemoteFileViaHost(execution, abs, file_path, {
                    offset,
                    limit,
                    pages,
                    sessionId: context.sessionId,
                    supportsNativePdf:
                      context.provider?.supportsNativePdf?.() === true,
                  })
                if (output.type === 'image' && !output.file.previewUrl) {
                  const query = new URLSearchParams({
                    environmentId: execution.environmentId,
                    path: abs,
                  })
                  output.file.previewUrl = `/workspace/preview?${query}`
                }
                return { data: output, newMessages: followUpMessages }
              }
              return await readText(abs, file_path, execution)
            } catch (err) {
              signal?.throwIfAborted()
              return `Error: ${err instanceof Error ? err.message : String(err)}`
            }
          }
        }

        const resolved = resolveFileInCwd(cwd, file_path, {
          allowOutsideWorkspace: true,
        })
        if ('error' in resolved) return `Error: ${resolved.error}`

        try {
          assertAccessibleResolved(
            resolved.abs,
            policyFromContext(cwd, context.permissionContext),
            'read',
          )
        } catch (err) {
          return err instanceof Error ? err.message : String(err)
        }

        if (!fs.existsSync(resolved.abs)) {
          return `Error: ${formatFileNotFoundMessage(cwd, resolved.abs, resolved.displayPath)}`
        }

        // Text-only dedup (images/PDF/pages always re-fetch).
        if (!pages && shouldDedupRead(state, resolved.abs, offset, limit)) {
          return unchanged(file_path)
        }

        try {
          if (!needsNonTextRead(resolved.abs)) {
            return await readText(resolved.abs, resolved.displayPath)
          }
          const { output, followUpMessages } = await readFileCore(
            cwd,
            file_path,
            {
              offset,
              limit,
              pages,
              sessionId: context.sessionId,
              supportsNativePdf:
                context.provider?.supportsNativePdf?.() === true,
              allowOutsideWorkspace: true,
            },
          )
          return {
            data: output,
            newMessages: followUpMessages,
          }
        } catch (err) {
          signal?.throwIfAborted()
          const msg = err instanceof Error ? err.message : String(err)
          return `Error: ${msg}`
        }
      },
    })
  },
}
