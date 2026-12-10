/**
 * The parts of attach mode that touch the machine outside the browser
 * connection: which browser is the default, where it is installed, opening its
 * remote-debugging page, and probing a `DevToolsActivePort` endpoint.
 *
 * The only processes started are `reg.exe query` (read-only) and the browser
 * executable itself. Ticking "Allow remote debugging for this browser
 * instance" and clicking Allow are left to the user.
 */

import { execFile, spawn } from 'child_process'
import * as fs from 'fs'
import * as net from 'net'
import * as path from 'path'

/** A Chromium browser whose own profile can be attached. */
export interface AttachProduct {
  id: 'chrome' | 'edge'
  productName: string
  setupUrl: string
}

export const CHROME: AttachProduct = {
  id: 'chrome',
  productName: 'Google Chrome',
  setupUrl: 'chrome://inspect/#remote-debugging',
}

export const EDGE: AttachProduct = {
  id: 'edge',
  productName: 'Microsoft Edge',
  setupUrl: 'edge://inspect/#remote-debugging',
}

const WINDOWS_INSTALL: Record<AttachProduct['id'], string[]> = {
  chrome: ['Google', 'Chrome', 'Application', 'chrome.exe'],
  edge: ['Microsoft', 'Edge', 'Application', 'msedge.exe'],
}

const MAC_INSTALL: Record<AttachProduct['id'], string> = {
  chrome: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  edge: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
}

const LINUX_INSTALL: Record<AttachProduct['id'], string[]> = {
  chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
  edge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
}

/** The product's executable from its standard install location. */
export function installedBrowserPath(
  product: AttachProduct,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: (file: string) => boolean = fs.existsSync,
): string | null {
  if (platform === 'win32') {
    const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA]
    for (const root of roots) {
      if (!root) continue
      const file = path.win32.join(root, ...WINDOWS_INSTALL[product.id])
      if (exists(file)) return file
    }
    return null
  }
  const files =
    platform === 'darwin'
      ? [MAC_INSTALL[product.id]]
      : LINUX_INSTALL[product.id]
  return files.find(file => exists(file)) ?? null
}

const USER_CHOICE_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice'

/** The browser a `reg query ... /v ProgId` output names, if it is Chrome or Edge. */
export function productFromProgId(regOutput: string): AttachProduct | null {
  const progId = /\bProgId\s+REG_SZ\s+(\S+)/i.exec(regOutput)?.[1]
  if (progId === 'ChromeHTML') return CHROME
  if (progId === 'MSEdgeHTM') return EDGE
  return null
}

/** The user's default browser when it is Chrome or Edge (Windows only). */
export function defaultBrowserProduct(
  platform: NodeJS.Platform = process.platform,
): Promise<AttachProduct | null> {
  if (platform !== 'win32') return Promise.resolve(null)
  return new Promise(resolve => {
    execFile(
      'reg.exe',
      ['query', USER_CHOICE_KEY, '/v', 'ProgId'],
      { windowsHide: true, timeout: 5_000 },
      (err, stdout) => resolve(err ? null : productFromProgId(stdout)),
    )
  })
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    path
      .normalize(p)
      .replace(/[\\/]+$/, '')
      .toLowerCase()
  return norm(a) === norm(b)
}

/** Arguments that open `product`'s remote-debugging page in `userDataDir`. */
export function setupPageArgs(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): string[] {
  return samePath(userDataDir, defaultDir)
    ? [product.setupUrl]
    : [`--user-data-dir=${userDataDir}`, product.setupUrl]
}

/**
 * Open the remote-debugging page in the user's own browser profile. A running
 * browser opens it as a new tab; a closed one starts with it. Returns false
 * when the browser is not installed.
 */
export function openSetupPage(
  product: AttachProduct,
  userDataDir: string,
  defaultDir: string,
): boolean {
  const exe = installedBrowserPath(product)
  if (!exe) return false
  // Detached: the browser outlives this process and is not its child.
  const child = spawn(exe, setupPageArgs(product, userDataDir, defaultDir), {
    detached: true,
    stdio: 'ignore',
  })
  child.on('error', () => {})
  child.unref()
  return true
}

/**
 * Whether something accepts TCP connections on the endpoint's loopback port.
 * A `DevToolsActivePort` left behind by a browser that has since exited names
 * a port nobody listens on.
 */
export function isEndpointListening(
  endpoint: string,
  timeoutMs = 1_000,
): Promise<boolean> {
  let port: number
  try {
    port = Number(new URL(endpoint).port)
  } catch {
    return Promise.resolve(false)
  }
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false)
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}
