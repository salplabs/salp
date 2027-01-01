import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import type {
  ResourceTransaction,
  ResourceTransactions,
  TransactionResource,
  WorkspaceProjectIdentity
} from '@salplabs/ide-core/workspace'
import type { ReadonlyPort } from '~/runtime/ports'
import type { PreviewRuntimeHost } from '../panels/previewRuntimeSession'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import type { DocumentHistory } from '../editor/documentHistory'
import type { HistorySelections, ReversibleHistory } from '../editor/history'
import type { PreviewAssetStore } from '~/shared/preview/assetStore'
import type {
  JigsawPreviewInput,
  JigsawPreviewResult,
  McStructurePreview,
  McStructureSession
} from '@salplabs/ide-runtime/protocol'

export type EditorResourceKind =
  | 'document'
  | 'binary'
  | 'preview'
  | 'readonly'
  | 'collection'
  | 'retained'

/** Project-facing persistence and parsing hooks shared by every resource adapter. */
export type ProjectResourceServices = {
  importExternalFile?: (path: string) => Promise<void>
  /** Authored identity survives a build-mode session replacement, never a foreign project. */
  authoredProject?: WorkspaceProjectIdentity
  subscribeBytes?: (path: string, listener: (bytes: Uint8Array) => void) => () => void
  /** Subscribe to project file changes, including live text overlays. */
  subscribeProjectChanges?: (listener: (path: string) => void) => () => void
  previewEdit?: (path: string, document: Pick<DocumentResource<unknown>, 'snapshot'>) => void
  publishOverlay?: (path: string, source: DraftSource, dirty: boolean) => void | Promise<void>
  publishBinaryOverlay?: (path: string, bytes: Uint8Array, dirty: boolean) => void | Promise<void>
  saveText?: (path: string, source: string) => undefined | boolean | Promise<unknown>
  saveBytes?: (path: string, bytes: Uint8Array) => undefined | boolean | Promise<unknown>
  /**
   * Create a new project text file as one authored plan: refuses a path that
   * exists on disk or is open in an editor, and writes all or nothing.
   */
  createText?: (path: string, source: string) => Promise<void>
  /** `createText` for a binary file. */
  createBytes?: (path: string, bytes: Uint8Array) => Promise<void>
  /** Format text the way the project indents its files; never fails. */
  formatText?: (path: string, source: string) => Promise<string>
  /** Delete a project file the way the explorer does. */
  deleteFile?: (path: string) => Promise<void>
  readText?: (path: string) => Promise<string>
  readBytes?: (path: string) => Promise<Uint8Array>
  /** Read directly from project storage, bypassing live resource overlays. */
  readExternalText?: (path: string) => Promise<string | undefined>
  /** Read directly from project storage, bypassing live resource overlays. */
  readExternalBytes?: (path: string) => Promise<Uint8Array>
  parseMcstructure?: (bytes: Uint8Array) => Promise<McStructurePreview>
  assembleJigsawPreview?: (input: JigsawPreviewInput) => Promise<JigsawPreviewResult>
  openMcstructureSession?: (bytes: Uint8Array) => Promise<McStructureSession>
  /** Full project file listing used by panes that scan pack documents. */
  listFiles?: () => Promise<string[]> | string[]
  /** Web project folder handle for runtimes backed by File System Access. */
  webProjectRoot?: () =>
    | Promise<FileSystemDirectoryHandle | null>
    | FileSystemDirectoryHandle
    | null
  parseJsonc?: (source: string) => Promise<unknown> | unknown
  parseTextureSet?: (source: string) => Promise<unknown> | unknown
  assetStore?: PreviewAssetStore
}

