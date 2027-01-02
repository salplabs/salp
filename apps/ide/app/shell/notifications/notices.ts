import { createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { Accessor } from '@solidjs/signals'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'
import type { useWorkspaceRecovery } from '~/workbench/recovery/useWorkspaceRecovery'
import type { useOpenedFileConflicts } from '~/files/useOpenedFileConflicts'

export type NoticeDependencies = {
  library: {
    readonly workspace: Pick<ReturnType<typeof useProjectWorkspace>, 'project'>
    readonly recovery: Pick<
      ReturnType<typeof useWorkspaceRecovery>,
      | 'retainedPaths'
      | 'conflictPaths'
      | 'error'
      | 'busy'
      | 'conflictChoices'
      | 'resolveConflict'
      | 'retry'
      | 'download'
      | 'discardRetained'
    >
  }
  files: {
    readonly conflicts: Pick<
      ReturnType<typeof useOpenedFileConflicts>,
      'choices' | 'error' | 'busy' | 'resolve'
    >
  }
  editor: {
    readonly documents: Pick<WorkspaceDocuments, 'activationRevision'> & {
      readonly resources: Pick<WorkspaceDocuments['resources'], 'forPath'>
    }
  }
  shell: { readonly hasProject: Accessor<boolean> }
}

/** What needs a decision before work continues: recovered drafts, and files changed on disk. */
export function createNotices(
  { library, files, editor, shell }: NoticeDependencies,
  reportError: (cause: unknown) => void
) {
  const { recovery } = library
  const { conflicts } = files
  const retainedPaths = recovery.retainedPaths
  const paths = createMemo(() => [...new Set([...retainedPaths(), ...recovery.conflictPaths()])])
  const contents = createMemo(() =>
    JSON.stringify(
      [...paths(), ...conflicts.choices().map(choice => choice.path)].map(path => [
        path,
        editor.documents.resources.forPath(path).map(resource => resource.revision.value)
      ])
    )
  )
  /** Changes with the project and with each file named here: an earlier decision is void. */
  const revision = createMemo<number>((previous = 0) => {
    library.workspace.project()
    editor.documents.activationRevision()
    contents()
    return previous + 1
  })
  const [pending, setPending] = createSignal(() => (revision(), false))
  let active = true
  onCleanup(() => {
    active = false
  })

  async function run(action: () => unknown) {
    const at = untrack(revision)
    if (!active || untrack(pending)) return
    setPending(true)
    const current = () => active && untrack(revision) === at
    try {
      await action()
    } catch (cause) {
      if (current()) reportError(cause)
    } finally {
      if (current()) setPending(false)
    }
  }
  return {
    revision,
    recovery: {
      error: () => (shell.hasProject() ? recovery.error() : null),
      /** Every file with a retained draft or a conflict. */
      paths: () => (shell.hasProject() ? paths() : []),
      retainedPaths,
      conflicts: recovery.conflictChoices,
      busy: () => recovery.busy() || pending(),
      retry: () => run(recovery.retry),
      download: () => run(recovery.download),
      discard: () => run(recovery.discardRetained),
      resolve: (path: string, useDisk: boolean) =>
        run(() => recovery.resolveConflict(path, useDisk))
    },
    files: {
      error: conflicts.error,
      choices: conflicts.choices,
      busy: () => conflicts.busy() || pending(),
      resolve: (path: string, useDisk: boolean) => run(() => conflicts.resolve(path, useDisk))
    }
  }
}
export type Notices = ReturnType<typeof createNotices>
