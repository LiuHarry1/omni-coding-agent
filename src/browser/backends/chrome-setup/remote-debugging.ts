/**
 * The first CDP connection to the user's running Chrome or Edge on Windows,
 * ported from cua-driver (MIT, Copyright (c) 2026 Cua AI, Inc.). Every UI
 * action goes through the embedded cua-driver daemon (`cua-bridge.ts`).
 *
 *  - `enableRemoteDebugging` (`browser_setup_ui.rs` set_remote_debugging):
 *    open a tab, commit the product's inspect page through the native
 *    address field, and press "Allow remote debugging for this browser
 *    instance". `closeForSuccess` closes that tab once attached. cua-driver's
 *    own `browser_prepare` cannot prove the page while other tabs are open.
 *  - `acceptConsent` (`browser_consent_ui.rs` handle): press the structural
 *    Allow action of the "Allow remote debugging?" prompt, skipping prompts
 *    that were already open before our connection was dialed.
 *  - `activePortEndpoint` (`browser_platform.rs`): trust `DevToolsActivePort`
 *    only when its port is a loopback listener owned by that Chrome process.
 */

import { execFile } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { promisify } from 'util'
import { BrowserError } from '../../types.js'
import {
  CHROME_SETUP,
  EDGE_SETUP,
  consentActionsInWindow,
  exactNativeNewTabButton,
  hasNativeAddressField,
  isBrowserWindow,
  nativeTabCount,
  selectedTabCloseButton,
  setupCheckbox,
  setupPageProven,
  uniqueNativeActionable,
  type SetupDescriptor,
} from './chromium-ui.js'
import {
  UiaUnavailableError,
  bringToFront,
  click,
  launchApp,
  listWindows,
  pressKey,
  setValue,
  windowState,
} from './cua-bridge.js'

const run = promisify(execFile)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Cold profiles can spend several seconds rendering the internal page. */
const SETUP_READY_TIMEOUT_MS = 15_000

/**
 * Browser chrome without most of the page. The walk reaches the page before
 * the tab strip, so an unbounded read of a busy page loses the tabs.
 */
const BROWSER_WINDOW_READ = { maxElements: 1_000, maxDepth: 12 }
/** The setup page's checkbox sits inside web content; the page is small. */
const SETUP_WINDOW_READ = { maxElements: 3_000 }
/** A consent prompt is a handful of rows; a browser window overflows this. */
const PROMPT_WINDOW_READ = { maxElements: 60 }

/** A Chromium browser whose own profile can be attached. */
export interface AttachProduct {
  id: 'chrome' | 'edge'
  exe: string
  /** Install directory below a program-files root or `%LOCALAPPDATA%`. */
  installDir: string[]
  setup: SetupDescriptor
}

export const CHROME: AttachProduct = {
  id: 'chrome',
  exe: 'chrome.exe',
  installDir: ['Google', 'Chrome', 'Application'],
  setup: CHROME_SETUP,
}
export const EDGE: AttachProduct = {
  id: 'edge',
  exe: 'msedge.exe',
  installDir: ['Microsoft', 'Edge', 'Application'],
  setup: EDGE_SETUP,
}

export interface ChromeTarget {
  product: AttachProduct
  pid: number
  hwnd: number
}

/** The product's executable from its per-machine or per-user install. */
export function installedBrowserPath(
  product: AttachProduct,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = fs.existsSync,
): string | null {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
  for (const root of roots) {
    if (!root) continue
    const file = path.win32.join(root, ...product.installDir, product.exe)
    if (exists(file)) return file
  }
  return null
}

/**
 * Open a normal window of the user's own browser profile, as a shortcut
 * would: no debugging flags, so the profile and its sign-ins are untouched.
 * Returns false when the browser is not installed.
 */
export async function launchBrowser(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): Promise<boolean> {
  const exe = installedBrowserPath(product)
  if (!exe) return false
  const flag = `--user-data-dir=${userDataDir}`
  const args = samePath(userDataDir, defaultDir)
    ? []
    : [/\s/.test(flag) ? `"${flag}"` : flag]
  await launchApp(exe, args)
  return true
}

/** A window that vanished mid-read reads as `null`. */
async function readWindow(
  pid: number,
  windowId: number,
  limits: Parameters<typeof windowState>[2],
) {
  try {
    return await windowState(pid, windowId, limits)
  } catch (err) {
    if (err instanceof UiaUnavailableError) throw err
    return null
  }
}

/**
 * Browser windows already read as not-a-prompt. Scans repeat every few
 * hundred milliseconds, and a browser window's tree is the expensive read.
 */
const knownBrowserWindows = new Set<number>()

