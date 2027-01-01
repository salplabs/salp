import { mentions, particleAge, particleLifetime, particleRandom } from '../particleSlots'
import { resolveParticleColor } from '../particleColors'
import { normalizeBlockName, resolveCurves, resolveFacingPlane } from './update'
import type { Molang } from '@salplabs/molang'
import { visitEventRecords, type ParticleConfig } from '../config'
import {
  compileExpression,
  isSpawnConstantExpression,
  skippedDraws,
  type CachedExpression
} from '../particleEvaluation'
import type { Vec3 } from '../types'

export type EventThreshold = { at: number; names: string[] }

/** A vector expression compiled once per configuration. */
export type ResolvedVector = {
  readonly x: CachedExpression
  readonly y: CachedExpression
  readonly z: CachedExpression
  /** Bedrock-unit value when every component is constant. */
  readonly static?: Vec3
}

function resolveEvents(timeline: Record<string, unknown>): EventThreshold[] {
  const entries: EventThreshold[] = []
  for (const [rawTime, value] of Object.entries(timeline)) {
    const time = Number(rawTime)
    if (!Number.isFinite(time)) continue
    const names = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : typeof value === 'string'
        ? [value]
        : []
    if (names.length > 0) entries.push({ at: time, names })
  }
  return entries.sort((left, right) => left.at - right.at)
}

/** Compile event expressions up front so the first event does not stall a frame. */
function precompileEventExpressions(molang: Molang, config: ParticleConfig) {
  const expressions: string[] = []
  const compileValue = (value: unknown) => {
    if (typeof value === 'string') expressions.push(value)
    if (typeof value === 'string' || typeof value === 'number') compileExpression(molang, value)
  }
  visitEventRecords(config.events, event => {
    compileValue(event.pre_effect_expression)
    compileValue(event.expression)
    compileValue(event.weight)
    const sound = event.sound_effect
    if (sound && typeof sound === 'object' && !Array.isArray(sound)) {
      compileValue((sound as Record<string, unknown>).volume)
      compileValue((sound as Record<string, unknown>).pitch)
    }
  })
  return expressions.join(' ')
}

function resolveVector(molang: Molang, values: readonly (string | number)[]): ResolvedVector {
  const x = compileExpression(molang, values[0] ?? 0)
  const y = compileExpression(molang, values[1] ?? 0)
  const z = compileExpression(molang, values[2] ?? 0)
  const staticX = x.staticValue
  const staticY = y.staticValue
  const staticZ = z.staticValue
  return staticX !== undefined && staticY !== undefined && staticZ !== undefined
    ? { x, y, z, static: [staticX, staticY, staticZ] }
    : { x, y, z }
}

/** All decisions made when loading an effect. Each edit replaces the whole program. */
export class ParticleProgram {
  readonly hasEmitterTravelEvents
  readonly hasParticleTravelEvents
  readonly hasParticleWorldInteractions
  readonly parametricMotionEnabled
  readonly needsParticleAge
  readonly needsParticleLifetime
  readonly needsParticleRandom
  readonly needsParticlePosition
  readonly needsParticleDirection
  readonly needsEmitterSnapshot
  readonly needsParticleVariableReset
  readonly requiresTransparencySort
  readonly facingMode
  readonly directionMinSpeed
  readonly lifetime
  readonly speed
  readonly initialRotation
  readonly rotationRate
  readonly rotationDrag
  readonly drag
  readonly rotationAcceleration
  readonly shapeRadius
  readonly sizeX
  readonly sizeY
  readonly resolvedColor
  // Per-particle expressions and component data resolved once per
  // configuration, so the particle loop does no string-keyed cache lookups.
  readonly particleExpiration
  readonly parametricRotation
  readonly particleCreationExpressions
  readonly particleUpdateExpressions
  readonly particleRenderExpressions
  readonly acceleration
  readonly parametricPosition
  readonly parametricDirection
  readonly shapeOffset
  readonly shapeHalfDimensions
  readonly shapePlaneNormal
  readonly directionVector
  readonly directionCustom
  readonly speedVector
  readonly collision
  // Emitter expressions evaluated every step or loop.
  readonly activation
  readonly expiration
  readonly rate
  readonly amount
  readonly maximum
  readonly activeTime
  readonly sleepTime
  readonly emitterCreationExpressions
  readonly emitterUpdateExpressions
  readonly loopingTravelDistances
  readonly uvExpressions
  readonly fixedFlipbook
  readonly killPlane:
    | [CachedExpression, CachedExpression, CachedExpression, CachedExpression]
    | undefined
  readonly resolvedCurves
  readonly slotCurves
  readonly particleTravelDistanceEvents
  readonly emitterTravelDistanceEvents
  readonly expireInBlockSet
  readonly expireNotInBlockSet
  readonly particleTimelineEntries
  readonly emitterTimelineEntries
  /** UV rectangle shared by every particle when no UV input is dynamic. */
  readonly constantUv
  readonly fullTexture
  /** Non-animated UV expressions that depend only on spawn-constant particle properties. */
  readonly uvConstantPerParticle
  readonly uvHasAssignments
  readonly countsParticles
  /** Plane rotation of an `emitter_transform_*` billboard in emitter space; null otherwise. */
  readonly facingPlane
  // What a replay can leave out of the steps that nobody sees. Each is the count
  // of random numbers to take instead, or null when the work has to be done.
  /** The look of a particle that lives on. */
  skippedLook: number | null = null
  /** Curves that only the look reads. */
  skipsCurves = false
  /** The birth and each step of a particle that is gone by the time anyone looks. */
  skippedBirth: number | null = null
  skippedStep: number | null = null
  skippedRender = 0

