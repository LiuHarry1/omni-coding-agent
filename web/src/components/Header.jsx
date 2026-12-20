import { useState, useRef, useEffect } from 'react'
import { useChatStore } from '../stores/chat-store.js'
import { usePanelLayout } from './usePanelLayout.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { useCapabilitiesStore } from '../stores/capabilities-store.js'
import { workspaceApi } from '../lib/api/workspace.js'
import {
  factoryResetDesktop,
  isDesktop,
  useDesktopSso,
} from '../lib/desktop.js'
import { authEnabled, getUser, logout } from '../lib/auth.js'
import SessionSidebar, {
  NewChatButton,
  startNewChat,
} from './SessionSidebar.jsx'
import WorkspaceIDE from './workspace-ide/index.js'
import BrickWingLogo from './BrickWingLogo.jsx'
import WorkspaceManager from './workspaces/WorkspaceManager.jsx'
import WorkspaceQuickSwitcher from './workspaces/WorkspaceQuickSwitcher.jsx'
import { useCloudWorkspaceStore } from '../stores/cloud-workspace-store.js'
import { APP_NAME } from '../lib/brand.js'
import { isHome } from '../lib/home.js'
import { projectName } from '../lib/session-navigation.js'
import { useProjects, useFolderStatus } from './workspaces/useProjects.js'
import { workspaceHandleId } from './workspaces/workspace-hub-model.js'

