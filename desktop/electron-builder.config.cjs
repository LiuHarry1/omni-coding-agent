/**
 * Desktop package config — productName comes from brand.json.
 *
 * Invoked from the repo root (`electron-builder --config desktop/...`), so
 * `files` / `extraResources` paths below are relative to the repo root, not
 * to this directory.
 */

const brand = require('../brand.json')
const { computerUseRequested } = require('../scripts/stage-cua-driver.cjs')
const fs = require('node:fs')
const path = require('node:path')

// electron-builder writes extraMetadata to the installed package.json. Never
// consult the launching shell to decide whether a packaged app requires SSO.
function desktopSso() {
  if (process.env.BAIZE_DESKTOP_SSO !== '1') return false
  const origin =
    process.env.BAIZE_DESKTOP_SSO_ORIGIN || 'https://baix.advantest.com'
  const url = new URL(origin)
  if (url.protocol !== 'https:' || origin !== url.origin)
    throw new Error('BAIZE_DESKTOP_SSO_ORIGIN must be an HTTPS origin')
  return { origin }
}
const sso = desktopSso()

// A computer-use pack ships the seed that wires up cua-driver; see
// deploy/desktop/README.md.
const workspaceSeed = computerUseRequested()
  ? 'deploy/desktop-computer-use/workspace-seed'
  : 'deploy/desktop/workspace-seed'

// GitHub electron releases often stall in CN (got request timeout). Override with ELECTRON_MIRROR.
const electronMirror =
  process.env.ELECTRON_MIRROR ||
  process.env.npm_config_electron_mirror ||
  'https://npmmirror.com/mirrors/electron/'

module.exports = {
  appId: 'com.baize.desktop',
  productName: brand.name,
  extraMetadata: { desktopSso: sso },
  // Fail packaging if the staged files disagree with the requested edition.
  afterPack: async ({ appOutDir, electronPlatformName, packager }) => {
    const root =
      electronPlatformName === 'darwin'
        ? path.join(
            appOutDir,
            `${packager.appInfo.productFilename}.app`,
            'Contents',
            'Resources',
            'app',
          )
        : path.join(appOutDir, 'resources', 'app')
    const actual = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
    ).desktopSso
    if (
      sso
        ? actual?.origin !== sso.origin || Object.keys(actual).length !== 1
        : actual !== false
    )
      throw new Error('Packaged Desktop SSO configuration mismatch')
    for (const entry of ['auth/controller.mjs', 'login/index.html']) {
      if (fs.existsSync(path.join(root, 'desktop', entry)) !== Boolean(sso))
        throw new Error(`Unexpected Desktop SSO contents: ${entry}`)
    }
  },
  ...(sso
    ? { artifactName: '${productName}-${version}-${os}-${arch}-sso.${ext}' }
    : {}),
  electronDownload: {
    mirror: electronMirror,
  },
  directories: {
    output: 'dist-desktop',
  },
  files: [
    'desktop/**/*',
    '!desktop/**/*.test.mjs',
    '!desktop/icons/*.{icns,ico}',
    ...(!sso ? ['!desktop/auth/**/*', '!desktop/login/**/*'] : []),
    'dist/agent/**/*',
    '!dist/agent/**/*.map',
    '!dist/agent/*-agent',
    '!dist/agent/*-agent.exe',
    'dist/worker/**/*',
    '!dist/worker/**/*.map',
    'web/dist/**/*',
    'integrations/**/*',
    'brand.json',
    'package.json',
    '!node_modules',
  ],
  extraResources: [
    {
      from: workspaceSeed,
      to: 'workspace-seed',
      filter: ['**/*'],
    },
    {
      from: 'chrome-extension',
      to: 'chrome-extension',
      filter: ['**/*', '!**/*.pem', '!**/*.crx'],
    },
    {
      from: 'dist/desktop-resources/ripgrep',
      to: 'ripgrep',
      filter: ['**/*'],
    },
    {
      from: 'dist/desktop-resources/cua-driver',
      to: 'cua-driver',
      filter: computerUseRequested() ? ['**/*'] : ['manifest.json'],
    },
  ],
  asar: false,
  win: {
    icon: 'desktop/icons/BrickWing-Lift.ico',
    target: ['nsis'],
  },
  mac: {
    icon: 'desktop/icons/BrickWing-Lift.icns',
    target: ['dmg'],
  },
  linux: {
    icon: 'desktop/icons/BrickWing-Lift.png',
    target: ['AppImage'],
  },
}
