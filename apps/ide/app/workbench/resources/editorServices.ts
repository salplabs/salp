import type { WorkspaceProjectIdentity } from '@salplabs/ide-core/workspace'
import type {
  DraftSource,
  JigsawPreviewInput,
  JigsawPreviewResult,
  McStructureSession
} from '@salplabs/ide-runtime/protocol'
import type { ProjectReader } from '~/files/projectFileServices'
import type { SavedBinary, SavedDocument, SaveResult } from '~/files/documentWriter'
import type { GitEditorContext } from '~/workbench/editor/gitDiffSelection'
import type { DiscardedEdits } from './discardedEdits'
import type { DocumentResource } from './editorResourceTypes'

/** What the studios of a feature read. Each feature adds its own in its contracts. */
export interface EditorContexts {
  /** Null if the project has no Git repository. */
  git: GitEditorContext | null
}

/** Access to the files of the open project, or to those that were opened without one. */
export type FileServices = {
  /** An unsaved buffer, then the file, then the one of the vanilla release at the same pack path. */
  readText(path: string): Promise<string>
  readBytes(path: string): Promise<Uint8Array>
  /** What the file itself holds. */
  readExternalText(path: string): Promise<string>
  readExternalBytes(path: string): Promise<Uint8Array>
  /** Reports what a file holds after it changed on disk, but not what editors publish. */
  subscribeBytes(path: string, listener: (bytes: Uint8Array) => void): () => void
  publishOverlay(path: string, source: DraftSource, dirty: boolean): void | Promise<void>
  /** Only a file that replaces its encoded array on every edit can share the revision. */
  publishBinaryOverlay(
    path: string,
    bytes: Uint8Array,
    dirty: boolean,
    ownership?: 'shared'
  ): void | Promise<void>
  /** Writes the text of a document, which changes its own state with the result. */
  saveText(document: SavedDocument, text: string): SaveResult
  /** Writes a binary file. Rejects if that fails. */
  saveBytes(file: SavedBinary, bytes: Uint8Array): Promise<void>
  /**
   * Creates a file. Fails if the path exists on disk or is open in an editor, and always without a
   * project.
   */
  createText(path: string, source: string): Promise<void>
  createBytes(path: string, bytes: Uint8Array): Promise<void>
  /**
   * Deletes a file the way the explorer does. Fails if the file has unsaved edits that aren't in
   * `discarded`, and always without a project.
   */
  deleteFile(path: string, discarded?: DiscardedEdits): Promise<void>
}

/**
 * What editors get of the open project, or of the files that were opened without one. They are
 * created with its `WorkspaceController` and fail once it ends.
 */
export type EditorServices = FileServices & {
  /** Null before the window has a workspace. Files without a project have no `locationKey`. */
  readonly project: (WorkspaceProjectIdentity & { readonly locationKey?: string }) | null
  readonly reader: ProjectReader | null
  readonly contexts: EditorContexts
  /** Shows the unsaved text of a document in previews with the next frame. */
  previewEdit(path: string, document: Pick<DocumentResource, 'snapshot'>): void
  /** Formats text the way the project indents its files. Never fails. */
  formatText(path: string, source: string): Promise<string>
  /** The files of the project. Empty without one. */
  listFiles(): Promise<string[]>
  /** Reports changed files, unsaved edits included. */
  subscribeProjectChanges(listener: (path: string) => void): () => void
  /** The folder of the project in the browser. Null without one. */
  webProjectRoot(): Promise<FileSystemDirectoryHandle | null>
  /** Copies a file from outside the project into it. */
  importExternalFile(path: string): Promise<void>
  parseJsonc(source: string): unknown
  parseTextureSet(source: string): unknown
  openMcstructureSession(bytes: Uint8Array): Promise<McStructureSession>
  assembleJigsawPreview(input: JigsawPreviewInput): Promise<JigsawPreviewResult>
}

const unavailable = (what: string) => async (path: string) => {
  throw new Error(`${what} is not available for ${path}.`)
}
const nothingToStop = () => () => {}

/** Creating and deleting files, where there is no project to do it in. */
export const withoutProject = {
  createText: unavailable('Creating files'),
  createBytes: unavailable('Creating files'),
  deleteFile: unavailable('Deleting')
}

/** The services of a registry that no workspace has given any yet. */
export const noServices: EditorServices = {
  ...withoutProject,
  readText: unavailable('Reading'),
  readBytes: unavailable('Reading'),
  readExternalText: unavailable('Reading'),
  readExternalBytes: unavailable('Reading'),
  subscribeBytes: nothingToStop,
  previewEdit() {},
  publishOverlay() {},
  publishBinaryOverlay() {},
  saveText: ({ path }) => {
    throw new Error(`Saving is not available for ${path}.`)
  },
  saveBytes: ({ path }) => unavailable('Saving')(path),
  formatText: async (_path, source) => source,
  project: null,
  reader: null,
  // No studio opens before there is a workspace.
  contexts: {} as EditorContexts,
  listFiles: async () => [],
  subscribeProjectChanges: nothingToStop,
  webProjectRoot: async () => null,
  importExternalFile: unavailable('Importing'),
  parseJsonc: JSON.parse,
  parseTextureSet: JSON.parse,
  openMcstructureSession: () => unavailable('A session')('structures'),
  assembleJigsawPreview: ({ sourcePath }) => unavailable('A preview')(sourcePath)
}
