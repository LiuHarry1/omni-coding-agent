import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { modelStore, normalizeProfile, testProfile } from './model-setup.mjs'
import { hasModelSettings } from '../src/utils/settings/desktop-defaults.mjs'

const profile = {
  provider: 'openai',
  model: 'demo',
  baseURL: 'https://example.test/v1',
  apiKey: 'fixture-key',
}

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brickwing-model-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('only fresh workspaces and the unmodified desktop seed need setup', t => {
  const root = temp(t)
  const workspace = path.join(root, 'workspace')
  const settings = path.join(workspace, path.basename(root))
  const configured = () => hasModelSettings(root, workspace)
  assert.equal(configured(), false)
  fs.mkdirSync(settings, { recursive: true })
  const project = path.join(settings, 'settings.json')
  fs.writeFileSync(project, '{}')
  assert.equal(configured(), false)
  const large = {
    provider: 'anthropic',
    baseURL: 'http://localhost:4141/v1',
    model: 'claude-opus-5.5',
  }
  const models = {
    large,
    medium: large,
    small: { ...large, model: 'claude-sonnet-5.5' },
  }
  fs.writeFileSync(project, JSON.stringify({ models }))
  assert.equal(configured(), false)
  models.small.apiKey = 'fixture-key'
  fs.writeFileSync(project, JSON.stringify({ models }))
  assert.equal(configured(), true)
  fs.writeFileSync(project, '{}')
  fs.writeFileSync(
    path.join(settings, 'settings.local.json'),
    JSON.stringify({ models: { large: profile } }),
  )
  assert.equal(configured(), true)
  fs.writeFileSync(path.join(settings, 'settings.local.json'), '{}')
  fs.writeFileSync(
    path.join(root, 'settings.json'),
    JSON.stringify({ models: { large: profile } }),
  )
  assert.equal(configured(), true)
  fs.writeFileSync(path.join(root, 'settings.json'), '{')
  assert.equal(configured(), true)
})

test('accepts HTTPS or loopback and rejects URL credentials and malformed input', () => {
  for (const baseURL of [
    'http://example.test',
    'https://x:y@example.test',
    'file:///tmp',
    'https://example.test?key=test',
    'not a URL',
  ]) {
    assert.equal(normalizeProfile({ ...profile, baseURL }), undefined)
  }
  for (const patch of [
    { model: ' ' },
    { apiKey: '' },
    { provider: 'unknown' },
    { apiKey: 'key\nextra' },
  ])
    assert.equal(normalizeProfile({ ...profile, ...patch }), undefined)
  const local = normalizeProfile({
    ...profile,
    provider: 'openai-compatible',
    baseURL: 'http://127.0.0.1:11434/v1/',
    apiKey: '',
  })
  assert.equal(local.baseURL, 'http://127.0.0.1:11434/v1')
  assert.equal(local.apiKey, 'not-needed')
})

for (const [provider, route, field] of [
  ['openai', 'responses', 'output'],
  ['anthropic', 'messages', 'content'],
  ['openai-compatible', 'chat/completions', 'choices'],
]) {
  test(`checks ${provider} using its actual model route`, async () => {
    const result = await testProfile(
      { ...profile, provider },
      async (url, options) => {
        assert.equal(url, `${profile.baseURL}/${route}`)
        assert.equal(options.redirect, 'error')
        assert.equal(JSON.parse(options.body).model, profile.model)
        assert.ok(!options.body.includes(profile.apiKey))
        if (provider === 'anthropic')
          assert.equal(options.headers['x-api-key'], profile.apiKey)
        else
          assert.equal(
            options.headers.Authorization,
            `Bearer ${profile.apiKey}`,
          )
        return Response.json({ [field]: [{ type: 'message' }] })
      },
    )
    assert.equal(result, 'ok')
  })
}

test('never returns upstream response details or treats a login page as success', async () => {
  for (const [status, expected] of [
    [401, 'denied'],
    [429, 'quota'],
    [404, 'invalid'],
    [503, 'unavailable'],
    [200, 'invalid'],
  ]) {
    assert.equal(
      await testProfile(
        profile,
        async () => new Response(profile.apiKey, { status }),
      ),
      expected,
    )
  }
  assert.equal(
    await testProfile(profile, async () => Response.json({ error: 'bad key' })),
    'invalid',
  )
  assert.equal(
    await testProfile(profile, async () => {
      throw new Error(profile.apiKey)
    }),
    'unavailable',
  )
})

test('saves local JSON without touching the legacy profile', t => {
  const root = temp(t)
  const legacy = path.join(root, '.desktop-model')
  fs.writeFileSync(legacy, 'legacy ciphertext')
  const store = modelStore(root)
  assert.equal(store.load(), null)
  store.save(profile)
  const file = path.join(root, '.desktop-model.json')
  assert.equal(fs.readFileSync(legacy, 'utf8'), 'legacy ciphertext')
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), profile)
  assert.deepEqual(modelStore(root).load(), profile)
  if (process.platform !== 'win32')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  fs.writeFileSync(file, 'broken')
  assert.equal(store.load(), null)
})
