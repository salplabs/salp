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
  until,
  untrack
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import { DocumentHistory } from '../editor/documentHistory'
import { readSource, SourceText } from '../editor/sourceText'
import { ParsedValue, validJsonSource } from './parsedValue'
import { DiskState } from './diskState'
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
  const disk = new DiskState(
    options.initialDisk === undefined ? options.initialSource : options.initialDisk
  )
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
    loading: !!options.initialRead,
    saving: false,
    recovered: false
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
      sourceConflict: disk.conflict !== null,
      externalSourceText: disk.conflict?.external ?? null,
      missing: disk.baseline === null && !dirty,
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
  function isDirtyNow(): boolean {
    // Undo can return to the saved position after the file on disk has changed, so compare with the
    // disk too.
    return untrack(
      () => draft.recovered || lifecycle.failed || history.dirty || !disk.matchesDisk(draft.source)
    )
  }
  function snapshot(): Publication {
    return createSnapshot(isDirtyNow())
  }
  let publishTimer: ReturnType<typeof setTimeout> | undefined
  function publish(): void {
    clearTimeout(publishTimer)
    publishTimer = undefined
    const next = createSnapshot(isDirtyNow(), true)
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
    reloadIntent++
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
  let reloadIntent = 0
  let transactionOwner = new ResourceTransactions()

  const editListeners = new Set<() => void>()
  const lifecycle = createResourceLifecycle({
    readonly: options.readonly,
    setError: message => {
      draft.editError = message
      publish()
    },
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
  const enqueue = lifecycle.enqueue
  const enqueueSource = <R>(operation: () => Promise<R>, rejected = false as R, edit = false) => {
    if (lifecycle.canAdmit()) {
      sourceIntent++
      reloadIntent++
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
        await emitOverlay(draft.source, isDirtyNow()).catch(() => undefined)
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

  async function loadAndPublishClean(
    sourceValue: string,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (!(await loadUnqueued(sourceValue, true, isCurrent))) return false
    await emitOverlay(sourceValue, false)
    return true
  }

  async function loadUnqueued(
    sourceValue: string,
    resetHistory = false,
    isCurrent: () => boolean = () => true,
    changesOf?: ChangesOf
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    const { revision } = draft
    if (pendingParse) await flushParse()
    if (lifecycle.isDisposed() || !isCurrent() || draft.revision !== revision) return false
    writeString(sourceValue, resetHistory ? undefined : absorb, changesOf)
    parsed.refresh()
    // An external replacement becomes the new disk baseline even if its JSON is invalid.
    finishReplaceDraft(resetHistory ? sourceValue : undefined)
    return resetHistory || parsed.error === null
  }

  function finishReplaceDraft(baseline?: string | null): void {
    draft.editError = null
    disk.conflict = null
    history.close()
    if (baseline !== undefined) {
      draft.recovered = false
      history.reset()
      disk.observe(baseline)
    }
    publish()
  }

  async function applyExternalUnqueued(
    sourceValue: string,
    isCurrent: () => boolean
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    if (lifecycle.isDisposed() || !isCurrent()) return 'ignored'
    const decision = disk.external(sourceValue, draft.source, isDirtyNow)
    if (decision === 'conflict') publish()
    // The file holds this text already. A running save could still replace it with an older one.
    if (decision === 'ignored' && isDirtyNow() && !lifecycle.pendingSave) {
      markClean(sourceValue)
      await emitOverlay(sourceValue, false)
    }
    if (decision !== 'apply') return decision
    const { revision } = draft
    // Apply only the changed lines, so that selections in other parts of the file are kept.
    const changesOf = document.text.length ? await loadLineChanges() : undefined
    if (lifecycle.isDisposed() || !isCurrent()) return 'ignored'
    if (draft.revision !== revision) return applyExternalUnqueued(sourceValue, isCurrent)
    if (await loadUnqueued(sourceValue, true, isCurrent, changesOf)) return 'applied'
    // Typing got in the way of the new version, so now the two are in conflict.
    if (!lifecycle.isDisposed() && draft.revision !== revision && isDirtyNow())
      return applyExternalUnqueued(sourceValue, isCurrent)
    return 'ignored'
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
    reloadIntent++
    writeSource(next, { transaction, deferParse: true })
    return true
  }

  function publishSource(): Promise<void> {
    const { source } = draft
    const changed = isDirtyNow()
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
    await emitOverlay(draft.source, isDirtyNow())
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
    reloadIntent++
    draft.editError = null
    historyRestore = {
      revision: draft.revision,
      selection: moved.selection ?? singleSelection(moved.landing)
    }
    scheduleDeferredParse()
    publish()
  }

  async function withLoading<R>(operation: () => Promise<R>): Promise<R> {
    draft.loading = true
    publish()
    try {
      return await operation()
    } finally {
      draft.loading = false
      publish()
    }
  }

  function markClean(source: string | null = draft.source.toString()) {
    draft.recovered = false
    lifecycle.failed = false
    history.close()
    history.markClean()
    disk.observe(source)
    publish()
  }

  function setEditError(message: string | null): void {
    if (!lifecycle.canAdmit()) return
    draft.editError = message
    publish()
  }

  function observeExternalSource(source: string | null, expectedRevision?: number): boolean {
    if (
      !lifecycle.canAdmit() ||
      !disk.conflict ||
      (expectedRevision !== undefined && draft.revision !== expectedRevision)
    )
      return false
    disk.conflict.external = source
    publish()
    return true
  }

  function load(sourceValue: string, resetHistory = false): Promise<boolean> {
    return enqueueSource(() => withLoading(() => loadUnqueued(sourceValue, resetHistory)))
  }

  function applyExternal(
    sourceValue: string,
    isCurrent: () => boolean = () => true
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    return enqueue(
      () => withLoading(() => applyExternalUnqueued(sourceValue, isCurrent)),
      'ignored' as const
    )
  }

  function resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean> {
    const conflict = disk.conflict
    if (!conflict || !lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const isCurrent = () =>
      !lifecycle.isDisposed() &&
      disk.conflict === conflict &&
      reloadIntent === intent &&
      (expectedRevision === undefined || draft.revision === expectedRevision)
    const savePending = lifecycle.pendingSave
    const resolve = () =>
      enqueue(async () => {
        if (!isCurrent()) return false
        if (useExternal && savePending) {
          if (!options.revert) return false
          const current = await options.revert()
          if (typeof current !== 'string' || !isCurrent()) return false
          conflict.external = current
          publish()
        }
        if (useExternal && conflict.external !== null)
          return loadAndPublishClean(conflict.external, isCurrent)
        if (useExternal) disk.conflict = null
        else disk.keepDraft()
        publish()
        return true
      }, false)
    return useExternal ? lifecycle.enqueueSave(resolve, false) : resolve()
  }

  function commit(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitInput(sourceValue, commitOptions), false, true)
  }

  const currentValue = () => parsed.forEdit()

  const edit: DocumentResource['edit'] = (collect, options = {}) => {
    if (lifecycle.canAdmit()) reloadIntent++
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
    reloadIntent++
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

  /** The only place where a save changes the document. */
  async function saveUnqueued(): Promise<boolean> {
    if (!lifecycle.isOpen() || options.readonly?.()) return false
    if (disk.conflict || !isDirtyNow() || !options.save) return false
    const { revision } = draft
    const text = draft.source.toString()
    const markSaved = history.startSave()
    draft.saving = true
    publish()
    try {
      const result = await options.save(text)
      if (lifecycle.isDisposed()) return false
      // At once, because a file watcher can report the new text right away.
      if (result.kind === 'written') disk.observe(text)
      else disk.report(result.disk)
      publish()
      if (result.kind === 'conflict') return false
      await result.published
      if (!lifecycle.isOpen() || disk.conflict) return false
      draft.recovered = false
      markSaved()
      // What was typed meanwhile is still unsaved.
      if (draft.revision !== revision) return false
      markClean(text)
      return true
    } finally {
      draft.saving = false
      if (!lifecycle.isDisposed()) publish()
    }
  }

  /** There is nothing to go back to. The next save can still create the file. */
  async function clearMissing(): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    writeString('')
    parsed.refresh()
    finishReplaceDraft(null)
    await emitOverlay('', false)
    return true
  }

  /** The first read has failed, or is still to come. */
  const isUnread = () => disk.observed === null && draft.revision === 0

  async function revertUnqueued(isCurrent: () => boolean, isDiscarded: boolean): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen() || !options.revert) return false
    const source = await options.revert()
    if (source === undefined || !isCurrent()) return false
    if (source === null) {
      // The draft of a file that was deleted since is all that is left of it.
      if (disk.observed !== null && !isDiscarded) return false
      if (!isUnread()) return clearMissing()
      disk.observe(null)
      draft.editError = null
      publish()
      return true
    }
    // Nothing was announced yet that the project would have to take back.
    if (isUnread()) return loadUnqueued(source, true, isCurrent)
    return loadAndPublishClean(source, isCurrent)
  }

  function save(expected?: Pick<DocumentSnapshot, 'revision' | 'source'>): Promise<boolean> {
    return lifecycle.enqueueSave(async () => {
      await lifecycle.flushMutations()
      if (
        expected &&
        (draft.revision !== expected.revision || draft.source.toString() !== expected.source)
      )
        return false
      return saveUnqueued()
    }, false)
  }

  function readAgain(isDiscarded: boolean): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const isCurrent = () => reloadIntent === intent
    const read = () =>
      enqueue(
        () => (isCurrent() ? revertUnqueued(isCurrent, isDiscarded) : Promise.resolve(false)),
        false
      )
    // A read-only file can be read again, too. The queue of the saves would refuse it.
    return isUnread() ? read() : lifecycle.enqueueSave(read, false)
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
    hasUnsavedChangesNow: () => lifecycle.pendingEdits > 0 || isDirtyNow(),
    load,
    setEditError,
    observeExternalSource,
    applyExternal,
    resolveConflict,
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
    revert: () => readAgain(false),
    async discard() {
      await readAgain(true)
      return !isDirtyNow()
    },
    markClean,
    observedDisk: () => disk.observed,
    diskBaseline: () => disk.baseline,
    restoreDraft: (
      draftSource: string,
      baseline: string | null | undefined,
      external: string | null | undefined
    ) =>
      enqueueSource(
        async () => {
          if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
          await loadUnqueued(baseline ?? '', true)
          if (lifecycle.isDisposed()) return false
          draft.recovered = true
          if (!(await commitInput(draftSource, { allowInvalid: true })) || lifecycle.isDisposed())
            return false
          disk.recover(baseline, external)
          publish()
          return draft.source.toString() === draftSource
        },
        false,
        true
      ),
    holdSaves: lifecycle.holdSaves,
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }

  onCleanup(lifecycle.dispose)

  if (options.initialRead) {
    const finishRead = async () => {
      if (lifecycle.isDisposed()) return
      draft.loading = false
      publish()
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
        // A draft can have been restored meanwhile that was made from this version.
        const isNew = () => source !== disk.baseline || !isDirtyNow()
        if (typeof source === 'string') await applyExternal(source, isNew)
        else
          await enqueue(async () => {
            if (source === null) {
              if (disk.baseline === undefined) disk.observe(null)
              // The file was deleted after the draft was made.
              else if (draft.recovered) disk.recover(disk.baseline, null)
            }
            await finishRead()
          }, undefined)
      })
      .catch(cause =>
        enqueue(async () => {
          if (!lifecycle.isDisposed() && !controller.signal.aborted) {
            draft.editError = cause instanceof Error ? cause.message : String(cause)
            await finishRead()
          }
        }, undefined)
      )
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
    void enqueueSource(() =>
      withLoading(async () => {
        const { revision } = draft
        // Whoever opens the file attaches its reader first.
        await Promise.resolve()
        return loadUnqueued(initialSource, !startsDirty, () => draft.revision === revision)
      })
    )
  }

  return resource
}
