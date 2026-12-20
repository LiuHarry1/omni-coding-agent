import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { EventBus } from '../../core/event-bus.js'
import { noopWireEmitter } from '../../core/wire-emitter.js'
import {
  bindStdioRuntime,
  StdioRuntimePort,
} from '../../execution/stdio-runtime-port.js'
import { WorkerExecutionBackend } from '../../execution/worker-execution-backend.js'
import type { GrepArgs } from '../../utils/grep/types.js'
import { resolveRgCommand } from '../../utils/resolve-rg-command.js'
import { definition, type GrepOutput } from './GrepTool.js'

const hasRg = spawnSync(resolveRgCommand(), ['--version']).status === 0
const first = process.platform === 'win32' ? 'a-b.ts' : 'a:b.ts'

describe.each(['native', 'worker', 'fallback'])('Grep through %s', mode => {
  const suite = mode === 'fallback' || hasRg ? describe : describe.skip
  suite('shared search contract', () => {
    let cwd: string
    let execution: WorkerExecutionBackend | undefined
    let port: StdioRuntimePort | undefined
    let lastFrame = ''

    beforeAll(async () => {
      vi.stubEnv('RG_FALLBACK', mode === 'fallback' ? 'force' : 'off')
      cwd = mkdtempSync(join(tmpdir(), 'baize-grep-contract-'))
      const samples = {
        [first]: 'ab3\r\n',
        'b.tsx': 'ab1 ab2\r\nab3\r\nab4\r\n' + '汉'.repeat(170),
        'c.js': 'ab5\n',
        'd.md': '汉字甲\r\n乙 汉字甲\r\n乙\n',
        'huge.json': `{"padding":"${'x'.repeat(120_000)}","users":[{"name":"Casey"},{"name":"Alice"}]}`,
        'space.txt': '   \n-flag\n',
        'many.txt': 'item\n'.repeat(252),
      }
      for (const [file, text] of Object.entries(samples)) {
        writeFileSync(join(cwd, file), text)
        utimesSync(join(cwd, file), 1000, file === 'c.js' ? 2000 : 1000)
      }
      if (mode !== 'worker') return
      const child = spawn(process.execPath, [
        '--import',
        'tsx',
        'src/worker/entry.ts',
        '--stdio',
      ])
      const workspace = { environmentId: 'ssh-fixture', cwd }
      port = new StdioRuntimePort({
        workspace,
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        child,
      })
      await bindStdioRuntime(port, workspace, 10_000)
      port.onMessage(msg => {
        if (msg.type === 'fs_op_result') lastFrame = JSON.stringify(msg)
      })
      execution = new WorkerExecutionBackend(
        workspace.environmentId,
        port,
        'local',
        cwd,
      )
    }, 15_000)

    afterAll(async () => {
      execution?.dispose()
      await port?.close()
      vi.unstubAllEnvs()
      if (cwd) rmSync(cwd, { recursive: true, force: true })
    })

    async function search(args: Partial<GrepArgs>): Promise<GrepOutput> {
      const tool = definition.create(cwd, {
        execution,
        wire: noopWireEmitter,
        eventBus: new EventBus(),
      })
      const result = (await tool.execute!(
        {
          pattern: 'ab\\d',
          output_mode: 'content',
          ...args,
        } as never,
        { messages: [], toolCallId: 't' },
      )) as { data: GrepOutput } | string
      if (typeof result === 'string') throw new Error(result)
      return result.data
    }

    it('extracts and pages only the matching fragments of a 120K line', async () => {
      const args = {
        path: 'huge.json',
        pattern: '"name":"[^"]{1,20}"',
        '-o': true,
        '-n': false,
      }
      expect(await search(args)).toMatchObject({
        content: '"name":"Casey"\n"name":"Alice"',
        totalLines: 2,
        numMatches: 2,
      })
      const page = await search({ ...args, offset: 1, head_limit: 1 })
      expect(page.rows).toEqual([
        { path: 'huge.json', lineNo: 1, kind: 'match', text: '"name":"Alice"' },
      ])
      if (port) {
        expect(lastFrame).toContain('Alice')
        expect(lastFrame).not.toContain('Casey')
        expect(lastFrame).not.toContain('padding')
        expect(lastFrame.length).toBeLessThan(1500)
      }
      expect((await search({ ...args, '-o': false })).content).toBe(
        '[Omitted long matching line]',
      )
    })

    it('preserves UTF-8 submatch line numbers, CRLF, whitespace and leading dashes', async () => {
      const multi = await search({
        pattern: '甲\\r?\\n乙',
        multiline: true,
        '-o': true,
      })
      expect(multi.content).toBe('d.md:1:甲\nd.md:2:乙\nd.md:2:甲\nd.md:3:乙')
      expect(
        (
          await search({
            path: 'space.txt',
            pattern: ' +',
            '-n': false,
            '-o': true,
          })
        ).content,
      ).toBe('   ')
      expect((await search({ pattern: '-FLAG', '-i': true })).content).toBe(
        'space.txt:2:-flag',
      )
    })

    it('applies brace globs, context priority and byte limits', async () => {
      expect(
        (await search({ glob: '*.{ts,tsx},*.js', pattern: 'ab\\d$' }))
          .totalLines,
      ).toBe(5)
      expect(
        (
          await search({
            pattern: 'ab3',
            context: 1,
            '-C': 3,
            '-B': 0,
            '-o': true,
          })
        ).content,
      ).toBe(`${first}:1:ab3\n--\nb.tsx-1-ab1 ab2\nb.tsx:2:ab3\nb.tsx-3-ab4`)
      expect((await search({ pattern: 'ab4', '-A': 1 })).content).toBe(
        'b.tsx:3:ab4\nb.tsx-4-[Omitted long context line]',
      )
    })

    it('sorts before paging and retains whole count totals', async () => {
      const page = await search({ '-o': true, head_limit: 2, offset: 1 })
      expect(page).toMatchObject({
        content: 'b.tsx:1:ab1\nb.tsx:1:ab2',
        totalLines: 6,
        numLines: 2,
        totalFiles: 3,
      })
      expect(
        await search({
          output_mode: 'count',
          '-o': true,
          head_limit: 1,
          offset: 1,
        }),
      ).toMatchObject({
        content: 'b.tsx:3',
        numMatches: 5,
        numFiles: 3,
        totalFiles: 3,
        filenames: ['b.tsx'],
      })
      expect(
        await search({ output_mode: 'files_with_matches', '-o': true }),
      ).toMatchObject({
        filenames: ['c.js', first, 'b.tsx'],
        files: [{ matchCount: 1 }, { matchCount: 1 }, { matchCount: 3 }],
      })
      expect(
        await search({
          output_mode: 'count',
          pattern: 'ab\\d.?',
          multiline: true,
        }),
      ).toMatchObject({ numMatches: 6, numFiles: 3 })
    })

    it('defaults to 250 entries, accepts unlimited, distinguishes empty and out-of-range', async () => {
      const args = { pattern: 'item' }
      expect(await search(args)).toMatchObject({
        numLines: 250,
        totalLines: 252,
        appliedLimit: 250,
      })
      expect((await search({ ...args, head_limit: 0 })).numLines).toBe(252)
      expect((await search({ ...args, offset: 500 })).content).toBe(
        'No entries at this offset',
      )
      expect((await search({ pattern: 'absent', offset: 500 })).content).toBe(
        'No matches found',
      )
    })

    it('reports invalid patterns, types, globs and paths', async () => {
      await expect(search({ pattern: '[' })).rejects.toThrow(/regex/i)
      await expect(search({ pattern: '(a)\\1' })).rejects.toThrow(
        /backreference/i,
      )
      await expect(search({ glob: '[' })).rejects.toThrow(/glob/i)
      await expect(search({ type: 'badtype' })).rejects.toThrow(/type/i)
      await expect(search({ path: 'missing' })).rejects.toThrow(/missing/)
    })
  })
})
