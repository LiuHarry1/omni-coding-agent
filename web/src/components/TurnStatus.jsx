import { useEffect, useState } from 'react'
import { useChatStore } from '../stores/chat-store.js'
import { selectTailWait } from '../lib/bubbles/tail-status.js'
import PlanningStatus from './PlanningStatus.jsx'
import { useRetryLabel } from './useRetryLabel.js'

/** Short preparing phases would flash unreadable labels; keep the default. */
const PHASE_LABEL_DELAY_MS = 800
const TOOL_GAP_DELAY_MS = 500

/** One status per chat, independent of which disclosure currently owns it. */
export function useTurnStatus() {
  const waitKey = useChatStore(selectTailWait)
  const state = useChatStore(s => s.turnState)
  const detail = useChatStore(s => s.turnDetail)
  const label = useChatStore(s => s.turnStateLabel)
  const since = useChatStore(s => s.turnStateSince)
  const retryLabel = useRetryLabel()
  const [labelReady, setLabelReady] = useState(false)
  const [visibleGap, setVisibleGap] = useState(null)

  // Keep the timer above the group: expanding it must not restart the wait.
  useEffect(() => {
    setVisibleGap(null)
    if (waitKey == null || waitKey === 'initial') return
    const timer = window.setTimeout(
      () => setVisibleGap(waitKey),
      TOOL_GAP_DELAY_MS,
    )
    return () => window.clearTimeout(timer)
  }, [waitKey])

  useEffect(() => {
    setLabelReady(false)
    if (state !== 'preparing' || !label) return undefined
    const wait = Math.max(0, PHASE_LABEL_DELAY_MS - (Date.now() - (since || 0)))
    const timer = window.setTimeout(() => setLabelReady(true), wait)
    return () => window.clearTimeout(timer)
  }, [state, label, since])

  if (waitKey == null) return null
  if (!retryLabel && waitKey !== 'initial' && visibleGap !== waitKey)
    return null

  const text =
    retryLabel ?? (state === 'preparing' && labelReady ? label : null)
  return <PlanningStatus text={text} state={state} detail={detail} />
}
