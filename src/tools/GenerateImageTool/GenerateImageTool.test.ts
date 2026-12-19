import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { projectMessagesForApi } from '../../core/agent/messageSanitize.js'
import { ToolRegistry } from '../../core/tool-registry.js'
import type { IProvider, Session, ToolContext } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import {
  bindStdioRuntime,
  StdioRuntimePort,
} from '../../execution/stdio-runtime-port.js'
import { WorkerChannelLostError } from '../../execution/worker-channel-error.js'
import { WorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import { sessionJsonlToUIMessages } from '../../server/session-ui.js'
import {
  buildToolMessage,
  executeOneTool,
  validateToolInput,
} from '../../services/tools/tool_execution.js'
import { forkSession } from '../../session/rewind.js'
import { IMAGE_REFERENCE_PRELUDE } from '../../session/user-input.js'
import {
  appendMessage,
  createSession,
  forgetSession,
  getSession,
  getSessionTranscriptPath,
} from '../../session/store.js'
import { hydrateImageBytes } from '../../utils/chat-uploads.js'
import { createFilesystemPermissionContext } from '../../utils/permissions/filesystem.js'
import { modeDenial } from '../../utils/permissions/mode-restrictions.js'
import { createGenerateImageTool } from './GenerateImageTool.js'
import { createSaveImageTool } from './SaveImageTool.js'

const config = {
  enabled: true,
  provider: 'openai-compatible',
  model: 'test-image',
  baseURL: 'http://stub.invalid/v1',
  quality: 'medium',
  size: '1024x1024',
  apiKey: 'test-key',
  timeout: 5000,
} as const
let root: string
let cwd: string
let session: Session
let png: Buffer
const fetchMock = vi.fn<typeof fetch>()
const sessions: string[] = []
const toolName = 'GenerateImage'
const toolCallId = 'generate-1'
const input = {
  description: 'Draw an amber wing',
  filename: 'Wing.png',
  aspect_ratio: '16:9',
}

function toolsFor(
  target: Session,
  vision = true,
  overrides: Partial<ToolContext> = {},
) {
  const registry = new ToolRegistry()
  registry.register(createGenerateImageTool(config))
  const context = {
    sessionId: target.id,
    session: target,
    wire: noopWireEmitter,
    provider: { supportsImageInput: () => vision },
    permissionContext: createFilesystemPermissionContext(cwd),
    ...overrides,
  } as ToolContext
  const tools = registry.createSplit(cwd, context, {}).active
  const toolResult = vi.fn()
  async function execute(args: Record<string, unknown>) {
    return executeOneTool(
      { toolName, toolCallId, input: args },
      tools,
      { toolResult } as never,
      target.id,
      name => registry.get(name),
    )
  }
  return { tools, execute, toolResult }
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-tool-'))
  cwd = path.join(root, 'project')
  fs.mkdirSync(cwd)
  session = createSession({ agentHome: root, cwd })
  sessions.push(session.id)
  png = await sharp({
    create: { width: 1280, height: 720, channels: 4, background: '#ff880088' },
  })
    .png()
    .toBuffer()
  fetchMock.mockReset().mockImplementation(async () =>
    Response.json({
      data: [{ b64_json: png.toString('base64') }],
      usage: { total_tokens: 381 },
    }),
  )
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  for (const id of sessions.splice(0)) forgetSession(id)
  fs.rmSync(root, { recursive: true, force: true })
})

