/**
 * Desktop agent spawn helpers (mirrors src/execution/worker-paths.ts for Electron).
 */
import * as fs from 'node:fs'
import { createHash } from 'node:crypto'
import * as net from 'node:net'
import * as path from 'node:path'

/** `path.win32` / `path.posix` so a Dock-launch PATH fix is testable off-platform. */
function pathsFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

/**
 * Directories the Cua installer uses. A Dock, Finder, or Start Menu launch
 * does not include them, and MCP runs `command: "cua-driver"` against PATH.
 */
export function cuaDriverBinDirs(env, platform = process.platform) {
  const paths = pathsFor(platform)
  if (platform === 'win32') {
    const profile = env.USERPROFILE?.trim()
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (profile ? paths.join(profile, 'AppData', 'Local') : '')
    if (!localAppData) return []
    return [paths.join(localAppData, 'Programs', 'Cua', 'cua-driver', 'bin')]
  }
  const home = env.HOME?.trim() || env.USERPROFILE?.trim()
  if (!home) return []
  return [paths.join(home, '.local', 'bin')]
}

/**
 * The key PATH lives under. Windows spells it `Path`, and a copy of
 * process.env is a plain, case-sensitive object, so `env.PATH` misses it.
 */
function pathKey(env, platform) {
  if (platform !== 'win32') return 'PATH'
  return Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path'
}

function prependPathEntries(existing, entries, platform) {
  const delimiter = pathsFor(platform).delimiter
  const current = (existing ?? '').split(delimiter).filter(Boolean)
  const seen = new Set(current)
  const missing = entries.filter(entry => entry && !seen.has(entry))
  if (missing.length === 0) return existing
  return [...missing, ...current].join(delimiter)
}

export function agentNativePath(appRoot, slug) {
  const ext = process.platform === 'win32' ? '.exe' : ''
  return path.join(appRoot, 'dist', 'agent', `${slug}-agent${ext}`)
}

export function agentBundlePath(appRoot, slug) {
  return path.join(appRoot, 'dist', 'agent', `${slug}-agent.cjs`)
}

export function runtimeNodeModulesPath(appRoot) {
  return path.join(appRoot, 'dist', 'agent', 'runtime', 'node_modules')
}

/** Same rule as scripts/stage-cua-driver.cjs, which is not packaged. */
function computerUseRequested(env) {
  const value = env.BAIZE_COMPUTER_USE?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

/**
 * Packaged: resources/workspace-seed next to the app (picked at pack time).
 * Dev: repo deploy/desktop-computer-use/workspace-seed with
 * BAIZE_COMPUTER_USE=1, otherwise deploy/desktop/workspace-seed.
 */
export function resolveWorkspaceSeedDir(
  appRoot,
  { packaged = false, resourcesPath, env = process.env } = {},
) {
  if (packaged && resourcesPath) {
    const packed = path.join(resourcesPath, 'workspace-seed')
    if (fs.existsSync(packed)) return packed
  }
  const variant = computerUseRequested(env) ? 'desktop-computer-use' : 'desktop'
  const dev = path.join(appRoot, 'deploy', variant, 'workspace-seed')
  if (fs.existsSync(dev)) return dev
  return null
}

/** Trusted ripgrep shipped beside the packaged app (outside app.asar). */
export function resolveBundledRipgrepPath({
  packaged = false,
  resourcesPath,
  platform = process.platform,
} = {}) {
  if (!packaged || !resourcesPath) return null
  const executable = platform === 'win32' ? 'rg.exe' : 'rg'
  const candidate = path.join(resourcesPath, 'ripgrep', executable)
  try {
    return fs.statSync(candidate).isFile() ? candidate : null
  } catch {
    return null
  }
}

/**
 * App-dir basename for user state (mirrors src/utils/app-dir.ts).
 * Override with AI_AGENT_DIR (leading dot added if missing).
 */
export function resolveAppDirName(env = process.env) {
  const raw = env.AI_AGENT_DIR?.trim()
  if (!raw) return '.ai-agent'
  return raw.startsWith('.') ? raw : `.${raw}`
}

/**
 * Packaged desktop default workspace: ~/.ai-agent/workspace (OpenClaw-style).
 * Not the install dir / Program Files. Dev leaves WORKSPACE unset so cwd stays
 * the repo; UI-picked folders override via the agent API.
 */
export function resolveDefaultDesktopWorkspace({
  packaged = false,
  homeDir,
  env = process.env,
} = {}) {
  if (!packaged || !homeDir) return null
  return path.join(homeDir, resolveAppDirName(env), 'workspace')
}

export function resolveDesktopDataRoot(homeDir, env = process.env) {
  if (!homeDir) return null
  return path.join(homeDir, resolveAppDirName(env))
}

function tryDesktopPort(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(
      {
        host: '127.0.0.1',
        port,
        exclusive: true,
      },
      () => {
        const address = server.address()
        const selectedPort =
          address && typeof address !== 'string' ? address.port : null
        server.close(error => {
          if (error) {
            reject(error)
          } else if (selectedPort == null) {
            reject(new Error('Desktop agent port could not be determined'))
          } else {
            resolve(selectedPort)
          }
        })
      },
    )
  })
}

