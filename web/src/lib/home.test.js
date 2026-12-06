import { describe, expect, it } from 'vitest'
import {
  CLOUD_HOME_STARTERS,
  DESKTOP_HOME_STARTERS,
  HOME_RECENT_LIMIT,
  homeStarters,
  isHome,
  recentHeading,
  recentMeta,
  recentSessions,
} from './home.js'

describe('isHome', () => {
  const empty = {
    sessionLoading: false,
    sessionReadOnly: false,
    bubbleOrder: [],
  }

  it('is a chat with nothing said in it', () => {
    expect(isHome(empty)).toBe(true)
    expect(isHome({ ...empty, bubbleOrder: ['user:1'] })).toBe(false)
  })

  it('is not a session still being read', () => {
    // Its messages may be on their way: the page would flash and be gone.
    expect(isHome({ ...empty, sessionLoading: true })).toBe(false)
  })

  it("is not someone else's empty conversation", () => {
    // There is no composer under it to build a page around.
    expect(isHome({ ...empty, sessionReadOnly: true })).toBe(false)
  })
})

describe('recentSessions', () => {
  const session = (id, messageCount = 2) => ({
    id,
    messageCount,
    preview: `Session ${id}`,
  })
  const ids = list => list.map(s => s.id)

  it('keeps the order of the list, up to the limit', () => {
    const sessions = ['a', 'b', 'c', 'd', 'e', 'f'].map(id => session(id))
    expect(ids(recentSessions(sessions))).toEqual(['a', 'b', 'c', 'd'])
    expect(recentSessions(sessions)).toHaveLength(HOME_RECENT_LIMIT)
    expect(ids(recentSessions(sessions, { limit: 2 }))).toEqual(['a', 'b'])
  })

  it('leaves out the session that is open', () => {
    // On the home page that is the empty chat being looked at.
    const sessions = [session('a'), session('b'), session('c')]
    expect(ids(recentSessions(sessions, { currentSessionId: 'b' }))).toEqual([
      'a',
      'c',
    ])
  })

  it('leaves out sessions with nothing in them', () => {
    const sessions = [session('a', 0), session('b'), { id: 'c' }, session('d')]
    expect(ids(recentSessions(sessions))).toEqual(['b', 'd'])
  })

  it('is empty before the list has loaded', () => {
    expect(recentSessions(undefined)).toEqual([])
    expect(recentSessions([])).toEqual([])
  })
})

describe('recent heading and meta', () => {
  const now = new Date(2026, 11, 6, 21, 0).getTime()
  const today = { id: 'a', createdAt: now - 4 * 3600_000 }
  const older = { id: 'b', createdAt: now - 3 * 24 * 3600_000 }

  it('calls a list from today Today and leaves the time off the row', () => {
    expect(recentHeading([today], now)).toBe('Today')
    expect(recentMeta(today, { now })).toBe('')
  })

  it('stays Recent and shows a time once a day has passed', () => {
    expect(recentHeading([today, older], now)).toBe('Recent')
    expect(recentMeta(today, { now })).toBe('')
    expect(recentMeta(older, { now })).toBe('3d ago')
  })

  it("keeps someone else's name, with a time only on another day", () => {
    expect(
      recentMeta({ ...today, ownerEmail: 'lin@example.com' }, { now }),
    ).toBe('lin@example.com')
    expect(
      recentMeta(
        { ...older, ownerEmail: 'lin@example.com' },
        { email: 'me@example.com', now },
      ),
    ).toBe('lin@example.com · 3d ago')
    expect(
      recentMeta(
        { ...older, ownerEmail: 'me@example.com' },
        { email: 'me@example.com', now },
      ),
    ).toBe('3d ago')
  })
})

describe('home starters', () => {
  it('follows the runtime', () => {
    expect(homeStarters('desktop')).toEqual(DESKTOP_HOME_STARTERS)
    expect(homeStarters(undefined)).toEqual(DESKTOP_HOME_STARTERS)
    expect(homeStarters('cloud')).toEqual(CLOUD_HOME_STARTERS)
    expect(CLOUD_HOME_STARTERS).not.toEqual(DESKTOP_HOME_STARTERS)
  })
})
