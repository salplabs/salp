import {
  PARTICLE_MOLANG_SLOTS,
  PARTICLE_SLOT_COUNT,
  particleAge,
  particleLifetime,
  particleRandom,
  emitterAge,
  emitterLifetime,
  emitterRandom
} from '../particleSlots'
import {
  Molang,
  molangRandomBuiltins,
  type MolangEnvironment,
  type MolangValue
} from '@salplabs/molang'
import {
  type CachedExpression,
  number,
  objectValue,
  cloneVariables,
  compileExpression
} from '../particleEvaluation'
import type { SeededRandom } from '../prng'
import type { ParticleState } from '../arena'
import type { ParticleConfig } from '../config'
import type { ParticleEffectInstance } from '../emitter'
import type { Vec3 } from '../types'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '../units'
import { ParticleProgram, type ResolvedVector } from './compile'

// Read for every particle and step.
const AGE = particleAge.index
const LIFETIME = particleLifetime.index
const [RANDOM_1, RANDOM_2, RANDOM_3, RANDOM_4] = particleRandom.map(slot => slot.index) as [
  number,
  number,
  number,
  number
]

type ExpressionHost = Pick<
  ParticleEffectInstance,
  'arena' | 'program' | 'options' | 'timeSeconds' | 'random'
>

export class ParticleExpressions {
  randomSource: SeededRandom
  readonly #molang: Molang
  readonly #environment: MolangEnvironment
  readonly #baseVariables: Record<string, MolangValue>
  emitterVariables: Record<string, MolangValue>
  readonly #hasHostRandom: boolean
  readonly #slotValues = new Float64Array(PARTICLE_SLOT_COUNT)
  /** The Molang environment is shared by compiled expressions. Keep it bound
   * to one particle for a whole simulation/render operation so we do not
   * clone the particle variable tree for every scalar expression. */
  activeParticle: ParticleState | null = null
  variableEpoch = 0
  profileMolangEvaluations = 0
  profileStaticMolangEvaluations = 0
  profileDynamicMolangEvaluations = 0
  profileVariableScopeCopies = 0

