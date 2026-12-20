/**
 * Smoke: Grep execute → executeOneTool → wire carries tool_use_result.
 * Run: npx tsx src/tests/test-grep-wire.ts
 */
import assert from 'node:assert/strict'
import { asSchema } from 'ai'
import { definition as grepDef } from '../tools/GrepTool/GrepTool.js'
import '../tools.js'
import { defaultRegistry } from '../core/tool-registry.js'
import { executeOneTool } from '../services/tools/tool_execution.js'
import type { WireEmitter } from '../core/wire-emitter.js'

const def = defaultRegistry.get('Grep')
assert.ok(def?.mapToolResultToToolResultBlockParam, 'Grep mapper registered')

const cwd = process.cwd()
const tools = {
  Grep: grepDef.create(cwd, {
    wire: {
      toolResult() {},
      processOutput() {},
    },
  } as never),
}

const emitted: Array<Record<string, unknown>> = []
const wire = {
  toolResult(m: Record<string, unknown>) {
    emitted.push(m)
  },
  processOutput() {},
} as unknown as WireEmitter

const result = await executeOneTool(
  {
    toolCallId: 't1',
    toolName: 'Grep',
    input: {
      pattern: 'toolUseResult',
      glob: '**/GrepCard.jsx',
      output_mode: 'files_with_matches',
    },
  },
  tools,
  wire,
)

assert.ok(result?.toolUseResult, 'executed toolUseResult set')
assert.ok(emitted[0]?.tool_use_result, 'wire tool_use_result set')
const tur = emitted[0]!.tool_use_result as { mode?: string; files?: unknown[] }
assert.equal(tur.mode, 'files_with_matches')
assert.ok(Array.isArray(tur.files))
const schema = await asSchema(tools.Grep.inputSchema).jsonSchema
assert.equal((schema.properties?.['-o'] as { type: string }).type, 'boolean')
assert.match(tools.Grep.description ?? '', /Rust regex/)

const fragments = await executeOneTool(
  {
    toolCallId: 't2',
    toolName: 'Grep',
    input: {
      path: 'src/tests/test-grep-wire.ts',
      pattern: 'wire-fixture-[0-9]',
      output_mode: 'content',
      '-o': true,
      '-n': false,
      head_limit: 1,
    },
  },
  tools,
  wire,
)
// The only two hits for this fixture: wire-fixture-1 wire-fixture-2
assert.match(fragments.result, /^wire-fixture-[1]\n\n\[Showing results/)
assert.doesNotMatch(fragments.result, /submatches|lineNo|wire-fixture-[2]/)
const page = emitted[1]?.tool_use_result as {
  totalLines: number
  rows: { text: string }[]
}
assert.equal(page.totalLines, 2)
assert.deepEqual(
  page.rows.map(row => row.text),
  ['wire-fixture-' + '1'],
)

const invalid = await executeOneTool(
  { toolCallId: 't3', toolName: 'Grep', input: { pattern: '[' } },
  tools,
  wire,
)
assert.equal(invalid.isError, true)
assert.equal(emitted[2]?.is_error, true)
assert.equal(invalid.toolUseResult, undefined)
console.log('ok grep wire tool_use_result', {
  files: tur.files?.length,
  resultPreview: String(result?.result).slice(0, 80),
})
