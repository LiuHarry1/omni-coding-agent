import { useEffect, useMemo, useState } from 'react'
import { useChatStore } from '../stores/chat-store.js'
import { confirmNavigation } from '../stores/confirm-navigation.js'
import { useCloudWorkspaceStore } from '../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { useCapabilitiesStore } from '../stores/capabilities-store.js'
import { agentApi } from '../lib/api/agent.js'
import { getUser, isSuperUser } from '../lib/auth.js'
import { filterProjects } from '../lib/session-navigation.js'
import { useProjectGroups } from './workspaces/useProjects.js'
import ProjectMenu from './workspaces/ProjectMenu.jsx'
import useProjectCreation from './workspaces/useProjectCreation.js'
import { workspaceHandleId } from './workspaces/workspace-hub-model.js'
import ProjectCreateButton from './workspaces/ProjectCreateButton.jsx'
import ProjectSection from './ProjectSection.jsx'

function Icon({ path }) {
  return (
    <svg
      width='16'
      height='16'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.8'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d={path} />
    </svg>
  )
}

export function startNewChat() {
  const chat = useChatStore.getState()
  if (
    chat.isStreaming ||
    chat.sessionLoading ||
    !confirmNavigation(chat, false)
  )
    return false
  chat.clearSession()
  return true
}

export function NewChatButton({ onNavigate, project, unavailable }) {
  const busy = useChatStore(s => s.isStreaming || s.sessionLoading)
  return (
    <button
      type='button'
      className='icon-btn new-chat-btn'
      disabled={busy || unavailable}
      title={
        unavailable
          ? 'Project unavailable'
          : project
            ? `New chat in ${project}`
            : 'New chat'
      }
      aria-label='New chat'
      onClick={() => {
        if (startNewChat()) onNavigate?.()
      }}
    >
      <Icon path='M5 12h14M12 5v14' />
      <span>New chat</span>
      {project && <small>{project}</small>}
    </button>
  )
}

function readExpansion(key) {
  try {
    const entries = JSON.parse(localStorage.getItem(key) || '[]')
    return new Map(
      entries.filter(
        ([id, value]) => typeof id === 'string' && typeof value === 'boolean',
      ),
    )
  } catch {
    return new Map()
  }
}

