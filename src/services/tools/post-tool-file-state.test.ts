import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import {
  combineHookRunners,
  createHookRunner,
  type HookRunner,
} from '../../core/hooks/hooks.js'
import { instantiateTool } from '../../core/tool-definition.js'
import type { ToolContext } from '../../core/types.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import { definition as edit } from '../../tools/FileEditTool/FileEditTool.js'
import { definition as read } from '../../tools/FileReadTool/FileReadTool.js'
import { definition as write } from '../../tools/FileWriteTool/FileWriteTool.js'
import { allowAllTools } from '../../utils/permissions/can-use-tool.js'
import { contentHash } from '../../utils/read/file-version.js'
import {
  recordWriteInState,
  toolFileState,
} from '../../utils/read/read-file-state.js'
import { StreamingToolExecutor } from './StreamingToolExecutor.js'

let dir: string
let file: string
const file_path = 'config.ts'
const raw = 'const port=3000\nconst timeout=5\n'
const formatted = 'const port = 3000;\nconst timeout = 5;\n'
const change = { old_string: 'timeout = 5', new_string: 'timeout = 10' }
const prettier = `"${process.execPath}" "${resolve('node_modules/prettier/bin/prettier.cjs')}" --no-config --end-of-line lf --write config.ts`

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'post-tool-file-')))
  file = join(dir, file_path)
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

function hook(matcher: string, command: string) {
  return createHookRunner({
    cwd: dir,
    sessionId: 'test',
    hooks: {
      PostToolUse: [{ matcher, hooks: [{ type: 'command', command }] }],
    },
  })
}

function agent(hooks?: HookRunner) {
  const context: ToolContext = {
    eventBus: new EventBus(),
    wire: noopWireEmitter,
  }
  const definitions = [read, write, edit]
  const tools = Object.fromEntries(
    definitions.map(def => [def.name, instantiateTool(def, dir, context)]),
  )
  const executor = new StreamingToolExecutor(allowAllTools, {
    hooks,
    tools,
    wire: context.wire,
    getDefinition: name => definitions.find(def => def.name === name),
    concurrencyPolicy: () => false,
    abortController: new AbortController(),
  })
  let id = 0
  async function call(toolName: string, args = {}) {
    executor.addTool({
      toolName,
      toolCallId: String(++id),
      input: { file_path, ...args },
    })
    const results = []
    for await (const result of executor.getRemainingResults())
      results.push(result)
    expect(results).toHaveLength(1)
    expect(results[0]).not.toHaveProperty('afterPostToolUse')
    return results[0]!
  }
  return { call, state: toolFileState(context) }
}

it('runs real Prettier after Write and Edit, then edits the formatted text without Read', async () => {
  const a = agent(hook('Edit|Write', prettier))
  const first = await a.call('Write', { content: raw })
  expect(first.followUpMessages).toMatchObject([
    {
      attachment: {
        type: 'hook_additional_context',
        hookName: 'PostToolUse:Write',
        content: [expect.stringContaining(file_path)],
      },
    },
  ])
  expect(a.state.get(file)).toMatchObject({
    content: formatted,
    contentHash: contentHash(formatted),
  })
  const second = await a.call('Edit', {
    old_string: 'port = 3000;',
    new_string: 'port=8080',
  })
  expect(second.followUpMessages).toMatchObject([
    { attachment: { hookName: 'PostToolUse:Edit' } },
  ])
  const third = await a.call('Edit', change)
  expect(third.isError).toBeFalsy()
  expect(third.followUpMessages).toBeUndefined()
  expect(fs.readFileSync(file, 'utf8')).toBe(
    'const port = 8080;\nconst timeout = 10;\n',
  )
}, 15000)

it('requires only Read → Edit → Edit, but rejects a subsequent external change', async () => {
  fs.writeFileSync(file, formatted)
  const a = agent(hook('Edit', prettier))
  expect((await a.call('Read')).isError).toBeFalsy()
  const editPort = await a.call('Edit', {
    old_string: 'port = 3000;',
    new_string: 'port=8080',
  })
  expect(editPort.followUpMessages).toHaveLength(1)
  expect((await a.call('Edit', change)).isError).toBeFalsy()
  expect(fs.readFileSync(file, 'utf8')).toBe(
    'const port = 8080;\nconst timeout = 10;\n',
  )

  fs.appendFileSync(file, '// external\n')
  const later = new Date(Date.now() + 5000)
  fs.utimesSync(file, later, later)
  const next = await a.call('Edit', { old_string: '8080', new_string: '9090' })
  expect(next.result).toContain('File changed')
  expect(fs.readFileSync(file, 'utf8')).toContain('8080')
}, 15000)

