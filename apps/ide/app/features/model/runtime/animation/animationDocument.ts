import {
  AnimationEditingSession,
  toViewerAnimationClips,
  type AnimationClip,
  type AnimationDocument
} from '@salplabs/editor-model'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'
import { collectSoundEffectNames } from '../../animationSounds'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { AnimationClock } from './clock'
import type { AnimationTransport } from './useAnimationTransport'
import type { TimelineViewer } from './viewer'
import type { ViewerClips } from './viewerClips'

/** Changes the clips of the open file, and shows each change in the viewer. */
export function createAnimationDocument(
  options: ModelAnimationBindingOptions,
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
    if (!jsonEquals(collectSoundEffectNames(previous).sort(), collectSoundEffectNames(next).sort()))
      return false
    const clips = toViewerAnimationClips(next)
    for (const id of Object.keys(previous.animations))
      if (!Object.hasOwn(next.animations, id)) viewer.removeAnimation(id)
    for (const [id, clip] of Object.entries(next.animations))
      if (previous.animations[id] !== clip) viewer.upsertAnimation(id, clips[id])
    viewer.setAnimationPlaybackSpeed?.(clock.playbackSpeed())
    viewer.selectAnimation?.(selectedAnimation())
    return true
  }

  function apply(next: AnimationDocument) {
    const isPatched = patchViewer(animationDocument(), next)
    options.applyAnimationEdit(next)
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
