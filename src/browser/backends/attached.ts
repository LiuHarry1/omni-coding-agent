/**
 * Default backend: the user's own running Chrome or Edge, attached over the
 * browser's built-in per-instance remote debugging (chrome://inspect or
 * edge://inspect #remote-debugging, version 144+). No extension and no relay:
 * Playwright connects straight to the loopback endpoint the browser writes to
 * `DevToolsActivePort` in its profile.
 *
 * Chrome asks the user to allow every new debugging client, so one connection
 * is shared by all chat sessions in this process and kept until shutdown or
 * until Chrome goes away. Each session's backend sees only the tabs it opened;
 * the user's own tabs are never listed, driven, or closed. Disposing a backend
 * closes the tabs it opened and nothing else -- never the user's browser.
 *
 * With `autoSetup` (Windows), the first connection turns remote debugging on
 * and answers Chrome's "Allow remote debugging?" prompt through the embedded
 * cua-driver daemon; see `chrome-setup/remote-debugging.ts`.
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Browser } from 'playwright-core'
import { chromium } from 'playwright-core'
import { BrowserError, type BrowserBackend } from '../types.js'
import {
  acceptConsent,
  activePortEndpoint,
  CHROME,
  EDGE,
  type AttachProduct,
  dismissConsent,
  enableRemoteDebugging,
  findChromeTarget,
  isBrowserRunning,
  launchBrowser,
  openConsentPrompts,
  type ChromeTarget,
  type SetupHandle,
} from './chrome-setup/remote-debugging.js'
import { UiaUnavailableError } from './chrome-setup/cua-bridge.js'
import { createContextBackend } from './isolated.js'

/**
 * How long one browser call waits for the connection. Shorter than the tools'
 * own 60s timeout, so the model hears why it is waiting.
 */
const CONNECT_WAIT_MS = 45_000

/**
 * How long a connection stays pending on Chrome's "Allow remote debugging?"
 * prompt. Chrome opens a new prompt for every connection attempt and leaves
 * unanswered ones on screen, so a call that stops waiting keeps the attempt
 * alive for the next call instead of starting another.
 */
const CONSENT_PENDING_MS = 10 * 60_000

/** How long auto setup keeps pressing Allow before it gives the prompt up. */
const AUTO_CONSENT_MS = 120_000

/** A cold profile can take a while to show its first window. */
const LAUNCH_WINDOW_TIMEOUT_MS = 30_000

/** A connection still pending this long is waiting on the consent prompt. */
const CONSENT_PROMPT_DELAY_MS = 500

export function browserNotRunningMessage(names: string[]): string {
  const list = names.join(' or ')
  return (
    `The user's ${list} is not running and could not be opened automatically (it may not be installed). ` +
    `Ask the user to open ${list}, then retry. ` +
    'To use a browser the agent launches instead, set browser.mode to "isolated".\n' +
    `Recovery action: stop and ask the user to open ${list}; browser tools cannot fix this`
  )
}

export function noBrowserWindowMessage(names: string[]): string {
  const list = names.join(' or ')
  return (
    `The user's ${list} was opened, but no browser window appeared (it may be showing only its profile picker). ` +
    `Ask the user to pick their profile or open a ${list} window, then retry.\n` +
    `Recovery action: stop and ask the user to open a ${list} window; browser tools cannot fix this`
  )
}

export const AWAITING_ALLOW_MESSAGE =
  'The browser (Chrome or Edge) is asking the user to allow remote debugging ("Allow remote debugging?"). ' +
  'Ask the user to click Allow in that browser prompt, then retry this browser call once. ' +
  'The connection keeps waiting for them, so do not retry in a loop.\n' +
  'Recovery action: stop and ask the user to click Allow in the browser'

export function remoteDebuggingOffMessage(
  products: AttachProduct[] = [CHROME],
): string {
  const names = products.map(p => p.setup.productName).join(' or ')
  const pages = products.map(p => p.setup.setupUrl).join(' or ')
  return (
    `The user's ${names} is not open for remote debugging. Ask the user to open ` +
    `${pages} in that browser (version 144 or newer) and tick ` +
    '"Allow remote debugging for this browser instance", then retry. The browser turns this off ' +
    'when it restarts. To use the bridge extension instead, set browser.mode to "extension".\n' +
    'Recovery action: stop and ask the user to enable remote debugging; browser tools cannot fix this'
  )
}

