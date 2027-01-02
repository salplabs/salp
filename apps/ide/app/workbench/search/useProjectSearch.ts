import { onCleanup } from '@solidjs/signals'
import {
  createProjectSearch,
  type ProjectSearchMatch,
  type ProjectSearchQuery
} from '@salplabs/ide-runtime/browser'
import { resolveWebProjectDirectoryHandle } from '@salplabs/ide-runtime/browser/hub'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createProjectSearchRead } from './createProjectSearchRead'
import type { WorkspaceDocuments } from '~/files/useWorkspaceDocuments'
import { taskProgress, updateWorkspaceTask } from '~/shell/taskProgress'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { ProjectLifetime } from '~/project/projectOperation'

/** Finds and replaces text in the files of the project, for the sidebar and the agent. */
export function useProjectSearch(options: {
  lifetime: ProjectLifetime
  documents: WorkspaceDocuments
  toast: NotificationSink
  markProjectIndexDirty: () => void
}) {
  const { lifetime, documents, toast, markProjectIndexDirty } = options

  const searchRead = createProjectSearchRead({
    capture: lifetime.capture,
    async find(operation, query, current) {
      const search = await operation.run(() => projectSearchHandle(operation.project))
      if (!current()) return []
      return operation.run(() => search.find(query, { supersede: true }))
    }
  })
  const searchLoading = () => searchRead.state().loading
  const searchError = () => searchRead.state().error
  const searchMatches = () => searchRead.state().matches

  let activeSearch: {
    project: OpenedProject
    promise: ReturnType<typeof createProjectSearch>
  } | null = null
  function releaseSearch() {
    const previous = activeSearch
    activeSearch = null
    if (previous)
      void previous.promise
        .then(search => search.dispose?.())
        .catch(error => console.error('Could not close project search', error))
  }
  function clearProjectSearch() {
    // Retire publication without disposing the shared handle or interrupting
    // a replacement already admitted by the document controller.
    searchRead.clear()
  }
  onCleanup(
    lifetime.onEnd(() => {
      clearProjectSearch()
      releaseSearch()
    })
  )
  onCleanup(releaseSearch)

  function projectSearchHandle(opened: OpenedProject) {
    if (activeSearch?.project === opened) return activeSearch.promise
    releaseSearch()
    const promise = createProjectSearchHandle(opened)
    activeSearch = { project: opened, promise }
    void promise.catch(() => {
      if (activeSearch?.promise === promise) activeSearch = null
    })
    return promise
  }

  async function createProjectSearchHandle(opened: OpenedProject) {
    const operation = lifetime.capture()
    if (!operation || operation.project !== opened) throw new Error('Workspace operation is stale')
    const directoryHandle =
      opened.origin === 'native' ? undefined : await resolveWebProjectDirectoryHandle(opened)
    operation.assertCurrent()
    if (opened.origin !== 'native' && !directoryHandle) {
      throw new Error('Project folder permission is unavailable.')
    }
    return createProjectSearch({
      rootPath: opened.origin === 'native' ? opened.locationKey : undefined,
      directoryHandle: directoryHandle ?? undefined,
      async readSource(path) {
        return operation.readCanonicalText(path)
      },
      overlayPaths: () =>
        operation.isCurrent() ? documents.resources.documents().map(({ path }) => path) : []
    })
  }

  async function findProjectMatches(query: ProjectSearchQuery): Promise<ProjectSearchMatch[]> {
    const operation = lifetime.capture()
    if (!operation) return []
    const search = await operation.run(() => projectSearchHandle(operation.project))
    return operation.run(() => search.find(query))
  }

  const onProjectSearch = searchRead.search

  async function onProjectReplace(
    payload: ProjectSearchQuery,
    replacement: string,
    paths: readonly string[]
  ) {
    const operation = lifetime.capture()
    if (!operation) return
    const opened = operation.project
    const admission = searchRead.beginReplacement(operation)
    if (!admission) return
    const isCurrent = admission.current
    let failure: string | null = null
    const task = taskProgress.start({
      label: 'Replace All',
      icon: 'edit',
      detail: `Planning replacements in ${paths.length} files`
    })
    try {
      const search = await projectSearchHandle(opened)
      if (!isCurrent()) return
      task.update({ detail: `Planning and staging replacements in ${paths.length} files` })
      const count = await operation.controller.replace(
        [...paths],
        payload,
        replacement,
        async (...args) => {
          const plan = await search.planReplace(...args)
          if (!isCurrent()) throw new Error('Workspace operation is stale')
          return plan
        },
        progress => {
          if (isCurrent()) updateWorkspaceTask(task, progress)
        }
      )
      if (!isCurrent()) return
      if (count > 0) markProjectIndexDirty()
      toast.add({
        title: `Replaced in ${count} file${count === 1 ? '' : 's'}`,
        description: 'Changes are unsaved — review them in the editor and save.',
        color: 'success',
        icon: 'i-lucide-replace-all'
      })
      task.update({ detail: 'Refreshing search results', total: undefined })
      await onProjectSearch(payload)
    } catch (error) {
      if (isCurrent()) {
        failure = error instanceof Error ? error.message : String(error)
        task.fail(error)
      }
    } finally {
      task.finish()
      admission.finish(failure)
    }
  }

  return {
    searchLoading,
    searchError,
    searchMatches,
    findProjectMatches,
    clearProjectSearch,
    onProjectSearch,
    onProjectReplace
  }
}
