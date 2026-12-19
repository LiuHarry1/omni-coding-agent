/**
 * Task output on disk (simplified: no O_NOFOLLOW / symlink init).
 */
import {
  mkdirSync,
  appendFileSync,
  existsSync,
  readFileSync,
  statSync,
} from 'fs'
import { join } from 'path'
import { getSessionDataDir } from '../../session/paths.js'

export const MAX_TASK_OUTPUT_BYTES = 5 * 1024 * 1024 * 1024
export const MAX_TASK_OUTPUT_BYTES_DISPLAY = '5GB'

let _sessionId: string | undefined
let _taskOutputDir: string | undefined

/** Bind session before minting task output paths (chat turn / spawn). */
export function setTaskSessionId(sessionId: string | undefined): void {
  if (_sessionId === sessionId) return
  _sessionId = sessionId
  _taskOutputDir = undefined
}

export function getTaskSessionId(): string {
  return _sessionId ?? 'default'
}

export function getTaskOutputDir(): string {
  if (_taskOutputDir === undefined) {
    _taskOutputDir = join(getSessionDataDir(getTaskSessionId()), 'tasks')
  }
  return _taskOutputDir
}

/** Test helper — clears the memoized dir. */
export function _resetTaskOutputDirForTest(): void {
  _taskOutputDir = undefined
  _sessionId = undefined
}

function ensureOutputDir(): void {
  mkdirSync(getTaskOutputDir(), { recursive: true })
}

export function getTaskOutputPath(taskId: string): string {
  return join(getTaskOutputDir(), `${taskId}.output`)
}

export function initTaskOutput(taskId: string): void {
  ensureOutputDir()
  const p = getTaskOutputPath(taskId)
  if (!existsSync(p)) {
    appendFileSync(p, '', 'utf8')
  }
}

/**
 * Append chunk to task output file (sync; coarse 5GB cap).
 */
export function appendTaskOutput(taskId: string, content: string): void {
  if (!content) return
  ensureOutputDir()
  const p = getTaskOutputPath(taskId)
  try {
    const size = existsSync(p) ? statSync(p).size : 0
    if (size > MAX_TASK_OUTPUT_BYTES) return
    if (size + Buffer.byteLength(content, 'utf8') > MAX_TASK_OUTPUT_BYTES) {
      appendFileSync(
        p,
        `\n[output truncated: exceeded ${MAX_TASK_OUTPUT_BYTES_DISPLAY} disk cap]\n`,
        'utf8',
      )
      return
    }
  } catch {
    /* create below */
  }
  appendFileSync(p, content, 'utf8')
}

/** Tail of file (last maxBytes), or full file if smaller. */
export function getTaskOutput(
  taskId: string,
  maxBytes = 8 * 1024 * 1024,
): string {
  const p = getTaskOutputPath(taskId)
  if (!existsSync(p)) return ''
  try {
    const buf = readFileSync(p)
    if (buf.length <= maxBytes) return buf.toString('utf8')
    return buf.subarray(buf.length - maxBytes).toString('utf8')
  } catch {
    return ''
  }
}
