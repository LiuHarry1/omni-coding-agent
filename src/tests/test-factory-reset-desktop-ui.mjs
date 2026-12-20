import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron as electron } from 'playwright-core'

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
)
const dataRoot = fs.mkdtempSync(path.join(os.homedir(), '.baize-reset-e2e-'))
const appDirName = path.basename(dataRoot)
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'reset-electron-'))
const settingsPath = path.join(dataRoot, 'settings.json')
const workspaceFile = path.join(dataRoot, 'workspace', 'delete-me.txt')
const externalProjectFile = path.join(repoRoot, 'README.md')
const externalProjectContents = fs.readFileSync(externalProjectFile, 'utf-8')
const sso = process.argv.includes('--sso')
let electronApp, holder

try {
  fs.mkdirSync(path.dirname(workspaceFile), { recursive: true })
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ models: { large: { apiKey: 'e2e-secret' } } }),
  )
  fs.writeFileSync(workspaceFile, 'delete me')

  electronApp = await electron.launch({
    args: [
      `--user-data-dir=${profile}`,
      sso ? 'src/tests/fixtures/desktop-sso.mjs' : '.',
    ],
    cwd: repoRoot,
    env: {
      ...process.env,
      AI_AGENT_DIR: appDirName,
      FIXTURE_SUBJECT: 'alice',
      BAIZE_DESKTOP_SSO: sso ? '0' : '1', // runtime variables cannot select a variant
      npm_node_execpath: process.execPath,
      WORKSPACE_SEED_DIR: '',
      WORKSPACE: path.join(dataRoot, 'workspace'),
      HTTP_PROXY: '',
      HTTPS_PROXY: '',
      ALL_PROXY: '',
      NO_PROXY: 'localhost,127.0.0.1,::1',
    },
  })

  const paths = await electronApp.evaluate(({ app }) => ({
    userData: app.getPath('userData'),
    root: app.getPath('home'),
    dir: process.env.AI_AGENT_DIR,
  }))
  // macOS may canonicalize /var/... as /private/var/... in app.getPath().
  assert.equal(
    fs.realpathSync(path.join(paths.root, paths.dir)),
    fs.realpathSync(dataRoot),
  )
  assert.equal(fs.realpathSync(paths.userData), fs.realpathSync(profile))
  let window = await electronApp.firstWindow({ timeout: 60_000 })
  await window.waitForLoadState('domcontentloaded')
  if (sso) {
    const signIn = window.getByRole('button', {
      name: 'Sign in with Microsoft',
    })
    await electronApp.evaluate(() => {
      process.env.FIXTURE_WAIT_FOR_CANCEL = '1'
    })
    await signIn.click()
    await window.getByRole('button', { name: 'Cancel' }).click()
    await signIn.waitFor()
    await electronApp.evaluate(() => {
      delete process.env.FIXTURE_WAIT_FOR_CANCEL
    })
    const opened = electronApp.waitForEvent('window', { timeout: 60_000 })
    await signIn.click()
    await window.getByText('Signed in. Starting BrickWing…').waitFor()
    // A cancel already in transit must not return the UI to an idle login.
    await window.evaluate(() => window.desktop.sso.cancel())
    assert.ok(await signIn.isHidden())
    assert.ok(await window.locator('#cancel').isHidden())
    window = await opened
    await window.waitForURL(/^http:\/\/127\.0\.0\.1:/)
    const origin = new URL(window.url()).origin
    assert.equal((await fetch(`${origin}/capabilities`)).status, 401)
    assert.equal(
      await window.evaluate(async () => (await fetch('/capabilities')).status),
      200,
    )
    // Keep an SSE response open as the desktop locks. Shutdown must finish
    // without waiting for this renderer to disconnect first.
    await window.evaluate(async () => {
      const response = await fetch('/sessions', { method: 'POST', body: '{}' })
      const { session_id } = await response.json()
      const stream = await fetch(`/sessions/${session_id}/live`)
      if (!stream.ok) throw new Error(`Live stream failed: ${stream.status}`)
      window.liveReader = stream.body.getReader()
      await window.liveReader.read()
    })
    // A cached session must not keep local services running after an
    // unsuccessful online check on resume.
    const locked = electronApp.waitForEvent('window', { timeout: 45_000 })
    await electronApp.evaluate(({ powerMonitor }) => {
      process.env.FIXTURE_OFFLINE = '1'
      powerMonitor.emit('resume')
    })
    window = await locked
    await window.getByText(/could not verify your session/).waitFor()
    if (process.platform !== 'win32') {
      assert.match(
        fs.readFileSync(path.join(profile, 'agent-stderr.log'), 'utf8'),
        /\[server\] shutdown complete/,
      )
    }
    await assert.rejects(
      fetch(`${origin}/health`, { signal: AbortSignal.timeout(3000) }),
    )
    await electronApp.evaluate(() => {
      delete process.env.FIXTURE_OFFLINE
    })
    const reopened = electronApp.waitForEvent('window', { timeout: 60_000 })
    await window.getByRole('button', { name: 'Sign in with Microsoft' }).click()
    window = await reopened
    await window.waitForURL(/^http:\/\/127\.0\.0\.1:/)
  }
  const account = window.getByTitle(sso ? 'alice@example.com' : 'Desktop app', {
    exact: true,
  })
  await account.waitFor({ timeout: 45_000 }).catch(async err => {
    console.error('[desktop-e2e] url:', window.url())
    console.error(
      '[desktop-e2e] body:',
      (await window.locator('body').innerText()).slice(0, 2_000),
    )
    throw err
  })
  if (sso) {
    const expectedUrl = new URL('#local-section', window.url()).href
    for (const href of [
      '#local-section',
      'mailto:example@example.invalid',
      'https://example.invalid/docs',
    ]) {
      await window.evaluate(href => {
        const link = document.createElement('a')
        link.href = href
        link.textContent = href
        link.style.cssText = 'position:fixed;top:0;left:0;z-index:99999'
        document.body.appendChild(link)
      }, href)
      const link = window.getByRole('link', { name: href, exact: true })
      await link.click()
      await link.evaluate(node => node.remove())
    }
    assert.equal(window.url(), expectedUrl)
    assert.deepEqual(
      await electronApp.evaluate(({ app }) => app.fixtureExternalLinks),
      ['https://example.invalid/docs'],
    )
  }
  await account.click()
  if (sso) {
    const signedOut = electronApp.waitForEvent('window')
    await window.getByRole('menuitem', { name: 'Sign out' }).click()
    window = await signedOut
    assert.ok(fs.existsSync(workspaceFile))
    await electronApp.evaluate(() => {
      process.env.FIXTURE_SUBJECT = 'bob'
    })
    await window.getByRole('button', { name: 'Sign in with Microsoft' }).click()
    await window.getByText(/belongs to another account/).waitFor()
    await window.getByRole('button', { name: 'Restore initial state' }).click()
  } else {
    await window
      .getByRole('menuitem', { name: 'Restore initial state' })
      .click()
  }

  const dialog = window.getByRole('dialog', { name: 'Restore initial state' })
  await assert.doesNotReject(() => dialog.waitFor())
  const confirmation = dialog.getByLabel(/Type RESET/)
  const resetButton = dialog.getByRole('button', {
    name: 'Delete data and restore',
  })

  await confirmation.fill('wrong')
  assert.equal(await resetButton.isDisabled(), true)
  await confirmation.fill('RESET')
  assert.equal(await resetButton.isEnabled(), true)

  // Exercise the real reset IPC without leaving a relaunched test app behind.
  await electronApp.evaluate(({ app }) => {
    app.relaunch = () => {}
  })
  if (process.platform === 'win32') {
    holder = spawn(
      process.execPath,
      ['-e', 'console.log(process.cwd()); setTimeout(()=>{}, 120000)'],
      { cwd: path.dirname(workspaceFile) },
    )
    const [cwd] = await once(holder.stdout, 'data')
    assert.equal(cwd.toString().trim(), path.dirname(workspaceFile))
    await window.evaluate(() => localStorage.setItem('reset-test', 'keep'))
    await resetButton.click()
    const alert = dialog.getByRole('alert')
    await alert.waitFor({ timeout: 75_000 })
    const message = await alert.innerText()
    assert.match(message, /Windows could not move/)
    assert.doesNotMatch(message, /Error invoking remote method/)
    if (message.includes('PID'))
      assert.ok(message.includes(`PID ${holder.pid}`))
    assert.equal(holder.exitCode, null)
    assert.equal(fs.readFileSync(workspaceFile, 'utf8'), 'delete me')
    assert.equal(
      await window.evaluate(() => localStorage.getItem('reset-test')),
      'keep',
    )
    if (sso) {
      assert.ok(fs.existsSync(path.join(dataRoot, '.desktop-account.json')))
      await assert.rejects(
        window.evaluate(() => globalThis.desktop.getAgentUrl()),
      )
    } else {
      assert.equal(
        await window.evaluate(async () => (await fetch('/health')).status),
        200,
      )
    }
    const exited = once(holder, 'exit')
    holder.kill()
    await exited
    console.log(
      '[ok] external lock preserved data and the correct login state:',
      message,
    )
  }
  const closed = electronApp.waitForEvent('close', { timeout: 30_000 })
  await resetButton.click().catch(() => {
    // Expected when app.exit closes the renderer before Playwright receives
    // the click response.
  })
  await closed
  electronApp = null

  assert.equal(fs.existsSync(settingsPath), false)
  assert.equal(fs.existsSync(workspaceFile), false)
  assert.equal(fs.existsSync(dataRoot), false)
  assert.equal(
    fs.readFileSync(externalProjectFile, 'utf-8'),
    externalProjectContents,
  )
  console.log('[ok] desktop factory reset UI and IPC')
} finally {
  holder?.kill()
  await electronApp?.close().catch(() => {})
  for (const folder of [dataRoot, profile]) {
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  }
}
