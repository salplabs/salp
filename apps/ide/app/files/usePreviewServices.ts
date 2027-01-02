import { markRaw } from '@solidjs/signals'
import { projectMetadataIo } from '~/project/projectMetadata'
import type { ProjectLifetime } from '~/project/projectOperation'
import type { ProjectController } from '~/workbench/editor/useWorkspace'
import type { EditorServices, FileServices } from '~/workbench/resources/editorServices'
import { createProjectQueries } from './projectQueries'

import { parseJsonc } from '@salplabs/ide-runtime/browser'
import type { AssetChangeListener } from '@salplabs/asset-source'
import { isOpenedFilePath, type OpenedFileStore } from './openedFiles'

import { PreviewAssetStore } from '~/workbench/preview/assetStore'
import { parseVanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import type { WorkspaceDocuments } from './useWorkspaceDocuments'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectFiles } from './useProjectFiles'

type LanguageService = ReturnType<typeof useLanguageService>
type StudioFiles = FileServices & Pick<EditorServices, 'listFiles' | 'reader'>

type PreviewServicesOptions = {
  build: Parameters<typeof createProjectQueries>[0]['build']
  lifetime: ProjectLifetime
  documents: WorkspaceDocuments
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

export type PreviewInputs = ReturnType<PreviewServices['createInputs']>
export type PreviewServices = ReturnType<typeof usePreviewServices>

/** What previews and studios read, and what the index knows about the files of the project. */
export function usePreviewServices(options: PreviewServicesOptions) {
  const { lifetime, documents, files } = options
  const { assetChanges, publisher } = files
  const queries = createProjectQueries(options)
  /** What only a project can answer. Everything fails once the project ends. */
  function projectInputs(reader: NonNullable<StudioFiles['reader']>, files: StudioFiles) {
    const operation = lifetime.capture()!
    const { run, runWrite, own } = operation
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
    const { model, entities, blocks, requestLightningCacheData } = queries.previews(operation)
    const preview = {
      packRoots: options.packRoots,
      requestLightningCacheData,
      writeText: write,
      writeBytes: write
    }
    return {
      shared,
      preview,
      entities,
      blocks,
      model,
      run,
      metadata: (file: string, label: string) =>
        projectMetadataIo(operation, file, label, options.refreshGitStatus),
      files: {
        readProjectText: (path: string) => run(() => reader.readText(path)),
        readProjectBytes: (path: string) => run(() => reader.readBytes(path)),
        settleEdits: () => run(options.settleEdits),
        removeFile: files.deleteFile
      }
    }
  }

  /** What the studios of a project read, or those of the files without one. */
  function createInputs(controller: ProjectController, files: StudioFiles) {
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
    return { shared, project: files.reader && projectInputs(files.reader, files) }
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
      const group = await queries.extensionFeatureGroup(path, signal)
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
      const references = await queries.extensionReferences(path, signal)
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

  return {
    featureImportsState: queries.groups.importsState,
    queries,
    unusedRevision: queries.unused.revision,
    createInputs,
    requestFeatureGroups: queries.groups.request,
    requestFeatureGroup: queries.requestFeatureGroup,
    extensionFeatureGroups,
    extensionReferences,
    requestUnusedFiles: queries.unused.request,
    requestFeatureCatalog: queries.requestFeatureCatalog
  }
}
