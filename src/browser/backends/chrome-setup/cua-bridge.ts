/**
 * Windows UI Automation for the Chrome setup flow, delegated to the cua-driver
 * daemon the desktop app embeds (`CUA_DRIVER_BIN`, `CUA_DRIVER_EMBEDDED_SOCKET`).
 * Each call is one `cua-driver call <tool> --socket <pipe>` with JSON on
 * stdin, so nothing compiles or injects code at runtime.
 *
 * Element tokens are scoped to the driver session named here: a token from
 * `windowState` is only valid for `click` in the same session, until the next
 * read of the same window replaces it.
 */

import { execFile } from 'child_process'

export interface CuaWindow {
  window_id: number
  pid: number
  title: string
  minimized: boolean
  z_index?: number
}

export interface CuaFrame {
  x: number
  y: number
  w: number
  h: number
}

export interface CuaElement {
  element_token: string
  element_index?: number
  parent_index?: number
  role: string
  label?: string
  value?: string
  actions?: string[]
  enabled?: boolean
  in_web_content?: boolean
  /** The selected tab, or a checkbox's checked state. */
  selected?: boolean
  frame?: CuaFrame
  depth: number
}

/** Display-only rows (static text, panes) that carry no element token. */
export interface CuaObservation {
  role: string
  label?: string
  depth: number
}

export interface CuaWindowState {
  window_title?: string
  truncated?: boolean
  elements: CuaElement[]
  observations?: CuaObservation[]
}

/**
 * UI Automation cannot run here (no embedded cua-driver daemon, or it is not
 * answering). Callers fall back to asking the user.
 */
export class UiaUnavailableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UiaUnavailableError'
  }
}

/** The daemon answered, but declined the action. */
export class CuaRefusedError extends Error {
  constructor(
    readonly tool: string,
    readonly code: string,
    message: string,
  ) {
    super(`cua-driver ${tool} refused (${code}): ${message}`)
    this.name = 'CuaRefusedError'
  }
}

const SESSION = 'baix-chrome-setup'
const CALL_TIMEOUT_MS = 30_000
const WALK_TIMEOUT_MS = 5_000

function daemon(env: NodeJS.ProcessEnv = process.env) {
  const bin = env.CUA_DRIVER_BIN?.trim()
  const socket = env.CUA_DRIVER_EMBEDDED_SOCKET?.trim()
  if (!bin || !socket) {
    throw new UiaUnavailableError(
      'no embedded cua-driver daemon (CUA_DRIVER_BIN / CUA_DRIVER_EMBEDDED_SOCKET are unset)',
    )
  }
  return { bin, socket }
}

/** Refusals come back on stdout as JSON; transport failures as plain text. */
export function parseCallFailure(
  tool: string,
  stdout: string,
  stderr: string,
): Error {
  try {
    const body = JSON.parse(stdout) as {
      refusal?: { code?: string; message?: string }
      error?: string
    }
    if (body.refusal) {
      return new CuaRefusedError(
        tool,
        body.refusal.code ?? 'refused',
        body.refusal.message ?? '',
      )
    }
  } catch {
    // Not JSON: a plain-text error.
  }
  const text = (stderr.trim() || stdout.trim()).slice(0, 1000)
  if (/daemon is not running/i.test(text)) {
    return new UiaUnavailableError(`cua-driver daemon unavailable: ${text}`)
  }
  return new Error(`cua-driver ${tool} failed: ${text || 'no output'}`)
}

export function cuaCall<T>(
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = CALL_TIMEOUT_MS,
): Promise<T> {
  let target: ReturnType<typeof daemon>
  try {
    target = daemon()
  } catch (err) {
    return Promise.reject(err)
  }
  return new Promise<T>((resolve, reject) => {
    const child = execFile(
      target.bin,
      ['call', tool, '--socket', target.socket],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
          reject(
            new UiaUnavailableError(
              `cua-driver could not start: ${err.message}`,
            ),
          )
          return
        }
        if (err) {
          reject(
            err.killed
              ? new Error(`cua-driver ${tool} timed out after ${timeoutMs}ms`)
              : parseCallFailure(tool, stdout, stderr),
          )
          return
        }
        try {
          resolve(JSON.parse(stdout) as T)
        } catch {
          reject(parseCallFailure(tool, stdout, stderr))
        }
      },
    )
    child.stdin?.end(JSON.stringify(args))
  })
}

/**
 * A higher `z_index` is closer to the front; `null` means the stacking order
 * is unknown, so those windows sort last.
 */
export function topmostFirst(windows: CuaWindow[]): CuaWindow[] {
  const z = (w: CuaWindow) => w.z_index ?? -Infinity
  return [...windows].sort((a, b) => z(b) - z(a))
}

/** Top-level windows of `pid`, topmost first. */
export async function listWindows(pid: number): Promise<CuaWindow[]> {
  const { windows } = await cuaCall<{ windows?: CuaWindow[] }>('list_windows', {
    pid,
  })
  return topmostFirst((windows ?? []).filter(w => w.pid === pid))
}

/** The window's UIA tree without a screenshot; mints tokens for `click`. */
export function windowState(
  pid: number,
  windowId: number,
  limits: { maxElements: number; maxDepth?: number },
): Promise<CuaWindowState> {
  return cuaCall<CuaWindowState>('get_window_state', {
    pid,
    window_id: windowId,
    session: SESSION,
    tree_format: 'elements',
    include_screenshot: false,
    max_elements: limits.maxElements,
    ...(limits.maxDepth ? { max_depth: limits.maxDepth } : {}),
    // The driver's 1s default walk budget returns partial trees on busy pages.
    timeout_ms: WALK_TIMEOUT_MS,
  })
}

/**
 * Restore and activate a window. cua-driver refuses element clicks on a
 * minimized window, and offers no restore that keeps the foreground.
 */
export function bringToFront(pid: number, windowId: number): Promise<unknown> {
  return cuaCall('bring_to_front', {
    pid,
    window_id: windowId,
    session: SESSION,
  })
}

/** UIA Invoke in the background, or a real click with a brief foreground swap. */
export function click(
  elementToken: string,
  delivery: 'background' | 'foreground' = 'background',
): Promise<unknown> {
  return cuaCall('click', {
    element_token: elementToken,
    session: SESSION,
    delivery_mode: delivery,
  })
}

/**
 * Start an executable through the daemon's ShellExecuteEx, without taking
 * focus. The process is not a child of this agent and outlives it.
 */
export function launchApp(path: string, args: string[] = []): Promise<unknown> {
  return cuaCall(
    'launch_app',
    {
      path,
      session: SESSION,
      ...(args.length > 0 ? { additional_arguments: args } : {}),
    },
    60_000,
  )
}

/** UIA ValuePattern.SetValue; does not focus or commit. */
export function setValue(
  elementToken: string,
  value: string,
): Promise<unknown> {
  return cuaCall('set_value', {
    element_token: elementToken,
    session: SESSION,
    value,
  })
}

/**
 * Focus the element in its briefly fronted window and press `key`; the
 * window that was in front comes back afterwards.
 */
export function pressKey(elementToken: string, key: string): Promise<unknown> {
  return cuaCall('press_key', {
    element_token: elementToken,
    session: SESSION,
    key,
    delivery_mode: 'foreground',
  })
}
