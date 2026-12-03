/**
 * Pure matchers over a UI Automation snapshot of a Chromium window, ported
 * from cua-driver (MIT, Copyright (c) 2026 Cua AI, Inc.):
 * `platform-windows/src/browser_setup_ui.rs` and `browser_consent_ui.rs`.
 *
 * Chromium's native UI is localized, so names are never matched. Elements are
 * bound by control type, supported action, native-vs-renderer boundary,
 * uniqueness, and geometry. A matcher returns `null` when its surface is not
 * there and throws when the tree is ambiguous, so callers never act on a guess.
 */

import { BrowserError } from '../../types.js'
import type { UiaNode } from './uia-bridge.js'

export interface SetupDescriptor {
  productName: string
  setupUrl: string
}

export const CHROME_SETUP: SetupDescriptor = {
  productName: 'Google Chrome',
  setupUrl: 'chrome://inspect/#remote-debugging',
}

export const EDGE_SETUP: SetupDescriptor = {
  productName: 'Microsoft Edge',
  setupUrl: 'edge://inspect/#remote-debugging',
}

const CHROMIUM_DIALOG_BUTTON_CLASS = 'MdTextButton'

function sameUrl(value: string | null, url: string): boolean {
  return value?.trim().toLowerCase() === url.toLowerCase()
}

function isActionable(node: UiaNode, action: string): boolean {
  return node.actions.includes(action) && node.enabled !== false
}

/**
 * The committed active tab is the setup page: the one native address field
 * holds its URL and exactly one native document is that page. Chrome also
 * lists background tabs' documents in the native tree, so counting every
 * document (as cua-driver does) would never prove a page here.
 */
export function setupPageProven(nodes: UiaNode[], d: SetupDescriptor): boolean {
  const addressFields = nodes.filter(
    n =>
      !n.inWebContent &&
      n.controlType === 'Edit' &&
      n.actions.includes('set_value') &&
      sameUrl(n.value, d.setupUrl),
  )
  const setupDocuments = nodes.filter(
    n =>
      !n.inWebContent &&
      n.controlType === 'Document' &&
      sameUrl(n.value, d.setupUrl),
  )
  return addressFields.length === 1 && setupDocuments.length === 1
}

/** The page's one remote-debugging checkbox, once the setup page is proven. */
export function exactSetupCheckbox(
  nodes: UiaNode[],
  d: SetupDescriptor,
): number | null {
  if (!setupPageProven(nodes, d)) return null
  const boxes = nodes.filter(
    n =>
      n.inWebContent &&
      n.controlType === 'CheckBox' &&
      isActionable(n, 'toggle'),
  )
  if (boxes.length > 1) {
    throw new BrowserError(
      'multiple web CheckBox controls expose the exact toggle action on the setup page',
    )
  }
  return boxes[0]?.id ?? null
}

/**
 * The one native control of `controlType` with `action`. When several match,
 * keyboard focus must single one out.
 */
export function uniqueNativeActionable(
  nodes: UiaNode[],
  controlType: string,
  action: string,
): number | null {
  const matches = nodes.filter(
    n =>
      !n.inWebContent &&
      n.controlType === controlType &&
      isActionable(n, action),
  )
  if (matches.length <= 1) return matches[0]?.id ?? null
  const focused = matches.filter(n => n.focused)
  if (focused.length === 1) return focused[0].id
  throw new BrowserError(
    `multiple native ${controlType} controls expose the exact ${action} action, ` +
      'and keyboard focus did not identify exactly one',
  )
}

function hasArea(
  rect: UiaNode['rect'],
): rect is [number, number, number, number] {
  return !!rect && rect[0] < rect[2] && rect[1] < rect[3]
}

/** Native tabs, deduplicated by geometry (UIA can repeat rows). */
export function nativeTabCount(nodes: UiaNode[]): number {
  const rects = new Set<string>()
  for (const n of nodes) {
    if (!n.inWebContent && n.controlType === 'TabItem' && hasArea(n.rect)) {
      rects.add(n.rect.join(','))
    }
  }
  return rects.size
}

