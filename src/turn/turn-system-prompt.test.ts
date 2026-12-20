import { describe, expect, it, vi } from 'vitest'
import type { AnyTool } from '../core/types.js'
import { computeSimpleEnvInfo } from '../constants/prompts.js'
import { createTurnPromptResolver } from './turn-system-prompt.js'

vi.mock('../constants/prompts.js', () => ({
  computeSimpleEnvInfo: vi.fn(
    async (model: string) => `# Environment\nModel: ${model}`,
  ),
}))
vi.mock('../utils/permissions/workspace-boundary-prompt.js', () => ({
  workspaceBoundaryPromptSection: () => '\nWorkspace boundary',
}))

const tool = {} as AnyTool
const request = {
  modelId: 'claude-opus-5.5',
  usingFallback: false,
  tools: { Read: tool, Agent: tool, Skill: tool, ToolSearch: tool },
  deferredToolPool: { TodoWrite: tool, mcp__file: tool },
}

function fixture(): Parameters<typeof createTurnPromptResolver>[0] {
  return {
    cwd: process.cwd(),
    session: {
      id: 'prompt-test',
      permissionMode: { mode: 'agent' },
      agentType: null,
    },
    prepared: {
      projectRules: 'Project rules\nProject memory',
      mainThreadProfile: null,
      memoryPromptSegment: '',
    },
    activeAgents: [{ agentType: 'Explore' }],
  }
}

