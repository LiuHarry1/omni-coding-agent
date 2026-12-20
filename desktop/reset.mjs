import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { assertSafeDesktopDataRoot } from './agent-launch.mjs'

const run = promisify(execFile)
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
const ownedGroups = new WeakSet()

// Give each desktop service its own POSIX process group, but keep it
// referenced and attached to our pipes. Never signal Electron's own group.
export function spawnDesktopChild(command, args, options) {
  const detached = process.platform !== 'win32'
  const child = spawn(command, args, { ...options, detached })
  if (detached) ownedGroups.add(child)
  return child
}

async function stopRemainingGroup(child) {
  if (!ownedGroups.delete(child)) return
  // The leader has exited. A worker may still be closing its own tools.
  const signalGroup = signal => {
    try {
      process.kill(-child.pid, signal)
      return true
    } catch (error) {
      if (error.code === 'ESRCH') return false
      throw error
    }
  }
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    if (!signalGroup(signal)) return
    for (let i = 0; i < 40; i++) {
      await delay(25)
      if (!signalGroup(0)) return
    }
  }
  throw new Error(`Desktop process group ${child.pid} did not exit`)
}

function exited(child) {
  return child.exitCode !== null || child.signalCode !== null
}

// On Windows SIGTERM terminates just the parent. Once that happens taskkill
// can no longer discover its workers, shells and MCP servers via /T.
export async function stopDesktopChild(child) {
  if (!child?.pid || exited(child)) return
  if (process.platform === 'win32') {
    try {
      await run(
        path.join(system32, 'taskkill.exe'),
        ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide: true, timeout: 8_000 },
      )
    } catch (error) {
      if (!exited(child)) {
        throw new Error(
          `Windows could not stop the app process (PID ${child.pid}). Quit the app and try again.`,
          { cause: error },
        )
      }
    }
  } else {
    child.kill('SIGTERM')
  }
  if (exited(child)) return stopRemainingGroup(child)
  await new Promise((resolve, reject) => {
    const onExit = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      child.off('exit', onExit)
      reject(new Error(`Process ${child.pid} did not exit`))
    }, 8_000)
    child.once('exit', onExit)
    if (process.platform !== 'win32') {
      const force = setTimeout(() => child.kill('SIGKILL'), 5_000)
      child.once('exit', () => clearTimeout(force))
    }
  })
  await stopRemainingGroup(child)
}

// A directory handle alone does not prove ownership. Report other processes
// to the user; never kill a process discovered by name, cwd or an old PID.
async function directoryUsers(root) {
  try {
    const script = fileURLToPath(
      new URL('./directory-users.ps1', import.meta.url),
    )
    const { stdout } = await run(
      path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-File', script, root],
      { windowsHide: true, timeout: 5_000 },
    )
    return stdout.trim().split(/\r?\n/).filter(Boolean).slice(0, 6).join(', ')
  } catch {
    // Managed Windows installations may disable PowerShell or Add-Type.
    return ''
  }
}

async function moveAside(root, home, target) {
  for (const wait of [0, 100, 200, 400, 800, 1_000]) {
    if (wait) await delay(wait)
    assertSafeDesktopDataRoot(root, home)
    try {
      await fs.rename(root, target)
      return true
    } catch (error) {
      if (error.code === 'ENOENT' && !existsSync(root)) return false
      if (
        process.platform !== 'win32' ||
        !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)
      )
        throw error
    }
  }
  const users = await directoryUsers(root)
  const reason = users
    ? `Processes using the data folder: ${users}. Close those programs and try again.`
    : 'Close any terminals or MCP servers using the workspace, check folder permissions and try again.'
  throw new Error(`Windows could not move ${root}. ${reason}`)
}

export async function resetDesktopData(root, home, clearSession) {
  const target = path.join(
    home,
    `.${path.basename(root)}.reset-${randomUUID()}`,
  )
  // Do not clear browser state if Windows refuses to move the directory.
  const moved = await moveAside(root, home, target)
  try {
    await clearSession()
    if (moved) {
      await fs.rm(target, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      })
    }
  } catch (error) {
    if (moved && !existsSync(root) && existsSync(target)) {
      await fs.rename(target, root)
    }
    throw error
  }
}
