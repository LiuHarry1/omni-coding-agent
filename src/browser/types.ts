/**
 * The one contract the tool layer is allowed to see.
 *
 * Three backends implement it: a Chrome we launch ourselves (phase 1), a
 * loopback relay fronting the user's signed-in Chrome via a MV3 extension
 * (phase 2), and the user's running Chrome attached over its built-in remote
 * debugging (default). All speak raw CDP. The Playwright layer
 * (`src/browser/playwright/`) sits beside this contract: isolated and attached
 * reuse the Page objects they own, extension reaches them via connectOverCDP
 * against a synthetic browser target the relay exposes.
 */

export interface BrowserTab {
  /** CDP target id. The only tab handle that crosses this boundary. */
  targetId: string
  url: string
  title: string
}

export type BrowserMode = 'attach' | 'isolated' | 'extension' | 'auto'

export const DEFAULT_BROWSER_MODE: BrowserMode = 'attach'

const BROWSER_MODES: readonly BrowserMode[] = [
  'attach',
  'isolated',
  'extension',
  'auto',
]

export function resolveBrowserMode(mode: unknown): BrowserMode {
  return BROWSER_MODES.includes(mode as BrowserMode)
    ? (mode as BrowserMode)
    : DEFAULT_BROWSER_MODE
}

export interface BrowserBackend {
  /** isolated launches its own Chrome; attached and extension drive the user's. */
  readonly kind: 'isolated' | 'attached' | 'extension'
  listTabs(): Promise<BrowserTab[]>
  createTab(url?: string): Promise<BrowserTab>
  closeTab(targetId: string): Promise<void>
  /** Send a CDP command scoped to one page target. */
  send<T = unknown>(
    targetId: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>
  /** Active tab in the user's current window before an agent operation. */
  getActiveUserTabId(): Promise<string | null>
  /** L1 activates the tab only; L2 also focuses the window. */
  focusTab(targetId: string, level: 'tab' | 'window'): Promise<void>
  /** Switch back to a tab the user had open (tab level only). */
  restoreTab(targetId: string): Promise<void>
  /**
   * Wait for a download this tab starts at or after `since` (epoch ms) and
   * resolve once the browser has finished writing it, or null on timeout.
   * Only backends whose browser does not report downloads to Playwright
   * implement this; the others use Playwright's `download` event.
   */
  waitForDownload?(
    targetId: string,
    opts: {
      since: number
      timeoutMs: number
      signal?: AbortSignal
      /** Exact link URL when the initiating ref resolves to an anchor. */
      expectedUrl?: string
    },
  ): Promise<BackendDownload | null>
  dispose(): Promise<void>
}

/** A finished download that the browser saved to local disk itself. */
export interface BackendDownload {
  url: string
  /** Absolute path of the finished file on this machine. */
  filename: string
  /** The site's file name, before the browser de-duplicates it. */
  suggestedName?: string
}

export class BrowserError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BrowserError'
  }
}

/** Thrown when a ref no longer points at what the model expected. */
export class StaleRefError extends BrowserError {
  constructor(message: string) {
    super(message)
    this.name = 'StaleRefError'
  }
}

/** What a snapshot costs the model, and whether it had to be cut. */
export interface SnapshotResult {
  url: string
  title: string
  text: string
  /** Ref-bearing nodes that survived the budget. */
  nodes: number
  truncated: boolean
}

export type SnapshotMode = 'efficient' | 'full'

export interface SnapshotOpts {
  /** Cap on ref-bearing nodes. Bounds the tree the way the model counts it. */
  maxNodes?: number
  maxChars?: number
  /** CSS selector; snapshot this subtree instead of the whole page. */
  selector?: string
  /** Explicit depth override (default DEFAULT_SNAPSHOT_DEPTH, i.e. maxDepth 30). */
  depth?: number
  /** Only keep ref-bearing nodes (and their ancestors). Cheaper for driving actions. */
  interactive?: boolean
  /** Capture an in-page Error/Yes-No modal only — never walk the full tree. */
  dialogOnly?: boolean
  /** Append discovered link hrefs. */
  urls?: boolean
  /** efficient = controls tier; full = wider tree. */
  mode?: SnapshotMode
}

/**
 * An element the way the tool layer talks about it. Deliberately not geometry:
 * Playwright locators do their own hit-testing, so coordinates would be a
 * number nobody acts on.
 */
