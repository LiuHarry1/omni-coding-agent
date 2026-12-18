import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// See subagent-render.test.js: stores bound to the web's React, not the
// older one hoisted to the repo root.
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const { useSyncExternalStore } = await import('react')
  return {
    create: init => {
      const api = createStore(init)
      const useStore = (selector = s => s) => {
        const snapshot = () => selector(api.getState())
        return useSyncExternalStore(api.subscribe, snapshot, snapshot)
      }
      return Object.assign(useStore, api)
    },
  }
})

// Without the Vite React plugin, JSX compiles to React.createElement calls.
globalThis.React = React
globalThis.localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
}

const { default: WelcomeScreen, HomeStart } =
  await import('./WelcomeScreen.jsx')
const { CLOUD_HOME_STARTERS, DESKTOP_HOME_STARTERS } =
  await import('../lib/home.js')
const { useChatStore } = await import('../stores/chat-store.js')
const { useComposerStore } = await import('../stores/composer-store.js')
const { useCapabilitiesStore } = await import('../stores/capabilities-store.js')
const { useWorkspaceIdeStore } =
  await import('../stores/workspace-ide-store.js')
const { default: SessionSidebar } = await import('./SessionSidebar.jsx')
const { default: ModePicker } = await import('./ModePicker.jsx')
const { default: Header } = await import('./Header.jsx')
const initial = useChatStore.getState()
const initialCapabilities = useCapabilitiesStore.getState()
const initialIde = useWorkspaceIdeStore.getState()
afterEach(() => {
  vi.unstubAllGlobals()
  useWorkspaceIdeStore.setState(initialIde, true)
  useChatStore.setState(initial, true)
  useCapabilitiesStore.setState(initialCapabilities, true)
  useComposerStore.setState({ hasDraft: false, pending: null })
})

const hero = () => renderToStaticMarkup(createElement(WelcomeScreen))
const start = () => renderToStaticMarkup(createElement(HomeStart))

const session = (id, extra) => ({
  id,
  preview: `Session ${id}`,
  messageCount: 4,
  createdAt: Date.now() - 5 * 60_000,
  ...extra,
})

/** The text of each element with this class, in order. */
const texts = (html, cls) =>
  [...html.matchAll(new RegExp(`class="${cls}"[^>]*>([^<]*)<`, 'g'))].map(
    m => m[1],
  )
const labels = starters => starters.map(s => s.label)

