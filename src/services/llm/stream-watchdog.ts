import { createParser } from 'eventsource-parser'
import { isEnvTruthy } from '../../utils/env.js'

export class StreamIdleTimeoutError extends Error {
  constructor(
    readonly tier: 'byte' | 'event',
    readonly idleMs: number,
  ) {
    super(
      `Stream idle timeout: no ${tier === 'byte' ? 'bytes' : 'model events'} for ${idleMs}ms`,
    )
    this.name = 'StreamIdleTimeoutError'
  }
}

function watchBytes(baseURL: string): boolean {
  const flag = process.env.CLAUDE_ENABLE_BYTE_WATCHDOG?.trim().toLowerCase()
  if (flag && ['0', 'false', 'no', 'off'].includes(flag)) return false
  const host = URL.parse(baseURL)?.host
  return (
    host === 'api.anthropic.com' ||
    (process.env.USER_TYPE === 'ant' && host === 'api-staging.anthropic.com')
  )
}

const modelEvents = new Set([
  'message_start',
  'message_delta',
  'message_stop',
  'content_block_start',
  'content_block_delta',
  'content_block_stop',
  'completion',
])

/**
 * The Anthropic adapter waits for its first parsed event before returning
 * doStream(). Start both clocks at the response headers so even a stream
 * sending only heartbeats before message_start can time out.
 */
export function watchAnthropicResponse(
  response: Response,
  baseURL: string,
): Response {
  if (
    !response.body ||
    !response.headers.get('content-type')?.includes('text/event-stream')
  ) {
    return response
  }
  const bytes = watchBytes(baseURL)
  const events = isEnvTruthy(process.env.CLAUDE_ENABLE_STREAM_WATCHDOG)
  if (!bytes && !events) return response

  const configured = Number.parseInt(
    process.env.CLAUDE_STREAM_IDLE_TIMEOUT_MS ?? '',
    10,
  )
  const eventMs = configured > 0 ? configured : 90_000
  const byteMs = Math.max(300_000, eventMs)
  let byteTimer: NodeJS.Timeout | undefined
  let eventTimer: NodeJS.Timeout | undefined
  let warning: NodeJS.Timeout | undefined

  function clear() {
    clearTimeout(byteTimer)
    clearTimeout(eventTimer)
    clearTimeout(warning)
  }

  function resetEvents(
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    clearTimeout(warning)
    clearTimeout(eventTimer)
    warning = setTimeout(() => {
      console.warn(`[anthropic] No model events for ${eventMs / 2}ms`)
    }, eventMs / 2).unref()
    eventTimer = setTimeout(() => {
      controller.error(new StreamIdleTimeoutError('event', eventMs))
    }, eventMs).unref()
  }

  function resetBytes(
    controller: TransformStreamDefaultController<Uint8Array>,
  ) {
    clearTimeout(byteTimer)
    byteTimer = setTimeout(() => {
      controller.error(new StreamIdleTimeoutError('byte', byteMs))
    }, byteMs).unref()
  }

  // Parse only when opted in. Comments, ping and incomplete frames count
  // as bytes but do not constitute a model event. Forward the original bytes.
  const decoder = events ? new TextDecoder() : undefined
  let parser: ReturnType<typeof createParser> | undefined
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    start(controller) {
      if (bytes) resetBytes(controller)
      if (events) {
        resetEvents(controller)
        parser = createParser({
          onEvent({ event }) {
            if (event && modelEvents.has(event)) resetEvents(controller)
          },
        })
      }
    },
    transform(chunk, controller) {
      if (bytes && chunk.byteLength) resetBytes(controller)
      if (parser && decoder)
        parser.feed(decoder.decode(chunk, { stream: true }))
      controller.enqueue(chunk)
    },
    flush: clear,
  })
  // A transform error cancels the upstream fetch body without aborting the
  // user's turn or its tools. Also release timers on cancellation and errors.
  void response.body.pipeTo(transform.writable).then(clear, clear)
  const watched = new Response(transform.readable, response)
  Object.defineProperty(watched, 'url', { value: response.url })
  return watched
}
