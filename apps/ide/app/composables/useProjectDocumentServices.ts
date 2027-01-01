import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type { NotificationSink } from '~/utils/notifications'
import type { OpenedFileAccess } from './useOpenedFileAccess'
import type { OpenedFileStore } from '~/utils/openedFiles'
import { validateMcstructurePath } from '@salplabs/ide-runtime/browser/shell'
import { useCloseRequests, type CloseRequestsOptions } from './useCloseRequests'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'
import { useProjectOverlays, type ProjectOverlaysOptions } from './useProjectOverlays'
import { useProjectSaves, type ProjectSavesOptions } from './useProjectSaves'
import { useProjectActivation, type ProjectActivationDependencies } from './useProjectActivation'
import type { ProjectSelection } from '~/utils/projectOperation'
import type { SavedBinary, SavedDocument } from '~/utils/documentWriter'

type Workspace = ProjectSelection & ProjectActivationDependencies['workspace']
type ProjectDocumentDependencies = Omit<
  CloseRequestsOptions & ProjectOverlaysOptions & ProjectSavesOptions,
  'afterAnswer' | 'flushOverlays' | 'overlays'
> & {
  workspace: Workspace
  openedFiles: Pick<OpenedFileStore, 'has' | 'readText' | 'readBytes'>
  external: Pick<
    OpenedFileAccess,
    'publishBinaryOverlay' | 'publishOverlay' | 'saveText' | 'saveBytes'
  >
  behaviorPackRoot(): string
  toast: NotificationSink
}

/** Publishes, saves, closes and recovers documents, in the project or where the user opened them. */
export function useProjectDocumentServices(options: ProjectDocumentDependencies) {
  const { workspace, documents, openedFiles, external } = options
  const overlays = useProjectOverlays(options)
  const saves = useProjectSaves(options)
  const closing = useCloseRequests({
    documents,
    lifetime: options.lifetime,
    editor: options.editor,
    flushOverlays: overlays.flush,
    afterAnswer: () => recovery.checkpoint()
  })
  const recovery = useWorkspaceRecovery({
    documents,
    workspace,
    flushEditors: async () => {
      await Promise.all(documents.tabs().map(tab => options.editor()?.flushTab(tab.id)))
    },
    publishBinary: (path, bytes, dirty) => overlays.publish({ path, bytes, dirty }),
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
      : overlays.publish(payload)
  const onOverlay = (payload: { path: string; source: DraftSource; dirty: boolean }) =>
    openedFiles.has(payload.path)
      ? external.publishOverlay(payload.path, payload.source, payload.dirty)
      : overlays.publish(payload)
  const saveText = (document: SavedDocument, text: string) =>
    openedFiles.has(document.path)
      ? external.saveText(document, text)
      : saves.saveText(document, text)
  const saveBytes = async (file: SavedBinary, bytes: Uint8Array) => {
    if (openedFiles.has(file.path)) return external.saveBytes(file, bytes)
    if (/\.mcstructure$/i.test(file.path))
      validateMcstructurePath(file.path, { behaviorPackRoot: options.behaviorPackRoot() })
    return saves.saveBytes(file, bytes)
  }
  const readExternalText = async (path: string) => {
    if (openedFiles.has(path)) return openedFiles.readText(path)
    const project = workspace.projectNow()
    if (!project) throw new Error('No project is open.')
    return project.fs.readText(path)
  }
  const readExternalBytes = async (path: string) => {
    if (openedFiles.has(path)) return openedFiles.readBytes(path)
    const project = workspace.projectNow()
    if (!project) throw new Error('No project is open.')
    return new Uint8Array(await project.fs.readBytes(path))
  }
  return {
    closing,
    flushOverlays: overlays.flush,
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
