import { heldWhileHidden } from '@salplabs/ui/view-shown'
import {
  requestDocumentSymbols,
  requestWorkspaceSymbols,
  requestFeatureVisual,
  requestMaterials,
  requestSchemaValues,
  requestTextureFiles,
  requestFeatureCatalog,
  requestFeatureGroup,
  requestFeatureGroups,
  requestFileReferences,
  requestUnusedFiles,
  requestModelAssets,
  includeBuildDependencies,
  requestLightningCacheData,
  requestLightningFind,
  requestLightningFindMultiple,
  requestBiomeTints,
  requestBlockTextures,
  requestWorldBlocks,
  vanillaQueries,
  type BlockTextureBatch
} from '@salplabs/ide-runtime/browser'
import {
  IMAGE_EXTENSIONS,
  type JigsawPreviewInput,
  type VanillaVersion,
  type LanguageServerConnection
} from '@salplabs/ide-runtime/protocol'
import {
  noModelAssets,
  noFeatureVisual,
  type ModelPreviewContext,
  type EntityQueries,
  type PreviewContextBase
} from '~/workbench/preview/previewContext'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import { createSignal, onCleanup } from '@solidjs/signals'
import { isOpenedFilePath } from './openedFiles'
import { releaseFor } from '~/workbench/preview/layeredFiles'
import type { ProjectOperation } from '~/project/projectOperation'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectController } from '~/workbench/editor/useWorkspace'
import { previewReleaseRevision } from '~/workbench/preview/previewReleaseRevision'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import type { ProjectFiles } from './useProjectFiles'
import type { BuildStateSnapshot } from '~/builds/buildState'

const STRUCTURE_PATH = /\.mcstructure$/i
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

type Inputs = {
  languageService: ReturnType<typeof useLanguageService>
  documents: Pick<WorkspaceDocuments, 'controller' | 'subscribeActivation'>
  files: Pick<ProjectFiles, 'revision' | 'revisionNow'>
  build: {
    state(): Pick<BuildStateSnapshot, 'finishedAt'>
    snapshot(): Pick<BuildStateSnapshot, 'finishedAt'>
  }
}

/**
 * What asks the language server about the project. Every answer is discarded when its connection or
 * project ends. Answers that have to fit the current files are also discarded when those change.
 * Previews keep an answer that is one edit old, because they load again when `revision` changes.
 */
