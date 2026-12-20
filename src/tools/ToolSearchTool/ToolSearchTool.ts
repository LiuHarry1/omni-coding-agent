/**
 * ToolSearch — discover deferred tools by name or keyword.
 *
 * excluded from the API tools[] array to save tokens and stabilize prompt
 * cache. The model calls this tool to discover them; the agent loop then
 * activates discovered tools for subsequent steps.
 *
 * Query modes:
 *   - `select:name1,name2`  — exact name lookup (comma-separated)
 *   - a bare tool name      — same as `select:` for that one name
 *   - `"keyword search"`    — ranked match against name parts + description;
 *                             `+term` makes a term required
 */

import { tool } from 'ai'
import { z } from 'zod'
import type { ToolDefinition, ToolContext } from '../../core/types.js'

import { TOOL_SEARCH_TOOL_NAME } from '../../constants/tool_names.js'

interface DeferredEntry {
  name: string
  description: string
  isMcp: boolean
}

export const ToolSearchOutputSchema = z.object({
  text: z.string(),
  query: z.string(),
  matches: z.array(
    z.object({
      name: z.string(),
      description: z.string().optional(),
    }),
  ),
})

export type ToolSearchOutput = z.infer<typeof ToolSearchOutputSchema>

function buildIndex(deferredDefs: DeferredEntry[]): Map<string, DeferredEntry> {
  const idx = new Map<string, DeferredEntry>()
  for (const d of deferredDefs) idx.set(d.name, d)
  return idx
}

/** `WebSearch` → web, search; `cua-driver_list_windows` → cua-driver, cua, driver, list, windows. */
function nameParts(name: string): string[] {
  const spaced = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  const parts = spaced.split(/[_\-\s]+/).filter(Boolean)
  const prefix = name.toLowerCase().split('_')[0]
  if (prefix && prefix.includes('-')) parts.unshift(prefix)
  return parts
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Score every entry against the query terms and return the best matches.
 * Name parts weigh most (MCP tools a little more, since the model usually
 * searches by server or action), then the description by whole word.
 */
function rankByKeywords(
  entries: DeferredEntry[],
  query: string,
  maxResults: number,
): DeferredEntry[] {
  const required: string[] = []
  const optional: string[] = []
  for (const term of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    if (term.startsWith('+') && term.length > 1) required.push(term.slice(1))
    else optional.push(term)
  }
  const terms = [...required, ...optional]
  const patterns = new Map(
    terms.map(t => [t, new RegExp(`\\b${escapeRegExp(t)}\\b`)]),
  )

  const scored = entries.map(entry => {
    const parts = nameParts(entry.name)
    const full = parts.join(' ')
    const desc = entry.description.toLowerCase()
    const hits = (term: string) =>
      parts.some(p => p.includes(term)) || patterns.get(term)!.test(desc)
    if (!required.every(hits)) return { entry, score: 0 }

    let score = 0
    for (const term of terms) {
      let termScore = 0
      if (parts.includes(term)) termScore += entry.isMcp ? 12 : 10
      else if (parts.some(p => p.includes(term)))
        termScore += entry.isMcp ? 6 : 5
      else if (full.includes(term)) termScore += 3
      if (patterns.get(term)!.test(desc)) termScore += 2
      score += termScore
    }
    return { entry, score }
  })

  return scored
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxResults)
    .map(s => s.entry)
}

/**
 * `select:a,b`, a bare comma list with a known tool name (`browser_click,browser_type`),
 * or a space-separated list of known tool names (`browser_click browser_type`),
 * where a single bare name counts as a list of one.
 */
function parseSelectNames(
  trimmed: string,
  isKnown: (name: string) => boolean,
): string[] | null {
  const prefixed = trimmed.toLowerCase().startsWith('select:')
  const rest = prefixed ? trimmed.slice(7) : trimmed
  const names = rest.split(/[\s,]+/).filter(Boolean)
  if (names.length === 0) return null
  if (prefixed) return names
  if (rest.includes(',') && names.some(isKnown)) return names
  if (names.every(isKnown)) return names
  return null
}

const MAX_KEYWORD_RESULTS = 5

