import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthedRequest } from './auth/identity.js'
import { resolveChatWorkspaceBinding } from './routes/chat.js'
import { sessionListForRequest } from './session.js'
import { runWithRequestScope } from '../utils/workspace/request-scope.js'
import {
  readSessionIndex,
  writeSessionIndex,
} from '../session/session-index.js'
import {
  createSession,
  forgetSession,
  getSession,
  getSessionTranscriptPath,
  listSessions,
  setInjectedInstructions,
  setSessionWorkspace,
} from '../session/store.js'

const alice = 'alice@example.com'
const bob = 'bob@example.com'
const ssh = { environmentId: 'ssh:build-host', cwd: '/home/user/repo' }
const cloud = { environmentId: 'cloud:abcdefgh', cwd: '/workspace/private' }
let root: string
let home: string
const ids: string[] = []

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'session-sidebar-'))
  home = path.join(root, 'alice')
  vi.stubEnv('AUTH_ENABLED', 'true')
  vi.stubEnv('USERS_ROOT', root)
})

afterEach(() => {
  ids.splice(0).forEach(forgetSession)
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

function create(ownerEmail?: string, agentHome = home) {
  const { id } = createSession({ agentHome, cwd: agentHome, ownerEmail })
  ids.push(id)
  return id
}

function rows(role = 'super', profile: 'cloud' | 'desktop' = 'desktop') {
  const req = role
    ? { userWorkspace: home, user: { email: alice, username: 'alice', role } }
    : {}
  return runWithRequestScope(
    { agentHome: home, cwd: home },
    () => sessionListForRequest(req as AuthedRequest, profile).sessions,
  )
}

describe('GET /sessions sidebar projection', () => {
  it('shows only own desktop handles, respecting tenant pinning even on legacy sessions', () => {
    const local = { environmentId: 'local', cwd: home }
    const pinned = create(alice)
    const remote = create(alice)
    const managed = create(alice)
    setSessionWorkspace(pinned, local)
    setSessionWorkspace(remote, ssh)
    setSessionWorkspace(managed, cloud)
    setSessionWorkspace(create(bob), { ...ssh, cwd: '/private/other' })
    setSessionWorkspace(create(bob, path.join(root, 'bob')), {
      ...local,
      cwd: '/private/bob',
    })
    setSessionWorkspace(create(), { ...local, cwd: '/private/unknown' })
    setSessionWorkspace(create(alice), { ...local, cwd: '/old/path' })

    function check() {
      const all = rows()
      expect(all).toHaveLength(7)
      expect(all.find(s => s.id === remote)?.desktopWorkspace).toEqual(ssh)
      expect(all.find(s => s.id === managed)?.cloudWorkspaceId).toBe('abcdefgh')
      expect(JSON.stringify(all)).not.toMatch(
        /private|projectKey|desktopWorkspaceOffset/,
      )
      const locked = rows('user')
      expect(locked).toHaveLength(4)
      expect(locked.filter(s => s.desktopWorkspace)).toEqual([
        expect.objectContaining({ id: pinned, desktopWorkspace: local }),
      ])
      const managedView = rows('super', 'cloud')
      expect(JSON.stringify(managedView)).not.toMatch(
        /desktopWorkspace|private/,
      )
      expect(managedView.find(s => s.id === managed)?.cloudWorkspaceId).toBe(
        'abcdefgh',
      )
    }
    check()
    ids.forEach(forgetSession)
    check()
  })

  it.each([
    ['local', '/tmp/project'],
    ['ssh:build-host', '/home/user/project'],
  ])(
    'keeps ordinary %s chats grouped after restart with large transcripts',
    (environmentId, cwd) => {
      vi.stubEnv('AUTH_ENABLED', 'false')
      vi.stubEnv('HOME', home)
      vi.stubEnv('USERPROFILE', home)
      const id = create()
      const binding = resolveChatWorkspaceBinding(
        {} as AuthedRequest,
        cwd,
        environmentId,
        home,
      )
      setSessionWorkspace(id, binding)
      setInjectedInstructions(id, getSession(id)!, 'x'.repeat(128 * 1024))
      const file = getSessionTranscriptPath(id)!
      const modified = new Date(Date.now() + 60_000)
      fs.utimesSync(file, modified, modified)
      const lastActivityAt = Math.trunc(fs.statSync(file).mtimeMs)
      const index = readSessionIndex(home)
      expect(JSON.stringify(index)).not.toContain(cwd)
      function check() {
        expect(rows('')[0]).toMatchObject({
          id,
          desktopWorkspace: binding,
          lastActivityAt,
        })
        expect(JSON.stringify(listSessions())).not.toContain(cwd)
      }
      check()
      forgetSession(id)
      check()
      expect(readSessionIndex(home)).toEqual(index)
      expect(Math.trunc(fs.statSync(file).mtimeMs)).toBe(lastActivityAt)
    },
  )

  it('does not disclose paths when the index owner disagrees with the transcript', () => {
    const id = create(bob)
    setSessionWorkspace(id, ssh)
    const index = readSessionIndex(home)
    index.sessions[id].ownerEmail = alice
    writeSessionIndex(index, home)
    for (const cold of [false, true]) {
      if (cold) forgetSession(id)
      expect(rows('user')).toEqual([])
      expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
    }
  })

  it('handles late rebinds, clears the pointer on cloud bind, and never guesses from a partial head', () => {
    const id = create(alice)
    setSessionWorkspace(id, { environmentId: 'local', cwd: home })
    setInjectedInstructions(id, getSession(id)!, 'x'.repeat(128 * 1024))
    setSessionWorkspace(id, ssh)
    forgetSession(id)
    expect(rows()[0].desktopWorkspace).toEqual(ssh)
    const index = readSessionIndex(home)
    delete index.sessions[id].desktopWorkspaceOffset
    writeSessionIndex(index, home)
    expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
    expect(getSession(id)?.workspace).toEqual(ssh)
    expect(rows()[0].desktopWorkspace).toEqual(ssh)
    forgetSession(id)
    expect(rows()[0].desktopWorkspace).toEqual(ssh)
    expect(
      readSessionIndex(home).sessions[id].desktopWorkspaceOffset,
    ).toBeGreaterThan(64 * 1024)
    setSessionWorkspace(id, ssh)
    setSessionWorkspace(id, cloud)
    forgetSession(id)
    expect(readSessionIndex(home).sessions[id]).not.toHaveProperty(
      'desktopWorkspaceOffset',
    )
    expect(rows()[0].cloudWorkspaceId).toBe('abcdefgh')
    expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
  })

  it('recovers complete old bindings only; rejects unbound, unknown and malformed handles', () => {
    const id = create(alice)
    expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
    setSessionWorkspace(id, ssh)
    const file = getSessionTranscriptPath(id)!
    const index = readSessionIndex(home)
    delete index.sessions[id].desktopWorkspaceOffset
    writeSessionIndex(index, home)
    forgetSession(id)
    expect(rows()[0].desktopWorkspace).toEqual(ssh)
    delete index.sessions[id].cloudWorkspaceId
    writeSessionIndex(index, home)
    expect(rows()[0].desktopWorkspace).toEqual(ssh)
    for (const workspace of [
      { ...ssh, environmentId: 'bridge:host' },
      { ...ssh, environmentId: 'ssh:' },
      { ...ssh, environmentId: 'cloud:../bad' },
      { ...ssh, cwd: 'relative' },
      { environmentId: 'local', cwd: '' },
      null,
    ]) {
      fs.appendFileSync(
        file,
        JSON.stringify({ type: 'workspace_bound', workspace }) + '\n',
      )
      expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
      expect(getSession(id)).not.toBeNull()
      expect(rows()[0]).not.toHaveProperty('desktopWorkspace')
      forgetSession(id)
    }
    fs.unlinkSync(file)
    expect(rows()[0].lastActivityAt).toBe(index.sessions[id].createdAt)
  })
})
