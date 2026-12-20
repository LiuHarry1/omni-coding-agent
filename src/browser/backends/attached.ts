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
 * When remote debugging is off, the first connection opens the browser's
 * remote-debugging page (default browser first) and waits for the user to
 * tick "Allow remote debugging for this browser instance", then for them to
 * click Allow in the "Allow remote debugging?" prompt.
 */

import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { Browser } from 'playwright-core'
import { BrowserError, type BrowserBackend } from '../types.js'
import { connectAttachedCdp } from '../playwright/attached-cdp.js'
import {
  CHROME,
  EDGE,
  defaultBrowserProduct,
  isEndpointListening,
  openSetupPage,
  type AttachProduct,
} from './attach-launch.js'
import { createContextBackend } from './isolated.js'

/**
 * How long one browser call waits for the connection. Shorter than the tools'
 * own 60s timeout, so the model hears why it is waiting.
 */
const CONNECT_WAIT_MS = 45_000

/**
 * How long a connection stays pending on Chrome's "Allow remote debugging?"
 * prompt, and how long an opened setup page waits for its checkbox. Chrome
 * opens a new prompt for every connection attempt and leaves unanswered ones
 * on screen, so a call that stops waiting keeps the attempt alive for the
 * next call instead of starting another.
 */
const CONSENT_PENDING_MS = 10 * 60_000

/** How often an opened setup page is checked for its endpoint. */
const SETUP_POLL_MS = 500

export function browserNotRunningMessage(names: string[]): string {
  const list = names.join(' or ')
  return (
    `The user's ${list} is not running and could not be opened automatically (it may not be installed). ` +
    `Ask the user to open ${list}, then retry. ` +
    'To use a browser the agent launches instead, set browser.mode to "isolated".\n' +
    `Recovery action: stop and ask the user to open ${list}; browser tools cannot fix this`
  )
}

export const AWAITING_ALLOW_MESSAGE =
  'Waiting for Chrome or Edge to open the debugging connection. ' +
  'If the browser shows "Allow remote debugging?", ask the user to click Allow. ' +
  'Do not assume a prompt is visible or ask again if already approved.\n' +
  'Recovery action: retry once after approval; do not retry in a loop'

const INITIALIZING_MESSAGE =
  'The browser connection is open. CDP initialization is still in progress. ' +
  'Do not ask for approval again. Retry the browser call once.'

export function awaitingSetupMessage(product: AttachProduct): string {
  return (
    `${product.productName} has its remote debugging page (${product.setupUrl}) open. ` +
    'Ask the user to tick "Allow remote debugging for this browser instance" on that page, ' +
    'then click Allow when the browser asks "Allow remote debugging?", then retry this browser call once. ' +
    'The connection keeps waiting for them, so do not retry in a loop.\n' +
    'Recovery action: stop and ask the user to tick the box and click Allow in the browser'
  )
}

export function remoteDebuggingOffMessage(
  products: AttachProduct[] = [CHROME],
): string {
  const names = products.map(p => p.productName).join(' or ')
  const pages = products.map(p => p.setupUrl).join(' or ')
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
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local')
    return path.win32.join(local, 'Microsoft', 'Edge', 'User Data')
  }
  if (platform === 'darwin') {
    return path.posix.join(
      home,
      'Library',
      'Application Support',
      'Microsoft Edge',
    )
  }
  const config = env.XDG_CONFIG_HOME ?? path.posix.join(home, '.config')
  return path.posix.join(config, 'microsoft-edge')
}

export type AttachBrowserChoice = 'auto' | 'chrome' | 'edge'

type AttachCandidate = {
  product: AttachProduct
  userDataDir: string
  defaultDir: string
}

/**
 * Which browsers to try, in order, with each one's profile. `auto` puts the
 * user's default browser first when it is Chrome or Edge.
 */
