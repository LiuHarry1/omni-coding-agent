import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readTextRange } from '../utils/read/read-text-range.js'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bindStdioRuntime, StdioRuntimePort } from './stdio-runtime-port.js'
import { WorkerExecutionBackend } from './worker-execution-backend.js'
import type {
  RuntimeClientMessage,
  RuntimeServerMessage,
} from './runtime-protocol.js'

const describePosix = process.platform === 'win32' ? describe.skip : describe

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

function longLivedChildCommand(
  pidFile: string,
  terminationFile?: string,
): string {
  const script = [
    `const fs=require('node:fs')`,
    terminationFile
      ? `process.on('SIGTERM',()=>{fs.writeFileSync(${JSON.stringify(
          terminationFile,
        )},'terminated');process.exit(0)})`
      : '',
    // The parent can cancel as soon as it sees this file.
    `fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid))`,
    `setInterval(()=>{},1000)`,
  ]
    .filter(Boolean)
    .join(';')
  return `${shellQuote(process.execPath)} -e ${shellQuote(script)}`
}

async function waitFor(
  predicate: () => boolean,
  message: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(message)
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describePosix('real Worker process cancellation', () => {
  let dir: string
  let child: ChildProcess
  let port: StdioRuntimePort
  let backend: WorkerExecutionBackend

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-worker-cancel-'))
    // A controllable rg lets us distinguish aborting a live search from
    // merely discarding its eventual response. Bound its life on test failure.
    const rg = path.join(dir, 'rg')
    fs.writeFileSync(rg, '#!/bin/sh\necho $$ > rg.pid\nexec sleep 15\n', {
      mode: 0o755,
    })
    child = spawn(
      path.resolve('node_modules/.bin/tsx'),
      ['src/worker/entry.ts', '--stdio'],
      {
        cwd: path.resolve('.'),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, BUNDLED_RG_PATH: rg, RG_FALLBACK: 'force' },
      },
    )
    if (!child.stdin || !child.stdout) {
      throw new Error('Worker stdio was not created')
    }
    port = new StdioRuntimePort({
      workspace: { environmentId: 'local', cwd: dir },
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr ?? undefined,
      child,
    })
    await bindStdioRuntime(port, { environmentId: 'local', cwd: dir }, 10_000)
    backend = new WorkerExecutionBackend('local', port, 'local', dir)
  })

  afterEach(async () => {
    backend?.dispose()
    await port?.close().catch(() => {})
    if (child && child.exitCode == null && child.signalCode == null) {
      child.kill('SIGKILL')
    }
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('cancels grep in the same stdio chunk and forgets the settled request', async () => {
    const frames: RuntimeServerMessage[] = []
    const off = port.onMessage(msg => {
      if (msg.type === 'fs_op_result') frames.push(msg)
    })
    const request = { cwd: dir, target: dir, args: { pattern: 'needle' } }
    const cancel = { op: 'read_cancel', targetRequestId: 'search' } as const
    const batch: RuntimeClientMessage[] = [
      { type: 'fs_op', requestId: 'search', op: { op: 'grep', request } },
      { type: 'fs_op', requestId: 'cancel', op: cancel },
    ]
    child.stdin!.write(batch.map(msg => `${JSON.stringify(msg)}\n`).join(''))
    await waitFor(() => frames.length === 2, 'grep cancellation did not settle')
    expect(frames).toContainEqual(
      expect.objectContaining({
        requestId: 'cancel',
        ok: true,
        data: { acknowledged: true, found: true },
      }),
    )
    expect(frames).toContainEqual(
      expect.objectContaining({
        requestId: 'search',
        ok: false,
        error: expect.stringMatching(/abort/i),
      }),
    )
    expect(fs.existsSync(path.join(dir, 'rg.pid'))).toBe(false)

    port.send({ type: 'fs_op', requestId: 'again', op: cancel })
    await waitFor(
      () => frames.length === 3,
      'missing late cancel acknowledgment',
    )
    off()
    expect(frames[2]).toMatchObject({
      requestId: 'again',
      ok: true,
      data: { acknowledged: true, found: false },
    })
  }, 15_000)

  it('aborts an in-flight grep process without closing the Worker', async () => {
    const controller = new AbortController()
    const pidFile = path.join(dir, 'rg.pid')
    const search = backend
      .grep(
        { cwd: dir, target: dir, args: { pattern: 'needle' } },
        { signal: controller.signal },
      )
      .catch(error => error)
    await waitFor(
      () => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0,
      'worker did not start rg',
    )
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    controller.abort()
    await expect(search).resolves.toMatchObject({ name: 'AbortError' })
    await waitFor(() => !isProcessAlive(pid), 'rg survived cancellation')
    await expect(port.health()).resolves.toBe('ok')
  }, 15_000)

  it('reads only a 100-line window of a 100 MiB log and cancels a sibling scan', async () => {
    const file = path.join(dir, 'large.log')
    const line = 'x'.repeat(127)
    const block = (line + '\n').repeat(8192)
    const hash = createHash('sha256')
    for (let i = 0; i < 100; i++) {
      fs.appendFileSync(file, block)
      hash.update(block)
    }
    const range = { offset: 500_000, limit: 100, maxBytes: 16_384 }
    const controller = new AbortController()
    const frames: RuntimeServerMessage[] = []
    const off = port.onMessage(msg => {
      if (msg.type === 'fs_op_result') frames.push(msg)
    })
    const cancelled = backend.readTextRange(file, range, controller.signal)
    const remote = backend.readTextRange(file, range)
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
    const result = await remote
    off()
    expect(frames).toContainEqual(
      expect.objectContaining({
        ok: true,
        data: { acknowledged: true, found: true },
      }),
    )
    expect(frames).toContainEqual(
      expect.objectContaining({
        ok: false,
        error: expect.stringMatching(/abort/i),
      }),
    )
    expect(result).toEqual(await readTextRange(file, range))
    expect(result).toMatchObject({
      content: Array(100).fill(line).join('\n'),
      numLines: 100,
      startLine: 500_000,
      totalLines: 819_201,
      contentHash: hash.digest('base64url'),
    })
    expect(JSON.stringify(result).length).toBeLessThan(range.maxBytes)
    await expect(port.health()).resolves.toBe('ok')
  }, 20_000)

  it('kills a foreground command tree and acknowledges an already-finished target', async () => {
    const pidFile = path.join(dir, 'foreground.pid')
    const terminated = path.join(dir, 'foreground.terminated')
    const controller = new AbortController()
    const execution = backend.exec(longLivedChildCommand(pidFile, terminated), {
      cwd: dir,
      timeoutMs: 30_000,
      signal: controller.signal,
    })
    await waitFor(
      () => fs.existsSync(pidFile),
      'foreground grandchild did not start',
    )

    controller.abort()
    await expect(execution).resolves.toMatchObject({ interrupted: true })
    await waitFor(
      () => fs.existsSync(terminated),
      'foreground grandchild did not receive SIGTERM',
    )

    const requestId = 'cancel-after-settle'
    const acknowledged = new Promise<RuntimeServerMessage>(resolve => {
      const off = port.onMessage(message => {
        if (
          message.type === 'fs_op_result' &&
          message.requestId === requestId
        ) {
          off()
          resolve(message)
        }
      })
    })
    port.send({
      type: 'fs_op',
      requestId,
      op: { op: 'exec_cancel', targetRequestId: 'already-finished' },
    })
    await expect(acknowledged).resolves.toMatchObject({
      type: 'fs_op_result',
      ok: true,
      data: { acknowledged: true, found: false },
    })
  }, 15_000)

  it('kills the process tree when a foreground command times out', async () => {
    const pidFile = path.join(dir, 'timeout.pid')
    const terminated = path.join(dir, 'timeout.terminated')
    const execution = backend.exec(longLivedChildCommand(pidFile, terminated), {
      cwd: dir,
      // Must outlast Node startup on slow CI runners, or the child is killed
      // before it writes its pid file.
      timeoutMs: 3_000,
    })
    await waitFor(() => fs.existsSync(pidFile), 'timeout child did not start')

    await expect(execution).resolves.toMatchObject({
      timedOut: true,
      interrupted: true,
    })
    await waitFor(
      () => fs.existsSync(terminated),
      'timed-out grandchild did not receive SIGTERM',
    )
  }, 15_000)

  it('kills a background task process tree', async () => {
    const pidFile = path.join(dir, 'background.pid')
    await backend.execBgStart({
      taskId: 'background-tree',
      command: longLivedChildCommand(pidFile),
      cwd: dir,
      outputPath: path.join(dir, 'background.output'),
    })
    await waitFor(
      () => fs.existsSync(pidFile),
      'background grandchild did not start',
    )
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    expect(isProcessAlive(pid)).toBe(true)

    await backend.execBgKill('background-tree')
    await waitFor(
      () => !isProcessAlive(pid),
      'background grandchild survived task kill',
    )
  }, 15_000)

  it('kills registered foreground process trees when the Worker exits', async () => {
    const pidFile = path.join(dir, 'worker-exit.pid')
    const execution = backend.exec(longLivedChildCommand(pidFile), {
      cwd: dir,
      timeoutMs: 30_000,
    })
    const rejected = execution.catch(error => error)
    await waitFor(
      () => fs.existsSync(pidFile),
      'worker-exit grandchild did not start',
    )
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))

    child.kill('SIGTERM')
    await rejected
    await waitFor(
      () => !isProcessAlive(pid),
      'foreground grandchild survived Worker exit',
    )
  }, 15_000)
})
