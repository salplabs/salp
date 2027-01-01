import { createEffect, createSignal, markRaw, onCleanup } from '@solidjs/signals'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { projectMetadataIo } from '~/project/projectMetadata'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import type { EditorServices, FileServices } from '~/workbench/resources/editorServices'
import { releaseFor } from '~/workbench/preview/layeredFiles'
import { previewReleaseRevision } from '~/workbench/preview/previewReleaseRevision'

import type { WorkspaceSources } from '@salplabs/ide-core/workspace'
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
import type { useProjectWorkspace } from '~/project/useProjectWorkspace'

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
type ProjectWorkspace = ReturnType<typeof useProjectWorkspace>
type StudioFiles = FileServices & Pick<EditorServices, 'listFiles'>

type IdePreviewServicesOptions = {
  workspace: ProjectWorkspace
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
  const { workspace, lifetime, documents, languageService, files } = options
  const { assetChanges, publisher } = files
  const [featureImportsState, setFeatureImportsState] = createSignal<
    'not-built' | 'stale' | 'ready'
  >('not-built')
  let featureGroupsRequest = 0
  const retireProject = () => {
    featureGroupsRequest++
    setFeatureImportsState(() => 'not-built')
  }
  onCleanup(lifetime.onEnd(retireProject))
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
  const previewRevision = heldWhileHidden(
    () => languageService.indexRevision() + previewReleaseRevision()
  )
  const indexReady = heldWhileHidden(languageService.indexReady)
  const indexError = heldWhileHidden(languageService.indexError)
  // Local IO is available as soon as the project opens. Optional index lookups
  // must not queue behind the initial workspace scan; consumers retry through
  // indexRevision when that scan completes. Read the connection at call time
  // so attaching/recovering LSP does not replace a context and reload its pane.
  function indexedConnection(opened: OpenedProject) {
    if (workspace.projectNow() !== opened || !languageService.indexReady()) return null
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

  /** What only a project can answer. Everything fails once `controller` ends. */
  function projectContexts(
    project: OpenedProject,
    controller: ProjectController,
    files: StudioFiles
  ) {
    const operation = lifetime.capture()!
    const { sources } = controller
    const { run, runWrite, own } = operation
    /** A file that was opened by itself isn't in the index. */
    const unlessOpened =
      <T>(empty: () => T, request: (path: string) => Promise<T>) =>
      (path: string) =>
        isOpenedFilePath(path) ? Promise.resolve(empty()) : run(() => request(path))
    const query = <T>(request: (connection: LanguageServerConnection) => Promise<T>) =>
      run(() => {
        const connection = indexedConnection(project)
        if (!connection) throw new Error('Project language analysis is not ready.')
        return request(connection)
      })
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
      revision: previewRevision,
      indexReady,
      indexError,
      subscribeAssetChanges: (listener: AssetChangeListener) =>
        own(assetChanges.subscribe(listener)),
      projectNamespace: options.projectNamespace
    }
    const entities = {
      requestLightningFind: (params: Parameters<typeof find>[1]) =>
        run(() => find(project, params)),
      requestLightningFindMultiple: (params: Parameters<typeof findMultiple>[1]) =>
        run(() => findMultiple(project, params)),
      requestModelAssets: unlessOpened(noModelAssets, path => modelAssets(project, path))
    }
    const blocks = {
      requestBlockTextures: (batch: BlockTextureBatch) =>
        run(() => blockTextures(project, sources, batch)),
      requestWorldBlocks: () => run(() => worldBlocks(project)),
      requestBiomeTints: (path: string) => run(() => biomeTints(project, path))
    }
    const preview = {
      packRoots: options.packRoots,
      requestLightningCacheData: async (params: Parameters<typeof cacheData>[1]) =>
        params.path && isOpenedFilePath(params.path) ? {} : run(() => cacheData(project, params)),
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
          query(connection => requestSchemaValues(connection, reference)),
        requestMaterials: () => query(requestMaterials),
        requestFeatureGroup: unlessOpened<{ seedIdentifier?: string | null }>(
          () => ({}),
          path => featureGroup(project, path)
        ),
        requestFeatureVisual: unlessOpened(noFeatureVisual, path => featureVisual(project, path)),
        requestTextureFiles: references => run(() => textureFiles(project, references)),
        requestRenamePlan: (path, position, newName) =>
          query(async connection => {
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
    const request = ++featureGroupsRequest
    const opened = workspace.project()
    if (!opened) return []
    const connection = indexedConnection(opened)
    if (!connection) return []
    const revision = languageService.indexRevision()
    const session = opened.session
    const storageRevision = documents.controller.storageRevision
    const operation = lifetime.capture(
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
      const operation = lifetime.capture(() => !signal.aborted)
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
      const operation = lifetime.capture(() => !signal.aborted)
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
    const opened = workspace.projectNow()
    const connection = opened && indexedConnection(opened)
    if (!opened || !connection) return null
    const files = await requestUnusedFiles(connection)
    return workspace.projectNow() === opened ? files : null
  }

  /** Bases of a duplicable kind in the language session's index (it follows open buffers). */
  async function requestFeatureCatalogFor(kind: string) {
    const connection = languageService.connection()
    if (!connection) throw new Error('Language service is not ready.')
    return requestFeatureCatalog(connection, kind)
  }

  return {
    featureImportsState,
    createContexts,
    requestFeatureGroups: requestFeatureGroupsFor,
    requestFeatureGroup: requestFeatureGroupFor,
    extensionFeatureGroups,
    extensionReferences,
    requestUnusedFiles: requestUnusedFilesFor,
    requestFeatureCatalog: requestFeatureCatalogFor
  }
}
