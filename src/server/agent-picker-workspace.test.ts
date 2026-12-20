import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { expect, it, vi } from 'vitest'
import { resetSettingsCache } from '../utils/settings/manager.js'
import { loadAgentPickerWorkspace } from './agent-picker-workspace.js'

it('uses the desktop seed picker on the first request to an empty workspace', async ({
  onTestFinished,
}) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-picker-'))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    resetSettingsCache()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const cwd = path.join(root, 'workspace')
  const seed = path.join(root, 'seed')
  vi.stubEnv('HOME', root)
  vi.stubEnv('USERPROFILE', root)
  vi.stubEnv('AUTH_ENABLED', 'false')
  vi.stubEnv('CLOUD_WORKSPACES', '')
  vi.stubEnv('AI_AGENT_MANAGED_DIR', path.join(root, 'managed'))
  vi.stubEnv('WORKSPACE_SEED_DIR', seed)

  const config = path.join(seed, '.ai-agent')
  fs.mkdirSync(cwd)
  fs.mkdirSync(path.join(config, 'agents'), { recursive: true })
  fs.writeFileSync(
    path.join(config, 'agents', 'browser.md'),
    '---\nname: browser\ndescription: Browser Automation\nmode: primary\n---\nUse the browser.\n',
  )
  fs.writeFileSync(
    path.join(config, 'settings.json'),
    JSON.stringify({
      agents: {
        picker: { modes: [], primaries: ['browser'] },
        default: { mode: 'agent', agentType: 'browser' },
      },
    }),
  )

  const { picker } = await loadAgentPickerWorkspace(
    { environmentId: 'local', cwd },
    cwd,
  )
  expect(picker.modes).toEqual([])
  expect(picker.primaries.map(a => a.agentType)).toEqual(['browser'])
  expect(picker.default).toEqual({ mode: 'agent', agentType: 'browser' })
})
