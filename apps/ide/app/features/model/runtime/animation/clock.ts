import { createMemo, createSignal } from '@solidjs/signals'
import { inferredAnimationLength } from '@salplabs/editor-model'
import type { ModelAnimationBindingOptions } from '../../modelAnimationBindingTypes'
import type { ActiveClip } from './activeClip'

/** Time, duration and playback speed of the selected clip. */
export function createAnimationClock(
  { initialTime, sidePanel }: Pick<ModelAnimationBindingOptions, 'initialTime' | 'sidePanel'>,
  { active }: { active: ActiveClip }
) {
  const [animateTime, setAnimateTime] = createSignal(initialTime)
  const [animateLength, setAnimateLength] = createSignal(0)
  const [playbackSpeed, setPlaybackSpeed] = createSignal(1)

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
    setPlaybackSpeed
  }
}
export type AnimationClock = ReturnType<typeof createAnimationClock>
