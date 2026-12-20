import React, { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Bind hoisted Zustand to the web renderer's React, as in subagent-render.test.js.
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  return {
    create(init) {
      const api = createStore(init)
      return Object.assign(
        (select = s => s) =>
          useSyncExternalStore(api.subscribe, () => select(api.getState())),
        api,
      )
    },
  }
})
vi.mock('react-markdown', () => ({ default: ({ children }) => children }))
vi.mock('./WelcomeScreen.jsx', () => ({ default: () => null }))
vi.mock('../stores/chat/ide-bridge.js', () => ({
  notifyIdeFilesystemFromTool: vi.fn(),
}))

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
const { useChatStore: store } = await import('../stores/chat-store.js')
const { default: ChatView } = await import('./ChatView.jsx')
const initial = store.getState()
let root
const statuses = () => document.querySelectorAll('.planning-status')
const group = () => document.querySelector('.explored-group')
const toggle = () =>
  act(() => group().querySelector('.tool-row-header').click())
const tick = ms =>
  act(() => {
    vi.advanceTimersByTime(ms)
  })
const send = data => store.getState()._handleSSE(null, data)
const system = (subtype, extra) => send({ type: 'system', subtype, ...extra })
const phase = state => system('turn_state', { state })

function start(id) {
  act(() => {
    phase('tool-input')
    system('tool_input_start', { name: 'browser_click', tool_use_id: id })
  })
  expect(statuses()).toHaveLength(0) // even before the tool batch is committed
  tick(80)
  act(() => {
    phase('tool-use')
    send({
      type: 'tool_call',
      name: 'browser_click',
      tool_use_id: id,
      args: {},
    })
  })
}

function finish(id) {
  act(() => {
    send({ type: 'tool_result', tool_use_id: id, result: 'ok' })
    phase('thinking')
    system('thinking')
  })
}

beforeEach(() => {
  vi.useFakeTimers()
  const { window } = parseHTML(
    '<html><body><div id="root"></div></body></html>',
  )
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('requestAnimationFrame', fn => setTimeout(fn, 16))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  store.setState(
    {
      ...initial,
      currentSessionId: 'session',
      activeTurnId: 'turn',
      isStreaming: true,
      turnState: 'dispatching',
      bubbleOrder: ['user'],
      bubblesById: { user: { id: 'user', kind: 'user', content: 'Browse' } },
    },
    true,
  )
  root = createRoot(document.querySelector('#root'))
  act(() => root.render(createElement(ChatView)))
})

afterEach(() => {
  act(() => root.unmount())
  // The store's batched tool updaters outlive a mounted ChatView.
  store.getState()._flushStreamBatch()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shows the initial wait immediately, not a slot for each step', () => {
  expect(statuses()[0].textContent).toBe('Planning next moves')
  start('a')
  finish('a')
  tick(300)
  act(() => {
    system('step_start', { step: 2 })
    phase('requesting')
  })
  tick(199)
  expect(statuses()).toHaveLength(0)
  expect(document.querySelectorAll('.msg-slot')).toHaveLength(2)
  tick(1)
  expect(statuses()).toHaveLength(1)
  start('b')
  finish('b')
  tick(499)
  expect(statuses()).toHaveLength(0)
  start('c')
  tick(500)
  expect(statuses()).toHaveLength(0)
})

it('preserves the group and shows only one wait as disclosure changes', () => {
  start('a')
  finish('a')
  start('b')
  finish('b')
  const node = group()
  tick(500)
  expect(statuses()).toHaveLength(1)
  expect(node.contains(statuses()[0])).toBe(false)
  toggle()
  expect(statuses()).toHaveLength(1)
  expect(node.querySelector('.explored-group-body').lastElementChild).toBe(
    statuses()[0],
  )
  start('c')
  expect(group()).toBe(node)
  expect(node.querySelectorAll('.explored-group-step')).toHaveLength(3)
  expect(node.textContent).toContain('3 browser actions')
  finish('c')
  tick(200)
  toggle()
  tick(300)
  expect(statuses()).toHaveLength(1)
  expect(node.contains(statuses()[0])).toBe(false)
  start('d')
  expect(group()).toBe(node)
  expect(node.querySelector('.explored-group-body')).toBeNull()
})

it('lets parallel tools, retry, authorization and real output own progress', () => {
  start('a')
  start('b')
  finish('b')
  tick(600)
  expect(statuses()).toHaveLength(0)
  finish('a')
  act(() => {
    phase('requesting')
    system('notice', {
      notice: { kind: 'retry', delay_ms: 3000, attempt: 1, max_attempts: 3 },
    })
  })
  expect(statuses()).toHaveLength(1)
  expect(statuses()[0].textContent).toContain('retrying in 3s')
  act(() => store.setState({ isAwaitingInteraction: true }))
  tick(600)
  expect(statuses()).toHaveLength(0)
  act(() => {
    store.setState({ isAwaitingInteraction: false, notice: null })
    phase('thinking')
    system('reasoning_start')
  })
  tick(600)
  expect(statuses()).toHaveLength(0)
  act(() => {
    system('reasoning_end')
    phase('responding')
    send({ type: 'stream_event', delta: { kind: 'text', text: 'Ready' } })
  })
  tick(600)
  expect(document.body.textContent).toContain('Ready')
  expect(statuses()).toHaveLength(0)
})

it.each([
  ['stop', () => system('interrupted')],
  [
    'completion',
    () => send({ type: 'result', subtype: 'success', reason: 'done' }),
  ],
  [
    'session switch',
    () => store.setState({ currentSessionId: 'other', isStreaming: false }),
  ],
])('cancels a pending wait on %s', (_, end) => {
  start('a')
  finish('a')
  tick(400)
  act(end)
  tick(600)
  expect(statuses()).toHaveLength(0)
})
