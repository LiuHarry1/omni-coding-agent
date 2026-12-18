const sidebarWidth = 240
const chatWidth = 480

// The user's preference is independent of the space temporarily taken by a file.
export function panelLayout(width, { sidebar, workspace, editing }) {
  const minimum = workspace ? (editing ? 360 : 248) : 0
  const workspaceDrawer =
    workspace && width < Math.max(800, chatWidth + minimum)
  const sidebarFits = width >= Math.max(800, sidebarWidth + chatWidth + minimum)
  const docked = sidebar && sidebarFits
  const left = docked ? sidebarWidth : 0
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
