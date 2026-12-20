import { expect, it } from 'vitest'
import { resolveModelProfiles } from '../services/llm/model-registry.js'
import { resolvePromptProfile } from './model-profile.js'

it.each([
  'claude-opus-4-8',
  'claude-opus-5.5',
  'claude-opus-5-5',
  'Claude-Sonnet-5-5-20261213[1m]',
  'claude-haiku-5.5',
  'claude-fable-5-2',
])('uses compact instructions for %s', id => {
  expect(resolvePromptProfile(id)).toBe('compact')
})

it('selects by exact model family, with explicit overrides taking precedence', () => {
  expect(resolvePromptProfile('Qwen3.8')).toBe('qwen')
  expect(resolvePromptProfile('qwen-3-8-coder')).toBe('qwen')
  expect(resolvePromptProfile('qwen3.80')).toBe('engineering')
  expect(resolvePromptProfile('claude-opus-5-50')).toBe('engineering')
  expect(resolvePromptProfile('claude-sonnet-4-6')).toBe('engineering')
  expect(resolvePromptProfile('custom', 'auto')).toBe('engineering')
  expect(resolvePromptProfile('custom', 'qwen')).toBe('qwen')
  expect(resolvePromptProfile('claude-opus-5.5', 'engineering')).toBe(
    'engineering',
  )
})

it('inherits templates only on the same model without rewriting API IDs', () => {
  const profiles = resolveModelProfiles({
    models: {
      large: { model: 'claude-opus-5.5', promptProfile: 'compact' },
      medium: { model: 'claude-opus-5.5' },
      small: { model: 'Qwen3.8' },
    },
  })
  expect(profiles.medium.promptProfile).toBe('compact')
  expect(profiles.small.model).toBe('Qwen3.8')
  expect(profiles.small.promptProfile).toBeUndefined()
  expect(
    resolvePromptProfile(profiles.small.model, profiles.small.promptProfile),
  ).toBe('qwen')
})
