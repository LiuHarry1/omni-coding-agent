const minSidebarWidth = 240
const preferredSidebarWidth = 272
const chatWidth = 480

// The user's preference is independent of the space temporarily taken by a file.
export function panelLayout(width, { sidebar, workspace, editing }) {
  const minimum = workspace ? (editing ? 360 : 248) : 0
  const workspaceDrawer =
    workspace && width < Math.max(800, chatWidth + minimum)
  const available = width - chatWidth - minimum
  const sidebarFits = width >= 800 && available >= minSidebarWidth
  const docked = sidebar && sidebarFits
  const left = docked ? Math.min(preferredSidebarWidth, available) : 0
  return {
    docked,
    sidebarFits,
    workspaceDrawer,
    style: {
      '--sidebar-width': `${left}px`,
      '--workspace-limit': `${workspaceDrawer ? width - 32 : width - left - chatWidth}px`,
    },
  }
}
