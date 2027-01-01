import type { AssetChangeBus } from '@salplabs/asset-source'
import type { FilePlanWrite } from '@salplabs/ide-core/file-plan'
import { validateMcstructurePath } from '@salplabs/ide-runtime/browser/shell'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { IdeDocuments } from './useIdeDocuments'
import type { ProjectFiles } from './useProjectFiles'
import type { ProjectOverlays } from './useProjectOverlays'
import type { ProjectSaves } from './useProjectSaves'
import { layeredFiles } from '~/workbench/preview/layeredFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { subscribeAssetBytes } from '~/workbench/resources/assetByteSubscription'
import type { FileServices } from '~/workbench/resources/editorServices'

export type ProjectFileDependencies = {
  documents: IdeDocuments
  lifetime: ProjectLifetime
  publisher: ProjectFiles['publisher']
  assetChanges: AssetChangeBus
  publish: ProjectOverlays['publish']
  saves: ProjectSaves
  packRoots(): Readonly<Record<string, string>>
  deleteFile: FileServices['deleteFile']
  /** An editor wrote a file that was not there, so the explorer lists it. */
  fileCreated(): void
}

/** Reads and writes the files of the open project, and tells everybody else about changes. */
export function createProjectFileServices(
  project: OpenedProject,
  controller: ProjectController,
  options: ProjectFileDependencies
): FileServices {
  const { documents, lifetime, publisher, assetChanges, publish, saves } = options
  const { sources } = controller
  const { fs } = project
  const readDisk = (path: string) => fs.readBytes(path)
  const { readText, readBytes } = layeredFiles({
    readText: (path: string) => controller.readText(path, path => fs.readText(path)),
    readBytes: (path: string) => sources.readBytes(path, readDisk),
    packRoots: options.packRoots
  })

  async function create(write: FilePlanWrite) {
    const operation = lifetime.capture()!
    const { createFilePlan } = await import('./filePlan')
    await createFilePlan(operation, documents, publisher).create(
      [write.path],
      () => [write],
      () => `${write.path} already exists.`
    )
    options.fileCreated()
  }

  return {
    readText,
    readBytes,
    readExternalText: path => fs.readText(path),
    readExternalBytes: async path => new Uint8Array(await fs.readBytes(path)),
    // The unsaved bytes are those of the subscriber itself, so read the disk.
    subscribeBytes: (path, listener) =>
      subscribeAssetBytes(
        {
          readBytes: readDisk,
          subscribeAssetChanges: listener => assetChanges.subscribe(listener)
        },
        path,
        listener
      ),
    publishOverlay: (path, source, dirty) => publish({ path, source, dirty }),
    publishBinaryOverlay: (path, bytes, dirty, ownership) =>
      publish({ path, bytes, dirty, ownership }),
    saveText: saves.saveText,
    async saveBytes(file, bytes) {
      if (/\.mcstructure$/i.test(file.path))
        validateMcstructurePath(file.path, {
          behaviorPackRoot: options.packRoots().behaviorPack ?? 'BP'
        })
      await saves.saveBytes(file, bytes)
    },
    createText: (path, text) => create({ path, bytes: new TextEncoder().encode(text), text }),
    createBytes: (path, bytes) => create({ path, bytes }),
    deleteFile: options.deleteFile
  }
}
