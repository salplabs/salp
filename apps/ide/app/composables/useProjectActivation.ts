import { onCleanup } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { useProjectWorkspace } from './useProjectWorkspace'
import { useInitialWorkspaceRestore } from './useInitialWorkspaceRestore'

type Workspace = Pick<
  ReturnType<typeof useProjectWorkspace>,
  'initialProjectPlan' | 'currentProject' | 'openProject' | 'subscribeProjectChange'
>
export type ProjectActivationDependencies = {
  workspace: Workspace
  recovery: {
    open(project: OpenedProject, hooks?: { layoutRestored?: () => void }): Promise<void>
    prefetch?(project: Pick<OpenedProject, 'origin' | 'locationKey'>): void
  }
  report(cause: unknown): void
}

/** Activation admission is canonical; the graph publishes restoration readiness once the saved layout is back. */
export function useProjectActivation({
  workspace,
  recovery,
  report
}: ProjectActivationDependencies) {
  let recoveryFlight: Promise<void> = Promise.resolve()
  const stop = workspace.subscribeProjectChange((_previous, opened) => {
    // Subscribe synchronously: the initial restore cannot finish before recovery
    // has admitted the exact project selected by the workspace owner.
    // The workbench is usable once saved tabs are published; draft replay and
    // flushes keep running behind it, so they only gate restore on failure paths.
    recoveryFlight = opened
      ? new Promise<void>((resolve, reject) => {
          recovery.open(opened, { layoutRestored: resolve }).then(resolve, reject)
        })
      : Promise.resolve()
  })
  onCleanup(stop)
  return useInitialWorkspaceRestore({
    restore: async signal => {
      const entry = await workspace.initialProjectPlan
      if (!signal.aborted && !workspace.currentProject() && entry) {
        // The saved tabs do not depend on the opened project: read them meanwhile.
        recovery.prefetch?.(entry)
        await workspace.openProject(entry.id)
      }
    },
    afterRestore: () => recoveryFlight,
    onError: report
  })
}
