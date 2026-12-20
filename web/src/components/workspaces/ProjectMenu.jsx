import { useLayoutEffect, useRef, useState } from 'react'

// Fixed positioning keeps the menu outside the scrolling list's clip while
// retaining it in the manager dialog's keyboard focus order.
export default function ProjectMenu({
  label,
  title,
  className,
  disabled,
  trigger,
  children,
}) {
  const button = useRef(null)
  const menu = useRef(null)
  const [open, setOpen] = useState(false)

  function close() {
    setOpen(false)
    button.current?.focus()
  }

  useLayoutEffect(() => {
    if (!open) return
    const anchor = button.current
    const panel = menu.current
    const rect = anchor.getBoundingClientRect()
    const height = panel.offsetHeight
    const top =
      rect.bottom + 4 + height <= window.innerHeight
        ? rect.bottom + 4
        : rect.top - height - 4
    panel.style.top = `${Math.max(6, top)}px`
    panel.style.left = `${Math.max(6, rect.right - panel.offsetWidth)}px`
    panel.querySelector('button:not(:disabled)')?.focus()
    const dismiss = event => {
      if (!panel.contains(event.target) && !anchor.contains(event.target))
        setOpen(false)
    }
    const hide = () => setOpen(false)
    document.addEventListener('mousedown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', hide)
    return () => {
      document.removeEventListener('mousedown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', hide)
    }
  }, [open])

  function navigate(event) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
    event.preventDefault()
    const items = [...menu.current.querySelectorAll('button:not(:disabled)')]
    const next =
      items.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)
    items[(next + items.length) % items.length]?.focus()
  }

  return (
    <>
      <button
        ref={button}
        type='button'
        className={className}
        aria-label={label}
        title={title || label}
        aria-haspopup='menu'
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen(value => !value)}
      >
        {trigger || <span aria-hidden='true'>•••</span>}
      </button>
      {open && (
        <div
          ref={menu}
          className='project-create-menu'
          role='menu'
          aria-label={label}
          onKeyDown={navigate}
          onClick={event => {
            if (event.target.closest('button:not(:disabled)')) close()
          }}
        >
          {children}
        </div>
      )}
    </>
  )
}
