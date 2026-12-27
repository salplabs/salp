import { createEffect, createSignal, untrack, type StoreSetter } from '@solidjs/signals'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type { ParticleEditorActionState } from '../particleActions'
import { copyParticlePreviewSettings, type ParticlePreviewSettings } from '../types'
import type { createParticlePreviewPanel } from './createParticlePreviewPanel'
import type { ParticleTraces } from './particleTraces'

type ParticlePreviewHandle = ReturnType<typeof createParticlePreviewPanel>['exposed']

type Options = {
  previewSettings: ParticlePreviewSettings
  setPreviewSettings: StoreSetter<ParticlePreviewSettings>
  initial: { playing: boolean; time: number }
  /** One particle's life, which the second clock runs over. */
  life: ParticleTraces['life']
  /** Whether that life belongs to a particle picked on the stage. */
  picked(): boolean
  /** The linked effect being looked at: its own clock starts when it does. */
  part(): { start: number; length: number } | null
  /** Publish transport state to the action bar. */
  emitState(patch?: Partial<ParticleEditorActionState>): void
  saveSession(): void
}

/** One simulated frame: scrubbing finer than this shows the same picture. */
const FRAME = 1 / 60

/**
 * Playback and its two clocks: effect time, and the age of one particle. The
 * preview panel owns the runtime; this mirrors its state for the transport,
 * timeline and action bar, and keeps preview-only settings out of the file.
 */
export function createParticleTransport(options: Options) {
  const preview = createSignal<ParticlePreviewHandle | null>(null)
  const ready = createSignal(false)
  const playing = createSignal(options.initial.playing)
  const time = createSignal(options.initial.time)
  /** Seconds since the effect started, which keeps counting across loops. */
  const elapsed = createSignal(options.initial.time)
  const duration = createSignal(10)
  const projection = createSignal<'perspective' | 'orthographic'>('perspective')
  const cameraView = createSignal<ParticleEditorActionState['cameraView']>('perspective')
  const diagnostics = createSignal<NonNullable<ParticleEditorActionState['diagnostics']>>([])
  const texturePath = createSignal<string | null>(null)
  let reported: { ready: boolean; playing: boolean } | undefined
  let scrubWasPlaying = false

  createEffect(
    () => copyParticlePreviewSettings(options.previewSettings),
    previewSettings =>
      untrack(() => {
        options.saveSession()
        options.emitState({ previewSettings })
      }),
    { defer: true }
  )

  /** Pull the preview's state; cheap, so it also runs on a short interval. */
  function sync(publish = false) {
    const state = preview[0]()?.getParticlePlaybackState?.()
    if (!state) return
    const changed =
      !reported ||
      reported.ready !== state.ready ||
      (state.ready && reported.playing !== state.playing)
    reported = { ready: state.ready, playing: state.playing }
    if (ready[0]() !== state.ready) ready[1](state.ready)
    if (!state.ready) {
      if (playing[0]()) playing[1](false)
      if (publish || changed) options.emitState(state as Partial<ParticleEditorActionState>)
      return
    }
    if (playing[0]() !== state.playing) playing[1](state.playing)
    if (time[0]() !== state.time) time[1](state.time)
    if (elapsed[0]() !== state.elapsed) elapsed[1](state.elapsed)
    if (duration[0]() !== state.duration) duration[1](state.duration)
    projection[1](state.projection)
    if (state.cameraView && cameraView[0]() !== state.cameraView) cameraView[1](state.cameraView)
    if (!jsonEquals(diagnostics[0](), state.diagnostics ?? []))
      diagnostics[1](state.diagnostics ?? [])
    if (state.texturePath && texturePath[0]() !== state.texturePath)
      texturePath[1](state.texturePath)
    if (publish || changed) options.emitState(state as Partial<ParticleEditorActionState>)
  }

  async function run(action: (handle: ParticlePreviewHandle) => unknown) {
    const handle = preview[0]()
    if (handle) await action(handle)
    sync(true)
  }

  const toggle = () => run(handle => handle.toggleParticlePlayback?.())
  const reset = () => run(handle => handle.resetParticlePlayback?.())
  const stop = () => run(handle => handle.stopParticlePlayback?.())
  const step = () => run(handle => handle.stepParticlePlayback?.())

  async function seek(value: number) {
    if (!Number.isFinite(value)) return
    const frame = Math.round(value / FRAME) * FRAME
    const target = Math.max(0, Math.min(duration[0](), frame))
    time[1](target)
    elapsed[1](target)
    await run(handle => handle.seekParticle?.(target))
  }

  /** Go to a moment that may lie past the open file's own length. */
  async function seekElapsed(target: number) {
    if (!Number.isFinite(target)) return
    elapsed[1](target)
    await run(handle => handle.seekParticle?.(target, false))
  }

  /** The first clock: the effect whose recipe is shown, from its own start. */
  const clock = {
    at() {
      const part = options.part()
      if (!part) return time[0]()
      // Its first run can outlast a loop of the open file, whose own time then starts over.
      const first = elapsed[0]() - part.start
      return Math.max(
        0,
        first <= part.length ? first : Math.min(part.length, time[0]() - part.start)
      )
    },
    length: () => options.part()?.length ?? duration[0](),
    seek(value: number) {
      const part = options.part()
      return part
        ? seekElapsed(part.start + Math.max(0, Math.min(part.length, value)))
        : seek(value)
    }
  }
  const partStart = () => options.part()?.start ?? 0

  /**
   * The age the second clock shows. Without a picked particle it repeats a
   * typical life while the effect plays, since particles of every age are alive.
   */
  function age() {
    const life = options.life()
    if (!life || life.lifetime <= 0) return 0
    const since = elapsed[0]() - partStart() - life.bornAt
    if (options.picked() || (since >= 0 && since <= life.lifetime))
      return Math.max(0, Math.min(life.lifetime, since))
    return ((since % life.lifetime) + life.lifetime) % life.lifetime
  }

  /** Move the stage to when that particle is `value` seconds old. */
  async function seekAge(value: number) {
    const life = options.life()
    if (!life || !Number.isFinite(value)) return
    // Its last frame alive, not the frame that removes it.
    const last = Math.max(0, life.lifetime - FRAME)
    await seekElapsed(partStart() + life.bornAt + Math.max(0, Math.min(last, value)))
  }

  async function startScrub() {
    scrubWasPlaying = playing[0]()
    if (scrubWasPlaying) await preview[0]()?.pauseParticlePlayback?.()
    sync()
  }

  async function finishScrub() {
    if (scrubWasPlaying) await preview[0]()?.resumeParticlePlayback?.()
    scrubWasPlaying = false
    sync(true)
  }

  function updateSetting<K extends keyof ParticlePreviewSettings>(
    key: K,
    value: ParticlePreviewSettings[K]
  ) {
    options.setPreviewSettings(draft => {
      draft[key] = value
    })
  }

  return {
    preview,
    ready,
    playing,
    time,
    clock,
    age,
    duration,
    projection,
    cameraView,
    diagnostics,
    texturePath,
    sync,
    toggle,
    reset,
    stop,
    step,
    seek,
    seekAge,
    startScrub,
    finishScrub,
    updateSetting
  }
}

export type ParticleTransport = ReturnType<typeof createParticleTransport>
