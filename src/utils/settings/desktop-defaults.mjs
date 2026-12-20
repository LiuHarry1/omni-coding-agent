import * as fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

// v1.0.0 copied these examples into projects once. Recognize only exact
// matches, never a partial override or an endpoint with a user-supplied key.
const legacyTier = model => ({
  provider: 'anthropic',
  baseURL: 'http://localhost:4141/v1',
  model,
})
const legacyChat = [
  legacyTier('claude-opus-5.5'),
  legacyTier('claude-opus-5.5'),
  legacyTier('claude-sonnet-5.5'),
]

export function hasCustomChat(models, project = false) {
  const tiers = ['large', 'medium', 'small']
  return (
    tiers.some(key => models?.[key]) &&
    !(
      project &&
      isDeepStrictEqual(
        tiers.map(key => models[key]),
        legacyChat,
      )
    )
  )
}

export function hasModelSettings(root, workspace) {
  function models(file) {
    if (fs.existsSync(file))
      return JSON.parse(fs.readFileSync(file, 'utf8'))?.models
  }
  const project = path.join(workspace, path.basename(root))
  try {
    return (
      hasCustomChat(models(path.join(root, 'settings.json'))) ||
      hasCustomChat(models(path.join(project, 'settings.local.json'))) ||
      hasCustomChat(models(path.join(project, 'settings.json')), true)
    )
  } catch {
    // Leave unreadable settings to the normal settings loader.
    return true
  }
}
