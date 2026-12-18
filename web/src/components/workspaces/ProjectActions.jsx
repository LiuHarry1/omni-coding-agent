import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  openFolderLabel,
  openProjectFolder,
} from '../../lib/project-folders.js'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import ModalShell from '../extensions/ModalShell.jsx'
import ProjectMenu from './ProjectMenu.jsx'

function RenameProject({ project, onClose }) {
  const renameCloud = useCloudWorkspaceStore(s => s.rename)
  const [name, setName] = useState(project.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef(null)
  const next = name.trim()
  const unchanged = !next || next === project.name

  async function submit(event) {
    event.preventDefault()
    if (busy || unchanged) return
    setBusy(true)
    try {
      if (project.handle) {
        project.setPreferences({
          alias: next === project.originalName ? '' : next,
        })
      } else {
        await renameCloud(project.id, next)
      }
      onClose()
    } catch (err) {
      setError(err?.message || 'Could not rename this project')
      setBusy(false)
    }
  }

  return (
    <ModalShell
      open
      size='small'
      title='Rename project'
      initialFocusRef={input}
      subtitle={
        project.handle
          ? 'Only the display name changes. The folder stays in place.'
          : undefined
      }
      onClose={busy ? undefined : onClose}
      shouldCloseOnBackdrop={!busy}
    >
      <form className='extensions-form' onSubmit={submit}>
        <label className='extensions-field'>
          <span>Project name</span>
          <input
            ref={input}
            value={name}
            maxLength={80}
            disabled={busy}
            onFocus={event => event.target.select?.()}
            onChange={event => setName(event.target.value)}
          />
        </label>
        {error && (
          <div
            className='extensions-alert extensions-alert--error'
            role='alert'
          >
            {error}
          </div>
        )}
        <div className='extensions-form__actions'>
          <button
            type='button'
            className='extensions-button'
            disabled={busy}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type='submit'
            className='extensions-button extensions-button--primary'
            disabled={busy || unchanged}
          >
            {busy ? 'Saving…' : 'Save name'}
          </button>
        </div>
      </form>
    </ModalShell>
  )
}

export default function ProjectActions({ project, children, locked = false }) {
  const [renaming, setRenaming] = useState(false)
  const [error, setError] = useState('')
  const path = project.handle?.cwd ?? project.cwd
  const { pinned, hidden, setPreferences } = project

  return (
    <>
      <ProjectMenu
        label={`Actions for ${project.name}`}
        className='icon-btn project-actions'
      >
        <button
          type='button'
          role='menuitem'
          onClick={() => setPreferences({ pinned: !pinned, hidden: false })}
        >
          {pinned ? 'Unpin project' : 'Pin project'}
        </button>
        {!locked && (
          <button
            type='button'
            role='menuitem'
            onClick={() => setRenaming(true)}
          >
            Rename project
          </button>
        )}
        {!locked && project.kind === 'local' && openFolderLabel && (
          <button
            type='button'
            role='menuitem'
            disabled={project.unavailable}
            onClick={async () => {
              try {
                await openProjectFolder(path)
              } catch {
                setError('Could not open this folder.')
              }
            }}
          >
            {openFolderLabel}
          </button>
        )}
        {path && (
          <button
            type='button'
            role='menuitem'
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(path)
              } catch {
                setError(`Copy this path manually: ${path}`)
              }
            }}
          >
            Copy path
          </button>
        )}
        <button
          type='button'
          role='menuitem'
          title='Files and conversations are preserved.'
          onClick={() => setPreferences({ hidden: !hidden, pinned: false })}
        >
          {hidden ? 'Show in sidebar' : 'Remove from sidebar'}
        </button>
        {children}
      </ProjectMenu>
      {renaming &&
        createPortal(
          <RenameProject
            project={project}
            onClose={() => setRenaming(false)}
          />,
          document.body,
        )}
      {error &&
        createPortal(
          <ModalShell
            open
            size='small'
            title='Project action failed'
            onClose={() => setError('')}
          >
            <p className='workspace-manager-row__error' role='alert'>
              {error}
            </p>
          </ModalShell>,
          document.body,
        )}
    </>
  )
}
