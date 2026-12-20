import { useState } from 'react'
import { sessionActivity, canDeleteSession } from '../lib/session-navigation.js'
import { relativeTime } from '../lib/utils.js'
import WorkspaceTypeIcon from './workspaces/WorkspaceTypeIcon.jsx'
import ProjectActions from './workspaces/ProjectActions.jsx'

const previewSize = 3

function Icon({ path, size = 16 }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='1.8'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d={path} />
    </svg>
  )
}

function shortTime(timestamp, now) {
  const age = (now - timestamp) / 60000
  if (age < 1) return 'now'
  if (age < 60) return `${Math.floor(age)}m`
  if (age < 1440) return `${Math.floor(age / 60)}h`
  const days = Math.floor(age / 1440)
  if (days < 30) return `${days}d`
  return days < 365
    ? `${Math.floor(days / 30)}mo`
    : `${Math.floor(days / 365)}y`
}

export default function ProjectSection({
  group,
  locked,
  currentId,
  user,
  showOwners,
  searching,
  expanded,
  now,
  deleting,
  streaming,
  busy,
  onToggle,
  onNewChat,
  onPick,
  onRemove,
}) {
  const [showAll, setShowAll] = useState(false)
  const { sessions, name, kind, current, handle, status } = group
  const available = !group.unavailable && (!status || status === 'ready')
  const action = available ? `New chat in ${name}` : `${name} is not ready`
  const title = handle
    ? `${kind === 'ssh' ? `${handle.environmentId} · ` : ''}${handle.cwd}`
    : name
  const active = sessions.findIndex(s => s.id === currentId)
  const preview = sessions.slice(0, previewSize)
  // Keep an older search result visible even after leaving search.
  if (active >= previewSize) preview.push(sessions[active])
  const visible = searching || showAll ? sessions : preview

  return (
    <section className={kind ? 'session-project' : 'session-other'}>
      <div className={`session-project-head${current ? ' is-current' : ''}`}>
        <button
          className='session-group'
          type='button'
          title={title}
          aria-expanded={expanded}
          disabled={searching}
          onClick={onToggle}
        >
          <Icon size={12} path={expanded ? 'M6 9l6 6 6-6' : 'M9 6l6 6-6 6'} />
          {kind ? (
            <WorkspaceTypeIcon kind={kind} />
          ) : (
            <Icon path='M3 5h18v13H9l-5 3v-3H3Z' />
          )}
          <span>{name}</span>
          {group.pinned && (
            <Icon size={12} path='M8 3h8M9 3v7l-4 5h14l-4-5V3M12 15v6' />
          )}
          {!available && (
            <small>
              {group.unavailable
                ? 'Unavailable'
                : status === 'provisioning'
                  ? 'Importing'
                  : 'Failed'}
            </small>
          )}
        </button>
        {kind && <ProjectActions project={group} locked={locked} />}
        {kind && (
          <button
            type='button'
            className='icon-btn project-chat'
            disabled={busy || !available}
            aria-label={action}
            title={action}
            onClick={onNewChat}
          >
            <Icon path='M5 12h14M12 5v14' />
          </button>
        )}
      </div>
      {expanded && (
        <div className='session-project-history'>
          {!sessions.length && available && (
            <button
              className='session-more'
              type='button'
              disabled={busy}
              onClick={onNewChat}
            >
              Start first chat
            </button>
          )}
          {visible.map(session => {
            const label = session.preview || 'New chat'
            const selected = currentId === session.id
            const owner = showOwners && session.ownerEmail
            const timestamp = sessionActivity(session)
            return (
              <div className='session-row' key={session.id}>
                <button
                  type='button'
                  className='session-pick'
                  aria-current={selected || undefined}
                  disabled={deleting === session.id}
                  title={[
                    label,
                    owner,
                    `${session.messageCount} messages`,
                    relativeTime(timestamp, now),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                  onClick={() => onPick(session.id)}
                >
                  <span>{label}</span>
                  {timestamp > 0 && (
                    <time aria-hidden='true'>{shortTime(timestamp, now)}</time>
                  )}
                  {owner && <small>{owner}</small>}
                </button>
                {canDeleteSession(session, user, showOwners) && (
                  <button
                    type='button'
                    className='icon-btn session-delete'
                    aria-label={`Delete ${label}`}
                    title='Delete session'
                    disabled={Boolean(deleting) || (selected && streaming)}
                    onClick={() => onRemove(session)}
                  >
                    <Icon path='M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7' />
                  </button>
                )}
              </div>
            )
          })}
          {!searching && sessions.length > preview.length && (
            <button
              type='button'
              className='session-more'
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll
                ? 'Show less'
                : `More (${sessions.length - preview.length})`}
            </button>
          )}
        </div>
      )}
    </section>
  )
}
