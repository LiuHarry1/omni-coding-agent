import { createHash } from 'node:crypto'
import * as fs from 'node:fs'

export const FILE_CHANGED =
  'File changed since it was read. Read it again and incorporate the latest changes before retrying.'

export function contentHash(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('base64url')
}

/**
 * Run on the machine holding the file. No await between verification and write:
 * two agents in this process cannot both commit against the same old version.
 * Open without truncation and write through the verified descriptor so a path
 * replaced by an editor during the check is not reopened for truncation.
 */
export function writeChecked(
  file: string,
  content: string,
  expectedHash: string | null,
): void {
  if (expectedHash === null) {
    try {
      fs.writeFileSync(file, content, { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(FILE_CHANGED, { cause: error })
      }
      throw error
    }
    return
  }

  const fd = fs.openSync(file, 'r+')
  try {
    if (contentHash(fs.readFileSync(fd)) !== expectedHash) {
      throw new Error(FILE_CHANGED)
    }
    const bytes = Buffer.from(content)
    let offset = 0
    while (offset < bytes.length) {
      const written = fs.writeSync(
        fd,
        bytes,
        offset,
        bytes.length - offset,
        offset,
      )
      if (!written) throw new Error('File write made no progress')
      offset += written
    }
    fs.ftruncateSync(fd, bytes.length)
  } finally {
    fs.closeSync(fd)
  }
}
