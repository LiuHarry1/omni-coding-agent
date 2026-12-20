import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { expect, it, onTestFinished } from 'vitest'
import {
  createAttachedBackend,
  disconnectAttachedChrome,
} from '../../../browser/backends/attached.js'
import { navigate } from '../../../browser/playwright/actions.js'
import { startFixtureServer } from '../../browser-tool-suite.js'
import { defineScriptSuite } from '../../lib/script-suite.js'

/**
 * Opt-in: `npm run test:browser`.
 *
 * Launches a real Chrome (throwaway profile, never the agent's own) and
 * exercises the isolated backend, the Playwright engine, the extension relay
 * and the real MV3 extension. Needs Chrome installed and a free port for the
 * relay; takes minutes, not seconds.
 */
defineScriptSuite(
  'browser/live',
  [
    'test-browser-live.ts',
    'test-browser-playwright.ts',
    'test-browser-relay.ts',
    'test-extension-e2e.ts',
  ],
  { timeoutMs: 600_000 },
)

it('attaches while an existing Chrome tab has a modal dialog', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'attach-dialog-'))
  try {
    const context = await chromium.launchPersistentContext(profile, {
      channel: 'chrome',
      headless: true,
      args: ['--remote-debugging-port=0'],
      timeout: 15_000,
    })
    try {
      const original = context.pages()[0]
      await original.setContent(
        '<title>Existing</title><button onclick="alert(1)">Open</button>',
      )
      const opened = original.waitForEvent('dialog', { timeout: 5000 })
      const click = original.locator('button').click({ timeout: 10_000 })
      const dialog = await opened
      const backend = await createAttachedBackend({
        userDataDir: profile,
        browser: 'chrome',
        connectWaitMs: 3000,
      })
      try {
        expect(await backend.listTabs()).toEqual([])
        const tab = await backend.createTab(
          'data:text/html,<title>Agent</title>',
        )
        expect(tab.title).toBe('Agent')
      } finally {
        await backend.dispose()
      }
      // The original dialog must still belong to its owner, even after disposal.
      await dialog.dismiss()
      await click
      expect(await original.title()).toBe('Existing')
    } finally {
      await disconnectAttachedChrome()
      await context.close()
    }
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }
}, 35_000)

it('navigates fresh attached blank tabs before any other page action', async () => {
  const profile = mkdtempSync(join(tmpdir(), 'attach-navigate-'))
  onTestFinished(() => rmSync(profile, { recursive: true, force: true }))
  const server = await startFixtureServer()
  onTestFinished(() => server.close())
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    args: ['--remote-debugging-port=0'],
    timeout: 15_000,
  })
  onTestFinished(() => context.close())
  onTestFinished(() => disconnectAttachedChrome())
  const backend = await createAttachedBackend({
    userDataDir: profile,
    browser: 'chrome',
    connectWaitMs: 3000,
  })
  onTestFinished(() => backend.dispose())

  // browser_tabs(new, url) evaluates in the blank document before goto.
  // Passing the URL to createTab instead would hide a lost main context.
  const url = `${server.url}other`
  for (let i = 0; i < 5; i++) {
    const tab = await backend.createTab()
    await navigate(backend, tab.targetId, { url })
    expect(await backend.listTabs()).toEqual([
      { targetId: tab.targetId, url, title: 'Other' },
    ])
    await backend.closeTab(tab.targetId)
  }
}, 30_000)
