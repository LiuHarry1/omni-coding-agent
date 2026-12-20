import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getSafeMCPServerMetadata } from '../../services/mcp/policy.js'
import {
  getSafeSettings,
  mergeMCPServerEdit,
  patchSettings,
  resetSettingsCache,
  resolveEffectiveSettings,
  resolveSettings,
  setDesktopModel,
  validateMCPRemoval,
} from './manager.js'
import { runWithRequestScope } from '../workspace/request-scope.js'
import { applyWorkspaceSeed } from '../workspace/seed.js'
import type { ModelProfiles } from '../../services/llm/model-registry.js'

const previous = {
  AUTH_ENABLED: process.env.AUTH_ENABLED,
  AI_AGENT_MANAGED_DIR: process.env.AI_AGENT_MANAGED_DIR,
}

let root: string
let home: string
let workspace: string
let managed: string

function writeJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

const httpServer = (name: string) => ({
  url: `https://${name}.example.test/mcp?token=${name}-secret`,
  transport: 'http' as const,
  headers: { Authorization: `Bearer ${name}-secret` },
})

describe('settings layers', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-provenance-'))
    home = path.join(root, 'home')
    workspace = path.join(root, 'workspace')
    managed = path.join(root, 'managed')
    fs.mkdirSync(home)
    fs.mkdirSync(workspace)
    fs.mkdirSync(managed)
    process.env.AUTH_ENABLED = 'true'
    process.env.AI_AGENT_MANAGED_DIR = managed
    resetSettingsCache()
  })

  afterEach(() => {
    resetSettingsCache()
    fs.rmSync(root, { recursive: true, force: true })
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('isolates enterprise models from existing personal settings across workspaces', () => {
    const large = {
      model: 'company',
      provider: 'openai-compatible',
      baseURL: 'https://company.example/v1',
    }
    const personal = {
      ...large,
      model: 'personal',
      baseURL: 'https://personal.example/v1',
      apiKey: 'personal-key',
    }
    const settings = {
      models: { large: personal, small: personal, vision: personal },
      toolUseSummaries: false,
    }
    writeJson(path.join(home, '.ai-agent/settings.json'), settings)
    writeJson(path.join(workspace, '.ai-agent/settings.json'), settings)
    writeJson(path.join(workspace, '.ai-agent/settings.local.json'), settings)
    vi.stubEnv('AUTH_ENABLED', 'false')
    try {
      runWithRequestScope({ agentHome: home, cwd: workspace }, () => {
        const enterprise = {
          large,
          small: { model: 'fast' },
          vision: { ...large, model: 'image' },
        }
        setDesktopModel({ enterprise })
        for (const cwd of [workspace, path.join(root, 'fresh')]) {
          const { config } = resolveSettings(cwd)
          expect(config.models.large).toMatchObject(large)
          expect(config.models.medium).toMatchObject(large)
          expect(config.models.small).toMatchObject({ ...large, model: 'fast' })
          expect(config.imageGeneration).toMatchObject({
            ...enterprise.vision,
            enabled: true,
          })
          expect(JSON.stringify(config)).not.toContain('personal-key')
        }
        expect(resolveSettings(workspace).config.toolUseSummaries).toBe(false)
        expect(() =>
          patchSettings(workspace, 'user', {
            models: resolveSettings(workspace).config.models,
          }),
        ).toThrow(/enterprise/)
        setDesktopModel({ enterprise: { large } })
        expect(resolveSettings(workspace).config.imageGeneration.enabled).toBe(
          false,
        )
        setDesktopModel(null)
        expect(resolveSettings(workspace).config.models.large).toMatchObject(
          personal,
        )
      })
    } finally {
      setDesktopModel(null)
      vi.unstubAllEnvs()
    }
  })

  it('uses desktop defaults for stock chat tiers but never forwards a saved key to project or policy endpoints', () => {
    const seed = path.join(root, 'seed')
    writeJson(path.join(seed, '.ai-agent', 'settings.json'), {
      models: {
        large: { model: 'preset', baseURL: 'https://model.example.test/v1' },
      },
      toolUseSummaries: false,
    })
    const file = path.join(workspace, '.ai-agent', 'settings.json')
    const saved = {
      provider: 'openai',
      baseURL: 'https://saved.example/v1',
      apiKey: 'desktop-fixture-key',
      model: 'my-model',
    }
    vi.stubEnv('BAIZE_RUNTIME_PROFILE', 'desktop')
    try {
      setDesktopModel(saved)
      runWithRequestScope({ agentHome: home, cwd: workspace }, () => {
        const profiles = () => resolveSettings(workspace).config.models
        expect(profiles().large).toMatchObject(saved)
        applyWorkspaceSeed(workspace, seed)
        expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({
          toolUseSummaries: false,
        })
        for (const tier of Object.values(profiles()))
          expect(tier).toMatchObject(saved)
        for (const target of [
          path.join(workspace, '.ai-agent', 'settings.local.json'),
          path.join(managed, 'managed-settings.json'),
          path.join(home, '.ai-agent', 'settings.json'),
          file,
        ]) {
          writeJson(target, {
            models: { large: { baseURL: 'https://other.example/v1' } },
          })
          for (const tier of Object.values(profiles()))
            expect(tier.apiKey).not.toBe(saved.apiKey)
          fs.unlinkSync(target)
        }
      })
    } finally {
      setDesktopModel(null)
      vi.unstubAllEnvs()
    }
  })

  it('round-trips a template-only patch and drops stale overrides on model changes', () => {
    writeJson(path.join(home, '.ai-agent', 'settings.json'), {
      models: { large: { model: 'claude-opus-5.5', promptProfile: 'compact' } },
    })
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
      models: {
        large: { model: 'gateway', baseURL: 'https://gateway.test/v1' },
      },
    })
    runWithRequestScope({ agentHome: home, cwd: workspace }, () => {
      const patch = (large: Record<string, string>) =>
        patchSettings(workspace, 'project', {
          models: { large } as unknown as ModelProfiles,
        })
      expect(
        resolveSettings(workspace).config.models.large.promptProfile,
      ).toBeUndefined()
      patch({ promptProfile: 'qwen' })
      resetSettingsCache()
      expect(resolveSettings(workspace).config.models.large).toMatchObject({
        model: 'gateway',
        baseURL: 'https://gateway.test/v1',
        promptProfile: 'qwen',
      })
      expect(() => patch({ promptProfile: 'bad' })).toThrow()
      expect(
        patch({ model: 'gateway' }).config.models.large.promptProfile,
      ).toBe('qwen')
      expect(
        patch({ model: 'another' }).config.models.large.promptProfile,
      ).toBeUndefined()
    })
  })

  it('keeps the system-turn override local to the selected endpoint', () => {
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
      models: {
        large: {
          provider: 'anthropic',
          baseURL: 'https://gateway.test/v1',
          model: 'claude-opus-5-5',
          midConversationSystem: true,
        },
      },
    })
    runWithRequestScope({ agentHome: home, cwd: workspace }, () => {
      const patch = (large: Record<string, unknown>) =>
        patchSettings(workspace, 'project', {
          models: { large } as unknown as ModelProfiles,
        }).config.models.large
      expect(patch({ promptProfile: 'compact' }).midConversationSystem).toBe(
        true,
      )
      expect(
        patch({ baseURL: 'https://other.test/v1' }).midConversationSystem,
      ).toBeUndefined()
      expect(
        patch({ midConversationSystem: false }).midConversationSystem,
      ).toBe(false)
      expect(() => patch({ midConversationSystem: 'false' })).toThrow()
      expect(patch({ model: 'another' }).midConversationSystem).toBeUndefined()
    })
  })

  it('can patch a fallback template in a new layer without replacing model IDs', () => {
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
      models: {
        large: { model: 'claude-opus-5.5', promptProfile: 'compact' },
        medium: { model: 'fallback-gateway' },
      },
    })
    runWithRequestScope({ agentHome: home, cwd: workspace }, () => {
      const { config } = patchSettings(workspace, 'local', {
        models: { medium: { promptProfile: 'qwen' } } as ModelProfiles,
      })
      expect(config.models.large.promptProfile).toBe('compact')
      expect(config.models.medium).toMatchObject({
        model: 'fallback-gateway',
        promptProfile: 'qwen',
      })
      expect(config.models.small.promptProfile).toBe('qwen')
    })
  })

  it('tracks the winning layer and returns only masked MCP metadata', async () => {
    writeJson(path.join(home, '.ai-agent', 'settings.json'), {
      mcpServers: {
        shared: httpServer('user'),
        userOnly: httpServer('user-only'),
      },
    })
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
      mcpServers: {
        shared: httpServer('project'),
        projectOnly: httpServer('project-only'),
      },
    })
    writeJson(path.join(workspace, '.ai-agent', 'settings.local.json'), {
      mcpServers: {
        shared: httpServer('local'),
        localOnly: httpServer('local-only'),
      },
    })
    writeJson(path.join(managed, 'managed-settings.json'), {
      mcpServers: {
        shared: httpServer('managed'),
        managedOnly: httpServer('managed-only'),
      },
    })
    writeJson(
      path.join(workspace, '.ai-agent', 'plugins', 'example', '.mcp.json'),
      {
        pluginOnly: {
          command: 'npx',
          args: ['--token', 'plugin-secret'],
          env: { API_KEY: 'plugin-secret' },
        },
      },
    )

    const effective = await runWithRequestScope(
      { agentHome: home, cwd: workspace },
      () => resolveEffectiveSettings(workspace),
    )

    expect(effective.mcpProvenance).toMatchObject({
      shared: { configuredBy: 'managed', writable: false },
      userOnly: {
        configuredBy: 'user',
        writable: true,
        writableScope: 'user',
      },
      projectOnly: {
        configuredBy: 'project',
        writable: true,
        writableScope: 'project',
      },
      localOnly: {
        configuredBy: 'local',
        writable: true,
        writableScope: 'local',
      },
      managedOnly: { configuredBy: 'managed', writable: false },
      pluginOnly: { configuredBy: 'plugin', writable: false },
    })

    const safeSettings = getSafeSettings(effective)
    expect(safeSettings).not.toHaveProperty('mcpServers')
    const metadata = getSafeMCPServerMetadata(
      effective.effectiveMcpServers,
      effective.mcpProvenance,
    )
    expect(metadata.shared).toMatchObject({
      transport: 'http',
      configuredBy: 'managed',
      writable: false,
      headerNames: ['Authorization'],
    })
    expect(metadata.pluginOnly).toEqual({
      transport: 'stdio',
      configuredBy: 'plugin',
      writable: false,
    })
    expect(JSON.stringify(metadata)).not.toMatch(
      /managed-secret|plugin-secret|Bearer|npx/,
    )
    expect(
      validateMCPRemoval(effective.mcpProvenance, 'pluginOnly', 'user'),
    ).toMatchObject({ status: 409, error: expect.stringMatching(/read-only/) })
    expect(
      validateMCPRemoval(effective.mcpProvenance, 'projectOnly', 'user'),
    ).toMatchObject({ status: 409, error: expect.stringMatching(/project/) })
    expect(
      validateMCPRemoval(effective.mcpProvenance, 'missing', 'user'),
    ).toEqual({ status: 404, error: 'MCP server not found' })
    expect(
      validateMCPRemoval(effective.mcpProvenance, 'projectOnly', 'project'),
    ).toBeNull()
  })
})

