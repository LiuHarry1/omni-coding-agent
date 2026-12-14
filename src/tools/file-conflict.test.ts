import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from '../core/event-bus.js'
import { instantiateTool, validateToolCall } from '../core/tool-definition.js'
import type { AnyTool, ToolContext, ToolUseContext } from '../core/types.js'
import { noopWireEmitter } from '../core/wire-emitter.js'
import { StreamingToolExecutor } from '../services/tools/StreamingToolExecutor.js'
import type { CanUseToolFn } from '../utils/permissions/can-use-tool.js'
import { createFilesystemPermissionContext } from '../utils/permissions/filesystem.js'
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
    permissionContext: createFilesystemPermissionContext(dir),
  }
  const reader = instantiateTool(read, dir, context)
  const editor = instantiateTool(edit, dir, context)
  const writer = instantiateTool(write, dir, context)
  const run = (tool: AnyTool, input: object) =>
    tool.execute!(input as never, { toolCallId: 'test', messages: [] })
  return {
    state: toolFileState(context),
    policy: context.permissionContext!,
    async modelEdit(
      modelId = 'claude-opus-5.5',
      input: Record<string, unknown> = replacement,
      permission: CanUseToolFn = () => ({ behavior: 'allow' }),
    ) {
      const queue = new StreamingToolExecutor(permission, {
        wire: noopWireEmitter,
        tools: { Edit: editor, Read: reader },
        modelId,
        abortController: new AbortController(),
        getDefinition: () => edit,
        concurrencyPolicy: () => false,
      })
      queue.addTool({ toolName: 'Edit', toolCallId: 'edit', input })
      const result = await queue.getRemainingResults().next()
      if (result.done) throw new Error('missing Edit result')
      return result.value
    },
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

describe('direct Edit', () => {
  it.each([
    'claude-opus-5.5',
    'claude-sonnet-5-5',
    'Claude-Sonnet-5.5-20261213[1m]',
  ])('lets %s edit known text without granting a full Read', async model => {
    const a = agent()
    expect((await a.modelEdit(model)).isError).toBeFalsy()
    expect(a.state.get(file)?.contentNotInModelContext).toBe(true)
    expect(await a.write()).toMatch(/^Error: Read/)
    expect(
      (await a.modelEdit('qwen3.8', { ...replacement, old_string: 'one' }))
        .isError,
    ).toBe(true)
    expect(
      (
        await a.modelEdit(model, {
          ...replacement,
          old_string: 'one',
          new_string: '1',
        })
      ).isError,
    ).toBeFalsy()
    expect(await a.read()).toMatchObject({
      data: { file: { content: '1\n2\nthree\n' } },
    })
    expect(a.state.get(file)?.contentNotInModelContext).toBeUndefined()
    expect(await a.write()).toHaveProperty('data')
  })

  it('keeps stale unrelated changes but will not act on changed or fuzzy anchors', async () => {
    const a = agent()
    await a.read()
    fs.writeFileSync(file, 'ONE\ntwo\nthree\n')
    const time = new Date(Date.now() + 5000)
    fs.utimesSync(file, time, time)
    const edited = await a.modelEdit()
    expect(edited.result).toContain('Other changes were preserved')
    expect(fs.readFileSync(file, 'utf8')).toBe('ONE\n2\nthree\n')
    expect(await a.write()).toMatch(/^Error: Read/)
    fs.writeFileSync(file, 'ONE\n  two\nthree\n')
    expect(
      (await a.modelEdit(undefined, { ...replacement, old_string: ' two ' }))
        .isError,
    ).toBe(true)
    fs.writeFileSync(file, 'ONE\nchanged\nthree\n')
    expect((await a.modelEdit()).isError).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe('ONE\nchanged\nthree\n')
  })

  it('requires a unique match or explicit replace_all and writes literal text', async () => {
    const a = agent()
    fs.writeFileSync(file, 'two two')
    expect((await a.modelEdit()).result).toContain('2 matches')
    expect(
      (
        await a.modelEdit(undefined, {
          ...replacement,
          replace_all: true,
          new_string: '$&',
        })
      ).isError,
    ).toBeFalsy()
    expect(fs.readFileSync(file, 'utf8')).toBe('$& $&')
  })

  it('refuses changes between validation and approval even with the same mtime', async () => {
    const time = fs.statSync(file).mtime
    const result = await agent().modelEdit(undefined, replacement, () => {
      fs.writeFileSync(file, original + 'concurrent')
      fs.utimesSync(file, time, time)
      return { behavior: 'allow' }
    })
    expect(result.isError).toBe(true)
    expect(result.result).toContain('changed')
    expect(fs.readFileSync(file, 'utf8')).toBe(original + 'concurrent')
  })

  it('rechecks read rules and target after approval, and never bypasses Edit permission', async () => {
    for (const update of [
      { old_string: 'one' },
      { replace_all: true },
      { file_path: 'b.txt' },
    ]) {
      fs.writeFileSync(path.join(dir, 'b.txt'), original)
      const result = await agent().modelEdit(undefined, replacement, () => ({
        behavior: 'allow',
        updatedInput: { ...replacement, ...update },
      }))
      expect(result.isError).toBe(true)
      expect(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8')).toBe(original)
    }
    const a = agent()
    expect(
      (
        await a.modelEdit(undefined, replacement, () => ({
          behavior: 'deny',
          message: 'denied',
        }))
      ).isError,
    ).toBe(true)
    expect(
      (
        await a.modelEdit(undefined, replacement, () => {
          a.policy.deny.push('Read(/a.txt)')
          return { behavior: 'allow' }
        })
      ).isError,
    ).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('requires Read for other models and restricted files', async () => {
    const a = agent()
    expect((await a.modelEdit('qwen3.8')).isError).toBe(true)
    expect((await a.modelEdit('unknown')).isError).toBe(true)
    a.policy.ask.push('Read(/a.txt)')
    expect((await a.modelEdit()).isError).toBe(true)
    a.policy.deny.push('Read')
    expect((await a.modelEdit()).result).toMatch(/denied/)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })

  it('will not directly edit a symlink outside the workspace', async () => {
    const other = path.join(dir, 'other')
    fs.mkdirSync(other)
    const a = agent()
    a.policy.root = other
    fs.symlinkSync(file, path.join(other, 'link.txt'))
    expect(
      (
        await a.modelEdit(undefined, {
          ...replacement,
          file_path: 'other/link.txt',
        })
      ).isError,
    ).toBe(true)
    expect(fs.readFileSync(file, 'utf8')).toBe(original)
  })
})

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

      fs.writeFileSync(file, original)
      const remote = agent(execution)
      expect((await remote.modelEdit()).isError).toBeFalsy()
      expect(fs.readFileSync(file, 'utf8')).toBe('one\n2\nthree\n')
      expect(await remote.write()).toMatch(/^Error: Read/)
      const race = await remote.modelEdit(
        undefined,
        { ...replacement, old_string: 'one' },
        () => {
          fs.writeFileSync(file, original)
          return { behavior: 'allow' }
        },
      )
      expect(race.isError).toBe(true)
      expect(race.result).toContain('changed')
      expect(fs.readFileSync(file, 'utf8')).toBe(original)

      // Same bytes, different target: a digest alone would allow the write.
      const other = path.join(dir, 'other.txt')
      const swap = await remote.modelEdit(undefined, replacement, () => {
        fs.renameSync(file, other)
        fs.symlinkSync(other, file)
        return { behavior: 'allow' }
      })
      expect(swap.isError).toBe(true)
      expect(swap.result).toContain('regular workspace file')
      expect((await remote.modelEdit()).result).toContain('Read the file')
      expect(fs.readFileSync(other, 'utf8')).toBe(original)
    } finally {
      execution.dispose()
      await port.close()
    }
  }, 15_000)
})
