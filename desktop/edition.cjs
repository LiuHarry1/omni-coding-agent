const fs = require('node:fs')
const path = require('node:path')

const settingsFile = 'workspace-seed/.ai-agent/settings.json'

function desktopEdition(value = 'community') {
  if (value !== 'community' && value !== 'enterprise') {
    throw new Error('BRICKWING_EDITION must be community or enterprise')
  }
  return value
}

function enterpriseModels(resourcesRoot) {
  const { models } = JSON.parse(
    fs.readFileSync(path.join(resourcesRoot, settingsFile), 'utf8'),
  )
  if (!models?.large?.provider || !models.large.model || !models.large.baseURL)
    throw new Error(`${settingsFile}: configure models.large before packaging`)
  for (const model of Object.values(models)) {
    if (model.apiKey || model.headers)
      throw new Error(`${settingsFile}: do not bundle API keys or headers`)
    if (model.baseURL) {
      const url = new URL(model.baseURL)
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.search ||
        url.hash
      )
        throw new Error(
          `${settingsFile}: expected a model URL without credentials or query parameters`,
        )
    }
  }
  return models
}

module.exports = { desktopEdition, enterpriseModels, settingsFile }
