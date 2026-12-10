import * as net from 'net'
import { describe, expect, it } from 'vitest'
import {
  CHROME,
  EDGE,
  installedBrowserPath,
  isEndpointListening,
  productFromProgId,
  setupPageArgs,
} from './attach-launch.js'

describe('default browser', () => {
  it('reads Chrome and Edge from the https UserChoice ProgId', () => {
    const out = (progId: string) =>
      `\r\nHKEY_CURRENT_USER\\...\\UserChoice\r\n    ProgId    REG_SZ    ${progId}\r\n`
    expect(productFromProgId(out('ChromeHTML'))).toBe(CHROME)
    expect(productFromProgId(out('MSEdgeHTM'))).toBe(EDGE)
    expect(productFromProgId(out('FirefoxURL-308046B0AF4A39CB'))).toBeNull()
    expect(productFromProgId('')).toBeNull()
  })
})

describe('setup page', () => {
  it('opens the inspect URL, naming the profile only when it is not the default', () => {
    expect(
      setupPageArgs(CHROME, 'C:\\Chrome\\User Data', 'c:\\chrome\\user data\\'),
    ).toEqual(['chrome://inspect/#remote-debugging'])
    expect(setupPageArgs(EDGE, 'D:\\profile', 'C:\\Edge\\User Data')).toEqual([
      '--user-data-dir=D:\\profile',
      'edge://inspect/#remote-debugging',
    ])
  })

  it('finds the per-machine or per-user Windows install', () => {
    const env = {
      ProgramFiles: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local',
    }
    const userEdge =
      'C:\\Users\\u\\AppData\\Local\\Microsoft\\Edge\\Application\\msedge.exe'
    expect(installedBrowserPath(EDGE, 'win32', env, f => f === userEdge)).toBe(
      userEdge,
    )
    expect(installedBrowserPath(CHROME, 'win32', env, () => false)).toBeNull()
  })
})

describe('endpoint probe', () => {
  it('tells a live port from a stale one', async () => {
    const server = net.createServer(socket => socket.destroy())
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as net.AddressInfo
    try {
      expect(
        await isEndpointListening(`ws://127.0.0.1:${port}/devtools/browser/x`),
      ).toBe(true)
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
    expect(
      await isEndpointListening(`ws://127.0.0.1:${port}/devtools/browser/x`),
    ).toBe(false)
  })
})
