import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { WRITE_FILE_TOOL_NAME } from '../../constants/tool_names.js'
import type { ToolContext, ToolDefinition } from '../../core/types.js'
import { createWorkspaceFile } from '../../execution/create-workspace-file.js'
import { isReadableInternalPath } from '../../session/paths.js'
import { getAppDirName } from '../../utils/app-dir.js'
import {
  checkWritePermission,
  policyFromContext,
} from '../../utils/permissions/filesystem.js'

const invalidPath = 'Use a project-relative PNG path, e.g. assets/hero.png.'

// Use the same path syntax on Windows, POSIX and remote workers. Reject
// traversal before resolving, including paths that would normalize back in.
export const projectOutputPath = z
  .string()
  .max(2048)
  .refine(input => {
    const value = input.replace(/^\.\//, '')
    if (
      value.startsWith('~/') ||
      path.posix.extname(value).toLowerCase() !== '.png'
    )
      return false
    const appDir = getAppDirName().toLowerCase()
    return value
      .split('/')
      .every(
        part =>
          part.length > 0 &&
          Buffer.byteLength(part) <= 255 &&
          part === part.trim() &&
          part.toLowerCase() !== '.git' &&
          part.toLowerCase() !== appDir &&
          !part.endsWith('.') &&
          !/[\\:*?"<>|\p{Cc}]/u.test(part) &&
          !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part),
      )
  }, invalidPath)

const outputRequest = z.object({ output_path: projectOutputPath.optional() })

export const checkOutputPermission: NonNullable<
  ToolDefinition['checkPermissions']
> = (input, { cwd, permissionContext }) => {
  const request = outputRequest.safeParse(input)
  if (!request.success) return { behavior: 'deny', message: invalidPath }
  const target = request.data.output_path
  if (!target) return { behavior: 'allow' }
  const file = path.resolve(cwd, target)
  if (isReadableInternalPath(file))
    return { behavior: 'deny', message: invalidPath }
  return checkWritePermission(
    file,
    policyFromContext(cwd, permissionContext),
    WRITE_FILE_TOOL_NAME,
  )
}

/** Pin the destination and verify it on the file host before a paid request. */
export async function prepareProjectOutput(
  input: string,
  cwd: string,
  context: ToolContext,
) {
  const { execution, permissionContext } = context
  const workspace = context.session?.workspace
  const remote = execution && execution.environmentId !== 'local'
  const paths = remote ? path.posix : path
  if (
    !paths.isAbsolute(cwd) ||
    (workspace &&
      (workspace.environmentId !== (execution?.environmentId ?? 'local') ||
        paths.resolve(workspace.cwd) !== paths.resolve(cwd)))
  )
    throw new Error('The project workspace is not connected.')

  const decision = await checkOutputPermission(
    { output_path: input },
    { cwd, permissionContext },
  )
  if (decision.behavior !== 'allow') throw new Error(decision.message)
  const projectPath = path.posix.normalize(input)
  const abs =
    execution?.resolve(cwd, projectPath) ?? path.resolve(cwd, projectPath)
  if (abs !== paths.resolve(cwd, projectPath)) throw new Error(invalidPath)
  execution?.assertInWorkspace(cwd, abs, 'write')

  let create: (bytes: Buffer | null) => Promise<void>
  if (remote) {
    if (!execution.createWorkspaceFile)
      throw new Error('The worker does not support project image saves.')
    create = execution.createWorkspaceFile.bind(execution, abs)
  } else {
    const root = await realpath(cwd)
    const file = path.join(root, projectPath)
    create = bytes => createWorkspaceFile(root, file, bytes)
  }
  await create(null)
  return {
    projectPath,
    filename: paths.basename(projectPath),
    save: (bytes: Buffer) => create(bytes),
  }
}
