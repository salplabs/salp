import { createEffect, createSignal, setContext, untrack } from '@solidjs/signals'
import { parseIdeProjectConfig, parseJsonc } from '@salplabs/ide-runtime/browser'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import {
  useDirtyWorkspaceGuard,
  type DirtyGuardRequest
} from '~/composables/useDirtyWorkspaceGuard'
import { useFolderSetupPrompt } from '~/composables/useFolderSetupPrompt'
import { createIdeDocuments, type IdeDocuments } from '~/composables/useIdeDocuments'
import type { useIdeGitStatus } from '~/composables/useIdeGitStatus'
import type { useIdePanels } from '~/composables/useIdePanels'
import type { useIdePreviewServices } from '~/composables/useIdePreviewServices'
import type { useIdeProjectCommands } from '~/composables/useIdeProjectCommands'
import { useProjectDocumentServices } from '~/composables/useProjectDocumentServices'
import { useProjectPackIcons } from '~/composables/useProjectPackIcons'
import { useProjectWorkspace } from '~/composables/useProjectWorkspace'
import { VoxelClipboardKey } from '~/shared/voxelClipboardModel'
import type { CreateProjectResult, LibraryCreateRequest } from '~/utils/libraryTypes'
import type { NotificationSink } from '~/utils/notifications'
import { createOpenedFileStore } from '~/utils/openedFiles'
import { readStored, writeStored, type PersistentStorage } from '~/utils/persistentStorage'
import { createProjectDocumentLifetime } from '~/utils/projectDocumentLifetime'
import { editProjectJson } from '~/utils/projectFiles'
import { captureProjectOperation } from '~/utils/projectOperation'
import { reportSave } from '~/utils/reportSave'
import { IdeDocumentsKey, IdeActivationKey } from '~/workbench/editor/ideInjectionKeys'
import type { EditorCommands } from '~/workbench/editor/useSalpEditorWorkspace'
import type { trackFiles } from './files'
import { isMobileViewport } from './layout'

export type Project = ReturnType<typeof createProject>
type Guard = ReturnType<typeof createProjectGuard>['withDirtyGuard']
type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useIdePanels>

export function createProject(persistentStorage: PersistentStorage | null, withDirtyGuard: Guard) {
  const documents = createIdeDocuments()
  const openedFiles = createOpenedFileStore()
  setContext(IdeDocumentsKey, documents)
  setContext(IdeActivationKey, documents.activation)
  setContext(VoxelClipboardKey, documents.voxelClipboard)
  const documentLifetime = createProjectDocumentLifetime(documents)
  const initialProjectId = readStored(persistentStorage, 'salp-last-workspace-id')
  const folderSetup = useFolderSetupPrompt()
  const workspace = useProjectWorkspace({
    initialProjectId,
    async beforeReleaseCurrent(current, next) {
      await documentLifetime.beforeReleaseCurrent(current, next)
      if (next) openedFiles.clear()
    },
    // Saving would recreate the deleted folder, so offer only discard or keep editing.
    closeMissingProject: close =>
      withDirtyGuard(
        close,
        'Project folder missing',
        'The project folder was moved or deleted. Close the project and discard unsaved changes?',
        false
      ),
    confirmFolderSetup: folderSetup.ask
  })
  return { documents, openedFiles, initialProjectId, folderSetup, workspace }
}

