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
              {prompt}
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
