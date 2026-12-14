import * as crypto from 'crypto'
import * as path from 'path'
import { applyEmbeddedCuaDriver } from './embedded-cua.js'
import { MCPManager } from './manager.js'
import { filterHttpMCPServers } from './policy.js'
import type { MCPServerConfig } from '../../core/types.js'
import { isCloudWorkspacesEnabled } from '../../execution/providers/cloud/config.js'

interface ManagedMCPPoolEntry {
  manager: MCPManager
  startup: Promise<void>
  lastUsed: number
  cwd: string
}

const managers = new Map<string, ManagedMCPPoolEntry>()
const IDLE_TTL_MS = 30 * 60 * 1000

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function poolKey(
  cwd: string,
  servers: Record<string, MCPServerConfig>,
): string {
  return crypto
    .createHash('sha256')
    .update(cwd)
    .update('\0')
    .update(stableStringify(servers))
    .digest('hex')
}

function sweepIdleManagers(): void {
  const now = Date.now()
  for (const [key, entry] of managers) {
    if (now - entry.lastUsed <= IDLE_TTL_MS) continue
    managers.delete(key)
    entry.manager.closeAll().catch(() => {})
  }
}

/** clear stale MCP connections after settings write. */
export function invalidateMCPManagersForCwd(cwd: string): void {
  const resolved = path.resolve(cwd)
  for (const [key, entry] of managers) {
    if (entry.cwd !== resolved) continue
    managers.delete(key)
    entry.manager.closeAll().catch(() => {})
  }
}

export async function getMCPManagerForServers(
  cwd: string,
  servers: Record<string, MCPServerConfig>,
): Promise<MCPManager> {
  sweepIdleManagers()
  let effectiveServers = applyEmbeddedCuaDriver(servers)
  if (isCloudWorkspacesEnabled()) {
    const filtered = filterHttpMCPServers(effectiveServers)
    effectiveServers = filtered.servers
    if (filtered.dropped.length > 0) {
      console.warn(
        `[mcp] cloud runtime rejected non-HTTP servers: ${filtered.dropped.join(', ')}`,
      )
    }
  }
  const key = poolKey(cwd, effectiveServers)
  let entry = managers.get(key)
  if (!entry) {
    const manager = new MCPManager()
    // Publish immediately so invalidation also closes a still-opening batch.
    entry = {
      manager,
      startup: manager.connectServers(effectiveServers).catch(async error => {
        if (managers.get(key)?.manager === manager) managers.delete(key)
        await manager.closeAll()
        throw error
      }),
      lastUsed: Date.now(),
      cwd: path.resolve(cwd),
    }
    managers.set(key, entry)
  }
  entry.lastUsed = Date.now()
  await entry.startup
  return entry.manager
}

/**
 * A sign-in just stored credentials in `file`. Connect, in every workspace,
 * the servers that were waiting for them.
 */
export async function reconnectMCPServersWithCredentials(
  file: string,
): Promise<void> {
  await Promise.allSettled(
    [...managers.values()].map(entry =>
      entry.manager.reconnectWithCredentials(file),
    ),
  )
}

export async function shutdownMcpLifecycle(): Promise<void> {
  const entries = [...managers.values()]
  managers.clear()
  await Promise.allSettled(entries.map(({ manager }) => manager.closeAll()))
}

export function initMcpLifecycle(): void {
  // Best effort for abrupt exits; the normal signal path awaits shutdown.
  process.on('exit', () => void shutdownMcpLifecycle())
}
