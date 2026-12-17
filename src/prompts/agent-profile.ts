/**
 * Main-thread agent profile prompt.
 * When session.agentType is set, the profile body REPLACES the default
 * system prompt for that turn.
 */
import type { AgentDefinition } from '../core/types.js'
import { computeSimpleEnvInfo } from '../constants/prompts.js'
import { setCwd } from '../utils/workspace/cwd.js'
import { workspaceBoundaryPromptSection } from '../utils/permissions/workspace-boundary-prompt.js'
import { resolveSettings } from '../utils/settings/manager.js'
import { BROWSER_AGENT_TYPE } from '../browser/enablement.js'
import { resolveBrowserMode, type BrowserConfig } from '../browser/types.js'
import { browserAgentSessionSection } from './browser-agent-session.js'

function resolveBrowserConfig(cwd: string): BrowserConfig | undefined {
  try {
    return resolveSettings(cwd).config.browser
  } catch {
    return undefined
  }
}

/**
 * Build the effective system prompt for a primary agent profile.
 * REPLACE default agent/ask/plan prompts with the markdown body, then append
 * a short environment block and project rules (unless omitProjectRules).
 * `memoryAppend` is independent of omitProjectRules — private agent memory
 * must still reach browser / Plan profiles that strip the rules block.
 */
export async function getSystemPromptForAgentProfile(
  profile: AgentDefinition,
  cwd: string,
  projectRules?: string,
  modelId = '',
  memoryAppend?: string,
  separateEnvironment = false,
): Promise<string> {
  setCwd(cwd)
  const env =
    (separateEnvironment ? '' : await computeSimpleEnvInfo(modelId)) +
    workspaceBoundaryPromptSection(cwd)

  // Only static browser rules belong before the conversation prefix.
  let session = ''
  if (profile.agentType === BROWSER_AGENT_TYPE) {
    const mode = resolveBrowserMode(resolveBrowserConfig(cwd)?.mode)
    session = `\n\n${browserAgentSessionSection(
      mode === 'extension'
        ? 'extension'
        : mode === 'attach'
          ? 'attached'
          : 'isolated',
    )}`
  }

  const rulesAppend =
    !profile.omitProjectRules && projectRules ? `\n\n${projectRules}` : ''
  const memorySection = memoryAppend?.trim() ? `\n\n${memoryAppend}` : ''

  return `${profile.systemPrompt}${session}${env ? `\n\n${env}` : ''}${rulesAppend}${memorySection}`
}
