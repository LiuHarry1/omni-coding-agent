import React, { act, createElement } from 'react'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildFlatElements } from '../lib/bubbles/flat-elements.js'
import { saveGeneratedImage } from '../lib/save-generated-image.js'
import {
  emptyTranscript,
  messagesToBubbles,
  toolBubbleId,
} from '../lib/bubbles/messages-to-bubbles.js'

vi.mock('../lib/save-generated-image.js', () => ({
  saveGeneratedImage: vi.fn(),
}))

// Bind the hoisted zustand package to the web renderer's copy of React.
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  const { useSyncExternalStore } = await import('react')
  return {
    create: init => {
      const api = createStore(init)
      return Object.assign((selector = s => s) => {
        const read = () => selector(api.getState())
        return useSyncExternalStore(api.subscribe, read, read)
      }, api)
    },
  }
})

vi.stubGlobal('localStorage', { getItem: () => null, removeItem: () => {} })
const { useChatStore: chat } = await import('../stores/chat-store.js')
const { useWorkspaceContextStore } =
  await import('../stores/workspace-context-store.js')
const { BubbleView } = await import('./transcript/BubbleRow.jsx')
const { resolveToolEntry } = await import('./pickToolCard.js')

const image = {
  url: '/sessions/s/uploads/full.png',
  filename: 'train.png',
  thumbnailUrl: '/sessions/s/uploads/small.jpeg',
  model: 'test-model',
  width: 1536,
  height: 1024,
  quality: 'high',
  background: 'transparent',
  description: 'A red train',
  references: ['track.png'],
  usage: { total_tokens: 154 },
}
const part = {
  type: 'tool_call',
  name: 'GenerateImage',
  toolCallId: 'art',
  args: { description: image.description, aspect_ratio: '3:2' },
  result: 'Model-facing summary only',
  toolUseResult: image,
}
const id = toolBubbleId('art')
const history = (overrides = {}) =>
  messagesToBubbles([
    { type: 'assistant', id: 'turn', parts: [{ ...part, ...overrides }] },
  ]).bubblesById[id]

let root, token
const tokenFor = sub => `x.${btoa(JSON.stringify({ sub }))}.x`
const render = async (bubble = history()) => {
  await act(async () => root.render(createElement(BubbleView, { bubble })))
}
const find = selector => document.querySelector(selector)
const click = async label => {
  const button = [...document.querySelectorAll('button')].find(
    b => b.textContent === label,
  )
  expect(button, label).toBeDefined()
  await act(async () => button.click())
}
const menuLabels = () =>
  [...document.querySelectorAll('[role=menuitem]')].map(b => b.textContent)
const openMenu = async () => {
  await act(async () =>
    find('.generated-image-preview').dispatchEvent(
      new window.Event('contextmenu', { bubbles: true }),
    ),
  )
}
const menuAction = async label => {
  await openMenu()
  await click(label)
}

