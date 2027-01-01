import type { AnimationClock } from './clock'
import type { ModelAnimationPreviewViewer } from '../../modelAnimationBindingTypes'
import type { Accessor } from '@solidjs/signals'
import { createMemo, createSignal, getOwner } from '@solidjs/signals'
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
  clock: Pick<AnimationClock, 'animateTime' | 'setAnimateTime' | 'setAnimateLength' | 'duration'>
  activeClip: () => { loop?: boolean | 'hold_on_last_frame' } | null
  getViewer: () => AnimationTransportViewer | null
  shouldRefreshOnTick?: () => boolean
  onRefresh?: () => void
  onChange?: () => void
}

/** Owns viewer playback bookkeeping and the lightweight timeline poller. */
export function useAnimationTransport(options: AnimationTransportOptions) {
  const { clock } = options
  // The viewer already returns both arrays on each tick. Keep those references and
  // release its event lists immediately.
  const [playingIds, setPlayingIds] = createSignal<string[]>([])
  const [pausedIds, setPausedIds] = createSignal<string[]>([])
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
    return id != null && playingIds().includes(id) && !pausedIds().includes(id)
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
      const previous = playingIds()
      const previousPaused = pausedIds()
      setPlayingIds(playing)
      setPausedIds(paused)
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
    return playingIds().includes(id)
  }

  function isClipPaused(id: string) {
    return isClipMarkedPlaying(id) && pausedIds().includes(id)
  }

  function pauseAnimation(id: string) {
    if (!isClipMarkedPlaying(id)) return
    options.getViewer()?.pauseAnimation?.(id)
    const paused = setPausedIds(previous => (previous.includes(id) ? previous : [...previous, id]))
    if (playingIds().every(clip => paused.includes(clip))) stopAnimateTransport()
    publishPlayback()
  }

  function resumeAnimation(id: string) {
    if (!isClipPaused(id)) return
    const played = options.getViewer()?.playAnimation?.(id, { exclusive: false })
    if (played === false) return
    setPausedIds(current => current.filter(clipId => clipId !== id))
    startAnimateTransport()
    publishPlayback()
  }

  function includeClip(id: string) {
    setPlayingIds(current => (current.includes(id) ? current : [...current, id]))
  }

  /** Keep only clips the new viewer can play, including those held on a frame. */
  function restoreStack(
    viewer: AnimationTransportViewer,
    loaded: string[],
    id: string,
    time: number,
    play = false
  ) {
    const playing = setPlayingIds(current => {
      const next = current.filter(id => loaded.includes(id))
      if (play && !next.includes(id)) next.push(id)
      return next
    })
    const paused = setPausedIds(current => current.filter(id => playing.includes(id)))
    for (const other of playing) viewer.setClipPlaying?.(other, true)
    viewer.seekAnimation?.(id, time)
    for (const other of paused) viewer.pauseAnimation?.(other)
    if (
      playing.includes(id) &&
      !paused.includes(id) &&
      viewer.playAnimation?.(id, { exclusive: false }) === false
    )
      return false
    if (playing.length > paused.length) startAnimateTransport()
    else stopAnimateTransport()
    return true
  }

  function clearStack() {
    setPlayingIds([])
    setPausedIds([])
    stopAnimateTransport()
  }

  function removeClips(...ids: string[]) {
    const playing = setPlayingIds(current => current.filter(id => !ids.includes(id)))
    const paused = setPausedIds(current => current.filter(id => !ids.includes(id)))
    if (playing.length === paused.length) stopAnimateTransport()
    return playing.length
  }

  function stopAnimationClip(...ids: string[]) {
    if (!ids.length) return
    const viewer = options.getViewer()
    for (const id of ids) stopViewerAnimation(viewer, id)
    if (!removeClips(...ids)) {
      clock.setAnimateTime(0)
      for (const id of ids) viewer?.seekAnimation?.(id, 0)
      viewer?.resetToBindPose?.()
    }
    publishPlayback()
  }

  /** Leave the posed bone where the gizmo put it, even when the last clip stops. */
  function stopForPose() {
    const id = options.selectedAnimation()
    if (!id || !animatePlaying()) return
    removeClips(id)
    stopViewerAnimation(options.getViewer(), id)
  }

  function stopSelectedAnimation() {
    const id = options.selectedAnimation()
    if (id) stopAnimationClip(id)
  }

  return {
    playingIds,
    includeClip,
    restoreStack,
    clearStack,
    removeClips,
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
