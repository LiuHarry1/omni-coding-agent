import { useChatStore } from '../stores/chat-store.js'
import { useComposerStore } from '../stores/composer-store.js'
import { APP_NAME, APP_TAGLINE } from '../lib/brand.js'
import { homeStarters } from '../lib/home.js'
import { useCapabilitiesStore } from '../stores/capabilities-store.js'
import BrickWingLogo from './BrickWingLogo.jsx'

function StarterIcon({ icon }) {
  const props = {
    className: 'home-starters__icon',
    width: 17,
    height: 17,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }

  if (icon === 'tools') {
    return (
      <svg {...props}>
        <path d='M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' />
      </svg>
    )
  }
  if (icon === 'browser') {
    return (
      <svg {...props}>
        <circle cx='12' cy='12' r='10' />
        <line x1='2' y1='12' x2='22' y2='12' />
        <path d='M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z' />
      </svg>
    )
  }
  if (icon === 'desktop') {
    return (
      <svg {...props}>
        <rect x='2' y='3' width='20' height='14' rx='2' />
        <line x1='8' y1='21' x2='16' y2='21' />
        <line x1='12' y1='17' x2='12' y2='21' />
      </svg>
    )
  }
  if (icon === 'book') {
    return (
      <svg {...props}>
        <path d='M4 19.5A2.5 2.5 0 0 1 6.5 17H20' />
        <path d='M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z' />
      </svg>
    )
  }
  if (icon === 'draft') {
    return (
      <svg {...props}>
        <path d='M13 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-8' />
        <path d='M17 3a2.12 2.12 0 0 1 3 3l-9 9-4 1 1-4Z' />
      </svg>
    )
  }
  if (icon === 'issue') {
    return (
      <svg {...props}>
        <circle cx='12' cy='12' r='9' />
        <path d='M12 7v6m0 4h.01' />
      </svg>
    )
  }
  if (icon === 'code') {
    return (
      <svg {...props}>
        <path d='M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16' />
      </svg>
    )
  }
  if (icon === 'search') {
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

/**
 * The home page, above the composer. Someone else's empty conversation has
 * no composer under it, so it only says so.
 */
export default function WelcomeScreen() {
  const readOnly = useChatStore(s => s.sessionReadOnly)
  const cloud = useCapabilitiesStore(s => s.profile === 'cloud')

  if (readOnly) {
    return (
      <div className='home-hero home-hero--empty'>
        <p className='home-hero__sub'>Nothing in this conversation yet.</p>
      </div>
    )
  }

  return (
    <div className='home-hero'>
      <div>
        <div className='home-hero__brand'>
          <BrickWingLogo />
          {APP_NAME}
        </div>
        <h1 className='home-hero__title'>{APP_TAGLINE}</h1>
        <p className='home-hero__sub'>
          {cloud
            ? 'Explore your codebase, write tests, or automate a task in your cloud workspace.'
            : 'Your personal AI assistant for everyday work in your browser and desktop apps.'}
        </p>
      </div>
      <svg
        className='home-hero__signal'
        viewBox='0 0 144 72'
        fill='none'
        aria-hidden='true'
      >
        <defs>
          <pattern
            id='signal-grid'
            width='12'
            height='12'
            patternUnits='userSpaceOnUse'
          >
            <circle cx='6' cy='6' r='1' fill='currentColor' opacity='.23' />
          </pattern>
        </defs>
        <rect width='144' height='72' fill='url(#signal-grid)' />
        {cloud ? (
          <g strokeWidth='2' strokeLinecap='round' strokeLinejoin='round'>
            <path stroke='currentColor' d='M6 30H30V6H54V30H78V6H102V30H126' />
            <path
              stroke='var(--specialist)'
              d='M18 66H54V42H78V66H102V42H138'
            />
            <circle cx='126' cy='30' r='3' fill='currentColor' />
            <circle cx='18' cy='66' r='3' fill='var(--specialist)' />
          </g>
        ) : (
          <g
            stroke='currentColor'
            strokeWidth='2'
            strokeLinecap='round'
            strokeLinejoin='round'
          >
            <rect
              x='24'
              y='8'
              width='78'
              height='52'
              rx='6'
              fill='var(--bg-primary)'
            />
            <path d='M24 21h78M32 15h1m5 0h1m5 0h1' />
            <path d='M36 33h34M36 41h24M36 49h13' opacity='.55' />
            <g stroke='var(--specialist)'>
              <path d='M82 37l33 12-14 5-5 13Z' fill='var(--bg-primary)' />
              <path d='M116 18h12m-6-6v12m-8 4 4-4' />
            </g>
          </g>
        )}
      </svg>
    </div>
  )
}

/** Starter chips fill the composer without sending. */
export function HomeStart({ onOpenExtensions }) {
  const profile = useCapabilitiesStore(s => s.profile)
  const hideStarters = useComposerStore(s => s.hasDraft && profile !== 'cloud')
  const fill = useComposerStore(s => s.fill)
  const starters = homeStarters(profile)
  const skillsEnabled = useCapabilitiesStore(
    s => s.manifest.extensions.sections.skills.enabled,
  )

  return (
    <div className='home-start'>
      {/* Cloud keeps the examples available for switching before sending. */}
      {starters.length > 0 && (
        <div
          className={`home-starters${hideStarters ? ' home-starters--hidden' : ''}`}
          role='group'
          aria-label='Example tasks'
          aria-hidden={hideStarters || undefined}
        >
          <h2 className='home-section__label'>Quick start</h2>
          {starters.map(item => (
            <button
              key={item.label}
              type='button'
              tabIndex={hideStarters ? -1 : undefined}
              className='home-starters__chip'
              title={item.prompt !== item.label ? item.prompt : undefined}
              onClick={() => fill(item.prompt)}
            >
              <StarterIcon icon={item.icon} />
              <span className='home-starters__label'>{item.label}</span>
              {item.needsToken ? (
                <span className='home-starters__hint'>Token required</span>
              ) : null}
              <svg
                className='home-starters__arrow'
                width='14'
                height='14'
                viewBox='0 0 16 16'
                fill='none'
                stroke='currentColor'
                strokeWidth='1.5'
                strokeLinecap='round'
                strokeLinejoin='round'
                aria-hidden='true'
              >
                <path d='M4 12l8-8M4 4h8v8' />
              </svg>
            </button>
          ))}
        </div>
      )}
      {skillsEnabled && (
        <details className='home-setup'>
          <summary>Set up a skill that requires a token</summary>
          <p>
            Open{' '}
            <button
              type='button'
              onClick={onOpenExtensions}
              aria-haspopup='dialog'
            >
              AI Extensions
            </button>{' '}
            → <strong>Skills</strong>. Select the skill and check its setup
            instructions. If it uses a token file, open <strong>Files</strong> →{' '}
            <code>.env</code>, enter your access token, and click{' '}
            <strong>Save</strong>.
          </p>
        </details>
      )}
    </div>
  )
}
