/**
 * Stage dist/desktop-resources/cua-driver for Electron.
 *
 * The desktop pack scripts run this before electron-builder. Computer use is
 * a pack-time choice: only with BAIZE_COMPUTER_USE=1 is a cua-driver binary
 * copied in, and a packaged app without one never starts cua-driver.
 * Otherwise the directory is emptied, so a binary from an earlier
 * computer-use pack cannot leak into this one.
 *
 *   node scripts/stage-cua-driver.cjs [--target darwin-arm64|darwin-x64|win32-x64|linux-x64]
 *
 * CUA_DRIVER_BIN overrides the source path.
 */
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const stageRoot = path.join(root, 'dist', 'desktop-resources', 'cua-driver')

function parseArgs(argv = process.argv.slice(2)) {
  let target = `${process.platform}-${process.arch}`
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--target') {
      target = argv[++i]
      if (!target) throw new Error('--target requires a value')
      continue
    }
    if (arg.startsWith('--target=')) {
      target = arg.slice('--target='.length)
      continue
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  return target
}

function defaultSource(target, env = process.env) {
  if (env.CUA_DRIVER_BIN?.trim()) return env.CUA_DRIVER_BIN.trim()
  const platform = target.split('-')[0]
  if (platform !== process.platform) return null
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    if (!local) return null
    return path.join(
      local,
      'Programs',
      'Cua',
      'cua-driver',
      'bin',
      'cua-driver.exe',
    )
  }
  return path.join(os.homedir(), '.local', 'bin', 'cua-driver')
}

function thinDarwin(source, destination, arch) {
  const lipoArch = arch === 'arm64' ? 'arm64' : arch === 'x64' ? 'x86_64' : null
  if (!lipoArch) return false
  const result = spawnSync(
    'lipo',
    ['-thin', lipoArch, source, '-output', destination],
    { encoding: 'utf8' },
  )
  return result.status === 0
}

function computerUseRequested(env = process.env) {
  const value = env.BAIZE_COMPUTER_USE?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

function stage(target, { env = process.env, dir = stageRoot } = {}) {
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  if (!computerUseRequested(env)) {
    fs.writeFileSync(
      path.join(dir, 'manifest.json'),
      JSON.stringify({ present: false, target, computerUse: false }, null, 2) +
        '\n',
    )
    console.log(
      '[stage-cua-driver] computer use off: cua-driver not bundled (set BAIZE_COMPUTER_USE=1 to bundle it)',
    )
    return false
  }
  const platform = target.split('-')[0]
  const arch = target.split('-')[1]
  const executable = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
  const destination = path.join(dir, executable)
  const source = defaultSource(target, env)
  if (!source || !fs.existsSync(source)) {
    throw new Error(
      `BAIZE_COMPUTER_USE is set but no cua-driver binary was found for ${target}` +
        (source ? ` at ${source}` : '') +
        '; install cua-driver or set CUA_DRIVER_BIN',
    )
  }
  const thinned = platform === 'darwin' && thinDarwin(source, destination, arch)
  if (!thinned) fs.copyFileSync(source, destination)
  fs.chmodSync(destination, 0o755)
  fs.writeFileSync(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      { present: true, target, source, thinned, computerUse: true },
      null,
      2,
    ) + '\n',
  )
  console.log(
    `[stage-cua-driver] ${thinned ? 'thinned' : 'copied'} ${source} -> ${destination}`,
  )
  return true
}

module.exports = { computerUseRequested, parseArgs, stage, stageRoot }

if (require.main === module) {
  try {
    stage(parseArgs())
  } catch (error) {
    console.error(`[stage-cua-driver] ${error.message || error}`)
    process.exit(1)
  }
}
