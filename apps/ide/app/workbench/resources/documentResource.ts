import { ResourceTransactions, type ResourceTransaction } from '@salpland/ide-core/workspace'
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
import { CompactStringHistory } from '../editor/compactStringHistory'
import type {
  DocumentCommitOptions,
  DocumentTransformOptions,
  DocumentResource,
  DocumentResourceOptions,
  ProjectDocumentResourceOptions,
  DocumentSnapshot
} from './editorResourceTypes'
import { createResourceLifecycle } from './resourceLifecycle'
import { isReadonlyResourcePath } from './resourceAccess'

/** Shared project-backed document adapter used by files and feature sessions. */
export function createProjectDocumentResource<T>(
  options: ProjectDocumentResourceOptions<T>
): DocumentResource<T> {
  const services = options.services
  const resource = createDocumentResource({
    identity: options.identity,
    readonly: () => options.readonly?.() || isReadonlyResourcePath(options.path()),
    sourcePath: options.path,
    parse: options.parse,
    initialSource: options.initialSource,
    initialDirty: options.initialDirty,
    initialRead: options.load,
    optional: options.optional,
    onOverlay: ({ source, dirty }, isCurrent) => {
      if (isCurrent && !isCurrent()) return
      return services?.publishOverlay?.(options.path(), source, dirty)
    },
    save: async () => {
      const save = services?.saveText
      if (!save) throw new Error(`Text persistence is not available for ${options.path()}.`)
      if ((await save(options.path(), resource.snapshot().source)) === false) {
        throw new Error(`Could not save ${options.path()}.`)
      }
    },
    revert:
      options.revert ??
      (services ? async () => services.readExternalText?.(options.path()) : undefined)
  })
  return resource
}

/**
 * The authoritative editable source resource. Parsing, conflict handling,
 * history, overlays, and persistence all live behind this one contract.
 */