export const REMOTE_DEBUGGING_OFF_MESSAGE = remoteDebuggingOffMessage()

export function defaultChromeUserDataDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local')
    return path.win32.join(local, 'Google', 'Chrome', 'User Data')
  }
  if (platform === 'darwin') {
    return path.posix.join(
      home,
      'Library',
      'Application Support',
      'Google',
      'Chrome',
    )
  }
  const config = env.XDG_CONFIG_HOME ?? path.posix.join(home, '.config')
  return path.posix.join(config, 'google-chrome')
}

export function defaultEdgeUserDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const local = env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local')
  return path.win32.join(local, 'Microsoft', 'Edge', 'User Data')
}

export type AttachBrowserChoice = 'auto' | 'chrome' | 'edge'

/** Which browsers auto setup tries, in order, with each one's profile. */
function attachCandidates(
  choice: AttachBrowserChoice,
  userDataDir: string | undefined,
): Array<{ product: AttachProduct; userDataDir: string; defaultDir: string }> {
  const chrome = { product: CHROME, defaultDir: defaultChromeUserDataDir() }
  const edge = { product: EDGE, defaultDir: defaultEdgeUserDataDir() }
  const picked =
    choice === 'chrome' ? [chrome] : choice === 'edge' ? [edge] : [chrome, edge]
  return picked.map(c => ({ ...c, userDataDir: userDataDir ?? c.defaultDir }))
}

/** `DevToolsActivePort` is the port on line one and the browser path on line two. */
export function parseDevToolsActivePort(text: string): string | null {
  const [portLine, pathLine] = text.split(/\r?\n/).map(line => line.trim())
  const port = Number(portLine)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return null
  const browserPath = pathLine?.startsWith('/devtools/browser')
    ? pathLine
    : '/devtools/browser'
  return `ws://127.0.0.1:${port}${browserPath}`
}

export function readAttachEndpoint(
  userDataDir: string,
  product: AttachProduct = CHROME,
): string {
  let text: string
  try {
    text = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')
  } catch {
    throw new BrowserError(remoteDebuggingOffMessage([product]))
  }
  const endpoint = parseDevToolsActivePort(text)
  if (!endpoint) throw new BrowserError(remoteDebuggingOffMessage([product]))
  return endpoint
}

let shared: { key: string; browser: Browser } | null = null
let connecting: { key: string; browser: Promise<Browser> } | null = null
const browserOf = new WeakMap<BrowserBackend, Browser>()

async function sharedBrowser(
  key: string,
  open: () => Promise<Browser>,
  waitMs: number,
): Promise<Browser> {
  if (shared?.key === key && shared.browser.isConnected()) {
    return shared.browser
  }
  // A restarted Chrome has a new endpoint; the old attempt can never finish.
  if (connecting?.key !== key) {
    // Record the attempt before any await: a second caller must join it, not
    // open a second prompt.
    void shared?.browser.close().catch(() => {})
    shared = null
    const attempt = open()
      .then(browser => {
        shared = { key, browser }
        browser.on('disconnected', () => {
          if (shared?.browser === browser) shared = null
        })
        return browser
      })
      .finally(() => {
        if (connecting?.browser === attempt) connecting = null
      })
    // Nobody may be waiting when the attempt settles.
    attempt.catch(() => {})
    connecting = { key, browser: attempt }
  }
  let timer: NodeJS.Timeout | undefined
  const waited = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrowserError(AWAITING_ALLOW_MESSAGE)),
      waitMs,
    )
  })
  try {
    return await Promise.race([connecting.browser, waited])
  } finally {
    clearTimeout(timer)
  }
}

function attachFailed(endpoint: string, err: unknown): BrowserError {
  if (err instanceof BrowserError) return err
  const message = err instanceof Error ? err.message : String(err)
  return new BrowserError(
    `Could not attach to the user's browser at ${endpoint}: ${message}\n` +
      'The browser may have restarted (remote debugging must be re-enabled at ' +
      'chrome://inspect/#remote-debugging or edge://inspect/#remote-debugging after every restart), ' +
      'or the user did not click Allow in its "Allow remote debugging?" prompt.\n' +
      'Recovery action: stop and ask the user to allow remote debugging in the browser; browser tools cannot fix this',
  )
}

