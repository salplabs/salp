import type { ModelViewerAnimationState } from '@salpland/model-viewer/editor'
import type { Signal } from '@solidjs/signals'
import { createMemo as computed, getOwner } from '@solidjs/signals'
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
  selectedAnimation: Signal<string | null>
  playingAnimationIds: Signal<string[]>
  pausedAnimationIds: Signal<string[]>
  animateTime: Signal<number>
  animateLength: Signal<number>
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

  const animatePlaying = computed(() => {
    const id = options.selectedAnimation[0]()
    return (
      id != null &&
      options.playingAnimationIds[0]().includes(id) &&
      !options.pausedAnimationIds[0]().includes(id)
    )
  })

  const timelinePlayhead = computed(() => {
    const length = options.duration()
    const time = Math.max(0, options.animateTime[0]())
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
      if (state.length > 0) options.animateLength[1](state.length)
      const length = state.length > 0 ? state.length : options.duration()
      let nextTime = Math.max(0, state.time)
      if (options.activeClip()?.loop === true && length > 0 && nextTime >= length) {
        const wrapped = nextTime % length
        nextTime = wrapped === 0 ? 0 : wrapped
      }
      options.animateTime[1](nextTime)
      const { playingIds: playing, pausedIds: paused } = state
      const previous = options.playingAnimationIds[0]()
      const previousPaused = options.pausedAnimationIds[0]()
      options.playingAnimationIds[1](playing)
      options.pausedAnimationIds[1](paused)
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
    return options.playingAnimationIds[0]().includes(id)
  }

  function isClipPaused(id: string) {
    return isClipMarkedPlaying(id) && options.pausedAnimationIds[0]().includes(id)
  }

  function pauseSelectedAnimation() {
    const id = options.selectedAnimation[0]()
    if (!id || !isClipMarkedPlaying(id)) return
    options.getViewer()?.pauseAnimation?.(id)
    const previous = options.pausedAnimationIds[0]()
    const paused = previous.includes(id) ? previous : [...previous, id]
    options.pausedAnimationIds[1](paused)
    if (options.playingAnimationIds[0]().every(clip => paused.includes(clip)))
      stopAnimateTransport()
    publishPlayback()
  }

  function resumeSelectedAnimation() {
    const id = options.selectedAnimation[0]()
    if (!id || !isClipPaused(id)) return
    const played = options.getViewer()?.playAnimation?.(id, { exclusive: false })
    if (played === false) return
    options.pausedAnimationIds[1](options.pausedAnimationIds[0]().filter(clipId => clipId !== id))
    startAnimateTransport()
    publishPlayback()
  }

  /** Stop clips together: a write shows in its signal only after a flush, so one call per clip would undo the last. */
  function stopAnimationClip(...ids: string[]) {
    if (!ids.length) return
    const viewer = options.getViewer()
    for (const id of ids) stopViewerAnimation(viewer, id)
    const playingAnimationIdsValue3 = options.playingAnimationIds[0]()
    const playing = playingAnimationIdsValue3.filter(clipId => !ids.includes(clipId))
    const paused = options.pausedAnimationIds[0]().filter(clipId => !ids.includes(clipId))
    options.playingAnimationIds[1](playing)
    options.pausedAnimationIds[1](paused)
    if (playing.length === 0) {
      stopAnimateTransport()
      options.animateTime[1](0)
      for (const id of ids) viewer?.seekAnimation?.(id, 0)
      viewer?.resetToBindPose?.()
    } else if (playing.every(clipId => paused.includes(clipId))) {
      stopAnimateTransport()
    }
    publishPlayback()
  }

  function stopSelectedAnimation() {
    const id = options.selectedAnimation[0]()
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
