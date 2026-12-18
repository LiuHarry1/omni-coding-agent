import { describe, expect, it } from 'vitest'
import {
  canDeleteSession,
  groupSessions,
  navigationWarning,
} from './session-navigation.js'
import { panelLayout } from './panel-layout.js'

describe('session navigation', () => {
  it('groups by local midnight, newest first, without mutating the source', () => {
    const now = new Date(2026, 2, 10, 0, 1)
    const sessions = [8, 7, 0, 1, 2].map(id => ({
      id,
      createdAt: new Date(2026, 2, 10 - id, 0, 0).getTime(),
    }))
    const groups = groupSessions(sessions, { now })
    expect(groups.map(group => group.name)).toEqual([
      'Today',
      'Yesterday',
      'Previous 7 days',
      'Older',
    ])
    expect(groups.map(group => group.sessions.map(s => s.id))).toEqual([
      [0],
      [1],
      [2, 7],
      [8],
    ])
    expect(sessions[0].id).toBe(8)
  })

  it('uses only accessible workspaces and preserves unbound or deleted sessions', () => {
    const workspaces = ['a', 'b'].map(id => ({
      id,
      name: `Project ${id}`,
      environmentId: `cloud:${id}`,
    }))
    const options = { cloud: true, environmentId: 'cloud:b', workspaces }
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
      'Other sessions',
    ])
    expect(groups[2].sessions).toEqual(sessions.slice(2))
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
    expect(panelLayout(1024, options).style['--workspace-limit']).toBe('304px')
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
