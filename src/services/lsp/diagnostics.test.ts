import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import type { ToolContext, ToolDefinition } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import type { RuntimeServerMessage } from '../../execution/runtime-protocol.js'
import { WorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import { definition as edit } from '../../tools/FileEditTool/FileEditTool.js'
import { definition as write } from '../../tools/FileWriteTool/FileWriteTool.js'
import {
  configureLspHost,
  runLspOp,
  setLspEventSender,
  shutdownLspHost,
} from '../../worker/lsp-host.js'
import {
  checkForLSPDiagnostics,
  invalidateDiagnosticsForFile,
  registerPendingLSPDiagnostic,
  resetAllLSPDiagnosticState,
} from './LSPDiagnosticRegistry.js'
import {
  getLspManager,
  getLspWorkspaceKey,
  shutdownAllLspManagers,
} from './manager.js'
import * as instances from './server-instance.js'

const servers = {
  ts: { command: 'mock', extensionToLanguage: { '.ts': 'typescript' } },
}
const range = {
  start: { line: 0, character: 0 },
  end: { line: 0, character: 1 },
}
const issue = (message: string) => ({
  message,
  range,
  severity: 'Error' as const,
})
let cwd: string
let key: string
let file: string
let other: string
let publish: (params: unknown) => void

beforeEach(() => {
  cwd = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-diagnostics-')),
  )
  key = getLspWorkspaceKey(cwd, servers)
  file = path.join(cwd, '有 空格.ts')
  other = path.join(cwd, 'other.ts')
  vi.spyOn(instances, 'createLspServerInstance').mockImplementation(
    (name, config) => ({
      name,
      config,
      state: 'running',
      lastError: undefined,
      start: async () => {},
      stop: async () => {},
      isHealthy: () => true,
      sendRequest: async () => {
        throw new Error('unexpected request')
      },
      sendNotification: async () => {},
      onRequest: () => {},
      onNotification(method, handler) {
        if (method === 'textDocument/publishDiagnostics') publish = handler
      },
    }),
  )
})

afterEach(async () => {
  await shutdownAllLspManagers()
  await shutdownLspHost()
  setLspEventSender(undefined)
  vi.useRealTimers()
  vi.restoreAllMocks()
  resetAllLSPDiagnosticState(key)
  resetAllLSPDiagnosticState('other')
  fs.rmSync(cwd, { recursive: true, force: true })
})

function drain(workspace = key) {
  return checkForLSPDiagnostics(workspace).flatMap(set => set.files)
}

it('invalidates one file across servers, preserving its batch siblings and other workspaces', () => {
  const a = { uri: pathToFileURL(file).href, diagnostics: [issue('old')] }
  const b = { uri: other, diagnostics: [issue('keep')] }
  registerPendingLSPDiagnostic(key, { serverName: 'ts', files: [a, b] })
  registerPendingLSPDiagnostic(key, { serverName: 'lint', files: [a] })
  registerPendingLSPDiagnostic('other', { serverName: 'ts', files: [a] })
  invalidateDiagnosticsForFile(key, file)
  expect(drain()).toEqual([b])
  expect(drain('other')).toEqual([{ ...a, uri: file }])
})

it('replaces or retracts only the snapshot from the publishing server', () => {
  const post = (serverName: string, ...messages: string[]) =>
    registerPendingLSPDiagnostic(key, {
      serverName,
      files: [{ uri: file, diagnostics: messages.map(issue) }],
    })
  post('ts', 'old')
  post('lint', 'gone')
  post('ts', 'new')
  post('lint')
  expect(drain()).toEqual([{ uri: file, diagnostics: [issue('new')] }])
})

