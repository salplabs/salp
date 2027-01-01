import type { Changes } from '@salplabs/pegea/document'
import { createMemo, createSignal, onCleanup, runWithOwner } from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import {
  discardChanges,
  hasUnsavedResourceChanges,
  resourceHistory,
  type ResourceTransaction,
  type TransactionResource
} from '@salplabs/ide-core/workspace'
import type { DocumentResource, EditableEditorResource, KeptFiles } from './editorResourceTypes'

type Member = EditableEditorResource & Partial<TransactionResource>

/** Ownership and lifecycle only: persisted state and undo cursors live in members. */
export function createResourceCollection<T>(
  identity: string,
  members: () => readonly Member[],
  disposeMembers: () => void,
  readMembers: () => readonly Member[] = members
) {
  const lifetime = createLifetime()
  try {
    return lifetime.run(() =>
      createOwnedCollection<T>(identity, members, disposeMembers, lifetime.dispose, readMembers)
    )
  } catch (error) {
    lifetime.dispose()
    throw error
  }
}

function createOwnedCollection<T>(
  identity: string,
  members: () => readonly Member[],
  disposeMembers: () => void,
  disposeOwner: () => void,
  readMembers: () => readonly Member[]
) {
  const draft = { value: null as T | null, revision: 0 }
  const [read, setPublication] = createSignal({ ...draft })
  const snapshot = () => ({ ...draft })
  const setValue = (value: T | null) => {
    if (disposed) return
    draft.value = value
    draft.revision++
    const next = snapshot()
    runWithOwner(null, () => setPublication(next))
  }
  const readValue = createMemo(() => read().value)
  const readRevision = createMemo(() => read().revision)
  const value = {
    get value() {
      return readValue()
    }
  }
  const revision = {
    get value() {
      return readRevision()
    }
  }
  const dirtyRead = createMemo(() => readMembers().some(resource => resource.dirty.value))
  const loadingRead = createMemo(() => readMembers().some(resource => resource.loading.value))
  const errorRead = createMemo(
    () => readMembers().find(resource => resource.error.value)?.error.value ?? null
  )
  const conflictRead = createMemo(() =>
    readMembers().some(resource =>
      'sourceConflict' in resource
        ? (resource as DocumentResource).sourceConflict.value
        : 'conflict' in resource && (resource.conflict as { value: boolean }).value
    )
  )
  const dirty = {
    get value() {
      return dirtyRead()
    }
  }
  const history = resourceHistory(() => {
    readMembers()
    return members().filter(
      (resource): resource is Member & TransactionResource => !!resource.transactionEntries
    )
  })
  let disposed = false
  const flush = async () => {
    const results = await Promise.allSettled(members().map(resource => resource.flush?.()))
    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush resource collection')
  }
  const resource = {
    kind: 'collection' as const,
    identity,
    value,
    revision,
    dirty,
    history,
    read,
    snapshot,
    setValue,
    get sourcePaths() {
      return [...new Set(members().flatMap(resource => resource.sourcePaths ?? []))]
    },
    loading: {
      get value() {
        return loadingRead()
      }
    },
    error: {
      get value() {
        return errorRead()
      }
    },
    conflict: {
      get value() {
        return conflictRead()
      }
    },
    flush,
    hasPendingWork: () => members().some(resource => resource.hasPendingWork?.()),
    hasUnsavedChanges: () => members().some(hasUnsavedResourceChanges),
    undo: () => history.move('undo'),
    redo: () => history.move('redo'),
    markClean: () => {
      for (const resource of members()) resource.markClean()
    },
    async save() {
      await flush()
      let saved = false
      for (const resource of members())
        if (hasUnsavedResourceChanges(resource) && (await resource.save())) saved = true
      return saved
    },
    async revert() {
      await flush()
      let reverted = false
      for (const resource of members()) if (await resource.revert()) reverted = true
      return reverted
    },
    async discard(kept?: KeptFiles) {
      await flush()
      let discarded = true
      for (const resource of members())
        if (
          hasUnsavedResourceChanges(resource) &&
          !kept?.has(resource) &&
          !(await discardChanges(resource, kept))
        )
          discarded = false
      return discarded
    },
    async close() {
      try {
        await flush()
      } finally {
        this.dispose()
      }
    },
    dispose() {
      if (disposed) return
      setValue(null)
      disposed = true
      try {
        disposeMembers()
      } finally {
        disposeOwner()
      }
    }
  }
  onCleanup(resource.dispose)
  return resource
}

/** Stage the entire gesture before its first overlay publication. */
export async function commitDocumentTransaction(
  changes: readonly {
    resource: DocumentResource
    source: string | Changes
    before?: string
    revision?: number
  }[],
  transaction: ResourceTransaction,
  isCurrent: () => boolean = () => true,
  onStage?: () => void
): Promise<boolean> {
  return transaction.owner.run(async () => {
    const reservations = changes.map(({ resource }) => resource.reserveTransaction())
    let publications: Promise<void>[]
    try {
      await Promise.all(reservations.map(reservation => reservation.ready))
      if (!isCurrent()) return false
      if (
        changes.some(
          ({ resource, before, revision }) =>
            (revision !== undefined && revision !== resource.snapshot().revision) ||
            (before !== undefined && before !== resource.snapshot().source) ||
            !resource.canStageSource(resource.snapshot().revision)
        )
      )
        return false
      for (const { resource, source } of changes) {
        if (!resource.stageSource(source, resource.snapshot().revision, transaction))
          throw new Error('Document transaction staging invariant failed.')
      }
      onStage?.()
      publications = changes.map(({ resource }) => resource.publishSource())
    } finally {
      for (const reservation of reservations) reservation.release()
    }
    const results = await Promise.allSettled(publications)
    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length)
      throw new AggregateError(failures, 'Could not publish document transaction')
    return true
  })
}
