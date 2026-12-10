/**
 * Electron main process — starts the agent HTTP server as a child process,
 * then opens a BrowserWindow pointed at the same origin the web build uses
 * in production (http://127.0.0.1:<PORT>).
 */
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session as electronSession,
} from 'electron'
import { spawn, spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import brand from '../brand.json' with { type: 'json' }
import {
  buildAgentSpawnEnv,
  resolveAgentLaunch,
  resolveAgentNodeExecPath,
  resolveDesktopDataRoot,
  resolveDefaultDesktopWorkspace,
  selectDesktopAgentPort,
  assertSafeDesktopDataRoot,
} from './agent-launch.mjs'
import {
  CUA_HOST_BUNDLE_ID,
  embeddedCuaSocketPath,
  resolveBundledCuaDriverPath,
  resolveCuaDriverBinary,
} from './cua-embed.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const APP_NAME = brand.name
const SLUG = brand.slug || 'baize'
const DEFAULT_PORT = 4567
let agentProc = null
let cuaProc = null
let mainWindow = null
let agentPort = DEFAULT_PORT
let agentStopDone = false
let factoryResetInProgress = false

function getAppRoot() {
  return app.isPackaged ? app.getAppPath() : REPO_ROOT
}

function getWebDistDir() {
  return path.join(getAppRoot(), 'web', 'dist')
}

function getAgentUrl() {
  return `http://127.0.0.1:${agentPort}`
}

function getAgentLogPath() {
  try {
    return path.join(app.getPath('userData'), 'agent-stderr.log')
  } catch {
    return path.join(REPO_ROOT, 'agent-stderr.log')
  }
}

function pipeAgentLogs(proc, extraHeader) {
  const logPath = getAgentLogPath()
  let logStream = null
  try {
    logStream = fs.createWriteStream(logPath, { flags: 'a' })
    logStream.write(`\n---- agent start ${new Date().toISOString()} ----\n`)
    if (extraHeader) logStream.write(`${extraHeader}\n`)
  } catch {
    logStream = null
  }

  const write = (label, chunk) => {
    const text = String(chunk)
    process.stderr.write(`[agent:${label}] ${text}`)
    logStream?.write(`[${label}] ${text}`)
  }

  proc.stdout?.on('data', chunk => write('out', chunk))
  proc.stderr?.on('data', chunk => write('err', chunk))
  proc.on('close', () => logStream?.end())
}

function desktopDataDir() {
  return resolveDesktopDataRoot(app.getPath('home'), process.env)
}

function stopEmbeddedCua() {
  const proc = cuaProc
  cuaProc = null
  if (!proc || proc.killed) return
  try {
    proc.kill('SIGTERM')
  } catch {
    // Process already gone.
  }
}

function cuaChildEnv() {
  return {
    ...process.env,
    CUA_DRIVER_EMBEDDED: '1',
    CUA_DRIVER_HOST_BUNDLE_ID: CUA_HOST_BUNDLE_ID,
  }
}

function waitForCuaSocket(socket, child, timeoutMs = 8_000) {
  const started = Date.now()
  let sawListening = false
  const note = chunk => {
    if (String(chunk).toLowerCase().includes('listening')) sawListening = true
  }
  child.stdout?.on('data', note)
  child.stderr?.on('data', note)
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (child.exitCode != null) {
        reject(new Error(`cua-driver serve exited (${child.exitCode})`))
        return
      }
      if (sawListening || (socket && fs.existsSync(socket))) {
        resolve()
        return
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error('cua-driver serve did not open a socket'))
        return
      }
      setTimeout(tick, 50)
    }
    tick()
  })
}

function hostPermissionGranted(bin, socket) {
  if (process.platform !== 'darwin') return true
  const result = spawnSync(
    bin,
    ['call', '--socket', socket, 'check_permissions'],
    {
      encoding: 'utf8',
      timeout: 8_000,
      env: cuaChildEnv(),
      windowsHide: true,
    },
  )
  try {
    const match = result.stdout?.match(/\{[\s\S]*\}/)
    if (!match) return true
    const status = JSON.parse(match[0])
    return status.accessibility === true && status.screen_recording === true
  } catch {
    return true
  }
}

