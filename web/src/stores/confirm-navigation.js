import { navigationWarning } from '../lib/session-navigation.js'
import { useComposerStore } from './composer-store.js'
import { useWorkspaceIdeStore } from './workspace-ide-store.js'

export function confirmNavigation(chat, changesWorkspace = true) {
  const warning = navigationWarning({
    draft: useComposerStore.getState().hasDraft,
    queued: chat.queuedMessages.length > 0,
    dirty:
      changesWorkspace &&
      Object.values(useWorkspaceIdeStore.getState().fileContents).some(
        file => file?.dirty,
      ),
  })
  return !warning || window.confirm(warning)
}
