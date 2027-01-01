import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import {
  changesTo,
  EditorDocument,
  plainText,
  singleSelection,
  type Changes,
  type LineEnding
} from '@salplabs/pegea/document'
import { ResourceTransactions, type ResourceTransaction } from '@salplabs/ide-core/workspace'
import {
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { DocumentHistory } from '../editor/documentHistory'
import { readSource, SourceText } from '../editor/sourceText'
import { ParsedValue, validJsonSource } from './parsedValue'
import { createFileSync } from './fileSync'
import type {
  DocumentCommitOptions,
  DocumentResource,
  DocumentResourceOptions,
  ProjectDocumentResourceOptions,
  DocumentSnapshot
} from './editorResourceTypes'
import { createResourceLifecycle } from './resourceLifecycle'
import { isReadonlyResourcePath } from './resourceAccess'
import { resourcePort } from './resourcePort'
import { documentPathSuffix } from '../editor/documentIdentity'
import { isNotFound } from '~/utils/notFound'
import { isJsonDocumentPath } from '../lsp/documentPathKinds'

/** What reads the whole file waits until typing pauses, which is longer than between two keys. */
const TYPING_PAUSE_MS = 200
/** Everything around the editor learns about its edits after the frame that shows them. */
const PUBLISH_DELAY_MS = 16

type ChangesOf = (text: EditorDocument['text'], next: string) => Changes

async function loadLineChanges(): Promise<ChangesOf> {
  const { changesBetween } = await import('@salplabs/pegea/extensions/diff/lines')
  return (text, next) => changesBetween(text, text.create(next))
}

function orderedChanges(changes: Changes): Changes {
  for (let i = 1; i < changes.length; i++) {
    const prev = changes[i - 1]!
    const next = changes[i]!
    if (prev.from > next.from || (prev.from === next.from && prev.to > next.to))
      return [...changes].sort((a, b) => a.from - b.from || a.to - b.to)
  }
  return changes
}

/** The document of a project file. `EditorResourceRegistry.acquireDocument` is what opens one. */
export function createProjectDocumentResource(
  options: ProjectDocumentResourceOptions
): DocumentResource {
  const { isReadonly = false, ...start } = options
  /** A missing file is an answer. Without one, nobody can tell. */
  const read = async (path: string) => {
    const { readText, readExternalText = readText } = options.services
    try {
      return await readExternalText?.(path)
    } catch (cause) {
      if (isNotFound(cause)) return null
      throw cause
    }
  }
  const firstRead = async () => {
    const source = await read(options.path)
    if (source === undefined) throw new Error(`Cannot read ${options.path}.`)
    return source
  }
  const resource: DocumentResource = createDocumentResource({
    ...start,
    readonly: () => isReadonly || isReadonlyResourcePath(resource.path),
    initialRead: options.initialSource === undefined ? firstRead : undefined,
    revert: () => read(resource.path),
    onOverlay: ({ source, dirty }, isCurrent) => {
      if (isCurrent && !isCurrent()) return
      // Update the preview again, because the edit may have waited in the queue for several frames.
      options.services.previewEdit?.(resource.path, resource)
      return options.services.publishOverlay?.(resource.path, source, dirty)
    },
    save: async text => {
      const { saveText } = options.services
      if (!saveText) throw new Error(`Saving is not available for ${resource.path}.`)
      return saveText(resource, text)
    }
  })
  resource.subscribeEdits?.(() => options.services.previewEdit?.(resource.path, resource))
  return resource
}

/**
 * The authoritative editable source resource. Parsing, conflict handling,
 * history, overlays, and persistence all live behind this one contract.
 */
export function createDocumentResource(options: DocumentResourceOptions): DocumentResource {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => createOwnedDocumentResource(options, lifetime.dispose))
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedDocumentResource(
  options: DocumentResourceOptions,
  disposeOwner: () => void
): DocumentResource {
  const owner = getOwner()!
  let path = options.path ?? ''
  // Editors change this text directly. It never changes without `draft` following in the same call.
  const initial = readSource(options.initialSource ?? '')
  const history = new DocumentHistory(
    {
      get document() {
        return document
      },
      source: () => draft.source,
      createTransaction: () => joinTransaction(transactionOwner.create()),
      moveTransaction: direction => void move(direction).catch(() => undefined),
      write,
      moved: selection => {
        historyRestore = { revision: draft.revision, selection, byEditor: true }
        noteEditorEdit()
      }
    },
    {
      limit: options.historyLimit ?? 100,
      track: () => {
        followed()
      },
      // Menus follow this, and must not be built again for every key.
      trackMoves: () => {
        moves()
      }
    }
  )
  const document: EditorDocument = new EditorDocument(initial.normalized, plainText, history)
  const parsed = new ParsedValue(document)
  // Commands own this plain draft. Only immutable publications enter Solid's graph.
  // Positions shared by every change since the last preview frame. Prefix
  // and suffix lengths stay valid across arbitrarily many edits and undo.
  let previewVersion = 0,
    previewLength = document.text.length
  let prefix = Infinity,
    suffix = Infinity
  const draft = {
    source: new SourceText(document.text, initial.ending, options.initialSource ?? ''),
    revision: 0,
    editError: null as string | null,
    // Whoever shows the text before it was read has to know that it is not empty.
    loading: !!options.initialRead
  }
  const editListeners = new Set<() => void>()
  const lifecycle = createResourceLifecycle({
    readonly: options.readonly,
    setError: showError,
    onStateChange: () => publish(),
    onEditAdmission: () => {
      for (const listener of [...editListeners]) listener()
    },
    pending: () => pendingParse?.promise ?? initialReadTail,
    flushPending: flushParse,
    dispose() {
      editListeners.clear()
      draft.loading = false
      clearTimeout(publishTimer)
      if (deferredParseTimer !== null) clearTimeout(deferredParseTimer)
      deferredParseTimer = null
      pendingParse?.resolve()
      pendingParse = null
      disposeOwner()
    }
  })
  const file = createFileSync<string>(
    lifecycle,
    {
      history,
      revision: () => draft.revision,
      equals: (left, right) => left === right,
      encode: () => draft.source.toString(),
      load: replaceDraft,
      async restore(source, baseline) {
        if (!(await replaceDraft(baseline ?? '')) || lifecycle.isDisposed()) return false
        writeSource(source, {})
        return draft.source.toString() === source
      },
      clear() {
        writeString('')
        parsed.refresh()
        return ''
      },
      read: async () => options.revert?.(),
      write: options.save,
      publishOverlay: emitOverlay,
      setError: showError,
      publish,
      isOnDisk: disk => draft.source.toString() === disk,
      reloading: () => {
        sourceIntent++
      }
    },
    options.initialDisk === undefined ? options.initialSource : options.initialDisk
  )
  function showError(message: string | null): void {
    draft.editError = message
    publish()
  }
  type Publication = DocumentSnapshot & { readonly version: SourceText }
  const [publication, setPublication] = createSignal<Publication>(
    createSnapshot(options.initialDirty === true)
  )
  const followed = heldWhileHidden(publication)
  function createSnapshot(dirty: boolean, display = false): Publication {
    const { source, ...rest } = draft
    const projection = display ? parsed.display : parsed.current
    return {
      ...rest,
      version: source,
      saving: file.isSaving,
      recovered: file.isRecovered,
      sourceConflict: file.conflict !== null,
      externalSourceText: file.conflict?.external ?? null,
      missing: file.disk === null && !dirty,
      get parsed() {
        return projection?.value ?? null
      },
      // Joins the text for the first one who asks.
      get source() {
        return source.toString()
      },
      dirty,
      sourceError: parsed.error,
      error: parsed.error ?? draft.editError
    }
  }
  function snapshot(): Publication {
    return createSnapshot(file.isUnsaved())
  }
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  function publish(): void {
    clearTimeout(publishTimer)
    publishTimer = undefined
    const next = createSnapshot(file.isUnsaved(), true)
    // A command publishes into the graph; it never flushes the graph to read its own writes.
    runWithOwner(null, () => setPublication(next))
  }
  const moves = heldWhileHidden(
    createMemo(() => {
      publication()
      return history.moves
    })
  )
  const versionRead = createMemo(() => publication().version)
  /** Every publication would run all of these again if they weren't lazy. Most have no reader. */
  function port<K extends keyof DocumentSnapshot>(key: K) {
    return resourcePort(createMemo(() => publication()[key], { lazy: true }))
  }
  let isWriting = false
  /** Changes the text without treating it as the edit of a user. */
  function write(ending: LineEnding, apply: () => void, source?: string): void {
    isWriting = true
    try {
      apply()
    } finally {
      isWriting = false
      draft.source = new SourceText(document.text, ending, source)
      draft.revision++
      parsed.invalidate()
    }
  }
  /** Replaces the text. Views keep their place, because only the difference changes. */
  function writeString(
    source: string,
    record?: (changes: Changes) => void,
    changesOf: ChangesOf = changesTo
  ): void {
    const { normalized, ending } = readSource(source)
    const changes = changesOf(document.text, normalized)
    if (changes.length || ending !== draft.source.ending) record?.(changes)
    write(ending, () => document.apply(changes), source)
  }
  document.canEdit = () =>
    !options.readonly?.() && lifecycle.isOpen() && !lifecycle.reserved && !isWriting
  document.subscribe(({ before, after, changes }) => {
    if (changes.length) {
      prefix = Math.min(prefix, changes[0]!.from)
      suffix = Math.min(suffix, before.length - changes[changes.length - 1]!.to)
    }
    if (isWriting || !changes.length) {
      // Another language only describes the same characters differently.
      if (!isWriting && after !== draft.source.text) draft.source = draft.source.withText(after)
      return
    }
    draft.source = new SourceText(after, draft.source.ending)
    draft.revision++
    noteEditorEdit()
  })
  /** Follows an edit that an editor made. Runs while a key is handled, so all else comes later. */
  function noteEditorEdit(): void {
    sourceIntent++
    file.cancelReloads()
    parsed.invalidate()
    if (!lifecycle.failed) draft.editError = null
    for (const listener of [...editListeners]) listener()
    isOverlayOutdated = true
    scheduleDeferredParse()
    publishTimer ??= setTimeout(publish, PUBLISH_DELAY_MS)
  }

  /** Latest undo/redo result, so the active view can restore its selection. */
  let historyRestore: { revision: number; selection?: unknown; byEditor?: boolean } | null = null
  let deferredParseTimer: ReturnType<typeof setTimeout> | null = null
  /** Editors changed the text since it was last published to the project. */
  let isOverlayOutdated = false
  let pendingParse: ReturnType<typeof Promise.withResolvers<void>> | null = null
  let deferredParseActive = 0
  let initialReadTail: Promise<void> | null = null
  let sourceIntent = 0
  let transactionOwner = new ResourceTransactions()

  const enqueue = lifecycle.enqueue
  const enqueueSource = <R>(operation: () => Promise<R>, rejected = false as R, edit = false) => {
    if (lifecycle.canAdmit()) {
      sourceIntent++
      file.cancelReloads()
    }
    return enqueue(operation, rejected, edit)
  }

  function parseDraft(): void {
    if (lifecycle.isDisposed() || !parsed.outdated) return
    parsed.refresh()
    if (!lifecycle.failed || parsed.error !== null) draft.editError = parsed.error
    draft.loading = false
    publish()
  }

  function readJson(): () => void {
    parsed.attach()
    if (draft.revision) {
      if (pendingParse) void flushParse()
      else parseDraft()
    }
    let isAttached = true
    return () => {
      if (isAttached) parsed.detach()
      isAttached = false
    }
  }

  function scheduleDeferredParse(): void {
    pendingParse ??= Promise.withResolvers<void>()
    if (deferredParseTimer !== null) clearTimeout(deferredParseTimer)
    deferredParseTimer = setTimeout(runDeferredParse, TYPING_PAUSE_MS)
  }

  async function runDeferredParse(): Promise<void> {
    deferredParseTimer = null
    deferredParseActive++
    try {
      if (isOverlayOutdated) {
        isOverlayOutdated = false
        // A failure stays visible as the error of the resource, and the file stays unsaved.
        await emitOverlay(draft.source, file.isChanged()).catch(() => undefined)
      }
      if (deferredParseTimer === null) parseDraft()
    } finally {
      deferredParseActive--
      // A newer edit can start another timer while an earlier overlay is still in flight.
      if (!deferredParseActive && deferredParseTimer === null) {
        pendingParse?.resolve()
        pendingParse = null
      }
    }
  }

  async function flushParse(): Promise<void> {
    while (pendingParse) {
      if (deferredParseTimer !== null) {
        clearTimeout(deferredParseTimer)
        await runDeferredParse()
      } else await pendingParse.promise
    }
  }

  async function emitOverlay(source: DraftSource, dirtyValue: boolean): Promise<void> {
    await lifecycle.publish(isCurrent =>
      options.onOverlay?.({ source, dirty: dirtyValue }, isCurrent)
    )
  }

  /** Replaces the text with what the file holds, unless it is edited meanwhile. */
  async function replaceDraft(
    source: string,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    const { revision } = draft
    draft.loading = true
    publish()
    try {
      if (pendingParse) await flushParse()
      // Apply only the changed lines, so that selections in other parts of the file are kept.
      const changesOf = document.text.length ? await loadLineChanges() : undefined
      if (lifecycle.isDisposed() || !isCurrent() || draft.revision !== revision) return false
      writeString(source, undefined, changesOf)
      parsed.refresh()
      draft.editError = null
      file.loaded(source)
      return true
    } finally {
      draft.loading = false
      publish()
    }
  }

  function writeSource(sourceValue: string | Changes, commitOptions: DocumentCommitOptions): void {
    const {
      addHistory = true,
      amend,
      deferParse,
      historyGroup,
      selections,
      transaction
    } = commitOptions
    if (historyGroup === undefined) history.close()
    const record = (changes: Changes) => {
      if (!addHistory || (amend && history.dirty && history.position > 0)) absorb(changes)
      else
        history.add(document.text, changes, {
          ...selections,
          group: historyGroup,
          transaction: transaction && joinTransaction(transaction)
        })
    }
    if (typeof sourceValue === 'string') writeString(sourceValue, record)
    else {
      record(sourceValue)
      write(draft.source.ending, () => document.apply(sourceValue))
    }
    if (!addHistory) history.close()
    if (!deferParse) parsed.refresh(typeof sourceValue === 'string' ? undefined : sourceValue)
    draft.editError = parsed.error
    if (deferParse) scheduleDeferredParse()
    publish()
  }

  function absorb(changes: Changes): void {
    history.absorb(document.text, changes)
  }

  function joinTransaction(transaction: ResourceTransaction): ResourceTransaction {
    transaction.members.add(resource)
    return transaction
  }

  function canStageSource(expectedRevision: number): boolean {
    return (
      !options.readonly?.() &&
      !lifecycle.isDisposed() &&
      (lifecycle.isOpen() || lifecycle.reserved) &&
      (!lifecycle.pendingMutation || lifecycle.reserved) &&
      !pendingParse &&
      draft.revision === expectedRevision
    )
  }

  // Workspace batches preflight every member, then stage all changes without awaiting.
  function stageSource(
    next: string | Changes,
    expectedRevision: number,
    transaction?: ResourceTransaction
  ): boolean {
    if (!canStageSource(expectedRevision)) return false
    file.cancelReloads()
    writeSource(next, { transaction, deferParse: true })
    return true
  }

  function publishSource(): Promise<void> {
    const { source } = draft
    const changed = file.isChanged()
    const version = draft.revision
    return enqueue(
      async () => {
        if (version === draft.revision) await emitOverlay(source, changed)
      },
      undefined,
      false,
      lifecycle.reserved
    ).then(flushParse, async cause => {
      await flushParse()
      throw cause
    })
  }

  /** Whether a text would break the file. An empty one is how a file without entries is left. */
  const isBroken = (source: string) =>
    !!source && isJsonDocumentPath(path) && !validJsonSource(readSource(source).normalized)

  async function commitInput(
    input: string | Changes,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    if (lifecycle.isDisposed() || options.readonly?.()) return false
    const deferred = commitOptions.deferParse === true
    if (!deferred && pendingParse) await flushParse()
    if (lifecycle.isDisposed()) return false
    const next = typeof input === 'string' ? input : orderedChanges(input)
    if (typeof next === 'string' && !deferred && !commitOptions.allowInvalid && isBroken(next)) {
      draft.editError = 'This file is not valid JSON.'
      publish()
      return false
    }
    if (lifecycle.isDisposed() || options.readonly?.() || commitOptions.isCurrent?.() === false)
      return false
    writeSource(next, commitOptions)
    await emitOverlay(draft.source, file.isChanged())
    return true
  }

  const reserveTransaction = () => lifecycle.reserve(flushParse)

  const nextTransaction = (direction: 'undo' | 'redo') =>
    (direction === 'undo' ? history.peekUndo() : history.peekRedo())?.transaction

  function canStageTransaction(
    transaction: ResourceTransaction,
    direction: 'undo' | 'redo'
  ): boolean {
    return nextTransaction(direction) === transaction && canStageSource(draft.revision)
  }

  function stageTransaction(transaction: ResourceTransaction, direction: 'undo' | 'redo'): void {
    const moved = canStageTransaction(transaction, direction) ? history.move(direction) : null
    if (!moved) throw new Error('Resource transaction staging invariant failed.')
    file.cancelReloads()
    draft.editError = null
    historyRestore = {
      revision: draft.revision,
      selection: moved.selection ?? singleSelection(moved.landing)
    }
    scheduleDeferredParse()
    publish()
  }

  function setEditError(message: string | null): void {
    if (!lifecycle.canAdmit()) return
    draft.editError = message
    publish()
  }

  function commit(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitInput(sourceValue, commitOptions), false, true)
  }

  const currentValue = () => parsed.forEdit()

  const edit: DocumentResource['edit'] = (collect, options = {}) => {
    if (lifecycle.canAdmit()) file.cancelReloads()
    const intent = sourceIntent
    return enqueue(
      async () => {
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        if (pendingParse) await flushParse()
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        const beforeRevision = draft.revision
        const isCurrent = () =>
          !lifecycle.isDisposed() &&
          sourceIntent === intent &&
          draft.revision === beforeRevision &&
          options.isCurrent?.() !== false
        const changes = await lifecycle.prepare(() => collect(document, currentValue))
        if (changes === null || !isCurrent()) return false
        if (typeof changes === 'string' ? changes === draft.source.toString() : !changes.length)
          return true
        return commitInput(changes, { ...options, isCurrent })
      },
      false,
      true
    )
  }

  function move(
    direction: 'undo' | 'redo',
    options?: Pick<DocumentCommitOptions, 'isCurrent'>
  ): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    file.cancelReloads()
    const transaction = nextTransaction(direction)
    return (transaction?.owner ?? transactionOwner).moveResource(
      resource,
      direction,
      options?.isCurrent
    )
  }
  function undo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean> {
    return move('undo', options)
  }
  function redo(options?: Pick<DocumentCommitOptions, 'isCurrent'>): Promise<boolean> {
    return move('redo', options)
  }

  function save(expected?: Pick<DocumentSnapshot, 'revision' | 'source'>): Promise<boolean> {
    return file.save(
      () =>
        !expected ||
        (draft.revision === expected.revision && draft.source.toString() === expected.source)
    )
  }

  const parsedPort = port('parsed')
  const resource = {
    kind: 'document' as const,
    read: followed,
    snapshot,
    previewSnapshot() {
      const { revision, source } = draft
      const { text } = source
      const sourceEdit =
        prefix === Infinity
          ? undefined
          : {
              base: previewVersion,
              from: prefix,
              to: previewLength - suffix,
              added: text.length - prefix - suffix
            }
      const { version } = document
      previewVersion = version
      previewLength = text.length
      prefix = suffix = Infinity
      return {
        revision,
        text,
        version,
        sourceEdit,
        get source() {
          return source.toString()
        }
      }
    },
    subscribeEdits(listener: () => void): () => void {
      if (lifecycle.isDisposed()) return () => {}
      editListeners.add(listener)
      return () => {
        editListeners.delete(listener)
      }
    },
    identity: options.identity,
    revision: port('revision'),
    get path() {
      return path
    },
    get sourcePaths() {
      return path ? [path] : []
    },
    remapPath(from: string, to: string) {
      const suffix = documentPathSuffix(path, from)
      if (suffix !== null) path = `${to}${suffix}`
    },
    value: parsedPort,
    loading: port('loading'),
    error: port('error'),
    dirty: port('dirty'),
    history,
    document,
    source: resourcePort(() => versionRead().toString()),
    parsed: parsedPort,
    sourceError: port('sourceError'),
    editError: port('editError'),
    sourceConflict: port('sourceConflict'),
    externalSourceText: port('externalSourceText'),
    missing: port('missing'),
    saving: port('saving'),
    flush: lifecycle.flush,
    flushEdits: lifecycle.flushEdits,
    readJson,
    hasPendingWork: lifecycle.hasPendingWork,
    hasPendingEdits: () => lifecycle.pendingEdits > 0,
    hasUnsavedChangesNow: () => lifecycle.pendingEdits > 0 || file.isUnsaved(),
    load: (source: string) => enqueueSource(() => replaceDraft(source)),
    setEditError,
    observeExternalSource: file.observeExternal,
    applyExternal: file.applyExternal,
    resolveConflict: file.resolveConflict,
    commit,
    edit,
    createTransaction: (scope?: object) => transactionOwner.create(scope),
    setTransactionOwner: (owner: ResourceTransactions) => {
      transactionOwner = owner
    },
    transactionEntries: (direction: 'undo' | 'redo') => history.transactionEntries(direction),
    reserveTransaction,
    canStageTransaction,
    stageTransaction,
    canStageSource,
    stageSource,
    publishSource,
    historyRestore: () =>
      historyRestore?.revision === draft.revision
        ? { selection: historyRestore.selection, byEditor: historyRestore.byEditor }
        : undefined,
    undo,
    redo,
    save,
    revert: () => file.reload(),
    async discard() {
      await file.reload(new Set())
      return !file.isUnsaved()
    },
    markClean: (source: string | null = draft.source.toString()) => file.markClean(source),
    observedDisk: () => file.disk ?? null,
    diskBaseline: () => file.disk,
    isExpected: file.isExpected,
    restoreDraft: file.restoreDraft,
    holdSaves: lifecycle.holdSaves,
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }

  onCleanup(lifecycle.dispose)

  if (options.initialRead) {
    const finishRead = (error = draft.editError) => {
      if (lifecycle.isDisposed()) return
      draft.loading = false
      showError(error)
    }
    const controller = new AbortController()
    const initialSourceRead = createMemo(() => {
      onCleanup(() => controller.abort())
      return options.initialRead!(controller.signal)
    })
    // Apply the loaded text through the document queue, so that it can't overwrite an edit made
    // while loading.
    initialReadTail = runWithOwner(owner, () =>
      until(() => ({ source: initialSourceRead() }), { signal: controller.signal })
    )
      .then(async ({ source }) => {
        if (typeof source === 'string') await file.applyExternal(source)
        else if (source === null) await enqueue(async () => file.missing(), undefined)
        finishRead()
      })
      .catch(cause => {
        if (!controller.signal.aborted)
          finishRead(cause instanceof Error ? cause.message : String(cause))
      })
      .finally(() => {
        initialReadTail = null
      })
  }

  const initialSource = options.initialSource
  if (initialSource !== undefined) {
    const startsDirty = options.initialDirty === true
    if (startsDirty) {
      const { text } = document
      const before = text.create(readSource(options.initialDisk ?? '').normalized)
      history.add(before, [{ from: 0, to: before.length, insert: text }], {})
    }
    void enqueueSource(async () => {
      // Whoever opens the file attaches its reader first.
      await Promise.resolve()
      if (draft.revision) return false
      // The text is there already, but views take revision 0 for a file that isn't loaded.
      writeString(initialSource)
      parsed.refresh()
      publish()
      return true
    })
  }

  return resource
}
