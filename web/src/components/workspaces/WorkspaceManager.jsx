import { useEffect, useMemo, useState } from 'react'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../../stores/workspace-context-store.js'
import ConfirmDialog from '../extensions/ConfirmDialog.jsx'
import ModalShell from '../extensions/ModalShell.jsx'
import StatusBadge from '../extensions/StatusBadge.jsx'
import useProjectCreation from './useProjectCreation.js'
import WorkspaceTypeIcon from './WorkspaceTypeIcon.jsx'
import { APP_NAME } from '../../lib/brand.js'
import { relativeTime } from '../../lib/utils.js'
import ProjectActions from './ProjectActions.jsx'
import ProjectCreateButton from './ProjectCreateButton.jsx'
import { useProjects, searchProjects, projectLocation } from './useProjects.js'
import {
  groupCloudWorkspaceItems,
  isChatbotWorkspace,
} from './workspace-hub-model.js'

function ManagerToolbar({ query, onQueryChange, count, onCreated }) {
  return (
    <div className='workspace-manager__toolbar'>
      <label className='workspace-manager__search'>
        <span aria-hidden='true'>⌕</span>
        <input
          type='search'
          value={query}
          placeholder='Search projects'
          aria-label='Search projects'
          onChange={event => onQueryChange(event.target.value)}
        />
      </label>
      <span className='workspace-manager__count'>
        {count} {count === 1 ? 'project' : 'projects'}
      </span>
      <ProjectCreateButton showLabel onCreated={onCreated} />
    </div>
  )
}

function ManagerEmpty({ loading, query, children }) {
  return (
    <div className='workspace-manager__empty'>
      {loading ? (
        <>
          <span className='spinner' aria-hidden='true' />
          <p>Loading projects…</p>
        </>
      ) : (
        <>
          <span aria-hidden='true'>◇</span>
          <p>{query ? 'No projects match your search.' : children}</p>
        </>
      )}
    </div>
  )
}

function ProjectActivity({ project }) {
  const count = project.sessions.length
  return (
    <span className='workspace-manager-row__activity'>
      {count} {count === 1 ? 'chat' : 'chats'}
      {project.activity > 0 && (
        <time title={new Date(project.activity).toLocaleString()}>
          {' '}
          · Last used {relativeTime(project.activity)}
        </time>
      )}
      {project.hidden && ' · Hidden from sidebar'}
      {project.pinned && ' · Pinned'}
    </span>
  )
}

function CloudWorkspaceRow({
  workspace,
  chatBusy,
  onSelect,
  onStop,
  onDelete,
}) {
  const ready = workspace.status === 'ready'
  const status = workspace.pending ? 'importing' : workspace.status

  return (
    <article className='workspace-manager-row'>
      <div className='workspace-manager-row__main'>
        <span className='workspace-manager-row__icon' aria-hidden='true'>
          <WorkspaceTypeIcon
            kind={workspace.source?.kind === 'git' ? 'git' : 'cloud'}
          />
        </span>
        <div className='workspace-manager-row__copy'>
          <div className='workspace-manager-row__title'>
            <strong>{workspace.name}</strong>
            {workspace.pending && (
              <StatusBadge status='importing'>Importing</StatusBadge>
            )}
            {workspace.status === 'error' && (
              <StatusBadge status={status}>Failed</StatusBadge>
            )}
            {workspace.runtimeStatus === 'stopped' && (
              <StatusBadge status='stopped'>Stopped</StatusBadge>
            )}
            {isChatbotWorkspace(workspace) && (
              <span className='workspace-quick-row__tag'>Chatbot</span>
            )}
          </div>
          <span
            className={`workspace-manager-row__meta ${
              workspace.source?.kind === 'git' ? 'is-path' : ''
            }`}
            title={workspace.cwd || workspace.sourceDisplay.label}
          >
            {workspace.sourceDisplay.label}
            {workspace.cwd && ` · ${workspace.cwd}`}
          </span>
          <ProjectActivity project={workspace} />
        </div>
        {workspace.current ? (
          <span className='workspace-manager-row__current'>
            <span aria-hidden='true'>✓</span> Current
          </span>
        ) : (
          <button
            type='button'
            className='extensions-button workspace-manager-row__use'
            disabled={!ready || chatBusy}
            title={chatBusy ? 'Wait for the current chat to finish' : ''}
            onClick={onSelect}
          >
            Use
          </button>
        )}
        <ProjectActions project={workspace}>
          <button
            type='button'
            role='menuitem'
            disabled={
              !ready || chatBusy || workspace.runtimeStatus === 'stopped'
            }
            onClick={onStop}
          >
            Stop runtime
          </button>
          <button
            type='button'
            role='menuitem'
            className='is-danger'
            disabled={chatBusy && workspace.current}
            onClick={onDelete}
          >
            Delete project
          </button>
        </ProjectActions>
      </div>
      {workspace.error && (
        <div className='workspace-manager-row__error' role='alert'>
          {workspace.error}
        </div>
      )}
    </article>
  )
}

