import { createSignal, type Setter } from '@solidjs/signals'
import { createParticleSeekController } from '@salplabs/editor-particle'
import type { ParticleRuntime } from '@salplabs/particle-renderer'
import type { PreviewBinding } from '~/workbench/studio/runtime/featureRuntime'
import type { ParticlePreviewPanelProps } from './particlePreviewContracts'

/** Whether anything that ends on its own is still visible. A looping part would never end. */
export function hasPartsToFinish({ effects }: Pick<ParticleRuntime, 'effects'>): boolean {
  for (const effect of effects)
    if (effect.activeParticleCount && effect.definition.lifetimeMode !== 'looping') return true
  return false
}

export function createParticlePreviewPlayback(
  props: Pick<ParticlePreviewPanelProps, 'initialPlaying' | 'effectDuration'>,
  runtimeSession: PreviewBinding<ParticleRuntime>,
  requestFrame: () => void,
  setError: Setter<string | null>
) {
  const runtime = runtimeSession.snapshot
  const [playing, setPlaying] = createSignal(props.initialPlaying ?? true)
  const [previewTime, setPreviewTime] = createSignal(0)
  const [previewDuration, setPreviewDuration] = createSignal(10)
  const duration = () => props.effectDuration ?? previewDuration()
  let pendingPlayback: { time: number; playing: boolean } | null =
    props.initialPlaying === undefined ? null : { time: 0, playing: props.initialPlaying }
  let playbackGeneration = 0
  const seekController = createParticleSeekController(async time => {
    const active = runtime()
    if (!active) return
    const generation = runtimeSession.generation()
    const playbackToken = playbackGeneration
    const current = () =>
      runtimeSession.isCurrent(generation) &&
      runtime() === active &&
      playbackToken === playbackGeneration
    await active.seek(time, current)
    if (!current()) return
    if (!playing()) active.pause()
    setPreviewTime(active.effects.values().next().value?.timeSeconds ?? time)
    requestFrame()
  })

  function cancelSeek() {
    playbackGeneration++
    seekController.cancel()
  }

  async function restart(play: boolean) {
    const active = runtime()
    if (!active) return
    cancelSeek()
    await active.reset(play)
    if (runtime() !== active) return
    setPlaying(play)
    setPreviewTime(0)
    requestFrame()
  }

  /** Start over without a visible stop, for a one-shot effect on repeat. */
  let replaying = false
  async function replayPlayback() {
    const active = runtime()
    if (!active || replaying) return
    replaying = true
    try {
      await active.reset()
    } finally {
      replaying = false
    }
  }

  async function seekPlayback(time: number, clampToDuration = true) {
    const active = runtime()
    if (!active) return false
    const playbackToken = playbackGeneration
    const target = Math.max(0, clampToDuration ? Math.min(duration(), time) : time)
    setPreviewTime(target)
    try {
      const completed = await seekController.request(target)
      if (!completed || playbackToken !== playbackGeneration || runtime() !== active) return false
      return true
    } catch (err) {
      if (playbackToken === playbackGeneration && runtime() === active)
        setError(err instanceof Error ? err.message : String(err))
      return false
    }
  }

  async function stepPlayback() {
    const active = runtime()
    const effect = active?.effects.values().next().value
    if (!active || !effect) return
    await pausePlayback()
    if (runtime() !== active) return
    // Frame stepping continues across loops; timeline scrubbing uses absolute targets.
    await seekPlayback(effect.elapsedTimeSeconds + active.getFixedStep(), false)
  }

  async function restoreParticlePlayback(time: number, isPlaying: boolean) {
    pendingPlayback = { time, playing: isPlaying }
    setPlaying(isPlaying)
    const active = runtime()
    if (!active) return
    pendingPlayback = null
    const completed = await seekPlayback(time)
    if (!completed || runtime() !== active) return
    if (!isPlaying) active.pause()
    else active.resume()
    setPlaying(isPlaying)
  }

  async function pausePlayback() {
    const active = runtime()
    if (!active) return
    active.pause()
    setPlaying(false)
  }

  async function resumePlayback() {
    const active = runtime()
    if (!active) return
    active.resume()
    setPlaying(true)
  }

  function preserve() {
    return (pendingPlayback ??= { time: previewTime(), playing: playing() })
  }

  function detach() {
    cancelSeek()
    setPlaying(props.initialPlaying ?? true)
  }

  return {
    playing,
    setPlaying,
    previewTime,
    setPreviewTime,
    duration,
    setPreviewDuration,
    preserve,
    detach,
    replayPlayback,
    get pending() {
      return pendingPlayback
    },
    restored(restore: { time: number; playing: boolean }) {
      setPlaying(restore.playing)
      setPreviewTime(restore.time)
      pendingPlayback = null
    },
    commands: {
      toggleParticlePlayback: () => {
        if (playing()) return pausePlayback()
        const active = runtime()
        const effect = active?.effects.values().next().value
        if (active && effect?.finished && !hasPartsToFinish(active)) return restart(true)
        return resumePlayback()
      },
      stopParticlePlayback: () => restart(false),
      resetParticlePlayback: () => restart(playing()),
      pauseParticlePlayback: pausePlayback,
      resumeParticlePlayback: resumePlayback,
      seekParticle: seekPlayback,
      stepParticlePlayback: stepPlayback,
      restoreParticlePlayback
    }
  }
}

export type ParticlePreviewPlayback = ReturnType<typeof createParticlePreviewPlayback>