// ---- Which Chrome --------------------------------------------------------

/** Windows argv splitting (CommandLineToArgvW rules), as cua-driver does. */
export function parseWindowsCommandLine(commandLine: string): string[] {
  const chars = [...commandLine]
  const args: string[] = []
  let i = 0
  while (i < chars.length) {
    while (i < chars.length && /\s/.test(chars[i])) i++
    if (i === chars.length) break
    let arg = ''
    let quoted = false
    while (i < chars.length) {
      if (!quoted && /\s/.test(chars[i])) break
      let slashes = 0
      while (i < chars.length && chars[i] === '\\') {
        slashes++
        i++
      }
      if (i < chars.length && chars[i] === '"') {
        arg += '\\'.repeat(Math.floor(slashes / 2))
        if (slashes % 2 === 0) quoted = !quoted
        else arg += '"'
        i++
      } else {
        arg += '\\'.repeat(slashes)
        if (i < chars.length && (quoted || !/\s/.test(chars[i]))) {
          arg += chars[i]
          i++
        }
      }
    }
    args.push(arg)
  }
  return args
}

/** The profile a browser process runs, or `defaultDir` when argv names none. */
export function userDataDirFromCommandLine(
  commandLine: string,
  defaultDir: string,
): string | null {
  const args = parseWindowsCommandLine(commandLine)
  const dirs = new Set<string>()
  args.forEach((arg, index) => {
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length)
      if (value) dirs.add(value)
    } else if (arg === '--user-data-dir' && args[index + 1]) {
      dirs.add(args[index + 1])
    }
  })
  if (dirs.size === 0) return defaultDir
  if (dirs.size > 1) return null
  const [dir] = dirs
  return /^[a-zA-Z]:[\\/]|^\\\\/.test(dir) ? dir : null
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    path.win32
      .normalize(p)
      .replace(/[\\/]+$/, '')
      .toLowerCase()
  return norm(a) === norm(b)
}

/** Browser (not renderer/GPU/utility) processes of `exe` running `userDataDir`. */
async function browserPids(
  exe: string,
  userDataDir: string,
  defaultDir: string,
): Promise<number[]> {
  const script =
    '$OutputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' +
    `Get-CimInstance Win32_Process -Filter "Name='${exe}'" | ` +
    "Where-Object { $_.CommandLine -notmatch '--type=' } | " +
    'ForEach-Object { "$($_.ProcessId)`t$($_.CommandLine)" }'
  let stdout: string
  try {
    ;({ stdout } = await run(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15_000 },
    ))
  } catch (err) {
    throw new UiaUnavailableError(
      `could not list browser processes: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  const pids: number[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t')
    if (tab < 0) continue
    const pid = Number(line.slice(0, tab))
    const dir = userDataDirFromCommandLine(line.slice(tab + 1), defaultDir)
    if (Number.isInteger(pid) && dir && samePath(dir, userDataDir))
      pids.push(pid)
  }
  return pids
}

/** Whether `product` runs `userDataDir`, with or without a window. */
export async function isBrowserRunning(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): Promise<boolean> {
  return (await browserPids(product.exe, userDataDir, defaultDir)).length > 0
}

/**
 * The topmost normal browser window (tab strip plus address field) of the
 * `product` running `userDataDir`, preferring one that is not minimized.
 * `null` when it is not running; `'no-window'` when it runs without one
 * (only its profile picker, say).
 *
 * A page too large for the read hides the tab strip. Such a window still
 * shows its address field and is returned as a last resort, so setup reports
 * the problem instead of the caller opening another browser window.
 */
export async function findChromeTarget(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): Promise<ChromeTarget | 'no-window' | null> {
  const pids = await browserPids(product.exe, userDataDir, defaultDir)
  if (pids.length === 0) return null
  let partial: ChromeTarget | null = null
  for (const pid of pids) {
    const windows = await listWindows(pid)
    windows.sort((a, b) => Number(a.minimized) - Number(b.minimized))
    for (const w of windows) {
      const state = await readWindow(pid, w.window_id, BROWSER_WINDOW_READ)
      if (!state) continue
      if (isBrowserWindow(state)) {
        knownBrowserWindows.add(w.window_id)
        return { product, pid, hwnd: w.window_id }
      }
      if (state.truncated && hasNativeAddressField(state)) {
        partial ??= { product, pid, hwnd: w.window_id }
      }
    }
  }
  if (partial) knownBrowserWindows.add(partial.hwnd)
  return partial ?? 'no-window'
}

// ---- Which endpoint ------------------------------------------------------

/** Loopback TCP listeners owned by `pid`, from locale-independent netstat columns. */
export function parseLoopbackListeners(netstat: string, pid: number): number[] {
  const ports = new Set<number>()
  for (const line of netstat.split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5 || cols[0] !== 'TCP') continue
    const [, local, foreign, , owner] = cols
    if (Number(owner) !== pid || !/^(0\.0\.0\.0|\[::\]):0$/.test(foreign))
      continue
    const match = /^(127\.0\.0\.1|\[::1\]):(\d+)$/.exec(local)
    if (match) ports.add(Number(match[2]))
  }
  return [...ports].sort((a, b) => a - b)
}

export async function loopbackListeners(pid: number): Promise<number[]> {
  const { stdout } = await run('netstat.exe', ['-ano', '-p', 'TCP'], {
    windowsHide: true,
    timeout: 10_000,
  })
  const v6 = await run('netstat.exe', ['-ano', '-p', 'TCPv6'], {
    windowsHide: true,
    timeout: 10_000,
  }).catch(() => ({ stdout: '' }))
  return parseLoopbackListeners(`${stdout}\n${v6.stdout}`, pid)
}

/**
 * `DevToolsActivePort` names exactly one browser endpoint, and Chrome `pid`
 * itself listens on that port; a stale file from a previous run never does.
 */
export async function activePortEndpoint(
  userDataDir: string,
  pid: number,
): Promise<string | null> {
  let text: string
  try {
    text = fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8')
  } catch {
    return null
  }
  const lines = text
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean)
  const port = Number(lines[0])
  const browserPath = lines[1]
  if (
    lines.length !== 2 ||
    !Number.isInteger(port) ||
    port <= 0 ||
    port > 65_535 ||
    !/^\/devtools\/browser\/[A-Za-z0-9_-]+$/.test(browserPath)
  ) {
    return null
  }
  if (!(await loopbackListeners(pid)).includes(port)) return null
  return `ws://127.0.0.1:${port}${browserPath}`
}

// ---- Enable remote debugging --------------------------------------------

export interface SetupHandle {
  openedSetupPage: boolean
  /** This flow pressed the switch. */
  enabledRemoteDebugging: boolean
  /** Close the temporary setup tab after a successful attach. */
  closeForSuccess(): Promise<void>
  /** Close the tab and rethrow `error`. */
  abort(error: unknown): Promise<never>
}

async function waitFor<T>(
  what: string,
  timeoutMs: number,
  probe: () => Promise<T | null>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = await probe()
    if (found !== null) return found
    if (Date.now() >= deadline) throw new BrowserError(what)
    await sleep(200)
  }
}

