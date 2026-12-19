/** Walk up until an existing path, or null at the filesystem root. */
import fs from 'node:fs/promises'
import path from 'node:path'

function isNodeError(value: unknown): value is NodeJS.ErrnoException {
  return Boolean(value && typeof value === 'object' && 'code' in value)
}

export async function findExistingAncestor(
  filePath: string,
): Promise<string | null> {
  let current = path.resolve(filePath)
  while (true) {
    try {
      await fs.lstat(current)
      return current
    } catch (err) {
      if (!isNodeError(err) || err.code !== 'ENOENT') {
        throw err
      }
    }
    const parent = path.dirname(current)
    if (parent === current) {
      return null
    }
    current = parent
  }
}
