/**
 * The first CDP connection to the user's running Chrome or Edge on Windows,
 * ported from cua-driver (MIT, Copyright (c) 2026 Cua AI, Inc.):
 *
 *  - `enableRemoteDebugging` (`browser_setup_ui.rs` set_remote_debugging):
 *    open a tab, commit the product's inspect page through the native
 *    address field, and toggle "Allow remote debugging for this browser
 *    instance". `closeForSuccess` closes that tab once attached; `abort`
 *    turns the switch back off and closes it.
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
  exactSetupCheckbox,
  nativeTabCount,
  setupPageProven,
  uniqueNativeActionable,
  type SetupDescriptor,
} from './chromium-ui.js'
import { UiaBridge, UiaUnavailableError, type UiaNode } from './uia-bridge.js'

const run = promisify(execFile)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** Cold profiles can spend several seconds rendering the internal page. */
const SETUP_READY_TIMEOUT_MS = 12_000

/** A Chromium browser whose own profile can be attached. */
export interface AttachProduct {
  id: 'chrome' | 'edge'
  exe: string
  setup: SetupDescriptor
}

export const CHROME: AttachProduct = {
  id: 'chrome',
  exe: 'chrome.exe',
  setup: CHROME_SETUP,
}
export const EDGE: AttachProduct = {
  id: 'edge',
  exe: 'msedge.exe',
  setup: EDGE_SETUP,
}

export interface ChromeTarget {
  product: AttachProduct
  pid: number
  hwnd: number
}

let bridge: UiaBridge | null = null
function uia(): UiaBridge {
  bridge ??= new UiaBridge()
  return bridge
}

export function closeUiaBridge(): void {
  bridge?.close()
  bridge = null
}

/**
 * Snapshots taken by one flow. `release` frees only this flow's elements, so
 * flows never invalidate each other's ids.
 */
function track() {
  const ids: number[] = []
  return {
    async snapshot(hwnd: number, scope: 'native' | 'full'): Promise<UiaNode[]> {
      const nodes = await uia().snapshot(hwnd, scope)
      for (const n of nodes) ids.push(n.id)
      return nodes
    },
    /** A window that vanished mid-read reads as empty. */
    async read(hwnd: number): Promise<UiaNode[]> {
      try {
        return await this.snapshot(hwnd, 'native')
      } catch (err) {
        if (err instanceof UiaUnavailableError) throw err
        return []
      }
    },
    release: () =>
      uia()
        .release(ids.splice(0))
        .catch(() => {}),
  }
}
type Tracked = ReturnType<typeof track>

async function browserWindows(pid: number) {
  return (await uia().windows()).filter(
    w => w.pid === pid && w.className === 'Chrome_WidgetWin_1',
  )
}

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

/**
 * The topmost normal browser window (tab strip plus address field) of the
 * `product` running `userDataDir`. `null` when it is not running;
 * `'no-window'` when it runs without one (only its profile picker, say).
 */
export async function findChromeTarget(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): Promise<ChromeTarget | 'no-window' | null> {
  const pids = await browserPids(product.exe, userDataDir, defaultDir)
  if (pids.length === 0) return null
  const ui = track()
  try {
    for (const w of await uia().windows()) {
      if (!pids.includes(w.pid) || w.className !== 'Chrome_WidgetWin_1')
        continue
      const nodes = await ui.read(w.hwnd)
      if (
        nativeTabCount(nodes) > 0 &&
        nodes.some(
          n =>
            !n.inWebContent &&
            n.controlType === 'Edit' &&
            n.actions.includes('set_value'),
        )
      ) {
        return { product, pid: w.pid, hwnd: w.hwnd }
      }
    }
    return 'no-window'
  } finally {
    await ui.release()
  }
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
  /** This flow turned the switch on (it was off before). */
  enabledRemoteDebugging: boolean
  /** Close the temporary setup tab after a successful attach. */
  closeForSuccess(): Promise<void>
  /** Turn the switch back off if this flow turned it on, close the tab, rethrow. */
  abort(error: unknown): Promise<never>
}

