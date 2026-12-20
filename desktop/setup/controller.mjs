import { app, BrowserWindow, ipcMain, safeStorage } from 'electron'
import { fileURLToPath } from 'node:url'
import { assertSafeDesktopDataRoot } from '../agent-launch.mjs'
import { modelStore, normalizeProfile, testProfile } from '../model-setup.mjs'

const page = new URL('./index.html', import.meta.url)

export function createModelSetup({ root, configured, busy, start }) {
  const store = modelStore(root, safeStorage)
  let win
  let tested
  let testing
  let starting = false

  function focus() {
    if (!win || win.isDestroyed()) return false
    if (win.isMinimized()) win.restore()
    win.focus()
    return true
  }

  function open(parent) {
    if (busy() || focus()) return
    win = new BrowserWindow({
      parent,
      modal: !!parent,
      width: 540,
      height: 730,
      minWidth: 400,
      minHeight: 530,
      autoHideMenuBar: true,
      title: 'BrickWing',
      webPreferences: {
        preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    })
    win.webContents.on('will-navigate', event => event.preventDefault())
    win.webContents.on('will-redirect', event => event.preventDefault())
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    win.on('closed', () => {
      tested = null
      win = null
      if (!parent && !busy() && !starting) app.quit()
    })
    win.on('close', event => {
      if (!app.isQuitting && busy()) event.preventDefault()
    })
    void win.loadURL(page.href)
  }

  function trusted(event) {
    return (
      win &&
      !win.isDestroyed() &&
      event.sender === win.webContents &&
      event.senderFrame === event.sender.mainFrame &&
      event.senderFrame.url === page.href
    )
  }

  ipcMain.handle('model-setup', async (event, action, input) => {
    if (!trusted(event) || busy() || testing === win) return 'unavailable'
    const parent = win.getParentWindow()
    if (action === 'init') {
      const saved = store.load()
      return {
        editing: !!parent,
        configured,
        provider: saved?.provider,
        model: saved?.model,
        baseURL: saved?.baseURL,
      }
    }
    if (action === 'test') {
      tested = null
      const profile = normalizeProfile(input)
      if (!profile) return 'fields'
      testing = win
      try {
        const result = await testProfile(profile)
        if (trusted(event) && result === 'ok') tested = profile
        return result
      } finally {
        if (trusted(event)) testing = null
      }
    }
    if (action === 'save' && tested) {
      try {
        assertSafeDesktopDataRoot(root, app.getPath('home'))
        if (!store.save(tested)) return 'storage'
      } catch {
        return 'storage'
      }
      if (parent) {
        app.relaunch()
        app.quit()
        return 'ok'
      }
    } else if (action !== 'skip') {
      return 'fields'
    }
    if (!parent) {
      starting = true
      await start(action === 'save' ? tested : null)
    }
    win?.destroy()
    return 'ok'
  })
  return { load: store.load, open, focus }
}
