const days = ['Today', 'Yesterday', 'Previous 7 days', 'Older']

// Compare calendar dates, not elapsed hours: a local day can be 23 or 25 hours.
function calendarDay(date) {
  return (
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000
  )
}

export function groupSessions(
  sessions,
  {
    cloud = false,
    workspaces = [],
    environmentId,
    query = '',
    now = new Date(),
  } = {},
) {
  const search = query.trim().toLowerCase()
  const today = calendarDay(now)
  const groups = new Map()
  if (cloud) {
    for (const ws of workspaces) {
      if (!ws.id || !ws.name || ws.status === 'deleted') continue
      groups.set(ws.id, {
        key: ws.id,
        name: ws.name,
        current: Boolean(environmentId && ws.environmentId === environmentId),
        sessions: [],
      })
    }
    groups.set(null, {
      key: 'other-sessions',
      name: 'Other sessions',
      sessions: [],
    })
  } else {
    for (const name of days) groups.set(name, { key: name, name, sessions: [] })
  }
  for (const session of sessions) {
    if (
      search &&
      ![session.preview || 'New chat', session.ownerEmail].some(value =>
        value?.toLowerCase().includes(search),
      )
    )
      continue
    if (cloud) {
      const group = groups.get(session.cloudWorkspaceId) ?? groups.get(null)
      group.sessions.push(session)
    } else {
      const age = today - calendarDay(new Date(session.createdAt))
      const index = age <= 0 ? 0 : age === 1 ? 1 : age <= 7 ? 2 : 3
      groups.get(days[index]).sessions.push(session)
    }
  }
  const visible = [...groups.values()].filter(group => group.sessions.length)
  for (const group of visible)
    group.sessions.sort((a, b) => b.createdAt - a.createdAt)
  if (cloud) visible.sort((a, b) => Number(!!b.current) - Number(!!a.current))
  return visible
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
