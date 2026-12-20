/**
 * Assemble the active / deferred / mode tool pool for one turn.
 * Built-ins + MCP live on the registry; Agent/Skill must be registered first.
 */
import { filterToolsByEnablement } from '../core/tool-enablement.js'
import {
  BROWSER_AGENT_TYPE,
  browserDenyGlobsForMainThread,
  isBrowserEnabledForMainThread,
} from '../browser/enablement.js'
import { createToolSearchDefinition } from './ToolSearchTool/ToolSearchTool.js'
import {
  BROWSER_TOOL_NAMES,
  CRON_TOOL_NAMES,
  ENTER_PLAN_MODE_TOOL_NAME,
  TOOL_SEARCH_TOOL_NAME,
} from '../constants/tool_names.js'
import { instantiateTool } from '../core/tool-definition.js'
import { definition as enterPlanModeDef } from './EnterPlanModeTool/EnterPlanModeTool.js'
import { definition as exitPlanModeDef } from './ExitPlanModeTool/ExitPlanModeTool.js'
import { findPrimaryAgent } from './AgentTool/mergeAgents.js'
import {
  filterDeferredDefsByAllowList,
  filterDeferredDefsByDisallowedGlobs,
  filterToolsRecordByAllowList,
  filterToolsRecordByDisallowedGlobs,
} from './AgentTool/toolGlob.js'
import type {
  AgentDefinition,
  AnyTool,
  Session,
  ToolContext,
  ToolDefinition,
} from '../core/types.js'
import type { ToolRegistry } from '../core/tool-registry.js'
import type { ToolEnablementSource } from '../core/tool-enablement.js'
import type { BrowserConfig } from '../browser/types.js'
import { isScheduledTasksEnabled } from '../services/cron/settings.js'
import type { MCPManager } from '../services/mcp/manager.js'
import { createMcpResourceToolDefinitions } from './McpResourceTools/McpResourceTools.js'
import { buildConcurrencyPolicy } from '../core/concurrency-policy.js'

export interface AssembleToolPoolInput {
  registry: ToolRegistry
  cwd: string
  session: Session
  toolContext: ToolContext
  mcpTools: Record<string, AnyTool>
  activeAgents: AgentDefinition[]
  toolEnablement: ToolEnablementSource
  browserConfig?: BrowserConfig
}

export interface AssembleToolPoolResult {
  tools: Record<string, AnyTool>
  deferredToolPool?: Record<string, AnyTool>
  deferredDefs: Array<{ name: string; description: string; isMcp: boolean }>
  /**
   * Definitions built per turn instead of living on the registry (ToolSearch).
   * The executor needs them to reach `mapToolResultToToolResultBlockParam` /
   * `outputSchema`; a registry lookup alone would miss them.
   */
  dynamicDefs: Record<string, ToolDefinition>
  mainThreadProfile: AgentDefinition | null
  denyGlobs: string[] | undefined
}

/** Reapply the same profile, discovery and enablement rules to late MCP tools. */
export function createTurnToolPool(
  input: Omit<AssembleToolPoolInput, 'mcpTools'>,
  manager: MCPManager,
) {
  const build = () => {
    let registry = input.registry
    if (manager.hasResources()) {
      registry = registry.fork()
      for (const def of createMcpResourceToolDefinitions(manager))
        registry.register(def)
    }
    const mcpTools = filterToolsByEnablement(
      manager.getAllTools(),
      registry,
      input.toolEnablement,
    )
    input.toolContext.registry = registry
    input.toolContext.mcpTools = mcpTools
    const pool = assembleToolPool({ ...input, registry, mcpTools })
    return { pool, registry, policy: buildConcurrencyPolicy(registry) }
  }
  let revision = manager.toolRevision
  let current = build()
  return {
    ...current.pool,
    getToolDefinition: (name: string) =>
      current.pool.dynamicDefs[name] ?? current.registry.get(name),
    concurrencyPolicy: (name: string, args: unknown) =>
      current.policy(name, args),
    refreshTools() {
      if (revision === manager.toolRevision) return
      current = build()
      revision = manager.toolRevision
      return current.pool
    },
  }
}

