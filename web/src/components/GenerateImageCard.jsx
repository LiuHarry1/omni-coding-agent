import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useAuthedImage } from '../hooks/useAuthedImage.js'
import { useImageChatActions } from '../lib/chat-actions.jsx'
import { generatedImage, transferImage } from '../lib/generated-image.js'
import { saveGeneratedImage } from '../lib/save-generated-image.js'
import { useChatStore } from '../stores/chat-store.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { useWorkspaceIdeStore } from '../stores/workspace-ide-store.js'
import ToolChrome from './ToolChrome.jsx'

function ImagePixels({ path, alt, original = false }) {
  const { src, failed } = useAuthedImage(path)
  const [invalid, setInvalid] = useState(false)
  if (failed || invalid) {
    return (
      <span role='status'>
        {original
          ? 'Original unavailable'
          : 'Preview unavailable · Open original'}
      </span>
    )
  }
  if (!src) return <span role='status'>Loading image…</span>
  return <img src={src} alt={alt} onError={() => setInvalid(true)} />
}

function Original({ image, onDismiss }) {
  const dialog = useRef(null)
  const [zoom, setZoom] = useState(false)
  useEffect(() => {
    const node = dialog.current
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      className='generated-image-dialog'
      ref={dialog}
      aria-label={image.filename}
      onCancel={onDismiss}
      onClick={e => {
        if (e.target === e.currentTarget) onDismiss()
      }}
    >
      <div className='generated-image-toolbar'>
        <span>{image.filename}</span>
        <button type='button' onClick={() => setZoom(!zoom)}>
          {zoom ? 'Fit' : '100%'}
        </button>
        <button type='button' onClick={onDismiss}>
          Close
        </button>
      </div>
      <div className='generated-image-viewport'>
        <button
          type='button'
          className='generated-image-original'
          aria-label={zoom ? 'Fit image to window' : 'Zoom to actual size'}
          aria-pressed={zoom}
          onClick={() => setZoom(!zoom)}
        >
          <ImagePixels
            path={image.url}
            alt={image.description || image.filename}
            original
          />
        </button>
      </div>
    </dialog>
  )
}

function ImageMenu({ menu, items, onSelect, onClose }) {
  const theme = useChatStore(s => s.theme)
  const ref = useRef(null)
  const [pos, setPos] = useState(menu)

  useLayoutEffect(() => {
    const rect = ref.current.getBoundingClientRect()
    const pad = 8
    setPos({
      x: Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad)),
      y: Math.max(
        pad,
        Math.min(menu.y, window.innerHeight - rect.height - pad),
      ),
    })
  }, [menu])

  useEffect(() => {
    const onKey = e => {
      if (e.key === 'Escape') onClose()
    }
    // Defer so the opening right-click doesn't immediately close the menu.
    const timer = setTimeout(() => {
      window.addEventListener('click', onClose)
      window.addEventListener('contextmenu', onClose)
      window.addEventListener('scroll', onClose, true)
    }, 0)
    window.addEventListener('keydown', onKey)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('click', onClose)
      window.removeEventListener('contextmenu', onClose)
      window.removeEventListener('scroll', onClose, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  return createPortal(
    <div
      ref={ref}
      className='tree-ctx-menu'
      data-theme={theme}
      style={{ top: pos.y, left: pos.x }}
      role='menu'
      aria-label='Image actions'
      onClick={e => e.stopPropagation()}
      onContextMenu={e => e.preventDefault()}
    >
      {items.map(([action, label]) => (
        <button
          key={action}
          type='button'
          className='tree-ctx-item'
          role='menuitem'
          onClick={() => {
            onClose()
            onSelect(action)
          }}
        >
          {label}
        </button>
      ))}
    </div>,
    document.body,
  )
}

function projectRelative(file) {
  const cwd = useWorkspaceContextStore.getState().handle?.cwd
  return cwd && file.startsWith(`${cwd}/`) ? file.slice(cwd.length + 1) : file
}

function ImageResult({ image, sessionId, draft }) {
  const [open, setOpen] = useState(false)
  const [menu, setMenu] = useState(null)
  const [notice, setNotice] = useState('')
  const busy = useRef(false)
  const request = useRef(null)
  useEffect(() => () => request.current?.abort(), [])

  const items = [
    draft && ['attach', 'Add to chat'],
    ['copy', 'Copy Image'],
    ['download', 'Download'],
    draft && ['save', 'Save to project'],
  ].filter(Boolean)

  async function run(action) {
    if (action === 'attach') {
      setNotice(
        draft([{ type: 'image', url: image.url }])
          ? ''
          : 'Could not add to this draft. Try again.',
      )
      return
    }
    if (busy.current) return
    const controller = new AbortController()
    request.current = controller
    busy.current = true
    setNotice(action === 'save' ? 'Saving to project…' : '')
    try {
      if (action === 'save') {
        const path = await saveGeneratedImage(
          image,
          sessionId,
          controller.signal,
        )
        if (!controller.signal.aborted) {
          setNotice(`Saved to ${projectRelative(path)}`)
          void useWorkspaceIdeStore.getState().refreshDirForFile(path)
        }
        return
      }
      await transferImage(action, image, controller.signal)
    } catch (error) {
      if (!controller.signal.aborted)
        setNotice(
          action === 'save'
            ? error.message || 'Could not save the image to this project.'
            : action === 'copy'
              ? 'Could not copy the image. Try downloading it instead.'
              : 'Could not download the original image.',
        )
    } finally {
      busy.current = false
    }
  }

  return (
    <>
      <button
        type='button'
        className='generated-image-preview'
        style={{ aspectRatio: image.ratio }}
        aria-label={`Open original image: ${image.filename}`}
        onClick={() => setOpen(true)}
        onContextMenu={e => {
          e.preventDefault()
          const rect = e.currentTarget.getBoundingClientRect()
          // Keyboard context-menu events carry no pointer position.
          setMenu(
            e.clientX || e.clientY
              ? { x: e.clientX, y: e.clientY }
              : { x: rect.left + 12, y: rect.top + 12 },
          )
        }}
      >
        <ImagePixels
          key={image.preview}
          path={image.preview}
          alt={image.description || image.filename}
        />
      </button>
      {notice && (
        <div className='generated-image-notice' role='status'>
          {notice}
        </div>
      )}
      {menu && (
        <ImageMenu
          menu={menu}
          items={items}
          onSelect={run}
          onClose={() => setMenu(null)}
        />
      )}
      {open && <Original image={image} onDismiss={() => setOpen(false)} />}
    </>
  )
}

export default function GenerateImageCard({
  part,
  nested = false,
  readOnly = false,
}) {
  const chat = useImageChatActions()
  const [expanded, setExpanded] = useState(true)
  if (chat.viewerChanged) return null
  const done = part.status === 'done'
  const result = typeof part.result === 'string' ? part.result : ''
  const error = done && (part.isError || result.startsWith('Error:'))
  const image = done && !error && generatedImage(part, chat.sessionId)
  const canAct = !readOnly && !nested && !chat.readOnly && chat.sessionId
  const description =
    typeof part.args?.description === 'string' ? part.args.description : ''
  const label = !done
    ? 'Generating image'
    : image
      ? 'Generated image'
      : error
        ? 'Image generation stopped'
        : 'Image unavailable'

  return (
    <ToolChrome
      variant='generated-image'
      isDone={done}
      isError={error}
      nested={nested}
      label={label}
      title={image ? image.projectPath || image.filename : ''}
      titleTooltip={description}
      subtitle={done ? null : part.liveOutput}
      duration={part.duration}
      expanded={expanded}
      onToggle={() => setExpanded(!expanded)}
      hasBody={done}
    >
      {image ? (
        <ImageResult
          key={image.url}
          image={image}
          sessionId={chat.sessionId}
          draft={canAct ? chat.draft : null}
        />
      ) : (
        <div className='generated-image-notice' role='status'>
          {result || 'No image is available in this session.'}
        </div>
      )}
    </ToolChrome>
  )
}