describe('GenerateImage in a session', () => {
  it('keeps the full PNG for edits, a bounded preview for vision, and only refs in events and history', async () => {
    const { execute, toolResult } = toolsFor(session)
    const generated = await execute(input)
    expect(generated.isError, generated.result).toBeFalsy()
    expect(
      JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)),
    ).toMatchObject({
      size: '1280x720',
      model: config.model,
      quality: 'medium',
    })
    const data = generated.toolUseResult as {
      id: string
      url: string
      thumbnailUrl: string
    }
    expect(data).toEqual({
      id: expect.stringMatching(/^[\w-]+\.png$/),
      sessionId: session.id,
      projectKey: expect.any(String),
      environmentId: 'local',
      createdAt: expect.any(Number),
      url: `/sessions/${session.id}/uploads/${data.id}`,
      thumbnailUrl: expect.any(String),
      filename: 'Wing.png',
      model: config.model,
      width: 1280,
      height: 720,
      quality: 'medium',
      background: 'opaque',
      description: input.description,
      references: [],
      usage: { total_tokens: 381 },
    })
    expect(fs.readdirSync(cwd)).toEqual([])
    expect(hydrateImageBytes(data.url).buffer.equals(png)).toBe(true)
    const thumbnail = hydrateImageBytes(data.thumbnailUrl).buffer
    expect((await sharp(thumbnail).metadata()).width).toBe(640)
    expect(generated.resultBlocks?.[1]).toMatchObject({
      type: 'image',
      source: { data: thumbnail.toString('base64') },
    })
    const message = buildToolMessage([generated])
    const api = projectMessagesForApi([message], {
      supportsImageInput: () => false,
    } as IProvider)
    expect(api).toHaveLength(1)
    expect(JSON.stringify(api)).not.toContain('image-data')
    expect(JSON.stringify(api)).toContain(data.url)
    appendMessage(session.id, {
      role: 'assistant',
      uuid: 'a1',
      content: [{ type: 'tool-call', toolCallId, toolName, input }],
    })
    appendMessage(session.id, message)
    appendMessage(session.id, {
      role: 'user',
      uuid: 'u2',
      content: 'Change the color',
    })
    const transcript = fs.readFileSync(
      getSessionTranscriptPath(session.id)!,
      'utf8',
    )
    for (const text of [transcript, JSON.stringify(toolResult.mock.calls)]) {
      expect(text).toContain(data.url)
      expect(text).not.toContain(config.apiKey)
      expect(text).not.toContain(thumbnail.toString('base64'))
      expect(text).not.toContain(png.toString('base64'))
    }
    forgetSession(session.id)
    const restored = getSession(session.id, { agentHome: root })!
    expect(JSON.stringify(sessionJsonlToUIMessages(restored.id))).toContain(
      data.thumbnailUrl,
    )
    const edit = await toolsFor(restored, false).execute({
      ...input,
      reference_image_paths: [data.url],
    })
    expect(edit.resultBlocks).toBeUndefined()
    expect(edit.toolUseResult).toMatchObject({ references: [data.url] })
    const body = fetchMock.mock.calls[1]?.[1]?.body as FormData
    const file = body.get('image') as Blob
    expect(
      (await sharp(Buffer.from(await file.arrayBuffer())).metadata()).width,
    ).toBe(1280)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    restored.messages.push(
      {
        role: 'user',
        isMeta: true,
        content: IMAGE_REFERENCE_PRELUDE + JSON.stringify([data.url]),
      },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'edit-1',
            toolName,
            input: { ...input, reference_image_paths: [data.url] },
          },
        ],
      },
      buildToolMessage([{ ...edit, toolCallId: 'edit-1' }]),
      { role: 'user', uuid: 'u3', content: 'Continue editing' },
    )
    const fork = forkSession(restored, 'u3').session
    sessions.push(fork.id)
    const forkUrl = data.url.replace(restored.id, fork.id)
    const ui = JSON.stringify(sessionJsonlToUIMessages(fork.id))
    expect(ui).toContain(forkUrl)
    expect(ui).not.toContain(data.url)
    expect(JSON.stringify(fork.messages)).not.toContain(data.url)
    expect(JSON.stringify(restored.messages)).toContain(data.url)
    expect(hydrateImageBytes(forkUrl).buffer.equals(png)).toBe(true)
    const forkTools = toolsFor(fork)
    expect(
      (await forkTools.execute({ ...input, reference_image_paths: [data.url] }))
        .isError,
    ).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const combined = await forkTools.execute({
      ...input,
      reference_image_paths: [
        forkUrl,
        (edit.toolUseResult as { url: string }).url.replace(
          restored.id,
          fork.id,
        ),
      ],
    })
    expect(combined.isError, combined.result).toBeFalsy()
    expect(
      (fetchMock.mock.calls[2]?.[1]?.body as FormData).getAll('image[]'),
    ).toHaveLength(2)
  })

  it('rejects cross-session, out-of-project, non-image and remote URL input without billing', async () => {
    const { execute, tools } = toolsFor(session)
    fs.writeFileSync(path.join(root, 'outside.png'), png)
    fs.writeFileSync(path.join(cwd, 'bad.png'), 'not a picture')
    for (const ref of [
      '/sessions/foreign/uploads/photo.png',
      '../outside.png',
      'bad.png',
      'https://example.com/photo.png',
    ]) {
      const result = await execute({ ...input, reference_image_paths: [ref] })
      expect(result.isError).toBe(true)
    }
    for (const extra of [
      { filename: '../bad.png' },
      { reference_image_paths: ['1', '2', '3'] },
      { aspect_ratio: '9:16' },
    ]) {
      expect(
        (
          await validateToolInput(tools[toolName], toolName, {
            ...input,
            ...extra,
          })
        ).ok,
      ).toBe(false)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('accepts workspace references, but keeps paid calls out of read-only modes', async () => {
    fs.writeFileSync(path.join(cwd, 'wing.png'), png)
    const { execute } = toolsFor(session)
    const edit = await execute({
      ...input,
      reference_image_paths: ['wing.png'],
      background: 'transparent',
    })
    expect(edit.isError, edit.result).toBeFalsy()
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${config.baseURL}/images/edits`)
    for (const mode of ['ask', 'plan'] as const) {
      session.permissionMode.mode = mode
      expect(modeDenial(mode, toolName, () => false)).toBeTruthy()
      expect((await execute(input)).isError).toBe(true)
    }
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('SaveImage', () => {
  it('copies a generated chat image into the project without billing again and never overwrites', async () => {
    const generated = await toolsFor(session).execute(input)
    const { url } = generated.toolUseResult as { url: string }
    expect(generated.result).toContain('SaveImage')
    const registry = new ToolRegistry()
    registry.register(createSaveImageTool())
    const tools = registry.createSplit(
      cwd,
      {
        sessionId: session.id,
        session,
        wire: noopWireEmitter,
        permissionContext: createFilesystemPermissionContext(cwd),
      } as ToolContext,
      {},
    ).active
    const save = (args: Record<string, unknown>) =>
      executeOneTool(
        { toolName: 'SaveImage', toolCallId: 'save-1', input: args },
        tools,
        { toolResult: vi.fn() } as never,
        session.id,
        name => registry.get(name),
      )
    const output_path = 'assets/favicon.png'
    const saved = await save({ image_url: url, output_path })
    expect(saved.isError, saved.result).toBeFalsy()
    expect(saved.result).toContain(output_path)
    expect(fs.readFileSync(path.join(cwd, output_path))).toEqual(png)
    for (const args of [
      { image_url: url, output_path },
      { image_url: '/sessions/foreign/uploads/a.png', output_path: 'b.png' },
      { image_url: 'assets/favicon.png', output_path: 'c.png' },
    ]) {
      expect((await save(args)).isError).toBe(true)
    }
    session.permissionMode.mode = 'plan'
    expect((await save({ image_url: url, output_path: 'd.png' })).isError).toBe(
      true,
    )
    expect(fs.readdirSync(cwd)).toEqual(['assets'])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('GenerateImage project output', () => {
  const output_path = 'public/images/hero.png'
  const request = { ...input, output_path }

  it('creates missing parents, uses the target filename and reports a relative path to both channels', async () => {
    const { execute, toolResult } = toolsFor(session, false)
    const result = await execute({ ...input, output_path: `./${output_path}` })
    expect(result.isError, result.result).toBeFalsy()
    expect(result.result).toContain(output_path)
    expect(result.result).not.toContain(cwd)
    const data = result.toolUseResult as { url: string }
    expect(data).toMatchObject({
      filename: 'hero.png',
      projectPath: output_path,
    })
    expect(data).not.toHaveProperty('saveError')
    expect(toolResult.mock.calls[0]?.[0].tool_use_result).toEqual(data)
    expect(fs.readFileSync(path.join(cwd, output_path))).toEqual(png)
    expect(hydrateImageBytes(data.url).buffer).toEqual(png)
    expect((await execute(request)).isError).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects unsafe paths at schema validation and direct execution without billing', async () => {
    const { execute, tools } = toolsFor(session)
    for (const output_path of [
      '',
      '../out.png',
      'a/../out.png',
      '.git/out.png',
      '.ai-agent/uploads/out.png',
      'x\\out.png',
      'x//out.png',
      '~/out.png',
      '/out.png',
      'C:/out.png',
      'https://test/out.png',
      'out.jpeg',
      '.png',
      'dir/\0.png',
      'dir/.. /out.png',
    ]) {
      const args = { ...input, output_path }
      expect(
        (await validateToolInput(tools[toolName], toolName, args)).ok,
      ).toBe(false)
      expect((await execute(args)).isError).toBe(true)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('checks Write and Edit policy at the gate and again at execution, even with bypass enabled', async () => {
    const definition = createGenerateImageTool(config)
    for (const rule of ['Write(public/**)', 'Edit(public/**)']) {
      const permissionContext = createFilesystemPermissionContext(cwd, {
        mode: 'bypassPermissions',
        deny: [rule],
      })
      const check = (args: unknown) =>
        definition.checkPermissions!(args, { cwd, permissionContext })
      expect(await check(input)).toMatchObject({ behavior: 'allow' })
      expect(await check(request)).toMatchObject({ behavior: 'deny' })
      const { execute } = toolsFor(session, true, { permissionContext })
      expect((await execute(request)).isError).toBe(true)
    }
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform === 'win32')(
    'rejects links, dangling links, directory conflicts and non-directory parents before billing',
    async () => {
      fs.mkdirSync(path.join(cwd, 'dir.png'))
      fs.writeFileSync(path.join(cwd, 'file'), 'original')
      fs.symlinkSync('dir.png', path.join(cwd, 'alias'))
      fs.symlinkSync('missing.png', path.join(cwd, 'dangling.png'))
      fs.symlinkSync(root, path.join(cwd, 'external'))
      const { execute } = toolsFor(session, true, {
        permissionContext: createFilesystemPermissionContext(cwd, {
          extraWriteRoots: [root],
        }),
      })
      for (const output_path of [
        'alias/nested/out.png',
        'external/out.png',
        'dangling.png',
        'dir.png',
        'file/out.png',
      ]) {
        expect((await execute({ ...input, output_path })).isError).toBe(true)
      }
      expect(fetchMock).not.toHaveBeenCalled()
      expect(fs.existsSync(path.join(root, 'out.png'))).toBe(false)
    },
  )

  it('keeps the original and reports a save error if another file wins the race', async () => {
    const file = path.join(cwd, output_path)
    fetchMock.mockImplementationOnce(async () => {
      expect(fs.existsSync(path.dirname(file))).toBe(false)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'winner')
      return Response.json({ data: [{ b64_json: png.toString('base64') }] })
    })
    const result = await toolsFor(session).execute(request)
    expect(result.isError, result.result).toBeFalsy()
    const data = result.toolUseResult as { url: string; saveError: string }
    expect(data).not.toHaveProperty('projectPath')
    expect(data.saveError).toContain(output_path)
    expect(result.result).toContain(data.saveError)
    expect(result.result).toContain('Do not regenerate')
    expect(hydrateImageBytes(data.url).buffer).toEqual(png)
    expect(fs.readFileSync(file, 'utf8')).toBe('winner')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('fails closed for an unavailable worker and never falls back to the host after losing an acknowledgment', async () => {
    const local = cwd
    cwd = cwd.replace(/^[A-Za-z]:/, '').replaceAll('\\', '/')
    const environmentId = 'ssh:test'
    session.workspace = { environmentId, cwd }
    expect((await toolsFor(session).execute(request)).isError).toBe(true)
    const assertInWorkspace = vi.fn()
    const execution = {
      environmentId,
      resolve: path.posix.resolve,
      assertInWorkspace,
    } as unknown as WorkerExecutionBackend
    const { execute } = toolsFor(session, false, { execution })
    expect((await execute(request)).isError).toBe(true)
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('Unknown op'))
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new WorkerChannelLostError())
    execution.createWorkspaceFile = create
    expect((await execute(request)).isError).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()
    const result = await execute(request)
    const file = path.posix.join(cwd, output_path)
    expect(assertInWorkspace).toHaveBeenCalledWith(cwd, file, 'write')
    expect(create).toHaveBeenNthCalledWith(2, file, null)
    expect(create).toHaveBeenNthCalledWith(3, file, png)
    expect(result.isError, result.result).toBeFalsy()
    expect(result.toolUseResult).toMatchObject({
      saveError: expect.any(String),
      environmentId,
    })
    expect(result.toolUseResult).not.toHaveProperty('projectPath')
    expect(fs.readdirSync(local)).toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform === 'win32')(
    'preflights and exclusively creates PNG bytes through a bound remote worker',
    async () => {
      cwd = fs.realpathSync(cwd)
      const environmentId = 'ssh:test'
      const workspace = { cwd, environmentId }
      session.workspace = workspace
      const child = spawn(process.execPath, [
        '--import',
        'tsx',
        'src/worker/entry.ts',
        '--stdio',
      ])
      const port = new StdioRuntimePort({
        workspace,
        child,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
      })
      const execution = new WorkerExecutionBackend(
        environmentId,
        port,
        'posix',
        cwd,
      )
      try {
        await bindStdioRuntime(port, workspace, 10_000)
        const { execute } = toolsFor(session, true, { execution })
        const file = path.join(cwd, output_path)
        const outside = path.join(root, 'outside.png')
        await expect(
          execution.createWorkspaceFile(outside, png),
        ).rejects.toThrow()
        fs.symlinkSync(cwd, path.join(cwd, 'alias'))
        expect(
          (await execute({ ...input, output_path: 'alias/out.png' })).isError,
        ).toBe(true)
        expect(fetchMock).not.toHaveBeenCalled()
        const result = await execute(request)
        expect(result.isError, result.result).toBeFalsy()
        expect(result.toolUseResult).toMatchObject({
          projectPath: output_path,
          environmentId,
        })
        expect((await execute(request)).isError).toBe(true)
        await expect(
          execution.createWorkspaceFile(file, Buffer.from('overwrite')),
        ).rejects.toThrow()
        expect(fs.readFileSync(file)).toEqual(png)
        const swapped = path.join(cwd, 'swapped')
        await execution.createWorkspaceFile(
          path.join(swapped, 'unsafe.png'),
          null,
        )
        fs.symlinkSync(root, swapped)
        await expect(
          execution.createWorkspaceFile(path.join(swapped, 'unsafe.png'), png),
        ).rejects.toThrow()
        expect(fs.existsSync(path.join(root, 'unsafe.png'))).toBe(false)
        expect(fetchMock).toHaveBeenCalledTimes(1)
      } finally {
        execution.dispose()
        await port.close()
      }
    },
    15_000,
  )
})
