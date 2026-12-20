/**
 * Locate the cua-driver binary the desktop app embeds.
 *
 * A bundled copy under Electron resources wins. Otherwise the standard
 * installer path is used, still spawned by BrickWing so macOS TCC stays on BrickWing.
 */
import * as fs from 'node:fs'
import * as path from 'node:path'

export const CUA_HOST_BUNDLE_ID = 'com.baize.desktop'

function pathsFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function isFile(candidate) {
  if (!candidate) return false
  try {
    return fs.statSync(candidate).isFile()
  } catch {
    return false
  }
}

/**
 * @param {{ packaged?: boolean, resourcesPath?: string, platform?: NodeJS.Platform }} [options]
 */
export function resolveBundledCuaDriverPath({
  packaged = false,
  resourcesPath,
  platform = process.platform,
} = {}) {
  if (!packaged || !resourcesPath) return null
  const executable = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
  const candidate = path.join(resourcesPath, 'cua-driver', executable)
  return isFile(candidate) ? candidate : null
}

/**
 * @param {{ homeDir?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform }} [options]
 */
export function resolveInstalledCuaDriverPath({
  homeDir,
  env = process.env,
  platform = process.platform,
} = {}) {
  const paths = pathsFor(platform)
  if (platform === 'win32') {
    const profile = env.USERPROFILE?.trim()
    const localAppData =
      env.LOCALAPPDATA?.trim() ||
      (profile ? paths.join(profile, 'AppData', 'Local') : '')
    if (!localAppData) return null
    const candidate = paths.join(
      localAppData,
      'Programs',
      'Cua',
      'cua-driver',
      'bin',
      'cua-driver.exe',
    )
    return isFile(candidate) ? candidate : null
  }
  const home = homeDir?.trim() || env.HOME?.trim() || env.USERPROFILE?.trim()
  if (!home) return null
  const candidate = paths.join(home, '.local', 'bin', 'cua-driver')
  return isFile(candidate) ? candidate : null
}

/**
 * @param {{
 *   packaged?: boolean,
 *   resourcesPath?: string,
 *   homeDir?: string,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: NodeJS.Platform,
 * }} [options]
 */
export function resolveCuaDriverBinary(options = {}) {
  return (
    resolveBundledCuaDriverPath(options) ||
    resolveInstalledCuaDriverPath(options)
  )
}

export function embeddedCuaSocketPath(dataRoot, platform = process.platform) {
  if (platform === 'win32') return '\\\\.\\pipe\\baize-cua-driver'
  if (!dataRoot) return null
  return path.join(dataRoot, 'cua-driver.sock')
}
