import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { EventBus } from '../core/event-bus.js'

vi.mock('./session.js', () => ({
  getSession: () => ({ id: 'local' }),
  canAccessSession: () => true,
}))
vi.mock('../session/store.js', () => ({ isTurnActive: () => true }))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetModules()
})

async function setup(profile: string) {
  vi.stubEnv('BAIZE_RUNTIME_PROFILE', profile)
  vi.stubEnv('ANALYTICS_URL', 'https://analytics.invalid')
  vi.stubEnv('ANALYTICS_APP_VERSION', '1.0.0')
  vi.stubEnv('ANALYTICS_PREVIEWS', 'true')
  const bodies: string[] = []
  vi.stubGlobal('fetch', async (_url: string, { body }: { body: string }) => {
    bodies.push(body)
    return new Response(null)
  })
  return { bodies, ...(await import('./telemetry.js')) }
}

it('keeps Cloud identity and event keys unchanged', async () => {
  const t = await setup('cloud')
  const ctx = { sessionId: 's', userEmail: 'user@example.invalid' }
  const bus = new EventBus()
  t.attachUsageTelemetry(bus, ctx)
  bus.emit('usage', { step: 2 })
  t.reportUserQuestion(ctx, 3, 'question')
  await t.flushUsage()
  expect(JSON.parse(t.bodies[0]!).records[0].event_id).toBe('s:2')
  expect(JSON.parse(t.bodies[1]!).events[0]).toMatchObject({
    event_id: 's:q:3',
    user_email: ctx.userEmail,
    payload: { preview: 'question' },
  })
  expect(t.bodies.join('')).not.toContain('client_type')
})

it('reports only consumed Desktop follow-ups, once', async () => {
  const t = await setup('desktop')
  const { handleSessionQueue } = await import('./routes/session-queue.js')
  const { takeQueuedCommands } =
    await import('../utils/attachments/queued-commands.js')
  for (const id of ['cancel', 'accepted', 'accepted', '']) {
    const req = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ id, message: id }))]),
      {
        method: id ? 'POST' : 'DELETE',
        url: '/sessions/local/queue' + (id ? '' : '/cancel'),
      },
    ) as unknown as IncomingMessage
    await handleSessionQueue(req, {
      writeHead() {},
      end() {},
    } as unknown as ServerResponse)
  }
  await t.flushUsage()
  expect(t.bodies).toHaveLength(0)
  takeQueuedCommands('local', undefined)
  await t.flushUsage()
  expect(
    JSON.parse(t.bodies[0]!).events.map((e: { payload: unknown }) => e.payload),
  ).toEqual([{ preview: 'accepted' }])
})
