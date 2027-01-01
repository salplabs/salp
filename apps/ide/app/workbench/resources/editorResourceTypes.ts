import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type {
  ResourceTransaction,
  ResourceTransactions,
  TransactionResource,
  WorkspaceResource
} from '@salplabs/ide-core/workspace'
import type { ReadonlyPort } from './ports'
import type { PreviewRuntimeHost } from '~/workbench/editorPanels/previewRuntimeSession'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import type { DocumentHistory } from '~/workbench/editor/documentHistory'
import type { EditorServices, FileServices } from './editorServices'
import type { DiskRead } from './fileSync'
import type { OpenFile } from './openFiles'
import type { SavedBinary, SaveResult } from '~/files/documentWriter'
import type { HistorySelections, ReversibleHistory } from '~/workbench/editor/history'

export type EditorResourceKind =
  | 'document'
  | 'binary'
  | 'preview'
  | 'readonly'
  | 'collection'
  | 'retained'

/** The files that other tabs still show when a tab closes. */
export type KeptFiles = ReadonlySet<WorkspaceResource>

export type EditorResourceBase<T> = {
  readonly kind: EditorResourceKind
  readonly identity: string
  /** Canonical source paths represented by this resource for workspace queries. */
  readonly sourcePaths?: readonly string[]
  /** What a collection consists of. */
  members?(): readonly AnyEditorResource[]
  /** Files presented together by this editor, without acquiring save/history ownership. */
  navigationPaths?(): readonly string[]
  /** Files whose drafts this resource owns too, but which another editor represents. */
  readonly heldPaths?: readonly string[]
  /** Admit a rename before disk effects; an optional reservation releases after remap or failure. */
  prepareRename?(from: string, to: string): undefined | (() => void)
  /** Waits for the accepted saves. Later ones start once the returned function has run. */
  holdSaves?(): Promise<() => void>
  /**
   * Something was renamed, and every `OpenFile` has its new path. Only for what depends on paths in
   * another way, such as a subscription or a text that contains them.
   */
  filesMoved?(from: string, to: string): void
  readonly value: ReadonlyPort<T | null>
  /** Monotonic state revision for save/synchronization consumers. */
  readonly revision: ReadonlyPort<number>
  readonly loading: ReadonlyPort<boolean>
  readonly error: ReadonlyPort<string | null>
  readonly dirty: ReadonlyPort<boolean>
  flush?(): Promise<void>
  /** Synchronous signal for writes that have not yet updated dirty state. */
  hasPendingWork?(): boolean
  /** Authoritative dirty/admitted-edit state for commands before reactive settlement. */
  hasUnsavedChangesNow?(): boolean
  /** Portable drafts for retained sessions whose data is not one source file. */
  captureSessionDraft?(): Promise<{ type: string; value: unknown } | null>
  /** Return false when replay would conflict with newer project data. */
  restoreSessionDraft?(value: unknown): Promise<boolean>
  /** Await in-flight work, then release. Idempotent. */
  close?(): Promise<void>
  /**
   * Drops the edits before closing, except in the files that are in `kept`, which other editors
   * show. Unlike `revert`, it also works when the file was deleted.
   */
  discard?(kept?: KeptFiles): Promise<boolean>
  dispose(): void
}

/** Editable resources expose the same save/revert boundary to the workbench. */
export type EditableEditorResource = EditorResourceBase<unknown> & {
  readonly kind: 'document' | 'binary' | 'collection'
  markClean(): void
  save(): Promise<boolean>
  revert(): Promise<boolean>
}

export type DocumentCommitOptions = {
  /** Accept a replacement that can't be parsed, such as an unfinished draft. */
  allowInvalid?: boolean
  transaction?: ResourceTransaction
  addHistory?: boolean
  /** Coalesce adjacent commits from one editor input burst. */
  historyGroup?: string
  /** Replace the text without an undo step of its own, keeping the steps around it. */
  amend?: boolean
  isCurrent?: () => boolean
  /** Defer expensive parsing while a text editor is producing rapid updates. */
  deferParse?: boolean
  /** Editor selections around this edit, restored by undo/redo. */
  selections?: HistorySelections
}

/** The current source was restored by undo/redo, with the selection saved for it. */
type DocumentHistoryRestore = {
  readonly selection?: unknown
  /** The text editor that did it already restored its own selection. */
  readonly byEditor?: boolean
}

