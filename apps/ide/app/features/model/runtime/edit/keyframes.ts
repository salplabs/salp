import { copyKeyframes, pasteKeyframes, removeKeyframeAt } from '@salplabs/editor-model'
import type { ModelAnimationBinding } from '../animation/useModelAnimationBinding'
import type { IsElementLocked } from './locks'
import type { OpenAnimation } from './openAnimation'
import type { ModelEditState } from './state'

/** Copies, pastes and deletes the selected keys, which Animate does instead of editing geometry. */
export function createKeyframeCommands({
  state: { selection, keyframeClipboard, setKeyframeClipboard },
  openAnimation: { setAnimateStatus },
  animation,
  isElementLocked,
  emitState
}: {
  state: ModelEditState
  openAnimation: OpenAnimation
  animation: ModelAnimationBinding
  isElementLocked: IsElementLocked
  emitState: () => void
}) {
  const { keys, clock, timeline } = animation

  /** The keys to copy: those of the marker, or the one of the selected bone. */
  function target() {
    const marker = keys.marker()
    const bone = selection.selectedBoneName()
    const time = keys.time() ?? marker?.time
    const bones = marker?.bones.length ? marker.bones : bone ? [bone] : []
    return time !== undefined && bones.length ? { bones, time } : null
  }

  return {
    canCopy: () => target() !== null,
    canPaste: () => keyframeClipboard() !== null,

    copy(): boolean {
      const clip = animation.selectedClip()?.clip
      const from = target()
      const copied = clip && from && copyKeyframes(clip, from.bones, from.time)
      if (!copied) return false
      setKeyframeClipboard(copied)
      const bones = Object.keys(copied)
      setAnimateStatus(
        `Copied ${bones.length === 1 ? bones[0] : `${bones.length} bones`} at ${from.time.toFixed(2)}s`
      )
      return true
    },

    /** Pastes at the playhead. The key of a single bone goes to the selected bone. */
    paste(): boolean {
      const selected = animation.selectedClip()
      const copied = keyframeClipboard()
      if (!selected || !copied) return false
      const time = Math.round(clock.animateTime() * 100) / 100
      const bone = selection.selectedBoneName()
      const lockedBones = [...Object.keys(copied), ...(bone ? [bone] : [])].filter(name =>
        isElementLocked(name)
      )
      animation.replaceClip(
        selected.id,
        pasteKeyframes(selected.clip, copied, time, { target: bone, lockedBones })
      )
      keys.setTime(time)
      timeline.onAnimateSeek(time)
      emitState()
      return true
    },

    remove() {
      const marker = keys.marker()
      if (marker) {
        timeline.onAnimateRemoveMarker(marker)
        return
      }
      const selected = animation.selectedClip()
      const bone = selection.selectedBoneName()
      const time = keys.time()
      if (!selected || !bone || time === null || isElementLocked(bone)) return
      animation.replaceClip(selected.id, removeKeyframeAt(selected.clip, time, [bone]))
      timeline.clearSelectedKeyframe()
      emitState()
    }
  }
}
export type KeyframeCommands = ReturnType<typeof createKeyframeCommands>
