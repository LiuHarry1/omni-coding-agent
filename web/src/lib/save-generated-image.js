import { fetchJSON } from './api/_http.js'
import { createEnvironmentFsClient } from './environment-fs.js'
import { fetchImageBlob } from '../hooks/useAuthedImage.js'
import { isSessionImage } from './generated-image.js'
import {
  sameWorkspaceHandle,
  useWorkspaceContextStore,
} from '../stores/workspace-context-store.js'

/** Copy the original via the same collision-safe upload path as Shift+drop. */
export async function saveGeneratedImage(image, sessionId, signal) {
  const current = () => useWorkspaceContextStore.getState().handle
  const target = current()
  if (!target || !isSessionImage(image.url, sessionId))
    throw new Error('Select the project belonging to this chat first.')

  const { workspace } = await fetchJSON(
    `/sessions/${encodeURIComponent(sessionId)}/workspace`,
    { signal },
  )
  if (!sameWorkspaceHandle(target, workspace))
    throw new Error('Open the original project before saving this image.')
  const original = await fetchImageBlob(image.url, signal)
  signal.throwIfAborted()
  if (!sameWorkspaceHandle(target, current()))
    throw new Error('Project changed. The image was not saved.')
  if (original.type !== 'image/png')
    throw new Error('Original PNG unavailable.')
  const file = new File([original], image.filename, { type: original.type })
  const result = await createEnvironmentFsClient(target).uploadFiles(
    target.cwd,
    [file],
  )
  const saved = result.uploaded?.[0]
  if (!saved?.path) throw new Error('The project did not confirm the upload.')
  return saved.path
}