export interface ResolvedElement {
  ref: string
  role: string
  name: string
  /** Lowercase tag; the one structural fact form filling still branches on. */
  tag: string
  /** What the control holds after a write, when readable. */
  value?: string
  /** Set when the control rejects input, so a no-op write is not a success. */
  readOnly?: boolean
  disabled?: boolean
}

export type FormFieldKind = 'textbox' | 'checkbox' | 'radio' | 'combobox'

export interface FormField {
  ref: string
  /** For a checkbox or radio, "true"/"false"; otherwise the text or option label. */
  value: string
  /** Inferred from the element's role when omitted. */
  kind?: FormFieldKind
}

export interface FilledField {
  ref: string
  role: string
  name: string
  /** What the control holds afterwards, when readable. */
  value?: string
  status: 'filled' | 'skipped' | 'failed'
  reason?: string
}

export interface ConsoleEntry {
  level: string
  text: string
  at: number
}

export interface NetworkEntry {
  id: number
  /** Which API the page used. Only these two are observable without CDP events. */
  kind: 'fetch' | 'xhr'
  method: string
  url: string
  /** 0 while pending, or when the request never reached a server. */
  status: number
  statusText: string
  ok: boolean
  pending: boolean
  /** True when the request never got a response at all (DNS, offline, CORS, abort). */
  failed: boolean
  error: string
  startedAt: number
  durationMs: number
}

export interface BrowserConfig {
  /**
   * When false (default), the default coding agent has no browser_* tools.
   * Set true to restore deferred browser tools on non-browser profiles.
   * The `browser` primary agent always has browser tools regardless of this flag.
   */
  enabled?: boolean
  /**
   * Which browser the tools drive.
   *   attach    — the user's own running Chrome or Edge over its built-in
   *               remote debugging, no extension; pages load with their real
   *               logged-in sessions. On Windows the agent enables it and
   *               answers the Allow prompt itself (default)
   *   isolated  — a Chrome the agent launches, with its own profile
   *   extension — the user's own Chrome via the bridge extension, so pages load
   *               with their real logged-in sessions; asks for access when it
   *               first needs the browser
   *   auto      — use the extension if it is already connected, otherwise fall
   *               back to isolated without prompting
   */
  mode?: BrowserMode
  /**
   * Attach mode: the Chrome user data dir whose `DevToolsActivePort` names the
   * debugging endpoint. Default: the standard Google Chrome profile location.
   */
  attachUserDataDir?: string
  /**
   * Attach mode on Windows: turn remote debugging on and press Allow in
   * Chrome's "Allow remote debugging?" prompt automatically. Default: true.
   */
  attachAutoSetup?: boolean
  /**
   * Attach mode: which of the user's browsers to attach. `auto` (default)
   * prefers a running Chrome and falls back to a running Edge.
   */
  attachBrowser?: 'auto' | 'chrome' | 'edge'
  /**
   * Pin the loopback port the extension connects back on. Normally unset, so
   * the OS assigns a free one and nothing can collide.
   */
  relayPort?: number
  /**
   * The bridge extension's auto-connect token, copied from its popup. When set
   * (or via AGENT_BROWSER_EXTENSION_TOKEN, which wins) the extension connects
   * without the Allow prompt. It grants control of the logged-in browser, so
   * keep it in user settings rather than a committed project file.
   */
  extensionToken?: string
  /**
   * Isolated Chrome userDataDir.
   *   fresh   — temp dir, deleted when this chat's browser closes (default)
   *   persist — keep cookies under the agent home, per chat session
   */
  profile?: 'fresh' | 'persist'
  /** Run without a visible window. Default false so the user can watch. */
  headless?: boolean
  /** Chrome channel for the isolated backend. Default `chrome` (system install). */
  channel?: string
  viewportWidth?: number
  viewportHeight?: number
  /** Idle minutes before the browser is torn down. Default 30. */
  idleTimeoutMinutes?: number
  /**
   * Extension mode: after click/type, switch back to the tab the user had open.
   * Default false — the agent does not bounce your tab strip after each action.
   */
  restoreTabAfterInput?: boolean
  /**
   * Extension mode: how long to wait on a slow background load before L1 tab
   * focus during reads. Reserved for future tuning; reads stay L0 (background).
   */
  readBoostTimeoutMs?: number
}
