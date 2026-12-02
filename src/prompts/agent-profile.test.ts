import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserConfig } from '../browser/types.js'
import type { BrowserHandoff } from '../browser/manager.js'

const state = vi.hoisted(() => ({
  handoff: null as BrowserHandoff | null,
  browser: { enabled: true, mode: 'extension' } as BrowserConfig,
}))

vi.mock('../browser/manager.js', () => ({
  getBrowserHandoff: () => state.handoff,
}))

vi.mock('../utils/settings/manager.js', async importOriginal => {
  const real =
    await importOriginal<typeof import('../utils/settings/manager.js')>()
  return {
    ...real,
    resolveSettings: (cwd: string) => {
      const resolved = real.resolveSettings(cwd)
      return {
        ...resolved,
        config: { ...resolved.config, browser: state.browser },
      }
    },
  }
})

const { getSystemPromptForAgentProfile } = await import('./agent-profile.js')
const { parseAgentFromMarkdown } =
  await import('../tools/AgentTool/mergeAgents.js')

function primary(name: string, frontmatter: Record<string, unknown> = {}) {
  return parseAgentFromMarkdown({
    filePath: `x/${name}.md`,
    baseDir: 'x',
    source: 'project',
    frontmatter: { name, description: name, mode: 'primary', ...frontmatter },
    body: `You are ${name}.`,
  }).agent!
}

const promptFor = (agent: ReturnType<typeof primary>) =>
  getSystemPromptForAgentProfile(agent, process.cwd(), undefined, 's1', 'm')

const openPage: BrowserHandoff = {
  targetId: 'T1',
  url: 'http://127.0.0.1:5173/approvals',
  title: 'Approvals',
}

describe('browser block in a primary profile prompt', () => {
  afterEach(() => {
    state.handoff = null
    state.browser = { enabled: true, mode: 'extension' }
  })

  it('gives the browser agent the full session block', async () => {
    const prompt = await promptFor(primary('browser'))
    expect(prompt).toContain('Session startup')
  })

  it('gives other primaries nothing before this chat opened a page', async () => {
    const prompt = await promptFor(
      primary('assistant', { disallowedTools: 'LSP' }),
    )
    expect(prompt).not.toContain('Session startup')
    expect(prompt).not.toContain('already has a page open')
  })

  it('gives other primaries only the handoff once a page is open', async () => {
    state.handoff = openPage
    const prompt = await promptFor(
      primary('assistant', { disallowedTools: 'LSP' }),
    )
    expect(prompt).toContain(
      'This chat already has a page open: Approvals — http://127.0.0.1:5173/approvals (tab T1).',
    )
    expect(prompt).not.toContain('Session startup')
  })

  it('omits the handoff when the profile cannot drive the browser', async () => {
    state.handoff = openPage
    expect(
      await promptFor(primary('assistant', { disallowedTools: 'browser_*' })),
    ).not.toContain('already has a page open')
    expect(
      await promptFor(primary('assistant', { tools: ['Read'] })),
    ).not.toContain('already has a page open')
    state.browser = { enabled: false }
    expect(
      await promptFor(primary('assistant', { disallowedTools: 'LSP' })),
    ).not.toContain('already has a page open')
  })
})
