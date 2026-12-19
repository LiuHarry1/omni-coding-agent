/**
 * Point the cua-driver MCP server at the daemon BrickWing itself started.
 *
 * Electron sets CUA_DRIVER_BIN and CUA_DRIVER_EMBEDDED_SOCKET after spawning
 * `cua-driver serve --embedded`. The MCP process is only a proxy; macOS TCC
 * stays on BrickWing because the daemon is BrickWing's child.
 */
import type { MCPServerConfig, MCPServerStdio } from '../../core/types.js'

export const CUA_DRIVER_MCP_SERVER = 'cua-driver'
const DEFAULT_HOST_BUNDLE_ID = 'com.baize.desktop'

function isStdioServer(config: MCPServerConfig): config is MCPServerStdio {
  return 'command' in config
}

export function applyEmbeddedCuaDriver(
  servers: Record<string, MCPServerConfig>,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, MCPServerConfig> {
  const bin = env.CUA_DRIVER_BIN?.trim()
  const socket = env.CUA_DRIVER_EMBEDDED_SOCKET?.trim()
  if (!bin || !socket) return servers
  const current = servers[CUA_DRIVER_MCP_SERVER]
  if (!current || !isStdioServer(current)) return servers
  const bundleId =
    env.CUA_DRIVER_HOST_BUNDLE_ID?.trim() || DEFAULT_HOST_BUNDLE_ID
  return {
    ...servers,
    [CUA_DRIVER_MCP_SERVER]: {
      command: bin,
      args: [
        'mcp',
        '--embedded',
        '--socket',
        socket,
        '--host-bundle-id',
        bundleId,
      ],
      env: {
        ...(current.env ?? {}),
        CUA_DRIVER_EMBEDDED: '1',
        CUA_DRIVER_HOST_BUNDLE_ID: bundleId,
      },
    },
  }
}
