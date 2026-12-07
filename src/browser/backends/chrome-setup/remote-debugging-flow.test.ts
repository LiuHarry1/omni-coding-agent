import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CuaElement, CuaWindow, CuaWindowState } from './cua-bridge.js'

const cua = vi.hoisted(() => ({
  listWindows: vi.fn(),
  windowState: vi.fn(),
  click: vi.fn(),
  bringToFront: vi.fn(),
  setValue: vi.fn(),
  pressKey: vi.fn(),
  launchApp: vi.fn(),
}))
vi.mock('./cua-bridge.js', async importOriginal => ({
  ...(await importOriginal<object>()),
  ...cua,
}))

import {
  CHROME,
  enableRemoteDebugging,
  openConsentPrompts,
} from './remote-debugging.js'

const URL = CHROME.setup.setupUrl

function win(window_id: number, minimized = false): CuaWindow {
  return { window_id, pid: 10, title: '', minimized, z_index: 0 }
}

/** The user's selected tab already shows the setup page. */
function setupPage(checked: boolean | undefined): CuaWindowState {
  const el = (e: Partial<CuaElement> & { role: string }): CuaElement => ({
    element_token: `s1:${e.element_index}`,
    depth: 8,
    actions: [],
    ...e,
  })
  return {
    elements: [
      el({
        element_index: 0,
        role: 'Edit',
        value: URL,
        actions: ['set_value'],
      }),
      el({
        element_index: 1,
        role: 'Document',
        value: URL,
        frame: { x: 0, y: 100, w: 800, h: 600 },
      }),
      el({
        element_index: 2,
        role: 'CheckBox',
        in_web_content: true,
        actions: ['toggle'],
        parent_index: 1,
        frame: { x: 200, y: 200, w: 13, h: 13 },
        ...(checked === undefined ? {} : { selected: checked }),
      }),
      el({
        element_index: 3,
        role: 'TabItem',
        selected: true,
        actions: ['select'],
        frame: { x: 0, y: 0, w: 200, h: 40 },
      }),
    ],
  }
}

afterEach(() => vi.resetAllMocks())

describe('enableRemoteDebugging', () => {
  const target = { product: CHROME, pid: 10, hwnd: 20 }

  it('does not press a switch that is already on', async () => {
    cua.listWindows.mockResolvedValue([win(20)])
    cua.windowState.mockResolvedValue(setupPage(true))
    const setup = await enableRemoteDebugging(target)
    expect(cua.click).not.toHaveBeenCalled()
    expect(setup.enabledRemoteDebugging).toBe(false)
  })

  it('presses a switch that is off or reports no state', async () => {
    for (const checked of [false, undefined]) {
      cua.listWindows.mockResolvedValue([win(20)])
      cua.windowState.mockResolvedValue(setupPage(checked))
      const setup = await enableRemoteDebugging(target)
      expect(cua.click).toHaveBeenCalledWith('s1:2')
      expect(setup.enabledRemoteDebugging).toBe(true)
      vi.resetAllMocks()
    }
  })

  it('restores a minimized window before acting on it', async () => {
    cua.listWindows
      .mockResolvedValueOnce([win(20, true)])
      .mockResolvedValue([win(20)])
    cua.windowState.mockResolvedValue(setupPage(false))
    await enableRemoteDebugging(target)
    expect(cua.bringToFront).toHaveBeenCalledWith(10, 20)
    expect(cua.bringToFront.mock.invocationCallOrder[0]).toBeLessThan(
      cua.windowState.mock.invocationCallOrder[0],
    )
  })

  it('reads browser chrome with a depth limit, the setup page in full', async () => {
    cua.listWindows.mockResolvedValue([win(20)])
    cua.windowState.mockResolvedValue(setupPage(false))
    await enableRemoteDebugging(target)
    const limits = cua.windowState.mock.calls.map(c => c[2])
    expect(limits[0].maxDepth).toBeDefined()
    expect(limits.at(-1).maxDepth).toBeUndefined()
  })
})

describe('consent prompt scan', () => {
  const target = { product: CHROME, pid: 10, hwnd: 20 }
  const browser = setupPage(false)
  const prompt: CuaWindowState = {
    window_title: 'Allow remote debugging?',
    elements: [
      ['s2:1', 705, 179],
      ['s2:2', 1029, 90],
      ['s2:3', 1128, 90],
    ].map(([token, x, w]) => ({
      element_token: token as string,
      role: 'Button',
      actions: ['invoke'],
      frame: { x: x as number, y: 335, w: w as number, h: 48 },
      depth: 6,
    })),
    observations: [
      { role: 'Text', label: 'Allow remote debugging?', depth: 5 },
    ],
  }

  it('reads a prompt that reuses a closed browser window handle', async () => {
    cua.listWindows.mockResolvedValue([win(77)])
    cua.windowState.mockResolvedValue(browser)
    expect(await openConsentPrompts(target)).toEqual(new Set())

    cua.listWindows.mockResolvedValue([])
    await openConsentPrompts(target)

    cua.listWindows.mockResolvedValue([win(77)])
    cua.windowState.mockResolvedValue(prompt)
    expect(await openConsentPrompts(target)).toEqual(new Set([77]))
  })
})
