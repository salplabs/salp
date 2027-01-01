import type { ParticleArena, ParticleState } from './arena'
import type { ParticleEffectInstance } from './emitter'
import { ParticleRuntime } from './runtime'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
import type {
  ParticleDocument,
  ParticleEffectEvent,
  ParticleEffectInstanceOptions,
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

/** `paths` are those of the followed particles, by id. */
type FollowedTrace = ParticleEffectTrace & { paths: ParticlePath[] }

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
  visit: (effect: ParticleEffectInstance, elapsed: number) => boolean | void,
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
    if (visit(effect, 0) === false) return step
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
export function traceParticleEffect(input: ParticleTraceInput): Promise<FollowedTrace> {
  return trace(input)
}

/** Follow one particle from birth to death. Null when it is never born within `duration`. */
export async function traceParticlePath(
  input: ParticleTraceInput,
  id: number
): Promise<ParticlePath | null> {
  const { paths } = await trace({ ...input, follows: other => other === id }, id)
  return paths[id] ?? null
}

/** `last` ends the trace with the death of that particle. */
async function trace(input: ParticleTraceInput, last?: number): Promise<FollowedTrace> {
  const alive: number[] = []
  const lives: ParticleLife[] = []
  const paths: ParticlePath[] = []
  const firings: ParticleFiring[] = []
  let peak = 0
  const min: Point = [Infinity, Infinity, Infinity]
  const max: Point = [-Infinity, -Infinity, -Infinity]
  // This runs for every particle of every step, so it reads the columns of the arena instead of
  // the views a particle has on them.
  const record = ({ id, slot, bornAt }: ParticleState, columns: ParticleArena['columns']) => {
    if (!lives[id]) {
      const life = { id, bornAt, diedAt: null, lifetime: columns.lifetime[slot]! }
      lives[id] = life
      if (input.follows?.(id)) paths[id] = { ...life, points: [] }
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
    effect => {
      const { activeParticles, columns } = effect.arena
      alive.push(activeParticles.length)
      peak = Math.max(peak, activeParticles.length)
      for (const particle of activeParticles) {
        record(particle, columns)
        paths[particle.id]?.points.push(pathPoint(columns, particle.slot))
      }
      if (last !== undefined && lives[last] && lives[last].diedAt !== null) return false
    },
    (particle, elapsed, { columns }) => {
      const { id, slot } = particle
      record(particle, columns)
      lives[id]!.diedAt = elapsed
      const path = paths[id]
      if (!path) return
      path.diedAt = elapsed
      // Born and gone within one step.
      if (!path.points.length) path.points.push(pathPoint(columns, slot))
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
  return { step, alive, peak, bounds: lives.length ? { min, max } : null, lives, firings, paths }
}

function pathPoint(columns: ParticleArena['columns'], slot: number): ParticlePathPoint {
  const { age, worldPosition: at, worldVelocity: velocity, size, color } = columns
  const two = slot * 2
  const three = slot * 3
  const four = slot * 4
  return {
    age: age[slot]!,
    position: [at[three]!, at[three + 1]!, at[three + 2]!],
    size: [
      size[two]! / BEDROCK_MODEL_UNITS_PER_BLOCK,
      size[two + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
    ],
    color: [color[four]!, color[four + 1]!, color[four + 2]!, color[four + 3]!],
    speed:
      Math.hypot(velocity[three]!, velocity[three + 1]!, velocity[three + 2]!) /
      BEDROCK_MODEL_UNITS_PER_BLOCK
  }
}
