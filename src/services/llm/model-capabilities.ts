import type { LlmProfile } from './types.js'
import { isEnvTruthy } from '../../utils/env.js'

function capabilityId(model: string) {
  return model
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-\d{8}$/, '')
    .replace(/(\d)\.(\d)$/, '$1-$2')
}

/** A prompt profile override must never grant a model permission to skip Read. */
export function supportsDirectEdit(model = ''): boolean {
  return /^claude-(?:opus|sonnet)-5-5$/.test(capabilityId(model))
}

/** Protocol support is independent of the selected prompt template. */
export function systemTurnMode(profile: LlmProfile) {
  if (
    profile.provider === 'openai' ||
    profile.midConversationSystem === false ||
    isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_MID_CONVERSATION_SYSTEM)
  )
    return undefined
  const id = capabilityId(profile.model)
  const describesTurns =
    /^claude-(?:(?:opus|sonnet|haiku)-5-5|fable-5-2)$/.test(id)
  const firstParty =
    profile.provider === 'anthropic' &&
    /^https:\/\/api\.anthropic\.com(?:\/v1)?\/?$/i.test(profile.baseURL)
  // Chat Completions gateways must explicitly confirm that they preserve
  // interleaved system messages. Never infer support from a Claude alias alone.
  if (!firstParty && !profile.midConversationSystem) return undefined
  if (!describesTurns && id !== 'claude-opus-4-8') return undefined
  const { mode } = profile.thinking
  const effort =
    mode === 'high' || mode === 'low' || mode === 'medium'
      ? mode
      : id === 'claude-opus-4-8'
        ? 'high'
        : 'medium'
  return {
    modelId: profile.model,
    describesTurns,
    effort,
    betas:
      profile.provider === 'anthropic' &&
      !isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS),
  } as const
}

/**
 * Published context windows of first-party models, matched against the
 * lowercased model id in order. Gateways (`openai-compatible`) often cap the
 * window below what the model supports, so their profiles only get a window
 * when one is configured.
 */
const CONTEXT_WINDOWS: ReadonlyArray<readonly [RegExp, number]> = [
  [/\[1m\]$/, 1_000_000],
  [/^claude-/, 200_000],
  [/^gpt-4\.1/, 1_047_576],
  [/^gpt-4o/, 128_000],
  [/^gpt-5/, 400_000],
  [/^o[134](-|$)/, 200_000],
]

export function knownContextWindow(modelId: string): number | undefined {
  const id = modelId.toLowerCase()
  return CONTEXT_WINDOWS.find(([pattern]) => pattern.test(id))?.[1]
}

/** The profile's context window: configured, else known for first-party models. */
export function resolveContextWindow(profile: LlmProfile): number | undefined {
  if (profile.contextWindow) return profile.contextWindow
  if (profile.provider === 'openai-compatible') return undefined
  return knownContextWindow(profile.model)
}
