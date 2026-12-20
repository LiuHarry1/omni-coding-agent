import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { test } from 'node:test'
import { createClient, ServiceUnavailableError } from './client.mjs'

const origin = 'https://signin.example.invalid'
const now = Math.floor(Date.now() / 1000)
const user = {
  iss: 'baix-desktop',
  sub: 'opaque:user-1',
  email: 'user@example.invalid',
  username: 'Example User',
}
const session = { token: 'opaque-token', user, expires_at: now + 600 }

function safeFailure(error) {
  assert.equal(error.constructor, Error)
  assert.equal(error.message, 'Desktop sign-in request failed')
  assert.equal(error.cause, undefined)
  return true
}

function mockBrowser(t) {
  const opened = Promise.withResolvers()
  const controller = new AbortController()
  t.after(() => controller.abort())
  const client = createClient({
    origin,
    openExternal: opened.resolve,
  })
  const result = client.login({ signal: controller.signal })
  return {
    controller,
    result,
    url: opened.promise.then(value => new URL(value)),
  }
}

function callback(port, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, agent: false, ...options },
      res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => {
          text += chunk
        })
        res.on('error', reject)
        res.on('end', () =>
          resolve({ status: res.statusCode, text, headers: res.headers }),
        )
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function assertPost(call, action, body) {
  const [url, options] = call.arguments
  assert.equal(String(url), `${origin}/sso/desktop/${action}`)
  assert.equal(options.method, 'POST')
  assert.equal(options.redirect, 'error')
  assert.equal(options.credentials, 'omit')
  assert.equal(options.cache, 'no-store')
  assert.equal(
    new Headers(options.headers).get('content-type'),
    'application/json',
  )
  assert.deepEqual(JSON.parse(options.body), body)
}

test('login opens a PKCE URL, accepts only the intended loopback callback once and exchanges the code', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(session),
  )
  const login = mockBrowser(t)
  const url = await login.url
  assert.equal(url.origin, origin)
  assert.equal(url.pathname, '/sso/desktop/authorize')
  const { port, state, code_challenge } = Object.fromEntries(url.searchParams)
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    port,
    state,
    code_challenge,
    code_challenge_method: 'S256',
  })
  assert.ok(Number(port) > 0 && Number(port) <= 65535)
  assert.match(state, /^[\w-]{43}$/)
  assert.match(code_challenge, /^[\w-]{43}$/)
  const path = `/callback?state=${state}&code=temporary%2Bcode`
  for (const [badPath, options] of [
    ['/callback?state=wrong&code=bad'],
    ['/callback?code=bad'],
    [`/callback?state=${state}`],
    [`${path}&state=wrong`],
    [`${path}&code=another`],
    [path.replace('callback', 'other')],
    [path, { method: 'POST' }],
    [path, { headers: { host: 'example.invalid' } }],
  ]) {
    assert.ok((await callback(port, badPath, options)).status >= 400)
  }
  assert.equal(post.mock.callCount(), 0)
  const response = await callback(port, path)
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.ok(
    !response.text.includes(state) && !response.text.includes('temporary'),
  )
  assert.deepEqual(await login.result, session)
  assert.equal(post.mock.callCount(), 1)
  const [call] = post.mock.calls
  const { code_verifier } = JSON.parse(call.arguments[1].body)
  assert.match(code_verifier, /^[\w-]{43}$/)
  assert.notEqual(code_verifier, state)
  assert.equal(
    createHash('sha256').update(code_verifier).digest('base64url'),
    code_challenge,
  )
  assertPost(call, 'token', { code: 'temporary+code', code_verifier })
  await assert.rejects(callback(port, path), { code: 'ECONNREFUSED' })
})

test('matching authorization denial closes the listener without exchanging a code', async t => {
  const post = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(session),
  )
  const login = mockBrowser(t)
  const { port, state } = Object.fromEntries((await login.url).searchParams)
  const denied = assert.rejects(login.result, /denied/)
  const path = `/callback?state=${state}&error=access_denied&code=ignored`
  assert.equal((await callback(port, path)).status, 400)
  await denied
  await assert.rejects(callback(port, path), { code: 'ECONNREFUSED' })
  assert.equal(post.mock.callCount(), 0)
})

test('aborted logins never open a browser or leave a listener behind', async t => {
  const openExternal = t.mock.fn()
  const client = createClient({ origin, openExternal })
  await assert.rejects(client.login({ signal: AbortSignal.abort() }), {
    name: 'AbortError',
  })
  const controller = new AbortController()
  const pending = client.login({ signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  const login = mockBrowser(t)
  const port = (await login.url).searchParams.get('port')
  login.controller.abort()
  await assert.rejects(login.result, { name: 'AbortError' })
  await assert.rejects(callback(port, '/'), { code: 'ECONNREFUSED' })
  assert.equal(openExternal.mock.callCount(), 0)
})

test('browser failure and callback timeout close listeners', async t => {
  let port
  const client = createClient({
    origin,
    openExternal(url) {
      port = new URL(url).searchParams.get('port')
      throw new Error(url)
    },
  })
  await assert.rejects(client.login(), {
    message: 'Unable to open the sign-in browser',
  })
  await assert.rejects(callback(port, '/'), { code: 'ECONNREFUSED' })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const login = mockBrowser(t)
  port = (await login.url).searchParams.get('port')
  t.mock.timers.tick(5 * 60_000)
  await assert.rejects(login.result, { name: 'Error', message: /timed out/ })
  await assert.rejects(callback(port, '/'), { code: 'ECONNREFUSED' })
})

function stallRequest(t) {
  const started = Promise.withResolvers()
  t.mock.method(
    globalThis,
    'fetch',
    (_, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        })
        started.resolve(signal)
      }),
  )
  return started.promise
}

