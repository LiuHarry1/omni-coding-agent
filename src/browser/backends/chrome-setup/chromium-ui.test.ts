import { describe, expect, it } from 'vitest'
import { consentActionsInWindow, isBrowserWindow } from './chromium-ui.js'
import type { CuaElement, CuaWindowState } from './cua-bridge.js'

type Labels = [string, string, string]

function button(
  token: string,
  label: string,
  x: number,
  w: number,
  y = 335,
): CuaElement {
  return {
    element_token: token,
    role: 'Button',
    label,
    actions: ['invoke'],
    enabled: true,
    frame: { x, y, w, h: 48 },
    depth: 6,
  }
}

/** Chrome 14x on Windows, as cua-driver 0.69 reads the prompt's own window. */
function prompt(
  title: string,
  labels: Labels = ['Turn off in settings', 'Allow', 'Cancel'],
): CuaWindowState {
  return {
    window_title: title,
    truncated: false,
    elements: [
      {
        element_token: 's1:0',
        role: 'Text',
        label: 'opaque explanatory surface',
        actions: ['text'],
        depth: 8,
      },
      button('s1:2', labels[0], 705, 179),
      button('s1:3', labels[1], 1029, 90),
      button('s1:4', labels[2], 1128, 90),
    ],
    observations: [
      { role: 'Pane', label: title, depth: 0 },
      { role: 'Window', label: title, depth: 1 },
      { role: 'Text', label: title, depth: 5 },
    ],
  }
}

const allow = (state: CuaWindowState) =>
  consentActionsInWindow(state)?.allow ?? null

describe('consent prompt matcher', () => {
  it('selects Allow and Cancel by geometry, in any language', () => {
    expect(consentActionsInWindow(prompt('Allow remote debugging?'))).toEqual({
      allow: 's1:3',
      cancel: 's1:4',
    })
    for (const [title, labels] of [
      ['要允许远程调试吗？', ['在“设置”中关闭', '允许', '取消']],
      [
        'リモート デバッグを許可しますか？',
        ['設定でオフ', '許可', 'キャンセル'],
      ],
      ['هل تريد السماح بتصحيح الأخطاء عن بُعد؟', ['تعطيل', 'سماح', 'إلغاء']],
    ] as Array<[string, Labels]>) {
      expect(allow(prompt(title, labels))).toBe('s1:3')
    }
  })

  it('is direction independent for RTL layouts', () => {
    const state = prompt('هل تريد السماح بتصحيح الأخطاء عن بُعد؟')
    state.elements[1].frame = { x: 1039, y: 335, w: 179, h: 48 }
    state.elements[2].frame = { x: 795, y: 335, w: 90, h: 48 }
    state.elements[3].frame = { x: 696, y: 335, w: 90, h: 48 }
    expect(allow(state)).toBe('s1:3')
  })

  it('deduplicates repeated rows by exact geometry', () => {
    const state = prompt('任何语言')
    state.elements.push({ ...state.elements[2], element_token: 's1:9' })
    expect(allow(state)).toBe('s1:3')
  })

  it('refuses an ambiguous button row', () => {
    const state = prompt('Qualsiasi lingua')
    state.elements[2].frame = { x: 1029, y: 300, w: 90, h: 48 }
    expect(() => consentActionsInWindow(state)).toThrow(/dialog row/)
  })

  it('requires a native text row repeating the window title', () => {
    const state = prompt('Allow remote debugging?')
    state.observations = state.observations!.filter(o => o.role !== 'Text')
    expect(allow(state)).toBeNull()
    expect(allow({ ...prompt('x'), window_title: '' })).toBeNull()
  })

  it('ignores web content, truncated reads and browser windows', () => {
    const spoofed = prompt('Allow remote debugging?')
    for (const e of spoofed.elements) e.in_web_content = true
    expect(allow(spoofed)).toBeNull()

    expect(
      allow({ ...prompt('Allow remote debugging?'), truncated: true }),
    ).toBeNull()

    const browser = prompt('New Tab - Google Chrome')
    browser.elements.push({
      element_token: 's1:20',
      role: 'TabItem',
      label: 'New Tab',
      actions: ['select'],
      frame: { x: 10, y: 0, w: 200, h: 40 },
      depth: 8,
    })
    expect(allow(browser)).toBeNull()
  })

  it('skips bubbles that do not have three dialog buttons', () => {
    const translate = prompt('Translate page from Russian?')
    translate.elements.splice(1, 1)
    expect(allow(translate)).toBeNull()
  })
})

describe('browser window matcher', () => {
  const tab: CuaElement = {
    element_token: 's2:1',
    role: 'TabItem',
    label: 'New Tab',
    actions: ['select'],
    frame: { x: 10, y: 0, w: 200, h: 40 },
    depth: 8,
  }
  const address: CuaElement = {
    element_token: 's2:2',
    role: 'Edit',
    label: 'Address and search bar',
    actions: ['set_value', 'text'],
    depth: 8,
  }

  it('needs a native tab and a native editable address field', () => {
    expect(isBrowserWindow({ elements: [tab, address] })).toBe(true)
    expect(isBrowserWindow({ elements: [tab] })).toBe(false)
    expect(
      isBrowserWindow({
        elements: [tab, { ...address, in_web_content: true }],
      }),
    ).toBe(false)
  })
})
