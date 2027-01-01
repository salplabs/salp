import type { AnimationDocument } from '@salplabs/editor-model'
import { whenSettled } from '~/runtime/settled'
import { canonicalModelSource } from '../../modelResourceSources'
import type { Gestures } from './gestures'
import type { Publications } from './publications'
import type { CaptureResourceState } from './useModelResourceCapture'
import type { SessionState } from './state'
import type { ModelEditSessionOptions } from './types'

/** The animation file that the model shows: reading it, connecting it and editing it. */
export function createAnimationSource(
  options: ModelEditSessionOptions,
  {
    session,
    publications,
    capture,
    gestures
  }: {
    session: SessionState
    publications: Publications
    capture: CaptureResourceState
    gestures: Gestures
  }
) {
  /** Whether the session still shows the resource and the load it shows now. */
  function captureOwnership() {
    const resource = options.modelResource()
    const load = session.load()
    return () =>
      session.isActive() && resource === options.modelResource() && load === session.load()
  }

  /**
   * Shows an animation that was read from its file in place of `replaced`. Returns false if that
   * isn't shown any more, such as after an edit.
   */
  async function bindAnimationSource(
    next: AnimationDocument,
    path: string,
    source: string,
    replaced = options.animationDocument()
  ): Promise<boolean> {
    if (!session.isActive()) return false
    const isCurrent = captureOwnership()
    gestures.endGesture()
    await gestures.flush()
    if (!isCurrent() || options.animationDocument() !== replaced) return false
    options.setAnimationDocument(next)
    options.setActiveAnimationPath(path)
    const state = capture({
      animationSourceSnapshot: source,
      animationDirty: false,
      animationDocument: next,
      animationPath: path
    })
    if (state)
      await publications.submit(state, resource =>
        resource.commit(state, { addHistory: false, label: 'Bind animation source' })
      )
    return true
  }

  async function readAnimationSource(path: string, isWanted: () => boolean) {
    const resource = options.modelResource()
    const isCurrent = captureOwnership()
    gestures.endGesture()
    await gestures.flush()
    if (!isCurrent() || !isWanted()) return null
    options.setActiveAnimationPath(path)
    // Rebind canonical child ownership before reading, so an already-open text
    // editor's unsaved animation source wins over a storage/cache snapshot.
    await whenSettled()
    if (!isCurrent() || !isWanted()) return null
    return canonicalModelSource(resource, path)
  }

  function applyAnimationEdit(next: AnimationDocument) {
    if (!session.isActive()) return
    gestures.endGesture()
    const before = capture()
    options.setAnimationDocument(next)
    const after = capture({ animationDirty: true, animationDocument: next })
    if (before && after) void publications.commit(before, after, 'Edit animation')
  }

  return { bindAnimationSource, readAnimationSource, applyAnimationEdit }
}
