import { disposeAll } from '@salplabs/ide-core'
import { documentPathSuffix } from '../editor/documentIdentity'
import {
  isOperationRetired,
  OperationRetiredError,
  ResourceTransactions,
  type ResourceTransaction
} from '@salplabs/ide-core/workspace'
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
import { isNotFound } from '~/utils/notFound'
import { History } from '../editor/history'
import type {
  BinaryResource,
  BinaryResourceOptions,
  KeptFiles,
  ProjectBinaryResourceOptions
} from './editorResourceTypes'
import { createResourceLifecycle } from './resourceLifecycle'
import { isReadonlyResourcePath } from './resourceAccess'
import { resourcePort } from './resourcePort'

/** Shared project-backed binary adapter used by textures and future binary assets. */
export function createProjectBinaryResource<T>(
  options: ProjectBinaryResourceOptions<T>
): BinaryResource<T> {
  const {
    identity,
    path,
    services,
    beforeRevert,
    publishBinaryOverlay = true,
    ...resourceOptions
  } = options
  let movedPath: string | null = null
  const resourcePath = () => movedPath ?? (typeof path === 'function' ? path() : path)
  const resource = createBinaryResource({
    ...resourceOptions,
    identity,
    sourcePaths: () => [resourcePath()],
    readonly: () => options.readonly?.() || isReadonlyResourcePath(resourcePath()),
    readExternal: services?.readExternalBytes
      ? () => services.readExternalBytes!(resourcePath())
      : undefined,
    ...(publishBinaryOverlay
      ? {
          onOverlay: (
            { bytes, dirty }: { bytes: Uint8Array; dirty: boolean },
            isCurrent?: () => boolean
          ) => {
            if (isCurrent && !isCurrent()) return
            return services?.publishBinaryOverlay?.(resourcePath(), bytes, dirty)
          }
        }
      : {}),
    save: async (bytes, check) => {
      const saveBytes = services?.saveBytes
      if (!saveBytes) throw new Error('Binary saving is not available.')
      await saveBytes({ path: resourcePath(), ...check }, bytes)
    },
    revert: async kept => {
      await beforeRevert?.(kept)
      const readExternalBytes = services?.readExternalBytes ?? services?.readBytes
      return readExternalBytes ? readExternalBytes(resourcePath()) : undefined
    },
    external: { path: resourcePath(), subscribe: services?.subscribeBytes }
  })
  const remap = resource.remapPath
  resource.remapPath = (from, to) => {
    const suffix = documentPathSuffix(resourcePath(), from)
    if (suffix === null) return
    movedPath = to + suffix
    remap?.(from, to)
  }
  return resource
}

