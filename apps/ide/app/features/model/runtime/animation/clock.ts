import { createMemo, createSignal } from '@solidjs/signals'
import { inferredAnimationLength } from '@salplabs/editor-model'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'

/** Where the playhead is, how long the clip is, and which clips play. */
export function createAnimationClock(
  {
    storedModelView,
    sidePanel
  }: Pick<ModelAnimationBindingOptions, 'storedModelView' | 'sidePanel'>,
  { active }: { active: ActiveClip }
) {
  const storedTime = storedModelView.animateTime
  /** Selected clip playhead (seconds). */
  const [animateTime, setAnimateTime] = createSignal(
    typeof storedTime === 'number' ? storedTime : 0
  )
  const [animateLength, setAnimateLength] = createSignal(0)
  const [playbackSpeed, setPlaybackSpeed] = createSignal(1)
  /** Clips contributing to the additive stack (Blockbench-style), paused ones included. */
  const [playingAnimationIds, setPlayingAnimationIds] = createSignal<string[]>([])
  const [pausedAnimationIds, setPausedAnimationIds] = createSignal<string[]>([])

  const duration = createMemo(() => {
    const length = animateLength()
    if (length > 0) return length
    const clip = active.clip()
    const inferred = clip ? inferredAnimationLength(clip) : 0
    if (inferred > 0) return inferred
    // Empty clips still need a scrubbable range so timestamps can be added.
    return sidePanel() === 'animate' ? 1 : 0
  })

  return {
    animateTime,
    setAnimateTime,
    animateLength,
    setAnimateLength,
    duration,
    playbackSpeed,
    setPlaybackSpeed,
    playingAnimationIds,
    setPlayingAnimationIds,
    pausedAnimationIds,
    setPausedAnimationIds
  }
}
export type AnimationClock = ReturnType<typeof createAnimationClock>
