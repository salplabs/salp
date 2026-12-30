import { BILLBOARD_STRIDE } from '@salpland/pyrosome/billboards'
import {
  type WorldTransform as Camera,
  worldMatrix,
  Affine,
  Quaternion,
  Vector3
} from '@salpland/pyrosome/spatial'
import {
  Molang,
  molangRandomBuiltins,
  type MolangEnvironment,
  type MolangValue
} from '@salpland/molang'
import { parseParticleDocument, type ParticleConfig, visitEventRecords } from './config'
import { ParticleArena, type ParticleState } from './arena'
import { SeededRandom } from './prng'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
import type {
  ParticleAssetResolver,
  ParticleAttachment,
  ParticleDiagnostic,
  ParticleClock,
  ParticleDocument,
  ParticleEffectEvent,
  ParticleInspection,
  ParticleBoundsVisitor,
  ParticleAttachmentOptions,
  ParticlePreviewSpawner,
  ParticleRuntimeOptions,
  ParticleTextureStatus,
  TextureSource,
  Vec3,
  Vec4
} from './types'
import { type TextureLoadResult, loadTexture } from './particleTextures'
import {
  type CachedExpression,
  PARTICLE_MOLANG_SLOTS,
  PARTICLE_SLOT_COUNT,
  SLOT_EMITTER_AGE,
  SLOT_EMITTER_LIFETIME,
  SLOT_EMITTER_RANDOM_1,
  SLOT_EMITTER_RANDOM_2,
  SLOT_EMITTER_RANDOM_3,
  SLOT_EMITTER_RANDOM_4,
  SLOT_PARTICLE_AGE,
  SLOT_PARTICLE_LIFETIME,
  SLOT_PARTICLE_RANDOM_1,
  SLOT_PARTICLE_RANDOM_2,
  SLOT_PARTICLE_RANDOM_3,
  SLOT_PARTICLE_RANDOM_4,
  number,
  objectValue,
  cloneValue,
  cloneVariables,
  compileExpression,
  isSpawnConstantExpression,
  skippedDraws,
  staticValue
} from './particleEvaluation'
import { type ResolvedColor, resolveParticleColor, writeParticleColor } from './particleColors'
import { type RendererBundle, commitBatch, createRenderer } from './particleRendering'
import { ParticleReplay } from './emitter/replay'
import { profileNow, spawnParticles } from './emitter/spawn'
import { ParticleRenderOrder } from './particleRenderOrder'
import {
  type SweepScratch,
  type ResolvedCurve,
  type TravelDistanceEventEntry,
  normalizeBlockName,
  resolveCurves,
  resolveTravelDistanceEvents,
  simulateWorldInteractions,
  resolveFacingPlane,
  updateCurves,
  updateParticleOrientation
} from './emitter/update'

/** Longest replay after an edit; seeking this far takes a few milliseconds for most effects. */
const REPLAY_LIMIT_SECONDS = 20

type QueuedParticleEffect = {
  name: string
  effect: string
  type?: string
  preEffectExpression?: string
}

type TimelineEntry = { time: number; names: string[] }

/** A vector expression compiled once per configuration. */
type ResolvedVector = {
  readonly x: CachedExpression
  readonly y: CachedExpression
  readonly z: CachedExpression
  /** Bedrock-unit value when every component is constant. */
  readonly static?: Vec3
}

/** Collision component expressions compiled once per configuration. */
type ResolvedCollision = {
  readonly enabled: CachedExpression
  readonly drag: CachedExpression
  readonly restitution: CachedExpression
  readonly radius: CachedExpression
  readonly events: ReadonlyArray<{ names: string[]; minSpeed: CachedExpression }>
}

const maxEventVisits = 1024
const emptyQueuedEffects: QueuedParticleEffect[] = []

function writeUvRect(
  target: Float64Array,
  width: number,
  height: number,
  uvX: number,
  uvY: number,
  sizeWidth: number,
  sizeHeight: number
) {
  const safeWidth = Math.max(0.0001, sizeWidth)
  const safeHeight = Math.max(0.0001, sizeHeight)
  // Clamp the complete rectangle, not only its origin. This keeps an
  // authored atlas region inside the actual texture when an expression
  // temporarily produces a negative or overflowing UV.
  const left = Math.max(0, Math.min(width, uvX))
  const top = Math.max(0, Math.min(height, uvY))
  const right = Math.max(left, Math.min(width, uvX + safeWidth))
  const bottom = Math.max(top, Math.min(height, uvY + safeHeight))
  target[0] = left / width
  target[1] = top / height
  target[2] = (right - left) / width
  target[3] = (bottom - top) / height
}

function resolveTimeline(timeline: Record<string, unknown>): TimelineEntry[] {
  const entries: TimelineEntry[] = []
  for (const [rawTime, value] of Object.entries(timeline)) {
    const time = Number(rawTime)
    if (!Number.isFinite(time)) continue
    const names = Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string')
      : typeof value === 'string'
        ? [value]
        : []
    if (names.length > 0) entries.push({ time, names })
  }
  return entries.sort((left, right) => left.time - right.time)
}

