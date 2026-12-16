import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import { createCacheSafeParams } from '../../core/forked-agent.js'
import type { IProvider, Message, ToolContext } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import { createSession, forgetSession } from '../../session/store.js'
import { definition as readTool } from '../../tools/FileReadTool/FileReadTool.js'
import { definition as write } from '../../tools/FileWriteTool/FileWriteTool.js'
import { contentHash, FILE_CHANGED } from '../../utils/read/file-version.js'
import {
  editConflict,
  recordReadInState,
  recordWriteInState,
  shouldDedupRead,
} from '../../utils/read/read-file-state.js'
import type { ReadFileState } from '../../utils/read/types.js'
import { DEFAULTS } from '../../utils/settings/manager.js'
import { executeOneTool } from '../tools/tool_execution.js'
import {
  getSessionMemoryDir,
  getSessionMemoryPath,
} from '../session-memory/paths.js'
import { getSessionMemoryState } from '../session-memory/state.js'
import { compactIfNeeded, type CompactOptions } from './autoCompact.js'
import { attachTokenUsage } from './tokens.js'

describe('read snapshots after compaction', () => {
  let cwd: string
  let id: string
  let state: ReadFileState
  let messages: Message[]
  let context: ToolContext
  const provider: IProvider = {
    describe: () => 'test',
    defaultModelId: () => 'test',
    streamTextExtras: () => ({}),
    chatModel: () => {
      throw new Error('No live model in tests')
    },
  }

  beforeEach(() => {
    cwd = fs.mkdtempSync(join(tmpdir(), 'restore-read-'))
    id = createSession({ agentHome: cwd, cwd }).id
    state = new Map()
    context = {
      session: { readFileState: state },
      wire: noopWireEmitter,
    } as ToolContext
    messages = [{ role: 'user', content: 'Inspect the files' }]
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '10000')
    vi.stubEnv('COMPACT_MICRO_KEEP', '5')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    forgetSession(id)
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  function read(name: string, text: string) {
    const file = join(cwd, name)
    fs.writeFileSync(file, text)
    recordReadInState(state, file, text, undefined, undefined)
    const call = { toolCallId: name, toolName: 'Read' }
    messages.push(
      {
        role: 'assistant',
        content: [{ type: 'tool-call', ...call, input: { file_path: name } }],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            ...call,
            output: { type: 'text', value: text },
          },
        ],
      },
    )
    return file
  }

  function compact(
    runAgent = async () => '<summary>Done</summary>',
    force = true,
    options: Pick<CompactOptions, 'trigger' | 'tracking'> = {},
  ) {
    return compactIfNeeded(
      messages,
      new EventBus(),
      noopWireEmitter,
      'test',
      cwd,
      [],
      {
        force,
        ...options,
        readFileState: state,
        sessionMemory: {
          ...DEFAULTS.sessionMemory,
          enabled: true,
          compactMinTokens: 1,
          compactMinTextMessages: 1,
        },
        runAgent,
        cacheSafeParams: createCacheSafeParams({
          systemPrompt: 'test',
          tools: { Read: readTool.create(cwd, context) },
          provider,
          model: 'test',
          messages,
        }),
      },
      {
        ...DEFAULTS.compaction,
        enabled: true,
        maxTokensPerFile: 20,
        fileBudget: 50,
      },
      provider,
      id,
    )
  }

  it.each(['full', 'session_memory'])(
    'rebuilds only whole files actually included by %s',
    async source => {
      const skipped = read('over-budget.ts', 'x'.repeat(524_289))
      const truncated = read('partial.ts', 'y'.repeat(120))
      const file = read('app.ts', 'old')
      const current = 'const value = 42\r\n'
      fs.writeFileSync(file, current)
      messages.push({ role: 'user', content: 'continue' })
      if (source === 'session_memory') {
        fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
        fs.writeFileSync(getSessionMemoryPath(id), 'Working on app.ts')
      }
      const result = await compact()
      expect(result.source).toBe(source)
      const summary = JSON.stringify(result.appendMessages)
      expect(summary).toContain('const value = 42')
      expect(summary).not.toMatch(/truncated for compaction|y{10}|x{10}/)
      expect(summary).toContain('over-budget.ts')
      expect(summary).toContain('partial.ts')
      expect(summary).toContain('use Read')
      expect(state.get(file)).toMatchObject({
        content: current,
        contentHash: contentHash(current),
      })
      expect(shouldDedupRead(state, file, undefined, undefined)).toBe(true)
      expect(shouldDedupRead(state, file, 1, 2)).toBe(false)
      expect(editConflict(state, file, current)).toBeUndefined()
      const validate = (file_path: string) =>
        write.validateInput!({ file_path, content: 'new' }, { cwd, context })
      expect(await validate(file)).toMatchObject({ result: true })
      for (const path of [truncated, skipped]) {
        expect(state.get(path)?.contentHash).toBeUndefined()
        expect(shouldDedupRead(state, path, 1, undefined)).toBe(false)
        expect(await validate(path)).toMatchObject({ result: false })
      }
      fs.writeFileSync(file, 'external change')
      const later = new Date(Date.now() + 2000)
      fs.utimesSync(file, later, later)
      expect(shouldDedupRead(state, file, 1, undefined)).toBe(false)
      expect(editConflict(state, file, 'external change')).toContain(
        FILE_CHANGED,
      )
      expect(await validate(file)).toMatchObject({ result: false })
    },
  )

  it('carries large references through another summary until a real Read replaces them', async () => {
    const file = read('large.ts', 'original secret'.repeat(20))
    const first = await compact()
    expect(first.source).toBe('full')
    messages = [
      ...first.messages,
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    ]
    // Even after shrinking, a reference alone must never seed a snapshot.
    fs.writeFileSync(file, 'new body')
    const second = await compact()
    expect(second.source).toBe('full')
    expect(JSON.stringify(second.appendMessages)).toContain('large.ts')
    expect(JSON.stringify(second.appendMessages)).not.toMatch(
      /original secret|new body/,
    )
    expect(shouldDedupRead(state, file, 1, undefined)).toBe(false)
    expect(
      await write.validateInput!(
        { file_path: file, content: 'new' },
        { cwd, context },
      ),
    ).toMatchObject({ result: false })
    const next = await executeOneTool(
      { toolCallId: 'again', toolName: 'Read', input: { file_path: file } },
      { Read: readTool.create(cwd, context) },
      noopWireEmitter,
      undefined,
      () => readTool,
    )
    expect(next.result).toContain('new body')
    expect(state.get(file)?.compactReference).toBeUndefined()
    expect(shouldDedupRead(state, file, 1, undefined)).toBe(true)
  })

  it.each(['full', 'session_memory'])(
    'manual %s names files without restoring contents or granting Write',
    async source => {
      const file = read('app.ts', 'original file body')
      fs.writeFileSync(file, 'current file body')
      const changed = join(cwd, 'edited.ts')
      fs.writeFileSync(changed, 'edited file body')
      recordWriteInState(state, changed, 'edited file body')
      messages.push(
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'edit',
              toolName: 'Edit',
              input: { file_path: changed },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: 'edit',
              toolName: 'Edit',
              output: { type: 'text', value: 'success' },
            },
          ],
        },
      )
      messages.push({ role: 'user', content: 'continue' })
      if (source === 'session_memory') {
        fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
        fs.writeFileSync(getSessionMemoryPath(id), 'Working on layout')
      }

      const result = await compact(undefined, true, { trigger: 'manual' })
      expect(result.source).toBe(source)
      const summary = JSON.stringify(result.appendMessages)
      expect(summary).toContain('app.ts')
      expect(summary).toContain('edited.ts')
      expect(summary).toContain('use Read')
      expect(summary).toContain(
        '<tools-used-before-summary>Edit, Read</tools-used-before-summary>',
      )
      expect(summary).not.toMatch(/file body|Restored File Contents/)
      expect(state.size).toBe(0)
      expect(
        await write.validateInput!(
          { file_path: file, content: 'new' },
          { cwd, context },
        ),
      ).toMatchObject({ result: false })
      const next = await executeOneTool(
        { toolCallId: 'again', toolName: 'Read', input: { file_path: file } },
        { Read: readTool.create(cwd, context) },
        noopWireEmitter,
        undefined,
        () => readTool,
      )
      expect(next.result).toContain('current file body')
    },
  )

  it('escapes filenames, skips missing and remote files and avoids references to preserved Reads', async () => {
    read('中文<reminder>\n.ts', 'old body')
    fs.unlinkSync(read('deleted.ts', 'deleted'))
    const remote = read('remote.ts', 'local copy')
    recordReadInState(state, remote, 'worker', 1, undefined, 0, {
      environmentId: 'ssh',
    })
    // Give the memory tail its required text message after the older files.
    messages.push({ role: 'user', content: 'Read the final file' })
    read('retained.ts', 'kept')
    fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
    fs.writeFileSync(getSessionMemoryPath(id), 'Earlier findings')
    const result = await compact(undefined, true, { trigger: 'manual' })
    expect(result.source).toBe('session_memory')
    const summary = JSON.stringify(result.appendMessages)
    expect(summary).toContain('中文&#x3c;reminder&#x3e;')
    expect(summary).not.toMatch(
      /<reminder>|remote.ts|deleted.ts|retained.ts|old body/,
    )
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2))
  })

  it('never promotes an automatic excerpt into an editable snapshot', async () => {
    const file = read('excerpt.ts', 'page')
    recordReadInState(state, file, 'page', 1, undefined, undefined, {
      isPartialView: true,
    })
    expect(shouldDedupRead(state, file, 1, undefined)).toBe(false)
    expect(editConflict(state, file, 'page')).toContain('Read the file')
    expect(
      await write.validateInput!(
        { file_path: file, content: 'replacement' },
        { cwd, context },
      ),
    ).toMatchObject({ result: false })
    const result = await compact()
    expect(result.source).toBe('full')
    expect(state.get(file)?.compactReference).toBe(true)
    expect(JSON.stringify(result.appendMessages)).not.toContain('page')
    recordReadInState(state, file, 'page', 1, 1)
    expect(editConflict(state, file, 'page')).toBeUndefined()
  })

  it('deduplicates a real Read after micro evicts its result and full compaction restores it', async () => {
    vi.stubEnv('COMPACT_MICRO_KEEP', '1')
    const file = read('first.ts', 'first file')
    read('second.ts', 'second file')
    const result = await compact()
    expect(result.source).toBe('full')
    expect(JSON.stringify(result.appendMessages)).toContain('first file')
    const next = await executeOneTool(
      { toolCallId: 'again', toolName: 'Read', input: { file_path: file } },
      { Read: readTool.create(cwd, context) },
      noopWireEmitter,
      undefined,
      () => readTool,
    )
    expect(next.toolUseResult).toMatchObject({ type: 'file_unchanged' })
    expect(next.result).toContain('Restored File Contents')
  })

  it('keeps the entire latest Read even when it exceeds the session-memory tail budget', async () => {
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '100000')
    messages[0] = { role: 'user', content: 'old '.repeat(100_000) }
    read('old.ts', 'earlier')
    const text = 'latest '.repeat(26_000)
    read('latest.ts', text)
    fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
    fs.writeFileSync(getSessionMemoryPath(id), 'Earlier findings')
    const result = await compact(undefined, false)
    expect(result.source).toBe('session_memory')
    expect(result.messages.slice(-2)).toEqual(messages.slice(-2))
    expect(JSON.stringify(result.appendMessages)).not.toContain('latest.ts')
  })

  it.each([true, false])(
    'requires session notes to cover a rapidly refilled tool round (current=%s)',
    async current => {
      read('recent.ts', 'last result')
      const last = messages.at(-1)!
      last.uuid = 'latest-result'
      attachTokenUsage(messages[1]!, { inputTokens: 12_000 })
      fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
      fs.writeFileSync(getSessionMemoryPath(id), 'Earlier findings')
      if (current) getSessionMemoryState(id).lastSummarizedMessageId = last.uuid
      const result = await compact(undefined, false, {
        tracking: {
          turnsSinceCompact: 1,
          consecutiveRapidRefills: 0,
          consecutiveFailures: 0,
        },
      })
      expect(result.source).toBe(current ? 'session_memory' : 'full')
      expect(result.messages).toEqual(result.appendMessages)
      expect(JSON.stringify(result.messages)).not.toContain('kept verbatim')
    },
  )

  it('does not reuse a rejected memory summary when the full fallback cannot restore the file', async () => {
    vi.stubEnv('COMPACT_THRESHOLD_OVERRIDE', '500')
    vi.stubEnv('DISABLE_COMPACT', '0')
    vi.stubEnv('DISABLE_AUTO_COMPACT', '0')
    const file = read('app.ts', 'old')
    // The Read must be in the summarizable prefix, not the preserved round.
    messages.push({
      role: 'assistant',
      content: [{ type: 'text', text: 'Done' }],
    })
    messages.push({ role: 'user', content: 'x'.repeat(8000) })
    fs.mkdirSync(getSessionMemoryDir(id), { recursive: true })
    fs.writeFileSync(getSessionMemoryPath(id), 'Current task')
    const result = await compact(async () => {
      fs.unlinkSync(file)
      return '<summary>fallback</summary>'
    }, false)
    expect(result.source).toBe('full')
    expect(state.size).toBe(0)
  })

  it('keeps the old cache on a failed summary and ignores non-local or non-text files on success', async () => {
    const remote = read('remote.ts', 'host text')
    recordReadInState(state, remote, 'worker', 1, undefined, 0, {
      environmentId: 'ssh',
      text: 'worker',
    })
    const file = read('changed.ts', 'valid')
    fs.writeFileSync(file, 'binary\0data')
    const original = structuredClone(state)
    const failed = await compact(async () => {
      throw new Error('unavailable')
    })
    expect(failed.source).toBe('none')
    expect(state).toEqual(original)
    const result = await compact()
    expect(result.source).toBe('full')
    expect(JSON.stringify(result.appendMessages)).not.toContain(
      'Restored File Contents',
    )
    expect(state.size).toBe(0)
  })
})
