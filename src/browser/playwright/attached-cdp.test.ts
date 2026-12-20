import { once } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { connectAttachedCdp } from './attached-cdp.js'

// Exercise the real Playwright initialization sequence without accessing a
// developer's browser. The server only implements the browser-level handshake.
let server: WebSocketServer
async function endpoint(onConnection: (socket: WebSocket) => void) {
  server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  server.on('connection', onConnection)
  await once(server, 'listening')
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('No test port')
  return `ws://127.0.0.1:${address.port}/devtools/browser/test`
}

afterEach(async () => {
  for (const socket of server.clients) socket.terminate()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

function options() {
  return {
    signal: new AbortController().signal,
    handshakeTimeout: 3000,
    onHandshake: vi.fn(),
    initTimeout: 2000,
  }
}

it('does not wait on a pre-existing page that never answers CDP commands', async () => {
  const requests: string[] = []
  const url = await endpoint(socket => {
    socket.on('message', data => {
      const { id, method, sessionId, params } = JSON.parse(data.toString())
      requests.push(method)
      if (sessionId === 'old-page') return
      if (method === 'Target.setAutoAttach') {
        socket.send(
          JSON.stringify({
            method: 'Target.attachedToTarget',
            params: {
              sessionId: 'old-page',
              waitingForDebugger: false,
              targetInfo: {
                targetId: 'existing',
                type: 'page',
                browserContextId: 'default',
                url: 'about:blank',
                title: '',
                attached: true,
              },
            },
          }),
        )
      }
      if (method === 'Target.detachFromTarget')
        requests.push(`detached:${params.sessionId}`)
      const result =
        method === 'Browser.getVersion'
          ? {
              product: 'Chrome/159.0',
              userAgent: 'Chrome/159.0',
              revision: 'test',
            }
          : {}
      socket.send(JSON.stringify({ id, result }))
    })
  })
  const opts = options()
  const browser = await connectAttachedCdp(url, opts)
  try {
    expect(opts.onHandshake).toHaveBeenCalledTimes(1)
    expect(browser.contexts()[0].pages()).toEqual([])
    expect(requests).toContain('detached:old-page')
    expect(requests).not.toContain('Page.enable')
    expect(requests).not.toContain('Target.closeTarget')
  } finally {
    await browser.close()
  }
})

it('releases an unresponsive socket after the shorter initialization timeout', async () => {
  const url = await endpoint(() => {})
  const opts = { ...options(), initTimeout: 150 }
  await expect(connectAttachedCdp(url, opts)).rejects.toThrow(
    'CDP initialization failed',
  )
  expect(opts.onHandshake).toHaveBeenCalledTimes(1)
  await vi.waitFor(() => expect(server.clients.size).toBe(0))
})
