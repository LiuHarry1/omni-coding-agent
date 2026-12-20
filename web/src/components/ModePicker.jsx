import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useChatStore } from '../stores/chat-store.js'
import { useWorkspaceContextStore } from '../stores/workspace-context-store.js'
import { pickerHintPosition } from '../lib/agent-picker.js'
import { AgentsIcon } from './extensions/icons.jsx'

const MODE_META = {
  agent: {
    id: 'agent',
    label: 'Agent',
    title: 'Build and fix code',
    desc: 'Can edit files and run commands.',
  },
  ask: {
    id: 'ask',
    label: 'Ask',
    title: 'Explore and ask questions',
    desc: 'Read-only. No edits or commands.',
  },
  plan: {
    id: 'plan',
    label: 'Plan',
    title: 'Plan before building',
    desc: 'Can edit only the plan file.',
  },
}
const DEFAULT_MODES = Object.keys(MODE_META)

function ModeIcon({ kind }) {
  if (kind === 'specialist') {
    return <AgentsIcon width='16' height='16' aria-hidden='true' />
  }
  return (
    <svg
      width='16'
      height='16'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.8'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      {kind === 'agent' && (
        <path d='M12 12C9.8 9.1 8.3 7.5 6.2 7.5a4.5 4.5 0 0 0 0 9C10.5 16.5 13.5 7.5 17.8 7.5a4.5 4.5 0 0 1 0 9c-2.1 0-3.6-1.6-5.8-4.5Z' />
      )}
      {kind === 'ask' && (
        <path d='M6 4h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H9l-5 3v-3.8A3 3 0 0 1 3 15V7a3 3 0 0 1 3-3Z' />
      )}
      {kind === 'plan' && (
        <path d='m2.5 5.5 1.7 1.7L7.5 4M11 6h10M3 12h4m4 0h10M3 18h4m4 0h10' />
      )}
      {kind === 'browser' && (
        <>
          <circle cx='12' cy='12' r='9' />
          <ellipse cx='12' cy='12' rx='4' ry='9' />
          <path d='M3 12h18' />
        </>
      )}
    </svg>
  )
}

// Prefer the outside of the composer: down on the home screen, up in a chat.
function positionPicker(anchor, flyout) {
  const gap = 8
  // The home panel clips its children. Neither sidebar is usable popup space.
  const panel = anchor.closest('.main-panel') ?? document.documentElement
  const bounds = panel.getBoundingClientRect()
  const area = {
    left: Math.max(0, bounds.left) + gap,
    top: Math.max(0, bounds.top) + gap,
    right: Math.min(window.innerWidth, bounds.left + panel.clientWidth) - gap,
    bottom: Math.min(window.innerHeight, bounds.top + panel.clientHeight) - gap,
  }
  const rect = anchor.getBoundingClientRect()
  const above = Math.max(0, rect.top - area.top - gap)
  const below = Math.max(0, area.bottom - rect.bottom - gap)
  const menu = flyout.querySelector('[role="listbox"]')
  flyout.style.maxWidth = `${area.right - area.left}px`
  const preferredDown = panel.classList.contains('main-panel--home')
  const fits = (preferredDown ? below : above) >= menu.scrollHeight + 2
  const down = fits ? preferredDown : below > above
  flyout.style.top = down ? `calc(100% + ${gap}px)` : 'auto'
  flyout.style.bottom = down ? 'auto' : `calc(100% + ${gap}px)`
  const left = Math.max(
    area.left,
    Math.min(rect.left, area.right - menu.offsetWidth),
  )
  flyout.style.left = `${left - rect.left}px`
  menu.style.maxHeight = `${Math.min(360, down ? below : above)}px`

  const tip = flyout.querySelector('[role="tooltip"]')
  const row = menu.querySelector('[data-preview]')
  if (!tip || !row) return
  const box = menu.getBoundingClientRect()
  const item = row.getBoundingClientRect()
  const position = pickerHintPosition(
    area,
    box,
    item,
    tip.getBoundingClientRect(),
    gap,
  )
  tip.style.visibility = position ? 'visible' : 'hidden'
  if (!position) return
  tip.style.left = `${position.left - box.left}px`
  tip.style.top = `${position.top - box.top}px`
}

