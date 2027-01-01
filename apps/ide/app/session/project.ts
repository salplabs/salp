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
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'
import type { AnyEditorResource } from '~/workbench/resources/editorResources'
import type { trackFiles } from './files'
import { isMobileViewport } from './layout'

export type Project = ReturnType<typeof createProject>
type ProjectGuard = ReturnType<typeof createProjectGuard>
type Guard = ProjectGuard['withDirtyGuard']
type Workspace = ReturnType<typeof useProjectWorkspace>
type Panels = ReturnType<typeof useIdePanels>

export function createProject(
  persistentStorage: PersistentStorage | null,
  guard: Pick<ProjectGuard, 'withDirtyGuard' | 'confirmReplace'>
) {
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
    // Another session of the same project keeps its documents.
    confirmReplace: async next =>
      documents.controller.ownsAuthoredProject(next) || guard.confirmReplace(),
    // Saving would recreate the deleted folder, so offer only discard or keep editing.
    closeMissingProject: close =>
      guard.withDirtyGuard(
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
  editor(): Pick<
    EditorCommands,
    'hasPendingEdits' | 'flushTab' | 'formatForSave' | 'saveAll'
  > | null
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
    onDiscard: discard
  })
  /** What the user chose to discard. Edits made since then aren't in it. */
  let discarded: DiscardedEdits | null = null
  const undecidedFiles = () =>
    documents.unsavedWithin().filter(resource => !discarded?.includes(resource))
  const hasUndecided = () => undecidedFiles().length > 0 || Boolean(editor()?.hasPendingEdits())
  async function discard(): Promise<boolean> {
    discarded = new DiscardedEdits(documents.unsavedWithin())
    await options.recovery().discard(discarded)
    return undecidedFiles().length === 0
  }
  /** Returns whether everything was saved. Failures are shown to the user. */
  const saveAll = () => reportSave(toast, () => editor()?.saveAll())
  /** Returns whether these files were saved. Failures are shown to the user. */
  const saveFiles = (files: () => readonly AnyEditorResource[]) =>
    reportSave(toast, async () => {
      for (const path of files().flatMap(resource => resource.sourcePaths ?? []))
        await editor()?.formatForSave(path)
      await documents.resources.save(files())
    })
  /** Saves everything except what the user chose to discard. */
  async function saveAllDirty(): Promise<void> {
    if (!dirtyGuard.hasDirty()) return
    if (discarded) await saveFiles(undecidedFiles)
    else await saveAll()
  }
  /** Finishes the edits that editors still hold. Returns false if one fails, and says so. */
  async function settleEdits(): Promise<boolean> {
    try {
      await Promise.all(documents.tabs().map(tab => editor()?.flushTab(tab.id)))
      await documents.controller.flush()
      return true
    } catch (cause) {
      toast.add({
        title: 'Could not finish pending edits',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error'
      })
      return false
    }
  }
  function resumeDiscarded() {
    discarded = null
    return options.recovery().resumeDiscarded()
  }
  /** Asks about all unsaved files. */
  const confirmLeave = async (
    title?: string,
    description?: string,
    onSaveAll?: () => Promise<void>,
    allowSave?: boolean
  ): Promise<boolean> => {
    if (dirtyGuard.isConfirming()) return false
    discarded = null
    let canLeave = false
    try {
      canLeave = await dirtyGuard.confirmLeave(
        title,
        description,
        onSaveAll,
        allowSave,
        hasUndecided
      )
      return canLeave
    } finally {
      // The user can discard and then cancel, if there were newer edits. Discarding can also fail.
      if (!canLeave && discarded) await resumeDiscarded()
    }
  }
  /** `action` gets the edits that the user chose to discard. */
  async function withDirtyGuard(
    action: (discarded?: DiscardedEdits) => void | Promise<void>,
    title = 'Unsaved changes',
    description = 'You have unsaved changes. Save them before continuing?',
    allowSave = true
  ): Promise<boolean> {
    // Browser file pickers only open shortly after a click, so wait only if edits are pending.
    if (editor()?.hasPendingEdits() && !(await settleEdits())) return false
    if (!dirtyGuard.hasDirty()) {
      await action()
      return true
    }
    const ok = await confirmLeave(title, description, saveAllDirty, allowSave)
    if (!ok) {
      return false
    }
    const originalProject = options.project()
    const controller = documents.controller
    const activation = controller.captureOperation(() => documents.controller === controller)
    try {
      await action(discarded ?? undefined)
    } finally {
      discarded = null
      const reopened = options.project()
      const sameProject = originalProject && reopened && controller.ownsAuthoredProject(reopened)
      if (sameProject && activation.isCurrent() && dirtyGuard.hasDirty()) await resumeDiscarded()
    }
    return true
  }
  /**
   * Asks again once the next project is ready, because the current one can be edited while the next
   * one loads. Changes that the user chose to discard before don't count.
   */
  async function confirmReplace(): Promise<boolean> {
    if (editor()?.hasPendingEdits() && !(await settleEdits())) return false
    if (!hasUndecided()) return true
    return dirtyGuard.confirmLeave(
      'Unsaved changes',
      'You changed files while the other project was loading. Save them before continuing?',
      saveAllDirty,
      true,
      hasUndecided
    )
  }
  /**
   * Asks about the unsaved files at `paths`, which can be folders, and saves only those. `action`
   * gets the edits that the user chose to discard.
   */
  async function withFileGuard(
    paths: readonly string[],
    action: (discarded?: DiscardedEdits) => void | Promise<void>,
    title: string,
    description: string
  ): Promise<boolean> {
    if (editor()?.hasPendingEdits() && !(await settleEdits())) return false
    const unsaved = () => [...new Set(paths.flatMap(path => documents.unsavedWithin(path)))]
    let choice: 'save' | 'discard' | 'cancel' = 'save'
    if (unsaved().length) choice = await dirtyGuard.prompt(title, description)
    if (choice === 'cancel') return false
    if (choice === 'discard') await action(new DiscardedEdits(unsaved()))
    else {
      if (!(await saveFiles(unsaved)) || unsaved().length) return false
      await action()
    }
    return true
  }
  function resolveDirty(action: 'save' | 'discard' | 'cancel') {
    dirtyGuard.currentRequest()?.resolve(action)
  }
  return {
    withDirtyGuard,
    withFileGuard,
    confirmReplace,
    saveAll,
    saveAllDirty,
    request,
    currentRequest: dirtyGuard.currentRequest,
    confirmLeave,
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
