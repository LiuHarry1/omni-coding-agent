/**
 * Pure matchers over a cua-driver snapshot of a Chromium window, ported from
 * cua-driver (MIT, Copyright (c) 2026 Cua AI, Inc.):
 * `platform-windows/src/browser_setup_ui.rs` and `browser_consent_ui.rs`.
 *
 * Chromium's native UI is localized, so names are never matched against
 * fixed text. Elements are bound by role, supported action, native-vs-renderer
 * boundary, uniqueness, and geometry. A matcher returns `null` when its
 * surface is not there and throws when the tree is ambiguous, so callers never
 * act on a guess.
 */

import { BrowserError } from '../../types.js'
import type { CuaElement, CuaFrame, CuaWindowState } from './cua-bridge.js'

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

type Rect = [number, number, number, number]

function rectOf(frame: CuaFrame | undefined): Rect | null {
  if (!frame || frame.w <= 0 || frame.h <= 0) return null
  return [frame.x, frame.y, frame.x + frame.w, frame.y + frame.h]
}

function isNative(e: CuaElement): boolean {
  return !e.in_web_content
}

function isActionable(e: CuaElement, action: string): boolean {
  return (e.actions ?? []).includes(action) && e.enabled !== false
}

/**
 * The toolbar's editable address field. Chromium lists it before the page,
 * so it survives a read the page truncates; the tab strip comes after.
 */
export function hasNativeAddressField(state: CuaWindowState): boolean {
  return state.elements.some(
    e => isNative(e) && e.role === 'Edit' && isActionable(e, 'set_value'),
  )
}

/** A normal browser window: a native tab strip and an editable address field. */
export function isBrowserWindow(state: CuaWindowState): boolean {
  return nativeTabs(state).length > 0 && hasNativeAddressField(state)
}

function sameUrl(value: string | undefined, url: string): boolean {
  return value?.trim().toLowerCase() === url.toLowerCase()
}

