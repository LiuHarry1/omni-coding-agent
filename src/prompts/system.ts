import { computeSimpleEnvInfo } from '../constants/prompts.js'
import type { IProvider } from '../services/llm/types.js'
import { workspaceBoundaryPromptSection } from '../utils/permissions/workspace-boundary-prompt.js'
import { setCwd } from '../utils/workspace/cwd.js'
import {
  CONTEXT_MANAGEMENT,
  mainInstructions,
  type ToolGuidance,
} from './agent-prompt-sections.js'
import { compactModelName } from './model-profile.js'
import { modelPromptSuffix } from './model-prompt-suffix.js'

export async function systemPrompt(input: {
  cwd: string
  modelId: string
  compact: boolean
  systemTurns?: IProvider['systemTurns']
  toolGuidance: ToolGuidance
  projectRules?: string
}): Promise<string> {
  const { cwd, modelId, compact, toolGuidance, projectRules } = input
  setCwd(cwd)
  const env =
    (input.systemTurns ? '' : await computeSimpleEnvInfo(modelId)) +
    workspaceBoundaryPromptSection(cwd)
  return [
    ...mainInstructions(
      compact,
      toolGuidance,
      input.systemTurns?.describesTurns,
    ),
    projectRules,
    env,
    'Reply in the user’s language.',
    CONTEXT_MANAGEMENT,
    compact ? modelPromptSuffix(compactModelName(modelId)) : undefined,
  ]
    .filter(Boolean)
    .join('\n\n')
}
