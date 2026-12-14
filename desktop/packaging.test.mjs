import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const configPath = require.resolve('./electron-builder.config.cjs')

function build(sso, computerUse, origin) {
  for (const [name, value] of Object.entries({
    BAIZE_DESKTOP_SSO: sso,
    BAIZE_COMPUTER_USE: computerUse,
    BAIZE_DESKTOP_SSO_ORIGIN: origin,
  })) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  delete require.cache[configPath]
  return require(configPath)
}

test('SSO is opt-in and independent of the computer-use seed, even across builds', () => {
  const env = { ...process.env }
  try {
    assert.throws(() => build('1', '1', 'http://example.test'), /HTTPS/)
    assert.deepEqual(
      build('1', '0', 'https://example.test').extraMetadata.desktopSso,
      {
        origin: 'https://example.test',
      },
    )
    for (const cua of ['1', undefined]) {
      const enterprise = build('1', cua)
      const standard = build(undefined, cua)
      assert.equal(standard.extraMetadata.desktopSso, false)
      assert.equal(standard.artifactName, undefined)
      assert.ok(standard.files.includes('!desktop/auth/**/*'))
      assert.deepEqual(enterprise.extraMetadata.desktopSso, {
        origin: 'https://baix.advantest.com',
      })
      assert.match(enterprise.artifactName, /-sso\./)
      assert.ok(!enterprise.files.includes('!desktop/auth/**/*'))
      for (const config of [enterprise, standard]) {
        assert.equal(
          config.extraResources[0].from.includes('computer-use'),
          !!cua,
        )
      }
    }
  } finally {
    process.env = env
    delete require.cache[configPath]
  }
})