export default function Header({ onOpenExtensions, children }) {
  const { sso, user: desktopUser } = useDesktopSso()
  const user = sso ? desktopUser : authEnabled() ? getUser() : null
  const desktopApp = isDesktop()

  const workspace = useWorkspaceContextStore(s => s.cwd)
  const workspaceLabel = useWorkspaceContextStore(s => s.label)
  const applyWorkspace = useWorkspaceContextStore(s => s.apply)
  const sessions = useChatStore(s => s.sessions)
  const currentId = useChatStore(s => s.currentSessionId)
  const home = useChatStore(isHome)
  // A new turn appears before the session list has its server preview.
  const firstMessage = useChatStore(s => s.bubblesById[s.bubbleOrder[0]])
  const currentTitle = home
    ? undefined
    : sessions.find(item => item.id === currentId)?.preview ||
      (firstMessage?.kind === 'user' && typeof firstMessage.content === 'string'
        ? firstMessage.content.trim().slice(0, 80)
        : undefined)
  const toggleTheme = useChatStore(s => s.toggleTheme)
  const theme = useChatStore(s => s.theme)
  const loadCloudWorkspaces = useCloudWorkspaceStore(s => s.load)
  const capabilitiesLoaded = useCapabilitiesStore(s => s.loaded)
  const runtimeProfile = useCapabilitiesStore(s => s.profile)
  const workspaceCapability = useCapabilitiesStore(s => s.manifest.workspace)
  const extensionSections = useCapabilitiesStore(
    s => s.manifest.extensions.sections,
  )
  const cloudProfile = runtimeProfile === 'cloud'
  const desktopChrome = desktopApp && !cloudProfile
  const [accountOpen, setAccountOpen] = useState(false)
  const layout = usePanelLayout({ accountOpen })
  const workspaceIdeOpen = layout.workspace
  const searchRef = useRef(null)
  const dockedWorkspace = workspaceIdeOpen && !layout.workspaceDrawer
  const extensionDisabledReasons = [
    ...new Set(
      Object.values(extensionSections)
        .filter(section => !section.enabled && section.reason)
        .map(section => section.reason),
    ),
  ]

  const [workspaceSwitcherOpen, setWorkspaceSwitcherOpen] = useState(false)
  const [workspaceManagerOpen, setWorkspaceManagerOpen] = useState(false)
  const projects = useProjects()
  const currentProject = projects.find(project => project.current)
  useFolderStatus(
    projects,
    layout.visible || workspaceSwitcherOpen || workspaceManagerOpen,
  )
  const manageProjects = () => {
    setWorkspaceSwitcherOpen(false)
    setWorkspaceManagerOpen(true)
  }
  const projectCreated = workspace => {
    const id = cloudProfile ? workspace.id : workspaceHandleId(workspace)
    const project = projects.find(item => item.id === id)
    if (project?.hidden) project.setPreferences({ hidden: false })
    if (
      !cloudProfile &&
      useChatStore.getState().currentSessionId &&
      !startNewChat()
    )
      return
    setWorkspaceManagerOpen(false)
    layout.closeSessions()
  }
  const [signingOut, setSigningOut] = useState(false)
  const [signOutError, setSignOutError] = useState(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetConfirmation, setResetConfirmation] = useState('')
  const [resetBusy, setResetBusy] = useState(false)
  const [resetError, setResetError] = useState(null)
  const accountRef = useRef(null)
  const workspaceMenuRef = useRef(null)

  useEffect(() => {
    if (!capabilitiesLoaded) return
    if (cloudProfile) {
      void loadCloudWorkspaces()
      return
    }
    const applyDefault = cwd => {
      if (useWorkspaceContextStore.getState().handle) return
      applyWorkspace(
        { environmentId: 'local', cwd },
        {
          label: cwd,
          profile: 'desktop',
          invalidateSync: false,
        },
      )
    }
    workspaceApi
      .getRoot()
      .then(data => applyDefault(data.workspace))
      .catch(() => applyDefault('.'))
  }, [applyWorkspace, capabilitiesLoaded, cloudProfile, loadCloudWorkspaces])

  useEffect(() => {
    const handler = e => {
      if (accountRef.current && !accountRef.current.contains(e.target)) {
        setAccountOpen(false)
      }
      if (
        workspaceMenuRef.current &&
        !workspaceMenuRef.current.contains(e.target)
      ) {
        setWorkspaceSwitcherOpen(false)
      }
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [])

  useEffect(() => {
    if (!workspaceSwitcherOpen && !accountOpen) return undefined
    const closeOnEscape = event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setAccountOpen(false)
        setWorkspaceSwitcherOpen(false)
      }
    }
    document.addEventListener('keydown', closeOnEscape)
    return () => document.removeEventListener('keydown', closeOnEscape)
  }, [workspaceSwitcherOpen, accountOpen])

  const handleDesktopSignOut = async () => {
    setSigningOut(true)
    setSignOutError(null)
    try {
      await sso.logout()
    } catch {
      setSignOutError('Could not sign out. Please try again.')
      setSigningOut(false)
    }
  }

  const handleFactoryReset = async () => {
    if (resetConfirmation !== 'RESET' || resetBusy) return
    setResetBusy(true)
    setResetError(null)
    try {
      if (desktopApp) {
        await factoryResetDesktop(resetConfirmation)
        return
      }
      await workspaceApi.reset(resetConfirmation)
      for (const key of Object.keys(localStorage)) {
        if (
          key.startsWith('coding_agent_') &&
          key !== 'coding_agent_auth_token' &&
          key !== 'coding_agent_theme'
        ) {
          localStorage.removeItem(key)
        }
      }
      window.location.reload()
    } catch (err) {
      setResetError(err?.message || 'Factory reset failed')
      setResetBusy(false)
    }
  }

  const folderIcon = (
    <svg
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z' />
    </svg>
  )

  const pathLabel =
    currentProject?.name ||
    projectName(workspace, workspaceLabel) ||
    'Select project'
  const userLabel =
    user?.username || user?.email || (desktopApp ? 'Desktop app' : '')
  const userInitial = userLabel.trim().charAt(0).toUpperCase() || 'U'

  const actions = (
    <div className='app-actions'>
      <button
        type='button'
        className='ai-extensions-trigger'
        aria-label='AI Extensions'
        onClick={() => {
          layout.closeSessions()
          onOpenExtensions()
        }}
        title={
          extensionDisabledReasons.length > 0
            ? `Manage AI extensions · ${extensionDisabledReasons.join(' ')}`
            : 'Manage AI extensions'
        }
      >
        <svg
          width='15'
          height='15'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='1.9'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <rect x='3' y='3' width='7' height='7' rx='2' />
          <rect x='14' y='3' width='7' height='7' rx='2' />
          <rect x='3' y='14' width='7' height='7' rx='2' />
          <path d='M17.5 14v7M14 17.5h7' />
        </svg>
        <span>AI Extensions</span>
      </button>
      <button
        className='icon-btn theme-toggle'
        aria-label='Toggle theme'
        onClick={toggleTheme}
        title='Toggle theme'
      >
        {theme === 'dark' ? (
          <svg
            width='16'
            height='16'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          >
            <circle cx='12' cy='12' r='5' />
            <line x1='12' y1='1' x2='12' y2='3' />
            <line x1='12' y1='21' x2='12' y2='23' />
            <line x1='4.22' y1='4.22' x2='5.64' y2='5.64' />
            <line x1='18.36' y1='18.36' x2='19.78' y2='19.78' />
            <line x1='1' y1='12' x2='3' y2='12' />
            <line x1='21' y1='12' x2='23' y2='12' />
            <line x1='4.22' y1='19.78' x2='5.64' y2='18.36' />
            <line x1='18.36' y1='5.64' x2='19.78' y2='4.22' />
          </svg>
        ) : (
          <svg
            width='16'
            height='16'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          >
            <path d='M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z' />
          </svg>
        )}
      </button>
      {(user || desktopApp) && (
        <>
          <div className='account-menu' ref={accountRef}>
            <button
              type='button'
              className={`account-trigger ${accountOpen ? 'open' : ''}`}
              onClick={() => setAccountOpen(v => !v)}
              title={user?.email || 'Desktop app'}
              aria-haspopup='menu'
              aria-expanded={accountOpen}
            >
              <span className='account-avatar' aria-hidden='true'>
                {userInitial}
              </span>
              <span className='account-name'>{userLabel}</span>
              <svg
                className='account-caret'
                width='12'
                height='12'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='2.5'
                strokeLinecap='round'
                strokeLinejoin='round'
                aria-hidden='true'
              >
                <polyline points='6 9 12 15 18 9' />
              </svg>
            </button>
            {accountOpen && (
              <div className='account-dropdown' role='menu'>
                <div className='account-dropdown-identity'>
                  <span className='account-dropdown-name'>{userLabel}</span>
                  {user?.email && user.email !== userLabel && (
                    <span className='account-dropdown-email'>{user.email}</span>
                  )}
                  {sso && user === null && (
                    <span className='account-dropdown-email'>
                      Account details unavailable
                    </span>
                  )}
                  {signOutError && (
                    <div className='factory-reset-error' role='alert'>
                      {signOutError}
                    </div>
                  )}
                </div>
                {desktopChrome && globalThis.desktop?.openModelSetup && (
                  <button
                    type='button'
                    className='account-model-setup'
                    role='menuitem'
                    onClick={() => {
                      setAccountOpen(false)
                      globalThis.desktop.openModelSetup()
                    }}
                  >
                    Model setup
                  </button>
                )}
                <button
                  type='button'
                  className='account-reset'
                  disabled={signingOut}
                  onClick={() => {
                    setAccountOpen(false)
                    setResetConfirmation('')
                    setResetError(null)
                    setResetOpen(true)
                  }}
                  role='menuitem'
                >
                  Restore initial state
                </button>
                {(sso || user) && (
                  <button
                    type='button'
                    className='account-signout'
                    onClick={sso ? handleDesktopSignOut : logout}
                    disabled={signingOut}
                    title={
                      sso
                        ? 'Keep your local data linked to this account'
                        : undefined
                    }
                    role='menuitem'
                  >
                    <svg
                      width='14'
                      height='14'
                      viewBox='0 0 24 24'
                      fill='none'
                      stroke='currentColor'
                      strokeWidth='2'
                      strokeLinecap='round'
                      strokeLinejoin='round'
                      aria-hidden='true'
                    >
                      <path d='M10 17l5-5-5-5' />
                      <path d='M15 12H3' />
                      <path d='M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4' />
                    </svg>
                    {signingOut ? 'Signing out…' : 'Sign out'}
                  </button>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  )

  const workspaceToggle = (
    <button
      className={`icon-btn workspace-toggle ${workspaceIdeOpen ? 'active' : ''}`}
      id='workspace-toggle'
      aria-controls='workspace-panel'
      aria-label={workspaceIdeOpen ? 'Hide workspace' : 'Show workspace'}
      onClick={layout.toggleWorkspace}
      aria-expanded={workspaceIdeOpen}
      title={workspaceIdeOpen ? 'Hide workspace' : 'Show workspace'}
    >
      <svg
        width='16'
        height='16'
        viewBox='0 0 24 24'
        fill='none'
        stroke='currentColor'
        strokeWidth='2'
      >
        <rect x='3' y='3' width='18' height='18' rx='2' />
        <path d='M15 3v18' />
      </svg>
    </button>
  )

  return (
    <>
      {desktopChrome && (
        <div className='desktop-titlebar' aria-hidden='true'>
          <BrickWingLogo size={20} />
          {APP_NAME}
        </div>
      )}
      <div
        className={`app-body${desktopChrome ? ' app-body--desktop' : ''}${layout.drawer ? ` app-body--${layout.drawer}-drawer` : ''}${dockedWorkspace ? ' app-body--workspace-docked' : ''}`}
        style={layout.style}
      >
        <header className='header'>
          <div
            className={`header-brand${layout.docked ? ' header-brand--docked' : ''}`}
          >
            {layout.docked && !desktopChrome && (
              <div className='logo'>
                <BrickWingLogo />
                <span className='logo-text'>{APP_NAME}</span>
              </div>
            )}
            <button
              className='icon-btn'
              id='session-toggle'
              type='button'
              onClick={layout.toggleSessions}
              aria-controls='session-panel'
              aria-expanded={layout.visible}
              title={layout.visible ? 'Hide sessions' : 'Show sessions'}
              aria-label={layout.visible ? 'Hide sessions' : 'Show sessions'}
            >
              <svg
                width='17'
                height='17'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='1.8'
                aria-hidden='true'
              >
                <rect x='3' y='4' width='18' height='16' rx='2' />
                <path d='M9 4v16' />
              </svg>
            </button>
            {desktopChrome && layout.docked && (
              <>
                <button
                  type='button'
                  className='icon-btn'
                  title='Search sessions'
                  aria-label='Search sessions'
                  onClick={() => searchRef.current?.focus()}
                >
                  <svg
                    width='15'
                    height='15'
                    viewBox='0 0 24 24'
                    fill='none'
                    stroke='currentColor'
                    strokeWidth='1.8'
                    aria-hidden='true'
                  >
                    <circle cx='10' cy='10' r='7' />
                    <path d='m15 15 6 6' />
                  </svg>
                </button>
                <div className='desktop-history'>
                  {['Back', 'Forward'].map(label => (
                    <button
                      key={label}
                      className='icon-btn'
                      type='button'
                      disabled
                      aria-label={label}
                      title={`${label} (not available yet)`}
                    >
                      <svg
                        width='16'
                        height='16'
                        viewBox='0 0 24 24'
                        fill='none'
                        stroke='currentColor'
                        strokeWidth='1.7'
                        strokeLinecap='round'
                        strokeLinejoin='round'
                        aria-hidden='true'
                      >
                        <path d='M20 12H4m7-7-7 7 7 7' />
                      </svg>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
          {!layout.visible && (
            <NewChatButton unavailable={currentProject?.unavailable} />
          )}
          {(!desktopChrome || currentTitle) && (
            <div className='header-title' title={currentTitle}>
              {currentTitle}
            </div>
          )}
          <div className='header-right'>
            <div className='workspace-switcher-anchor' ref={workspaceMenuRef}>
              <button
                type='button'
                className={`workspace-chip workspace-chip--manager ${
                  workspaceSwitcherOpen ? 'open' : ''
                }`}
                onClick={() => setWorkspaceSwitcherOpen(value => !value)}
                aria-label={`Switch project: ${pathLabel}`}
                title={
                  workspaceCapability.enabled
                    ? currentProject?.handle?.cwd ||
                      workspaceLabel ||
                      workspace ||
                      'Switch project'
                    : workspaceCapability.reason ||
                      'Project management unavailable'
                }
                aria-haspopup='dialog'
                aria-expanded={workspaceSwitcherOpen}
              >
                {folderIcon}
                <span className='workspace-chip-path'>{pathLabel}</span>
                <svg
                  className='workspace-chip-caret'
                  width='12'
                  height='12'
                  viewBox='0 0 24 24'
                  fill='none'
                  stroke='currentColor'
                  strokeWidth='2.5'
                  strokeLinecap='round'
                  strokeLinejoin='round'
                  aria-hidden='true'
                >
                  <polyline points='6 9 12 15 18 9' />
                </svg>
              </button>
              <WorkspaceQuickSwitcher
                open={workspaceSwitcherOpen}
                onClose={() => setWorkspaceSwitcherOpen(false)}
                onManage={manageProjects}
              />
            </div>
            {!layout.visible && actions}
            {(!desktopChrome || !dockedWorkspace) && workspaceToggle}
          </div>
        </header>
        <SessionSidebar
          visible={layout.visible}
          onNavigate={layout.closeSessions}
          onManage={manageProjects}
          searchRef={desktopChrome && layout.docked ? searchRef : null}
        >
          {layout.visible && actions}
        </SessionSidebar>
        {children}
        {layout.drawer && (
          <div
            aria-hidden='true'
            className='panel-scrim'
            onClick={
              layout.drawer === 'session'
                ? layout.closeSessions
                : layout.toggleWorkspace
            }
          />
        )}
        <WorkspaceIDE
          compact={desktopChrome}
          panelToggle={
            desktopChrome && dockedWorkspace ? workspaceToggle : null
          }
        />
      </div>
      <WorkspaceManager
        open={workspaceManagerOpen}
        onClose={() => setWorkspaceManagerOpen(false)}
        onCreated={projectCreated}
      />
      {resetOpen && (
        <div
          className='factory-reset-backdrop'
          role='presentation'
          onMouseDown={e => {
            if (e.target === e.currentTarget && !resetBusy) setResetOpen(false)
          }}
        >
          <div
            className='factory-reset-dialog'
            role='dialog'
            aria-modal='true'
            aria-labelledby='factory-reset-title'
          >
            <h2 id='factory-reset-title'>Restore initial state</h2>
            {sso ? (
              <p>
                This permanently deletes your default workspace, chats, saved
                API keys, memories, scheduled tasks, custom agents and skills,
                and {APP_NAME} browser data and settings. A successful reset
                unlinks this account. To keep your data, sign out instead.
              </p>
            ) : (
              <p>
                This permanently deletes files, chats, memories, scheduled
                tasks, browser data, custom agents and skills
                {cloudProfile
                  ? ', and every workspace with its repository'
                  : ''}
                {desktopApp ? ', and all saved API keys' : ''}.
              </p>
            )}
            {desktopApp && (
              <p className='factory-reset-note'>
                Project folders outside the application data directory will
                remain unchanged. The app will restart when reset is complete.
              </p>
            )}
            <label htmlFor='factory-reset-confirmation'>
              Type <strong>RESET</strong> to continue
            </label>
            <input
              id='factory-reset-confirmation'
              autoFocus
              value={resetConfirmation}
              disabled={resetBusy}
              onChange={e => setResetConfirmation(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') void handleFactoryReset()
                if (e.key === 'Escape' && !resetBusy) setResetOpen(false)
              }}
            />
            {resetError && (
              <div className='factory-reset-error' role='alert'>
                {resetError}
              </div>
            )}
            <div className='factory-reset-actions'>
              <button
                type='button'
                disabled={resetBusy}
                onClick={() => setResetOpen(false)}
              >
                Cancel
              </button>
              <button
                type='button'
                className='factory-reset-confirm'
                disabled={resetConfirmation !== 'RESET' || resetBusy}
                onClick={() => void handleFactoryReset()}
              >
                {resetBusy ? 'Restoring…' : 'Delete data and restore'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