describe('header panels', () => {
  let root
  beforeEach(() => {
    const { window } = parseHTML('<html><body><main></main></body></html>')
    vi.stubGlobal('window', window)
    vi.stubGlobal('document', window.document)
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    root = createRoot(document.querySelector('main'))
  })

  afterEach(() => {
    act(() => root.unmount())
    vi.useRealTimers()
  })

  it('offers the built-in modes before Cloud binds its first workspace', () => {
    useCapabilitiesStore.setState({ profile: 'cloud' })
    useChatStore.setState({
      agentType: 'previous',
      agentPicker: { modes: [], primaries: ['previous'] },
      agentPickerPrimaries: [{ id: 'previous', label: 'Previous' }],
      agentPickerFor: 'cloud:previous\u0000/repo',
      agentPickerLoaded: true,
    })
    act(() => root.render(createElement(ModePicker)))
    const button = document.querySelector('.mode-pill')
    expect(button.disabled).toBe(false)
    expect(button.textContent).toBe('Agent')
    act(() => useChatStore.getState().cycleAgentMode())
    expect(button.textContent).toBe('Ask')
    act(() => useChatStore.getState().setAgentMode('plan'))
    expect(button.textContent).toBe('Plan')
    expect(useChatStore.getState().agentPickerPrimaries).toEqual([])
  })

  it('refreshes on first display, reopening across midnight and visible focus', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 1, 23, 59))
    const refreshSessions = vi.fn()
    useChatStore.setState({ sessions: [session('a')], refreshSessions })
    const show = visible =>
      act(() => root.render(createElement(SessionSidebar, { visible })))
    const focus = () =>
      act(() => {
        window.dispatchEvent(new window.Event('focus'))
      })

    show(true)
    expect(refreshSessions).toHaveBeenCalledTimes(1)
    expect(document.querySelector('h2').textContent).toBe('Today')
    show(false)
    vi.setSystemTime(new Date(2026, 0, 2))
    focus()
    expect(refreshSessions).toHaveBeenCalledTimes(1)
    show(true)
    expect(refreshSessions).toHaveBeenCalledTimes(2)
    expect(document.querySelector('h2').textContent).toBe('Yesterday')
    focus()
    expect(refreshSessions).toHaveBeenCalledTimes(3)
  })

  it.each([600, 1280])(
    'keeps the account menu clear of the workspace drawer from %ipx',
    width => {
      vi.stubGlobal('desktop', { isDesktop: true })
      vi.stubGlobal('innerWidth', width)
      useWorkspaceIdeStore.setState({
        open: true,
        openFiles: ['/a.js'],
        activeKind: 'file',
        activeFile: '/a.js',
        fileContents: { '/a.js': { draft: 'unsaved', dirty: true } },
      })
      act(() => root.render(createElement(Header)))
      expect(document.querySelector('#workspace-panel')).not.toBeNull()
      act(() => document.querySelector('.account-trigger').click())
      if (width === 1280) {
        expect(document.querySelector('#workspace-panel')).not.toBeNull()
        vi.stubGlobal('innerWidth', 600)
        act(() => {
          window.dispatchEvent(new window.Event('resize'))
        })
      }
      expect(document.querySelector('[role="menu"]')).not.toBeNull()
      expect(document.querySelector('#workspace-panel')).toBeNull()
      act(() => document.querySelector('#workspace-toggle').click())
      expect(document.querySelector('#workspace-panel textarea')).not.toBeNull()
      const file = useWorkspaceIdeStore.getState().fileContents['/a.js']
      expect(file).toMatchObject({ draft: 'unsaved', dirty: true })
    },
  )
})

