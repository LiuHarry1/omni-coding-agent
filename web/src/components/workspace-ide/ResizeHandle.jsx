import { useEffect, useRef } from 'react'

/**
 * Resize from the visible width, not the saved preference: either the dock
 * limit or the tree's CSS max-width may already be constraining the panel.
 * Calling onResize without a width restores the corresponding default.
 */
export default function ResizeHandle({
  onResize,
  targetRef,
  edge = 'right',
  className = 'workspace-ide-resize',
}) {
  const stopDrag = useRef(null)
  useEffect(() => () => stopDrag.current?.(), [])

  const handleMouseDown = e => {
    if (e.button !== 0) return
    e.preventDefault()
    stopDrag.current?.()
    const target = targetRef.current
    let previousX = e.clientX
    let latestX = previousX
    let frame = null
    document.body.classList.add('is-resizing-ide')

    const applyDelta = () => {
      frame = null
      const delta = latestX - previousX
      previousX = latestX
      if (!delta) return
      // Rebase each frame so reversing direction at a bound works immediately.
      const width = target.getBoundingClientRect().width
      onResize(width + (edge === 'left' ? -delta : delta))
    }
    const onMove = ev => {
      latestX = ev.clientX
      if (frame === null) frame = requestAnimationFrame(applyDelta)
    }
    const cleanup = () => {
      if (frame !== null) cancelAnimationFrame(frame)
      stopDrag.current = null
      document.body.classList.remove('is-resizing-ide')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      window.removeEventListener('blur', cleanup)
    }
    const onUp = () => {
      cleanup()
      if (frame !== null) applyDelta()
    }

    stopDrag.current = cleanup
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    window.addEventListener('blur', cleanup)
  }

  return (
    <div
      className={className}
      onMouseDown={handleMouseDown}
      onDoubleClick={() => onResize()}
      title='Drag to resize · double-click to reset'
      role='separator'
      aria-orientation='vertical'
    />
  )
}
