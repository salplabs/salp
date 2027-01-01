import { createEffect, createMemo, createSignal, markRaw, onCleanup } from '@solidjs/signals'
import { projectFormatter } from '~/utils/projectFormatting'
import { projectMetadataIo } from '~/utils/projectMetadata'
import {
  captureProjectOperation,
  type CaptureFileChangeNotifications
} from '~/utils/projectOperation'
import type { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { ProjectResourceServices } from '~/workbench/resources/editorResources'
import { subscribeAssetBytes } from '~/workbench/resources/assetByteSubscription'
import { layeredFiles, releaseFor } from '~/shared/preview/layeredFiles'
import { previewReleaseRevision } from '~/shared/preview/previewReleaseRevision'

import { AssetChangeBus, type AssetContent, type AssetKind } from '@salplabs/asset-source'
import type { FilePlanWrite } from '@salplabs/ide-core/file-plan'
import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
import {
  discoverProjectFiles,
  requestFeatureCatalog,
  requestFeatureGroup,
  requestFeatureGroups,
  requestFileReferences,
  requestInstalledVanillaCatalog,
  requestUnusedFiles,
  requestModelAssets,
  requestFeatureVisual,
  includeBuildDependencies,
  requestLightningCacheData,
  requestMaterials,
  requestSchemaValues,
  requestLightningFind,
  requestLightningFindMultiple,
  requestBiomeTints,
  requestBlockTextures,
  requestTextureFiles,
  requestWorldBlocks,
  parseJsonc,
  parseTextureSet,
  vanillaQueries,
  type BlockTextureBatch,
  type OpenedProject
} from '@salplabs/ide-runtime/browser'
import { valueOf } from '@salplabs/json-source/tape'
import { IMAGE_EXTENSIONS } from '@salplabs/ide-runtime/protocol'

import {
  type ModelPreviewContext,
  type ParticlePreviewContext,
  type ImageEditContext
} from '~/shared/preview/previewContext'
import {
  createTexturePaletteStore,
  TEXTURE_PALETTE_FILE,
  type TexturePaletteStore
} from '~/shared/assets/texturePalettes'
import { PreviewAssetStore } from '~/shared/preview/assetStore'
import { createDocumentFrames, draftChange } from '~/shared/preview/documentFrames'
import { createAssetKindResolver } from '~/shared/preview/assetKinds'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type { useIdeDocuments } from './useIdeDocuments'
import type { useLanguageService } from './useLanguageService'
import type { useProjectWorkspace } from './useProjectWorkspace'

const IMAGE_PATH = new RegExp(`\\.(?:${IMAGE_EXTENSIONS.join('|')})$`, 'i')

/**
 * Which unsaved images a block texture batch can resolve to: an image whose
 * stem ends with a reference (`RP/textures/blocks/stone.png` for
 * `textures/blocks/stone`), or its `_opaque`/`_carried` variant, as
 * `Layers::texture_file` tries them. Other buffers are never copied or sent.
 */
export function batchImageFilter(batch: BlockTextureBatch): (path: string) => boolean {
  const stems = new Set<string>()
  for (const reference of [...batch.frames, ...batch.sheets]) {
    const stem = reference.replace(/^\/+/, '').replace(IMAGE_PATH, '')
    stems.add(stem)
    stems.add(`${stem}_opaque`)
    stems.add(`${stem}_carried`)
  }
  return path => {
    if (!IMAGE_PATH.test(path)) return false
    const stem = path.replace(IMAGE_PATH, '')
    if (stems.has(stem)) return true
    for (let slash = stem.indexOf('/'); slash >= 0; slash = stem.indexOf('/', slash + 1))
      if (stems.has(stem.slice(slash + 1))) return true
    return false
  }
}

type IdeDocuments = ReturnType<typeof useIdeDocuments>
type LanguageService = ReturnType<typeof useLanguageService>
type ProjectWorkspace = ReturnType<typeof useProjectWorkspace>

type IdePreviewServicesOptions = {
  workspace: ProjectWorkspace
  documents: IdeDocuments
  languageService: LanguageService
  refreshGitStatus?: () => Promise<unknown>
  /** Queues a watch build after an editor creates project files. */
  scheduleWatchBuild?: (path?: string) => void
  /** The project's pack folders, for vanilla fallbacks by pack path. */
  packRoots?: () => Readonly<Record<string, string>>
  /** Waits until the session and index have read the editors' unsaved edits. */
  settleEdits?: () => Promise<void>
  /** Deletes a project file the way the explorer does. */
  removeFile?: ProjectResourceServices['deleteFile']
  /** The project's namespace from its config. */
  projectNamespace?: () => string | null
  /** An editor wrote a file that was not there, so the explorer lists it. */
  fileCreated?: () => void
}

/**
 * Shared project-facing services for visual editors.
 *
 * The application shell owns project and document lifecycle; this service owns
 * preview invalidation, asset reads, cache requests, and feature-index caching.
 * Keeping those policies together prevents each preview surface from growing
 * its own copy of project wiring.
 */
export function useIdePreviewServices(options: IdePreviewServicesOptions) {
  const { workspace, documents, languageService } = options
  const [featureImportsState, setFeatureImportsState] = createSignal<
    'not-built' | 'stale' | 'ready'
  >('not-built')
  let featureGroupsRequest = 0
  let releasePreviewAssets: (() => void) | undefined
  const frames = createDocumentFrames(
    path => documents.getResource(path),
    (path, snapshot) => {
      const document = documents.getResource(path)
      assetChanges.emit(
        draftChange(
          path,
          ++assetRevision,
          snapshot,
          assetKindForPath,
          parseJsonc,
          document && 'text' in snapshot && /\.jsonc?$/i.test(path)
            ? async () => valueOf(document.document, snapshot, snapshot.sourceEdit)
            : undefined
        )
      )
    }
  )
  const retireProject = () => {
    frames.clear()
    featureGroupsRequest++
    setFeatureImportsState(() => 'not-built')
    releasePreviewAssets?.()
  }
  const stopProject = workspace.subscribeProjectChange?.(retireProject)
  const stopActivation = documents.subscribeActivation?.(retireProject)
  if (!stopProject || !stopActivation)
    createEffect(
      () => [
        !stopProject && workspace.project(),
        !stopActivation && documents.activationRevision()
      ],
      retireProject,
      { defer: true }
    )
  onCleanup(() => {
    frames.clear()
    stopProject?.()
    stopActivation?.()
    releasePreviewAssets?.()
  })
  createEffect(
    () =>
      [
        languageService.connection(),
        languageService.indexRevision(),
        languageService.indexReady()
      ] as const,
    () => {
      featureGroupsRequest++
    },
    { defer: true }
  )
  /**
   * What layered answers depend on: the project index and the vanilla release
   * under it. Both only grow, so their sum changes whenever either does, and
   * previews keyed on it reload after an edit or a stable/preview switch.
   */
  const previewRevision = () => languageService.indexRevision() + previewReleaseRevision()
  const assetChanges = new AssetChangeBus()
  const assetKindForPath = createAssetKindResolver()
  let assetRevision = 0
  let paletteStoreProject: OpenedProject | null = null
  let paletteStore: TexturePaletteStore | null = null
  let paletteStoreSources: WorkspaceSources | null = null

  function texturePaletteStoreFor(opened: OpenedProject): TexturePaletteStore {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation || operation.project !== opened) throw new Error('Project operation is stale.')
    if (paletteStore && paletteStoreProject === opened && paletteStoreSources === operation.sources)
      return paletteStore
    paletteStoreProject = opened
    paletteStoreSources = operation.sources
    paletteStore = markRaw(
      createTexturePaletteStore(
        projectMetadataIo(
          operation,
          TEXTURE_PALETTE_FILE,
          'texture-palette',
          options.refreshGitStatus
        )
      )
    )
    return paletteStore
  }

  function sourceReaders(opened: OpenedProject) {
    void documents.activationRevision()
    const controller = documents.controller
    const operation = controller.captureOperation(
      () => workspace.currentProject() === opened && documents.controller === controller,
      () => new Error('Workspace source read is stale')
    )
    const { sources } = operation
    return {
      sources,
      captureOperation: (ownsRequest: () => boolean = () => true) =>
        controller.captureOperation(
          () =>
            workspace.currentProject() === opened &&
            documents.controller === controller &&
            ownsRequest()
        ),
      isCurrent: operation.isCurrent,
      readText: (path: string) =>
        operation.run(() => controller.readText(path, path => opened.fs.readText(path))),
      readBytes: (path: string) =>
        operation.run(() => sources.readBytes(path, path => opened.fs.readBytes(path))),
      readDiskBytes: (path: string) => operation.run(() => opened.fs.readBytes(path))
    }
  }

  /**
   * What previews read: unsaved buffers, then project files, then vanilla at
   * the same pack path. Editing services keep `sourceReaders`, which never
   * mistake a vanilla file for a project one.
   */
  function previewReaders(opened: OpenedProject) {
    return layeredFiles({
      ...sourceReaders(opened),
      ...(options.packRoots ? { packRoots: options.packRoots } : {})
    })
  }

  async function writeAsset(
    opened: OpenedProject,
    sources: WorkspaceSources,
    path: string,
    content: string | Uint8Array
  ) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation || operation.project !== opened || operation.sources !== sources)
      throw new Error('Workspace source write is stale')
    const { writeStudioFile } = await import('~/utils/filePlan')
    if (await writeStudioFile(operation, documents, publisher, path, content))
      options.fileCreated?.()
  }

  const previewAssets = createMemo(() => {
    const opened = workspace.project()
    if (!opened) return null
    const store = new PreviewAssetStore({
      ...previewReaders(opened),
      parseJsonc,
      getDocument: path => {
        const resource = documents.getResource(path)
        if (!resource || resource.snapshot().loading) return undefined
        return resource.document
      },
      subscribeAssetChanges: listener => assetChanges.subscribe(listener)
    })
    let released = false
    const release = () => {
      if (!released) {
        released = true
        store.dispose()
      }
    }
    releasePreviewAssets = release
    onCleanup(release)
    return store
  })
  const previewAssetStore = previewAssets

  const captureFileChangeNotifications: CaptureFileChangeNotifications = operation => {
    const notifyLsp = languageService.captureWorkspaceFileChanges()
    const notify: ReturnType<CaptureFileChangeNotifications> = async (
      path,
      source,
      notificationOptions = {}
    ) => {
      if (!operation.isCurrent()) return
      if (notificationOptions.emitAssetChange !== false) operation.sources.invalidate(path)
      const draft =
        notificationOptions.overlay &&
        source != null &&
        notificationOptions.emitAssetChange !== false &&
        typeof requestAnimationFrame === 'function' &&
        frames.queueOverlay(path)
      try {
        await notifyLsp(path, source, notificationOptions.revision)
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
      if (!operation.isCurrent() || notificationOptions.emitAssetChange === false) return
      if (draft) return
      const content = source?.toString()
      const kind = assetKindForPath(path, content)
      emitAssetChange({
        path,
        kind,
        ...(content !== undefined && !(kind === 'texture' && !content) ? { content } : {})
      })
    }
    notify.batch = async (changes, notificationOptions = {}) => {
      if (!operation.isCurrent()) return
      if (notificationOptions.emitAssetChange !== false)
        for (const change of changes) operation.sources.invalidate(change.path)
      try {
        await notifyLsp.batch(changes)
      } catch (error) {
        if (operation.isCurrent()) throw error
      }
      if (!operation.isCurrent() || notificationOptions.emitAssetChange === false) return
      for (const change of changes) {
        const kind = assetKindForPath(change.path, change.source)
        emitAssetChange({
          path: change.path,
          kind,
          ...(change.source != null && !(kind === 'texture' && change.source === '')
            ? { content: change.source }
            : {})
        })
      }
    }
    return notify
  }

  function emitAssetChange(change: { path: string; kind: AssetKind; content?: AssetContent }) {
    assetChanges.emit({ ...change, revision: ++assetRevision })
  }

  // Local IO is available as soon as the project opens. Optional index lookups
  // must not queue behind the initial workspace scan; consumers retry through
  // indexRevision when that scan completes. Read the connection at call time
  // so attaching/recovering LSP does not replace a context and reload its pane.
  function indexedConnection(opened: OpenedProject) {
    if (workspace.currentProject() !== opened || !languageService.indexReady()) return null
    return languageService.connection()
  }

  /**
   * Index requests answer over the project layered on the vanilla release: a
   * vanilla path's own release, else the selected one. Before the project
   * index is ready the release answers alone, by the same resolver, so every
   * path in an answer is final either way (a project path or a `__vanilla__/`
   * resource path).
   */
  const layeredQueries = (opened: OpenedProject) => indexedConnection(opened) ?? vanillaQueries
  const cacheData = async (
    opened: OpenedProject,
    params: Parameters<ModelPreviewContext['requestLightningCacheData']>[0]
  ) =>
    requestLightningCacheData(layeredQueries(opened), {
      ...params,
      vanilla: await releaseFor(params.path)
    } as never)
  const find = async (
    opened: OpenedProject,
    params: Parameters<ModelPreviewContext['requestLightningFind']>[0]
  ) =>
    requestLightningFind(layeredQueries(opened), {
      ...params,
      vanilla: await releaseFor(undefined)
    })
  const findMultiple = async (
    opened: OpenedProject,
    params: Parameters<ModelPreviewContext['requestLightningFindMultiple']>[0]
  ) =>
    requestLightningFindMultiple(layeredQueries(opened), {
      ...params,
      vanilla: await releaseFor(undefined)
    })
  const textureFiles = async (opened: OpenedProject, references: string[]) =>
    requestTextureFiles(layeredQueries(opened), references, await releaseFor(undefined))
  /** Unsaved images go along, so edits in the texture editor show before they are saved. */
  const blockTextures = async (
    opened: OpenedProject,
    sources: WorkspaceSources,
    batch: BlockTextureBatch
  ) =>
    requestBlockTextures(layeredQueries(opened), {
      ...batch,
      overlays: sources.capture(batchImageFilter(batch)),
      vanilla: await releaseFor(undefined)
    })
  const worldBlocks = async (opened: OpenedProject) =>
    requestWorldBlocks(layeredQueries(opened), await releaseFor(undefined))
  const biomeTints = async (opened: OpenedProject, path: string) =>
    requestBiomeTints(layeredQueries(opened), path, await releaseFor(path))
  const modelAssets = async (opened: OpenedProject, path: string) =>
    requestModelAssets(layeredQueries(opened), path, await releaseFor(path))
  const featureVisual = async (opened: OpenedProject, path: string) =>
    requestFeatureVisual(layeredQueries(opened), path, await releaseFor(path))
  const featureGroup = async (opened: OpenedProject, path: string) =>
    requestFeatureGroup(layeredQueries(opened), path, parseVanillaResourcePath(path)?.version)

  const publisher = {
    captureFileChangeNotifications,
    emitAssetChange,
    scheduleWatchBuild: (path?: string) => options.scheduleWatchBuild?.(path),
    markProjectIndexDirty,
    refreshGitStatus: options.refreshGitStatus
  }

  /** A new file as one plan; refuses a path on disk or open in an editor. */
  async function createFile(
    opened: OpenedProject,
    sources: WorkspaceSources,
    write: FilePlanWrite
  ) {
    const operation = captureProjectOperation(workspace.currentProject, documents)
    if (!operation || operation.project !== opened || operation.sources !== sources)
      throw new Error('Project operation is stale.')
    const { createFilePlan } = await import('~/utils/filePlan')
    const plan = createFilePlan(operation, documents, publisher)
    await plan.create(
      [write.path],
      () => [write],
      () => `${write.path} already exists.`
    )
    options.fileCreated?.()
  }

  const projectResourceServices = createMemo<ProjectResourceServices | null>(() => {
    const opened = workspace.project()
    if (!opened) return null
    const readers = sourceReaders(opened)
    const isCurrent = readers.isCurrent
    const subscribeAssetChanges = (listener: Parameters<typeof assetChanges.subscribe>[0]) =>
      assetChanges.subscribe(listener)
    return {
      previewEdit(path, document) {
        if (isCurrent() && typeof requestAnimationFrame === 'function') frames.edit(path, document)
      },
      authoredProject: { id: opened.id, fs: opened.fs },
      formatText: (path, source) => projectFormatter(opened.fs)(path, source),
      readText: readers.readText,
      readBytes: readers.readBytes,
      subscribeBytes: (path, listener) =>
        // Read the disk: the live buffer is the subscriber's own unsaved copy.
        subscribeAssetBytes(
          { readBytes: readers.readDiskBytes, subscribeAssetChanges },
          path,
          bytes => {
            if (isCurrent()) listener(bytes)
          }
        ),
      // Saved files, and unsaved buffers as they appear or change, so previews
      // assembled from many files (jigsaws) follow edits before they are saved.
      subscribeProjectChanges: listener => {
        const stopAssets = subscribeAssetChanges(change => {
          if (isCurrent()) listener(change.path)
        })
        const stopDocuments = readers.sources.subscribeAll(path => {
          if (isCurrent()) listener(path)
        })
        return () => {
          stopAssets()
          stopDocuments()
        }
      },
      createText: (path, source) =>
        createFile(opened, readers.sources, {
          path,
          bytes: new TextEncoder().encode(source),
          text: source
        }),
      createBytes: (path, bytes) => createFile(opened, readers.sources, { path, bytes }),
      ...(options.removeFile
        ? {
            deleteFile: async (path, discarded) => {
              if (!isCurrent()) throw new Error('Project operation is stale.')
              await options.removeFile!(path, discarded)
            }
          }
        : {}),
      parseJsonc,
      parseTextureSet,
      assetStore: previewAssetStore() ?? undefined
    }
  })

  const modelPreviewContext = createMemo<ModelPreviewContext | null>(() => {
    const opened = workspace.project()
    if (!opened) return null
    const readers = previewReaders(opened)
    // The project's own files (unsaved buffers first), never vanilla's at the same path.
    const own = sourceReaders(opened)
    const isCurrent = () =>
      workspace.currentProject() === opened &&
      documents.controller.sources === readers.sources &&
      readers.sources.active
    const currentResult = async <T>(read: () => Promise<T>): Promise<T> => {
      if (!isCurrent()) throw new Error('Model preview context is stale')
      const result = await read()
      if (!isCurrent()) throw new Error('Model preview context is stale')
      return result
    }
    return {
      revision: previewRevision,
      subscribeAssetChanges: listener =>
        assetChanges.subscribe(change => {
          if (isCurrent()) listener(change)
        }),
      requestLightningCacheData: params => currentResult(() => cacheData(opened, params)),
      requestLightningFind: params => currentResult(() => find(opened, params)),
      requestLightningFindMultiple: params => currentResult(() => findMultiple(opened, params)),
      requestSchemaValues: reference =>
        currentResult(() => {
          const connection = indexedConnection(opened)
          if (!connection) throw new Error('Project language analysis is not ready.')
          return requestSchemaValues(connection, reference)
        }),
      requestMaterials: () =>
        currentResult(() => {
          const connection = indexedConnection(opened)
          if (!connection) throw new Error('Project language analysis is not ready.')
          return requestMaterials(connection)
        }),
      indexReady: languageService.indexReady,
      indexError: languageService.indexError,
      requestFeatureGroup: path => currentResult(() => featureGroup(opened, path)),
      requestModelAssets: path => currentResult(() => modelAssets(opened, path)),
      requestFeatureVisual: path => currentResult(() => featureVisual(opened, path)),
      requestTextureFiles: references => currentResult(() => textureFiles(opened, references)),
      requestBlockTextures: batch =>
        currentResult(() => blockTextures(opened, readers.sources, batch)),
      requestWorldBlocks: () => currentResult(() => worldBlocks(opened)),
      requestBiomeTints: path => currentResult(() => biomeTints(opened, path)),
      requestRenamePlan: (path, position, newName) =>
        currentResult(async () => {
          const connection = indexedConnection(opened)
          if (!connection) throw new Error('Project language analysis is not ready.')
          const reply = await connection.query({ type: 'renamePlan', path, position, newName })
          if (reply.type !== 'renamePlan')
            throw new Error('The language service cannot rename here.')
          if (reply.plan.resources.length) throw new Error('This rename moves files.')
          return reply.plan.changes
        }),
      assetStore: previewAssetStore() ?? undefined,
      ...readers,
      readProjectText: (path: string) => currentResult(() => own.readText(path)),
      readProjectBytes: (path: string) => currentResult(() => own.readBytes(path)),
      ...(options.settleEdits
        ? { settleEdits: () => currentResult(() => options.settleEdits!()) }
        : {}),
      listFiles: () => currentResult(() => listProjectFilesCached(opened)),
      parseJsonc,
      writeText: (path: string, text: string) =>
        currentResult(() => writeAsset(opened, readers.sources, path, text)),
      writeBytes: (path: string, bytes: Uint8Array) =>
        currentResult(() => writeAsset(opened, readers.sources, path, bytes)),
      ...(options.removeFile
        ? {
            removeFile: (path: string, discarded?: DiscardedEdits) =>
              currentResult(() => options.removeFile!(path, discarded))
          }
        : {}),
      ...(options.projectNamespace ? { projectNamespace: options.projectNamespace } : {}),
      ...(options.packRoots ? { packRoots: options.packRoots } : {})
    }
  })

  const imageEditContext = createMemo<ImageEditContext | null>(() => {
    const opened = workspace.project()
    if (!opened) return null
    const readers = previewReaders(opened)
    return {
      revision: previewRevision,
      indexReady: languageService.indexReady,
      indexError: languageService.indexError,
      ...readers,
      paletteStore: texturePaletteStoreFor(opened),
      subscribeAssetChanges: listener => assetChanges.subscribe(listener),
      listFiles: () => listProjectFilesCached(opened),
      parseJsonc,
      parseTextureSet,
      assetStore: previewAssetStore() ?? undefined,
      ...(options.projectNamespace ? { projectNamespace: options.projectNamespace } : {}),
      requestBlockTextures: batch => blockTextures(opened, readers.sources, batch),
      requestBiomeTints: path => biomeTints(opened, path),
      requestWorldBlocks: () => worldBlocks(opened),
      requestModelAssets: path => modelAssets(opened, path),
      requestLightningFind: params => find(opened, params)
    }
  })

  const particlePreviewContext = createMemo<ParticlePreviewContext | null>(() => {
    const opened = workspace.project()
    if (!opened) return null
    const readers = previewReaders(opened)
    const isCurrent = () =>
      workspace.currentProject() === opened &&
      documents.controller.sources === readers.sources &&
      readers.sources.active
    const currentResult = async <T>(read: () => Promise<T>): Promise<T> => {
      if (!isCurrent()) throw new Error('Particle preview context is stale')
      const result = await read()
      if (!isCurrent()) throw new Error('Particle preview context is stale')
      return result
    }
    return {
      revision: previewRevision,
      subscribeAssetChanges: listener =>
        assetChanges.subscribe(change => {
          if (isCurrent()) listener(change)
        }),
      requestLightningCacheData: params => currentResult(() => cacheData(opened, params)),
      assetStore: previewAssetStore() ?? undefined,
      ...readers,
      listFiles: () => listProjectFilesCached(opened),
      listVanilla: folder =>
        currentResult(async () => {
          const version = await releaseFor(undefined)
          if (!version) return []
          const { files } = await requestInstalledVanillaCatalog(version)
          return files
            .filter(file => file.path.startsWith(`${folder}/`))
            .map(file => vanillaResourcePath(version, file.path))
        }),
      entities: {
        requestLightningFind: params => currentResult(() => find(opened, params)),
        requestLightningFindMultiple: params => currentResult(() => findMultiple(opened, params)),
        requestModelAssets: path => currentResult(() => modelAssets(opened, path))
      },
      ...(options.projectNamespace ? { projectNamespace: options.projectNamespace } : {}),
      ...(options.packRoots ? { packRoots: options.packRoots } : {}),
      writeBytes: (path: string, bytes: Uint8Array) =>
        writeAsset(opened, readers.sources, path, bytes),
      writeText: (path: string, text: string) => writeAsset(opened, readers.sources, path, text),
      parseJsonc
    }
  })

  let projectIndexVersion = 0
  const [projectIndexRevision, setProjectIndexRevision] = createSignal(0)
  let projectFilesCacheProject: OpenedProject | null = null
  let projectFilesCacheRevision = -1
  let projectFilesCachePromise: Promise<string[]> | null = null

  function markProjectIndexDirty() {
    setProjectIndexRevision(++projectIndexVersion)
    projectFilesCacheProject = null
    projectFilesCacheRevision = -1
    projectFilesCachePromise = null
  }

  function listProjectFilesCached(opened: OpenedProject): Promise<string[]> {
    if (
      projectFilesCacheProject === opened &&
      projectFilesCacheRevision === projectIndexVersion &&
      projectFilesCachePromise
    ) {
      return projectFilesCachePromise
    }
    projectFilesCacheProject = opened
    projectFilesCacheRevision = projectIndexVersion
    projectFilesCachePromise = discoverProjectFiles(opened).catch(error => {
      if (projectFilesCacheProject === opened) projectFilesCachePromise = null
      throw error
    })
    return projectFilesCachePromise
  }

  async function requestFeatureGroupsFor() {
    const request = ++featureGroupsRequest
    const opened = workspace.project()
    if (!opened) return []
    const connection = indexedConnection(opened)
    if (!connection) return []
    const revision = languageService.indexRevision()
    const session = opened.session
    const storageRevision = documents.controller.storageRevision
    const operation = captureProjectOperation(
      workspace.currentProject,
      documents,
      () =>
        request === featureGroupsRequest &&
        indexedConnection(opened) === connection &&
        languageService.indexRevision() === revision &&
        opened.session === session &&
        documents.controller.storageRevision === storageRevision
    )
    if (!operation) return []
    const [groups, graph] = await operation.run(() =>
      Promise.all([
        requestFeatureGroups(connection),
        session.dependencyGraph?.() ?? Promise.resolve({ built: false, current: false, nodes: [] })
      ])
    )
    operation.assertCurrent()
    setFeatureImportsState(() => (!graph.built ? 'not-built' : graph.current ? 'ready' : 'stale'))
    return includeBuildDependencies(groups, graph)
  }

  /** A vanilla seed's members layer over the project; the release answers alone without a session. */
  async function requestFeatureGroupFor(path: string) {
    const vanilla = parseVanillaResourcePath(path)?.version
    const connection = languageService.connection() ?? (vanilla ? vanillaQueries : null)
    if (!connection) throw new Error('Language service is not ready.')
    return requestFeatureGroup(connection, path, vanilla)
  }

  /** Throws unless `path` is a project-relative file path extensions may query. */
  const assertProjectPath = (path: string, { colon = true } = {}) => {
    if (
      !path ||
      path.split('/').some(part => part === '' || part === '.' || part === '..') ||
      path.includes('\\') ||
      /^[a-z]:/i.test(path) ||
      (!colon && path.includes(':')) ||
      parseVanillaResourcePath(path)
    ) {
      throw new Error('Expected a project-relative file path.')
    }
  }

  const extensionFeatureGroups: import('@salplabs/ide-extension-api').FeatureGroupHost = {
    async get(path, signal) {
      assertProjectPath(path)
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => !signal.aborted
      )
      if (!operation) throw new Error('Open a project first.')
      const connection = indexedConnection(operation.project)
      if (!connection) throw new Error('The project index is still getting ready.')
      const group = await operation.run(() => requestFeatureGroup(connection, path))
      operation.assertCurrent()
      if (!group.members.length) return null
      return {
        seedPath: group.seedPath ?? path,
        seedIdentifier: group.seedIdentifier,
        members: group.members.map(({ path, kind, identifiers }) => ({ path, kind, identifiers })),
        connections: group.connections ?? []
      }
    }
  }

  /** Who uses a project file and what it uses, from the language session's index. */
  const extensionReferences: import('@salplabs/ide-extension-api').FileReferenceHost = {
    async get(path, signal) {
      // The language service takes no `:` in a reference path, as for
      // symbol references; feature groups take any project file name.
      assertProjectPath(path, { colon: false })
      const operation = captureProjectOperation(
        workspace.currentProject,
        documents,
        () => !signal.aborted
      )
      if (!operation) throw new Error('Open a project first.')
      const connection = indexedConnection(operation.project)
      if (!connection) throw new Error('The project index is still getting ready.')
      const references = await operation.run(() => requestFileReferences(connection, path))
      operation.assertCurrent()
      const links = (links: typeof references.incoming) =>
        links.map(({ path, kind, exists, sites }) => ({
          path,
          kind,
          exists,
          sites: sites.map(({ value, range }) => ({ value, range: range ?? null }))
        }))
      return {
        path: references.path,
        kind: references.kind,
        incoming: links(references.incoming),
        outgoing: links(references.outgoing),
        complete: references.complete,
        coverage: references.coverage
      }
    }
  }

  /**
   * Unused project files, with why; `null` while the project index is not
   * ready or the project changed during the request.
   */
  async function requestUnusedFilesFor() {
    const opened = workspace.currentProject()
    const connection = opened && indexedConnection(opened)
    if (!opened || !connection) return null
    const files = await requestUnusedFiles(connection)
    return workspace.currentProject() === opened ? files : null
  }

  /** Bases of a duplicable kind in the language session's index (it follows open buffers). */
  async function requestFeatureCatalogFor(kind: string) {
    const connection = languageService.connection()
    if (!connection) throw new Error('Language service is not ready.')
    return requestFeatureCatalog(connection, kind)
  }

  return {
    assetChanges,
    featureImportsState,
    publisher,
    previewAssetStore,
    projectResourceServices,
    modelPreviewContext,
    imageEditContext,
    particlePreviewContext,
    projectIndexRevision,
    currentIndexRevision: () => projectIndexVersion,
    listProjectFilesCached,
    requestFeatureGroups: requestFeatureGroupsFor,
    requestFeatureGroup: requestFeatureGroupFor,
    extensionFeatureGroups,
    extensionReferences,
    requestUnusedFiles: requestUnusedFilesFor,
    requestFeatureCatalog: requestFeatureCatalogFor
  }
}
