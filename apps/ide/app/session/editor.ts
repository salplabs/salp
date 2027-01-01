import type { useEditorPrefs } from '~/settings/useEditorPrefs'
import type { useIdeExtensions } from '~/extensions/useIdeExtensions'
import type { useIdeFileOpeners } from '~/files/useIdeFileOpeners'
import type { useProjectDocumentServices } from '~/files/useProjectDocumentServices'
import type { useExtensionProjectFiles } from '~/files/useExtensionProjectFiles'
import type { createFileCommands } from './files'
import type { createFeatures } from './features'
import { createExtensionTabs } from '~/extensions/uiExtensionTabs'
import { createMemo, setContext } from '@solidjs/signals'
import { openMcstructureSession, parseJsonc, parseTextureSet } from '@salplabs/ide-runtime/browser'
import { createFileServices } from '~/files/fileServices'
import { featureContexts } from '~/features/featureComposition'
import { projectFormatter } from '~/files/projectFormatting'
import type { GitEditorContext } from '~/workbench/editor/gitDiffSelection'
import type { EditorServices, FileServices } from '~/workbench/resources/editorServices'
import type { PreviewServices } from '~/files/useIdePreviewServices'
import type { ProjectFiles } from '~/files/useProjectFiles'
import type { useIdeGitStatus } from '~/workbench/sourceControl/useIdeGitStatus'
import type { useLanguageService } from '~/language/useLanguageService'
import type { ProjectConfig } from '~/project/useProjectConfig'
import { useTexturePreviews } from '~/files/useTexturePreviews'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { useGitChangesSource } from '~/workbench/sourceControl/useGitChangesSource'
import type { TextureSetupRequest } from '~/workbench/creation/textureCreation'
import type { Closing } from '~/files/closing'
import type { ProjectServices } from './project'

const STRUCTURE_PATH = /\.mcstructure$/i

/** The Git commands of a comparison. They stop once the project ends. */
function createGitContext(
  options: Parameters<typeof createEditorServices>[0]
): GitEditorContext | null {
  const { documents, lifetime } = options.project
  const owner = lifetime.capture()
  const git = owner?.project.git
  if (!owner || !git) return null
  return {
    git,
    changed: async (worktreeChanged: boolean) => {
      await owner.run(() => options.refreshGitStatusQuietly())
      if (worktreeChanged) await owner.run(() => options.onGitWorktreeChanged())
    },
    guard: async (operation: () => Promise<void>) => {
      try {
        return await owner.run(() =>
          options.withDirtyGuard(
            () => owner.run(operation),
            'Unsaved changes before resolving conflict',
            'Save your unsaved editor changes before replacing the conflicted file?'
          )
        )
      } catch (cause) {
        if (owner.isCurrent()) throw cause
        return false
      }
    },
    async editSource(path: string) {
      // Open the file in a pinned tab, so that closing the comparison can't discard unsaved edits.
      const source = documents.getResource(path) ? undefined : await owner.readText(path)
      owner.assertCurrent()
      if (documents.groupStore.sourceTabs(path).length) documents.pinFile(path)
      else documents.open({ path, content: source, activate: false, preview: false })
      const resource = documents.getResource(path)
      await resource?.flush()
      owner.assertCurrent()
      return resource?.document.canEdit() ? resource : undefined
    },
    openSource: (path: string) => owner.run(() => options.openSource(path))
  }
}

