import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import edition from './edition.cjs'

const require = createRequire(import.meta.url)
const origin = 'https://login.example.test'
const large = {
  provider: 'openai-compatible',
  model: 'example-instruct',
  baseURL: 'https://models.example.test/v1',
  maxOutputTokens: 8192,
}
const models = { large, small: { ...large, model: 'example-mini' } }

function write(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(obj))
}

// Exercise the production config, including its separate settings sources,
// without reading or replacing any models or integrations in the checkout.
function fixture(t) {
  const env = { ...process.env }
  const tmp = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'brickwing-editions-')),
  )
  const configPath = path.join(tmp, 'desktop/electron-builder.config.cjs')
  t.after(() => {
    process.env = env
    delete require.cache[configPath]
    fs.rmSync(tmp, { recursive: true, force: true })
  })
  for (const file of [
    'desktop/electron-builder.config.cjs',
    'desktop/edition.cjs',
    'src/execution/integrations.cjs',
    'scripts/stage-cua-driver.cjs',
    'brand.json',
  ]) {
    const target = path.join(tmp, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(require.resolve(`../${file}`), target)
  }
  const privateSeed = path.join(
    tmp,
    'enterprise/settings',
    edition.settingsFile,
  )
  write(privateSeed, { models, internalOnly: true })
  write(path.join(tmp, 'deploy/desktop', edition.settingsFile), {
    browser: { enabled: true },
  })
  write(path.join(tmp, 'deploy/desktop-computer-use', edition.settingsFile), {
    mcpServers: { 'cua-driver': { command: 'cua-driver', args: ['mcp'] } },
  })

  function build(variant, cua, sso, ssoOrigin) {
    for (const [name, value] of Object.entries({
      BRICKWING_EDITION: variant,
      BAIZE_DESKTOP_SSO: sso,
      BAIZE_COMPUTER_USE: cua,
      BAIZE_DESKTOP_SSO_ORIGIN: ssoOrigin,
    })) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    delete require.cache[configPath]
    return require(configPath)
  }

  function pack(config, platform = 'win32') {
    const appOutDir = fs.mkdtempSync(path.join(tmp, 'pack-'))
    const resources = path.join(
      appOutDir,
      platform === 'darwin' ? 'Example.app/Contents/Resources' : 'resources',
    )
    const app = path.join(resources, 'app')
    const settings = path.join(resources, edition.settingsFile)
    write(path.join(app, 'package.json'), config.extraMetadata)
    write(path.join(path.dirname(settings), 'settings.local.json'), {})
    if (config.extraMetadata.desktopEdition === 'community')
      write(path.join(app, 'desktop/setup/index.html'), {})
    if (config.extraMetadata.desktopSso) {
      write(path.join(app, 'desktop/auth/controller.mjs'), {})
      write(path.join(app, 'desktop/login/index.html'), {})
    }
    const run = () =>
      config.afterPack({
        appOutDir,
        electronPlatformName: platform,
        packager: { appInfo: { productFilename: 'Example' } },
      })
    return { app, resources, settings, run }
  }
  const integrations = path.join(tmp, 'enterprise/integrations')
  const manifest = path.join(integrations, 'private.json')
  return { tmp, privateSeed, integrations, manifest, build, pack }
}

test('only enterprise ships models in the selected workspace seed', async t => {
  const { tmp, build, pack } = fixture(t)
  assert.throws(() => build('unknown'), /BRICKWING_EDITION/)
  for (const cua of ['0', '1']) {
    for (const sso of ['0', '1']) {
      for (const variant of ['enterprise', 'community', undefined]) {
        const config = build(variant, cua, sso, origin)
        const enterprise = variant === 'enterprise'
        assert.equal(
          config.extraMetadata.desktopEdition,
          variant ?? 'community',
        )
        assert.equal(
          config.directories.output,
          enterprise ? 'dist-desktop/enterprise' : 'dist-desktop/community',
        )
        assert.equal(config.files.includes('!desktop/setup/**/*'), enterprise)
        const seed = config.extraResources[0]
        assert.ok(seed.filter.includes('!.ai-agent/settings.json'))
        const { resources, settings, run } = pack(config)
        await run()
        const source = path.join(tmp, seed.from, '.ai-agent', 'settings.json')
        const original = JSON.parse(fs.readFileSync(source, 'utf8'))
        delete original.models
        const staged = JSON.parse(fs.readFileSync(settings, 'utf8'))
        assert.deepEqual(
          staged,
          enterprise ? { ...original, models } : original,
        )
        if (enterprise)
          assert.deepEqual(edition.enterpriseModels(resources), models)
      }
    }
  }
})

test('community builds without private models and ignores private configuration', async t => {
  const { tmp, privateSeed, manifest, build, pack } = fixture(t)
  write(privateSeed, {})
  write(manifest, { directories: ['../not-allowed'] })
  const { app, settings, run } = pack(build())
  await run()
  assert.equal(fs.existsSync(path.join(app, 'integrations')), false)
  assert.deepEqual(JSON.parse(fs.readFileSync(settings, 'utf8')), {
    browser: { enabled: true },
  })
  assert.throws(() => build('enterprise'), /models.large/)
  fs.rmSync(path.join(tmp, 'enterprise'), { recursive: true })
  await pack(build()).run()
  assert.throws(() => build('enterprise'), /ENOENT/)
})

test('neither edition infers or ships updater metadata from the Git remote', async t => {
  const { build, pack } = fixture(t)
  for (const variant of ['community', 'enterprise']) {
    const config = build(variant)
    assert.equal(config.publish, null)
    const { resources, run } = pack(config)
    write(path.join(resources, 'app-update.yml'), { provider: 'github' })
    await assert.rejects(run(), /Unexpected auto-update configuration/)
  }
})

