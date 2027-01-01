import { createSignal, markRaw, onCleanup } from '@solidjs/signals'
import { projectMetadataIo } from '~/project/projectMetadata'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import type { EditorServices, FileServices } from '~/workbench/resources/editorServices'
import { releaseFor } from '~/workbench/preview/layeredFiles'
import { createProjectQueries } from './projectQueries'

import {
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
import { IMAGE_EXTENSIONS, type LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { AssetChangeListener } from '@salplabs/asset-source'
import { isOpenedFilePath, type OpenedFileStore } from './openedFiles'

import {
  noFeatureVisual,
  noModelAssets,
  type ModelPreviewContext,
  type ParticlePreviewContext,
  type ImageEditContext
} from '~/workbench/preview/previewContext'
import {
  createTexturePaletteStore,
  TEXTURE_PALETTE_FILE
} from '~/workbench/creation/texturePalettes'
import { PreviewAssetStore } from '~/workbench/preview/assetStore'
import {
  parseVanillaResourcePath,
  vanillaResourcePath
} from '@salplabs/ide-runtime/vanilla-resource'
import type { IdeDocuments } from './useIdeDocuments'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectFiles } from './useProjectFiles'

const IMAGE_PATH = new RegExp(`\\.(?:${IMAGE_EXTENSIONS.join('|')})$`, 'i')

/**
 * Which unsaved images a block texture batch can resolve to: an image whose
 * stem ends with a reference (`RP/textures/blocks/stone.png` for
 * `textures/blocks/stone`), or its `_opaque`/`_carried` variant, as
 * `Layers::texture_file` tries them. Other buffers are never copied or sent.
 */
function batchImageFilter(batch: BlockTextureBatch): (path: string) => boolean {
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

type LanguageService = ReturnType<typeof useLanguageService>
type StudioFiles = FileServices & Pick<EditorServices, 'listFiles'>

type IdePreviewServicesOptions = {
  build: Parameters<typeof createProjectQueries>[0]['build']
  lifetime: ProjectLifetime
  documents: IdeDocuments
  openedFiles: Pick<OpenedFileStore, 'listResourceFiles'>
  languageService: LanguageService
  files: ProjectFiles
  refreshGitStatus?: () => Promise<unknown>
  /** The project's pack folders, for vanilla fallbacks by pack path. */
  packRoots(): Readonly<Record<string, string>>
  /** Waits until the session and index have read the editors' unsaved edits. */
  settleEdits(): Promise<void>
  /** The project's namespace from its config. */
  projectNamespace(): string | null
  /** An editor wrote a file that was not there, so the explorer lists it. */
  fileCreated(): void
}

export type PreviewServices = ReturnType<typeof useIdePreviewServices>

/** What previews and studios read, and what the index knows about the files of the project. */
export function useIdePreviewServices(options: IdePreviewServicesOptions) {
  const { lifetime, documents, languageService, files } = options
  const { assetChanges, publisher } = files
  const [featureImportsState, setFeatureImportsState] = createSignal<
    'not-built' | 'stale' | 'ready'
  >('not-built')
  const queries = createProjectQueries(options)
  let pendingGroups: ReturnType<typeof queries.groups.capture> = null
  onCleanup(
    lifetime.onEnd(() => {
      pendingGroups = null
      setFeatureImportsState(() => 'not-built')
    })
  )
  /** What only a project can answer. Everything fails once `controller` ends. */
  function projectContexts(
    project: OpenedProject,
    controller: ProjectController,
    files: StudioFiles
  ) {
    const operation = lifetime.capture()!
    const { sources } = controller
    const { run, runWrite, own } = operation
    // Before the initial scan finishes, vanilla answers alone. Local IO never waits for it.
    const layered = <T>(request: (connection: typeof vanillaQueries) => Promise<T>) =>
      queries.layered(controller, connection => request(connection ?? vanillaQueries))
    const unlessOpened =
      <T>(
        empty: () => T,
        request: (connection: typeof vanillaQueries, path: string) => Promise<T>
      ) =>
      (path: string) =>
        isOpenedFilePath(path)
          ? Promise.resolve(empty())
          : layered(connection => request(connection, path))
    const query = async <T>(
      capture: typeof queries.index,
      request: (connection: LanguageServerConnection) => Promise<T>
    ) => {
      operation.assertCurrent()
      const index = capture(controller)
      if (!index) throw new Error('Project language analysis is not ready.')
      return index.run(() => request(index.connection))
    }
    const write = (path: string, content: string | Uint8Array) =>
      runWrite(async () => {
        if (isOpenedFilePath(path)) {
          const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
          return files.saveBytes({ path }, bytes)
        }
        const { writeStudioFile } = await import('./filePlan')
        if (await writeStudioFile(operation, documents, publisher, path, content))
          options.fileCreated()
      })
    const shared = {
      revision: queries.revision,
      indexReady: queries.indexReady,
      indexError: queries.indexError,
      subscribeAssetChanges: (listener: AssetChangeListener) =>
        own(assetChanges.subscribe(listener)),
      projectNamespace: options.projectNamespace
    }
    const entities = {
      requestLightningFind: params =>
        layered(async connection =>
          requestLightningFind(connection, { ...params, vanilla: await releaseFor(undefined) })
        ),
      requestLightningFindMultiple: params =>
        layered(async connection =>
          requestLightningFindMultiple(connection, {
            ...params,
            vanilla: await releaseFor(undefined)
          })
        ),
      requestModelAssets: unlessOpened(noModelAssets, async (connection, path) =>
        requestModelAssets(connection, path, await releaseFor(path))
      )
    } satisfies Partial<ModelPreviewContext>
    const blocks = {
      requestBlockTextures: (batch: BlockTextureBatch) =>
        layered(async connection =>
          requestBlockTextures(connection, {
            ...batch,
            overlays: sources.capture(batchImageFilter(batch)),
            vanilla: await releaseFor(undefined)
          })
        ),
      requestWorldBlocks: () =>
        layered(async connection => requestWorldBlocks(connection, await releaseFor(undefined))),
      requestBiomeTints: (path: string) =>
        layered(async connection => requestBiomeTints(connection, path, await releaseFor(path)))
    }
    const preview = {
      packRoots: options.packRoots,
      requestLightningCacheData: async (
        params: Parameters<ModelPreviewContext['requestLightningCacheData']>[0]
      ) =>
        params.path && isOpenedFilePath(params.path)
          ? {}
          : layered(async connection =>
              requestLightningCacheData(connection, {
                ...params,
                vanilla: await releaseFor(params.path)
              } as never)
            ),
      writeText: write,
      writeBytes: write
    }
    return {
      model: {
        ...shared,
        ...preview,
        ...entities,
        ...blocks,
        requestSchemaValues: reference =>
          query(queries.indexed, connection => requestSchemaValues(connection, reference)),
        requestMaterials: () => query(queries.indexed, requestMaterials),
        requestFeatureGroup: unlessOpened<{ seedIdentifier?: string | null }>(
          () => ({}),
          (connection, path) =>
            requestFeatureGroup(connection, path, parseVanillaResourcePath(path)?.version)
        ),
        requestFeatureVisual: unlessOpened(noFeatureVisual, async (connection, path) =>
          requestFeatureVisual(connection, path, await releaseFor(path))
        ),
        requestTextureFiles: references =>
          layered(async connection =>
            requestTextureFiles(connection, references, await releaseFor(undefined))
          ),
        requestRenamePlan: (path, position, newName) =>
          query(queries.index, async connection => {
            const reply = await connection.query({ type: 'renamePlan', path, position, newName })
            if (reply.type !== 'renamePlan')
              throw new Error('The language service cannot rename here.')
            if (reply.plan.resources.length) throw new Error('This rename moves files.')
            return reply.plan.changes
          }),
        readProjectText: path =>
          run(() => controller.readText(path, path => project.fs.readText(path))),
        readProjectBytes: path =>
          run(() => sources.readBytes(path, path => project.fs.readBytes(path))),
        settleEdits: () => run(options.settleEdits),
        removeFile: files.deleteFile
      } satisfies Partial<ModelPreviewContext>,
      image: {
        ...shared,
        ...entities,
        ...blocks,
        paletteStore: createTexturePaletteStore(
          projectMetadataIo(
            operation,
            TEXTURE_PALETTE_FILE,
            'texture-palette',
            options.refreshGitStatus
          )
        )
      } satisfies Partial<ImageEditContext>,
      particle: {
        ...shared,
        ...preview,
        listVanilla: folder =>
          run(async () => {
            const version = await releaseFor(undefined)
            if (!version) return []
            const { files } = await requestInstalledVanillaCatalog(version)
            return files
              .filter(file => file.path.startsWith(`${folder}/`))
              .map(file => vanillaResourcePath(version, file.path))
          }),
        entities
      } satisfies Partial<ParticlePreviewContext>
    }
  }

  /** What the studios of a project read, or those of the files without one. */
  function createContexts(controller: ProjectController, files: StudioFiles) {
    const assetStore = markRaw(
      new PreviewAssetStore({
        sources: controller.sources,
        readText: files.readText,
        readBytes: files.readBytes,
        parseJsonc,
        getDocument: path => {
          const resource = documents.getResource(path)
          return resource?.snapshot().loading ? undefined : resource?.document
        },
        subscribeAssetChanges: listener => assetChanges.subscribe(listener)
      })
    )
    controller.signal.addEventListener('abort', () => assetStore.dispose(), { once: true })
    const shared = {
      captureOperation: (ownsRequest?: () => boolean) => controller.captureOperation(ownsRequest),
      readText: files.readText,
      readBytes: files.readBytes,
      listFiles: async () => [
        ...new Set([...(await files.listFiles()), ...options.openedFiles.listResourceFiles()])
      ],
      parseJsonc,
      assetStore
    }
    const { project } = controller
    const own = project && projectContexts(project, controller, files)
    return {
      model: {
        ...shared,
        requestLightningCacheData: async () => ({}),
        requestLightningFind: async () => [],
        requestLightningFindMultiple: async () => [],
        requestModelAssets: async () => noModelAssets(),
        requestFeatureVisual: async () => noFeatureVisual(),
        ...own?.model
      } satisfies ModelPreviewContext,
      image: { ...shared, parseTextureSet, ...own?.image } satisfies ImageEditContext,
      particle: {
        ...shared,
        requestLightningCacheData: async () => ({}),
        ...own?.particle
      } satisfies ParticlePreviewContext
    }
  }

  async function requestFeatureGroupsFor() {
    pendingGroups?.cancel()
    const query = (pendingGroups = queries.groups.capture())
    if (!query) return []
    const { connection, session } = query
    try {
      const [groups, graph] = await query.run(() =>
        Promise.all([
          requestFeatureGroups(connection),
          session.dependencyGraph?.() ??
            Promise.resolve({ built: false, current: false, nodes: [] })
        ])
      )
      query.assertCurrent()
      setFeatureImportsState(() => (!graph.built ? 'not-built' : graph.current ? 'ready' : 'stale'))
      return includeBuildDependencies(groups, graph)
    } finally {
      if (pendingGroups === query) pendingGroups = null
    }
  }

  /** A vanilla seed's members layer over the project; the release answers alone without a session. */
  async function requestFeatureGroupFor(path: string) {
    const vanilla = parseVanillaResourcePath(path)?.version
    const query = queries.connected()
    if (query) return query.run(() => requestFeatureGroup(query.connection, path, vanilla))
    if (vanilla) return requestFeatureGroup(vanillaQueries, path, vanilla)
    throw new Error('Language service is not ready.')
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
      const group = await queries.extension(signal, connection =>
        requestFeatureGroup(connection, path)
      )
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
      const references = await queries.extension(signal, connection =>
        requestFileReferences(connection, path)
      )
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
    const query = queries.unused.capture()
    if (!query) return null
    try {
      return await query.run(() => requestUnusedFiles(query.connection))
    } catch (error) {
      if (!query.isCurrent()) return null
      throw error
    }
  }

  /** Bases of a duplicable kind in the language session's index (it follows open buffers). */
  async function requestFeatureCatalogFor(kind: string) {
    const query = queries.connected()
    if (!query) throw new Error('Language service is not ready.')
    return query.run(() => requestFeatureCatalog(query.connection, kind))
  }

  return {
    featureImportsState,
    queries,
    unusedRevision: () => (languageService.indexReady() ? queries.unused.revision() : null),
    createContexts,
    requestFeatureGroups: requestFeatureGroupsFor,
    requestFeatureGroup: requestFeatureGroupFor,
    extensionFeatureGroups,
    extensionReferences,
    requestUnusedFiles: requestUnusedFilesFor,
    requestFeatureCatalog: requestFeatureCatalogFor
  }
}
