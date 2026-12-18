import React, { act, createElement, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// Use the web workspace's React instead of the hoisted copy used by Zustand.
vi.mock('zustand', async () => {
  const { createStore } = await import('zustand/vanilla')
  return {
    create: init => {
      const api = createStore(init)
      function useStore(select) {
        return useSyncExternalStore(api.subscribe, () => select(api.getState()))
      }
      return Object.assign(useStore, api)
    },
  }
})

vi.mock('./FileTree.jsx', () => ({ default: () => null }))
vi.mock('./ChangesPanel.jsx', () => ({ default: () => null }))
vi.mock('./EditorTabs.jsx', () => ({ default: () => null }))
vi.mock('./EditorView.jsx', () => ({ default: () => null }))

let store
let root
let frame

beforeEach(async () => {
  const { window } = parseHTML('<html><body><main></main></body></html>')
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('innerWidth', 1200)
  vi.stubGlobal('React', React)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
  vi.stubGlobal('getComputedStyle', () => ({
    getPropertyValue: name => (name === '--workspace-limit' ? '620px' : ''),
  }))
  vi.stubGlobal('requestAnimationFrame', callback => {
    frame = callback
    return 1
  })
  vi.stubGlobal('cancelAnimationFrame', () => {
    frame = null
  })
  const { useWorkspaceIdeStore } =
    await import('../../stores/workspace-ide-store.js')
  const { default: WorkspaceIDE } = await import('./WorkspaceIDE.jsx')
  store = useWorkspaceIdeStore
  store.setState({ ...store.getInitialState(), open: true, width: 900 })
  root = createRoot(document.querySelector('main'))
  act(() => root.render(createElement(WorkspaceIDE)))
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
})

function mouse(target, type, clientX = 0) {
  const event = new window.Event(type, { bubbles: true })
  Object.assign(event, { clientX, button: 0 })
  act(() => {
    target.dispatchEvent(event)
  })
}

it('exposes the focus target and switches views without dropping the close button', () => {
  const panel = document.querySelector('#workspace-panel')
  expect(panel.getAttribute('tabindex')).toBe('-1')
  expect(panel.querySelector('.workspace-ide-title').textContent).toBe(
    'Workspace',
  )
  const tabs = panel.querySelectorAll('[role="tab"]')
  expect(Array.from(tabs, tab => tab.textContent)).toEqual(['Files', 'Changes'])
  mouse(tabs[1], 'click')
  expect(store.getState().activeView).toBe('changes')
  expect(panel.querySelector('.workspace-more')).toBeNull()
  mouse(panel.querySelector('[title="Close workspace"]'), 'click')
  expect(document.querySelector('#workspace-panel')).toBeNull()
})

it('keeps file operations accessible from the compact title bar', () => {
  const beginCreate = vi.fn()
  act(() => store.setState({ rootPath: '/repo', beginCreate }))
  const trigger = document.querySelector('[aria-label="More file actions"]')
  mouse(trigger, 'click')
  const menu = document.querySelector('.workspace-file-menu')
  const items = [...menu.querySelectorAll('button')]
  expect(items.map(item => item.textContent.trim())).toEqual([
    'New file',
    'New folder',
    'Upload files',
    'Show hidden files',
    'Collapse all',
  ])
  mouse(items[1], 'click')
  expect(beginCreate).toHaveBeenCalledWith('/repo', 'folder')
  expect(trigger.getAttribute('aria-expanded')).toBe('false')
  mouse(trigger, 'click')
  mouse(document.body, 'pointerdown')
  expect(document.querySelector('.workspace-file-menu')).toBeNull()
})

it('grows the tree-only panel to the left and flushes a quick drag before reset', () => {
  act(() => store.setState({ treeWidth: 120 }))
  const panel = document.querySelector('#workspace-panel')
  const handle = panel.querySelector('.workspace-ide-resize')
  expect(panel.style.width).toBe('248px')
  panel.getBoundingClientRect = () => ({ width: 248 })
  mouse(handle, 'mousedown', 1020)
  mouse(window, 'mousemove', 980)
  mouse(window, 'mouseup', 980)
  expect(store.getState()).toMatchObject({ treeWidth: 288, width: 900 })
  expect(frame).toBeNull()
  mouse(handle, 'dblclick')
  expect(store.getState().treeWidth).toBe(260)
})

it('rebases the outer drag at the dock limit and the split drag at the visible tree', () => {
  act(() => store.setState({ openFiles: ['/a.js'], treeWidth: 560 }))
  const panel = document.querySelector('#workspace-panel')
  panel.getBoundingClientRect = () => ({ width: 620 })
  const outer = panel.querySelector('.workspace-ide-resize')
  mouse(outer, 'mousedown', 850)
  mouse(window, 'mousemove', 640)
  act(() => frame())
  expect(store.getState().width).toBe(620)
  mouse(window, 'mousemove', 660)
  mouse(window, 'mouseup', 660)
  expect(store.getState().width).toBe(600)

  Object.defineProperty(panel, 'clientWidth', { value: 599 })
  const tree = panel.querySelector('.workspace-ide-side')
  tree.getBoundingClientRect = () => ({ width: 287 })
  const split = panel.querySelector('.workspace-ide-split-resize')
  mouse(split, 'mousedown', 1150)
  mouse(window, 'mousemove', 1100)
  mouse(window, 'mouseup', 1100)
  expect(store.getState()).toMatchObject({ treeWidth: 237, width: 600 })
  mouse(split, 'dblclick')
  expect(store.getState().treeWidth).toBe(260)
  mouse(outer, 'dblclick')
  expect(store.getState().width).toBe(620)
})

it('cancels a pending drag and releases the cursor when the workspace closes', () => {
  mouse(document.querySelector('.workspace-ide-resize'), 'mousedown', 850)
  mouse(window, 'mousemove', 840)
  act(() => store.getState().setOpen(false))
  expect(document.body.classList.contains('is-resizing-ide')).toBe(false)
  expect(frame).toBeNull()
  mouse(window, 'mousemove', 820)
  expect(frame).toBeNull()
})
