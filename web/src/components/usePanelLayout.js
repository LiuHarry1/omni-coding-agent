import { useEffect, useLayoutEffect, useState } from 'react'
import { useWorkspaceIdeStore } from '../stores/workspace-ide-store.js'
import { panelLayout } from '../lib/panel-layout.js'

export function usePanelLayout({ accountOpen }) {
  const workspace = useWorkspaceIdeStore(s => s.open)
  const setOpen = useWorkspaceIdeStore(s => s.setOpen)
  const editing = useWorkspaceIdeStore(
    s => s.openFiles.length > 0 || s.openDiffs.length > 0,
  )
  const [width, setWidth] = useState(() => globalThis.innerWidth || 1280)
  // Opening the sidebar applies to this page only, never the next launch.
  const [sidebar, setSidebar] = useState(false)
  const [overlay, setOverlay] = useState(false)
  const layout = panelLayout(width, { sidebar, workspace, editing })
  const leftDrawer = !layout.sidebarFits && overlay && !layout.workspaceDrawer
  const drawer = leftDrawer
    ? 'session'
    : layout.workspaceDrawer
      ? 'workspace'
      : null

  useEffect(() => {
    const resize = () => setWidth(window.innerWidth)
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  useLayoutEffect(() => {
    if (layout.sidebarFits || layout.workspaceDrawer) setOverlay(false)
  }, [layout.sidebarFits, layout.workspaceDrawer])

  const dismissWorkspace = layout.workspaceDrawer && accountOpen
  useLayoutEffect(() => {
    if (!drawer) return
    // A resize can turn a docked IDE into a drawer over an open account menu.
    if (dismissWorkspace) {
      setOpen(false)
      return
    }
    const panel = document.getElementById(`${drawer}-panel`)
    const trigger = document.getElementById(`${drawer}-toggle`)
    const behind = document.querySelectorAll(
      drawer === 'session' ? '.main-panel, #workspace-panel' : '.main-panel',
    )
    behind.forEach(element => {
      element.inert = true
    })
    panel?.focus({ preventScroll: true })
    const close = event => {
      if (
        event.defaultPrevented ||
        event.key !== 'Escape' ||
        document.querySelector(
          '[aria-modal="true"], .account-dropdown, .workspace-quick-switcher',
        )
      )
        return
      if (drawer === 'session') setOverlay(false)
      else setOpen(false)
    }
    document.addEventListener('keydown', close)
    return () => {
      behind.forEach(element => {
        element.inert = false
      })
      document.removeEventListener('keydown', close)
      if (
        panel?.contains(document.activeElement) ||
        document.activeElement === document.body
      ) {
        trigger?.focus({ preventScroll: true })
      }
    }
  }, [drawer, dismissWorkspace, setOpen])

  function openSessions() {
    if (layout.workspaceDrawer) setOpen(false)
    const fits = layout.workspaceDrawer
      ? panelLayout(width, { sidebar: true, workspace: false, editing })
          .sidebarFits
      : layout.sidebarFits
    if (fits) setSidebar(true)
    else setOverlay(true)
  }

  function toggleSessions() {
    if (layout.docked) setSidebar(false)
    else if (leftDrawer) setOverlay(false)
    else openSessions()
  }

  return {
    ...layout,
    drawer,
    workspace,
    visible: layout.docked || leftDrawer,
    toggleSessions,
    openSessions,
    closeSessions: () => setOverlay(false),
    toggleWorkspace: () => {
      setOverlay(false)
      setOpen(!workspace)
    },
  }
}
