import { beforeEach, describe, expect, it } from 'vitest'
import { useComposerStore } from './composer-store.js'

describe('composer store', () => {
  beforeEach(() => {
    useComposerStore.setState({ hasDraft: false, pending: null })
  })

  it('fills the composer and does not send', () => {
    useComposerStore.getState().fill('Fix a failing test')
    expect(useComposerStore.getState()).toMatchObject({
      hasDraft: true,
      pending: 'Fix a failing test',
    })
    useComposerStore.getState().consume()
    expect(useComposerStore.getState().pending).toBeNull()
    expect(useComposerStore.getState().hasDraft).toBe(true)
  })

  it('ignores blank text', () => {
    useComposerStore.getState().fill('   ')
    useComposerStore.getState().fill(undefined)
    expect(useComposerStore.getState()).toMatchObject({
      hasDraft: false,
      pending: null,
    })
  })
})
