import { useEffect, useMemo, useState } from 'react'
import { useCapabilitiesStore } from '../../stores/capabilities-store.js'
import { useChatStore } from '../../stores/chat-store.js'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../../stores/workspace-context-store.js'
import StatusBadge from '../extensions/StatusBadge.jsx'
import { useProjects, searchProjects, projectLocation } from './useProjects.js'
import WorkspaceTypeIcon from './WorkspaceTypeIcon.jsx'
import { APP_NAME } from '../../lib/brand.js'
import {
  groupCloudWorkspaceItems,
  isChatbotWorkspace,
} from './workspace-hub-model.js'

const CHATBOT_EXPANDED_KEY = 'coding_agent_ws_chatbot_expanded'
const RECENT_LIMIT = 6

function readChatbotExpanded() {
  try {
    return localStorage.getItem(CHATBOT_EXPANDED_KEY) === '1'
  } catch {
    return false
  }
}

function writeChatbotExpanded(expanded) {
  try {
    localStorage.setItem(CHATBOT_EXPANDED_KEY, expanded ? '1' : '0')
  } catch {
    // The group still toggles when persistent storage is unavailable.
  }
}

function workspaceMeta(item, cloud) {
  if (!cloud) return projectLocation(item)
  if (item.pending) return 'Importing repository…'
  if (isChatbotWorkspace(item)) {
    return `${APP_NAME} Chatbot task · cleaned up automatically`
  }
  if (item.source?.kind === 'git') {
    return item.sourceDisplay.label.replace(/^Git · /, '')
  }
  return 'Empty project'
}

function WorkspaceRow({ item, cloud, busy, onSelect }) {
  const unavailable = item.unavailable || (cloud && item.status !== 'ready')
  const monoMeta = !cloud || item.source?.kind === 'git'
  const iconKind = cloud
    ? item.source?.kind === 'git'
      ? 'git'
      : 'cloud'
    : item.kind
  const meta = workspaceMeta(item, cloud)
  const fullPath = cloud ? item.source?.url || item.cwd : item.handle.cwd
  const reason = unavailable
    ? item.pending
      ? 'This project is not ready yet'
      : 'This project is unavailable'
    : busy && !item.current
      ? 'Wait for the current chat to finish'
      : ''

  return (
    <button
      type='button'
      className={`workspace-quick-row ${item.current ? 'is-current' : ''}`}
      disabled={Boolean(reason)}
      title={reason || fullPath || item.name}
      aria-current={item.current ? 'true' : undefined}
      onClick={() => onSelect(item)}
    >
      <span
        className={`workspace-quick-row__icon is-${iconKind}`}
        aria-hidden='true'
      >
        <WorkspaceTypeIcon kind={iconKind} />
      </span>
      <span className='workspace-quick-row__copy'>
        <strong>{item.name}</strong>
        <span
          className={`workspace-quick-row__meta ${monoMeta ? 'is-path' : ''}`}
          title={fullPath}
        >
          {meta}
        </span>
      </span>
      {item.current && (
        <span className='workspace-quick-row__check' aria-label='Current'>
          <svg viewBox='0 0 16 16' aria-hidden='true'>
            <path d='M3.2 8.2 6.3 11.2 12.8 4.6' />
          </svg>
        </span>
      )}
      {item.pending ? (
        <StatusBadge status='importing'>Importing</StatusBadge>
      ) : item.status === 'error' ? (
        <StatusBadge status='error'>Failed</StatusBadge>
      ) : unavailable ? (
        <span className='workspace-quick-row__tag'>Unavailable</span>
      ) : !item.current && cloud && isChatbotWorkspace(item) ? (
        <span className='workspace-quick-row__tag'>Chatbot</span>
      ) : null}
    </button>
  )
}

export default function WorkspaceQuickSwitcher({ open, onClose, onManage }) {
  if (!open) return null
  return <ProjectSwitcher onClose={onClose} onManage={onManage} />
}

