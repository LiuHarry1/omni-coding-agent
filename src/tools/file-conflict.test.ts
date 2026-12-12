import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from '../core/event-bus.js'
import { instantiateTool, validateToolCall } from '../core/tool-definition.js'
import type { AnyTool, ToolContext, ToolUseContext } from '../core/types.js'
import { noopWireEmitter } from '../core/wire-emitter.js'
import {
  bindStdioRuntime,
  StdioRuntimePort,
} from '../execution/stdio-runtime-port.js'
import { WorkerExecutionBackend } from '../execution/worker-execution-backend.js'
import { getChangedFiles } from '../utils/attachments/changed-files.js'
import { generateFileAttachment } from '../utils/attachments/generate-file-attachment.js'
import { contentHash, writeChecked } from '../utils/read/file-version.js'
import { toolFileState } from '../utils/read/read-file-state.js'
import { definition as read } from './FileReadTool/FileReadTool.js'
import { definition as edit } from './FileEditTool/FileEditTool.js'
import { definition as write } from './FileWriteTool/FileWriteTool.js'

let dir: string
let file: string
const original = 'one\ntwo\nthree\n'
const replacement = { file_path: 'a.txt', old_string: 'two', new_string: '2' }
const overwrite = { file_path: 'a.txt', content: 'replacement' }

function agent(execution?: ToolContext['execution']) {
  const context: ToolContext = {
    eventBus: new EventBus(),
    wire: noopWireEmitter,
    execution,
  }
  const reader = instantiateTool(read, dir, context)
  const editor = instantiateTool(edit, dir, context)
  const writer = instantiateTool(write, dir, context)
  const run = (tool: AnyTool, input: object) =>
    tool.execute!(input as never, { toolCallId: 'test', messages: [] })
  return {
    state: toolFileState(context),
    read: (range = {}) => run(reader, { file_path: 'a.txt', ...range }),
    edit: (args = {}) => run(editor, { ...replacement, ...args }),
    write: (content = overwrite.content) =>
      run(writer, { ...overwrite, content }),
    validateEdit: () => validateToolCall(editor, replacement),
    validateWrite: () => validateToolCall(writer, overwrite),
  }
}

beforeEach(() => {
  dir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'file-conflict-')),
  )
  file = path.join(dir, 'a.txt')
  fs.writeFileSync(file, original)
})

afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('file version protection', () => {
  it('requires a read for an existing file, including when execute is called directly', async () => {
    const a = agent()
    expect(await a.validateWrite()).toMatchObject({ result: false })
    expect(await a.validateEdit()).toMatchObject({ result: false })
    expect(await a.write()).toMatch(/^Error: Read/)
    expect(await a.edit()).toMatch(/^Error: Read/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it.each(['edit', 'write'] as const)(
    'checks %s again after approval when an unrelated line changes',
    async op => {
      const a = agent()
      const time = new Date(1_700_000_000_000)
      fs.utimesSync(file, time, time)
      await a.read()
      expect(await a.validateEdit()).toEqual({ result: true })
      expect(await a.validateWrite()).toEqual({ result: true })
      // The target still matches; a different part changed.
      const external = original.replace('one', 'ONE')
      fs.writeFileSync(file, external)
      const later = new Date(time.getTime() + 2000)
      fs.utimesSync(file, later, later)
      if (op === 'edit') {
        expect(await a.validateEdit()).toMatchObject({
          result: false,
          message: expect.stringMatching(/changed/),
        })
      }
      expect(await a[op]()).toMatch(/^Error: File changed/)
      expect(fs.readFileSync(file, 'utf8')).toBe(external)
      expect(await a.read()).toMatchObject({
        data: { file: { content: external } },
      })
      expect(await a[op]()).toHaveProperty('data')
    },
  )

  it('uses current text for Edit when mtime did not advance, but guards whole-file Write', async () => {
    const a = agent()
    const b = agent()
    const time = new Date(1_700_000_000_000)
    fs.utimesSync(file, time, time)
    await Promise.all([a.read(), b.read()])
    fs.writeFileSync(file, 'ONE\ntwo\nthree\n')
    fs.utimesSync(file, time, time)
    expect(await b.write()).toMatch(/^Error: File changed/)
    expect(await a.validateEdit()).toEqual({ result: true })
    expect(await a.edit()).toHaveProperty('data')
    expect(fs.readFileSync(file, 'utf8')).toBe('ONE\n2\nthree\n')
  })

  it('keeps independent agent snapshots and advances only the writer', async () => {
    const a = agent()
    const b = agent()
    await Promise.all([a.read(), b.read()])
    expect(await a.edit()).toHaveProperty('data')
    expect(await b.validateWrite()).toMatchObject({ result: false })
    expect(await b.write()).toMatch(/^Error:/)
    expect(fs.readFileSync(file, 'utf8')).toBe('one\n2\nthree\n')
    expect(await a.write('短')).toHaveProperty('data')
    expect(fs.readFileSync(file, 'utf8')).toBe('短')
  })

  it('does not authorize an overwrite from the automatic external change diff', async () => {
    const a = agent()
    await a.read()
    fs.writeFileSync(file, original + 'external')
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(file, later, later)
    expect(
      await getChangedFiles({ readFileState: a.state } as ToolUseContext),
    ).toHaveLength(1)
    expect(await a.write()).toMatch(/^Error: Read/)
    expect(await a.edit()).toMatch(/^Error: Read/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original + 'external')
  })

  it('accepts timestamp-only changes and preserves CRLF, BOM and Unicode', async () => {
    const a = agent()
    fs.writeFileSync(file, '\uFEFF你好\r\ntwo\r\n')
    await a.read()
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(file, later, later)
    expect(await a.edit()).toHaveProperty('data')
    expect(fs.readFileSync(file, 'utf8')).toBe('\uFEFF你好\r\n2\r\n')
    expect(await a.write('')).toHaveProperty('data')
    expect(await a.write('new')).toHaveProperty('data')
  })

  it('uses normal Edit matching for a range Read until mtime advances', async () => {
    const a = agent()
    await a.read({ offset: 2, limit: 1 })
    expect(await a.write()).toMatch(/^Error:/)
    expect(await a.edit({ old_string: 'missing' })).toMatch(/not found/)
    expect(await a.edit({ replace_all: true })).toHaveProperty('data')
    expect(await a.edit({ old_string: 'one', new_string: '1' })).toHaveProperty(
      'data',
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('1\n2\nthree\n')
  })

  it('treats offset zero as a full Read and tolerates line-ending conversion', async () => {
    const a = agent()
    await a.read({ offset: 0 })
    fs.writeFileSync(file, original.replaceAll('\n', '\r\n'))
    const later = new Date(Date.now() + 5000)
    fs.utimesSync(file, later, later)
    expect(await a.validateEdit()).toEqual({ result: true })
    expect(
      await getChangedFiles({ readFileState: a.state } as ToolUseContext),
    ).toEqual([])
    expect(await a.edit()).toHaveProperty('data')
    expect(fs.readFileSync(file, 'utf8')).toBe('one\r\n2\r\nthree\r\n')
  })

  it.each([original, 'one\ntwo\nchanged\n'])(
    'requires a fresh range Read even if only mtime or another line changed: %j',
    async current => {
      const a = agent()
      await a.read({ offset: 2, limit: 1 })
      expect(await a.validateEdit()).toEqual({ result: true })
      fs.writeFileSync(file, current)
      const later = new Date(Date.now() + 5000)
      fs.utimesSync(file, later, later)
      expect(await a.validateEdit()).toMatchObject({
        result: false,
        message: expect.stringMatching(/changed/),
      })
      expect(await a.edit()).toMatch(/^Error: File changed/)
      expect(fs.readFileSync(file, 'utf8')).toBe(current)
      await a.read({ offset: 2, limit: 1 })
      expect(await a.edit()).toHaveProperty('data')
    },
  )

  it('distinguishes a full @mention from a partial attachment', async () => {
    const a = agent()
    await generateFileAttachment(dir, 'a.txt', a.state, { limit: 1 })
    expect(await a.write()).toMatch(/^Error:/)
    expect(await a.edit()).toMatch(/^Error: Read/)
    await generateFileAttachment(dir, 'a.txt', a.state)
    expect(await a.edit()).toHaveProperty('data')
  })

  it('never overwrites a new file created by another writer during approval', async () => {
    fs.unlinkSync(file)
    const a = agent()
    expect(await a.validateWrite()).toEqual({ result: true })
    expect(await agent().write('by another agent')).toHaveProperty('data')
    expect(await a.write()).toMatch(/^Error:/)
    expect(() => writeChecked(file, 'lost', null)).toThrow(/changed/)
    expect(() => writeChecked(file, 'lost', contentHash(original))).toThrow(
      /changed/,
    )
    expect(fs.readFileSync(file, 'utf8')).toBe('by another agent')
  })

  it('checks the version inside the worker, including concurrent requests', async () => {
    const child = spawn(process.execPath, [
      '--import',
      'tsx',
      'src/worker/entry.ts',
      '--stdio',
    ])
    const workspace = { environmentId: 'ssh:test', cwd: dir }
    const port = new StdioRuntimePort({
      workspace,
      child,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
    })
    const execution = new WorkerExecutionBackend(
      workspace.environmentId,
      port,
      'local',
      dir,
    )
    try {
      await bindStdioRuntime(port, workspace, 10_000)
      const a = agent(execution)
      const b = agent(execution)
      const ranged = agent(execution)
      await ranged.read({ offset: 1, limit: 1 })
      await Promise.all([a.read(), b.read()])
      expect(await a.edit()).toHaveProperty('data')
      expect(await ranged.edit({ old_string: 'one' })).toMatch(/changed/)
      expect(await b.write()).toMatch(/changed/)
      expect(fs.readFileSync(file, 'utf8')).toBe('one\n2\nthree\n')

      const hash = contentHash('one\n2\nthree\n')
      const writes = await Promise.allSettled([
        execution.writeText(file, 'first', hash),
        execution.writeText(file, 'second', hash),
      ])
      expect(writes.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      await expect(execution.writeText(file, 'lost', null)).rejects.toThrow(
        /changed/,
      )
      expect(['first', 'second']).toContain(fs.readFileSync(file, 'utf8'))
    } finally {
      execution.dispose()
      await port.close()
    }
  }, 15_000)
})
