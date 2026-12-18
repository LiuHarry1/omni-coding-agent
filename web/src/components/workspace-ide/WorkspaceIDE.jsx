import { useEffect, useRef, useState } from 'react'
import { useWorkspaceIdeStore } from '../../stores/workspace-ide-store.js'
import FileTree from './FileTree.jsx'
import EditorTabs from './EditorTabs.jsx'
import EditorView from './EditorView.jsx'
import ResizeHandle from './ResizeHandle.jsx'
import ViewSwitcher from './ViewSwitcher.jsx'
import ChangesPanel from './ChangesPanel.jsx'
import { NewFileIcon, NewFolderIcon, UploadIcon } from './icons.jsx'

function FileActions({ workspace }) {
  const refreshTree = useWorkspaceIdeStore(s => s.refreshTree)
  const collapseAll = useWorkspaceIdeStore(s => s.collapseAll)
  const showHiddenFiles = useWorkspaceIdeStore(s => s.showHiddenFiles)
  const toggleShowHiddenFiles = useWorkspaceIdeStore(
    s => s.toggleShowHiddenFiles,
  )
  const beginCreate = useWorkspaceIdeStore(s => s.beginCreate)
  const uploadToDir = useWorkspaceIdeStore(s => s.uploadToDir)
  const uploadInputRef = useRef(null)
  const menuRef = useRef(null)
  const triggerRef = useRef(null)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!expanded) return
    const outside = event => {
      if (!menuRef.current?.contains(event.target)) setExpanded(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [expanded])

  return (
    <>
      <button
        className='icon-btn'
        onClick={refreshTree}
        title='Refresh tree'
        aria-label='Refresh tree'
      >
        <svg
          width='15'
          height='15'
          viewBox='0 0 24 24'
          fill='none'
          stroke='currentColor'
          strokeWidth='2'
          strokeLinecap='round'
          strokeLinejoin='round'
          aria-hidden='true'
        >
          <polyline points='23 4 23 10 17 10' />
          <polyline points='1 20 1 14 7 14' />
          <path d='M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15' />
        </svg>
      </button>
      <div
        className='workspace-more'
        ref={menuRef}
        onKeyDown={event => {
          if (expanded && event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            setExpanded(false)
            triggerRef.current?.focus()
          }
        }}
      >
        <button
          ref={triggerRef}
          className='icon-btn'
          title='More file actions'
          aria-label='More file actions'
          aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}
        >
          <svg
            width='16'
            height='16'
            viewBox='0 0 24 24'
            fill='currentColor'
            aria-hidden='true'
          >
            <circle cx='5' cy='12' r='1.8' />
            <circle cx='12' cy='12' r='1.8' />
            <circle cx='19' cy='12' r='1.8' />
          </svg>
        </button>
        {expanded && (
          <div
            className='workspace-file-menu'
            role='group'
            aria-label='File actions'
            onClick={event => {
              if (event.target.closest('button')) setExpanded(false)
            }}
          >
            <button
              disabled={!workspace}
              onClick={() => beginCreate(workspace, 'file')}
            >
              <NewFileIcon size={15} /> New file
            </button>
            <button
              disabled={!workspace}
              onClick={() => beginCreate(workspace, 'folder')}
            >
              <NewFolderIcon size={15} /> New folder
            </button>
            <button
              disabled={!workspace}
              onClick={() => uploadInputRef.current?.click()}
            >
              <UploadIcon size={15} /> Upload files
            </button>
            <button onClick={toggleShowHiddenFiles}>
              <svg
                width='15'
                height='15'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='1.8'
                aria-hidden='true'
              >
                <path d='M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' />
                <circle cx='12' cy='12' r='3' />
              </svg>
              {showHiddenFiles ? 'Hide hidden files' : 'Show hidden files'}
            </button>
            <button onClick={collapseAll}>
              <svg
                width='15'
                height='15'
                viewBox='0 0 24 24'
                fill='none'
                stroke='currentColor'
                strokeWidth='1.8'
                strokeLinecap='round'
                strokeLinejoin='round'
                aria-hidden='true'
              >
                <path d='M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7' />
              </svg>
              Collapse all
            </button>
          </div>
        )}
      </div>
      <input
        ref={uploadInputRef}
        type='file'
        multiple
        hidden
        onChange={event => {
          if (workspace && event.target.files?.length)
            uploadToDir(workspace, event.target.files)
          event.target.value = ''
        }}
      />
    </>
  )
}

