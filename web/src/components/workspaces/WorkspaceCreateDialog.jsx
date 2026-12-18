import { useCallback, useEffect, useRef, useState } from 'react'
import { cloudWorkspacesApi } from '../../lib/api/cloud-workspaces.js'
import { workspaceApi } from '../../lib/api/workspace.js'
import { isDesktop, pickWorkspaceDir } from '../../lib/desktop.js'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import { useWorkspaceContextStore } from '../../stores/workspace-context-store.js'
import EnvironmentPicker from '../EnvironmentPicker.jsx'
import ModalShell from '../extensions/ModalShell.jsx'

function joinDirectory(dir, name) {
  const separator =
    String(dir).includes('\\') && !String(dir).includes('/') ? '\\' : '/'
  return `${String(dir).replace(/[\\/]$/, '')}${separator}${name}`
}

function CloudCreateForm({
  methodId,
  onCancel,
  onCreated,
  busy,
  setBusy,
  inputRef,
}) {
  const create = useCloudWorkspaceStore(state => state.create)
  const [repoUrl, setRepoUrl] = useState('')
  const [ref, setRef] = useState('')
  const [name, setName] = useState('')
  const [gitToken, setGitToken] = useState('')
  const [access, setAccess] = useState(null)
  const [probedUrl, setProbedUrl] = useState('')
  const [probing, setProbing] = useState(false)
  const [error, setError] = useState(null)
  const urlRef = useRef('')
  const cloning = methodId === 'clone'
  const needsToken = cloning && access === 'auth-required'
  const canCreate =
    !busy &&
    !probing &&
    (!cloning ||
      (repoUrl.trim() &&
        access !== 'not-found' &&
        (!needsToken || gitToken.trim())))

  useEffect(() => {
    return () => {
      // A probe finishing after Cancel must not continue into create().
      urlRef.current = ''
    }
  }, [])

  const clearProbe = value => {
    urlRef.current = value.trim()
    setRepoUrl(value)
    setAccess(null)
    setProbedUrl('')
    setGitToken('')
    setError(null)
    setProbing(false)
  }

  const runProbe = async raw => {
    const trimmed = raw.trim()
    if (!trimmed) return null
    urlRef.current = trimmed
    setProbing(true)
    setError(null)
    try {
      const { access: next } = await cloudWorkspacesApi.probeRepo(trimmed)
      if (urlRef.current !== trimmed) return null
      setProbedUrl(trimmed)
      setAccess(next)
      if (next === 'not-found') setError('仓库不存在')
      return next
    } catch (err) {
      if (urlRef.current !== trimmed) return null
      setAccess(null)
      setProbedUrl('')
      setError(err?.message || 'Could not check this repository')
      return null
    } finally {
      if (urlRef.current === trimmed) setProbing(false)
    }
  }

  const submit = async event => {
    event.preventDefault()
    if (busy || probing) return
    setError(null)
    let nextAccess = access
    if (cloning) {
      const trimmed = repoUrl.trim()
      if (!trimmed) return
      if (probedUrl !== trimmed) {
        nextAccess = await runProbe(trimmed)
        if (nextAccess !== 'public') return
      }
      if (nextAccess === 'not-found') return
      if (nextAccess === 'auth-required' && !gitToken.trim()) {
        setError('这个仓库需要登录')
        return
      }
      if (!nextAccess) return
    }
    setBusy(true)
    try {
      const input = {
        ...(name.trim() ? { name: name.trim() } : {}),
        ...(cloning
          ? {
              repoUrl: repoUrl.trim(),
              ...(ref.trim() ? { ref: ref.trim() } : {}),
              ...(nextAccess === 'auth-required'
                ? { gitToken: gitToken.trim() }
                : {}),
            }
          : {}),
      }
      const workspace = await create(input, { openWhenReady: true })
      onCreated(workspace)
    } catch (err) {
      setError(err?.message || 'Could not create this project')
      setBusy(false)
    }
  }

  return (
    <form className='workspace-create-form' onSubmit={submit}>
      {cloning && (
        <>
          <label className='extensions-field'>
            <span>Repository URL</span>
            <input
              ref={inputRef}
              value={repoUrl}
              placeholder='https://git.example.com/team/repository.git'
              disabled={busy || probing}
              onChange={event => clearProbe(event.target.value)}
              onBlur={event => {
                if (event.relatedTarget?.type === 'submit') return
                const trimmed = repoUrl.trim()
                if (trimmed && trimmed !== probedUrl) void runProbe(trimmed)
              }}
            />
            <small>
              {needsToken
                ? '这个仓库需要登录'
                : 'HTTP and HTTPS Git repositories are supported. A private repository asks for a token before it is created.'}
            </small>
          </label>
          {needsToken && (
            <label className='extensions-field'>
              <span>Access token</span>
              <input
                type='password'
                autoComplete='off'
                value={gitToken}
                placeholder='Personal access token'
                disabled={busy}
                onChange={event => setGitToken(event.target.value)}
              />
            </label>
          )}
          <details className='workspace-create__advanced'>
            <summary>Branch and project name</summary>
            <div className='workspace-create__advanced-fields'>
              <label className='extensions-field'>
                <span>
                  Branch or tag <em>optional</em>
                </span>
                <input
                  value={ref}
                  placeholder='Default branch'
                  disabled={busy}
                  onChange={event => setRef(event.target.value)}
                />
              </label>
              <label className='extensions-field'>
                <span>
                  Name <em>optional</em>
                </span>
                <input
                  value={name}
                  maxLength={80}
                  placeholder='Repository name'
                  disabled={busy}
                  onChange={event => setName(event.target.value)}
                />
              </label>
            </div>
          </details>
        </>
      )}
      {!cloning && (
        <div className='workspace-create-callout'>
          A blank project starts with an empty Git repository.
        </div>
      )}
      {!cloning && (
        <label className='extensions-field'>
          <span>
            Name <em>optional</em>
          </span>
          <input
            ref={inputRef}
            value={name}
            maxLength={80}
            placeholder='Blank project'
            disabled={busy}
            onChange={event => setName(event.target.value)}
          />
        </label>
      )}
      {error && (
        <div className='extensions-alert extensions-alert--error' role='alert'>
          {error}
        </div>
      )}
      <div className='extensions-form__actions'>
        <button
          type='button'
          className='extensions-button'
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type='submit'
          className='extensions-button extensions-button--primary'
          disabled={!canCreate}
        >
          {probing
            ? 'Checking…'
            : busy
              ? 'Creating…'
              : cloning
                ? 'Clone repository'
                : 'Create project'}
        </button>
      </div>
    </form>
  )
}

