import { FILE_READ_TOOL_NAME } from '../../constants/tool_names.js'
import type { ToolContext } from '../../core/types.js'
import { supportsDirectEdit } from '../../services/llm/model-capabilities.js'
import {
  checkReadPermission,
  checkWritePermission,
  getPathsForPermissionCheck,
  policyFromContext,
  workingDirectories,
} from '../../utils/permissions/filesystem.js'
import { matchingPermissionRule } from '../../utils/permissions/permission-rules.js'
import { contentHash } from '../../utils/read/file-version.js'
import { isPathInWorkspace } from '../../utils/workspace/workspace.js'

export type EditInput = {
  file_path: string
  old_string: string
  new_string: string
  replace_all?: boolean
}

export function editReadAccess(
  cwd: string,
  context: ToolContext,
  path: string,
  modelId: string | undefined,
  remote: boolean,
): 'denied' | 'requireRead' | 'direct' {
  const policy = policyFromContext(cwd, context.permissionContext)
  const read = checkReadPermission(path, policy)
  if (read.behavior === 'deny') return 'denied'
  if (
    !supportsDirectEdit(modelId) ||
    context.toolEnablement?.disabledTools?.includes(FILE_READ_TOOL_NAME) ||
    read.behavior !== 'allow' ||
    checkWritePermission(path, policy).behavior !== 'allow' ||
    path.toLowerCase().endsWith('.ipynb')
  )
    return 'requireRead'

  const roots = workingDirectories(policy)
  // The worker checks real paths on its own filesystem.
  const paths = remote ? [path] : getPathsForPermissionCheck(path)
  return paths.every(
    p =>
      roots.some(root => isPathInWorkspace(p, root)) &&
      !matchingPermissionRule(
        p,
        policy.ask,
        FILE_READ_TOOL_NAME,
        'read',
        roots,
      ),
  )
    ? 'direct'
    : 'requireRead'
}

// Only validation can mint a snapshot. Never accept one from tool arguments.
export class EditSnapshot {
  readonly hash: string
  readonly #remoteBase?: string
  private readonly oldString: string
  private readonly replaceAll: boolean

  constructor(
    readonly path: string,
    readonly environmentId: string | undefined,
    readonly modelId: string,
    input: EditInput,
    content: string,
    readonly staleRecovered: boolean,
  ) {
    this.hash = contentHash(content)
    // The worker verifies the hash at write time. Don't download the file twice.
    if (environmentId) this.#remoteBase = content
    this.oldString = input.old_string
    this.replaceAll = input.replace_all ?? false
  }

  get remoteBase() {
    return this.#remoteBase
  }

  matches(path: string, environmentId: string | undefined, input: EditInput) {
    return (
      this.path === path &&
      this.environmentId === environmentId &&
      this.oldString === input.old_string &&
      this.replaceAll === (input.replace_all ?? false)
    )
  }
}
