import React, { act, createElement } from 'react'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  close: vi.fn(),
  selectCloud: vi.fn(() => true),
  loadCloud: vi.fn(async () => true),
  refreshCloud: vi.fn(async () => undefined),
  created: vi.fn(),
  manage: vi.fn(),
  authEnabled: vi.fn(() => true),
  remoteEnabled: vi.fn(() => true),
  isDesktop: vi.fn(() => false),
  pickWorkspaceDir: vi.fn(),
  listDir: vi.fn(),
  createFolder: vi.fn(),
  probeRepo: vi.fn(),
  environmentPicker: vi.fn(() => null),
  capabilities: {
    loaded: true,
    manifest: {
      profile: 'cloud',
      workspace: {
        enabled: true,
        createMethods: ['clone', 'blank'],
      },
    },
  },
  chat: {
    isStreaming: false,
    sessionLoading: false,
  },
  context: {
    handle: {
      environmentId: 'cloud:current',
      cwd: '/workspace/repo',
    },
    label: 'Current project',
    recentHandles: [],
    select: vi.fn(() => true),
  },
  cloud: {
    create: vi.fn(),
    workspaces: [
      {
        id: 'current',
        environmentId: 'cloud:current',
        cwd: '/workspace/repo',
        name: 'Current project',
        status: 'ready',
        source: { kind: 'empty' },
      },
      {
        id: 'recent',
        environmentId: 'cloud:recent',
        cwd: '/workspace/repo',
        name: 'Recent project',
        status: 'ready',
        source: {
          kind: 'git',
          url: 'https://github.com/acme/recent.git',
        },
      },
    ],
    currentId: 'current',
    pendingId: null,
    limit: 5,
    loaded: true,
    enabled: true,
  },
}))

vi.mock('../../lib/auth.js', () => ({
  authEnabled: mocks.authEnabled,
  getUser: () => ({ username: 'member' }),
  isSuperUser: () => false,
  remoteEnabled: mocks.remoteEnabled,
}))

vi.mock('../../stores/capabilities-store.js', () => ({
  useCapabilitiesStore: selector => selector(mocks.capabilities),
}))

vi.mock('../../stores/chat-store.js', () => ({
  useChatStore: selector => selector(mocks.chat),
}))

vi.mock('../../stores/workspace-context-store.js', () => ({
  useWorkspaceContextStore: selector => selector(mocks.context),
}))

vi.mock('../../stores/cloud-workspace-store.js', () => ({
  useCloudWorkspaceStore: selector =>
    selector({
      ...mocks.cloud,
      load: mocks.loadCloud,
      refresh: mocks.refreshCloud,
      select: mocks.selectCloud,
    }),
}))

vi.mock('../../lib/desktop.js', () => ({
  isDesktop: mocks.isDesktop,
  pickWorkspaceDir: mocks.pickWorkspaceDir,
}))
vi.mock('../../lib/api/workspace.js', () => ({
  workspaceApi: { listDir: mocks.listDir, createFolder: mocks.createFolder },
}))
vi.mock('../../lib/api/cloud-workspaces.js', () => ({
  cloudWorkspacesApi: { probeRepo: mocks.probeRepo },
}))
vi.mock('../EnvironmentPicker.jsx', () => ({
  default: mocks.environmentPicker,
}))

import WorkspaceQuickSwitcher from './WorkspaceQuickSwitcher.jsx'
import WorkspaceManager from './WorkspaceManager.jsx'
import ProjectCreateButton from './ProjectCreateButton.jsx'
import { useProjects } from './useProjects.js'

const GLOBALS = [
  'window',
  'document',
  'location',
  'navigator',
  'HTMLElement',
  'Node',
  'Event',
  'React',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'IS_REACT_ACT_ENVIRONMENT',
]

let previousGlobals
let root

function installDom() {
  const { window } = parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  )
  // React detects input-event support on import; LinkeDOM omits this property.
  window.document.oninput = null
  previousGlobals = new Map(
    GLOBALS.map(name => [
      name,
      Object.getOwnPropertyDescriptor(globalThis, name),
    ]),
  )
  const values = {
    window,
    document: window.document,
    location: new URL('about:blank'),
    navigator: window.navigator,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
    Event: window.Event,
    React,
    requestAnimationFrame: callback =>
      setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: clearTimeout,
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  for (const [name, value] of Object.entries(values)) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    })
  }
}

