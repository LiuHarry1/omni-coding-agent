import { ServiceUnavailableError } from './client.mjs'
import { accountId } from './store.mjs'

const RECHECK_MS = 5 * 60_000

export function createSession({ client, store, confirmBinding, onLock }) {
  let active, pending, refreshTimer, deadline
  let generation = 0

  function user() {
    if (!active || active.expires_at * 1000 <= Date.now()) return null
    const { username, email } = active.user
    return { username, email }
  }

  function revoke(session) {
    if (session) void client.logout(session.token).catch(() => {})
  }

  function stop() {
    generation++
    clearTimeout(refreshTimer)
    clearTimeout(deadline)
    const previous = active
    active = pending = null
    return previous
  }

  function logout() {
    const previous = stop()
    revoke(previous)
    store.clearSession()
  }

  function lock() {
    try {
      logout()
    } finally {
      onLock('expired')
    }
  }

  function schedule() {
    clearTimeout(refreshTimer)
    clearTimeout(deadline)
    const remaining = active.expires_at * 1000 - Date.now()
    // A 30-day session exceeds Node's maximum timer duration. Each successful
    // refresh reschedules the deadline, including during the last check.
    if (remaining <= 2 * RECHECK_MS) deadline = setTimeout(lock, remaining)
    if (remaining > RECHECK_MS)
      refreshTimer = setTimeout(() => void recheck(), RECHECK_MS)
  }

  function accept(session, firstLogin = false) {
    const account = accountId(session.user)
    if (!firstLogin && store.account() !== account)
      throw new Error('Account mismatch')
    if (session.expires_at * 1000 <= Date.now())
      throw new Error('Expired desktop session')
    // Persist only the opaque credential. Identity must come from a fresh
    // HTTPS token exchange or successful online validation, never from disk.
    store.save(account, { token: session.token })
    active = session
    schedule()
  }

  async function login(signal) {
    const version = generation
    const session = await client.login({ signal })
    try {
      const account = accountId(session.user)
      const bound = store.account()
      if (bound && bound !== account)
        return 'This data belongs to another account. Sign in with the original account or restore initial state to switch.'
      signal.throwIfAborted()
      if (!bound && !(await confirmBinding(session.user.email)))
        return 'Sign-in cancelled.'
      signal.throwIfAborted()
      if (generation !== version) return 'Sign-in cancelled.'
      accept(session, !bound)
      return null
    } finally {
      if (session !== active) revoke(session)
    }
  }

  async function renew(current, version) {
    let next
    try {
      next = await client.refresh(current.token)
      if (version !== generation) {
        revoke(next)
        return false
      }
      accept(next)
      return true
    } catch (error) {
      revoke(next)
      if (generation !== version) return false
      if (error instanceof ServiceUnavailableError) {
        // A later startup may retry online, but the cached token grants no access.
        if (!active) throw error
        stop()
        onLock('unavailable')
      } else if (active) {
        lock()
      } else {
        store.clearSession()
      }
      return false
    }
  }

  function recheck() {
    if (!user()) {
      if (active) lock()
      return Promise.resolve(false)
    }
    if (!pending) {
      const version = generation
      pending = renew(active, version).finally(() => {
        if (generation === version) pending = null
      })
    }
    return pending
  }

  async function restore() {
    const current = store.load()
    if (!current) return false
    if (!current.token) {
      // Older offline grants cannot authorize an online-only session.
      store.clearSession()
      return false
    }
    return renew(current, generation)
  }

  return { user, restore, login, recheck, logout, stop }
}
