import { createAnthropic } from '@ai-sdk/anthropic'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createAssistantMessage } from '../../core/message-factory.js'
import type { Message, Session } from '../../core/types.js'
import { resyncDerivedSessionState } from '../../session/store.js'
import type { IProvider } from '../llm/types.js'
import {
  consumeMemoryPrefetchIfReady,
  startRelevantMemoryPrefetch,
  type StartPrefetchOpts,
} from './prefetch.js'
import { findRelevantMemories } from './findRelevant.js'
import * as scan from './scan.js'
import {
  clearAllAutoMemoryState,
  getAutoMemoryState,
  resetAutoMemoryState,
  resetMemorySelector,
} from './state.js'

const dirs: string[] = []
function directory() {
  const dir = mkdtempSync(join(tmpdir(), 'baize-selector-'))
  dirs.push(dir)
  return dir
}

function topic(dir: string, file: string, description: string) {
  writeFileSync(
    join(dir, file),
    `---\ndescription: ${description}\n---\nprivate body of ${file}`,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
  clearAllAutoMemoryState()
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

type Block = { text: string; cache_control?: { type: string } }
type Request = {
  system: Block[]
  messages: { role: string; content: Block[] }[]
}

/** Exercise real SDK serialization without calling a model. */
function fixture() {
  const dir = directory()
  topic(dir, 'expiry.md', '登录凭证的有效期')
  topic(dir, 'renew.md', '登录凭证的续期规则')
  const requests: Request[] = []
  const replies: string[][] = []
  const client = createAnthropic({
    apiKey: 'mock',
    fetch: async (_, init) => {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [
          {
            type: 'text',
            text: JSON.stringify({ selected_memories: replies.shift() ?? [] }),
          },
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 5 },
      })
    },
  })
  const provider: IProvider = {
    chatModel: id => client(id),
    streamTextExtras: () => ({}),
    cacheControlOptions: () => ({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    }),
    defaultModelId: () => 'claude-sonnet-4-6',
    describe: () => 'offline',
  }
  const opts: StartPrefetchOpts = {
    config: {
      enabled: true,
      extractEveryNTurns: 1,
      cacheSafe: true,
      prefetchEnabled: true,
      prefetchModelTier: 'small',
    },
    provider,
    modelId: provider.defaultModelId(),
    sessionId: 'one',
    memPath: dir,
  }
  async function recall(
    queryText: string,
    messages: Message[] = [],
    overrides: Partial<StartPrefetchOpts> = {},
  ) {
    const handle = startRelevantMemoryPrefetch(messages, {
      ...opts,
      queryText,
      ...overrides,
    })!
    try {
      await handle.promise
      return await consumeMemoryPrefetchIfReady(handle, undefined, 0)
    } finally {
      handle.dispose()
    }
  }
  return { dir, requests, replies, opts, recall }
}

