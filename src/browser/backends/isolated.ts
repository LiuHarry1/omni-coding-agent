/**
 * Phase-1 backend: a Chrome instance we launch and own.
 *
 * We use `playwright-core` purely as a CDP transport + process babysitter —
 * `channel: 'chrome'` reuses the system Chrome so there is no browser download,
 * and a dedicated `userDataDir` keeps the agent out of the user's real profile.
 * Because we launch the process ourselves, `--remote-debugging-*` is our own
 * flag and Chrome 144's "Allow remote debugging?" modal never appears.
 *
 * Launching Chrome lives here. The Playwright layer in `src/browser/playwright/`
 * reuses the Page objects this backend already owns.
 */

import type { BrowserContext, CDPSession, Page } from 'playwright-core'
import { chromium } from 'playwright-core'
import { BrowserError, type BrowserBackend, type BrowserTab } from '../types.js'

const pagesByBackend = new WeakMap<BrowserBackend, Map<string, TabEntry>>()

/** The Playwright Page for a tab this backend launched, if it is still open. */
export function getIsolatedPage(
  backend: BrowserBackend,
  targetId: string,
): Page | undefined {
  return pagesByBackend.get(backend)?.get(targetId)?.page
}

/**
 * Observe every CDP event on a tab's backend session — the isolated
 * equivalent of chrome.debugger.onEvent, used to simulate the extension.
 * CDPSession has no wildcard listener, so this wraps its emit.
 */
export function onIsolatedCdpEvent(
  backend: BrowserBackend,
  targetId: string,
  listener: (method: string, params: unknown) => void,
): void {
  const session = pagesByBackend.get(backend)?.get(targetId)?.session as
    | { emit: (event: string | symbol, ...args: unknown[]) => boolean }
    | undefined
  if (!session) throw new BrowserError(`Unknown tab "${targetId}".`)
  const emit = session.emit.bind(session)
  session.emit = (event, ...args) => {
    if (typeof event === 'string' && event.includes('.'))
      listener(event, args[0])
    return emit(event, ...args)
  }
}

export interface IsolatedBackendOptions {
  userDataDir: string
  headless?: boolean
  channel?: string
  viewport?: { width: number; height: number }
  deviceScaleFactor?: number
}

interface TabEntry {
  page: Page
  session: CDPSession
}

export async function createIsolatedBackend(
  opts: IsolatedBackendOptions,
): Promise<BrowserBackend> {
  const viewport = opts.viewport ?? { width: 1280, height: 800 }

  let context: BrowserContext
  try {
    context = await chromium.launchPersistentContext(opts.userDataDir, {
      channel: opts.channel ?? 'chrome',
      headless: opts.headless ?? false,
      viewport,
      deviceScaleFactor: opts.deviceScaleFactor,
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-search-engine-choice-screen',
        // Chrome's "restore pages?" bubble after an unclean agent shutdown
        // would otherwise sit on top of every screenshot.
        '--hide-crash-restore-bubble',
      ],
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    throw new BrowserError(
      `Failed to launch Chrome (channel "${opts.channel ?? 'chrome'}"): ${message}. ` +
        'Install Google Chrome, or set browser.channel in settings (e.g. "chromium", "msedge").',
    )
  }

  return createContextBackend(context, {
    kind: 'isolated',
    ownTabsOnly: false,
    dispose: () => context.close(),
  })
}

export interface ContextBackendOptions {
  kind: 'isolated' | 'attached'
  /**
   * List and drive only tabs this backend opened. The user's own tabs in a
   * shared browser are never adopted, so they cannot be read, driven, or closed.
   */
  ownTabsOnly: boolean
  dispose: () => Promise<void>
}

/** A backend over a Playwright context whose Page objects it drives directly. */
export function createContextBackend(
  context: BrowserContext,
  opts: ContextBackendOptions,
): BrowserBackend {
  const tabs = new Map<string, TabEntry>()

  async function adopt(page: Page): Promise<string> {
    for (const [id, entry] of tabs) {
      if (entry.page === page) return id
    }
    const session = await context.newCDPSession(page)
    const { targetInfo } = await session.send('Target.getTargetInfo')
    const targetId = targetInfo.targetId
    tabs.set(targetId, { page, session })
    page.once('close', () => tabs.delete(targetId))
    // A link the agent opens in a new tab belongs to the agent too.
    if (opts.ownTabsOnly) {
      page.on('popup', popup => void adopt(popup).catch(() => {}))
    }
    return targetId
  }

  function entryOf(targetId: string): TabEntry {
    const entry = tabs.get(targetId)
    if (!entry) {
      throw new BrowserError(
        `Unknown tab "${targetId}". It was closed or belongs to another browser session; list tabs again.`,
      )
    }
    return entry
  }

  async function describe(targetId: string, page: Page): Promise<BrowserTab> {
    let title = ''
    try {
      title = await page.title()
    } catch {
      // A page mid-navigation can reject title(); url alone still identifies it.
    }
    return { targetId, url: page.url(), title }
  }

  const backend: BrowserBackend = {
    kind: opts.kind,

    async listTabs() {
      const out: BrowserTab[] = []
      const pages = opts.ownTabsOnly
        ? [...tabs.values()].map(entry => entry.page)
        : context.pages()
      for (const page of pages) {
        if (page.isClosed()) continue
        const targetId = await adopt(page)
        out.push(await describe(targetId, page))
      }
      return out
    },

    async createTab(url) {
      // A freshly launched persistent context already owns one blank page;
      // reuse it so the first navigate doesn't leave an orphan tab behind.
      const blank = opts.ownTabsOnly
        ? undefined
        : context
            .pages()
            .find(
              p =>
                !p.isClosed() && (p.url() === 'about:blank' || p.url() === ''),
            )
      const page = blank ?? (await context.newPage())
      const targetId = await adopt(page)
      if (url) {
        await page.goto(url, { waitUntil: 'domcontentloaded' })
      }
      return describe(targetId, page)
    },

    async closeTab(targetId) {
      const { page } = entryOf(targetId)
      tabs.delete(targetId)
      await page.close()
    },

    async send(targetId, method, params) {
      const { session } = entryOf(targetId)
      return session.send(method as never, params as never) as never
    },

    async getActiveUserTabId() {
      return null
    },

    async focusTab(targetId) {
      const { page } = entryOf(targetId)
      await page.bringToFront().catch(() => {})
    },

    async restoreTab() {
      // Tabs are only ever switched on request; nothing to restore.
    },

    async dispose() {
      // In a shared browser, closing the context is not ours to do: close
      // only the tabs this backend opened.
      if (opts.ownTabsOnly) {
        await Promise.all(
          [...tabs.values()].map(({ page }) => page.close().catch(() => {})),
        )
      }
      tabs.clear()
      pagesByBackend.delete(backend)
      await opts.dispose().catch(() => {})
    },
  }

  pagesByBackend.set(backend, tabs)
  return backend
}