export function createProjectGuard(options: {
  project(): OpenedProject | null
  documents: IdeDocuments
  editor(): Pick<EditorCommands, 'hasPendingEdits' | 'flushTab' | 'saveAll'> | null
  dirtyCount(): number
  recovery(): Pick<
    ReturnType<typeof useProjectDocumentServices>['recovery'],
    'discard' | 'resumeDiscarded'
  >
  toast: NotificationSink
}) {
  const { documents, editor, dirtyCount, toast } = options
  const [request, setRequest] = createSignal<DirtyGuardRequest | null>(null)
  const dirtyGuard = useDirtyWorkspaceGuard({
    dirtyCount,
    writeRequest: setRequest,
    hasPendingEdits: () => editor()?.hasPendingEdits() ?? false,
    hasUnsavedChanges: documents.hasUnsavedChanges,
    onDiscard: () => options.recovery().discard()
  })
  /** Returns whether everything was saved. Failures are shown to the user. */
  const saveAll = () => reportSave(toast, () => editor()?.saveAll())
  async function saveAllDirty(): Promise<void> {
    if (dirtyGuard.hasDirty()) await saveAll()
  }
  async function withDirtyGuard(
    action: () => void | Promise<void>,
    title = 'Unsaved changes',
    description = 'You have unsaved changes. Save them before continuing?',
    allowSave = true
  ): Promise<boolean> {
    // Browser file pickers only open shortly after a click, so wait only if edits are pending.
    if (editor()?.hasPendingEdits()) {
      try {
        await Promise.all(documents.tabs().map(tab => editor()?.flushTab(tab.id)))
        await documents.controller.flush()
      } catch (cause) {
        toast.add({
          title: 'Could not finish pending edits',
          description: cause instanceof Error ? cause.message : String(cause),
          color: 'error'
        })
        return false
      }
    }
    if (!dirtyGuard.hasDirty()) {
      await action()
      return true
    }
    const ok = await dirtyGuard.confirmLeave(title, description, saveAllDirty, allowSave)
    if (!ok) {
      return false
    }
    const originalProject = options.project()
    const controller = documents.controller
    const activation = controller.captureOperation(() => documents.controller === controller)
    try {
      await action()
    } finally {
      const reopened = options.project()
      const sameProject = originalProject && reopened && controller.ownsAuthoredProject(reopened)
      if (sameProject && activation.isCurrent() && dirtyGuard.hasDirty())
        await options.recovery().resumeDiscarded()
    }
    return true
  }
  function resolveDirty(action: 'save' | 'discard' | 'cancel') {
    dirtyGuard.currentRequest()?.resolve(action)
  }
  return {
    withDirtyGuard,
    saveAll,
    saveAllDirty,
    request,
    currentRequest: dirtyGuard.currentRequest,
    confirmLeave: dirtyGuard.confirmLeave,
    resolveDirty
  }
}

export function createLibrary(options: {
  workspace: Workspace
  panels: Panels
  openSidebarPane(id: 'explorer'): void
  withDirtyGuard: Guard
  assetChanges: Parameters<typeof useProjectPackIcons>[0]['assetChanges']
}) {
  const { workspace, panels, openSidebarPane, withDirtyGuard } = options
  const [createRequest, setCreateRequest] = createSignal(0)
  const icons = useProjectPackIcons({
    projects: workspace.catalogProjects,
    catalogBusy: workspace.catalogBusy,
    current: workspace.project,
    assetChanges: options.assetChanges,
    fileSystem: workspace.catalogProjectFileSystem
  })
  function openProjectCreation() {
    panels.hideSidebarForLibrary()
    panels.showPanel('library')
    setCreateRequest(previous => previous + 1)
  }
  /**
   * Resolves once the project was opened, failed or was cancelled. New project stays open until
   * then.
   */
  async function create(payload: LibraryCreateRequest): Promise<CreateProjectResult> {
    let result: CreateProjectResult = { kind: 'cancelled' }
    await withDirtyGuard(async () => {
      result = await (payload.destination === 'native'
        ? workspace.createNativeProject(payload)
        : payload.destination === 'library' && payload.libraryId
          ? workspace.createInLibrary(payload.libraryId, payload)
          : workspace.createBrowserProject(payload))
    })
    return result
  }
  function openRecent(id: string) {
    if (workspace.project()?.id === id) {
      openSidebarPane('explorer')
      if (!isMobileViewport()) panels.showPanel('editor')
      return
    }
    void withDirtyGuard(() => workspace.openProject(id))
  }
  return {
    workspace,
    icons,
    createRequest,
    openProjectCreation,
    consumeCreateRequest(request: number) {
      if (request === createRequest()) setCreateRequest(0)
    },
    create,
    openRecent,
    remove: (id: string, deleteFiles: boolean) =>
      withDirtyGuard(() => workspace.removeFromCatalog(id, deleteFiles))
  }
}

