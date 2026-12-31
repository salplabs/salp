import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import { Accessor, createMemo, markRaw, onCleanup } from '@solidjs/signals'

import { parseJsonc, parseTextureSet } from '@salplabs/ide-runtime/browser'
import { isOpenedFilePath, type OpenedFileStore } from '~/utils/openedFiles'
import type { IdeDocuments } from './useIdeDocuments'
import { useOpenedFileConflicts } from './useOpenedFileConflicts'
import { PreviewAssetStore } from '~/shared/preview/assetStore'
import {
  noFeatureVisual,
  noModelAssets,
  type ModelPreviewContext,
  type ParticlePreviewContext,
  type ImageEditContext
} from '~/shared/preview/previewContext'
import type { ProjectResourceServices } from '~/workbench/resources/editorResources'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'

type ProjectContexts = {
  model: Accessor<ModelPreviewContext | null>
  image: Accessor<ImageEditContext | null>
  particle: Accessor<ParticlePreviewContext | null>
  resources: Accessor<ProjectResourceServices | null>
  subscribeProjectChange?: (listener: () => void) => () => void
}

/** Loose files keep their original IO while sharing the active document owner. */
export function useOpenedFileServices(
  files: OpenedFileStore,
  documents: IdeDocuments,
  project?: ProjectContexts
) {
  const conflicts = useOpenedFileConflicts(files, documents)
  const isOpenedPath = (path: string) => files.has(path) || isOpenedFilePath(path)
  const readers = createMemo(() => {
    void documents.activationRevision()
    const controller = documents.controller
    const operation = controller.captureOperation(() => documents.controller === controller)
    const sources = controller.sources
    async function saveBytes(path: string, bytes: Uint8Array) {
      const saved = bytes.slice()
      const document = documents.getResource(path)
      await controller.write(path, async () => {
        operation.assertCurrent()
        if (document) {
          if (document.snapshot().sourceConflict)
            throw new Error('Resolve the external file conflict before saving.')
          const diskSource = await operation.run(() => files.readText(path))
          if (documents.getResource(path) !== document)
            throw new Error('Workspace operation is stale')
          if (document.detectDiskConflict(diskSource))
            throw new Error('Resolve the external file conflict before saving.')
        }
        await operation.runWrite(() => files.writeBytes(path, saved))
      })
      if (!operation.isCurrent()) return
      const current = sources.getBytes(path)
      if (current?.length === saved.length && current.every((byte, index) => byte === saved[index]))
        sources.markClean(path)
    }
    function publishBinaryOverlay(path: string, bytes: Uint8Array, dirty: boolean) {
      operation.assertCurrent()
      if (!files.has(path)) throw new Error(`File is not open: ${path}`)
      sources.setDocument(path, bytes, dirty)
    }
    return {
      sources,
      readText: (path: string) => operation.run(() => controller.readText(path, files.readText)),
      readBytes: (path: string) => operation.run(() => sources.readBytes(path, files.readBytes)),
      readExternalText: (path: string) => operation.run(() => files.readText(path)),
      readExternalBytes: (path: string) => operation.run(() => files.readBytes(path)),
      parseJsonc,
      listFiles: () => operation.run(() => files.listResourceFiles()),
      saveBytes,
      subscribeBytes: (path: string, listener: (bytes: Uint8Array) => void) =>
        sources.subscribe(path, () => {
          const bytes = sources.getBytes(path)
          if (operation.isCurrent() && bytes) listener(bytes)
        }),
      publishBinaryOverlay,
      publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
        publishBinaryOverlay(path, new TextEncoder().encode(source.toString()), dirty)
    }
  })
  const mixedReaders = createMemo(() => {
    files.resourceRevision()
    const local = readers()
    const resourceContext = project?.resources()
    const modelContext = project?.model()
    const imageContext = project?.image()
    // Preview readers fall back to vanilla; editing services never do.
    const readProjectText = modelContext?.readText ?? resourceContext?.readText
    const readProjectBytes = modelContext?.readBytes ?? resourceContext?.readBytes
    const listProjectFiles =
      modelContext?.listFiles ?? resourceContext?.listFiles ?? imageContext?.listFiles
    return {
      sources: local.sources,
      parseJsonc,
      readText: (path: string) =>
        isOpenedPath(path) || !readProjectText ? local.readText(path) : readProjectText(path),
      readBytes: (path: string) =>
        isOpenedPath(path) || !readProjectBytes ? local.readBytes(path) : readProjectBytes(path),
      listFiles: async () => [
        ...new Set([...((await listProjectFiles?.()) ?? []), ...(await local.listFiles())])
      ],
      subscribeAssetChanges:
        modelContext?.subscribeAssetChanges ?? imageContext?.subscribeAssetChanges
    }
  })
  let releaseAssetStore: (() => void) | undefined
  const asset = createMemo(() => {
    const store = markRaw(new PreviewAssetStore(mixedReaders()))
    let released = false
    const release = () => {
      if (!released) {
        released = true
        store.dispose()
      }
    }
    releaseAssetStore = release
    onCleanup(release)
    return store
  })
  const assetStore = asset
  const retireAssets = () => releaseAssetStore?.()
  const stopActivation = documents.subscribeActivation(retireAssets)
  const stopProject = project?.subscribeProjectChange?.(retireAssets)
  onCleanup(() => {
    stopActivation()
    stopProject?.()
    retireAssets()
  })
  const model = createMemo<ModelPreviewContext>(() => {
    const context = project?.model()
    return {
      ...context,
      ...mixedReaders(),
      assetStore: assetStore(),
      requestLightningCacheData: params =>
        !context || (params.path && isOpenedPath(params.path))
          ? Promise.resolve({})
          : context.requestLightningCacheData(params),
      requestLightningFind: params =>
        context ? context.requestLightningFind(params) : Promise.resolve([]),
      requestLightningFindMultiple: params =>
        context ? context.requestLightningFindMultiple(params) : Promise.resolve([]),
      requestFeatureGroup: path =>
        !context?.requestFeatureGroup || isOpenedPath(path)
          ? Promise.resolve({})
          : context.requestFeatureGroup(path),
      requestModelAssets: path =>
        !context || isOpenedPath(path)
          ? Promise.resolve(noModelAssets())
          : context.requestModelAssets(path),
      requestFeatureVisual: path =>
        !context?.requestFeatureVisual || isOpenedPath(path)
          ? Promise.resolve(noFeatureVisual())
          : context.requestFeatureVisual(path)
    }
  })
  const particle = createMemo<ParticlePreviewContext>(() => {
    const context = project?.particle()
    const local = readers()
    return {
      ...context,
      ...mixedReaders(),
      assetStore: assetStore(),
      requestLightningCacheData: params =>
        !context || (params.path && isOpenedPath(params.path))
          ? Promise.resolve({})
          : context.requestLightningCacheData(params),
      ...(context?.writeBytes
        ? {
            writeBytes: (path: string, bytes: Uint8Array) =>
              isOpenedPath(path) ? local.saveBytes(path, bytes) : context.writeBytes!(path, bytes)
          }
        : {})
    }
  })
  const image = createMemo<ImageEditContext>(() => {
    const context = project?.image()
    return {
      ...context,
      ...mixedReaders(),
      assetStore: assetStore(),
      parseTextureSet,
      ...(context?.requestLightningFind
        ? {
            requestLightningFind: (
              params: Parameters<NonNullable<ImageEditContext['requestLightningFind']>>[0]
            ) => context.requestLightningFind!(params)
          }
        : {})
    }
  })
  const resources = createMemo<ProjectResourceServices>(() => {
    const context = project?.resources()
    const local = readers()
    const controller = documents.controller
    const operation = controller.captureOperation(
      () =>
        documents.controller === controller &&
        (!project || project.resources() === context) &&
        (!context?.authoredProject || controller.ownsAuthoredProject(context.authoredProject))
    )
    const fs = context?.authoredProject?.fs as
      | Partial<Pick<ProjectFileSystem, 'readText' | 'readBytes'>>
      | undefined
    return {
      ...local,
      ...context,
      ...mixedReaders(),
      assetStore: assetStore(),
      parseTextureSet,
      authoredProject: context?.authoredProject ?? { id: 'opened-files', fs: files.owner.fs },
      subscribeBytes: (path, listener) =>
        isOpenedPath(path) || !context
          ? local.subscribeBytes(path, listener)
          : (context.subscribeBytes?.(path, listener) ?? (() => undefined)),
      readExternalText: path => {
        if (isOpenedPath(path) || !context) return local.readExternalText(path)
        return operation.run(() =>
          context.readExternalText ? context.readExternalText(path) : fs?.readText?.(path)
        )
      },
      readExternalBytes: path => {
        if (isOpenedPath(path) || !context) return local.readExternalBytes(path)
        return operation.run(() => {
          if (context.readExternalBytes) return context.readExternalBytes(path)
          if (fs?.readBytes) return fs.readBytes(path)
          throw new Error(`Original bytes are not available for ${path}.`)
        })
      },
      saveText: (path, source) => {
        if (isOpenedPath(path) || !context)
          return local.saveBytes(path, new TextEncoder().encode(source))
        return operation.runWrite(() => {
          if (!context.saveText) throw new Error(`Saving is not available for ${path}.`)
          return context.saveText(path, source)
        })
      },
      // Opened files are edited in place; only a project creates new files.
      createText: async (path, source) => {
        if (isOpenedPath(path) || !context?.createText)
          throw new Error(`Creating files is not available for ${path}.`)
        await operation.runWrite(() => context.createText!(path, source))
      },
      createBytes: async (path, bytes) => {
        if (isOpenedPath(path) || !context?.createBytes)
          throw new Error(`Creating files is not available for ${path}.`)
        await operation.runWrite(() => context.createBytes!(path, bytes))
      },
      deleteFile: async path => {
        if (isOpenedPath(path) || !context?.deleteFile)
          throw new Error(`Deleting is not available for ${path}.`)
        await operation.runWrite(() => context.deleteFile!(path))
      },
      saveBytes: (path, bytes) => {
        if (isOpenedPath(path) || !context) return local.saveBytes(path, bytes)
        return operation.runWrite(() => {
          if (!context.saveBytes) throw new Error(`Saving is not available for ${path}.`)
          return context.saveBytes(path, bytes)
        })
      },
      publishBinaryOverlay: (path, bytes, dirty) =>
        isOpenedPath(path) || !context
          ? local.publishBinaryOverlay(path, bytes, dirty)
          : context.publishBinaryOverlay?.(path, bytes, dirty),
      publishOverlay: (path, source, dirty) =>
        isOpenedPath(path) || !context
          ? local.publishOverlay(path, source, dirty)
          : context.publishOverlay?.(path, source, dirty)
    }
  })
  return {
    model,
    particle,
    image,
    resources,
    conflicts,
    saveBytes: (path: string, bytes: Uint8Array) => readers().saveBytes(path, bytes),
    publishBinaryOverlay: (path: string, bytes: Uint8Array, dirty: boolean) =>
      readers().publishBinaryOverlay(path, bytes, dirty),
    publishOverlay: (path: string, source: DraftSource, dirty: boolean) =>
      readers().publishOverlay(path, source, dirty)
  }
}
