import { describe, expect, it } from 'vitest'
import { applyEmbeddedCuaDriver } from './embedded-cua.js'

describe('embedded cua-driver MCP', () => {
  it('rewrites the stdio server onto the host daemon socket', () => {
    const servers = applyEmbeddedCuaDriver(
      {
        'cua-driver': { command: 'cua-driver', args: ['mcp'] },
        other: { command: 'other', args: ['serve'] },
      },
      {
        CUA_DRIVER_BIN:
          '/Applications/Baize.app/Contents/Resources/cua-driver/cua-driver',
        CUA_DRIVER_EMBEDDED_SOCKET: '/tmp/baize-cua.sock',
        CUA_DRIVER_HOST_BUNDLE_ID: 'com.baize.desktop',
      },
    )

    expect(servers['cua-driver']).toEqual({
      command:
        '/Applications/Baize.app/Contents/Resources/cua-driver/cua-driver',
      args: [
        'mcp',
        '--embedded',
        '--socket',
        '/tmp/baize-cua.sock',
        '--host-bundle-id',
        'com.baize.desktop',
      ],
      env: {
        CUA_DRIVER_EMBEDDED: '1',
        CUA_DRIVER_HOST_BUNDLE_ID: 'com.baize.desktop',
      },
    })
    expect(servers.other).toEqual({ command: 'other', args: ['serve'] })
  })

  it('leaves the configured command when Baize did not start a daemon', () => {
    const servers = {
      'cua-driver': { command: 'cua-driver', args: ['mcp'] },
    }
    expect(applyEmbeddedCuaDriver(servers, {})).toBe(servers)
  })
})
