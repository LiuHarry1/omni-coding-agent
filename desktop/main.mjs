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
  shell,
} from 'electron'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as http from 'node:http'
import { createRequire } from 'node:module'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import brand from '../brand.json' with { type: 'json' }
import manifest from '../package.json' with { type: 'json' }
import { projectFolderPath } from './project-folders.mjs'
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
  resetDesktopData,
  spawnDesktopChild,
  stopDesktopChild,
} from './reset.mjs'
import {
  CUA_HOST_BUNDLE_ID,
  embeddedCuaSocketPath,
  resolveBundledCuaDriverPath,
  resolveCuaDriverBinary,
} from './cua-embed.mjs'
import { hasModelSettings } from '../src/utils/settings/desktop-defaults.mjs'
import edition from './edition.cjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const APP_ICON = path.join(__dirname, 'icons', 'BrickWing-Lift.png')
const APP_NAME = brand.name
const SLUG = brand.slug
const DEFAULT_PORT = 4567
let agentProc = null
let cuaProc = null
let cuaConfig = null
let mainWindow = null
let agentPort = DEFAULT_PORT
let agentStopDone = false
let factoryResetInProgress = false
let auth = null
let modelSetup = null
let desktopModel = null
let windowKind = null
let desktopSession = null
let transition = false

function busy() {
  return transition || factoryResetInProgress || app.isQuitting
}

function trusted(event, kind) {
  return (
    windowKind === kind &&
    mainWindow &&
    !mainWindow.isDestroyed() &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === event.sender.mainFrame
  )
}

function requireApp(event) {
  if (auth && (!trusted(event, 'app') || !auth.user() || busy()))
    throw new Error(`Sign in to ${APP_NAME} first`)
}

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

async function stopEmbeddedCua() {
  await stopDesktopChild(cuaProc)
  cuaProc = null
  cuaConfig = null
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
 * Accessibility and Screen Recording on BrickWing instead of CuaDriver.app.
 * A packaged app uses only its bundled binary: computer use is chosen at pack
 * time, so a per-user Cua install must not turn it on. Returns null when no
 * binary is available.
 */
async function startEmbeddedCua(appDataDir) {
  if (cuaProc && cuaConfig) return cuaConfig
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
  const child = spawnDesktopChild(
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
    await stopEmbeddedCua()
    return null
  }
  cuaConfig = {
    bin,
    socket,
    needsPermission: !hostPermissionGranted(bin, socket),
  }
  return cuaConfig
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
    title: `Allow ${APP_NAME} to control this Mac`,
    message: `Turn on Accessibility and Screen Recording for ${APP_NAME}.`,
    detail: `System Settings is open. Enable both for ${APP_NAME}, then quit ${APP_NAME} and open it again. Permission already given to CuaDriver does not apply.`,
  })
}