async function mount(component = WorkspaceQuickSwitcher, props = {}) {
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('root'))
  await act(async () => {
    root.render(
      createElement(component, {
        open: true,
        onClose: mocks.close,
        onManage: mocks.manage,
        onCreated: mocks.created,
        ...props,
      }),
    )
  })
}

beforeEach(() => {
  installDom()
  vi.clearAllMocks()
  mocks.selectCloud.mockReturnValue(true)
  mocks.authEnabled.mockReturnValue(true)
  mocks.remoteEnabled.mockReturnValue(true)
  mocks.isDesktop.mockReturnValue(false)
  mocks.capabilities.manifest.profile = 'cloud'
  mocks.capabilities.manifest.workspace.createMethods = ['clone', 'blank']
  mocks.cloud.pendingId = null
  mocks.cloud.limit = 5
  mocks.chat.isStreaming = false
  mocks.chat.sessionLoading = false
})

afterEach(async () => {
  if (root) {
    await act(async () => root.unmount())
    root = null
  }
  for (const [name, descriptor] of previousGlobals || []) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else delete globalThis[name]
  }
})

describe('WorkspaceQuickSwitcher', () => {
  const originalWorkspaces = mocks.cloud.workspaces
  const rowNames = () =>
    [...document.querySelectorAll('.workspace-quick-row strong')].map(
      node => node.textContent,
    )
  const search = value =>
    typeValue(
      value,
      document.querySelector('.workspace-quick-switcher__search'),
    )

  afterEach(() => {
    mocks.cloud.workspaces = originalWorkspaces
    mocks.context.recentHandles = []
  })

  it('offers management without creation controls or quota hints', async () => {
    mocks.cloud.limit = 2
    await mount()

    expect(document.querySelector('header strong').textContent).toBe('Projects')
    expect(document.body.textContent).not.toContain('The next chat runs here')
    expect(document.body.textContent).not.toContain('Add project')
    expect(document.body.textContent).not.toContain('Blank project')
    expect(document.body.textContent).not.toContain('Clone repository')
    expect(document.body.textContent).not.toContain('limit')
    const manage = document.querySelector('.workspace-quick-switcher__manage')
    expect(manage.textContent).toContain('Manage projects')
    await dispatch(manage, 'click')

    expect(mocks.close).toHaveBeenCalledOnce()
    expect(mocks.manage).toHaveBeenCalledOnce()
  })

  it('switches directly to a recent workspace and closes', async () => {
    await mount()

    const [current, recent] = document.querySelectorAll('.workspace-quick-row')
    expect(current.getAttribute('aria-current')).toBe('true')
    expect(current.querySelector('.workspace-quick-row__check')).not.toBeNull()
    expect(recent.querySelector('.workspace-quick-row__meta').title).toBe(
      originalWorkspaces[1].source.url,
    )
    await dispatch(recent, 'click')

    expect(mocks.selectCloud).toHaveBeenCalledWith('recent')
    expect(mocks.close).toHaveBeenCalledOnce()
  })

  it('searches beyond the current project and six most recent projects', async () => {
    mocks.cloud.workspaces = [
      originalWorkspaces[0],
      ...Array.from({ length: 8 }, (_, index) => ({
        ...originalWorkspaces[0],
        id: `repo-${index}`,
        environmentId: `cloud:repo-${index}`,
        name: `Library ${index}`,
        lastUsedAt: 8 - index,
      })),
    ]
    function SwitcherWithHiddenProject(props) {
      const project = useProjects().find(item => item.id === 'repo-7')
      React.useEffect(() => {
        if (project && !project.hidden) project.setPreferences({ hidden: true })
      }, [project])
      return createElement(WorkspaceQuickSwitcher, props)
    }
    await mount(SwitcherWithHiddenProject)
    const initial = rowNames()
    expect(initial).toHaveLength(7)
    expect(initial[0]).toBe('Current project')
    expect(initial.at(-1)).toBe('Library 5')
    await search('  LIBRARY  ')
    expect(rowNames()).toHaveLength(8)
    await search('Library 7')
    expect(rowNames()).toEqual(['Library 7'])
    await search('missing')
    expect(document.body.textContent).toContain('No matching projects')
    await search('  ')
    expect(rowNames()).toEqual(initial)
  })

  it('reveals matching chatbot tasks without changing the saved expansion', async () => {
    mocks.cloud.workspaces = [
      { ...originalWorkspaces[0], origin: 'chatbot' },
      originalWorkspaces[1],
      ...[1, 2].map(n => ({
        ...originalWorkspaces[0],
        id: `bot-${n}`,
        environmentId: `cloud:bot-${n}`,
        name: `Chatbot task ${n}`,
        origin: 'chatbot',
      })),
    ]
    await mount()
    const group = document.querySelector('.workspace-quick-group')
    expect(group.textContent).toContain('2')
    expect(rowNames()).toEqual(['Current project', 'Recent project'])
    await search('task 2')
    expect(group.getAttribute('aria-expanded')).toBe('true')
    expect(rowNames()).toEqual(['Chatbot task 2'])
    mocks.selectCloud.mockReturnValueOnce(false)
    await dispatch(document.querySelector('.workspace-quick-row'), 'click')
    expect(mocks.selectCloud).toHaveBeenCalledWith('bot-2')
    expect(mocks.close).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).toBeNull()
    await search('')
    expect(group.getAttribute('aria-expanded')).toBe('false')
    await dispatch(group, 'click')
    expect(rowNames()).toHaveLength(4)
  })

  it('shows compact desktop paths and keeps canceled switches silent', async () => {
    desktop()
    const handle = { environmentId: 'local', cwd: '/Users/dev/src/repo' }
    mocks.context.recentHandles = [handle]
    mocks.context.select.mockReturnValueOnce(false)
    await mount()
    const row = document.querySelector('.workspace-quick-row')
    const meta = row.querySelector('.workspace-quick-row__meta')
    expect(meta.textContent).toBe('Local · ~/src/repo')
    expect(meta.title).toBe(handle.cwd)
    await dispatch(row, 'click')
    expect(mocks.context.select).toHaveBeenCalledWith(handle, {
      label: handle.cwd,
      profile: 'desktop',
    })
    expect(mocks.close).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).toBeNull()
  })

  it('disables unavailable projects while retaining their path and reason', async () => {
    desktop()
    mocks.remoteEnabled.mockReturnValue(false)
    mocks.context.recentHandles = [{ environmentId: 'ssh:dev', cwd: '/repo' }]
    await mount()
    const row = document.querySelector('.workspace-quick-row')
    expect(row.disabled).toBe(true)
    expect(row.title).toMatch(/unavailable/i)
    expect(row.querySelector('.workspace-quick-row__meta').title).toBe('/repo')
    await dispatch(row, 'click')
    expect(mocks.context.select).not.toHaveBeenCalled()
  })

  it('blocks switching while chatting but allows closing from the current row', async () => {
    mocks.chat.isStreaming = true
    await mount()
    const [current, recent] = document.querySelectorAll('.workspace-quick-row')
    expect(recent.disabled).toBe(true)
    expect(recent.title).toContain('current chat')
    await dispatch(current, 'click')
    expect(mocks.selectCloud).not.toHaveBeenCalled()
    expect(mocks.close).toHaveBeenCalledOnce()
  })
})

