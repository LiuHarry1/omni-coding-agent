import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import { registerSessionLocation } from '../../session/paths.js'
import type { ExecutionBackend } from '../../execution/execution-backend.js'
import { getAppDirName } from '../../utils/app-dir.js'
import {
  readTextRange,
  type TextRange,
} from '../../utils/read/read-text-range.js'
import { executeOneTool } from '../../services/tools/tool_execution.js'
import { ReadBudget } from '../../utils/read/read-budget.js'
import { toolFileState } from '../../utils/read/read-file-state.js'
import { runWithRequestScope } from '../../utils/workspace/request-scope.js'
import { definition } from './FileReadTool.js'

const previousAuth = process.env.AUTH_ENABLED
const cleanup: string[] = []

afterEach(() => {
  if (previousAuth === undefined) delete process.env.AUTH_ENABLED
  else process.env.AUTH_ENABLED = previousAuth
  for (const dir of cleanup.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('model-facing Read pages', () => {
  function setup(content: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-pages-'))
    cleanup.push(dir)
    const file = path.join(dir, 'sample.txt')
    fs.writeFileSync(file, content)
    const context = { eventBus: new EventBus(), wire: noopWireEmitter }
    const tools = { Read: definition.create(dir, context) }
    let id = 0
    const read = (input = {}, room?: ReadBudget, signal?: AbortSignal) =>
      executeOneTool(
        {
          toolName: 'Read',
          toolCallId: `read-${++id}`,
          input: { file_path: file, ...input },
        },
        tools,
        noopWireEmitter,
        undefined,
        () => definition,
        signal,
        room,
      )
    return { file, read, snapshot: () => toolFileState(context).get(file) }
  }

  it('returns fresh text for repeated whole and ranged Reads even at the same mtime', async () => {
    const { file, read, snapshot } = setup('first\nsecond')
    fs.utimesSync(file, 100, 100)
    const whole = await read()
    expect(whole.result).toContain('second')
    expect((await read()).result).toBe(whole.result)

    const range = { offset: 1, limit: 1 }
    const first = await read(range)
    expect(first.result).toContain('first')
    expect(first.result).not.toContain('second')
    expect((await read(range)).result).toBe(first.result)

    fs.writeFileSync(file, 'fresh\nsecond')
    fs.utimesSync(file, 100, 100)
    expect((await read(range)).result).toContain('fresh')
    expect(snapshot()).toMatchObject({ content: 'fresh', offset: 1, limit: 1 })
    expect((await read()).result).toContain('second')
    expect(snapshot()?.content).toBe('fresh\nsecond')
  })

  it('returns 3001 short lines, including explicitly requested ranges over 2000', async () => {
    const { read } = setup('x\n'.repeat(3000) + 'END')
    expect((await read()).result).toContain('3001│END')
    expect((await read({ limit: 3001 })).result).toContain('3001│END')
  })

  it('returns the first 992 lines and allows a real continuation or a larger reread', async () => {
    const lines = Array.from({ length: 1401 }, (_, i) =>
      'a'.repeat(i < 916 ? 85 : 84),
    )
    const text = lines.join('\n')
    expect(text.length).toBe(120_000)
    const { read, snapshot } = setup(text)
    const first = await read()
    expect(first.toolUseResult).toMatchObject({
      file: {
        numLines: 992,
        totalLines: 1401,
        truncatedByTokenCap: true,
      },
    })
    expect(first.result).toContain('offset=993 limit=992')
    expect(first.result).toContain('<system-reminder>')
    expect(first.followUpMessages).toBeUndefined()
    expect(snapshot()).toMatchObject({
      isPartialView: true,
      content: lines.slice(0, 992).join('\n'),
    })
    expect((await read()).result).toBe(first.result)
    expect((await read({ offset: 993, limit: 992 })).result).toContain(
      'lines 993-1401',
    )
    expect((await read({ limit: 1401 })).isError).toBe(true)
    expect(
      (await read({ allow_large: true }, new ReadBudget(80_000))).result,
    ).toContain('lines 1-1401')
    expect(snapshot()?.content).toBe(text)
    // A previous allow_large request must not bypass the current read budget.
    expect((await read()).result).toBe(first.result)
    expect(snapshot()?.isPartialView).toBe(true)
  })

  it('does not split a surrogate pair or suggest skipping an unfinished line', async () => {
    const { read, snapshot } = setup(
      'a'.repeat(84_999) + '𠮷' + '字'.repeat(22_000),
    )
    const result = await read()
    expect(snapshot()?.content).toBe('a'.repeat(84_999))
    expect(result.result).toContain('last line is incomplete')
    expect(result.result).toContain('output_mode: "content", "-o": true')
    expect(result.result).not.toContain('offset=2')
  })

  it('keeps the byte gate for offset alone, permits opt-in growth, and aborts without a snapshot', async () => {
    const { read, snapshot } = setup('汉'.repeat(90_000) + '\nlast')
    const room = new ReadBudget(70_000)
    const controller = new AbortController()
    const pending = read({ allow_large: true }, room, controller.signal)
    controller.abort()
    expect((await pending).isError).toBe(true)
    expect(room.available).toBe(49_000)
    expect(snapshot()).toBeUndefined()
    expect((await read({ offset: 2 })).result).toContain('allow_large')
    expect((await read({ offset: 2, limit: 1 })).result).toContain('last')
    expect((await read({ allow_large: true }, room)).result).toContain(
      'lines 1-2',
    )
  })
})

describe('FileRead of host tool-results from a cloud workspace', () => {
  it('reads the agent-host spill file instead of the container workspace', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-read-spill-'))
    cleanup.push(home)
    const filePath = path.join(
      home,
      getAppDirName(),
      'projects',
      'cloud-workspace',
      'session',
      'tool-results',
      'toolu_test.txt',
    )
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, 'full mcp output\n', 'utf8')

    let remoteReads = 0
    const execution = {
      kind: 'worker',
      environmentId: 'cloud:abc',
      resolve: (_cwd: string, requested: string) => requested,
      assertInWorkspace: () => {
        throw new Error('workspace boundary should not apply')
      },
      readText: async () => {
        remoteReads += 1
        return 'remote'
      },
    } as unknown as ExecutionBackend

    process.env.AUTH_ENABLED = 'true'
    const tool = definition.create('/workspace/repo', {
      eventBus: new EventBus(),
      wire: noopWireEmitter,
      execution,
    })
    const execute = tool.execute
    if (!execute) throw new Error('FileRead has no execute')
    const result = await runWithRequestScope(
      { agentHome: home, cwd: '/workspace/repo' },
      () =>
        execute(
          { file_path: filePath },
          { toolCallId: 'toolu_test', messages: [] },
        ),
    )

    expect(remoteReads).toBe(0)
    expect(JSON.stringify(result)).toContain('full mcp output')
  })
})

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)

