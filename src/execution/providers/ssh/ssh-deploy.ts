/**
 * Deploy the slim worker and explicitly enabled integrations to remote.
 */
import { spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import {
  readIntegrationManifest,
  stageIntegration,
} from '../../integrations.cjs'
import type { ParsedSshHost } from './ssh-config.js'
import { shQuote, sshExecOk } from './ssh-exec.js'
import {
  getRepoRoot,
  readWorkerVersion,
  remoteWorkerBundleFileName,
  resolveRemoteWorkerLaunch,
  workerStdioArgs,
} from '../../worker-paths.js'
import type { WorkerInstallInfo } from '../../types.js'
import { WORKER_HOME_DIRNAME } from '../../../brand.js'

function buildScpArgs(host: ParsedSshHost): string[] {
  const args: string[] = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15']
  if (host.port) args.push('-P', String(host.port))
  if (host.identityFile) args.push('-i', host.identityFile)
  if (host.proxyJump) args.push('-o', `ProxyJump=${host.proxyJump}`)
  return args
}

function scpUpload(
  host: ParsedSshHost,
  localPath: string,
  remoteRelPath: string,
  recursive = false,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const dest = host.user
      ? `${host.user}@${host.hostName}:${remoteRelPath}`
      : `${host.hostName}:${remoteRelPath}`
    const args = buildScpArgs(host)
    if (recursive) args.push('-r')
    args.push('--', localPath, dest)
    const child = spawn('scp', args, { windowsHide: true, stdio: 'pipe' })
    let stderr = ''
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8')
    })
    child.on('error', reject)
    child.on('close', code => {
      if (code === 0) resolve()
      else
        reject(
          new Error(
            stderr.trim() || `scp exited ${code} uploading ${remoteRelPath}`,
          ),
        )
    })
  })
}

// Both the remote shell and scp consume these path components. Allow semver
// build metadata, but no traversal, option prefixes or shell syntax.
function validateWorkerVersion(version: string): void {
  if (
    typeof version !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(version)
  )
    throw new Error('Invalid remote worker version')
}

async function ensureRemoteIntegration(
  host: ParsedSshHost,
  root: string,
  version: string,
  name: string,
): Promise<boolean> {
  const parent = `${WORKER_HOME_DIRNAME}/${version}/integrations`
  const dir = `"$HOME"/${shQuote(`${parent}/${name}`)}`
  const probe = await sshExecOk(
    host,
    `d=${dir}; if [ -f "$d/.installed" ] && [ -f "$d/index.js" ]; then echo OK; else echo MISSING; fi`,
    { timeoutMs: 15_000 },
  )
  if (probe.trim().split(/\r?\n/)[0] === 'OK') return false

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-integration-'))
  try {
    const source = stageIntegration(root, name, tmp)
    await sshExecOk(host, `rm -rf ${dir} && mkdir -p "$HOME/${parent}"`, {
      timeoutMs: 15_000,
    })
    await scpUpload(host, source, parent, true)
    await sshExecOk(
      host,
      `d=${dir}; test -f "$d/index.js" && touch "$d/.installed"`,
      { timeoutMs: 15_000 },
    )
    return true
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

export async function ensureRemoteWorker(
  host: ParsedSshHost,
  desiredVersion?: string,
): Promise<WorkerInstallInfo> {
  const version = desiredVersion ?? readWorkerVersion()
  validateWorkerVersion(version)
  const root = getRepoRoot()
  const { sshDirectories } = readIntegrationManifest(root)
  const launch = resolveRemoteWorkerLaunch()
  const localBundle = launch.artifactPath
  const bundleName = remoteWorkerBundleFileName(launch)

  const homeDir = WORKER_HOME_DIRNAME

  const probe = await sshExecOk(
    host,
    `d="$HOME/${homeDir}/${version}"; if [ -f "$d/.installed" ] && [ -f "$d/${bundleName}" ]; then cat "$d/.installed"; else echo MISSING; fi`,
    { timeoutMs: 20_000 },
  )
  const installed = probe.trim().split(/\r?\n/)[0]
  const needUpload = installed !== version

  if (needUpload) {
    await sshExecOk(host, `mkdir -p "$HOME/${homeDir}/${version}"`, {
      timeoutMs: 20_000,
    })
    await scpUpload(host, localBundle, `${homeDir}/${version}/${bundleName}`)
    const verLocal = path.join(path.dirname(localBundle), 'version.json')
    if (fs.existsSync(verLocal)) {
      await scpUpload(host, verLocal, `${homeDir}/${version}/version.json`)
    }

    await sshExecOk(
      host,
      `printf '%s' ${shQuote(version)} > "$HOME/${homeDir}/${version}/.installed"`,
      { timeoutMs: 15_000 },
    )
  }

  let freshlyInstalled = needUpload
  for (const name of sshDirectories) {
    if (await ensureRemoteIntegration(host, root, version, name))
      freshlyInstalled = true
  }

  await sshExecOk(host, `test -f "$HOME/${homeDir}/${version}/${bundleName}"`, {
    timeoutMs: 15_000,
  })

  return {
    version,
    path: `~/${homeDir}/${version}/${bundleName}`,
    freshlyInstalled,
  }
}

/** Remote command that starts worker on stdio with AGENT_ROOT set. */
export function remoteWorkerStdioCommand(version: string): string {
  validateWorkerVersion(version)
  const launch = resolveRemoteWorkerLaunch()
  const homeDir = WORKER_HOME_DIRNAME
  const bundleName = remoteWorkerBundleFileName(launch)
  const args = workerStdioArgs(launch)
    .filter(arg => arg.startsWith('--'))
    .join(' ')
  return `export AGENT_ROOT="$HOME/${homeDir}/${version}"; export WORKER_VERSION=${shQuote(version)}; node "$AGENT_ROOT/${bundleName}" ${args}`
}
