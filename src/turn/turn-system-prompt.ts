import type { AgentOptions, Session } from '../core/types.js'
import { computeSimpleEnvInfo } from '../constants/prompts.js'
import { systemTurnMode } from '../services/llm/model-capabilities.js'
import type { IProvider, LlmProfile } from '../services/llm/types.js'
import { setCwd } from '../utils/workspace/cwd.js'
import { getSystemPromptForAgentProfile } from '../prompts/agent-profile.js'
import { toolGuidance } from '../prompts/agent-prompt-sections.js'
import {
  resolvePromptProfile,
  type PromptProfile,
} from '../prompts/model-profile.js'
import { systemPrompt } from '../prompts/system.js'
import { EXPLORE_AGENT_TYPE } from '../tools/AgentTool/built-in/exploreAgent.js'
import type { PreparedChatTurn } from './prepare-chat-turn.js'

/** Keep the opening context stable across retries, compression and cache-safe forks. */
export async function bindSystemTurns(
  provider: IProvider,
  profile: LlmProfile,
  cwd: string,
  timestamp: number,
): Promise<IProvider> {
  const mode = systemTurnMode(profile)
  if (!mode) return provider
  setCwd(cwd)
  const environment = await computeSimpleEnvInfo(profile.model)
  const date = new Date(timestamp).toLocaleDateString('en-CA')
  return {
    ...provider,
    systemTurns: { ...mode, environment, date: `Today's date is ${date}.` },
  }
}

/** Scoped to one user turn: rules and memory stay fixed, mode and model can change. */
export function createTurnPromptResolver(input: {
  session: Pick<Session, 'id' | 'permissionMode' | 'agentType'>
  cwd: string
  prepared: Pick<
    PreparedChatTurn,
    'projectRules' | 'mainThreadProfile' | 'memoryPromptSegment'
  >
  activeAgents: readonly { agentType: string }[]
  primary?: PromptProfile
  fallback?: PromptProfile
  primaryTurns?: IProvider['systemTurns']
  fallbackTurns?: IProvider['systemTurns']
}): NonNullable<AgentOptions['refreshSystemPrompt']> {
  const { session, cwd, prepared } = input
  const { projectRules, mainThreadProfile, memoryPromptSegment } = prepared
  const hasExplore = input.activeAgents.some(
    agent => agent.agentType === EXPLORE_AGENT_TYPE,
  )
  let last: { key: string; prompt: string } | undefined

  return async ({ modelId, usingFallback, tools, deferredToolPool }) => {
    const profile =
      session.permissionMode.mode === 'agent' && session.agentType
        ? mainThreadProfile
        : null
    const promptProfile = usingFallback ? input.fallback : input.primary
    const compact = resolvePromptProfile(modelId, promptProfile) === 'compact'
    const turns = usingFallback ? input.fallbackTurns : input.primaryTurns
    const guidance = toolGuidance(
      tools,
      deferredToolPool,
      hasExplore,
      compact,
      modelId,
    )
    // A new MCP catalog with the same capabilities must not change the prefix.
    const key = JSON.stringify([
      modelId,
      compact,
      turns?.describesTurns,
      session.permissionMode.mode,
      profile?.agentType,
      profile ? null : guidance,
    ])
    if (last?.key === key) return last.prompt
    const prompt = profile
      ? await getSystemPromptForAgentProfile(
          profile,
          cwd,
          projectRules,
          session.id,
          modelId,
          memoryPromptSegment,
          !!turns,
        )
      : await systemPrompt({
          cwd,
          modelId,
          compact,
          systemTurns: turns,
          toolGuidance: guidance,
          projectRules,
        })
    last = { key, prompt }
    return prompt
  }
}
