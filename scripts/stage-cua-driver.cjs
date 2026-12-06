/**
 * Copy a cua-driver binary into dist/desktop-resources/cua-driver for Electron.
 *
 * The desktop pack scripts run this before electron-builder. A missing binary
 * still creates the directory so packaging can continue; the app then falls
 * back to the per-user install path.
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

function defaultSource(target) {
  if (process.env.CUA_DRIVER_BIN?.trim()) return process.env.CUA_DRIVER_BIN.trim()
  const platform = target.split('-')[0]
  if (platform !== process.platform) return null
  if (platform === 'win32') {
    const local = process.env.LOCALAPPDATA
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

function stage(target) {
  fs.mkdirSync(stageRoot, { recursive: true })
  const platform = target.split('-')[0]
  const arch = target.split('-')[1]
  const executable = platform === 'win32' ? 'cua-driver.exe' : 'cua-driver'
  const destination = path.join(stageRoot, executable)
  const source = defaultSource(target)
  if (!source || !fs.existsSync(source)) {
    fs.writeFileSync(
      path.join(stageRoot, 'manifest.json'),
      JSON.stringify({ present: false, target }, null, 2) + '\n',
    )
    console.warn(
      `[stage-cua-driver] no binary for ${target}; desktop will use the per-user install if one exists`,
    )
    return
  }
  fs.rmSync(destination, { force: true })
  const thinned = platform === 'darwin' && thinDarwin(source, destination, arch)
  if (!thinned) fs.copyFileSync(source, destination)
  fs.chmodSync(destination, 0o755)
  fs.writeFileSync(
    path.join(stageRoot, 'manifest.json'),
    JSON.stringify(
      { present: true, target, source, thinned },
      null,
      2,
    ) + '\n',
  )
  console.log(
    `[stage-cua-driver] ${thinned ? 'thinned' : 'copied'} ${source} -> ${destination}`,
  )
}

stage(parseArgs())