/**
 * Right-side IDE panel. Header → 2-column body (file tree | editor). When
 * no file is open, the editor column is hidden and the tree fills the
 * whole panel — gives you full width to browse instead of staring at a
 * giant "No file open" placeholder.
 */
export default function WorkspaceIDE({ compact = false, panelToggle }) {
  const open = useWorkspaceIdeStore(s => s.open)
  const width = useWorkspaceIdeStore(s => s.width)
  const setWidth = useWorkspaceIdeStore(s => s.setWidth)
  const treeWidth = useWorkspaceIdeStore(s => s.treeWidth)
  const setTreeWidth = useWorkspaceIdeStore(s => s.setTreeWidth)
  const setOpen = useWorkspaceIdeStore(s => s.setOpen)
  const hasOpenFiles = useWorkspaceIdeStore(
    s => s.openFiles.length > 0 || s.openDiffs.length > 0,
  )
  const workspace = useWorkspaceIdeStore(s => s.rootPath)
  const activeView = useWorkspaceIdeStore(s => s.activeView)
  const panelRef = useRef(null)
  const treeRef = useRef(null)

  if (!open) return null

  const resizePanel = size => {
    const limit = parseFloat(
      getComputedStyle(panelRef.current).getPropertyValue('--workspace-limit'),
    )
    const resize = hasOpenFiles ? setWidth : setTreeWidth
    resize(size, Number.isFinite(limit) ? limit : undefined)
  }

  return (
    <aside
      ref={panelRef}
      id='workspace-panel'
      tabIndex={-1}
      className='workspace-ide'
      aria-label='Workspace'
      style={{ width: hasOpenFiles ? width : Math.max(248, treeWidth) }}
    >
      <div className='workspace-ide-header'>
        {!compact && <h2 className='workspace-ide-title'>Workspace</h2>}
        {compact && <ViewSwitcher compact />}
        <div className='workspace-ide-actions'>
          {activeView === 'explorer' && <FileActions workspace={workspace} />}
          {panelToggle ?? (
            <button
              className='icon-btn'
              onClick={() => setOpen(false)}
              title='Close workspace'
              aria-label='Close workspace'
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
              >
                <line x1='18' y1='6' x2='6' y2='18' />
                <line x1='6' y1='6' x2='18' y2='18' />
              </svg>
            </button>
          )}
        </div>
        {!compact && <ViewSwitcher />}
      </div>

      <div className={`workspace-ide-body ${hasOpenFiles ? '' : 'tree-only'}`}>
        <div
          ref={treeRef}
          className='workspace-ide-side'
          style={hasOpenFiles ? { width: treeWidth } : undefined}
        >
          <div className='workspace-ide-tree'>
            {activeView === 'explorer' ? (
              <FileTree rootPath={workspace} />
            ) : (
              <ChangesPanel />
            )}
          </div>
        </div>

        {hasOpenFiles && (
          <>
            <ResizeHandle
              className='workspace-ide-split-resize'
              targetRef={treeRef}
              onResize={size =>
                setTreeWidth(size, panelRef.current.clientWidth)
              }
            />
            <div className='workspace-ide-editor'>
              <EditorTabs />
              <EditorView />
            </div>
          </>
        )}
      </div>

      <ResizeHandle
        key={hasOpenFiles ? 'editor' : 'tree'}
        targetRef={panelRef}
        edge='left'
        onResize={resizePanel}
      />
    </aside>
  )
}
