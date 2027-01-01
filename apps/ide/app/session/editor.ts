import type { useEditorPrefs } from '~/composables/useEditorPrefs'
import type { useIdePrefs } from '~/composables/useIdePrefs'
import type { useIdeExtensions } from '~/composables/useIdeExtensions'
import type { useIdeFileOpeners } from '~/composables/useIdeFileOpeners'
import type { useProjectDocumentServices } from '~/composables/useProjectDocumentServices'
import type { useExtensionProjectFiles } from '~/composables/useExtensionProjectFiles'
import type { createFileCommands } from './files'
import type { createFeatures } from './features'
import { createExtensionTabs } from '~/extensions/uiExtensionTabs'
import { createMemo, setContext } from '@solidjs/signals'
import { openMcstructureSession, parseMcstructure } from '@salplabs/ide-runtime/browser'
import type { JigsawPreviewInput } from '@salplabs/ide-runtime/protocol'
import { composeIdeEditorContexts } from '~/features/featureComposition'
import { useOpenedFileServices } from '~/composables/useOpenedFileServices'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import type { useLanguageService } from '~/composables/useLanguageService'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import { useTexturePreviews } from '~/composables/useTexturePreviews'
import { TexturePreviewKey } from '~/workbench/codeEditor/texturePreviewKey'
import { GitChangesKey } from '~/workbench/codeEditor/gitChangesKey'
import { useGitChangesSource } from '~/composables/useGitChangesSource'
import { captureProjectOperation } from '~/utils/projectOperation'
import type { TextureSetupRequest } from '~/shared/assets/textureCreation'
import type { Project, createProjectGuard } from './project'

const STRUCTURE_PATH = /\.mcstructure$/i