/**
 * Start cua-driver as a direct child of this app. Embedded mode keeps
 * Accessibility and Screen Recording on Baize instead of CuaDriver.app.
 * A packaged app uses only its bundled binary: computer use is chosen at pack
 * time, so a per-user Cua install must not turn it on. Returns null when no
 * binary is available.
 */
async function startEmbeddedCua(appDataDir) {
  if (app.isPackaged) {
    if (
      !resolveBundledCuaDriverPath({
        packaged: true,
        resourcesPath: process.resourcesPath,
      })
    ) {
      process.stderr.write('[desktop] computer use not bundled\n')
      return null
    }
  }
  const bin = resolveCuaDriverBinary({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    homeDir: app.getPath('home'),
    env: process.env,
  })
  const socket = embeddedCuaSocketPath(appDataDir)
  if (!bin || !socket) {
    process.stderr.write(
      '[desktop] cua-driver binary not found; MCP will look it up on PATH\n',
    )
    return null
  }
  if (process.platform !== 'win32') fs.rmSync(socket, { force: true })
  const child = spawn(
    bin,
    [
      'serve',
      '--embedded',
      '--socket',
      socket,
      '--host-bundle-id',
      CUA_HOST_BUNDLE_ID,
      '--no-permissions-gate',
    ],
    {
      env: cuaChildEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  const log = chunk => {
    process.stderr.write(`[cua] ${chunk}`)
  }
  child.stdout?.on('data', log)
  child.stderr?.on('data', log)
  cuaProc = child
  try {
    await waitForCuaSocket(socket, child)
  } catch (error) {
    process.stderr.write(`[desktop] ${error.message}\n`)
    stopEmbeddedCua()
    return null
  }
  return {
    bin,
    socket,
    needsPermission: !hostPermissionGranted(bin, socket),
  }
}

function promptForCuaPermissions() {
  if (process.platform === 'darwin') {
    spawn(
      'open',
      [
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
      ],
      { stdio: 'ignore' },
    )
  }
  return dialog.showMessageBox({
    type: 'info',
    buttons: ['OK'],
    title: 'Allow Baize to control this Mac',
    message: 'Turn on Accessibility and Screen Recording for Baize.',
    detail:
      'System Settings is open. Enable both for Baize, then quit Baize and open it again. Permission already given to CuaDriver does not apply.',
  })
}

function startAgent(embed) {
  const appRoot = getAppRoot()
  const appDataDir = desktopDataDir()
  const workspace = resolveDefaultDesktopWorkspace({
    packaged: app.isPackaged,
    homeDir: app.getPath('home'),
  })
  if (workspace) {
    fs.mkdirSync(workspace, { recursive: true })
  }

  const env = buildAgentSpawnEnv(appRoot, agentPort, process.env, {
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    workspace,
    appDataDir,
    cuaDriver: embed
      ? { bin: embed.bin, socket: embed.socket, bundleId: CUA_HOST_BUNDLE_ID }
      : undefined,
  })

  const launch = resolveAgentLaunch(appRoot, SLUG, {
    packaged: app.isPackaged,
  })
  if (launch.kind === 'error') {
    dialog.showErrorBox('Agent failed to start', launch.message)
    app.quit()
    return
  }

  const launchEntry =
    launch.kind === 'native'
      ? launch.entry
      : launch.kind === 'bundle'
        ? launch.entry
        : launch.startScript
  const nodeExec = resolveAgentNodeExecPath(process.execPath, {
    packaged: app.isPackaged,
  })
  const electronNode = nodeExec === process.execPath
  const nodeEnv = electronNode ? { ...env, ELECTRON_RUN_AS_NODE: '1' } : env
  const launchHeader =
    `[desktop] agent launch kind=${launch.kind} entry=${launchEntry}` +
    ` node=${nodeExec}` +
    (workspace ? ` workspace=${workspace}` : '')
  process.stderr.write(`${launchHeader}\n`)

  if (launch.kind === 'native') {
    agentProc = spawn(launch.entry, [], {
      cwd: appRoot,
      env,
      stdio: 'pipe',
      windowsHide: true,
    })
  } else if (launch.kind === 'bundle') {
    agentProc = spawn(nodeExec, [launch.entry], {
      cwd: appRoot,
      env: nodeEnv,
      stdio: 'pipe',
      windowsHide: true,
    })
  } else {
    agentProc = spawn(nodeExec, [launch.tsxCli, launch.startScript], {
      cwd: appRoot,
      env: nodeEnv,
      stdio: 'pipe',
      windowsHide: true,
    })
  }

  pipeAgentLogs(agentProc, launchHeader)

  agentProc.on('exit', (code, signal) => {
    if (
      !app.isQuitting &&
      !factoryResetInProgress &&
      code !== 0 &&
      code !== null
    ) {
      const logPath = getAgentLogPath()
      dialog.showErrorBox(
        'Agent stopped',
        `The coding agent server exited unexpectedly (code ${code ?? signal}).\n\n` +
          `See log:\n${logPath}`,
      )
      app.quit()
    }
  })
}

function stopAgent() {
  if (!agentProc || agentProc.killed) return Promise.resolve()
  const proc = agentProc
  agentProc = null
  const pid = proc.pid

  return new Promise(resolve => {
    const forceTimer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && pid) {
          spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          })
        } else {
          proc.kill('SIGKILL')
        }
      } catch {
        // Process already gone.
      }
      resolve()
    }, 5_000)

    proc.once('exit', () => {
      clearTimeout(forceTimer)
      resolve()
    })

    try {
      proc.kill('SIGTERM')
    } catch {
      clearTimeout(forceTimer)
      resolve()
    }
  })
}

