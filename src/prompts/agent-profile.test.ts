import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BrowserConfig, BrowserTab } from '../browser/types.js'
import {
  closeBrowser,
  resolveTab,
  setBrowserBackendFactory,
} from '../browser/manager.js'
import { createTurnPromptResolver } from '../turn/turn-system-prompt.js'

const state = vi.hoisted(() => ({
  browser: { enabled: true, mode: 'extension' } as BrowserConfig,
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
  createTurnPromptResolver({
    cwd: process.cwd(),
    session: {
      id: 's1',
      permissionMode: { mode: 'agent' },
      agentType: agent.agentType,
    },
    prepared: {
      mainThreadProfile: agent,
      projectRules: '',
      memoryPromptSegment: '',
    },
    activeAgents: [],
  })({ modelId: 'qwen3.8-27b', usingFallback: false, tools: {} })

function fakeBrowser(tabs: BrowserTab[]) {
  setBrowserBackendFactory(async () => ({
    kind: 'isolated',
    listTabs: async () => tabs,
    createTab: async () => {
      throw new Error('Unexpected new tab')
    },
    closeTab: async () => {},
    send: async () => {
      throw new Error('Unexpected browser request')
    },
    getActiveUserTabId: async () => null,
    focusTab: async () => {},
    restoreTab: async () => {},
    dispose: async () => {},
  }))
}

describe('browser block in a primary profile prompt', () => {
  afterEach(async () => {
    await closeBrowser('s1')
    setBrowserBackendFactory(null)
    state.browser = { enabled: true, mode: 'extension' }
  })

  it('gives the browser agent the full session block', async () => {
    const prompt = await promptFor(primary('browser'))
    expect(prompt).toContain('Session startup')
  })

  it.each(['attach', 'isolated', 'extension'] as const)(
    'keeps the %s system prefix stable across browser turns',
    async mode => {
      state.browser = { enabled: true, mode }
      const agent = primary('browser')
      const initial = await promptFor(agent)
      const report = {
        title: 'Expense - Aug 2026 Meals & Food - SAP Concur',
        url:
          'https://us2.concursolutions.com/nui/expense/reports/' +
          'X'.repeat(20),
        targetId: 'A'.repeat(32),
      }
      const tabs = [report]
      fakeBrowser(tabs)
      await resolveTab(process.cwd(), undefined, 's1')
      const resumed = await promptFor(agent)
      expect(resumed.length - initial.length).toBe(0)
      expect(resumed).toBe(initial)
      expect(resumed).not.toContain(report.url)
      expect(resumed).not.toContain(report.title)
      expect(resumed).not.toContain(report.targetId)
      tabs.push({
        targetId: 'T2',
        url: 'https://example.test/',
        title: 'Other',
      })
      expect((await resolveTab(process.cwd(), undefined, 's1')).targetId).toBe(
        report.targetId,
      )
      await resolveTab(process.cwd(), 'T2', 's1')
      expect(await promptFor(agent)).toBe(initial)
      expect((await resolveTab(process.cwd(), undefined, 's1')).targetId).toBe(
        'T2',
      )
    },
  )

  it('keeps tab metadata out of other primaries too', async () => {
    fakeBrowser([
      { targetId: 'T1', url: 'https://example.test/', title: 'Approvals' },
    ])
    await resolveTab(process.cwd(), undefined, 's1')
    for (const rules of [
      { tools: ['browser_navigate'] },
      { disallowedTools: 'browser_*' },
    ]) {
      const prompt = await promptFor(primary('assistant', rules))
      expect(prompt).not.toMatch(/Session startup|example\.test|Approvals/)
    }
  })
})
