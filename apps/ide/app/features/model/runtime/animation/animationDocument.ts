import {
  AnimationEditingSession,
  toViewerAnimationClip,
  type AnimationClip,
  type AnimationDocument
} from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { documentEffects } from '../../animationEffects'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { AnimationClock } from './clock'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'
import type { ViewerClips } from './viewerClips'

function effectsChanged(previous: AnimationDocument, next: AnimationDocument) {
  // Bone edits share their extras. Only rescan aliases when an event track changed.
  for (const id in previous.animations)
    if (previous.animations[id]?.extras !== next.animations[id]?.extras) return compareNames()
  for (const id in next.animations)
    if (next.animations[id]?.extras && !Object.hasOwn(previous.animations, id))
      return compareNames()
  return false

  function compareNames() {
    const before = documentEffects(previous)
    const after = documentEffects(next)
    return (
      !jsonEquals(before.sounds.sort(), after.sounds.sort()) ||
      !jsonEquals(before.particles.sort(), after.particles.sort())
    )
  }
}

/** Changes the clips of the open file, and shows each change in the viewer. */
export function createAnimationDocument(
  options: Pick<
    ModelAnimationBindingOptions,
    | 'props'
    | 'animationDocument'
    | 'selectedAnimation'
    | 'activeAnimationPath'
    | 'modelResource'
    | 'applyAnimationEdit'
    | 'emitState'
    | 'undo'
    | 'redo'
  >,
  {
    viewer: timelineViewer,
    clock,
    transport,
    viewerClips
  }: {
    viewer: TimelineViewer
    clock: AnimationClock
    transport: AnimationTransport
    viewerClips: ViewerClips
  }
) {
  const { props, animationDocument, selectedAnimation, activeAnimationPath, modelResource } =
    options

  /** Gives the viewer the clips that changed. False if it has to load all of them again. */
  function patchViewer(previous: AnimationDocument | null, next: AnimationDocument) {
    const viewer = timelineViewer.current()
    if (!previous || !viewer?.upsertAnimation || !viewer.removeAnimation) return false
    for (const id of Object.keys(previous.animations))
      if (!Object.hasOwn(next.animations, id)) viewer.removeAnimation(id)
    for (const id in next.animations) {
      if (!Object.hasOwn(next.animations, id)) continue
      const clip = next.animations[id]!
      if (previous.animations[id] !== clip) viewer.upsertAnimation(id, toViewerAnimationClip(clip))
    }
    viewer.setAnimationPlaybackSpeed?.(clock.playbackSpeed())
    viewer.selectAnimation?.(selectedAnimation())
    if (effectsChanged(previous, next)) void viewerClips.refreshEffects(viewer, next)
    return true
  }

  // A rename commits the animation with its geometry in the same undo step.
  function apply(next: AnimationDocument, commit = options.applyAnimationEdit) {
    const isPatched = patchViewer(animationDocument(), next)
    commit(next)
    if (!isPatched) void viewerClips.reload({ play: transport.animatePlaying(), document: next })
    options.emitState()
  }

  /** The selected clip and its identifier. */
  function selected(): { id: string; clip: AnimationClip } | null {
    const id = selectedAnimation()
    const clip = id ? animationDocument()?.animations[id] : undefined
    return id && clip ? { id, clip } : null
  }

  function replaceClip(id: string, clip: AnimationClip) {
    const document = animationDocument()
    if (document) apply({ ...document, animations: { ...document.animations, [id]: clip } })
  }

  /** Edits of events and imports, which can go on while other edits are written. */
  const edits = new AnimationEditingSession({
    capture: () => {
      const document = animationDocument()
      if (!document) return null
      const path = activeAnimationPath()
      const { path: seed, context } = props
      const resource = modelResource()
      const animationId = selectedAnimation()
      return {
        document,
        animationId,
        isCurrent: () =>
          animationDocument() === document &&
          activeAnimationPath() === path &&
          props.path === seed &&
          props.context === context &&
          modelResource() === resource &&
          selectedAnimation() === animationId
      }
    },
    apply,
    undo: options.undo,
    redo: options.redo
  })

  return { apply, selected, replaceClip, edits }
}
export type EditedAnimation = ReturnType<typeof createAnimationDocument>
