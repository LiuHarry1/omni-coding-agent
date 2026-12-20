import { once } from 'node:events'
import {
  chromium,
  type Browser,
  type ConnectOverCDPTransport,
} from 'playwright-core'
import { WebSocket } from 'ws'
import { BrowserError } from '../types.js'

// Chrome may wait minutes for consent. Once it accepts the WebSocket, a
// stalled CDP initialization must not occupy the shared attempt for that long.
const INIT_TIMEOUT_MS = 15_000

export async function connectAttachedCdp(
  endpoint: string,
  options: {
    signal: AbortSignal
    handshakeTimeout: number
    onHandshake: () => void
    initTimeout?: number
  },
): Promise<Browser> {
  const { signal, handshakeTimeout, onHandshake } = options
  signal.throwIfAborted()
  const started = Date.now()
  const socket = new WebSocket(endpoint, {
    handshakeTimeout,
    perMessageDeflate: false,
    // Playwright installs frame listeners after awaiting Page.getFrameTree.
    // Give it a turn before a coalesced Runtime.executionContextCreated event,
    // or the first evaluate on about:blank can wait forever.
    allowSynchronousEvents: false,
  })
  const stop = () => socket.terminate()
  signal.addEventListener('abort', stop, { once: true })
  let phase = 'handshake'
  let skipped = 0
  try {
    await once(socket, 'open')
    phase = 'initialization'
    onHandshake()
    console.info(
      `[browser] attach: WebSocket open in ${Date.now() - started}ms`,
    )

    const transport: ConnectOverCDPTransport = {
      send(message) {
        if (socket.readyState === WebSocket.OPEN)
          socket.send(JSON.stringify(message))
      },
      close: stop,
    }
    socket.on('error', stop)
    socket.once('close', () => transport.onclose?.())
    socket.on('message', data => {
      let message
      try {
        message = JSON.parse(data.toString())
      } catch {
        return stop()
      }
      if (!message || typeof message !== 'object') return stop()
      // Playwright waits for every auto-attached page before returning. A
      // pre-existing tab with a modal dialog can block this indefinitely.
      // No agent tab can exist until connectOverCDP returns. Release only our
      // own debugging session, without closing the tab or touching its dialog.
      if (
        phase === 'initialization' &&
        !message.sessionId &&
        message.method === 'Target.attachedToTarget' &&
        message.params?.targetInfo?.type === 'page' &&
        typeof message.params.sessionId === 'string'
      ) {
        // Playwright allocates positive request IDs. Consume our own replies.
        skipped++
        transport.send({
          id: -skipped,
          method: 'Target.detachFromTarget',
          params: { sessionId: message.params.sessionId },
        })
        return
      }
      if (message.id < 0) return
      transport.onmessage?.(message)
    })

    const browser = await chromium.connectOverCDP(transport, {
      timeout: options.initTimeout ?? INIT_TIMEOUT_MS,
    })
    phase = 'ready'
    console.info(
      `[browser] attach: ready in ${Date.now() - started}ms, skipped ${skipped} existing page(s)`,
    )
    return browser
  } catch (error) {
    stop()
    if (signal.aborted) throw new BrowserError('Browser connection cancelled.')
    const reason = error instanceof Error ? error.name : 'Error'
    console.warn(
      `[browser] attach: ${phase} failed after ${Date.now() - started}ms (${reason})`,
    )
    if (phase === 'handshake') {
      throw new BrowserError(
        'The browser connection did not open. Check that remote debugging is enabled in the running browser and approve the connection if prompted.',
      )
    }
    throw new BrowserError(
      'The browser accepted the connection but CDP initialization failed. ' +
        'Recovery action: retry the browser call once; if it fails again, stop and report the initialization error.',
    )
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
