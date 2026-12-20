import type { ToolContext } from '../../core/types.js'
import { isWorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import { invalidateDiagnosticsForFile } from './LSPDiagnosticRegistry.js'
import { getLspManager, getLspWorkspaceKey, hasLspServers } from './manager.js'

/** Called only after a successful Edit/Write, before notifying the LSP. */
export async function syncLspAfterWrite(
  cwd: string,
  { execution, lspServers }: ToolContext,
  filePath: string,
  content: string,
  location: 'local' | 'remote',
): Promise<void> {
  if (!hasLspServers(lspServers)) return
  // Host-only files (plans, memory) don't belong to the remote workspace.
  if (location === 'local' && execution && execution.environmentId !== 'local')
    return

  invalidateDiagnosticsForFile(getLspWorkspaceKey(cwd, lspServers), filePath)
  try {
    // Match LSPTool: even local workspaces can have a Worker-owned document.
    if (isWorkerExecutionBackend(execution)) {
      await execution.lspChangeFile(filePath, content)
      await execution.lspSaveFile(filePath)
    } else if (location === 'local') {
      const manager = getLspManager(cwd, lspServers)
      await manager?.changeFile(filePath, content)
      await manager?.saveFile(filePath)
    }
  } catch (err) {
    // LSP failure must not turn an already committed write into a tool error.
    console.warn(
      `[lsp] failed to sync ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}
