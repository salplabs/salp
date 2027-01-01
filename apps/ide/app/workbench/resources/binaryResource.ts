import { disposeAll } from '@salplabs/ide-core'
import { documentPathSuffix } from '../editor/documentIdentity'
import {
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
import type { SaveResult } from '~/utils/documentWriter'
import { isNotFound } from '~/utils/notFound'
import { sameBytes } from '~/utils/sameBytes'
import { History } from '../editor/history'
import type {
  BinaryResource,
  BinaryResourceOptions,
  ProjectBinaryResourceOptions
} from './editorResourceTypes'
import { createFileSync, type FileSync } from './fileSync'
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
    historyRevision: 0
  }
  const [read, setPublication] = createSignal({
    ...draft,
    recovered: false,
    conflict: false,
    externalBytes: null as Uint8Array | null,
    dirty: false,
    baseDirty: false
  })
  const followed = heldWhileHidden(read)
  function snapshot() {
    const baseDirty = file.isUnsaved() || lifecycle.pendingEdits > 0
    return {
      ...draft,
      recovered: file.isRecovered,
      conflict: file.conflict !== null,
      externalBytes: file.conflict?.external ?? null,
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
  function port<K extends keyof ReturnType<typeof snapshot>>(key: K) {
    return resourcePort(createMemo(() => reactiveRead()[key]))
  }
  let unsubscribeExternal: (() => void) | undefined
  let transactionOwner = new ResourceTransactions()
  let encodedRevision = -1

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
    setError: showError,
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
      file.release()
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
  const file: FileSync<Uint8Array> = createFileSync(lifecycle, {
    history,
    revision: () => draft.revision,
    equals: sameBytes,
    async encode() {
      if (draft.value === null) return null
      const isEncoded = options.encodeOnCommit !== false && encodedRevision === draft.revision
      if (isEncoded) return draft.bytes
      return new Uint8Array(await options.encode(options.clone(draft.value)))
    },
    load: loadUnqueued,
    // The edits before the restart are not known, so undo doesn't lead back to the baseline.
    restore: bytes => loadUnqueued(bytes),
    clear: () => file.disk ?? new Uint8Array(),
    read: async () => (options.readExternal ?? options.revert)?.(),
    async revert(kept) {
      try {
        return await options.revert?.(kept)
      } catch (cause) {
        if (kept && isNotFound(cause)) return null
        throw cause
      }
    },
    write: options.save && write,
    saved(bytes) {
      draft.bytes = bytes
      encodedRevision = draft.revision
    },
    publishOverlay: emitOverlay,
    setError: showError,
    publish,
    hasOtherEdits: () =>
      lifecycle.pendingEdits > 0 || Boolean(options.additionalChanges?.snapshot())
  })

  function showError(message: string | null): void {
    draft.error = message
    publish()
  }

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
      draft.revision++
      encodedRevision = draft.revision
      file.loaded(draft.bytes)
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
    file.cancelReloads()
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
        await options.onOverlay?.({ bytes: encoded.slice(), dirty: file.isChanged() }, isCurrent)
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
    file.cancelReloads()
    const item = direction === 'undo' ? history.undo() : history.redo()
    writeOwnedValue(options.clone(direction === 'undo' ? item!.before : item!.after))
  }

  /**
   * Throws if the file is neither what these edits are based on nor what is being saved, or if they
   * are discarded by now.
   */
  async function checkDisk(): Promise<void> {
    let disk: Uint8Array | null = null
    let failure: unknown = new Error('Resolve the external file conflict before saving.')
    if (options.readExternal) {
      try {
        disk = await options.readExternal()
      } catch (cause) {
        failure = cause
      }
    }
    if (lifecycle.isDisposed()) throw new OperationRetiredError('disposed')
    if (!options.readExternal || (file.isExpected(disk) && (disk || isNotFound(failure)))) return
    file.report(disk)
    throw failure
  }

  async function write(
    bytes: Uint8Array,
    hasNewerEdits: () => boolean
  ): Promise<SaveResult<Uint8Array>> {
    await options.save!(bytes, { checkDisk, hasNewerEdits })
    return { kind: 'written', published: (async () => options.afterSave?.())() }
  }

  function load(bytesValue: Uint8Array): Promise<boolean> {
    // Native decode requests supersede earlier reads; authored mutations keep
    // their explicit serial transaction queue.
    if (!lifecycle.canAdmit()) return Promise.resolve(false)
    file.cancelReloads()
    return loadUnqueued(bytesValue)
  }

  function commit(next: T, commitOptions: { addHistory?: boolean } = {}): Promise<boolean> {
    if (lifecycle.canAdmit()) file.cancelReloads()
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
    file.cancelReloads()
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
      if (!lifecycle.isDisposed()) showError(message)
    },
    observeExternalBytes: file.observeExternal,
    async captureDraft() {
      await resource.flush()
      if (draft.value === null) throw new Error('Cannot recover an unloaded binary resource.')
      return new Uint8Array(await options.encode(draft.value))
    },
    observedDisk: () => file.disk ?? null,
    restoreDraft: file.restoreDraft,
    flush: lifecycle.flush,
    hasPendingWork: lifecycle.hasPendingWork,
    hasUnsavedChangesNow: () => snapshot().dirty,
    load,
    applyExternal: bytes => file.applyExternal(new Uint8Array(bytes)),
    resolveConflict: file.resolveConflict,
    commit,
    undo,
    redo,
    markClean: () => file.markClean(draft.bytes ?? file.disk),
    save: () => file.save(),
    revert: () => file.reload(),
    async discard(kept = new Set()) {
      await file.reload(kept)
      return !snapshot().baseDirty
    },
    holdSaves: lifecycle.holdSaves,
    close: lifecycle.close,
    dispose: lifecycle.dispose
  }
  function subscribeExternal() {
    unsubscribeExternal?.()
    unsubscribeExternal = options.external?.subscribe?.(options.external.path, nextBytes => {
      void resource.applyExternal(nextBytes).catch(() => undefined)
    })
  }
  onCleanup(lifecycle.dispose)
  subscribeExternal()
  return resource
}
