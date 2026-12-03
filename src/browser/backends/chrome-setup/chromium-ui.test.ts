import { describe, expect, it } from 'vitest'
import {
  CHROME_SETUP,
  consentActionsInWindow,
  exactConsentActions,
  exactNativeNewTabButton,
  exactSetupCheckbox,
  nativeTabCount,
  setupPageProven,
  uniqueNativeActionable,
} from './chromium-ui.js'
import type { UiaNode } from './uia-bridge.js'

type Rect = [number, number, number, number]

function node(
  controlType: string,
  name: string,
  depth: number,
  extra: Partial<UiaNode> = {},
): UiaNode {
  return {
    id: 0,
    controlType,
    className: '',
    name,
    value: null,
    actions: [],
    enabled: true,
    focused: false,
    offscreen: false,
    rect: null,
    depth,
    inWebContent: false,
    ...extra,
  }
}

function button(
  name: string,
  id: number,
  rect: Rect,
  focused = id === 13,
): UiaNode {
  return node('Button', name, 8, {
    id,
    className: 'MdTextButton',
    actions: ['invoke'],
    rect,
    focused,
  })
}

type Labels = [string, string, string]

function prompt(title: string, labels: Labels): UiaNode[] {
  return [
    node('Pane', title, 2),
    node('Window', title, 3),
    node('Text', title, 7),
    button(labels[0], 11, [-6066, 343, -5886, 399]),
    button(labels[1], 12, [-5657, 343, -5560, 399]),
    button(labels[2], 13, [-5549, 343, -5452, 399]),
  ]
}

function paneRootedPrompt(title: string, labels: Labels): UiaNode[] {
  return [
    node('Pane', title, 2),
    node('Text', title, 3),
    node('Text', title, 7),
    node('Text', 'opaque explanatory surface', 10),
    button(labels[0], 11, [282, 293, 419, 325]),
    button(labels[1], 12, [574, 293, 629, 325]),
    button(labels[2], 13, [637, 293, 698, 325]),
  ]
}

/** Chrome 153 / Edge 153: the pane holds only the nested dialog-body title. */
function chromium153Prompt(title: string, labels: Labels): UiaNode[] {
  return [
    node('Pane', title, 2),
    node('Text', title, 7),
    node('Text', 'opaque explanatory surface', 10),
    node('Text', 'opaque developer warning', 10),
    button(labels[0], 11, [286, 307, 429, 345]),
    button(labels[1], 12, [544, 307, 615, 345]),
    button(labels[2], 13, [623, 307, 694, 345]),
  ]
}

const allow = (nodes: UiaNode[]) => exactConsentActions(nodes)?.allow ?? null