describe('FileRead of binary files in a cloud workspace', () => {
  function setup(
    files: Record<string, Buffer | string>,
    options: { withSession?: boolean } = {},
  ) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-read-remote-'))
    cleanup.push(home)
    const sessionId =
      options.withSession === false
        ? undefined
        : `remote-read-${Date.now()}-${Math.random()}`
    if (sessionId) {
      registerSessionLocation(sessionId, {
        projectKey: 'cloud',
        agentHome: home,
      })
    }
    const byteReads: string[] = []
    const execution = {
      kind: 'worker',
      environmentId: 'cloud:abc',
      resolve: (cwd: string, requested: string) =>
        path.posix.resolve(cwd, requested),
      assertInWorkspace: () => {},
      readTextRange: async (abs: string, range: TextRange) => {
        const file = files[abs]
        if (file === undefined) throw new Error('missing remote file')
        const local = path.join(home, path.basename(abs))
        fs.writeFileSync(local, file)
        return readTextRange(local, range)
      },
      readBytes: async (abs: string) => {
        byteReads.push(abs)
        const file = files[abs]
        if (file === undefined) throw new Error('missing remote file')
        return Buffer.from(file)
      },
    } as unknown as ExecutionBackend
    const tool = definition.create('/workspace/repo', {
      eventBus: new EventBus(),
      wire: noopWireEmitter,
      execution,
      sessionId,
    })
    const execute = tool.execute
    if (!execute) throw new Error('FileRead has no execute')
    const read = (file_path: string) =>
      runWithRequestScope({ agentHome: home, cwd: '/workspace/repo' }, () =>
        execute({ file_path }, { toolCallId: 'toolu_test', messages: [] }),
      )
    return { home, read, byteReads }
  }

  it('fetches image bytes and attaches the image as a follow-up', async () => {
    const { read, byteReads } = setup({
      '/workspace/repo/out/chart.png': PNG_1X1,
    })

    const result = (await read('out/chart.png')) as {
      data: { type: string; file: { filePath: string } }
      newMessages?: Array<{ content: Array<{ type: string }> }>
    }

    expect(byteReads).toEqual(['/workspace/repo/out/chart.png'])
    expect(result.data.type).toBe('image')
    expect(result.data.file.filePath).toBe('out/chart.png')
    const parts = result.newMessages?.[0]?.content ?? []
    expect(parts.some(part => part.type === 'image')).toBe(true)
  })

  it('provides an environment preview when no session upload is available', async () => {
    const { read } = setup(
      { '/workspace/repo/scratch/render/montage.png': PNG_1X1 },
      { withSession: false },
    )

    const result = (await read(
      '/workspace/repo/scratch/render/montage.png',
    )) as {
      data: { type: string; file: { previewUrl?: string } }
    }

    expect(result.data.file.previewUrl).toBe(
      '/workspace/preview?environmentId=cloud%3Aabc&path=%2Fworkspace%2Frepo%2Fscratch%2Frender%2Fmontage.png',
    )
  })

  it('parses notebooks from fetched bytes', async () => {
    const notebook = JSON.stringify({
      cells: [{ cell_type: 'code', source: ['print(1)'], outputs: [] }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    })
    const { read } = setup({ '/workspace/repo/nb.ipynb': notebook })

    const result = (await read('nb.ipynb')) as {
      data: { type: string; file: { filePath: string } }
    }

    expect(result.data.type).toBe('notebook')
    expect(result.data.file.filePath).toBe('nb.ipynb')
  })

  it('refuses binary content behind a text extension', async () => {
    const { read, byteReads } = setup({
      '/workspace/repo/dump.dat': Buffer.from([0x50, 0x4b, 0x03, 0x00, 0x14]),
    })

    const result = await read('dump.dat')

    expect(byteReads).toEqual([])
    expect(result).toMatch(
      /^Error: binary file detected — cannot display .*dump\.dat$/,
    )
  })
})