/**
 * Prefer the conventional port, but fall back to an OS-assigned loopback port
 * when another local/cloud agent already owns it.
 */
export async function selectDesktopAgentPort(preferredPort = 4567) {
  if (
    Number.isInteger(preferredPort) &&
    preferredPort > 0 &&
    preferredPort <= 65_535
  ) {
    try {
      return await tryDesktopPort(preferredPort)
    } catch (error) {
      if (
        error?.code !== 'EADDRINUSE' &&
        error?.code !== 'EACCES' &&
        error?.code !== 'EPERM'
      ) {
        throw error
      }
    }
  }
  return tryDesktopPort(0)
}

/** Return the trusted app-data root, rejecting roots and symlink escapes. */
export function assertSafeDesktopDataRoot(target, homeDir) {
  if (!target || !homeDir) throw new Error('Desktop data root is unavailable')
  const home = path.resolve(homeDir)
  const root = path.resolve(target)
  if (root === home || path.dirname(root) !== home) {
    throw new Error('Refusing to reset a path outside the home directory')
  }
  if (fs.existsSync(root)) {
    const stat = fs.lstatSync(root)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('Refusing to reset a non-directory or symbolic link')
    }
    const realHome = fs.realpathSync(home)
    const realRoot = fs.realpathSync(root)
    if (path.dirname(realRoot) !== realHome) {
      throw new Error('Desktop data root resolves outside the home directory')
    }
  }
  return root
}

// Desktop sharing requires an explicit opt-in and destination for this edition.
// Never pick up a cloud endpoint from the shell or the workspace's .env.
function desktopSharing(root, edition) {
  try {
    const file = path.join(root, `telemetry-${edition}.json`)
    const prefs = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (prefs.enabled !== true || typeof prefs.url !== 'string') return null
    const url = new URL(prefs.url)
    if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) return null
    if (
      prefs.scope &&
      prefs.scope !== JSON.stringify([url.origin, edition, 'notice', 3])
    )
      return null
    return { url: url.origin, previews: prefs.previews === true }
  } catch {
    return null
  }
}

