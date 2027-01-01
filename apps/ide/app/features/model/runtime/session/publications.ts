import type { GeometryDocument } from '@salplabs/editor-model'
import {
  commitModelResourceTransition,
  type ModelResource,
  type ModelResourceState
} from '../../modelEditorResource'
import type { FieldChange } from '../geometryDraft'
import type { EditedGeometry } from './editedGeometry'
import type { SessionState } from './state'
import type { ModelEditSessionOptions } from './types'

/** Passes edits to the resource in their order, and remembers whether the last one failed. */
export function createPublications(
  options: ModelEditSessionOptions,
  { session, edited }: { session: SessionState; edited: EditedGeometry }
) {
  // Only in-flight snapshots are retained here. The resource owns document
  // state and history; this prevents an earlier queued commit restoring over
  // a newer local edit while source publication is still in progress.
  const pendingStates = new Set<ModelResourceState>()
  const pendingTasks = new Set<Promise<unknown>>()
  let acceptedState: ModelResourceState | null = null
  let sequence = 0
  let outcome = 0
  let failure: { cause: unknown } | null = null

  function submit(
    state: ModelResourceState,
    operation: (resource: ModelResource) => Promise<unknown>
  ): Promise<unknown> {
    const resource = options.modelResource()
    if (!session.isActive() || !resource) return Promise.resolve()
    acceptedState = state
    pendingStates.add(state)
    const current = ++sequence
    const load = session.load()
    const task = operation(resource)
    pendingTasks.add(task)
    const settled = () => {
      pendingStates.delete(state)
      pendingTasks.delete(task)
      if (acceptedState === state) acceptedState = null
    }
    void task.then(
      accepted => {
        settled()
        if (accepted === false) {
          restoreUnacceptedState(false)
          if (resource.isGeometryMissing())
            options.emitError(
              'The file has no model right now. Fix or undo the change in its text.'
            )
        }
        settle(current, resource, null)
      },
      cause => {
        settled()
        restoreUnacceptedState(true)
        if (settle(current, resource, { cause })) {
          options.emitError(cause instanceof Error ? cause.message : String(cause))
        }
      }
    )
    function restoreUnacceptedState(mayHavePublished: boolean) {
      if (
        !session.isActive() ||
        !resource ||
        resource !== options.modelResource() ||
        load !== session.load() ||
        current !== sequence ||
        pendingStates.size
      )
        return
      const canonical = resource.snapshot().value
      if (!canonical) return
      // Publication can fail after the document transaction has accepted its
      // source and history. Keep that edit; only an unadmitted command returns
      // to the current canonical model, even when its value never republished.
      const acceptedSource =
        mayHavePublished &&
        state.geometry === canonical.geometry &&
        state.animation === canonical.animation
      if (!acceptedSource) edited.restore(canonical)
    }
    return task
  }

  function settle(
    settled: number,
    resource: ModelResource,
    nextFailure: { cause: unknown } | null
  ) {
    if (!session.isActive() || resource !== options.modelResource() || settled < outcome)
      return false
    // Content-equal metadata commits can complete without publishing. Only a
    // successful source acknowledgement clears the resource's publication error.
    if (nextFailure === null && resource.error.value !== null) return false
    // A later acknowledgement supersedes an earlier failure. An old outcome
    // (including one from a revoked source owner) cannot erase a newer result.
    outcome = settled
    failure = nextFailure
    return true
  }

  /** Commits an edit as one step of the history. */
  function commit(
    before: ModelResourceState,
    after: ModelResourceState,
    label: string,
    fields: FieldChange[] = []
  ) {
    return submit(after, resource =>
      commitModelResourceTransition(resource, before, after, label, fields)
    )
  }

  /** Shows an unfinished edit to others, without a step in the history. */
  function preview(state: ModelResourceState, dirty: boolean, geometry?: GeometryDocument) {
    const resource = options.modelResource()
    if (!resource) return
    const current = ++sequence
    const task = resource.publish(state, dirty, geometry)
    pendingTasks.add(task)
    void task.then(
      () => {
        pendingTasks.delete(task)
        settle(current, resource, null)
      },
      cause => {
        pendingTasks.delete(task)
        settle(current, resource, { cause })
      }
    )
  }

  return {
    submit,
    commit,
    preview,
    /** The state of the newest edit that the resource hasn't confirmed yet. */
    acceptedState: () => acceptedState,
    hasPending: () => pendingStates.size > 0,
    /** Waits for everything that was passed on, and throws if the last of it failed. */
    async finish() {
      const resource = options.modelResource()
      await Promise.allSettled([...pendingTasks])
      await resource?.flush()
      if (failure) throw failure.cause
    },
    /** Ignores the outcomes of everything before, because the session shows another file. */
    forget() {
      acceptedState = null
      outcome = ++sequence
      failure = null
    }
  }
}
export type Publications = ReturnType<typeof createPublications>
