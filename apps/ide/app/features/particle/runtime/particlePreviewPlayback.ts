import type { Accessor } from '@solidjs/signals'
import type { createParticleSeekController } from '@salpland/editor-particle'
import type { ParticleRuntime } from '@salpland/particle-renderer/three'
import type { StudioCell } from '../../studio/runtime/types'

type Context = {
  runtime: Accessor<ParticleRuntime | null>
  playing: StudioCell<boolean>
  cancelSeek: () => void
  previewTime: StudioCell<number>
  playbackGeneration: number
  previewDuration: () => number
  seekController: ReturnType<typeof createParticleSeekController>
  error: StudioCell<string | null>
  pendingPlayback: { time: number; playing: boolean } | null
  /** Draws what the runtime holds now, which a paused stage does not do by itself. */
  requestFrame: () => void
}
/** Shared particle preview playback algorithms, retaining the controller's single state owner. */
export function createParticlePreviewPlayback(bindings: Context) {
  async function togglePlayback() {
    const active = bindings.runtime()
    if (!active) return
    if (bindings.playing[0]()) {
      active.pause()
      bindings.playing[1](false)
      return
    }
    await active.play()
    bindings.playing[1](true)
  }

  async function resetPlayback() {
    const active = bindings.runtime()
    if (!active) return
    bindings.cancelSeek()
    const wasPlaying = bindings.playing[0]()
    await active.reset()
    if (wasPlaying) await active.play()
    else active.pause()
    bindings.playing[1](wasPlaying)
    bindings.previewTime[1](0)
    bindings.requestFrame()
  }

  /** Start over without a visible stop, for a one-shot effect on repeat. */
  let replaying = false
  async function replayPlayback() {
    const active = bindings.runtime()
    if (!active || replaying) return
    replaying = true
    try {
      await active.reset()
      if (bindings.runtime() === active && bindings.playing[0]()) await active.play()
    } finally {
      replaying = false
    }
  }

  async function stopPlayback() {
    const active = bindings.runtime()
    if (!active) return
    bindings.cancelSeek()
    await active.reset()
    active.pause()
    bindings.playing[1](false)
    bindings.previewTime[1](0)
    bindings.requestFrame()
  }

  async function seekPlayback(time: number, clampToDuration = true) {
    const active = bindings.runtime()
    if (!active) return false
    const playbackToken = bindings.playbackGeneration
    const target = Math.max(0, clampToDuration ? Math.min(bindings.previewDuration(), time) : time)
    bindings.previewTime[1](target)
    try {
      const completed = await bindings.seekController.request(target)
      if (
        !completed ||
        playbackToken !== bindings.playbackGeneration ||
        bindings.runtime() !== active
      )
        return false
      return true
    } catch (err) {
      if (playbackToken === bindings.playbackGeneration && bindings.runtime() === active)
        bindings.error[1](err instanceof Error ? err.message : String(err))
      return false
    }
  }

  async function stepPlayback() {
    const active = bindings.runtime()
    const effect = [...(active?.effects ?? [])][0]
    if (!active || !effect) return
    await pausePlayback()
    // Frame stepping continues across loops; timeline scrubbing uses absolute targets.
    await seekPlayback(effect.elapsedTimeSeconds + active.getFixedStep(), false)
  }

  async function restoreParticlePlayback(time: number, isPlaying: boolean) {
    bindings.pendingPlayback = { time, playing: isPlaying }
    bindings.playing[1](isPlaying)
    const active = bindings.runtime()
    if (!active) return
    bindings.pendingPlayback = null
    const completed = await seekPlayback(time)
    if (!completed || bindings.runtime() !== active) return
    if (!isPlaying) active.pause()
    else await active.play()
    bindings.playing[1](isPlaying)
  }

  async function pausePlayback() {
    const active = bindings.runtime()
    if (!active) return
    active.pause()
    bindings.playing[1](false)
  }

  async function resumePlayback() {
    const active = bindings.runtime()
    if (!active) return
    await active.play()
    bindings.playing[1](true)
  }

  return {
    togglePlayback,
    resetPlayback,
    replayPlayback,
    stopPlayback,
    seekPlayback,
    stepPlayback,
    pausePlayback,
    restoreParticlePlayback,
    resumePlayback
  }
}