/** Native tabs, deduplicated by geometry (UIA can repeat rows). */
function nativeTabs(state: CuaWindowState): CuaElement[] {
  const seen = new Set<string>()
  return state.elements.filter(e => {
    const rect = rectOf(e.frame)
    if (!isNative(e) || e.role !== 'TabItem' || !rect) return false
    const key = rect.join(',')
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

export function nativeTabCount(state: CuaWindowState): number {
  return nativeTabs(state).length
}

/**
 * The one native control of `role` with `action`. Chromium reports no
 * keyboard focus through cua-driver, so several matches are ambiguous.
 */
export function uniqueNativeActionable(
  state: CuaWindowState,
  role: string,
  action: string,
): CuaElement | null {
  const matches = state.elements.filter(
    e => isNative(e) && e.role === role && isActionable(e, action),
  )
  if (matches.length > 1) {
    throw new BrowserError(
      `multiple native ${role} controls expose the exact ${action} action`,
    )
  }
  return matches[0] ?? null
}

/**
 * The selected tab is the setup page: the native address field holds its URL
 * and a native document is that page. Background tabs' documents are listed
 * too, so the address field is what binds the page to the selected tab.
 */
export function setupPageProven(
  state: CuaWindowState,
  d: SetupDescriptor,
): boolean {
  const field = uniqueNativeActionable(state, 'Edit', 'set_value')
  return (
    field !== null &&
    sameUrl(field.value, d.setupUrl) &&
    nativeTabs(state).some(t => t.selected) &&
    state.elements.some(
      e => isNative(e) && e.role === 'Document' && sameUrl(e.value, d.setupUrl),
    )
  )
}

/** The document an element belongs to, through `parent_index`. */
function documentOf(
  e: CuaElement,
  byIndex: Map<number, CuaElement>,
): CuaElement | null {
  let current: CuaElement | undefined = e
  for (let hops = 0; current && hops < 50; hops++) {
    if (current.role === 'Document') return current
    current =
      current.parent_index === undefined
        ? undefined
        : byIndex.get(current.parent_index)
  }
  return null
}

/**
 * The page's one remote-debugging checkbox, once the setup page is proven.
 * Chromium can list the same page twice at different offsets, so checkboxes
 * are compared by their position inside their own document.
 */
export function setupCheckbox(
  state: CuaWindowState,
  d: SetupDescriptor,
): CuaElement | null {
  if (!setupPageProven(state, d)) return null
  const byIndex = new Map<number, CuaElement>()
  for (const e of state.elements) {
    if (e.element_index !== undefined) byIndex.set(e.element_index, e)
  }
  const distinct = new Map<string, CuaElement>()
  for (const e of state.elements) {
    const rect = rectOf(e.frame)
    if (
      !e.in_web_content ||
      e.role !== 'CheckBox' ||
      !isActionable(e, 'toggle') ||
      !rect
    ) {
      continue
    }
    const doc = documentOf(e, byIndex)
    if (doc && !sameUrl(doc.value, d.setupUrl)) continue
    const origin = rectOf(doc?.frame) ?? [0, 0, 0, 0]
    const key = [
      e.label ?? '',
      rect[0] - origin[0],
      rect[1] - origin[1],
      rect[2] - rect[0],
      rect[3] - rect[1],
    ].join('|')
    if (!distinct.has(key)) distinct.set(key, e)
  }
  if (distinct.size > 1) {
    throw new BrowserError(
      'multiple web CheckBox controls expose the exact toggle action on the setup page',
    )
  }
  return [...distinct.values()][0] ?? null
}

/** The new-tab button: the strict successor of the last tab in the tab row. */
export function exactNativeNewTabButton(
  state: CuaWindowState,
): CuaElement | null {
  const rows = state.elements
  let lastTab = -1
  rows.forEach((e, index) => {
    if (isNative(e) && e.role === 'TabItem' && rectOf(e.frame)) lastTab = index
  })
  if (lastTab < 0) return null
  const tab = rows[lastTab]
  const successor = rows.slice(lastTab + 1).find(e => e.depth <= tab.depth)
  if (!successor) return null
  const tabRect = rectOf(tab.frame)!
  const rect = rectOf(successor.frame)
  const overlapsRow = !!rect && tabRect[1] < rect[3] && rect[1] < tabRect[3]
  if (
    !isNative(successor) ||
    successor.role !== 'Button' ||
    !isActionable(successor, 'invoke') ||
    !overlapsRow
  ) {
    throw new BrowserError(
      'the native tab strip did not expose one exact structural new-tab action',
    )
  }
  return successor
}

/** The close button inside the selected tab. */
export function selectedTabCloseButton(
  state: CuaWindowState,
): CuaElement | null {
  const selected = nativeTabs(state).filter(t => t.selected)
  if (selected.length !== 1 || selected[0].element_index === undefined) {
    return null
  }
  const closes = state.elements.filter(
    e =>
      isNative(e) &&
      e.role === 'Button' &&
      isActionable(e, 'invoke') &&
      e.parent_index === selected[0].element_index,
  )
  return closes.length === 1 ? closes[0] : null
}

// ---- Consent prompt ("Allow remote debugging?") ----------------------------

interface ConsentButton {
  id: string
  rect: Rect
  focused?: boolean
}

function edgeGap(a: Rect, b: Rect): number | null {
  if (a[1] !== b[1] || a[3] !== b[3]) return null
  if (a[2] <= b[0]) return b[0] - a[2]
  if (b[2] <= a[0]) return a[0] - b[2]
  return null
}

/**
 * Chromium builds this modal from one separated extra action plus the
 * standard OK/Cancel pair. Names are localized and RTL mirrors the row, but
 * adjacency and separation are stable: the standard button next to the extra
 * action is Allow, the other is Cancel, and focus (when known) must sit on
 * Cancel.
 */
export function selectLanguageIndependentActions(candidates: ConsentButton[]): {
  allow: string
  cancel: string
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

/**
 * Allow and Cancel tokens when this top-level window is the consent prompt,
 * else `null`. Chromium shows the prompt as its own window: a complete, fully
 * native tree whose title is repeated by a native text row, with exactly
 * three dialog buttons. Translate, password and infobar bubbles fail the
 * button shape; a browser window fails on its tab strip.
 */
export function consentActionsInWindow(
  state: CuaWindowState,
): { allow: string; cancel: string } | null {
  if (state.truncated) return null
  const rows = [...state.elements, ...(state.observations ?? [])]
  if (state.elements.some(e => !isNative(e) || e.role === 'TabItem')) {
    return null
  }
  if (rows.some(r => r.role === 'Document')) return null
  const title = state.window_title?.trim()
  if (!title) return null
  const titled = rows.some(r => r.role === 'Text' && r.label?.trim() === title)
  if (!titled) return null

  const buttons: ConsentButton[] = []
  for (const e of state.elements) {
    if (e.role !== 'Button' || !isActionable(e, 'invoke')) continue
    const rect = rectOf(e.frame)
    if (!rect) continue
    if (buttons.some(b => b.rect.join(',') === rect.join(','))) continue
    buttons.push({ id: e.element_token, rect })
  }
  if (buttons.length !== 3) return null
  return selectLanguageIndependentActions(buttons)
}