/** Chromium drops invokes sent while a restored window is still animating. */
const RESTORE_SETTLE_MS = 750

async function restoreWindow(pid: number, hwnd: number): Promise<void> {
  await bringToFront(pid, hwnd)
  await waitFor(
    'the browser window did not restore from minimized',
    5_000,
    async () => {
      const w = (await listWindows(pid)).find(w => w.window_id === hwnd)
      return w && !w.minimized ? w : null
    },
  )
  await sleep(RESTORE_SETTLE_MS)
}

/**
 * Called while the browser publishes no endpoint. The switch is pressed only
 * when the checkbox does not already read as checked: an endpoint that was
 * not detected yet must not be turned back off. The endpoint the caller
 * waits for afterwards is what proves the press.
 */
export async function enableRemoteDebugging(
  target: ChromeTarget,
): Promise<SetupHandle> {
  const d = target.product.setup
  const { pid, hwnd } = target
  const read = () => windowState(pid, hwnd, BROWSER_WINDOW_READ)
  let openedSetupPage = false
  let enabledRemoteDebugging = false

  const own = (await listWindows(pid)).find(w => w.window_id === hwnd)
  if (own?.minimized) await restoreWindow(pid, hwnd)

  const closeSetupPage = async () => {
    if (!openedSetupPage) return
    const state = await read()
    const close = setupPageProven(state, d)
      ? selectedTabCloseButton(state)
      : null
    if (close) await click(close.element_token)
    openedSetupPage = false
  }
  const abort = async (error: unknown): Promise<never> => {
    await closeSetupPage().catch(() => {})
    throw error
  }

  try {
    const initial = await read()
    if (!setupPageProven(initial, d)) {
      const before = nativeTabCount(initial)
      const newTab = exactNativeNewTabButton(initial)
      if (newTab === null) {
        throw new BrowserError(
          `the ${d.productName} window has no structural native new-tab action`,
        )
      }
      await click(newTab.element_token)
      openedSetupPage = true

      const created = await waitFor(
        `${d.productName} did not expose exactly one newly created tab`,
        8_000,
        async () => {
          const state = await read()
          return nativeTabCount(state) === before + 1 ? state : null
        },
      )
      const field = uniqueNativeActionable(created, 'Edit', 'set_value')
      if (field === null) {
        throw new BrowserError(
          `the ${d.productName} window has no unique native editable address field`,
        )
      }
      await setValue(field.element_token, d.setupUrl)
      const refreshed = await read()
      const held = uniqueNativeActionable(refreshed, 'Edit', 'set_value')
      if (held?.value?.trim().toLowerCase() !== d.setupUrl) {
        throw new BrowserError(
          'the native address field did not retain the exact setup URL',
        )
      }
      await pressKey(held.element_token, 'return')
    }

    const checkbox = await waitFor(
      `the ${d.productName} remote-debugging setup page did not become ready`,
      SETUP_READY_TIMEOUT_MS,
      async () =>
        setupCheckbox(await windowState(pid, hwnd, SETUP_WINDOW_READ), d),
    )
    if (checkbox.selected !== true) {
      await click(checkbox.element_token)
      enabledRemoteDebugging = true
    }
  } catch (error) {
    return abort(error)
  }

  return {
    openedSetupPage,
    enabledRemoteDebugging,
    closeForSuccess: closeSetupPage,
    abort,
  }
}

