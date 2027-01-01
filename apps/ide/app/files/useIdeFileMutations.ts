import { createEntryWriter, type EntryChange, type ProjectFilePublisher } from './projectFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { NotificationSink } from '~/shell/notifications/notifications'
import type { IdeDocuments } from './useIdeDocuments'

export function useIdeFileMutations(options: {
  lifetime: ProjectLifetime
  documents: IdeDocuments
  publisher: Omit<ProjectFilePublisher, 'emitAssetChange'>
  /**
   * Finds what names `from` by path. Call what it returns after the move to make that name `to`;
   * it is false if some of it could not.
   */
  updateFileReferences: (from: string, to: string) => Promise<() => Promise<boolean>>
  toast: NotificationSink
}) {
  const { lifetime, documents, publisher, updateFileReferences, toast } = options

  const { begin, applyExplorerMutation } = createEntryWriter(lifetime, documents, publisher)

  /**
   * A rename, move or delete the user asked for on the file itself. The files
   * naming it follow it; a rename that starts from a name in the source brings
   * its own reference edits and uses {@link applyExplorerMutation}.
   */
  async function applyUserMutation(payload: EntryChange) {
    if (payload.kind !== 'rename') return applyExplorerMutation(payload)
    const command = begin()
    const { isCurrent, assertCurrent } = command.operation
    const warn = (description: string) =>
      toast.add({ title: 'References were not updated', description, color: 'warning' })
    let updateReferences: (() => Promise<boolean>) | undefined
    let failure: unknown
    try {
      updateReferences = await updateFileReferences(payload.path, payload.to)
    } catch (err) {
      failure = err
    }
    assertCurrent()
    let hasMoved = false
    try {
      await applyExplorerMutation(payload, command, () => {
        hasMoved = true
      })
    } finally {
      if (hasMoved && isCurrent()) {
        try {
          if (updateReferences && !(await updateReferences()))
            failure = `Files that changed in the meantime still name “${payload.path}”.`
        } catch (error) {
          failure = error
        }
        if (failure && isCurrent())
          warn(failure instanceof Error ? failure.message : String(failure))
      }
    }
  }

  return { applyExplorerMutation, applyUserMutation }
}
