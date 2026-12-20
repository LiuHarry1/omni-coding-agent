import { useState } from 'react'
import { createPortal } from 'react-dom'
import { useWorkspaceContextStore } from '../../stores/workspace-context-store.js'
import useProjectCreation from './useProjectCreation.js'
import WorkspaceCreateDialog from './WorkspaceCreateDialog.jsx'
import WorkspaceTypeIcon from './WorkspaceTypeIcon.jsx'
import ProjectMenu from './ProjectMenu.jsx'

export default function ProjectCreateButton({ onCreated, showLabel = false }) {
  const { manifest, methods, disabledReason } = useProjectCreation()
  const handle = useWorkspaceContextStore(state => state.handle)
  const [methodId, setMethodId] = useState(null)
  const method = methods.find(item => item.id === methodId)

  return (
    <div className='project-create-anchor'>
      <ProjectMenu
        className={
          showLabel
            ? 'extensions-button extensions-button--primary project-create'
            : 'icon-btn project-create'
        }
        label='Add project'
        title={disabledReason}
        disabled={Boolean(disabledReason)}
        trigger={
          showLabel ? '+ Add project' : <WorkspaceTypeIcon kind='new-folder' />
        }
      >
        {methods.map(item => (
          <button
            key={item.id}
            type='button'
            role='menuitem'
            disabled={Boolean(disabledReason)}
            onClick={() => setMethodId(item.id)}
          >
            <WorkspaceTypeIcon kind={item.icon} />
            {item.label}
          </button>
        ))}
      </ProjectMenu>
      {method &&
        createPortal(
          <WorkspaceCreateDialog
            method={method}
            profile={manifest.profile}
            startDir={handle?.environmentId === 'local' ? handle.cwd : '.'}
            onClose={() => setMethodId(null)}
            onCreated={workspace => {
              setMethodId(null)
              onCreated?.(workspace)
            }}
          />,
          document.body,
        )}
    </div>
  )
}
