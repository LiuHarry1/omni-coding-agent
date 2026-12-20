import { constants } from 'node:fs'
import { access, lstat, mkdir, open, realpath } from 'node:fs/promises'
import path from 'node:path'

async function entry(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
}

/**
 * Run on the filesystem host, with a canonical workspace root pinned before
 * inference. A null payload checks the path without leaving files or folders.
 * Repeat the entire walk on create: the project may have changed meanwhile.
 */
export async function createWorkspaceFile(
  root: string,
  file: string,
  bytes: Buffer | null,
): Promise<void> {
  const relative = path.relative(root, file)
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative.split(path.sep).includes('..') ||
    file !== path.resolve(file) ||
    (await realpath(root)) !== root
  )
    throw new Error('Expected a file in the current project.')

  const parts = relative.split(path.sep)
  parts.pop()
  let parent = root
  for (const part of parts) {
    const dir = path.join(parent, part)
    let stat = await entry(dir)
    if (!stat) {
      if (bytes === null) return access(parent, constants.W_OK | constants.X_OK)
      // Never recursively mkdir through an unchecked parent.
      try {
        await mkdir(dir)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
      stat = await lstat(dir)
    }
    if (!stat.isDirectory() || (await realpath(dir)) !== dir)
      throw new Error('Project output requires directories without symlinks.')
    parent = dir
  }

  // lstat also catches dangling symlinks, which access/exists would miss.
  if (await entry(file)) throw new Error('Project output already exists.')
  if (bytes === null) return access(parent, constants.W_OK | constants.X_OK)

  const handle = await open(file, 'wx')
  try {
    const opened = await handle.stat()
    const current = await lstat(file)
    if (
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      (await realpath(file)) !== file
    )
      throw new Error('Project output changed while opening it.')
    await handle.writeFile(bytes)
  } finally {
    await handle.close()
  }
}