function waitForDesktopAgent(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  const url = `${getAgentUrl()}/capabilities`

  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(url, res => {
        if (res.statusCode !== 200) {
          res.resume()
          schedule()
          return
        }
        res.setEncoding('utf8')
        let body = ''
        res.on('data', chunk => {
          body += chunk
        })
        res.on('end', () => {
          try {
            const capabilities = JSON.parse(body)
            if (capabilities.profile === 'desktop') {
              resolve()
              return
            }
            reject(
              new Error(
                `Expected a desktop agent at ${getAgentUrl()}, but found ` +
                  `${JSON.stringify(capabilities.profile)}.`,
              ),
            )
          } catch (error) {
            if (error instanceof SyntaxError) {
              schedule()
            } else {
              reject(error)
            }
          }
        })
      })
      req.on('error', schedule)
      req.setTimeout(2_000, () => {
        req.destroy()
        schedule()
      })
    }

    const schedule = () => {
      if (Date.now() >= deadline) {
        reject(new Error(`Desktop agent did not become ready at ${url}`))
        return
      }
      setTimeout(attempt, 300)
    }

    attempt()
  })
}

function syncDesktopFullscreenClass() {
  if (!mainWindow || mainWindow.isDestroyed()) return
  const script = mainWindow.isFullScreen()
    ? "document.documentElement.classList.add('desktop-fullscreen')"
    : "document.documentElement.classList.remove('desktop-fullscreen')"
  mainWindow.webContents.executeJavaScript(script).catch(() => {})
}

/** Window-control colors per app theme; `color` is the header's --bg-primary. */
const TITLE_BAR_OVERLAY = {
  dark: { color: '#0d1117', symbolColor: '#e6edf3' },
  light: { color: '#ffffff', symbolColor: '#1f2328' },
}

