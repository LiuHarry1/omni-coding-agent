import * as fs from 'fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import nativeFs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  registerSessionLocation,
  unregisterSessionLocation,
} from '../../session/paths.js'
import { upsertSessionIndexEntry } from '../../session/session-index.js'
import { getAppDirName } from '../../utils/app-dir.js'
import {
  appendRunEvent,
  createRunState,
  findActiveRunStateForSession,
  readRunState,
  removeRunsForSession,
  writeRunState,
} from './run-store.js'
import type { DurableRunState, StoredRunEvent } from './types.js'

vi.mock('fs', async importOriginal => {
  const original = await importOriginal<typeof fs>()
  return {
    ...original,
    renameSync: vi.fn(original.renameSync),
    readFileSync: vi.fn(original.readFileSync),
    writeFileSync: vi.fn(original.writeFileSync),
  }
})

describe('durable run index', () => {
  let agentHome: string
  let sessionId: string

  const indexPath = () =>
    path.join(agentHome, getAppDirName(), 'run-index.json')

  const statePath = (run: DurableRunState) =>
    path.join(
      agentHome,
      getAppDirName(),
      'projects',
      'project',
      sessionId,
      'runs',
      run.runId,
      'state.json',
    )

  const leftovers = (target: string) =>
    fs
      .readdirSync(path.dirname(target))
      .filter(name => name.startsWith(`${path.basename(target)}.`))

  const makeRun = (runId = `run-${Date.now()}`): DurableRunState => {
    const now = Date.now()
    return {
      version: 1,
      runId,
      sessionId,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      attempt: 1,
      agentHome,
      cwd: '/workspace',
      lastSeq: 0,
      checkpointSeq: 0,
    }
  }

  beforeEach(() => {
    agentHome = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-run-index-'))
    sessionId = `session-${Date.now()}-${Math.random()}`
    upsertSessionIndexEntry(
      sessionId,
      { projectKey: 'project', createdAt: Date.now() },
      agentHome,
    )
    registerSessionLocation(sessionId, {
      projectKey: 'project',
      agentHome,
    })
  })

  afterEach(() => {
    vi.resetAllMocks()
    unregisterSessionLocation(sessionId)
    fs.rmSync(agentHome, { recursive: true, force: true })
  })

  it('replaces each file once on the normal path', () => {
    const run = makeRun()
    createRunState(run)
    vi.mocked(fs.renameSync).mockClear()
    writeRunState({ ...run, status: 'finished' })
    expect(vi.mocked(fs.renameSync).mock.calls.map(([, dest]) => dest)).toEqual(
      [statePath(run), indexPath()],
    )
  })

  it.runIf(process.platform === 'win32').each(['state', 'index'])(
    'retries a transient %s lock without removing the old file',
    kind => {
      const run = makeRun()
      createRunState(run)
      const target = kind === 'state' ? statePath(run) : indexPath()
      const before = fs.readFileSync(target)
      const sources: fs.PathLike[] = []
      vi.mocked(fs.renameSync).mockImplementation((src, dest) => {
        if (dest === target) {
          sources.push(src)
          expect(fs.readFileSync(target)).toEqual(before)
          const code = ['EPERM', 'EBUSY'][sources.length - 1]
          if (code) throw Object.assign(new Error(code), { code })
        }
        nativeFs.renameSync(src, dest)
      })
      writeRunState({
        ...run,
        status: 'finished',
        lastSeq: 149,
        checkpointSeq: 149,
      })
      expect(sources).toHaveLength(3)
      expect(new Set(sources).size).toBe(1)
      expect(readRunState(run.runId, agentHome)).toMatchObject({
        status: 'finished',
        checkpointSeq: 149,
      })
      expect(
        JSON.parse(fs.readFileSync(indexPath(), 'utf8')).activeBySession,
      ).toEqual({})
      expect(leftovers(target)).toEqual([])
    },
  )

  it.each(['EACCES', 'EXDEV'])('preserves the previous state on %s', code => {
    const run = makeRun()
    createRunState(run)
    const target = statePath(run)
    const before = fs.readFileSync(target)
    const error = Object.assign(new Error(code), { code })
    const rename = vi
      .mocked(fs.renameSync)
      .mockClear()
      .mockImplementation(() => {
        throw error
      })
    expect(() => writeRunState({ ...run, checkpointSeq: 1 })).toThrow(error)
    expect(rename).toHaveBeenCalledTimes(
      process.platform === 'win32' && code === 'EACCES' ? 5 : 1,
    )
    expect(fs.readFileSync(target)).toEqual(before)
    expect(leftovers(target)).toEqual([])
  })

  it.runIf(process.platform === 'win32')(
    'survives a real Windows delete-sharing lock and commits after release',
    async () => {
      const run = makeRun()
      createRunState(run)
      const target = statePath(run)
      const before = fs.readFileSync(target)
      // Node opens files with delete sharing. Use a separate .NET handle
      // that permits readers and writers but prevents replacement.
      const script = `
        $ErrorActionPreference = 'Stop'
        $lock = [IO.File]::Open($env:RUN_TEST_PATH, 'Open', 'Read', 'ReadWrite')
        try {
          [Console]::WriteLine('locked')
          [void][Console]::ReadLine()
        } finally { $lock.Dispose() }
      `
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        {
          env: { ...process.env, RUN_TEST_PATH: target },
          windowsHide: true,
          timeout: 10_000,
        },
      )
      const closed = once(child, 'close')
      try {
        const ready = await Promise.race([
          once(child.stdout, 'data').then(([data]) => String(data).trim()),
          closed.then(() => 'lock process exited early'),
        ])
        expect(ready).toBe('locked')
        const next = { ...run, lastSeq: 149, checkpointSeq: 149 }
        const rename = vi.mocked(fs.renameSync).mockClear()
        expect(() => writeRunState(next)).toThrow(/EPERM|EBUSY|EACCES/)
        expect(rename).toHaveBeenCalledTimes(5)
        expect(fs.readFileSync(target)).toEqual(before)
        expect(leftovers(target)).toEqual([])

        // Release only after the OS rejects the first attempt, not on a timer.
        rename.mockClear().mockImplementationOnce((src, dest) => {
          try {
            nativeFs.renameSync(src, dest)
          } finally {
            child.stdin.end('release\n')
          }
        })
        writeRunState(next)
        expect(rename.mock.calls.length).toBeGreaterThan(1)
        expect(readRunState(run.runId, agentHome)?.checkpointSeq).toBe(149)
        writeRunState({ ...next, status: 'finished' })
        expect(findActiveRunStateForSession(sessionId, agentHome)).toBeNull()
        expect(leftovers(target)).toEqual([])
      } finally {
        if (child.exitCode === null) child.kill()
        await closed
      }
    },
    15_000,
  )

  it('cleans up a partial temporary write without touching the destination', () => {
    const run = makeRun()
    createRunState(run)
    const target = statePath(run)
    const before = fs.readFileSync(target)
    vi.mocked(fs.writeFileSync).mockImplementationOnce(file => {
      nativeFs.writeFileSync(file, '{')
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
    })
    expect(() => writeRunState(run)).toThrow('disk full')
    expect(fs.readFileSync(target)).toEqual(before)
    expect(leftovers(target)).toEqual([])
  })

  it.each(['read', 'upgrade'])(
    'does not rebuild the index on %s I/O failure',
    phase => {
      const run = makeRun()
      createRunState(run)
      const target = indexPath()
      const legacy = JSON.parse(fs.readFileSync(target, 'utf8'))
      delete legacy.activeBySession
      fs.writeFileSync(target, JSON.stringify(legacy))
      const before = fs.readFileSync(target)
      const fail = () => {
        throw Object.assign(new Error('access denied'), { code: 'EPERM' })
      }
      if (phase === 'read')
        vi.mocked(fs.readFileSync).mockImplementationOnce(fail)
      else vi.mocked(fs.renameSync).mockImplementation(fail)
      expect(() => readRunState(run.runId, agentHome)).toThrow('access denied')
      expect(fs.readFileSync(target)).toEqual(before)
      expect(leftovers(target)).toEqual([])
    },
  )

  it('sets and clears the active pointer on terminal state and session removal', () => {
    const first = makeRun('run-first')
    createRunState(first)
    expect(
      JSON.parse(fs.readFileSync(indexPath(), 'utf8')).activeBySession[
        sessionId
      ],
    ).toBe(first.runId)

    first.status = 'finished'
    first.endedAt = Date.now()
    writeRunState(first)
    expect(
      JSON.parse(fs.readFileSync(indexPath(), 'utf8')).activeBySession[
        sessionId
      ],
    ).toBeUndefined()
    expect(findActiveRunStateForSession(sessionId, agentHome)).toBeNull()

    const second = makeRun('run-second')
    createRunState(second)
    removeRunsForSession(sessionId, agentHome)
    const index = JSON.parse(fs.readFileSync(indexPath(), 'utf8'))
    expect(index.runs).toEqual({})
    expect(index.activeBySession[sessionId]).toBeUndefined()
  })

  it('rebuilds an old index and heals a dangling active pointer', () => {
    const run = makeRun('run-live')
    createRunState(run)

    const oldIndex = JSON.parse(fs.readFileSync(indexPath(), 'utf8'))
    delete oldIndex.activeBySession
    fs.writeFileSync(indexPath(), JSON.stringify(oldIndex))
    expect(findActiveRunStateForSession(sessionId, agentHome)?.runId).toBe(
      run.runId,
    )

    const dangling = JSON.parse(fs.readFileSync(indexPath(), 'utf8'))
    dangling.activeBySession[sessionId] = 'missing-run'
    fs.writeFileSync(indexPath(), JSON.stringify(dangling))
    expect(findActiveRunStateForSession(sessionId, agentHome)?.runId).toBe(
      run.runId,
    )
    expect(
      JSON.parse(fs.readFileSync(indexPath(), 'utf8')).activeBySession[
        sessionId
      ],
    ).toBe(run.runId)
  })

  it('backs up a corrupt index and rebuilds it from Run sidecars', () => {
    const run = makeRun('run-recovered')
    createRunState(run)
    fs.writeFileSync(indexPath(), '{"broken":')

    expect(readRunState(run.runId, agentHome)?.runId).toBe(run.runId)
    expect(
      fs
        .readdirSync(path.dirname(indexPath()))
        .some(name => name.startsWith('run-index.json.corrupt.')),
    ).toBe(true)
  })

  it('tail-reads a large final event and ignores a torn trailing row', () => {
    const run = makeRun('run-tail')
    createRunState(run)
    const row: StoredRunEvent = {
      version: 1,
      runId: run.runId,
      seq: 7,
      timestamp: Date.now(),
      event: {
        type: 'stream_event',
        session_id: sessionId,
        delta: { kind: 'text', text: 'x'.repeat(24 * 1024) },
      },
    }
    appendRunEvent(run, row)

    const runDir = path.dirname(statePath(run))
    fs.appendFileSync(
      path.join(runDir, 'events.jsonl'),
      `{"version":1,"runId":"${run.runId}","seq":999,"event":"${'y'.repeat(
        12 * 1024,
      )}`,
    )

    expect(readRunState(run.runId, agentHome)?.lastSeq).toBe(7)
  })
})
