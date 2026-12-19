import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getSafeSettings,
  patchSettings,
  resetSettingsCache,
  resolveSettings,
} from '../../utils/settings/manager.js'
import { SettingsFileSchema } from '../../utils/settings/schema.js'
import {
  getAgentHome,
  runWithRequestScope,
} from '../../utils/workspace/request-scope.js'
import { getImageGenerationConfig as resolveImageConfig } from './config.js'

const getImageGenerationConfig = () =>
  resolveImageConfig(resolveSettings(getAgentHome()).config.imageGeneration)

let root: string
let home: string
let managed: string
const vision = {
  provider: 'openai-compatible',
  baseURL: 'http://localhost:4141/v1',
  model: 'gpt-image-2.5-flare',
}

function file(dir: string) {
  return path.join(dir, '.ai-agent', 'settings.json')
}

function write(filename: string, profile?: object) {
  fs.mkdirSync(path.dirname(filename), { recursive: true })
  fs.writeFileSync(
    filename,
    JSON.stringify({
      models: {
        large: {
          provider: 'openai-compatible',
          vision: true,
          apiKey: 'chat',
          model: 'chat-model',
        },
        vision: profile,
      },
    }),
  )
  resetSettingsCache()
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'image-settings-'))
  home = path.join(root, 'home')
  managed = path.join(root, 'managed', 'managed-settings.json')
  vi.stubEnv('AI_AGENT_MANAGED_DIR', path.dirname(managed))
  vi.stubEnv('AI_AGENT_DIR', '.ai-agent')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('CLOUD_WORKSPACES', '')
  vi.stubEnv('BAIZE_RUNTIME_PROFILE', 'desktop')
  resetSettingsCache()
})

afterEach(() => {
  resetSettingsCache()
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

describe('models.vision in settings files', () => {
  it('does not inherit a provider from chat models, defaults, or incomplete profiles', () => {
    expect(getImageGenerationConfig().enabled).toBe(false)
    write(file(home))
    expect(getImageGenerationConfig().enabled).toBe(false)
    for (const key of ['provider', 'baseURL', 'model']) {
      write(file(home), { ...vision, [key]: undefined, enabled: true })
      expect(getImageGenerationConfig().enabled).toBe(false)
    }
  })

  it('accepts a standalone project profile but respects a user opt-out', () => {
    const project = path.join(root, 'repo')
    write(file(project), vision)
    const config = resolveSettings(project).config
    expect(config.imageGeneration).toMatchObject({
      ...vision,
      enabled: true,
      quality: 'medium',
      size: '1024x1024',
      timeout: 200000,
    })
    expect(config.imageGeneration).not.toHaveProperty('apiKey')
    expect(config.models.large.model).toBe('chat-model')
    write(file(home), { ...vision, enabled: false, apiKey: 'user' })
    write(file(project), { ...vision, baseURL: 'https://project.invalid' })
    expect(resolveSettings(project).config.imageGeneration).toMatchObject({
      ...vision,
      enabled: false,
      apiKey: 'user',
    })
  })

  it('keeps the full profile out of public settings and preserves it on unrelated updates', () => {
    const profile = { ...vision, apiKey: 'image-key' }
    write(file(home), profile)
    const safe = getSafeSettings(resolveSettings(home))
    expect(safe).not.toHaveProperty('imageGeneration')
    expect(safe.models).not.toHaveProperty('vision')
    patchSettings(home, 'user', { disabledTools: ['TestTool'] })
    expect(
      JSON.parse(fs.readFileSync(file(home), 'utf8')).models.vision,
    ).toEqual(profile)
  })

  it('validates vision even when configured separately from the chat tiers', () => {
    const parse = (profile: object) =>
      SettingsFileSchema.safeParse({ models: { vision: profile } }).success
    expect(parse(vision)).toBe(true)
    for (const patch of [
      { enabled: 'true' },
      { provider: 'other' },
      { quality: 'ultra' },
      { size: '1024x1536' },
      { timeout: 0 },
      { timeout: 600001 },
      { timeout: 0.5 },
      { model: '../models' },
      { apiKey: 'one\ntwo' },
      { baseURL: 'file:///tmp/a' },
      { baseURL: 'https://user:password@example.org' },
      { baseURL: 'https://example.org/?key=abc' },
      { scope: 'managed' },
    ])
      expect(parse({ ...vision, ...patch })).toBe(false)
  })

  it('requires a managed endpoint in Cloud and keeps user keys scoped to that endpoint', () => {
    vi.stubEnv('BAIZE_RUNTIME_PROFILE', 'cloud')
    write(file(home), { ...vision, apiKey: 'desktop' })
    expect(getImageGenerationConfig().enabled).toBe(false)
    const baseURL = 'https://managed.invalid/v1'
    write(managed, { baseURL, model: 'images' })
    expect(getImageGenerationConfig()).not.toHaveProperty('apiKey')
    const desktop = resolveSettings(home).config.imageGeneration
    expect(desktop.enabled).toBe(true)
    vi.stubEnv('AUTH_ENABLED', 'true')
    expect(resolveImageConfig(desktop).enabled).toBe(false)
    const cwd = '/workspace/repo'
    const alice = path.join(root, 'alice')
    write(file(alice), { ...vision, baseURL, apiKey: 'alice-secret' })
    runWithRequestScope({ agentHome: alice, cwd }, () => {
      expect(getImageGenerationConfig()).toMatchObject({
        enabled: true,
        baseURL,
        model: 'images',
        apiKey: 'alice-secret',
      })
    })
    runWithRequestScope({ agentHome: path.join(root, 'bob'), cwd }, () => {
      expect(getImageGenerationConfig().enabled).toBe(false)
      expect(getImageGenerationConfig()).not.toHaveProperty('apiKey')
    })
  })
})
