import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type { LanguageServerConnection } from '@salplabs/ide-runtime/protocol'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectController } from '~/workbench/editor/useIdeWorkspace'
import { previewReleaseRevision } from '~/workbench/preview/previewReleaseRevision'
import type { IdeDocuments } from './useIdeDocuments'
import type { ProjectFiles } from './useProjectFiles'
import type { BuildStateSnapshot } from '~/builds/buildState'

type Inputs = {
  languageService: ReturnType<typeof useLanguageService>
  documents: IdeDocuments
  files: ProjectFiles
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
      return {
        owner,
        revision,
        session,
        connection,
        isCurrent: operation.isCurrent,
        assertCurrent: operation.assertCurrent,
        run: operation.run,
        signal: operation.signal,
        cancel: operation.cancel
      }
    }
    return { revision, capture }
  }

  // Requests during the initial scan wait for it in the runtime.
  const connected = dependsOn(() => 0, language.connectionNow)
  const indexed = dependsOn(() => 0)
  const index = dependsOn(input => input.index())
  const groups = dependsOn(input =>
    JSON.stringify([input.index(), input.files(), input.build(), input.storage()])
  )
  const unused = dependsOn(input => input.index() + input.files() + input.indexedBuild())

  function layered<T>(
    controller: ProjectController,
    request: (connection: LanguageServerConnection | null) => Promise<T>
  ) {
    const query = indexed.capture(controller)
    return query
      ? query.run(() => request(query.connection))
      : controller.captureOperation().run(() => request(null))
  }

  async function waitForIndex<T>(
    controller: ProjectController,
    request: (connection: LanguageServerConnection) => Promise<T>
  ) {
    const connection = await language.waitForIndex()
    const query = indexed.capture(controller)
    if (!query || query.connection !== connection) throw new Error('Workspace operation is stale')
    return query.run(() => request(connection))
  }

  async function extension<T>(
    signal: AbortSignal,
    request: (connection: LanguageServerConnection) => Promise<T>
  ) {
    const { controller } = documents
    if (!controller.project) throw new Error('Open a project first.')
    const query = index.capture(controller, signal)
    if (!query) throw new Error('The project index is still getting ready.')
    const answer = await query.run(() => request(query.connection))
    query.assertCurrent()
    return answer
  }

  return {
    connection: language.connection,
    indexReady: heldWhileHidden(language.indexReady),
    indexError: heldWhileHidden(language.indexError),
    connected: connected.capture,
    waitForIndex,
    indexed: indexed.capture,
    index: index.capture,
    layered,
    // Both revisions only grow, so their sum changes whenever either does.
    revision: heldWhileHidden(() => view.index() + previewReleaseRevision()),
    extension,
    groups,
    studioRevision: heldWhileHidden(() => view.index() + view.files()),
    unused,
    owner: language.indexOwner,
    ownerNow: () => language.indexedConnectionNow()?.signal ?? null
  }
}

export type ProjectQueries = ReturnType<typeof createProjectQueries>
