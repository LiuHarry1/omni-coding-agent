import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'

const CALLBACK_TIMEOUT = 5 * 60_000
const REQUEST_TIMEOUT = 15_000
const MAX_RESPONSE = 64 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

export class ServiceUnavailableError extends Error {
  constructor() {
    super('Desktop sign-in service is unavailable')
    this.name = 'ServiceUnavailableError'
  }
}

function validText(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
  )
}

function validToken(token) {
  return validText(token) && Buffer.byteLength(token) <= MAX_RESPONSE
}

// A fetch TypeError can also mean TLS verification failed. Only known
// connectivity failures qualify for a later online retry.
const networkCodes = new Set([
  'ENETDOWN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

function isNetworkFailure(error) {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isNetworkFailure)
  return networkCodes.has(error?.code)
}

function cancelled() {
  return new DOMException('Desktop sign-in cancelled', 'AbortError')
}

async function readSession(response) {
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.length
    if (size > MAX_RESPONSE) throw new Error('Oversized sign-in response')
    chunks.push(chunk)
  }
  // Only the server validates the JWT. Treat it as opaque here.
  const { token, user, expires_at } = JSON.parse(
    utf8.decode(Buffer.concat(chunks)),
  )
  const { iss, sub, email, username } = user ?? {}
  if (
    !validToken(token) ||
    iss !== 'baix-desktop' ||
    !validText(sub) ||
    !validText(email) ||
    !/^[^\s@]+@[^\s@]+$/u.test(email) ||
    !validText(username) ||
    !Number.isSafeInteger(expires_at) ||
    expires_at <= Math.floor(Date.now() / 1000)
  ) {
    throw new Error('Invalid sign-in response')
  }
  return { token, user: { iss, sub, email, username }, expires_at }
}

async function post(origin, action, body, signal) {
  if (signal?.aborted) throw cancelled()
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), REQUEST_TIMEOUT)
  try {
    const response = await fetch(`${origin}/sso/desktop/${action}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      cache: 'no-store',
      credentials: 'omit',
      signal: signal
        ? AbortSignal.any([signal, deadline.signal])
        : deadline.signal,
    })
    if (action === 'logout' || response.status !== 200) {
      response.body?.cancel().catch(() => {})
      if (action === 'logout' && [200, 204].includes(response.status)) return
      if (response.status >= 500 && response.status < 600)
        throw new ServiceUnavailableError()
      throw new Error('Sign-in request rejected')
    }
    const session = await readSession(response)
    if (signal?.aborted) throw cancelled()
    return session
  } catch (error) {
    if (signal?.aborted) throw cancelled()
    if (error instanceof ServiceUnavailableError) throw error
    if (deadline.signal.aborted || isNetworkFailure(error?.cause ?? error))
      throw new ServiceUnavailableError()
    // eslint-disable-next-line preserve-caught-error -- parse errors can contain raw token data
    throw new Error('Desktop sign-in request failed')
  } finally {
    clearTimeout(timer)
  }
}

function getCode(origin, openExternal, challenge, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) throw cancelled()
    const state = randomBytes(32).toString('base64url')
    let host
    let done = false
    const server = createServer((req, res) => {
      const reply = (status, text) => {
        res.writeHead(status, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'",
          Connection: 'close',
        })
        res.end(text)
      }
      if (
        done ||
        req.method !== 'GET' ||
        req.headers.host !== host ||
        !req.url.startsWith('/callback?')
      ) {
        return reply(404, 'Not found')
      }
      const params = new URLSearchParams(req.url.slice('/callback?'.length))
      if (
        params.getAll('state').length !== 1 ||
        params.get('state') !== state
      ) {
        return reply(400, 'Invalid callback')
      }
      if (params.has('error')) {
        reply(400, 'Sign-in failed. You can close this tab.')
        return finish(new Error('Desktop sign-in was denied'))
      }
      const codes = params.getAll('code')
      if (codes.length !== 1 || !validText(codes[0]))
        return reply(400, 'Invalid callback')
      reply(
        200,
        'Return to BrickWing to finish signing in. You can close this tab.',
      )
      finish(null, codes[0])
    })

    function finish(error, code) {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      server.close()
      server.closeAllConnections()
      if (error) reject(error)
      else resolve(code)
    }

    const abort = () => finish(cancelled())
    const timer = setTimeout(
      () => finish(new Error('Desktop sign-in timed out')),
      CALLBACK_TIMEOUT,
    )
    signal?.addEventListener('abort', abort, { once: true })
    server.on('error', () =>
      finish(new Error('Unable to listen for desktop sign-in')),
    )
    server.listen(0, '127.0.0.1', async () => {
      if (done) return server.close()
      const { port } = server.address()
      host = `127.0.0.1:${port}`
      const params = new URLSearchParams({
        port: String(port),
        state,
        code_challenge: challenge,
        code_challenge_method: 'S256',
      })
      try {
        await openExternal(`${origin}/sso/desktop/authorize?${params}`)
      } catch {
        finish(new Error('Unable to open the sign-in browser'))
      }
    })
  })
}

export function createClient({ origin, openExternal }) {
  const url = URL.parse(origin)
  if (
    url?.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.href !== `${url.origin}/`
  ) {
    throw new Error('Expected an HTTPS sign-in origin')
  }
  return {
    async login({ signal } = {}) {
      const code_verifier = randomBytes(32).toString('base64url')
      const challenge = createHash('sha256')
        .update(code_verifier)
        .digest('base64url')
      const code = await getCode(url.origin, openExternal, challenge, signal)
      return post(url.origin, 'token', { code, code_verifier }, signal)
    },
    async refresh(token) {
      if (!validToken(token)) throw new Error('Invalid desktop token')
      return post(url.origin, 'refresh', { token })
    },
    async logout(token) {
      if (!validToken(token)) throw new Error('Invalid desktop token')
      await post(url.origin, 'logout', { token })
    },
  }
}
