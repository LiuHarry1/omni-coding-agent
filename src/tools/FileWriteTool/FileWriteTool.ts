import { tool } from 'ai'
import { z } from 'zod'
import * as fs from 'fs'
import * as path from 'path'
import { resolvePath } from '../utils.js'
import {
  assertAccessibleResolved,
  checkWritePermission,
  checkWritePermissionForTool,
  filePathFromInput,
  policyFromContext,
} from '../../utils/permissions/filesystem.js'
import type { DualChannelToolResult, ToolDefinition } from '../../core/types.js'
import { WRITE_FILE_TOOL_NAME } from '../../constants/tool_names.js'
import { clearDeliveredDiagnosticsForFile } from '../../services/lsp/LSPDiagnosticRegistry.js'
import {
  getLspManager,
  getLspWorkspaceKey,
} from '../../services/lsp/manager.js'
import { isWorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import { fileHistoryTrackEdit } from '../../utils/fileHistory.js'
import { isWorkerChannelLostError } from '../../execution/worker-channel-error.js'
import { writesToAgentHost } from '../../execution/fs-route.js'
import {
  isFullFileRead,
  recordWriteInState,
  toolFileState,
} from '../../utils/read/read-file-state.js'
import type { ReadFileState } from '../../utils/read/types.js'
import {
  contentHash,
  FILE_CHANGED,
  writeChecked,
} from '../../utils/read/file-version.js'

/** Mode B: model gets `message` ACK; UI gets content (+ beforeContent on update). */
export const WriteFileOutputSchema = z.object({
  type: z.enum(['create', 'update']),
  filePath: z.string(),
  content: z.string(),
  numLines: z.number(),
  numChars: z.number(),
  message: z.string(),
  beforeContent: z.string().optional(),
})

export type WriteFileOutput = z.infer<typeof WriteFileOutputSchema>

/** Use the version the agent saw, never a fresh disk read, as the write condition. */
function writeBase(
  state: ReadFileState,
  abs: string,
  exists: boolean,
  environmentId?: string,
): { error: string } | { expectedHash: string | null; beforeContent?: string } {
  const entry = state.get(abs)
  const sameFile = entry && entry.environmentId === environmentId
  if (!exists) {
    return sameFile
      ? {
          error:
            'Error: File was deleted since it was read. Check the latest state before recreating it.',
        }
      : { expectedHash: null }
  }
  if (
    !sameFile ||
    !entry.contentHash ||
    entry.needsReadForWrite ||
    !isFullFileRead(entry)
  ) {
    return { error: 'Error: Read the entire file before overwriting it.' }
  }
  return { expectedHash: entry.contentHash, beforeContent: entry.content }
}

function checkLocalWrite(state: ReadFileState, abs: string) {
  const base = writeBase(state, abs, fs.existsSync(abs))
  if ('error' in base || base.expectedHash === null) return base
  if (!fs.statSync(abs).isFile()) return { error: 'Error: Not a regular file' }
  if (contentHash(fs.readFileSync(abs)) !== base.expectedHash) {
    state.delete(abs)
    return { error: `Error: ${FILE_CHANGED}` }
  }
  return base
}

export const definition: ToolDefinition = {
  name: WRITE_FILE_TOOL_NAME,
  description: 'Create or overwrite a file',
  isConcurrencySafe: () => false,
  // Mode B — ACK for model; content/before for UI
  outputSchema: WriteFileOutputSchema,
  checkPermissions(input, ctx) {
    return checkWritePermissionForTool(
      ctx.cwd,
      ctx.permissionContext,
      input,
      ['file_path'],
      undefined,
      WRITE_FILE_TOOL_NAME,
    )
  },
  getPath(input) {
    return filePathFromInput(input, ['file_path'])
  },
  validateInput(input, { cwd, context }) {
    const file = filePathFromInput(input)
    if (!file) return { result: false, message: 'Error: Missing file path' }
    if (
      context.execution &&
      context.execution.environmentId !== 'local' &&
      !writesToAgentHost(file, context.permissionContext?.extraWriteRoots)
    ) {
      return { result: true } // The worker checks at execution.
    }
    const resolved = resolvePath(cwd, file)
    if ('error' in resolved)
      return { result: false, message: 'Error: Invalid path' }
    const { abs } = resolved
    const policy = policyFromContext(cwd, context.permissionContext)
    const access = checkWritePermission(abs, policy, WRITE_FILE_TOOL_NAME)
    if (
      access.behavior === 'deny' ||
      (access.behavior === 'ask' && policy.mode === 'dontAsk')
    ) {
      return { result: true }
    }
    const base = checkLocalWrite(toolFileState(context), abs)
    return 'error' in base
      ? { result: false, message: base.error }
      : { result: true }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const o = output as WriteFileOutput
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content: o.message,
    }
  },
  create(cwd, context) {
    return tool({
      description:
        'Create a new file or fully overwrite an existing one. ' +
        'Creates parent directories automatically. ' +
        'Prefer edit_file for existing files. Overwriting requires a full, up-to-date Read.',
      inputSchema: z.object({
        file_path: z
          .string()
          .describe(
            'Path to write. Absolute paths are used as-is; relative paths resolve against cwd. For auto-memory, pass the absolute memory directory path from the system prompt.',
          ),
        content: z.string().describe('Full file content'),
      }),
      execute: async ({
        file_path,
        content,
      }: {
        file_path: string
        content: string
      }): Promise<DualChannelToolResult<WriteFileOutput> | string> => {
        const lines = content.split('\n').length
        const makeData = (
          message: string,
          type: 'create' | 'update',
          beforeContent?: string,
        ): WriteFileOutput => ({
          type,
          filePath: file_path,
          content,
          numLines: lines,
          numChars: content.length,
          message,
          ...(beforeContent !== undefined ? { beforeContent } : {}),
        })

        const execution = context.execution
        const state = toolFileState(context)
        // Local Worker has real disk — use FS path below so extraWriteRoots
        // (auto-memory under ~/.ai-agent) apply. Remote SSH still goes
        // through Worker RPC + assertInWorkspace.
        // Match FileReadTool: gate on environmentId, not isWorkerExecutionBackend
        // (that helper also requires configureLsp).
        const useRemoteFs =
          !!execution &&
          execution.environmentId !== 'local' &&
          !writesToAgentHost(
            file_path,
            context.permissionContext?.extraWriteRoots,
          )
        if (useRemoteFs && execution) {
          try {
            const abs = execution.resolve(cwd, file_path)
            execution.assertInWorkspace(cwd, abs, 'write')
            const existed = await execution.exists(abs)
            const base = writeBase(state, abs, existed, execution.environmentId)
            if ('error' in base) return base.error
            await execution.writeText(abs, content, base.expectedHash)
            recordWriteInState(state, abs, content, execution.environmentId)
            if (isWorkerExecutionBackend(execution)) {
              try {
                const workspaceKey = getLspWorkspaceKey(cwd, context.lspServers)
                clearDeliveredDiagnosticsForFile(workspaceKey, abs)
                await execution.lspChangeFile(abs, content)
                await execution.lspSaveFile(abs)
              } catch {
                /* LSP optional */
              }
            }
            const kind = existed ? 'update' : 'create'
            return {
              data: makeData(
                `Wrote ${file_path} (${lines} lines, ${content.length} chars) [worker:${execution.environmentId}]`,
                kind,
                base.beforeContent,
              ),
            }
          } catch (err) {
            if (isWorkerChannelLostError(err)) throw err
            return `Error: ${err instanceof Error ? err.message : String(err)}`
          }
        }

        const resolved = resolvePath(cwd, file_path)
        if ('error' in resolved) {
          return `Error: ${resolved.error || 'Invalid path'}`
        }
        const { abs } = resolved

        try {
          assertAccessibleResolved(
            abs,
            policyFromContext(cwd, context.permissionContext),
            'write',
          )
        } catch (err) {
          return `Error: ${err instanceof Error ? err.message : String(err)}`
        }

        const base = checkLocalWrite(state, abs)
        if ('error' in base) return base.error
        fileHistoryTrackEdit(context.sessionId, abs)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        try {
          writeChecked(abs, content, base.expectedHash)
        } catch (err) {
          state.delete(abs)
          return `Error: ${err instanceof Error ? err.message : String(err)}`
        }
        const afterPostToolUse = recordWriteInState(state, abs, content)

        const manager = getLspManager(cwd, context.lspServers)
        if (manager) {
          const workspaceKey = getLspWorkspaceKey(cwd, context.lspServers)
          clearDeliveredDiagnosticsForFile(workspaceKey, abs)
          console.log(`[lsp:diagnostics] sync write start file=${file_path}`)
          void (async () => {
            try {
              await manager.changeFile(abs, content)
              await manager.saveFile(abs)
              const server = manager.getServerForFile(abs)
              console.log(
                `[lsp:diagnostics] sync write done file=${file_path} server=${server?.name ?? 'none'} state=${server?.state ?? 'none'}`,
              )
            } catch (err) {
              console.warn(
                `[lsp] failed to sync write for ${abs}: ${
                  err instanceof Error ? err.message : String(err)
                }`,
              )
            }
          })()
        } else {
          console.log(
            `[lsp:diagnostics] sync write skip file=${file_path} reason=no-lsp-config`,
          )
        }

        return {
          afterPostToolUse,
          data: makeData(
            `Wrote ${file_path} (${lines} lines, ${content.length} chars)`,
            base.expectedHash === null ? 'create' : 'update',
            base.beforeContent,
          ),
        }
      },
    })
  },
}