function startAgent(embed) {
  if (auth && !auth.user()) throw new Error('Desktop session expired')
  desktopSession = auth ? randomBytes(32).toString('base64url') : null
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
    appVersion: app.getVersion(),
    resourcesPath: process.resourcesPath,
    workspace,
    appDataDir,
    desktopSession,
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
  delete env.BAIZE_DESKTOP_MODEL_STDIN
  if (desktopModel) env.BAIZE_DESKTOP_MODEL_STDIN = '1'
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
    agentProc = spawnDesktopChild(launch.entry, [], {
      cwd: appRoot,
      env,
      stdio: 'pipe',
      windowsHide: true,
    })
  } else if (launch.kind === 'bundle') {
    agentProc = spawnDesktopChild(nodeExec, [launch.entry], {
      cwd: appRoot,
      env: nodeEnv,
      stdio: 'pipe',
      windowsHide: true,
    })
  } else {
    agentProc = spawnDesktopChild(
      nodeExec,
      [launch.tsxCli, launch.startScript],
      {
        cwd: appRoot,
        env: nodeEnv,
        stdio: 'pipe',
        windowsHide: true,
      },
    )
  }

  if (desktopModel) {
    agentProc.stdin.on('error', () => {
      console.error('[desktop] Could not deliver model settings')
    })
    agentProc.stdin.end(JSON.stringify(desktopModel))
  }
  pipeAgentLogs(agentProc, launchHeader)

  agentProc.on('exit', (code, signal) => {
    if (
      !app.isQuitting &&
      !factoryResetInProgress &&
      !(auth && !desktopSession) &&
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

async function stopAgent() {
  desktopSession = null
  await stopDesktopChild(agentProc)
  agentProc = null
}

function waitForDesktopAgent(timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs
  const url = `${getAgentUrl()}/capabilities`
  const session = desktopSession
  const headers = session ? { 'X-BaiX-Desktop': session } : {}

  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (auth && (session !== desktopSession || !auth.user()))
        return reject(new Error('Desktop session ended'))
      const req = http.get(url, { headers }, res => {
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

/** Match the desktop title bar's --bg-secondary, leaving its bottom border visible. */
const TITLE_BAR_OVERLAY = {
  dark: { color: '#161b22', symbolColor: '#e6edf3', height: 31 },
  light: { color: '#f6f8fa', symbolColor: '#1f2328', height: 31 },
}

function createWindow(kind = 'app', reason = '') {
  const login = kind === 'login'
  const mac = process.platform === 'darwin'
  const overlay = process.platform === 'win32' || process.platform === 'linux'
  const previous = mainWindow
  windowKind = kind
  mainWindow = new BrowserWindow({
    width: login ? 540 : 1080,
    height: login ? 660 : 800,
    minWidth: 500,
    minHeight: 560,
    title: APP_NAME,
    icon: APP_ICON,
    // Match the dark header so the first frame is not a light system bar.
    backgroundColor: '#0d1117',
    ...(mac && !login
      ? {
          titleBarStyle: 'hidden',
          // Center the traffic lights in the 32px desktop title bar.
          trafficLightPosition: { x: 16, y: 9 },
        }
      : {}),
    ...(overlay && !login
      ? {
          titleBarStyle: 'hidden',
          titleBarOverlay: TITLE_BAR_OVERLAY.dark,
        }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      additionalArguments: [
        ...(auth ? ['--baix-sso-window'] : []),
        ...(modelSetup ? ['--brickwing-model-setup'] : []),
      ],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  const winRef = mainWindow
  previous?.destroy()

  // Keep the native menu and its Ctrl+W shortcut out of the app window.
  if (!mac) mainWindow.removeMenu()

  if (mac && !login) {
    mainWindow.on('enter-full-screen', syncDesktopFullscreenClass)
    mainWindow.on('leave-full-screen', syncDesktopFullscreenClass)
    mainWindow.webContents.on('did-finish-load', syncDesktopFullscreenClass)
  }

  if (auth) {
    // The privileged preload belongs to the local shell, never a navigated site.
    const contents = mainWindow.webContents
    contents.on('will-navigate', event => event.preventDefault())
    contents.on('will-redirect', event => event.preventDefault())
    if (login) contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  }
  if (login) {
    void mainWindow.loadFile(path.join(__dirname, 'login', 'index.html'), {
      query: { reason },
    })
  } else {
    void mainWindow.loadURL(getAgentUrl())
  }

  if (!app.isPackaged && process.env.DESKTOP_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools({ mode: 'detach' })
  }

  mainWindow.on('closed', () => {
    if (mainWindow !== winRef) return
    if (login) auth.cancel()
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

async function unlock() {
  if (busy()) return
  transition = true
  try {
    if (auth && !auth.user()) return
    const embed = await startEmbeddedCua(desktopDataDir())
    if (app.isQuitting || (auth && !auth.user())) {
      await stopEmbeddedCua()
      return
    }
    startAgent(embed)
    await waitForDesktopAgent()
    if (app.isQuitting || (auth && !auth.user())) return
    createWindow()
    if (embed?.needsPermission) void promptForCuaPermissions()
  } catch (err) {
    if (app.isQuitting || (auth && !auth.user())) return
    dialog.showErrorBox(
      'Failed to start',
      `${err.message}\n\nSee log:\n${getAgentLogPath()}`,
    )
    app.quit()
  } finally {
    transition = false
  }
}

async function lock(reason = '') {
  if (app.isQuitting || factoryResetInProgress) return
  transition = true
  try {
    mainWindow?.hide()
    await Promise.all([stopAgent(), stopEmbeddedCua()])
    if (!app.isQuitting) createWindow('login', reason)
  } catch {
    dialog.showErrorBox(
      APP_NAME,
      `Could not stop local services. ${APP_NAME} will close.`,
    )
    app.quit()
  } finally {
    transition = false
  }
}

async function initializeSso(config) {
  const { createController } = await import('./auth/controller.mjs')
  auth = createController({
    config,
    root: assertSafeDesktopDataRoot(desktopDataDir(), app.getPath('home')),
    trusted,
    unlock,
    lock,
    busy,
  })
  ipcMain.on('desktop-open-link', (event, href) => {
    if (!trusted(event, 'app') || !auth.user() || busy()) return
    const url = typeof href === 'string' && URL.parse(href)
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.origin === getAgentUrl() ||
      url.username ||
      url.password
    )
      return
    void shell.openExternal(url.href).catch(() => {
      console.error('[desktop] Could not open link in the default browser')
    })
  })
  electronSession.defaultSession.webRequest.onBeforeSendHeaders(
    (details, callback) => {
      const { requestHeaders } = details
      // Do not forward the local header to another origin on a redirect.
      for (const name of Object.keys(requestHeaders)) {
        if (name.toLowerCase() === 'x-baix-desktop') delete requestHeaders[name]
      }
      if (
        windowKind === 'app' &&
        mainWindow &&
        desktopSession &&
        auth.user() &&
        details.webContentsId === mainWindow.webContents.id &&
        !details.frame?.parent &&
        new URL(details.url).origin === getAgentUrl()
      ) {
        requestHeaders['X-BaiX-Desktop'] = desktopSession
      }
      callback({ requestHeaders })
    },
  )
  let restored = false
  try {
    restored = await auth.restore()
  } catch {
    createWindow('login', 'unavailable')
    return
  }
  if (restored) await unlock()
  else createWindow('login')
}

// Keep the existing Electron profile (including local storage) across the rename.
// A custom --user-data-dir always takes precedence.
app.setName(APP_NAME)
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const legacy = path.join(
    app.getPath('appData'),
    app.isPackaged ? 'Baize' : 'baize',
  )
  if (fs.existsSync(legacy) && !fs.existsSync(app.getPath('userData'))) {
    app.setPath('userData', legacy)
    app.setPath('sessionData', legacy)
  }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (modelSetup?.focus()) return
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app
    .whenReady()
    .then(async () => {
      // In development the macOS bundle still carries Electron's own icon.
      if (!app.isPackaged && process.platform === 'darwin') {
        app.dock.setIcon(APP_ICON)
      }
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
      const enterprise =
        edition.desktopEdition(
          app.isPackaged
            ? manifest.desktopEdition
            : process.env.BRICKWING_EDITION,
        ) === 'enterprise'
      if (enterprise) {
        const resources = app.isPackaged
          ? process.resourcesPath
          : path.join(getAppRoot(), 'enterprise', 'settings')
        desktopModel = { enterprise: edition.enterpriseModels(resources) }
      }
      if (manifest.desktopSso) {
        await initializeSso(manifest.desktopSso)
      } else if (enterprise) {
        await unlock()
      } else {
        const { createModelSetup } = await import('./setup/controller.mjs')
        const root = desktopDataDir()
        const workspace =
          process.env.WORKSPACE ||
          resolveDefaultDesktopWorkspace({
            packaged: app.isPackaged,
            homeDir: app.getPath('home'),
          }) ||
          getAppRoot()
        const configured = hasModelSettings(root, workspace)
        modelSetup = createModelSetup({
          root,
          configured,
          busy,
          start: async profile => {
            desktopModel = profile
            await unlock()
          },
        })
        desktopModel = modelSetup.load()
        if (desktopModel || configured) await unlock()
        else modelSetup.open()
      }
    })
    .catch(error => {
      dialog.showErrorBox(`Failed to start ${APP_NAME}`, error.message)
      app.quit()
    })

  app.on('before-quit', event => {
    if (agentStopDone) return
    event.preventDefault()
    if (factoryResetInProgress || app.isQuitting) return
    app.isQuitting = true
    auth?.cancel()
    void Promise.allSettled([stopAgent(), stopEmbeddedCua()]).then(results => {
      for (const result of results) {
        if (result.status === 'rejected') console.error(result.reason)
      }
      // Best effort when the OS denied tree termination during normal quit.
      agentProc?.kill()
      cuaProc?.kill()
      agentStopDone = true
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && !busy()) {
      if (auth && !auth.user()) createWindow('login')
      else if (agentProc) createWindow()
    }
  })
}

ipcMain.handle('pick-workspace', async event => {
  requireApp(event)
  const win = BrowserWindow.getFocusedWindow() ?? mainWindow
  const { canceled, filePaths } = await dialog.showOpenDialog(win, {
    properties: ['openDirectory', 'createDirectory'],
  })
  if (canceled) return null
  return filePaths[0] ?? null
})

function requireProjectWindow(event) {
  requireApp(event)
  const url = URL.parse(event.senderFrame?.url)
  if (
    busy() ||
    !trusted(event, 'app') ||
    url?.origin !== getAgentUrl() ||
    !['/', '/index.html'].includes(url.pathname)
  )
    throw new Error('Open folders from the desktop app')
}

ipcMain.handle('open-project-folder', async (event, cwd) => {
  requireProjectWindow(event)
  // Electron's patched fs treats .asar archives as directories.
  const disk = createRequire(import.meta.url)('original-fs').promises
  const folder = await projectFolderPath(cwd, disk)
  requireProjectWindow(event)
  if (process.platform === 'darwin') {
    // Explicitly target Finder: macOS can launch directories like .app bundles.
    await promisify(execFile)('/usr/bin/open', [
      '-b',
      'com.apple.finder',
      folder,
    ])
    return
  }
  const error = await shell.openPath(folder)
  if (error) throw new Error(error)
})

ipcMain.handle('open-model-setup', event => {
  requireProjectWindow(event)
  modelSetup?.open(mainWindow)
})

ipcMain.handle('get-agent-url', event => {
  requireApp(event)
  return getAgentUrl()
})

ipcMain.handle('set-title-bar-theme', (_event, theme) => {
  if (
    !['win32', 'linux'].includes(process.platform) ||
    windowKind !== 'app' ||
    !mainWindow ||
    mainWindow.isDestroyed()
  )
    return
  mainWindow.setTitleBarOverlay(
    TITLE_BAR_OVERLAY[theme === 'light' ? 'light' : 'dark'],
  )
})

ipcMain.handle('factory-reset', async (event, confirmation) => {
  if (auth && !(trusted(event, 'login') || trusted(event, 'app')))
    throw new Error('Reset unavailable')
  if (confirmation !== 'RESET') {
    throw new Error('Type RESET to confirm')
  }
  if (busy()) {
    throw new Error('Factory reset already in progress')
  }

  const homeDir = app.getPath('home')
  const dataRoot = assertSafeDesktopDataRoot(
    resolveDesktopDataRoot(homeDir, process.env),
    homeDir,
  )

  const reset = auth?.beginReset()
  let cleared = false
  factoryResetInProgress = true
  try {
    mainWindow?.setEnabled?.(false)
    await stopAgent()
    await stopEmbeddedCua()
    await resetDesktopData(dataRoot, homeDir, async () => {
      await electronSession.defaultSession.clearStorageData()
      await electronSession.defaultSession.clearCache()
    })

    cleared = true
    await reset?.committed()
    app.relaunch()
    agentStopDone = true
    app.isQuitting = true
    app.exit(0)
    return { ok: true }
  } catch (err) {
    console.error('[desktop] factory reset failed:', err)
    let message = err.message
    if (reset) {
      if (!cleared) reset.failed()
      if (windowKind === 'app') {
        dialog.showErrorBox('Restore initial state failed', message)
        createWindow('login')
      }
    } else if (!agentProc) {
      try {
        const embed = await startEmbeddedCua(dataRoot)
        startAgent(embed)
        await waitForDesktopAgent()
      } catch (restartError) {
        console.error('[desktop] restart failed:', restartError)
        message += ' The agent could not restart. Quit and reopen the app.'
      }
    }
    return { ok: false, error: message }
  } finally {
    factoryResetInProgress = false
    mainWindow?.setEnabled?.(true)
  }
})
