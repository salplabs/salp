import type { ModelViewerAnimationState } from '@salplabs/model-viewer/editor'
import type { Accessor, Setter } from '@solidjs/signals'
import { createMemo, getOwner } from '@solidjs/signals'
import { whenSettled } from '~/runtime/settled'

export type AnimationTransportViewer = {
  playAnimation?: (id: string, options?: { exclusive?: boolean }) => unknown
  pauseAnimation?: (id?: string) => void
  stopAnimation?: (id?: string) => unknown
  setClipPlaying?: (id: string, playing: boolean) => unknown
  seekAnimation?: (id: string, time: number) => unknown
  resetToBindPose?: () => void
  getAnimationState?: () => ModelViewerAnimationState
}

type AnimationTransportOptions = {
  selectedAnimation: Accessor<string | null>
  playingAnimationIds: Accessor<string[]>
  setPlayingAnimationIds: Setter<string[]>
  pausedAnimationIds: Accessor<string[]>
  setPausedAnimationIds: Setter<string[]>
  animateTime: Accessor<number>
  setAnimateTime: Setter<number>
  setAnimateLength: Setter<number>
  activeClip: () => { loop?: boolean | 'hold_on_last_frame' } | null
  duration: () => number
  getViewer: () => AnimationTransportViewer | null
  shouldRefreshOnTick?: () => boolean
  onRefresh?: () => void
  onChange?: () => void
}

/** Owns viewer playback bookkeeping and the lightweight timeline poller. */
export function useAnimationTransport(options: AnimationTransportOptions) {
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
      options.playingAnimationIds().includes(id) &&
      !options.pausedAnimationIds().includes(id)
    )
  })

  const timelinePlayhead = createMemo(() => {
    const length = options.duration()
    const time = Math.max(0, options.animateTime())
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

  function clampAnimateTime(time: number, length = options.duration()): number {
    const clamped = Math.max(0, time)
    return length > 0 ? Math.min(clamped, length) : clamped
  }

  function startAnimateTransport() {
    stopAnimateTransport()
    transportTimer = setInterval(() => {
      const state = options.getViewer()?.getAnimationState?.()
      if (!state) return
      if (state.length > 0) options.setAnimateLength(state.length)
      const length = state.length > 0 ? state.length : options.duration()
      let nextTime = Math.max(0, state.time)
      if (options.activeClip()?.loop === true && length > 0 && nextTime >= length) {
        const wrapped = nextTime % length
        nextTime = wrapped === 0 ? 0 : wrapped
      }
      options.setAnimateTime(nextTime)
      const { playingIds: playing, pausedIds: paused } = state
      const previous = options.playingAnimationIds()
      const previousPaused = options.pausedAnimationIds()
      options.setPlayingAnimationIds(playing)
      options.setPausedAnimationIds(paused)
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
    return options.playingAnimationIds().includes(id)
  }

  function isClipPaused(id: string) {
    return isClipMarkedPlaying(id) && options.pausedAnimationIds().includes(id)
  }

  function pauseSelectedAnimation() {
    const id = options.selectedAnimation()
    if (!id || !isClipMarkedPlaying(id)) return
    options.getViewer()?.pauseAnimation?.(id)
    const previous = options.pausedAnimationIds()
    const paused = previous.includes(id) ? previous : [...previous, id]
    options.setPausedAnimationIds(paused)
    if (options.playingAnimationIds().every(clip => paused.includes(clip))) stopAnimateTransport()
    publishPlayback()
  }

  function resumeSelectedAnimation() {
    const id = options.selectedAnimation()
    if (!id || !isClipPaused(id)) return
    const played = options.getViewer()?.playAnimation?.(id, { exclusive: false })
    if (played === false) return
    options.setPausedAnimationIds(options.pausedAnimationIds().filter(clipId => clipId !== id))
    startAnimateTransport()
    publishPlayback()
  }

  /** Stop clips together: a write shows in its signal only after a flush, so one call per clip would undo the last. */
  function stopAnimationClip(...ids: string[]) {
    if (!ids.length) return
    const viewer = options.getViewer()
    for (const id of ids) stopViewerAnimation(viewer, id)
    const playingAnimationIdsValue3 = options.playingAnimationIds()
    const playing = playingAnimationIdsValue3.filter(clipId => !ids.includes(clipId))
    const paused = options.pausedAnimationIds().filter(clipId => !ids.includes(clipId))
    options.setPlayingAnimationIds(playing)
    options.setPausedAnimationIds(paused)
    if (playing.length === 0) {
      stopAnimateTransport()
      options.setAnimateTime(0)
      for (const id of ids) viewer?.seekAnimation?.(id, 0)
      viewer?.resetToBindPose?.()
    } else if (playing.every(clipId => paused.includes(clipId))) {
      stopAnimateTransport()
    }
    publishPlayback()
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
    pauseSelectedAnimation,
    resumeSelectedAnimation,
    stopAnimationClip,
    stopSelectedAnimation
  }
}
