import type { FileWorkspace } from '~/files/fileWorkspace'
import type { Layout } from './layout'
import { createCreation } from './creation'
import { createFeatureTabs } from './documents'
import { createWorldFolders } from '~/minecraft/worlds/worldDiscovery'
import { onCleanup } from '@solidjs/signals'
import { featureThumbnailDrawers, featureGenerators } from '~/features/featureComposition'
import { useFeatureStudioWiring } from '~/features/featureStudio/featureStudioWiring'
import { decodeImageBytes, imageDataToPngBytes } from '~/shared/image/imageCodec'
import { createFeatureThumbnails } from '~/workbench/preview/featureThumbnails'
import { appThumbnailStore } from '~/workbench/preview/thumbnailStore'
import { previewRelease } from '~/workbench/preview/layeredFiles'
import { useVanillaResources } from '~/vanillaPacks/useVanillaResources'
import type { useLanguageService } from '~/language/useLanguageService'
import type { useToast } from '~/shell/notifications/useToast'
import { publishOutsideChanges } from '~/files/outsideChanges'
import { isOpenedFilePath } from '~/files/openedFiles'
import type { OutsideChanges } from '@salplabs/ide-runtime/browser'
import { createLatePart } from '~/shared/latePart'
import type { ProjectScope, ProjectServices } from './project'

export type Features = ReturnType<typeof createFeatures>

export function createFeatures(
  project: ProjectScope & Pick<ProjectServices, 'config' | 'configEditor'>,
  access: Pick<
    FileWorkspace,
    'previewServices' | 'projectFiles' | 'fileOpeners' | 'commandBar' | 'status'
  >,
  layout: Pick<Layout, 'panels' | 'requests'>,
  options: {
    languageService: Pick<ReturnType<typeof useLanguageService>, 'onOutsideChanges'>
    toast: ReturnType<typeof useToast>
    refreshServer(): Promise<unknown>
  }
) {
  const { workspace, documents, lifetime, config, configEditor } = project
  const { previewServices, projectFiles, fileOpeners, commandBar } = access
  const { languageService, toast } = options
  const { refreshExplorer } = access.status
  const showEditor = () => layout.panels.showPanel('editor')
  const featureTabs = createFeatureTabs({
    project,
    previewServices,
    commandBar,
    config,
    fileOpeners,
    showEditor,
    toast
  })
  const { requestFeatureGroup } = previewServices
  const context = () => (workspace.project() ? documents.resources.services.contexts.model : null)
  const { publisher } = projectFiles
  const { packRoots, projectNamespace, resolveProjectFileIcon } = config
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
    showEditor,
    toast,
    projectFeatureGroup: requestFeatureGroup,
    projectFeatureCatalog: kind => previewServices.requestFeatureCatalog(kind),
    listFiles: projectFiles.list,
    fileType: path => resolveProjectFileIcon(path).fileTypeId ?? null,
    thumbnails: featureThumbnails,
    generators: featureGenerators,
    preview: { context, drawers: featureThumbnailDrawers },
    indexRevision: previewServices.queries.studioRevision,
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
          if (paths[0]) layout.requests.revealInExplorer(paths[0])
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
  const worldFolders = createWorldFolders(project, toast)
  const creation = createCreation({
    project,
    config,
    worldFolders,
    editProjectConfig: configEditor.editProjectConfig,
    publisher,
    fileOpeners,
    toast,
    refreshExplorer,
    refreshServer: options.refreshServer
  })
  return {
    featureStudio,
    vanillaResources,
    featureTabs,
    creation,
    sidebar: {
      vanillaImport,
      creation,
      worldRoots: worldFolders.roots,
      featureGroups: featureTabs.explorerFeatureGroups,
      duplicateFeature: featureStudio.duplicate
    }
  }
}
