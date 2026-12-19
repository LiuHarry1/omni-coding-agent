/**
 * Agent Worker — FS/shell/LSP for Control Plane via stdio NDJSON.
 *
 * Run: node dist/worker/{slug}-worker.cjs --stdio
 *   or: npx tsx src/worker/entry.ts --stdio
 */
import * as fs from 'fs'
import * as path from 'path'
import { createInterface } from 'readline'
import type {
  RuntimeClientMessage,
  RuntimeServerMessage,
  WorkerFsOp,
} from '../execution/runtime-protocol.js'
import { createWorkspaceFile } from '../execution/create-workspace-file.js'
import {
  configureLspHost,
  runLspOp,
  setLspEventSender,
  shutdownLspHost,
} from './lsp-host.js'
import type { LspServerConfig } from '../core/types.js'
import { runShellCommand, type ShellKind } from '../utils/shell/spawn-shell.js'
import {
  prepareShellSpawn,
  openShellOutputHandle,
  closeShellOutputHandle,
  spawnPreparedShell,
  cleanupCwdFile,
} from '../utils/shell/spawn-shell.js'
import { forceKillChild } from '../utils/platform.js'
import { type ChildProcess } from 'child_process'
import { runGrep, runRg } from './run-rg.js'
import { writeChecked } from '../utils/read/file-version.js'
import { readTextRange } from '../utils/read/read-text-range.js'
import {
  APP_SLUG,
  WORKER_BG_CWD_FILE_PREFIX,
  WORKER_CWD_FILE_PREFIX,
} from '../brand.js'

const WORKER_VERSION =
  process.env.WORKER_VERSION ?? process.env.npm_package_version ?? '1.0.0'

let boundCwd: string | null = null
let boundEnvId = 'local'
let shuttingDown = false

type BgEntry = {
  taskId: string
  child: ChildProcess
  done: boolean
  exitCode: number | null
  killed: boolean
}

type ForegroundEntry = {
  controller: AbortController
  child?: ChildProcess
}

const bgByTask = new Map<string, BgEntry>()
const foregroundByRequest = new Map<string, ForegroundEntry>()
const readsByRequest = new Map<string, AbortController>()

function killTrackedProcessGroups(): void {
  // A dropped stdio connection can bypass shutdown while grep is running.
  for (const controller of readsByRequest.values()) controller.abort()
  // Exit handlers cannot await timers. Kill every foreground process group
  // synchronously before this Worker disappears.
  for (const entry of foregroundByRequest.values()) {
    if (!entry.child) continue
    try {
      forceKillChild(entry.child)
    } catch {
      /* ignore */
    }
  }
  for (const e of bgByTask.values()) {
    if (!e.done) {
      try {
        forceKillChild(e.child)
      } catch {
        /* ignore */
      }
    }
  }
}

process.on('exit', killTrackedProcessGroups)
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    killTrackedProcessGroups()
    process.exit(signal === 'SIGTERM' ? 143 : 130)
  })
}