// ---- Consent prompt ------------------------------------------------------

export interface ConsentScan {
  /**
   * Prompt windows already on screen before this connection was dialed.
   * The prompt names no client, so one that predates the dial may belong to
   * another program and is never answered.
   */
  ignore?: ReadonlySet<number>
  /** Checked between scans; true ends the scan (the connection settled). */
  stop?: () => boolean
}

/** Consent prompts of `target`'s browser on screen now, with their actions. */
async function consentPrompts(
  target: ChromeTarget,
  ignore?: ReadonlySet<number>,
) {
  const prompts: Array<{
    windowId: number
    actions: { allow: string; cancel: string }
  }> = []
  const windows = await listWindows(target.pid)
  // Windows reuses the handles of closed windows, and a reused one may be a prompt.
  const open = new Set(windows.map(w => w.window_id))
  for (const id of knownBrowserWindows) {
    if (!open.has(id)) knownBrowserWindows.delete(id)
  }
  for (const w of windows) {
    if (ignore?.has(w.window_id) || knownBrowserWindows.has(w.window_id))
      continue
    const state = await readWindow(target.pid, w.window_id, PROMPT_WINDOW_READ)
    if (!state) continue
    const actions = consentActionsInWindow(state)
    if (actions) prompts.push({ windowId: w.window_id, actions })
    else if (state.truncated || isBrowserWindow(state))
      knownBrowserWindows.add(w.window_id)
  }
  return prompts
}

/** Windows of `target`'s browser that show a consent prompt right now. */
export async function openConsentPrompts(
  target: ChromeTarget,
): Promise<Set<number>> {
  return new Set((await consentPrompts(target)).map(p => p.windowId))
}

/**
 * Press Allow on the browser's "Allow remote debugging?" prompt. Scans the
 * browser's windows until `timeoutMs`; false means no prompt was answered.
 */
export async function acceptConsent(
  target: ChromeTarget,
  timeoutMs: number,
  scan: ConsentScan = {},
): Promise<boolean> {
  return pressConsent(target, 'allow', timeoutMs, scan)
}

/** Cancel an abandoned prompt so it does not stay on the user's screen. */
export async function dismissConsent(
  target: ChromeTarget,
  scan: ConsentScan = {},
): Promise<boolean> {
  return pressConsent(target, 'cancel', 2_000, scan)
}

/**
 * Chrome can ignore a background UIA Invoke on its prompt, so a real click
 * with a brief foreground swap follows; a press counts only once the prompt
 * window is gone.
 */
async function pressConsent(
  target: ChromeTarget,
  which: 'allow' | 'cancel',
  timeoutMs: number,
  { ignore, stop }: ConsentScan,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (stop?.()) return false
    for (const prompt of await consentPrompts(target, ignore)) {
      for (const delivery of ['background', 'foreground'] as const) {
        await click(prompt.actions[which], delivery).catch(err => {
          if (err instanceof UiaUnavailableError) throw err
        })
        if (await promptClosed(target.pid, prompt.windowId)) return true
        if (stop?.()) return false
      }
    }
    if (Date.now() >= deadline) return false
    await sleep(250)
  }
}

async function promptClosed(pid: number, windowId: number): Promise<boolean> {
  for (let i = 0; i < 4; i++) {
    await sleep(250)
    const windows = await listWindows(pid).catch(() => null)
    if (windows && !windows.some(w => w.window_id === windowId)) return true
  }
  return false
}
