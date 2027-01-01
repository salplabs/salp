import type { AssetChange } from '@salplabs/asset-source'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import {
  saveDocument,
  type SavedBinary,
  type SavedDocument,
  type SaveResult
} from '~/utils/documentWriter'
import { nullIfMissing } from '~/utils/notFound'
import {
  assetKindOf,
  ensureProjectParentDirectories,
  writeProjectAsset
} from '~/utils/projectAssetWriter'
import {
  StaleProjectOperation,
  turnsOf,
  type CaptureFileChangeNotifications,
  type ProjectLifetime,
  type ProjectOperation
} from '~/utils/projectOperation'
import { dispatchWorkspaceMutations } from '~/utils/workspaceEvents'

export type ProjectSavesOptions = {
  lifetime: ProjectLifetime
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange: (change: Omit<AssetChange, 'revision'>) => void
  scheduleWatchBuild: (path?: string) => void
  refreshGitStatus?: (options?: { fresh?: boolean }) => Promise<unknown>
  markProjectIndexDirty: () => void
  refreshProjectContext: (source?: string) => Promise<void>
}

/** A failure in a project that is closed by now has nothing to do with the one that is open. */
async function whileOpen<T>(operation: ProjectOperation, work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (operation.isCurrent() || isOperationRetired(error)) throw error
    console.error('[salp] Retired project save failed', error)
    throw new StaleProjectOperation()
  }
}

/** Writes documents and binary files of the open project, and tells everybody who reads them. */
export function useProjectSaves(options: ProjectSavesOptions) {
  function capture() {
    const operation = options.lifetime.capture()
    if (!operation?.isCurrent()) throw new Error('No project is open.')
    return { operation, notify: options.captureFileChangeNotifications(operation) }
  }

  async function saveText(document: SavedDocument, text: string): Promise<SaveResult> {
    const { operation, notify } = capture()
    const { controller, fs, project } = operation

    async function publish(path: string): Promise<void> {
      await turnsOf(project.session).enqueue(() => {
        // The session has the edits made since the save already, and has to keep them.
        const { source } = document.snapshot()
        const isSaved = source === text
        return dispatchWorkspaceMutations(
          {
            session: project.session,
            fs,
            isCurrent: operation.isCurrent,
            notifyLsp: (path, source, revision) =>
              isSaved ? notify(path, source, { revision }) : notify(path, source),
            scheduleWatch: () => options.scheduleWatchBuild(path)
          },
          [{ kind: isSaved ? 'save' : 'change', path, content: source }]
        )
      })
      // After the write, and fresh: a read already in flight predates it. Editors'
      // change gutters switch a newly changed file's base to the index from this.
      void options.refreshGitStatus?.({ fresh: true })
      if (path === 'config.json') await options.refreshProjectContext(text)
      operation.assertCurrent()
      options.markProjectIndexDirty()
    }

    return whileOpen(operation, () =>
      saveDocument(document, text, {
        controller,
        read: path => nullIfMissing(() => fs.readText(path)),
        async write(path, text) {
          // A first save may target a folder that does not exist yet.
          await ensureProjectParentDirectories(fs, path)
          await fs.writeText(path, text)
        },
        publish: path => whileOpen(operation, () => publish(path))
      })
    )
  }

  async function saveBytes(file: SavedBinary, bytes: Uint8Array): Promise<void> {
    const { operation, notify } = capture()
    const { controller, fs, sources, project, isCurrent } = operation
    const { path } = file
    await whileOpen(operation, () =>
      controller.write(path, async () => {
        await file.checkDisk?.()
        await writeProjectAsset({
          sources,
          fs,
          isCurrent,
          hasNewerEdits: file.hasNewerEdits,
          session: project.session,
          path,
          content: bytes,
          kind: assetKindOf(path),
          notifyWorkspaceFileChange: notify,
          emitAssetChange: options.emitAssetChange,
          scheduleWatchBuild: options.scheduleWatchBuild,
          markProjectIndexDirty: options.markProjectIndexDirty,
          refreshGitStatus: options.refreshGitStatus
        })
        await turnsOf(project.session).enqueue(async () => {
          if (isCurrent() && !file.hasNewerEdits?.())
            await project.session.applyChanges([{ path, kind: 'upsert' }])
        })
        operation.assertCurrent()
      })
    )
  }

  return { saveText, saveBytes }
}

export type ProjectSaves = ReturnType<typeof useProjectSaves>
