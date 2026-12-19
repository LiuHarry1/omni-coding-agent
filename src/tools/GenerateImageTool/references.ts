import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import type { ToolContext } from '../../core/types.js'
import { isReadableInternalPath } from '../../session/paths.js'
import { userImageUpload } from '../../session/user-input.js'
import {
  assertChatUploadSize,
  CHAT_UPLOAD_MAX_BYTES,
  resolveChatUploadFileAbs,
} from '../../utils/chat-uploads.js'
import { sniffImageType } from '../../utils/image/sniff-image.js'
import {
  checkReadPermission,
  policyFromContext,
} from '../../utils/permissions/filesystem.js'
import { isPathInWorkspace } from '../../utils/workspace/workspace.js'

async function readFileBytes(file: string) {
  if (!(await lstat(file)).isFile()) {
    throw new Error('An image reference must be a regular file.')
  }
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    assertChatUploadSize(stat.size)
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        stat.size - offset,
      )
      if (bytesRead === 0) throw new Error('Incomplete image reference.')
      offset += bytesRead
    }
    return buffer
  } finally {
    await handle.close()
  }
}

/** Uploading is stricter than Read: no extra roots or other sessions. */
export async function readImageReference(
  ref: string,
  sessionId: string,
  cwd: string,
  context: ToolContext,
): Promise<Buffer> {
  const upload = userImageUpload(ref, sessionId)
  const execution = context.execution
  let bytes: Buffer
  if (upload) {
    const file = resolveChatUploadFileAbs(sessionId, upload.fileName)
    if (!file || !(await lstat(path.dirname(file))).isDirectory()) {
      throw new Error('Image attachment unavailable.')
    }
    bytes = await readFileBytes(file)
  } else {
    if (
      ref.startsWith('/sessions/') ||
      /^[a-z]{2,}:/i.test(ref) ||
      /^[\\/]{2}/.test(ref)
    ) {
      throw new Error('Use a reference from this session or a workspace image.')
    }
    const abs = execution?.resolve(cwd, ref) ?? path.resolve(cwd, ref)
    const permission = policyFromContext(cwd, context.permissionContext)
    if (
      !isPathInWorkspace(abs, cwd) ||
      checkReadPermission(abs, permission).behavior !== 'allow'
    ) {
      throw new Error('Image reference is not readable in this workspace.')
    }
    if (execution && execution.environmentId !== 'local') {
      execution.assertInWorkspace(cwd, abs, 'read')
      bytes = await execution.readBytes(abs, CHAT_UPLOAD_MAX_BYTES)
    } else {
      const file = await realpath(abs)
      if (
        isReadableInternalPath(file) ||
        !isPathInWorkspace(file, await realpath(cwd)) ||
        checkReadPermission(file, permission).behavior !== 'allow'
      ) {
        throw new Error('Image reference must be inside this workspace.')
      }
      bytes = await readFileBytes(file)
    }
  }
  assertChatUploadSize(bytes.length)
  if (!sniffImageType(bytes)) throw new Error('Unsupported reference image.')
  return bytes
}
