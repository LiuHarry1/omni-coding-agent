import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const cdp = vi.hoisted(() => ({
  connectOverCDP:
    vi.fn<(endpoint: string, opts?: unknown) => Promise<unknown>>(),
}))
vi.mock('playwright-core', () => ({ chromium: cdp }))

const launch = vi.hoisted(() => ({
  defaultBrowserProduct: vi.fn(),
  isEndpointListening: vi.fn(),
  openSetupPage: vi.fn(),
}))
vi.mock('./attach-launch.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  ...launch,
}))

import {
  AWAITING_ALLOW_MESSAGE,
  createAttachedBackend,
  disconnectAttachedChrome,
} from './attached.js'
import { CHROME, EDGE } from './attach-launch.js'

const dirs: string[] = []

function profile(port?: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-setup-'))
  dirs.push(dir)
  if (port) writePort(dir, port)
  return dir
}

function writePort(dir: string, port: number): void {
  fs.writeFileSync(
    path.join(dir, 'DevToolsActivePort'),
    `${port}\n/devtools/browser/id`,
  )
}

function fakeBrowser() {
  return {
    isConnected: () => true,
    on() {},
    close: vi.fn(async () => {}),
    contexts: () => [{ pages: () => [] }],
  }
}

function ready() {
  launch.defaultBrowserProduct.mockResolvedValue(null)
  launch.isEndpointListening.mockResolvedValue(true)
  launch.openSetupPage.mockReturnValue(true)
  cdp.connectOverCDP.mockResolvedValue(fakeBrowser())
}

afterEach(async () => {
  await disconnectAttachedChrome()
  vi.resetAllMocks()
  vi.useRealTimers()
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('attach without UI automation', () => {
  it('connects to a live endpoint without opening the setup page', async () => {
    ready()
    const backend = await createAttachedBackend({ userDataDir: profile(9501) })
    expect(backend.kind).toBe('attached')
    expect(launch.openSetupPage).not.toHaveBeenCalled()
    expect(cdp.connectOverCDP).toHaveBeenCalledWith(
      'ws://127.0.0.1:9501/devtools/browser/id',
      expect.anything(),
    )
  })

  it('opens the default browser first', async () => {
    ready()
    launch.defaultBrowserProduct.mockResolvedValue(EDGE)
    launch.isEndpointListening.mockResolvedValue(false)
    const dir = profile()
    launch.openSetupPage.mockImplementation(() => {
      writePort(dir, 9502)
      launch.isEndpointListening.mockResolvedValue(true)
      return true
    })
    await createAttachedBackend({ userDataDir: dir })
    expect(launch.openSetupPage).toHaveBeenCalledTimes(1)
    expect(launch.openSetupPage.mock.calls[0][0]).toBe(EDGE)
  })

  it('treats an endpoint nobody listens on as remote debugging off', async () => {
    ready()
    const dir = profile(9503)
    launch.isEndpointListening.mockResolvedValue(false)
    launch.openSetupPage.mockImplementation(() => {
      writePort(dir, 9504)
      launch.isEndpointListening.mockImplementation(async (endpoint: string) =>
        endpoint.includes(':9504/'),
      )
      return true
    })
    await createAttachedBackend({ userDataDir: dir, browser: 'chrome' })
    expect(launch.openSetupPage.mock.calls[0][0]).toBe(CHROME)
    expect(cdp.connectOverCDP).toHaveBeenCalledWith(
      'ws://127.0.0.1:9504/devtools/browser/id',
      expect.anything(),
    )
  })

  it('opens the next browser when the first is not installed', async () => {
    ready()
    launch.isEndpointListening.mockResolvedValue(false)
    const dir = profile()
    launch.openSetupPage.mockImplementation(product => {
      if (product !== EDGE) return false
      writePort(dir, 9505)
      launch.isEndpointListening.mockResolvedValue(true)
      return true
    })
    await createAttachedBackend({ userDataDir: dir })
    expect(launch.openSetupPage.mock.calls.map(c => c[0])).toEqual([
      CHROME,
      EDGE,
    ])
  })

  it('names both browsers when neither is installed', async () => {
    ready()
    launch.isEndpointListening.mockResolvedValue(false)
    launch.openSetupPage.mockReturnValue(false)
    await expect(
      createAttachedBackend({ userDataDir: profile() }),
    ).rejects.toThrow(
      'Google Chrome or Microsoft Edge is not running and could not be opened',
    )
  })

  it('asks for the checkbox while waiting, and opens the page only once', async () => {
    ready()
    launch.isEndpointListening.mockResolvedValue(false)
    const dir = profile()
    const opts = { userDataDir: dir, browser: 'chrome' as const }

    await expect(
      createAttachedBackend({ ...opts, connectWaitMs: 50 }),
    ).rejects.toThrow('tick "Allow remote debugging for this browser instance"')
    await expect(
      createAttachedBackend({ ...opts, connectWaitMs: 50 }),
    ).rejects.toThrow(CHROME.setupUrl)
    expect(launch.openSetupPage).toHaveBeenCalledTimes(1)

    writePort(dir, 9506)
    launch.isEndpointListening.mockResolvedValue(true)
    const backend = await createAttachedBackend(opts)
    expect(backend.kind).toBe('attached')
    expect(launch.openSetupPage).toHaveBeenCalledTimes(1)
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(1)

    await createAttachedBackend(opts)
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(1)
  })

  it('asks for Allow once the box is ticked', async () => {
    ready()
    launch.isEndpointListening.mockResolvedValue(false)
    const dir = profile()
    cdp.connectOverCDP.mockReturnValue(new Promise(() => {}))
    launch.openSetupPage.mockImplementation(() => {
      writePort(dir, 9507)
      launch.isEndpointListening.mockResolvedValue(true)
      return true
    })
    await expect(
      createAttachedBackend({
        userDataDir: dir,
        browser: 'chrome',
        connectWaitMs: 50,
      }),
    ).rejects.toThrow(AWAITING_ALLOW_MESSAGE)
  })
})
