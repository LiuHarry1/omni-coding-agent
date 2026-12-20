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
const {
  readIntegrationManifest,
  stageIntegration,
} = require('../src/execution/integrations.cjs')
const {
  desktopEdition,
  enterpriseModels,
  settingsFile,
} = require('./edition.cjs')

const edition = desktopEdition(process.env.BRICKWING_EDITION)
const enterprise = edition === 'enterprise'
const repo = path.join(__dirname, '..')
const models = enterprise
  ? enterpriseModels(path.join(repo, 'enterprise', 'settings'))
  : undefined
const integrations = enterprise ? readIntegrationManifest(repo) : undefined

// Downstream builds can check the final bundles without embedding private
// identifiers in this config (which is itself copied into the application).
function checkCommunityResources(resources) {
  const policy = path.join(repo, 'enterprise/community-exclusions.json')
  if (!fs.existsSync(policy)) return
  const blocked = JSON.parse(fs.readFileSync(policy, 'utf8')).map(value =>
    value.toLowerCase(),
  )
  for (const relative of fs.readdirSync(resources, { recursive: true })) {
    const file = path.join(resources, relative)
    let content = relative.toLowerCase()
    if (
      /\.(?:[cm]?js|html|json|md|css|yml|txt)$/i.test(file) &&
      fs.lstatSync(file).isFile()
    )
      content += `\n${fs.readFileSync(file, 'utf8').toLowerCase()}`
    if (blocked.some(value => content.includes(value)))
      throw new Error(`Unexpected private content in ${relative}`)
  }
}

// No integration glob in `files`: reject stale or accidentally staged trees
// before creating the selected runtime files ourselves.
function packageIntegrations(root) {
  const destination = path.join(root, 'integrations')
  for (const dir of [
    destination,
    path.join(path.dirname(root), 'integrations'),
    path.join(root, 'enterprise'),
    path.join(path.dirname(root), 'enterprise'),
  ]) {
    if (fs.lstatSync(dir, { throwIfNoEntry: false }))
      throw new Error(`Unexpected packaged ${path.basename(dir)}`)
  }
  if (!integrations) return
  const { directories, sshDirectories } = integrations
  for (const name of directories) stageIntegration(repo, name, destination)
  // Carry only explicitly enabled SSH uploads, not the private source file.
  if (sshDirectories.length) {
    fs.writeFileSync(
      path.join(destination, 'private.json'),
      JSON.stringify({ directories: sshDirectories, sshDirectories }),
      { flag: 'wx' },
    )
  }
}

// electron-builder writes extraMetadata to the installed package.json. Never
// consult the launching shell to decide whether a packaged app requires SSO.
function desktopSso() {
  if (process.env.BAIZE_DESKTOP_SSO !== '1') return false
  const origin = process.env.BAIZE_DESKTOP_SSO_ORIGIN
  const url = origin && URL.parse(origin)
  if (!url || url.protocol !== 'https:' || origin !== url.origin)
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
  // Releases are uploaded by CI. Even --publish never otherwise infers
  // an updater URL from the checkout's Git remote for DMG and NSIS builds.
  publish: null,
  extraMetadata: { desktopSso: sso, desktopEdition: edition },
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
    const { desktopSso: actual, desktopEdition: packagedEdition } = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf8'),
    )
    if (fs.existsSync(path.join(path.dirname(root), 'app-update.yml')))
      throw new Error('Unexpected auto-update configuration in desktop bundle')
    if (
      packagedEdition !== edition ||
      fs.existsSync(path.join(root, 'desktop/setup/index.html')) === enterprise
    )
      throw new Error('Packaged desktop model edition mismatch')
    // Only write the selected edition's settings to the staged resources.
    // Both enterprise variants use the same models, never a second preset.
    const source = path.join(
      __dirname,
      '..',
      workspaceSeed,
      '.ai-agent',
      'settings.json',
    )
    const settings = JSON.parse(fs.readFileSync(source, 'utf8'))
    settings.models = models
    const target = path.join(path.dirname(root), settingsFile)
    const local = path.join(path.dirname(target), 'settings.local.json')
    if (JSON.parse(fs.readFileSync(local, 'utf8')).models)
      throw new Error(
        'Remove model presets from workspace seed settings.local.json',
      )
    fs.writeFileSync(target, `${JSON.stringify(settings, null, 2)}\n`, {
      flag: 'wx',
    })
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
    packageIntegrations(root)
    if (!enterprise) checkCommunityResources(path.dirname(root))
  },
  ...(sso || enterprise
    ? {
        artifactName:
          '${productName}-${version}-${os}-${arch}' +
          (enterprise ? '-enterprise' : '') +
          (sso ? '-sso' : '') +
          '.${ext}',
      }
    : {}),
  electronDownload: {
    mirror: electronMirror,
  },
  directories: {
    // electron-builder also writes unpacked apps and update metadata here.
    output: `dist-desktop/${edition}`,
  },
  files: [
    'desktop/**/*',
    ...(enterprise ? ['!desktop/setup/**/*', '!desktop/model-setup.mjs'] : []),
    'src/utils/settings/desktop-defaults.mjs',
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
    'brand.json',
    'package.json',
    '!node_modules',
  ],
  extraResources: [
    {
      from: workspaceSeed,
      to: 'workspace-seed',
      filter: ['**/*', '!.ai-agent/settings.json'],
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
