import { describe, expect, it } from 'vitest'
import {
  buildCloudWorkspaceItems,
  buildDesktopWorkspaceItems,
  groupCloudWorkspaceItems,
  isWorkspaceProfileLocked,
  resolveWorkspaceCreateMethods,
  workspaceHandleId,
} from './workspace-hub-model.js'

describe('workspace hub capability profile', () => {
  it('orders project actions by profile and limits them to declared capabilities', () => {
    expect(
      resolveWorkspaceCreateMethods({
        profile: 'cloud',
        workspace: {
          enabled: true,
          createMethods: ['clone', 'blank'],
        },
      }).map(method => method.id),
    ).toEqual(['blank', 'clone'])
    expect(
      resolveWorkspaceCreateMethods({
        profile: 'cloud',
        workspace: {
          enabled: true,
          createMethods: ['clone'],
        },
      })[0],
    ).toMatchObject({
      label: 'Clone repository',
      description: expect.stringContaining('HTTPS Git repository'),
    })

    expect(
      resolveWorkspaceCreateMethods({
        profile: 'desktop',
        workspace: {
          enabled: true,
          createMethods: ['local-folder', 'ssh'],
        },
      }).map(method => method.id),
    ).toEqual(['new-folder', 'local-folder', 'ssh'])

    expect(
      resolveWorkspaceCreateMethods(
        {
          profile: 'desktop',
          workspace: { enabled: true, createMethods: ['ssh', 'clone'] },
        },
        false,
      ),
    ).toEqual([])

    expect(
      resolveWorkspaceCreateMethods({
        profile: 'cloud',
        workspace: {
          enabled: false,
          createMethods: ['clone'],
        },
      }),
    ).toEqual([])
  })

  it('locks managed desktop folders without blocking normal cloud users', () => {
    expect(isWorkspaceProfileLocked('desktop', true, false)).toBe(true)
    expect(isWorkspaceProfileLocked('cloud', true, false)).toBe(false)
    expect(isWorkspaceProfileLocked('desktop', true, true)).toBe(false)
  })
})

describe('desktop workspace handles', () => {
  it('keeps current and recent local/SSH handles without cloud records', () => {
    const current = { environmentId: 'ssh:dev', cwd: '/srv/current' }
    const items = buildDesktopWorkspaceItems({
      handle: current,
      label: 'Dev:/srv/current',
      recentHandles: [
        {
          environmentId: 'ssh:dev',
          cwd: '/srv/current',
          label: 'Duplicate',
          lastUsedAt: 3,
        },
        {
          environmentId: 'local',
          cwd: '/Users/me/project',
          label: '/Users/me/project',
          lastUsedAt: 2,
        },
        {
          environmentId: 'cloud:one',
          cwd: '/workspace/repo',
          label: 'Cloud',
          lastUsedAt: 4,
        },
      ],
    })

    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      id: workspaceHandleId(current),
      current: true,
      kind: 'ssh',
      name: 'current',
    })
    expect(items[1]).toMatchObject({
      current: false,
      kind: 'local',
      name: 'project',
    })
  })
})

describe('cloud workspace records', () => {
  it('prioritizes the current workspace and preserves lifecycle status', () => {
    const items = buildCloudWorkspaceItems(
      [
        {
          id: 'pending',
          name: 'Pending',
          status: 'provisioning',
          source: { kind: 'empty' },
        },
        {
          id: 'current',
          name: 'Current',
          status: 'ready',
          source: {
            kind: 'git',
            url: 'https://github.com/acme/project.git',
            ref: 'main',
          },
        },
      ],
      'current',
      'pending',
    )

    expect(items.map(item => item.id)).toEqual(['current', 'pending'])
    expect(items[0]).toMatchObject({
      current: true,
      pending: false,
      sourceDisplay: {
        label: 'Git · github.com/acme/project',
        detail: 'Branch or tag: main',
      },
    })
    expect(items[1]).toMatchObject({
      current: false,
      pending: true,
      sourceDisplay: {
        label: 'Cloud · Blank project',
      },
    })
  })

  it('separates chatbot workspaces but keeps the current one visible', () => {
    const record = (id, origin, lastUsedAt) => ({
      id,
      name: id,
      status: 'ready',
      source: { kind: 'empty' },
      origin,
      lastUsedAt,
    })
    const items = buildCloudWorkspaceItems(
      [
        record('mine', 'user', 1),
        record('bot-old', 'chatbot', 2),
        record('bot-current', 'chatbot', 3),
        record('bot-new', 'chatbot', 4),
      ],
      'bot-current',
    )

    const { own, chatbot } = groupCloudWorkspaceItems(items)
    expect(own.map(item => item.id)).toEqual(['bot-current', 'mine'])
    expect(chatbot.map(item => item.id)).toEqual(['bot-new', 'bot-old'])
  })
})
