/** Run after npm run build:web: npx tsx src/tests/test-ordered-chat-ui-e2e.ts
 * Real UI, uploads and session storage. Only the model endpoint is simulated.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { findChrome } from '../browser/chrome-path.js'

async function listen(server: Server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert(address && typeof address !== 'string')
  return address.port
}

const seen: string[][] = []
const mock = createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.setHeader('content-type', 'application/json')
    res.end('{"data":[]}')
    return
  }
  let raw = ''
  for await (const chunk of req) raw += chunk
  const { messages, stream } = JSON.parse(raw)
  const content = messages?.at(-1)?.content
  if (Array.isArray(content) && content.some(p => p.type === 'image_url')) {
    seen.push(content.map(p => p.text ?? p.image_url?.url))
  }
  const reply = { role: 'assistant', content: 'Comparison ready' }
  if (!stream) {
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        choices: [{ index: 0, message: reply, finish_reason: 'stop' }],
      }),
    )
    return
  }
  res.setHeader('content-type', 'text/event-stream')
  for (const choice of [
    { delta: reply, finish_reason: null },
    { delta: {}, finish_reason: 'stop' },
  ]) {
    res.write(
      `data: ${JSON.stringify({ choices: [{ index: 0, ...choice }] })}\n\n`,
    )
  }
  res.end('data: [DONE]\n\n')
})

const browser = await chromium.launch({ executablePath: findChrome() })
const page = await browser.newPage()
const home = await mkdtemp(join(tmpdir(), 'baize-ordered-ui-'))
const portProbe = createServer()
const port = await listen(portProbe)
portProbe.close()
const origin = `http://127.0.0.1:${port}`
const profile = {
  provider: 'openai-compatible',
  model: 'mock',
  apiKey: 'test',
  baseURL: `http://127.0.0.1:${await listen(mock)}/v1`,
}
await mkdir(join(home, '.ai-agent'))
await writeFile(
  join(home, '.ai-agent', 'settings.json'),
  JSON.stringify({
    models: { large: profile, medium: profile, small: profile },
    autoMemoryEnabled: false,
    scheduledTasks: { enabled: false },
  }),
)
await writeFile(join(home, 'composer-demo.txt'), 'local fixture')
const agent = spawn(
  process.execPath,
  [
    '--import',
    import.meta.resolve('tsx'),
    fileURLToPath(new URL('../../start.js', import.meta.url)),
  ],
  {
    cwd: home,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      WORKSPACE: home,
      HOST: '127.0.0.1',
      PORT: String(port),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
)
let log = ''
agent.stdout.on('data', data => {
  log += data
})
agent.stderr.on('data', data => {
  log += data
})
const errors: string[] = []
page.on('pageerror', e => errors.push(e.message))
page.setDefaultTimeout(9000)
try {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Agent startup timed out')),
      25000,
    )
    const ready = () => {
      if (log.includes('[server] listening')) {
        clearTimeout(timer)
        resolve()
      }
    }
    ready()
    agent.stdout.on('data', ready)
    agent.once('exit', () => {
      clearTimeout(timer)
      reject(new Error('Agent exited'))
    })
  })
  await page.goto(origin)
  const editor = page.locator('.input-textarea[contenteditable=true]')
  await editor.click()
  await page.keyboard.insertText('/')
  await page.locator('.slash-menu__item').first().waitFor()
  await editor.press('Escape')
  await editor.press('Backspace')
  await page.keyboard.insertText('@composer-demo')
  await page.locator('.at-menu .slash-menu__item').first().waitFor()
  await editor.press('Tab')
  assert.match(await editor.innerText(), /composer-demo.txt/)
  await editor.press('ControlOrMeta+a')
  await page.keyboard.insertText('原页面')
  await editor.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert.equal((await editor.innerText()).trim(), '原页面')
  const images = await page.evaluate(() =>
    ['red', 'blue'].map(color => {
      const canvas = document.createElement('canvas')
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = color
      ctx.fillRect(0, 0, 300, 150)
      return canvas.toDataURL()
    }),
  )
  const addImage = (url: string, kind: string) =>
    editor.evaluate(
      async (el, { url, kind }) => {
        const data = new DataTransfer()
        data.items.add(
          new File([await (await fetch(url)).blob()], 'same.png', {
            type: 'image/png',
          }),
        )
        if (kind === 'paste')
          el.dispatchEvent(
            new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: data,
            }),
          )
        else {
          const box = el.getBoundingClientRect()
          el.dispatchEvent(
            new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              dataTransfer: data,
              clientX: box.right - 3,
              clientY: box.bottom - 3,
            }),
          )
        }
      },
      { url, kind },
    )
  await addImage(images[0], 'paste')
  const thumbnails = editor.locator('.composer-image img')
  await thumbnails.waitFor()
  await editor.press('ControlOrMeta+z')
  await thumbnails.waitFor({ state: 'detached' })
  await editor.press('ControlOrMeta+Shift+z')
  await thumbnails.waitFor()
  await editor.locator('.composer-image').click()
  await page.locator('.lightbox').waitFor()
  await editor.press('Backspace')
  await thumbnails.waitFor({ state: 'detached' })
  await editor.press('ControlOrMeta+z')
  await thumbnails.waitFor()
  await editor.press('ArrowRight')
  await editor.press('Shift+Enter')
  await page.keyboard.insertText('目标页面')
  await addImage(images[1], 'drop')
  await thumbnails.nth(1).waitFor()
  // Directly inserting Chinese skips the browser's marked-text range. Exercise
  // successive IME replacements immediately after an inline image instead.
  const ime = await page.context().newCDPSession(page)
  for (const text of ['q', 'qi', 'qing', "qing'bi", "qing'bi'jiao"]) {
    await ime.send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    })
    assert.ok((await editor.textContent())?.endsWith(text), `IME: ${text}`)
  }
  await page.keyboard.insertText('请比较')
  await ime.detach()
  assert.equal(await editor.textContent(), '原页面目标页面请比较')
  console.log('ok Chinese IME composition after inline images')
  const firstSrc = await thumbnails.first().getAttribute('src')
  const secondBox = await editor.locator('.composer-image').last().boundingBox()
  assert(secondBox)
  await editor
    .locator('.composer-image')
    .first()
    .dragTo(editor.locator('.composer-image').last(), {
      targetPosition: { x: secondBox.width - 3, y: secondBox.height / 2 },
    })
  assert.equal(await thumbnails.last().getAttribute('src'), firstSrc)
  await editor.press('ControlOrMeta+z')
  assert.equal(await thumbnails.first().getAttribute('src'), firstSrc)
  const expected = ['原页面', images[0], '\n目标页面', images[1], '请比较']
  const checkBubble = async () => {
    const bubble = page.locator('.msg-user-ordered')
    await bubble.locator('img').nth(1).waitFor()
    assert.deepEqual(
      await bubble.evaluate(el =>
        Array.from(el.childNodes, n =>
          n.nodeName === 'IMG' ? 'image' : n.textContent,
        ),
      ),
      ['原页面', 'image', '\n目标页面', 'image', '请比较'],
    )
    await page
      .locator('.msg-user-actions-toggle:enabled')
      .waitFor({ state: 'attached' })
  }
  for (const action of ['send', 'Rewind conversation', 'Fork a new session']) {
    if (action !== 'send') {
      await page.locator('.msg-user').hover()
      await page.locator('.msg-user-actions-toggle').click()
      await page.getByRole('menuitem', { name: new RegExp(action) }).click()
      await thumbnails.nth(1).waitFor()
    }
    const previous = seen.length
    const sent = page.waitForRequest(
      r => r.method() === 'POST' && r.url() === `${origin}/chat`,
    )
    await editor.press('Enter')
    const body = (await sent).postDataJSON()
    assert.deepEqual(
      body.message.map((p: { type: string }) => p.type),
      ['text', 'image', 'text', 'image', 'text'],
    )
    for (const part of body.message)
      if (part.type === 'image')
        assert(part.url.startsWith(`/sessions/${body.session_id}/uploads/`))
    await checkBubble()
    assert(seen.length > previous)
    assert.deepEqual(seen.at(-1)?.slice(-5), expected)
    await page.reload()
    await checkBubble()
    console.log(`ok ${action}, ordered model request and session reload`)
  }

  // The two loaded images make this short prompt taller than eight lines.
  const mixed = page.locator('.msg-user').first()
  await mixed.getByRole('button', { name: 'Show more' }).click()
  await mixed.getByRole('button', { name: 'Show less' }).click()

  const sendLines = async (lines: number) => {
    const text = Array.from({ length: lines }, (_, i) => `line ${i}`).join('\n')
    await editor.click()
    await editor.evaluate((el, value) => {
      const data = new DataTransfer()
      data.setData('text/plain', value)
      el.dispatchEvent(
        new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: data,
        }),
      )
    }, text)
    const sent = page.waitForRequest(r => r.url() === `${origin}/chat`)
    await editor.press('Enter')
    assert.equal((await sent).postDataJSON().message, text)
    const row = page.locator('.msg-user').last()
    await row.locator('.msg-user-actions-toggle:enabled').waitFor({
      state: 'attached',
    })
    assert.equal(await row.locator('.msg-user-preview').textContent(), text)
    return row
  }
  const short = await sendLines(8)
  assert.equal(await short.locator('.msg-user-toggle').count(), 0)
  const long = await sendLines(100)
  const preview = long.locator('.msg-user-preview')
  const more = long.getByRole('button', { name: 'Show more' })
  await more.waitFor()
  const height = () => preview.evaluate(el => el.clientHeight)
  const collapsed = await height()
  assert.ok(Math.abs(collapsed - 8 * 14 * 1.6) < 1)
  await more.click()
  const less = long.getByRole('button', { name: 'Show less' })
  await less.waitFor()
  assert.ok((await height()) > 10 * collapsed)
  await page.evaluate(
    () =>
      new Promise(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  assert.ok(await preview.evaluate(el => el.getBoundingClientRect().top >= 0))
  await less.click()
  await more.waitFor()
  assert.equal(await height(), collapsed)
  await more.click()
  await page.reload()
  await more.waitFor()
  assert.equal(await height(), collapsed)
  assert.equal(await page.locator('.msg-assistant .msg-user-toggle').count(), 0)
  console.log('ok user previews, full request, toggle, scroll and reload')

  await page.route(
    '**/chat/uploads*',
    async route => {
      await editor.pressSequentially('new draft')
      await route.fulfill({
        status: 503,
        json: { error: 'Test upload failed' },
      })
    },
    { times: 1 },
  )
  await editor.click()
  await page.keyboard.insertText('retry')
  await addImage(images[0], 'paste')
  await editor.press('Enter')
  await thumbnails.waitFor()
  assert.match(await editor.innerText(), /retry[\s\S]*new draft/)
  console.log('ok failed upload retained image and subsequent edits')

  // The restored image shares the limit, but only files belong in the bar.
  await page.setViewportSize({ width: 680, height: 850 })
  const files = Array.from({ length: 9 }, (_, i) => ({
    name: `project-document-with-a-long-name-${i}.txt`,
    mimeType: 'text/plain',
    buffer: Buffer.from('example'),
  }))
  const picker = page.locator('.input-area input[type=file]')
  const count = page.locator('.attach-btn__count')
  const bar = page.locator('.file-chip-bar')
  await picker.setInputFiles(files)
  assert.equal(await count.textContent(), '10/10')
  assert.equal(await bar.locator('.file-chip').count(), 9)
  const checkFileBar = async () => {
    const layout = await bar.evaluate(el => ({
      horizontalOverflow: el.scrollWidth - el.clientWidth,
      height: el.clientHeight,
      top: el.scrollTop,
      bottom: el.scrollHeight - el.clientHeight - el.scrollTop,
    }))
    assert.equal(layout.horizontalOverflow, 0)
    assert.equal(layout.height, 3 * 32 + 2 * 8)
    assert.ok(layout.top > 0 && Math.abs(layout.bottom) <= 1)
  }
  await checkFileBar()
  await bar.evaluate(el => el.scrollTo(0, 0))
  await bar.getByRole('button', { name: `Remove ${files[0].name}` }).click()
  assert.equal(await count.textContent(), '9/10')
  assert.equal(await bar.evaluate(el => el.scrollTop), 0)
  await picker.setInputFiles(files[0])
  await checkFileBar()
  assert.equal(await thumbnails.count(), 1)
  console.log('ok file wrapping, vertical scrolling, removal and mixed count')
  assert.deepEqual(errors, [])
} catch (error) {
  console.error(
    errors,
    log.slice(-2400),
    (await page.locator('body').innerText()).slice(-600),
  )
  throw error
} finally {
  await browser.close()
  mock.close()
  if (agent.exitCode === null) {
    const exited = once(agent, 'exit')
    agent.kill()
    await exited
  }
  await rm(home, { recursive: true, force: true })
}
