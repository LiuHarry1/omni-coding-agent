// Electron test entry point only. The installed client has no mock login flag.
import { app, dialog, shell } from 'electron'
import manifest from '../../../package.json' with { type: 'json' }

if (
  app.isPackaged ||
  !process.env.AI_AGENT_DIR?.startsWith('.baize-reset-e2e-')
)
  throw new Error('Run through the isolated desktop test harness')
manifest.desktopSso = { origin: 'https://desktop.test' }
const originalFetch = globalThis.fetch
const originalDialog = dialog.showMessageBox
dialog.showMessageBox = options =>
  options.title === 'Link local data to Microsoft account'
    ? Promise.resolve({ response: 1 })
    : originalDialog(options)
dialog.showErrorBox = (title, message) => console.error(title, message)
const externalLinks = []
app.fixtureExternalLinks = externalLinks
shell.openExternal = async url => {
  if (!url.startsWith('https://desktop.test/sso/desktop/authorize?')) {
    externalLinks.push(url)
    return
  }
  if (process.env.FIXTURE_WAIT_FOR_CANCEL === '1') return
  const { searchParams } = new URL(url)
  const port = Number(searchParams.get('port'))
  const state = searchParams.get('state')
  await originalFetch(
    `http://127.0.0.1:${port}/callback?state=${state}&code=fixture`,
  )
}
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith('https://desktop.test/sso/desktop/'))
    return originalFetch(url, options)
  if (url.endsWith('/logout')) return new Response(null, { status: 204 })
  if (url.endsWith('/refresh') && process.env.FIXTURE_OFFLINE === '1')
    return new Response(null, { status: 503 })
  return Response.json({
    token: 'fixture',
    user: {
      iss: 'baix-desktop',
      sub: process.env.FIXTURE_SUBJECT || 'alice',
      username: 'Alice',
      email: 'alice@example.com',
    },
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  })
}
await import('../../../desktop/main.mjs')
