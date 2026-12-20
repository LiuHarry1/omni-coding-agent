const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('modelSetup', {
  init: () => ipcRenderer.invoke('model-setup', 'init'),
  test: input => ipcRenderer.invoke('model-setup', 'test', input),
  save: () => ipcRenderer.invoke('model-setup', 'save'),
  skip: () => ipcRenderer.invoke('model-setup', 'skip'),
})
