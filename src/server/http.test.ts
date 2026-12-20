import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_BODY_SIZE, readBody, setCORS } from './http.js'
import { createSkillsApi } from './skills-api.js'
import { createWorkspaceRouter } from './workspace/router.js'

describe('JSON request bodies', () => {
  function request(...chunks: Buffer[]) {
    return Readable.from(chunks) as IncomingMessage
  }

  it('allows empty bodies only when requested, not whitespace or malformed JSON', async () => {
    await expect(readBody(request())).rejects.toThrow('Invalid JSON')
    await expect(readBody(request(), { allowEmpty: true })).resolves.toEqual({})
    await expect(
      readBody(request(Buffer.from(' ')), { allowEmpty: true }),
    ).rejects.toThrow('Invalid JSON')
  })

  it('counts bytes across chunks and accepts the exact limit', async () => {
    const data = Buffer.from('{"path":"中文"}')
    const chunks = [data.subarray(0, 10), data.subarray(10)]
    await expect(
      readBody(request(...chunks), { maxBytes: data.length }),
    ).resolves.toEqual({ path: '中文' })
    await expect(
      readBody(request(...chunks), { maxBytes: data.length - 1 }),
    ).rejects.toThrow('Body too large')
  })

  it.each([
    ['/skills/test/invoke', 4],
    ['/workspace/file', 6],
  ] as const)('preserves the separate size limit on %s', async (url, mib) => {
    const handler = url.startsWith('/skills')
      ? createSkillsApi({
          runAgent: async () => {
            throw new Error('unexpected invocation')
          },
        })
      : createWorkspaceRouter({ root: process.cwd() })
    const padding = Buffer.alloc(mib * 1024 * 1024, ' ')
    // Invalid JSON at the boundary keeps this test independent of disk and model configuration.
    for (const extra of [0, 1]) {
      const req = Object.assign(request(padding, Buffer.alloc(extra, ' ')), {
        method: 'POST',
        url,
      })
      let error: string | undefined
      const res = {
        writeHead() {},
        end(body: string) {
          error = JSON.parse(body).error
        },
      } as unknown as ServerResponse
      await handler(req, res)
      expect(error).toBe(extra ? 'Body too large' : 'Invalid JSON')
    }
    expect(MAX_BODY_SIZE).toBe(20 * 1024 * 1024)
  })
})

const previous = {
  AUTH_ENABLED: process.env.AUTH_ENABLED,
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS,
  BAIZE_ALLOW_ANY_ORIGIN: process.env.BAIZE_ALLOW_ANY_ORIGIN,
}

function headersFor(origin: string, host = '127.0.0.1:4567') {
  const headers = new Map<string, string>()
  const response = {
    setHeader: (name: string, value: string) => {
      headers.set(name.toLowerCase(), value)
    },
  } as unknown as ServerResponse
  const request = {
    headers: { origin, host },
  } as IncomingMessage
  setCORS(response, request)
  return headers
}

describe('CORS defaults', () => {
  beforeEach(() => {
    delete process.env.AUTH_ENABLED
    delete process.env.ALLOWED_ORIGINS
    delete process.env.BAIZE_ALLOW_ANY_ORIGIN
  })

  afterEach(() => {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  })

  it('allows loopback development origins but not arbitrary websites', () => {
    expect(
      headersFor('http://localhost:8090').get('access-control-allow-origin'),
    ).toBe('http://localhost:8090')
    expect(
      headersFor('https://untrusted.example').has(
        'access-control-allow-origin',
      ),
    ).toBe(false)
  })

  it('requires same-origin or an explicit allowlist when auth is enabled', () => {
    process.env.AUTH_ENABLED = 'true'
    expect(
      headersFor('https://agent.example', 'agent.example').get(
        'access-control-allow-origin',
      ),
    ).toBe('https://agent.example')
    expect(
      headersFor('https://app.example', 'agent.example').has(
        'access-control-allow-origin',
      ),
    ).toBe(false)

    process.env.ALLOWED_ORIGINS = 'https://app.example'
    expect(
      headersFor('https://app.example', 'agent.example').get(
        'access-control-allow-origin',
      ),
    ).toBe('https://app.example')
  })

  it('supports an explicit wide-open development override', () => {
    process.env.BAIZE_ALLOW_ANY_ORIGIN = 'true'
    expect(
      headersFor('https://any.example').get('access-control-allow-origin'),
    ).toBe('*')
  })
})
