import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { MockLanguageModelV3 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import { createCompactBoundaryMessage } from '../../core/messages/compact-boundary.js'
import type { Message, ToolResultPart } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import {
  getSessionDataDir,
  getToolResultFilePath,
  registerSessionLocation,
  unregisterSessionLocation,
} from '../../session/paths.js'
import { recordReadInState } from '../../utils/read/read-file-state.js'
import type { ReadFileState } from '../../utils/read/types.js'
import { DEFAULTS } from '../../utils/settings/manager.js'
import { getSuccessfulMemoryWritePathsSince } from '../auto-memory/extract.js'
import {
  buildPersistedReference,
  setToolResultsHostOnly,
} from '../tool-storage/index.js'
import { compactIfNeeded } from './autoCompact.js'
import {
  applyMicroCompactProjection,
  microCompact,
  rebaseMicroCompactState,
  resetMicroCompactState,
} from './microCompact.js'
import { estimateConversationTokens } from './tokens.js'

function result(
  toolName: string,
  value: string,
  toolCallId = toolName,
): ToolResultPart {
  return {
    type: 'tool-result',
    toolName,
    toolCallId,
    output: { type: 'text', value },
  }
}

describe('micro-compaction result policy', () => {
  const session = 'micro-policy'
  let root: string
  let stateFile: string
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'micro-policy-'))
    registerSessionLocation(session, { agentHome: root, projectKey: 'test' })
    stateFile = path.join(getSessionDataDir(session), 'micro-compact.json')
  })
  afterEach(() => {
    resetMicroCompactState(session)
    unregisterSessionLocation(session)
    setToolResultsHostOnly(session, false)
    fs.rmSync(root, { recursive: true, force: true })
  })

  it('ignores stale snapshots without losing the rebased tail in memory or on disk', () => {
    const history: Message[] = ['head', 'tail'].map(id => ({
      role: 'tool',
      uuid: id,
      content: [result('Read', id.repeat(1000), id)],
    }))
    const projected = microCompact(history, 0, session).messages
    const boundary = createCompactBoundaryMessage('auto', 2000)
    const current = [boundary, ...history.slice(1)]
    rebaseMicroCompactState(session, projected.slice(1), current)
    const saved = fs.readFileSync(stateFile, 'utf8')
    expect(JSON.parse(saved)).toMatchObject({
      boundaryUuid: boundary.uuid,
      results: [{ messageUuid: 'tail' }],
    })
    for (const cold of [false, true]) {
      if (cold) resetMicroCompactState(session)
      expect(applyMicroCompactProjection(history, session)).toBe(history)
      expect(fs.readFileSync(stateFile, 'utf8')).toBe(saved)
      expect(applyMicroCompactProjection(current, session)).toEqual([
        boundary,
        projected[1],
      ])
    }
  })

  it.each(['stop', 'length', 'failure'] as const)(
    'discards a projection only after a successful full summary without a tail (%s)',
    async finish => {
      const messages: Message[] = [
        { role: 'user', uuid: 'u', content: 'Run it' },
        {
          role: 'assistant',
          uuid: 'a',
          content: [
            {
              type: 'tool-call',
              toolName: 'Bash',
              toolCallId: 'Bash',
              input: { command: 'echo test' },
            },
          ],
        },
        {
          role: 'tool',
          uuid: 't',
          content: [result('Bash', 'x'.repeat(3000))],
        },
        {
          role: 'assistant',
          uuid: 'done',
          content: [{ type: 'text', text: 'Done' }],
        },
      ]
      const projected = microCompact(messages, 0, session).messages
      const model = new MockLanguageModelV3({
        doGenerate: async () => {
          if (finish === 'failure') throw new Error('summary failed')
          return {
            content: [{ type: 'text', text: '<summary>Done</summary>' }],
            finishReason: { unified: finish, raw: finish },
            usage: {
              inputTokens: {
                total: 100,
                noCache: 100,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 10, text: 10, reasoning: 0 },
            },
            warnings: [],
          }
        },
      })
      const outcome = await compactIfNeeded(
        messages,
        new EventBus(),
        noopWireEmitter,
        'test',
        root,
        [],
        { force: true, trigger: 'manual', instructions: 'Summarize' },
        { ...DEFAULTS.compaction, maxFilesToRestore: 0 },
        {
          chatModel: () => model,
          streamTextExtras: () => ({}),
          defaultModelId: () => 'test',
          describe: () => 'test',
        },
        session,
      )
      expect(model.doGenerateCalls).toHaveLength(1)
      expect(outcome.source).toBe(finish === 'stop' ? 'full' : 'none')
      expect(fs.existsSync(stateFile)).toBe(finish !== 'stop')
      const expected = finish === 'stop' ? messages : projected
      expect(applyMicroCompactProjection(messages, session)).toEqual(expected)
      resetMicroCompactState(session)
      expect(applyMicroCompactProjection(messages, session)).toEqual(expected)
    },
  )

  it('keeps short receipts even when a fallback marker would be shorter', () => {
    const messages: Message[] = [
      {
        role: 'tool',
        uuid: 'results',
        content: [
          result('Write', 'Wrote app.ts (30 lines)'),
          result('Edit', 'Edited app.ts: 1 replacement(s)'),
          result('Bash', 'x'.repeat(63)),
        ],
      },
    ]
    for (const id of [undefined, session]) {
      const compacted = microCompact(messages, 0, id)
      expect(compacted.messages).toBe(messages)
      expect(compacted).toMatchObject({ cleared: 0, tokensFreed: 0 })
    }
    expect(fs.existsSync(getSessionDataDir(session))).toBe(false)
  })

  it.each([false, true])(
    'requires positive savings before writing or evicting Read (hostOnly=%s)',
    hostOnly => {
      setToolResultsHostOnly(session, hostOnly)
      const file = path.join(root, 'file.txt')
      const sidecar = getToolResultFilePath(session, 'Read')
      const length = buildPersistedReference(
        sidecar,
        'Read',
        300,
        hostOnly,
      ).length
      const text = 'x'.repeat(length)
      const readFileState: ReadFileState = new Map()
      recordReadInState(readFileState, file, text, 1, undefined, 1)
      const messages: Message[] = [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: 'Read',
              toolName: 'Read',
              input: { file_path: file },
            },
          ],
        },
        { role: 'tool', uuid: 'results', content: [result('Read', text)] },
      ]
      const compacted = microCompact(messages, 0, session, { readFileState })
      expect(compacted.messages).toBe(messages)
      expect(compacted).toMatchObject({
        cleared: 0,
        tokensFreed: 0,
        clearedReadAbsPaths: [],
      })
      expect(readFileState.has(file)).toBe(true)
      expect(fs.existsSync(sidecar)).toBe(false)
      expect(fs.existsSync(stateFile)).toBe(false)
    },
  )

  it('keeps denied and legacy failed writes out of successful memory writes, including on reload', () => {
    const content = [
      result('Write', `Error: ${'failed'.repeat(500)}`),
      { ...result('Edit', 'User denied edit'.repeat(200)), isError: true },
    ]
    const messages: Message[] = [
      {
        role: 'assistant',
        content: content.map(({ toolName, toolCallId }) => ({
          type: 'tool-call',
          toolName,
          toolCallId,
          input: { file_path: path.join(root, `${toolName}.md`) },
        })),
      },
      { role: 'tool', uuid: 'results', content },
      {
        role: 'assistant',
        uuid: 'old',
        content: [],
        usage: { inputTokens: 123 },
      },
    ]
    expect(microCompact(messages, 0, session).messages).toBe(messages)
    expect(fs.existsSync(getSessionDataDir(session))).toBe(false)
    fs.mkdirSync(path.dirname(stateFile), { recursive: true })
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        version: 1,
        results: content.map(({ toolCallId }) => ({
          messageUuid: 'results',
          toolCallId,
          replacement: 'cleared',
        })),
      }),
    )
    const restored = applyMicroCompactProjection(messages, session)
    expect(restored[1]).toBe(messages[1])
    expect(restored[2]).toHaveProperty('usage', undefined)
    expect(
      getSuccessfulMemoryWritePathsSince(restored, undefined, root),
    ).toEqual([])
    expect(JSON.parse(fs.readFileSync(stateFile, 'utf8')).results).toEqual([])
  })

  it('uses invocation order for mixed MCP and Read calls regardless of completion order', () => {
    const raw = 'x'.repeat(3000)
    const mcp = result('mcp__docs__search', raw)
    const read = result('Read', raw)
    const messages: Message[] = [
      {
        role: 'assistant',
        content: [mcp, read].map(({ toolName, toolCallId }) => ({
          type: 'tool-call',
          toolName,
          toolCallId,
          input: { file_path: 'file.txt' },
        })),
      },
      { role: 'tool', uuid: 'results', content: [read, mcp] },
    ]
    const compacted = microCompact(messages, 1, session)
    expect(compacted.cleared).toBe(1)
    expect(compacted.messages[0]).toBe(messages[0])
    expect(compacted.clearedReadAbsPaths).toEqual([])
    expect(
      fs.readFileSync(getToolResultFilePath(session, mcp.toolCallId), 'utf8'),
    ).toBe(raw)
    expect(fs.existsSync(getToolResultFilePath(session, read.toolCallId))).toBe(
      false,
    )
    expect(microCompact(compacted.messages, 1, session).cleared).toBe(0)
  })

  it.each(['missing location', 'write failure'])(
    'can replay the fallback marker after a %s',
    reason => {
      if (reason === 'missing location') {
        unregisterSessionLocation(session)
      } else {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true })
        fs.writeFileSync(path.join(path.dirname(stateFile), 'tool-results'), '')
      }
      const messages: Message[] = [
        {
          role: 'tool',
          uuid: 'results',
          content: [result('Bash', 'x'.repeat(3000))],
        },
      ]
      const compacted = microCompact(messages, 0, session)
      expect(compacted.cleared).toBe(1)
      expect(compacted.tokensFreed).toBeGreaterThan(0)
      if (reason === 'write failure') resetMicroCompactState(session)
      expect(applyMicroCompactProjection(messages, session)).toEqual(
        compacted.messages,
      )
    },
  )

  it('counts image costs without writing base64 to text sidecars', () => {
    const messages: Message[] = [
      {
        role: 'tool',
        uuid: 'results',
        content: [
          {
            ...result('browser_snapshot', ''),
            output: {
              type: 'content',
              value: [
                { type: 'image-data', data: 'YWJj', mediaType: 'image/png' },
              ],
            },
          },
        ],
      },
    ]
    const compacted = microCompact(messages, 0, session)
    expect(compacted.cleared).toBe(1)
    expect(compacted.tokensFreed).toBeGreaterThan(0)
    expect(compacted.tokensFreed).toBe(
      estimateConversationTokens(messages) -
        estimateConversationTokens(compacted.messages),
    )
    expect(
      fs.readFileSync(
        getToolResultFilePath(session, 'browser_snapshot'),
        'utf8',
      ),
    ).toBe('[image]')
  })
})
