import { editorCatalog } from './editors'
import { createSignal } from '@solidjs/signals'
import { createWorkspaceDocuments } from './workspace'
import { usePreviewServices } from '~/files/usePreviewServices'
import { useOpenedFileConflicts } from '~/files/useOpenedFileConflicts'
import { useProjectFiles } from '~/files/useProjectFiles'
import { useProjectOverlays } from '~/files/useProjectOverlays'
import { useProjectSaves } from '~/files/useProjectSaves'
import { createEditorServices } from '~/session/editor'
import { createOpenedFileStore } from '~/files/openedFiles'
import { createProjectLifetime, type FileChangeNotifications } from '~/project/projectOperation'
import { createTestProjectWorkspace } from './projectWorkspace'

type Options = Parameters<typeof createEditorServices>[0]
type Workspace = Pick<
  ReturnType<typeof createTestProjectWorkspace<unknown>>,
  'project' | 'projectNow' | 'subscribeProjectChange'
>

/**
 * The services that the editors of a project get, connected as in the app. Only the project and the
 * language service are stand-ins. Call it in a Solid owner.
 */
export function provideProjectEditors({
  workspace = createTestProjectWorkspace<unknown>(null),
  documents = createWorkspaceDocuments(),
  openedFiles = createOpenedFileStore(editorCatalog().tabs),
  languageService = {},
  build = { state: () => ({ finishedAt: null }), snapshot: () => ({ finishedAt: null }) },
  captureWorkspaceFileChanges = () =>
    Object.assign(async () => {}, { batch: async () => {} }) as FileChangeNotifications,
  scheduleWatchBuild = () => {},
  refreshGitStatus,
  deleteFile = async () => {},
  fileCreated = () => {}
}: {
  workspace?: Workspace
  documents?: ReturnType<typeof createWorkspaceDocuments>
  openedFiles?: ReturnType<typeof createOpenedFileStore>
  languageService?: object
  build?: Parameters<typeof usePreviewServices>[0]['build']
  captureWorkspaceFileChanges?(): FileChangeNotifications
  scheduleWatchBuild?(path?: string): void
  refreshGitStatus?(): Promise<unknown>
  deleteFile?: Options['deleteFile']
  fileCreated?(): void
} = {}) {
  const start = (project: unknown) => {
    if (documents.controller.project !== project) documents.startProject(project as never)
  }
  start(workspace.projectNow())
  workspace.subscribeProjectChange((_previous, next) => start(next))
  const lifetime = createProjectLifetime(workspace as never, documents)
  const project = { workspace, documents, openedFiles, lifetime } as never as Options['project']
  const signal = new AbortController().signal
  const connectionNow = () => {
    const connection = language.connection()
    return connection && { connection, signal }
  }
  const language = {
    connection: () => null,
    indexReady: () => false,
    indexError: () => null,
    indexRevision: createSignal(0)[0],
    builtRevision: () => 0,
    builtRevisionNow: () => language.builtRevision(),
    connectionNow,
    indexedConnectionNow: () => (language.indexReady() ? language.connectionNow() : null),
    indexOwner: () => language.indexedConnectionNow()?.signal ?? null,
    indexRevisionNow: () => language.indexRevision(),
    captureWorkspaceFileChanges,
    ...languageService
  } as never as Parameters<typeof usePreviewServices>[0]['languageService']
  const projectFiles = useProjectFiles({
    project,
    languageService: language,
    scheduleWatchBuild,
    refreshGitStatus
  })
  const { publisher } = projectFiles
  const overlays = useProjectOverlays({ lifetime, ...publisher })
  const previews = usePreviewServices({
    build,
    lifetime,
    documents,
    openedFiles,
    languageService: language,
    files: projectFiles,
    refreshGitStatus,
    packRoots: () => ({}),
    settleEdits: overlays.flush,
    projectNamespace: () => null,
    fileCreated
  })
  createEditorServices({
    project,
    config: { packRoots: () => ({}) },
    projectFiles,
    projectDocuments: {
      publish: overlays.publish,
      saves: useProjectSaves({ lifetime, ...publisher, refreshProjectContext: async () => {} })
    },
    previewServices: previews,
    deleteFile,
    fileCreated,
    importExternalFile: async () => {},
    webProjectRoot: async () => null,
    requestSetup() {},
    withDirtyGuard: async (operation: () => unknown) => operation(),
    refreshGitStatusQuietly: async () => {},
    onGitWorktreeChanged: async () => {},
    openSource: async () => {}
  } as never)
  const conflicts = useOpenedFileConflicts(openedFiles, documents)
  return {
    ...previews,
    publisher,
    documents,
    openedFiles,
    conflicts,
    editors: () => documents.resources.services,
    contexts: () => documents.resources.services.contexts
  }
}
