import { fileURLToPath } from 'url'
import type { Diagnostic, DiagnosticFile } from '../../core/types.js'

export type LspDiagnostic = Diagnostic
export type LspDiagnosticFile = DiagnosticFile

export interface PendingLspDiagnosticSet {
  serverName: string
  files: DiagnosticFile[]
}

const MAX_DIAGNOSTICS_PER_FILE = 10
const MAX_TOTAL_DIAGNOSTICS = 30
const MAX_DELIVERED_FILES = 500

// publishDiagnostics replaces the snapshot for one (file, server) pair.
type PendingByFile = Map<string, Map<string, Diagnostic[]>>
const pendingByWorkspace = new Map<string, PendingByFile>()
const deliveredByWorkspace = new Map<string, Map<string, Set<string>>>()

function severityRank(severity: Diagnostic['severity']): number {
  switch (severity) {
    case 'Error':
      return 1
    case 'Warning':
      return 2
    case 'Info':
      return 3
    case 'Hint':
      return 4
  }
}

function normalizeUri(uri: string): string {
  if (!uri.startsWith('file://')) return uri
  try {
    return fileURLToPath(uri)
  } catch {
    return uri
  }
}

function diagnosticKey(diag: Diagnostic): string {
  return JSON.stringify({
    message: diag.message,
    severity: diag.severity,
    range: diag.range,
    source: diag.source ?? null,
    code: diag.code ?? null,
  })
}

function deliveredForWorkspace(workspaceKey: string): Map<string, Set<string>> {
  let delivered = deliveredByWorkspace.get(workspaceKey)
  if (!delivered) {
    delivered = new Map()
    deliveredByWorkspace.set(workspaceKey, delivered)
  }
  return delivered
}

function severityName(severity: number | undefined): Diagnostic['severity'] {
  switch (severity) {
    case 1:
      return 'Error'
    case 2:
      return 'Warning'
    case 3:
      return 'Info'
    case 4:
      return 'Hint'
    default:
      return 'Error'
  }
}

export function formatDiagnosticsForAttachment(params: {
  uri: string
  diagnostics: Array<{
    message: string
    severity?: number
    range: {
      start: { line: number; character: number }
      end: { line: number; character: number }
    }
    source?: string
    code?: string | number
  }>
}): DiagnosticFile[] {
  return [
    {
      uri: normalizeUri(params.uri),
      diagnostics: params.diagnostics.map(diag => ({
        message: diag.message,
        severity: severityName(diag.severity),
        range: diag.range,
        source: diag.source,
        code: diag.code === undefined ? undefined : String(diag.code),
      })),
    },
  ]
}

export function registerPendingLSPDiagnostic(
  workspaceKey: string,
  input: { serverName: string; files: DiagnosticFile[] },
): void {
  const { serverName, files } = input
  if (files.length === 0) return
  const diagCount = files.reduce(
    (sum, file) => sum + file.diagnostics.length,
    0,
  )
  console.log(
    `[lsp:diagnostics] register workspace=${workspaceKey} server=${serverName} files=${files.length} diagnostics=${diagCount}`,
  )
  const pending: PendingByFile =
    pendingByWorkspace.get(workspaceKey) ?? new Map()
  for (const file of files) {
    const uri = normalizeUri(file.uri)
    const servers = pending.get(uri) ?? new Map<string, Diagnostic[]>()
    if (file.diagnostics.length) servers.set(serverName, file.diagnostics)
    else servers.delete(serverName)
    if (servers.size) pending.set(uri, servers)
    else pending.delete(uri)
  }
  if (pending.size) pendingByWorkspace.set(workspaceKey, pending)
  else pendingByWorkspace.delete(workspaceKey)
}

export function checkForLSPDiagnostics(
  workspaceKey: string,
): PendingLspDiagnosticSet[] {
  const pending = pendingByWorkspace.get(workspaceKey)
  pendingByWorkspace.delete(workspaceKey)
  if (!pending?.size) {
    console.log(`[lsp:diagnostics] drain workspace=${workspaceKey} pending=0`)
    return []
  }

  console.log(
    `[lsp:diagnostics] drain workspace=${workspaceKey} pendingFiles=${pending.size}`,
  )

  const delivered = deliveredForWorkspace(workspaceKey)
  const files: DiagnosticFile[] = []
  const serverNames = new Set<string>()
  let skippedDuplicates = 0
  let incomingDiagnostics = 0

  for (const [uri, servers] of pending) {
    const diagnostics: Diagnostic[] = []
    const seen = new Set<string>()
    const alreadyDelivered = delivered.get(uri)
    for (const [serverName, snapshot] of servers) {
      serverNames.add(serverName)
      for (const diag of snapshot) {
        incomingDiagnostics++
        const key = diagnosticKey(diag)
        if (seen.has(key) || alreadyDelivered?.has(key)) {
          skippedDuplicates++
          continue
        }
        seen.add(key)
        diagnostics.push(diag)
      }
    }
    if (diagnostics.length) files.push({ uri, diagnostics })
  }

  let total = 0
  for (const file of files) {
    file.diagnostics.sort(
      (a, b) => severityRank(a.severity) - severityRank(b.severity),
    )
    const remaining = MAX_TOTAL_DIAGNOSTICS - total
    file.diagnostics = file.diagnostics.slice(
      0,
      Math.min(MAX_DIAGNOSTICS_PER_FILE, remaining),
    )
    total += file.diagnostics.length
  }

  const limitedFiles = files.filter(f => f.diagnostics.length > 0)
  for (const file of limitedFiles) {
    let deliveredForFile = delivered.get(file.uri)
    if (!deliveredForFile) {
      deliveredForFile = new Set()
      delivered.set(file.uri, deliveredForFile)
    }
    for (const diag of file.diagnostics) {
      deliveredForFile.add(diagnosticKey(diag))
    }
  }

  while (delivered.size > MAX_DELIVERED_FILES) {
    const first = delivered.keys().next().value
    if (!first) break
    delivered.delete(first)
  }

  if (limitedFiles.length === 0) {
    console.log(
      `[lsp:diagnostics] drain workspace=${workspaceKey} incoming=${incomingDiagnostics} skippedDuplicates=${skippedDuplicates} deliver=0`,
    )
    return []
  }

  console.log(
    `[lsp:diagnostics] drain workspace=${workspaceKey} incoming=${incomingDiagnostics} skippedDuplicates=${skippedDuplicates} deliver=${total} files=${limitedFiles.length} servers=${[...serverNames].join(', ')}`,
  )
  return [{ serverName: [...serverNames].join(', '), files: limitedFiles }]
}

export function clearAllLSPDiagnostics(workspaceKey: string): void {
  const had = pendingByWorkspace.has(workspaceKey)
  pendingByWorkspace.delete(workspaceKey)
  if (had) {
    console.log(`[lsp:diagnostics] clearPending workspace=${workspaceKey}`)
  }
}

/** Invalidate only the pre-edit version; a fresh check may report the same error. */
export function invalidateDiagnosticsForFile(
  workspaceKey: string,
  filePath: string,
): void {
  const uri = normalizeUri(filePath)
  const pending = pendingByWorkspace.get(workspaceKey)
  pending?.delete(uri)
  if (pending?.size === 0) pendingByWorkspace.delete(workspaceKey)
  deliveredByWorkspace.get(workspaceKey)?.delete(uri)
}

export function resetAllLSPDiagnosticState(workspaceKey: string): void {
  pendingByWorkspace.delete(workspaceKey)
  deliveredByWorkspace.delete(workspaceKey)
}