export function createEditorServices(options: {
  project: Project
  previewServices: ReturnType<typeof useIdePreviewServices>
  languageService: ReturnType<typeof useLanguageService>
  importExternalFile(path: string): Promise<void>
  requestSetup(payload: TextureSetupRequest): void
  withDirtyGuard: ReturnType<typeof createProjectGuard>['withDirtyGuard']
  refreshGitStatusQuietly: ReturnType<typeof useIdeGitStatus>['refreshGitStatusQuietly']
  onGitWorktreeChanged(): Promise<void>
  openSource(path: string): Promise<void>
}) {
  const {
    project: { workspace, documents, openedFiles },
    previewServices,
    languageService,
    refreshGitStatusQuietly,
    withDirtyGuard,
    onGitWorktreeChanged
  } = options
  const {
    modelPreviewContext: projectModelPreviewContext,
    projectResourceServices,
    imageEditContext: projectImageEditContext,
    particlePreviewContext: projectParticlePreviewContext
  } = previewServices
  const openedFileServices = useOpenedFileServices(openedFiles, documents, {
    model: projectModelPreviewContext,
    image: projectImageEditContext,
    particle: projectParticlePreviewContext,
    resources: projectResourceServices,
    subscribeProjectChange: workspace.subscribeProjectChange
  })
  const modelPreviewContext = createMemo(() =>
    projectModelPreviewContext() || openedFiles.count() ? openedFileServices.model() : null
  )
  const imageEditContext = createMemo(() =>
    projectImageEditContext() || openedFiles.count() ? openedFileServices.image() : null
  )
  const particlePreviewContext = createMemo(() =>
    projectParticlePreviewContext() || openedFiles.count() ? openedFileServices.particle() : null
  )
  const resourceServices = createMemo(() =>
    projectResourceServices() || openedFiles.count()
      ? {
          ...openedFileServices.resources(),
          importExternalFile: options.importExternalFile
        }
      : null
  )
  const toFileUri = createMemo(() =>
    languageService.connection() ? (path: string) => languageService.toFileUri(path) ?? path : null
  )
  const contexts = createMemo(() => {
    const owner = captureProjectOperation(workspace.currentProject, documents)
    const git = owner?.project.git
    return {
      ...composeIdeEditorContexts({
        model: modelPreviewContext(),
        texture: imageEditContext(),
        particle: particlePreviewContext(),
        textureActions: {
          updatePreview: payload => documents.updateMediaObjectUrl(payload.path, payload.objectUrl),
          requestSetup: options.requestSetup
        },
        project: () => workspace.project(),
        controller: () => documents.controller
      }),
      git:
        owner && git
          ? {
              git,
              changed: async (worktreeChanged: boolean) => {
                await owner.run(() => refreshGitStatusQuietly())
                if (worktreeChanged) await owner.run(() => onGitWorktreeChanged())
              },
              guard: async (operation: () => Promise<void>) => {
                try {
                  return await owner.run(() =>
                    withDirtyGuard(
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
                // Open the file in a pinned tab, so that closing the comparison can't discard
                // unsaved edits.
                const source = documents.getByPath(path) ? undefined : await owner.readText(path)
                owner.assertCurrent()
                const existing = documents.getByPath(path)
                if (existing) documents.pin(existing.id)
                else if (source !== undefined)
                  documents.open({ path, content: source, activate: false, preview: false })
                else return
                const resource = documents.getResource(path)
                await resource?.flush()
                owner.assertCurrent()
                return resource?.document.canEdit() ? resource : undefined
              },
              openSource: (path: string) => owner.run(() => options.openSource(path))
            }
          : null
    }
  })
  return {
    openedFileServices,
    modelPreviewContext,
    imageEditContext,
    toFileUri,
    contexts,
    resourceServices,
    runtime: {
      parseMcstructure,
      // The language session reads saved structures from its index, so they aren't sent.
      assembleJigsawPreview: async (input: JigsawPreviewInput) => {
        const connection = await languageService.waitForIndex()
        if (!connection.assembleJigsaw)
          throw new Error('This language host cannot assemble jigsaw previews.')
        // Unsaved Structure Studio edits aren't in the index, so send them along.
        const overlays = documents.controller.sources.capture(path => STRUCTURE_PATH.test(path))
        return connection.assembleJigsaw({ ...input, overlays })
      },
      openMcstructureSession
    }
  }
}

export function provideEditorPreviews(
  workspace: Project['workspace'],
  git: ReturnType<typeof useIdeGitStatus>,
  { packRoots }: ReturnType<typeof useIdeProjectCommands>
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
  setContext(TexturePreviewKey, useTexturePreviews({ project: workspace.project, packRoots }))
}

/** The getters keep the inputs of the editor workspace reactive. */
export function createEditor(options: {
  project: Project
  editorPrefs: ReturnType<typeof useEditorPrefs>
  idePrefs: ReturnType<typeof useIdePrefs>
  extensions: ReturnType<typeof useIdeExtensions>
  services: ReturnType<typeof createEditorServices>
  previewServices: ReturnType<typeof useIdePreviewServices>
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  projectDocuments: ReturnType<typeof useProjectDocumentServices>
  languageService: ReturnType<typeof useLanguageService>
  fileOpeners: ReturnType<typeof useIdeFileOpeners>
  files: ReturnType<typeof createFileCommands>
  vanillaResources: ReturnType<typeof createFeatures>['vanillaResources']
  extensionProjectFiles: ReturnType<typeof useExtensionProjectFiles>
  projectFileList(): Promise<string[]> | string[]
  revealPath(path: string): void
}) {
  const { project, extensions, services, previewServices, projectDocuments, fileOpeners, files } =
    options
  const { persistence } = projectDocuments
  const colorMode = createMemo(() => extensions.resolvedTheme().mode)
  return {
    readonlyResources: options.vanillaResources.host,
    projectFiles: options.extensionProjectFiles,
    extensionTabs: createExtensionTabs(project.documents, project.workspace.hasProject),
    featureGroups: previewServices.extensionFeatureGroups,
    references: previewServices.extensionReferences,
    prefs: { ...options.editorPrefs, indentSpaces: options.projectCommands.indentSpaces },
    idePrefs: options.idePrefs,
    documents: project.documents,
    get colorMode() {
      return colorMode()
    },
    get theme() {
      return extensions.resolvedTheme()
    },
    get toFileUri() {
      return services.toFileUri()
    },
    get contexts() {
      return services.contexts()
    },
    get resourceServices() {
      return services.resourceServices()
    },
    language: options.languageService,
    onOverlay: projectDocuments.onOverlay,
    onImageOverlay: projectDocuments.onImageOverlay,
    saveText: projectDocuments.saveText,
    saveBytes: projectDocuments.saveBytes,
    readExternalText: projectDocuments.readExternalText,
    readExternalBytes: projectDocuments.readExternalBytes,
    listFiles: options.projectFileList,
    webRoot: files.webProjectRoot,
    requestClose: persistence.onRequestClose,
    requestCloseMany: persistence.onRequestCloseMany,
    openPath: fileOpeners.openExplorerFileFromEditor,
    selectTab: fileOpeners.selectTab,
    preservesFocus: fileOpeners.preservesFocus,
    openSource: files.openSource,
    openWith: files.openContributedEditor,
    revealPath: options.revealPath
  }
}
