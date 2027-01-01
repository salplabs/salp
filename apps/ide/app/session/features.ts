import { onCleanup } from '@solidjs/signals'
import { featureThumbnailDrawers, featureGenerators } from '~/features/featureComposition'
import { useFeatureStudioWiring } from '~/features/featureStudio/featureStudioWiring'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { createFeatureThumbnails } from '~/shared/preview/featureThumbnails'
import { appThumbnailStore } from '~/shared/preview/thumbnailStore'
import { previewRelease } from '~/shared/preview/layeredFiles'
import { useVanillaResources } from '~/composables/useVanillaResources'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { useToast } from '~/composables/useToast'
import { publishOutsideChanges } from '~/utils/outsideChanges'
import { captureProjectOperation } from '~/utils/projectOperation'
import { isOpenedFilePath } from '~/utils/openedFiles'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'
import { createLatePart } from '~/runtime/latePart'
import type { Project } from './project'

export function createFeatures(options: {
  project: Project
  previewServices: ReturnType<typeof useIdePreviewServices>
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  languageService: ReturnType<typeof useLanguageService>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  toast: ReturnType<typeof useToast>
  refreshExplorer(): void
  reveal(path: string): void
  showEditor(): void
}) {
  const {
    project: { workspace, documents },
    previewServices,
    projectCommands,
    languageService,
    fileOpeners,
    toast,
    refreshExplorer
  } = options
  const { modelPreviewContext: context, requestFeatureGroup, publisher } = previewServices
  const { packRoots, projectNamespace, resolveProjectFileIcon } = projectCommands
  const { openExplorerFile, openExplorerFileFromEditor } = fileOpeners
  /** Shared by all views that show features (see `featureThumbnails`). */
  const featureThumbnails = createFeatureThumbnails({
    context,
    release: previewRelease,
    drawers: featureThumbnailDrawers,
    decode: decodeImageBytes,
    encodePng: imageDataToPngBytes,
    store: appThumbnailStore() ?? undefined
  })
  // A Git checkout can change thousands of files at once. Collect them and invalidate the
  // thumbnails once.
  let changedAssets: string[] = []
  onCleanup(
    previewServices.assetChanges.subscribe(change => {
      if (changedAssets.push(change.path) > 1) return
      queueMicrotask(() => {
        featureThumbnails.invalidate(changedAssets)
        changedAssets = []
      })
    })
  )
  function onOutsideChanges(changes: OutsideChanges) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation) return
    publishOutsideChanges(changes, {
      isCurrent: operation.isCurrent,
      sources: operation.sources,
      assets: previewServices.previewAssetStore(),
      thumbnails: featureThumbnails,
      openText: documents.getResource,
      openTextPaths: () =>
        documents.resources
          .list()
          .flatMap(resource => (resource.kind === 'document' && resource.sourcePaths) || [])
          .filter(path => !isOpenedFilePath(path)),
      readText: operation.fs.readText,
      emitAssetChange: publisher.emitAssetChange,
      markProjectIndexDirty: publisher.markProjectIndexDirty
    })
  }
  const featureStudio = useFeatureStudioWiring({
    workspace,
    documents,
    publisher,
    packRoots,
    projectNamespace,
    openExplorerFile: path => openExplorerFile(path),
    openExplorerFileFromEditor,
    showEditor: options.showEditor,
    toast,
    projectFeatureGroup: requestFeatureGroup,
    projectFeatureCatalog: kind => previewServices.requestFeatureCatalog(kind),
    listFiles: opened => previewServices.listProjectFilesCached(opened),
    fileType: path => resolveProjectFileIcon(path).fileTypeId ?? null,
    thumbnails: featureThumbnails,
    generators: featureGenerators,
    preview: { context, drawers: featureThumbnailDrawers },
    indexRevision: () =>
      `${languageService.indexRevision()}:${previewServices.projectIndexRevision()}`,
    created: refreshExplorer
  })
  const vanillaImport = createLatePart(async () => {
    const { useVanillaImport } = await import('~/composables/useVanillaImport')
    return () =>
      useVanillaImport({
        currentProject: workspace.currentProject,
        documents,
        packRoots,
        ...publisher,
        toast,
        imported: paths => {
          refreshExplorer()
          if (paths[0]) options.reveal(paths[0])
        }
      })
  })
  const vanillaResources = useVanillaResources({
    loadReview: vanillaImport.load,
    currentProject: workspace.currentProject,
    documents,
    packRoots,
    ...publisher,
    toast,
    open: (path, signal) =>
      fileOpeners.openExplorerFile(path, { preview: false, isCurrent: () => !signal?.aborted }),
    imported: refreshExplorer
  })
  return { featureStudio, vanillaImport, vanillaResources, onOutsideChanges }
}
