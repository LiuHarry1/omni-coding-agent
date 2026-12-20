import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import type { ExecutionBackend } from '../../execution/execution-backend.js'
import { getAppDirName } from '../../utils/app-dir.js'
import { runWithRequestScope } from '../../utils/workspace/request-scope.js'
import { definition, type GrepOutput } from './GrepTool.js'

const previousAuth = process.env.AUTH_ENABLED
const cleanup: string[] = []

afterEach(() => {
  if (previousAuth === undefined) delete process.env.AUTH_ENABLED
  else process.env.AUTH_ENABLED = previousAuth
  for (const dir of cleanup.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe('Grep tool contract', () => {
  async function search(args: Record<string, unknown>) {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-grep-'))
    cleanup.push(cwd)
    fs.writeFileSync(path.join(cwd, 'sample.txt'), 'hit hit\r\n'.repeat(12))
    const tool = definition.create(cwd, {
      eventBus: new EventBus(),
      wire: noopWireEmitter,
    })
    const result = (await tool.execute!(
      { pattern: 'hit', path: 'sample.txt', ...args } as never,
      { toolCallId: 't', messages: [] },
    )) as { data: GrepOutput } | string
    if (typeof result === 'string') return result
    return definition.mapToolResultToToolResultBlockParam!(result.data, 't')
      .content
  }

  it('counts matching lines in a single file even with repeated hits', async () => {
    expect(await search({ output_mode: 'count' })).toContain(
      'sample.txt:12\n\nFound 12 total occurrences across 1 file.',
    )
  })

  it('warns the model before partial hits and never reports an incomplete scan as no matches', () => {
    const map = (data: Partial<GrepOutput>) =>
      definition.mapToolResultToToolResultBlockParam!(
        {
          mode: 'content',
          files: [],
          filenames: [],
          numFiles: 0,
          incomplete: true,
          ...data,
        },
        't',
      ).content
    expect(map({ timedOut: true, numLines: 1, content: 'first hit' })).toMatch(
      /^\[Search timed out.*incomplete.*\]\n\nfirst hit$/,
    )
    const empty = map({ content: 'No matches found' })
    expect(empty).toContain('incomplete')
    expect(empty).not.toMatch(/No matches found|timed out/)
  })

  it('reports invalid regexes instead of an empty result', async () => {
    expect(await search({ pattern: '[' })).toMatch(/^Error: .*regex/i)
  })

  it.each(['content', 'count', 'files_with_matches'])(
    'distinguishes an empty page in %s',
    async output_mode => {
      expect(await search({ output_mode, offset: 500 })).toContain(
        'No entries at this offset',
      )
    },
  )

  it.each([{ offset: -1 }, { head_limit: 0.5 }])(
    'rejects invalid pagination %j',
    async args => {
      expect(await search(args)).toMatch(/^Error:/)
    },
  )
})

function cloudExecution(calls: { rg: number }): ExecutionBackend {
  return {
    kind: 'worker',
    environmentId: 'cloud:abc',
    resolve: (cwd: string, requested: string) =>
      requested.startsWith('/') ? requested : `${cwd}/${requested}`,
    assertInWorkspace: (cwd: string, abs: string) => {
      if (!abs.startsWith(cwd)) {
        throw new Error(`Refused: "${abs}" is outside the workspace "${cwd}".`)
      }
    },
    grep: async () => {
      calls.rg += 1
      throw new Error('Unexpected Grep RPC for an agent-host path')
    },
  } as unknown as ExecutionBackend
}

async function runGrep(
  home: string,
  execution: ExecutionBackend,
  args: Record<string, unknown>,
): Promise<unknown> {
  process.env.AUTH_ENABLED = 'true'
  const tool = definition.create('/workspace/repo', {
    eventBus: new EventBus(),
    wire: noopWireEmitter,
    execution,
  })
  const execute = tool.execute
  if (!execute) throw new Error('Grep has no execute')
  return runWithRequestScope({ agentHome: home, cwd: '/workspace/repo' }, () =>
    execute(args as never, { toolCallId: 'toolu_grep', messages: [] }),
  )
}

describe('Grep of host tool-results from a cloud workspace', () => {
  it('searches the agent-host spill file instead of the container', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-grep-spill-'))
    cleanup.push(home)
    const filePath = path.join(
      home,
      getAppDirName(),
      'projects',
      'cloud-workspace',
      'session',
      'tool-results',
      'toolu_test.txt',
    )
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(
      filePath,
      'intro\nRecipe state UNDEFINED after abort\noutro\n',
      'utf8',
    )

    const calls = { rg: 0 }
    const result = await runGrep(home, cloudExecution(calls), {
      pattern: 'UNDEFINED',
      path: filePath,
      output_mode: 'content',
    })

    expect(calls.rg).toBe(0)
    const text = JSON.stringify(result)
    expect(text).toContain('Recipe state UNDEFINED after abort')
    expect(text).toContain('toolu_test.txt')
  })

  it('reports host matches by absolute path when searching the spill dir', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-grep-dir-'))
    cleanup.push(home)
    const dir = path.join(
      home,
      getAppDirName(),
      'projects',
      'cloud-workspace',
      'session',
      'tool-results',
    )
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, 'toolu_test.txt')
    fs.writeFileSync(filePath, 'Recipe state UNDEFINED\n', 'utf8')

    const calls = { rg: 0 }
    const result = await runGrep(home, cloudExecution(calls), {
      pattern: 'UNDEFINED',
      path: dir,
    })

    expect(calls.rg).toBe(0)
    expect(JSON.stringify(result)).toContain(filePath.replaceAll('\\', '/'))
  })

  it('still refuses host paths outside the workspace and harness dirs', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'baize-grep-deny-'))
    cleanup.push(home)

    const calls = { rg: 0 }
    const result = await runGrep(home, cloudExecution(calls), {
      pattern: 'root',
      path: '/etc',
    })

    expect(calls.rg).toBe(0)
    expect(String(result)).toMatch(/outside the workspace/)
  })
})