  constructor(private readonly host: ExpressionHost) {
    const runtimeOptions = host.options
    // Each effect gets its own root environment. Query and math functions are
    // safe to share, but `variable` must be swappable without making sibling
    // effects race through the same Molang context.
    this.#environment = { ...(runtimeOptions.molang ?? {}) }
    const query = { ...objectValue(this.#environment.query) }
    const defaultQueries: Record<string, MolangValue> = {
      // These defaults make standalone previews useful while still allowing
      // model/entity hosts to override every query through `molang`.
      health: 20,
      max_health: 20,
      distance_from_camera: 8,
      effect_particle_count: runtimeOptions.effectParticleCount ?? (() => host.arena.activeCount),
      anim_time: 0,
      delta_time: 0,
      entity_scale: 1
    }
    for (const [key, value] of Object.entries(defaultQueries)) {
      if (!(key in query)) query[key] = value
    }
    this.#environment.query = query
    this.#baseVariables = cloneVariables(objectValue(this.#environment.variable))
    this.emitterVariables = cloneVariables(this.#baseVariables)
    this.#environment.variable = this.emitterVariables
    // `math.random` draws from the emitter's seeded source, so replaying from
    // zero (scrubbing, stepping, restarting) reproduces the same particles.
    // A host's own `math` overrides still win.
    this.randomSource = host.random
    const hostMath = objectValue(this.#environment.math)
    this.#hasHostRandom = 'random' in hostMath || 'random_integer' in hostMath
    this.#environment.math = {
      ...molangRandomBuiltins(() => this.randomSource.next()),
      ...hostMath
    }
    this.#molang = new Molang(this.#environment, {
      useCache: true,
      dynamicPaths: true,
      flatPaths: false,
      slots: PARTICLE_MOLANG_SLOTS
    })
  }

  compile(config: ParticleConfig, hasPreEffect: boolean) {
    return new ParticleProgram(
      config,
      this.#molang,
      hasPreEffect || Object.keys(this.#baseVariables).length > 0,
      this.#hasHostRandom
    )
  }

  resetProfile() {
    this.profileMolangEvaluations = 0
    this.profileStaticMolangEvaluations = 0
    this.profileDynamicMolangEvaluations = 0
    this.profileVariableScopeCopies = 0
  }

  restoreContext(previous: ParticleState | null) {
    if (this.activeParticle && this.activeParticle !== previous)
      this.leaveParticleContext(this.activeParticle, previous)
  }

  refreshForRender(particle: ParticleState) {
    // Only refresh motion-dependent variables when already bound in the current
    // epoch; re-sync full slots only if an event invalidated the epoch or the
    // caller did not enter particle context first.
    if (this.activeParticle !== particle || particle.variablesEpoch !== this.variableEpoch) {
      this.#setParticleVariables(particle)
    } else {
      this.refreshParticleMotionVariables(particle)
    }
  }

  #noteExpression(cached: CachedExpression) {
    if (!this.host.options.onProfile) return
    this.profileMolangEvaluations++
    if (cached.staticValue !== undefined) this.profileStaticMolangEvaluations++
    else this.profileDynamicMolangEvaluations++
  }

  evaluateEmitter(expression: string | number): number {
    return this.evaluateCompiledEmitter(compileExpression(this.#molang, expression))
  }

  evaluateCompiledEmitter(cached: CachedExpression): number {
    this.#noteExpression(cached)
    if (cached.staticValue !== undefined) return cached.staticValue
    const previousVariable = this.#environment.variable
    this.#environment.variable = this.emitterVariables
    const result = cached.program?.run(this.#environment)
    if (cached.hasAssignments) this.#syncEmitterSlots()
    this.#environment.variable = previousVariable
    return number(result)
  }

  evaluateParticle(particle: ParticleState, expression: string | number): number {
    return this.evaluateCompiledParticle(particle, compileExpression(this.#molang, expression))
  }

  evaluateCompiledParticle(particle: ParticleState, cached: CachedExpression): number {
    this.#noteExpression(cached)
    if (cached.staticValue !== undefined) return cached.staticValue
    // Most calls come from a step that has entered the particle already.
    const previous = this.activeParticle
    if (previous !== particle) this.enterParticleContext(particle)
    if (cached.hasAssignments && particle.variablesShared) {
      particle.variables = cloneVariables(particle.variables)
      this.#environment.variable = particle.variables
      particle.variablesShared = false
      if (this.host.options.onProfile) this.profileVariableScopeCopies++
    }
    const result = cached.program?.run(this.#environment, this.#slotValues)
    if (previous !== particle) this.leaveParticleContext(particle, previous)
    return number(result)
  }

  enterParticleContext(particle: ParticleState): ParticleState | null {
    const previous = this.activeParticle
    if (previous !== particle) {
      this.activeParticle = particle
      this.#setParticleVariables(particle)
    }
    return previous
  }

  leaveParticleContext(particle: ParticleState, previous: ParticleState | null) {
    if (previous !== particle) {
      this.activeParticle = previous
      if (previous) {
        this.#setParticleVariables(previous)
      } else {
        this.#environment.variable = this.emitterVariables
      }
    }
  }

  /** Evaluate a resolved vector into `target` in Bedrock units. */
  evaluateParticleVectorBedrockInto(
    particle: ParticleState,
    vector: ResolvedVector,
    target: Vec3
  ): Vec3 {
    const staticValue = vector.static
    target[0] = staticValue ? staticValue[0] : this.evaluateCompiledParticle(particle, vector.x)
    target[1] = staticValue ? staticValue[1] : this.evaluateCompiledParticle(particle, vector.y)
    target[2] = staticValue ? staticValue[2] : this.evaluateCompiledParticle(particle, vector.z)
    return target
  }

  #syncEmitterSlots() {
    const slots = this.#slotValues
    const emitter = this.emitterVariables
    slots[emitterAge.index] = number(emitter[emitterAge.name], this.host.timeSeconds)
    slots[emitterLifetime.index] = number(emitter[emitterLifetime.name], 0)
    for (let i = 0; i < emitterRandom.length; i++) {
      const slot = emitterRandom[i]!
      slots[slot.index] = number(emitter[slot.name])
    }
  }

  updateEmitterVariables(age = this.host.timeSeconds) {
    this.emitterVariables[emitterAge.name] = age
    this.emitterVariables[emitterAge.alias] = age
    if (!(emitterLifetime.name in this.emitterVariables))
      this.emitterVariables[emitterLifetime.name] = 0
    if (!(emitterLifetime.alias in this.emitterVariables))
      this.emitterVariables[emitterLifetime.alias] = this.emitterVariables[emitterLifetime.name]
    this.#slotValues[emitterAge.index] = age
    this.#slotValues[emitterLifetime.index] = number(this.emitterVariables[emitterLifetime.name], 0)
  }

  setEmitterLifetime(value: number) {
    this.emitterVariables[emitterLifetime.name] = value
    this.emitterVariables[emitterLifetime.alias] = value
    this.#slotValues[emitterLifetime.index] = value
  }

  randomizeEmitterVariables() {
    const slots = this.#slotValues
    for (let i = 0; i < emitterRandom.length; i++) {
      const slot = emitterRandom[i]!
      const value = this.host.random.next()
      this.emitterVariables[slot.name] = value
      this.emitterVariables[slot.alias] = value
      slots[slot.index] = value
    }
  }

  #setParticleVariables(particle: ParticleState) {
    const program = this.host.program
    const columns = this.host.arena.columns
    const slot = particle.slot
    const slots = this.#slotValues
    this.#environment.variable = particle.variables
    if (program.needsParticleAge) {
      slots[AGE] = columns.age[slot]!
    }
    if (program.needsParticleLifetime) {
      slots[LIFETIME] = columns.lifetime[slot]!
    }
    if (program.needsParticleRandom) {
      const random = columns.randomValues
      const offset = slot * 4
      slots[RANDOM_1] = random[offset]!
      slots[RANDOM_2] = random[offset + 1]!
      slots[RANDOM_3] = random[offset + 2]!
      slots[RANDOM_4] = random[offset + 3]!
    }
    if (program.needsParticlePosition || program.needsParticleDirection) {
      this.refreshParticleMotionVariables(particle)
    }
    particle.variablesEpoch = this.variableEpoch
  }

  /** Fast path for pre-resolved curves with a known Molang slot index (or -1). */
  setParticleVariableBySlot(particle: ParticleState, key: string, slot: number, value: number) {
    particle.variables[key] = value
    if (slot >= 0 && this.activeParticle === particle) this.#slotValues[slot] = value
  }

  updateParticleLifetimeSlot(particle: ParticleState) {
    if (this.host.program.needsParticleLifetime) {
      this.#slotValues[LIFETIME] = this.host.arena.columns.lifetime[particle.slot]!
    }
  }

  refreshParticleMotionVariables(particle: ParticleState) {
    const program = this.host.program
    if (!program.needsParticlePosition && !program.needsParticleDirection) return
    const variables = particle.variables
    const columns = this.host.arena.columns
    const offset = particle.slot * 3
    if (program.needsParticlePosition) {
      const position = columns.worldPosition
      const values = particle.particlePositionVariable
      values[0] = position[offset]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[1] = position[offset + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[2] = position[offset + 2]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      variables.particle_position = values
    }
    if (program.needsParticleDirection) {
      const velocity = columns.worldVelocity
      const values = particle.particleDirectionVariable
      values[0] = velocity[offset]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[1] = velocity[offset + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[2] = velocity[offset + 2]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      variables.particle_direction = values
    }
  }

  runCompiledParticleExpressions(
    particle: ParticleState,
    expressions: readonly CachedExpression[]
  ) {
    for (let index = 0; index < expressions.length; index++)
      this.evaluateCompiledParticle(particle, expressions[index]!)
  }

  resetVariables() {
    this.emitterVariables = cloneVariables(this.#baseVariables)
    this.#environment.variable = this.emitterVariables
  }
  restoreCurveSlots(particle: ParticleState) {
    const program = this.host.program
    // Switching particles reloads the built-ins. Restore the curves evaluated
    // during the render step without repeating their random draws or writes.
    for (let i = 0; i < program.slotCurves.length; i++) {
      const curve = program.slotCurves[i]!
      this.#slotValues[curve.slot] = number(particle.variables[curve.key])
    }
  }
}
