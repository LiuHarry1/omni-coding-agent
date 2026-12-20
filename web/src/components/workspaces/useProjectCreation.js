import {
  authEnabled,
  getUser,
  isSuperUser,
  remoteEnabled,
} from '../../lib/auth.js'
import { useCapabilitiesStore } from '../../stores/capabilities-store.js'
import { useChatStore } from '../../stores/chat-store.js'
import { useCloudWorkspaceStore } from '../../stores/cloud-workspace-store.js'
import {
  isChatbotWorkspace,
  isWorkspaceProfileLocked,
  resolveWorkspaceCreateMethods,
} from './workspace-hub-model.js'

function cloudCreationBlock({ loaded, enabled, pendingId, workspaces, limit }) {
  if (!loaded) return 'Loading projects'
  if (!enabled) return 'Cloud projects are unavailable'
  if (pendingId) return 'Wait for the current project to finish creating'
  if (
    limit != null &&
    workspaces.filter(item => !isChatbotWorkspace(item)).length >= limit
  ) {
    return `Project limit of ${limit} reached`
  }
  return ''
}

// Creation restrictions must not block navigation and project management.
export default function useProjectCreation() {
  const capabilitiesLoaded = useCapabilitiesStore(state => state.loaded)
  const manifest = useCapabilitiesStore(state => state.manifest)
  const cloud = manifest.profile === 'cloud'
  const cloudBlock = useCloudWorkspaceStore(state =>
    cloud ? cloudCreationBlock(state) : '',
  )
  const chatBusy = useChatStore(
    state => state.isStreaming || state.sessionLoading,
  )
  const locked = isWorkspaceProfileLocked(
    manifest.profile,
    authEnabled(),
    isSuperUser(getUser()),
  )
  const methods = resolveWorkspaceCreateMethods(manifest, remoteEnabled())
  let disabledReason = cloudBlock
  if (!capabilitiesLoaded) disabledReason = 'Loading project capabilities'
  else if (!manifest.workspace.enabled || !methods.length) {
    disabledReason =
      manifest.workspace.reason || 'Project creation is unavailable'
  } else if (locked)
    disabledReason = 'This project is managed by your administrator'
  else if (chatBusy) disabledReason = 'Wait for the current chat to finish'

  return {
    capabilitiesLoaded,
    manifest,
    cloud,
    locked,
    chatBusy,
    methods,
    disabledReason,
  }
}