export function createProjectConfig(
  currentProject: Workspace['currentProject'],
  documents: IdeDocuments,
  onSave: ReturnType<typeof useProjectDocumentServices>['persistence']['onSave']
) {
  /** Applies `edit` to `config.json` and saves it the way an editor does. */
  async function editProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = captureProjectOperation(currentProject, documents)
    if (!operation) throw new Error('No project is open.')
    await editProjectJson(operation, documents, 'config.json', edit, onSave)
  }
  async function previewProjectConfig(edit: (source: string, config: unknown) => string) {
    const operation = captureProjectOperation(currentProject, documents)
    if (!operation) return []
    const source = await operation.readText('config.json')
    const next = edit(source, await operation.run(() => parseJsonc(source)))
    return (await operation.run(() => parseIdeProjectConfig(next))).profiles
  }
  return { editProjectConfig, previewProjectConfig }
}

export function restoreProject({
  project: { workspace, documents, openedFiles },
  projectCommands: { packRoots, refreshProjectContext },
  publisher,
  external,
  editor,
  toast,
  refreshExplorer
}: Pick<Parameters<typeof useProjectDocumentServices>[0], 'external' | 'editor'> & {
  project: Project
  projectCommands: ReturnType<typeof useIdeProjectCommands>
  publisher: ReturnType<typeof useIdePreviewServices>['publisher']
  toast: NotificationSink
  refreshExplorer(): void
}) {
  const projectDocuments = useProjectDocumentServices({
    workspace,
    documents,
    openedFiles,
    external,
    editor,
    behaviorPackRoot: () => packRoots().behaviorPack ?? 'BP',
    ...publisher,
    refreshProjectContext,
    toast,
    scheduleWatchBuild(path) {
      if (path === '.gitignore' || path?.endsWith('/.gitignore')) refreshExplorer()
      publisher.scheduleWatchBuild(path)
    }
  })
  const restorePhase = (): 'idle' | 'opening' | 'tabs' => {
    if (!projectDocuments.activation.pending()) return 'idle'
    return workspace.project() ? 'tabs' : 'opening'
  }
  const config = createProjectConfig(
    () => workspace.currentProject(),
    documents,
    projectDocuments.persistence.onSave
  )
  return { projectDocuments, restorePhase, config }
}

export function watchProject(options: {
  workspace: Workspace
  panels: Panels
  persistentStorage: PersistentStorage | null
  toast: NotificationSink
  git: Pick<ReturnType<typeof useIdeGitStatus>, 'onGitStatusChange'>
  status: Pick<ReturnType<typeof trackFiles>, 'forgetFile' | 'reset'>
}) {
  const { workspace, panels, persistentStorage, toast, git, status } = options
  const resetStatus = () => {
    git.onGitStatusChange(null)
    status.reset()
  }
  let displayedProjectId: string | undefined
  createEffect(
    () => workspace.project()?.id,
    id => {
      untrack(() => {
        if (id && id !== displayedProjectId) {
          writeStored(persistentStorage, 'salp-last-workspace-id', id)
          panels.onProjectOpened()
          resetStatus()
        }
        if (!id) {
          status.forgetFile()
          panels.onProjectClosed()
          resetStatus()
        }
        displayedProjectId = id
      })
    },
    { defer: true }
  )
  createEffect(
    () => workspace.error(),
    message => {
      if (message)
        untrack(() =>
          toast.add({
            title: 'Workspace error',
            description: message,
            color: 'error',
            icon: 'i-lucide-alert-triangle'
          })
        )
    },
    { defer: true }
  )
}
