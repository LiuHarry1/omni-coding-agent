import { isAuthEnabled } from '../../utils/env.js'
import { getRequestScope } from '../../utils/workspace/request-scope.js'
import { resolveImageSettings, type ImageGenerationConfig } from './settings.js'

/** Image credentials belong to the request's agent home, never the execution cwd. */
export function getImageGenerationConfig(
  resolved: ImageGenerationConfig,
): ImageGenerationConfig {
  if (isAuthEnabled() && !getRequestScope()) return resolveImageSettings()
  return resolved
}