async function attachCandidates(
  choice: AttachBrowserChoice,
  userDataDir: string | undefined,
): Promise<AttachCandidate[]> {
  const chrome = { product: CHROME, defaultDir: defaultChromeUserDataDir() }
  const edge = { product: EDGE, defaultDir: defaultEdgeUserDataDir() }
  let picked = [chrome, edge]
  if (choice === 'chrome') picked = [chrome]
  else if (choice === 'edge') picked = [edge]
  else if ((await defaultBrowserProduct()) === EDGE) picked = [edge, chrome]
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

/** The first candidate whose `DevToolsActivePort` names a live endpoint. */
async function findLiveEndpoint(
  candidates: AttachCandidate[],
): Promise<string | null> {
  for (const c of candidates) {
    let endpoint: string
    try {
      endpoint = readAttachEndpoint(c.userDataDir, c.product)
    } catch {
      continue
    }
    if (await isEndpointListening(endpoint)) return endpoint
  }
  return null
}

/** What a caller that stops waiting tells the model; changes as setup moves on. */
type AttemptStatus = {
  key: string
  message: string
  controller: AbortController
}

type Attempt = {
  browser: Promise<Browser>
  status: AttemptStatus
}

let shared: { key: string; browser: Browser } | null = null
let connecting: Attempt | null = null
const browserOf = new WeakMap<BrowserBackend, Browser>()

/**
 * Share one connection per endpoint. Setup starts with a provisional key;
 * connect replaces it once the browser exposes a live endpoint.
 */
async function sharedBrowser(
  key: string,
  open: (status: AttemptStatus) => Promise<Browser>,
  waitMs: number,
): Promise<Browser> {
  if (shared?.key === key && shared.browser.isConnected()) {
    return shared.browser
  }
  // A restarted Chrome has a new endpoint; the old attempt can never finish.
  if (connecting?.status.key !== key) {
    // Record the attempt before any await: a second caller must join it, not
    // open a second prompt.
    connecting?.status.controller.abort()
    void shared?.browser.close().catch(() => {})
    shared = null
    const status: AttemptStatus = {
      key,
      message: AWAITING_ALLOW_MESSAGE,
      controller: new AbortController(),
    }
    const attempt: Promise<Browser> = open(status)
      .then(browser => {
        if (status.controller.signal.aborted) {
          void browser.close().catch(() => {})
          throw new BrowserError('Browser connection cancelled.')
        }
        shared = { key: status.key, browser }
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
    connecting = { browser: attempt, status }
  }
  return waitFor(connecting, waitMs)
}

async function waitFor(attempt: Attempt, waitMs: number): Promise<Browser> {
  let timer: NodeJS.Timeout | undefined
  const waited = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrowserError(attempt.status.message)),
      waitMs,
    )
  })
  try {
    return await Promise.race([attempt.browser, waited])
  } finally {
    clearTimeout(timer)
  }
}

function connect(endpoint: string, status: AttemptStatus): Promise<Browser> {
  status.key = endpoint
  status.message = AWAITING_ALLOW_MESSAGE
  return connectAttachedCdp(endpoint, {
    signal: status.controller.signal,
    handshakeTimeout: CONSENT_PENDING_MS,
    onHandshake: () => {
      status.message = INITIALIZING_MESSAGE
    },
  })
}

/**
 * Remote debugging is off everywhere: open the first installed candidate's
 * remote-debugging page once, wait for any candidate to publish a live
 * endpoint (the user ticked the box), then connect and wait for Allow.
 */
async function setupAndConnect(
  candidates: AttachCandidate[],
  status: AttemptStatus,
): Promise<Browser> {
  const opened = candidates.find(c =>
    openSetupPage(c.product, c.userDataDir, c.defaultDir),
  )
  if (!opened) {
    throw new BrowserError(
      browserNotRunningMessage(candidates.map(c => c.product.productName)),
    )
  }
  status.message = awaitingSetupMessage(opened.product)
  const deadline = Date.now() + CONSENT_PENDING_MS
  for (;;) {
    status.controller.signal.throwIfAborted()
    const endpoint = await findLiveEndpoint(candidates)
    if (endpoint) return connect(endpoint, status)
    if (Date.now() >= deadline) {
      throw new BrowserError(remoteDebuggingOffMessage([opened.product]))
    }
    await new Promise(resolve => setTimeout(resolve, SETUP_POLL_MS))
  }
}

async function attachedBrowser(
  candidates: AttachCandidate[],
  waitMs: number,
): Promise<Browser> {
  const setupKey = `setup:${candidates.map(c => c.userDataDir).join('|')}`
  // The user may tick the box between calls; the pending setup attempt
  // connects on its own, so joining it avoids a second Allow prompt.
  if (connecting?.status.key === setupKey) return waitFor(connecting, waitMs)
  const endpoint = await findLiveEndpoint(candidates)
  if (endpoint) {
    return sharedBrowser(endpoint, status => connect(endpoint, status), waitMs)
  }
  return sharedBrowser(
    setupKey,
    status => setupAndConnect(candidates, status),
    waitMs,
  )
}

export interface AttachedBackendOptions {
  userDataDir?: string
  /** How long this call waits; the attempt itself stays pending longer. */
  connectWaitMs?: number
  /** Which browser to attach; `auto` prefers the default browser, then Chrome, then Edge. */
  browser?: AttachBrowserChoice
}

export async function createAttachedBackend(
  opts: AttachedBackendOptions = {},
): Promise<BrowserBackend> {
  const candidates = await attachCandidates(
    opts.browser ?? 'auto',
    opts.userDataDir,
  )
  const browser = await attachedBrowser(
    candidates,
    opts.connectWaitMs ?? CONNECT_WAIT_MS,
  )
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
  connecting?.status.controller.abort()
  connecting = null
  const current = shared
  shared = null
  await current?.browser.close().catch(() => {})
}