export function createDocumentResource<T>(
  options: DocumentResourceOptions<T>
): DocumentResource<T> {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => createOwnedDocumentResource(options, lifetime.dispose))
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedDocumentResource<T>(
  options: DocumentResourceOptions<T>,
  disposeOwner: () => void
): DocumentResource<T> {
  const owner = getOwner()!
  const sourcePath = options.sourcePath
  // Commands own this plain draft. Only immutable publications enter Solid's graph.
  const draft = {
    source: options.initialSource ?? '',
    parsed: null as T | null,
    revision: 0,
    sourceError: null as string | null,
    editError: null as string | null,
    sourceConflict: false,
    externalSourceText: null as string | null,
    loading: false,
    recovered: false,
    historyRevision: 0
  }
  const [publication, setPublication] = createSignal<
    DocumentSnapshot<T> & { historyRevision: number }
  >({
    ...draft,
    dirty: options.initialDirty === true,
    error: null
  })
  const history = new CompactStringHistory({
    limit: options.historyLimit ?? 100,
    track: () => {
      publication()
    },
    changed: version => {
      draft.historyRevision = version
      publish()
    }
  })
  /** Last disk contents observed by load/save/external apply; used for save conflict checks. */
  let observedDiskSource: string | null = options.initialSource ?? null
  function snapshot(): DocumentSnapshot<T> & { historyRevision: number } {
    return untrack(() => ({
      ...draft,
      // Undo can return to the saved position after the file on disk has changed.
      dirty:
        draft.recovered ||
        lifecycle.failed ||
        history.dirty ||
        (observedDiskSource !== null && observedDiskSource !== draft.source),
      error: draft.sourceError ?? draft.editError
    }))
  }
  function publish(): void {
    const next = snapshot()
    // A command publishes into the graph; it never flushes the graph to read its own writes.
    runWithOwner(null, () => setPublication(next))
  }
  const dirtyRead = createMemo(() => publication().dirty)
  const errorRead = createMemo(() => publication().error)
  function port<K extends keyof typeof draft>(key: K) {
    const readField = createMemo(() => publication()[key])
    return {
      get value() {
        return readField()
      }
    }
  }
  type ParseRequest = {
    source: string
    controller: AbortController
    waiter: AbortController
    cancel(): void
  }
  type ParseAnswer = { request: ParseRequest; value: T }
  const [parseRequest, setParseRequest] = createSignal<ParseRequest | null>(null)
  let activeParse: ParseRequest | null = null
  const parseRead = createMemo<ParseAnswer | null>(() => {
    const request = parseRequest()
    if (!request) return null
    onCleanup(() => request.controller.abort())
    return options
      .parse(request.source, request.controller.signal)
      .then(value => ({ request, value }))
  })
  let lastHistoryGroup: string | null = null
  /** Latest undo/redo result, so the active view can restore its selection. */
  let historyRestore: { revision: number; selection?: unknown } | null = null
  let deferredParseTimer: ReturnType<typeof setTimeout> | null = null
  let deferredParseSource: string | null = null
  let deferredParseTail: Promise<void> | null = null
  let resolveDeferredParse: (() => void) | null = null
  let deferredParseActive = 0
  let runDeferredParse: (() => Promise<void>) | null = null
  let initialReadTail: Promise<void> | null = null
  let sourceIntent = 0
  let reloadIntent = 0
  let conflictGeneration = 0
  let transactionOwner = new ResourceTransactions()

  const editListeners = new Set<() => void>()
  const lifecycle = createResourceLifecycle({
    readonly: options.readonly,
    revision: () => draft.revision,
    setError: message => {
      draft.editError = message
      publish()
    },
    onStateChange: () => publish(),
    onEditAdmission: () => {
      for (const listener of [...editListeners]) listener()
    },
    pending: () => deferredParseTail ?? initialReadTail,
    flushPending: flushParse,
    dispose() {
      activeParse?.cancel()
      editListeners.clear()
      draft.loading = false
      if (deferredParseTimer) clearTimeout(deferredParseTimer)
      deferredParseTimer = null
      resolveDeferredParse?.()
      resolveDeferredParse = null
      deferredParseTail = null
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

  async function parseSource(
    sourceValue: string
  ): Promise<{ ok: true; value: T } | { ok: false; error: string; aborted?: boolean }> {
    const controller = new AbortController()
    const waiter = new AbortController()
    const request: ParseRequest = {
      source: sourceValue,
      controller,
      waiter,
      cancel: () => {
        controller.abort()
        waiter.abort()
      }
    }
    activeParse?.cancel()
    activeParse = request
    runWithOwner(null, () => setParseRequest(request))
    try {
      // Native acknowledgement correlates the settled graph answer with this
      // admitted request. Abort disposes its waiter even if transport ignores it.
      const result = await runWithOwner(owner, () =>
        until(
          () => {
            if (parseRequest() !== request) return undefined
            const parsed = parseRead()
            return parsed?.request === request ? parsed : undefined
          },
          { signal: waiter.signal }
        )
      )
      return { ok: true, value: result.value }
    } catch (cause) {
      return {
        ok: false,
        error: cause instanceof Error ? cause.message : String(cause),
        aborted: waiter.signal.aborted && cause === waiter.signal.reason
      }
    } finally {
      if (activeParse === request) activeParse = null
    }
  }

  function scheduleDeferredParse(sourceValue: string): void {
    deferredParseSource = sourceValue
    if (!deferredParseTail) {
      deferredParseTail = new Promise<void>(resolve => {
        resolveDeferredParse = resolve
      })
    }
    if (deferredParseTimer) clearTimeout(deferredParseTimer)
    runDeferredParse = async () => {
      deferredParseTimer = null
      const pendingSource = deferredParseSource
      deferredParseSource = null
      deferredParseActive++
      try {
        if (pendingSource !== null && !lifecycle.isDisposed()) {
          const result = await parseSource(pendingSource)
          if (
            !lifecycle.isDisposed() &&
            draft.source === pendingSource &&
            (result.ok || !result.aborted)
          ) {
            if (result.ok) {
              draft.parsed = result.value
              draft.sourceError = null
              if (!lifecycle.failed) draft.editError = null
            } else {
              draft.sourceError = result.error
              draft.editError = result.error
            }
            publish()
          }
        }
      } finally {
        deferredParseActive--
        // A newer commit may have scheduled another debounce timer while this
        // parse was running. Keep the shared flush promise alive until that
        // newest source has also been parsed.
        if (!deferredParseActive && !deferredParseTimer && deferredParseSource === null) {
          const resolve = resolveDeferredParse
          resolveDeferredParse = null
          deferredParseTail = null
          resolve?.()
        }
      }
    }
    deferredParseTimer = setTimeout(() => {
      const run = runDeferredParse
      runDeferredParse = null
      void run?.()
    }, 50)
  }

  async function emitOverlay(sourceValue: string, dirtyValue: boolean): Promise<void> {
    await lifecycle.publish(isCurrent =>
      options.onOverlay?.({ source: sourceValue, dirty: dirtyValue }, isCurrent)
    )
  }

  async function loadAndPublishClean(
    sourceValue: string,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (!(await loadNow(sourceValue, true, isCurrent))) return false
    await emitOverlay(sourceValue, false)
    return true
  }

  async function loadNow(
    sourceValue: string,
    resetHistory = false,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    // A previously accepted text debounce must not supersede this strict read
    // when its timer fires. Drain that source before starting the next query.
    if (deferredParseTail) await flushParse()
    if (lifecycle.isDisposed()) return false
    const result = await parseSource(sourceValue)
    if (lifecycle.isDisposed() || !isCurrent()) return false
    if (!result.ok) {
      if (result.aborted) return false
      // An external file is still the disk baseline while its JSON is incomplete.
      if (resetHistory) observedDiskSource = sourceValue
      draft.source = sourceValue
      draft.revision++
      draft.sourceError = result.error
      publish()
      return false
    }

    replaceDraft(sourceValue, result.value, resetHistory ? sourceValue : undefined)
    return true
  }

  /**
   * Replace the draft with a parsed source. Passing `baseline` also resets
   * history and records it as the observed disk text (`null` = never on disk).
   */
  function replaceDraft(sourceValue: string, parsed: T | null, baseline?: string | null): void {
    draft.source = sourceValue
    draft.parsed = parsed
    draft.revision++
    draft.sourceError = null
    draft.editError = null
    draft.sourceConflict = false
    draft.externalSourceText = null
    lastHistoryGroup = null
    if (baseline !== undefined) {
      draft.recovered = false
      history.reset()
      transactionOwner.changed()
      history.markClean()
      observedDiskSource = baseline
    }
    publish()
  }

  function observeWrite(source: string) {
    if (lifecycle.isDisposed()) return
    observedDiskSource = source
    publish()
  }

  async function applyExternalNow(
    sourceValue: string
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    if (lifecycle.isDisposed()) return 'ignored'
    if (sourceValue === draft.source) {
      // A queued decision belongs to this conflict, not a future one.
      if (draft.sourceConflict) conflictGeneration++
      draft.sourceConflict = false
      draft.externalSourceText = null
      observedDiskSource = sourceValue
      return 'ignored'
    }
    if (snapshot().dirty) {
      draft.sourceConflict = true
      draft.externalSourceText = sourceValue
      publish()
      return 'conflict'
    }
    return (await loadNow(sourceValue, true)) ? 'applied' : 'ignored'
  }

  async function resolveConflictNow(
    useExternal: boolean,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    const external = draft.externalSourceText
    if (useExternal && external !== null) return loadAndPublishClean(external, isCurrent)
    if (!useExternal) observedDiskSource = external
    draft.sourceConflict = false
    draft.externalSourceText = null
    publish()
    return true
  }

  function writeSource(
    sourceValue: string,
    commitOptions: DocumentCommitOptions,
    result: { ok: true; value: T | null } | { ok: false; error: string },
    deferred: boolean
  ): void {
    const previousSource = draft.source
    draft.source = sourceValue
    draft.revision++
    if (result.ok && !deferred) draft.parsed = result.value
    draft.sourceError = result.ok ? null : result.error
    draft.editError = result.ok ? null : result.error
    if (commitOptions.addHistory !== false && sourceValue !== previousSource) {
      const edit = commitOptions.edit
      const selections = commitOptions.selections
      const merged = commitOptions.amend
        ? history.amend(previousSource, sourceValue)
        : commitOptions.historyGroup !== undefined &&
          commitOptions.historyGroup === lastHistoryGroup &&
          (edit
            ? history.mergeLastEdit(previousSource, { ...edit, ...selections })
            : history.mergeLast({ before: previousSource, after: sourceValue, ...selections }))
      if (!merged) {
        const transaction = commitOptions.transaction ?? transactionOwner.create()
        transaction.members.add(resource)
        if (edit) history.pushEdit(previousSource, { ...edit, ...selections, transaction })
        else
          history.push({ before: previousSource, after: sourceValue, ...selections, transaction })
      }
      lastHistoryGroup = commitOptions.historyGroup ?? null
    } else {
      lastHistoryGroup = null
    }
    transactionOwner.changed()
    if (deferred) scheduleDeferredParse(sourceValue)
    publish()
  }

  function canStageSource(
    expectedRevision: number,
    next: string,
    direction?: 'undo' | 'redo'
  ): boolean {
    if (options.readonly?.()) return false
    if (
      lifecycle.isDisposed() ||
      (!lifecycle.isOpen() && !lifecycle.reserved) ||
      (lifecycle.pendingMutation && !lifecycle.reserved) ||
      deferredParseTail ||
      draft.revision !== expectedRevision
    )
      return false
    if (direction === 'undo') return history.peekUndo()?.before === next
    if (direction === 'redo') return history.peekRedo()?.after === next
    return true
  }

  // Workspace batches preflight every member, then stage all changes without awaiting.
  function stageSource(
    next: string,
    expectedRevision: number,
    direction?: 'undo' | 'redo',
    transaction?: ResourceTransaction
  ): boolean {
    if (!canStageSource(expectedRevision, next, direction)) return false
    reloadIntent++
    const moved = direction ? history[direction]() : undefined
    writeSource(
      next,
      { deferParse: true, addHistory: !direction, transaction },
      { ok: true, value: draft.parsed },
      true
    )
    if (moved)
      historyRestore = {
        revision: draft.revision,
        selection: direction === 'undo' ? moved.selectionBefore : moved.selectionAfter
      }
    return true
  }

  function publishSource(): Promise<void> {
    const sourceValue = draft.source
    const changed = snapshot().dirty
    const version = draft.revision
    return enqueue(
      async () => {
        if (version === draft.revision) await emitOverlay(sourceValue, changed)
      },
      undefined,
      false,
      lifecycle.reserved
    ).then(flushParse, async cause => {
      await flushParse()
      throw cause
    })
  }

  async function commitNow(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {},
    allowInvalid = false
  ): Promise<boolean> {
    if (lifecycle.isDisposed() || options.readonly?.()) return false
    const deferred = commitOptions.deferParse === true
    if (!deferred && deferredParseTail) await flushParse()
    if (lifecycle.isDisposed()) return false
    const result = deferred
      ? { ok: true as const, value: draft.parsed as T }
      : await parseSource(sourceValue)
    if (lifecycle.isDisposed() || (!result.ok && result.aborted)) return false
    if (!result.ok && !allowInvalid) {
      draft.editError = result.error
      publish()
      return false
    }
    if (options.readonly?.() || (commitOptions.isCurrent && !commitOptions.isCurrent()))
      return false

    writeSource(sourceValue, commitOptions, result, deferred)
    await emitOverlay(sourceValue, snapshot().dirty)
    return true
  }

  const reserveTransaction = () => lifecycle.reserve(flushParse)

  function canStageTransaction(
    transaction: ResourceTransaction,
    direction: 'undo' | 'redo'
  ): boolean {
    const item = direction === 'undo' ? history.peekUndo() : history.peekRedo()
    return (
      item?.transaction === transaction &&
      canStageSource(draft.revision, direction === 'undo' ? item.before : item.after, direction)
    )
  }

  function stageTransaction(transaction: ResourceTransaction, direction: 'undo' | 'redo'): void {
    const item = direction === 'undo' ? history.peekUndo() : history.peekRedo()
    if (
      !item ||
      item.transaction !== transaction ||
      !stageSource(direction === 'undo' ? item.before : item.after, draft.revision, direction)
    ) {
      throw new Error('Resource transaction staging invariant failed.')
    }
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

  function markClean(disk: string | null = draft.source) {
    draft.recovered = false
    lifecycle.failed = false
    history.markClean()
    lastHistoryGroup = null
    observedDiskSource = disk
    publish()
  }

  /** Disk contents last observed by load/save/external apply. */
  function observedDisk(): string | null {
    return observedDiskSource
  }

  function diskBaseline(): string | null | undefined {
    if (observedDiskSource !== null) return observedDiskSource
    // Revert treats an optional file without a disk version as absent, too.
    return options.optional ? null : undefined
  }

  /**
   * Compare live disk text to the last observed version. Marks a conflict when
   * they diverge. With no prior version, an existing file is also a conflict;
   * the writer separately permits a confirmed absent file on its first save.
   * Not a filesystem CAS — TOCTOU remains between check and write.
   */
  function detectDiskConflict(diskSource: string): boolean {
    if (diskSource === observedDiskSource) return false
    if (diskSource === draft.source && !snapshot().dirty) {
      observedDiskSource = diskSource
      return false
    }
    draft.sourceConflict = true
    draft.externalSourceText = diskSource
    publish()
    return true
  }

  function setEditError(message: string | null): void {
    if (!lifecycle.canAdmit()) return
    draft.editError = message
    publish()
  }

  function observeExternalSource(source: string | null, expectedRevision?: number): boolean {
    if (
      !lifecycle.canAdmit() ||
      !draft.sourceConflict ||
      (expectedRevision !== undefined && draft.revision !== expectedRevision)
    )
      return false
    draft.externalSourceText = source
    publish()
    return true
  }

  function load(sourceValue: string, resetHistory = false): Promise<boolean> {
    return enqueueSource(() => withLoading(() => loadNow(sourceValue, resetHistory)))
  }

  function applyExternal(sourceValue: string): Promise<'applied' | 'conflict' | 'ignored'> {
    return enqueue(() => withLoading(() => applyExternalNow(sourceValue)), 'ignored' as const)
  }

  function resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean> {
    if (!draft.sourceConflict || !lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const conflict = conflictGeneration
    const isCurrent = () =>
      conflictGeneration === conflict &&
      reloadIntent === intent &&
      (expectedRevision === undefined || draft.revision === expectedRevision)
    const savePending = lifecycle.pendingSave
    const resolve = () =>
      enqueue(async () => {
        if (!isCurrent() || !draft.sourceConflict) return false
        if (useExternal && savePending) {
          if (!options.revert) return false
          const current = await options.revert()
          if (current === undefined || !isCurrent()) return false
          draft.externalSourceText = current
          publish()
        }
        return resolveConflictNow(useExternal, isCurrent)
      }, false)
    return useExternal ? lifecycle.enqueueSave(resolve, false) : resolve()
  }

  function commit(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitNow(sourceValue, commitOptions), false, true)
  }

  function commitSource(
    sourceValue: string,
    commitOptions: DocumentCommitOptions = {}
  ): Promise<boolean> {
    return enqueueSource(() => commitNow(sourceValue, commitOptions, true), false, true)
  }

  function transform(
    update: (source: string, parsed: T | null) => string | null | Promise<string | null>,
    options: DocumentTransformOptions = {}
  ): Promise<boolean> {
    if (lifecycle.canAdmit()) reloadIntent++
    const intent = sourceIntent
    return enqueue(
      async () => {
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        // Text editors may defer parsing. A structured edit must see the value
        // belonging to its source, never the previous text editor projection.
        if (deferredParseTail) await flushParse()
        if (lifecycle.isDisposed() || sourceIntent !== intent || options.isCurrent?.() === false)
          return false
        const before = draft.source
        const beforeRevision = draft.revision
        const isCurrent = () =>
          !lifecycle.isDisposed() &&
          sourceIntent === intent &&
          draft.revision === beforeRevision &&
          draft.source === before &&
          options.isCurrent?.() !== false
        const next = await lifecycle.prepare(() =>
          update(before, draft.sourceError ? null : draft.parsed)
        )
        if (next === null || !isCurrent()) return false
        if (next === before) return true
        return commitNow(next, { ...options, isCurrent }, options.allowInvalid === true)
      },
      false,
      true
    )
  }

  async function flushParse(): Promise<void> {
    while (deferredParseTail) {
      if (deferredParseTimer && runDeferredParse) {
        clearTimeout(deferredParseTimer)
        const run = runDeferredParse
        runDeferredParse = null
        await run()
      }
      if (deferredParseTail) await deferredParseTail
    }
  }

  function move(
    direction: 'undo' | 'redo',
    options?: Pick<DocumentCommitOptions, 'isCurrent'>
  ): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    reloadIntent++
    const transaction = (direction === 'undo' ? history.peekUndo() : history.peekRedo())
      ?.transaction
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

  async function saveNow(): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
    if (draft.sourceConflict || !snapshot().dirty || !options.save) return false
    const savedSource = draft.source
    return lifecycle.save(async isCurrent => {
      await options.save!()
      if (!isCurrent()) observeWrite(savedSource)
    }, markClean)
  }

  /**
   * Drop drafts for an optional file that was never on disk. Keeps
   * `observedDisk` null so the next save is still allowed to create it.
   */
  async function clearAbsentDocument(isCurrent: () => boolean): Promise<boolean> {
    if (lifecycle.isDisposed() || !isCurrent()) return false
    replaceDraft('', null, null)
    await emitOverlay('', false)
    return true
  }

  async function revertNow(isCurrent: () => boolean): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen() || !options.revert) return false
    const source = await options.revert()
    if (!isCurrent()) return false
    if (source === undefined) {
      // Only an optional file may read as absent. Clear drafts when it was never
      // observed; a previously loaded file that vanished is a failed revert.
      return options.optional && observedDiskSource === null
        ? clearAbsentDocument(isCurrent)
        : false
    }
    return loadAndPublishClean(source, isCurrent)
  }

  function save(): Promise<boolean> {
    return lifecycle.enqueueSave(async () => {
      await lifecycle.flushMutations()
      return saveNow()
    }, false)
  }

  function revert(): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    sourceIntent++
    const intent = ++reloadIntent
    const isCurrent = () => reloadIntent === intent
    return lifecycle.enqueueSave(
      () => enqueue(() => (isCurrent() ? revertNow(isCurrent) : Promise.resolve(false)), false),
      false
    )
  }

  const parsedPort = port('parsed')
  const resource = {
    kind: 'document' as const,
    read: publication,
    snapshot,
    subscribeEdits(listener: () => void): () => void {
      if (lifecycle.isDisposed()) return () => {}
      editListeners.add(listener)
      return () => {
        editListeners.delete(listener)
      }
    },
    identity: options.identity,
    revision: port('revision'),
    get sourcePaths() {
      const path = typeof sourcePath === 'function' ? sourcePath() : sourcePath
      return path ? [path] : []
    },
    value: parsedPort,
    loading: port('loading'),
    error: {
      get value() {
        return errorRead()
      }
    },
    dirty: {
      get value() {
        return dirtyRead()
      }
    },
    history,
    source: port('source'),
    parsed: parsedPort,
    sourceError: port('sourceError'),
    editError: port('editError'),
    sourceConflict: port('sourceConflict'),
    externalSourceText: port('externalSourceText'),
    flush: lifecycle.flush,
    flushEdits: lifecycle.flushEdits,
    hasPendingWork: lifecycle.hasPendingWork,
    hasPendingEdits: () => lifecycle.pendingEdits > 0,
    hasUnsavedChanges: () => lifecycle.pendingEdits > 0 || snapshot().dirty,
    load,
    setEditError,
    observeExternalSource,
    applyExternal,
    resolveConflict,
    commit,
    commitSource,
    transform,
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
        ? { selection: historyRestore.selection }
        : undefined,
    undo,
    redo,
    save,
    revert,
    markClean,
    observedDisk,
    observeWrite,
    diskBaseline,
    detectDiskConflict,
    restoreDraft: (
      draftSource: string,
      baseline: string | null | undefined,
      disk: string | null | undefined
    ) =>
      enqueueSource(
        async () => {
          if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
          await loadNow(baseline ?? '', true)
          if (lifecycle.isDisposed()) return false
          draft.recovered = true
          if (!(await commitNow(draftSource, {}, true)) || lifecycle.isDisposed()) return false
          observedDiskSource = baseline ?? null
          // A draft of a file that never existed, which still does not, has no
          // newer project version; an unreadable file or unknown baseline does.
          draft.sourceConflict = baseline === undefined || disk === undefined || baseline !== disk
          draft.externalSourceText = draft.sourceConflict ? (disk ?? null) : null
          publish()
          return draft.source === draftSource
        },
        false,
        true
      ),
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }

  onCleanup(lifecycle.dispose)

  if (options.initialRead) {
    const controller = new AbortController()
    const initialSourceRead = createMemo(() => {
      onCleanup(() => controller.abort())
      return options.initialRead!(controller.signal)
    })
    // The source read and parser are native async nodes; applying a read still
    // enters the document queue so an already admitted edit keeps its identity.
    initialReadTail = runWithOwner(owner, () =>
      until(() => ({ source: initialSourceRead() }), { signal: controller.signal })
    )
      .then(async ({ source }) => {
        if (source !== undefined && !lifecycle.isDisposed()) await applyExternal(source)
      })
      .catch(cause =>
        enqueue(async () => {
          if (!lifecycle.isDisposed() && !controller.signal.aborted) {
            draft.editError = cause instanceof Error ? cause.message : String(cause)
            publish()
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
      history.push({
        before: '',
        after: initialSource,
        transaction: (() => {
          const transaction = transactionOwner.create()
          transaction.members.add(resource)
          return transaction
        })()
      })
    }
    void load(initialSource, !startsDirty)
  }

  return resource
}