describe('session memory selector', () => {
  it('reads headers across chunks but stops at 30 lines without changing extraction scans', () => {
    const dir = directory()
    const description = '中'.repeat(1600)
    topic(dir, 'chunk.md', description)
    writeFileSync(
      join(dir, 'long.md'),
      `---\n${'# comment\n'.repeat(30)}description: beyond header\n---\n`,
    )
    const headers = scan.scanMemoryFiles(dir, { headerOnly: true })
    expect(headers.find(m => m.filename === 'chunk.md')?.description).toBe(
      description,
    )
    expect(headers.find(m => m.filename === 'long.md')?.description).toBeNull()
    expect(
      scan.scanMemoryFiles(dir).find(m => m.filename === 'long.md')
        ?.description,
    ).toBe('beyond header')
  })

  it('scans once, reuses the full manifest and sends only the selector conversation', async () => {
    const { requests, replies, recall } = fixture()
    const scans = vi.spyOn(scan, 'scanMemoryFiles')
    replies.push(
      ['expiry.md'],
      ['expiry.md', 'renew.md', 'renew.md', 'unknown.md'],
    )
    const first = await recall('上次我们决定登录后多久过期？')
    expect(first).toHaveLength(1)
    const second = await recall('那它过期以后之前约定怎么续期？', [
      ...first,
      createAssistantMessage([{ type: 'text', text: 'private main answer' }]),
    ])
    expect(second[0]?.attachment).toMatchObject({
      type: 'relevant_memories',
      memories: [
        { content: expect.stringContaining('private body of renew.md') },
      ],
    })
    expect(scans).toHaveBeenCalledTimes(1)
    const [initial, next] = requests
    const marker = { type: 'ephemeral' }
    expect(initial!.system[0]!.cache_control).toEqual(marker)
    const blocks = next!.messages.flatMap(m => m.content)
    expect(blocks[0]).toEqual(initial!.messages[0]!.content[0])
    expect(blocks[0]!.text).toContain('expiry.md')
    expect(blocks[0]!.text).toContain('renew.md')
    expect(blocks.map(b => b.cache_control)).toEqual([
      marker,
      undefined,
      undefined,
      marker,
    ])
    expect(blocks[1]!.text).toContain('多久过期')
    expect(JSON.parse(blocks[2]!.text)).toEqual({
      selected_memories: ['expiry.md'],
    })
    expect(blocks[3]!.text).toContain('怎么续期')
    expect(JSON.stringify(requests)).not.toContain('private')
    await recall('还有什么需要注意的事情吗？', [...first, ...second])
    expect(requests).toHaveLength(2)
  })

  it('recalls a tagged filename once and replays only the canonical filename', async () => {
    const { dir, requests, replies, recall } = fixture()
    writeFileSync(
      join(dir, 'note-a.md'),
      '---\ntype: project\ndescription: 通行证有效期\n---\nPINE-7329',
    )
    replies.push(['[project] note-a.md', '[project] missing.md'])
    const first = await recall('之前我们约定的登录通行证有效期是多少？')
    expect(first[0]?.attachment).toMatchObject({
      memories: [
        {
          path: join(dir, 'note-a.md'),
          content: expect.stringContaining('PINE-7329'),
        },
      ],
    })
    replies.push(['[project] note-a.md', 'note-a.md'])
    expect(await recall('那它过期之后怎么办？', first)).toEqual([])
    const answer = requests[1]!.messages.find(m => m.role === 'assistant')!
    expect(JSON.parse(answer.content[0]!.text)).toEqual({
      selected_memories: ['note-a.md'],
    })
  })

  it('only accepts listed labels and prefers literal filenames over a tag interpretation', async () => {
    const { dir, opts } = fixture()
    for (const file of ['note.md', 'other.md']) {
      writeFileSync(join(dir, file), '---\ntype: project\n---\nbody')
    }
    topic(dir, '[project] other.md', 'literal name')
    const hits = await findRelevantMemories('test query', dir, {
      ...opts,
      selectFn: async () => [
        '[feedback] note.md',
        '[unknown] expiry.md',
        '[project] expiry.md',
        '[project] ../note.md',
        '[project] other.md',
        'note.md',
        '[project] note.md',
      ],
    })
    expect(hits.map(m => m.path)).toEqual([
      join(dir, '[project] other.md'),
      join(dir, 'note.md'),
    ])
  })

  it('isolates sessions and directories; a new file appears after a reset, not mid-manifest', async () => {
    const { dir, requests, recall } = fixture()
    await recall('first question')
    topic(dir, 'package-manager.md', 'new preference')
    await recall('second question')
    expect(JSON.stringify(requests[1])).not.toContain('package-manager.md')
    await recall('other session', [], { sessionId: 'two' })
    expect(JSON.stringify(requests[2])).toContain('package-manager.md')
    expect(JSON.stringify(requests[2])).not.toContain('first question')
    const other = directory()
    await recall('empty directory', [], { memPath: other })
    expect(requests).toHaveLength(3)
    topic(other, 'other.md', 'other preference')
    await recall('different directory', [], { memPath: other })
    expect(JSON.stringify(requests[3])).toContain('other.md')
    expect(JSON.stringify(requests[3])).not.toContain('expiry.md')
    const state = getAutoMemoryState('one')
    state.lastAutoMemoryMessageUuid = 'keep'
    resetMemorySelector('one')
    await recall('after compaction')
    expect(JSON.stringify(requests[4])).toContain('package-manager.md')
    expect(JSON.stringify(requests[4])).not.toContain('second question')
    expect(state.lastAutoMemoryMessageUuid).toBe('keep')
    resyncDerivedSessionState({ id: 'one', messages: [] } as unknown as Session)
    expect(state.selector.stateByDir.size).toBe(0)
    expect(getAutoMemoryState('two').selector.stateByDir.size).toBe(1)
  })

  it('reuses a fast hit scan without recording a synthetic selection', async () => {
    const { dir, opts, requests, recall } = fixture()
    const scans = vi.spyOn(scan, 'scanMemoryFiles')
    const fast = startRelevantMemoryPrefetch([], {
      ...opts,
      queryText: 'expiry.md',
    })!
    expect(fast.immediateStrong).toBe(true)
    expect(await fast.promise).toEqual([])
    fast.dispose()
    await recall('what about the next step')
    expect(scans).toHaveBeenCalledExactlyOnceWith(dir, { headerOnly: true })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.messages.map(m => m.role)).toEqual(['user'])
  })

  it('ignores late responses after reset or abort, including settled but unconsumed attachments', async () => {
    const { opts, dir } = fixture()
    const selector = getAutoMemoryState('one').selector
    const delayed = () =>
      startRelevantMemoryPrefetch([], {
        ...opts,
        queryText: 'which option',
        selectFn: async () => ['renew.md'],
      })!
    const stale = delayed()
    resetMemorySelector('one')
    const aborted = delayed()
    aborted.dispose()
    expect(await stale.promise).toEqual([])
    expect(await aborted.promise).toEqual([])
    expect(selector.stateByDir.get(dir)!.messages).toHaveLength(1)
    const settled = delayed()
    expect(await settled.promise).toHaveLength(1)
    resetAutoMemoryState('one')
    expect(await consumeMemoryPrefetchIfReady(settled, undefined, 0)).toEqual(
      [],
    )
    expect(selector.stateByDir.size).toBe(0)
    stale.dispose()
    settled.dispose()
  })

  it('retains both concurrent replies and skips failed lookups', async () => {
    const { opts, dir } = fixture()
    const selector = getAutoMemoryState('one').selector
    const select = (query: string, selectFn: () => Promise<string[]>) =>
      findRelevantMemories(query, dir, { ...opts, selector, selectFn })
    let resolve!: (value: string[]) => void
    const slow = select(
      'slow',
      () =>
        new Promise(done => {
          resolve = done
        }),
    )
    await select('fast', async () => ['renew.md'])
    resolve([])
    await slow
    await expect(
      select('failed', async () => {
        throw new Error('offline')
      }),
    ).rejects.toThrow('offline')
    expect(
      selector.stateByDir
        .get(dir)!
        .messages.slice(1)
        .map(m => m.content),
    ).toEqual([
      'Select memories relevant to:\nfast',
      '{"selected_memories":["renew.md"]}',
      'Select memories relevant to:\nslow',
      '{"selected_memories":[]}',
    ])
  })
})