function desktop() {
  mocks.authEnabled.mockReturnValue(false)
  mocks.capabilities.manifest.profile = 'desktop'
  mocks.capabilities.manifest.workspace.createMethods = ['local-folder', 'ssh']
}

async function dispatch(element, type) {
  await act(async () => {
    element.dispatchEvent(
      new window.Event(type, { bubbles: true, cancelable: true }),
    )
  })
}

async function choose(label) {
  await dispatch(document.querySelector('.project-create'), 'click')
  const item = [...document.querySelectorAll('[role="menuitem"]')].find(
    button => button.textContent.startsWith(label),
  )
  await dispatch(item, 'click')
}

async function typeValue(
  value,
  input = document.querySelector('.workspace-create input'),
) {
  if (input.type !== 'search') input.type = 'text'
  Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(input),
    'value',
  ).set.call(input, value)
  await dispatch(input, 'input')
}

describe('ProjectCreateButton', () => {
  it('opens the creation menu directly inside the manager', async () => {
    await mount(WorkspaceManager)
    const button = document.querySelector(
      '.workspace-manager__toolbar .project-create',
    )
    expect(button.textContent).toContain('Add project')
    await dispatch(button, 'click')
    expect(document.querySelector('[role="menu"]').textContent).toContain(
      'Clone repository',
    )
    expect(mocks.close).not.toHaveBeenCalled()
  })

  it('only offers project creation methods in the add menu', async () => {
    await mount(ProjectCreateButton)
    await dispatch(document.querySelector('.project-create'), 'click')
    expect(
      [...document.querySelectorAll('[role="menuitem"]')].map(
        item => item.textContent,
      ),
    ).toEqual(['Blank project', 'Clone repository'])
  })

  it.each(['Blank project', 'Clone repository'])(
    'reports a cloud %s before selection',
    async label => {
      const workspace = { id: 'new', status: 'provisioning' }
      const repoUrl = 'https://example.org/project.git'
      mocks.cloud.create.mockResolvedValue(workspace)
      mocks.probeRepo.mockResolvedValue({ access: 'public' })
      await mount(ProjectCreateButton)
      await choose(label)
      expect(document.querySelector('#root [role="dialog"]')).toBeNull()
      const clone = label === 'Clone repository'
      if (clone) await typeValue(repoUrl)
      await dispatch(document.querySelector('.workspace-create form'), 'submit')
      expect(mocks.cloud.create).toHaveBeenCalledWith(
        clone ? { repoUrl } : {},
        { openWhenReady: true },
      )
      expect(mocks.created).toHaveBeenCalledWith(workspace)
      expect(mocks.selectCloud).not.toHaveBeenCalled()
      expect(document.querySelector('[role="dialog"]')).toBeNull()
    },
  )

  it('creates a named folder inside the browsed parent, then selects it', async () => {
    desktop()
    mocks.listDir
      .mockResolvedValueOnce({
        dir: '/projects/existing',
        parent: '/projects',
        entries: [],
      })
      .mockResolvedValue({
        dir: '/projects',
        parent: '/',
        entries: [],
      })
    await mount(ProjectCreateButton)
    await choose('New folder')
    await dispatch(
      document.querySelector('.workspace-folder-browser__toolbar button'),
      'click',
    )
    expect(mocks.listDir).toHaveBeenLastCalledWith('/projects')
    await typeValue('../invalid')
    await dispatch(document.querySelector('form'), 'submit')
    expect(mocks.createFolder).not.toHaveBeenCalled()
    await typeValue('new-project')
    await dispatch(document.querySelector('form'), 'submit')
    const handle = { environmentId: 'local', cwd: '/projects/new-project' }
    expect(mocks.createFolder).toHaveBeenCalledWith(handle.cwd)
    expect(mocks.context.select).toHaveBeenCalledWith(handle, {
      profile: 'desktop',
      label: handle.cwd,
    })
    expect(mocks.created).toHaveBeenCalledWith(handle)
  })

  it('hands off only an SSH handle after the picker binds it', async () => {
    desktop()
    await mount(ProjectCreateButton)
    await choose('Connect via SSH')
    const picker = mocks.environmentPicker.mock.calls[0][0]
    expect(picker.allowedKinds).toEqual(['ssh'])
    const handle = { environmentId: 'ssh:dev', cwd: '/repo' }
    await act(async () => picker.onBound(handle, 'dev:/repo'))
    expect(mocks.created).toHaveBeenCalledWith(handle)
    expect(mocks.context.select).not.toHaveBeenCalled()
  })

  it('opens the Electron picker and respects a canceled workspace switch', async () => {
    desktop()
    mocks.isDesktop.mockReturnValue(true)
    mocks.pickWorkspaceDir.mockResolvedValue('/projects/existing')
    mocks.context.select.mockReturnValueOnce(false)
    await mount(ProjectCreateButton)
    await choose('Open folder')
    expect(mocks.pickWorkspaceDir).toHaveBeenCalledOnce()
    expect(mocks.listDir).not.toHaveBeenCalled()
    expect(mocks.context.select).toHaveBeenCalledOnce()
    expect(mocks.created).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]').textContent).toContain(
      'canceled',
    )
  })

  it.each([
    [
      'administrator lock',
      () => {
        desktop()
        mocks.authEnabled.mockReturnValue(true)
      },
    ],
    [
      'cloud limit',
      () => {
        mocks.cloud.limit = 2
      },
    ],
    [
      'pending import',
      () => {
        mocks.cloud.pendingId = 'new'
      },
    ],
    [
      'streaming',
      () => {
        mocks.chat.isStreaming = true
      },
    ],
    [
      'loading a session',
      () => {
        mocks.chat.sessionLoading = true
      },
    ],
  ])('blocks creation during %s', async (_, configure) => {
    configure()
    await mount(ProjectCreateButton)
    const button = document.querySelector('.project-create')
    expect(button.disabled).toBe(true)
    await dispatch(button, 'click')
    expect(document.querySelector('[role="menu"]')).toBeNull()
  })
})