function createWindow() {
  const mac = process.platform === 'darwin'
  const win = process.platform === 'win32'
  mainWindow = new BrowserWindow({
    width: 1080,
    height: 800,
    minWidth: 500,
    minHeight: 560,
    title: APP_NAME,
    // Match the dark header so the first frame is not a light system bar.
    backgroundColor: '#0d1117',
    ...(mac
      ? {
          titleBarStyle: 'hidden',
          // Center the traffic lights in the 48px app header.
          trafficLightPosition: { x: 16, y: 17 },
        }
      : {}),
    ...(win
      ? {
          titleBarStyle: 'hidden',
          // 47px keeps the header's 1px bottom border visible.
          titleBarOverlay: { ...TITLE_BAR_OVERLAY.dark, height: 47 },
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  // The header is the title bar; the default File/Edit/View/Window menu
  // would sit on top of it (and bind Ctrl+W to closing the app).
  if (!mac) mainWindow.removeMenu()

  if (mac) {
    mainWindow.on('enter-full-screen', syncDesktopFullscreenClass)
    mainWindow.on('leave-full-screen', syncDesktopFullscreenClass)
    mainWindow.webContents.on('did-finish-load', syncDesktopFullscreenClass)
  }

  mainWindow.loadURL(getAgentUrl())

  if (!app.isPackaged && process.env.DESKTOP_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }

  mainWindow.on('closed', () => {
    mainWindow = null
  })
}

async function ensureWebBuild() {
  const indexHtml = path.join(getWebDistDir(), 'index.html')
  if (fs.existsSync(indexHtml)) return

  const { response } = await dialog.showMessageBox({
    type: 'warning',
    buttons: ['Quit', 'Continue anyway'],
    defaultId: 0,
    title: 'Web build missing',
    message: 'web/dist was not found.',
    detail:
      'Run `npm run build:web` first so the agent can serve the UI.\n\n' +
      'You can still use the API at /health, but the window will be blank.',
  })

  if (response === 0) {
    app.quit()
  }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    const configuredPort = Number.parseInt(
      process.env.BAIZE_DESKTOP_PORT ||
        process.env.PORT ||
        String(DEFAULT_PORT),
      10,
    )
    const preferredPort =
      Number.isInteger(configuredPort) &&
      configuredPort > 0 &&
      configuredPort <= 65_535
        ? configuredPort
        : DEFAULT_PORT
    agentPort = await selectDesktopAgentPort(preferredPort)
    if (agentPort !== preferredPort) {
      process.stderr.write(
        `[desktop] port ${preferredPort} is unavailable; using ${agentPort}\n`,
      )
    }

    await ensureWebBuild()
    const embed = await startEmbeddedCua(desktopDataDir())
    startAgent(embed)

    try {
      await waitForDesktopAgent()
    } catch (err) {
      await stopAgent()
      stopEmbeddedCua()
      dialog.showErrorBox(
        'Failed to start',
        `${err.message}\n\nSee log:\n${getAgentLogPath()}`,
      )
      app.quit()
      return
    }

    createWindow()
    if (embed?.needsPermission) void promptForCuaPermissions()
  })

  app.on('before-quit', event => {
    if (agentStopDone) return
    event.preventDefault()
    app.isQuitting = true
    void stopAgent().finally(() => {
      stopEmbeddedCua()
      agentStopDone = true
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && agentProc) {
      createWindow()
    }
  })
}

ipcMain.handle('pick-workspace', async () => {
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
  })
  if (canceled) return null
  return filePaths[0] ?? null
})

ipcMain.handle('get-agent-url', () => getAgentUrl())

ipcMain.handle('set-title-bar-theme', (_event, theme) => {
  if (process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed())
    return
  mainWindow.setTitleBarOverlay(
    TITLE_BAR_OVERLAY[theme === 'light' ? 'light' : 'dark'],
  )
})

ipcMain.handle('factory-reset', async (_event, confirmation) => {
  if (confirmation !== 'RESET') {
    throw new Error('Type RESET to confirm')
  }
  if (factoryResetInProgress) {
    throw new Error('Factory reset already in progress')
  }

  factoryResetInProgress = true
  const homeDir = app.getPath('home')
  const dataRoot = assertSafeDesktopDataRoot(
    resolveDesktopDataRoot(homeDir, process.env),
    homeDir,
  )
  const tombstone = path.join(
    homeDir,
    `.${path.basename(dataRoot)}.reset-${Date.now()}-${process.pid}`,
  )

  try {
    mainWindow?.setEnabled?.(false)
    await stopAgent()
    await electronSession.defaultSession.clearStorageData()
    await electronSession.defaultSession.clearCache()

    if (fs.existsSync(dataRoot)) {
      fs.renameSync(dataRoot, tombstone)
      try {
        fs.rmSync(tombstone, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 200,
        })
      } catch (err) {
        if (!fs.existsSync(dataRoot) && fs.existsSync(tombstone)) {
          fs.renameSync(tombstone, dataRoot)
        }
        throw err
      }
    }

    app.relaunch()
    agentStopDone = true
    app.isQuitting = true
    app.exit(0)
    return { ok: true }
  } catch (err) {
    factoryResetInProgress = false
    mainWindow?.setEnabled?.(true)
    if (!agentProc) {
      startAgent()
      await waitForDesktopAgent().catch(() => {})
    }
    throw err
  }
})
