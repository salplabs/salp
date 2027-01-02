import type { ParticleArena, ParticleState } from './arena'
import type { ParticleEffectInstance } from './emitter'
import { ParticleRuntime } from './runtime'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
import type {
  ParticleBounds,
  Vec3,
  ParticleDocument,
  ParticleEffectEvent,
  ParticleEffectInstanceOptions,
  ParticleRuntimeOptions
} from './types'

/** One particle's span in absolute effect time. `diedAt` is null while it outlives the trace. */
export type ParticleLife = { id: number; bornAt: number; diedAt: number | null; lifetime: number }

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

/** Read a followed path only after the stage has chosen which particle to show. */
type FollowedTrace = ParticleEffectTrace & { path(id: number): ParticlePath | null }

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
  /** Which particles to keep the path of, by id. None by default. */
  follows?(id: number): boolean
  /** Asked between slices of work. A trace that nobody waits for any more stops where it is. */
  isCurrent?(): boolean
}

/** How long a trace keeps the thread, in milliseconds, so that 120 frames a second still fit. */
const SLICE_MS = 3

/** Step a separate, invisible run of the effect; `visit` returns false to stop early. */
async function run(
  input: ParticleTraceInput,
  visit: (effect: ParticleEffectInstance, step: number) => boolean | void,
  removed: (particle: ParticleState, elapsed: number, arena: ParticleArena) => void,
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
    if (visit(effect, step) === false) return step
    let index = 1
    // What the arena releases is its own state, which `ParticleInspection` only narrows.
    effect.onParticleRemoved = particle =>
      removed(particle as ParticleState, index * step, effect.arena)
    let sliceStart = performance.now()
    for (; index <= steps; index++) {
      if (performance.now() - sliceStart > SLICE_MS) {
        await new Promise(resolve => setTimeout(resolve))
        if (input.isCurrent?.() === false) break
        sliceStart = performance.now()
      }
      effect.advance(step, true)
      if (visit(effect, step) === false) break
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
export function traceParticleEffect(input: ParticleTraceInput): Promise<FollowedTrace> {
  return trace(input)
}

/** Follow one particle from birth to death. Null when it is never born within `duration`. */
export async function traceParticlePath(
  input: ParticleTraceInput,
  id: number
): Promise<ParticlePath | null> {
  const { path } = await trace({ ...input, follows: other => other === id }, id)
  return path(id)
}

/** `last` ends the trace with the death of that particle. */
async function trace(input: ParticleTraceInput, last?: number): Promise<FollowedTrace> {
  const alive: number[] = []
  const lives: ParticleLife[] = []
  const samples: PathSamples[] = []
  let interval: number
  const firings: ParticleFiring[] = []
  let peak = 0
  const min: Vec3 = [Infinity, Infinity, Infinity]
  const max: Vec3 = [-Infinity, -Infinity, -Infinity]
  // This runs for every particle of every step, so it reads the columns of the arena instead of
  // the views a particle has on them.
  const record = ({ id, slot, bornAt }: ParticleState, columns: ParticleArena['columns']) => {
    if (!lives[id]) {
      const life = { id, bornAt, diedAt: null, lifetime: columns.lifetime[slot]! }
      lives[id] = life
      if (input.follows?.(id))
        samples[id] = new PathSamples(Math.min(life.lifetime, input.duration), interval)
    }
    const { worldPosition: at, size } = columns
    const reach = Math.max(size[slot * 2]!, size[slot * 2 + 1]!)
    for (let axis = 0; axis < 3; axis++) {
      const center = at[slot * 3 + axis]!
      if (center - reach < min[axis]!) min[axis] = center - reach
      if (center + reach > max[axis]!) max[axis] = center + reach
    }
  }
  const step = await run(
    input,
    (effect, step) => {
      interval = step
      const { activeParticles, columns } = effect.arena
      alive.push(activeParticles.length)
      peak = Math.max(peak, activeParticles.length)
      for (let i = 0; i < activeParticles.length; i++) {
        const particle = activeParticles[i]!
        record(particle, columns)
        samples[particle.id]?.push(columns, particle.slot)
      }
      if (last !== undefined && lives[last] && lives[last].diedAt !== null) return false
    },
    (particle, elapsed, { columns }) => {
      const { id, slot } = particle
      record(particle, columns)
      lives[id]!.diedAt = elapsed
      const path = samples[id]
      // Born and gone within one step.
      if (path && !path.length) path.push(columns, slot)
    },
    event => {
      const { effect, type, position, velocity, seed, preEffectExpression } = event
      firings.push({
        effect,
        at: event.sourceTime ?? 0,
        event: { type, position, velocity, seed, preEffectExpression }
      })
    }
  )
  return {
    step,
    alive,
    peak,
    bounds: lives.length ? { min, max } : null,
    lives,
    firings,
    path(id) {
      const path = samples[id]
      return path ? { ...lives[id]!, points: path.points() } : null
    }
  }
}

// Age, position, size, color and velocity. Keep the same precision as the arena.
const STRIDE = 13

/** The stage may follow hundreds of candidates to choose one typical lifetime.
 * Copy their samples before slots are reused, but only build points for the chosen path. */
class PathSamples {
  length = 0
  private data: Float64Array

  constructor(seconds: number, step: number) {
    // Limit speculative space for a long-lived particle that may expire early.
    const count = Math.min(120, Math.max(1, Math.ceil(seconds / step) + 1))
    this.data = new Float64Array((count || 1) * STRIDE)
  }

  push(columns: ParticleArena['columns'], slot: number) {
    const start = this.length++ * STRIDE
    if (start === this.data.length) {
      const next = new Float64Array(start * 2)
      next.set(this.data)
      this.data = next
    }
    const { age, worldPosition, worldVelocity, size, color } = columns
    const { data } = this
    data[start] = age[slot]!
    for (let i = 0; i < 3; i++) {
      data[start + 1 + i] = worldPosition[slot * 3 + i]!
      data[start + 10 + i] = worldVelocity[slot * 3 + i]!
    }
    data[start + 4] = size[slot * 2]!
    data[start + 5] = size[slot * 2 + 1]!
    for (let i = 0; i < 4; i++) data[start + 6 + i] = color[slot * 4 + i]!
  }

  points(): ParticlePathPoint[] {
    const { data, length } = this
    const points = new Array<ParticlePathPoint>(length)
    for (let i = 0; i < length; i++) {
      const at = i * STRIDE
      points[i] = {
        age: data[at]!,
        position: [data[at + 1]!, data[at + 2]!, data[at + 3]!],
        size: [
          data[at + 4]! / BEDROCK_MODEL_UNITS_PER_BLOCK,
          data[at + 5]! / BEDROCK_MODEL_UNITS_PER_BLOCK
        ],
        color: [data[at + 6]!, data[at + 7]!, data[at + 8]!, data[at + 9]!],
        speed:
          Math.hypot(data[at + 10]!, data[at + 11]!, data[at + 12]!) / BEDROCK_MODEL_UNITS_PER_BLOCK
      }
    }
    return points
  }
}
