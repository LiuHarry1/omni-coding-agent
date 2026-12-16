import * as React from 'react'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
const { useSessionSwitcherStore } =
  await import('../stores/session-switcher-store.js')

const initial = useChatStore.getState()
const initialCapabilities = useCapabilitiesStore.getState()
afterEach(() => {
  useChatStore.setState(initial, true)
  useCapabilitiesStore.setState(initialCapabilities, true)
  useSessionSwitcherStore.setState({ open: false })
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

describe('the home page, above the composer', () => {
  it('asks what to work on, and leaves the start to the chips below', () => {
    const html = hero()
    expect(html).toMatch(/<h1 class="home-hero__title">[^<]+<\/h1>/)
    expect(html).not.toContain('home-hero__sub')
    expect(html).not.toContain('Build in the cloud')
    expect(html).toContain('baize-logo--md')
  })

  it("only says so in someone else's empty conversation", () => {
    useChatStore.setState({ sessionReadOnly: true })

    const html = hero()
    expect(html).toContain('Nothing in this conversation yet.')
    // Nothing that invites typing: there is no composer under it.
    expect(html).not.toContain('home-hero__title')
  })
})

describe('the home page, below the composer', () => {
  it('lists the sessions to go back to', () => {
    useChatStore.setState({
      currentSessionId: 'open',
      sessions: [
        session('open', { messageCount: 0, preview: null }),
        session('a', { preview: 'Audit the routes' }),
        session('b', { preview: null }),
        session('empty', { messageCount: 0 }),
        session('c'),
        session('d'),
        session('e'),
      ],
    })

    const html = start()
    // Four of them: not the open one, not the one with nothing in it.
    expect(texts(html, 'home-recent__title')).toEqual([
      'Audit the routes',
      'New Chat',
      'Session c',
      'Session d',
    ])
    // All four are from today, so the heading says so and the time is not
    // repeated on every row.
    expect(html).toContain('>Today<')
    expect(html).not.toContain('home-recent__meta')
    // The rest are a click away, and it says how many there are in all.
    expect(html).toMatch(
      /class="home-section__link">View all<span class="home-section__count">7</,
    )
    // Four starters, then View all and the four sessions. A starter fills
    // the box; it is not a second kind of send.
    expect(texts(html, 'home-starters__label')).toEqual(DESKTOP_HOME_STARTERS)
    expect(html.match(/<button/g)).toHaveLength(9)
    expect(html).not.toMatch(/\p{Extended_Pictographic}/u)
  })

  it("names the owner of a session that is someone else's", () => {
    useChatStore.setState({
      sessions: [session('a', { ownerEmail: 'lin@example.com' })],
    })

    expect(texts(start(), 'home-recent__meta')).toEqual(['lin@example.com'])
  })

  it('shows a time once a session is from another day', () => {
    useChatStore.setState({
      sessions: [
        session('today'),
        session('old', { createdAt: Date.now() - 3 * 24 * 3600_000 }),
      ],
    })

    const html = start()
    expect(html).toContain('>Recent<')
    expect(texts(html, 'home-recent__meta')).toEqual(['3d ago'])
  })

  it('offers starters and no session list for someone with no sessions yet', () => {
    useChatStore.setState({ sessions: [session('new', { messageCount: 0 })] })

    const html = start()
    expect(html).toContain('home-starters')
    expect(texts(html, 'home-starters__label')).toEqual(DESKTOP_HOME_STARTERS)
    expect(html).not.toContain('home-recent')
  })

  it('shows the cloud sentences when the runtime is cloud', () => {
    useCapabilitiesStore.setState({ profile: 'cloud' })

    expect(texts(start(), 'home-starters__label')).toEqual(CLOUD_HOME_STARTERS)
  })

  it('steps the starters aside once the composer has a draft', () => {
    useComposerStore.setState({ hasDraft: true })
    useChatStore.setState({ sessions: [session('a')] })

    const html = start()
    // Hidden but kept, so the composer above does not move.
    expect(html).toContain('home-starters home-starters--hidden')
    expect(html).toContain('aria-hidden="true"')
    expect(html).toContain('tabindex="-1"')
    expect(html).toContain('home-recent')
  })
})

describe('the session list', () => {
  it('is opened and closed through a store the home page shares', () => {
    const { setOpen } = useSessionSwitcherStore.getState()
    expect(useSessionSwitcherStore.getState().open).toBe(false)
    setOpen(true)
    expect(useSessionSwitcherStore.getState().open).toBe(true)
    setOpen(false)
    expect(useSessionSwitcherStore.getState().open).toBe(false)
  })
})
