import { useChatStore } from '../stores/chat-store.js'
import { useComposerStore } from '../stores/composer-store.js'
import { useSessionSwitcherStore } from '../stores/session-switcher-store.js'
import BaizeLogo from './BaizeLogo.jsx'
import {
  homeStarters,
  recentHeading,
  recentMeta,
  recentSessions,
} from '../lib/home.js'
import { useCapabilitiesStore } from '../stores/capabilities-store.js'
import { getUser } from '../lib/auth.js'
import { useDesktopSso } from '../lib/desktop.js'

function StarterIcon({ prompt }) {
  const lower = prompt.toLowerCase()
  const props = {
    className: 'home-starters__icon',
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }

  if (lower.includes('test') || lower.includes('fix')) {
    return (
      <svg {...props}>
        <path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' />
      </svg>
    )
  }
  if (lower.includes('page') && lower.includes('summarize')) {
    return (
      <svg {...props}>
        <circle cx='12' cy='12' r='10' />
        <line x1='2' y1='12' x2='22' y2='12' />
        <path d='M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' />
      </svg>
    )
  }
  if (lower.includes('app') || lower.includes('computer')) {
    return (
      <svg {...props}>
        <rect x='2' y='3' width='20' height='14' rx='2' />
        <line x1='8' y1='21' x2='16' y2='21' />
        <line x1='12' y1='17' x2='12' y2='21' />
      </svg>
    )
  }
  if (lower.includes('repository') || lower.includes('explain')) {
    return (
      <svg {...props}>
        <path d='M4 19.5A2.5 2.5 0 0 1 6.5 17H20' />
        <path d='M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' />
      </svg>
    )
  }
  if (lower.includes('find') || lower.includes('where')) {
    return (
      <svg {...props}>
        <circle cx='11' cy='11' r='8' />
        <line x1='21' y1='21' x2='16.65' y2='16.65' />
      </svg>
    )
  }
  return (
    <svg {...props}>
      <rect x='3' y='3' width='18' height='18' rx='2' />
      <line x1='3' y1='9' x2='21' y2='9' />
      <line x1='9' y1='21' x2='9' y2='9' />
    </svg>
  )
}

function SessionIcon() {
  return (
    <svg
      className='home-recent__icon'
      width='14'
      height='14'
      viewBox='0 0 24 24'
      fill='none'
      stroke='currentColor'
      strokeWidth='2'
      strokeLinecap='round'
      strokeLinejoin='round'
      aria-hidden='true'
    >
      <path d='M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' />
    </svg>
  )
}

/**
 * The home page, above the composer. Someone else's empty conversation has
 * no composer under it, so it only says so.
 */
export default function WelcomeScreen() {
  const readOnly = useChatStore(s => s.sessionReadOnly)

  if (readOnly) {
    return (
      <div className='home-hero home-hero--empty'>
        <p className='home-hero__sub'>Nothing in this conversation yet.</p>
      </div>
    )
  }

  return (
    <div className='home-hero'>
      <BaizeLogo size='md' />
      <h1 className='home-hero__title'>What should we work on?</h1>
    </div>
  )
}

/**
 * The home page, below the composer: a few tasks to start from, then the
 * sessions to go back to. A starter only fills the box.
 */
export function HomeStart() {
  const switchSession = useChatStore(s => s.switchSession)
  const sessions = useChatStore(s => s.sessions)
  const currentSessionId = useChatStore(s => s.currentSessionId)
  const openSwitcher = useSessionSwitcherStore(s => s.setOpen)
  const hasDraft = useComposerStore(s => s.hasDraft)
  const fill = useComposerStore(s => s.fill)
  const starters = useCapabilitiesStore(s => homeStarters(s.profile))
  const recent = recentSessions(sessions, { currentSessionId })
  const { sso, user } = useDesktopSso()
  const me = sso ? user : getUser()

  return (
    <div className='home-start'>
      {/* Hidden, not removed, once there is a draft: the group is centred,
          so dropping the row would shift the composer on the first keystroke. */}
      {starters.length > 0 && (
        <div
          className={`home-starters${hasDraft ? ' home-starters--hidden' : ''}`}
          role='group'
          aria-label='Example tasks'
          aria-hidden={hasDraft || undefined}
        >
          {starters.map(prompt => (
            <button
              key={prompt}
              type='button'
              tabIndex={hasDraft ? -1 : undefined}
              className='home-starters__chip'
              onClick={() => fill(prompt)}
            >
              <StarterIcon prompt={prompt} />
              <span className='home-starters__label'>{prompt}</span>
            </button>
          ))}
        </div>
      )}
      {recent.length > 0 && (
        <section className='home-section' aria-labelledby='home-recent-label'>
          <div className='home-section__head'>
            <h2 className='home-section__label' id='home-recent-label'>
              {recentHeading(recent)}
            </h2>
            <button
              type='button'
              className='home-section__link'
              onClick={e => {
                // The list closes on a click outside it, and this is one.
                e.stopPropagation()
                openSwitcher(true)
              }}
            >
              View all
              <span className='home-section__count'>{sessions.length}</span>
            </button>
          </div>
          <ul className='home-recent'>
            {recent.map(s => {
              const meta = recentMeta(s, { email: me?.email })
              return (
                <li key={s.id}>
                  <button
                    type='button'
                    className='home-recent__item'
                    onClick={() => switchSession(s.id)}
                  >
                    <SessionIcon />
                    <span className='home-recent__title'>
                      {s.preview || 'New Chat'}
                    </span>
                    {meta && <span className='home-recent__meta'>{meta}</span>}
                  </button>
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </div>
  )
}
