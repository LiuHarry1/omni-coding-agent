import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Message } from '../core/types.js'
import { replayTranscriptMessages } from './compact-replay.js'
import {
  appendMessage,
  createSession,
  forgetSession,
  getSession,
  getSessionTranscriptPath,
  setChainTip,
} from './store.js'

const row = (uuid: string, parentUuid?: string | null) => ({
  type: 'message',
  role: 'user',
  content: uuid,
  uuid,
  ...(parentUuid !== undefined ? { parentUuid } : {}),
})
const uuids = (messages: Message[]) => messages.map(m => m.uuid)

describe('transcript parentUuid chain', () => {
  it('follows the chain back from the latest message', () => {
    const { messages, leafUuid } = replayTranscriptMessages([
      row('a', null),
      row('b', 'a'),
      row('c', 'b'),
      // Rewound to "a", then continued.
      row('d', 'a'),
    ])
    expect(uuids(messages)).toEqual(['a', 'd'])
    expect(leafUuid).toBe('d')
  })

  it('replays rows from before parentUuid in file order', () => {
    expect(
      uuids(replayTranscriptMessages([row('a'), row('b')]).messages),
    ).toEqual(['a', 'b'])
    // Old rows, then new ones chained onto the last old one.
    expect(
      uuids(
        replayTranscriptMessages([row('a'), row('b'), row('c', 'b')]).messages,
      ),
    ).toEqual(['a', 'b', 'c'])
  })

  it.each(['missing', 'f'])(
    'never revives a rewound branch for a broken parent: %s',
    parent => {
      const { messages } = replayTranscriptMessages([
        { ...row('a', null), timestamp: 0 },
        { ...row('b', 'a'), timestamp: 1000 },
        { ...row('c', 'b'), timestamp: 2000 },
        { ...row('d', 'c'), timestamp: 3999 },
        { type: 'rewind', leafUuid: 'b' },
        { ...row('e', 'b'), timestamp: 3000 },
        { ...row('f', parent), timestamp: 4000 },
      ])
      expect(uuids(messages)).toEqual(['a', 'b', 'e', 'f'])
    },
  )

  it('uses the rewind target across a long pause, including repeated and empty rewinds', () => {
    const rows = [
      row('a', null),
      row('b', 'a'),
      row('c', 'b'),
      { type: 'rewind', leafUuid: 'b' },
      { type: 'rewind', leafUuid: 'a' },
      { type: 'mode_changed' },
      { ...row('d', 'c'), timestamp: 60_000 },
    ]
    expect(uuids(replayTranscriptMessages(rows).messages)).toEqual(['a', 'd'])
    const empty = replayTranscriptMessages([
      ...rows,
      { type: 'rewind', leafUuid: null },
      { ...row('e', 'd'), timestamp: 60_001 },
    ])
    expect(uuids(empty.messages)).toEqual(['e'])
  })

  it('chooses the closest non-future timestamp on the same chain, breaking ties in file order', () => {
    const { messages } = replayTranscriptMessages([
      { ...row('older', null), timestamp: 1 },
      { ...row('first', null), timestamp: 3000 },
      { ...row('tie', null), timestamp: 3000 },
      { ...row('future', null), timestamp: 4001 },
      { ...row('side', null), timestamp: 3999, isSidechain: true },
      { ...row('bad', null), timestamp: 'invalid' },
      { ...row('leaf', 'missing'), timestamp: 4000 },
    ])
    expect(uuids(messages)).toEqual(['first', 'leaf'])
  })

  it('repairs cycles without visiting a message twice', () => {
    const { messages } = replayTranscriptMessages([
      { ...row('a', null), timestamp: 0 },
      { ...row('b', 'c'), timestamp: 1000 },
      { ...row('c', 'b'), timestamp: 2000 },
    ])
    expect(uuids(messages)).toEqual(['a', 'b', 'c'])
  })

  it('only guesses for explicit broken links with a valid timestamp within 5s', () => {
    const replay = (timestamp: unknown, parent: string | null = 'missing') =>
      uuids(
        replayTranscriptMessages([
          { ...row('a', null), timestamp: 0 },
          { ...row('b', parent), timestamp },
        ]).messages,
      )
    expect(replay(0)).toEqual(['a', 'b'])
    expect(replay(5000)).toEqual(['a', 'b'])
    expect(replay(5001)).toEqual(['b'])
    expect(replay(undefined)).toEqual(['b'])
    expect(replay('invalid')).toEqual(['b'])
    expect(replay(1, null)).toEqual(['b'])
    expect(replay(60_000, 'a')).toEqual(['a', 'b'])
  })

  it('keeps migration indices tied to disk rows after discarding legacy messages', () => {
    const { messages, migrations } = replayTranscriptMessages([
      row('a'),
      row('b'),
      { type: 'rewind', leafUuid: 'a' },
      { ...row('c'), uuid: undefined },
      { type: 'message_uuid_migrated', eventIndex: 2, uuid: 'migrated' },
    ])
    expect(uuids(messages)).toEqual(['a', 'migrated'])
    expect(migrations).toEqual([])
  })
})

describe('store writes parentUuid', () => {
  let home = ''
  let sessionId = ''

  afterEach(() => {
    if (sessionId) forgetSession(sessionId)
    if (home) fs.rmSync(home, { recursive: true, force: true })
  })

  it('chains rows and drops a rewound branch on reload', () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-chain-'))
    const session = createSession({ agentHome: home, cwd: home })
    sessionId = session.id
    const say = (uuid: string): Message => {
      const message = { role: 'user', content: uuid, uuid } as Message
      session.messages.push(message)
      appendMessage(sessionId, message)
      return message
    }
    say('one')
    say('two')
    say('three')
    session.messages.splice(1)
    setChainTip(sessionId, 'one')
    say('four')

    const rows = fs
      .readFileSync(getSessionTranscriptPath(sessionId)!, 'utf-8')
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as Record<string, unknown>)
      .filter(r => r.type === 'message')
    expect(rows.map(r => [r.uuid, r.parentUuid])).toEqual([
      ['one', null],
      ['two', 'one'],
      ['three', 'two'],
      ['four', 'one'],
    ])

    forgetSession(sessionId)
    const reloaded = getSession(sessionId, { agentHome: home })!
    expect(uuids(reloaded.messages)).toEqual(['one', 'four'])
    say('five')
    forgetSession(sessionId)
    expect(uuids(getSession(sessionId, { agentHome: home })!.messages)).toEqual(
      ['one', 'four', 'five'],
    )
  })
})
