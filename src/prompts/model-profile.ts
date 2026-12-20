import { z } from 'zod'

export const promptProfileSchema = z.enum([
  'auto',
  'engineering',
  'compact',
  'qwen',
])
export type PromptProfile = z.infer<typeof promptProfileSchema>

const compactModels = new Map<string, string>([
  ['claude-opus-4-8', 'Opus 4.8'],
  ['claude-opus-5-5', 'Opus 5.5'],
  ['claude-sonnet-5-5', 'Sonnet 5.5'],
  ['claude-haiku-5-5', 'Haiku 5.5'],
  ['claude-fable-5-2', 'Fable 5.2'],
])

/** Normalize aliases only for the prompt, never for API routing. */
function normalizeModelId(modelId: string) {
  return modelId
    .toLowerCase()
    .replace(/\[1m\]$/, '')
    .replace(/-\d{8}$/, '')
}

export function compactModelName(modelId: string) {
  const id = normalizeModelId(modelId).replace(/(\d)\.(\d)$/, '$1-$2')
  return compactModels.get(id)
}

export function resolvePromptProfile(
  modelId: string,
  configured: PromptProfile = 'auto',
): Exclude<PromptProfile, 'auto'> {
  if (configured !== 'auto') return configured
  if (compactModelName(modelId)) return 'compact'
  if (/^qwen-?3[.-]8(?:-|$)/.test(normalizeModelId(modelId))) return 'qwen'
  return 'engineering'
}
