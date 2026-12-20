import { describe, expect, it } from 'vitest'
import {
  canDeleteSession,
  groupSessions,
  navigationWarning,
  projectName,
} from './session-navigation.js'
import { panelLayout } from './panel-layout.js'

describe('session navigation', () => {
  const local = { environmentId: 'local', cwd: '/work/repo' }
  const ssh = { environmentId: 'ssh:dev', cwd: '/work/repo' }
  const recent = { environmentId: 'local', cwd: '/work/empty', lastUsedAt: 3 }

  it('keeps folder names stable when the server adds an environment label', () => {
    expect(projectName('/work/repo', 'This machine:/work/repo')).toBe('repo')
    expect(projectName('C:\\team\\repo', 'Local:C:\\team\\repo')).toBe('repo')
    expect(projectName('/work/repo', 'Custom name')).toBe('Custom name')
    expect(projectName('/work/repo', null)).toBe('repo')
  })

  it('merges desktop history, current and empty projects by handle, in activity order', () => {
    const sessions = [
      { id: 'A', desktopWorkspace: local, createdAt: 5 },
      { id: 'B', desktopWorkspace: ssh, createdAt: 6 },
      { id: 'C', desktopWorkspace: local, createdAt: 1, lastActivityAt: 7 },
      { id: 'D', createdAt: 8 },
    ]
    const options = { handle: local, recentHandles: [local, recent] }
    const groups = groupSessions(sessions, options)
    expect(groups.map(g => g.name)).toEqual([
      'repo',
      'repo',
      'empty',
      'Other chats',
    ])
    expect(groups.map(g => g.sessions.map(s => s.id))).toEqual([
      ['C', 'A'],
      ['B'],
      [],
      ['D'],
    ])
    expect(groups[0]).toMatchObject({
      current: true,
      kind: 'local',
      handle: local,
    })
    expect(groups[1]).toMatchObject({
      current: false,
      kind: 'ssh',
      handle: ssh,
    })
    expect(groups[0].key).not.toBe(groups[1].key)
    expect(sessions[0].id).toBe('A')
    expect(groupSessions(sessions, { ...options, query: ' EMPTY ' })).toEqual([
      groups[2],
    ])
    expect(groupSessions(sessions, { ...options, query: 'repo' })).toEqual(
      groups.slice(0, 2),
    )
  })

  it('does not turn foreign histories or locked recents into selectable projects', () => {
    const sessions = [{ desktopWorkspace: ssh, ownerEmail: 'lin@example.com' }]
    for (const options of [
      { handle: local, locked: true, recentHandles: [recent] },
      { handle: local, user: { email: 'me@example.com' }, viewAll: true },
    ]) {
      const groups = groupSessions(sessions, options)
      expect(groups.map(g => g.name)).toEqual(['repo', 'Other chats'])
      expect(groups[1].sessions).toEqual(sessions)
    }
  })

  it('uses only accessible workspaces and preserves unbound or deleted sessions', () => {
    const workspaces = ['a', 'b', 'c'].map(id => ({
      id,
      name: `Project ${id}`,
      environmentId: `cloud:${id}`,
    }))
    const options = {
      cloud: true,
      handle: { environmentId: 'cloud:b' },
      workspaces,
    }
    const sessions = [
      { cloudWorkspaceId: 'a', preview: 'Results' },
      { cloudWorkspaceId: 'b', preview: 'Setup' },
      { cloudWorkspaceId: 'gone', preview: 'Old results' },
      { ownerEmail: 'Alice@example.com' },
    ]
    const groups = groupSessions(sessions, options)
    expect(groups.map(group => group.name)).toEqual([
      'Project b',
      'Project a',
      'Project c',
      'Other chats',
    ])
    expect(groups[2].sessions).toEqual([])
    expect(groups[3].sessions).toEqual(sessions.slice(2))
    expect(
      groupSessions(sessions, { ...options, query: ' RESULTS ' }),
    ).toHaveLength(2)
    expect(
      groupSessions(sessions, { ...options, query: 'alice' })[0].sessions,
    ).toEqual([sessions[3]])
    expect(groupSessions(sessions, { cloud: true })[0].sessions).toEqual(
      sessions,
    )
  })

  it('protects foreign conversations and warns before abandoning work', () => {
    const user = { email: 'alice@example.com' }
    expect(canDeleteSession({ ownerEmail: user.email }, user, true)).toBe(true)
    expect(
      canDeleteSession({ ownerEmail: 'someone@example.com' }, user, true),
    ).toBe(false)
    expect(canDeleteSession({}, null, false)).toBe(true)
    expect(navigationWarning({})).toBe('')
    expect(
      navigationWarning({ draft: true, dirty: true, queued: true }),
    ).toMatch(/draft.*queued.*unsaved/)
  })
})

describe('docked and temporary panel layout', () => {
  const options = { sidebar: true, workspace: true, editing: false }
  it('preserves the conversation width and restores the sidebar after editing', () => {
    expect(panelLayout(1024, options).style['--workspace-limit']).toBe('272px')
    expect(panelLayout(976, options).style['--sidebar-width']).toBe('248px')
    expect(panelLayout(1024, { ...options, editing: true }).docked).toBe(false)
    expect(panelLayout(1280, { ...options, editing: true }).docked).toBe(true)
    expect(panelLayout(1440, { ...options, sidebar: false }).docked).toBe(false)
  })
  it.each([500, 768])('uses drawers at %ipx', width => {
    expect(panelLayout(width, options)).toMatchObject({
      docked: false,
      sidebarFits: false,
      workspaceDrawer: true,
    })
  })
})