describe('conversation title', () => {
  const render = () => renderToStaticMarkup(createElement(Header))

  it.each([1280, 500])('shows one compact desktop toolbar at %ipx', width => {
    vi.stubGlobal('desktop', { isDesktop: true, platform: 'win32' })
    vi.stubGlobal('innerWidth', width)
    useCapabilitiesStore.setState({ profile: 'desktop' })
    useWorkspaceIdeStore.setState({ open: true })
    const html = render()
    expect(html).toContain('desktop-titlebar')
    expect(html).not.toMatch(/>(File|Edit|View|Help|Home)</)
    expect(texts(html, 'header-title')).toEqual([])
    expect(html.match(/aria-label="New chat"/g)).toHaveLength(1)
    expect(html.match(/id="workspace-toggle"/g)).toHaveLength(1)
    expect(html).toContain('aria-label="Workspace view"')
    expect(html).not.toContain('workspace-ide-title')
    expect(html).toContain('aria-label="Show sessions"')
    expect(html).not.toContain('desktop-history')
    expect(html.includes('app-body--workspace-drawer')).toBe(width === 500)
    useChatStore.setState({
      sessions: [session('report')],
      currentSessionId: 'report',
      bubbleOrder: ['first'],
    })
    expect(texts(render(), 'header-title')).toEqual(['Session report'])
    useChatStore.getState().clearSession()
    expect(texts(render(), 'header-title')).toEqual([])
  })

  it.each(['desktop', 'cloud'])(
    'starts %s collapsed even when an older version saved the sidebar as open',
    profile => {
      if (profile === 'desktop') vi.stubGlobal('desktop', { isDesktop: true })
      vi.stubGlobal('innerWidth', 1440)
      vi.stubGlobal('localStorage', {
        ...globalThis.localStorage,
        getItem: key =>
          key === 'coding_agent_session_sidebar' ? 'open' : null,
      })
      useCapabilitiesStore.setState({ profile })
      const html = render()
      expect(html).toContain('aria-label="Show sessions"')
      expect(html).toMatch(/<aside[^>]*id="session-panel"[^>]*hidden/)
      expect(html).toContain('--sidebar-width:0px')
    },
  )

  it.each([false, true])(
    'starts Cloud with the sidebar closed and the web header (bridge: %s)',
    bridge => {
      if (bridge) vi.stubGlobal('desktop', { isDesktop: true })
      useCapabilitiesStore.setState({ profile: 'cloud' })
      useWorkspaceIdeStore.setState({ open: true })
      const html = render()
      expect(html).not.toMatch(
        /desktop-titlebar|app-body--desktop|desktop-history/,
      )
      expect(html).toContain('aria-label="Show sessions"')
      expect(html.match(/aria-label="New chat"/g)).toHaveLength(1)
      expect(html).toContain('workspace-ide-title')
      expect(texts(html, 'header-title')).toEqual([''])
    },
  )

  it('keeps only the new chat action on the home page', () => {
    const html = render()
    expect(html).not.toContain('desktop-titlebar')
    expect(html).toContain('aria-label="Show sessions"')
    expect(html.match(/aria-label="New chat"/g)).toHaveLength(1)
    expect(texts(html, 'header-title')).toEqual([''])
  })

  it('shows the first sent message until the saved title arrives, then clears on new chat', () => {
    useChatStore.setState({
      bubbleOrder: ['first'],
      bubblesById: { first: { kind: 'user', content: 'Review the build' } },
    })
    expect(texts(render(), 'header-title')).toEqual(['Review the build'])
    useChatStore.setState({ currentSessionId: 'a', sessions: [session('a')] })
    expect(texts(render(), 'header-title')).toEqual(['Session a'])
    useChatStore.getState().clearSession()
    expect(texts(render(), 'header-title')).toEqual([''])
  })
})