beforeEach(async () => {
  const { window } = parseHTML('<html><body><main></main></body></html>')
  token = tokenFor('alice')
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  Object.assign(window, { innerWidth: 1024, innerHeight: 768 })
  window.HTMLElement.prototype.getBoundingClientRect = () => ({
    left: 0,
    top: 0,
    width: 0,
    height: 0,
  })
  vi.stubGlobal('__APP_CONFIG__', { authEnabled: true, apiBase: '/code' })
  vi.stubGlobal('localStorage', {
    getItem: key => (key === 'coding_agent_auth_token' ? token : null),
    removeItem: () => {},
    setItem: () => {},
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(new Blob(['png'], { type: 'image/png' }))),
  )
  let seq = 0
  vi.spyOn(URL, 'createObjectURL').mockImplementation(
    () => `blob:mock-${++seq}`,
  )
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  chat.setState({
    ...emptyTranscript(),
    currentSessionId: 's',
    activeTurnId: 'turn',
    sessionLoading: false,
    isStreaming: false,
    sessionReadOnly: false,
    restoredDraft: null,
    sendMessage: vi.fn(),
    queueMessage: vi.fn(),
    stopStreaming: vi.fn(),
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('renders live progress as a tool row and switches to authenticated pixels on tool_result', async () => {
  expect(resolveToolEntry(part)).toMatchObject({
    chrome: 'line',
    exploreGroupable: false,
  })
  chat.setState({ isStreaming: true })
  const emit = data => {
    chat.getState()._handleSSE(null, { tool_use_id: 'art', ...data })
    chat.getState()._flushStreamBatch()
  }
  emit({ type: 'tool_call', name: part.name, args: part.args })
  emit({
    type: 'tool_progress',
    tool_name: part.name,
    output: 'test-model · 1536x1024 · high',
  })
  await render(chat.getState().bubblesById[id])
  expect(find('main').textContent).toContain('Generating image')
  expect(find('main').textContent).toContain('test-model · 1536x1024 · high')
  expect(find('.tool-row-title').getAttribute('title')).toBe(image.description)
  expect(find('button')).toBeNull()
  expect(fetch).not.toHaveBeenCalled()
  emit({ type: 'tool_result', result: part.result, tool_use_result: image })
  await render(chat.getState().bubblesById[id])
  expect(find('main').textContent).toContain('Generated image')
  expect(find('.tool-row-title').textContent).toBe(image.filename)
  expect(find('img').getAttribute('src')).toBe('blob:mock-1')
  expect(fetch).toHaveBeenCalledExactlyOnceWith(
    `/code${image.thumbnailUrl}`,
    expect.objectContaining({
      headers: { Authorization: `Bearer ${token}` },
    }),
  )
})

it('keeps multiple history images visible and ordered between collapsed work groups', async () => {
  const work = toolCallId => ({ type: 'tool_call', toolCallId, name: 'Bash' })
  const { bubbleOrder, bubblesById } = messagesToBubbles([
    {
      type: 'assistant',
      id: 'turn',
      parts: [
        work('a'),
        work('b'),
        part,
        work('c'),
        work('d'),
        { ...part, toolCallId: 'more' },
        { type: 'text', content: 'Done' },
      ],
    },
  ])
  const rows = buildFlatElements(bubbleOrder, bubblesById)
  expect(rows.map(row => row.bubbleId || row.type)).toEqual([
    'work_group',
    id,
    'work_group',
    toolBubbleId('more'),
    bubbleOrder.at(-1),
  ])
  expect(new Set(rows.map(row => row.id)).size).toBe(rows.length)
  await render(bubblesById[id])
  expect(find('img').alt).toBe(image.description)
  expect(find('main').textContent).not.toContain(part.result)
  expect(find('details')).toBeNull()
  await act(async () => find('.tool-row-header').click())
  expect(find('img')).toBeNull()
  await render(history({ toolUseResult: { ...image, projectPath: 'a/b.png' } }))
  expect(find('.tool-row-title').textContent).toBe('a/b.png')
})

it('keeps image actions in a context menu and adds the image to the draft without sending', async () => {
  await render()
  expect(find('.tool-row-header').textContent).not.toContain('Download')
  await openMenu()
  expect(menuLabels()).toEqual([
    'Add to chat',
    'Copy Image',
    'Download',
    'Save to project',
  ])
  await click('Add to chat')
  expect(find('[role=menu]')).toBeNull()
  expect(chat.getState().restoredDraft.parts).toEqual([
    { type: 'image', url: image.url },
  ])
  expect(chat.getState().sendMessage).not.toHaveBeenCalled()
  expect(chat.getState().queueMessage).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledOnce()
})

it('saves directly to the bound project and shows the project-relative path or error', async () => {
  useWorkspaceContextStore.setState({ handle: { cwd: '/app' } })
  saveGeneratedImage.mockResolvedValueOnce('/app/train-1.png')
  await render()
  await menuAction('Save to project')
  expect(saveGeneratedImage).toHaveBeenCalledWith(
    expect.objectContaining({ url: image.url, filename: image.filename }),
    's',
    expect.any(AbortSignal),
  )
  expect(find('[role=status]').textContent).toBe('Saved to train-1.png')
  saveGeneratedImage.mockRejectedValueOnce(new Error('Project changed'))
  await menuAction('Save to project')
  expect(find('[role=status]').textContent).toContain('Project changed')
  expect(chat.getState().restoredDraft).toBeNull()
  expect(chat.getState().sendMessage).not.toHaveBeenCalled()
})

it('fetches the original only on demand, releasing both URLs on dismissal and navigation', async () => {
  window.HTMLElement.prototype.showModal = vi.fn()
  window.HTMLElement.prototype.close = vi.fn()
  await render()
  await act(async () => find('.generated-image-preview').click())
  expect(find('dialog img').getAttribute('src')).toBe('blob:mock-2')
  expect(fetch.mock.calls[1][0]).toBe(`/code${image.url}`)
  await click('100%')
  expect(find('dialog [aria-pressed=true]')).not.toBeNull()
  await click('Close')
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-2')
  await act(async () => chat.setState({ currentSessionId: 'other' }))
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-1')
  expect(find('img')).toBeNull()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('copies and downloads authenticated original PNG bytes, not the thumbnail', async () => {
  const write = vi.fn(async ([item]) => {
    await item.png
  })
  vi.stubGlobal('navigator', { clipboard: { write } })
  vi.stubGlobal(
    'ClipboardItem',
    class {
      constructor(data) {
        this.png = data['image/png']
      }
    },
  )
  const download = vi
    .spyOn(window.HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {})
  await render()
  await menuAction('Copy Image')
  expect(write).toHaveBeenCalledOnce()
  expect((await write.mock.calls[0][0][0].png).type).toBe('image/png')
  await menuAction('Download')
  expect(download.mock.instances[0].download).toBe(image.filename)
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-2')
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    `/code${image.thumbnailUrl}`,
    `/code${image.url}`,
    `/code${image.url}`,
  ])
})

it('aborts pending images and hides old actions when a different account signs in', async () => {
  let resolve
  fetch.mockImplementationOnce(
    () =>
      new Promise(done => {
        resolve = done
      }),
  )
  await render()
  token = tokenFor('bob')
  await act(async () => window.dispatchEvent(new window.Event('storage')))
  expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)
  await act(async () => resolve(new Response('old')))
  expect(URL.createObjectURL).not.toHaveBeenCalled()
  expect(find('button')).toBeNull()
})

it('keeps original actions available after a missing preview and never retries generation', async () => {
  fetch.mockResolvedValueOnce(new Response(null, { status: 404 }))
  await render()
  expect(find('main').textContent).toContain('Preview unavailable')
  await menuAction('Download')
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    `/code${image.thumbnailUrl}`,
    `/code${image.url}`,
  ])
  expect(chat.getState().sendMessage).not.toHaveBeenCalled()
  expect(chat.getState().queueMessage).not.toHaveBeenCalled()
})

it('does not fetch untrusted paths or surface actions after an interruption or in read-only mode', async () => {
  for (const url of [
    'https://example.com/a.png',
    '/sessions/z/uploads/a.png',
    '/sessions/s/uploads/../a.png',
  ]) {
    await render(history({ toolUseResult: { ...image, url } }))
    expect(find('img')).toBeNull()
  }
  await render(history({ isError: true, result: 'Interrupted by user' }))
  expect(find('main').textContent).toContain('Interrupted by user')
  expect(fetch).not.toHaveBeenCalled()
  await act(async () => chat.setState({ sessionReadOnly: true }))
  await render()
  expect(find('img')).not.toBeNull()
  await openMenu()
  expect(menuLabels()).toEqual(['Copy Image', 'Download'])
})