it('clears pending and delivered diagnostics only on successful Write and Edit', async () => {
  const context: ToolContext = {
    eventBus: new EventBus(),
    wire: noopWireEmitter,
    lspServers: servers,
  }
  const run = (tool: ToolDefinition, input: object) =>
    tool.create(cwd, context).execute!({ file_path: file, ...input } as never, {
      toolCallId: 'test',
      messages: [],
    })
  const post = (message: string) =>
    registerPendingLSPDiagnostic(key, {
      serverName: 'ts',
      files: [{ uri: file, diagnostics: [issue(message)] }],
    })
  post('persistent')
  expect(drain()).toHaveLength(1)
  post('persistent')
  expect(drain()).toEqual([])
  post('obsolete')
  expect(await run(write, { content: 'before' })).toHaveProperty('data')
  expect(drain()).toEqual([])
  post('persistent')
  expect(drain()).toHaveLength(1)

  post('still valid')
  expect(
    await run(edit, { old_string: 'missing', new_string: 'after' }),
  ).toMatch(/not found/)
  expect(drain()).toHaveLength(1)
  post('obsolete')
  expect(
    await run(edit, { old_string: 'before', new_string: 'after' }),
  ).toHaveProperty('data')
  expect(drain()).toEqual([])
  post('persistent')
  expect(drain()).toHaveLength(1)
})

it('ignores late old versions and forwards empty snapshots through the local handler', async () => {
  const manager = getLspManager(cwd, servers)!
  await manager.openFile(file, 'v1')
  await manager.changeFile(file, 'v2')
  const uri = pathToFileURL(file).href
  publish({ uri, version: 2, diagnostics: [issue('new')] })
  publish({ uri, version: 1, diagnostics: [issue('late')] })
  expect(drain()).toEqual([{ uri: file, diagnostics: [issue('new')] }])
  publish({ uri, diagnostics: [issue('gone')] })
  publish({ uri, diagnostics: [] })
  expect(drain()).toEqual([])
})

it('cancels Worker timers and invalidates in-flight events before forwarding fresh diagnostics', async () => {
  vi.useFakeTimers()
  configureLspHost(cwd, servers)
  let receive!: (message: RuntimeServerMessage) => void
  const backend = new WorkerExecutionBackend(
    'local',
    {
      workspace: { cwd, environmentId: 'local' },
      onMessage(handler) {
        receive = handler
        return () => {}
      },
      send(msg) {
        if (msg.type !== 'lsp_op') throw new Error('unexpected RPC')
        if (msg.op.op === 'changeFile') {
          // The tool cleared its registry, but this event was already on the wire.
          receive({
            type: 'lsp_event',
            event: 'diagnostics',
            serverName: 'ts',
            files: [{ uri: file, diagnostics: [issue('in flight')] }],
          })
        }
        void runLspOp(msg.op).then(data =>
          receive({
            type: 'lsp_op_result',
            requestId: msg.requestId,
            ok: true,
            data,
          }),
        )
      },
      close: async () => {},
      interrupt: () => {},
      health: async () => 'ok',
    },
    'local',
    cwd,
    servers,
  )
  setLspEventSender(receive)
  const uri = pathToFileURL(file).href
  try {
    await backend.lspOpenFile(file, 'v1')
    publish({ uri, diagnostics: [issue('debounced')] })
    publish({ uri: pathToFileURL(other).href, diagnostics: [issue('keep')] })
    const writer = write.create(cwd, {
      eventBus: new EventBus(),
      wire: noopWireEmitter,
      lspServers: servers,
      execution: backend,
    })
    expect(
      await writer.execute!({ file_path: file, content: 'v2' } as never, {
        toolCallId: 'write',
        messages: [],
      }),
    ).toHaveProperty('data')
    await vi.advanceTimersByTimeAsync(100)
    expect(drain()).toEqual([{ uri: other, diagnostics: [issue('keep')] }])
    publish({ uri, version: 2, diagnostics: [issue('new')] })
    vi.advanceTimersByTime(100)
    expect(drain()).toEqual([{ uri: file, diagnostics: [issue('new')] }])
    publish({ uri, diagnostics: [issue('cancel')] })
    publish({ uri, diagnostics: [] })
    vi.advanceTimersByTime(100)
    expect(drain()).toEqual([])
  } finally {
    backend.dispose()
  }
})