export default function SessionSidebar({
  visible = true,
  onNavigate,
  onManage,
  searchRef,
  children,
}) {
  const projects = useProjectGroups()
  const currentId = useChatStore(s => s.currentSessionId)
  const streaming = useChatStore(s => s.isStreaming)
  const sessionLoading = useChatStore(s => s.sessionLoading)
  const loading = useChatStore(s => s.sessionsLoading)
  const error = useChatStore(s => s.sessionsError)
  const refresh = useChatStore(s => s.refreshSessions)
  const viewAll = useChatStore(s => s.sessionViewAll)
  const profile = useCapabilitiesStore(s => s.profile)
  const { cloud, locked } = useProjectCreation()
  const enabled = useCapabilitiesStore(s => s.manifest.workspace.enabled)
  const [query, setQuery] = useState('')
  const [deleting, setDeleting] = useState(null)
  const [deleteError, setDeleteError] = useState(false)
  const [now, setNow] = useState(Date.now)
  const user = getUser()
  const showOwners = viewAll || isSuperUser(user)
  const storageKey = `coding_agent_project_expansion:${profile}:${user?.email || ''}`
  const [expansion, setExpansion] = useState(() => readExpansion(storageKey))
  useEffect(() => setExpansion(readExpansion(storageKey)), [storageKey])

  function expand(key, value) {
    if (!key) return
    const next = new Map(expansion)
    for (const id of Array.isArray(key) ? key : [key]) next.set(id, value)
    setExpansion(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify([...next]))
    } catch {
      // Browsing projects still works with storage disabled.
    }
  }

  const groups = useMemo(
    () =>
      filterProjects(
        projects
          .filter(group => !group.hidden)
          .sort(
            (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)),
          ),
        query,
      ),
    [projects, query],
  )
  const currentProject = projects.find(group => group.current)

  useEffect(() => {
    if (!visible) return
    const refreshSidebar = () => {
      setNow(Date.now())
      void refresh()
    }
    refreshSidebar()
    const timer = setInterval(() => setNow(Date.now()), 60000)
    window.addEventListener('focus', refreshSidebar)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refreshSidebar)
    }
  }, [visible, refresh])

  function reveal(key) {
    setQuery('')
    expand(key, true)
    onNavigate?.()
  }

  function newChat(group) {
    // Cross-project selection uses the shared switch guard; do not clear
    // the old chat (or prompt for its draft) twice.
    if (group.current) {
      if (!startNewChat()) return
    } else if (cloud) {
      if (!useCloudWorkspaceStore.getState().select(group.key)) return
    } else if (
      !useWorkspaceContextStore.getState().select(group.handle, {
        label: group.label,
        profile: 'desktop',
      })
    )
      return
    reveal(group.key)
  }

  function created(workspace) {
    const id = cloud ? workspace.id : workspaceHandleId(workspace)
    const project = projects.find(item => item.key === id)
    if (project?.hidden) project.setPreferences({ hidden: false })
    if (cloud) {
      // The cloud store selects the project only when provisioning finishes.
      setQuery('')
      expand(workspace.id, true)
      if (workspace.status === 'ready') onNavigate?.()
      return
    }
    if (useChatStore.getState().currentSessionId && !startNewChat()) return
    reveal(id)
  }

  function pick(id, group) {
    if (id !== currentId) {
      const chat = useChatStore.getState()
      if (!confirmNavigation(chat, !group.current)) return
      const opened = chat.switchSession(id)
      if (!group.kind) {
        // Restoring a large legacy transcript can establish a binding that
        // wasn't present in the lightweight list response.
        void opened.then(() => {
          const latest = useChatStore.getState()
          if (latest.currentSessionId === id && !latest.sessionReadOnly)
            void latest.refreshSessions({ force: true })
        })
      }
    }
    reveal(group.key)
  }

  async function remove(session) {
    if (
      session.id === currentId &&
      !confirmNavigation(useChatStore.getState(), false)
    )
      return
    if (
      !window.confirm(
        `Delete “${session.preview || 'New chat'}”? This cannot be undone.`,
      )
    )
      return
    setDeleting(session.id)
    setDeleteError(false)
    try {
      const response = await agentApi.deleteSession(session.id)
      if (!response.ok && response.status !== 404)
        throw new Error('Delete failed')
      const chat = useChatStore.getState()
      if (chat.currentSessionId === session.id) chat.clearSession()
      await refresh({ force: true })
    } catch {
      setDeleteError(true)
    } finally {
      setDeleting(null)
    }
  }

  const searching = Boolean(query.trim())
  return (
    <aside
      className='session-sidebar'
      id='session-panel'
      aria-label='Sessions'
      hidden={!visible}
      tabIndex={-1}
    >
      {visible && (
        <NewChatButton
          project={currentProject?.name}
          unavailable={currentProject?.unavailable}
          onNavigate={() => reveal(currentProject?.key)}
        />
      )}
      <label className='session-search'>
        <Icon path='M17 10a7 7 0 1 1-14 0a7 7 0 0 1 14 0ZM15 15l6 6' />
        <input
          ref={searchRef}
          type='search'
          value={query}
          aria-label='Search projects and chats'
          placeholder={
            showOwners ? 'Projects, chats or users' : 'Search projects & chats'
          }
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape' && query) {
              event.preventDefault()
              event.stopPropagation()
              setQuery('')
            } else if (event.key === 'Escape' && searchRef) {
              event.currentTarget.blur()
            }
          }}
        />
      </label>
      <div className='session-projects-heading'>
        <h2>Projects</h2>
        {visible && (
          <>
            <ProjectCreateButton onCreated={created} />
            <ProjectMenu
              label='Project options'
              className='icon-btn project-actions'
            >
              <button type='button' role='menuitem' onClick={onManage}>
                Manage projects
              </button>
              <button
                type='button'
                role='menuitem'
                disabled={searching || !groups.length}
                onClick={() =>
                  expand(
                    groups.map(group => group.key),
                    true,
                  )
                }
              >
                Expand all
              </button>
              <button
                type='button'
                role='menuitem'
                disabled={searching || !groups.length}
                onClick={() =>
                  expand(
                    groups.map(group => group.key),
                    false,
                  )
                }
              >
                Collapse all
              </button>
            </ProjectMenu>
          </>
        )}
      </div>
      <nav
        className='session-list'
        aria-label='Session history'
        aria-busy={loading}
      >
        {error && (
          <p role='alert'>
            Couldn’t load sessions.{' '}
            <button onClick={() => refresh()}>Retry</button>
          </p>
        )}
        {deleteError && (
          <p role='alert'>
            Couldn’t delete the session.{' '}
            <button onClick={() => setDeleteError(false)}>Dismiss</button>
          </p>
        )}
        {!groups.length && !error && (
          <p role='status'>
            {loading ? (
              'Loading sessions…'
            ) : searching ? (
              'No matching projects or chats'
            ) : projects.length ? (
              <button onClick={onManage}>Show hidden projects</button>
            ) : (
              'Your conversations will appear here.'
            )}
          </p>
        )}
        {groups.map((group, index) => {
          const defaultOpen =
            group.current ||
            index < 2 ||
            group.sessions.some(s => s.id === currentId)
          const expanded =
            searching || (expansion.get(group.key) ?? defaultOpen)
          const unavailable = !group.current && (!enabled || locked)
          return (
            <ProjectSection
              key={group.key}
              group={group}
              locked={locked}
              currentId={currentId}
              user={user}
              showOwners={showOwners}
              expanded={expanded}
              searching={searching}
              busy={streaming || sessionLoading || unavailable}
              streaming={streaming}
              now={now}
              deleting={deleting}
              onToggle={() => expand(group.key, !expanded)}
              onNewChat={() => newChat(group)}
              onPick={id => pick(id, group)}
              onRemove={remove}
            />
          )
        })}
      </nav>
      {children}
    </aside>
  )
}
