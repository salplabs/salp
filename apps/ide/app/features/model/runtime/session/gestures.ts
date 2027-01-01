import type { AnimationDocument } from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import type { ModelResourceState } from '../../modelEditorResource'
import { plainGeometry } from '../geometryDraft'
import type { EditedGeometry } from './editedGeometry'
import type { Publications } from './publications'
import type { CaptureResourceState } from './useModelResourceCapture'
import type { SessionState } from './state'
import type { ModelEditSessionOptions } from './types'

/** How long an open gesture rests before others see it. */
const PREVIEW_DELAY = 700

/** Edits of the geometry. Those between `beginGesture` and `endGesture` become one undo step. */
export function createGestures(
  options: ModelEditSessionOptions,
  {
    session,
    edited,
    publications,
    capture
  }: {
    session: SessionState
    edited: EditedGeometry
    publications: Publications
    capture: CaptureResourceState
  }
) {
  let gesture: { before: ModelResourceState; label: string; published: boolean } | null = null
  let publishTimer: ReturnType<typeof setTimeout> | null = null

  function cancelDeferredPublish() {
    if (publishTimer) clearTimeout(publishTimer)
    publishTimer = null
  }

  function beginGesture(label = 'Edit model') {
    if (!session.isActive() || gesture || !edited.draft()) return
    const before = capture()
    if (before) gesture = { before, label, published: false }
  }

  function finishGesture(label?: string, animation?: AnimationDocument) {
    const current = gesture
    const draft = edited.draft()
    gesture = null
    if (!current || !draft) return false
    const fields = draft.finish()
    if (!fields.length) {
      if (current.published)
        publications.preview(current.before, options.modelResource()?.dirty.value ?? false)
      return false
    }
    if (animation) options.setAnimationDocument(animation)
    const after = capture(animation ? { animation, animationDirty: true } : undefined)
    if (after) void publications.commit(current.before, after, label ?? current.label, fields)
    return true
  }

  function endGesture(label?: string) {
    if (!session.isActive()) return
    cancelDeferredPublish()
    finishGesture(label)
    session.setStatus(options.modelResource()?.dirty.value ? 'Unsaved model changes' : null)
  }

  function publishPreview() {
    cancelDeferredPublish()
    const draft = edited.draft()
    if (!session.isActive() || !gesture || !draft) return
    if (!draft.changes().length) return
    gesture.published = true
    publications.preview(gesture.before, true, plainGeometry(draft.view))
    session.setStatus('Unsaved model changes')
  }

  function publish(deferred = false) {
    cancelDeferredPublish()
    if (!session.isActive()) return
    if (deferred) publishTimer = setTimeout(publishPreview, PREVIEW_DELAY)
    else publishPreview()
  }

  function mutate(
    action: () => void,
    label = 'Edit model',
    change?: () => GeometryChange | null,
    animation?: AnimationDocument
  ) {
    const draft = edited.draft()
    if (!session.isActive() || !draft) return
    if (animation && gesture) endGesture()
    const standalone = !gesture
    if (standalone) beginGesture(label)
    action()
    if (standalone && !finishGesture(label, animation)) return
    options.setDocument(draft.view)
    options.applyPreviewChange(change?.() ?? null)
    if (!standalone) return
    session.setStatus('Unsaved model changes')
  }

  function mutateMetadata(action: () => void, label: string) {
    if (!session.isActive()) return
    endGesture()
    const before = capture()
    action()
    const after = capture()
    if (before && after) void publications.commit(before, after, label)
  }

  /** The workbench awaits this before saving the canonical resource. */
  async function flush() {
    if (!session.isActive()) return
    const ongoingGesture = gesture?.label
    endGesture()
    // Saving accepts the current segment, while the pointer/inspector keeps
    // ownership of the open interaction until its actual end event arrives.
    if (ongoingGesture) beginGesture(ongoingGesture)
    await publications.finish()
  }

  return {
    beginGesture,
    endGesture,
    publish,
    mutate,
    mutateMetadata,
    flush,
    hasPendingEdits: () =>
      publications.hasPending() || !!(gesture && edited.draft()?.changes().length),
    /** Ends the gesture without an edit. */
    drop() {
      cancelDeferredPublish()
      gesture = null
    },
    /** Ends the gesture and takes back what it changed. */
    revert() {
      if (gesture) edited.install(gesture.before.geometry)
      cancelDeferredPublish()
      gesture = null
    }
  }
}
export type Gestures = ReturnType<typeof createGestures>
