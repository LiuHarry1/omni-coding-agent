import { describe, expect, it } from 'vitest'
import {
  CuaRefusedError,
  UiaUnavailableError,
  parseCallFailure,
  topmostFirst,
  type CuaWindow,
} from './cua-bridge.js'

describe('window order', () => {
  it('puts the highest z_index first and unknown stacking last', () => {
    const w = (window_id: number, z_index?: number): CuaWindow => ({
      window_id,
      pid: 1,
      title: '',
      minimized: false,
      z_index,
    })
    expect(
      topmostFirst([w(1, 0), w(2), w(3, 4), w(4, 1)]).map(x => x.window_id),
    ).toEqual([3, 4, 1, 2])
  })
})

describe('cua-driver call failures', () => {
  it('reads a structured refusal', () => {
    const err = parseCallFailure(
      'click',
      JSON.stringify({
        refusal: { code: 'stale_element_token', message: 'read again' },
        status: 'refused',
      }),
      '',
    )
    expect(err).toBeInstanceOf(CuaRefusedError)
    expect((err as CuaRefusedError).code).toBe('stale_element_token')
  })

  it('treats a missing daemon as unavailable automation', () => {
    const err = parseCallFailure(
      'list_windows',
      '',
      'Cua Driver daemon is not running on \\\\.\\pipe\\baize-cua-driver.\n',
    )
    expect(err).toBeInstanceOf(UiaUnavailableError)
  })

  it('keeps plain-text tool errors', () => {
    const err = parseCallFailure(
      'get_window_state',
      'No window with window_id 1 exists.\n',
      '',
    )
    expect(err).not.toBeInstanceOf(UiaUnavailableError)
    expect(err.message).toMatch(/No window with window_id 1/)
  })
})
