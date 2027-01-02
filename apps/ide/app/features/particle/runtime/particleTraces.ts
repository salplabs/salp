import { createEffect, createSignal, onCleanup, untrack, type Accessor } from '@solidjs/signals'
import {
  copyParticlePreviewSettings,
  inferParticleDuration,
  type ParticlePreviewSettings
} from '@salplabs/editor-particle'
import type { ParticleConfig, ParticleDocument } from '@salplabs/particle-renderer/core'
import type {
  ParticleEffectTrace,
  ParticleLife,
  ParticlePath,
  ParticleTraceInput
} from '@salplabs/particle-renderer'
import type { Object3D } from '@salplabs/scene'
import { createParticleStageRun, type FiredEffect, type LocatorTrack } from './particleStageScene'

/** Longest stretch of effect time to simulate ahead of the stage. */
export const TRACE_LIMIT_SECONDS = 20

/** A run of its own for the simulator, as the stage plays the same effect. */
export function particleTraceInput(options: {
  document: ParticleDocument
  config: ParticleConfig
  run: ReturnType<typeof createParticleStageRun>
  anchor: Object3D
  /** How another effect starts this one; without it, it runs by itself. */
  fired: FiredEffect | null
  duration: number
  isCurrent(): boolean
  follows?(id: number): boolean
}): ParticleTraceInput {
  const { run, fired } = options
  const one = /^particle(_with_velocity)?$/i.exec(fired?.event.type ?? '')
  return {
    document: options.document,
    runtime: run.runtime,
    instance: run.instance(options.config, options.anchor, fired),
    duration: options.duration,
    isCurrent: options.isCurrent,
    follows: options.follows,
    ...(one ? { emitOne: { velocity: one[1] ? fired!.event.velocity : undefined } } : {})
  }
}

/** A run, and how the emitter moved during it. */
type StageTrace = ParticleEffectTrace & Pick<ParticlePreviewSettings, 'movement'>

export type ParticleTraces = {
  effect(): StageTrace | null
  life(): ParticlePath | null
  /**
   * When every particle of a one-shot effect is gone, or `null` while some
   * live on or the emitter loops.
   */
  endsAt(): number | null
  /** Whether the first run is over, so what is missing stays missing. */
  settled(): boolean
}

/**
 * What the effect does over time, computed ahead of the stage: how many
 * particles live when, and one particle's whole life. Both clocks of the
 * Timeline and the path on the stage read it.
 */
export function createParticleTraces(options: {
  path: () => string
  source: Accessor<Record<string, unknown> | null>
  config: Accessor<ParticleConfig | null>
  settings: ParticlePreviewSettings
  /** Where the entity's locator is over time, when the effect is attached to one. */
  locator: Accessor<LocatorTrack | null>
  /** The particle picked on the stage, or `null` to follow a typical one. */
  picked: Accessor<number | null>
  /** How another effect starts this one, when it is a linked effect. */
  fired?: Accessor<FiredEffect | null>
}): ParticleTraces {
  const [effect, setEffect] = createSignal<StageTrace | null>(null)
  const [life, setLife] = createSignal<ParticlePath | null>(null)
  const [settled, setSettled] = createSignal(false)
  let generation = 0
  let timer: ReturnType<typeof setTimeout> | null = null

  /** Every setting that changes the simulation; display settings are left out. */
  const simulated = () => {
    const { movement, parentMode, groundCollision, block, loop, spawnCount, spawnInterval } =
      options.settings
    const variables = { ...options.settings.variables }
    const queries = { ...options.settings.queries }
    const tracks = { ...options.settings.tracks }
    return JSON.stringify([
      movement,
      parentMode,
      groundCollision,
      block,
      loop,
      spawnCount,
      spawnInterval,
      variables,
      queries,
      tracks
    ])
  }

  async function run(picked: number | null) {
    const token = ++generation
    const source = options.source()
    const config = options.config()
    if (!source || !config || !source.particle_effect) {
      setEffect(null)
      setLife(null)
      // Without a source, the effect is still being read.
      setSettled(!!source)
      return
    }
    const [{ Group }, { traceParticleEffect, traceParticlePath }] = await Promise.all([
      import('~/workbench/preview/scenePrimitives'),
      import('@salplabs/particle-renderer')
    ])
    if (token !== generation) return
    const locator = options.locator()
    const settings = untrack(() => copyParticlePreviewSettings(options.settings))
    const fired = options.fired?.() ?? null
    const input = (duration: number, follows?: (id: number) => boolean) =>
      particleTraceInput({
        document: { path: options.path(), source },
        config,
        run: createParticleStageRun(settings, locator),
        anchor: new Group(),
        fired,
        duration,
        isCurrent: () => token === generation,
        follows
      })
    try {
      const duration = Math.min(TRACE_LIMIT_SECONDS, inferParticleDuration(config) + 1)
      const follows = (id: number) => (picked === null ? id < TYPICAL_AMONG : id === picked)
      const { path: readPath, ...traced } = await traceParticleEffect(input(duration, follows))
      if (token !== generation) return
      const id = picked ?? typicalLife(traced)?.id
      const life = id === undefined ? undefined : traced.lives[id]
      // Only expand a complete path. A later loop may not even have spawned this particle yet.
      let path = life && life.diedAt !== null ? readPath(life.id) : null
      if (id !== undefined && !path) {
        const until = life ? life.bornAt + life.lifetime + 1 : TRACE_LIMIT_SECONDS * 3
        path = await traceParticlePath(input(until), id)
      }
      if (token !== generation) return
      setEffect({ ...traced, movement: settings.movement })
      setLife(path)
      setSettled(true)
    } catch {
      // The stage reports what is wrong with the effect; there is nothing to draw here.
      if (token !== generation) return
      setEffect(null)
      setLife(null)
      setSettled(true)
    }
  }

  createEffect(
    () =>
      [
        options.source(),
        simulated(),
        options.picked(),
        options.locator(),
        JSON.stringify(options.fired?.())
      ] as const,
    ([, , picked]) => {
      if (timer) clearTimeout(timer)
      // Stop the run for the version before.
      generation++
      // Edits wait for a pause. The studio opens with the first run.
      const delay = untrack(settled) ? 60 : 0
      timer = setTimeout(() => {
        timer = null
        void untrack(() => run(picked))
      }, delay)
    }
  )
  onCleanup(() => {
    generation++
    if (timer) clearTimeout(timer)
  })

  const endsAt = () => {
    const traced = effect()
    if (!traced?.lives.length || options.config()?.lifetimeMode === 'looping') return null
    if (options.config()?.rateMode === 'manual') return null
    let last = 0
    for (const entry of traced.lives) {
      if (entry.diedAt === null) return null
      last = Math.max(last, entry.diedAt)
    }
    return last
  }

  return { effect, life, endsAt, settled }
}

/** How many particles to choose the typical one from. */
const TYPICAL_AMONG = 200

/** The particle whose lifetime is closest to the middle: neither a stray nor a survivor. */
function typicalLife(trace: ParticleEffectTrace): ParticleLife | null {
  const complete = trace.lives.filter(life => life.diedAt !== null)
  const lives = (complete.length ? complete : trace.lives).slice(0, TYPICAL_AMONG)
  if (!lives.length) return null
  const sorted = lives.map(life => life.lifetime).sort((left, right) => left - right)
  const middle = sorted[sorted.length >> 1]!
  return lives.reduce((best, life) =>
    Math.abs(life.lifetime - middle) < Math.abs(best.lifetime - middle) ? life : best
  )
}
