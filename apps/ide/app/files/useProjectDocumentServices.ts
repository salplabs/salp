import type { NotificationSink } from '~/utils/notifications'
import { createClosing, type ClosingOptions } from '~/files/closing'
import { useWorkspaceRecovery } from '../project/useWorkspaceRecovery'
import { useProjectOverlays, type ProjectOverlaysOptions } from './useProjectOverlays'
import { useProjectSaves, type ProjectSavesOptions } from './useProjectSaves'
import {
  useProjectActivation,
  type ProjectActivationDependencies
} from '../project/useProjectActivation'
import type { ProjectSelection } from '~/utils/projectOperation'

type Workspace = ProjectSelection & ProjectActivationDependencies['workspace']
type ProjectDocumentDependencies = Omit<
  ClosingOptions & ProjectOverlaysOptions & ProjectSavesOptions,
  'flushOverlays' | 'overlays' | 'recovery' | 'workspace'
> & {
  workspace: Workspace & ClosingOptions['workspace']
  toast: NotificationSink
}

/** Publishes, saves, closes and recovers the documents of the project. */
export function useProjectDocumentServices(options: ProjectDocumentDependencies) {
  const { workspace, documents } = options
  const overlays = useProjectOverlays(options)
  const saves = useProjectSaves(options)
  const recovery = useWorkspaceRecovery({
    documents,
    workspace,
    flushEditors: async () => {
      await Promise.all(documents.tabs().map(tab => options.editor()?.flushTab(tab.id)))
    },
    publishBinary: (path, bytes, dirty) => overlays.publish({ path, bytes, dirty }),
    report: (message, recovered) =>
      options.toast.add({
        title: recovered ? 'Workspace recovered' : 'Workspace recovery',
        description: message,
        color: recovered ? 'success' : 'warning'
      })
  })
  const closing = createClosing({ ...options, recovery, flushOverlays: overlays.flush })
  const activation = useProjectActivation({
    workspace,
    recovery,
    report: cause => console.error('[salp] Initial workspace restore failed', cause)
  })
  return {
    closing,
    flushOverlays: overlays.flush,
    recovery,
    activation,
    publish: overlays.publish,
    saves
  }
}