export function createToolSearchDefinition(
  deferredDefs: DeferredEntry[],
  loadedToolNames: readonly string[] = [],
): ToolDefinition {
  const index = buildIndex(deferredDefs)
  const nameList = deferredDefs.map(d => d.name).join(', ')
  const byLowerName = new Map<string, string>()
  for (const name of loadedToolNames) byLowerName.set(name.toLowerCase(), name)
  for (const d of deferredDefs) byLowerName.set(d.name.toLowerCase(), d.name)
  const canonical = (name: string) => byLowerName.get(name.toLowerCase())

  const description = `Loads deferred tools so they can be called.

Deferred tools appear by name in <system-reminder> messages. Until loaded, only the name is known — there is no parameter schema, so do not call the tool yet. This tool takes a query, matches it against the deferred tool list, and returns the matched tools' names and descriptions. From your next action on, each matched tool is callable exactly like any tool defined at the top of the prompt, with its full parameter schema.

Do not call this for tools already in your tool list.

Query forms:
- "select:Read,Edit,Grep" — load these exact tools by name
- "notebook jupyter" — keyword search, up to ${MAX_KEYWORD_RESULTS} best matches
- "+slack send" — require "slack", rank by remaining terms`

  return {
    name: TOOL_SEARCH_TOOL_NAME,
    description,
    isConcurrencySafe: () => true,
    // Not read-only: what it finds becomes callable, so a mode that only
    // offers read-only tools must not offer this one.
    outputSchema: ToolSearchOutputSchema,
    mapToolResultToToolResultBlockParam(output, toolUseID) {
      return {
        tool_use_id: toolUseID,
        type: 'tool_result',
        content: (output as ToolSearchOutput).text,
      }
    },
    create(_cwd: string, _context: ToolContext) {
      return tool({
        description,
        inputSchema: z.object({
          query: z
            .string()
            .describe(
              'Either "select:name1,name2" for exact lookup, or keywords for search.',
            ),
        }),
        execute: async ({ query }: { query: string }) => {
          const wrap = (
            text: string,
            matches: ToolSearchOutput['matches'] = [],
          ) => ({
            data: { text, query, matches } satisfies ToolSearchOutput,
          })
          const trimmed = query.trim()
          const selectNames = parseSelectNames(
            trimmed,
            name => canonical(name) !== undefined,
          )

          if (selectNames) {
            const found: string[] = []
            const alreadyLoaded: string[] = []
            const notFound: string[] = []
            const details: string[] = []
            const matches: ToolSearchOutput['matches'] = []

            for (const requested of selectNames) {
              const name = canonical(requested)
              const entry = name ? index.get(name) : undefined
              if (entry) {
                if (found.includes(entry.name)) continue
                found.push(entry.name)
                details.push(`- ${entry.name}: ${entry.description}`)
                matches.push({
                  name: entry.name,
                  description: entry.description,
                })
              } else if (name) {
                // Selecting a loaded tool is a no-op, not a failure: an error
                // here sends the model into retry churn for a tool it can call.
                if (!alreadyLoaded.includes(name)) alreadyLoaded.push(name)
              } else {
                notFound.push(requested)
              }
            }

            const parts: string[] = []
            if (found.length > 0) {
              parts.push(
                `Loaded ${found.length} tool(s). You can now use them:\n${details.join('\n')}`,
              )
            }
            if (alreadyLoaded.length > 0) {
              parts.push(
                `Already loaded, call directly: ${alreadyLoaded.join(', ')}`,
              )
            }
            if (notFound.length > 0) {
              parts.push(
                `Not found: ${notFound.join(', ')}. Available: ${nameList}`,
              )
            }
            return wrap(parts.join('\n\n') || 'No tools matched.', matches)
          }

          if (!trimmed) {
            return wrap(`Empty query. Available deferred tools: ${nameList}`)
          }

          const hits = rankByKeywords(
            deferredDefs,
            trimmed,
            MAX_KEYWORD_RESULTS,
          )

          if (hits.length === 0) {
            return wrap(`No matches for "${trimmed}". Available: ${nameList}`)
          }

          const details = hits
            .map(d => `- ${d.name}: ${d.description}`)
            .join('\n')
          return wrap(
            `Found and loaded ${hits.length} tool(s). You can now use them:\n${details}`,
            hits.map(d => ({ name: d.name, description: d.description })),
          )
        },
      })
    },
  }
}