async function connect(endpoint: string): Promise<Browser> {
  try {
    return await chromium.connectOverCDP(endpoint, {
      timeout: CONSENT_PENDING_MS,
    })
  } catch (err) {
    throw attachFailed(endpoint, err)
  }
}

/**
 * Connect and answer Chrome's consent prompt for this exact connection.
 * Chrome on Windows can reject the handshake that was pending while its
 * prompt was open, so after an accepted prompt one fresh dial is allowed.
 */
async function connectWithConsent(
  endpoint: string,
  target: ChromeTarget,
): Promise<Browser> {
  for (let attempt = 1; ; attempt++) {
    // Without UI Automation the user answers the prompt; keep waiting for them.
    let manual = false
    const ignore = await openConsentPrompts(target).catch(err => {
      if (!(err instanceof UiaUnavailableError)) throw err
      manual = true
      return new Set<number>()
    })
    let settled = false
    const pending = chromium.connectOverCDP(endpoint, {
      timeout: AUTO_CONSENT_MS + 10_000,
    })
    pending.then(
      () => (settled = true),
      () => (settled = true),
    )
    await Promise.race([
      pending.catch(() => {}),
      new Promise(resolve => setTimeout(resolve, CONSENT_PROMPT_DELAY_MS)),
    ])
    const scan = { ignore, stop: () => settled }
    let accepted = false
    const deadline = Date.now() + AUTO_CONSENT_MS
    while (!manual && !settled && !accepted && Date.now() < deadline) {
      try {
        accepted = await acceptConsent(target, 4_000, scan)
      } catch (err) {
        if (err instanceof UiaUnavailableError) manual = true
        // An ambiguous tree can clear up; do not spin on it.
        else await new Promise(resolve => setTimeout(resolve, 250))
      }
    }
    if (!manual && !settled && !accepted) {
      await dismissConsent(target, scan).catch(() => false)
    }
    try {
      return await pending
    } catch (err) {
      if (accepted && attempt === 1) continue
      if (!manual) await dismissConsent(target, { ignore }).catch(() => false)
      throw attachFailed(endpoint, err)
    }
  }
}

async function waitForEndpoint(
  userDataDir: string,
  pid: number,
  timeoutMs: number,
): Promise<string | null> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const endpoint = await activePortEndpoint(userDataDir, pid)
    if (endpoint || Date.now() >= deadline) return endpoint
    await new Promise(resolve => setTimeout(resolve, 200))
  }
}

type AttachCandidates = ReturnType<typeof attachCandidates>

/**
 * Find the user's running browser (the first candidate that is open, else
 * open the first installed one), turn remote debugging on if needed, attach. Where UI Automation cannot run
 * (a locked-down machine), the user enables it and clicks Allow instead.
 */
async function openWithSetup(candidates: AttachCandidates): Promise<Browser> {
  try {
    return await setupAndConnect(candidates)
  } catch (err) {
    if (!(err instanceof UiaUnavailableError)) throw err
    return openManually(candidates, err)
  }
}

async function openManually(
  candidates: AttachCandidates,
  reason: UiaUnavailableError,
): Promise<Browser> {
  for (const c of candidates) {
    let endpoint: string
    try {
      endpoint = readAttachEndpoint(c.userDataDir, c.product)
    } catch {
      continue
    }
    return connect(endpoint)
  }
  const running = await Promise.all(
    candidates.map(c =>
      isBrowserRunning(c.product, c.userDataDir, c.defaultDir).catch(
        () => true,
      ),
    ),
  )
  if (!running.some(Boolean)) {
    throw new BrowserError(
      browserNotRunningMessage(
        candidates.map(c => c.product.setup.productName),
      ),
    )
  }
  throw new BrowserError(
    `Automatic remote-debugging setup is unavailable on this machine (${reason.message}).\n` +
      remoteDebuggingOffMessage(candidates.map(c => c.product)),
  )
}

type Located = { target: ChromeTarget; userDataDir: string }

/** The first candidate showing a normal browser window. */
async function findRunning(
  candidates: AttachCandidates,
): Promise<Located | null> {
  for (const c of candidates) {
    const found = await findChromeTarget(c.product, c.userDataDir, c.defaultDir)
    if (found && found !== 'no-window') {
      return { target: found, userDataDir: c.userDataDir }
    }
  }
  return null
}