async function stableNativeTabCount(
  ui: Tracked,
  hwnd: number,
): Promise<number> {
  const deadline = Date.now() + 3_000
  let previous = -1
  for (;;) {
    await sleep(100)
    const current = nativeTabCount(await ui.read(hwnd))
    if (current > 0 && current === previous) return current
    previous = current
    if (Date.now() >= deadline) {
      throw new BrowserError(
        'the Chrome window did not expose a stable native tab topology',
      )
    }
  }
}

/**
 * Commit the address field's value with Enter. The window is fronted only for
 * the key and the prior foreground window comes back right after.
 */
async function confirmSetupNavigation(
  hwnd: number,
  addressField: number,
): Promise<void> {
  const bridge = uia()
  const { fronted } = await bridge.front(hwnd)
  if (!fronted) {
    throw new BrowserError(
      'Windows refused to bring the Chrome window to the foreground',
    )
  }
  if (!(await bridge.focus(addressField))) {
    throw new BrowserError(
      'the address-and-search field did not acquire keyboard focus',
    )
  }
  const { restored } = await bridge.key(hwnd, 'enter')
  if (!restored) {
    throw new BrowserError(
      'the setup navigation completed, but Windows refused to restore the prior foreground window',
    )
  }
}

export async function enableRemoteDebugging(
  target: ChromeTarget,
): Promise<SetupHandle> {
  const d = target.product.setup
  const bridge = uia()
  const ui = track()
  const { hwnd } = target
  const wasMinimized = await bridge.restore(hwnd)
  let openedSetupPage = false
  // Set before the toggle is pressed: a press that fails half-way may still
  // have turned the switch on, and rollback checks its state anyway.
  let enabledRemoteDebugging = false

  const closeSetupPage = async (): Promise<boolean> => {
    if (!openedSetupPage) return false
    if (!setupPageProven(await ui.read(hwnd), d)) return false
    await bridge.key(hwnd, 'w', 'ctrl')
    openedSetupPage = false
    return true
  }
  const finish = async () => {
    await ui.release()
    if (wasMinimized) await bridge.minimize(hwnd).catch(() => {})
  }
  const abort = async (error: unknown): Promise<never> => {
    try {
      if (enabledRemoteDebugging) {
        const full = await ui.snapshot(hwnd, 'full')
        const checkbox = exactSetupCheckbox(full, d)
        if (
          checkbox !== null &&
          (await bridge.toggleState(checkbox)) === 'On'
        ) {
          await bridge.toggle(checkbox)
          enabledRemoteDebugging = false
        }
      }
      await closeSetupPage()
    } catch {
      // Report the original failure; cleanup is best effort.
    } finally {
      await finish()
    }
    throw error
  }

  try {
    const native = await ui.snapshot(hwnd, 'native')
    // Only the setup page's own checkbox needs renderer nodes; any other page
    // is left unread so a stalled renderer cannot stall setup.
    if (!setupPageProven(native, d)) {
      const before = await stableNativeTabCount(ui, hwnd)
      const tabs = await ui.snapshot(hwnd, 'native')
      const newTab = exactNativeNewTabButton(tabs)
      if (newTab === null) {
        throw new BrowserError(
          `the ${d.productName} window has no structural native new-tab action`,
        )
      }
      await bridge.invoke(newTab)
      openedSetupPage = true

      const deadline = Date.now() + 3_000
      let created = await ui.snapshot(hwnd, 'native')
      while (nativeTabCount(created) !== before + 1) {
        if (Date.now() >= deadline) {
          throw new BrowserError(
            `${d.productName} did not expose exactly one newly created tab`,
          )
        }
        await sleep(100)
        created = await ui.snapshot(hwnd, 'native')
      }
      const addressField = uniqueNativeActionable(created, 'Edit', 'set_value')
      if (addressField === null) {
        throw new BrowserError(
          `the ${d.productName} window has no unique native editable address field`,
        )
      }
      await bridge.setValue(addressField, d.setupUrl)
      const refreshed = await ui.snapshot(hwnd, 'native')
      const field = uniqueNativeActionable(refreshed, 'Edit', 'set_value')
      const holdsUrl = refreshed.some(
        n => n.id === field && n.value?.trim().toLowerCase() === d.setupUrl,
      )
      if (field === null || !holdsUrl) {
        throw new BrowserError(
          'the native address field did not retain the exact setup URL',
        )
      }
      await confirmSetupNavigation(hwnd, field)
    }

    const deadline = Date.now() + SETUP_READY_TIMEOUT_MS
    for (;;) {
      const full = await ui.snapshot(hwnd, 'full')
      const checkbox = exactSetupCheckbox(full, d)
      if (checkbox !== null) {
        const state = await bridge.toggleState(checkbox)
        if (state === 'Indeterminate') {
          throw new BrowserError(
            'the remote-debugging checkbox had an indeterminate state',
          )
        }
        if (state === 'On') break
        if (!enabledRemoteDebugging) {
          enabledRemoteDebugging = true
          await bridge.toggle(checkbox)
        }
      }
      if (Date.now() >= deadline) {
        throw new BrowserError(
          `the ${d.productName} remote-debugging setup page did not become ready`,
        )
      }
      await sleep(100)
    }
  } catch (error) {
    return abort(error)
  }

  return {
    openedSetupPage,
    enabledRemoteDebugging,
    async closeForSuccess() {
      try {
        await closeSetupPage()
      } finally {
        await finish()
      }
    },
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

/** Windows of `target`'s browser that show a consent prompt right now. */
export async function openConsentPrompts(
  target: ChromeTarget,
): Promise<Set<number>> {
  const ui = track()
  try {
    const open = new Set<number>()
    for (const w of await browserWindows(target.pid)) {
      if (consentActionsInWindow(await ui.read(w.hwnd))) open.add(w.hwnd)
    }
    return open
  } finally {
    await ui.release()
  }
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

async function pressConsent(
  target: ChromeTarget,
  which: 'allow' | 'cancel',
  timeoutMs: number,
  { ignore, stop }: ConsentScan,
): Promise<boolean> {
  const ui = track()
  const deadline = Date.now() + timeoutMs
  try {
    for (;;) {
      if (stop?.()) return false
      for (const w of await browserWindows(target.pid)) {
        if (ignore?.has(w.hwnd)) continue
        const actions = consentActionsInWindow(await ui.read(w.hwnd))
        if (!actions) continue
        await uia().invoke(actions[which])
        if (await promptClosed(ui, w.hwnd)) return true
        if (await pressWithKeyboard(ui, w.hwnd, actions[which])) return true
      }
      if (Date.now() >= deadline) return false
      await sleep(100)
    }
  } finally {
    await ui.release()
  }
}

/**
 * Chrome can ignore a UIA Invoke on its prompt, so it falls back to a real
 * Enter on the button once keyboard focus is proven on it. The prompt is
 * fronted only for the key; the prior foreground window comes back after.
 */
async function pressWithKeyboard(
  ui: Tracked,
  hwnd: number,
  button: number,
): Promise<boolean> {
  const bridge = uia()
  const { fronted } = await bridge.front(hwnd)
  if (!fronted || !(await bridge.focus(button))) return false
  await bridge.key(hwnd, 'enter')
  return promptClosed(ui, hwnd)
}

/** A press counts only once the prompt is gone. */
async function promptClosed(ui: Tracked, hwnd: number): Promise<boolean> {
  for (let i = 0; i < 10; i++) {
    await sleep(100)
    if (!consentActionsInWindow(await ui.read(hwnd))) return true
  }
  return false
}