export default function ModePicker() {
  const agentMode = useChatStore(s => s.agentMode)
  const agentType = useChatStore(s => s.agentType)
  const setAgentMode = useChatStore(s => s.setAgentMode)
  const cycleAgentMode = useChatStore(s => s.cycleAgentMode)
  const setAgentType = useChatStore(s => s.setAgentType)
  const loadAgentPicker = useChatStore(s => s.loadAgentPicker)
  const workspaceHandle = useWorkspaceContextStore(s => s.handle)
  const agentPicker = useChatStore(s => s.agentPicker)
  const primaryAgents = useChatStore(s => s.agentPickerPrimaries)
  const loaded = useChatStore(s => s.agentPickerLoaded)
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState(null)
  const ref = useRef(null)
  const triggerRef = useRef(null)
  const flyoutRef = useRef(null)
  const listId = useId()

  const modes = agentPicker?.modes ?? DEFAULT_MODES
  const modeRows = modes.map(id => MODE_META[id]).filter(Boolean)
  const rows = [
    ...modeRows,
    ...primaryAgents.map(agent => ({
      ...agent,
      specialist: true,
      title: agent.label,
      desc: agent.desc || 'Uses the tools configured for this agent.',
    })),
  ]
  const activeIndex = rows.findIndex(row =>
    row.specialist ? row.id === agentType : !agentType && row.id === agentMode,
  )
  const current =
    rows[activeIndex] ??
    (agentType
      ? { id: agentType, label: agentType, specialist: true }
      : (modeRows[0] ?? MODE_META.agent))
  const iconFor = row =>
    row.specialist && row.id !== 'browser' ? 'specialist' : row.id
  const singleOption = rows.length <= 1
  const expanded = open && loaded && !singleOption
  const hint = rows[preview]

  const close = () => {
    setOpen(false)
    setPreview(null)
  }

  useEffect(() => {
    loadAgentPicker?.(workspaceHandle)
  }, [workspaceHandle, loadAgentPicker])

  useLayoutEffect(() => {
    if (!expanded) return
    const anchor = ref.current
    const flyout = flyoutRef.current
    const panel = anchor.closest('.main-panel')
    const update = () => positionPicker(anchor, flyout)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(anchor.closest('.input-wrapper') ?? anchor)
    if (panel) observer.observe(panel)
    panel?.addEventListener('scroll', update)
    window.addEventListener('resize', update)
    return () => {
      observer.disconnect()
      panel?.removeEventListener('scroll', update)
      window.removeEventListener('resize', update)
    }
  }, [expanded, modes, primaryAgents])

  useLayoutEffect(() => {
    if (expanded && preview !== null)
      positionPicker(ref.current, flyoutRef.current)
  }, [expanded, preview])

  useLayoutEffect(() => {
    if (!expanded) return
    const options = flyoutRef.current.querySelectorAll('[role="option"]')
    const selected = options[activeIndex] ?? options[0]
    selected.focus({ preventScroll: true })
    selected.scrollIntoView({ block: 'nearest' })
    const onOutside = e => {
      if (!ref.current?.contains(e.target)) close()
    }
    document.addEventListener('pointerdown', onOutside)
    return () => document.removeEventListener('pointerdown', onOutside)
  }, [expanded, activeIndex])

  const dismiss = () => {
    close()
    triggerRef.current.focus({ preventScroll: true })
  }

  const onKeyDown = e => {
    if (e.key === 'Escape' && expanded) {
      e.preventDefault()
      e.stopPropagation()
      dismiss()
      return
    }
    if (e.key === 'Tab' && expanded) {
      if (e.shiftKey && modeRows.length > 1) {
        e.preventDefault()
        cycleAgentMode()
      }
      dismiss()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    if (singleOption || !loaded) return
    e.preventDefault()
    if (!expanded) {
      setOpen(true)
      return
    }
    const options = [...flyoutRef.current.querySelectorAll('[role="option"]')]
    const index = options.indexOf(e.target)
    const step = e.key === 'ArrowDown' ? 1 : -1
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? options.length - 1
          : (index + step + options.length) % options.length
    options[next].focus()
    setPreview(next)
  }

  const checkIcon = (
    <svg
      className='mode-picker__check'
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2.5'
      aria-hidden='true'
    >
      <polyline points='20 6 9 17 4 12' />
    </svg>
  )

  const renderRow = (row, index) => (
    <button
      key={`${row.specialist ? 'agent' : 'mode'}:${row.id}`}
      type='button'
      role='option'
      tabIndex={-1}
      aria-label={row.label}
      aria-selected={index === activeIndex}
      aria-description={
        row === MODE_META.agent ? `Recommended. ${row.desc}` : row.desc
      }
      data-preview={index === preview || undefined}
      className='mode-picker__item'
      onClick={() => {
        if (row.specialist) setAgentType(row.id)
        else setAgentMode(row.id)
        dismiss()
      }}
      // A menu opening under a stationary pointer must not override keyboard focus.
      onMouseMove={() => setPreview(index)}
      onMouseLeave={() =>
        setPreview(previous => (previous === index ? null : previous))
      }
      onFocus={e => {
        if (e.currentTarget.matches(':focus-visible')) setPreview(index)
      }}
    >
      <ModeIcon kind={iconFor(row)} />
      <span className='mode-picker__item-label'>{row.label}</span>
      {row === MODE_META.agent && (
        <span className='mode-picker__badge'>Recommended</span>
      )}
      {index === activeIndex && checkIcon}
    </button>
  )

  return (
    <div className='mode-picker' ref={ref} onKeyDown={onKeyDown}>
      <button
        ref={triggerRef}
        type='button'
        className={`mode-pill mode-pill--${current.specialist ? 'specialist' : current.id}${expanded ? ' mode-pill--open' : ''}`}
        onClick={() => (expanded ? close() : setOpen(true))}
        disabled={singleOption || !loaded}
        aria-haspopup={singleOption ? undefined : 'listbox'}
        aria-expanded={singleOption ? undefined : expanded}
        aria-controls={expanded ? listId : undefined}
        title={current.specialist || singleOption ? current.label : undefined}
      >
        <ModeIcon kind={iconFor(current)} />
        <span className='mode-pill__label'>{current.label}</span>
        {!singleOption && (
          <svg
            className='mode-pill__chevron'
            width='12'
            height='12'
            viewBox='0 0 24 24'
            fill='none'
            stroke='currentColor'
            strokeWidth='2.5'
            strokeLinecap='round'
            strokeLinejoin='round'
            aria-hidden='true'
          >
            <polyline points='6 9 12 15 18 9' />
          </svg>
        )}
      </button>
      {expanded && (
        <div className='mode-picker__flyout' ref={flyoutRef}>
          {hint && (
            <div className='mode-picker__tip' role='tooltip'>
              <strong>{hint.title}</strong>
              {hint.desc}
            </div>
          )}
          <div
            id={listId}
            className='mode-picker__menu'
            role='listbox'
            aria-label='Select mode'
            onScroll={() => positionPicker(ref.current, flyoutRef.current)}
          >
            {modeRows.map(renderRow)}
            {primaryAgents.length > 0 && (
              <div
                className='mode-picker__group'
                role='group'
                aria-label='Custom agents'
              >
                <div className='mode-picker__heading' aria-hidden='true'>
                  Custom agents
                </div>
                {rows
                  .slice(modeRows.length)
                  .map((row, i) => renderRow(row, modeRows.length + i))}
              </div>
            )}
            {modeRows.length > 1 && (
              <div className='mode-picker__shortcut' aria-hidden='true'>
                Cycle modes <kbd>Shift</kbd>
                <kbd>Tab</kbd>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