describe('main system prompt', () => {
  it.each(['claude-opus-5.5', 'qwen3.8'])(
    'assembles stable instructions for %s',
    async modelId => {
      const prompt = await createTurnPromptResolver(fixture())({
        ...request,
        modelId,
      })
      expect(prompt).toMatchSnapshot()
      expect(prompt).toBe(
        await createTurnPromptResolver(fixture())({ ...request, modelId }),
      )
      expect(prompt.match(/Project memory/g)).toHaveLength(1)
      expect(prompt).not.toContain('mcp__file')
      expect(prompt).toMatch(
        /^You are an agent working with the user toward their goals, using your own judgment along the way\./,
      )
      expect(prompt).not.toMatch(/Baize|白泽|Anthropic's official CLI|\/fast\b/)
      expect(prompt).toContain(
        'You must treat information you learn about the user and their project as private.',
      )
      expect(prompt).toContain(
        "you don't need to wrap up early or hand off mid-task",
      )
      if (modelId === 'qwen3.8') {
        expect(prompt).toContain("Don't implement until the user agrees.")
        expect(prompt).toContain(
          'Before reporting a task complete, verify it actually works',
        )
        expect(prompt).toContain('# Using your tools')
        expect(prompt).toContain('subagent_type=Explore')
        expect(prompt).not.toMatch(/Claude|# Harness|Do build original games/)
      } else {
        expect(prompt).toContain('Report outcomes faithfully')
        expect(prompt).not.toMatch(
          /# Doing tasks|# Using your tools|subagent_type=Explore/,
        )
      }
      expect(prompt).toContain(
        'Never call the deferred tool alongside its lookup',
      )
    },
  )

  it('uses per-tier overrides even with identical gateway aliases', async () => {
    const resolve = createTurnPromptResolver({
      ...fixture(),
      primary: 'compact',
      fallback: 'qwen',
    })
    const gateway = { ...request, modelId: 'gateway' }
    expect(await resolve(gateway)).toContain('# Harness')
    const fallback = await resolve({ ...gateway, usingFallback: true })
    expect(fallback).toContain('# Doing tasks')
    expect(fallback).toBe(await createTurnPromptResolver(fixture())(gateway))
  })

  it.each([
    ['claude-opus-5.5', 'Do build original games'],
    ['Claude-Opus-5-5-20261213[1m]', 'Do build original games'],
    ['claude-haiku-5.5', 'The reasoning effort setting changes'],
    ['claude-fable-5-2', '# Memory, notes and feedback'],
    ['claude-sonnet-5-5', null],
    ['claude-opus-4-8', null],
  ])('selects the compact suffix for %s', async (modelId, suffix) => {
    const prompt = await createTurnPromptResolver(fixture())({
      ...request,
      modelId,
      tools: { Read: tool, Edit: tool },
    })
    if (suffix) {
      expect(prompt.indexOf(suffix)).toBeGreaterThan(
        prompt.indexOf('# Context management'),
      )
    } else {
      expect(prompt).not.toMatch(
        /Do build original games|# Finishing work|The reasoning effort setting changes/,
      )
    }
    if (/^claude-(opus|sonnet)-5[.-]5/i.test(modelId)) {
      expect(prompt).toContain('without a prior Read')
      expect(prompt).not.toContain('Use Read before editing existing files.')
    } else {
      expect(prompt).toContain('Use Read before editing existing files.')
      expect(prompt).not.toContain('without a prior Read')
    }
  })

  it('switches Edit guidance by actual model, not the configured template', async () => {
    const resolve = createTurnPromptResolver({
      ...fixture(),
      primary: 'engineering',
      fallback: 'compact',
    })
    const tools = { Read: tool, Edit: tool, Write: tool }
    const primary = await resolve({ ...request, tools })
    expect(primary).toContain('without a prior Read')
    expect(primary).toContain('Write still requires a full Read')
    const fallback = await resolve({
      modelId: 'qwen3.8',
      usingFallback: true,
      tools,
    })
    expect(fallback).not.toContain('without a prior Read')
    expect(fallback).toContain('Use Read before editing existing files.')
  })

  it('refreshes only when a relevant tool capability changes', async () => {
    const resolve = createTurnPromptResolver({
      ...fixture(),
      primary: 'engineering',
    })
    vi.mocked(computeSimpleEnvInfo).mockClear()
    const first = await resolve(request)
    const promoted = await resolve({
      ...request,
      tools: { ...request.tools, TodoWrite: tool },
      deferredToolPool: { mcp__other: tool },
    })
    expect(promoted).toBe(first)
    expect(computeSimpleEnvInfo).toHaveBeenCalledTimes(1)
    const restricted = await resolve({
      ...request,
      tools: { Read: tool, Bash: tool },
    })
    expect(restricted).not.toMatch(
      /ToolSearch|TodoWrite|Skill|Explore|Use Agent|Grep:/,
    )
    expect(restricted).toContain(
      'Prefer dedicated tools over Bash when one fits (Read)',
    )
    expect(computeSimpleEnvInfo).toHaveBeenCalledTimes(2)
    const noExplore = await createTurnPromptResolver({
      ...fixture(),
      primary: 'engineering',
      activeAgents: [],
    })(request)
    expect(noExplore).toContain('Use the Agent tool')
    expect(noExplore).not.toContain('subagent_type=Explore')
  })

  it('replaces default instructions for a primary and drops private memory outside agent mode', async () => {
    const input = fixture()
    input.session.agentType = 'custom'
    input.prepared.mainThreadProfile = {
      agentType: 'custom',
      mode: 'primary',
      description: 'test',
      whenToUse: 'test',
      systemPrompt: 'Custom instructions',
      omitProjectRules: true,
    }
    input.prepared.memoryPromptSegment = 'Private memory'
    const resolve = createTurnPromptResolver(input)
    const fallback = { ...request, modelId: 'qwen3.8', usingFallback: true }
    expect(await resolve(request)).toContain('Model: claude-opus-5.5')
    expect(await resolve(fallback)).toBe(
      'Custom instructions\n\n# Environment\nModel: qwen3.8\nWorkspace boundary\n\nPrivate memory',
    )
    for (const mode of ['ask', 'plan'] as const) {
      input.session.permissionMode = { mode }
      const prompt = await resolve(fallback)
      expect(prompt).toContain('# Doing tasks')
      expect(prompt).not.toMatch(
        /Private memory|Custom instructions|claude-opus/,
      )
    }
  })
})