function ProjectSwitcher({ onClose, onManage }) {
  const capabilitiesLoaded = useCapabilitiesStore(state => state.loaded)
  const manifest = useCapabilitiesStore(state => state.manifest)
  const cloud = manifest.profile === 'cloud'
  const chatBusy = useChatStore(
    state => state.isStreaming || state.sessionLoading,
  )
  const items = useProjects()
  const selectDesktop = useWorkspaceContextStore(state => state.select)
  const cloudLoaded = useCloudWorkspaceStore(state => state.loaded)
  const cloudEnabled = useCloudWorkspaceStore(state => state.enabled)
  const loadCloud = useCloudWorkspaceStore(state => state.load)
  const refreshCloud = useCloudWorkspaceStore(state => state.refresh)
  const selectCloud = useCloudWorkspaceStore(state => state.select)
  const [error, setError] = useState(null)
  const [query, setQuery] = useState('')
  const [chatbotExpanded, setChatbotExpanded] = useState(readChatbotExpanded)

  const search = query.trim()
  const { own, chatbot } = useMemo(() => {
    const matches = search ? searchProjects(items, search) : items
    return cloud
      ? groupCloudWorkspaceItems(matches)
      : { own: matches, chatbot: [] }
  }, [cloud, items, search])
  const visible = search
    ? own
    : own.slice(0, RECENT_LIMIT + (own[0]?.current ? 1 : 0))
  const showChatbot = chatbotExpanded || Boolean(search)

  const toggleChatbot = () => {
    writeChatbotExpanded(!chatbotExpanded)
    setChatbotExpanded(!chatbotExpanded)
  }

  useEffect(() => {
    if (!cloud || !capabilitiesLoaded || !manifest.workspace.enabled) return
    let active = true
    const request = cloudLoaded && cloudEnabled ? refreshCloud() : loadCloud()
    void Promise.resolve(request).catch(err => {
      if (active) setError(err?.message || 'Could not load projects')
    })
    return () => {
      active = false
    }
  }, [
    capabilitiesLoaded,
    cloud,
    cloudEnabled,
    cloudLoaded,
    loadCloud,
    manifest.workspace.enabled,
    refreshCloud,
  ])

  const selectWorkspace = item => {
    setError(null)
    if (item.current) {
      onClose()
      return
    }
    const selected = cloud
      ? selectCloud(item.id)
      : selectDesktop(item.handle, {
          label: item.label,
          profile: 'desktop',
        })
    // A false result means the navigation guard declined the switch.
    if (selected === false) return
    if (selected === true) onClose()
    else setError('This project is no longer available.')
  }

  const renderRow = item => (
    <WorkspaceRow
      key={item.id}
      item={item}
      cloud={cloud}
      busy={chatBusy}
      onSelect={selectWorkspace}
    />
  )

  return (
    <section
      className='workspace-quick-switcher'
      role='dialog'
      aria-label='Switch project'
    >
      <header className='workspace-quick-switcher__head'>
        <strong>Projects</strong>
        <button
          type='button'
          className='workspace-quick-switcher__close'
          aria-label='Close project switcher'
          onClick={onClose}
        >
          ×
        </button>
      </header>

      {!capabilitiesLoaded ? (
        <div className='workspace-quick-switcher__state'>
          <span className='spinner' aria-hidden='true' />
          Loading projects…
        </div>
      ) : !manifest.workspace.enabled ? (
        <div className='workspace-quick-switcher__state'>
          {manifest.workspace.reason || 'Project management is disabled.'}
        </div>
      ) : (
        <>
          <input
            type='search'
            className='workspace-quick-switcher__search'
            placeholder='Search projects'
            aria-label='Search projects'
            autoFocus
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          {!search && own.length > 1 && (
            <div className='workspace-quick-switcher__label'>Recent</div>
          )}
          <div className='workspace-quick-switcher__list thin-scrollbar'>
            {visible.map(renderRow)}
            {!own.length && !chatbot.length && (
              <p>{search ? 'No matching projects.' : 'No projects yet.'}</p>
            )}
            {chatbot.length > 0 && (
              <>
                <button
                  type='button'
                  className={`workspace-quick-group ${
                    showChatbot ? 'is-open' : ''
                  }`}
                  aria-expanded={showChatbot}
                  disabled={Boolean(search)}
                  onClick={toggleChatbot}
                >
                  <span className='workspace-quick-group__caret'>›</span>
                  <span>From {APP_NAME} Chatbot</span>
                  <span className='workspace-quick-group__count'>
                    {chatbot.length}
                  </span>
                </button>
                {showChatbot && chatbot.map(renderRow)}
              </>
            )}
          </div>
        </>
      )}

      {error && (
        <div className='workspace-quick-switcher__error' role='alert'>
          {error}
        </div>
      )}

      <footer className='workspace-quick-switcher__footer'>
        <button
          type='button'
          className='workspace-quick-switcher__manage'
          onClick={() => {
            onClose()
            onManage()
          }}
        >
          Manage projects
          <span aria-hidden='true'>›</span>
        </button>
      </footer>
    </section>
  )
}