function send(msg: RuntimeServerMessage): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`)
}

setLspEventSender(send)

function logErr(msg: string): void {
  process.stderr.write(`[${APP_SLUG}-worker] ${msg}\n`)
}

function assertDirectEditPath(file: string): void {
  const real = fs.realpathSync(file)
  const relative = boundCwd && path.relative(boundCwd, real)
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    real !== path.resolve(file) ||
    !fs.statSync(real).isFile()
  )
    throw new Error(
      'Direct Edit requires a regular workspace file. Use Read first.',
    )
}

async function runFsOp(op: WorkerFsOp, requestId: string): Promise<unknown> {
  switch (op.op) {
    case 'readText':
      return fs.promises.readFile(op.path, 'utf-8')
    case 'readEditBase':
      assertDirectEditPath(op.path)
      return fs.readFileSync(op.path, 'utf8')
    case 'readTextRange':
    case 'grep': {
      const { signal } = readsByRequest.get(requestId)!
      try {
        signal.throwIfAborted()
        if (op.op === 'grep') return await runGrep(op.request, signal)
        return await readTextRange(op.path, op.range, signal)
      } finally {
        readsByRequest.delete(requestId)
      }
    }
    case 'read_cancel': {
      const controller = readsByRequest.get(op.targetRequestId)
      controller?.abort()
      return { acknowledged: true, found: controller != null }
    }
    case 'readBytes': {
      const stat = await fs.promises.stat(op.path)
      if (stat.isDirectory()) {
        throw new Error(`${op.path} is a directory, not a file`)
      }
      if (stat.size > op.maxBytes) {
        throw new Error(
          `File is too large to read (${stat.size} bytes; max ${op.maxBytes})`,
        )
      }
      const buf = await fs.promises.readFile(op.path)
      return { base64: buf.toString('base64') }
    }
    case 'createWorkspaceFile': {
      if (!boundCwd) throw new Error('No project bound to the worker.')
      await createWorkspaceFile(
        boundCwd,
        op.path,
        op.base64 === null ? null : Buffer.from(op.base64, 'base64'),
      )
      return null
    }
    case 'writeTextChecked': {
      if (op.directEdit) assertDirectEditPath(op.path)
      if (op.expectedHash === null) {
        await fs.promises.mkdir(path.dirname(op.path), { recursive: true })
      }
      writeChecked(op.path, op.content, op.expectedHash)
      return null
    }
    case 'writeText': {
      await fs.promises.mkdir(path.dirname(op.path), { recursive: true })
      await fs.promises.writeFile(op.path, op.content, 'utf-8')
      return null
    }
    case 'mkdirp': {
      await fs.promises.mkdir(op.path, { recursive: true })
      return null
    }
    case 'exists': {
      try {
        await fs.promises.access(op.path)
        return true
      } catch {
        return false
      }
    }
    case 'isDirectory': {
      try {
        return (await fs.promises.stat(op.path)).isDirectory()
      } catch {
        return false
      }
    }
    case 'exec': {
      const shell = (op.shell ?? 'bash') as ShellKind
      logErr(
        `exec shell=${shell} cwd=${op.cwd} cmd=${JSON.stringify(op.command.slice(0, 120))}`,
      )
      const entry: ForegroundEntry = {
        controller: new AbortController(),
      }
      foregroundByRequest.set(requestId, entry)
      try {
        return await runShellCommand({
          shell,
          command: op.command,
          cwd: op.cwd,
          timeoutMs: op.timeoutMs ?? 120_000,
          abortSignal: entry.controller.signal,
          onSpawn: child => {
            entry.child = child
          },
          cwdFilePrefix: WORKER_CWD_FILE_PREFIX,
        })
      } finally {
        foregroundByRequest.delete(requestId)
      }
    }
    case 'exec_cancel': {
      const entry = foregroundByRequest.get(op.targetRequestId)
      entry?.controller.abort('control-plane-cancel')
      return { acknowledged: true, found: entry != null }
    }
    case 'exec_bg_start': {
      await fs.promises.mkdir(path.dirname(op.outputPath), { recursive: true })
      // Truncate/create; openShellOutputHandle uses 'w' on Windows (MSYS-safe).
      const prepared = prepareShellSpawn({
        shell: (op.shell ?? 'bash') as ShellKind,
        userCommand: op.command,
        cwdFilePrefix: WORKER_BG_CWD_FILE_PREFIX,
      })
      const outputHandle = await openShellOutputHandle(op.outputPath)
      let child: ChildProcess
      try {
        child = spawnPreparedShell({
          prepared,
          cwd: op.cwd,
          outputFd: outputHandle.fd,
        })
      } catch (err) {
        await closeShellOutputHandle(outputHandle)
        cleanupCwdFile(prepared.cwdFileNative)
        throw err
      }
      // Parent closes its copy — child has a dup.
      await closeShellOutputHandle(outputHandle)
      child.stdin?.end()

      const entry: BgEntry = {
        taskId: op.taskId,
        child,
        done: false,
        exitCode: null,
        killed: false,
      }
      child.on('close', code => {
        entry.done = true
        entry.exitCode = code
        cleanupCwdFile(prepared.cwdFileNative)
      })
      child.on('error', () => {
        entry.done = true
        entry.exitCode = 1
        cleanupCwdFile(prepared.cwdFileNative)
      })
      bgByTask.set(op.taskId, entry)
      const pid = child.pid
      if (pid == null) {
        cleanupCwdFile(prepared.cwdFileNative)
        throw new Error('Failed to spawn background process')
      }
      return { pid }
    }
    case 'exec_bg_poll': {
      const e = bgByTask.get(op.taskId)
      if (!e) {
        return {
          done: true,
          exitCode: null,
          killed: false,
          unknown: true,
        }
      }
      return {
        done: e.done,
        exitCode: e.exitCode,
        killed: e.killed,
      }
    }
    case 'exec_bg_kill': {
      const e = bgByTask.get(op.taskId)
      if (e && !e.done) {
        e.killed = true
        forceKillChild(e.child)
      }
      return { ok: true }
    }
    case 'rg':
      return runRg({
        args: op.args,
        target: op.target,
        timeoutMs: op.timeoutMs,
      })
    default: {
      const _exhaustive: never = op
      throw new Error(`Unknown op: ${JSON.stringify(_exhaustive)}`)
    }
  }
}

async function handle(msg: RuntimeClientMessage): Promise<void> {
  switch (msg.type) {
    case 'bind': {
      boundEnvId = msg.workspace.environmentId
      try {
        boundCwd = await fs.promises.realpath(msg.workspace.cwd)
      } catch {
        boundCwd = path.resolve(msg.workspace.cwd)
      }
      try {
        process.chdir(boundCwd)
      } catch (err) {
        send({
          type: 'error',
          message: `Cannot chdir to ${boundCwd}: ${err instanceof Error ? err.message : err}`,
        })
        return
      }
      if (msg.lspServers) {
        configureLspHost(
          boundCwd,
          msg.lspServers as Record<string, LspServerConfig>,
        )
        logErr(
          `lsp configured: ${Object.keys(msg.lspServers).join(', ') || '(none)'}`,
        )
      }
      send({
        type: 'ready',
        workspace: { environmentId: boundEnvId, cwd: boundCwd },
        workerVersion: WORKER_VERSION,
      })
      return
    }
    case 'fs_op': {
      try {
        const data = await runFsOp(msg.op, msg.requestId)
        send({ type: 'fs_op_result', requestId: msg.requestId, ok: true, data })
      } catch (err) {
        send({
          type: 'fs_op_result',
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }
    case 'lsp_op': {
      try {
        const data = await runLspOp(msg.op)
        send({
          type: 'lsp_op_result',
          requestId: msg.requestId,
          ok: true,
          data,
        })
      } catch (err) {
        send({
          type: 'lsp_op_result',
          requestId: msg.requestId,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      }
      return
    }
    case 'ping':
      send({ type: 'pong', id: msg.id })
      return
    case 'shutdown':
      shuttingDown = true
      await shutdownLspHost().catch(() => {})
      process.exit(0)
      return
    case 'interrupt':
      logErr(`interrupt ${msg.runId} (no-op in worker v1)`)
      return
    case 'control_response':
      return
    default:
      send({
        type: 'error',
        message: `Unknown message: ${(msg as { type: string }).type}`,
      })
  }
}

const inFlight = new Set<Promise<void>>()
let controlQueue: Promise<void> = Promise.resolve()

function sendDispatchError(error: unknown): void {
  send({
    type: 'error',
    message: error instanceof Error ? error.message : String(error),
  })
}

function trackRequest(task: Promise<void>): void {
  const tracked = task.catch(sendDispatchError)
  inFlight.add(tracked)
  void tracked.finally(() => inFlight.delete(tracked))
}

/**
 * Bind/shutdown are protocol barriers. Ordinary FS/LSP requests after a
 * barrier wait for it, while requests within one binding may run concurrently.
 * Cancellation bypasses barriers so it can settle in-flight work.
 */
function dispatch(msg: RuntimeClientMessage): void {
  if (
    msg.type === 'fs_op' &&
    (msg.op.op === 'readTextRange' || msg.op.op === 'grep')
  ) {
    // The cancel frame may arrive in the same chunk, before controlQueue runs.
    readsByRequest.set(msg.requestId, new AbortController())
  }
  if (
    msg.type === 'fs_op' &&
    (msg.op.op === 'exec_cancel' || msg.op.op === 'read_cancel')
  ) {
    trackRequest(handle(msg))
    return
  }
  if (msg.type === 'interrupt' || msg.type === 'control_response') {
    trackRequest(handle(msg))
    return
  }
  if (msg.type === 'bind' || msg.type === 'shutdown') {
    if (msg.type === 'shutdown') {
      shuttingDown = true
      for (const controller of readsByRequest.values()) controller.abort()
      for (const entry of foregroundByRequest.values()) {
        entry.controller.abort('worker-shutdown')
      }
    }
    const beforeBarrier = [...inFlight]
    controlQueue = controlQueue
      .then(() => Promise.allSettled(beforeBarrier))
      .then(() => handle(msg))
      .catch(sendDispatchError)
    return
  }
  trackRequest(controlQueue.then(() => handle(msg)))
}

/**
 * stdout carries only NDJSON protocol frames. Shared modules (LSP, tools)
 * log with console.log; one such line would break the Control Plane parser
 * and drop the channel, so all console output goes to stderr.
 */
function routeConsoleToStderr(): void {
  const toStderr = (...args: unknown[]) => console.error(...args)
  console.log = toStderr
  console.info = toStderr
  console.debug = toStderr
}

export function runWorkerStdio(): void {
  routeConsoleToStderr()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', line => {
    if (shuttingDown) return
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: RuntimeClientMessage
    try {
      msg = JSON.parse(trimmed) as RuntimeClientMessage
    } catch {
      send({ type: 'error', message: `Invalid JSON: ${trimmed.slice(0, 120)}` })
      return
    }
    dispatch(msg)
  })
  rl.on('close', () => {
    if (!shuttingDown) process.exit(0)
  })

  logErr(
    `started version=${WORKER_VERSION} pid=${process.pid} agentRoot=${process.env.AGENT_ROOT || '(default)'}`,
  )
}
