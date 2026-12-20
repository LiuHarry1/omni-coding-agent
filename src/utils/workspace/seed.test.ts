import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  applyWorkspaceSeed,
  seedUserWorkspaceIfNeeded,
  WORKSPACE_SEEDED_MARKER,
} from './seed.js'

const previousSeedDir = process.env.WORKSPACE_SEED_DIR
const cleanup: string[] = []

afterEach(() => {
  vi.unstubAllEnvs()
  if (previousSeedDir === undefined) {
    delete process.env.WORKSPACE_SEED_DIR
  } else {
    process.env.WORKSPACE_SEED_DIR = previousSeedDir
  }
  for (const dir of cleanup.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('keeps deployment models out of desktop projects without changing existing files or cloud seeds', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brickwing-seed-'))
  cleanup.push(root)
  const seed = path.join(root, 'seed')
  const workspace = path.join(root, 'workspace')
  const file = path.join('.ai-agent', 'settings.json')
  const target = path.join(workspace, file)
  const original = {
    models: { large: { model: 'company' } },
    browser: { enabled: true },
  }
  fs.mkdirSync(path.join(seed, '.ai-agent'), { recursive: true })
  fs.writeFileSync(path.join(seed, file), JSON.stringify(original))
  vi.stubEnv('BAIZE_RUNTIME_PROFILE', 'desktop')
  applyWorkspaceSeed(workspace, seed)
  expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({
    browser: original.browser,
  })
  fs.writeFileSync(target, '{"personal":true}')
  applyWorkspaceSeed(workspace, seed)
  expect(fs.readFileSync(target, 'utf8')).toBe('{"personal":true}')
  vi.stubEnv('BAIZE_RUNTIME_PROFILE', 'cloud')
  applyWorkspaceSeed(path.join(root, 'cloud'), seed)
  expect(
    JSON.parse(fs.readFileSync(path.join(root, 'cloud', file), 'utf8')),
  ).toEqual(original)
})

describe('skill env templates', () => {
  it('adds a missing .env and .env.example without overwriting an edited .env', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-seed-env-'))
    cleanup.push(parent)
    const seed = path.join(parent, 'seed')
    const workspace = path.join(parent, 'workspace')
    const template = 'TOKEN=example\n'
    fs.mkdirSync(path.join(seed, '.ai-agent', 'skills', 'wiki-search'), {
      recursive: true,
    })
    fs.writeFileSync(
      path.join(seed, '.ai-agent', 'skills', 'wiki-search', '.env.example'),
      template,
    )
    fs.mkdirSync(path.join(workspace, '.ai-agent', 'skills', 'wiki-search'), {
      recursive: true,
    })
    fs.writeFileSync(path.join(workspace, WORKSPACE_SEEDED_MARKER), '{}\n')
    process.env.WORKSPACE_SEED_DIR = seed

    expect(seedUserWorkspaceIfNeeded(workspace)).toBe(true)
    const skill = path.join(workspace, '.ai-agent', 'skills', 'wiki-search')
    expect(fs.readFileSync(path.join(skill, '.env.example'), 'utf8')).toBe(
      template,
    )
    expect(fs.readFileSync(path.join(skill, '.env'), 'utf8')).toBe(template)

    fs.writeFileSync(path.join(skill, '.env'), 'TOKEN=real\n')
    expect(seedUserWorkspaceIfNeeded(workspace)).toBe(false)
    expect(fs.readFileSync(path.join(skill, '.env'), 'utf8')).toBe(
      'TOKEN=real\n',
    )
  })
})

describe('workspace seed disablement', () => {
  it('does not write a marker when WORKSPACE_SEED_DIR is explicitly disabled', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-seed-off-'))
    cleanup.push(parent)
    const remoteOnlyCwd = path.join(parent, 'missing-container-cwd')
    process.env.WORKSPACE_SEED_DIR = ''

    expect(seedUserWorkspaceIfNeeded(remoteOnlyCwd)).toBe(false)
    expect(
      fs.existsSync(path.join(remoteOnlyCwd, WORKSPACE_SEEDED_MARKER)),
    ).toBe(false)
  })
})
