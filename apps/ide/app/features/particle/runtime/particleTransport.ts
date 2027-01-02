import { createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'
import type { ParticleEditorActionState } from '../particleActions'
import type { createParticlePreviewPanel } from './createParticlePreviewPanel'
import type { ParticleTraces } from './particleTraces'

type ParticlePreviewHandle = ReturnType<typeof createParticlePreviewPanel>['exposed']
type PlaybackState = ReturnType<ParticlePreviewHandle['getParticlePlaybackState']>

type Playback = Pick<ParticleEditorActionState, 'playing' | 'time'>

export function savedParticlePlayback(session: Partial<Playback> | null): Playback | null {
  if (!session || !('playing' in session || 'time' in session)) return null
  return { playing: session.playing === true, time: Number(session.time ?? 0) }
}

type Options = {
  initial: Playback
  /** One particle's life, which the second clock runs over. */
  life: ParticleTraces['life']
  /** Whether that life belongs to a particle picked on the stage. */
  picked(): boolean
  /** The linked effect being looked at: its own clock starts when it does. */
  part(): { start: number; length: number } | null
  /** Publish transport state to the action bar. */
  emitState(): void
}

/** One simulated frame: scrubbing finer than this shows the same picture. */
const FRAME = 1 / 60

/**
 * Playback and its two clocks: effect time, and the age of one particle. The
 * preview panel owns the runtime; this follows its state for the transport,
 * timeline and action bar.
 */
export function createParticleTransport(options: Options) {
  const [preview, setPreview] = createSignal<ParticlePreviewHandle | null>(null)
  const state = () => preview()?.getParticlePlaybackState?.()
  const ready = createMemo(() => !!state()?.ready)
  /**
   * Follows a value of the preview once it is ready, and keeps the last one without it. Restoring
   * a session writes it before there is a preview, and a seek before the preview gets there.
   */
  const follow = <T>(initial: T, read: (state: PlaybackState) => T | undefined | null) => {
    const [value, write] = createSignal<T>((last = initial) =>
      ready() ? (read(state()!) ?? last) : last
    )
    return [value, write] as const
  }
  const [playing, writePlaying] = follow(options.initial.playing, state => state.playing)
  const [time, writeTime] = follow(options.initial.time, state => state.time)
  /** Seconds since the effect started, which keeps counting across loops. */
  const [elapsed, setElapsed] = follow(options.initial.time, state => state.elapsed)
  const duration = createMemo<number>((last = 10) => (ready() ? state()!.duration : last))
  const [projection] = follow<PlaybackState['projection']>('perspective', state => state.projection)
  const [cameraView, writeCameraView] = follow<ParticleEditorActionState['cameraView']>(
    'perspective',
    state => state.cameraView
  )
  const diagnostics = createMemo<PlaybackState['diagnostics']>((last = []) =>
    ready() ? state()!.diagnostics : last
  )
  /** What the project's index says, for as long as the preview has not decoded a texture. */
  const [indexedTexture, setIndexedTexture] = createSignal<string | null>(null)
  const texturePath = createMemo(() => (ready() ? state()!.texturePath : null) ?? indexedTexture())
  let scrubWasPlaying = false

  createEffect(
    () => [ready(), playing()],
    () => untrack(() => options.emitState()),
    { defer: true }
  )

  // The controls appear before the preview. Apply the same snapshot to the
  // preview once it mounts, leaving a restored camera in place.
  function prepareRestore(
    saved: Playback | null,
    view: ParticleEditorActionState['cameraView'],
    projection?: PlaybackState['projection']
  ) {
    if (saved) {
      writePlaying(saved.playing)
      writeTime(saved.time)
    }
    writeCameraView(view)
    return (hasCamera: boolean) => {
      const handle = preview()
      if (!hasCamera) {
        handle?.setCameraView?.(view)
        if (projection) handle?.setProjection?.(projection)
      }
      if (saved) return handle?.restoreParticlePlayback?.(saved.time, saved.playing)
    }
  }

  /** For actions that move the clock: the effect above only hears of playing and pausing. */
  async function run(action: (handle: ParticlePreviewHandle) => unknown) {
    const handle = preview()
    if (handle) await action(handle)
    options.emitState()
  }

  const toggle = async () => void (await preview()?.toggleParticlePlayback?.())
  const reset = () => run(handle => handle.resetParticlePlayback?.())
  const stop = () => run(handle => handle.stopParticlePlayback?.())
  const step = () => run(handle => handle.stepParticlePlayback?.())

  async function seek(value: number) {
    if (!Number.isFinite(value)) return
    const frame = Math.round(value / FRAME) * FRAME
    const target = Math.max(0, Math.min(duration(), frame))
    writeTime(target)
    setElapsed(target)
    await run(handle => handle.seekParticle?.(target))
  }

  /** Go to a moment that may lie past the open file's own length. */
  async function seekElapsed(target: number) {
    if (!Number.isFinite(target)) return
    setElapsed(target)
    await run(handle => handle.seekParticle?.(target, false))
  }

  /** The first clock: the effect whose recipe is shown, from its own start. */
  const clock = {
    at() {
      const part = options.part()
      if (!part) return time()
      // Its first run can outlast a loop of the open file, whose own time then starts over.
      const first = elapsed() - part.start
      return Math.max(0, first <= part.length ? first : Math.min(part.length, time() - part.start))
    },
    length: () => options.part()?.length ?? duration(),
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
    const since = elapsed() - partStart() - life.bornAt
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
    scrubWasPlaying = playing()
    if (scrubWasPlaying) await preview()?.pauseParticlePlayback?.()
  }

  async function finishScrub() {
    if (scrubWasPlaying) await preview()?.resumeParticlePlayback?.()
    else options.emitState()
    scrubWasPlaying = false
  }

  return {
    preview,
    setPreview,
    ready,
    playing,
    prepareRestore,
    time,
    clock,
    age,
    duration,
    projection,
    cameraView,
    diagnostics,
    texturePath,
    setTexturePath: setIndexedTexture,
    toggle,
    reset,
    stop,
    step,
    seek,
    seekAge,
    startScrub,
    finishScrub
  }
}

export type ParticleTransport = ReturnType<typeof createParticleTransport>