type DocumentEdit = Changes | string | null

/** Immutable publication consumed by Solid; commands read snapshot() before graph settlement. */
export type DocumentSnapshot = {
  readonly source: string
  readonly parsed: unknown
  readonly revision: number
  readonly dirty: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly sourceError: string | null
  readonly editError: string | null
  readonly sourceConflict: boolean
  readonly externalSourceText: string | null
  /** The file does not exist, and there is no unsaved text for it. */
  readonly missing: boolean
  readonly saving: boolean
  readonly recovered: boolean
}

export type DocumentResource = Omit<
  EditorResourceBase<unknown>,
  'value' | 'revision' | 'loading' | 'error' | 'dirty'
> &
  TransactionResource & {
    /** For views. `parsed` can be the last valid value while the user is typing. */
    read(): DocumentSnapshot
    /**
     * For commands. Includes staged changes, and `parsed` is null unless it belongs to this
     * revision.
     */
    snapshot(): DocumentSnapshot
    /** The current text and what changed since the last call. Doesn't wait for parsing. */
    previewSnapshot?(): {
      readonly revision: number
      readonly source: string
      readonly text: EditorDocument['text']
      /** The version of the document, which `base` is one of as well. */
      readonly version: number
      readonly sourceEdit?: { base: number; from: number; to: number; added: number }
    }
    subscribeEdits?(listener: () => void): () => void
    /** Accepted edits waiting for parse/publication; initial reads never count as edits. */
    hasPendingEdits?(): boolean
    setTransactionOwner(owner: ResourceTransactions): void
    createTransaction(scope?: object): ResourceTransaction
    readonly kind: 'document'
    /** Where the file is now. A rename changes it, and the rest of the document stays. */
    readonly path: string
    readonly value: ReadonlyPort<unknown>
    readonly revision: ReadonlyPort<number>
    readonly loading: ReadonlyPort<boolean>
    readonly dirty: ReadonlyPort<boolean>
    readonly error: ReadonlyPort<string | null>
    readonly history: Omit<DocumentHistory, 'record' | 'add' | 'absorb' | 'move' | 'undo' | 'redo'>
    /** The text itself, for editors. They change it directly and share it with each other. */
    readonly document: EditorDocument
    /** The whole file in one string. Reading it takes longer the larger the file is. */
    readonly source: ReadonlyPort<string>
    readonly parsed: ReadonlyPort<unknown>
    /**
     * Parses the text from now on, for `parsed` and `sourceError`, until the returned function runs.
     * Most editors don't need it, because they read `document` itself.
     */
    readJson(): () => void
    readonly sourceError: ReadonlyPort<string | null>
    readonly editError: ReadonlyPort<string | null>
    readonly sourceConflict: ReadonlyPort<boolean>
    readonly externalSourceText: ReadonlyPort<string | null>
    readonly missing: ReadonlyPort<boolean>
    readonly saving: ReadonlyPort<boolean>
    /** Report an editor preparation error without changing source or history. */
    setEditError(message: string | null): void
    /** Refresh an existing conflict observation without replacing the working copy. */
    observeExternalSource(source: string | null, expectedRevision?: number): boolean
    /** Settle accepted edits and parses; unlike `flush`, never waits for saves. */
    flushEdits(): Promise<void>
    flush(): Promise<void>
    /** Shows `source` as what the file holds, without undo steps or unsaved changes. */
    load(source: string): Promise<boolean>
    applyExternal(
      source: string,
      isCurrent?: () => boolean
    ): Promise<'applied' | 'conflict' | 'ignored'>
    resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean>
    commit(source: string, options?: DocumentCommitOptions): Promise<boolean>
    /**
     * Runs `collect` in the document queue and applies its changes or new text. Null cancels the
     * edit.
     */
    edit(
      collect: (
        document: EditorDocument,
        value: () => unknown
      ) => DocumentEdit | Promise<DocumentEdit>,
      options?: DocumentCommitOptions
    ): Promise<boolean>
    canStageSource(expectedRevision: number): boolean
    stageSource(
      next: string | Changes,
      expectedRevision: number,
      transaction?: ResourceTransaction
    ): boolean
    publishSource(): Promise<void>
    /** Set while the current source revision is the result of undo or redo. */
    historyRestore?(): DocumentHistoryRestore | undefined
    undo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean>
    redo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean>
    /** Nothing to save; `null` when the file is gone, so a later save may create it. */
    markClean(disk?: string | null): void
    observedDisk(): string | null
    /** `observedDisk`, but undefined while nobody could tell whether the file exists. */
    diskBaseline(): DiskRead<string>
    /** Whether a save may replace this text of the file. Null if the file doesn't exist. */
    isExpected(disk: string | null): boolean
    /**
     * Restore a working copy without writing to project storage. `baseline` is
     * the disk text the draft was based on (`null`: the file did not exist);
     * `disk` is the file now (`null`: confirmed missing, `undefined`: unreadable).
     * Anything but a matching baseline restores as a conflict.
     */
    restoreDraft(
      source: string,
      baseline: string | null | undefined,
      disk: string | null | undefined
    ): Promise<boolean>
    save(expected?: Pick<DocumentSnapshot, 'revision' | 'source'>): Promise<boolean>
    revert(): Promise<boolean>
  }