  constructor(
    readonly config: ParticleConfig,
    molang: Molang,
    hasEmitterVariables: boolean,
    hasHostRandom: boolean
  ) {
    this.parametricMotionEnabled =
      config.motion === 'parametric' &&
      config.rateMode !== 'manual' &&
      (config.shape !== 'entity_aabb' || config.emitterLocalSpace.position)
    this.emitterTravelDistanceEvents = resolveEvents(config.emitterTravelDistanceEvents)
    this.particleTravelDistanceEvents = resolveEvents(config.travelDistanceEvents)
    this.expireInBlockSet =
      config.expireInBlocks.length > 0
        ? new Set(config.expireInBlocks.map(normalizeBlockName))
        : null
    this.expireNotInBlockSet =
      config.expireNotInBlocks.length > 0
        ? new Set(config.expireNotInBlocks.map(normalizeBlockName))
        : null
    this.hasEmitterTravelEvents =
      this.emitterTravelDistanceEvents.length > 0 ||
      config.loopingEmitterTravelDistanceEvents.length > 0
    this.hasParticleTravelEvents = this.particleTravelDistanceEvents.length > 0
    this.hasParticleWorldInteractions =
      this.hasParticleTravelEvents ||
      Boolean(config.killPlane) ||
      this.expireInBlockSet !== null ||
      this.expireNotInBlockSet !== null ||
      Boolean(config.collision?.enabled)

    const eventSource = precompileEventExpressions(molang, config)
    const expressionSource = (
      JSON.stringify({ ...config, events: undefined }) + eventSource
    ).toLowerCase()
    const hasCurves = Object.keys(config.curves).length > 0
    this.needsParticleAge = hasCurves || mentions(expressionSource, particleAge)
    this.needsParticleLifetime = hasCurves || mentions(expressionSource, particleLifetime)
    this.needsParticleRandom = particleRandom.some(slot => mentions(expressionSource, slot))
    this.countsParticles = expressionSource.includes('effect_particle_count')
    this.needsParticlePosition =
      expressionSource.includes('particle_position') ||
      expressionSource.includes('particleposition')
    this.needsParticleDirection =
      expressionSource.includes('particle_direction') ||
      expressionSource.includes('particledirection')
    this.needsEmitterSnapshot =
      hasEmitterVariables ||
      config.emitterCreationExpressions.length > 0 ||
      config.emitterUpdateExpressions.length > 0 ||
      config.emitterCreationEvents.length > 0
    this.needsParticleVariableReset =
      hasCurves ||
      config.particleCreationExpressions.length > 0 ||
      config.particleUpdateExpressions.length > 0 ||
      config.particleRenderExpressions.length > 0 ||
      config.particleCreationEvents.length > 0 ||
      config.particleExpirationEvents.length > 0 ||
      Object.keys(config.particleTimeline).length > 0 ||
      // Scalar component expressions can also contain assignments. Resetting
      // pooled scopes for those definitions prevents a value written by one
      // particle from leaking into the next acquired slot.
      /(^|[^=])=([^=]|$)/.test(expressionSource)

    const compiled = (expression: string | number) => compileExpression(molang, expression)
    this.amount = compiled(config.amount)
    this.maximum = compiled(config.maximum)
    this.rate = compiled(config.rate)
    this.activeTime = compiled(config.activeTime)
    this.sleepTime = compiled(config.sleepTime)
    this.shapeRadius = compiled(config.shapeRadius)
    this.speed = compiled(config.speed)
    this.initialRotation = compiled(config.initialRotation)
    this.rotationRate = compiled(config.rotationRate)
    this.rotationDrag = compiled(config.rotationDrag)
    this.lifetime = compiled(config.lifetime)
    this.drag = compiled(config.drag)
    this.rotationAcceleration = compiled(config.rotationAcceleration)
    this.directionMinSpeed = compiled(config.directionMinSpeed)
    this.sizeX = compiled(config.size[0])
    this.sizeY = compiled(config.size[1])
    const colorExpressions: CachedExpression[] = []
    this.resolvedColor = resolveParticleColor(config.color, expression => {
      const result = compiled(expression)
      colorExpressions.push(result)
      return result
    })
    this.requiresTransparencySort = config.material.toLowerCase().includes('blend')
    this.facingMode = config.facing.toLowerCase()
    this.facingPlane = resolveFacingPlane(this.facingMode)
    this.shapeOffset = resolveVector(molang, config.shapeOffset)
    this.shapeHalfDimensions = resolveVector(molang, config.shapeHalfDimensions)
    this.shapePlaneNormal = resolveVector(molang, config.shapePlaneNormal)
    this.directionVector = resolveVector(molang, config.directionVector)
    this.directionCustom = resolveVector(molang, config.directionCustom)
    this.speedVector = config.speedVector ? resolveVector(molang, config.speedVector) : undefined
    this.activation = compiled(config.activation)
    this.expiration = compiled(config.expiration)
    this.emitterCreationExpressions = config.emitterCreationExpressions.map(compiled)
    this.emitterUpdateExpressions = config.emitterUpdateExpressions.map(compiled)
    this.loopingTravelDistances = config.loopingEmitterTravelDistanceEvents.map(entry =>
      compiled(entry.distance)
    )
    const collision = config.collision
    this.collision = collision && {
      enabled: compiled(collision.enabled),
      drag: compiled(collision.drag),
      restitution: compiled(collision.restitution),
      radius: compiled(collision.radius),
      events:
        collision.eventDefinitions.length > 0
          ? collision.eventDefinitions.map(({ event, minSpeed }) => ({
              names: [event],
              minSpeed: compiled(minSpeed)
            }))
          : collision.events.map(event => ({ names: [event], minSpeed: compiled('2') }))
    }

    this.particleExpiration = compiled(config.particleExpiration)
    this.parametricRotation = config.parametricRotation
      ? compiled(config.parametricRotation)
      : undefined
    this.particleCreationExpressions = config.particleCreationExpressions.map(compiled)
    this.particleUpdateExpressions = config.particleUpdateExpressions.map(compiled)
    this.particleRenderExpressions = config.particleRenderExpressions.map(compiled)
    this.acceleration = resolveVector(molang, config.acceleration)
    this.parametricPosition = resolveVector(molang, config.parametricPosition)
    this.parametricDirection = config.parametricDirection
      ? resolveVector(molang, config.parametricDirection)
      : undefined
    // Each lane stores its literal, folded value or program exactly once.
    // Preserve expression evaluation order, including assignments in UVs.
    const uv = (this.uvExpressions = [
      ...config.textureSize,
      ...config.textureUv,
      ...config.textureUvSize,
      ...config.flipbookBaseUv,
      ...config.flipbookSizeUv,
      ...config.flipbookStepUv,
      config.flipbookMaxFrame
    ].map(compiled))
    this.uvHasAssignments = uv.some(expression => expression.hasAssignments)
    const dimensions =
      (config.textureSizeFromImage[0] || uv[0]!.staticValue !== undefined) &&
      (config.textureSizeFromImage[1] || uv[1]!.staticValue !== undefined)
    this.fixedFlipbook =
      dimensions && uv.slice(6, 12).every(value => value.staticValue !== undefined)
    const plane = config.killPlane
    this.killPlane = plane
      ? [
          compiled(plane[0] ?? 0),
          compiled(plane[1] ?? 0),
          compiled(plane[2] ?? 0),
          compiled(plane[3] ?? 0)
        ]
      : undefined
    const curveExpressions: CachedExpression[] = []
    this.resolvedCurves = resolveCurves(config.curves, expression => {
      const result = compiled(expression)
      curveExpressions.push(result)
      return result
    })
    this.slotCurves = this.resolvedCurves.filter(curve => curve.slot >= 0)
    this.particleTimelineEntries = resolveEvents(config.particleTimeline)
    this.emitterTimelineEntries = resolveEvents(config.emitterTimeline)
    this.fullTexture =
      config.textureMode === 'full' ||
      (!config.textureUvEnabled && config.textureMode !== 'animated')
    this.constantUv =
      config.textureMode !== 'animated' &&
      (this.fullTexture || dimensions) &&
      uv.slice(2, 6).every(value => value.staticValue !== undefined)
    this.uvConstantPerParticle =
      !this.constantUv &&
      config.textureMode !== 'animated' &&
      config.textureUvEnabled &&
      this.slotCurves.length === 0 &&
      isSpawnConstantExpression(config.textureSize[0]) &&
      isSpawnConstantExpression(config.textureSize[1]) &&
      isSpawnConstantExpression(config.textureUv[0]) &&
      isSpawnConstantExpression(config.textureUv[1]) &&
      isSpawnConstantExpression(config.textureUvSize[0]) &&
      isSpawnConstantExpression(config.textureUvSize[1])
    this.#planReplay(colorExpressions, curveExpressions, hasHostRandom)
  }

