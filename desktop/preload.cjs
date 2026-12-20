const { contextBridge, ipcRenderer } = require('electron')

const ssoWindow = process.argv.includes('--baix-sso-window')
if (ssoWindow && globalThis.location.protocol === 'http:') {
  // Let the app handle previews and downloads first. Only a real link click,
  // never a script navigation or redirect, can request the system browser.
  globalThis.addEventListener('click', event => {
    if (!event.isTrusted || event.defaultPrevented) return
    const link = event.target.closest?.('a[href]')
    if (
      !link ||
      link.hasAttribute('download') ||
      link.origin === globalThis.location.origin
    )
      return
    event.preventDefault()
    ipcRenderer.send('desktop-open-link', link.href)
  })
}

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  platform: process.platform,
  ...(ssoWindow && {
    sso: {
      getUser: () => ipcRenderer.invoke('desktop-user'),
      login: () => ipcRenderer.invoke('desktop-login'),
      onStarting: callback => {
        ipcRenderer.on('desktop-starting', () => callback())
      },
      cancel: () => ipcRenderer.invoke('desktop-cancel'),
      logout: () => ipcRenderer.invoke('desktop-logout'),
    },
  }),
  pickWorkspace: () => ipcRenderer.invoke('pick-workspace'),
  ...(process.argv.includes('--brickwing-model-setup') &&
    globalThis.location.protocol === 'http:' && {
      openModelSetup: () => ipcRenderer.invoke('open-model-setup'),
    }),
  ...(globalThis.location.protocol === 'http:' && {
    openProjectFolder: cwd => ipcRenderer.invoke('open-project-folder', cwd),
  }),
  getAgentUrl: () => ipcRenderer.invoke('get-agent-url'),
  setTitleBarTheme: theme => ipcRenderer.invoke('set-title-bar-theme', theme),
  factoryReset: async confirmation => {
    const result = await ipcRenderer.invoke('factory-reset', confirmation)
    if (!result.ok) throw new Error(result.error)
    return result
  },
})
