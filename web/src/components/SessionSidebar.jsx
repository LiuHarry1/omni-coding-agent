import { useEffect, useMemo, useState } from 'react'
import { useChatStore } from '../stores/chat-store.js'
import { confirmNavigation } from '../stores/confirm-navigation.js'
import { useCloudWorkspaceStore } from '../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { useCapabilitiesStore } from '../stores/capabilities-store.js'
import { agentApi } from '../lib/api/agent.js'
import { relativeTime } from '../lib/utils.js'
import { getUser, isSuperUser } from '../lib/auth.js'
import { canDeleteSession, groupSessions } from '../lib/session-navigation.js'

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

export function NewChatButton({ onNavigate }) {
  const streaming = useChatStore(s => s.isStreaming)
  return (
    <button
      type='button'
      className='icon-btn new-chat-btn'
      disabled={streaming}
      title='New chat'
      aria-label='New chat'
      onClick={() => {
        const chat = useChatStore.getState()
        if (!confirmNavigation(chat, false)) return
        chat.clearSession()
        onNavigate?.()
      }}
    >
      <Icon path='M5 12h14M12 5v14' />
      <span>New chat</span>
    </button>
  )
}

export default function SessionSidebar({
  visible = true,
  onNavigate,
  showNewChat = true,
  searchRef,
  children,
}) {
  const sessions = useChatStore(s => s.sessions)
  const currentId = useChatStore(s => s.currentSessionId)
  const streaming = useChatStore(s => s.isStreaming)
  const loading = useChatStore(s => s.sessionsLoading)
  const error = useChatStore(s => s.sessionsError)
  const refresh = useChatStore(s => s.refreshSessions)
  const viewAll = useChatStore(s => s.sessionViewAll)
  const cloud = useCapabilitiesStore(s => s.profile === 'cloud')
  const workspaces = useCloudWorkspaceStore(s => s.workspaces)
  const environmentId = useWorkspaceContextStore(s => s.handle?.environmentId)
  const [query, setQuery] = useState('')
  const [collapsed, setCollapsed] = useState(new Set())
  const [deleting, setDeleting] = useState(null)
  const [deleteError, setDeleteError] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const user = getUser()
  const showOwners = viewAll || isSuperUser(user)
  const groups = useMemo(
    () =>
      groupSessions(sessions, {
        cloud,
        workspaces,
        environmentId,
        query,
        now,
      }),
    [sessions, cloud, workspaces, environmentId, query, now],
  )

  useEffect(() => {
    if (!visible) return
    const refreshSidebar = () => {
      setNow(new Date())
      void refresh()
    }
    refreshSidebar()
    const timer = setInterval(() => setNow(new Date()), 60000)
    window.addEventListener('focus', refreshSidebar)
    return () => {
      clearInterval(timer)
      window.removeEventListener('focus', refreshSidebar)
    }
  }, [visible, refresh])

  function pick(id, groupKey) {
    if (id !== currentId) {
      const chat = useChatStore.getState()
      if (!confirmNavigation(chat)) return
      void chat.switchSession(id)
    }
    // Keep a result selected through search visible when the query is cleared.
    if (collapsed.has(groupKey)) {
      const next = new Set(collapsed)
      next.delete(groupKey)
      setCollapsed(next)
    }
    onNavigate?.()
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
      {visible && showNewChat && <NewChatButton onNavigate={onNavigate} />}
      <label
        className={`session-search${searchRef ? ' session-search--compact' : ''}`}
      >
        <Icon path='M17 10a7 7 0 1 1-14 0a7 7 0 0 1 14 0ZM15 15l6 6' />
        <input
          ref={searchRef}
          type='search'
          value={query}
          aria-label='Search sessions'
          placeholder={
            showOwners ? 'Search sessions or users' : 'Search sessions'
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
            {loading
              ? 'Loading sessions…'
              : searching
                ? 'No matching sessions'
                : 'Your conversations will appear here.'}
          </p>
        )}
        {groups.map(group => {
          const expanded = !cloud || searching || !collapsed.has(group.key)
          return (
            <section key={group.key}>
              {cloud ? (
                <button
                  className='session-group'
                  aria-expanded={expanded}
                  disabled={searching}
                  onClick={() =>
                    setCollapsed(previous => {
                      const next = new Set(previous)
                      if (!next.delete(group.key)) next.add(group.key)
                      return next
                    })
                  }
                >
                  <Icon path={expanded ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />
                  <span title={group.name}>{group.name}</span>
                  <small>{group.sessions.length}</small>
                </button>
              ) : (
                <h2>{group.name}</h2>
              )}
              {expanded &&
                group.sessions.map(session => {
                  const title = session.preview || 'New chat'
                  const active = currentId === session.id
                  const owner = showOwners && session.ownerEmail
                  return (
                    <div className='session-row' key={session.id}>
                      <button
                        className='session-pick'
                        aria-current={active || undefined}
                        disabled={deleting === session.id}
                        title={[
                          title,
                          owner,
                          `${session.messageCount} messages`,
                          relativeTime(session.createdAt),
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        onClick={() => pick(session.id, group.key)}
                      >
                        <span>{title}</span>
                        {owner && <small>{owner}</small>}
                      </button>
                      {canDeleteSession(session, user, showOwners) && (
                        <button
                          className='icon-btn session-delete'
                          aria-label={`Delete ${title}`}
                          title='Delete session'
                          disabled={Boolean(deleting) || (active && streaming)}
                          onClick={() => remove(session)}
                        >
                          <Icon path='M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7' />
                        </button>
                      )}
                    </div>
                  )
                })}
            </section>
          )
        })}
      </nav>
      {children}
    </aside>
  )
}