  /** Work out what a replay can leave out. */
  #planReplay(
    color: readonly CachedExpression[],
    curves: readonly CachedExpression[],
    hasHostRandom: boolean
  ) {
    // A host's own `math.random` keeps a state that skipped calls would change.
    const drawsAreOurs = !hasHostRandom
    const sum = (expressions: readonly CachedExpression[], keepsWrites = false) => {
      let total = 0
      for (const expression of expressions) {
        const draws = skippedDraws(expression, keepsWrites)
        if (draws === null || (draws > 0 && !drawsAreOurs)) return null
        total += draws
      }
      return total
    }
    const none = (expressions: readonly CachedExpression[], keepsWrites = false) =>
      sum(expressions, keepsWrites) === 0
    const vector = ({ x, y, z, static: fixed }: ResolvedVector) => (fixed ? [] : [x, y, z])
    const { config } = this
    // Curves and gradients evaluate only the nodes around their input.
    const size = [this.sizeX, this.sizeY]
    const facing =
      this.facingMode === 'rotate_xyz'
        ? []
        : config.directionMode === 'custom_direction'
          ? vector(this.directionCustom)
          : config.directionMode === 'derive_from_velocity'
            ? [this.directionMinSpeed]
            : []
    // Events can pause the replay, or read a particle.
    const hasEvents = Object.keys(config.events).length > 0
    this.skippedLook = none(color, true) ? sum([...size, ...facing], true) : null
    // A pause shows the look of its step, which needs the numbers drawn for it.
    if (hasEvents && this.skippedLook !== 0) this.skippedLook = null

    const rotation = this.parametricRotation ? [this.parametricRotation] : []
    const path = this.parametricMotionEnabled
      ? [
          ...vector(this.parametricPosition),
          ...(this.parametricDirection ? vector(this.parametricDirection) : [])
        ]
      : []
    const motion =
      config.motion === 'dynamic'
        ? [...vector(this.acceleration), this.drag, this.rotationAcceleration, ...rotation]
        : this.parametricMotionEnabled
          ? [...path, ...rotation]
          : []

    const curveNames = this.resolvedCurves.map(curve => curve.key.toLowerCase())
    const readsCurve = ({ program }: CachedExpression) => {
      const source = program?.source.toLowerCase()
      return source !== undefined && curveNames.some(name => source.includes(name))
    }
    this.skipsCurves =
      this.resolvedCurves.length > 0 &&
      this.skippedLook !== null &&
      !hasEvents &&
      // These run in every step, and may read a curve.
      !this.uvHasAssignments &&
      !this.hasParticleWorldInteractions &&
      none(curves, true) &&
      this.slotCurves.length === 0 &&
      ![
        ...curves,
        ...motion,
        ...this.particleUpdateExpressions,
        ...this.particleRenderExpressions,
        this.particleExpiration
      ].some(readsCurve)

    if (
      !none(color) ||
      !none(curves) ||
      this.uvHasAssignments ||
      this.hasParticleWorldInteractions ||
      this.particleTimelineEntries.length > 0 ||
      hasEvents ||
      // Particles can count each other in the middle of a step.
      this.countsParticles ||
      this.particleExpiration.staticValue !== 0 ||
      !none(this.particleUpdateExpressions)
    )
      return
    const render = sum([...this.particleRenderExpressions, ...size, ...facing])
    const step = sum(motion)
    if (render === null || step === null) return
    this.skippedRender = render
    this.skippedStep = step + render

    // An entity box without an entity reports that when a particle is born.
    if (config.shape === 'entity_aabb') return
    const shape =
      config.shape === 'box'
        ? vector(this.shapeHalfDimensions)
        : config.shape === 'sphere'
          ? [this.shapeRadius]
          : config.shape === 'disc'
            ? [this.shapeRadius, ...vector(this.shapePlaneNormal)]
            : []
    const speed = this.speedVector
      ? vector(this.speedVector)
      : [
          ...(config.direction === 'inwards' || config.direction === 'outwards'
            ? []
            : vector(this.directionVector)),
          this.speed
        ]
    this.skippedBirth = sum([
      ...this.particleCreationExpressions,
      ...vector(this.shapeOffset),
      ...shape,
      ...speed,
      this.initialRotation,
      this.rotationRate,
      this.rotationDrag,
      ...path,
      ...(this.parametricMotionEnabled || config.motion === 'dynamic' ? rotation : [])
    ])
  }
}
