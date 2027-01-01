import { ParticleExpressions } from './emitter/expressions'
import { number, cloneValue } from './particleEvaluation'
import { ParticleEvents, type QueuedParticleEffect, emptyQueuedEffects } from './emitter/events'
import { type ParticleProgram, type ResolvedVector, type EventThreshold } from './emitter/compile'
import { ParticleBillboards } from './emitter/billboards'
import {
  type WorldTransform as Camera,
  worldMatrix,
  Affine,
  Quaternion,
  Vector3
} from '@salplabs/pyrosome/spatial'
import { parseParticleDocument, type ParticleConfig } from './config'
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
import { writeParticleColor } from './particleColors'
import { type RendererBundle, commitBatch, createRenderer } from './particleRendering'
import { ParticleReplay } from './emitter/replay'
import { profileNow, spawnParticles } from './emitter/spawn'
import { ParticleRenderOrder } from './particleRenderOrder'
import {
  type SweepScratch,
  simulateWorldInteractions,
  updateCurves,
  updateParticleOrientation
} from './emitter/update'

/** Longest replay after an edit; seeking this far takes a few milliseconds for most effects. */
const REPLAY_LIMIT_SECONDS = 20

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
  program: ParticleProgram
  readonly options: ParticleRuntimeOptions
  readonly #assets: ParticleAssetResolver
  readonly expressions: ParticleExpressions
  readonly random: SeededRandom
  readonly #seed: number
  readonly attachment?: ParticleAttachment
  readonly #events = new ParticleEvents(this)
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
  #loopActiveTime = 0
  #loopSleepTime = 0
  #loopAmount = 0
  loopMaximum = 0
  /** Whether a replay runs a step that nobody sees. */
  #unseen = false
  /** Set in those steps when only the particles that outlive them have to be simulated. */
  #replay: ParticleReplay | null = null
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
  // The full-frame sorting probe substitutes the reference comparator here.
  private readonly renderOrder = new ParticleRenderOrder()
  readonly curveScratchValues: number[] = []

  readonly #billboards: ParticleBillboards
  #textureGeneration = 0
  camera: Camera | null = null
  #textureStatusValue: ParticleTextureStatus = { state: 'loading' }
  readonly maxParticleCapacity: number
  readonly #pendingTextureReleases = new Set<() => void>()
  readonly cameraQuaternion = new Quaternion()
  /** World position of `camera`, read once per step rather than per particle. */
  readonly cameraPosition = new Vector3()
  /** Attachment rotation combined with `facingPlane`, refreshed with the attachment matrix. */
  readonly emitterPlaneRotation = new Quaternion()
  readonly #tempPosition = new Vector3()
  readonly tempQuaternion = new Quaternion()
  readonly tempFacingDirection = new Vector3()
  readonly tempSide = new Vector3()
  readonly tempEmitterQuaternion = new Quaternion()
  readonly spinQuaternion = new Quaternion()
  readonly spinAxis = new Vector3(0, 0, 1)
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
  readonly tempUp = new Vector3(0, 1, 0)
  readonly tempRight = new Vector3()
  readonly tempNormal = new Vector3()
  readonly tempBasis = new Affine()

  #profileCounters() {
    const arena = this.arena.stats
    return {
      spawnedParticles: this.profileSpawnParticles,
      arenaCapacity: arena.capacity,
      arenaGrowths: arena.growths,
      arenaPoolMisses: arena.poolMisses,
      molangEvaluations: this.expressions.profileMolangEvaluations,
      staticMolangEvaluations: this.expressions.profileStaticMolangEvaluations,
      dynamicMolangEvaluations: this.expressions.profileDynamicMolangEvaluations,
      variableScopeCopies: this.expressions.profileVariableScopeCopies
    }
  }

  #resetProfileCounters() {
    this.profileSpawnParticles = 0
    this.expressions.resetProfile()
    this.arena.resetStats()
  }

  #compile(config: ParticleConfig) {
    const program = this.expressions.compile(config, !!this.#preEffectExpression)
    this.diagnostics.length = 0
    this.diagnostics.push(...config.diagnostics)
    if (config.lighting && !this.options.world?.getLight) {
      this.diagnostics.push({
        severity: 'warning',
        code: 'lighting-query-required',
        component: 'particle_appearance_lighting',
        message: 'Particle lighting needs a host light query; the preview uses unlit colors.'
      })
    }
    if (config.motion === 'parametric' && !program.parametricMotionEnabled) {
      this.addDiagnosticOnce({
        severity: 'warning',
        code: 'parametric-motion-unsupported',
        component: 'particle_motion_parametric',
        path: this.path,
        message:
          'Parametric motion is ignored for manual emitters and non-local entity AABB emitters.'
      })
    }
    if (config.emitterLocalSpace.rotation && !config.emitterLocalSpace.position) {
      this.addDiagnosticOnce({
        severity: 'warning',
        code: 'invalid-local-space-combination',
        component: 'emitter_local_space',
        path: this.path,
        message:
          'emitter_local_space.rotation requires position=true; Bedrock marks this combination invalid.'
      })
    }
    this.#billboards.resetDimensions()
    return program
  }

  #skipDraws(count: number) {
    for (let index = 0; index < count; index++) this.random.next()
  }

  /** Leave out the rest of a birth when nobody will see the particle. */
  skipBirth(particle: ParticleState) {
    const replay = this.#replay
    if (!replay) return false
    replay.add(particle, 0, this.arena.columns.lifetime[particle.slot]!)
    if (this.program.skippedBirth === null || !replay.isGone(particle.slot)) return false
    this.#skipDraws(this.program.skippedBirth)
    return true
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
    const config = parseParticleDocument(document)
    this.#seed = options.seed ?? runtimeOptions.seed ?? 0
    this.random = new SeededRandom(this.#seed)
    this.expressions = new ParticleExpressions(this)
    this.#billboards = new ParticleBillboards(this)
    this.#preEffectExpression = options.preEffectExpression
    this.program = this.#compile(config)
    // An attached instance may be rendered before its caller gets a chance to
    // start it. Keep the anchor hidden until a completed texture handoff makes
    // the render batch visible.
    this.attachment = options.attachment
    this.#eventHandler = runtimeOptions.onEffectEvent
    this.#soundHandler = runtimeOptions.onSoundEvent
    this.maxParticleCapacity = Math.max(1, Math.floor(runtimeOptions.maxParticles ?? 1000))
    const staticBurst =
      this.program.config.rateMode === 'instant' ? (this.program.amount.staticValue ?? 0) : 0
    const staticSteadyMaximum =
      this.program.config.rateMode === 'steady' ? (this.program.maximum.staticValue ?? 0) : 0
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
    return this.program.config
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
      this.#loopingEmitterTravelledDistance =
        this.program.config.loopingEmitterTravelDistanceEvents.map(() => 0)
      this.#refreshFrameTransforms()
      this.#lastEmitterPosition.setFromMatrixPosition(this.currentAttachmentMatrix())
      this.#emitterExpirationTriggered = false
      if (!reuseRenderer) {
        this.#textureStatusValue = {
          state: 'loading',
          reference: this.program.config.texture,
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
      this.expressions.resetVariables()
      this.#startLoop(this.program, this.#preEffectExpression)

      const initiallyActive =
        this.expressions.evaluateCompiledEmitter(this.program.activation) !== 0
      const initiallyExpired =
        this.expressions.evaluateCompiledEmitter(this.program.expiration) !== 0
      if (this.program.config.rateMode === 'instant' && initiallyActive && !initiallyExpired) {
        spawnParticles(this, this.#loopAmount, false)
        this.#instantEmitted = true
      }
      if (initiallyActive && !initiallyExpired) this.#runPreviewSpawner()

      if (this.#emitOne && this.program.config.rateMode === 'manual') {
        this.manualVelocity = this.#emitOne.velocity
        this.#spawnManually(1)
        this.manualVelocity = undefined
      }

      // Creation has already run. Replay the edited effect before yielding to the
      // texture loader so later ticks and playback commands keep their ordering.
      if (replayTime > 0 || (this.#emitOne && this.program.uvHasAssignments && !reuseRenderer)) {
        this.#billboards.pendingUpload = !this.program.constantUv && !reuseRenderer
        if (this.program.uvHasAssignments || this.#billboards.pendingUpload)
          this.#billboards.write(this.renderOrder, null, false)
        this.#simulateFor(replayTime, false, replayChildren)
        this.#elapsedTime = replayTime
      }
      if (!resume) this.pause()
    } finally {
      this.expressions.restoreContext(null)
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
    if (!this.#disposed && (this.#stepping || this.#events.running))
      throw new Error(
        'Cannot stop, play or replace during a particle step. Wait for the step to finish.'
      )
    this.#playGeneration++
    this.#billboards.pendingUpload = false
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
    if (this.#disposed || !this.#enabled || this.program.config.rateMode !== 'manual') return
    const previous = this.#stepping
    const context = this.expressions.activeParticle
    this.#stepping = true
    this.manualVelocity = velocity
    try {
      this.#refreshFrameTransforms()
      this.#spawnManually(Math.max(0, Math.floor(count)))
      if (this.#billboards.pendingUpload) this.#billboards.write(this.renderOrder, null, false)
      else this.#updateRenderBatch()
    } finally {
      this.manualVelocity = undefined
      this.expressions.restoreContext(context)
      this.#stepping = previous
    }
  }

  /** Spawn for a manual emitter when its preview spawner is due. */
  #runPreviewSpawner() {
    const spawner = this.#previewSpawner
    if (!spawner || this.program.config.rateMode !== 'manual') return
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
    const oldTextureReference = this.program.config.texture
    const oldMaterial = this.program.config.material
    const hadRenderer = this.#renderer !== null
    this.stop(true, hadRenderer)
    const config = parseParticleDocument(document)
    this.program = this.#compile(config)
    if (!this.program.needsEmitterSnapshot && !this.program.needsParticleVariableReset)
      this.arena.resetVariables()
    const reloadTexture =
      oldTextureReference !== this.program.config.texture ||
      oldMaterial !== this.program.config.material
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
      reference: this.program.config.texture,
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
    const context = this.expressions.activeParticle
    this.#stepping = true
    try {
      this.#advanceStep(step, jump)
    } finally {
      this.expressions.restoreContext(context)
      this.#stepping = previous
    }
  }

  #advanceStep(step: number, jump: boolean) {
    const program = this.program
    const { config } = program
    const delta = Math.max(0, step)
    this.#beforeStep?.(this.#elapsedTime + delta)
    this.#refreshFrameTransforms()
    this.expressions.variableEpoch++
    const simulationStart = this.options.onProfile ? profileNow() : 0
    // This is deliberately one coarse phase timer. Timing every compiled
    // expression would distort the hot path and defeat the benchmark.
    const molangPhaseStart = this.options.onProfile ? profileNow() : 0
    const previousTime = this.#time
    const oneShot = this.#playback === 'once' || (!this.#playback && config.lifetimeMode === 'once')
    const looping =
      this.#playback === 'looping' || (!this.#playback && config.lifetimeMode === 'looping')
    this.expressions.updateEmitterVariables(this.#time)
    for (const expression of program.emitterUpdateExpressions)
      this.expressions.evaluateCompiledEmitter(expression)
    this.expressions.updateEmitterVariables(this.#time + delta)
    const active = this.expressions.evaluateCompiledEmitter(program.activation) !== 0
    const expired = this.expressions.evaluateCompiledEmitter(program.expiration) !== 0
    const activeTime = this.#loopActiveTime
    const withinActiveWindow = (!oneShot && !looping) || this.#time < activeTime
    this.#emitting = active && !expired && withinActiveWindow

    if (config.rateMode === 'instant' && this.#emitting && !this.#instantEmitted) {
      spawnParticles(this, this.#loopAmount, false)
      this.#instantEmitted = true
    }

    if (this.#emitting) this.#runPreviewSpawner()

    if (this.#emitting && config.rateMode === 'steady') {
      const emissionDelta =
        oneShot || looping ? Math.min(delta, Math.max(0, activeTime - this.#time)) : delta
      this.#emitSteady(program, emissionDelta)
    }

    // Particle timeline and expiration events use the age at the end of the step.
    this.#elapsedTime += delta
    this.#advanceParticles(program, delta)
    this.#simulateEmitterTravel()

    if (this.options.onProfile) this.profileMolangMs += profileNow() - molangPhaseStart

    this.#time += delta
    this.expressions.updateEmitterVariables()
    this.triggerTimelineEntries(program.emitterTimelineEntries, previousTime, this.#time)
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
      this.#startLoop(program)
      const loopActive =
        this.expressions.evaluateCompiledEmitter(program.activation) !== 0 &&
        this.expressions.evaluateCompiledEmitter(program.expiration) === 0
      this.#emitting = loopActive
      if (config.rateMode === 'instant' && loopActive) {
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
    if (!jump && !this.#billboards.pendingUpload) this.#updateRenderBatch()
    else if (program.uvHasAssignments || this.#billboards.pendingUpload)
      this.#billboards.write(this.renderOrder, null, false)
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

  #startLoop(program: ParticleProgram, preEffect?: string) {
    this.expressions.randomizeEmitterVariables()
    this.expressions.updateEmitterVariables()
    for (const expression of program.emitterCreationExpressions)
      this.expressions.evaluateCompiledEmitter(expression)
    this.expressions.updateEmitterVariables()
    if (preEffect) this.expressions.evaluateEmitter(preEffect)
    this.#initializeEmitterLoopState()
    this.triggerEvents(program.config.emitterCreationEvents)
    this.triggerTimelineEntries(program.emitterTimelineEntries, -Number.EPSILON, 0)
  }

  #emitSteady(program: ParticleProgram, delta: number) {
    const maximum = Math.max(0, Math.min(this.maxParticleCapacity, Math.floor(this.loopMaximum)))
    if (this.arena.activeCount >= maximum) {
      // Bedrock's maximum is a cap on active particles, not a reservation
      // for future catch-up. Discard elapsed schedule time while full so
      // expired particles resume at the steady rate instead of producing a
      // burst for the entire period spent at capacity.
      this.#spawnAccumulator = 0
    } else {
      this.#spawnAccumulator += delta
      let emitted = 0
      while (this.#spawnAccumulator > 0 && this.arena.activeCount < maximum) {
        const rate = Math.max(
          0,
          program.rate.staticValue ?? this.expressions.evaluateCompiledEmitter(program.rate)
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

  #advanceParticles(program: ParticleProgram, delta: number) {
    const { config } = program
    // Particle data is read from the arena's typed-array columns. The column
    // object is stable; its arrays are re-read on every access because an
    // event handler may grow the arena while this loop runs.
    const columns = this.arena.columns
    const motion = config.motion
    const localPosition = config.emitterLocalSpace.position
    const updateExpressions = program.particleUpdateExpressions
    const timeline = program.particleTimelineEntries
    const staticExpiration = program.particleExpiration.staticValue
    const staticAcceleration = program.acceleration.static
    const locatorBasis = this.attachment?.mode === 'locator'
    const hasWorldInteractions = program.hasParticleWorldInteractions
    const staticDrag =
      program.drag.staticValue !== undefined ? Math.max(0, program.drag.staticValue) : undefined
    const staticRotationAccelRad =
      program.rotationAcceleration.staticValue !== undefined
        ? (program.rotationAcceleration.staticValue * Math.PI) / 180
        : undefined
    const replay = this.#replay
    const skippedStep = program.skippedStep ?? 0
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
      const previousParticle = this.expressions.enterParticleContext(particle)
      let removed = false
      this.expressions.runCompiledParticleExpressions(particle, updateExpressions)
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
          : this.expressions.evaluateCompiledParticle(particle, program.particleExpiration) !== 0)
      ) {
        this.triggerEvents(config.particleExpirationEvents, particle)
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
            const acceleration = this.evaluateResolvedParticleVector(particle, program.acceleration)
            if (localPosition) this.applyLocatorParticleBasis(acceleration)
            else acceleration.applyQuaternion(particle.spawnRotation)
            ax = acceleration.x
            ay = acceleration.y
            az = acceleration.z
          }
          const drag =
            staticDrag ??
            Math.max(0, this.expressions.evaluateCompiledParticle(particle, program.drag))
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
            (this.expressions.evaluateCompiledParticle(particle, program.rotationAcceleration) *
              Math.PI) /
              180
          const rotationRate = columns.rotationRate[slot]!
          columns.rotationRate[slot] =
            rotationRate +
            (rotationAcceleration - rotationRate * columns.rotationDrag[slot]!) * delta
          if (program.parametricRotation) {
            columns.rotation[slot] =
              (this.expressions.evaluateCompiledParticle(particle, program.parametricRotation) *
                Math.PI) /
              180
            parametricRotation = true
          }
        } else if (program.parametricMotionEnabled) {
          const position = this.evaluateResolvedParticleVector(particle, program.parametricPosition)
          this.applyLocatorParticleBasis(position)
          position.toArray(columns.localPosition, offset)
          if (program.parametricDirection) {
            const direction = this.evaluateResolvedParticleVector(
              particle,
              program.parametricDirection
            )
            this.applyLocatorParticleBasis(direction)
            direction.toArray(columns.localVelocity, offset)
          }
          if (program.parametricRotation) {
            columns.rotation[slot] =
              (this.expressions.evaluateCompiledParticle(particle, program.parametricRotation) *
                Math.PI) /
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
          this.triggerEvents(config.particleExpirationEvents, particle)
          this.#removeParticle(particle)
          removed = true
        } else {
          this.updateParticleRenderData(particle)
        }
      }
      this.expressions.leaveParticleContext(particle, previousParticle)
      // removeParticle uses swap-remove, so reprocess the replacement now at
      // this index and avoid allocating a snapshot of the active array.
      if (!removed) particleIndex++
    }

    replay?.finishStep(skippedStep === 0 ? this.arena : null)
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
      this.program.skippedStep !== null &&
      !this.#billboards.pendingUpload &&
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
        if (this.#unseen && !this.#enabled && this.program.skippedLook !== null) this.#updateLooks()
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
      const previous = this.expressions.enterParticleContext(particle)
      this.#updateLook(particle)
      this.expressions.leaveParticleContext(particle, previous)
    }
  }

  /** Publish simulation changes after a sequence of batched advance steps. */
  flushRenderBatch() {
    this.#updateRenderBatch(this.#renderer, this.program.uvHasAssignments)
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
    const rotateWithCamera = this.program.facingMode === 'rotate_xyz'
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
        const previousParticle = this.expressions.enterParticleContext(particle)
        updateParticleOrientation(this, particle)
        this.expressions.leaveParticleContext(particle, previousParticle)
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
    const next = createRenderer(loaded.texture, this.arena.capacity, this.program.config.material)

    // Populate the new stream before swapping it into the draw list.
    this.#updateRenderBatch(next, this.#billboards.prepareTexture(next))
    this.#renderer = next
    this.#textureStatusValue = loaded.status
    this.#recordTextureStatus(loaded.status)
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
    if (
      resolvedSource === undefined &&
      this.#assets.resolveTexture &&
      this.program.config.texture
    ) {
      try {
        resolvedSource = await this.#assets.resolveTexture(this.program.config.texture, this.path)
      } catch {
        resolvedSource = null
      }
    }
    const releaseSource = this.#trackTextureSource(resolvedSource)
    try {
      return await loadTexture(resolvedSource, this.program.config.texture, this.path)
    } finally {
      releaseSource?.()
    }
  }

  #disposeRenderer() {
    this.#renderer = null
  }

  updateWorldPosition(particle: ParticleState) {
    const program = this.program
    const { config } = program
    if (config.emitterLocalSpace.position || program.parametricMotionEnabled) {
      const columns = this.arena.columns
      const offset = particle.slot * 3
      const age = columns.age[particle.slot]!
      const matrix = config.emitterLocalSpace.position
        ? this.currentAttachmentMatrix()
        : particle.spawnMatrix
      const position = this.#tempPosition.fromArray(columns.localPosition, offset)
      if (program.parametricMotionEnabled)
        position.addScaledVector(
          this.tempAxis.fromArray(columns.inheritedLocalVelocity, offset),
          age
        )
      position.applyMatrix4(matrix)
      if (program.parametricMotionEnabled && !config.emitterLocalSpace.position) {
        position.addScaledVector(this.tempAxis.fromArray(columns.inheritedVelocity, offset), age)
      }
      if (this.eventPosition) position.add(this.eventPosition)
      position.toArray(columns.worldPosition, offset)
      const rotation = config.emitterLocalSpace.rotation
        ? config.emitterLocalSpace.position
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
    if (this.camera && !(this.#unseen && this.program.skippedLook !== null))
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
    if (transform && this.program.facingPlane)
      this.emitterPlaneRotation
        .setFromRotationMatrix(this.#cachedAttachmentMatrix, true)
        .multiply(this.program.facingPlane)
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

  /** Snapshot the emitter-loop components at the point Bedrock evaluates them.
   * In particular, active/sleep time, instant amount, and max_particles are
   * not re-evaluated on every render frame. */
  #initializeEmitterLoopState() {
    const program = this.program
    this.#loopActiveTime = Math.max(
      0,
      program.activeTime.staticValue ?? this.expressions.evaluateCompiledEmitter(program.activeTime)
    )
    this.#loopSleepTime = Math.max(
      0,
      program.sleepTime.staticValue ?? this.expressions.evaluateCompiledEmitter(program.sleepTime)
    )
    this.#loopAmount = Math.max(
      0,
      program.amount.staticValue ?? this.expressions.evaluateCompiledEmitter(program.amount)
    )
    this.loopMaximum = Math.max(
      0,
      program.maximum.staticValue ?? this.expressions.evaluateCompiledEmitter(program.maximum)
    )
    this.expressions.setEmitterLifetime(this.#loopActiveTime)
  }

  #triggerEmitterExpirationEvents() {
    if (this.#emitterExpirationTriggered) return
    this.#emitterExpirationTriggered = true
    this.triggerEvents(this.program.config.emitterExpirationEvents)
  }

  triggerEvents(
    names: string[],
    particle?: ParticleState,
    deferEffects = false
  ): QueuedParticleEffect[] {
    if (names.length === 0) return emptyQueuedEffects
    const effects: QueuedParticleEffect[] = []
    for (const name of names) {
      this.#events.run(name, particle, deferEffects, effects)
    }
    if (particle) {
      // Event expressions run on the emitter, but the firing particle must
      // observe values those expressions changed before its next render or
      // lifetime expression.
      for (const [key, value] of Object.entries(this.expressions.emitterVariables)) {
        particle.variables[key] = cloneValue(value)
      }
      particle.variablesEpoch = -1
    }
    return effects
  }

  finishEvent(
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
      this.expressions.evaluateEmitter(expression)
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
              ? this.expressions.evaluateParticle(particle, value)
              : this.expressions.evaluateEmitter(value)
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
    const program = this.program
    const { config } = program
    if (!program.hasEmitterTravelEvents) return
    const current = this.tempEmitterPosition.setFromMatrixPosition(this.currentAttachmentMatrix())
    const distance = this.#lastEmitterPosition.distanceTo(current) / BEDROCK_MODEL_UNITS_PER_BLOCK
    this.#lastEmitterPosition.copy(current)
    if (distance <= 0) return
    const previous = this.#emitterTravelledDistance
    this.#emitterTravelledDistance += distance
    const emitterEvents = program.emitterTravelDistanceEvents
    for (let index = 0; index < emitterEvents.length; index++) {
      const entry = emitterEvents[index]!
      if (entry.at <= previous) continue
      if (entry.at > this.#emitterTravelledDistance) break
      this.triggerEvents(entry.names)
    }
    for (let index = 0; index < config.loopingEmitterTravelDistanceEvents.length; index++) {
      const entry = config.loopingEmitterTravelDistanceEvents[index]!
      const travelled = (this.#loopingEmitterTravelledDistance[index] ?? 0) + distance
      const threshold = Math.max(
        0.000001,
        this.expressions.evaluateCompiledEmitter(program.loopingTravelDistances[index]!)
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
    entries: readonly EventThreshold[],
    from: number,
    to: number,
    particle?: ParticleState
  ) {
    if (to < from) return
    // Repeated fixed steps can fall just short of an exact timeline boundary.
    if (from > 0) from += 1e-9
    if (to > 0) to += 1e-9
    for (const entry of entries) {
      if (entry.at <= from) continue
      if (entry.at > to) break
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
      this.expressions.evaluateCompiledParticle(particle, vector.x) * BEDROCK_MODEL_UNITS_PER_BLOCK,
      this.expressions.evaluateCompiledParticle(particle, vector.y) * BEDROCK_MODEL_UNITS_PER_BLOCK,
      this.expressions.evaluateCompiledParticle(particle, vector.z) * BEDROCK_MODEL_UNITS_PER_BLOCK
    )
  }

  updateParticleRenderData(particle: ParticleState) {
    const program = this.program
    if (this.#replay?.isGone(particle.slot)) return this.#skipDraws(program.skippedRender)
    this.expressions.refreshForRender(particle)
    if (program.resolvedCurves.length > 0 && !(this.#unseen && program.skipsCurves))
      updateCurves(this, particle)
    this.expressions.runCompiledParticleExpressions(particle, program.particleRenderExpressions)
    if (this.#unseen && program.skippedLook !== null) this.#skipDraws(program.skippedLook)
    else this.#updateLook(particle)
  }

  #updateLook(particle: ParticleState) {
    const program = this.program
    const columns = this.arena.columns
    const slot = particle.slot
    const sizeX = Math.max(
      0.0001,
      Math.abs(
        (program.sizeX.staticValue ??
          this.expressions.evaluateCompiledParticle(particle, program.sizeX)) *
          BEDROCK_MODEL_UNITS_PER_BLOCK
      )
    )
    columns.size[slot * 2] = sizeX
    const sizeY = Math.max(
      0.0001,
      Math.abs(
        (program.sizeY.staticValue ??
          this.expressions.evaluateCompiledParticle(particle, program.sizeY)) *
          BEDROCK_MODEL_UNITS_PER_BLOCK
      )
    )
    columns.size[slot * 2 + 1] = sizeY
    const colorOffset = slot * 4
    writeParticleColor(
      this.expressions,
      particle,
      program.resolvedColor,
      columns.color,
      colorOffset
    )
    if (program.config.lighting && this.options.world?.getLight) {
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
    if (this.#billboards.pendingUpload) return
    if (this.#stepping) return this.#billboards.write(this.renderOrder, bundle, reuseUv)
    // A texture upload or a camera redraw may run Molang outside advance().
    this.#stepping = true
    try {
      this.#billboards.write(this.renderOrder, bundle, reuseUv)
    } finally {
      this.expressions.restoreContext(null)
      this.#stepping = false
    }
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