export type EditorResourceBase<T> = {
  readonly kind: EditorResourceKind
  readonly identity: string
  /** Canonical source paths represented by this resource for workspace queries. */
  readonly sourcePaths?: readonly string[]
  /** Files presented together by this editor, without acquiring save/history ownership. */
  navigationPaths?(): readonly string[]
  /** Files whose drafts this resource owns too, but which another editor represents. */
  readonly heldPaths?: readonly string[]
  /** Admit a rename before disk effects; an optional reservation releases after remap or failure. */
  prepareRename?(from: string, to: string): undefined | (() => void)
  /** Update source ownership metadata after a successful workspace rename. */
  remapPath?(from: string, to: string): void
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
  hasUnsavedChanges?(): boolean
  /** Compound editors can expose each independently persisted binary source. */
  captureRecovery?(): Promise<
    Array<{ path: string; bytes: Uint8Array; baseline: Uint8Array | null }>
  >
  /** Portable drafts for retained sessions whose data is not one source file. */
  captureSessionDraft?(): Promise<{ type: string; value: unknown; editorKind?: string } | null>
  /** Return false when replay would conflict with newer project data. */
  restoreSessionDraft?(value: unknown): Promise<boolean>
  /** Await in-flight work, then release. Idempotent. */
  close?(): Promise<void>
  /** Authorize close-discard without necessarily reloading a retained session. */
  discard?(): Promise<boolean>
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

export type DocumentTransformOptions = DocumentCommitOptions & {
  /** Preserve invalid source for editors whose source edits intentionally allow it. */
  allowInvalid?: boolean
}

/** Immutable publication consumed by Solid; commands read snapshot() before graph settlement. */
export type DocumentSnapshot<T> = {
  readonly source: string
  readonly parsed: T | null
  readonly revision: number
  readonly dirty: boolean
  readonly loading: boolean
  readonly error: string | null
  readonly sourceError: string | null
  readonly editError: string | null
  readonly sourceConflict: boolean
  readonly externalSourceText: string | null
  readonly recovered: boolean
}

export type DocumentResource<T> = Omit<
  EditorResourceBase<T>,
  'value' | 'revision' | 'loading' | 'error' | 'dirty'
> &
  TransactionResource & {
    /** Solid-native settled publication. */
    read(): DocumentSnapshot<T>
    /** Authoritative command draft, including changes staged in the current transaction. */
    snapshot(): DocumentSnapshot<T>
    /** Semantic command admission; fires before parsing, without waiting for graph settlement. */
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
    readonly value: ReadonlyPort<T | null>
    readonly revision: ReadonlyPort<number>
    readonly loading: ReadonlyPort<boolean>
    readonly dirty: ReadonlyPort<boolean>
    readonly error: ReadonlyPort<string | null>
    readonly history: Omit<DocumentHistory, 'record' | 'add' | 'absorb' | 'move' | 'undo' | 'redo'>
    /** The text itself, for editors. They change it directly and share it with each other. */
    readonly document: EditorDocument
    /** The whole file in one string. Reading it takes longer the larger the file is. */
    readonly source: ReadonlyPort<string>
    readonly parsed: ReadonlyPort<T | null>
    /** Whether anyone needs `parsed` and `sourceError`. Otherwise the text is not parsed. */
    useParsed?(isUsed: boolean): void
    /** Call it after the file moved: another extension can mean another parser. */
    pathChanged?(): void
    readonly sourceError: ReadonlyPort<string | null>
    readonly editError: ReadonlyPort<string | null>
    readonly sourceConflict: ReadonlyPort<boolean>
    readonly externalSourceText: ReadonlyPort<string | null>
    /** Report an editor preparation error without changing source or history. */
    setEditError(message: string | null): void
    /** Refresh an existing conflict observation without replacing the working copy. */
    observeExternalSource(source: string | null, expectedRevision?: number): boolean
    /** Settle accepted edits and parses; unlike `flush`, never waits for saves. */
    flushEdits(): Promise<void>
    flush(): Promise<void>
    load(source: string, resetHistory?: boolean): Promise<boolean>
    applyExternal(
      source: string,
      isCurrent?: () => boolean
    ): Promise<'applied' | 'conflict' | 'ignored'>
    resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean>
    commit(source: string, options?: DocumentCommitOptions): Promise<boolean>
    commitSource(source: string, options?: DocumentCommitOptions): Promise<boolean>
    /** Evaluate against the latest source inside this document's mutation queue. Null refuses an edit. */
    transform(
      update: (source: string, parsed: T | null) => string | null | Promise<string | null>,
      options?: DocumentTransformOptions
    ): Promise<boolean>
    /** Apply small text changes evaluated against the live document inside its mutation queue. Null refuses an edit. */
    edit(
      collect: (document: EditorDocument) => Changes | null | Promise<Changes | null>,
      options?: DocumentTransformOptions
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
    /** A physical write succeeded, even if a newer edit still needs saving. */
    observeWrite(source: string): void
    observedDisk(): string | null
    /**
     * The disk text for a recovery draft: the observed text, `null` for an
     * optional file confirmed absent, or `undefined` when disk was never read.
     */
    diskBaseline(): string | null | undefined
    detectDiskConflict(diskSource: string): boolean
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
    save(expected?: Pick<DocumentSnapshot<T>, 'revision' | 'source'>): Promise<boolean>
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
    observedDisk(): Uint8Array | null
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

export type DocumentResourceOptions<T> = {
  readonly?: () => boolean
  identity: string
  sourcePath?: string | (() => string)
  parse?: (source: string, signal?: AbortSignal) => Promise<T>
  /** Read the parsed value incrementally from the document's shared structure. */
  readValue?: (document: EditorDocument) => T
  historyLimit?: number
  onOverlay?: (
    overlay: { source: DraftSource; dirty: boolean },
    isCurrent?: () => boolean
  ) => void | Promise<void>
  initialSource?: string
  /** Optional initial project read, owned and cancelled with the document graph. */
  initialRead?: (signal: AbortSignal) => Promise<string | undefined>
  /** Start with an edit transition when the source came from an unsaved overlay. */
  initialDirty?: boolean
  save?: () => Promise<void>
  revert?: () => Promise<string | undefined>
  /**
   * The file may not exist yet. A revert read of `undefined` then clears drafts
   * of a never-observed file instead of failing; otherwise it fails the revert.
   */
  optional?: boolean
  /** An empty text is fine even where the format needs a value. So it is for `optional` files. */
  allowEmpty?: boolean
}

export type ProjectDocumentResourceOptions<T> = {
  readonly?: () => boolean
  identity: string
  path: () => string
  parse?: (source: string, signal?: AbortSignal) => Promise<T>
  readValue?: (document: EditorDocument) => T
  initialSource?: string
  initialDirty?: boolean
  /** Load the canonical project source once when this resource is created. */
  load?: (signal?: AbortSignal) => Promise<string | undefined>
  /** Read the canonical project source when the resource is reverted. */
  revert?: () => Promise<string | undefined>
  /** The file may not exist yet; see `DocumentResourceOptions.optional`. */
  optional?: boolean
  /** An empty text is fine; see `DocumentResourceOptions.allowEmpty`. */
  allowEmpty?: boolean
  services?: Pick<
    ProjectResourceServices,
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
    path: string
    subscribe?: (path: string, listener: (bytes: Uint8Array) => void) => (() => void) | undefined
  }
  save?: (bytes: Uint8Array) => Promise<void>
  /** Persist related state after recording the successful binary write baseline. */
  afterSave?: () => void | Promise<void>
  revert?: () => Promise<Uint8Array | undefined>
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
  /** Current authored path; a remappable owner also updates its external subscription. */
  path: string | (() => string)
  services?: ProjectResourceServices
  beforeRevert?: () => void | Promise<void>
  /** Disable binary overlays for retained non-image documents. */
  publishBinaryOverlay?: boolean
}

export type ReadonlyResourceOptions<T> = {
  identity: string
  loader: () => Promise<T>
  disposeValue?: (value: T) => void
}

export type AnyEditorResource = EditorResourceBase<unknown>
