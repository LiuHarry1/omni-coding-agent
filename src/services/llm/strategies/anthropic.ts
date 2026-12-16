import { resolveContextWindow } from '../model-capabilities.js'
import { createAnthropic } from '@ai-sdk/anthropic'
import {
  simulateStreamingMiddleware,
  wrapLanguageModel,
  type LanguageModelMiddleware,
} from 'ai'
import { isEnvTruthy } from '../../../utils/env.js'
import { watchAnthropicResponse } from '../stream-watchdog.js'
import { fetchWithSummaryMediaRetry } from '../compact-image-retry.js'
import type {
  ProviderStrategy,
  ThinkingConfig,
  AgentStreamTextExtras,
} from '../types.js'

/**
 * Anthropic 4.6+ models expect extended thinking via `thinking.type: "adaptive"`.
 * `type: "enabled"` + `budget_tokens` is for older models (pre-Opus 4.6).
 * @see @ai-sdk/anthropic `anthropicLanguageModelOptions` schema.
 */
function needsAdaptive(modelId: string): boolean {
  // Normalize dots to dashes so dotted model ids match dashed forms.
  const m = modelId.toLowerCase().replace(/\./g, '-')
  if (
    m.includes('opus-4-') ||
    m.includes('sonnet-4-') ||
    m.includes('haiku-4-')
  )
    return true
  if (/claude-[^/]+-4-[6-9]/.test(m)) return true
  return false
}

const DEFAULT_BUDGETS = { low: 4_000, medium: 12_000, high: 32_000 } as const

const PER_TURN_CONTROL = 'per-turn-control-2026-07-01'
const MID_TURN_TOOLS = 'mid-conversation-tool-changes-2026-07-01'

// The SDK handles system roles, blocks and cache controls natively, but only
// emits top-level effort. Mirror it on the opening environment turn alone.
function withOpeningEffort(init?: RequestInit): RequestInit | undefined {
  if (
    typeof init?.body !== 'string' ||
    !new Headers(init.headers).get('anthropic-beta')?.includes(PER_TURN_CONTROL)
  )
    return init
  const body = JSON.parse(init.body)
  const opening = body.messages?.[1]
  if (opening?.role !== 'system' || !body.output_config?.effort) return init
  opening.output_config = { effort: body.output_config.effort }
  return { ...init, body: JSON.stringify(body) }
}

function thinkingToExtras(
  t: ThinkingConfig,
  modelId: string,
): AgentStreamTextExtras {
  if (t.mode === 'off') return {}

  // Adaptive models: Anthropic picks budget; we just pass display.
  if (t.mode === 'auto' || needsAdaptive(modelId)) {
    return {
      providerOptions: {
        anthropic: {
          thinking: { type: 'adaptive', display: 'summarized' },
        },
      },
    }
  }

  let budgetTokens: number
  if (t.mode === 'budget') budgetTokens = t.tokens
  else budgetTokens = DEFAULT_BUDGETS[t.mode]

  return {
    providerOptions: {
      anthropic: {
        thinking: { type: 'enabled', budgetTokens },
      },
    },
  }
}

// Use doGenerate for recovery, then feed its result through the same stream
// consumer so tool calls and history have a single owner.
const nonStreamingFallback: LanguageModelMiddleware = {
  ...simulateStreamingMiddleware(),
  async transformParams({ params }) {
    const configured = Number.parseInt(process.env.API_TIMEOUT_MS ?? '', 10)
    const defaultMs = isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
      ? 120_000
      : 300_000
    const timeout = AbortSignal.timeout(configured > 0 ? configured : defaultMs)
    const abortSignal = params.abortSignal
      ? AbortSignal.any([params.abortSignal, timeout])
      : timeout

    // The Anthropic adapter adds the thinking budget to maxOutputTokens.
    const cap = 64_000
    let budget = 0
    let providerOptions = params.providerOptions
    const thinking = providerOptions?.anthropic?.thinking
    if (
      thinking &&
      typeof thinking === 'object' &&
      !Array.isArray(thinking) &&
      thinking.type === 'enabled' &&
      typeof thinking.budgetTokens === 'number'
    ) {
      budget = Math.min(thinking.budgetTokens, cap - 1)
      providerOptions = {
        ...providerOptions,
        anthropic: {
          ...providerOptions?.anthropic,
          thinking: { ...thinking, budgetTokens: budget },
        },
      }
    }
    const maxOutputTokens = Math.min(
      params.maxOutputTokens ?? cap,
      cap - budget,
    )
    return { ...params, abortSignal, maxOutputTokens, providerOptions }
  },
}

export const anthropicStrategy: ProviderStrategy = {
  id: 'anthropic',
  build(p) {
    const client = createAnthropic({
      name: p.name ?? 'anthropic',
      baseURL: p.baseURL,
      apiKey: p.apiKey,
      fetch: async (input, init) =>
        watchAnthropicResponse(
          await fetchWithSummaryMediaRetry(input, withOpeningEffort(init)),
          p.baseURL,
        ),
    })
    return {
      chatModel: id => client.languageModel(id),
      nonStreamingFallback: isEnvTruthy(
        process.env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK,
      )
        ? undefined
        : id =>
            wrapLanguageModel({
              model: client.languageModel(id),
              middleware: nonStreamingFallback,
            }),
      streamTextExtras: turns => {
        const extras = thinkingToExtras(p.thinking, p.model)
        if (!turns) return extras
        const betas = turns.describesTurns
          ? [PER_TURN_CONTROL, MID_TURN_TOOLS]
          : [MID_TURN_TOOLS]
        return {
          ...(turns.betas && {
            headers: { 'anthropic-beta': betas.join(',') },
          }),
          providerOptions: {
            anthropic: {
              ...extras.providerOptions?.anthropic,
              effort: turns.effort,
            },
          },
        }
      },
      defaultModelId: () => p.model,
      // Single 5-minute "ephemeral" breakpoint, attached by the agent to
      // the last message of each request. Anthropic then caches the full
      // prefix (system + tools + history) up to that point; subsequent
      // requests reuse it for ~10% of the normal input price. Older cache
      // entries from prior steps still serve as prefix matches even when
      // their cache_control marker is no longer on the message — Anthropic
      // picks the longest-matching cached prefix.
      cacheControlOptions: () => ({
        anthropic: { cacheControl: { type: 'ephemeral' } },
      }),
      supportsToolResultContentBlocks: () => true,
      replaysSignedReasoning: () => true,
      supportsNativePdf: () => true,
      supportsImageInput: () => p.vision !== false,
      maxOutputTokenCap: () => p.maxOutputTokens,
      contextWindow: () => resolveContextWindow(p),
      describe: () => {
        const adaptive = p.thinking.mode === 'auto' || needsAdaptive(p.model)
        if (p.thinking.mode === 'off')
          return `anthropic thinking=off model=${p.model}`
        if (adaptive)
          return `anthropic thinking=adaptive(${p.thinking.mode}) model=${p.model}`
        const budget =
          p.thinking.mode === 'budget'
            ? p.thinking.tokens
            : DEFAULT_BUDGETS[p.thinking.mode as 'low' | 'medium' | 'high']
        return `anthropic thinking=enabled budget=${budget} model=${p.model}`
      },
    }
  },
}