function ElectronFolderPicker({ onCancel, onSelect, busy, setBusy }) {
  const [error, setError] = useState(null)
  const started = useRef(false)
  const choose = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const dir = await pickWorkspaceDir()
      if (!dir) return onCancel()
      onSelect(dir)
    } catch (err) {
      setError(err?.message || 'Could not open this folder')
      setBusy(false)
    }
  }, [onCancel, onSelect, setBusy])

  useEffect(() => {
    if (started.current) return
    started.current = true
    void choose()
  }, [choose])

  return (
    <div className='workspace-create-form'>
      <div className='workspace-create-callout'>
        Choose an existing project folder with the system folder picker.
      </div>
      {error && (
        <div className='extensions-alert extensions-alert--error' role='alert'>
          {error}
        </div>
      )}
      <div className='extensions-form__actions'>
        <button
          type='button'
          className='extensions-button'
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type='button'
          className='extensions-button extensions-button--primary'
          disabled={busy}
          onClick={() => void choose()}
        >
          {busy ? 'Opening…' : 'Choose folder…'}
        </button>
      </div>
    </div>
  )
}

function LocalFolderBrowser({
  startDir,
  creatingFolder,
  onCancel,
  onSelect,
  busy,
  setBusy,
  inputRef,
}) {
  const [directory, setDirectory] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [newFolderName, setNewFolderName] = useState('')

  const loadDirectory = useCallback(async dir => {
    setLoading(true)
    setError(null)
    try {
      setDirectory(await workspaceApi.listDir(dir || '.'))
    } catch (err) {
      setError(err?.message || 'Could not browse this directory')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadDirectory(startDir || '.')
  }, [loadDirectory, startDir])

  const submit = async event => {
    event.preventDefault()
    if (loading || busy || !directory) return
    const name = newFolderName.trim()
    if (
      creatingFolder &&
      (!name || /[\\/]/.test(name) || name === '.' || name === '..')
    ) {
      setError('Enter a folder name without slashes')
      return
    }
    if (
      creatingFolder &&
      directory.entries?.some(entry => entry.name === name)
    ) {
      setError('That name is already in use. Choose another folder name.')
      return
    }
    setBusy(true)
    setError(null)
    try {
      let target = directory.dir
      if (creatingFolder) {
        target = joinDirectory(target, name)
        const result = await workspaceApi.createFolder(target)
        target = result?.path || target
      }
      onSelect(target)
    } catch (err) {
      setError(err?.message || 'Could not open this folder')
      setBusy(false)
    }
  }

  const entries =
    directory?.entries?.filter(entry => entry.isDir || entry.type === 'dir') ||
    []

  return (
    <form className='workspace-folder-browser' onSubmit={submit}>
      <div className='workspace-folder-browser__toolbar'>
        <button
          type='button'
          className='extensions-button extensions-button--compact'
          disabled={
            loading ||
            busy ||
            !directory?.parent ||
            directory.parent === directory.dir
          }
          onClick={() => void loadDirectory(directory.parent)}
        >
          Up
        </button>
        <code title={directory?.dir}>{directory?.dir || startDir || '.'}</code>
      </div>
      {creatingFolder && (
        <div className='workspace-folder-browser__new'>
          <input
            ref={inputRef}
            value={newFolderName}
            aria-label='Folder name'
            placeholder='Folder name'
            disabled={busy}
            onChange={event => setNewFolderName(event.target.value)}
          />
        </div>
      )}
      {error && (
        <div className='extensions-alert extensions-alert--error' role='alert'>
          {error}
        </div>
      )}
      <div className='workspace-folder-browser__list thin-scrollbar'>
        {loading && !directory && (
          <div className='extensions-empty'>Loading…</div>
        )}
        {!loading && entries.length === 0 && (
          <div className='extensions-empty'>No subfolders</div>
        )}
        {entries.map(entry => (
          <button
            key={entry.path}
            type='button'
            disabled={loading || busy}
            onClick={() => void loadDirectory(entry.path)}
          >
            <span aria-hidden='true'>▸</span>
            <span>{entry.name}</span>
          </button>
        ))}
      </div>
      <div className='extensions-form__actions workspace-folder-browser__actions'>
        <button
          type='button'
          className='extensions-button'
          disabled={busy}
          onClick={onCancel}
        >
          Cancel
        </button>
        <button
          type='submit'
          className='extensions-button extensions-button--primary'
          disabled={
            loading ||
            busy ||
            !directory ||
            (creatingFolder && !newFolderName.trim())
          }
        >
          {creatingFolder
            ? busy
              ? 'Creating…'
              : 'Create folder'
            : 'Open this folder'}
        </button>
      </div>
    </form>
  )
}

function DesktopCreateMethod({ methodId, onCancel, onCreated, ...props }) {
  const selectWorkspace = useWorkspaceContextStore(state => state.select)
  const selectDirectory = dir => {
    const handle = { environmentId: 'local', cwd: dir }
    if (!selectWorkspace(handle, { label: dir, profile: 'desktop' })) {
      throw new Error(
        'Project switch canceled. Your current project is unchanged.',
      )
    }
    onCreated(handle)
  }

  if (methodId === 'local-folder' || methodId === 'new-folder') {
    return methodId === 'local-folder' && isDesktop() ? (
      <ElectronFolderPicker
        {...props}
        onCancel={onCancel}
        onSelect={selectDirectory}
      />
    ) : (
      <LocalFolderBrowser
        {...props}
        creatingFolder={methodId === 'new-folder'}
        onCancel={onCancel}
        onSelect={selectDirectory}
      />
    )
  }

  if (methodId === 'ssh') {
    return (
      <div className='workspace-ssh-browser'>
        <EnvironmentPicker allowedKinds={['ssh']} onBound={onCreated} />
        <div className='extensions-form__actions'>
          <button
            type='button'
            className='extensions-button'
            onClick={onCancel}
          >
            Cancel
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className='extensions-blank-state'>
      <p>This project type is not available in the desktop profile.</p>
    </div>
  )
}

export default function WorkspaceCreateDialog({
  onClose,
  method,
  profile,
  startDir,
  onCreated,
}) {
  const [busy, setBusy] = useState(false)
  const inputRef = useRef(null)
  const Form = profile === 'cloud' ? CloudCreateForm : DesktopCreateMethod

  return (
    <ModalShell
      open
      onClose={busy ? undefined : onClose}
      initialFocusRef={inputRef}
      title={method.label}
      subtitle={method.description}
      size='small'
      className='workspace-create-modal'
    >
      <div className='workspace-create'>
        <Form
          methodId={method.id}
          startDir={startDir}
          inputRef={inputRef}
          busy={busy}
          setBusy={setBusy}
          onCancel={onClose}
          onCreated={onCreated}
        />
      </div>
    </ModalShell>
  )
}