describe('consent prompt matcher', () => {
  it('is language independent across localized native dialogs', () => {
    for (const [title, labels] of [
      ['要允许远程调试吗？', ['在“设置”中关闭', '允许', '取消']],
      [
        'リモート デバッグを許可しますか？',
        ['設定でオフ', '許可', 'キャンセル'],
      ],
      [
        'Remote-Debugging zulassen?',
        ['In Einstellungen deaktivieren', 'Zulassen', 'Abbrechen'],
      ],
      [
        'Autoriser le débogage à distance ?',
        ['Désactiver', 'Autoriser', 'Annuler'],
      ],
      ['هل تريد السماح بتصحيح الأخطاء عن بُعد؟', ['تعطيل', 'سماح', 'إلغاء']],
    ] as Array<[string, Labels]>) {
      expect(allow(prompt(title, labels))).toBe(12)
    }
  })

  it('selects the structural cancel action', () => {
    expect(
      exactConsentActions(
        prompt('Allow remote debugging?', [
          'Turn off in settings',
          'Allow',
          'Cancel',
        ]),
      ),
    ).toEqual({ allow: 12, cancel: 13 })
  })

  it('binds a prompt snapshotted as its own top-level window', () => {
    const title = '要允许远程调试吗？'
    const nodes = [
      node('Pane', title, 0),
      node('Window', title, 1),
      node('Text', title, 5),
      button('在“设置”中关闭', 11, [282, 293, 419, 325]),
      button('允许', 12, [574, 293, 629, 325]),
      button('取消', 13, [637, 293, 698, 325]),
    ]
    expect(exactConsentActions(nodes)).toEqual({ allow: 12, cancel: 13 })
  })

  it('binds the Edge 158 prompt read as its own top-level window', () => {
    const title = '是否允许远程调试?'
    const nodes = [
      node('Pane', title, 0, {
        className: 'Chrome_WidgetWin_1',
        focused: true,
      }),
      node('Text', title, 1, { className: 'RootView' }),
      node('Text', title, 5, { className: 'Label' }),
      node(
        'Text',
        '某个外部应用希望完全控制此 Microsoft Edge 会话以对其进行调试。',
        8,
      ),
      button('在“设置”中关闭', 11, [310, 238, 425, 270], false),
      button('允许', 12, [622, 238, 670, 270], false),
      button('取消', 13, [678, 238, 726, 270], true),
    ].map(n => (n.controlType === 'Button' ? { ...n, depth: 5 } : n))
    expect(exactConsentActions(nodes)).toBeNull()
    expect(consentActionsInWindow(nodes)).toEqual({ allow: 12, cancel: 13 })
  })

  it('never takes a browser window root for a prompt', () => {
    const title = 'opaque title'
    const nodes = [
      node('Pane', title, 0),
      node('TabItem', 'tab', 3, { rect: [0, 0, 200, 40], actions: ['select'] }),
      node('Text', title, 3),
      button('A', 11, [282, 293, 419, 325]),
      button('B', 12, [574, 293, 629, 325]),
      button('C', 13, [637, 293, 698, 325]),
    ]
    expect(consentActionsInWindow(nodes)).toBeNull()
  })

  it('supports the pane-rooted Edge and Chromium 153 prompts', () => {
    expect(
      allow(
        paneRootedPrompt('¿Permitir la depuración remota?', [
          'Desactivar',
          'Permitir',
          'Cancelar',
        ]),
      ),
    ).toBe(12)
    expect(
      exactConsentActions(
        chromium153Prompt('Allow remote debugging?', [
          'Turn off in settings',
          'Allow',
          'Cancel',
        ]),
      ),
    ).toEqual({ allow: 12, cancel: 13 })
  })

  it('requires a title binding and no nested window for pane-rooted prompts', () => {
    const oneTitleLeft = paneRootedPrompt('opaque title', ['A', 'B', 'C'])
    oneTitleLeft[1].name = 'different direct title'
    expect(allow(oneTitleLeft)).toBe(12)

    const noTitle = paneRootedPrompt('opaque title', ['A', 'B', 'C'])
    noTitle[1].name = 'different direct title'
    noTitle[2].name = 'different nested title'
    expect(allow(noTitle)).toBeNull()

    const webTitle = chromium153Prompt('opaque title', ['A', 'B', 'C'])
    webTitle[1].inWebContent = true
    expect(allow(webTitle)).toBeNull()

    const nestedWindow = paneRootedPrompt('opaque title', ['A', 'B', 'C'])
    nestedWindow.splice(2, 0, node('Window', 'unrelated native window', 3))
    expect(allow(nestedWindow)).toBeNull()

    const browserRoot = paneRootedPrompt('opaque title', ['A', 'B', 'C'])
    browserRoot[0].depth = 1
    expect(allow(browserRoot)).toBeNull()
  })

  it('binds one prompt reported twice with the same geometry', () => {
    const repeated = paneRootedPrompt('same title', ['A', 'B', 'C']).map(n =>
      n.id ? { ...n, id: n.id + 1000 } : n,
    )
    expect(
      allow([...paneRootedPrompt('same title', ['A', 'B', 'C']), ...repeated]),
    ).not.toBeNull()
  })

  it('refuses multiple native prompts', () => {
    const nodes = [
      ...paneRootedPrompt('first opaque title', ['A', 'B', 'C']),
      ...paneRootedPrompt('second opaque title', ['D', 'E', 'F']),
    ]
    expect(() => exactConsentActions(nodes)).toThrow(/multiple bound/)
  })

  it('treats unicode names as opaque data', () => {
    for (const [title, labels] of [
      ['e\u0301', ['é', 'E\u0301', 'ë']],
      ['日本語', ['한국어', '简体中文', '繁體中文']],
      ['\u2067العربية\u2069', ['\u2066A\u2069', '👩🏽‍💻', '𐐷']],
    ] as Array<[string, Labels]>) {
      expect(allow(prompt(title, labels))).toBe(12)
    }
  })

  it('refuses when names cannot bind the native surface', () => {
    const nodes = prompt('placeholder', ['A', 'B', 'C']).map(n => ({
      ...n,
      name: null,
    }))
    expect(allow(nodes)).toBeNull()
  })

  it('deduplicates repeated rows by exact geometry', () => {
    const nodes = prompt('任何语言', ['A', 'B', 'C'])
    nodes.push({ ...nodes[4], id: 99 })
    expect(allow(nodes)).toBe(12)
  })

  it('is direction independent for RTL layouts', () => {
    const nodes = prompt('هل تريد السماح بتصحيح الأخطاء عن بُعد؟', [
      'تعطيل',
      'سماح',
      'إلغاء',
    ])
    nodes[3].rect = [600, 343, 780, 399]
    nodes[4].rect = [299, 343, 396, 399]
    nodes[5].rect = [191, 343, 288, 399]
    expect(allow(nodes)).toBe(12)
  })

  it('does not require focus when the browser is inactive', () => {
    const nodes = prompt('¿Permitir la depuración remota?', [
      'Desactivar',
      'Permitir',
      'Cancelar',
    ])
    for (const n of nodes) n.focused = false
    expect(allow(nodes)).toBe(12)
  })

  it('refuses ambiguous focus or button geometry', () => {
    const nodes = prompt('Qualsiasi lingua', ['A', 'B', 'C'])
    nodes[4].focused = true
    expect(() => exactConsentActions(nodes)).toThrow(/multiple focused/)

    const wrongFocus = prompt('Qualsiasi lingua', ['A', 'B', 'C'])
    wrongFocus[5].focused = false
    wrongFocus[4].focused = true
    expect(() => exactConsentActions(wrongFocus)).toThrow(/focus contradicted/)

    const equidistant = prompt('Qualsiasi lingua', ['A', 'B', 'C'])
    equidistant[3].rect = [-5700, 343, -5560, 399]
    expect(() => exactConsentActions(equidistant)).toThrow(/dialog row/)
  })

  it('ignores a spoofed prompt inside web content', () => {
    const nodes = prompt('Permitir depuração remota?', ['A', 'B', 'C']).map(
      n => ({ ...n, inWebContent: true }),
    )
    expect(allow(nodes)).toBeNull()
  })

  it('ignores buttons outside the bound prompt subtree', () => {
    const title = 'opaque consent surface'
    const nodes = [
      node('Pane', title, 2),
      node('Window', title, 3),
      node('Text', title, 7),
      node('Pane', 'unrelated native sibling', 2),
      button('A', 11, [-6066, 343, -5886, 399]),
      button('B', 12, [-5657, 343, -5560, 399]),
      button('C', 13, [-5549, 343, -5452, 399]),
    ]
    expect(allow(nodes)).toBeNull()
  })

  it('skips other native bubbles and the automation infobar', () => {
    const title = 'Translate page from Russian?'
    const translate = [
      node('Pane', title, 2),
      node('Text', title, 3),
      node('Text', title, 7),
      button('Close', 21, [730, 100, 750, 120], false),
      button('Translate', 22, [600, 200, 690, 232], false),
    ]
    const infobar = [
      node('Pane', '自动测试软件正在控制 Chrome', 2),
      node('Text', '自动测试软件正在控制 Chrome', 3),
      button('关闭', 31, [900, 100, 930, 130], false),
    ]
    const consent = chromium153Prompt('Allow remote debugging?', [
      'Turn off in settings',
      'Allow',
      'Cancel',
    ])
    expect(exactConsentActions([...translate, ...infobar, ...consent])).toEqual(
      { allow: 12, cancel: 13 },
    )
    expect(allow([...translate, ...infobar])).toBeNull()
  })

  it('requires the matching pane to be a window ancestor', () => {
    const title = 'opaque consent surface'
    const nodes = [
      node('Pane', title, 2),
      node('Pane', 'different native container', 2),
      node('Window', title, 3),
      node('Text', title, 7),
      button('A', 11, [-6066, 343, -5886, 399]),
      button('B', 12, [-5657, 343, -5560, 399]),
      button('C', 13, [-5549, 343, -5452, 399]),
    ]
    expect(allow(nodes)).toBeNull()
  })

  it('requires the native prompt surface and the Chromium button class', () => {
    const renamed = prompt('원격 디버깅을 허용하시겠습니까?', ['A', 'B', 'C'])
    renamed[0].name = 'different native pane'
    expect(allow(renamed)).toBeNull()

    const foreignButton = prompt('원격 디버깅을 허용하시겠습니까?', [
      'A',
      'B',
      'C',
    ])
    foreignButton[4].className = 'RendererButton'
    expect(allow(foreignButton)).toBeNull()
  })
})

