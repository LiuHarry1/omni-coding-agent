import * as fs from 'fs'
import nativeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  computeProjectKey,
  getSessionDataDir,
  getSessionIndexPath,
  getSessionJsonlPath,
  getToolResultFilePath,
} from './paths.js'
import {
  createSession,
  forgetSession,
  getSession,
  setSessionWorkspace,
} from './store.js'

vi.mock('fs', async importOriginal => {
  const original = await importOriginal<typeof fs>()
  return {
    ...original,
    appendFileSync: vi.fn(original.appendFileSync),
    renameSync: vi.fn(original.renameSync),
    writeFileSync: vi.fn(original.writeFileSync),
  }
})

describe('workspace migration rollback', () => {
  const prior = { environmentId: 'cloud:abcdefgh', cwd: '/workspace/repo-one' }
  const next = { ...prior, environmentId: 'cloud:ijklmnop' }
  const sameKey = { ...prior, cwd: '/workspace/repo_one' }
  let home: string
  let id: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-migration-'))
    id = createSession({ agentHome: home, cwd: home }).id
    setSessionWorkspace(id, prior)
    const attachment = getToolResultFilePath(id, 'tool')
    fs.mkdirSync(path.dirname(attachment), { recursive: true })
    fs.writeFileSync(attachment, 'stored result')
  })

  afterEach(() => {
    vi.resetAllMocks()
    vi.restoreAllMocks()
    forgetSession(id)
    fs.rmSync(home, { recursive: true, force: true })
  })

  it.each([
    ['data move', next],
    ['partial append', next],
    ['index write', next],
    ['index replacement', next],
    ['same-key index replacement', sameKey],
  ] as const)(
    'restores the prior binding and retries after failed %s',
    (stage, target) => {
      const index = getSessionIndexPath(home)
      const transcript = getSessionJsonlPath(id)
      const data = getSessionDataDir(id)
      const originalIndex = fs.readFileSync(index)
      const originalBytes = fs.readFileSync(transcript)
      const failure = Object.assign(new Error(stage), { code: 'ENOSPC' })
      if (stage === 'partial append') {
        vi.mocked(fs.appendFileSync).mockImplementationOnce((file, row) => {
          nativeFs.appendFileSync(file, String(row).slice(0, 10))
          throw failure
        })
      } else if (stage === 'index write') {
        vi.mocked(fs.writeFileSync).mockImplementationOnce(file => {
          nativeFs.writeFileSync(file, '{')
          throw failure
        })
      } else {
        vi.mocked(fs.renameSync).mockImplementation((src, dest) => {
          if (stage === 'data move' ? src === data : dest === index)
            throw failure
          nativeFs.renameSync(src, dest)
        })
      }

      expect(() => setSessionWorkspace(id, target)).toThrow(failure)
      vi.resetAllMocks()
      expect(getSession(id)?.workspace).toEqual(prior)
      expect(getSessionJsonlPath(id)).toBe(transcript)
      expect(getSessionDataDir(id)).toBe(data)
      expect(fs.readFileSync(transcript)).toEqual(originalBytes)
      expect(fs.readFileSync(index)).toEqual(originalIndex)
      expect(
        fs.readdirSync(path.dirname(index)).filter(f => f.endsWith('.tmp')),
      ).toEqual([])

      function checkColdRestore(workspace: typeof prior) {
        forgetSession(id)
        expect(getSession(id, { agentHome: home })?.workspace).toEqual(
          workspace,
        )
        expect(getSessionJsonlPath(id)).toBe(
          getSessionJsonlPath(id, computeProjectKey(workspace), home),
        )
        expect(fs.readFileSync(getToolResultFilePath(id, 'tool'), 'utf8')).toBe(
          'stored result',
        )
      }
      checkColdRestore(prior)
      setSessionWorkspace(id, target)
      checkColdRestore(target)
    },
  )

  it('reports a failed undo but continues rolling back and rethrows the original error', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const transcript = getSessionJsonlPath(id)
    const data = getSessionDataDir(id)
    const failure = new Error('disk full')
    vi.mocked(fs.appendFileSync).mockImplementationOnce(() => {
      throw failure
    })
    vi.mocked(fs.renameSync).mockImplementation((src, dest) => {
      if (dest === data) throw new Error('data rollback failed')
      nativeFs.renameSync(src, dest)
    })
    expect(() => setSessionWorkspace(id, next)).toThrow(failure)
    expect(warn.mock.calls.flat().join(' ')).toContain('data rollback failed')
    expect(getSessionJsonlPath(id)).toBe(transcript)
    expect(fs.existsSync(transcript)).toBe(true)
  })
})
