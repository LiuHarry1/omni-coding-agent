import { create } from 'zustand'

/**
 * The composer's draft lives in InputArea. The home page can hand it a
 * sentence (a starter chip) and can tell whether the box is already in
 * use, so those chips step aside once there is something to send.
 */
export const useComposerStore = create(set => ({
  hasDraft: false,
  /** Text waiting to be written into the box. Consumed once. */
  pending: null,

  setHasDraft: hasDraft =>
    set(state => (state.hasDraft === hasDraft ? state : { hasDraft })),

  fill: text => {
    const next = typeof text === 'string' ? text : ''
    if (!next.trim()) return
    set({ pending: next, hasDraft: true })
  },

  consume: () => set({ pending: null }),
}))
