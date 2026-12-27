/** Editor resource facade; implementations are grouped by resource behavior. */
export type {
  EditorResourceKind,
  ProjectResourceServices,
  EditorResourceBase,
  EditableEditorResource,
  DocumentCommitOptions,
  DocumentTransformOptions,
  DocumentSnapshot,
  DocumentResource,
  BinaryResource,
  ReadonlyResource,
  PreviewResource,
  DocumentResourceOptions,
  ProjectDocumentResourceOptions,
  BinaryResourceOptions,
  ProjectBinaryResourceOptions,
  ReadonlyResourceOptions,
  AnyEditorResource
} from './editorResourceTypes'
export { createProjectDocumentResource, createDocumentResource } from './documentResource'
export { createProjectBinaryResource, createBinaryResource } from './binaryResource'
export { createReadonlyResource, createPreviewResource } from './previewResource'
export { historyControllerFor } from '../editor/history'