type BinarySnapshot<T> = {
  readonly value: T | null
  readonly bytes: Uint8Array | null
  readonly revision: number
  readonly loading: boolean
  readonly error: string | null
  readonly dirty: boolean
  readonly recovered: boolean
  readonly conflict: boolean
  readonly externalBytes: Uint8Array | null
}

export type BinaryResource<T> = EditorResourceBase<T> &
  TransactionResource & {
    read(): BinarySnapshot<T>
    snapshot(): BinarySnapshot<T>
    updateDerivedValue(update: (value: T) => T): void
    setError(message: string | null): void
    observeExternalBytes(bytes: Uint8Array | null, expectedRevision?: number): boolean
    setTransactionOwner(owner: ResourceTransactions): void
    createTransaction(scope?: object): ResourceTransaction
    canStageValue(expectedRevision: number): boolean
    stageValue(value: T, expectedRevision: number, transaction: ResourceTransaction): boolean
    readonly kind: 'binary'
    readonly bytes: ReadonlyPort<Uint8Array | null>
    readonly history: ReversibleHistory<T>
    readonly externalBytes: ReadonlyPort<Uint8Array | null>
    readonly conflict: ReadonlyPort<boolean>
    /** Encode the current working copy without saving it. */
    captureDraft(): Promise<Uint8Array>
    /** Last canonical bytes observed by load/save, copied for durable recovery. */
    /** The bytes that are known to be on disk. Every other version is another array. */
    observedDisk(): Readonly<Uint8Array> | null
    /**
     * Restore unsaved bytes through the resource's load adapter, retaining
     * conflicts. `null` baseline: the file did not exist; `null` disk: it still
     * does not; `undefined` disk: it could not be read, which is a conflict.
     */
    restoreDraft(
      bytes: Uint8Array,
      baseline: Uint8Array | null | undefined,
      disk: Uint8Array | null | undefined
    ): Promise<boolean>
    flush(): Promise<void>
    load(bytes: Uint8Array): Promise<boolean>
    applyExternal(bytes: Uint8Array): Promise<'applied' | 'conflict' | 'ignored'>
    resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean>
    commit(value: T, options?: { addHistory?: boolean }): Promise<boolean>
    undo(): Promise<boolean>
    redo(): Promise<boolean>
    markClean(): void
    save(): Promise<boolean>
    revert(): Promise<boolean>
  }

type ValueResourceSnapshot<T> = {
  readonly value: T | null
  readonly revision: number
  readonly loading: boolean
  readonly error: string | null
  readonly dirty: boolean
}

export type ReadonlyResource<T> = EditorResourceBase<T> & {
  read(): ValueResourceSnapshot<T>
  snapshot(): ValueResourceSnapshot<T>
  readonly kind: 'readonly'
  load(loader?: () => Promise<T>): Promise<boolean>
}

export type PreviewResource<T> = EditorResourceBase<T> &
  Omit<PreviewRuntimeHost<T>, 'current' | 'loading' | 'error'> & {
    read(): ValueResourceSnapshot<T>
    snapshot(): ValueResourceSnapshot<T>
    readonly kind: 'preview'
    readonly current: ReadonlyPort<T | null>
    readonly loading: ReadonlyPort<boolean>
    readonly error: ReadonlyPort<string | null>
    readonly value: ReadonlyPort<T | null>
    reload(loader: (generation: number) => Promise<T>): Promise<boolean>
  }

