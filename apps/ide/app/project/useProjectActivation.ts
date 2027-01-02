import { onCleanup } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { ProjectWorkspace } from './useProjectWorkspace'
import { useInitialWorkspaceRestore } from './useInitialWorkspaceRestore'

type Workspace = Pick<
  ProjectWorkspace,
  'initialProjectPlan' | 'project' | 'projectNow' | 'openProject' | 'subscribeProjectChange'
>
export type ProjectActivationDependencies = {
  workspace: Workspace
  recovery: {
    open(project: OpenedProject, hooks?: { layoutRestored?: () => void }): Promise<void>
    prefetch?(project: Pick<OpenedProject, 'origin' | 'locationKey'>): void
  }
  report(cause: unknown): void
}

/** Startup waits for saved tabs. Drafts can finish loading while the editor is usable. */
export function useProjectActivation({
  workspace,
  recovery,
  report
}: ProjectActivationDependencies) {
  let recoveryFlight: Promise<void> = Promise.resolve()
  const stop = workspace.subscribeProjectChange((_previous, opened) => {
    recoveryFlight = opened
      ? new Promise<void>((resolve, reject) => {
          recovery.open(opened, { layoutRestored: resolve }).then(resolve, reject)
        })
      : Promise.resolve()
  })
  onCleanup(stop)
  const activation = useInitialWorkspaceRestore({
    restore: async signal => {
      const entry = await workspace.initialProjectPlan
      if (!signal.aborted && !workspace.projectNow() && entry) {
        // The saved tabs do not depend on the opened project: read them meanwhile.
        recovery.prefetch?.(entry)
        await workspace.openProject(entry.id)
      }
    },
    afterRestore: () => recoveryFlight,
    onError: report
  })
  const restorePhase = (): 'idle' | 'opening' | 'tabs' => {
    if (!activation.pending()) return 'idle'
    return workspace.project() ? 'tabs' : 'opening'
  }
  return { ...activation, restorePhase }
}
