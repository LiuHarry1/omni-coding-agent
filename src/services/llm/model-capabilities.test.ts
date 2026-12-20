import { describe, expect, it } from 'vitest'
import { knownContextWindow, systemTurnMode } from './model-capabilities.js'
import { resolveModelProfiles } from './model-registry.js'

describe('systemTurnMode', () => {
  const base = {
    provider: 'anthropic',
    baseURL: 'https://api.anthropic.com/v1',
    thinking: { mode: 'off' },
    apiKey: 'test',
  } as const
  it.each([
    'claude-opus-5.5',
    'claude-sonnet-5-5-20261213[1m]',
    'claude-haiku-5-5',
    'claude-fable-5-2',
  ])('enables first-party %s', model => {
    expect(systemTurnMode({ ...base, model })).toMatchObject({
      describesTurns: true,
      effort: 'medium',
    })
  })
  it('does not inherit opt-in across endpoints or apply it to unrelated models', () => {
    const large = {
      ...base,
      model: 'claude-opus-5-5',
      midConversationSystem: true,
    }
    const profiles = resolveModelProfiles({
      models: {
        large,
        medium: { baseURL: 'https://api.anthropic.com.invalid/v1' },
        small: { model: 'qwen3.8' },
      },
    })
    expect(systemTurnMode(profiles.medium)).toBeUndefined()
    expect(systemTurnMode(profiles.small)).toBeUndefined()
    expect(systemTurnMode({ ...large, provider: 'openai' })).toBeUndefined()
    expect(
      systemTurnMode({
        ...large,
        provider: 'openai-compatible',
        model: 'qwen3.8',
      }),
    ).toBeUndefined()
  })
})

describe('knownContextWindow', () => {
  it.each([
    ['claude-sonnet-4-5', 200_000],
    ['claude-sonnet-4-5[1m]', 1_000_000],
    ['gpt-4.1-mini', 1_047_576],
    ['gpt-4o', 128_000],
    ['GPT-5.4', 400_000],
    ['o3', 200_000],
    ['o4-mini', 200_000],
  ])('%s has %i tokens', (model, window) => {
    expect(knownContextWindow(model)).toBe(window)
  })

  it('does not guess for models it does not know', () => {
    expect(knownContextWindow('qwen3-coder')).toBeUndefined()
    expect(knownContextWindow('omni-1')).toBeUndefined()
  })
})