describe('setup page matchers', () => {
  const url = CHROME_SETUP.setupUrl
  const omnibox = (value: string) =>
    node('Edit', '地址和搜索栏', 6, { id: 5, value, actions: ['set_value'] })
  const document = (value: string, depth: number) =>
    node('Document', '', depth, { value })
  const checkbox = (id: number) =>
    node('CheckBox', 'Allow remote debugging for this browser instance', 9, {
      id,
      actions: ['toggle'],
      inWebContent: true,
    })

  it('proves the setup page with background tab documents present', () => {
    const nodes = [
      document('https://example.com/', 1),
      document('https://another.example/', 1),
      omnibox(url),
      document(url, 7),
    ]
    expect(setupPageProven(nodes, CHROME_SETUP)).toBe(true)
    expect(exactSetupCheckbox([...nodes, checkbox(40)], CHROME_SETUP)).toBe(40)
  })

  it('does not prove a page the address field does not hold', () => {
    expect(
      setupPageProven(
        [omnibox('https://example.com/'), document(url, 7)],
        CHROME_SETUP,
      ),
    ).toBe(false)
    expect(
      setupPageProven(
        [omnibox(url), document('https://example.com/', 7)],
        CHROME_SETUP,
      ),
    ).toBe(false)
    expect(
      exactSetupCheckbox([omnibox(url), checkbox(40)], CHROME_SETUP),
    ).toBeNull()
  })

  it('refuses more than one checkbox on the setup page', () => {
    const nodes = [omnibox(url), document(url, 7), checkbox(40), checkbox(41)]
    expect(() => exactSetupCheckbox(nodes, CHROME_SETUP)).toThrow(
      /multiple web CheckBox/,
    )
  })

  it('ignores web-content edits when finding the address field', () => {
    const web = node('Edit', 'search', 9, {
      id: 9,
      actions: ['set_value'],
      inWebContent: true,
    })
    expect(
      uniqueNativeActionable([omnibox(''), web], 'Edit', 'set_value'),
    ).toBe(5)
    const second = node('Edit', 'other', 6, { id: 6, actions: ['set_value'] })
    expect(() =>
      uniqueNativeActionable([omnibox(''), second], 'Edit', 'set_value'),
    ).toThrow()
    expect(
      uniqueNativeActionable(
        [omnibox(''), { ...second, focused: true }],
        'Edit',
        'set_value',
      ),
    ).toBe(6)
  })

  it('finds the new-tab button as the successor of the last tab', () => {
    const tab = (id: number, x: number) =>
      node('TabItem', `tab ${id}`, 5, {
        id,
        rect: [x, 0, x + 200, 40],
        actions: ['select'],
      })
    const nodes = [
      tab(1, 0),
      node('Button', '关闭', 6, {
        id: 2,
        actions: ['invoke'],
        rect: [170, 10, 190, 30],
      }),
      tab(3, 200),
      tab(3, 200),
      node('Button', '新标签页', 5, {
        id: 4,
        actions: ['invoke'],
        rect: [410, 5, 440, 35],
      }),
      node('Button', '搜索标签页', 4, {
        id: 5,
        actions: ['invoke'],
        rect: [1800, 5, 1830, 35],
      }),
    ]
    expect(nativeTabCount(nodes)).toBe(2)
    expect(exactNativeNewTabButton(nodes)).toBe(4)

    const offRow = nodes.map(n =>
      n.id === 4 ? { ...n, rect: [410, 60, 440, 90] as Rect } : n,
    )
    expect(() => exactNativeNewTabButton(offRow)).toThrow(/new-tab/)
  })
})
