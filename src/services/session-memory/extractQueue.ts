/**
 * Per-session / per-memdir extract queue (sequential + latest-wins).
 *
 * - Only one extract runs per lockKey at a time.
 * - Auto extracts: latest pending snapshot per session, even on a shared key.
 * - Force (manual): FIFO queue, never dropped.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

export type ExtractQueueResult = {
  ok: boolean
  error?: string
  memoryPath?: string
  written?: number
}

type QueueItem = {
  sessionId: string
  run: (signal: AbortSignal) => Promise<ExtractQueueResult>
  resolve: (value: ExtractQueueResult) => void
  reject: (reason?: unknown) => void
}

type KeyedQueue = {
  force: QueueItem[]
  pendingAuto: Map<string, QueueItem>
  active?: {
    sessionId: string
    controller: AbortController
    done: Promise<ExtractQueueResult>
  }
}

const queues = new Map<string, KeyedQueue>()
const paused = new Set<string>()
const cancelled = { ok: false, error: 'cancelled' } as const

export function sessionExtractsPaused(sessionId: string): boolean {
  return paused.has(sessionId)
}

/**
 * Enqueue an extract under an arbitrary lock key (sessionId or memdir path).
 */
export function enqueueKeyedExtract<TArgs extends { sessionId: string }>(
  lockKey: string,
  args: TArgs,
  isForce: boolean,
  run: (args: TArgs, signal: AbortSignal) => Promise<ExtractQueueResult>,
  logLabel = 'extract-queue',
  allowTrailing = true,
): Promise<ExtractQueueResult> {
  const { sessionId } = args
  if (paused.has(sessionId)) return Promise.resolve(cancelled)
  let q = queues.get(lockKey)
  if (!q) {
    q = { force: [], pendingAuto: new Map() }
    queues.set(lockKey, q)
  }
  // Throttled auto-memory leaves overlapping input for the next scheduled turn.
  if (!isForce && !allowTrailing && q.active?.sessionId === sessionId) {
    return Promise.resolve({ ok: false, error: 'coalesced' })
  }

  return new Promise((resolve, reject) => {
    const item: QueueItem = {
      sessionId,
      // A shared directory may be drained from another session's request scope.
      run: AsyncLocalStorage.bind((signal: AbortSignal) => run(args, signal)),
      resolve,
      reject,
    }

    if (isForce) {
      q.force.push(item)
    } else {
      const previous = q.pendingAuto.get(sessionId)
      if (previous) {
        previous.resolve({ ok: false, error: 'coalesced' })
        console.log(`[${logLabel}] coalesce pending extract key=${lockKey}`)
      }
      q.pendingAuto.set(sessionId, item)
    }

    if (!q.active) void drain(lockKey, q)
  })
}

async function drain(lockKey: string, q: KeyedQueue): Promise<void> {
  while (q.force.length || q.pendingAuto.size) {
    const item = q.force.shift() ?? q.pendingAuto.values().next().value!
    if (q.pendingAuto.get(item.sessionId) === item)
      q.pendingAuto.delete(item.sessionId)
    const controller = new AbortController()
    const done = Promise.resolve().then(() =>
      controller.signal.aborted ? cancelled : item.run(controller.signal),
    )
    q.active = { sessionId: item.sessionId, controller, done }
    try {
      const result = await done
      item.resolve(controller.signal.aborted ? cancelled : result)
    } catch (err) {
      if (controller.signal.aborted) item.resolve(cancelled)
      else item.reject(err)
    }
    q.active = undefined
  }
  if (queues.get(lockKey) === q) queues.delete(lockKey)
}

function cancelQueuedExtracts(q: KeyedQueue, sessionId: string) {
  q.pendingAuto.get(sessionId)?.resolve(cancelled)
  q.pendingAuto.delete(sessionId)
  q.force = q.force.filter(item => {
    if (item.sessionId !== sessionId) return true
    item.resolve(cancelled)
    return false
  })
  if (q.active?.sessionId === sessionId) {
    q.active.controller.abort()
    return q.active.done
  }
}

/** Only invalidate snapshots of the old conversation, not project auto-memory. */
export function cancelSessionMemoryExtracts(sessionId: string): void {
  const queue = queues.get(sessionId)
  if (queue) cancelQueuedExtracts(queue, sessionId)
}

/** Keep admission closed through cleanup. Never wait on another session's work. */
export async function withSessionExtractsPaused(
  sessionId: string,
  cleanup: () => void,
  timeoutMs = 5000,
): Promise<boolean> {
  if (paused.has(sessionId)) return false
  paused.add(sessionId)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const running: Promise<ExtractQueueResult>[] = []
    for (const q of queues.values()) {
      const done = cancelQueuedExtracts(q, sessionId)
      if (done) running.push(done)
    }
    if (running.length) {
      const stopped = await Promise.race([
        Promise.allSettled(running).then(() => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), timeoutMs)
        }),
      ])
      if (!stopped) return false
    }
    cleanup()
    return true
  } finally {
    clearTimeout(timer)
    paused.delete(sessionId)
  }
}

/** Test helper: drop all queued work (does not abort an in-flight run). */
export function resetExtractQueues(): void {
  queues.clear()
}

/**
 * Session-memory wrapper — lock key = sessionId.
 */
export function enqueueSessionExtract<TArgs extends { sessionId: string }>(
  args: TArgs,
  isForce: boolean,
  run: (args: TArgs, signal: AbortSignal) => Promise<ExtractQueueResult>,
): Promise<ExtractQueueResult> {
  return enqueueKeyedExtract(
    args.sessionId,
    args,
    isForce,
    run,
    'session-memory',
  )
}