/** What is known about a file before it is read. Without a source, the document reads it. */
export type DocumentStart = {
  initialSource?: string
  /** The saved text under an unsaved one, or `null` for a file that is new. */
  initialDisk?: string | null
  /** The source is not what is on disk. */
  initialDirty?: boolean
  /** Refuses edits, although the project could be written. */
  isReadonly?: boolean
}

export type DocumentResourceOptions = DocumentStart & {
  readonly?: () => boolean
  identity: string
  file?: OpenFile
  historyLimit?: number
  onOverlay?: (
    overlay: { source: DraftSource; dirty: boolean },
    isCurrent?: () => boolean
  ) => void | Promise<void>
  /** Optional initial project read, owned and cancelled with the document graph. */
  initialRead?: (signal: AbortSignal) => Promise<DiskRead<string>>
  save?: (text: string) => Promise<SaveResult>
  revert?: () => Promise<DiskRead<string>>
}

export type ProjectDocumentResourceOptions = DocumentStart & {
  identity: string
  file: OpenFile
  /** Asked each time, as a document can open before the workspace binds them. */
  readonly services: Pick<
    EditorServices,
    'previewEdit' | 'publishOverlay' | 'saveText' | 'readExternalText'
  >
}

export type BinaryResourceOptions<T> = {
  readonly?: () => boolean
  identity: string
  sourcePaths?: readonly string[] | (() => readonly string[])
  decode: (bytes: Uint8Array) => Promise<T> | T
  encode: (value: T) => Promise<Uint8Array> | Uint8Array
  /** Optional direct disk read used to detect changes before saving. */
  readExternal?: () => Promise<Uint8Array>
  clone: (value: T) => T
  /** Equality for persisted content; view-only state may still differ. */
  equals?: (left: T, right: T) => boolean
  /**
   * Replacement history implementation. Defaults to the snapshotting
   * `History`; large binary states (textures) may inject a compact one.
   */
  history?: ReversibleHistory<T>
  onOverlay?: (
    payload: { bytes: Uint8Array; dirty: boolean },
    isCurrent?: () => boolean
  ) => void | Promise<void>
  disposeValue?: (value: T) => void
  /** Related source resources can contribute dirty state to this resource. */
  additionalChanges?: { read(): boolean; snapshot(): boolean }
  external?: {
    file: OpenFile
    subscribe?: (path: string, listener: (bytes: Uint8Array) => void) => (() => void) | undefined
  }
  /** Calls `checkDisk` right before it writes. That throws if somebody else changed the file. */
  save?: (bytes: Uint8Array, check: Required<Omit<SavedBinary, 'path'>>) => Promise<void>
  /** Persist related state after recording the successful binary write baseline. */
  afterSave?: () => void | Promise<void>
  /**
   * Rejects with a "not found" error if the file was deleted. `kept` is set when the resource
   * closes afterwards.
   */
  revert?: (kept?: KeptFiles) => Promise<Uint8Array | undefined>
  /** Files beside its own that the resource saves and reverts too. */
  heldPaths?: () => readonly string[]
  /** Retained documents can defer full encoding until the save boundary. */
  encodeOnCommit?: boolean
  /** Coalesce expensive overlays while retaining each edit in history. */
  overlayDelay?(value: T): number
}

export type ProjectBinaryResourceOptions<T> = Omit<
  BinaryResourceOptions<T>,
  'identity' | 'sourcePaths' | 'onOverlay' | 'external' | 'save' | 'revert'
> & {
  identity: string
  file: OpenFile
  services: Pick<
    FileServices,
    'readExternalBytes' | 'publishBinaryOverlay' | 'saveBytes' | 'subscribeBytes'
  >
  /** Reverts the other files. `kept` is set when the resource closes afterwards. */
  beforeRevert?: (kept?: KeptFiles) => void | Promise<void>
  /** Disable binary overlays for retained non-image documents. */
  publishBinaryOverlay?: boolean
}

export type ReadonlyResourceOptions<T> = {
  identity: string
  loader: () => Promise<T>
  disposeValue?: (value: T) => void
}

export type AnyEditorResource = EditorResourceBase<unknown>
