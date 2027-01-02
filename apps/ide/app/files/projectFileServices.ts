import type { AssetChangeBus } from '@salplabs/asset-source'
import type { FilePlanWrite } from '@salplabs/ide-core/file-plan'
import { validateMcstructurePath } from '@salplabs/ide-runtime/browser/shell'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import type { ProjectFiles } from './useProjectFiles'
import type { ProjectOverlays } from './useProjectOverlays'
import type { ProjectSaves } from './useProjectSaves'
import { layeredFiles } from '~/workbench/preview/layeredFiles'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { ProjectController } from '~/workbench/editor/useWorkspace'
import { subscribeAssetBytes } from '~/workbench/resources/assetByteSubscription'
import type { FileServices } from '~/workbench/resources/editorServices'

export type ProjectFileDependencies = {
  documents: WorkspaceDocuments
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

export type ProjectReader = Pick<
  ReturnType<typeof projectReader>,
  'readText' | 'readBytes' | 'exists'
>

/** Reads the project's own files, including edits that have not reached disk yet. */
export function projectReader({ fs }: OpenedProject, controller: ProjectController) {
  const { sources } = controller
  const readDiskText = (path: string) => fs.readText(path)
  const readDiskBytes = (path: string) => fs.readBytes(path)
  return {
    readDiskText,
    readDiskBytes,
    readText: (path: string) => controller.readText(path, readDiskText),
    readBytes: (path: string) => sources.readBytes(path, readDiskBytes),
    exists: async (path: string) =>
      sources.has(path) || (await fs.exists(path)) || sources.has(path)
  }
}

/** Reads and writes the files of the open project, and tells everybody else about changes. */
export function createProjectFileServices(
  reader: ReturnType<typeof projectReader>,
  options: ProjectFileDependencies
): FileServices {
  const { documents, lifetime, publisher, assetChanges, publish, saves } = options
  const { readText, readBytes } = layeredFiles({
    readText: reader.readText,
    readBytes: reader.readBytes,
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
    readExternalText: reader.readDiskText,
    readExternalBytes: async path => new Uint8Array(await reader.readDiskBytes(path)),
    // The unsaved bytes are those of the subscriber itself, so read the disk.
    subscribeBytes: (path, listener) =>
      subscribeAssetBytes(
        {
          readBytes: reader.readDiskBytes,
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
