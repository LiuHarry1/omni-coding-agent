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
import { getBrowserHandoff } from '../browser/manager.js'
import {
  BROWSER_AGENT_TYPE,
  isBrowserEnabledForMainThread,
} from '../browser/enablement.js'
import { resolveBrowserMode, type BrowserConfig } from '../browser/types.js'
import { BROWSER_NAVIGATE_TOOL_NAME } from '../constants/tool_names.js'
import { isToolNameDisallowed } from '../tools/AgentTool/toolGlob.js'
import {
  browserAgentSessionSection,
  browserHandoffSection,
} from './browser-agent-session.js'

function resolveBrowserConfig(cwd: string): BrowserConfig | undefined {
  try {
    return resolveSettings(cwd).config.browser
  } catch {
    return undefined
  }
}

/** Allow-list profiles name the tool; deny-list profiles get it when browser is enabled. */
function profileDrivesBrowser(
  profile: AgentDefinition,
  browser: BrowserConfig | undefined,
): boolean {
  if (profile.tools) return profile.tools.includes(BROWSER_NAVIGATE_TOOL_NAME)
  if (
    isToolNameDisallowed(BROWSER_NAVIGATE_TOOL_NAME, profile.disallowedTools)
  ) {
    return false
  }
  return isBrowserEnabledForMainThread(profile.agentType, browser)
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
  sessionId?: string,
  modelId = '',
  memoryAppend?: string,
  separateEnvironment = false,
): Promise<string> {
  setCwd(cwd)
  const env =
    (separateEnvironment ? '' : await computeSimpleEnvInfo(modelId)) +
    workspaceBoundaryPromptSection(cwd)

  // Other primaries read the tab rules from the web-browser skill and the
  // backend mode from browser_tabs; only the per-chat handoff is runtime state.
  const browser = resolveBrowserConfig(cwd)
  const handoff = getBrowserHandoff(sessionId) ?? undefined
  let session = ''
  if (profile.agentType === BROWSER_AGENT_TYPE) {
    const mode = resolveBrowserMode(browser?.mode)
    session = `\n\n${browserAgentSessionSection(
      mode === 'extension'
        ? 'extension'
        : mode === 'attach'
          ? 'attached'
          : 'isolated',
      handoff,
    )}`
  } else if (handoff && profileDrivesBrowser(profile, browser)) {
    session = `\n\n${browserHandoffSection(handoff)}`
  }

  const rulesAppend =
    !profile.omitProjectRules && projectRules ? `\n\n${projectRules}` : ''
  const memorySection = memoryAppend?.trim() ? `\n\n${memoryAppend}` : ''

  return `${profile.systemPrompt}${session}${env ? `\n\n${env}` : ''}${rulesAppend}${memorySection}`
}
