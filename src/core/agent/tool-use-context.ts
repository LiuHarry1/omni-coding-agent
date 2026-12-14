import type { ConcurrencyPolicyFn } from '../concurrency-policy.js'
import type { AnyTool, ToolDefinition } from '../types.js'
import type { HookRunner } from '../hooks/hooks.js'
import type { WireEmitter } from '../wire-emitter.js'
import type { ReadBudget } from '../../utils/read/read-budget.js'

/**
 * Per-turn tool execution context.
 */
export interface ToolUseContext {
  tools: Record<string, AnyTool>
  /** The model that emitted this response, including after fallback. */
  modelId?: string
  readBudget?: ReadBudget
  wire: WireEmitter
  sessionId?: string
  logLabel?: string
  getDefinition?: (name: string) => ToolDefinition | undefined
  /** A tool that exists but is not loaded yet (ToolSearch would load it). */
  getDeferredTool?: (name: string) => AnyTool | undefined
  abortController: AbortController
  concurrencyPolicy: ConcurrencyPolicyFn
  isolateToolFailures?: boolean
  /** User-configured PreToolUse / PostToolUse hooks. */
  hooks?: HookRunner
  setInProgressToolUseIDs?: (fn: (prev: Set<string>) => Set<string>) => void
  setHasInterruptibleToolInProgress?: (value: boolean) => void
}
