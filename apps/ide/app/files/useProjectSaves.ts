import { projectChanges } from './projectChanges'
import type { AssetChange } from '@salplabs/asset-source'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import {
  saveDocument,
  type SavedBinary,
  type SavedDocument,
  type SaveResult
} from './documentWriter'
import { nullIfMissing } from './notFound'
import {
  assetKindOf,
  changesFileList,
  ensureProjectParentDirectories,
  writeProjectAsset
} from './projectAssetWriter'
import {
  StaleProjectOperation,
  type CaptureFileChangeNotifications,
  type ProjectLifetime,
  type ProjectOperation
} from '~/project/projectOperation'

export type ProjectSavesOptions = {
  lifetime: ProjectLifetime
  captureFileChangeNotifications: CaptureFileChangeNotifications
  emitAssetChange: (change: Omit<AssetChange, 'revision'>) => void
  scheduleWatchBuild: (path?: string) => void
  refreshGitStatus?: (options?: { fresh?: boolean }) => Promise<unknown>
  fileListChanged: () => void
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

  function saveText(document: SavedDocument, text: string): SaveResult {
    const { operation, notify } = capture()
    const { controller, fs, project } = operation

    let created = false
    async function publish(path: string): Promise<void> {
      await projectChanges(project.session).publish(
        {
          fs,
          isCurrent: operation.isCurrent,
          notifyLsp: (path, source, revision) =>
            source === text ? notify(path, source, { revision }) : notify(path, source),
          scheduleWatch: () => options.scheduleWatchBuild(path)
        },
        [{ kind: 'save', path, content: text, document }]
      )
      // After the write, and fresh: a read already in flight predates it. Editors'
      // change gutters switch a newly changed file's base to the index from this.
      void options.refreshGitStatus?.({ fresh: true })
      if (path === 'config.json') await options.refreshProjectContext(text)
      operation.assertCurrent()
      if (changesFileList(path, created)) options.fileListChanged()
    }

    return saveDocument(document, text, {
      controller,
      async read(path) {
        const disk = await whileOpen(operation, () => nullIfMissing(() => fs.readText(path)))
        created = disk === null
        return disk
      },
      write: (path, text) =>
        whileOpen(operation, async () => {
          // A first save may target a folder that does not exist yet.
          await ensureProjectParentDirectories(fs, path)
          await fs.writeText(path, text)
        }),
      publish: path => whileOpen(operation, () => publish(path))
    })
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
          fileListChanged: options.fileListChanged,
          refreshGitStatus: options.refreshGitStatus
        })
        await projectChanges(project.session).apply(() =>
          isCurrent() && !file.hasNewerEdits?.() ? [{ path, kind: 'upsert' }] : []
        )
        operation.assertCurrent()
      })
    )
  }

  return { saveText, saveBytes }
}

export type ProjectSaves = ReturnType<typeof useProjectSaves>
