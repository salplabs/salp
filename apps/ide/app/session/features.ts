import { onCleanup } from '@solidjs/signals'
import { featureThumbnailDrawers, featureGenerators } from '~/features/featureComposition'
import { useFeatureStudioWiring } from '~/features/featureStudio/featureStudioWiring'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { createFeatureThumbnails } from '~/workbench/preview/featureThumbnails'
import { appThumbnailStore } from '~/workbench/preview/thumbnailStore'
import { previewRelease } from '~/workbench/preview/layeredFiles'
import { useVanillaResources } from '~/vanillaPacks/useVanillaResources'
import type { PreviewServices } from '~/files/useIdePreviewServices'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { ProjectConfig } from '~/project/useProjectConfig'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useToast } from '~/shell/notifications/useToast'
import { publishOutsideChanges } from '~/files/outsideChanges'
import { isOpenedFilePath } from '~/files/openedFiles'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'
import { createLatePart } from '~/shared/latePart'
import type { ProjectServices } from './project'

export function createFeatures(options: {
  project: ProjectServices
  previewServices: PreviewServices
  projectFiles: ProjectFiles
  config: ProjectConfig
  languageService: ReturnType<typeof useLanguageService>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  toast: ReturnType<typeof useToast>
  refreshExplorer(): void
  reveal(path: string): void
  showEditor(): void
}) {
  const {
    project: { workspace, documents, lifetime },
    previewServices,
    projectFiles,
    languageService,
    fileOpeners,
    toast,
    refreshExplorer
  } = options
  const { requestFeatureGroup } = previewServices
  const context = () => (workspace.project() ? documents.resources.services.contexts.model : null)
  const { publisher } = projectFiles
  const { packRoots, projectNamespace, resolveProjectFileIcon } = options.config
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
    projectFiles.assetChanges.subscribe(change => {
      if (changedAssets.push(change.path) > 1) return
      queueMicrotask(() => {
        featureThumbnails.invalidate(changedAssets)
        changedAssets = []
      })
    })
  )
  const publishOutside = (changes: OutsideChanges) => {
    const operation = lifetime.capture()
    if (!operation) return
    publishOutsideChanges(changes, {
      isCurrent: operation.isCurrent,
      sources: operation.sources,
      assets: documents.resources.services.contexts.model.assetStore ?? null,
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
  onCleanup(languageService.onOutsideChanges(publishOutside))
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
    listFiles: projectFiles.list,
    fileType: path => resolveProjectFileIcon(path).fileTypeId ?? null,
    thumbnails: featureThumbnails,
    generators: featureGenerators,
    preview: { context, drawers: featureThumbnailDrawers },
    indexRevision: () => `${languageService.indexRevision()}:${projectFiles.revision()}`,
    created: refreshExplorer
  })
  const vanillaImport = createLatePart(async () => {
    const { useVanillaImport } = await import('~/vanillaPacks/useVanillaImport')
    return () =>
      useVanillaImport({
        lifetime,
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
    lifetime,
    documents,
    packRoots,
    ...publisher,
    toast,
    open: (path, signal) =>
      fileOpeners.openExplorerFile(path, { preview: false, isCurrent: () => !signal?.aborted }),
    imported: refreshExplorer
  })
  return { featureStudio, vanillaImport, vanillaResources }
}