export class ParticleEffectInstance {
  /** Host visibility survives reloads, independently of sprite readiness. */
  hidden = false
  get visible() {
    return !this.hidden && this.#renderer !== null
  }
  readonly diagnostics: ParticleDiagnostic[] = []
  readonly path?: string
  readonly clock?: ParticleClock
  readonly clockStart?: number
  config: ParticleConfig
  readonly options: ParticleRuntimeOptions
  readonly #assets: ParticleAssetResolver
  readonly #molang: Molang
  readonly #environment: MolangEnvironment
  readonly #baseVariables: Record<string, MolangValue>
  emitterVariables: Record<string, MolangValue>
  readonly random: SeededRandom
  readonly #uvRandom = new SeededRandom()
  #expressionRandom: SeededRandom
  readonly #seed: number
  readonly attachment?: ParticleAttachment
  readonly #eventStack: {
    definition: unknown
    name: string
    index: number
    randomized: boolean
  }[] = []
  #eventDepth = 0
  readonly #eventHandler?: (event: ParticleEffectEvent) => void
  readonly #soundHandler?: ParticleRuntimeOptions['onSoundEvent']
  readonly #preEffectExpression?: string
  readonly #playback: ParticleAttachmentOptions['playback']
  readonly #previewSpawner?: ParticlePreviewSpawner
  readonly #emitOne: ParticleAttachmentOptions['emitOne']
  readonly #beforeStep?: (elapsedSeconds: number) => void
  /** Birth order of the next particle; restarts with the effect. */
  particleSerial = 0
  #nextPreviewSpawn = 0
  readonly arena: ParticleArena
  readonly eventPosition?: Vector3
  #hasEmitterTravelEvents = false
  hasParticleTravelEvents = false
  hasParticleWorldInteractions = false
  parametricMotionEnabled = false
  #needsParticleAge = false
  #needsParticleLifetime = false
  #needsParticleRandom = false
  needsParticlePosition = false
  needsParticleDirection = false
  needsEmitterSnapshot = false
  needsParticleVariableReset = false
  #staticAmount?: number
  #staticMaximum?: number
  #staticRate?: number
  #staticActiveTime?: number
  #staticSleepTime?: number
  staticShapeRadius?: number
  staticSpeed?: number
  staticInitialRotation?: number
  staticRotationRate?: number
  staticRotationDrag?: number
  staticLifetime?: number
  #staticDrag?: number
  #staticRotationAcceleration?: number
  staticDirectionMinSpeed?: number
  #loopActiveTime = 0
  #loopSleepTime = 0
  #loopAmount = 0
  loopMaximum = 0
  #staticSizeX?: number
  #staticSizeY?: number
  #staticParticleExpiration?: number
  #requiresTransparencySort = false
  facingMode = 'rotate_xyz'
  compiledDirectionMinSpeed!: CachedExpression
  compiledLifetime!: CachedExpression
  compiledSpeed!: CachedExpression
  compiledInitialRotation!: CachedExpression
  compiledRotationRate!: CachedExpression
  compiledRotationDrag!: CachedExpression
  #compiledDrag!: CachedExpression
  #compiledRotationAcceleration!: CachedExpression
  compiledShapeRadius!: CachedExpression
  #compiledSizeX!: CachedExpression
  #compiledSizeY!: CachedExpression
  #resolvedColor!: ResolvedColor
  // Per-particle expressions and component data resolved once per
  // configuration, so the particle loop does no string-keyed cache lookups.
  #compiledParticleExpiration!: CachedExpression
  compiledParametricRotation?: CachedExpression
  compiledParticleCreationExpressions: CachedExpression[] = []
  #compiledParticleUpdateExpressions: CachedExpression[] = []
  #compiledParticleRenderExpressions: CachedExpression[] = []
  #compiledAcceleration!: ResolvedVector
  compiledParametricPosition!: ResolvedVector
  compiledParametricDirection?: ResolvedVector
  compiledShapeOffset!: ResolvedVector
  compiledShapeHalfDimensions!: ResolvedVector
  compiledShapePlaneNormal!: ResolvedVector
  compiledDirectionVector!: ResolvedVector
  compiledDirectionCustom!: ResolvedVector
  compiledSpeedVector?: ResolvedVector
  compiledCollision?: ResolvedCollision
  // Emitter expressions evaluated every step or loop.
  #compiledActivation!: CachedExpression
  #compiledExpiration!: CachedExpression
  #compiledRate!: CachedExpression
  #compiledAmount!: CachedExpression
  compiledMaximum!: CachedExpression
  #compiledActiveTime!: CachedExpression
  #compiledSleepTime!: CachedExpression
  #compiledEmitterCreationExpressions: CachedExpression[] = []
  #compiledEmitterUpdateExpressions: CachedExpression[] = []
  #compiledLoopingTravelDistances: CachedExpression[] = []
  #uvExpressions!: CachedExpression[]
  #fixedFlipbook = false
  compiledKillPlane?: [CachedExpression, CachedExpression, CachedExpression, CachedExpression]
  resolvedCurves: ResolvedCurve[] = []
  particleTravelDistanceEvents: TravelDistanceEventEntry[] = []
  #emitterTravelDistanceEvents: TravelDistanceEventEntry[] = []
  expireInBlockSet: ReadonlySet<string> | null = null
  expireNotInBlockSet: ReadonlySet<string> | null = null
  particleTimelineEntries: TimelineEntry[] = []
  #emitterTimelineEntries: TimelineEntry[] = []
  /** UV rectangle shared by every particle when no UV input is dynamic. */
  #constantUv = false
  /** Non-animated UV expressions that depend only on spawn-constant particle properties. */
  #uvConstantPerParticle = false
  #uvHasAssignments = false
  #countsParticles = false
  readonly #hasHostRandom: boolean
  // What a replay can leave out of the steps that nobody sees. Each is the count
  // of random numbers to take instead, or null when the work has to be done.
  /** The look of a particle that lives on. */
  #skippedLook: number | null = null
  /** Curves that only the look reads. */
  #skipsCurves = false
  /** The birth and each step of a particle that is gone by the time anyone looks. */
  #skippedBirth: number | null = null
  #skippedStep: number | null = null
  #skippedRender = 0
  /** Whether a replay runs a step that nobody sees. */
  #unseen = false
  /** Set in those steps when only the particles that outlive them have to be simulated. */
  #replay: ParticleReplay | null = null
  #lastUvTextureWidth = 0
  #lastUvTextureHeight = 0
  /** Flat typed-array slots bound to `environment[MOLANG_SLOTS]` during particle evaluation. */
  readonly #slotValues = new Float64Array(PARTICLE_SLOT_COUNT)
  readonly #tempRenderQuaternion = new Quaternion()
  readonly tempOrientation = new Quaternion()
  #renderer: RendererBundle | null = null
  /** Borrowed until the next texture commit or disposal. */
  get billboardBatch() {
    return this.#renderer
  }
  #time = 0
  #elapsedTime = 0
  #spawnAccumulator = 0
  #enabled = false
  #emitting = false
  #completed = false
  #instantEmitted = false
  manualVelocity?: Vec3
  #emitterTravelledDistance = 0
  #loopingEmitterTravelledDistance: number[] = []
  readonly #lastEmitterPosition = new Vector3()
  #emitterExpirationTriggered = false
  #disposed = false
  #playGeneration = 0
  #stepping = false
  #pendingUvUpload = false
  #textureGeneration = 0
  camera: Camera | null = null
  #textureStatusValue: ParticleTextureStatus = { state: 'loading' }
  readonly maxParticleCapacity: number
  readonly #pendingTextureReleases = new Set<() => void>()
  /** The Molang environment is shared by compiled expressions. Keep it bound
   * to one particle for a whole simulation/render operation so we do not
   * clone the particle variable tree for every scalar expression. */
  #activeParticle: ParticleState | null = null
  #variableEpoch = 0
  readonly cameraQuaternion = new Quaternion()
  /** World position of `camera`, read once per step rather than per particle. */
  readonly cameraPosition = new Vector3()
  /** Plane rotation of an `emitter_transform_*` billboard in emitter space; null otherwise. */
  facingPlane: Quaternion | null = null
  /** Attachment rotation combined with `facingPlane`, refreshed with the attachment matrix. */
  readonly emitterPlaneRotation = new Quaternion()
  readonly #tempPosition = new Vector3()
  readonly tempQuaternion = new Quaternion()
  readonly tempFacingDirection = new Vector3()
  readonly tempSide = new Vector3()
  readonly tempEmitterQuaternion = new Quaternion()
  readonly spinQuaternion = new Quaternion()
  readonly spinAxis = new Vector3(0, 0, 1)
  readonly tempCameraPosition = new Vector3()
  readonly tempDirection = new Vector3()
  readonly tempAxis = new Vector3()
  readonly tempVector = new Vector3()
  readonly tempSpawnInverseRotation = new Quaternion()
  readonly tempEmitterPosition = new Vector3()
  readonly tempKillOrigin = new Vector3()
  readonly tempKillPosition = new Vector3()
  readonly tempCollisionInverse = new Affine()
  readonly tempSpawnPoint: Vec3 = [0, 0, 0]
  readonly tempSpawnOffset: Vec3 = [0, 0, 0]
  readonly tempSpawnHalf: Vec3 = [0, 0, 0]
  readonly tempSpawnDirection: Vec3 = [0, 0, 0]
  readonly tempSpawnVelocityBedrock: Vec3 = [0, 0, 0]
  sweepScratch?: SweepScratch
  readonly tempCollisionFrom: Vec3 = [0, 0, 0]
  readonly tempParticleBedrockPosition: Vec3 = [0, 0, 0]
  readonly tempKillPlaneCoefficients: Vec4 = [0, 0, 0, 0]
  readonly #cachedAttachmentMatrix = new Affine()
  readonly #attachmentRotation = new Quaternion()
  #attachmentMatrixReady = false
  profileSpawnMs = 0
  profileRenderPreparationMs = 0
  profileMolangMs = 0
  profileSpawnParticles = 0
  #profileMolangEvaluations = 0
  #profileStaticMolangEvaluations = 0
  #profileDynamicMolangEvaluations = 0
  #profileVariableScopeCopies = 0
  readonly tempUp = new Vector3(0, 1, 0)
  readonly tempRight = new Vector3()
  readonly tempNormal = new Vector3()
  readonly tempBasis = new Affine()

  /** Compile event expressions up front so the first event does not stall a frame. */
  #precompileEventExpressions() {
    const expressions: string[] = []
    const compileValue = (value: unknown) => {
      if (typeof value === 'string') expressions.push(value)
      if (typeof value === 'string' || typeof value === 'number')
        compileExpression(this.#molang, value)
    }
    visitEventRecords(this.config.events, event => {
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

  #noteExpression(cached: CachedExpression) {
    if (!this.options.onProfile) return
    this.#profileMolangEvaluations++
    if (cached.literal !== undefined || cached.staticValue !== undefined)
      this.#profileStaticMolangEvaluations++
    else this.#profileDynamicMolangEvaluations++
  }

  #profileCounters() {
    const arena = this.arena.stats
    return {
      spawnedParticles: this.profileSpawnParticles,
      arenaCapacity: arena.capacity,
      arenaGrowths: arena.growths,
      arenaPoolMisses: arena.poolMisses,
      molangEvaluations: this.#profileMolangEvaluations,
      staticMolangEvaluations: this.#profileStaticMolangEvaluations,
      dynamicMolangEvaluations: this.#profileDynamicMolangEvaluations,
      variableScopeCopies: this.#profileVariableScopeCopies
    }
  }

  #resetProfileCounters() {
    this.profileSpawnParticles = 0
    this.#profileMolangEvaluations = 0
    this.#profileStaticMolangEvaluations = 0
    this.#profileDynamicMolangEvaluations = 0
    this.#profileVariableScopeCopies = 0
    this.arena.resetStats()
  }

  /** Rebuild every value derived from the parsed document. This is also used
   * by hot replacement; keeping it centralized prevents old static values or
   * dependency flags from surviving a particle-source reload. */
  #rebuildConfigState() {
    this.parametricMotionEnabled =
      this.config.motion === 'parametric' &&
      this.config.rateMode !== 'manual' &&
      (this.config.shape !== 'entity_aabb' || this.config.emitterLocalSpace.position)
    if (this.config.motion === 'parametric' && !this.parametricMotionEnabled) {
      this.addDiagnosticOnce({
        severity: 'warning',
        code: 'parametric-motion-unsupported',
        component: 'particle_motion_parametric',
        path: this.path,
        message:
          'Parametric motion is ignored for manual emitters and non-local entity AABB emitters.'
      })
    }
    if (this.config.emitterLocalSpace.rotation && !this.config.emitterLocalSpace.position) {
      this.addDiagnosticOnce({
        severity: 'warning',
        code: 'invalid-local-space-combination',
        component: 'emitter_local_space',
        path: this.path,
        message:
          'emitter_local_space.rotation requires position=true; Bedrock marks this combination invalid.'
      })
    }
    this.#emitterTravelDistanceEvents = resolveTravelDistanceEvents(
      this.config.emitterTravelDistanceEvents
    )
    this.particleTravelDistanceEvents = resolveTravelDistanceEvents(
      this.config.travelDistanceEvents
    )
    this.expireInBlockSet =
      this.config.expireInBlocks.length > 0
        ? new Set(this.config.expireInBlocks.map(normalizeBlockName))
        : null
    this.expireNotInBlockSet =
      this.config.expireNotInBlocks.length > 0
        ? new Set(this.config.expireNotInBlocks.map(normalizeBlockName))
        : null
    this.#hasEmitterTravelEvents =
      this.#emitterTravelDistanceEvents.length > 0 ||
      this.config.loopingEmitterTravelDistanceEvents.length > 0
    this.hasParticleTravelEvents = this.particleTravelDistanceEvents.length > 0
    this.hasParticleWorldInteractions =
      this.hasParticleTravelEvents ||
      Boolean(this.config.killPlane) ||
      this.expireInBlockSet !== null ||
      this.expireNotInBlockSet !== null ||
      Boolean(this.config.collision?.enabled)

    const eventSource = this.#precompileEventExpressions()
    const expressionSource = (
      JSON.stringify({ ...this.config, events: undefined }) + eventSource
    ).toLowerCase()
    this.#needsParticleAge =
      Object.keys(this.config.curves).length > 0 ||
      expressionSource.includes('particle_age') ||
      expressionSource.includes('particleage')
    this.#needsParticleLifetime =
      Object.keys(this.config.curves).length > 0 ||
      expressionSource.includes('particle_lifetime') ||
      expressionSource.includes('particlelifetime')
    this.#needsParticleRandom =
      expressionSource.includes('particle_random_') || expressionSource.includes('particlerandom')
    this.#countsParticles = expressionSource.includes('effect_particle_count')
    this.needsParticlePosition =
      expressionSource.includes('particle_position') ||
      expressionSource.includes('particleposition')
    this.needsParticleDirection =
      expressionSource.includes('particle_direction') ||
      expressionSource.includes('particledirection')
    this.needsEmitterSnapshot =
      !!this.#preEffectExpression ||
      Object.keys(this.#baseVariables).length > 0 ||
      this.config.emitterCreationExpressions.length > 0 ||
      this.config.emitterUpdateExpressions.length > 0 ||
      this.config.emitterCreationEvents.length > 0
    this.needsParticleVariableReset =
      Object.keys(this.config.curves).length > 0 ||
      this.config.particleCreationExpressions.length > 0 ||
      this.config.particleUpdateExpressions.length > 0 ||
      this.config.particleRenderExpressions.length > 0 ||
      this.config.particleCreationEvents.length > 0 ||
      this.config.particleExpirationEvents.length > 0 ||
      Object.keys(this.config.particleTimeline).length > 0 ||
      // Scalar component expressions can also contain assignments. Resetting
      // pooled scopes for those definitions prevents a value written by one
      // particle from leaking into the next acquired slot.
      /(^|[^=])=([^=]|$)/.test(expressionSource)

    const compiled = (expression: string | number) => compileExpression(this.#molang, expression)
    this.#compiledAmount = compiled(this.config.amount)
    this.compiledMaximum = compiled(this.config.maximum)
    this.#compiledRate = compiled(this.config.rate)
    this.#compiledActiveTime = compiled(this.config.activeTime)
    this.#compiledSleepTime = compiled(this.config.sleepTime)
    this.compiledShapeRadius = compiled(this.config.shapeRadius)
    this.compiledSpeed = compiled(this.config.speed)
    this.compiledInitialRotation = compiled(this.config.initialRotation)
    this.compiledRotationRate = compiled(this.config.rotationRate)
    this.compiledRotationDrag = compiled(this.config.rotationDrag)
    this.compiledLifetime = compiled(this.config.lifetime)
    this.#compiledDrag = compiled(this.config.drag)
    this.#compiledRotationAcceleration = compiled(this.config.rotationAcceleration)
    this.compiledDirectionMinSpeed = compiled(this.config.directionMinSpeed)
    this.#compiledSizeX = compiled(this.config.size[0])
    this.#compiledSizeY = compiled(this.config.size[1])
    const colorExpressions: CachedExpression[] = []
    this.#resolvedColor = resolveParticleColor(this.config.color, expression => {
      const result = compiled(expression)
      colorExpressions.push(result)
      return result
    })
    this.#staticAmount = staticValue(this.#compiledAmount)
    this.#staticMaximum = staticValue(this.compiledMaximum)
    this.#staticRate = staticValue(this.#compiledRate)
    this.#staticActiveTime = staticValue(this.#compiledActiveTime)
    this.#staticSleepTime = staticValue(this.#compiledSleepTime)
    this.staticShapeRadius = staticValue(this.compiledShapeRadius)
    this.staticSpeed = staticValue(this.compiledSpeed)
    this.staticInitialRotation = staticValue(this.compiledInitialRotation)
    this.staticRotationRate = staticValue(this.compiledRotationRate)
    this.staticRotationDrag = staticValue(this.compiledRotationDrag)
    this.staticLifetime = staticValue(this.compiledLifetime)
    this.#staticDrag = staticValue(this.#compiledDrag)
    this.#staticRotationAcceleration = staticValue(this.#compiledRotationAcceleration)
    this.staticDirectionMinSpeed = staticValue(this.compiledDirectionMinSpeed)
    this.#staticSizeX = staticValue(this.#compiledSizeX)
    this.#staticSizeY = staticValue(this.#compiledSizeY)
    this.#requiresTransparencySort = this.config.material.toLowerCase().includes('blend')
    this.facingMode = this.config.facing.toLowerCase()
    this.facingPlane = resolveFacingPlane(this.facingMode)
    this.compiledShapeOffset = this.#resolveVector(this.config.shapeOffset)
    this.compiledShapeHalfDimensions = this.#resolveVector(this.config.shapeHalfDimensions)
    this.compiledShapePlaneNormal = this.#resolveVector(this.config.shapePlaneNormal)
    this.compiledDirectionVector = this.#resolveVector(this.config.directionVector)
    this.compiledDirectionCustom = this.#resolveVector(this.config.directionCustom)
    this.compiledSpeedVector = this.config.speedVector
      ? this.#resolveVector(this.config.speedVector)
      : undefined
    this.#compiledActivation = compiled(this.config.activation)
    this.#compiledExpiration = compiled(this.config.expiration)
    this.#compiledEmitterCreationExpressions = this.config.emitterCreationExpressions.map(compiled)
    this.#compiledEmitterUpdateExpressions = this.config.emitterUpdateExpressions.map(compiled)
    this.#compiledLoopingTravelDistances = this.config.loopingEmitterTravelDistanceEvents.map(
      entry => compiled(entry.distance)
    )
    const collision = this.config.collision
    this.compiledCollision = collision && {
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

    this.#compiledParticleExpiration = compiled(this.config.particleExpiration)
    this.#staticParticleExpiration = staticValue(this.#compiledParticleExpiration)
    this.compiledParametricRotation = this.config.parametricRotation
      ? compiled(this.config.parametricRotation)
      : undefined
    this.compiledParticleCreationExpressions = this.config.particleCreationExpressions.map(compiled)
    this.#compiledParticleUpdateExpressions = this.config.particleUpdateExpressions.map(compiled)
    this.#compiledParticleRenderExpressions = this.config.particleRenderExpressions.map(compiled)
    this.#compiledAcceleration = this.#resolveVector(this.config.acceleration)
    this.compiledParametricPosition = this.#resolveVector(this.config.parametricPosition)
    this.compiledParametricDirection = this.config.parametricDirection
      ? this.#resolveVector(this.config.parametricDirection)
      : undefined
    // Each lane stores its literal, folded value or program exactly once.
    // Preserve expression evaluation order, including assignments in UVs.
    const uv = (this.#uvExpressions = [
      ...this.config.textureSize,
      ...this.config.textureUv,
      ...this.config.textureUvSize,
      ...this.config.flipbookBaseUv,
      ...this.config.flipbookSizeUv,
      ...this.config.flipbookStepUv,
      this.config.flipbookMaxFrame
    ].map(compiled))
    this.#uvHasAssignments = uv.some(expression => expression.hasAssignments)
    const dimensions =
      (this.config.textureSizeFromImage[0] || staticValue(uv[0]!) !== undefined) &&
      (this.config.textureSizeFromImage[1] || staticValue(uv[1]!) !== undefined)
    this.#fixedFlipbook =
      dimensions && uv.slice(6, 12).every(value => staticValue(value) !== undefined)
    const plane = this.config.killPlane
    this.compiledKillPlane = plane
      ? [
          compiled(plane[0] ?? 0),
          compiled(plane[1] ?? 0),
          compiled(plane[2] ?? 0),
          compiled(plane[3] ?? 0)
        ]
      : undefined
    const curveExpressions: CachedExpression[] = []
    this.resolvedCurves = resolveCurves(this.config.curves, expression => {
      const result = compiled(expression)
      curveExpressions.push(result)
      return result
    })
    this.particleTimelineEntries = resolveTimeline(this.config.particleTimeline)
    this.#emitterTimelineEntries = resolveTimeline(this.config.emitterTimeline)
    const fullTexture =
      this.config.textureMode === 'full' ||
      (!this.config.textureUvEnabled && this.config.textureMode !== 'animated')
    this.#constantUv =
      this.config.textureMode !== 'animated' &&
      (fullTexture || dimensions) &&
      uv.slice(2, 6).every(value => staticValue(value) !== undefined)
    this.#uvConstantPerParticle =
      !this.#constantUv &&
      this.config.textureMode !== 'animated' &&
      this.config.textureUvEnabled &&
      !('particle_random_1' in this.config.curves) &&
      !('particle_random_2' in this.config.curves) &&
      !('particle_random_3' in this.config.curves) &&
      !('particle_random_4' in this.config.curves) &&
      !('particle_lifetime' in this.config.curves) &&
      isSpawnConstantExpression(this.config.textureSize[0]) &&
      isSpawnConstantExpression(this.config.textureSize[1]) &&
      isSpawnConstantExpression(this.config.textureUv[0]) &&
      isSpawnConstantExpression(this.config.textureUv[1]) &&
      isSpawnConstantExpression(this.config.textureUvSize[0]) &&
      isSpawnConstantExpression(this.config.textureUvSize[1])
    this.#lastUvTextureWidth = 0
    this.#lastUvTextureHeight = 0
    this.#planReplay(colorExpressions, curveExpressions)
  }

  /** Work out what a replay can leave out. */
  #planReplay(color: readonly CachedExpression[], curves: readonly CachedExpression[]) {
    // A host's own `math.random` keeps a state that skipped calls would change.
    const drawsAreOurs = !this.#hasHostRandom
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
    const size = [this.#compiledSizeX, this.#compiledSizeY]
    const facing =
      this.facingMode === 'rotate_xyz'
        ? []
        : config.directionMode === 'custom_direction'
          ? vector(this.compiledDirectionCustom)
          : config.directionMode === 'derive_from_velocity'
            ? [this.compiledDirectionMinSpeed]
            : []
    // Events can pause the replay, or read a particle.
    const hasEvents = Object.keys(config.events).length > 0
    this.#skippedLook = none(color, true) ? sum([...size, ...facing], true) : null
    // A pause shows the look of its step, which needs the numbers drawn for it.
    if (hasEvents && this.#skippedLook !== 0) this.#skippedLook = null

    const rotation = this.compiledParametricRotation ? [this.compiledParametricRotation] : []
    const path = this.parametricMotionEnabled
      ? [
          ...vector(this.compiledParametricPosition),
          ...(this.compiledParametricDirection ? vector(this.compiledParametricDirection) : [])
        ]
      : []
    const motion =
      config.motion === 'dynamic'
        ? [
            ...vector(this.#compiledAcceleration),
            this.#compiledDrag,
            this.#compiledRotationAcceleration,
            ...rotation
          ]
        : this.parametricMotionEnabled
          ? [...path, ...rotation]
          : []

    const curveNames = this.resolvedCurves.map(curve => curve.key.toLowerCase())
    const readsCurve = ({ program }: CachedExpression) => {
      const source = program?.source.toLowerCase()
      return source !== undefined && curveNames.some(name => source.includes(name))
    }
    this.#skipsCurves =
      this.resolvedCurves.length > 0 &&
      this.#skippedLook !== null &&
      !hasEvents &&
      // These run in every step, and may read a curve.
      !this.#uvHasAssignments &&
      !this.hasParticleWorldInteractions &&
      none(curves, true) &&
      this.resolvedCurves.every(curve => curve.slot < 0) &&
      ![
        ...curves,
        ...motion,
        ...this.#compiledParticleUpdateExpressions,
        ...this.#compiledParticleRenderExpressions,
        this.#compiledParticleExpiration
      ].some(readsCurve)

    this.#skippedBirth = this.#skippedStep = null
    this.#skippedRender = 0
    if (
      !none(color) ||
      !none(curves) ||
      this.#uvHasAssignments ||
      this.hasParticleWorldInteractions ||
      this.particleTimelineEntries.length > 0 ||
      hasEvents ||
      // Particles can count each other in the middle of a step.
      this.#countsParticles ||
      this.#staticParticleExpiration !== 0 ||
      !none(this.#compiledParticleUpdateExpressions)
    )
      return
    const render = sum([...this.#compiledParticleRenderExpressions, ...size, ...facing])
    const step = sum(motion)
    if (render === null || step === null) return
    this.#skippedRender = render
    this.#skippedStep = step + render

    // An entity box without an entity reports that when a particle is born.
    if (config.shape === 'entity_aabb') return
    const shape =
      config.shape === 'box'
        ? vector(this.compiledShapeHalfDimensions)
        : config.shape === 'sphere'
          ? [this.compiledShapeRadius]
          : config.shape === 'disc'
            ? [this.compiledShapeRadius, ...vector(this.compiledShapePlaneNormal)]
            : []
    const speed = this.compiledSpeedVector
      ? vector(this.compiledSpeedVector)
      : [
          ...(config.direction === 'inwards' || config.direction === 'outwards'
            ? []
            : vector(this.compiledDirectionVector)),
          this.compiledSpeed
        ]
    this.#skippedBirth = sum([
      ...this.compiledParticleCreationExpressions,
      ...vector(this.compiledShapeOffset),
      ...shape,
      ...speed,
      this.compiledInitialRotation,
      this.compiledRotationRate,
      this.compiledRotationDrag,
      ...path,
      ...(this.parametricMotionEnabled || config.motion === 'dynamic' ? rotation : [])
    ])
  }

  #skipDraws(count: number) {
    for (let index = 0; index < count; index++) this.random.next()
  }

  /** Leave out the rest of a birth when nobody will see the particle. */
  skipBirth(particle: ParticleState) {
    const replay = this.#replay
    if (!replay) return false
    replay.add(particle, 0, this.arena.columns.lifetime[particle.slot]!)
    if (this.#skippedBirth === null || !replay.isGone(particle.slot)) return false
    this.#skipDraws(this.#skippedBirth)
    return true
  }

  #resolveVector(values: readonly (string | number)[]): ResolvedVector {
    const x = compileExpression(this.#molang, values[0] ?? 0)
    const y = compileExpression(this.#molang, values[1] ?? 0)
    const z = compileExpression(this.#molang, values[2] ?? 0)
    const staticX = x.literal ?? x.staticValue
    const staticY = y.literal ?? y.staticValue
    const staticZ = z.literal ?? z.staticValue
    return staticX !== undefined && staticY !== undefined && staticZ !== undefined
      ? { x, y, z, static: [staticX, staticY, staticZ] }
      : { x, y, z }
  }

  constructor(
    document: ParticleDocument | Record<string, unknown>,
    options: ParticleAttachmentOptions = {},
    runtimeOptions: ParticleRuntimeOptions = {}
  ) {
    this.path =
      options.path ??
      ('path' in document && typeof document.path === 'string' ? document.path : undefined)
    this.clock = options.clock
    this.clockStart =
      options.clockStart == null || !Number.isFinite(options.clockStart)
        ? undefined
        : Math.max(0, options.clockStart)
    this.options = runtimeOptions
    this.#playback = options.playback
    this.#previewSpawner = options.previewSpawner
    this.#emitOne = options.emitOne
    this.#beforeStep = options.beforeStep
    this.eventPosition = options.eventPosition
      ? new Vector3(
          options.eventPosition[0] * BEDROCK_MODEL_UNITS_PER_BLOCK,
          options.eventPosition[1] * BEDROCK_MODEL_UNITS_PER_BLOCK,
          options.eventPosition[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
        )
      : undefined
    this.#assets = runtimeOptions.assets ?? {}
    this.config = parseParticleDocument(document)
    this.diagnostics.push(...this.config.diagnostics)
    if (this.config.lighting && !runtimeOptions.world?.getLight) {
      this.diagnostics.push({
        severity: 'warning',
        code: 'lighting-query-required',
        component: 'particle_appearance_lighting',
        message: 'Particle lighting needs a host light query; the preview uses unlit colors.'
      })
    }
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
      effect_particle_count: runtimeOptions.effectParticleCount ?? (() => this.arena.activeCount),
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
    this.#seed = options.seed ?? runtimeOptions.seed ?? 0
    this.random = new SeededRandom(this.#seed)
    this.#expressionRandom = this.random
    const hostMath = objectValue(this.#environment.math)
    this.#hasHostRandom = 'random' in hostMath || 'random_integer' in hostMath
    this.#environment.math = {
      ...molangRandomBuiltins(() => this.#expressionRandom.next()),
      ...hostMath
    }
    this.#molang = new Molang(this.#environment, {
      useCache: true,
      dynamicPaths: true,
      flatPaths: false,
      slots: PARTICLE_MOLANG_SLOTS
    })
    this.#preEffectExpression = options.preEffectExpression
    this.#rebuildConfigState()
    // An attached instance may be rendered before its caller gets a chance to
    // start it. Keep the anchor hidden until a completed texture handoff makes
    // the render batch visible.
    this.attachment = options.attachment
    this.#eventHandler = runtimeOptions.onEffectEvent
    this.#soundHandler = runtimeOptions.onSoundEvent
    this.maxParticleCapacity = Math.max(1, Math.floor(runtimeOptions.maxParticles ?? 1000))
    const staticBurst = this.config.rateMode === 'instant' ? (this.#staticAmount ?? 0) : 0
    const staticSteadyMaximum = this.config.rateMode === 'steady' ? (this.#staticMaximum ?? 0) : 0
    const initialCapacity = Math.min(
      this.maxParticleCapacity,
      Math.max(1, Math.floor(staticBurst) || Math.floor(staticSteadyMaximum) || 32)
    )
    this.arena = new ParticleArena(this.maxParticleCapacity, initialCapacity)
    if (options.autoStart !== false) void this.play()
  }

  get activeParticleCount() {
    return this.arena.activeCount
  }

  visitParticleBounds(visit: ParticleBoundsVisitor) {
    const { activeParticles, columns } = this.arena
    const { worldPosition, size } = columns
    for (let i = 0; i < activeParticles.length; i++) {
      const { id, slot } = activeParticles[i]!
      const offset = slot * 3
      visit(
        id,
        worldPosition[offset]!,
        worldPosition[offset + 1]!,
        worldPosition[offset + 2]!,
        Math.max(size[slot * 2]!, size[slot * 2 + 1]!)
      )
    }
  }

  inspectParticle(id: number) {
    return this.arena.inspectParticle(id)
  }

  get particles() {
    return this.arena.activeInspections
  }

  get timeSeconds() {
    return this.#time
  }

  get definition() {
    return this.config
  }

  /** Absolute simulation time, including completed emitter loops. */
  get elapsedTimeSeconds() {
    return this.#elapsedTime
  }

  get active() {
    return this.#enabled
  }

  get finished() {
    return this.#completed
  }

  get textureStatus(): ParticleTextureStatus {
    return { ...this.#textureStatusValue }
  }

  play(reloadTexture = true) {
    return this.#start(reloadTexture)
  }

  async #start(
    reloadTexture: boolean,
    replayTime = 0,
    resume = true,
    replayChildren?: (time: number) => void
  ) {
    if (this.#disposed) return
    const hasRenderer = this.#renderer !== null
    const reuseRenderer =
      !reloadTexture && hasRenderer && this.#textureStatusValue.state !== 'loading'
    // A real texture reload keeps the old batch alive while the replacement is
    // decoded. A simulation-only restart can clear the old instance range.
    this.stop(true, !reuseRenderer && hasRenderer)
    const generation = ++this.#playGeneration
    const textureGeneration = ++this.#textureGeneration
    this.random.reset(this.#seed)
    this.#enabled = true
    this.#emitting = true
    this.#completed = false
    this.#time = 0
    this.#elapsedTime = 0
    this.particleSerial = 0
    this.#nextPreviewSpawn = 0
    this.#stepping = true
    try {
      this.#beforeStep?.(0)
      this.#spawnAccumulator = 0
      this.#instantEmitted = false
      this.manualVelocity = undefined
      this.#emitterTravelledDistance = 0
      this.#loopingEmitterTravelledDistance = this.config.loopingEmitterTravelDistanceEvents.map(
        () => 0
      )
      this.#refreshFrameTransforms()
      this.#lastEmitterPosition.setFromMatrixPosition(this.currentAttachmentMatrix())
      this.#emitterExpirationTriggered = false
      if (!reuseRenderer) {
        this.#textureStatusValue = {
          state: 'loading',
          reference: this.config.texture,
          sourcePath: this.path
        }
      }
      if (!hasRenderer) {
        // Keep the simulation alive while the source is being resolved, but do
        // not create a fallback render batch that could leak into a frame.
        this.#disposeRenderer()
      } else {
        // A current texture is a safe visual handoff while a replacement source
        // is loading. The new texture is committed atomically below.
        if (reuseRenderer) commitBatch(this.#renderer!, 0)
      }
      this.emitterVariables = cloneVariables(this.#baseVariables)
      this.#environment.variable = this.emitterVariables
      this.#randomizeEmitterVariables()
      this.#updateEmitterVariables()
      for (const expression of this.#compiledEmitterCreationExpressions)
        this.evaluateCompiledEmitter(expression)
      this.#updateEmitterVariables()
      if (this.#preEffectExpression) this.evaluateEmitter(this.#preEffectExpression)
      this.#initializeEmitterLoopState()
      this.triggerEvents(this.config.emitterCreationEvents)
      this.triggerTimelineEntries(this.#emitterTimelineEntries, -Number.EPSILON, 0)

      const initiallyActive = this.evaluateCompiledEmitter(this.#compiledActivation) !== 0
      const initiallyExpired = this.evaluateCompiledEmitter(this.#compiledExpiration) !== 0
      if (this.config.rateMode === 'instant' && initiallyActive && !initiallyExpired) {
        spawnParticles(this, this.#loopAmount, false)
        this.#instantEmitted = true
      }
      if (initiallyActive && !initiallyExpired) this.#runPreviewSpawner()

      if (this.#emitOne && this.config.rateMode === 'manual') {
        this.manualVelocity = this.#emitOne.velocity
        this.#spawnManually(1)
        this.manualVelocity = undefined
      }

      // Creation has already run. Replay the edited effect before yielding to the
      // texture loader so later ticks and playback commands keep their ordering.
      if (replayTime > 0 || (this.#emitOne && this.#uvHasAssignments && !reuseRenderer)) {
        this.#pendingUvUpload = !this.#constantUv && !reuseRenderer
        if (this.#uvHasAssignments || this.#pendingUvUpload) this.#writeRenderBatch(null, false)
        this.#simulateFor(replayTime, false, replayChildren)
        this.#elapsedTime = replayTime
      }
      if (!resume) this.pause()
    } finally {
      if (this.#activeParticle) this.leaveParticleContext(this.#activeParticle, null)
      this.#stepping = false
    }
    if (reuseRenderer) {
      if (replayTime > 0) this.flushRenderBatch()
      else this.#updateRenderBatch()
      if (this.options.onProfile) {
        this.options.onProfile({
          effectPath: this.path,
          spawnMs: this.profileSpawnMs,
          expressionPhaseMs: this.profileMolangMs,
          simulationMs: 0,
          batchMs: 0,
          textureMs: 0,
          activeParticles: this.arena.activeCount,
          renderPreparationMs: this.profileRenderPreparationMs,
          ...this.#profileCounters()
        })
        this.profileSpawnMs = 0
        this.profileRenderPreparationMs = 0
        this.profileMolangMs = 0
        this.#resetProfileCounters()
      }
      return
    }

    const textureStart = this.options.onProfile ? profileNow() : 0
    const loaded = await this.#loadTextureSource()
    if (
      this.#disposed ||
      generation !== this.#playGeneration ||
      textureGeneration !== this.#textureGeneration
    ) {
      return
    }
    this.#commitLoadedTexture(loaded)
    const onProfile = this.options.onProfile
    if (onProfile) {
      onProfile({
        effectPath: this.path,
        spawnMs: this.profileSpawnMs,
        expressionPhaseMs: this.profileMolangMs,
        simulationMs: 0,
        batchMs: 0,
        textureMs: profileNow() - textureStart,
        activeParticles: this.arena.activeCount,
        renderPreparationMs: this.profileRenderPreparationMs,
        ...this.#profileCounters()
      })
    }
    this.profileSpawnMs = 0
    this.profileRenderPreparationMs = 0
    this.profileMolangMs = 0
    if (this.options.onProfile) this.#resetProfileCounters()
  }

  stop(clearParticles = true, preserveRenderBatch = false) {
    if (!this.#disposed && (this.#stepping || this.#eventDepth))
      throw new Error(
        'Cannot stop, play or replace during a particle step. Wait for the step to finish.'
      )
    this.#playGeneration++
    this.#pendingUvUpload = false
    this.#textureGeneration++
    this.#enabled = false
    this.#emitting = false
    this.#completed = false
    if (clearParticles) {
      this.arena.clear()
      if (this.#renderer && !preserveRenderBatch) {
        commitBatch(this.#renderer, 0)
      }
    }
  }

  pause() {
    this.#enabled = false
    this.#emitting = false
  }

  async reset() {
    if (this.#disposed) return
    await this.play(false)
  }

  emit(count = 1, velocity?: Vec3) {
    if (this.#disposed || !this.#enabled || this.config.rateMode !== 'manual') return
    const previous = this.#stepping
    const context = this.#activeParticle
    this.#stepping = true
    this.manualVelocity = velocity
    try {
      this.#refreshFrameTransforms()
      this.#spawnManually(Math.max(0, Math.floor(count)))
      if (this.#pendingUvUpload) this.#writeRenderBatch(null, false)
      else this.#updateRenderBatch()
    } finally {
      this.manualVelocity = undefined
      if (this.#activeParticle && this.#activeParticle !== context)
        this.leaveParticleContext(this.#activeParticle, context)
      this.#stepping = previous
    }
  }

  /** Spawn for a manual emitter when its preview spawner is due. */
  #runPreviewSpawner() {
    const spawner = this.#previewSpawner
    if (!spawner || this.config.rateMode !== 'manual') return
    if (spawner.interval === undefined) {
      if (this.arena.activeCount > 0) return
    } else {
      if (this.#elapsedTime + 1e-9 < this.#nextPreviewSpawn) return
      this.#nextPreviewSpawn = this.#elapsedTime + Math.max(1 / 60, spawner.interval)
    }
    const maximum = Number(this.loopMaximum)
    const fallback = Number.isFinite(maximum) ? Math.min(400, Math.max(1, Math.floor(maximum))) : 20
    this.#spawnManually(Math.max(0, Math.floor(spawner.count ?? fallback)))
  }

  #spawnManually(amount: number) {
    for (let index = 0; index < amount; index++) {
      const before = this.arena.activeCount
      spawnParticles(this, 1, true)
      // A manual emitter at its current cap cannot make progress until the
      // host releases a particle. Avoid repeatedly evaluating an unchanged
      // cap expression for the rest of this emit request.
      if (this.arena.activeCount === before) break
    }
  }

  async replace(
    document: ParticleDocument | Record<string, unknown>,
    preserveTime = true,
    replayChildren?: (time: number) => void
  ) {
    if (this.#disposed) return
    const oldTime = this.#replayTime()
    const wasEnabled = this.#enabled
    const oldTextureReference = this.config.texture
    const oldMaterial = this.config.material
    const hadRenderer = this.#renderer !== null
    this.stop(true, hadRenderer)
    this.config = parseParticleDocument(document)
    this.diagnostics.length = 0
    this.diagnostics.push(...this.config.diagnostics)
    this.#rebuildConfigState()
    if (!this.needsEmitterSnapshot && !this.needsParticleVariableReset) this.arena.resetVariables()
    const reloadTexture =
      oldTextureReference !== this.config.texture || oldMaterial !== this.config.material
    await this.#start(reloadTexture, preserveTime ? oldTime : 0, wasEnabled, replayChildren)
  }

  /**
   * How far to replay after an edit. Replaying the whole elapsed time keeps
   * the particles of earlier loops, so only the edited thing changes; past the
   * limit, whole loops are dropped to keep edits immediate.
   */
  #replayTime(): number {
    if (this.#elapsedTime <= REPLAY_LIMIT_SECONDS) return this.#elapsedTime
    const period = this.#loopActiveTime + this.#loopSleepTime
    if (!(period > 0) || this.#time > REPLAY_LIMIT_SECONDS) return this.#time
    return this.#time + Math.floor((REPLAY_LIMIT_SECONDS - this.#time) / period) * period
  }

  async updateTexture(source?: TextureSource) {
    if (this.#disposed) return
    const generation = ++this.#textureGeneration
    const hasRenderer = this.#renderer !== null
    this.#textureStatusValue = {
      state: 'loading',
      reference: this.config.texture,
      sourcePath: this.path
    }
    if (!hasRenderer) {
      this.#disposeRenderer()
    }
    const loaded = await this.#loadTextureSource(source)
    if (this.#disposed || generation !== this.#textureGeneration) {
      return
    }
    this.#commitLoadedTexture(loaded)
  }

  /**
   * Simulate one step. `jump` marks a step inside a seek: the render batch is
   * rebuilt once when the seek ends instead of after every replayed step.
   */
  advance(step: number, jump = false) {
    if (this.#disposed || !this.#enabled) return
    const previous = this.#stepping
    const context = this.#activeParticle
    this.#stepping = true
    try {
      this.#advanceStep(step, jump)
    } finally {
      if (this.#activeParticle && this.#activeParticle !== context)
        this.leaveParticleContext(this.#activeParticle, context)
      this.#stepping = previous
    }
  }

  #advanceStep(step: number, jump: boolean) {
    const delta = Math.max(0, step)
    this.#beforeStep?.(this.#elapsedTime + delta)
    this.#refreshFrameTransforms()
    this.#variableEpoch++
    const simulationStart = this.options.onProfile ? profileNow() : 0
    // This is deliberately one coarse phase timer. Timing every compiled
    // expression would distort the hot path and defeat the benchmark.
    const molangPhaseStart = this.options.onProfile ? profileNow() : 0
    const previousTime = this.#time
    const oneShot =
      this.#playback === 'once' || (!this.#playback && this.config.lifetimeMode === 'once')
    const looping =
      this.#playback === 'looping' || (!this.#playback && this.config.lifetimeMode === 'looping')
    this.#updateEmitterVariables(this.#time)
    for (const expression of this.#compiledEmitterUpdateExpressions)
      this.evaluateCompiledEmitter(expression)
    this.#updateEmitterVariables(this.#time + delta)
    const active = this.evaluateCompiledEmitter(this.#compiledActivation) !== 0
    const expired = this.evaluateCompiledEmitter(this.#compiledExpiration) !== 0
    const activeTime = this.#loopActiveTime
    const withinActiveWindow = (!oneShot && !looping) || this.#time < activeTime
    this.#emitting = active && !expired && withinActiveWindow

    if (this.config.rateMode === 'instant' && this.#emitting && !this.#instantEmitted) {
      spawnParticles(this, this.#loopAmount, false)
      this.#instantEmitted = true
    }

    if (this.#emitting) this.#runPreviewSpawner()

    if (this.#emitting && this.config.rateMode === 'steady') {
      const emissionDelta =
        oneShot || looping ? Math.min(delta, Math.max(0, activeTime - this.#time)) : delta
      const maximum = Math.max(0, Math.min(this.maxParticleCapacity, Math.floor(this.loopMaximum)))
      if (this.arena.activeCount >= maximum) {
        // Bedrock's maximum is a cap on active particles, not a reservation
        // for future catch-up. Discard elapsed schedule time while full so
        // expired particles resume at the steady rate instead of producing a
        // burst for the entire period spent at capacity.
        this.#spawnAccumulator = 0
      } else {
        this.#spawnAccumulator += emissionDelta
        let emitted = 0
        while (this.#spawnAccumulator > 0 && this.arena.activeCount < maximum) {
          const rate = Math.max(
            0,
            this.#staticRate ?? this.evaluateCompiledEmitter(this.#compiledRate)
          )
          if (rate <= 0) {
            this.#spawnAccumulator = 0
            break
          }
          const interval = 1 / rate
          if (this.#spawnAccumulator < interval) break
          this.#spawnAccumulator -= interval
          spawnParticles(this, 1)
          emitted++
          // A malformed or extreme rate must not turn one host frame into an
          // unbounded loop. The arena maximum remains the authoritative cap.
          if (emitted >= this.maxParticleCapacity) break
        }
        if (this.arena.activeCount >= maximum) this.#spawnAccumulator = 0
      }
    }

    // Particle timeline and expiration events use the age at the end of the step.
    this.#elapsedTime += delta
    // Particle data is read from the arena's typed-array columns. The column
    // object is stable; its arrays are re-read on every access because an
    // event handler may grow the arena while this loop runs.
    const columns = this.arena.columns
    const motion = this.config.motion
    const localPosition = this.config.emitterLocalSpace.position
    const updateExpressions = this.#compiledParticleUpdateExpressions
    const timeline = this.particleTimelineEntries
    const staticExpiration = this.#staticParticleExpiration
    const staticAcceleration = this.#compiledAcceleration.static
    const locatorBasis = this.attachment?.mode === 'locator'
    const hasWorldInteractions = this.hasParticleWorldInteractions
    const staticDrag = this.#staticDrag !== undefined ? Math.max(0, this.#staticDrag) : undefined
    const staticRotationAccelRad =
      this.#staticRotationAcceleration !== undefined
        ? (this.#staticRotationAcceleration * Math.PI) / 180
        : undefined
    const replay = this.#replay
    const skippedStep = this.#skippedStep ?? 0
    // Random numbers have to be drawn in the order of all particles.
    const particles = replay && skippedStep === 0 ? replay.staying : this.arena.activeParticles
    for (let particleIndex = 0; particleIndex < particles.length;) {
      const particle = particles[particleIndex]!
      const slot = particle.slot
      const offset = slot * 3
      // Only a sweep or travel trigger needs the previous point, and only
      // until the end of this iteration. No persistent history column.
      const prevX = hasWorldInteractions ? columns.worldPosition[offset]! : 0
      const prevY = hasWorldInteractions ? columns.worldPosition[offset + 1]! : 0
      const prevZ = hasWorldInteractions ? columns.worldPosition[offset + 2]! : 0
      const age = columns.age[slot]! + delta
      columns.age[slot] = age
      if (replay?.isGone(slot)) {
        if (age >= columns.lifetime[slot]!) this.#removeParticle(particle)
        else {
          this.#skipDraws(skippedStep)
          particleIndex++
        }
        continue
      }
      const previousParticle = this.enterParticleContext(particle)
      let removed = false
      for (let index = 0; index < updateExpressions.length; index++)
        this.evaluateCompiledParticle(particle, updateExpressions[index]!)
      if (timeline.length > 0)
        this.triggerTimelineEntries(
          timeline,
          columns.age[slot]! - delta,
          columns.age[slot]!,
          particle
        )
      if (
        columns.age[slot]! >= columns.lifetime[slot]! ||
        (staticExpiration !== undefined
          ? staticExpiration !== 0
          : this.evaluateCompiledParticle(particle, this.#compiledParticleExpiration) !== 0)
      ) {
        this.triggerEvents(this.config.particleExpirationEvents, particle)
        this.#removeParticle(particle)
        removed = true
      } else {
        let parametricRotation = false
        if (motion === 'dynamic') {
          let ax: number
          let ay: number
          let az: number
          if (staticAcceleration) {
            ax = staticAcceleration[0] * BEDROCK_MODEL_UNITS_PER_BLOCK
            ay = staticAcceleration[1] * BEDROCK_MODEL_UNITS_PER_BLOCK
            az = staticAcceleration[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
            if (localPosition) {
              if (locatorBasis) {
                ax = -ax
                ay = -ay
              }
            } else {
              const rq = particle.spawnRotation
              if (rq.x !== 0 || rq.y !== 0 || rq.z !== 0 || rq.w !== 1) {
                const accel = this.tempVector.set(ax, ay, az).applyQuaternion(rq)
                ax = accel.x
                ay = accel.y
                az = accel.z
              }
            }
          } else {
            const acceleration = this.evaluateResolvedParticleVector(
              particle,
              this.#compiledAcceleration
            )
            if (localPosition) this.applyLocatorParticleBasis(acceleration)
            else acceleration.applyQuaternion(particle.spawnRotation)
            ax = acceleration.x
            ay = acceleration.y
            az = acceleration.z
          }
          const drag =
            staticDrag ?? Math.max(0, this.evaluateCompiledParticle(particle, this.#compiledDrag))
          const velocities = localPosition ? columns.localVelocity : columns.worldVelocity
          const positions = localPosition ? columns.localPosition : columns.worldPosition
          const inherited = columns.inheritedLocalVelocity
          const negDrag = -drag
          const v0 = velocities[offset]!
          const a0 = ax + v0 * negDrag
          const nv0 = v0 + a0 * delta
          velocities[offset] = nv0
          positions[offset] =
            positions[offset]! + nv0 * delta + (localPosition ? inherited[offset]! * delta : 0)

          const v1 = velocities[offset + 1]!
          const a1 = ay + v1 * negDrag
          const nv1 = v1 + a1 * delta
          velocities[offset + 1] = nv1
          positions[offset + 1] =
            positions[offset + 1]! +
            nv1 * delta +
            (localPosition ? inherited[offset + 1]! * delta : 0)

          const v2 = velocities[offset + 2]!
          const a2 = az + v2 * negDrag
          const nv2 = v2 + a2 * delta
          velocities[offset + 2] = nv2
          positions[offset + 2] =
            positions[offset + 2]! +
            nv2 * delta +
            (localPosition ? inherited[offset + 2]! * delta : 0)

          const rotationAcceleration =
            staticRotationAccelRad ??
            (this.evaluateCompiledParticle(particle, this.#compiledRotationAcceleration) *
              Math.PI) /
              180
          const rotationRate = columns.rotationRate[slot]!
          columns.rotationRate[slot] =
            rotationRate +
            (rotationAcceleration - rotationRate * columns.rotationDrag[slot]!) * delta
          if (this.compiledParametricRotation) {
            columns.rotation[slot] =
              (this.evaluateCompiledParticle(particle, this.compiledParametricRotation) * Math.PI) /
              180
            parametricRotation = true
          }
        } else if (this.parametricMotionEnabled) {
          const position = this.evaluateResolvedParticleVector(
            particle,
            this.compiledParametricPosition
          )
          this.applyLocatorParticleBasis(position)
          position.toArray(columns.localPosition, offset)
          if (this.compiledParametricDirection) {
            const direction = this.evaluateResolvedParticleVector(
              particle,
              this.compiledParametricDirection
            )
            this.applyLocatorParticleBasis(direction)
            direction.toArray(columns.localVelocity, offset)
          }
          if (this.compiledParametricRotation) {
            columns.rotation[slot] =
              (this.evaluateCompiledParticle(particle, this.compiledParametricRotation) * Math.PI) /
              180
            parametricRotation = true
          }
        }

        if (motion === 'static') {
          const positions = localPosition ? columns.localPosition : columns.worldPosition
          const velocities = localPosition
            ? columns.inheritedLocalVelocity
            : columns.inheritedVelocity
          for (let axis = 0; axis < 3; axis++)
            positions[offset + axis] =
              positions[offset + axis]! + velocities[offset + axis]! * delta
        }

        if (!parametricRotation)
          columns.rotation[slot] = columns.rotation[slot]! + columns.rotationRate[slot]! * delta
        this.updateWorldPosition(particle)
        if (
          hasWorldInteractions &&
          simulateWorldInteractions(this, particle, delta, prevX, prevY, prevZ)
        ) {
          this.triggerEvents(this.config.particleExpirationEvents, particle)
          this.#removeParticle(particle)
          removed = true
        } else {
          this.updateParticleRenderData(particle)
        }
      }
      this.leaveParticleContext(particle, previousParticle)
      // removeParticle uses swap-remove, so reprocess the replacement now at
      // this index and avoid allocating a snapshot of the active array.
      if (!removed) particleIndex++
    }

    replay?.finishStep(skippedStep === 0 ? this.arena : null)

    this.#simulateEmitterTravel()

    if (this.options.onProfile) this.profileMolangMs += profileNow() - molangPhaseStart

    this.#time += delta
    this.#updateEmitterVariables()
    this.triggerTimelineEntries(this.#emitterTimelineEntries, previousTime, this.#time)
    if (oneShot && this.#time >= activeTime) {
      this.#emitting = false
      this.#triggerEmitterExpirationEvents()
    }
    const loopEnd = activeTime + this.#loopSleepTime
    if (looping && loopEnd > 0 && this.#time >= loopEnd) {
      this.#time = 0
      this.#spawnAccumulator = 0
      this.#emitting = false
      this.#instantEmitted = false
      this.#emitterTravelledDistance = 0
      this.#loopingEmitterTravelledDistance.fill(0)
      this.#emitterExpirationTriggered = false
      this.#randomizeEmitterVariables()
      this.#updateEmitterVariables()
      for (const expression of this.#compiledEmitterCreationExpressions)
        this.evaluateCompiledEmitter(expression)
      this.#updateEmitterVariables()
      this.#initializeEmitterLoopState()
      this.triggerEvents(this.config.emitterCreationEvents)
      this.triggerTimelineEntries(this.#emitterTimelineEntries, -Number.EPSILON, 0)
      const loopActive =
        this.evaluateCompiledEmitter(this.#compiledActivation) !== 0 &&
        this.evaluateCompiledEmitter(this.#compiledExpiration) === 0
      this.#emitting = loopActive
      if (this.config.rateMode === 'instant' && loopActive) {
        spawnParticles(this, this.#loopAmount, false)
        this.#instantEmitted = true
      }
    }
    if (expired) {
      this.#emitting = false
      this.#triggerEmitterExpirationEvents()
    }
    const simulationMs = this.options.onProfile ? profileNow() - simulationStart : 0
    const batchStart = this.options.onProfile ? profileNow() : 0
    if (!jump && !this.#pendingUvUpload) this.#updateRenderBatch()
    else if (this.#uvHasAssignments || this.#pendingUvUpload) this.#writeRenderBatch(null, false)
    const batchMs = this.options.onProfile ? profileNow() - batchStart : 0
    const onProfile = this.options.onProfile
    if (onProfile) {
      onProfile({
        effectPath: this.path,
        spawnMs: this.profileSpawnMs,
        expressionPhaseMs: this.profileMolangMs,
        simulationMs,
        batchMs,
        activeParticles: this.arena.activeCount,
        renderPreparationMs: this.profileRenderPreparationMs + batchMs,
        ...this.#profileCounters()
      })
    }
    this.profileSpawnMs = 0
    this.profileRenderPreparationMs = 0
    this.profileMolangMs = 0
    if (this.options.onProfile) this.#resetProfileCounters()
    if (!this.#emitting && this.arena.activeCount === 0 && (oneShot || expired)) {
      this.#enabled = false
      this.#completed = true
    }
  }

  async seek(time: number, isCurrent: () => boolean = () => true) {
    if (this.#disposed || !isCurrent()) return
    const target = Math.max(0, time)
    // A restart that needs a texture must restore time before the load yields
    // to later seeks, ticks or a pause.
    if (this.#textureStatusValue.state === 'loading') return this.#start(false, target)
    this.stop(true)
    const restart = this.play(false)
    const generation = this.#playGeneration
    await restart
    if (this.#disposed || !isCurrent() || generation !== this.#playGeneration) return
    this.#simulateFor(target)
    this.#elapsedTime = target
  }

  /**
   * Continue the current simulation to `time` without replaying from zero.
   * Frame stepping and forward scrubbing cost only the skipped interval, and
   * looping effects keep the particles of their previous loop. Returns false
   * when `time` is behind the absolute simulation time, where a replay is required.
   */
  seekForward(time: number, replay = false): boolean {
    if (this.#disposed) return true
    const delta = time - this.#elapsedTime
    if (!(delta >= -1e-9)) return false
    // Paused emitters are disabled; a finished one-shot stays finished.
    const paused = replay && !this.#enabled && !this.#completed
    if (!this.#completed) this.#enabled = true
    // Subtracting successive replay times can shorten a full step by an
    // ulp, enough to miss an emission at a whole-particle threshold.
    const step = this.options.fixedStep ?? 1 / 60
    this.#simulateFor(replay && Math.abs(delta - step) < 1e-9 ? step : Math.max(0, delta), !replay)
    this.#elapsedTime = time
    if (paused) this.pause()
    return true
  }

  #simulateFor(duration: number, publish = true, replayChildren?: (time: number) => void) {
    const step = Math.max(1e-6, this.options.fixedStep ?? 1 / 60)
    let wholeSteps = 0
    let current = 0
    for (; current + step <= duration; current += step) wholeSteps++
    const hasRest = duration > current + 1e-9
    // Only the last step is seen.
    const unseenSteps = hasRest ? wholeSteps : wholeSteps - 1
    if (
      unseenSteps > 1 &&
      this.#skippedStep !== null &&
      !this.#pendingUvUpload &&
      !this.onParticleRemoved
    ) {
      const { activeParticles, columns } = this.arena
      this.#replay = new ParticleReplay(unseenSteps, step, this.maxParticleCapacity)
      for (const particle of activeParticles)
        this.#replay.add(particle, columns.age[particle.slot]!, columns.lifetime[particle.slot]!)
    }
    try {
      current = 0
      for (let index = 0; index < wholeSteps; index++) {
        this.#unseen = index < unseenSteps
        if (!this.#unseen) this.#replay = null
        this.advance(step, true)
        // A host can pause from an event, and then sees the particles as they are now.
        if (this.#unseen && !this.#enabled && this.#skippedLook !== null) this.#updateLooks()
        current += step
        replayChildren?.(current)
      }
      if (hasRest) {
        this.#unseen = false
        this.#replay = null
        this.advance(duration - current, true)
        replayChildren?.(duration)
      }
    } finally {
      this.#unseen = false
      this.#replay = null
    }
    if (publish) this.flushRenderBatch()
  }

  #updateLooks() {
    for (let index = 0; index < this.arena.activeCount; index++) {
      const particle = this.arena.activeParticles[index]!
      const previous = this.enterParticleContext(particle)
      this.#updateLook(particle)
      this.leaveParticleContext(particle, previous)
    }
  }

  /** Publish simulation changes after a sequence of batched advance steps. */
  flushRenderBatch() {
    this.#updateRenderBatch(this.#renderer, this.#uvHasAssignments)
  }

  /** A simulation step updates each particle itself. Only capture camera state here. */
  prepareCamera(camera: Camera) {
    this.camera = camera
    this.cameraQuaternion.setFromRotationMatrix(worldMatrix(camera), true)
  }

  updateFacingRotation(camera: Camera, updateBatch = true) {
    if (this.#disposed) return
    this.prepareCamera(camera)
    this.#refreshFrameTransforms()
    const rotateWithCamera = this.facingMode === 'rotate_xyz'
    const columns = this.arena.columns
    for (let index = 0; index < this.arena.activeCount; index++) {
      const particle = this.arena.activeParticles[index]!
      this.updateWorldPosition(particle)
      if (rotateWithCamera) {
        this.spinQuaternion.setFromAxisAngle(this.spinAxis, columns.rotation[particle.slot]!)
        this.#tempRenderQuaternion
          .copy(this.cameraQuaternion)
          .multiply(this.spinQuaternion)
          .toArray(columns.worldQuaternion, particle.slot * 4)
      } else {
        const previousParticle = this.enterParticleContext(particle)
        updateParticleOrientation(this, particle)
        this.leaveParticleContext(particle, previousParticle)
      }
    }
    if (updateBatch) this.#updateRenderBatch()
  }

  dispose() {
    if (this.#disposed) return
    this.#disposed = true
    this.stop(true)
    for (const release of this.#pendingTextureReleases) release()
    this.#pendingTextureReleases.clear()
    this.#disposeRenderer()
  }

  /** Commit a completed texture only after the replacement batch is prepared. */
  #commitLoadedTexture(loaded: TextureLoadResult) {
    const next = createRenderer(loaded.texture, this.arena.capacity, this.config.material)

    // Populate the new stream before swapping it into the draw list.
    this.#prepareTextureRenderData(next)
    this.#renderer = next
    this.#textureStatusValue = loaded.status
    this.#recordTextureStatus(loaded.status)
  }

  #prepareTextureRenderData(bundle: RendererBundle) {
    if (this.#pendingUvUpload) {
      this.#pendingUvUpload = false
      const [rawX, rawY] = this.config.textureSizeFromImage
      if (
        (rawX || rawY) &&
        (this.config.textureUvEnabled || this.config.textureMode === 'animated')
      ) {
        const image = bundle.texture
        const width = Math.max(1, number(image?.width, 1))
        const height = Math.max(1, number(image?.height, 1))
        const rect = this.#uvRect
        for (let index = 0; index < this.arena.activeCount; index++) {
          const particle = this.arena.activeParticles[index]!
          writeUvRect(
            rect,
            width,
            height,
            particle.uvX,
            particle.uvY,
            particle.uvWidth,
            particle.uvHeight
          )
          if (rawX) {
            particle.uvX = rect[0]!
            particle.uvWidth = rect[2]!
          }
          if (rawY) {
            particle.uvY = rect[1]!
            particle.uvHeight = rect[3]!
          }
        }
      }
      this.#updateRenderBatch(bundle, true)
      return
    }
    for (let index = 0; index < this.arena.activeCount; index++) {
      this.arena.activeParticles[index]!.uvReady = false
    }
    this.#updateRenderBatch(bundle)
  }

  #trackTextureSource(source: TextureSource | null | undefined): (() => void) | undefined {
    if (
      !source ||
      typeof source === 'string' ||
      source instanceof Uint8Array ||
      'image' in source ||
      !source.release
    ) {
      return undefined
    }
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.#pendingTextureReleases.delete(release)
      source.release?.()
    }
    this.#pendingTextureReleases.add(release)
    return release
  }

  async #loadTextureSource(source?: TextureSource): Promise<TextureLoadResult> {
    // The resolver Promise is the pending state. A resolver that is waiting for
    // an asset replacement must remain unresolved; null is a confirmed miss.
    let resolvedSource: TextureSource | null | undefined = source
    if (resolvedSource === undefined && this.#assets.resolveTexture && this.config.texture) {
      try {
        resolvedSource = await this.#assets.resolveTexture(this.config.texture, this.path)
      } catch {
        resolvedSource = null
      }
    }
    const releaseSource = this.#trackTextureSource(resolvedSource)
    try {
      return await loadTexture(resolvedSource, this.config.texture, this.path)
    } finally {
      releaseSource?.()
    }
  }

  #disposeRenderer() {
    this.#renderer = null
  }

  updateWorldPosition(particle: ParticleState) {
    if (this.config.emitterLocalSpace.position || this.parametricMotionEnabled) {
      const columns = this.arena.columns
      const offset = particle.slot * 3
      const age = columns.age[particle.slot]!
      const matrix = this.config.emitterLocalSpace.position
        ? this.currentAttachmentMatrix()
        : particle.spawnMatrix
      const position = this.#tempPosition.fromArray(columns.localPosition, offset)
      if (this.parametricMotionEnabled)
        position.addScaledVector(
          this.tempAxis.fromArray(columns.inheritedLocalVelocity, offset),
          age
        )
      position.applyMatrix4(matrix)
      if (this.parametricMotionEnabled && !this.config.emitterLocalSpace.position) {
        position.addScaledVector(this.tempAxis.fromArray(columns.inheritedVelocity, offset), age)
      }
      if (this.eventPosition) position.add(this.eventPosition)
      position.toArray(columns.worldPosition, offset)
      const rotation = this.config.emitterLocalSpace.rotation
        ? this.config.emitterLocalSpace.position
          ? this.#attachmentRotation
          : this.tempEmitterQuaternion.setFromRotationMatrix(matrix)
        : particle.spawnRotation
      this.#tempPosition
        .fromArray(columns.localVelocity, offset)
        .applyQuaternion(rotation)
        .add(this.tempAxis.fromArray(columns.inheritedVelocity, offset))
        .toArray(columns.worldVelocity, offset)
    }
  }

  /**
   * Re-read the attachment and camera transforms. Neither moves while one step
   * runs, so particle loops use these copies.
   */
  #refreshFrameTransforms() {
    this.#attachmentMatrixReady = false
    this.currentAttachmentMatrix()
    // Only the look of a particle depends on the camera.
    if (this.camera && !(this.#unseen && this.#skippedLook !== null))
      this.cameraPosition.setFromMatrixPosition(worldMatrix(this.camera))
  }

  currentAttachmentMatrix(): Affine {
    if (this.#attachmentMatrixReady) return this.#cachedAttachmentMatrix
    const transform = this.attachment?.transform
    if (!transform) this.#cachedAttachmentMatrix.identity()
    else {
      this.#cachedAttachmentMatrix.copy(worldMatrix(transform))
    }
    this.#attachmentRotation.setFromRotationMatrix(this.#cachedAttachmentMatrix)
    if (transform && this.facingPlane)
      this.emitterPlaneRotation
        .setFromRotationMatrix(this.#cachedAttachmentMatrix, true)
        .multiply(this.facingPlane)
    this.#attachmentMatrixReady = true
    return this.#cachedAttachmentMatrix
  }

  /** Apply Bedrock's locator-local particle basis without changing texture UVs. */
  applyLocatorParticleBasis(vector: Vector3): Vector3 {
    if (this.attachment?.mode !== 'locator') return vector
    vector.x = -vector.x
    vector.y = -vector.y
    return vector
  }

  evaluateEmitter(expression: string | number): number {
    return this.evaluateCompiledEmitter(compileExpression(this.#molang, expression))
  }

  evaluateCompiledEmitter(cached: CachedExpression): number {
    this.#noteExpression(cached)
    if (cached.literal !== undefined) return cached.literal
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
    if (cached.literal !== undefined) return cached.literal
    if (cached.staticValue !== undefined) return cached.staticValue
    const previous = this.#activeParticle
    if (previous !== particle) {
      this.#activeParticle = particle
      this.setParticleVariables(particle)
    }
    if (cached.hasAssignments && particle.variablesShared) {
      particle.variables = cloneVariables(particle.variables)
      this.#environment.variable = particle.variables
      particle.variablesShared = false
      if (this.options.onProfile) this.#profileVariableScopeCopies++
    }
    const result = cached.program?.run(this.#environment, this.#slotValues)
    if (previous !== particle) {
      this.#activeParticle = previous
      if (previous) {
        this.setParticleVariables(previous)
      } else {
        this.#environment.variable = this.emitterVariables
      }
    }
    return number(result)
  }

  enterParticleContext(particle: ParticleState): ParticleState | null {
    const previous = this.#activeParticle
    if (previous !== particle) {
      this.#activeParticle = particle
      this.setParticleVariables(particle)
    }
    return previous
  }

  leaveParticleContext(particle: ParticleState, previous: ParticleState | null) {
    if (previous !== particle) {
      this.#activeParticle = previous
      if (previous) {
        this.setParticleVariables(previous)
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
    slots[SLOT_EMITTER_AGE] = number(emitter.emitter_age, this.#time)
    slots[SLOT_EMITTER_LIFETIME] = number(emitter.emitter_lifetime, 0)
    slots[SLOT_EMITTER_RANDOM_1] = number(emitter.emitter_random_1, 0)
    slots[SLOT_EMITTER_RANDOM_2] = number(emitter.emitter_random_2, 0)
    slots[SLOT_EMITTER_RANDOM_3] = number(emitter.emitter_random_3, 0)
    slots[SLOT_EMITTER_RANDOM_4] = number(emitter.emitter_random_4, 0)
  }

  #updateEmitterVariables(age = this.#time) {
    this.emitterVariables.emitter_age = age
    this.emitterVariables.emitterage = age
    if (!('emitter_lifetime' in this.emitterVariables)) this.emitterVariables.emitter_lifetime = 0
    if (!('emitterlifetime' in this.emitterVariables))
      this.emitterVariables.emitterlifetime = this.emitterVariables.emitter_lifetime
    this.#slotValues[SLOT_EMITTER_AGE] = age
    this.#slotValues[SLOT_EMITTER_LIFETIME] = number(this.emitterVariables.emitter_lifetime, 0)
  }

  /** Snapshot the emitter-loop components at the point Bedrock evaluates them.
   * In particular, active/sleep time, instant amount, and max_particles are
   * not re-evaluated on every render frame. */
  #initializeEmitterLoopState() {
    this.#loopActiveTime = Math.max(
      0,
      this.#staticActiveTime ?? this.evaluateCompiledEmitter(this.#compiledActiveTime)
    )
    this.#loopSleepTime = Math.max(
      0,
      this.#staticSleepTime ?? this.evaluateCompiledEmitter(this.#compiledSleepTime)
    )
    this.#loopAmount = Math.max(
      0,
      this.#staticAmount ?? this.evaluateCompiledEmitter(this.#compiledAmount)
    )
    this.loopMaximum = Math.max(
      0,
      this.#staticMaximum ?? this.evaluateCompiledEmitter(this.compiledMaximum)
    )
    this.emitterVariables.emitter_lifetime = this.#loopActiveTime
    this.emitterVariables.emitterlifetime = this.#loopActiveTime
    this.#slotValues[SLOT_EMITTER_LIFETIME] = this.#loopActiveTime
  }

  #randomizeEmitterVariables() {
    const slots = this.#slotValues
    for (let index = 0; index < 4; index++) {
      const value = this.random.next()
      this.emitterVariables[`emitter_random_${index + 1}`] = value
      this.emitterVariables[`emitterrandom${index + 1}`] = value
      slots[SLOT_EMITTER_RANDOM_1 + index] = value
    }
  }

  #triggerEmitterExpirationEvents() {
    if (this.#emitterExpirationTriggered) return
    this.#emitterExpirationTriggered = true
    this.triggerEvents(this.config.emitterExpirationEvents)
  }

  triggerEvents(
    names: string[],
    particle?: ParticleState,
    deferEffects = false
  ): QueuedParticleEffect[] {
    if (names.length === 0) return emptyQueuedEffects
    const effects: QueuedParticleEffect[] = []
    for (const name of names) {
      this.#runEventDefinition(name, particle, deferEffects, effects)
    }
    if (particle) {
      // Event expressions run on the emitter, but the firing particle must
      // observe values those expressions changed before its next render or
      // lifetime expression.
      for (const [key, value] of Object.entries(this.emitterVariables)) {
        particle.variables[key] = cloneValue(value)
      }
      particle.variablesEpoch = -1
    }
    return effects
  }

  // Reuse frames across triggers. Named events can form chains deeper than the JS stack.
  #pushEvent(definition: unknown, name: string) {
    const frame = (this.#eventStack[this.#eventDepth] ??= {
      definition,
      name,
      index: 0,
      randomized: false
    })
    frame.definition = definition
    frame.name = name
    frame.index = 0
    frame.randomized = false
    this.#eventDepth++
  }

  #popEvent() {
    const frame = this.#eventStack[--this.#eventDepth]!
    frame.definition = undefined
    frame.name = ''
  }

  #reportEventLimit(name: string, reason: string) {
    this.addDiagnosticOnce({
      severity: 'warning',
      code: 'particle-event-limit',
      component: 'events',
      path: this.path,
      message: `Stopped particle event "${name}" ${reason}.`
    })
  }

  #runEventDefinition(
    name: string,
    particle: ParticleState | undefined,
    deferEffects: boolean,
    effects: QueuedParticleEffect[]
  ) {
    // A reentrant trigger from a host callback starts an independent path.
    const start = this.#eventDepth
    let visits = 0
    this.#pushEvent(this.config.events[name], name)
    try {
      while (this.#eventDepth > start) {
        const frame = this.#eventStack[this.#eventDepth - 1]!
        if (frame.index === 0 && ++visits > maxEventVisits) {
          this.#reportEventLimit(name, `after ${maxEventVisits} visits`)
          return
        }
        const definition = frame.definition
        if (typeof definition === 'string') {
          const target = this.config.events[definition]
          // A sequence would repeat every spawn before the back-edge. A weighted
          // choice can terminate on a later visit, so only the budget applies across it.
          for (let i = this.#eventDepth - 2; i >= start; i--) {
            const parent = this.#eventStack[i]!
            if (parent.randomized) break
            if (parent.definition === target) {
              this.#reportEventLimit(name, 'because it references itself')
              return
            }
          }
          frame.definition = target
          continue
        } else if (Array.isArray(definition)) {
          if (frame.index < definition.length) {
            this.#pushEvent(definition[frame.index++], frame.name)
            continue
          }
        } else if (definition && typeof definition === 'object') {
          const event = definition as Record<string, unknown>
          if (frame.index === 0 && typeof event.pre_effect_expression === 'string')
            this.evaluateEmitter(event.pre_effect_expression)
          const sequence = Array.isArray(event.sequence) ? event.sequence : undefined
          if (sequence && frame.index < sequence.length) {
            const index = frame.index++
            this.#pushEvent(sequence[index], `${frame.name}.${index}`)
            continue
          }
          if (frame.index === (sequence?.length ?? 0) && Array.isArray(event.randomize)) {
            const choice = this.#chooseEvent(event.randomize, particle)
            if (choice !== undefined) {
              frame.index++
              frame.randomized = true
              this.#pushEvent(choice, frame.name)
              continue
            }
          }
          this.#finishEvent(event, frame.name, particle, deferEffects, effects)
        }
        this.#popEvent()
      }
    } finally {
      while (this.#eventDepth > start) this.#popEvent()
    }
  }

  #chooseEvent(entries: unknown[], particle: ParticleState | undefined) {
    if (entries.length > 0) {
      const choices = entries.map(entry => {
        const object =
          entry && typeof entry === 'object' && !Array.isArray(entry)
            ? (entry as Record<string, unknown>)
            : {}
        const weight = this.evaluateEmitter(
          typeof object.weight === 'string' || typeof object.weight === 'number' ? object.weight : 1
        )
        return { entry, weight: Math.max(0, weight) }
      })
      const total = choices.reduce((sum, choice) => sum + choice.weight, 0)
      if (total > 0) {
        let cursor = (particle?.random.next() ?? this.random.next()) * total
        const selected =
          choices.find(choice => {
            cursor -= choice.weight
            return cursor <= 0
          }) ?? choices[choices.length - 1]
        return selected?.entry
      }
    }
  }

  #finishEvent(
    event: Record<string, unknown>,
    eventName: string,
    particle: ParticleState | undefined,
    deferEffects: boolean,
    effects: QueuedParticleEffect[]
  ) {
    const expression = event.expression
    if (typeof expression === 'string') {
      // Bedrock evaluates event expressions in the emitter context, even
      // when the event was fired by an individual particle.
      this.evaluateEmitter(expression)
    }

    const log = event.log
    if (typeof log === 'string' || (log && typeof log === 'object' && !Array.isArray(log))) {
      const message =
        typeof log === 'string'
          ? log
          : typeof (log as Record<string, unknown>).message === 'string'
            ? ((log as Record<string, unknown>).message as string)
            : JSON.stringify(log)
      this.addDiagnosticOnce({
        severity: 'info',
        code: 'particle-event-log',
        component: `events.${eventName}.log`,
        path: this.path,
        message
      })
    }
    const effect = event.particle_effect
    if (effect && typeof effect === 'object' && !Array.isArray(effect)) {
      const effectRecord = effect as Record<string, unknown>
      if (typeof effectRecord.effect === 'string' && effectRecord.effect.length > 0) {
        const queued: QueuedParticleEffect = {
          name: eventName,
          effect: effectRecord.effect,
          type: typeof effectRecord.type === 'string' ? effectRecord.type : undefined,
          preEffectExpression:
            typeof effectRecord.pre_effect_expression === 'string'
              ? effectRecord.pre_effect_expression
              : undefined
        }
        if (deferEffects) effects.push(queued)
        else this.dispatchParticleEffect(queued, particle)
      }
    }

    const sound = event.sound_effect
    if (sound && typeof sound === 'object' && !Array.isArray(sound)) {
      const soundRecord = sound as Record<string, unknown>
      const soundName = soundRecord.event_name ?? soundRecord.sound
      if (typeof soundName === 'string' && soundName.length > 0) {
        const evaluate = (value: unknown, fallback?: number) =>
          typeof value === 'string' || typeof value === 'number'
            ? particle
              ? this.evaluateParticle(particle, value)
              : this.evaluateEmitter(value)
            : fallback
        this.#soundHandler?.({
          name: eventName,
          sound: soundName,
          position: particle
            ? [
                particle.worldPosition.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
                particle.worldPosition.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
                particle.worldPosition.z / BEDROCK_MODEL_UNITS_PER_BLOCK
              ]
            : this.#emitterPosition(),
          volume: evaluate(soundRecord.volume),
          pitch: evaluate(soundRecord.pitch),
          sourcePath: this.path,
          sourceInstance: this
        })
      }
    }
  }

  dispatchParticleEffect(
    effect: QueuedParticleEffect,
    particle?: ParticleState,
    position?: Vec3,
    velocity?: Vec3
  ) {
    const eventPosition =
      position ??
      (particle
        ? ([
            particle.worldPosition.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
            particle.worldPosition.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
            particle.worldPosition.z / BEDROCK_MODEL_UNITS_PER_BLOCK
          ] as Vec3)
        : this.#emitterPosition())
    const eventVelocity =
      velocity ??
      (particle
        ? ([
            particle.worldVelocity.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
            particle.worldVelocity.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
            particle.worldVelocity.z / BEDROCK_MODEL_UNITS_PER_BLOCK
          ] as Vec3)
        : undefined)
    this.#eventHandler?.({
      name: effect.name,
      effect: effect.effect,
      type: effect.type,
      attachment: this.attachment,
      position: eventPosition,
      velocity: eventVelocity,
      preEffectExpression: effect.preEffectExpression,
      sourcePath: this.path,
      clock: this.clock,
      clockTime: this.clockStart == null ? undefined : this.clockStart + this.#elapsedTime,
      sourceTime: this.#elapsedTime,
      sourceInstance: this,
      // Each child draws its own seed, so chained copies differ but replay the same.
      seed: Math.floor(this.random.next() * 0x100000000)
    })
  }

  #emitterPosition(): Vec3 {
    const position = this.tempEmitterPosition.setFromMatrixPosition(this.currentAttachmentMatrix())
    if (this.eventPosition) position.add(this.eventPosition)
    return [
      position.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
      position.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
      position.z / BEDROCK_MODEL_UNITS_PER_BLOCK
    ]
  }

  #simulateEmitterTravel() {
    if (!this.#hasEmitterTravelEvents) return
    const current = this.tempEmitterPosition.setFromMatrixPosition(this.currentAttachmentMatrix())
    const distance = this.#lastEmitterPosition.distanceTo(current) / BEDROCK_MODEL_UNITS_PER_BLOCK
    this.#lastEmitterPosition.copy(current)
    if (distance <= 0) return
    const previous = this.#emitterTravelledDistance
    this.#emitterTravelledDistance += distance
    const emitterEvents = this.#emitterTravelDistanceEvents
    for (let index = 0; index < emitterEvents.length; index++) {
      const entry = emitterEvents[index]!
      if (entry.distance <= previous) continue
      if (entry.distance > this.#emitterTravelledDistance) break
      this.triggerEvents(entry.names)
    }
    for (let index = 0; index < this.config.loopingEmitterTravelDistanceEvents.length; index++) {
      const entry = this.config.loopingEmitterTravelDistanceEvents[index]!
      const travelled = (this.#loopingEmitterTravelledDistance[index] ?? 0) + distance
      const threshold = Math.max(
        0.000001,
        this.evaluateCompiledEmitter(this.#compiledLoopingTravelDistances[index]!)
      )
      if (travelled >= threshold) {
        const crossings = Math.floor(travelled / threshold)
        for (let crossing = 0; crossing < crossings; crossing++) this.triggerEvents(entry.events)
        this.#loopingEmitterTravelledDistance[index] = travelled - crossings * threshold
      } else {
        this.#loopingEmitterTravelledDistance[index] = travelled
      }
    }
  }

  triggerTimelineEntries(
    entries: readonly TimelineEntry[],
    from: number,
    to: number,
    particle?: ParticleState
  ) {
    if (to < from) return
    // Repeated fixed steps can fall just short of an exact timeline boundary.
    if (from > 0) from += 1e-9
    if (to > 0) to += 1e-9
    for (const entry of entries) {
      if (entry.time <= from) continue
      if (entry.time > to) break
      this.triggerEvents(entry.names, particle)
    }
  }

  /** Evaluate a resolved vector into `tempVector`, scaled to model units. */
  evaluateResolvedParticleVector(particle: ParticleState, vector: ResolvedVector): Vector3 {
    const staticValue = vector.static
    if (staticValue) {
      return this.tempVector.set(
        staticValue[0] * BEDROCK_MODEL_UNITS_PER_BLOCK,
        staticValue[1] * BEDROCK_MODEL_UNITS_PER_BLOCK,
        staticValue[2] * BEDROCK_MODEL_UNITS_PER_BLOCK
      )
    }
    return this.tempVector.set(
      this.evaluateCompiledParticle(particle, vector.x) * BEDROCK_MODEL_UNITS_PER_BLOCK,
      this.evaluateCompiledParticle(particle, vector.y) * BEDROCK_MODEL_UNITS_PER_BLOCK,
      this.evaluateCompiledParticle(particle, vector.z) * BEDROCK_MODEL_UNITS_PER_BLOCK
    )
  }

  setParticleVariables(particle: ParticleState) {
    const columns = this.arena.columns
    const slot = particle.slot
    const slots = this.#slotValues
    this.#environment.variable = particle.variables
    if (this.#needsParticleAge) {
      slots[SLOT_PARTICLE_AGE] = columns.age[slot]!
    }
    if (this.#needsParticleLifetime) {
      slots[SLOT_PARTICLE_LIFETIME] = columns.lifetime[slot]!
    }
    if (this.#needsParticleRandom) {
      const random = columns.randomValues
      const offset = slot * 4
      slots[SLOT_PARTICLE_RANDOM_1] = random[offset]!
      slots[SLOT_PARTICLE_RANDOM_2] = random[offset + 1]!
      slots[SLOT_PARTICLE_RANDOM_3] = random[offset + 2]!
      slots[SLOT_PARTICLE_RANDOM_4] = random[offset + 3]!
    }
    if (this.needsParticlePosition || this.needsParticleDirection) {
      this.refreshParticleMotionVariables(particle)
    }
    particle.variablesEpoch = this.#variableEpoch
  }

  /** Fast path for pre-resolved curves with a known Molang slot index (or -1). */
  setParticleVariableBySlot(particle: ParticleState, key: string, slot: number, value: number) {
    particle.variables[key] = value
    if (slot >= 0 && this.#activeParticle === particle) this.#slotValues[slot] = value
  }

  updateParticleLifetimeSlot(particle: ParticleState) {
    if (this.#needsParticleLifetime) {
      this.#slotValues[SLOT_PARTICLE_LIFETIME] = this.arena.columns.lifetime[particle.slot]!
    }
  }

  refreshParticleMotionVariables(particle: ParticleState) {
    if (!this.needsParticlePosition && !this.needsParticleDirection) return
    const variables = particle.variables
    const columns = this.arena.columns
    const offset = particle.slot * 3
    if (this.needsParticlePosition) {
      const position = columns.worldPosition
      const values = particle.particlePositionVariable
      values[0] = position[offset]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[1] = position[offset + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      values[2] = position[offset + 2]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      variables.particle_position = values
    }
    if (this.needsParticleDirection) {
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

  updateParticleRenderData(particle: ParticleState) {
    if (this.#replay?.isGone(particle.slot)) return this.#skipDraws(this.#skippedRender)
    // Only refresh motion-dependent variables when already bound in the current
    // epoch; re-sync full slots only if an event invalidated the epoch or the
    // caller did not enter particle context first.
    if (this.#activeParticle !== particle || particle.variablesEpoch !== this.#variableEpoch) {
      this.setParticleVariables(particle)
    } else {
      this.refreshParticleMotionVariables(particle)
    }
    if (this.resolvedCurves.length > 0 && !(this.#unseen && this.#skipsCurves))
      updateCurves(this, particle)
    this.runCompiledParticleExpressions(particle, this.#compiledParticleRenderExpressions)
    if (this.#unseen && this.#skippedLook !== null) this.#skipDraws(this.#skippedLook)
    else this.#updateLook(particle)
  }

  #updateLook(particle: ParticleState) {
    const columns = this.arena.columns
    const slot = particle.slot
    const sizeX = Math.max(
      0.0001,
      Math.abs(
        (this.#staticSizeX ?? this.evaluateCompiledParticle(particle, this.#compiledSizeX)) *
          BEDROCK_MODEL_UNITS_PER_BLOCK
      )
    )
    columns.size[slot * 2] = sizeX
    const sizeY = Math.max(
      0.0001,
      Math.abs(
        (this.#staticSizeY ?? this.evaluateCompiledParticle(particle, this.#compiledSizeY)) *
          BEDROCK_MODEL_UNITS_PER_BLOCK
      )
    )
    columns.size[slot * 2 + 1] = sizeY
    const colorOffset = slot * 4
    writeParticleColor(this, particle, this.#resolvedColor, columns.color, colorOffset)
    if (this.config.lighting && this.options.world?.getLight) {
      const position = this.tempParticleBedrockPosition
      const positions = columns.worldPosition
      position[0] = positions[slot * 3]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      position[1] = positions[slot * 3 + 1]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      position[2] = positions[slot * 3 + 2]! / BEDROCK_MODEL_UNITS_PER_BLOCK
      const light = Math.max(0, Math.min(1, number(this.options.world.getLight(position), 1)))
      const colors = this.arena.columns.color
      colors[colorOffset] = colors[colorOffset]! * light
      colors[colorOffset + 1] = colors[colorOffset + 1]! * light
      colors[colorOffset + 2] = colors[colorOffset + 2]! * light
    }
    updateParticleOrientation(this, particle)
  }

  #updateRenderBatch(bundle = this.#renderer, reuseUv = false) {
    if (this.#pendingUvUpload) return
    if (this.#stepping) return this.#writeRenderBatch(bundle, reuseUv)
    // A texture upload or a camera redraw may run Molang outside advance().
    this.#stepping = true
    try {
      this.#writeRenderBatch(bundle, reuseUv)
    } finally {
      if (this.#activeParticle) this.leaveParticleContext(this.#activeParticle, null)
      this.#stepping = false
    }
  }

  #writeRenderBatch(bundle: RendererBundle | null, reuseUv: boolean) {
    const image = bundle?.texture ?? this.#renderer?.texture
    if (!image && !this.#pendingUvUpload) return
    const imageWidth = Math.max(1, number(image?.width, 1))
    const imageHeight = Math.max(1, number(image?.height, 1))
    const fullTexture =
      this.config.textureMode === 'full' ||
      (!this.config.textureUvEnabled && this.config.textureMode !== 'animated')
    if (!bundle) {
      // UV assignments can feed the next motion step even when a seek skips the upload.
      for (let index = 0; index < this.arena.activeCount; index++)
        this.#sampleParticleUv(
          this.arena.activeParticles[index]!,
          imageWidth,
          imageHeight,
          fullTexture
        )
      return
    }
    // The shader consumes world coordinates directly, including locator poses.
    let renderParticles: readonly ParticleState[] = this.arena.activeParticles
    if (this.#requiresTransparencySort) {
      const cameraPosition =
        this.camera && this.tempCameraPosition.setFromMatrixPosition(worldMatrix(this.camera))
      if (cameraPosition) {
        renderParticles = this.renderOrder.sort(
          this.arena.activeParticles,
          this.arena.capacity,
          cameraPosition,
          this.arena.columns.worldPosition
        )
      }
    }
    const columns = this.arena.columns
    const worldPositions = columns.worldPosition
    const worldQuaternions = columns.worldQuaternion
    const sizes = columns.size
    const colors = columns.color
    const uvXs = columns.uvX
    const uvYs = columns.uvY
    const uvWidths = columns.uvWidth
    const uvHeights = columns.uvHeight
    const uvReady = columns.uvReady
    const constantUv = this.#constantUv
    if (constantUv) this.#updateConstantUv(imageWidth, imageHeight, fullTexture)
    else if (
      this.#uvConstantPerParticle &&
      (imageWidth !== this.#lastUvTextureWidth || imageHeight !== this.#lastUvTextureHeight)
    ) {
      uvReady.fill(0)
      this.#lastUvTextureWidth = imageWidth
      this.#lastUvTextureHeight = imageHeight
    }
    const uv = this.#constantUvRect
    const uvConstantPerParticle = this.#uvConstantPerParticle || reuseUv
    const count = renderParticles.length
    if (!count) return commitBatch(bundle, 0)
    // A constant UV cannot execute per-particle expressions. Prove the other
    // columns match before gathering just XYZ in depth order. Check in arena
    // order so the comparison reads successive slots in the common case.
    if (constantUv && count >= 32 && !bundle.exposed) {
      const active = this.arena.activeParticles
      const first = active[0]!.slot
      let i = 1
      for (; i < count; i++) {
        const slot = active[i]!.slot
        if (
          !sameLane(sizes[slot * 2]!, sizes[first * 2]!) ||
          !sameLane(sizes[slot * 2 + 1]!, sizes[first * 2 + 1]!) ||
          !same4(colors, slot, first) ||
          !same4(worldQuaternions, slot, first)
        )
          break
      }
      if (i === count) {
        const out = bundle.writeCenters(renderParticles, worldPositions, this.arena.capacity)
        for (let j = 0; j < 4; j++) {
          out[j] = worldQuaternions[first * 4 + j]!
          out[6 + j] = colors[first * 4 + j]!
          out[10 + j] = uv[j]!
        }
        out[4] = sizes[first * 2]!
        out[5] = sizes[first * 2 + 1]!
        for (let j = 0; j < count; j++) {
          const slot = active[j]!.slot
          uvXs[slot] = uv[0]!
          uvYs[slot] = uv[1]!
          uvWidths[slot] = uv[2]!
          uvHeights[slot] = uv[3]!
          uvReady[slot] = 1
        }
        return
      }
    }
    const stream = bundle.begin(count, this.arena.capacity)
    for (let index = 0; index < count; index++) {
      const particle = renderParticles[index]!
      const slot = particle.slot
      const offset = index * BILLBOARD_STRIDE
      const slot2 = slot * 2
      const slot3 = slot * 3
      const slot4 = slot * 4
      stream[offset + 0] = worldPositions[slot3 + 0]!
      stream[offset + 1] = worldPositions[slot3 + 1]!
      stream[offset + 2] = worldPositions[slot3 + 2]!
      stream[offset + 3] = worldQuaternions[slot4 + 0]!
      stream[offset + 4] = worldQuaternions[slot4 + 1]!
      stream[offset + 5] = worldQuaternions[slot4 + 2]!
      stream[offset + 6] = worldQuaternions[slot4 + 3]!
      stream[offset + 7] = sizes[slot2]!
      stream[offset + 8] = sizes[slot2 + 1]!
      stream[offset + 9] = colors[slot4]!
      stream[offset + 10] = colors[slot4 + 1]!
      stream[offset + 11] = colors[slot4 + 2]!
      stream[offset + 12] = colors[slot4 + 3]!
      if (constantUv) {
        uvXs[slot] = uv[0]!
        uvYs[slot] = uv[1]!
        uvWidths[slot] = uv[2]!
        uvHeights[slot] = uv[3]!
        uvReady[slot] = 1
      } else if (!uvConstantPerParticle || uvReady[slot] === 0) {
        this.#sampleParticleUv(particle, imageWidth, imageHeight, fullTexture)
      }
      stream[offset + 13] = uvXs[slot]!
      stream[offset + 14] = uvYs[slot]!
      stream[offset + 15] = uvWidths[slot]!
      stream[offset + 16] = uvHeights[slot]!
    }
  }

  // The full-frame sorting probe substitutes the reference comparator here.
  private readonly renderOrder = new ParticleRenderOrder()
  readonly curveScratchValues: number[] = []

  /** UV rectangle (x, y, width, height) shared by all particles when `constantUv`. */
  readonly #constantUvRect = new Float64Array(4)
  readonly #uvRect = new Float64Array(4)

  #updateConstantUv(imageWidth: number, imageHeight: number, fullTexture: boolean) {
    const width =
      fullTexture || this.config.textureSizeFromImage[0]
        ? imageWidth
        : Math.max(1, staticValue(this.#uvExpressions[0]!)!)
    const height =
      fullTexture || this.config.textureSizeFromImage[1]
        ? imageHeight
        : Math.max(1, staticValue(this.#uvExpressions[1]!)!)
    if (fullTexture) writeUvRect(this.#constantUvRect, width, height, 0, 0, width, height)
    else
      writeUvRect(
        this.#constantUvRect,
        width,
        height,
        staticValue(this.#uvExpressions[2]!)!,
        staticValue(this.#uvExpressions[3]!)!,
        staticValue(this.#uvExpressions[4]!)!,
        staticValue(this.#uvExpressions[5]!)!
      )
  }

  #sampleParticleUv(
    particle: ParticleState,
    imageWidth: number,
    imageHeight: number,
    fullTexture: boolean
  ) {
    // Camera moves and texture loads can redraw a frame, and seeks can skip it.
    // Sample UV randomness by particle and age, independent of simulation draws.
    const seed = Math.floor(this.arena.columns.randomValues[particle.slot * 4]! * 0x100000000)
    this.#expressionRandom = this.#uvRandom.reset(seed ^ Math.round(particle.age * 1e6))
    try {
      this.#updateParticleUv(particle, imageWidth, imageHeight, fullTexture)
    } finally {
      this.#expressionRandom = this.random
    }
  }

  #uvValue(particle: ParticleState, index: number) {
    const expression = this.#uvExpressions[index]!
    return staticValue(expression) ?? this.evaluateCompiledParticle(particle, expression)
  }

  #updateParticleUv(
    particle: ParticleState,
    imageWidth: number,
    imageHeight: number,
    fullTexture: boolean
  ) {
    const columns = this.arena.columns
    const slot = particle.slot
    const previousParticle = this.enterParticleContext(particle)
    const width = fullTexture
      ? imageWidth
      : this.config.textureSizeFromImage[0]
        ? imageWidth
        : Math.max(1, this.#uvValue(particle, 0))
    const height = fullTexture
      ? imageHeight
      : this.config.textureSizeFromImage[1]
        ? imageHeight
        : Math.max(1, this.#uvValue(particle, 1))
    let uvX = this.#uvValue(particle, 2)
    let uvY = this.#uvValue(particle, 3)
    let sizeWidth = this.#uvValue(particle, 4)
    let sizeHeight = this.#uvValue(particle, 5)
    if (this.config.textureMode === 'animated') {
      const maxFrame = Math.max(1, Math.floor(this.#uvValue(particle, 12)))
      const age = columns.age[slot]!
      const lifetime = columns.lifetime[slot]!
      const frameClock = this.config.flipbookStretchToLifetime
        ? Math.max(0, Math.min(0.999999, age / Math.max(0.0001, lifetime)))
        : age
      let frame = this.config.flipbookStretchToLifetime
        ? Math.floor(frameClock * maxFrame) + 1
        : Math.floor(frameClock * Math.max(0, this.config.flipbookFps)) + 1
      if (this.config.flipbookLoop) frame = ((((frame - 1) % maxFrame) + maxFrame) % maxFrame) + 1
      else frame = Math.min(frame, maxFrame)
      if (columns.uvReady[slot] === 1 && columns.uvFrame[slot] === frame && this.#fixedFlipbook) {
        this.leaveParticleContext(particle, previousParticle)
        return
      }
      const baseX = this.#uvValue(particle, 6)
      const baseY = this.#uvValue(particle, 7)
      const frameWidth = this.#uvValue(particle, 8)
      const frameHeight = this.#uvValue(particle, 9)
      const stepX = this.#uvValue(particle, 10)
      const stepY = this.#uvValue(particle, 11)
      if (frameWidth > 0 && frameHeight > 0) {
        columns.uvFrame[slot] = frame
        uvX = baseX + stepX * (frame - 1)
        uvY = baseY + stepY * (frame - 1)
        sizeWidth = frameWidth
        sizeHeight = frameHeight
      }
    }
    this.leaveParticleContext(particle, previousParticle)
    if (fullTexture) {
      uvX = 0
      uvY = 0
      sizeWidth = width
      sizeHeight = height
    }
    const rect = this.#uvRect
    writeUvRect(rect, width, height, uvX, uvY, sizeWidth, sizeHeight)
    // Evaluate writes on the effect's own clock. Keep image-relative axes in
    // pixels until the new atlas arrives so the old dimensions cannot clip them.
    const rawX = this.#pendingUvUpload && !fullTexture && this.config.textureSizeFromImage[0]
    const rawY = this.#pendingUvUpload && !fullTexture && this.config.textureSizeFromImage[1]
    columns.uvX[slot] = rawX ? uvX : rect[0]!
    columns.uvY[slot] = rawY ? uvY : rect[1]!
    columns.uvWidth[slot] = rawX ? sizeWidth : rect[2]!
    columns.uvHeight[slot] = rawY ? sizeHeight : rect[3]!
    columns.uvReady[slot] = 1
  }

  #recordTextureStatus(status: ParticleTextureStatus) {
    if (status.state === 'ready') {
      for (let index = this.diagnostics.length - 1; index >= 0; index--) {
        const code = this.diagnostics[index]!.code
        if (code === 'texture-decode-failed' || code === 'texture-missing')
          this.diagnostics.splice(index, 1)
      }
      return
    }
    if (status.state !== 'fallback') return
    this.addDiagnosticOnce({
      severity: 'error',
      code: status.missing ? 'texture-missing' : 'texture-decode-failed',
      component: 'basic_render_parameters.texture',
      path: this.path,
      message: status.reason ?? 'Particle texture could not be loaded.',
      details: {
        reference: status.reference,
        sourcePath: status.sourcePath,
        resolvedPath: status.resolvedPath
      }
    })
  }

  addDiagnosticOnce(diagnostic: ParticleDiagnostic) {
    if (
      this.diagnostics.some(
        entry => entry.code === diagnostic.code && entry.component === diagnostic.component
      )
    )
      return
    this.diagnostics.push(diagnostic)
  }

  /** A trace can observe even a particle born and released between two samples. */
  onParticleRemoved?: (particle: ParticleInspection) => void

  #removeParticle(particle: ParticleState) {
    this.onParticleRemoved?.(particle)
    this.arena.release(particle)
  }
}

// Keep distinct zero signs and leave NaN payloads in the individual records.
function sameLane(a: number, b: number) {
  return a === b && Object.is(a, b)
}

function same4(column: ArrayLike<number>, a: number, b: number) {
  a *= 4
  b *= 4
  return (
    sameLane(column[a]!, column[b]!) &&
    sameLane(column[a + 1]!, column[b + 1]!) &&
    sameLane(column[a + 2]!, column[b + 2]!) &&
    sameLane(column[a + 3]!, column[b + 3]!)
  )
}
