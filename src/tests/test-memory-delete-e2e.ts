/** Run: node --import tsx src/tests/test-memory-delete-e2e.ts */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

// Load the router and its worker with no inherited settings or credentials.
if (process.env.BAIZE_MEMORY_DELETE_TEST) {
  assert.equal(process.cwd(), realpathSync(homedir()))
  await test(process.cwd())
} else {
  const home = await mkdtemp(join(tmpdir(), 'baize-memory-delete-'))
  try {
    const child = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), import.meta.filename],
      {
        cwd: home,
        env: {
          PATH: process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          WORKSPACE: home,
          BAIZE_MEMORY_DELETE_TEST: '1',
        },
        stdio: 'inherit',
        timeout: 30000,
      },
    )
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}`
}

async function test(home: string) {
  const { createRouter } = await import('../server/router.js')
  const { bootstrapExecutionPlane, shutdownExecutionPlane } =
    await import('../execution/bootstrap.js')
  const { enqueueKeyedExtract } =
    await import('../services/session-memory/extractQueue.js')
  const { getSessionDataDir, getSessionJsonlPath, getChatUploadsSessionDir } =
    await import('../session/paths.js')
  // One red pixel, including valid PNG checksums.
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const text = 'Please remember that I prefer red icons for dashboards.'
  const reply = { role: 'assistant', content: 'Red icons noted.' }
  const calls: string[] = []
  const mock = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const { stream } = JSON.parse(raw)
    if (!stream) {
      calls.push('title')
      res.setHeader('content-type', 'application/json')
      const choice = { index: 0, message: reply, finish_reason: 'stop' }
      res.end(JSON.stringify({ choices: [choice] }))
      return
    }
    res.setHeader('content-type', 'text/event-stream')
    // Only the extraction fork has seen the completed assistant response.
    if (raw.includes(reply.content)) {
      calls.push('extract')
      res.write(': pending\n\n')
      mock.emit('extract', res)
      return // Only cancellation can close this response.
    }
    calls.push('main')
    assert(raw.includes(text) && raw.includes(`data:image/png;base64,${png}`))
    for (const choice of [
      { delta: reply, finish_reason: null },
      { delta: {}, finish_reason: 'stop' },
    ]) {
      const frame = { choices: [{ index: 0, ...choice }] }
      res.write(`data: ${JSON.stringify(frame)}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  const server = createServer()
  try {
    const profile = {
      provider: 'openai-compatible',
      model: 'mock',
      apiKey: 'test',
      baseURL: `${await listen(mock)}/v1`,
    }
    const app = join(home, '.ai-agent')
    const directory = join(app, 'memory')
    await mkdir(app)
    const settings = {
      models: { large: profile, medium: profile, small: profile },
      autoMemory: { enabled: true, prefetchEnabled: false, directory },
      sessionMemory: { enabled: false },
      scheduledTasks: { enabled: false },
    }
    await writeFile(join(app, 'settings.json'), JSON.stringify(settings))
    await bootstrapExecutionPlane({ startAuthProxy: false })
    server.on('request', createRouter({ staticDir: null }))
    const origin = await listen(server)
    const form = new FormData()
    const image = new Blob([Buffer.from(png, 'base64')], { type: 'image/png' })
    form.append('file', image, 'icon.png')
    const upload = await fetch(`${origin}/chat/uploads`, {
      method: 'POST',
      body: form,
    })
    assert.equal(upload.status, 200)
    const { session_id: id, urls } = await upload.json()
    const [url] = urls
    const session = `${origin}/sessions/${id}`
    const transcript = getSessionJsonlPath(id)
    const data = getSessionDataDir(id)
    const uploads = getChatUploadsSessionDir(id)
    assert(existsSync(transcript) && existsSync(uploads))

    const pending = once(mock, 'extract', {
      signal: AbortSignal.timeout(15000),
    }).catch(() => [])
    const chat = await fetch(`${origin}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session_id: id,
        stream: false,
        message: [
          { type: 'text', text },
          { type: 'image', url },
        ],
      }),
    })
    assert.equal(chat.status, 200)
    assert.equal((await chat.json()).text, reply.content)
    const [stream] = (await pending) as [ServerResponse?]
    assert(stream, 'no auto-memory request after the main turn')
    assert(!stream.destroyed, 'extract closed before DELETE')
    const closed = once(stream, 'close', {
      signal: AbortSignal.timeout(7000),
    }).catch(() => false)
    const before = calls.slice()
    const deleted = await fetch(session, { method: 'DELETE' })
    assert.equal(deleted.status, 200)
    assert.deepEqual(await deleted.json(), { deleted: id })
    assert(await closed, 'DELETE left the auto-memory request open')
    assert(!stream.writableEnded, 'expected the client to abort extraction')

    // A FIFO barrier waits for the cancelled extract to unwind, including retries.
    const barrier = await enqueueKeyedExtract(
      directory,
      { sessionId: 'barrier' },
      true,
      async () => ({ ok: true }),
    )
    assert(barrier.ok)
    assert.equal((await fetch(`${session}/messages`)).status, 404)
    assert.equal((await fetch(origin + url)).status, 404)
    const list = await fetch(`${origin}/sessions`)
    assert.deepEqual((await list.json()).sessions, [])
    for (const path of [transcript, data, uploads])
      assert(!existsSync(path), path)
    assert.deepEqual(calls, before, 'late model call after DELETE')
    console.log('ok DELETE cancelled auto-memory and removed session files')

    // An uncooperative task must not turn a timeout into a destructive success.
    const next = await fetch(`${origin}/chat/uploads`, {
      method: 'POST',
      body: form,
    })
    assert.equal(next.status, 200)
    const {
      session_id: busyId,
      urls: [busyUrl],
    } = await next.json()
    const busySession = `${origin}/sessions/${busyId}`
    let release!: () => void
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const stuck = enqueueKeyedExtract(
      busyId,
      { sessionId: busyId },
      false,
      async () => {
        await gate
        return { ok: true }
      },
    )
    const conflict = await fetch(busySession, { method: 'DELETE' })
    assert.equal(conflict.status, 409)
    assert.equal((await conflict.json()).retryable, true)
    assert(existsSync(getSessionJsonlPath(busyId)))
    assert.equal((await fetch(origin + busyUrl)).status, 200)
    release()
    assert.equal((await stuck).error, 'cancelled')
    assert.equal((await fetch(busySession, { method: 'DELETE' })).status, 200)
    assert.equal((await fetch(origin + busyUrl)).status, 404)
    console.log('ok DELETE timeout retained the session and upload until retry')
  } finally {
    for (const listener of [server, mock]) {
      listener.close()
      listener.closeAllConnections()
    }
    await shutdownExecutionPlane()
  }
}
