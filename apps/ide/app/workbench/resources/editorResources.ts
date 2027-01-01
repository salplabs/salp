/**
 * Editor resource facade; implementations are grouped by resource behavior. The app needs all of
 * them to start, unlike `binaryResource.ts`, which studios import themselves.
 */
export type {
  EditorResourceKind,
  ProjectResourceServices,
  EditorResourceBase,
  EditableEditorResource,
  DocumentCommitOptions,
  DocumentSnapshot,
  DocumentResource,
  BinaryResource,
  ReadonlyResource,
  PreviewResource,
  DocumentResourceOptions,
  DocumentStart,
  ProjectDocumentResourceOptions,
  BinaryResourceOptions,
  ProjectBinaryResourceOptions,
  ReadonlyResourceOptions,
  AnyEditorResource
} from './editorResourceTypes'
export { createProjectDocumentResource, createDocumentResource } from './documentResource'
export { createReadonlyResource, createPreviewResource } from './previewResource'
export { historyControllerFor } from '../editor/history'
