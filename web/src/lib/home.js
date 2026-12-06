import { relativeTime } from './utils.js'

/** How many past sessions the home page lists. */
export const HOME_RECENT_LIMIT = 4

/**
 * A click fills the composer with this text and does not send it.
 * The label and the draft are the same sentence.
 */
export const DESKTOP_HOME_STARTERS = [
  'Fix a failing test',
  'Open a page and summarize it',
  'Drive an app on this computer',
  'Explain this repository',
]

export const CLOUD_HOME_STARTERS = [
  'Build a page and preview it',
  'Explain this repository',
  'Fix a failing test',
  'Find where this is implemented',
]

/** The sentences under the composer for this runtime. */
export function homeStarters(profile) {
  return profile === 'cloud' ? CLOUD_HOME_STARTERS : DESKTOP_HOME_STARTERS
}

/**
 * The home page shows for a chat with nothing said in it that something can
 * be said in: not one still being read, and not someone else's.
 */
export function isHome(state) {
  return (
    !state.sessionLoading &&
    !state.sessionReadOnly &&
    state.bubbleOrder.length === 0
  )
}

/**
 * The sessions worth going back to, in the order the list has them (newest
 * first): ones with something in them, other than the one that is open.
 */
export function recentSessions(
  sessions,
  { currentSessionId = null, limit = HOME_RECENT_LIMIT } = {},
) {
  return (sessions ?? [])
    .filter(s => s.id !== currentSessionId && s.messageCount > 0)
    .slice(0, limit)
}

/** True when both timestamps fall on the same local calendar day. */
export function isSameLocalDay(ts, now = Date.now()) {
  if (!ts) return false
  const a = new Date(ts)
  const b = new Date(now)
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  )
}

/**
 * One heading for the list. A list that is entirely from today reads as
 * Today; a time on every row would just repeat. Mixed days stay Recent.
 */
export function recentHeading(sessions, now = Date.now()) {
  if (
    sessions?.length > 0 &&
    sessions.every(s => isSameLocalDay(s.createdAt, now))
  ) {
    return 'Today'
  }
  return 'Recent'
}

/**
 * The quiet text at the end of a row: someone else's email, and a time
 * only once the session is from another day.
 */
export function recentMeta(session, { email, now = Date.now() } = {}) {
  const owner =
    session?.ownerEmail && session.ownerEmail !== email
      ? session.ownerEmail
      : ''
  const when =
    session?.createdAt && !isSameLocalDay(session.createdAt, now)
      ? relativeTime(session.createdAt, now)
      : ''
  return [owner, when].filter(Boolean).join(' · ')
}
