import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { createStore } from 'zustand/vanilla'
import {
  authEnabled,
  getUser,
  isSuperUser,
  remoteEnabled,
} from '../../lib/auth.js'
import { groupSessions, matchesProject } from '../../lib/session-navigation.js'
import { unavailableFolders } from '../../lib/project-folders.js'
import { useCapabilitiesStore } from '../../stores/capabilities-store.js'
import { useChatStore } from '../../stores/chat-store.js'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../../stores/workspace-context-store.js'
import { isWorkspaceProfileLocked } from './workspace-hub-model.js'

// Preferences only decorate authorized records. Never reconstruct a handle
// from a saved preference, even if its project used to be accessible.
const stores = new Map()
function projectStore(profile, email) {
  const key = `coding_agent_projects:${profile}:${email || ''}`
  if (stores.has(key)) return stores.get(key)
  let preferences = new Map()
  try {
    preferences = new Map(JSON.parse(localStorage.getItem(key) || '[]'))
  } catch {
    // Malformed or unavailable storage: start with the original names.
  }
  const store = createStore(set => ({
    preferences,
    missing: new Set(),
    update(id, patch) {
      set(state => {
        const next = new Map(state.preferences)
        const value = { ...next.get(id), ...patch }
        if (value.alias || value.hidden || value.pinned) next.set(id, value)
        else next.delete(id)
        try {
          localStorage.setItem(key, JSON.stringify([...next]))
        } catch {
          // Keep the change for this tab.
        }
        return { preferences: next }
      })
    },
  }))
  stores.set(key, store)
  return store
}

export function useProjectGroups() {
  const profile = useCapabilitiesStore(s => s.manifest.profile)
  const sessions = useChatStore(s => s.sessions)
  const viewAll = useChatStore(s => s.sessionViewAll)
  const workspaces = useCloudWorkspaceStore(s => s.workspaces)
  const currentId = useCloudWorkspaceStore(s => s.currentId)
  const pendingId = useCloudWorkspaceStore(s => s.pendingId)
  const handle = useWorkspaceContextStore(s => s.handle)
  const label = useWorkspaceContextStore(s => s.label)
  const recentHandles = useWorkspaceContextStore(s => s.recentHandles)
  const user = getUser()
  const email = user?.email
  const locked = isWorkspaceProfileLocked(
    profile,
    authEnabled(),
    isSuperUser(user),
  )
  const showOwners = viewAll || isSuperUser(user)
  const store = projectStore(profile, email)
  const { preferences, missing, update } = useSyncExternalStore(
    store.subscribe,
    store.getState,
    store.getState,
  )
  const groups = useMemo(
    () =>
      groupSessions(sessions || [], {
        cloud: profile === 'cloud',
        currentId,
        pendingId,
        workspaces,
        handle,
        label,
        recentHandles,
        locked,
        user: { email },
        viewAll: showOwners,
      }),
    [
      sessions,
      profile,
      currentId,
      pendingId,
      workspaces,
      handle,
      label,
      recentHandles,
      locked,
      email,
      showOwners,
    ],
  )

  return useMemo(
    () =>
      groups.map(group => {
        if (!group.kind) return group
        const pref = preferences.get(group.key)
        const alias =
          group.handle && typeof pref?.alias === 'string' && pref.alias.trim()
        return {
          ...group,
          name: alias || group.name,
          originalName: group.name,
          pinned: pref?.pinned === true,
          hidden: pref?.hidden === true,
          unavailable:
            group.kind === 'local'
              ? !locked && missing.has(group.handle.cwd)
              : group.kind === 'ssh' && !remoteEnabled(),
          setPreferences: patch => update(group.key, patch),
        }
      }),
    [groups, preferences, missing, locked, update],
  )
}

// The switcher and manager include hidden projects, but never "Other chats".
export function useProjects() {
  const groups = useProjectGroups()
  return useMemo(
    () =>
      groups
        .filter(group => group.kind)
        .sort(
          (a, b) =>
            Number(b.current) - Number(a.current) || b.activity - a.activity,
        ),
    [groups],
  )
}

// Run one check for all three surfaces, only while project navigation is open.
export function useFolderStatus(projects, visible) {
  const profile = useCapabilitiesStore(s => s.manifest.profile)
  const enabled = useCapabilitiesStore(s => s.manifest.workspace.enabled)
  const user = getUser()
  const store = projectStore(profile, user?.email)
  const check =
    visible &&
    enabled &&
    profile === 'desktop' &&
    !isWorkspaceProfileLocked(profile, authEnabled(), isSuperUser(user))
  const paths = check
    ? JSON.stringify(
        projects
          .filter(p => p.kind === 'local')
          .map(p => p.handle.cwd)
          .sort(),
      )
    : ''
  useEffect(() => {
    if (!paths || paths === '[]') return
    let version = 0
    const refresh = async () => {
      const request = ++version
      const missing = await unavailableFolders(JSON.parse(paths))
      if (request === version) store.setState({ missing })
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      version++
      window.removeEventListener('focus', refresh)
    }
  }, [store, paths])
}

export function searchProjects(items, query) {
  const needle = query.trim().toLowerCase()
  return needle ? items.filter(item => matchesProject(item, needle)) : items
}

export function projectLocation({ kind, handle }) {
  const { environmentId, cwd } = handle
  const type =
    kind === 'local'
      ? 'Local'
      : kind === 'ssh'
        ? `SSH ${environmentId.slice(4)}`
        : environmentId
  const path =
    kind === 'local' ? cwd.replace(/^\/(?:Users|home)\/[^/]+\//, '~/') : cwd
  const compact =
    path.length > 42 ? `${path.slice(0, 12)}…${path.slice(-28)}` : path
  return `${type} · ${compact}`
}