describe('mergeMCPServerEdit', () => {
  const saved = {
    url: 'https://docs.example.test/mcp?token=old',
    transport: 'http' as const,
    type: 'streamableHttp',
    headers: { Authorization: 'Bearer old', 'X-Team': 'qa' },
  }

  it('replaces a typed header and keeps blank ones', () => {
    expect(
      mergeMCPServerEdit(saved, {
        transport: 'http',
        headers: { Authorization: 'Bearer new', 'X-Team': '' },
      }),
    ).toEqual({
      ...saved,
      headers: { Authorization: 'Bearer new', 'X-Team': 'qa' },
    })
  })

  it('drops removed headers and keeps the URL when none is sent', () => {
    const next = mergeMCPServerEdit(saved, {
      headers: { Authorization: '', 'New-Header': '' },
    })
    expect(next).toEqual({
      ...saved,
      headers: { Authorization: 'Bearer old' },
    })
  })

  it('takes a new URL and clears every header', () => {
    expect(
      mergeMCPServerEdit(saved, {
        url: ' https://docs.example.test/v2 ',
        headers: {},
      }),
    ).toEqual({
      url: 'https://docs.example.test/v2',
      transport: 'http',
      type: 'streamableHttp',
    })
  })
})

describe('hooks settings', () => {
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hooks-settings-'))
    home = path.join(root, 'home')
    workspace = path.join(root, 'workspace')
    managed = path.join(root, 'managed')
    fs.mkdirSync(home)
    fs.mkdirSync(workspace)
    fs.mkdirSync(managed)
    // With sign-in on, the user settings come from `home` rather than from
    // the home directory of whoever runs the tests.
    process.env.AUTH_ENABLED = 'true'
    process.env.AI_AGENT_MANAGED_DIR = managed
    resetSettingsCache()
  })

  afterEach(() => {
    resetSettingsCache()
    fs.rmSync(root, { recursive: true, force: true })
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  const resolveHooks = () =>
    runWithRequestScope({ agentHome: home, cwd: workspace }, () =>
      resolveSettings(workspace),
    ).config.hooks

  it('combines the hooks of every settings file', () => {
    writeJson(path.join(home, '.ai-agent', 'settings.json'), {
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: 'notify-done' }] }],
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'guard', timeout: 5 }],
          },
        ],
      },
    })
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Write',
            hooks: [{ type: 'command', command: 'check-paths' }],
          },
        ],
      },
    })

    expect(resolveHooks()).toEqual({
      Stop: [{ hooks: [{ type: 'command', command: 'notify-done' }] }],
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'guard', timeout: 5 }],
        },
        {
          matcher: 'Edit|Write',
          hooks: [{ type: 'command', command: 'check-paths' }],
        },
      ],
    })
  })

  it('skips events and hook types it does not run, keeping the rest', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {
        hooks: {
          SessionStart: [
            { hooks: [{ type: 'command', command: 'load-context' }] },
          ],
          PostToolUse: [
            {
              matcher: 'Edit',
              hooks: [
                { type: 'prompt', prompt: 'Was this edit safe?' },
                { type: 'command', command: 'format' },
              ],
            },
            { hooks: [{ type: 'prompt', prompt: 'Only a prompt hook' }] },
          ],
        },
      })

      expect(resolveHooks()).toEqual({
        PostToolUse: [
          { matcher: 'Edit', hooks: [{ type: 'command', command: 'format' }] },
        ],
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('leaves hooks unset when no file configures any', () => {
    writeJson(path.join(workspace, '.ai-agent', 'settings.json'), {})

    expect(resolveHooks()).toBeUndefined()
  })
})