export function assembleToolPool(
  input: AssembleToolPoolInput,
): AssembleToolPoolResult {
  const {
    registry,
    cwd,
    session,
    toolContext,
    mcpTools,
    activeAgents,
    toolEnablement,
    browserConfig,
  } = input

  let { active, deferred, deferredDefs } = registry.createSplit(
    cwd,
    toolContext,
    mcpTools,
    session.discoveredTools,
  )

  const mainThreadProfile = findPrimaryAgent(activeAgents, session.agentType)
  const mainAgentType =
    mainThreadProfile?.agentType ?? session.agentType ?? null
  const denyGlobs = [
    ...browserDenyGlobsForMainThread(mainAgentType, browserConfig),
    ...(mainThreadProfile?.disallowedTools ?? []),
    ...(!isScheduledTasksEnabled(cwd) ? CRON_TOOL_NAMES : []),
  ]
  if (denyGlobs.length > 0) {
    active = filterToolsRecordByDisallowedGlobs(active, denyGlobs)
    deferred = filterToolsRecordByDisallowedGlobs(deferred, denyGlobs)
    deferredDefs = filterDeferredDefsByDisallowedGlobs(deferredDefs, denyGlobs)
    if (
      mainThreadProfile ||
      !isBrowserEnabledForMainThread(mainAgentType, browserConfig)
    ) {
      console.log(
        `[server] agentType=${mainAgentType ?? 'default'} denied globs=[${denyGlobs.join(', ')}]`,
      )
    }
  }

  const allowList = mainThreadProfile?.tools
  if (allowList && allowList.length > 0) {
    active = filterToolsRecordByAllowList(active, allowList)
    deferred = filterToolsRecordByAllowList(deferred, allowList)
    deferredDefs = filterDeferredDefsByAllowList(deferredDefs, allowList)
    console.log(
      `[server] agentType=${mainThreadProfile!.agentType} allowed tools=[${allowList.join(', ')}]`,
    )
  }

  // A primary's allow-list is the job, not a deferred lookup.
  // Qwen (and others) call ToolSearch in parallel with browser_* and the
  // sibling calls fail because activation only happens on the next step.
  if (
    mainThreadProfile &&
    ((allowList && allowList.length > 0) ||
      mainThreadProfile.agentType === BROWSER_AGENT_TYPE)
  ) {
    const promote =
      allowList && allowList.length > 0 ? allowList : [...BROWSER_TOOL_NAMES]
    for (const name of promote) {
      if (deferred[name]) {
        active[name] = deferred[name]!
        delete deferred[name]
      }
    }
    deferredDefs = deferredDefs.filter(d => deferred[d.name])
  } else {
    deferredDefs = deferredDefs.filter(d => deferred[d.name])
  }

  const dynamicDefs: Record<string, ToolDefinition> = {}
  if (deferredDefs.length > 0) {
    const tsearchDef = createToolSearchDefinition(
      deferredDefs,
      Object.keys(active),
    )
    active[TOOL_SEARCH_TOOL_NAME] = instantiateTool(
      tsearchDef,
      cwd,
      toolContext,
    )
    dynamicDefs[TOOL_SEARCH_TOOL_NAME] = tsearchDef
  }

  const enablementFiltered = filterToolsByEnablement(
    active,
    registry,
    toolEnablement,
  )

  const modeTools: Record<string, AnyTool> = {
    [enterPlanModeDef.name]: instantiateTool(
      enterPlanModeDef,
      cwd,
      toolContext,
    ),
    [exitPlanModeDef.name]: instantiateTool(exitPlanModeDef, cwd, toolContext),
  }

  // Every mode gets the same tools; withModeGate refuses calls the mode
  // does not allow.
  let tools = { ...enablementFiltered, ...modeTools }
  if (denyGlobs.length > 0) {
    tools = filterToolsRecordByDisallowedGlobs(tools, denyGlobs)
  }
  // Browser specialist cannot edit code; plan mode is for implementation design.
  if (mainThreadProfile?.agentType === BROWSER_AGENT_TYPE) {
    delete tools[ENTER_PLAN_MODE_TOOL_NAME]
  }

  return {
    tools,
    deferredToolPool: Object.keys(deferred).length > 0 ? deferred : undefined,
    deferredDefs,
    dynamicDefs,
    mainThreadProfile,
    denyGlobs: denyGlobs.length > 0 ? denyGlobs : undefined,
  }
}
