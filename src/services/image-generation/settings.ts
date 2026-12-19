import { z } from 'zod'
import { isCloudWorkspacesEnabled } from '../../execution/providers/cloud/config.js'
import { isAuthEnabled } from '../../utils/env.js'

const ImageGenerationSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.literal('openai-compatible').optional(),
  baseURL: z
    .string()
    .trim()
    .max(2048)
    .refine(value => {
      if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value))
        return false
      const url = URL.parse(value)
      return !!url && !url.username && !url.password
    }, 'Use an HTTP(S) base URL without credentials, query or fragment.')
    .transform(value => value.replace(/\/+$/, '')),
  apiKey: z
    .string()
    .trim()
    .max(4096)
    .regex(/^[!-~]*$/)
    .optional(),
  model: z
    .string()
    .trim()
    .max(256)
    .regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.:-]*$/),
  quality: z.enum(['low', 'medium', 'high']),
  size: z.enum(['1024x1024', '1280x720', '1536x1024']),
  timeout: z.number().int().positive().max(600_000),
})

export const ImageGenerationSettingsSchema = ImageGenerationSchema.partial()
export type ImageGenerationConfig = z.infer<typeof ImageGenerationSchema>
type Settings = Partial<ImageGenerationConfig>

/** Cloud (including single-user cloud-dev) and SSO never trust tenant fetch targets. */
export function requiresManagedImageEndpoint(): boolean {
  return (
    isAuthEnabled() ||
    isCloudWorkspacesEnabled() ||
    process.env.BAIZE_RUNTIME_PROFILE?.trim() === 'cloud'
  )
}

export function mergeImageSettings(base: Settings, patch: Settings): Settings {
  const next = { ...base, ...patch }
  // An omitted key keeps the saved credential only for the same endpoint.
  if (patch.baseURL && patch.baseURL !== base.baseURL && !patch.apiKey)
    delete next.apiKey
  if (!next.apiKey) delete next.apiKey
  return next
}

export function hasImageProvider(settings: Settings): boolean {
  return !!(settings.provider && settings.baseURL && settings.model)
}

export function resolveImageSettings(
  user: Settings = {},
  managed: Settings = {},
): ImageGenerationConfig {
  const defaults: ImageGenerationConfig = {
    enabled: false,
    baseURL: '',
    model: '',
    quality: 'medium',
    size: '1024x1024',
    timeout: 200_000,
  }
  if (requiresManagedImageEndpoint() && !managed.baseURL) return defaults
  const profile = mergeImageSettings(user, managed)
  const config = {
    ...defaults,
    ...profile,
    enabled: hasImageProvider(profile) && profile.enabled !== false,
  }
  // Never attach an administrator's secret to a user-chosen URL.
  if (managed.apiKey && !managed.baseURL) delete config.apiKey
  return config
}
