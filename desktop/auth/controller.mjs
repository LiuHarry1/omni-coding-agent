import { dialog, ipcMain, powerMonitor, safeStorage, shell } from 'electron'
import { createClient } from './client.mjs'
import { createSession } from './session.mjs'
import { createStore } from './store.mjs'

export function createController({
  config,
  root,
  trusted,
  unlock,
  lock,
  busy,
}) {
  const client = createClient({
    ...config,
    openExternal: url => shell.openExternal(url),
  })
  const store = createStore(root, safeStorage)
  let attempt
  const session = createSession({
    client,
    store,
    onLock: lock,
    async confirmBinding(email) {
      const result = await dialog.showMessageBox({
        type: 'question',
        title: 'Link local data to Microsoft account',
        message: `Use this computer’s BaiX data with ${email}?`,
        detail: `This will link existing chats, settings, API keys, memories, browser profiles and the default workspace in ${root} to this account. To change accounts, you must restore initial state, which deletes this data.`,
        buttons: ['Cancel', 'Link and continue'],
        defaultId: 0,
        cancelId: 0,
      })
      return result.response === 1
    },
  })

  ipcMain.handle('desktop-user', event =>
    trusted(event, 'app') ? session.user() : null,
  )
  ipcMain.handle('desktop-login', async event => {
    if (!trusted(event, 'login') || busy() || attempt)
      return { error: 'Sign-in is unavailable. Please try again.' }
    attempt = new AbortController()
    try {
      const error = await session.login(attempt.signal)
      if (attempt.signal.aborted) return { cancelled: true }
      if (error) return { error }
      // Session acceptance commits the login. A late Cancel must not reset
      // the renderer while the local services are starting.
      if (trusted(event, 'login')) event.sender.send('desktop-starting')
      await unlock()
      return {}
    } catch {
      if (attempt.signal.aborted) return { cancelled: true }
      return {
        error: 'Could not sign in. Check your connection and try again.',
      }
    } finally {
      attempt = null
    }
  })
  ipcMain.handle('desktop-cancel', event => {
    if (trusted(event, 'login') && !busy() && !session.user()) attempt?.abort()
  })
  ipcMain.handle('desktop-logout', async event => {
    if (!trusted(event, 'app') || busy()) return
    try {
      session.logout()
    } finally {
      await lock()
    }
  })
  powerMonitor.on('resume', () => {
    if (!busy()) void session.recheck()
  })

  return {
    user: session.user,
    restore: session.restore,
    cancel: () => attempt?.abort(),
    // Freeze refreshes before moving the data directory. A delayed response
    // must never recreate a deleted profile or overwrite a new login.
    beginReset() {
      attempt?.abort()
      const failed = store.prepareReset()
      const previous = session.stop()
      return {
        async committed() {
          if (previous) await client.logout(previous.token).catch(() => {})
        },
        failed,
      }
    },
  }
}
