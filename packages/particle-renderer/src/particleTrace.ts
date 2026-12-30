import type { ParticleEffectInstance } from './emitter'
import { ParticleRuntime } from './runtime'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
import type {
  ParticleDocument,
  ParticleEffectEvent,
  ParticleEffectInstanceOptions,
  ParticleInspection,
  ParticleRuntimeOptions
} from './types'

/** One particle's span in absolute effect time. `diedAt` is null while it outlives the trace. */
export type ParticleLife = { id: number; bornAt: number; diedAt: number | null; lifetime: number }

type Point = [number, number, number]
export type ParticleBounds = { min: Point; max: Point }

/** One start of another effect by this one's events. */
export type ParticleFiring = {
  /** The effect as the event names it. */
  effect: string
  /** Seconds since this effect started. */
  at: number
  /** What the simulator starts the other effect with. */
  event: Pick<
    ParticleEffectEvent,
    'type' | 'position' | 'velocity' | 'seed' | 'preEffectExpression'
  >
}

export type ParticleEffectTrace = {
  /** Seconds between samples. */
  step: number
  /** Particles alive after each step, from time 0. */
  alive: number[]
  peak: number
  /** Everything the particles cover, in model units. Null when none is ever born. */
  bounds: ParticleBounds | null
  /** In birth order. */
  lives: ParticleLife[]
  /** The other effects it starts, in order. */
  firings: ParticleFiring[]
}

export type ParticlePathPoint = {
  age: number
  /** World position in model units. */
  position: [number, number, number]
  /** Blocks. */
  size: [number, number]
  /** Red, green, blue and alpha from 0 to 1. */
  color: [number, number, number, number]
  /** Blocks per second. */
  speed: number
}
export type ParticlePath = ParticleLife & { points: ParticlePathPoint[] }

export type ParticleTraceInput = {
  document: ParticleDocument
  runtime: ParticleRuntimeOptions
  /** Give the trace its own attachment object: it moves independently of the stage. */
  instance?: ParticleEffectInstanceOptions
  /** Seconds to simulate. */
  duration: number
  /** A `particle` event starts an effect as one particle; the velocity is its own. */
  emitOne?: ParticleEffectInstanceOptions['emitOne']
  /** Asked between slices of work. A trace that nobody waits for any more stops where it is. */
  isCurrent?(): boolean
}

/** How long a trace keeps the thread, in milliseconds, so that 120 frames a second still fit. */
const SLICE_MS = 3

/** Step a separate, invisible run of the effect; `visit` returns false to stop early. */
async function run(
  input: ParticleTraceInput,
  visit: (effect: ParticleEffectInstance, elapsed: number) => boolean | void,
  removed: (particle: ParticleInspection, elapsed: number) => void,
  onEffectEvent?: (event: ParticleEffectEvent) => void
) {
  const runtime = new ParticleRuntime({
    ...input.runtime,
    // The run is never drawn and stays silent.
    assets: undefined,
    onEffectEvent,
    onSoundEvent: undefined
  })
  try {
    const effect = await runtime.loadEffect(input.document, {
      ...input.instance,
      emitOne: input.emitOne ?? input.instance?.emitOne,
      retainOnCompletion: true
    })
    const step = runtime.getFixedStep()
    const steps = Math.round(input.duration / step)
    if (visit(effect, 0) === false) return step
    let index = 1
    effect.onParticleRemoved = particle => removed(particle, index * step)
    let sliceStart = performance.now()
    for (; index <= steps; index++) {
      if (performance.now() - sliceStart > SLICE_MS) {
        await new Promise(resolve => setTimeout(resolve))
        if (input.isCurrent?.() === false) break
        sliceStart = performance.now()
      }
      effect.advance(step, true)
      if (visit(effect, index * step) === false) break
    }
    return step
  } finally {
    runtime.dispose()
  }
}

/**
 * How many particles are alive over time, and when each one lives. The run is
 * seeded like the stage, so the ids match the particles shown there.
 */
export async function traceParticleEffect(input: ParticleTraceInput): Promise<ParticleEffectTrace> {
  const alive: number[] = []
  const lives: ParticleLife[] = []
  const firings: ParticleFiring[] = []
  let peak = 0
  const min: Point = [Infinity, Infinity, Infinity]
  const max: Point = [-Infinity, -Infinity, -Infinity]
  const record = (particle: ParticleInspection, diedAt: number | null) => {
    const { id, bornAt, lifetime, worldPosition: at, size } = particle
    const life = (lives[id] ??= { id, bornAt, lifetime, diedAt })
    life.diedAt = diedAt
    const reach = Math.max(size.x, size.y)
    if (at.x - reach < min[0]) min[0] = at.x - reach
    if (at.y - reach < min[1]) min[1] = at.y - reach
    if (at.z - reach < min[2]) min[2] = at.z - reach
    if (at.x + reach > max[0]) max[0] = at.x + reach
    if (at.y + reach > max[1]) max[1] = at.y + reach
    if (at.z + reach > max[2]) max[2] = at.z + reach
  }
  const step = await run(
    input,
    effect => {
      const particles = effect.arena.activeParticles
      alive.push(particles.length)
      peak = Math.max(peak, particles.length)
      for (const particle of particles) record(particle, null)
    },
    record,
    event => {
      const { effect, type, position, velocity, seed, preEffectExpression } = event
      firings.push({
        effect,
        at: event.sourceTime ?? 0,
        event: { type, position, velocity, seed, preEffectExpression }
      })
    }
  )
  return { step, alive, peak, bounds: lives.length ? { min, max } : null, lives, firings }
}

/** Follow one particle from birth to death. Null when it is never born within `duration`. */
export async function traceParticlePath(
  input: ParticleTraceInput,
  id: number
): Promise<ParticlePath | null> {
  let path: ParticlePath | null = null
  const record = (particle: ParticleInspection) => {
    path ??= {
      id,
      bornAt: particle.bornAt,
      diedAt: null,
      lifetime: particle.lifetime,
      points: []
    }
    const { worldPosition: at, worldVelocity: velocity, size, color } = particle
    path.points.push({
      age: particle.age,
      position: [at.x, at.y, at.z],
      size: [size.x / BEDROCK_MODEL_UNITS_PER_BLOCK, size.y / BEDROCK_MODEL_UNITS_PER_BLOCK],
      color: [color.x, color.y, color.z, color.w],
      speed: Math.hypot(velocity.x, velocity.y, velocity.z) / BEDROCK_MODEL_UNITS_PER_BLOCK
    })
  }
  await run(
    input,
    effect => {
      const particle = effect.inspectParticle(id)
      if (particle) record(particle)
      else if (path) return false
    },
    (particle, elapsed) => {
      if (particle.id !== id) return
      if (!path) record(particle)
      path!.diedAt = elapsed
    }
  )
  return path
}
