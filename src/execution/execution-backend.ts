/**
 * Unified tool execution surface — always backed by Agent Worker (RuntimePort).
 */
import type { EnvironmentId, FsPort } from './types.js'
import type { ShellKind } from '../utils/shell/spawn-shell.js'
import type { GrepOutput, GrepRequest } from '../utils/grep/types.js'
import type {
  TextRange,
  TextRangeResult,
} from '../utils/read/read-text-range.js'

export type ExecResult = {
  stdout: string
  stderr: string
  code: number | null
  /** Set when the shell was killed after timeout (file-fd path). */
  timedOut?: boolean
  interrupted?: boolean
}

export interface ExecutionBackend {
  /** Always `worker` after isomorphic cut. */
  readonly kind: 'worker'
  readonly environmentId: EnvironmentId
  resolve(cwd: string, filePath: string): string
  assertInWorkspace(
    cwd: string,
    absPath: string,
    access: 'read' | 'write',
  ): void
  readText(absPath: string): Promise<string>
  /** Only regular, non-symlink workspace paths qualify for a remote direct edit. */
  readEditBase?(absPath: string): Promise<string>
  readTextRange(
    absPath: string,
    range: TextRange,
    signal?: AbortSignal,
  ): Promise<TextRangeResult>
  /** Rejects when the file is larger than `maxBytes`. */
  readBytes(absPath: string, maxBytes: number): Promise<Buffer>
  /** Null preflights the same exclusive, symlink-free create without writing. */
  createWorkspaceFile?(absPath: string, bytes: Buffer | null): Promise<void>
  /** A hash requires a matching version; null means create exclusively. */
  writeText(
    absPath: string,
    content: string,
    expectedHash?: string | null,
    directEdit?: boolean,
  ): Promise<void>
  mkdirp(dirPath: string): Promise<void>
  exists(absPath: string): Promise<boolean>
  isDirectory(absPath: string): Promise<boolean>
  exec(
    command: string,
    opts: {
      cwd: string
      timeoutMs?: number
      /** Default `bash` (Git Bash on Windows). */
      shell?: ShellKind
      signal?: AbortSignal
    },
  ): Promise<ExecResult & { cwdAfter?: string }>
  /** Start background shell; output appended to outputPath on the Worker. */
  execBgStart?(opts: {
    taskId: string
    command: string
    cwd: string
    outputPath: string
    shell?: ShellKind
  }): Promise<{ pid: number }>
  execBgPoll?(taskId: string): Promise<{
    done: boolean
    exitCode: number | null
    killed?: boolean
    unknown?: boolean
  }>
  execBgKill?(taskId: string): Promise<void>
  /** Search on the file host and return only the requested page and summary. */
  grep(
    request: GrepRequest,
    options?: { signal?: AbortSignal },
  ): Promise<GrepOutput>
  /**
   * Ripgrep: argv spawn on the Worker.
   * Exit codes 0 and 1 both succeed (1 = no matches → empty lines).
   */
  rg(
    args: string[],
    target: string,
    opts?: { timeoutMs?: number },
  ): Promise<string[]>
  fsPort?: FsPort
  /** Release per-consumer runtime listeners; does not stop the shared worker. */
  dispose?(): void
  /**
   * A second backend on the same worker, for work that outlives the turn
   * (background tasks). The turn releases its own backend when it ends; the
   * caller releases this one.
   */
  fork?(): ExecutionBackend
}
