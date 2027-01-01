/** @internal Which particles of a replay are gone before anyone looks, and when. */
import type { ParticleArena, ParticleState } from '../arena'

/** Deaths in one step from which one pass over all particles beats picking them out. */
const CROWD = 32

/**
 * A fixed step ages every particle by the same sums, so its birth tells in
 * which step it dies. Particles gone before the last step wait in one list per
 * step until then, and only the ones that stay are simulated.
 */
export class ParticleReplay {
  /** Particles that are still there when the replay ends. */
  readonly staying: ParticleState[] = []
  /** The step being simulated, from 1. */
  #step = 1
  readonly #steps: number
  readonly #delta: number
  /** Age after so many steps, added up like the simulation does. */
  readonly #ages: Float64Array
  /** By slot: the step in which its particle dies, or 0 when it stays. */
  readonly #deaths: Int32Array
  /** By step: the last slot listed for it, plus one. By slot: the one listed before it. */
  readonly #lists: Int32Array
  readonly #listed: Int32Array
  readonly #dying: ParticleState[] = []

  constructor(steps: number, delta: number, capacity: number) {
    this.#steps = steps
    this.#delta = delta
    this.#ages = new Float64Array(steps + 1)
    for (let step = 1; step <= steps; step++) this.#ages[step] = this.#ages[step - 1]! + delta
    this.#deaths = new Int32Array(capacity)
    this.#lists = new Int32Array(steps + 1)
    this.#listed = new Int32Array(capacity)
  }

  /** Whether the particle in a slot is gone when the replay ends. */
  isGone(slot: number) {
    return this.#deaths[slot] !== 0
  }

  /** Take in a particle before its first step here. */
  add(particle: ParticleState, age: number, lifetime: number) {
    const { slot } = particle
    const death =
      this.#step - 1 + (age === 0 ? this.#lifeSteps(lifetime) : this.#rest(age, lifetime))
    if (death > this.#steps) {
      this.#deaths[slot] = 0
      this.staying.push(particle)
      return
    }
    this.#deaths[slot] = death
    this.#listed[slot] = this.#lists[death]!
    this.#lists[death] = slot + 1
  }

  /** The first count of steps after which a newborn has reached its lifetime. */
  #lifeSteps(lifetime: number) {
    const ages = this.#ages
    const last = this.#steps
    if (!(lifetime <= ages[last]!)) return Infinity
    let count = Math.max(1, Math.min(last, Math.ceil(lifetime / this.#delta)))
    while (ages[count]! < lifetime) count++
    while (count > 1 && ages[count - 1]! >= lifetime) count--
    return count
  }

  #rest(age: number, lifetime: number) {
    let count = 0
    do {
      age += this.#delta
      count++
    } while (age < lifetime && count <= this.#steps)
    return count
  }

  /**
   * End the step: remove who dies in it, in the order a pass over all particles
   * would. Without an arena, that pass removed them already.
   */
  finishStep(arena: ParticleArena | null) {
    const step = this.#step++
    if (!arena) return
    const dying = this.#dying
    dying.length = 0
    for (let entry = this.#lists[step]!; entry !== 0; entry = this.#listed[entry - 1]!)
      dying.push(arena.stateAt(entry - 1))
    if (dying.length >= CROWD) {
      const active = arena.activeParticles
      for (let index = 0; index < active.length;)
        if (this.#deaths[active[index]!.slot] === step) arena.release(active[index]!)
        else index++
      return
    }
    while (dying.length > 0) {
      let first = 0
      for (let index = 1; index < dying.length; index++)
        if (dying[index]!.activeIndex < dying[first]!.activeIndex) first = index
      arena.release(dying[first]!)
      dying[first] = dying[dying.length - 1]!
      dying.pop()
    }
  }
}