describe('the home page, above the composer', () => {
  it('introduces Desktop as a personal assistant for everyday work', () => {
    const html = hero()
    expect(html).toMatch(/<h1 class="home-hero__title">[^<]+<\/h1>/)
    expect(html).toContain('home-hero__sub')
    expect(html).not.toContain('Build in the cloud')
    expect(html).toContain('personal AI assistant')
    expect(html).toContain('browser and desktop apps')
    expect(html).not.toMatch(/SmarTest|Memory Test/)
    expect(html).not.toContain('home-status')
    expect(html).not.toContain('Ready')
    expect(html).not.toContain('.env')
    expect(html).not.toContain('home-starters')
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it('keeps the test development introduction on Cloud', () => {
    useCapabilitiesStore.setState({ profile: 'cloud' })
    const html = hero()
    expect(html).toContain('SmarTest 8 and Memory Test')
    expect(html).not.toContain('personal AI assistant')
  })

  it("only says so in someone else's empty conversation", () => {
    useChatStore.setState({ sessionReadOnly: true })

    const html = hero()
    expect(html).toContain('Nothing in this conversation yet.')
    // Nothing that invites typing: there is no composer under it.
    expect(html).not.toContain('home-hero__title')
    expect(html).not.toContain('home-status')
  })
})

describe('the home page, below the composer', () => {
  it('keeps conversations in a single sidebar, outside the quick starts', () => {
    useChatStore.setState({ sessions: [session('a')], currentSessionId: 'a' })
    expect(start()).not.toMatch(/View all|home-recent|Session a/)
    const html = renderToStaticMarkup(createElement(SessionSidebar))
    expect(html).toContain('Session a')
    expect(html).toContain('aria-current="true"')
    expect(html).toContain('aria-label="Search sessions"')
    expect(html).toContain('aria-label="New chat"')
  })

  it('shows owners but never offers to delete a foreign session in all-user view', () => {
    useChatStore.setState({
      sessionViewAll: true,
      sessions: [session('a', { ownerEmail: 'lin@example.com' })],
    })
    const html = renderToStaticMarkup(createElement(SessionSidebar))
    expect(html).toContain('lin@example.com')
    expect(html).not.toContain('session-delete')
  })

  it('offers starters and no session list for someone with no sessions yet', () => {
    useChatStore.setState({ sessions: [session('new', { messageCount: 0 })] })

    const html = start()
    expect(html).toContain('home-starters')
    expect(html).toContain('Quick start')
    expect(texts(html, 'home-starters__label')).toEqual([
      '在 Concur 中填写报销单',
      'Automate a desktop workflow',
      'Summarize a document',
      'Draft a weekly status update',
    ])
    expect(html).not.toContain('Search WeShare')
    expect(html).not.toContain('home-recent')
  })

  it('uses a plain-language Concur request with a replaceable receipt folder', () => {
    const { prompt } = DESKTOP_HOME_STARTERS[0]
    expect(prompt).not.toContain('/concur-expense')
    expect(prompt).toMatch(/Concur.*报销.*【请粘贴发票目录路径】$/)
    expect(prompt).not.toMatch(/[a-z]:[\\/]/i)
  })

  it.each(['desktop', 'cloud'])('links to Skills setup on %s', profile => {
    useCapabilitiesStore.setState({ profile })
    const html = start()
    expect(html).toContain('<details class="home-setup">')
    expect(html).toContain('aria-haspopup="dialog">AI Extensions</button>')
    expect(html).toContain('weshare-manager')
    expect(html).toContain('wetrack-manager')
    expect(html).toContain('<code>.env</code>')
    expect(html).not.toContain('.ai-agent/skills/*')
  })

  it('does not direct users to a disabled Skills section', () => {
    const manifest = structuredClone(initialCapabilities.manifest)
    manifest.extensions.sections.skills.enabled = false
    useCapabilitiesStore.setState({ manifest })
    expect(start()).not.toContain('home-setup')
  })

  it('shows the cloud sentences when the runtime is cloud', () => {
    useCapabilitiesStore.setState({ profile: 'cloud' })

    const html = start()
    expect(texts(html, 'home-starters__label')).toEqual(
      labels(CLOUD_HOME_STARTERS),
    )
    expect(html).not.toContain('Automate a desktop workflow')
    expect(html).not.toContain('Concur')
    expect(html).toContain('Search WeShare')
    expect(html).toContain('Look up WeTrack STS-14441')
    expect(CLOUD_HOME_STARTERS[0].prompt).toMatch(
      /WeTrack issue STS-14441.*wetrack-manager.*status and linked SWRs/,
    )
    expect(html.match(/home-starters__hint/g)).toHaveLength(2)
  })

  it('keeps all Cloud starters visible and keyboard accessible after each fill', () => {
    useCapabilitiesStore.setState({ profile: 'cloud' })
    for (const { prompt } of CLOUD_HOME_STARTERS) {
      useComposerStore.getState().fill(prompt)
      useComposerStore.getState().consume()
      const html = start()
      expect(html).not.toMatch(/home-starters--hidden|tabindex="-1"/)
      expect(texts(html, 'home-starters__label')).toEqual(
        labels(CLOUD_HOME_STARTERS),
      )
      expect(html).toContain('WeShare &amp; WeTrack setup')
    }
  })

  it('steps the desktop starters aside once the composer has a draft', () => {
    useCapabilitiesStore.setState({ profile: 'desktop' })
    useComposerStore.setState({ hasDraft: true })
    useChatStore.setState({ sessions: [session('a')] })

    const html = start()
    // Hidden but kept, so the composer above does not move.
    expect(html).toContain('home-starters home-starters--hidden')
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('tabindex="-1"')
    expect(html).not.toContain('home-recent')
  })
})
