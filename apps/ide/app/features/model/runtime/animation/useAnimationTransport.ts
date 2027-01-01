import type { AnimationClock } from './clock'
import type { ModelAnimationPreviewViewer } from '../../modelAnimationBindingTypes'
import type { Accessor } from '@solidjs/signals'
import { createMemo, getOwner } from '@solidjs/signals'
import { whenSettled } from '~/shared/settled'

type AnimationTransportViewer = Pick<
  ModelAnimationPreviewViewer,
  | 'playAnimation'
  | 'pauseAnimation'
  | 'stopAnimation'
  | 'setClipPlaying'
  | 'seekAnimation'
  | 'resetToBindPose'
  | 'getAnimationState'
>

type AnimationTransportOptions = {
  selectedAnimation: Accessor<string | null>
  clock: Pick<
    AnimationClock,
    | 'playingAnimationIds'
    | 'setPlayingAnimationIds'
    | 'pausedAnimationIds'
    | 'setPausedAnimationIds'
    | 'animateTime'
    | 'setAnimateTime'
    | 'setAnimateLength'
    | 'duration'
  >
  activeClip: () => { loop?: boolean | 'hold_on_last_frame' } | null
  getViewer: () => AnimationTransportViewer | null
  shouldRefreshOnTick?: () => boolean
  onRefresh?: () => void
  onChange?: () => void
}

/** Owns viewer playback bookkeeping and the lightweight timeline poller. */
export function useAnimationTransport(options: AnimationTransportOptions) {
  const { clock } = options
  const owner = getOwner()
  function publishPlayback() {
    void whenSettled(
      () => {
        options.onRefresh?.()
        options.onChange?.()
      },
      { owner }
    )
  }

  let transportTimer: ReturnType<typeof setInterval> | null = null

  const animatePlaying = createMemo(() => {
    const id = options.selectedAnimation()
    return (
      id != null &&
      clock.playingAnimationIds().includes(id) &&
      !clock.pausedAnimationIds().includes(id)
    )
  })

  const timelinePlayhead = createMemo(() => {
    const length = clock.duration()
    const time = Math.max(0, clock.animateTime())
    if (length <= 0) return time
    if (options.activeClip()?.loop === true) {
      if (time < length) return time
      const wrapped = time % length
      return wrapped === 0 ? length : wrapped
    }
    return Math.min(time, length)
  })

  function stopViewerAnimation(viewer: AnimationTransportViewer | null, id?: string) {
    if (viewer?.stopAnimation) viewer.stopAnimation(id)
    else if (id && viewer?.setClipPlaying) viewer.setClipPlaying(id, false)
    else viewer?.pauseAnimation?.(id)
  }

  function stopAnimateTransport() {
    if (transportTimer) {
      clearInterval(transportTimer)
      transportTimer = null
    }
  }

  function clampAnimateTime(time: number, length = clock.duration()): number {
    const clamped = Math.max(0, time)
    return length > 0 ? Math.min(clamped, length) : clamped
  }

  function startAnimateTransport() {
    stopAnimateTransport()
    transportTimer = setInterval(() => {
      const state = options.getViewer()?.getAnimationState?.()
      if (!state) return
      if (state.length > 0) clock.setAnimateLength(state.length)
      const length = state.length > 0 ? state.length : clock.duration()
      let nextTime = Math.max(0, state.time)
      if (options.activeClip()?.loop === true && length > 0 && nextTime >= length) {
        const wrapped = nextTime % length
        nextTime = wrapped === 0 ? 0 : wrapped
      }
      clock.setAnimateTime(nextTime)
      const { playingIds: playing, pausedIds: paused } = state
      const previous = clock.playingAnimationIds()
      const previousPaused = clock.pausedAnimationIds()
      clock.setPlayingAnimationIds(playing)
      clock.setPausedAnimationIds(paused)
      if (playing.length === paused.length) stopAnimateTransport()
      if (
        paused.some(id => !previousPaused.includes(id)) ||
        previous.some(id => !playing.includes(id))
      ) {
        publishPlayback()
        return
      }
      if (options.shouldRefreshOnTick?.()) options.onRefresh?.()
    }, 100)
  }

  function isClipMarkedPlaying(id: string) {
    return clock.playingAnimationIds().includes(id)
  }

  function isClipPaused(id: string) {
    return isClipMarkedPlaying(id) && clock.pausedAnimationIds().includes(id)
  }

  function pauseAnimation(id: string) {
    if (!isClipMarkedPlaying(id)) return
    options.getViewer()?.pauseAnimation?.(id)
    const previous = clock.pausedAnimationIds()
    const paused = previous.includes(id) ? previous : [...previous, id]
    clock.setPausedAnimationIds(paused)
    if (clock.playingAnimationIds().every(clip => paused.includes(clip))) stopAnimateTransport()
    publishPlayback()
  }

  function resumeAnimation(id: string) {
    if (!isClipPaused(id)) return
    const played = options.getViewer()?.playAnimation?.(id, { exclusive: false })
    if (played === false) return
    clock.setPausedAnimationIds(clock.pausedAnimationIds().filter(clipId => clipId !== id))
    startAnimateTransport()
    publishPlayback()
  }

  /** Stop clips together: a write shows in its signal only after a flush, so one call per clip would undo the last. */
  function stopAnimationClip(...ids: string[]) {
    if (!ids.length) return
    const viewer = options.getViewer()
    for (const id of ids) stopViewerAnimation(viewer, id)
    const playing = clock.playingAnimationIds().filter(clipId => !ids.includes(clipId))
    const paused = clock.pausedAnimationIds().filter(clipId => !ids.includes(clipId))
    clock.setPlayingAnimationIds(playing)
    clock.setPausedAnimationIds(paused)
    if (playing.length === 0) {
      stopAnimateTransport()
      clock.setAnimateTime(0)
      for (const id of ids) viewer?.seekAnimation?.(id, 0)
      viewer?.resetToBindPose?.()
    } else if (playing.every(clipId => paused.includes(clipId))) {
      stopAnimateTransport()
    }
    publishPlayback()
  }

  /** Leave the posed bone where the gizmo put it, even when the last clip stops. */
  function stopForPose() {
    const id = options.selectedAnimation()
    if (!id || !animatePlaying()) return
    const remaining = clock.playingAnimationIds().filter(other => other !== id)
    clock.setPlayingAnimationIds(remaining)
    stopViewerAnimation(options.getViewer(), id)
    if (!remaining.length) stopAnimateTransport()
  }

  function stopSelectedAnimation() {
    const id = options.selectedAnimation()
    if (id) stopAnimationClip(id)
  }

  return {
    animatePlaying,
    timelinePlayhead,
    stopViewerAnimation,
    stopAnimateTransport,
    startAnimateTransport,
    clampAnimateTime,
    isClipMarkedPlaying,
    isClipPaused,
    pauseAnimation,
    resumeAnimation,
    stopAnimationClip,
    stopForPose,
    stopSelectedAnimation
  }
}
export type AnimationTransport = ReturnType<typeof useAnimationTransport>
