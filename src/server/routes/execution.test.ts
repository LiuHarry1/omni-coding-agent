import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  bootstrapExecutionPlane,
  getExecutionPlane,
  shutdownExecutionPlane,
} from '../../execution/index.js'
import { createExecutionRouter } from './execution.js'

beforeEach(async () => {
  vi.stubEnv('AUTH_ENABLED', 'false')
  await bootstrapExecutionPlane({ startAuthProxy: false })
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await shutdownExecutionPlane()
})

async function stat(path: string) {
  const req = {
    method: 'GET',
    url: `/environments/fs/stat?${new URLSearchParams({ environmentId: 'local', path })}`,
  } as IncomingMessage
  const res = { writeHead: vi.fn(), end: vi.fn() }
  await createExecutionRouter()(req, res as unknown as ServerResponse)
  return {
    status: res.writeHead.mock.calls[0][0],
    body: JSON.parse(res.end.mock.calls[0][0]),
  }
}

it('preserves local file types and distinguishes missing paths', async () => {
  expect(await stat(import.meta.filename)).toMatchObject({
    status: 200,
    body: { type: 'file' },
  })
  expect(await stat(`${import.meta.filename}.missing`)).toMatchObject({
    status: 404,
    body: { code: 'ENOENT' },
  })
})

it('reports ENOTDIR but not permission errors as missing', async () => {
  const probe = vi.spyOn(getExecutionPlane().workspaces, 'stat')
  probe.mockRejectedValueOnce({ code: 'ENOTDIR' })
  expect(await stat('/file/child')).toMatchObject({
    status: 404,
    body: { code: 'ENOTDIR' },
  })
  probe.mockRejectedValueOnce({ code: 'EACCES' })
  expect((await stat('/private')).status).toBe(500)
})

it('does not stat or disclose missing paths in a hidden environment', async () => {
  vi.stubEnv('AUTH_ENABLED', 'true')
  const probe = vi.spyOn(getExecutionPlane().workspaces, 'stat')
  expect(await stat('/private')).toEqual({
    status: 404,
    body: { error: 'Environment not found' },
  })
  expect(probe).not.toHaveBeenCalled()
})
