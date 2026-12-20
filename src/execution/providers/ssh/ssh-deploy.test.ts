import { EventEmitter } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { WORKER_BUNDLE_NAME, WORKER_HOME_DIRNAME } from '../../../brand.js'
import { buildSshArgs } from './ssh-config.js'
import { ensureRemoteWorker, remoteWorkerStdioCommand } from './ssh-deploy.js'

const { spawn, sshExecOk } = vi.hoisted(() => ({
  spawn: vi.fn(),
  sshExecOk: vi.fn(),
}))
vi.mock('child_process', () => ({ spawn }))
vi.mock('./ssh-exec.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./ssh-exec.js')>()),
  sshExecOk,
}))

const host = { alias: 'dev', hostName: 'dev.example.test' }
const version = '1.0.0+202612201234'
let root: string

function write(file: string, contents = '') {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, contents)
}

function configure(directories: unknown, sshDirectories?: unknown) {
  write(
    'integrations/private.json',
    JSON.stringify({ directories, sshDirectories }),
  )
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-deploy-'))
  vi.stubEnv('AGENT_ROOT', root)
  write(`dist/worker/${WORKER_BUNDLE_NAME}`)
  write('integrations/example/index.js')
  sshExecOk.mockReset().mockResolvedValue(version)
  spawn.mockReset()
})

afterEach(() => {
  vi.unstubAllEnvs()
  fs.rmSync(root, { recursive: true, force: true })
})

it('does not probe or upload integrations by default or on packaging approval alone', async () => {
  for (const approved of [false, true]) {
    if (approved) configure(['example'])
    const info = await ensureRemoteWorker(host, version)
    expect(info.freshlyInstalled).toBe(false)
  }
  expect(spawn).not.toHaveBeenCalled()
  expect(sshExecOk.mock.calls.flat().join(' ')).not.toContain('integrations')
})

it('still installs a missing worker without any integration configuration', async () => {
  sshExecOk.mockResolvedValueOnce('MISSING')
  spawn.mockImplementation((command, args: string[]) => {
    expect(command).toBe('scp')
    expect(args).not.toContain('-r')
    expect(args.slice(-3)).toEqual([
      '--',
      path.join(root, 'dist/worker', WORKER_BUNDLE_NAME),
      `${host.hostName}:${WORKER_HOME_DIRNAME}/${version}/${WORKER_BUNDLE_NAME}`,
    ])
    const child = new EventEmitter()
    queueMicrotask(() => child.emit('close', 0))
    return child
  })
  expect((await ensureRemoteWorker(host, version)).freshlyInstalled).toBe(true)
  expect(spawn).toHaveBeenCalledTimes(1)
})

it.each(['source', 'installed'])(
  'uploads only enabled runtime files from %s and honors remote installs',
  async layout => {
    configure(['example', 'local-only'], ['example'])
    write('integrations/example/lib/helper.js')
    write('integrations/example/.git/hidden.js')
    write('integrations/example/scripts/mock.mjs')
    write('integrations/example/lib/helper.test.js')
    if (layout === 'source') {
      fs.mkdirSync(path.join(root, 'enterprise'))
      fs.renameSync(
        path.join(root, 'integrations'),
        path.join(root, 'enterprise/integrations'),
      )
      configure([], [])
    }
    let staged = ''
    spawn.mockImplementation((command, args: string[]) => {
      expect(command).toBe('scp')
      staged = args.at(-2)!
      expect(path.basename(staged)).toBe('example')
      expect(args.slice(-4)).toEqual([
        '-r',
        '--',
        staged,
        `${host.hostName}:${WORKER_HOME_DIRNAME}/${version}/integrations`,
      ])
      expect(fs.readdirSync(staged, { recursive: true }).sort()).toEqual([
        'index.js',
        'lib',
        path.join('lib', 'helper.js'),
      ])
      const child = new EventEmitter()
      queueMicrotask(() => child.emit('close', 0))
      return child
    })
    sshExecOk.mockResolvedValueOnce(version).mockResolvedValueOnce('MISSING')
    expect((await ensureRemoteWorker(host, version)).freshlyInstalled).toBe(
      true,
    )
    expect(fs.existsSync(staged)).toBe(false)
    expect(sshExecOk.mock.calls.flat().join(' ')).not.toContain('local-only')

    sshExecOk.mockResolvedValueOnce(version).mockResolvedValueOnce('OK')
    expect((await ensureRemoteWorker(host, version)).freshlyInstalled).toBe(
      false,
    )
    expect(spawn).toHaveBeenCalledTimes(1)
  },
)

it('rejects unsafe or unapproved names before any remote operations', async () => {
  for (const name of [
    '..',
    'x/y',
    'x\\y',
    '-flag',
    '.hidden',
    'a b',
    'a;echo',
    '$(x)',
    'a\n',
    1,
  ]) {
    configure([name], [name])
    await expect(ensureRemoteWorker(host, version)).rejects.toThrow(
      /Invalid integration/,
    )
  }
  configure(['example'], ['other'])
  await expect(ensureRemoteWorker(host, version)).rejects.toThrow(/subset/)
  configure(['example'], null)
  await expect(ensureRemoteWorker(host, version)).rejects.toThrow(
    /Invalid integration/,
  )
  expect(sshExecOk).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('restricts remote version paths for both deployment and launch', async () => {
  for (const value of ['..', 'x/y', 'x;echo', '1.0$(x)', 'bad"']) {
    await expect(ensureRemoteWorker(host, value)).rejects.toThrow(/version/)
    expect(() => remoteWorkerStdioCommand(value)).toThrow(/version/)
  }
  expect(remoteWorkerStdioCommand(version)).toContain(version)
  expect(buildSshArgs(host).slice(-2)).toEqual(['--', host.hostName])
  expect(sshExecOk).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})
