import { projectChanges } from './projectChanges'
import type { AssetChange } from '@salplabs/asset-source'
import { isOperationRetired } from '@salplabs/ide-core/workspace'
import type { SavedBinary, SavedDocument, SaveResult } from './documentWriter'
import {
  assetKindOf,
  changesFileList,
  ensureProjectParentDirectories,
  writeProjectAsset
} from './projectAssetWriter'
import {
  StaleProjectOperation,
  type CaptureFileChangeNotifications,
  type ProjectLifetime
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

/** Writes documents and binary files of the open project, and tells everybody who reads them. */
export function useProjectSaves(options: ProjectSavesOptions) {
  function capture() {
    const operation = options.lifetime.capture()
    if (!operation?.isCurrent()) throw new Error('No project is open.')
    const failed = (error: unknown): never => {
      if (operation.isCurrent() || isOperationRetired(error)) throw error
      console.error('[salp] Retired project save failed', error)
      throw new StaleProjectOperation()
    }
    return { operation, failed, notify: options.captureFileChangeNotifications(operation) }
  }

  function saveText(document: SavedDocument, text: string): SaveResult {
    const save = capture()
    const { operation } = save
    const { fs, project } = operation
    return projectChanges(project.session).commit(document, text, {
      ...save,
      scheduleWatch: options.scheduleWatchBuild,
      async write(path, source) {
        await ensureProjectParentDirectories(fs, path)
        await fs.writeText(path, source)
      },
      async afterSave(path, created) {
        // A Git read already in flight predates the write.
        void options.refreshGitStatus?.({ fresh: true })
        if (path === 'config.json') await options.refreshProjectContext(text)
        operation.assertCurrent()
        if (changesFileList(path, created)) options.fileListChanged()
      }
    })
  }

  async function saveBytes(file: SavedBinary, bytes: Uint8Array): Promise<void> {
    const { operation, notify, failed } = capture()
    const { controller, fs, sources, project, isCurrent } = operation
    const { path } = file
    await controller
      .write(path, async () => {
        await writeProjectAsset({
          sources,
          fs,
          isCurrent,
          file,
          session: project.session,
          content: bytes,
          kind: assetKindOf(path),
          notifyWorkspaceFileChange: notify,
          emitAssetChange: options.emitAssetChange,
          scheduleWatchBuild: options.scheduleWatchBuild,
          fileListChanged: options.fileListChanged,
          refreshGitStatus: options.refreshGitStatus
        })
        operation.assertCurrent()
      })
      .catch(failed)
  }

  return { saveText, saveBytes }
}

export type ProjectSaves = ReturnType<typeof useProjectSaves>
