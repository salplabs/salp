import { createSignal, getOwner, onCleanup } from '@solidjs/signals'
import { isProjectPathEqualOrUnder } from '@salplabs/ide-runtime/browser/shell'
import type { ProjectTrashEntry } from '@salplabs/ide-runtime/browser/trash'
import type { SidebarHost, SidebarProjectOperation } from '~/shared/sidebarHost'
import { taskProgress } from '~/shared/taskProgress'
import { parentPath } from '~/utils/fileTree'
import { preferenceSnapshot } from '~/utils/idePreferences'
import type { useExplorerTree } from './useExplorerTree'

/** Loads when the trash is opened, or swept a moment after the start. */
const projectTrash = () => import('@salplabs/ide-runtime/browser/trash')

/** What was deleted from the project, and how it comes back or goes for good. */
export function useExplorerTrash(options: {
  host: SidebarHost
  tree: ReturnType<typeof useExplorerTree>
  reveal: (path: string, focus?: boolean) => void
  /** Shows the explorer as busy until the returned function is called. */
  beginPending: () => () => void
}) {
  const { host, tree, beginPending } = options
  let active = true
  const trashOpen = createSignal(false)
  const trashEntries = createSignal<ProjectTrashEntry[]>([])
  const trashError = createSignal<string | null>(null)
  let trashOwner: SidebarProjectOperation | null = null
  let acceptedTrashEntries: ProjectTrashEntry[] = []
  let trashVisible = false
  let trashWriting = false
  let trashIntent = 0
  let trashRequest = 0
  function setTrashOpen(open: boolean) {
    if (!active) return
    trashVisible = open
    trashOpen[1](() => open)
    if (!open) {
      trashIntent++
      trashOwner = null
      acceptedTrashEntries = []
      trashRequest++
      trashEntries[1](() => [])
      trashError[1](() => null)
    } else {
      void sweepTrash()
      void refreshTrash()
    }
  }
  async function refreshTrash() {
    if (!active || !trashVisible) return
    const owner = host.captureProjectOperation()
    if (!owner) return
    trashOwner = owner
    acceptedTrashEntries = []
    const intent = trashIntent,
      request = ++trashRequest
    const isCurrent = () => active && trashVisible && intent === trashIntent && owner.isCurrent()
    try {
      const { listProjectTrash } = await projectTrash()
      const listing = await listProjectTrash(owner.fs, { isCurrent })
      if (request !== trashRequest || !isCurrent()) return
      acceptedTrashEntries = listing.entries
      trashEntries[1](() => listing.entries)
      trashError[1](() => (listing.problems.length ? listing.problems.join('\n') : null))
    } catch (error) {
      if (request === trashRequest && isCurrent())
        trashError[1](() => (error instanceof Error ? error.message : String(error)))
    }
  }
  async function restoreTrash(id: string, to?: string) {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const entry = acceptedTrashEntries.find(entry => entry.id === id)
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (trashWriting || !isCurrent() || !owner || !fs || !entry) return
    const path = to ?? entry.path
    const draftMessage =
      'Close editors at the restore destination before restoring; their drafts will be preserved.'
    const hasDestinationEditor = () =>
      host.openEditors.some(editor => isProjectPathEqualOrUnder(editor.path, path))
    if (hasDestinationEditor()) {
      trashError[1](() => draftMessage)
      return
    }
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Restore from Trash',
      icon: 'undo',
      detail: entry.path
    })
    try {
      const { restoreProjectTrash } = await projectTrash()
      const restored = await owner.runWrite(() =>
        restoreProjectTrash(owner.fs, id, {
          to: path,
          scope: fs,
          isCurrent,
          publish: async restored => {
            task.update({ detail: `Refreshing ${restored}` })
            // Publish admitted disk effects through the captured project before
            // releasing its recovery copy, even if publication itself fails.
            if (hasDestinationEditor()) throw new Error(draftMessage)
            await owner.run(() =>
              host.notifyMutation({
                kind: 'copy',
                path: entry.path,
                to: restored,
                requirePublication: true
              })
            )
            await owner.run(() => tree.refreshDirectories([parentPath(restored)]))
          }
        })
      )
      if (!isCurrent()) return
      options.reveal(restored, true)
      await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (owner.isCurrent())
        await owner.run(() => tree.refreshDirectories([parentPath(path)])).catch(() => {})
      if (isCurrent()) trashError[1](() => (error instanceof Error ? error.message : String(error)))
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  async function purgeTrash(id: string) {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (
      trashWriting ||
      !isCurrent() ||
      !owner ||
      !fs ||
      !acceptedTrashEntries.some(entry => entry.id === id)
    )
      return
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Delete Trash item',
      icon: 'trash-2',
      detail: acceptedTrashEntries.find(entry => entry.id === id)?.path
    })
    try {
      const { purgeProjectTrash } = await projectTrash()
      await owner.runWrite(() => purgeProjectTrash(owner.fs, id, { scope: fs, isCurrent }))
      if (isCurrent()) await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (isCurrent()) trashError[1](() => (error instanceof Error ? error.message : String(error)))
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  async function emptyTrash() {
    const owner = trashOwner,
      fs = host.fs,
      intent = trashIntent
    const isCurrent = () => active && trashVisible && intent === trashIntent && !!owner?.isCurrent()
    if (trashWriting || !isCurrent() || !owner || !fs) return
    const ids = acceptedTrashEntries.map(entry => entry.id)
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start({
      label: 'Empty Trash',
      icon: 'trash-2',
      completed: 0,
      total: ids.length
    })
    let completed = 0
    try {
      const { purgeProjectTrash } = await projectTrash()
      for (const id of ids) {
        if (!isCurrent()) break
        task.update({ detail: acceptedTrashEntries.find(entry => entry.id === id)?.path })
        await owner.runWrite(() => purgeProjectTrash(owner.fs, id, { scope: fs, isCurrent }))
        task.update({ completed: ++completed })
      }
      if (isCurrent()) await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (isCurrent()) {
        trashError[1](() => (error instanceof Error ? error.message : String(error)))
        await refreshTrash()
      }
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  /** Apply the Project Trash retention preference; failures are retried by the next sweep. */
  async function sweepTrash() {
    const days = preferenceSnapshot().trashRetentionDays
    const owner = active && days > 0 ? host.captureProjectOperation() : null
    const fs = host.fs
    if (!owner || !fs) return
    try {
      const { purgeExpiredProjectTrash } = await projectTrash()
      const purged = await owner.runWrite(() =>
        purgeExpiredProjectTrash(owner.fs, days, {
          scope: fs,
          isCurrent: () => active && owner.isCurrent()
        })
      )
      if (purged && active && trashVisible && owner.isCurrent()) await refreshTrash()
    } catch {
      /* stale project or storage busy */
    }
  }
  if (getOwner())
    onCleanup(() => {
      setTrashOpen(false)
      active = false
    })
  return {
    trashOpen,
    trashEntries,
    trashError,
    setTrashOpen,
    refreshTrash,
    restoreTrash,
    purgeTrash,
    emptyTrash,
    sweepTrash
  }
}
