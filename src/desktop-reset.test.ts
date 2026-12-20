import { once } from 'node:events'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  resetDesktopData,
  spawnDesktopChild,
  stopDesktopChild,
} from '../desktop/reset.mjs'

describe('desktop factory reset', () => {
  let home: string
  let root: string
  let workspace: string
  let file: string

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'reset home-'))
    root = path.join(home, '.test-agent')
    workspace = path.join(root, 'workspace')
    file = path.join(workspace, 'keep.txt')
    fs.mkdirSync(workspace, { recursive: true })
    fs.writeFileSync(file, 'before reset')
  })

  afterEach(async () => {
    await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 5 })
  })

  it('moves data before clearing the browser and restores it on failure', async () => {
    await expect(
      resetDesktopData(root, home, async () => {
        expect(fs.existsSync(root)).toBe(false)
        throw new Error('cache busy')
      }),
    ).rejects.toThrow('cache busy')
    expect(fs.readFileSync(file, 'utf8')).toBe('before reset')
    expect(fs.readdirSync(home)).toEqual(['.test-agent'])
  })

  it('refuses a junction and leaves browser state and external data alone', async () => {
    const link = path.join(home, 'link')
    fs.symlinkSync(root, link, 'junction')
    const clear = vi.fn()
    await expect(resetDesktopData(link, home, clear)).rejects.toThrow(
      /Refusing/,
    )
    expect(clear).not.toHaveBeenCalled()
    expect(fs.existsSync(file)).toBe(true)
  })

  it('resets a missing data root without deleting other folders', async () => {
    const clear = vi.fn()
    await resetDesktopData(path.join(home, '.missing'), home, clear)
    expect(clear).toHaveBeenCalledOnce()
    expect(fs.existsSync(file)).toBe(true)
  })

  it('stops an owned worker and its grandchild before moving the workspace', async () => {
    const child = spawnDesktopChild(
      process.execPath,
      [
        '-e',
        `require('node:child_process').spawn(process.execPath,
          ['-e', 'console.log(process.pid); setTimeout(()=>{}, 20000)'],
          {cwd: process.argv[1], stdio:'inherit'})`,
        workspace,
      ],
      { stdio: 'pipe' },
    )
    try {
      const [data] = await once(child.stdout!, 'data')
      const pid = Number(data.toString().trim())
      expect(pid).toBeGreaterThan(0)
      await stopDesktopChild(child)
      expect(() => process.kill(pid, 0)).toThrow()
      await stopDesktopChild(child)
      await resetDesktopData(root, home, vi.fn())
      expect(fs.readdirSync(home)).toEqual([])
    } finally {
      if (child.exitCode === null) child.kill()
    }
  }, 20_000)

  it.runIf(process.platform === 'win32')(
    'retries a transient directory lock before clearing browser data',
    async () => {
      const rename = vi.spyOn(fs.promises, 'rename')
      for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
        rename.mockRejectedValueOnce(Object.assign(new Error(code), { code }))
      }
      try {
        const clear = vi.fn(() => {
          expect(rename).toHaveBeenCalledTimes(4)
          expect(fs.existsSync(root)).toBe(false)
        })
        await resetDesktopData(root, home, clear)
        expect(clear).toHaveBeenCalledOnce()
        expect(fs.readdirSync(home)).toEqual([])
      } finally {
        rename.mockRestore()
      }
    },
    15_000,
  )
})