export function createProjectQueries({
  languageService: language,
  documents,
  files,
  build
}: Inputs) {
  const view = {
    index: language.indexRevision,
    files: files.revision,
    indexedBuild: language.builtRevision,
    build: () => build.state().finishedAt,
    storage: () => documents.controller.storageRevision
  }
  const command: typeof view = {
    index: language.indexRevisionNow,
    files: files.revisionNow,
    indexedBuild: language.builtRevisionNow,
    build: () => build.snapshot().finishedAt,
    storage: view.storage
  }

  function dependsOn<T extends string | number>(
    select: (inputs: typeof view) => T,
    connectionNow = language.indexedConnectionNow
  ) {
    const revision = heldWhileHidden(() => select(view))
    function capture(controller = documents.controller, signal?: AbortSignal) {
      const connected = connectionNow()
      const project = controller.project
      if (!connected || !project) return null
      const { connection, signal: owner } = connected
      const session = project.session
      const revision = select(command)
      const operation = controller.captureOperation(
        () =>
          project.session === session &&
          connectionNow()?.connection === connection &&
          select(command) === revision,
        undefined,
        { signal: signal ? AbortSignal.any([owner, signal]) : owner }
      )
      return Object.assign(operation, { owner, revision, session, connection })
    }
    return { revision, capture }
  }

  // Requests during the initial scan wait for it in the runtime.
  const duringScan = dependsOn(() => 0, language.connectionNow)
  const afterScan = dependsOn(() => 0)
  const currentIndex = dependsOn(input => input.index())
  const groups = dependsOn(input =>
    JSON.stringify([input.index(), input.files(), input.build(), input.storage()])
  )
  const unused = dependsOn(input => input.index() + input.files() + input.indexedBuild())

  function previews(operation: ProjectOperation) {
    const { controller } = operation
    const { sources } = controller
    // Before the initial scan finishes, vanilla answers alone. Local IO never waits for it.
    function layered<T>(
      path: string | undefined,
      request: (connection: typeof vanillaQueries, vanilla: VanillaVersion | null) => Promise<T>
    ) {
      const query = afterScan.capture(controller)
      const owner = query ?? controller.captureOperation()
      return owner.run(async () => {
        const vanilla = await releaseFor(path)
        owner.assertCurrent()
        return request(query?.connection ?? vanillaQueries, vanilla)
      })
    }
    function withVanilla<T extends object, R>(
      path: string | undefined,
      params: T,
      request: (
        connection: typeof vanillaQueries,
        params: T & { vanilla: VanillaVersion | null }
      ) => Promise<R>
    ) {
      const input: T & { vanilla: VanillaVersion | null } = { ...params, vanilla: null }
      return layered(path, (connection, vanilla) => {
        input.vanilla = vanilla
        return request(connection, input)
      })
    }

    const forFile =
      <T>(
        empty: () => T,
        request: (
          connection: typeof vanillaQueries,
          path: string,
          vanilla: VanillaVersion | null
        ) => Promise<T>
      ) =>
      (path: string) =>
        isOpenedFilePath(path)
          ? Promise.resolve(empty())
          : layered(path, (connection, vanilla) => request(connection, path, vanilla))
    const requireIndex = async <T>(
      capture: typeof currentIndex.capture,
      request: (connection: LanguageServerConnection) => Promise<T>
    ) => {
      operation.assertCurrent()
      const index = capture(controller)
      if (!index) throw new Error('Project language analysis is not ready.')
      return index.run(() => request(index.connection))
    }
    const model = {
      requestSchemaValues: reference =>
        requireIndex(afterScan.capture, connection => requestSchemaValues(connection, reference)),
      requestMaterials: () => requireIndex(afterScan.capture, requestMaterials),
      requestFeatureGroup: path => {
        if (isOpenedFilePath(path)) return Promise.resolve({})
        const query = afterScan.capture(controller)
        return (query ?? controller.captureOperation()).run(() =>
          requestFeatureGroup(
            query?.connection ?? vanillaQueries,
            path,
            parseVanillaResourcePath(path)?.version
          )
        )
      },
      requestFeatureVisual: forFile(noFeatureVisual, requestFeatureVisual),
      requestTextureFiles: references =>
        layered(undefined, (connection, vanilla) =>
          requestTextureFiles(connection, references, vanilla)
        ),
      requestRenamePlan: (path, position, newName) =>
        requireIndex(currentIndex.capture, async connection => {
          const reply = await connection.query({ type: 'renamePlan', path, position, newName })
          if (reply.type !== 'renamePlan')
            throw new Error('The language service cannot rename here.')
          if (reply.plan.resources.length) throw new Error('This rename moves files.')
          return reply.plan.changes
        })
    } satisfies Partial<ModelPreviewContext>
    const entities = {
      requestLightningFind: params => withVanilla(undefined, params, requestLightningFind),
      requestLightningFindMultiple: params =>
        withVanilla(undefined, params, requestLightningFindMultiple),
      requestModelAssets: forFile(noModelAssets, requestModelAssets)
    } satisfies EntityQueries
    const blocks = {
      requestBlockTextures: async (batch: BlockTextureBatch) => {
        operation.assertCurrent()
        const input: Parameters<typeof requestBlockTextures>[1] = {
          ...batch,
          overlays: sources.capture(batchImageFilter(batch))
        }
        return layered(undefined, (connection, vanilla) => {
          input.vanilla = vanilla
          return requestBlockTextures(connection, input)
        })
      },
      requestWorldBlocks: () => layered(undefined, requestWorldBlocks),
      requestBiomeTints: (path: string) =>
        layered(path, (connection, vanilla) => requestBiomeTints(connection, path, vanilla))
    }
    return {
      model,
      entities,
      blocks,
      requestLightningCacheData: async (
        params: Parameters<PreviewContextBase['requestLightningCacheData']>[0]
      ) =>
        params.path && isOpenedFilePath(params.path)
          ? {}
          : withVanilla(params.path, params, requestLightningCacheData)
    }
  }

  const agent = {
    async find(
      controller: ProjectController,
      params: Parameters<EntityQueries['requestLightningFind']>[0]
    ) {
      const query = duringScan.capture(controller)
      if (!query) return []
      return query.run(async () => {
        const input = { ...params, vanilla: await releaseFor(undefined) }
        query.assertCurrent()
        return requestLightningFind(query.connection, input)
      })
    },
    async worldBlocks(operation: ProjectOperation) {
      const query = duringScan.capture(operation.controller)
      const vanilla = await releaseFor(undefined)
      if (!query && !vanilla) throw new Error('No block library is available.')
      return (query ?? operation).run(() =>
        requestWorldBlocks(query?.connection ?? vanillaQueries, vanilla)
      )
    },
    async schemaModels(
      path: string,
      source: string,
      pointers: readonly string[],
      recursive: boolean
    ) {
      const query = duringScan.capture()
      if (!query) throw new Error('Language analysis is not running yet. Retry in a moment.')
      return query.run(async () => {
        const { requestDraftJsonEditorModels } =
          await import('~/language/client/requestDraftJsonEditorModels')
        query.assertCurrent()
        return requestDraftJsonEditorModels(query.connection, path, source, pointers, {
          recursive,
          skipValidation: true,
          signal: query.signal
        })
      })
    }
  }

  function symbols() {
    const query = duringScan.capture()
    if (!query) return null
    const { connection, signal, run, cancel, isCurrent } = query
    return {
      cancel,
      isCurrent,
      document: (path: string) =>
        run(() => requestDocumentSymbols(connection, connection.toFileUri(path), path, signal)),
      workspace: (text: string) =>
        run(() =>
          requestWorkspaceSymbols(connection, text, uri => connection.toProjectPath(uri), signal)
        )
    }
  }

  async function assembleJigsaw(controller: ProjectController, input: JigsawPreviewInput) {
    const connection = await language.waitForIndex()
    const query = afterScan.capture(controller)
    if (!query || query.connection !== connection) throw new Error('Workspace operation is stale')
    return query.run(() => {
      if (!connection.assembleJigsaw)
        throw new Error('This language host cannot assemble jigsaw previews.')
      const overlays = controller.sources.capture(path => STRUCTURE_PATH.test(path))
      return connection.assembleJigsaw({ ...input, overlays })
    })
  }

  const [featureImportsState, setFeatureImportsState] = createSignal<
    'not-built' | 'stale' | 'ready'
  >('not-built')
  let pendingGroups: ReturnType<typeof groups.capture> = null
  onCleanup(
    documents.subscribeActivation(() => {
      pendingGroups = null
      setFeatureImportsState(() => 'not-built')
    })
  )

  async function requestFeatureGroupsFor() {
    pendingGroups?.cancel()
    const query = (pendingGroups = groups.capture())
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
    const query = duringScan.capture()
    if (query) return query.run(() => requestFeatureGroup(query.connection, path, vanilla))
    if (vanilla) return requestFeatureGroup(vanillaQueries, path, vanilla)
    throw new Error('Language service is not ready.')
  }

  /**
   * Unused project files, with why; `null` while the project index is not
   * ready or the project changed during the request.
   */
  async function requestUnusedFilesFor() {
    const query = unused.capture()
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
    const query = duringScan.capture()
    if (!query) throw new Error('Language service is not ready.')
    return query.run(() => requestFeatureCatalog(query.connection, kind))
  }

  async function extension<T>(
    signal: AbortSignal,
    request: (connection: LanguageServerConnection) => Promise<T>
  ) {
    const { controller } = documents
    if (!controller.project) throw new Error('Open a project first.')
    const query = currentIndex.capture(controller, signal)
    if (!query) throw new Error('The project index is still getting ready.')
    const answer = await query.run(() => request(query.connection))
    query.assertCurrent()
    return answer
  }

  const featureGroups: {
    revision(): string
    capture(): { owner: AbortSignal; revision: string; isCurrent(): boolean } | null
    request: typeof requestFeatureGroupsFor
    importsState: typeof featureImportsState
  } = { ...groups, request: requestFeatureGroupsFor, importsState: featureImportsState }

  return {
    connection: language.connection,
    indexReady: heldWhileHidden(language.indexReady),
    indexError: heldWhileHidden(language.indexError),
    agent,
    symbols,
    assembleJigsaw,
    previews,
    // Both revisions only grow, so their sum changes whenever either does.
    revision: heldWhileHidden(() => view.index() + previewReleaseRevision()),
    extensionFeatureGroup: (path: string, signal: AbortSignal) =>
      extension(signal, connection => requestFeatureGroup(connection, path)),
    extensionReferences: (path: string, signal: AbortSignal) =>
      extension(signal, connection => requestFileReferences(connection, path)),
    groups: featureGroups,
    requestFeatureGroup: requestFeatureGroupFor,
    requestFeatureCatalog: requestFeatureCatalogFor,
    studioRevision: heldWhileHidden(() => view.index() + view.files()),
    unused: {
      revision: () => (language.indexReady() ? unused.revision() : null),
      request: requestUnusedFilesFor
    },
    owner: language.indexOwner,
    ownerNow: () => language.indexedConnectionNow()?.signal ?? null
  }
}

export type ProjectQueries = ReturnType<typeof createProjectQueries>
