/** Offline HTTP/SSE round trip. Run: node --import tsx src/tests/test-image-generation-e2e.ts */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createParser } from 'eventsource-parser'

// The router, settings cache and execution worker must all start in the sandbox.
if (process.env.BAIZE_TEST_IMAGE_HOME) {
  assert.equal(process.cwd(), realpathSync(homedir()))
  await test(process.cwd())
} else {
  const home = await mkdtemp(join(tmpdir(), 'baize-image-'))
  try {
    const child = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), import.meta.filename],
      {
        cwd: home,
        env: {
          HOME: home,
          USERPROFILE: home,
          WORKSPACE: home,
          PATH: process.env.PATH,
          BAIZE_TEST_IMAGE_HOME: home,
        },
        timeout: 30000,
        stdio: 'inherit',
      },
    )
    if (child.error) throw child.error
    process.exitCode = child.status ?? 1
  } finally {
    await rm(home, { force: true, recursive: true })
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
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const server = createServer()
  const requests: string[] = []
  const outputPath = 'assets/cover.png'
  const coverPrompt = `Generate a red pixel at ${outputPath}.`
  let reference = ''
  let round = 0
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString()
    res.setHeader('Content-Type', 'application/json')
    if (req.url?.startsWith('/v1/images/')) {
      assert.equal(req.headers.authorization, 'Bearer image-key')
      requests.push(req.url)
      if (reference) assert.match(raw, /name="image"; filename=/)
      else assert.equal(JSON.parse(raw).model, 'mock-image')
      res.end(JSON.stringify({ data: [{ b64_json: png }] }))
      return
    }
    const body = JSON.parse(raw)
    const reply = { role: 'assistant', content: 'Done.' }
    if (!body.stream) {
      res.end(
        JSON.stringify({
          choices: [{ index: 0, message: reply, finish_reason: 'stop' }],
        }),
      )
      return
    }
    assert(!raw.includes('image-key'))
    const available = body.tools?.some(
      (t: { function: { name: string } }) =>
        t.function.name === 'GenerateImage',
    )
    const unconfigured = raw.includes('Check without vision.')
    assert.equal(available, !unconfigured)
    const call = !unconfigured && ++round % 2 === 1
    if (reference && call) {
      assert(raw.includes('Current image attachment references'))
      assert(raw.includes(reference))
    }
    const projectOutput = raw.includes(coverPrompt)
    if (!call && !unconfigured && !projectOutput)
      assert(raw.includes('Chat URL (not a filesystem path)'))
    const args = reference
      ? { description: 'Edit the pixel', reference_image_paths: [reference] }
      : { description: 'A red pixel' }
    const delta = call
      ? {
          role: 'assistant',
          tool_calls: [
            {
              index: 0,
              id: `pixel-${round}`,
              type: 'function',
              function: {
                name: 'GenerateImage',
                arguments: JSON.stringify(
                  projectOutput ? { ...args, output_path: outputPath } : args,
                ),
              },
            },
          ],
        }
      : reply
    res.setHeader('content-type', 'text/event-stream')
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: call ? 'tool_calls' : 'stop' },
    ]) {
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`,
      )
    }
    res.end('data: [DONE]\n\n')
  })
  try {
    const baseURL = `${await listen(provider)}/v1`
    const chat = {
      provider: 'openai-compatible',
      model: 'mock',
      apiKey: 'chat-key',
      baseURL,
    }
    const dir = join(home, '.ai-agent')
    await mkdir(dir)
    const writeSettings = (vision?: typeof chat) =>
      writeFile(
        join(dir, 'settings.json'),
        JSON.stringify({
          models: { large: chat, medium: chat, small: chat, vision },
          autoMemory: { enabled: false },
          sessionMemory: { enabled: false },
          scheduledTasks: { enabled: false },
          toolUseSummaries: false,
        }),
      )
    await writeSettings()
    await bootstrapExecutionPlane({ startAuthProxy: false })
    server.on('request', createRouter({ staticDir: null }))
    const origin = await listen(server)
    const request = (path: string, body: object, method = 'POST') =>
      fetch(origin + path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      })
    const before = await request('/chat', {
      message: 'Check without vision.',
      stream: false,
    })
    assert.equal((await before.json()).text, 'Done.')
    assert.deepEqual(requests, [])
    await writeSettings({ ...chat, model: 'mock-image', apiKey: 'image-key' })
    const settings = await fetch(`${origin}/settings`)
    assert.equal(settings.status, 200)
    assert.doesNotMatch(
      await settings.text(),
      /mock-image|image-key|imageGeneration/,
    )
    assert.equal(
      (await fetch(`${origin}/settings/image-generation`)).status,
      404,
    )
    assert.equal(
      (await request('/settings/image-generation', { enabled: false }, 'PATCH'))
        .status,
      404,
    )
    assert.equal(
      (await request('/settings/image-generation/test', {})).status,
      404,
    )
    const first = await request('/chat', {
      message: 'Generate a red pixel.',
      stream: true,
    })
    assert.equal(first.status, 200)
    const id = first.headers.get('x-session-id')
    assert(id)
    const events = await first.text()
    assert.match(events, /tool_progress/)
    assert.match(events, /mock-image · 1024x1024 · medium/)
    assert(!events.includes(png))
    const history = await (
      await fetch(`${origin}/sessions/${id}/messages`)
    ).text()
    reference =
      history.match(/\/sessions\/[\w-]+\/uploads\/[\w-]+\.png/)?.[0] ?? ''
    assert(reference.startsWith(`/sessions/${id}/uploads/`))
    assert(!history.includes(png))
    const original = await fetch(origin + reference)
    assert.equal(
      Buffer.from(await original.arrayBuffer()).toString('base64'),
      png,
    )
    const second = await request('/chat', {
      session_id: id,
      stream: false,
      message: [
        { type: 'image', url: reference },
        { type: 'text', text: 'Edit this pixel.' },
      ],
    })
    assert.equal(second.status, 200)
    assert.equal((await second.json()).text, 'Done.')
    assert.deepEqual(requests, ['/v1/images/generations', '/v1/images/edits'])
    console.log('ok settings → chat SSE → original PNG → follow-up edit')

    reference = ''
    const generateCover = async () => {
      const response = await request('/chat', {
        message: coverPrompt,
        stream: true,
      })
      assert.equal(response.status, 200)
      const results: string[] = []
      createParser({
        onEvent({ event, data }) {
          if (event === 'tool_result') results.push(data)
        },
      }).feed(await response.text())
      assert.equal(results.length, 1)
      return JSON.parse(results[0])
    }
    const file = join(home, outputPath)
    const priorRequests = requests.length
    const saved = await generateCover()
    assert(!saved.is_error, saved.result)
    assert.equal(saved.tool_use_result.projectPath, outputPath)
    assert.equal(saved.tool_use_result.saveError, undefined)
    assert.deepEqual(await readFile(file), Buffer.from(png, 'base64'))
    assert.deepEqual(requests.slice(priorRequests), ['/v1/images/generations'])

    // Distinct bytes make an accidental overwrite observable even with a fixed mock PNG.
    const existing = Buffer.from('user-edited cover')
    await writeFile(file, existing)
    const conflict = await generateCover()
    assert.equal(conflict.is_error, true)
    assert.match(conflict.result, /already exists/i)
    assert.deepEqual(await readFile(file), existing)
    assert.equal(
      requests.length,
      priorRequests + 1,
      'Conflict must not re-bill',
    )
    console.log('ok output_path → exact PNG bytes → conflict before billing')
  } finally {
    for (const listener of [server, provider]) {
      listener.close()
      listener.closeAllConnections()
    }
    await shutdownExecutionPlane()
  }
}
