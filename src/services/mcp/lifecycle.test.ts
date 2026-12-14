import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  getMCPManagerForServers,
  invalidateMCPManagersForCwd,
  shutdownMcpLifecycle,
} from './lifecycle.js'
import { MCPManager } from './manager.js'

const previousCloud = process.env.CLOUD_WORKSPACES

afterEach(() => {
  vi.useRealTimers()
  if (previousCloud === undefined) delete process.env.CLOUD_WORKSPACES
  else process.env.CLOUD_WORKSPACES = previousCloud
  vi.restoreAllMocks()
})

describe('MCP transport policy', () => {
  it('waits for pending manager cleanup and releases the pool on shutdown', async () => {
    const cwd = '/tmp/mcp-shutdown'
    const manager = await getMCPManagerForServers(cwd, {})
    let finish!: () => void
    const closed = new Promise<void>(resolve => {
      finish = resolve
    })
    const close = vi.spyOn(manager, 'closeAll').mockReturnValue(closed)
    const done = vi.fn()
    const shutdown = shutdownMcpLifecycle().then(done)
    expect(close).toHaveBeenCalledOnce()
    expect(await getMCPManagerForServers(cwd, {})).not.toBe(manager)
    expect(done).not.toHaveBeenCalled()
    finish()
    await shutdown
    expect(done).toHaveBeenCalledOnce()
    invalidateMCPManagersForCwd(cwd)
  })

  it('never hands stdio servers to the manager in cloud mode', async () => {
    process.env.CLOUD_WORKSPACES = 'docker'
    const add = vi
      .spyOn(MCPManager.prototype, 'addServer')
      .mockResolvedValue(undefined)

    await getMCPManagerForServers('/tmp/cloud-mcp-policy', {
      docs: { url: 'https://mcp.example.com', transport: 'http' },
      local: { command: 'node', args: ['server.js'] },
    })

    expect(add).toHaveBeenCalledTimes(1)
    expect(add).toHaveBeenCalledWith('docs', {
      url: 'https://mcp.example.com',
      transport: 'http',
    })
  })

  it('keeps desktop stdio behavior when cloud mode is off', async () => {
    delete process.env.CLOUD_WORKSPACES
    const add = vi
      .spyOn(MCPManager.prototype, 'addServer')
      .mockResolvedValue(undefined)

    await getMCPManagerForServers('/tmp/desktop-mcp-policy', {
      local: { command: 'node', args: ['server.js'] },
    })

    expect(add).toHaveBeenCalledWith('local', {
      command: 'node',
      args: ['server.js'],
    })
  })

  it('connects servers concurrently and shares an opening manager', async () => {
    delete process.env.CLOUD_WORKSPACES
    const releases: Array<() => void> = []
    const add = vi.spyOn(MCPManager.prototype, 'addServer').mockImplementation(
      () =>
        new Promise<void>(resolve => {
          releases.push(resolve)
        }),
    )
    const servers = {
      first: { url: 'https://first.example.com', transport: 'http' as const },
      second: {
        url: 'https://second.example.com',
        transport: 'http' as const,
      },
    }

    const first = getMCPManagerForServers('/tmp/concurrent-mcp', servers)
    const second = getMCPManagerForServers('/tmp/concurrent-mcp', servers)
    await vi.waitFor(() => expect(add).toHaveBeenCalledTimes(2))
    releases.forEach(release => release())

    expect(await first).toBe(await second)
    expect(add).toHaveBeenCalledTimes(2)
  })

  it('shares a five-second deadline and leaves slow discovery running', async () => {
    vi.useFakeTimers()
    const cwd = '/tmp/mcp-startup-deadline'
    const servers = { slow: { url: 'https://slow.example.com' } }
    let finish!: () => void
    const add = vi.spyOn(MCPManager.prototype, 'addServer').mockImplementation(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        }),
    )
    const close = vi.spyOn(MCPManager.prototype, 'closeAll')
    const ready = vi.fn()
    const first = getMCPManagerForServers(cwd, servers)
    void first.then(ready)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(ready).not.toHaveBeenCalled()
    const second = getMCPManagerForServers(cwd, servers)
    await vi.advanceTimersByTimeAsync(1)
    expect(ready).toHaveBeenCalledOnce()
    expect(await first).toBe(await second)
    expect(close).not.toHaveBeenCalled()
    finish()
    expect(await getMCPManagerForServers(cwd, servers)).toBe(await first)
    expect(add).toHaveBeenCalledOnce()
    invalidateMCPManagersForCwd(cwd)
  })

  it('does not republish an opening manager after a settings change', async () => {
    const cwd = '/tmp/mcp-invalidate-pending'
    const servers = { docs: { url: 'https://docs.example.com' } }
    let finish!: () => void
    vi.spyOn(MCPManager.prototype, 'addServer')
      .mockImplementationOnce(
        () =>
          new Promise<void>(resolve => {
            finish = resolve
          }),
      )
      .mockResolvedValue(undefined)
    const first = getMCPManagerForServers(cwd, servers)
    invalidateMCPManagersForCwd(cwd)
    const next = await getMCPManagerForServers(cwd, servers)
    finish()
    expect(await first).not.toBe(next)
    expect(await getMCPManagerForServers(cwd, servers)).toBe(next)
    invalidateMCPManagersForCwd(cwd)
  })
})
