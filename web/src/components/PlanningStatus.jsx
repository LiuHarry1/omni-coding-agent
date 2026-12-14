/** Presentation only: the chat tail decides whether and where this appears. */
export default function PlanningStatus({ text, state, detail }) {
  return (
    <div
      className='planning-status'
      role='status'
      aria-live='polite'
      data-turn-state={state}
      data-turn-detail={detail || undefined}
    >
      <span className='shimmer-text'>{text ?? 'Planning next moves'}</span>
    </div>
  )
}