test('cancellation interrupts a pending code exchange', async t => {
  const started = stallRequest(t)
  const login = mockBrowser(t)
  const { port, state } = Object.fromEntries((await login.url).searchParams)
  await callback(port, `/callback?state=${state}&code=token`)
  const signal = await started
  login.controller.abort()
  await assert.rejects(login.result, { name: 'AbortError' })
  assert.equal(signal.aborted, true)
})

test('refresh returns only the online session fields; logout accepts 200 or 204', async t => {
  const responses = [
    Response.json({ ...session, extra: true, user: { ...user, extra: true } }),
    new Response('OK'),
    new Response(null, { status: 204 }),
  ]
  const post = t.mock.method(globalThis, 'fetch', async () => responses.shift())
  const client = createClient({ origin })
  assert.deepEqual(Object.keys(client).sort(), ['login', 'logout', 'refresh'])
  assert.deepEqual(await client.refresh('previous'), session)
  assertPost(post.mock.calls[0], 'refresh', { token: 'previous' })
  for (const index of [1, 2]) {
    assert.equal(await client.logout(session.token), undefined)
    assertPost(post.mock.calls[index], 'logout', { token: session.token })
  }
})

test('invalid or oversized tokens are never sent', async t => {
  const client = createClient({ origin })
  const post = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(session),
  )
  for (const token of [null, 42, '', ' ', 'x\ny', 'x'.repeat(65537)]) {
    await assert.rejects(client.refresh(token), /Invalid desktop token/)
    await assert.rejects(client.logout(token), /Invalid desktop token/)
  }
  assert.equal(post.mock.callCount(), 0)
})

test('redirects, refusals and invalid responses fail without exposing sensitive data', async t => {
  const client = createClient({ origin })
  const responses = [
    ...[204, 302, 401, 403, 429].map(status => new Response(null, { status })),
    new Response('secret invalid JSON'),
    new Response(Uint8Array.of(0xff)),
    Response.json(null),
    Response.json({ token: 'secret' }),
    Response.json({ ...session, token: 1 }),
    Response.json({ ...session, token: '' }),
    Response.json({ ...session, token: 'x'.repeat(65536) }),
    Response.json({ ...session, user: null }),
    ...[
      { iss: 'other' },
      { sub: undefined },
      { sub: ' ' },
      { username: 1 },
      { username: 'a\nb' },
      { email: 'invalid' },
      { email: null },
    ].map(fields =>
      Response.json({ ...session, user: { ...user, ...fields } }),
    ),
    ...[undefined, now - 1, now, now + 1.5, String(now + 600), 2 ** 53].map(
      expires_at => Response.json({ ...session, expires_at }),
    ),
  ]
  const post = t.mock.method(
    globalThis,
    'fetch',
    async () => new Response(null, { status: 401 }),
  )
  for (const response of responses) {
    post.mock.mockImplementationOnce(async () => response)
    await assert.rejects(client.refresh('secret'), safeFailure)
  }
  await assert.rejects(client.logout('secret'), safeFailure)
})

test('5xx failures allow a later online retry but never return a cached session', async t => {
  const client = createClient({ origin })
  let status = 200
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(session, { status }),
  )
  assert.deepEqual(await client.refresh('previous'), session)
  for (status of [500, 503, 599]) {
    await assert.rejects(client.refresh(session.token), ServiceUnavailableError)
    await assert.rejects(client.logout(session.token), ServiceUnavailableError)
  }
  const login = mockBrowser(t)
  const { port, state } = Object.fromEntries((await login.url).searchParams)
  const failed = assert.rejects(login.result, ServiceUnavailableError)
  await callback(port, `/callback?state=${state}&code=temporary`)
  await failed
})

test('only known connectivity errors and network timeouts are retryable, not TLS errors', async t => {
  const client = createClient({ origin })
  let cause
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed', { cause })
  })
  for (const code of [
    'ENOTFOUND',
    'ENETUNREACH',
    'ECONNRESET',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'ETIMEDOUT',
  ]) {
    cause = { code }
    await assert.rejects(client.refresh('token'), ServiceUnavailableError)
  }
  cause = new AggregateError([{ code: 'ENETUNREACH' }, { code: 'ETIMEDOUT' }])
  await assert.rejects(client.refresh('token'), ServiceUnavailableError)
  for (cause of [
    undefined,
    { code: 'CERT_HAS_EXPIRED' },
    { code: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
    new AggregateError([{ code: 'ENETUNREACH' }, { code: 'CERT_HAS_EXPIRED' }]),
  ]) {
    await assert.rejects(client.refresh('token'), safeFailure)
  }
})

test('request deadline aborts a stalled refresh', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = stallRequest(t)
  const result = createClient({ origin }).refresh('token')
  const signal = await started
  t.mock.timers.tick(15_000)
  await assert.rejects(result, ServiceUnavailableError)
  assert.equal(signal.aborted, true)
})

test('request deadline also covers a stalled response body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const reading = Promise.withResolvers()
  t.mock.method(
    globalThis,
    'fetch',
    async (_, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            signal.addEventListener(
              'abort',
              () => controller.error(signal.reason),
              { once: true },
            )
          },
          pull() {
            reading.resolve()
          },
        }),
      ),
  )
  const result = createClient({ origin }).refresh('token')
  await reading.promise
  t.mock.timers.tick(15_000)
  await assert.rejects(result, ServiceUnavailableError)
})

test('configuration requires a bare HTTPS origin', () => {
  for (const invalid of [
    'not a URL',
    'http://example.invalid',
    `${origin}/other`,
    `${origin}?query`,
    'https://user@example.invalid',
  ]) {
    assert.throws(() => createClient({ origin: invalid }), {
      message: 'Expected an HTTPS sign-in origin',
    })
  }
})
