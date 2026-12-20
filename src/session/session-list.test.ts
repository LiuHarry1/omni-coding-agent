import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithRequestScope } from '../utils/workspace/request-scope.js'
import { readSessionIndex, writeSessionIndex } from './session-index.js'
import {
  createSession,
  forgetSession,
  getSession,
  getSessionTranscriptPath,
  listSessions,
  setInjectedInstructions,
  setSessionTitle,
  setSessionWorkspace,
} from './store.js'

const alice = 'alice@example.com'
const bob = 'bob@example.com'
const first = { environmentId: 'cloud:abcdefgh', cwd: '/workspace/repo' }
const second = { ...first, environmentId: 'cloud:ijklmnop' }
let root: string
let home: string
const ids: string[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-list-'))
  home = path.join(root, 'alice')
  vi.stubEnv('AUTH_ENABLED', 'true')
  vi.stubEnv('USERS_ROOT', root)
})

afterEach(() => {
  for (const id of ids.splice(0)) forgetSession(id)
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

function create(ownerEmail = alice, agentHome = home) {
  const { id } = createSession({ agentHome, cwd: agentHome, ownerEmail })
  ids.push(id)
  return id
}

function list(owner?: string) {
  return runWithRequestScope({ agentHome: home, cwd: home }, () =>
    listSessions(owner),
  )
}

function makeLegacy(id: string) {
  const index = readSessionIndex(home)
  delete index.sessions[id].cloudWorkspaceId
  writeSessionIndex(index, home)
  forgetSession(id)
}

describe('session list cloud bindings', () => {
  it('keeps owner and home filtering for live and cold rows, including super view', () => {
    const id = create()
    const other = create(bob)
    const remote = create(bob, path.join(root, 'bob'))
    setSessionTitle(id, 'Existing title')
    const [original] = list(alice)
    expect(original).not.toHaveProperty('cloudWorkspaceId')
    setSessionWorkspace(id, first)
    setSessionWorkspace(other, second)
    setSessionWorkspace(remote, second)

    function check() {
      expect(list(alice)).toEqual([
        {
          ...original,
          lastActivityAt: expect.any(Number),
          cloudWorkspaceId: 'abcdefgh',
        },
      ])
      expect(list(bob).map(row => row.id)).toEqual([other])
      const all = list()
      expect(all).toHaveLength(3)
      expect(all).toContainEqual(
        expect.objectContaining({ id: remote, cloudWorkspaceId: 'ijklmnop' }),
      )
      expect(JSON.stringify(all)).not.toContain(first.cwd)
    }
    check()
    ids.forEach(forgetSession)
    check()
  })

  it('preserves index fields and the latest binding past the head across restarts', () => {
    const id = create()
    const index = readSessionIndex(home)
    const cached = { messageCount: 42, preview: 'cached', agentType: 'custom' }
    Object.assign(index.sessions[id], cached)
    writeSessionIndex(index, home)
    setSessionWorkspace(id, first)
    setInjectedInstructions(id, getSession(id)!, 'x'.repeat(64 * 1024))
    setSessionWorkspace(id, second)
    expect(readSessionIndex(home).sessions[id]).toMatchObject({
      ...cached,
      ownerEmail: alice,
      cloudWorkspaceId: 'ijklmnop',
    })
    forgetSession(id)
    expect(list(alice)[0]).toMatchObject({
      cloudWorkspaceId: 'ijklmnop',
      messageCount: 42,
    })
    setSessionWorkspace(id, { environmentId: 'local', cwd: home })
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    forgetSession(id)
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    expect(JSON.stringify(list(alice))).not.toContain('session-list-')
  })

  it('omits ambiguous legacy heads until a same-key bind refreshes the index', () => {
    const id = create()
    setSessionWorkspace(id, first)
    setInjectedInstructions(id, getSession(id)!, 'x'.repeat(64 * 1024))
    setSessionWorkspace(id, second)
    makeLegacy(id)
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    // A normal session load can confirm the last event; a list must not replay it.
    expect(getSession(id)?.workspace).toEqual(second)
    expect(list(alice)[0].cloudWorkspaceId).toBe('ijklmnop')
    setSessionWorkspace(id, second)
    forgetSession(id)
    expect(list(alice)[0].cloudWorkspaceId).toBe('ijklmnop')
  })

  it('uses only the final confirmed binding in a complete legacy head', () => {
    const id = create()
    setSessionWorkspace(id, first)
    setSessionWorkspace(id, second)
    const transcript = getSessionTranscriptPath(id)!
    makeLegacy(id)
    expect(list(alice)[0].cloudWorkspaceId).toBe('ijklmnop')
    fs.appendFileSync(
      transcript,
      JSON.stringify({
        type: 'workspace_bound',
        workspace: { environmentId: 'local', cwd: home },
      }) + '\n',
    )
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    expect(readSessionIndex(home).sessions[id]).not.toHaveProperty(
      'cloudWorkspaceId',
    )
  })

  it('never infers IDs from a project key or exposes invalid bindings', () => {
    const id = create()
    setSessionWorkspace(id, first)
    const transcript = getSessionTranscriptPath(id)!
    makeLegacy(id)
    const [created] = fs.readFileSync(transcript, 'utf8').split('\n')
    fs.writeFileSync(transcript, created + '\n')
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    setSessionWorkspace(id, { ...first, environmentId: 'cloud:../invalid' })
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    makeLegacy(id)
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
    const index = readSessionIndex(home)
    index.sessions[id].cloudWorkspaceId = home
    writeSessionIndex(index, home)
    expect(list(alice)[0]).not.toHaveProperty('cloudWorkspaceId')
  })
})
