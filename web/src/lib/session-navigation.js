import {
  buildCloudWorkspaceItems,
  buildDesktopWorkspaceItems,
  workspaceHandleId,
} from '../components/workspaces/workspace-hub-model.js'
export { projectName } from '../components/workspaces/workspace-hub-model.js'

export function sessionActivity(session) {
  return session.lastActivityAt || session.createdAt || 0
}

// A project is an existing workspace. Include both empty workspaces and
// historical desktop folders that have aged out of the recent picker.
export function groupSessions(
  sessions,
  {
    cloud = false,
    workspaces = [],
    currentId,
    pendingId,
    handle,
    label,
    recentHandles = [],
    locked = false,
    user,
    viewAll = false,
    query = '',
  } = {},
) {
  const groups = new Map()
  const own = session => canDeleteSession(session, user, viewAll)
  if (cloud) {
    const selected = workspaces.find(
      ws => handle && ws.environmentId === handle.environmentId,
    )
    for (const ws of buildCloudWorkspaceItems(
      workspaces,
      selected?.id ?? currentId,
      pendingId,
    )) {
      if (!ws.id || !ws.name || ws.status === 'deleted') continue
      groups.set(ws.id, {
        ...ws,
        key: ws.id,
        kind: ws.source?.kind === 'git' ? 'git' : 'cloud',
        activity: ws.lastUsedAt || ws.createdAt || 0,
        sessions: [],
      })
    }
  } else {
    const historical = sessions.filter(own).map(s => s.desktopWorkspace)
    const items = buildDesktopWorkspaceItems({
      handle,
      label,
      recentHandles: locked ? [] : [...recentHandles, ...historical],
    })
    const lastUsed = new Map(
      recentHandles.map(item => [workspaceHandleId(item), item.lastUsedAt]),
    )
    for (const item of items) {
      groups.set(item.id, {
        ...item,
        key: item.id,
        activity: lastUsed.get(item.id) || 0,
        sessions: [],
      })
    }
  }
  const other = { key: 'other-chats', name: 'Other chats', sessions: [] }
  for (const session of sessions) {
    const key = cloud
      ? session.cloudWorkspaceId
      : workspaceHandleId(session.desktopWorkspace)
    const group = (own(session) && groups.get(key)) || other
    group.sessions.push(session)
  }
  const projects = [...groups.values()]
  for (const group of [...projects, other]) {
    group.sessions.sort((a, b) => sessionActivity(b) - sessionActivity(a))
    if (group.kind && group.sessions.length) {
      group.activity = Math.max(
        group.activity,
        sessionActivity(group.sessions[0]),
      )
    }
  }
  projects.sort(
    (a, b) => b.activity - a.activity || Number(b.current) - Number(a.current),
  )
  if (other.sessions.length) projects.push(other)
  return filterProjects(projects, query)
}

export function filterProjects(projects, query) {
  const search = query.trim().toLowerCase()
  if (!search) return projects
  return projects.flatMap(group => {
    if (matchesProject(group, search)) return [group]
    const sessions = group.sessions.filter(session =>
      [session.preview || 'New chat', session.ownerEmail].some(value =>
        value?.toLowerCase().includes(search),
      ),
    )
    return sessions.length ? [{ ...group, sessions }] : []
  })
}

export function matchesProject(group, search) {
  return [
    group.name,
    group.handle?.cwd,
    group.handle?.environmentId,
    group.cwd,
    group.sourceDisplay?.label,
  ].some(value => value?.toLowerCase().includes(search))
}

export function canDeleteSession(session, user, viewAll) {
  return !viewAll || !session.ownerEmail || session.ownerEmail === user?.email
}

export function navigationWarning({ draft, queued, dirty }) {
  const risks = []
  if (draft) risks.push('your unsent draft')
  if (queued) risks.push('queued messages')
  if (dirty) risks.push('unsaved file edits if the workspace changes')
  return risks.length ? `You may lose ${risks.join(' and ')}. Continue?` : ''
}
