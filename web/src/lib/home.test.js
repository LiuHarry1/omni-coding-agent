import { describe, expect, it } from 'vitest'
import {
  CLOUD_HOME_STARTERS,
  DESKTOP_HOME_STARTERS,
  homeStarters,
  isHome,
} from './home.js'

describe('isHome', () => {
  const empty = {
    sessionLoading: false,
    sessionReadOnly: false,
    bubbleOrder: [],
  }

  it('is a chat with nothing said in it', () => {
    expect(isHome(empty)).toBe(true)
    expect(isHome({ ...empty, bubbleOrder: ['user:1'] })).toBe(false)
  })

  it('is not a session still being read', () => {
    // Its messages may be on their way: the page would flash and be gone.
    expect(isHome({ ...empty, sessionLoading: true })).toBe(false)
  })

  it("is not someone else's empty conversation", () => {
    // There is no composer under it to build a page around.
    expect(isHome({ ...empty, sessionReadOnly: true })).toBe(false)
  })
})

describe('home starters', () => {
  it('follows the runtime', () => {
    expect(homeStarters('desktop')).toEqual(DESKTOP_HOME_STARTERS)
    expect(homeStarters(undefined)).toEqual(DESKTOP_HOME_STARTERS)
    expect(homeStarters('cloud')).toEqual(CLOUD_HOME_STARTERS)
    expect(CLOUD_HOME_STARTERS).not.toEqual(DESKTOP_HOME_STARTERS)
  })
})