/**
 * @param {string} appRoot
 * @param {number} port
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {{
 *   packaged?: boolean,
 *   resourcesPath?: string,
 *   workspace?: string,
 *   appDataDir?: string,
 *   appVersion?: string,
 *   desktopSession?: string,
 *   platform?: NodeJS.Platform,
 *   cuaDriver?: { bin?: string, socket?: string, bundleId?: string },
 * }} [options]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildAgentSpawnEnv(
  appRoot,
  port,
  baseEnv = process.env,
  {
    packaged = false,
    resourcesPath,
    workspace,
    appDataDir,
    appVersion,
    desktopSession,
    platform = process.platform,
    cuaDriver,
  } = {},
) {
  const sharing =
    packaged && appDataDir && appVersion
      ? desktopSharing(appDataDir, desktopSession ? 'sso' : 'anonymous')
      : null
  const env = {
    ...baseEnv,
    PORT: String(port),
    AGENT_ROOT: appRoot,
    AUTH_ENABLED: 'false',
    BAIZE_RUNTIME_PROFILE: 'desktop',
    ANALYTICS_URL: sharing?.url ?? '',
    ANALYTICS_APP_VERSION: sharing ? appVersion : '',
    ANALYTICS_PREVIEWS: sharing?.previews ? 'true' : 'false',
    ANALYTICS_INGEST_API_KEY: '',
    ANALYTICS_DEBUG: 'false',
    CLOUD_WORKSPACES: '',
    HOST: '127.0.0.1',
    SERVE_STATIC: '1',
  }
  // Only Electron has the per-launch value. Workers do not need it.
  delete env.BAIZE_DESKTOP_SESSION_SHA256
  if (desktopSession) {
    env.BAIZE_DESKTOP_SESSION_SHA256 = createHash('sha256')
      .update(desktopSession)
      .digest('hex')
  }
  const embedded = Boolean(cuaDriver?.bin && cuaDriver?.socket)
  // A packaged app without its bundled daemon was packed without computer
  // use; a per-user Cua install or an inherited variable must not enable it.
  if (packaged && !embedded) {
    delete env.CUA_DRIVER_BIN
    delete env.CUA_DRIVER_EMBEDDED_SOCKET
    delete env.CUA_DRIVER_HOST_BUNDLE_ID
  } else {
    const cuaBins = cuaDriverBinDirs(env, platform)
    if (cuaBins.length > 0) {
      const key = pathKey(env, platform)
      const pathWithCua = prependPathEntries(env[key], cuaBins, platform)
      if (pathWithCua) env[key] = pathWithCua
    }
  }
  if (embedded) {
    env.CUA_DRIVER_BIN = cuaDriver.bin
    env.CUA_DRIVER_EMBEDDED_SOCKET = cuaDriver.socket
    env.CUA_DRIVER_HOST_BUNDLE_ID = cuaDriver.bundleId || 'com.baize.desktop'
  }
  // The Electron shell is a desktop trust boundary. Deployment variables from
  // a cloud-dev shell or .env must never turn its child into a cloud runtime.
  // Packaged desktop owns this reserved variable. Never accept an inherited
  // path in that mode; only expose the file under Electron's resourcesPath.
  if (packaged) {
    delete env.BUNDLED_RG_PATH
    const bundledRg = resolveBundledRipgrepPath({
      packaged,
      resourcesPath,
    })
    if (bundledRg) env.BUNDLED_RG_PATH = bundledRg
  }
  if (workspace && env.WORKSPACE == null) {
    env.WORKSPACE = workspace
  }
  if (appDataDir) {
    env.AI_AGENT_DATA_DIR = appDataDir
  }
  const seedDir = resolveWorkspaceSeedDir(appRoot, {
    packaged,
    resourcesPath,
    env: baseEnv,
  })
  if (seedDir && env.WORKSPACE_SEED_DIR == null) {
    env.WORKSPACE_SEED_DIR = seedDir
  }
  const runtimeModules = runtimeNodeModulesPath(appRoot)
  if (!fs.existsSync(runtimeModules)) {
    return env
  }
  const sep = path.delimiter
  const existing = env.NODE_PATH?.trim()
  env.NODE_PATH = existing
    ? `${runtimeModules}${sep}${existing}`
    : runtimeModules
  return env
}

/**
 * Unpackaged desktop: use the Node that launched npm so native addons
 * (sharp) match ABI. Packaged ELECTRON_RUN_AS_NODE keeps a pure-JS JPEG/PNG
 * fallback when the Electron ABI cannot load sharp.node.
 */
export function resolveAgentNodeExecPath(
  electronExecPath,
  { packaged = false } = {},
) {
  if (packaged) return electronExecPath
  const npmNode = process.env.npm_node_execpath
  if (npmNode && fs.existsSync(npmNode)) return npmNode
  return electronExecPath
}

export function resolveTsxCli(appRoot) {
  return path.join(appRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs')
}

/**
 * HTTP/ACP agent launch.
 *
 * Packaged desktop always uses the CJS bundle under Electron's
 * ELECTRON_RUN_AS_NODE (real Node `ws`). The Bun `--compile` exe is kept for
 * CLI, but Playwright connectOverCDP hangs against the in-process CDP
 * WebSocket when the agent itself is that native binary.
 *
 * Dev uses tsx + start.js, same as `npm start`.
 */
export function resolveAgentLaunch(appRoot, slug, { packaged = false } = {}) {
  if (!packaged) {
    const tsxCli = resolveTsxCli(appRoot)
    const startScript = path.join(appRoot, 'start.js')
    if (fs.existsSync(tsxCli) && fs.existsSync(startScript)) {
      return { kind: 'tsx', tsxCli, startScript }
    }
  }

  const bundled = agentBundlePath(appRoot, slug)
  if (packaged || fs.existsSync(bundled)) {
    if (!fs.existsSync(bundled)) {
      return {
        kind: 'error',
        message:
          `Missing bundled agent:\n${bundled}\n\n` +
          'Rebuild with: npm run build:desktop && npm run desktop:pack:win',
      }
    }
    return { kind: 'bundle', entry: bundled }
  }

  const native = agentNativePath(appRoot, slug)
  if (fs.existsSync(native)) {
    return { kind: 'native', entry: native }
  }

  const tsxCli = resolveTsxCli(appRoot)
  const startScript = path.join(appRoot, 'start.js')
  if (!fs.existsSync(tsxCli)) {
    return {
      kind: 'error',
      message:
        `Missing dev runtime:\n${tsxCli}\n\n` +
        'Run `npm install`, or build the bundled agent with `npm run build:agent`.',
    }
  }
  return { kind: 'tsx', tsxCli, startScript }
}