/** Gives every project what its editors need, and the files that are open without one as well. */
export function createEditorServices(options: {
  project: ProjectServices
  config: ProjectConfig
  projectFiles: ProjectFiles
  projectDocuments: ReturnType<typeof useProjectDocumentServices>
  previewServices: PreviewServices
  deleteFile: FileServices['deleteFile']
  fileCreated(): void
  importExternalFile(path: string): Promise<void>
  webProjectRoot: EditorServices['webProjectRoot']
  requestSetup(payload: TextureSetupRequest): void
  withDirtyGuard: Closing['withDirtyGuard']
  refreshGitStatusQuietly: ReturnType<typeof useIdeGitStatus>['refreshGitStatusQuietly']
  onGitWorktreeChanged(): Promise<void>
  openSource(path: string): Promise<void>
}) {
  const { projectFiles, projectDocuments } = options
  const { documents, openedFiles, lifetime } = options.project
  const { assetChanges, publisher } = projectFiles
  documents.provideServices(controller => {
    const { project, sources } = controller
    const { run, runWrite, own, isCurrent, assertCurrent } = controller.captureOperation()
    const files = {
      ...createFileServices(controller, {
        documents,
        openedFiles,
        lifetime,
        publisher,
        assetChanges,
        publish: projectDocuments.publish,
        saves: projectDocuments.saves,
        packRoots: options.config.packRoots,
        deleteFile: options.deleteFile,
        fileCreated: options.fileCreated
      }),
      listFiles: () => run(() => (project ? projectFiles.list(project) : []))
    }
    return {
      ...files,
      project: project ?? { id: 'opened-files', fs: openedFiles.owner.fs },
      contexts: {
        ...featureContexts({
          previews: options.previewServices.createInputs(controller, files),
          textureActions: {
            requestSetup: options.requestSetup
          },
          isCurrent
        }),
        git: createGitContext(options)
      },
      previewEdit(path, document) {
        if (project && isCurrent() && typeof requestAnimationFrame === 'function')
          projectFiles.previewEdit(path, document)
      },
      // Each call reads the indent again, because it can change while the project is open.
      formatText: async (path, source) =>
        project ? projectFormatter(project.fs)(path, source) : source,
      // With unsaved edits, so that previews of several files, such as jigsaws, follow them.
      subscribeProjectChanges: listener => {
        const stopAssets = own(assetChanges.subscribe(change => listener(change.path)))
        const stopEdits = own(sources.subscribeAll(listener))
        return () => {
          stopAssets()
          stopEdits()
        }
      },
      webProjectRoot: () => run(options.webProjectRoot),
      importExternalFile: path => runWrite(() => options.importExternalFile(path)),
      parseJsonc,
      parseTextureSet,
      async openMcstructureSession(bytes) {
        assertCurrent()
        const session = await openMcstructureSession(bytes)
        if (!isCurrent()) await session.close()
        assertCurrent()
        return session
      },
      // The language session reads saved structures from its index. Unsaved ones are sent along.
      assembleJigsawPreview: input =>
        run(() =>
          options.previewServices.queries.waitForIndex(controller, connection => {
            if (!connection.assembleJigsaw)
              throw new Error('This language host cannot assemble jigsaw previews.')
            const overlays = sources.capture(path => STRUCTURE_PATH.test(path))
            return connection.assembleJigsaw({ ...input, overlays })
          })
        )
    }
  })
}

export function provideEditorPreviews(
  { workspace, documents }: ProjectServices,
  git: ReturnType<typeof useIdeGitStatus>,
  { packRoots }: ProjectConfig
) {
  const { gitStatus, gitStatusByPath, refreshGitStatus } = git
  // Editors mark changed lines from the same Git status that the panels use.
  setContext(
    GitChangesKey,
    useGitChangesSource({
      project: workspace.project,
      gitStatus,
      gitStatusByPath,
      refresh: fresh => refreshGitStatus({ fresh })
    })
  )
  // Hovering a texture path in a JSON editor previews the image.
  setContext(
    TexturePreviewKey,
    useTexturePreviews({
      project: () => {
        documents.activationRevision()
        return documents.resources.services.reader
      },
      packRoots
    })
  )
}

/** The getters keep the inputs of the editor workspace reactive. */
export function createEditor(options: {
  project: ProjectServices
  editorPrefs: ReturnType<typeof useEditorPrefs>
  extensions: ReturnType<typeof useIdeExtensions>
  previewServices: PreviewServices
  config: ProjectConfig
  projectDocuments: ReturnType<typeof useProjectDocumentServices>
  languageService: ReturnType<typeof useLanguageService>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  files: ReturnType<typeof createFileCommands>
  vanillaResources: ReturnType<typeof createFeatures>['vanillaResources']
  extensionProjectFiles: ReturnType<typeof useExtensionProjectFiles>
  revealPath(path: string): void
}) {
  const { project, extensions, previewServices, fileOpeners, files, languageService } = options
  const { closing } = options.projectDocuments
  const toFileUri = createMemo(() =>
    languageService.connection() ? (path: string) => languageService.toFileUri(path) ?? path : null
  )
  const colorMode = createMemo(() => extensions.resolvedTheme().mode)
  return {
    readonlyResources: options.vanillaResources.host,
    projectFiles: options.extensionProjectFiles,
    extensionTabs: createExtensionTabs(project.documents, project.workspace.hasProject),
    featureGroups: previewServices.extensionFeatureGroups,
    references: previewServices.extensionReferences,
    prefs: { ...options.editorPrefs, indentSpaces: options.config.indentSpaces },
    documents: project.documents,
    get colorMode() {
      return colorMode()
    },
    get theme() {
      return extensions.resolvedTheme()
    },
    get toFileUri() {
      return toFileUri()
    },
    language: languageService,
    requestClose: closing.request,
    openPath: fileOpeners.openExplorerFileFromEditor,
    selectTab: fileOpeners.selectTab,
    preservesFocus: fileOpeners.preservesFocus,
    openSource: files.openSource,
    openWith: files.openContributedEditor,
    revealPath: options.revealPath
  }
}