it('does not refresh for an unmatched PostToolUse command', async () => {
  const hooks = hook('Bash', 'unused')
  const a = agent({
    ...hooks,
    async postToolUse(args, signal) {
      const result = await hooks.postToolUse(args, signal)
      fs.writeFileSync(file, formatted)
      return result
    },
  })
  const result = await a.call('Write', { content: raw })
  expect(result.followUpMessages).toBeUndefined()
  expect(a.state.get(file)?.content).toBe(raw)
})

it('preserves hook feedback and requires Read before an unseen rewrite can be overwritten', async () => {
  fs.writeFileSync(
    join(dir, 'rewrite.cjs'),
    `
    require('node:fs').writeFileSync('config.ts', ${JSON.stringify(formatted)})
    console.log(JSON.stringify({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:'formatter ran'}}))
  `,
  )
  const a = agent(
    combineHookRunners(
      hook('Bash', 'unused'),
      hook('Write', `"${process.execPath}" rewrite.cjs`),
    ),
  )
  const result = await a.call('Write', { content: raw })
  expect(result.followUpMessages).toMatchObject([
    {
      attachment: {
        content: ['formatter ran', expect.stringContaining('PostToolUse')],
      },
    },
  ])
  expect((await a.call('Write', { content: raw })).isError).toBe(true)
  expect((await a.call('Read', { offset: 2, limit: 1 })).result).toContain(
    'timeout = 5',
  )
  expect((await a.call('Edit', change)).isError).toBeFalsy()
  expect((await a.call('Write', { content: raw })).isError).toBe(true)
  expect((await a.call('Read')).result).toContain('timeout = 10')
  expect((await a.call('Write', { content: formatted })).isError).toBeFalsy()
})

it('does not trust a failed hook or let a later external change bypass Edit', async () => {
  fs.writeFileSync(
    join(dir, 'fail.cjs'),
    `
    const fs = require('node:fs')
    fs.writeFileSync('config.ts', ${JSON.stringify(formatted)})
    fs.utimesSync('config.ts', Date.now()/1000+5, Date.now()/1000+5)
    process.exitCode = 2
  `,
  )
  const a = agent(hook('Write', `"${process.execPath}" fail.cjs`))
  const result = await a.call('Write', { content: raw })
  expect(result.isError).toBeFalsy()
  expect(result.followUpMessages).toMatchObject([
    { attachment: { type: 'hook_blocking_error' } },
  ])
  expect(a.state.get(file)?.content).toBe(raw)
  expect((await a.call('Edit', change)).result).toContain('File changed')
  expect(fs.readFileSync(file, 'utf8')).toBe(formatted)
})

it('refreshes touches silently, handles same-ms formatters and ignores superseded snapshots', () => {
  const state = new Map()
  fs.writeFileSync(file, raw)
  const refresh = recordWriteInState(state, file, raw)!
  fs.utimesSync(file, 1700000000, 1700000000)
  expect(refresh()).toBeUndefined()
  expect(state.get(file).timestamp).toBe(1700000000000)
  const again = recordWriteInState(state, file, raw)!
  fs.writeFileSync(file, formatted)
  fs.utimesSync(file, 1700000000, 1700000000)
  expect(again()).toContain('PostToolUse')
  const pending = recordWriteInState(state, file, formatted)!
  const replacement = { content: 'range', offset: 2, limit: 1, timestamp: 3 }
  state.set(file, replacement)
  expect(pending()).toBeUndefined()
  expect(state.get(file)).toBe(replacement)
  expect(recordWriteInState(state, file, raw, 'ssh:remote')).toBeUndefined()
})

it('keeps an already completed tool successful when the hook removes its file', async () => {
  const a = agent(
    hook(
      'Write',
      `"${process.execPath}" -e "require('fs').unlinkSync('config.ts')"`,
    ),
  )
  const result = await a.call('Write', { content: raw })
  expect(result.isError).toBeFalsy()
  expect(result.followUpMessages).toBeUndefined()
  expect(fs.existsSync(file)).toBe(false)
  expect((await a.call('Write', { content: raw })).result).toContain('deleted')
})