/**
 * Open the first installed candidate's own profile and wait for its window.
 * A browser running only in the background (Edge startup boost) opens a
 * window the same way. Throws when nothing could be opened.
 */
async function launchAndFind(candidates: AttachCandidates): Promise<Located> {
  for (const c of candidates) {
    if (!(await launchBrowser(c.product, c.userDataDir, c.defaultDir))) {
      continue
    }
    const deadline = Date.now() + LAUNCH_WINDOW_TIMEOUT_MS
    for (;;) {
      await new Promise(resolve => setTimeout(resolve, 1_000))
      const found = await findChromeTarget(
        c.product,
        c.userDataDir,
        c.defaultDir,
      )
      if (found && found !== 'no-window') {
        return { target: found, userDataDir: c.userDataDir }
      }
      if (Date.now() >= deadline) {
        throw new BrowserError(
          noBrowserWindowMessage([c.product.setup.productName]),
        )
      }
    }
  }
  throw new BrowserError(
    browserNotRunningMessage(candidates.map(c => c.product.setup.productName)),
  )
}

async function setupAndConnect(candidates: AttachCandidates): Promise<Browser> {
  const { target, userDataDir } =
    (await findRunning(candidates)) ?? (await launchAndFind(candidates))
  let endpoint = await activePortEndpoint(userDataDir, target.pid)
  let setup: SetupHandle | null = null
  if (!endpoint) {
    setup = await enableRemoteDebugging(target)
    endpoint = await waitForEndpoint(userDataDir, target.pid, 6_000)
    if (!endpoint) {
      return setup.abort(
        new BrowserError(
          `Remote debugging was switched on, but ${target.product.setup.productName} did not publish its endpoint.\n` +
            'Recovery action: stop and ask the user to enable remote debugging; browser tools cannot fix this',
        ),
      )
    }
  }
  let browser: Browser
  try {
    browser = await connectWithConsent(endpoint, target)
  } catch (err) {
    if (setup) return setup.abort(err)
    throw err
  }
  await setup?.closeForSuccess().catch(() => {})
  return browser
}

export interface AttachedBackendOptions {
  userDataDir?: string
  /** How long this call waits; the attempt itself stays pending longer. */
  connectWaitMs?: number
  /**
   * Windows: switch remote debugging on and press Allow in the browser's
   * consent prompt through UI Automation instead of asking the user to.
   */
  autoSetup?: boolean
  /** Which browser to attach; `auto` prefers Chrome and falls back to Edge. */
  browser?: AttachBrowserChoice
}

export async function createAttachedBackend(
  opts: AttachedBackendOptions = {},
): Promise<BrowserBackend> {
  const choice = opts.browser ?? 'auto'
  const waitMs = opts.connectWaitMs ?? CONNECT_WAIT_MS
  let browser: Browser
  if (opts.autoSetup && process.platform === 'win32') {
    const candidates = attachCandidates(choice, opts.userDataDir)
    browser = await sharedBrowser(
      `auto:${candidates.map(c => c.userDataDir).join('|')}`,
      () => openWithSetup(candidates),
      waitMs,
    )
  } else {
    const product = choice === 'edge' ? EDGE : CHROME
    const userDataDir =
      opts.userDataDir ??
      (product === EDGE ? defaultEdgeUserDataDir() : defaultChromeUserDataDir())
    const endpoint = readAttachEndpoint(userDataDir, product)
    browser = await sharedBrowser(endpoint, () => connect(endpoint), waitMs)
  }
  const context = browser.contexts()[0]
  if (!context) {
    throw new BrowserError(
      "Attached to the user's browser, but it exposed no browser window. Ask the user to open a browser window, then retry.",
    )
  }
  const backend = createContextBackend(context, {
    kind: 'attached',
    ownTabsOnly: true,
    // The connection is shared with other sessions; see disconnectAttachedChrome.
    dispose: async () => {},
  })
  browserOf.set(backend, browser)
  return backend
}

/** False once Chrome closed, restarted, or dropped the debugging client. */
export function isAttachedBackendConnected(backend: BrowserBackend): boolean {
  return browserOf.get(backend)?.isConnected() ?? false
}

/** Drop the shared connection (process shutdown). The user's Chrome keeps running. */
export async function disconnectAttachedChrome(): Promise<void> {
  const current = shared
  shared = null
  await current?.browser.close().catch(() => {})
}
