import { expect, it, vi } from 'vitest'

const api = { rewindSession: vi.fn(), forkSession: vi.fn() }
vi.mock('../../lib/api/agent.js', () => ({ agentApi: api }))
vi.mock('./ide-bridge.js', () => ({ refreshIdeAfterAgentTurn: vi.fn() }))

const { createRewindActions } = await import('./rewind.js')

function store() {
  const state = {
    currentSessionId: 'source',
    refreshSessions: vi.fn(),
    switchSession: id => {
      state.currentSessionId = id
      state.restoredDraft = null
    },
  }
  const actions = createRewindActions(
    patch => Object.assign(state, patch),
    () => state,
  )
  return { state, ...actions }
}

it('restores interleaved parts on rewind and keeps the old text draft shape', async () => {
  const { state, rewindTo } = store()
  const parts = [
    { type: 'text', text: '/check ' },
    { type: 'image', url: '/sessions/source/uploads/shot.png' },
    { type: 'text', text: 'now' },
  ]
  api.rewindSession.mockResolvedValueOnce({ prompt: '/check now', parts })
  await rewindTo('u2')
  expect(state.restoredDraft).toEqual({
    id: expect.any(String),
    text: '/check now',
    parts,
  })
  api.rewindSession.mockResolvedValueOnce({ prompt: 'old' })
  await rewindTo('u1')
  expect(state.restoredDraft).toEqual({ id: expect.any(String), text: 'old' })
})

it('restores an image-only draft after switching to the fork', async () => {
  const { state, forkFrom } = store()
  const parts = [{ type: 'image', url: '/sessions/fork/uploads/shot.png' }]
  api.forkSession.mockResolvedValueOnce({
    session_id: 'fork',
    prompt: '',
    parts,
  })
  await forkFrom('u1')
  expect(state.refreshSessions).toHaveBeenCalledExactlyOnceWith({ force: true })
  expect(state.currentSessionId).toBe('fork')
  expect(state.restoredDraft).toEqual({
    id: expect.any(String),
    text: '',
    parts,
  })
})
