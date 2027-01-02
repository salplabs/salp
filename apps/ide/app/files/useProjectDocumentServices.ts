import { createClosing, type ClosingOptions } from './closing'
import { useWorkspaceRecovery } from '~/workbench/recovery/useWorkspaceRecovery'
import { useProjectOverlays, type ProjectOverlaysOptions } from './useProjectOverlays'
import { useProjectSaves, type ProjectSavesOptions } from './useProjectSaves'
import type { ProjectSelection } from '~/project/projectOperation'

type ProjectDocumentDependencies = Omit<
  ClosingOptions & ProjectOverlaysOptions & ProjectSavesOptions,
  'flushOverlays' | 'recovery'
> & {
  workspace: ProjectSelection
}

/** Publishes, saves, closes and recovers the documents of the project. */
export function useProjectDocumentServices(options: ProjectDocumentDependencies) {
  const { workspace, documents } = options
  const overlays = useProjectOverlays(options)
  const saves = useProjectSaves(options)
  const recovery = useWorkspaceRecovery({
    documents,
    workspace,
    publishBinary: (path, bytes, dirty) => overlays.publish({ path, bytes, dirty }),
    report: (message, recovered) =>
      options.toast.add({
        title: recovered ? 'Workspace recovered' : 'Workspace recovery',
        description: message,
        color: recovered ? 'success' : 'warning'
      })
  })
  const closing = createClosing({ ...options, recovery, flushOverlays: overlays.flush })
  return {
    closing,
    flushOverlays: overlays.flush,
    recovery,
    publish: overlays.publish,
    saves
  }
}
