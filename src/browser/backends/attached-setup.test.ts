import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

const cdp = vi.hoisted(() => ({
  connectOverCDP:
    vi.fn<(endpoint: string, opts?: unknown) => Promise<unknown>>(),
}))
vi.mock('playwright-core', () => ({ chromium: cdp }))

const ui = vi.hoisted(() => ({
  findChromeTarget: vi.fn(),
  activePortEndpoint: vi.fn(),
  enableRemoteDebugging: vi.fn(),
  openConsentPrompts: vi.fn(),
  acceptConsent: vi.fn(),
  dismissConsent: vi.fn(),
  closeUiaBridge: vi.fn(),
}))
vi.mock('./chrome-setup/remote-debugging.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  ...ui,
}))

import { createAttachedBackend, disconnectAttachedChrome } from './attached.js'
import { CHROME, EDGE } from './chrome-setup/remote-debugging.js'
import { UiaUnavailableError } from './chrome-setup/uia-bridge.js'

const ENDPOINT = 'ws://127.0.0.1:9555/devtools/browser/id'
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!

function fakeBrowser() {
  return {
    isConnected: () => true,
    on() {},
    close: vi.fn(async () => {}),
    contexts: () => [{ pages: () => [] }],
  }
}

function setupHandle() {
  return {
    openedSetupPage: true,
    enabledRemoteDebugging: true,
    closeForSuccess: vi.fn(async () => {}),
    abort: vi.fn(async (err: unknown) => {
      throw err
    }),
  }
}

let profile = ''

beforeAll(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
})
afterAll(() => {
  Object.defineProperty(process, 'platform', platform)
})

afterEach(async () => {
  await disconnectAttachedChrome()
  vi.resetAllMocks()
  if (profile) fs.rmSync(profile, { recursive: true, force: true })
  profile = ''
})

function attach(browser: 'auto' | 'chrome' | 'edge' = 'auto') {
  profile = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-setup-'))
  return createAttachedBackend({
    autoSetup: true,
    browser,
    userDataDir: profile,
    connectWaitMs: 5_000,
  })
}

function target(product = CHROME) {
  return { product, pid: 10, hwnd: 20 }
}

/** Remote debugging already on, no prompt open, connection accepted. */
function ready() {
  ui.openConsentPrompts.mockResolvedValue(new Set())
  ui.acceptConsent.mockResolvedValue(false)
  ui.dismissConsent.mockResolvedValue(false)
  ui.activePortEndpoint.mockResolvedValue(ENDPOINT)
  cdp.connectOverCDP.mockResolvedValue(fakeBrowser())
}

describe('first connection with auto setup', () => {
  it('falls back to a running Edge when Chrome is not running', async () => {
    ready()
    ui.findChromeTarget.mockImplementation(async product =>
      product === EDGE ? target(EDGE) : null,
    )
    const backend = await attach()
    expect(backend.kind).toBe('attached')
    expect(ui.findChromeTarget.mock.calls.map(c => c[0])).toEqual([
      CHROME,
      EDGE,
    ])
    expect(cdp.connectOverCDP).toHaveBeenCalledWith(ENDPOINT, expect.anything())
  })

  it('names both browsers when neither is running', async () => {
    ui.findChromeTarget.mockResolvedValue(null)
    await expect(attach()).rejects.toThrow(
      'Google Chrome or Microsoft Edge is not running',
    )
  })

  it('asks for a window when the browser shows only its profile picker', async () => {
    ui.findChromeTarget.mockImplementation(async product =>
      product === CHROME ? 'no-window' : null,
    )
    await expect(attach()).rejects.toThrow(
      'Google Chrome is running but has no browser window open',
    )
  })

  it('turns remote debugging on, then closes the setup page', async () => {
    ready()
    const setup = setupHandle()
    ui.findChromeTarget.mockResolvedValue(target())
    ui.activePortEndpoint
      .mockResolvedValueOnce(null)
      .mockResolvedValue(ENDPOINT)
    ui.enableRemoteDebugging.mockResolvedValue(setup)
    await attach()
    expect(ui.enableRemoteDebugging).toHaveBeenCalledTimes(1)
    expect(setup.closeForSuccess).toHaveBeenCalledTimes(1)
    expect(setup.abort).not.toHaveBeenCalled()
  })

  it('rolls the switch back when the connection fails', async () => {
    ready()
    const setup = setupHandle()
    ui.findChromeTarget.mockResolvedValue(target())
    ui.activePortEndpoint
      .mockResolvedValueOnce(null)
      .mockResolvedValue(ENDPOINT)
    ui.enableRemoteDebugging.mockResolvedValue(setup)
    cdp.connectOverCDP.mockRejectedValue(new Error('handshake refused'))
    await expect(attach()).rejects.toThrow('handshake refused')
    expect(setup.abort).toHaveBeenCalledTimes(1)
    expect(setup.closeForSuccess).not.toHaveBeenCalled()
  })

  it('presses Allow only on a prompt that opened after the dial', async () => {
    ready()
    ui.findChromeTarget.mockResolvedValue(target())
    const before = new Set([77])
    ui.openConsentPrompts.mockResolvedValue(before)
    let allow!: (browser: unknown) => void
    cdp.connectOverCDP.mockReturnValue(
      new Promise(resolve => {
        allow = resolve
      }),
    )
    ui.acceptConsent.mockImplementation(async () => {
      allow(fakeBrowser())
      return true
    })
    await attach()
    expect(ui.acceptConsent).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 10 }),
      4_000,
      expect.objectContaining({ ignore: before }),
    )
  })

  it('redials once when the handshake fails after Allow', async () => {
    ready()
    ui.findChromeTarget.mockResolvedValue(target())
    let refuse!: (err: Error) => void
    cdp.connectOverCDP
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          refuse = reject
        }),
      )
      .mockResolvedValueOnce(fakeBrowser())
    ui.acceptConsent.mockImplementationOnce(async () => {
      refuse(new Error('handshake dropped'))
      return true
    })
    const backend = await attach()
    expect(backend.kind).toBe('attached')
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(2)
  })

  it('asks the user instead when UI Automation cannot run', async () => {
    ready()
    ui.findChromeTarget.mockRejectedValue(
      new UiaUnavailableError('ConstrainedLanguage mode'),
    )
    await expect(attach('chrome')).rejects.toThrow(
      'Automatic remote-debugging setup is unavailable on this machine (ConstrainedLanguage mode)',
    )

    ui.findChromeTarget.mockRejectedValue(
      new UiaUnavailableError('ConstrainedLanguage mode'),
    )
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-setup-'))
    fs.writeFileSync(
      path.join(profile, 'DevToolsActivePort'),
      '9666\n/devtools/browser/manual',
    )
    await createAttachedBackend({
      autoSetup: true,
      browser: 'chrome',
      userDataDir: profile,
    })
    expect(cdp.connectOverCDP).toHaveBeenCalledWith(
      'ws://127.0.0.1:9666/devtools/browser/manual',
      expect.anything(),
    )
  })
})
