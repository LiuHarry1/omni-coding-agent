import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrowserError, resolveBrowserMode } from '../types.js'

const cdp = vi.hoisted(() => ({
  connectOverCDP:
    vi.fn<(endpoint: string, opts?: unknown) => Promise<unknown>>(),
}))
vi.mock('playwright-core', () => ({ chromium: cdp }))
vi.mock('./attach-launch.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  defaultBrowserProduct: async () => null,
  isEndpointListening: async () => true,
  openSetupPage: () => true,
}))

import {
  AWAITING_ALLOW_MESSAGE,
  createAttachedBackend,
  disconnectAttachedChrome,
  defaultChromeUserDataDir,
  parseDevToolsActivePort,
  readAttachEndpoint,
  REMOTE_DEBUGGING_OFF_MESSAGE,
} from './attached.js'
import { createContextBackend } from './isolated.js'

type BrowserContext = Parameters<typeof createContextBackend>[0]

describe('attach endpoint discovery', () => {
  it('reads the port and browser path Chrome writes', () => {
    expect(
      parseDevToolsActivePort('9223\n/devtools/browser/14206acf-2c0d\n'),
    ).toBe('ws://127.0.0.1:9223/devtools/browser/14206acf-2c0d')
    expect(parseDevToolsActivePort('9222\r\n/devtools/browser/abc')).toBe(
      'ws://127.0.0.1:9222/devtools/browser/abc',
    )
  })

  it('falls back to the bare browser path and rejects a bad port', () => {
    expect(parseDevToolsActivePort('9222')).toBe(
      'ws://127.0.0.1:9222/devtools/browser',
    )
    expect(parseDevToolsActivePort('')).toBeNull()
    expect(
      parseDevToolsActivePort('not-a-port\n/devtools/browser/x'),
    ).toBeNull()
    expect(parseDevToolsActivePort('70000\n/devtools/browser/x')).toBeNull()
  })

  it("defaults to Chrome's standard profile on each platform", () => {
    expect(
      defaultChromeUserDataDir(
        'win32',
        { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
        'C:\\Users\\u',
      ),
    ).toBe('C:\\Users\\u\\AppData\\Local\\Google\\Chrome\\User Data')
    expect(defaultChromeUserDataDir('darwin', {}, '/Users/u')).toBe(
      '/Users/u/Library/Application Support/Google/Chrome',
    )
    expect(defaultChromeUserDataDir('linux', {}, '/home/u')).toBe(
      '/home/u/.config/google-chrome',
    )
  })

  it('tells the user how to enable remote debugging when it is off', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'))
    try {
      expect(() => readAttachEndpoint(dir)).toThrow(BrowserError)
      expect(() => readAttachEndpoint(dir)).toThrow(
        'chrome://inspect/#remote-debugging',
      )
      fs.writeFileSync(
        path.join(dir, 'DevToolsActivePort'),
        '9333\n/devtools/browser/id',
      )
      expect(readAttachEndpoint(dir)).toBe(
        'ws://127.0.0.1:9333/devtools/browser/id',
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
    expect(REMOTE_DEBUGGING_OFF_MESSAGE).toContain('browser.mode')
  })
})

function chromeProfile(port: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-'))
  fs.writeFileSync(
    path.join(dir, 'DevToolsActivePort'),
    `${port}\n/devtools/browser/id`,
  )
  return dir
}

function fakeBrowser() {
  return {
    isConnected: () => true,
    on() {},
    close: vi.fn(async () => {}),
    contexts: () => [fakeContext([])],
  }
}

describe('waiting for Chrome to allow the connection', () => {
  afterEach(async () => {
    await disconnectAttachedChrome()
    cdp.connectOverCDP.mockReset()
  })

  it('tells the model to ask for Allow and keeps one attempt pending', async () => {
    let allow!: (browser: unknown) => void
    cdp.connectOverCDP.mockReturnValueOnce(
      new Promise(resolve => {
        allow = resolve
      }),
    )
    const userDataDir = chromeProfile(9401)

    await expect(
      createAttachedBackend({ userDataDir, connectWaitMs: 10 }),
    ).rejects.toThrow(AWAITING_ALLOW_MESSAGE)
    await expect(
      createAttachedBackend({ userDataDir, connectWaitMs: 10 }),
    ).rejects.toThrow(AWAITING_ALLOW_MESSAGE)
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(1)

    allow(fakeBrowser())
    const backend = await createAttachedBackend({ userDataDir })
    expect(backend.kind).toBe('attached')
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(1)
  })

  it('joins concurrent callers to a single connection', async () => {
    cdp.connectOverCDP.mockResolvedValue(fakeBrowser())
    const userDataDir = chromeProfile(9402)
    const [a, b] = await Promise.all([
      createAttachedBackend({ userDataDir }),
      createAttachedBackend({ userDataDir }),
    ])
    expect(a).not.toBe(b)
    expect(cdp.connectOverCDP).toHaveBeenCalledTimes(1)
  })

  it('starts over when Chrome restarted on a new port', async () => {
    cdp.connectOverCDP
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValueOnce(fakeBrowser())
    await expect(
      createAttachedBackend({
        userDataDir: chromeProfile(9403),
        connectWaitMs: 10,
      }),
    ).rejects.toThrow(AWAITING_ALLOW_MESSAGE)
    const backend = await createAttachedBackend({
      userDataDir: chromeProfile(9404),
    })
    expect(backend.kind).toBe('attached')
    expect(cdp.connectOverCDP).toHaveBeenLastCalledWith(
      'ws://127.0.0.1:9404/devtools/browser/id',
      expect.anything(),
    )
  })
})

describe('browser mode', () => {
  it("attaches to the user's Chrome unless a mode is configured", () => {
    expect(resolveBrowserMode(undefined)).toBe('attach')
    expect(resolveBrowserMode('bogus')).toBe('attach')
    expect(resolveBrowserMode('extension')).toBe('extension')
    expect(resolveBrowserMode('isolated')).toBe('isolated')
    expect(resolveBrowserMode('auto')).toBe('auto')
  })
})

interface FakePage {
  id: string
  currentUrl: string
  closed: boolean
  url(): string
  title(): Promise<string>
  isClosed(): boolean
  once(event: string, fn: () => void): void
  on(event: string, fn: (page: FakePage) => void): void
  close(): Promise<void>
  goto(url: string): Promise<void>
}

function fakePage(id: string, url: string): FakePage {
  return {
    id,
    currentUrl: url,
    closed: false,
    url() {
      return this.currentUrl
    },
    async title() {
      return id
    },
    isClosed() {
      return this.closed
    },
    once() {},
    on() {},
    async close() {
      this.closed = true
    },
    async goto(next) {
      this.currentUrl = next
    },
  }
}

function fakeContext(userPages: FakePage[]): BrowserContext {
  const pages = [...userPages]
  let next = 0
  return {
    pages: () => pages,
    async newPage() {
      const page = fakePage(`agent-${next++}`, 'about:blank')
      pages.push(page)
      return page
    },
    async newCDPSession(page: FakePage) {
      return {
        async send() {
          return { targetInfo: { targetId: page.id } }
        },
      }
    },
  } as unknown as BrowserContext
}

describe('attached tab ownership', () => {
  it("never lists or reuses the user's own tabs", async () => {
    const userTabs = [
      fakePage('user-mail', 'https://mail.example.com/'),
      fakePage('user-blank', 'about:blank'),
    ]
    const context = fakeContext(userTabs)
    const backend = createContextBackend(context, {
      kind: 'attached',
      ownTabsOnly: true,
      dispose: async () => {},
    })

    expect(await backend.listTabs()).toEqual([])
    const tab = await backend.createTab('https://example.com/')
    expect(tab.targetId).toBe('agent-0')
    expect((await backend.listTabs()).map(t => t.targetId)).toEqual(['agent-0'])
    await expect(backend.send('user-mail', 'Page.reload')).rejects.toThrow(
      'Unknown tab',
    )
    const agentPage = context.pages().at(-1) as unknown as FakePage
    await backend.dispose()
    expect(userTabs.every(page => !page.closed)).toBe(true)
    expect(agentPage.closed).toBe(true)
  })

  it('keeps reusing the launched blank page for an isolated Chrome', async () => {
    const backend = createContextBackend(
      fakeContext([fakePage('launched', 'about:blank')]),
      { kind: 'isolated', ownTabsOnly: false, dispose: async () => {} },
    )
    expect((await backend.createTab()).targetId).toBe('launched')
  })
})