/** Generic byte-backed resource for textures, audio, and future binary assets. */
export function createBinaryResource<T>(options: BinaryResourceOptions<T>): BinaryResource<T> {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() => createOwnedBinaryResource(options, lifetime.dispose))
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedBinaryResource<T>(
  options: BinaryResourceOptions<T>,
  disposeOwner: () => void
): BinaryResource<T> {
  const owner = getOwner()!
  const draft = {
    value: null as T | null,
    bytes: null as Uint8Array | null,
    revision: 0,
    loading: false,
    error: null as string | null,
    recovered: false,
    conflict: false,
    externalBytes: null as Uint8Array | null,
    historyRevision: 0
  }
  const [read, setPublication] = createSignal({ ...draft, dirty: false, baseDirty: false })
  const followed = heldWhileHidden(read)
  function snapshot() {
    const baseDirty =
      draft.recovered || lifecycle.failed || history.dirty || lifecycle.pendingEdits > 0
    return {
      ...draft,
      baseDirty,
      dirty: baseDirty || Boolean(options.additionalChanges?.snapshot())
    }
  }
  function publish(): void {
    const next = snapshot()
    runWithOwner(null, () => setPublication(next))
  }
  const history =
    options.history ??
    new History<T>({
      clone: options.clone,
      equals: options.equals,
      track: () => {
        followed()
      },
      changed: version => {
        draft.historyRevision = version
        publish()
      }
    })
  let observedDiskBytes: Uint8Array | null = null
  /** What a running save is writing; a file watcher can report it before the save returns. */
  let savingBytes: Uint8Array | null = null
  const disposedValues = new WeakSet<object>()
  function wasDisposed(value: T): boolean {
    return (
      ((typeof value === 'object' && value !== null) || typeof value === 'function') &&
      disposedValues.has(value)
    )
  }
  function disposeValue(value: T): void {
    if (!options.disposeValue) return
    // A decoder may reuse the current object or return it again after retirement.
    // Remember released objects weakly so late answers cannot dispose them twice.
    if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
      if (disposedValues.has(value)) return
      disposedValues.add(value)
    }
    options.disposeValue(value)
  }
  type DecodeAnswer = { request: LoadRequest; value: T; handled: boolean }
  type LoadRequest = {
    bytes: Uint8Array
    transport: AbortController
    waiter: AbortController
    answer?: DecodeAnswer
  }
  const orphaned = new Set<LoadRequest>()
  function releaseDecoded(request: LoadRequest): void {
    const answer = request.answer
    if (!answer || answer.handled) return
    if (!options.disposeValue) {
      answer.handled = true
      orphaned.delete(request)
      return
    }
    // Another in-flight decoder may return this same object. Defer orphan
    // cleanup until its acceptance is known; never retain historical values.
    if (!lifecycle.isDisposed() && activeLoad && activeLoad !== request) {
      orphaned.add(request)
      return
    }
    orphaned.delete(request)
    answer.handled = true
    if (answer.value !== draft.value) disposeValue(answer.value)
  }
  function releaseOrphans(): void {
    disposeAll(Array.from(orphaned, request => () => releaseDecoded(request)))
  }
  const [loadRequest, setLoadRequest] = createSignal<LoadRequest | null>(null)
  let activeLoad: LoadRequest | null = null
  const decodedRead = createMemo(() => {
    const request = loadRequest()
    if (!request) return null
    onCleanup(() => request.transport.abort())
    return Promise.resolve(options.decode(request.bytes)).then(value => {
      const answer: DecodeAnswer = { request, value, handled: false }
      request.answer = answer
      if (lifecycle.isDisposed() || activeLoad !== request) releaseDecoded(request)
      return answer
    })
  })
  function cancelLoad(): void {
    activeLoad?.transport.abort()
    activeLoad?.waiter.abort()
    activeLoad = null
  }
  const dirtyRead = createMemo(() => read().baseDirty || Boolean(options.additionalChanges?.read()))
  const reactiveRead = createMemo(() => ({ ...read(), dirty: dirtyRead() }))
  function port<K extends keyof typeof draft>(key: K) {
    return resourcePort(createMemo(() => reactiveRead()[key]))
  }
  let unsubscribeExternal: (() => void) | undefined
  let transactionOwner = new ResourceTransactions()
  let encodedRevision = -1
  let reloadIntent = 0

  let pendingOverlay:
    | { deadline: number; done: Promise<void>; flush(): void; cancel(): void }
    | undefined
  const lifecycle = createResourceLifecycle({
    pending: () => pendingOverlay?.done ?? null,
    flushPending: async () => {
      const pending = pendingOverlay
      pending?.flush()
      await pending?.done
    },
    readonly: options.readonly,
    setError: message => {
      draft.error = message
      publish()
    },
    onStateChange: () => publish(),
    dispose() {
      pendingOverlay?.cancel()
      cancelLoad()
      draft.loading = false
      const unsubscribe = unsubscribeExternal,
        value = draft.value
      unsubscribeExternal = undefined
      draft.value = null
      draft.bytes = null
      observedDiskBytes = null
      disposeAll([
        disposeOwner,
        publish,
        releaseOrphans,
        () => {
          if (value !== null) disposeValue(value)
        },
        () => unsubscribe?.()
      ])
    }
  })
  const enqueue = <R>(
    operation: () => Promise<R>,
    rejected: R,
    edit = false,
    continuation = false
  ) =>
    lifecycle.enqueue(
      async () => {
        try {
          return await operation()
        } finally {
          publish()
        }
      },
      rejected,
      edit,
      continuation
    )
  const enqueueSave = <R>(operation: () => Promise<R>, rejected: R) =>
    lifecycle.enqueueSave(async () => {
      try {
        return await operation()
      } finally {
        publish()
      }
    }, rejected)

  async function loadUnqueued(
    bytesValue: Uint8Array,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (lifecycle.isDisposed()) return false
    cancelLoad()
    const request: LoadRequest = {
      bytes: new Uint8Array(bytesValue),
      transport: new AbortController(),
      waiter: new AbortController()
    }
    activeLoad = request
    runWithOwner(null, () => setLoadRequest(request))
    draft.loading = true
    draft.error = null
    publish()
    try {
      const answer = await runWithOwner(owner, () =>
        until(
          () => {
            if (loadRequest() !== request) return undefined
            const result = decodedRead()
            return result?.request === request ? result : undefined
          },
          { signal: request.waiter.signal }
        )
      )
      const decoded = answer.value
      if (lifecycle.isDisposed() || activeLoad !== request || !isCurrent()) return false
      if (wasDisposed(decoded))
        throw new Error('The binary decoder returned a value that was already released.')
      answer.handled = true
      const previous = draft.value
      draft.value = decoded
      if (previous !== null && previous !== decoded) disposeValue(previous)
      draft.bytes = new Uint8Array(bytesValue)
      observedDiskBytes = draft.bytes
      draft.recovered = false
      draft.revision++
      encodedRevision = draft.revision
      history.reset()
      draft.conflict = false
      draft.externalBytes = null
      return true
    } catch (cause) {
      if (activeLoad === request)
        draft.error = cause instanceof Error ? cause.message : String(cause)
      return false
    } finally {
      try {
        releaseDecoded(request)
      } finally {
        if (activeLoad === request) {
          activeLoad = null
          draft.loading = false
          try {
            releaseOrphans()
          } finally {
            publish()
          }
        }
      }
    }
  }

  async function emitOverlay(bytesValue: Uint8Array, dirtyValue: boolean): Promise<void> {
    await lifecycle.publish(isCurrent =>
      options.onOverlay?.({ bytes: new Uint8Array(bytesValue), dirty: dirtyValue }, isCurrent)
    )
  }

  async function loadAndPublishClean(
    bytesValue: Uint8Array,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (!(await loadUnqueued(bytesValue, isCurrent))) return false
    await emitOverlay(bytesValue, false)
    return true
  }

  async function applyExternalUnqueued(
    bytesValue: Uint8Array
  ): Promise<'applied' | 'conflict' | 'ignored'> {
    if (lifecycle.isDisposed()) return 'ignored'
    if (draft.bytes && sameBytes(draft.bytes, bytesValue)) return 'ignored'
    // The disk still holds the version these edits started from.
    if (!draft.conflict && observedDiskBytes && sameBytes(observedDiskBytes, bytesValue))
      return 'ignored'
    if (snapshot().dirty) {
      draft.conflict = true
      draft.externalBytes = new Uint8Array(bytesValue)
      return 'conflict'
    }
    return (await loadUnqueued(bytesValue)) ? 'applied' : 'ignored'
  }

  function isOwnBytes(bytesValue: Uint8Array): boolean {
    return [draft.bytes, savingBytes].some(own => own !== null && sameBytes(own, bytesValue))
  }

  async function resolveConflictUnqueued(
    useExternal: boolean,
    isCurrent: () => boolean = () => true
  ): Promise<boolean> {
    if (!draft.conflict && draft.externalBytes === null) return false
    const next = draft.externalBytes
    if (useExternal && next) return loadAndPublishClean(next, isCurrent)
    if (!useExternal) observedDiskBytes = next?.slice() ?? null
    draft.conflict = false
    draft.externalBytes = null
    return true
  }

  function writeOwnedValue(next: T): void {
    cancelLoad()
    draft.loading = false
    const previous = draft.value
    draft.value = next
    draft.revision++
    if (previous !== null && previous !== draft.value) disposeValue(previous)
    releaseOrphans()
    publish()
  }

  function stageValue(
    next: T,
    expectedRevision: number,
    transaction: ResourceTransaction
  ): boolean {
    if (!canStageValue(expectedRevision)) return false
    reloadIntent++
    const previous = draft.value
    if (previous !== null && history.push({ before: previous, after: next, transaction })) {
      transaction.members.add(resource)
    }
    writeOwnedValue(options.clone(next))
    return true
  }

  function canStageValue(expectedRevision: number): boolean {
    if (options.readonly?.()) return false
    return (
      !lifecycle.isDisposed() &&
      (lifecycle.isOpen() || lifecycle.reserved) &&
      draft.revision === expectedRevision &&
      (lifecycle.reserved || !lifecycle.pendingMutation)
    )
  }

  async function publishValue(snapshot: T, expectedRevision: number): Promise<void> {
    if (lifecycle.isDisposed() || draft.revision !== expectedRevision) return
    const isCurrent = () => !lifecycle.isDisposed() && draft.revision === expectedRevision
    await lifecycle
      .publish(async () => {
        const encoded =
          options.encodeOnCommit === false
            ? (draft.bytes ?? new Uint8Array())
            : new Uint8Array(await options.encode(snapshot))
        if (!isCurrent()) return
        draft.bytes = encoded
        encodedRevision = expectedRevision
        await options.onOverlay?.(
          { bytes: encoded.slice(), dirty: draft.recovered || history.dirty },
          isCurrent
        )
      }, isCurrent)
      .catch(cause => {
        // Disposal cancels an encoder that still runs. The edit just ends.
        if (!lifecycle.isDisposed() || (cause as Error | undefined)?.name !== 'AbortError')
          throw cause
      })
  }

  function publishSource(): Promise<void> {
    const snapshot = draft.value
    const expectedRevision = draft.revision
    return enqueue(
      async () => {
        if (snapshot !== null) await publishValue(snapshot, expectedRevision)
      },
      undefined,
      false,
      lifecycle.reserved
    )
  }

  // The timer owns no pixels. When it fires, serialize publication with
  // mutations and recheck the revision. Save, flush and close drain it early.
  function deferOverlay(delay: number): Promise<void> {
    // Bound the lag for a continuous sequence of short gestures.
    const now = performance.now()
    const deadline = pendingOverlay?.deadline ?? now + delay * 4
    pendingOverlay?.cancel()
    const revision = draft.revision
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const timer = setTimeout(flush, Math.min(delay, deadline - now))
    function cancel() {
      clearTimeout(timer)
      pendingOverlay = undefined
      resolve()
    }
    function flush() {
      clearTimeout(timer)
      pendingOverlay = undefined
      void enqueue(
        async () => {
          if (draft.value !== null && draft.revision === revision)
            await publishValue(draft.value, revision)
        },
        undefined,
        false,
        true
      ).then(resolve, reject)
    }
    pendingOverlay = { deadline, done: promise, flush, cancel }
    return promise
  }

  async function commitUnqueued(
    next: T,
    commitOptions: { addHistory?: boolean }
  ): Promise<boolean | { publication: Promise<void> }> {
    if (lifecycle.isDisposed() || options.readonly?.()) return false
    const previous = draft.value
    const nextValue = options.clone(next)
    const contentUnchanged = previous !== null && (options.equals?.(previous, nextValue) ?? false)
    if (!contentUnchanged && previous !== null && commitOptions.addHistory !== false) {
      const transaction = transactionOwner.create()
      if (history.push({ before: previous, after: nextValue, transaction }))
        transaction.members.add(resource)
    }
    // The commit already owns this clone. History snapshots its own transition.
    writeOwnedValue(nextValue)
    const delay = options.overlayDelay?.(nextValue)
    if (delay && !contentUnchanged) return { publication: deferOverlay(delay) }
    else if (!contentUnchanged || pendingOverlay) {
      pendingOverlay?.cancel()
      await publishValue(draft.value as T, draft.revision)
    }
    return !lifecycle.isDisposed()
  }

  const reserveTransaction = () => lifecycle.reserve()

  function canStageTransaction(
    transaction: ResourceTransaction,
    direction: 'undo' | 'redo'
  ): boolean {
    if (options.readonly?.()) return false
    const item = direction === 'undo' ? history.peekUndo() : history.peekRedo()
    return (
      item?.transaction === transaction &&
      !lifecycle.isDisposed() &&
      (lifecycle.isOpen() || lifecycle.reserved)
    )
  }

  function stageTransaction(transaction: ResourceTransaction, direction: 'undo' | 'redo'): void {
    if (!canStageTransaction(transaction, direction))
      throw new Error('Resource transaction staging invariant failed.')
    reloadIntent++
    const item = direction === 'undo' ? history.undo() : history.redo()
    writeOwnedValue(options.clone(direction === 'undo' ? item!.before : item!.after))
  }

  /**
   * Throws if the file is neither what these edits are based on nor what is being saved, or if they
   * are discarded by now.
   */
  async function checkDisk(): Promise<void> {
    if (!options.readExternal) return assertOpen()
    let disk: Uint8Array | null = null
    let failure: unknown = new Error('Resolve the external file conflict before saving.')
    try {
      disk = await options.readExternal()
    } catch (cause) {
      failure = cause
    }
    assertOpen()
    const isExpected = disk
      ? [observedDiskBytes, savingBytes].some(known => known !== null && sameBytes(known, disk))
      : observedDiskBytes === null && isNotFound(failure)
    if (isExpected) return
    draft.conflict = true
    draft.externalBytes = disk?.slice() ?? null
    throw failure
  }
  function assertOpen(): void {
    if (lifecycle.isDisposed()) throw new OperationRetiredError('disposed')
  }

  async function saveUnqueued(): Promise<boolean> {
    if (
      !lifecycle.isOpen() ||
      options.readonly?.() ||
      draft.conflict ||
      !snapshot().dirty ||
      !options.save ||
      draft.bytes === null
    )
      return false
    const { revision } = draft
    const isCurrent = () => lifecycle.isOpen() && draft.revision === revision
    const isEncoded = options.encodeOnCommit !== false && encodedRevision === revision
    const bytes = new Uint8Array(
      isEncoded ? draft.bytes : await options.encode(options.clone(draft.value as T))
    )
    if (!isCurrent()) return false
    savingBytes = bytes
    const markSaved = history.startSave()
    try {
      await options.save(bytes, { checkDisk, hasNewerEdits: () => draft.revision !== revision })
      if (!lifecycle.isDisposed()) observedDiskBytes = bytes
    } catch (cause) {
      if (lifecycle.isDisposed() && isOperationRetired(cause)) return false
      throw cause
    } finally {
      savingBytes = null
    }
    await options.afterSave?.()
    if (!lifecycle.isOpen()) return false
    draft.recovered = false
    markSaved()
    // What was changed meanwhile is still unsaved.
    if (!isCurrent()) return false
    draft.bytes = bytes
    encodedRevision = revision
    markClean()
    return true
  }

  async function revertUnqueued(isCurrent: () => boolean, kept?: KeptFiles): Promise<boolean> {
    if (lifecycle.isDisposed() || !lifecycle.isOpen() || !options.revert) return false
    let next: Uint8Array | undefined
    try {
      next = await options.revert(kept)
    } catch (cause) {
      if (!kept || !isNotFound(cause)) throw cause
      if (!isCurrent()) return false
      await dropEdits()
      return true
    }
    if (next === undefined || !isCurrent()) return false
    return loadAndPublishClean(next, isCurrent)
  }

  /** For a deleted file, which has no contents to return to. */
  async function dropEdits(): Promise<void> {
    history.reset()
    draft.recovered = false
    draft.conflict = false
    draft.externalBytes = null
    await emitOverlay(observedDiskBytes ?? new Uint8Array(), false)
  }

  function load(bytesValue: Uint8Array): Promise<boolean> {
    // Native decode requests supersede earlier reads; authored mutations keep
    // their explicit serial transaction queue.
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    reloadIntent++
    return loadUnqueued(bytesValue)
  }

  function applyExternal(bytesValue: Uint8Array): Promise<'applied' | 'conflict' | 'ignored'> {
    // Published overlays and saves come back through the same subscription.
    // Compare on arrival: queued edits replace these bytes before the turn comes.
    if (isOwnBytes(bytesValue)) return Promise.resolve('ignored')
    return enqueue(() => applyExternalUnqueued(bytesValue), 'ignored' as const)
  }

  function resolveConflict(useExternal: boolean, expectedRevision?: number): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    const intent = ++reloadIntent
    const isCurrent = () =>
      reloadIntent === intent &&
      (expectedRevision === undefined || draft.revision === expectedRevision)
    const savePending = lifecycle.pendingSave
    const pendingEdit = expectedRevision !== undefined && lifecycle.pendingEdits > 0
    const resolve = () =>
      enqueue(async () => {
        if (pendingEdit || !isCurrent()) return false
        if (useExternal && savePending) {
          const current = await (options.readExternal ?? options.revert)?.()
          if (current === undefined || !isCurrent()) return false
          draft.externalBytes = current.slice()
        }
        return resolveConflictUnqueued(useExternal, isCurrent)
      }, false)
    return useExternal ? lifecycle.enqueueSave(resolve, false) : resolve()
  }

  function commit(next: T, commitOptions: { addHistory?: boolean } = {}): Promise<boolean> {
    if (lifecycle.canAdmit()) reloadIntent++
    const accepted = enqueue(() => commitUnqueued(next, commitOptions), false, true)
    // Wait outside the mutation queue so the next stroke can replace this overlay.
    return accepted.then(async result => {
      if (typeof result === 'boolean') return result
      await result.publication
      return !lifecycle.isDisposed()
    })
  }

  function move(direction: 'undo' | 'redo'): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    reloadIntent++
    const transaction = (direction === 'undo' ? history.peekUndo() : history.peekRedo())
      ?.transaction
    return (transaction?.owner ?? transactionOwner).moveResource(resource, direction)
  }
  function undo(): Promise<boolean> {
    return move('undo')
  }
  function redo(): Promise<boolean> {
    return move('redo')
  }

  function save(): Promise<boolean> {
    return enqueueSave(async () => {
      await lifecycle.flushMutations()
      return saveUnqueued()
    }, false)
  }

  function readAgain(kept?: KeptFiles): Promise<boolean> {
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    const intent = ++reloadIntent
    const isCurrent = () => reloadIntent === intent
    return enqueueSave(
      () =>
        enqueue(
          () => (isCurrent() ? revertUnqueued(isCurrent, kept) : Promise.resolve(false)),
          false
        ),
      false
    )
  }

  function markClean() {
    draft.recovered = false
    if (draft.bytes) observedDiskBytes = draft.bytes
    lifecycle.failed = false
    history.markClean()
    publish()
  }

  const resource: BinaryResource<T> = {
    kind: 'binary' as const,
    remapPath(from, to) {
      if (!options.external) return
      const suffix = documentPathSuffix(options.external.path, from)
      if (suffix === null) return
      options.external.path = to + suffix
      subscribeExternal()
    },
    setTransactionOwner: owner => {
      transactionOwner = owner
    },
    createTransaction: scope => transactionOwner.create(scope),
    transactionEntries: direction => history.transactionEntries?.(direction) ?? [],
    reserveTransaction,
    canStageTransaction,
    stageTransaction,
    canStageValue,
    stageValue,
    publishSource,
    identity: options.identity,
    revision: port('revision'),
    get sourcePaths() {
      return typeof options.sourcePaths === 'function'
        ? options.sourcePaths()
        : (options.sourcePaths ?? [])
    },
    get heldPaths() {
      return options.heldPaths?.() ?? []
    },
    read: heldWhileHidden(reactiveRead),
    snapshot,
    value: port('value'),
    bytes: port('bytes'),
    loading: port('loading'),
    error: port('error'),
    dirty: resourcePort(dirtyRead),
    history,
    externalBytes: port('externalBytes'),
    conflict: port('conflict'),
    updateDerivedValue(update: (value: T) => T): void {
      if (lifecycle.isDisposed() || draft.value === null) return
      draft.value = update(draft.value)
      publish()
    },
    setError(message: string | null): void {
      if (lifecycle.isDisposed()) return
      draft.error = message
      publish()
    },
    observeExternalBytes(bytes: Uint8Array | null, expectedRevision?: number): boolean {
      if (
        !lifecycle.canAdmit() ||
        !draft.conflict ||
        (expectedRevision !== undefined && expectedRevision !== draft.revision)
      )
        return false
      draft.externalBytes = bytes?.slice() ?? null
      publish()
      return true
    },
    async captureDraft() {
      await resource.flush()
      if (draft.value === null) throw new Error('Cannot recover an unloaded binary resource.')
      return new Uint8Array(await options.encode(draft.value))
    },
    observedDisk: () => observedDiskBytes,
    restoreDraft: (recoveredBytes, baseline, disk) => {
      if (lifecycle.canAdmit()) reloadIntent++
      return enqueue(async () => {
        if (lifecycle.isDisposed() || !lifecycle.isOpen()) return false
        if (!(await loadUnqueued(new Uint8Array(recoveredBytes)))) return false
        observedDiskBytes = baseline?.slice() ?? null
        draft.recovered = true
        // A draft of a file that never existed, which still does not, has no
        // newer project version; an unreadable file or unknown baseline does.
        draft.conflict =
          baseline === undefined ||
          disk === undefined ||
          (baseline === null || disk === null ? baseline !== disk : !sameBytes(baseline, disk))
        draft.externalBytes = draft.conflict ? (disk?.slice() ?? null) : null
        await emitOverlay(recoveredBytes, true)
        return true
      }, false)
    },
    flush: lifecycle.flush,
    hasPendingWork: lifecycle.hasPendingWork,
    hasUnsavedChangesNow: () =>
      draft.recovered ||
      lifecycle.failed ||
      history.dirty ||
      lifecycle.pendingEdits > 0 ||
      Boolean(options.additionalChanges?.snapshot()),
    load,
    applyExternal,
    resolveConflict,
    commit,
    undo,
    redo,
    markClean,
    save,
    revert: () => readAgain(),
    async discard(kept = new Set()) {
      await readAgain(kept)
      return !snapshot().baseDirty
    },
    holdSaves: lifecycle.holdSaves,
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }
  function subscribeExternal() {
    unsubscribeExternal?.()
    unsubscribeExternal = options.external?.subscribe?.(options.external.path, nextBytes => {
      void applyExternal(new Uint8Array(nextBytes)).catch(() => undefined)
    })
  }
  onCleanup(lifecycle.dispose)
  subscribeExternal()
  return resource
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left === right) return true
  if (left.byteLength !== right.byteLength) return false
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false
  }
  return true
}
