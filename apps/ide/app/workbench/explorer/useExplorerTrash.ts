import { createSignal, getOwner, onCleanup } from '@solidjs/signals'
import { isProjectPathEqualOrUnder } from '@salplabs/ide-runtime/browser/shell'
import type { ProjectTrashEntry } from '@salplabs/ide-runtime/browser/trash'
import type { ExplorerHost } from './explorerHost'
import type { SidebarProjectOperation } from '~/shell/sidebar/sidebarHost'
import { Cell } from '~/shared/cell'
import { taskProgress } from '~/shell/taskProgress'
import { studioFileMoves } from '../editor/studioFiles'
import { parentPath } from './fileTree'
import { preferenceSnapshot } from '~/settings/preferences'
import type { useExplorerTree } from './useExplorerTree'

/** Loads when the trash is opened, or swept a moment after the start. */
const projectTrash = () => import('@salplabs/ide-runtime/browser/trash')

/** What was deleted from the project, and how it comes back or goes for good. */
export function useExplorerTrash(options: {
  host: Pick<ExplorerHost, 'fs' | 'openEditors' | 'captureProjectOperation' | 'applyMutation'>
  tree: Pick<ReturnType<typeof useExplorerTree>, 'refreshDirectories'>
  reveal: (path: string, focus?: boolean) => void
  /** Shows the explorer as busy until the returned function is called. */
  beginPending: () => () => void
}) {
  const { host, tree, beginPending } = options
  let active = true
  const dialog = new Cell<object | null>(null)
  type Listing = { owner: SidebarProjectOperation; entries: ProjectTrashEntry[]; ready: boolean }
  const listing = new Cell<Listing | null>(null)
  const [trashError, setTrashError] = createSignal<string | null>(null)
  let trashWriting = false
  function setTrashOpen(open: boolean) {
    if (!active) return
    if (!open) {
      dialog.set(null)
      listing.set(null)
      setTrashError(null)
    } else {
      if (!dialog.now) dialog.set({})
      void sweepTrash()
      void refreshTrash()
    }
  }

  async function refreshTrash() {
    const opened = dialog.now
    if (!opened) return
    const owner = host.captureProjectOperation()
    if (!owner) return
    // Keep the previous rows visible, but only a successful read authorizes a write.
    const request = { owner, entries: listing.now?.entries ?? [], ready: false }
    listing.set(request)
    const isCurrent = () => dialog.now === opened && owner.isCurrent()
    try {
      const { listProjectTrash } = await projectTrash()
      const { entries, problems } = await listProjectTrash(owner.fs, { isCurrent })
      if (listing.now !== request || !isCurrent()) return
      listing.set({ owner, entries, ready: true })
      setTrashError(problems.length ? problems.join('\n') : null)
    } catch (error) {
      if (listing.now === request && isCurrent())
        setTrashError(error instanceof Error ? error.message : String(error))
    }
  }

  function writable() {
    const opened = dialog.now
    const current = listing.now
    const fs = host.fs
    if (!opened || !current?.ready || trashWriting || !fs || !current.owner.isCurrent()) return
    const { owner, entries } = current
    return { owner, entries, fs, isCurrent: () => dialog.now === opened && owner.isCurrent() }
  }

  async function restoreTrash(id: string, to?: string) {
    const write = writable()
    if (!write) return
    const { owner, entries, fs, isCurrent } = write
    const entry = entries.find(entry => entry.id === id)
    if (!entry) return
    const path = to ?? entry.path
    const draftMessage =
      'Close editors at the restore destination before restoring; their drafts will be preserved.'
    const hasDestinationEditor = (path: string) =>
      host.openEditors.some(editor => isProjectPathEqualOrUnder(editor.path, path))
    if (hasDestinationEditor(path)) {
      setTrashError(draftMessage)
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
          companionMoves: studioFileMoves(entry.path, path, entry.kind === 'directory'),
          checkDestination(restored) {
            if (hasDestinationEditor(restored)) throw new Error(draftMessage)
          },
          scope: fs,
          isCurrent,
          publish: async restored => {
            task.update({ detail: `Refreshing ${restored}` })
            // Publish admitted disk effects through the captured project before
            // releasing its recovery copy, even if publication itself fails.
            if (hasDestinationEditor(restored)) throw new Error(draftMessage)
            await owner.run(() => host.applyMutation({ kind: 'rescan', path: restored }))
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
      if (isCurrent()) await refreshTrash()
      if (isCurrent()) setTrashError(error instanceof Error ? error.message : String(error))
    } finally {
      task.finish()
      trashWriting = false
      finish()
    }
  }
  async function purge(target: { id: string } | 'all') {
    const write = writable()
    if (!write) return
    const { owner, entries, fs, isCurrent } = write
    const single = target === 'all' ? undefined : entries.find(entry => entry.id === target.id)
    if (target !== 'all' && !single) return
    trashWriting = true
    const finish = beginPending()
    const task = taskProgress.start(
      single
        ? { label: 'Delete Trash item', icon: 'trash-2', detail: single.path }
        : { label: 'Empty Trash', icon: 'trash-2', completed: 0, total: entries.length }
    )
    try {
      const { purgeProjectTrash } = await projectTrash()
      let completed = 0
      for (const entry of single ? [single] : entries) {
        if (!isCurrent()) break
        if (!single) task.update({ detail: entry.path })
        await owner.runWrite(() => purgeProjectTrash(owner.fs, entry.id, { scope: fs, isCurrent }))
        if (!single) task.update({ completed: ++completed })
      }
      if (isCurrent()) await refreshTrash()
    } catch (error) {
      if (owner.isCurrent()) task.fail(error)
      if (isCurrent()) {
        setTrashError(error instanceof Error ? error.message : String(error))
        if (!single) await refreshTrash()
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
      if (purged && dialog.now && owner.isCurrent()) await refreshTrash()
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
    trashOpen: () => !!dialog.value,
    trashEntries: () => listing.value?.entries ?? [],
    trashError,
    setTrashOpen,
    refreshTrash,
    restoreTrash,
    purgeTrash: (id: string) => purge({ id }),
    emptyTrash: () => purge('all'),
    sweepTrash
  }
}
