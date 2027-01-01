import { createEffect, onCleanup, untrack } from '@solidjs/signals'
import { createAnimationSource } from './animationSource'
import { createEditedGeometry } from './editedGeometry'
import { createGestures } from './gestures'
import { createLinkedAssets } from './linkedAssets'
import { createModelLoading } from './loading'
import { createPublications } from './publications'
import { createSessionState } from './state'
import type { ModelEditSessionOptions } from './types'
import { useModelResourceCapture, type CaptureResourceState } from './useModelResourceCapture'

/**
 * Edits a model. The resource owns its files and history. The session has the geometry on screen,
 * passes edits on, and follows what other editors of the same files do.
 */
export function useModelEditSession(options: ModelEditSessionOptions) {
  const session = createSessionState()
  const edited = createEditedGeometry(options)
  const publications = createPublications(options, { session, edited })
  const resourceCapture = useModelResourceCapture(options)
  const capture: CaptureResourceState = (captureOptions = {}) => {
    const accepted = publications.acceptedState()
    return resourceCapture.captureResourceState({
      geometryDocument: edited.draft()?.base,
      ...(accepted
        ? { animationDirty: accepted.animationDirty, animationDocument: accepted.animation }
        : {}),
      ...captureOptions
    })
  }
  const gestures = createGestures(options, { session, edited, publications, capture })
  const animation = createAnimationSource(options, { session, publications, capture, gestures })
  const linked = createLinkedAssets(options)

  function invalidateRequests() {
    session.startLoad()
    linked.invalidate()
    options.invalidateAnimationRequests()
  }

  async function moveHistory(direction: 'undo' | 'redo') {
    const resource = options.modelResource()
    gestures.endGesture()
    await gestures.flush()
    if (!session.isActive() || !resource || resource !== options.modelResource()) return
    if (!(await resource[direction]())) return
    if (!session.isActive() || resource !== options.modelResource()) return
    const state = resource.snapshot().value
    if (state) edited.restore(state)
    options.persistViewState()
    options.emitState()
  }

  function beforeClose() {
    if (!session.isActive()) return
    // The workbench has already saved or discarded. Stop deferred publication
    // before teardown so the discarded local projection cannot be revived.
    options.persistViewState()
    gestures.revert()
    session.close()
    invalidateRequests()
  }

  function dispose() {
    if (session.isDisposed()) return
    if (session.isActive()) {
      options.persistViewState()
      gestures.endGesture()
    }
    session.dispose()
    gestures.drop()
    invalidateRequests()
  }

  onCleanup(dispose)
  createEffect(
    () => [options.modelResource(), options.props.path, options.props.context] as const,
    () =>
      untrack(() => {
        gestures.drop()
        publications.forget()
        invalidateRequests()
      }),
    { defer: true }
  )

  function bindModelDocumentSources() {
    const resource = options.modelResource()
    if (!resource) return
    resource.bindSources({
      geometryPath: options.activeGeometryPath(),
      animationPath: options.activeAnimationPath()
    })
  }

  createEffect(
    () =>
      [
        options.modelResource()?.identity,
        options.props.context,
        options.activeGeometryPath(),
        options.activeAnimationPath()
      ] as const,
    () => untrack(bindModelDocumentSources),
    { defer: false }
  )

  // ModelResource is authoritative across pane mounts and related tabs. This
  // reactive projection keeps the viewer/controller synchronized when a shared
  // geometry or animation transition is committed elsewhere.
  createEffect(
    () => [options.modelResource()?.identity, options.modelResource()?.value.value] as const,
    () =>
      untrack(() => {
        const state = options.modelResource()?.value.value
        if (!state?.geometry) return
        // The command owns its local presentation until its accepted source publication
        // settles. An older native publication can arrive first; restoring it would
        // overwrite the queued local edit before the matching acknowledgement.
        if (publications.hasPending()) return
        const geometrySourceMatches = edited.draft()?.base === state.geometry
        const animationSourceMatches = options.animationDocument() === state.animation
        const lockKeys = new Set([
          ...Object.keys(options.lockedElements()),
          ...Object.keys(state.locks)
        ])
        const locksMatch = [...lockKeys].every(
          key => options.lockedElements()[key] === state.locks[key]
        )
        if (
          options.document() &&
          geometrySourceMatches &&
          options.activeGeometryPath() === state.geometryPath &&
          animationSourceMatches &&
          options.activeAnimationPath() === state.animationPath &&
          locksMatch
        )
          return
        gestures.drop()
        // Selection alone never forces a restore: history snapshots record the
        // selection at commit time, and commands that select their result after
        // committing (paste, duplicate, group) would otherwise be reverted along
        // with a full preview reload. Undo/redo restore selection explicitly.
        edited.restore(state)
      }),
    { defer: false }
  )

  const loading = createModelLoading(options, { session, edited, capture, gestures, linked })

  return {
    document: options.document,
    loading: options.loading,
    error: session.error,
    status: session.status,
    assetError: linked.assetError,
    activeGeometryPath: options.activeGeometryPath,
    connectedAnimationPaths: options.connectedAnimationPaths,
    attachableContext: linked.attachableContext,
    resolveTexturesForActiveGeometry: linked.resolveTexturesForActiveGeometry,
    restoreResourceState: edited.restore,
    beginGesture: gestures.beginGesture,
    endGesture: gestures.endGesture,
    mutate: gestures.mutate,
    mutateMetadata: gestures.mutateMetadata,
    publish: gestures.publish,
    flush: gestures.flush,
    hasPendingEdits: gestures.hasPendingEdits,
    undo: () => moveHistory('undo'),
    redo: () => moveHistory('redo'),
    beforeClose,
    dispose,
    ...animation,
    ...loading
  }
}