/** The new-tab button: the strict successor of the last tab in the tab row. */
export function exactNativeNewTabButton(nodes: UiaNode[]): number | null {
  let lastTab = -1
  nodes.forEach((n, index) => {
    if (!n.inWebContent && n.controlType === 'TabItem' && hasArea(n.rect))
      lastTab = index
  })
  if (lastTab < 0) return null
  const tab = nodes[lastTab]
  const successor = nodes.slice(lastTab + 1).find(n => n.depth <= tab.depth)
  if (!successor) return null
  const overlapsRow =
    hasArea(tab.rect) &&
    hasArea(successor.rect) &&
    tab.rect[1] < successor.rect[3] &&
    successor.rect[1] < tab.rect[3]
  if (
    successor.inWebContent ||
    successor.controlType !== 'Button' ||
    !isActionable(successor, 'invoke') ||
    !overlapsRow
  ) {
    throw new BrowserError(
      'the native tab strip did not expose one exact structural new-tab action',
    )
  }
  return successor.id
}

// ---- Consent prompt ("Allow remote debugging?") ----------------------------

function nodeName(n: UiaNode): string | null {
  const name = n.name?.trim()
  return name ? name : null
}

function isTrustedPromptNode(n: UiaNode): boolean {
  return !n.inWebContent && n.controlType !== 'Document'
}

function subtreeEnd(nodes: UiaNode[], root: number): number {
  const depth = nodes[root].depth
  for (let i = root + 1; i < nodes.length; i++) {
    if (nodes[i].depth <= depth) return i
  }
  return nodes.length
}

function hasMatchingPaneAncestor(
  nodes: UiaNode[],
  windowIndex: number,
  name: string,
): boolean {
  let descendantDepth = nodes[windowIndex].depth
  for (let i = windowIndex - 1; i >= 0; i--) {
    const ancestor = nodes[i]
    if (ancestor.depth >= descendantDepth) continue
    descendantDepth = ancestor.depth
    if (
      isTrustedPromptNode(ancestor) &&
      ancestor.controlType === 'Pane' &&
      nodeName(ancestor) === name
    ) {
      return true
    }
  }
  return false
}

/**
 * A pane-rooted prompt: a trusted native `Text` inside the pane repeats the
 * pane's own name, and the pane wraps no other native window.
 */
function hasPaneRootedTitleBinding(
  nodes: UiaNode[],
  paneIndex: number,
  name: string,
): boolean {
  const descendants = nodes.slice(paneIndex + 1, subtreeEnd(nodes, paneIndex))
  const hasTitle = descendants.some(
    n =>
      isTrustedPromptNode(n) &&
      n.controlType === 'Text' &&
      nodeName(n) === name,
  )
  const hasNestedWindow = descendants.some(
    n => isTrustedPromptNode(n) && n.controlType === 'Window',
  )
  return hasTitle && !hasNestedWindow
}

/** [start, end) ranges of native prompt surfaces bound to their own title. */
export function nativePromptSurfaces(
  nodes: UiaNode[],
): Array<[number, number]> {
  const surfaces: Array<[number, number]> = []
  nodes.forEach((root, index) => {
    if (!isTrustedPromptNode(root) || root.depth === 0) return
    const name = nodeName(root)
    if (!name) return
    const end = subtreeEnd(nodes, index)
    if (root.controlType === 'Window') {
      if (!hasMatchingPaneAncestor(nodes, index, name)) return
      const titled = nodes
        .slice(index + 1, end)
        .some(
          n =>
            isTrustedPromptNode(n) &&
            n.controlType === 'Text' &&
            nodeName(n) === name,
        )
      if (titled) surfaces.push([index, end])
    } else if (root.controlType === 'Pane' && root.depth > 1) {
      if (hasPaneRootedTitleBinding(nodes, index, name))
        surfaces.push([index, end])
    }
  })
  return surfaces
}

interface ConsentButton {
  id: number
  rect: [number, number, number, number]
  focused: boolean
}

function edgeGap(
  a: ConsentButton['rect'],
  b: ConsentButton['rect'],
): number | null {
  if (a[1] !== b[1] || a[3] !== b[3]) return null
  if (a[2] <= b[0]) return b[0] - a[2]
  if (b[2] <= a[0]) return a[0] - b[2]
  return null
}

/**
 * Chromium builds this modal from one separated extra action plus the
 * standard OK/Cancel pair. Names are localized and RTL mirrors the row, but
 * adjacency and separation are stable: the standard button next to the extra
 * action is Allow, the other is Cancel, and focus (when the browser is active)
 * must sit on Cancel.
 */
