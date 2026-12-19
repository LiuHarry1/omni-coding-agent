export const WORKSPACE_CREATE_METHODS = Object.freeze({
  clone: {
    id: 'clone',
    icon: 'git',
    label: 'Clone repository',
    description: 'Clone an HTTP or HTTPS Git repository into BrickWing Cloud.',
  },
  blank: {
    id: 'blank',
    icon: 'cloud',
    label: 'Blank project',
    description: 'Start with an empty managed cloud project.',
  },
  'new-folder': {
    id: 'new-folder',
    icon: 'new-folder',
    label: 'New folder',
    description: 'Choose a parent folder and name your new project.',
  },
  'local-folder': {
    id: 'local-folder',
    icon: 'local',
    label: 'Open folder',
    description: 'Open a folder from this computer.',
  },
  ssh: {
    id: 'ssh',
    icon: 'ssh',
    label: 'Connect via SSH',
    description: 'Connect to a folder on a configured or one-off SSH host.',
  },
})

export function resolveWorkspaceCreateMethods(manifest, remote = true) {
  if (!manifest?.workspace?.enabled) return []
  const allowed = manifest.workspace.createMethods || []
  if (manifest.profile === 'cloud') {
    return ['blank', 'clone']
      .filter(id => allowed.includes(id))
      .map(id => WORKSPACE_CREATE_METHODS[id])
  }
  // Both folder actions use the existing local-folder capability.
  const methods = []
  if (allowed.includes('local-folder')) {
    methods.push(
      WORKSPACE_CREATE_METHODS['new-folder'],
      WORKSPACE_CREATE_METHODS['local-folder'],
    )
  }
  if (remote && allowed.includes('ssh'))
    methods.push(WORKSPACE_CREATE_METHODS.ssh)
  return methods
}

export function isWorkspaceProfileLocked(
  profile,
  authenticationEnabled,
  superUser,
) {
  return profile !== 'cloud' && authenticationEnabled && !superUser
}

export function workspaceHandleId(handle) {
  if (!handle?.environmentId || !handle?.cwd) return ''
  return `${encodeURIComponent(handle.environmentId)}::${encodeURIComponent(
    handle.cwd,
  )}`
}

export function workspaceHandleKind(handle) {
  if (handle?.environmentId?.startsWith('ssh:')) return 'ssh'
  return handle?.environmentId === 'local' ? 'local' : 'environment'
}

// Session hydration adds an environment prefix to the path, not a custom name.
export function projectName(cwd, label) {
  if (!cwd || (label && label !== cwd && !label.endsWith(`:${cwd}`)))
    return label
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/, '')
  return normalized.split('/').filter(Boolean).at(-1) || cwd
}

function recentHandle(value) {
  const handle = value?.handle ?? value
  if (
    !handle ||
    typeof handle.environmentId !== 'string' ||
    typeof handle.cwd !== 'string'
  ) {
    return null
  }
  return {
    environmentId: handle.environmentId,
    cwd: handle.cwd,
  }
}

export function buildDesktopWorkspaceItems({
  handle,
  label,
  recentHandles = [],
}) {
  const currentId = workspaceHandleId(handle)
  const candidates = [...(handle ? [{ handle, label }] : []), ...recentHandles]
  const seen = new Set()
  const items = []

  for (const candidate of candidates) {
    const candidateHandle = recentHandle(candidate)
    if (
      !candidateHandle ||
      candidateHandle.environmentId.startsWith('cloud:')
    ) {
      continue
    }
    const id = workspaceHandleId(candidateHandle)
    if (!id || seen.has(id)) continue
    seen.add(id)
    const candidateLabel =
      typeof candidate.label === 'string' && candidate.label.trim()
        ? candidate.label
        : candidateHandle.cwd
    const kind = workspaceHandleKind(candidateHandle)
    items.push({
      id,
      handle: candidateHandle,
      kind,
      name: projectName(candidateHandle.cwd, candidateLabel),
      label: candidateLabel,
      current: id === currentId,
      lastUsedAt: Number.isFinite(candidate.lastUsedAt)
        ? candidate.lastUsedAt
        : 0,
    })
  }

  return items.sort((left, right) => {
    if (left.current !== right.current) return left.current ? -1 : 1
    return right.lastUsedAt - left.lastUsedAt
  })
}

export function cloudWorkspaceSource(workspace) {
  if (workspace?.source?.kind !== 'git') {
    return {
      label: 'Cloud · Blank project',
      detail: 'Created from an empty Git repository',
    }
  }
  const url = String(workspace.source.url || '')
    .replace(/^https:\/\//, '')
    .replace(/\.git\/?$/, '')
  return {
    label: `Git · ${url || 'Repository'}`,
    detail: workspace.source.ref
      ? `Branch or tag: ${workspace.source.ref}`
      : 'Default branch',
  }
}

export function buildCloudWorkspaceItems(
  workspaces,
  currentId,
  pendingId = null,
) {
  return (workspaces || [])
    .map(workspace => ({
      ...workspace,
      current: workspace.id === currentId,
      pending:
        workspace.id === pendingId || workspace.status === 'provisioning',
      sourceDisplay: cloudWorkspaceSource(workspace),
    }))
    .sort((left, right) => {
      if (left.current !== right.current) return left.current ? -1 : 1
      if (left.pending !== right.pending) return left.pending ? -1 : 1
      return (right.lastUsedAt || 0) - (left.lastUsedAt || 0)
    })
}

export function isChatbotWorkspace(workspace) {
  return workspace?.origin === 'chatbot'
}

/**
 * Split sorted cloud items into the user's own and chatbot-created ones.
 * The current workspace always stays in `own` so its check mark is visible.
 */
export function groupCloudWorkspaceItems(items) {
  const own = []
  const chatbot = []
  for (const item of items || []) {
    if (isChatbotWorkspace(item) && !item.current) chatbot.push(item)
    else own.push(item)
  }
  return { own, chatbot }
}
