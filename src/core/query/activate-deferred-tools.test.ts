import { describe, expect, it } from 'vitest'
import { TOOL_SEARCH_TOOL_NAME } from '../../constants/tool_names.js'
import type { AnyTool } from '../types.js'
import type { StreamResult } from '../agent/streamConsumer.js'
import { createToolSearchDefinition } from '../../tools/ToolSearchTool/ToolSearchTool.js'
import { activateDeferredTools } from './helpers.js'

const NAMES = [
  'cua-driver_hotkey',
  'cua-driver_press_key',
  'cua-driver_click',
  'cua-driver_double_click',
  'cua-driver_list_windows',
]

function setup() {
  const pool: Record<string, AnyTool> = {}
  for (const name of NAMES) pool[name] = { name } as unknown as AnyTool
  const active: Record<string, AnyTool> = {}
  const discovered = new Set<string>()
  const run = (
    calls: Array<{ toolName: string; input: unknown }>,
    results: StreamResult['toolResults'] = [],
  ) =>
    activateDeferredTools(
      calls.map((c, i) => ({
        toolCallId: `c${i}`,
        ...c,
      })) as unknown as StreamResult['toolCalls'],
      pool,
      active,
      discovered,
      results,
    )
  return { pool, active, discovered, run }
}

describe('activateDeferredTools', () => {
  it('loads a deferred tool the model called directly', () => {
    const { pool, active, discovered, run } = setup()
    run([{ toolName: 'cua-driver_hotkey', input: { keys: ['return'] } }])

    expect(Object.keys(active)).toEqual(['cua-driver_hotkey'])
    expect(pool['cua-driver_hotkey']).toBeUndefined()
    expect([...discovered]).toEqual(['cua-driver_hotkey'])
  })

  it('ignores direct calls to tools that are not deferred', () => {
    const { active, discovered, run } = setup()
    run([{ toolName: 'Teleport', input: {} }])

    expect(active).toEqual({})
    expect(discovered.size).toBe(0)
  })

  it('loads exactly the matches ToolSearch reported', () => {
    const { active, run } = setup()
    run(
      [{ toolName: TOOL_SEARCH_TOOL_NAME, input: { query: 'click' } }],
      [
        {
          toolCallId: 'c0',
          toolName: TOOL_SEARCH_TOOL_NAME,
          result: '',
          toolUseResult: {
            text: '',
            query: 'click',
            matches: [{ name: 'cua-driver_click' }],
          },
        },
      ],
    )

    expect(Object.keys(active)).toEqual(['cua-driver_click'])
  })

  it('loads nothing when ToolSearch reported no matches', () => {
    const { active, run } = setup()
    run(
      [{ toolName: TOOL_SEARCH_TOOL_NAME, input: { query: 'cua' } }],
      [
        {
          toolCallId: 'c0',
          toolName: TOOL_SEARCH_TOOL_NAME,
          result: '',
          toolUseResult: { text: '', query: 'cua', matches: [] },
        },
      ],
    )

    expect(active).toEqual({})
  })

  it('falls back to parsing a space-separated name list', () => {
    const { active, run } = setup()
    run([
      {
        toolName: TOOL_SEARCH_TOOL_NAME,
        input: { query: 'cua-driver_click cua-driver_list_windows' },
      },
    ])

    expect(Object.keys(active).sort()).toEqual([
      'cua-driver_click',
      'cua-driver_list_windows',
    ])
  })

  it('splits select: lists on spaces as well as commas', () => {
    const { active, run } = setup()
    run([
      {
        toolName: TOOL_SEARCH_TOOL_NAME,
        input: { query: 'select:cua-driver_hotkey, cua-driver_press_key' },
      },
    ])

    expect(Object.keys(active).sort()).toEqual([
      'cua-driver_hotkey',
      'cua-driver_press_key',
    ])
  })
})

describe('ToolSearch', () => {
  const def = createToolSearchDefinition(
    [
      ...NAMES.map(name => ({
        name,
        description: `${name} tool`,
        isMcp: true,
      })),
      {
        name: 'WebSearch',
        description: 'Search the web for current information',
        isMcp: false,
      },
      {
        name: 'browser_screenshot',
        description: 'Capture an image of the current page',
        isMcp: false,
      },
    ],
    ['Bash', 'cua-driver_get_window_state'],
  )
  const search = async (query: string) => {
    const t = def.create('.', {} as never) as unknown as {
      execute: (input: { query: string }) => Promise<{
        data: { text: string; matches: Array<{ name: string }> }
      }>
    }
    return (await t.execute({ query })).data
  }

  it('reports every tool in a space-separated name list as loaded', async () => {
    const out = await search('cua-driver_click cua-driver_list_windows')

    expect(out.matches.map(m => m.name)).toEqual([
      'cua-driver_click',
      'cua-driver_list_windows',
    ])
    expect(out.text).toContain('Loaded 2 tool(s)')
  })

  it('treats a bare tool name as select, ignoring case', async () => {
    const out = await search('CUA-DRIVER_HOTKEY')

    expect(out.matches.map(m => m.name)).toEqual(['cua-driver_hotkey'])
    expect(out.text).toContain('Loaded 1 tool(s)')
  })

  it('answers select of a loaded tool as already loaded, not missing', async () => {
    const out = await search(
      'select:cua-driver_get_window_state,cua-driver_hotkey',
    )

    expect(out.matches.map(m => m.name)).toEqual(['cua-driver_hotkey'])
    expect(out.text).toContain(
      'Already loaded, call directly: cua-driver_get_window_state',
    )
    expect(out.text).not.toContain('Not found')
  })

  it('ranks keyword matches instead of requiring every word', async () => {
    const out = await search('double click mouse')

    expect(out.matches[0]!.name).toBe('cua-driver_double_click')
    expect(out.matches.map(m => m.name)).toContain('cua-driver_click')
  })

  it('matches an MCP server name as a whole name part', async () => {
    const out = await search('cua-driver')

    expect(out.matches).toHaveLength(5)
    expect(out.matches.every(m => m.name.startsWith('cua-driver_'))).toBe(true)
  })

  it('matches descriptions by whole word', async () => {
    const out = await search('image')

    expect(out.matches.map(m => m.name)).toEqual(['browser_screenshot'])
  })

  it('keeps only tools that contain every +required term', async () => {
    const out = await search('+web search')

    expect(out.matches.map(m => m.name)).toEqual(['WebSearch'])
  })

  it('reports no matches when nothing scores', async () => {
    const out = await search('spreadsheet')

    expect(out.matches).toEqual([])
    expect(out.text).toMatch(/^No matches/)
  })
})