export function selectLanguageIndependentActions(candidates: ConsentButton[]): {
  allow: number
  cancel: number
} {
  if (candidates.length !== 3) {
    throw new BrowserError(
      'the native Chromium consent prompt did not expose exactly three distinct dialog buttons',
    )
  }
  const focused = candidates.flatMap((c, i) => (c.focused ? [i] : []))
  if (focused.length > 1) {
    throw new BrowserError(
      'the native Chromium consent prompt exposed multiple focused dialog buttons',
    )
  }
  const gaps: Array<[number, number, number]> = []
  for (let a = 0; a < 3; a++) {
    for (let b = a + 1; b < 3; b++) {
      const gap = edgeGap(candidates[a].rect, candidates[b].rect)
      if (gap !== null) gaps.push([gap, a, b])
    }
  }
  gaps.sort((x, y) => x[0] - y[0])
  if (gaps.length !== 3) {
    throw new BrowserError(
      'the native Chromium consent buttons did not form one exact non-overlapping dialog row',
    )
  }
  const [[standardGap, first, second], [extraGap]] = gaps
  const width = (i: number) => candidates[i].rect[2] - candidates[i].rect[0]
  if (
    standardGap >= extraGap ||
    standardGap > Math.max(width(first), width(second)) ||
    extraGap < standardGap * 2
  ) {
    throw new BrowserError(
      'the native Chromium consent prompt had no uniquely separated standard button pair',
    )
  }
  const extra = [0, 1, 2].find(i => i !== first && i !== second)!
  const firstToExtra = edgeGap(candidates[first].rect, candidates[extra].rect)
  const secondToExtra = edgeGap(candidates[second].rect, candidates[extra].rect)
  let allow: number
  if (
    firstToExtra !== null &&
    secondToExtra !== null &&
    firstToExtra < secondToExtra
  ) {
    allow = first
  } else if (
    firstToExtra !== null &&
    secondToExtra !== null &&
    secondToExtra < firstToExtra
  ) {
    allow = second
  } else {
    throw new BrowserError(
      'the native Chromium consent prompt had no unique standard button adjacent to the extra action',
    )
  }
  const cancel = allow === first ? second : first
  if (focused.length === 1 && focused[0] !== cancel) {
    throw new BrowserError(
      'the native Chromium consent prompt focus contradicted the structural cancel button',
    )
  }
  return { allow: candidates[allow].id, cancel: candidates[cancel].id }
}

function dialogButtons(
  nodes: UiaNode[],
  [start, end]: [number, number],
): ConsentButton[] {
  const buttons: ConsentButton[] = []
  for (const n of nodes.slice(start + 1, end)) {
    if (
      !isTrustedPromptNode(n) ||
      n.controlType !== 'Button' ||
      !isActionable(n, 'invoke') ||
      n.className !== CHROMIUM_DIALOG_BUTTON_CLASS ||
      !hasArea(n.rect)
    ) {
      continue
    }
    const rect = n.rect
    if (buttons.some(b => b.rect.join(',') === rect.join(','))) continue
    buttons.push({ id: n.id, rect, focused: n.focused })
  }
  return buttons
}

/**
 * Consent actions in one top-level window's snapshot. The matcher expects a
 * prompt nested below a browser window, as cua-driver walks it. A window
 * without a tab strip is the prompt's own top-level window, so its tree is
 * read as if hung below a browser root; a browser window keeps the guard
 * that its own root is never taken for a prompt.
 */
export function consentActionsInWindow(
  nodes: UiaNode[],
): { allow: number; cancel: number } | null {
  if (nativeTabCount(nodes) > 0) return exactConsentActions(nodes)
  return exactConsentActions(nodes.map(n => ({ ...n, depth: n.depth + 2 })))
}

/**
 * Allow and Cancel of the one native consent prompt, or `null` when none is
 * open. Surfaces without exactly three Chromium buttons (translate, password,
 * or the "controlled by automated software" infobar) are not consent prompts.
 */
export function exactConsentActions(
  nodes: UiaNode[],
): { allow: number; cancel: number } | null {
  const matches: Array<{
    actions: { allow: number; cancel: number }
    key: string
  }> = []
  for (const surface of nativePromptSurfaces(nodes)) {
    const buttons = dialogButtons(nodes, surface)
    if (buttons.length !== 3) continue
    const actions = selectLanguageIndependentActions(buttons)
    const rectOf = (id: number) =>
      buttons.find(b => b.id === id)!.rect.join(',')
    // One prompt can bind twice in a walk (a nested surface); its title and
    // exact button geometry identify it.
    const key = `${nodeName(nodes[surface[0]])}|${rectOf(actions.allow)}|${rectOf(actions.cancel)}`
    if (!matches.some(m => m.key === key)) matches.push({ actions, key })
  }
  if (matches.length > 1) {
    throw new BrowserError(
      'multiple bound native Chromium consent prompts exposed structural allow actions',
    )
  }
  return matches[0]?.actions ?? null
}
