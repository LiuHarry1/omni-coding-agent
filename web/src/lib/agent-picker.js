/**
 * Client-side picker allowlist — mirrors src/server/agent-picker.ts.
 * Trust GET /agents `picker` lists; do not re-discover primaries locally.
 */

const EXTERNAL_MODES = ['agent', 'ask', 'plan']

export function isModeAllowedByPicker(picker, mode) {
  if (!EXTERNAL_MODES.includes(mode)) return false
  if (!picker || !Array.isArray(picker.modes)) return true
  if (picker.modes.length === 0) return mode === 'agent'
  return picker.modes.includes(mode)
}

export function isAgentTypeAllowedByPicker(picker, agentType) {
  if (!picker) return true
  const modes = Array.isArray(picker.modes) ? picker.modes : EXTERNAL_MODES
  const primaries = Array.isArray(picker.primaries) ? picker.primaries : []
  if (agentType === null || agentType === undefined || agentType === '') {
    if (modes.includes('agent')) return true
    return modes.length === 0 && primaries.length === 0
  }
  return primaries.includes(agentType)
}

export function isSpecialistOnlyPicker(picker) {
  if (!picker) return false
  const modes = Array.isArray(picker.modes) ? picker.modes : EXTERNAL_MODES
  const primaries = Array.isArray(picker.primaries) ? picker.primaries : []
  return modes.length === 0 && primaries.length > 0
}

/** Short blurb for ModePicker hover tip. */
export function pickerBlurb(whenToUse, fallback = '') {
  const t = String(whenToUse || fallback || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!t) return ''
  const m = t.match(/^(.+?[.!?])(?:\s|$)/)
  return m ? m[1] : t.length > 96 ? `${t.slice(0, 96)}…` : t
}

/** All rectangles use viewport coordinates. The area already excludes the panel gutters. */
export function pickerHintPosition(area, menu, row, tip, gap) {
  if (row.bottom <= menu.top || row.top >= menu.bottom) return null
  if (tip.height > area.bottom - area.top) return null

  const centered = (row.top + row.bottom - tip.height) / 2
  const top = Math.max(area.top, Math.min(centered, area.bottom - tip.height))
  const right = menu.right + gap
  if (right + tip.width <= area.right) return { left: right, top }
  const left = menu.left - gap - tip.width
  if (left >= area.left) return { left, top }

  // The stacked tip shares the menu's width, already clamped to the panel.
  const above = menu.top - area.top
  const below = area.bottom - menu.bottom
  if (Math.max(above, below) < tip.height + gap) return null
  return {
    left: menu.left,
    top: above > below ? menu.top - gap - tip.height : menu.bottom + gap,
  }
}