function CloudWorkspaceManager({ chatBusy, onCreated, onClose }) {
  const items = useProjects()
  const chatbotLimit = useCloudWorkspaceStore(state => state.chatbotLimit)
  const loaded = useCloudWorkspaceStore(state => state.loaded)
  const enabled = useCloudWorkspaceStore(state => state.enabled)
  const load = useCloudWorkspaceStore(state => state.load)
  const refresh = useCloudWorkspaceStore(state => state.refresh)
  const select = useCloudWorkspaceStore(state => state.select)
  const stop = useCloudWorkspaceStore(state => state.stop)
  const remove = useCloudWorkspaceStore(state => state.remove)
  const [query, setQuery] = useState('')
  const [confirmation, setConfirmation] = useState(null)
  const [pendingAction, setPendingAction] = useState(false)
  const [actionError, setActionError] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [chatbotOpen, setChatbotOpen] = useState(false)

  useEffect(() => {
    let active = true
    const request = loaded && enabled ? refresh() : load()
    void Promise.resolve(request)
      .then(result => {
        if (active && result === false) {
          setLoadError('Cloud projects are unavailable.')
        } else if (active) {
          setLoadError(null)
        }
      })
      .catch(err => {
        if (active) {
          setLoadError(err?.message || 'Could not load cloud projects')
        }
      })
    return () => {
      active = false
    }
  }, [enabled, load, loaded, refresh])

  const filteredItems = searchProjects(items, query)
  const { own: ownItems, chatbot: chatbotItems } = useMemo(
    () => groupCloudWorkspaceItems(filteredItems),
    [filteredItems],
  )
  const chatbotVisible = chatbotOpen || Boolean(query.trim())

  const selectWorkspace = workspace => {
    setActionError(null)
    if (select(workspace.id) === true) onClose()
  }

  const renderRow = workspace => (
    <CloudWorkspaceRow
      key={workspace.id}
      workspace={workspace}
      chatBusy={chatBusy}
      onSelect={() => selectWorkspace(workspace)}
      onStop={() => {
        setActionError(null)
        setConfirmation({ type: 'stop', workspace })
      }}
      onDelete={() => {
        setActionError(null)
        setConfirmation({ type: 'delete', workspace })
      }}
    />
  )

  const confirmAction = async () => {
    if (!confirmation) return
    setPendingAction(true)
    setActionError(null)
    try {
      if (confirmation.type === 'delete') {
        await remove(confirmation.workspace.id)
      } else {
        await stop(confirmation.workspace.id)
      }
      setConfirmation(null)
    } catch (err) {
      setActionError(err?.message || 'Project action failed')
    } finally {
      setPendingAction(false)
    }
  }

  return (
    <>
      <div className='workspace-manager'>
        <ManagerToolbar
          query={query}
          onQueryChange={setQuery}
          count={items.length}
          onCreated={onCreated}
        />
        {actionError && !confirmation && (
          <div
            className='extensions-alert extensions-alert--error workspace-manager__alert'
            role='alert'
          >
            {actionError}
          </div>
        )}
        {loadError && (
          <div
            className='extensions-alert extensions-alert--error workspace-manager__alert'
            role='alert'
          >
            {loadError}
          </div>
        )}
        <div className='workspace-manager__list thin-scrollbar'>
          {(!loaded || filteredItems.length === 0) && (
            <ManagerEmpty loading={!loaded} query={query}>
              Create a blank project or clone a repository to get started.
            </ManagerEmpty>
          )}
          {ownItems.map(renderRow)}
          {chatbotItems.length > 0 && (
            <section className='workspace-manager__group'>
              <button
                type='button'
                className={`workspace-quick-group ${
                  chatbotVisible ? 'is-open' : ''
                }`}
                aria-expanded={chatbotVisible}
                onClick={() => setChatbotOpen(value => !value)}
              >
                <span className='workspace-quick-group__caret'>›</span>
                <span>From {APP_NAME} Chatbot</span>
                <span className='workspace-quick-group__count'>
                  {chatbotItems.length}
                  {chatbotLimit != null ? ` / ${chatbotLimit}` : ''}
                </span>
              </button>
              {chatbotVisible && (
                <>
                  <p className='workspace-manager__group-note'>
                    The chatbot deletes these projects when their task is
                    archived or a while after it ends. Anything you add here is
                    deleted with them.
                  </p>
                  {chatbotItems.map(renderRow)}
                </>
              )}
            </section>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={Boolean(confirmation)}
        title={
          confirmation?.type === 'delete'
            ? 'Delete project?'
            : 'Stop project runtime?'
        }
        message={
          confirmation?.type === 'delete' ? (
            <p>
              <strong>{confirmation.workspace.name}</strong> and all files,
              commits, and uncommitted changes in its volume will be permanently
              deleted.
            </p>
          ) : (
            <p>
              The runtime for <strong>{confirmation?.workspace.name}</strong>{' '}
              will stop. Its files remain available and start again when needed.
            </p>
          )
        }
        confirmLabel={
          confirmation?.type === 'delete' ? 'Delete project' : 'Stop runtime'
        }
        variant={confirmation?.type === 'delete' ? 'danger' : 'primary'}
        pending={pendingAction}
        error={actionError}
        onClose={() => {
          setConfirmation(null)
          setActionError(null)
        }}
        onConfirm={() => void confirmAction()}
      />
    </>
  )
}

function DesktopWorkspaceRow({ workspace, locked, chatBusy, onSelect }) {
  return (
    <article className='workspace-manager-row'>
      <div className='workspace-manager-row__main'>
        <span className='workspace-manager-row__icon' aria-hidden='true'>
          <WorkspaceTypeIcon kind={workspace.kind} />
        </span>
        <div className='workspace-manager-row__copy'>
          <div className='workspace-manager-row__title'>
            <strong>{workspace.name}</strong>
            {workspace.unavailable && (
              <StatusBadge status='error'>Unavailable</StatusBadge>
            )}
          </div>
          <span
            className='workspace-manager-row__meta is-path'
            title={workspace.handle.cwd}
          >
            {projectLocation(workspace)}
          </span>
          <ProjectActivity project={workspace} />
        </div>
        {workspace.current ? (
          <span className='workspace-manager-row__current'>
            <span aria-hidden='true'>✓</span> Current
          </span>
        ) : (
          <button
            type='button'
            className='extensions-button workspace-manager-row__use'
            disabled={locked || chatBusy || workspace.unavailable}
            title={
              workspace.unavailable
                ? 'Project unavailable'
                : locked
                  ? 'This project is managed by your administrator'
                  : chatBusy
                    ? 'Wait for the current chat to finish'
                    : ''
            }
            onClick={onSelect}
          >
            Use
          </button>
        )}
        <ProjectActions project={workspace} locked={locked} />
      </div>
    </article>
  )
}

function DesktopWorkspaceManager({ chatBusy, locked, onCreated, onClose }) {
  const items = useProjects()
  const select = useWorkspaceContextStore(state => state.select)
  const [query, setQuery] = useState('')
  const filteredItems = searchProjects(items, query)
  const selectWorkspace = workspace => {
    const changed = select(workspace.handle, {
      label: workspace.label,
      profile: 'desktop',
    })
    if (changed) onClose()
  }

  return (
    <>
      <div className='workspace-manager'>
        <ManagerToolbar
          query={query}
          onQueryChange={setQuery}
          count={items.length}
          onCreated={onCreated}
        />
        {locked && (
          <div className='extensions-info-banner workspace-manager__alert'>
            <div>
              <strong>Managed project</strong>
              <span>
                Your account is pinned to this server-managed directory.
              </span>
            </div>
          </div>
        )}
        <div className='workspace-manager__list thin-scrollbar'>
          {filteredItems.length === 0 && (
            <ManagerEmpty query={query}>
              Open a local folder or connect to an SSH host to get started.
            </ManagerEmpty>
          )}
          {filteredItems.map(workspace => (
            <DesktopWorkspaceRow
              key={workspace.id}
              workspace={workspace}
              locked={locked}
              chatBusy={chatBusy}
              onSelect={() => selectWorkspace(workspace)}
            />
          ))}
        </div>
      </div>
    </>
  )
}

export default function WorkspaceManager({ open, onClose, onCreated }) {
  const { capabilitiesLoaded, manifest, cloud, locked, chatBusy } =
    useProjectCreation()
  return (
    <ModalShell
      open={open}
      onClose={onClose}
      title='Manage projects'
      className='workspace-manager-modal'
      size='large'
    >
      {!capabilitiesLoaded ? (
        <div className='extensions-blank-state'>
          <span className='spinner' aria-hidden='true' />
          <p>Loading project capabilities…</p>
        </div>
      ) : !manifest.workspace.enabled ? (
        <div className='extensions-blank-state'>
          <span className='extensions-blank-state__mark'>◇</span>
          <h3>Project management is unavailable</h3>
          <p>{manifest.workspace.reason || 'Disabled by server policy.'}</p>
        </div>
      ) : cloud ? (
        <CloudWorkspaceManager
          chatBusy={chatBusy}
          onClose={onClose}
          onCreated={onCreated}
        />
      ) : (
        <DesktopWorkspaceManager
          chatBusy={chatBusy}
          locked={locked}
          onClose={onClose}
          onCreated={onCreated}
        />
      )}
    </ModalShell>
  )
}
