import { describe, expect, it } from 'vitest'
import { pickerHintPosition } from './agent-picker.js'

describe('agent picker hint inside the conversation panel', () => {
  const area = { left: 248, top: 56, right: 1072, bottom: 812 }
  const menu = { left: 321, right: 553, top: 420, bottom: 570 }
  const row = { top: 480, bottom: 512 }
  const tip = { width: 232, height: 140 }
  const place = (bounds, list = menu, item = row) =>
    pickerHintPosition(bounds, list, item, tip, 8)

  it('does not count the session sidebar as left-side space', () => {
    expect(place(area)).toEqual({ left: 561, top: 426 })
  })

  it('prefers right when both sides fit, then flips as the workspace grows', () => {
    const wide = { ...area, left: 8 }
    expect(place(wide).left).toBe(561)
    expect(place({ ...wide, right: 792 }).left).toBe(81)
  })

  it('stacks within the panel when neither side fits', () => {
    const narrow = { ...area, right: 712 }
    expect(place(narrow)).toEqual({ left: 321, top: 272 })
    expect(place({ ...narrow, bottom: 1000 })).toEqual({ left: 321, top: 578 })
    expect(place({ ...narrow, top: 310, bottom: 690 })).toBeNull()
  })

  it('respects the title bar and bottom edge, hiding hints for scrolled-out rows', () => {
    const list = { ...menu, top: area.top, bottom: area.bottom }
    expect(place(area, list, { top: 60, bottom: 92 }).top).toBe(56)
    expect(place(area, list, { top: 770, bottom: 802 }).top).toBe(672)
    expect(place(area, menu, { top: 388, bottom: 420 })).toBeNull()
  })
})
