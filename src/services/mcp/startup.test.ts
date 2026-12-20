import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { query } from '../../core/query.js'
import { createQueryHarness } from '../../core/query-test-harness.js'
import { ToolRegistry } from '../../core/tool-registry.js'
import type { Session } from '../../core/types.js'
import { createTurnToolPool } from '../../tools/assembleToolPool.js'
import {
  getMCPManagerForServers,
  invalidateMCPManagersForCwd,
} from './lifecycle.js'
import {
  startFakeMcpServer,
  type FakeMcpServer,
} from './testing/fake-server.js'

const cwd = tmpdir()
let server: FakeMcpServer

afterEach(async () => {
  vi.restoreAllMocks()
  invalidateMCPManagersForCwd(cwd)
  await server.close()
})

it('discovers and calls a recovered HTTP tool on the next step of the same turn', async () => {
  server = await startFakeMcpServer()
  server.addTool('disabled')
  server.addTool('known')
  const servers = { docs: { url: server.httpUrl, transport: 'http' as const } }
  // Only the first handshake fails. The retry uses the real loopback server.
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('offline'))
  const manager = await getMCPManagerForServers(cwd, servers)
  expect(manager.getStatus()[0]?.status).toBe('error')
  expect(await getMCPManagerForServers(cwd, servers)).toBe(manager)

  const session = {
    id: 'late-mcp',
    permissionMode: { mode: 'agent' },
    discoveredTools: new Set(['docs_known']),
  } as Session
  const h = createQueryHarness()
  const pool = createTurnToolPool(
    {
      cwd,
      session,
      registry: new ToolRegistry(),
      activeAgents: [],
      toolEnablement: { disabledTools: ['docs_disabled'] },
      toolContext: { eventBus: h.eventBus, wire: h.wire },
    },
    manager,
  )
  h.options.tools = pool.tools
  h.options.refreshTools = pool.refreshTools
  h.options.toolUseContext = {
    session,
    cwd,
    readFileState: new Map(),
    options: { tools: pool.tools },
  }
  h.scriptSteps([
    { toolCalls: [{ toolCallId: 'one', toolName: 'Read', input: {} }] },
    { text: 'done' },
  ])
  h.deps.postTurn.mockImplementationOnce(async () => {
    await vi.waitFor(() => expect(manager.connectedCount).toBe(1), {
      timeout: 4000,
    })
  })
  const result = await query(h.options)
  const first = h.deps.runStep.mock.calls[0]![0]
  const next = h.deps.runStep.mock.calls[1]![0]
  expect(first.tools.ToolSearch).toBeUndefined()
  expect(next.tools.docs_known).toBeDefined()
  expect(next.getDeferredTool?.('docs_disabled')).toBeUndefined()
  expect(next.getDeferredTool?.('ListMcpResources')).toBeDefined()
  expect(result.messages).toContainEqual(
    expect.objectContaining({
      attachment: expect.objectContaining({
        type: 'deferred_tools_delta',
        addedNames: ['ListMcpResources', 'ReadMcpResource', 'docs_echo'],
      }),
    }),
  )
  const options = { toolCallId: 'two', messages: [] }
  const search = await next.tools.ToolSearch!.execute!(
    { query: 'select:docs_echo' },
    options,
  )
  expect(search).toMatchObject({ data: { matches: [{ name: 'docs_echo' }] } })
  await next.getDeferredTool!('docs_echo')!.execute!({ text: 'ready' }, options)
  expect(server.echoed).toEqual(['ready'])
  expect(pool.refreshTools()).toBeUndefined()

  await manager.removeServer('docs')
  const removed = pool.refreshTools()!
  expect(removed.tools.docs_known).toBeUndefined()
  expect(removed.deferredToolPool).toBeUndefined()
  expect(pool.getToolDefinition('ListMcpResources')).toBeUndefined()
})
