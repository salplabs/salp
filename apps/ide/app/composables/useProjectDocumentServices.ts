import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type { NotificationSink } from '~/utils/notifications'
import type { useOpenedFileServices } from './useOpenedFileServices'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { validateMcstructurePath } from '@salplabs/ide-runtime/browser/shell'
import {
  useIdeDocumentPersistence,
  type IdeDocumentPersistenceOptions
} from './useIdeDocumentPersistence'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'
import { useProjectActivation, type ProjectActivationDependencies } from './useProjectActivation'

type Workspace = IdeDocumentPersistenceOptions['workspace'] &
  ProjectActivationDependencies['workspace']
type ProjectDocumentDependencies = Omit<
  IdeDocumentPersistenceOptions,
  'writeFile' | 'afterCloseDecision' | 'workspace'
> & {
  workspace: Workspace
  openedFiles: Pick<OpenedFileStore, 'has' | 'readText' | 'readBytes'>
  external: Pick<
    ReturnType<typeof useOpenedFileServices>,
    'publishBinaryOverlay' | 'publishOverlay' | 'saveBytes'
  >
  behaviorPackRoot(): string
  toast: NotificationSink
}

/** Project persistence/recovery owns routing; views borrow commands, never queues. */
export function useProjectDocumentServices(options: ProjectDocumentDependencies) {
  const { workspace, documents, openedFiles, external } = options
  const persistence = useIdeDocumentPersistence({
    ...options,
    writeFile: (path, operation) => documents.controller.write(path, operation),
    afterCloseDecision: () => recovery.checkpoint()
  })
  const recovery = useWorkspaceRecovery({
    documents,
    project: workspace.project,
    currentProject: workspace.currentProject,
    subscribeProjectChange: workspace.subscribeProjectChange,
    flushEditors: async () => {
      await Promise.all(documents.tabs().map(tab => options.editor()?.flushTab?.(tab.id)))
    },
    publishBinary: (path, bytes, dirty) => persistence.onImageOverlay({ path, bytes, dirty }),
    report: (message, recovered) =>
      options.toast.add({
        title: recovered ? 'Workspace recovered' : 'Workspace recovery',
        description: message,
        color: recovered ? 'success' : 'warning'
      })
  })
  const activation = useProjectActivation({
    workspace,
    recovery,
    report: cause => console.error('[salp] Initial workspace restore failed', cause)
  })
  const onImageOverlay = (payload: { path: string; bytes: Uint8Array; dirty: boolean }) =>
    openedFiles.has(payload.path)
      ? external.publishBinaryOverlay(payload.path, payload.bytes, payload.dirty)
      : persistence.onImageOverlay(payload)
  const onOverlay = (payload: { path: string; source: DraftSource; dirty?: boolean }) =>
    openedFiles.has(payload.path)
      ? external.publishOverlay(payload.path, payload.source, payload.dirty ?? false)
      : persistence.onOverlay(payload)
  async function saveExternal(path: string, bytes: Uint8Array): Promise<boolean> {
    const controller = documents.controller
    try {
      await external.saveBytes(path, bytes)
      return documents.controller === controller
    } catch (cause) {
      options.toast.add({
        title: 'Save failed',
        description: cause instanceof Error ? cause.message : String(cause),
        color: 'error'
      })
      return false
    }
  }
  const saveText = (path: string, source: string) =>
    openedFiles.has(path)
      ? saveExternal(path, new TextEncoder().encode(source))
      : persistence.onSave({ path, content: source })
  const saveBytes = (path: string, bytes: Uint8Array) => {
    if (openedFiles.has(path)) return saveExternal(path, bytes)
    if (/\.mcstructure$/i.test(path))
      validateMcstructurePath(path, { behaviorPackRoot: options.behaviorPackRoot() })
    return persistence.onSaveImage({ path, bytes })
  }
  const readExternalText = async (path: string) => {
    if (openedFiles.has(path)) return openedFiles.readText(path)
    const project = workspace.currentProject()
    if (!project) throw new Error('No project is open.')
    return project.fs.readText(path)
  }
  const readExternalBytes = async (path: string) => {
    if (openedFiles.has(path)) return openedFiles.readBytes(path)
    const project = workspace.currentProject()
    if (!project) throw new Error('No project is open.')
    return new Uint8Array(await project.fs.readBytes(path))
  }
  return {
    persistence,
    recovery,
    activation,
    onOverlay,
    onImageOverlay,
    saveText,
    saveBytes,
    readExternalText,
    readExternalBytes
  }
}