test('community rejects private identifiers in compiled resources', async t => {
  const { tmp, build, pack } = fixture(t)
  write(path.join(tmp, 'enterprise/community-exclusions.json'), [
    'private.example',
  ])
  const { app, run } = pack(build('community'))
  write(path.join(app, 'dist/agent/bundle.cjs'), 'https://PRIVATE.example')
  await assert.rejects(run, /Unexpected private content/)
})

test('only enterprise stages approved integration runtime files', async t => {
  const { integrations, manifest, build, pack } = fixture(t)
  for (const file of [
    'index.js',
    'lib/main.mjs',
    'helper/Example.java',
    'lib/main.test.js',
    'scripts/mock.mjs',
    'tests/example.js',
    '.git/hook.js',
    '.env',
    'node_modules/example/index.js',
    'README.md',
  ])
    write(path.join(integrations, 'example', file), {})
  write(path.join(integrations, 'other/index.js'), {})
  const noManifest = pack(build('enterprise'))
  await noManifest.run()
  assert.equal(fs.existsSync(path.join(noManifest.app, 'integrations')), false)
  write(manifest, { directories: ['example'] })
  for (const variant of ['enterprise', 'community', undefined]) {
    const config = build(variant)
    assert.ok(
      !config.files.some(pattern => pattern.startsWith('integrations/')),
    )
    const { app, run } = pack(config, 'darwin')
    await run()
    const staged = path.join(app, 'integrations')
    if (variant === 'enterprise') {
      assert.deepEqual(
        fs.readdirSync(staged, { recursive: true }).sort(),
        [
          'example',
          'example/helper',
          'example/helper/Example.java',
          'example/index.js',
          'example/lib',
          'example/lib/main.mjs',
        ].map(file => path.normalize(file)),
      )
    } else assert.equal(fs.existsSync(staged), false)
  }
  write(manifest, {
    directories: ['example', 'other'],
    sshDirectories: ['example'],
    note: 'local only',
  })
  const enterprise = pack(build('enterprise'))
  await enterprise.run()
  const staged = path.join(enterprise.app, 'integrations/private.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(staged, 'utf8')), {
    directories: ['example'],
    sshDirectories: ['example'],
  })
})

test('rejects stale integrations, invalid names and symlinks', async t => {
  const { tmp, integrations, manifest, build, pack } = fixture(t)
  for (const variant of ['enterprise', 'community']) {
    for (const location of ['app', 'resources']) {
      const staged = pack(build(variant))
      write(path.join(staged[location], 'integrations/extra/index.js'), {})
      await assert.rejects(staged.run(), /Unexpected packaged integrations/)
      const leaked = pack(build(variant))
      write(path.join(leaked[location], 'enterprise/settings/private.json'), {})
      await assert.rejects(leaked.run(), /Unexpected packaged enterprise/)
    }
  }
  for (const directories of [['../other'], ['a', 'A'], ['*'], [1], 'example']) {
    write(manifest, { directories })
    assert.throws(() => build('enterprise'), /Invalid integration/)
  }
  write(manifest, { directories: ['example'] })
  write(path.join(integrations, 'example/lib/main.js'), {})
  await assert.rejects(
    pack(build('enterprise')).run(),
    /Missing integration entry point/,
  )
  write(path.join(integrations, 'example/index.js'), {})
  fs.symlinkSync(tmp, path.join(integrations, 'example/lib/link'), 'junction')
  await assert.rejects(pack(build('enterprise')).run(), /symlinks/)
})

test('enterprise packaging rejects missing models and embedded credentials', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brickwing-pack-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const file = path.join(root, edition.settingsFile)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{}')
  assert.throws(() => edition.enterpriseModels(root), /models.large/)
  const large = {
    provider: 'openai',
    model: 'test',
    baseURL: 'https://example.test/v1',
  }
  for (const patch of [
    { apiKey: 'fixture-key' },
    { headers: { Authorization: 'fixture' } },
    { baseURL: 'https://example.test?token=fixture' },
  ]) {
    fs.writeFileSync(
      file,
      JSON.stringify({ models: { large: { ...large, ...patch } } }),
    )
    assert.throws(
      () => edition.enterpriseModels(root),
      /workspace-seed\/\.ai-agent\/settings\.json/,
    )
  }
})

test('SSO needs an explicit HTTPS origin and is independent of computer use', t => {
  const { build } = fixture(t)
  for (const invalid of [
    undefined,
    '',
    'bad',
    'http://example.test',
    `${origin}/path`,
  ]) {
    assert.throws(
      () => build(undefined, '1', '1', invalid),
      /BAIZE_DESKTOP_SSO_ORIGIN.*HTTPS/,
    )
  }
  for (const cua of ['1', undefined]) {
    const enabled = build(undefined, cua, '1', origin)
    const standard = build(undefined, cua, undefined, origin)
    assert.equal(standard.extraMetadata.desktopSso, false)
    assert.equal(standard.artifactName, undefined)
    assert.ok(standard.files.includes('!desktop/auth/**/*'))
    assert.deepEqual(enabled.extraMetadata.desktopSso, { origin })
    assert.match(enabled.artifactName, /-sso\./)
    assert.ok(!enabled.files.includes('!desktop/auth/**/*'))
    for (const config of [enabled, standard]) {
      assert.equal(
        config.extraResources[0].from.includes('computer-use'),
        !!cua,
      )
    }
  }
})
