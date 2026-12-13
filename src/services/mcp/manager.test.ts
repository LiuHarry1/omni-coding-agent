import { createMCPClient, type MCPClient } from '@ai-sdk/mcp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MCPManager } from './manager.js'

vi.mock('@ai-sdk/mcp', () => ({ createMCPClient: vi.fn() }))

const connect = vi.mocked(createMCPClient)
const remote = {
  url: 'https://docs.example.com/mcp',
  transport: 'http' as const,
}
let manager: MCPManager

beforeEach(() => {
  vi.useFakeTimers()
  manager = new MCPManager()
  connect.mockRejectedValue(new Error('connection refused'))
})

afterEach(async () => {
  await manager.closeAll()
  connect.mockReset()
  vi.useRealTimers()
})

describe('MCP initial discovery', () => {
  it('publishes a slow server after the batch deadline without reconnecting healthy peers', async () => {
    const client = { close: async () => {} } as MCPClient
    let release!: () => void
    connect.mockResolvedValueOnce(client).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          release = () => resolve(client)
        }),
    )
    const start = manager.connectServers({ fast: remote, slow: remote })
    await vi.advanceTimersByTimeAsync(5000)
    await start
    expect(manager.connectedServerNames()).toEqual(['fast'])
    const revision = manager.toolRevision
    release()
    await vi.advanceTimersByTimeAsync(0)
    expect(manager.connectedServerNames()).toEqual(['fast', 'slow'])
    expect(manager.toolRevision).toBeGreaterThan(revision)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it.each(['http', 'sse'] as const)(
    'retries %s failures three times in the background',
    async transport => {
      await manager.addServer('docs', { ...remote, transport })
      expect(manager.getStatus()[0]?.status).toBe('error')
      let attempts = 1
      for (const delay of [500, 1_500, 4_000]) {
        await vi.advanceTimersByTimeAsync(delay - 1)
        expect(connect).toHaveBeenCalledTimes(attempts)
        await vi.advanceTimersByTimeAsync(1)
        expect(connect).toHaveBeenCalledTimes(++attempts)
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(connect).toHaveBeenCalledTimes(4)
      expect(manager.getStatus()[0]?.status).toBe('error')
    },
  )

  it('does not retry stdio, requests for sign-in or denied access', async () => {
    await manager.addServer('local', { command: 'node' })
    connect.mockRejectedValueOnce(
      Object.assign(new Error('unauthorized'), { code: 401 }),
    )
    await manager.addServer('login', remote)
    connect.mockRejectedValueOnce(
      new Error('Error POSTing (HTTP 403): forbidden'),
    )
    await manager.addServer('denied', remote)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(3)
    expect(manager.getStatus().map(s => s.status)).toEqual([
      'error',
      'needs-auth',
      'error',
    ])
  })

  it('stops retrying if a later attempt needs authorization', async () => {
    await manager.addServer('docs', remote)
    connect.mockRejectedValueOnce(new Error('HTTP 401'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(manager.getStatus()[0]?.status).toBe('needs-auth')
  })

  it('cancels pending retries on removal, replacement and manual reconnect', async () => {
    await manager.addServer('old', remote)
    await manager.addServer('manual', remote)
    await manager.addServer('removed', remote)
    await manager.removeServer('removed')
    connect.mockResolvedValue({ close: async () => {} } as MCPClient)
    await manager.addServer('old', remote)
    await manager.reconnect('manual')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(5)
    expect(manager.connectedCount).toBe(2)
  })

  it('shares an in-flight retry and closes its late client on shutdown', async () => {
    await manager.addServer('docs', remote)
    let finish!: (client: MCPClient) => void
    connect.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finish = resolve
        }),
    )
    await vi.advanceTimersByTimeAsync(500)
    const manual = manager.reconnect('docs')
    await manager.closeAll()
    const close = vi.fn(async () => {})
    finish({ close } as unknown as MCPClient)
    await manual
    expect(connect).toHaveBeenCalledTimes(2)
    expect(close).toHaveBeenCalledOnce()
    expect(manager.getStatus()).toEqual([])
  })
})
