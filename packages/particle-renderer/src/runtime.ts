import { mapConcurrent, SerialQueue } from '@salpland/task-queue'
import type { AssetChange } from '@salpland/asset-source'
import type { Camera } from 'three'
import { Group, Vector3 } from 'three'
import { visitEventRecords } from './config'
import { ParticleEffectInstance } from './emitter'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from './units'
import type {
  ParticleAssetResolver,
  ParticleAttachmentOptions,
  ParticleClock,
  ParticleDocument,
  ParticleEffectEvent,
  ParticleEffectInstanceOptions,
  ParticleRuntimeOptions,
  ParticleSourceUpdate,
  ParticleDiagnostic,
  ParticleUpdateResult,
  TextureSource,
  TextureSourceUpdate,
  TextureUpdateResult
} from './types'

function documentValue(content: unknown, path: string): ParticleDocument {
  if (content && typeof content === 'object' && 'source' in content) {
    const source = (content as { source?: unknown }).source
    if (source && typeof source === 'object' && !Array.isArray(source)) {
      const dependencies = (content as { dependencies?: unknown }).dependencies
      return {
        path,
        source: source as Record<string, unknown>,
        ...(Array.isArray(dependencies)
          ? {
              dependencies: dependencies.filter(
                (value): value is string => typeof value === 'string'
              )
            }
          : {})
      }
    }
  }
  return {
    path,
    source:
      content && typeof content === 'object' && !Array.isArray(content)
        ? (content as Record<string, unknown>)
        : {}
  }
}

/** Dependency reads and effect reloads in flight for one update. */
const CONCURRENT_LOADS = 8

/** Document path → its loaded dependencies by the reference naming them. */
type DependencyGraph = Map<string, Map<string, ParticleDocument>>

type ParticleReference = {
  value: ParticleDocument | null | Promise<ParticleDocument | null>
  version: number
  pending: number
  invalidated?: boolean
}

type ClockState = {
  time: number
  simulatedTime: number
  accumulator: number
}

function particleEventReferences(source: Record<string, unknown>): string[] {
  const references = new Set<string>()
  const effect = source.particle_effect
  const events =
    effect && typeof effect === 'object' && !Array.isArray(effect)
      ? (effect as Record<string, unknown>).events
      : undefined

  visitEventRecords(events, record => {
    const particleEffect = record.particle_effect
    if (particleEffect && typeof particleEffect === 'object' && !Array.isArray(particleEffect)) {
      const reference = (particleEffect as Record<string, unknown>).effect
      if (typeof reference === 'string' && reference.trim()) references.add(reference)
    }
  })
  return [...references]
}

function isPromise<T>(value: T | Promise<T>): value is Promise<T> {
  return !!value && typeof value === 'object' && typeof (value as Promise<T>).then === 'function'
}

function textureMatches(reference: string, changedPath: string): boolean {
  const normalize = (value: string) =>
    value
      .replace(/\\/g, '/')
      .replace(/\.(?:png|jpe?g|tga|webp)$/i, '')
      .toLowerCase()
  const ref = normalize(reference)
  const path = normalize(changedPath)
  return ref === path || ref.endsWith(`/${path}`) || path.endsWith(`/${ref}`)
}

const maxLiveChildren = 256
type RegisteredDocument = { document: ParticleDocument; editedAt: number; edited: boolean }

export class ParticleRuntime {
  readonly renderRoot = new Group()
  /** Runtime-level problems, such as a source or event effect that failed to resolve. */
  private readonly runtimeDiagnostics: ParticleDiagnostic[] = []

  /**
   * Current problems: runtime-level ones plus those of the live effects.
   * Derived on read so fixing a source removes its warnings instead of
   * leaving a stale copy from an earlier revision.
   */
  get diagnostics(): ParticleDiagnostic[] {
    const result: ParticleDiagnostic[] = []
    const seen = new Set<string>()
    const add = (diagnostic: ParticleDiagnostic) => {
      const key = `${diagnostic.code}\0${diagnostic.message}\0${diagnostic.path ?? ''}\0${diagnostic.component ?? ''}`
      if (seen.has(key)) return
      seen.add(key)
      result.push(diagnostic)
    }
    this.runtimeDiagnostics.forEach(add)
    for (const effect of this.effects) effect.diagnostics.forEach(add)
    return result
  }
  readonly effects = new Set<ParticleEffectInstance>()
  private readonly options: ParticleRuntimeOptions & { fixedStep: number }
  private editVersion = 0
  private clearedAt = 0
  private readonly documents = new Map<string, RegisteredDocument>()
  private readonly dependents = new Map<string, Set<ParticleEffectInstance>>()
  private readonly instanceDependencies = new Map<ParticleEffectInstance, Set<string>>()
  private readonly childEffects = new Map<ParticleEffectInstance, Set<ParticleEffectInstance>>()
  /** Roots attached so far; later roots derive distinct seeds from the runtime seed. */
  private rootSeedSerial = 0
  private liveStep = 0
  private readonly parentEffects = new Map<
    ParticleEffectInstance,
    {
      parent: ParticleEffectInstance
      root: ParticleEffectInstance
      start: number
      birthStep: number
      advancedStep?: number
      advancing?: boolean
    }
  >()
  // Interactive roots can opt into replay. Keep their completed instances
  // around so play/reset/seek do not silently become no-ops after one run.
  private readonly retainedEffects = new Set<ParticleEffectInstance>()
  // Event references are often namespace identifiers while the resolved
  // document is stored under a project path. Cache the reference separately so
  // every trigger does not repeat an asset-store lookup or JSON parse.
  private readonly particleReferenceCache = new Map<string, ParticleReference>()
  private readonly clockStates = new Map<ParticleClock, ClockState>()
  private readonly clockRewinds = new Map<ParticleClock, (time: number) => void>()
  private textureGeneration = 0
  private readonly textureSources = new Map<string, TextureSource | null>()
  private readonly pendingEventSpawns = new Set<Promise<void>>()
  private eventGeneration = 0
  private readonly revisions = new Map<string, number | string>()
  private replayingRoots?: Set<ParticleEffectInstance>
  private accumulator = 0
  private camera: Camera | null = null
  private disposed = false
  // Asset notifications can arrive while a previous source parse or texture
  // decode is still pending. Serialize them so an older async completion
  // cannot overwrite a newer editor state.
  private readonly updateQueue = new SerialQueue({ defer: true })

  constructor(options: ParticleRuntimeOptions = {}) {
    const step = options.fixedStep ?? 1 / 60
    this.options = {
      maxSubSteps: 8,
      maxParticles: 1000,
      ...options,
      fixedStep: Number.isFinite(step) && step > 0 ? step : 1 / 60
    }
  }

  async loadEffect(
    effect: ParticleDocument,
    options: ParticleEffectInstanceOptions = {}
  ): Promise<ParticleEffectInstance> {
    await this.resolveTransitiveDependencies(effect)
    this.registerDocument(effect)
    this.primeParticleEventReferences(effect)
    const instance = this.attachEffect({ path: effect.path, ...options, autoStart: false }, effect)
    if (options.retainOnCompletion) this.retainedEffects.add(instance)
    await instance.play()
    return instance
  }

  attachEffect(
    options: ParticleAttachmentOptions = {},
    effect?: ParticleDocument | Record<string, unknown>
  ): ParticleEffectInstance {
    if (this.disposed) throw new Error('Particle runtime has been disposed.')
    const document = effect
      ? 'source' in effect && effect.source && typeof effect.source === 'object'
        ? (effect as ParticleDocument)
        : { path: options.path, source: effect as Record<string, unknown> }
      : this.documents.get(options.path ?? '')?.document
    if (!document) throw new Error(`No particle document loaded for ${options.path ?? 'effect'}.`)
    this.registerDocument(document)

    const autoStart = options.autoStart ?? true
    // The first root keeps the runtime seed; each later one gets its own, so
    // copies of an effect on several locators do not move in lockstep.
    if (options.seed === undefined) {
      const serial = this.rootSeedSerial++
      const base = (this.options.seed ?? 0) >>> 0
      options = { ...options, seed: serial ? (base + Math.imul(serial, 0x9e3779b1)) >>> 0 : base }
    }
    let instance: ParticleEffectInstance | undefined
    const molangQuery = this.options.molang?.query
    const hasParticleCountQuery =
      molangQuery !== null &&
      typeof molangQuery === 'object' &&
      !Array.isArray(molangQuery) &&
      'effect_particle_count' in molangQuery
    const runtimeOptions: ParticleRuntimeOptions = {
      ...this.options,
      assets: this.runtimeAssets(),
      effectParticleCount: hasParticleCountQuery
        ? this.options.effectParticleCount
        : () => this.countEffectParticles(instance)
    }
    instance = new ParticleEffectInstance(
      document,
      { ...options, autoStart: false },
      {
        ...runtimeOptions,
        onEffectEvent: event => {
          this.options.onEffectEvent?.(event)
          void this.handleEffectEvent(event)
        },
        onSoundEvent: event => this.options.onSoundEvent?.(event)
      },
      this.renderRoot
    )
    this.effects.add(instance)
    this.trackInstance(instance, document)
    const attachment = options.attachment?.transform
    if (attachment) attachment.add(instance.node)
    this.renderRoot.add(instance.renderNode)
    // Effects can be attached after the viewer camera was configured. Seed the
    // instance with that camera before play() creates its first particles so
    // camera-facing modes do not render one frame in the fallback orientation.
    if (this.camera) instance.updateFacingRotation(this.camera, false)
    if (autoStart) void instance.play()
    return instance
  }

  removeEffect(effect: ParticleEffectInstance) {
    if (!this.effects.delete(effect)) return
    this.retainedEffects.delete(effect)
    for (const child of [...(this.childEffects.get(effect) ?? [])]) this.removeEffect(child)
    const parent = this.parentEffects.get(effect)?.parent
    if (parent) {
      const children = this.childEffects.get(parent)
      children?.delete(effect)
      if (children?.size === 0) this.childEffects.delete(parent)
      this.parentEffects.delete(effect)
    }
    this.childEffects.delete(effect)
    for (const [path, dependents] of this.dependents) {
      dependents.delete(effect)
      if (dependents.size === 0) this.dependents.delete(path)
    }
    this.instanceDependencies.delete(effect)
    effect.dispose()
  }

  setCamera(camera: Camera | null, updateBatch = true) {
    this.camera = camera
    if (camera && updateBatch) this.updateFacingRotation(camera)
  }

  /** Set the frame camera and simulate in one pass. A separate setCamera() call
   * would reorient, sort and upload every live particle immediately before simulation. */
  advance(deltaSeconds: number, frameCamera?: Camera) {
    if (this.disposed) return
    if (frameCamera) this.camera = frameCamera
    const fixedStep = this.getFixedStep()
    const maxSubSteps = this.options.maxSubSteps ?? 8
    // Keep unprocessed time when the substep budget is exhausted. Dropping
    // it makes a hitch permanently change particle age and travel distance;
    // Bedrock advances the simulation by elapsed time once the host catches
    // up.
    this.accumulator += Math.max(0, deltaSeconds)
    let steps = 0
    let hasClockedEffects = false
    while (this.accumulator >= fixedStep && steps < maxSubSteps) {
      const intermediate = steps + 1 < maxSubSteps && this.accumulator - fixedStep >= fixedStep
      this.liveStep++
      this.renderRoot.updateWorldMatrix(true, false)
      for (const effect of this.effects) {
        if (effect.clock) {
          hasClockedEffects = true
          continue
        }
        // The live set also visits newborns. Creation at step start gets
        // the full step, while a timeline event at its end starts at zero.
        const child = this.parentEffects.get(effect)
        if (child?.advancedStep === this.liveStep) continue
        if (
          child?.birthStep === this.liveStep &&
          child.start ===
            (this.parentEffects.get(child.parent)?.start ?? 0) + child.parent.elapsedTimeSeconds
        )
          continue
        if (frameCamera && steps === 0) {
          if (effect.active) effect.prepareCamera(frameCamera)
          else effect.updateFacingRotation(frameCamera)
        }
        effect.advance(fixedStep, intermediate)
      }
      for (const effect of this.effects) {
        if (!effect.clock && effect.finished && !this.retainedEffects.has(effect))
          this.removeEffect(effect)
      }
      this.accumulator -= fixedStep
      steps++
    }
    // A simulation step already recalculates render data using the current
    // camera. Reorient only when the accumulator did not produce a step (for
    // example while paused or while orbit controls move the camera).
    if (this.camera && steps === 0) this.updateFacingRotation(this.camera)
    else if (this.camera && hasClockedEffects) this.updateClockedFacingRotation(this.camera)
  }

  /**
   * Advance only effects owned by one host clock to an absolute clock time.
   * Standalone effects continue to use advance(deltaSeconds) above.
   */
  advanceTo(clock: ParticleClock, targetTime: number) {
    if (this.disposed) return
    const fixedStep = this.getFixedStep()
    const maxSubSteps = this.options.maxSubSteps ?? 8
    const state = this.clockStates.get(clock) ?? {
      time: 0,
      simulatedTime: 0,
      accumulator: 0
    }
    const target = Math.max(0, targetTime)
    if (target < state.time - 1e-8) {
      const rewind = this.clockRewinds.get(clock)
      if (rewind) {
        rewind(target)
        return
      }
      state.time = target
      state.simulatedTime = target
      state.accumulator = 0
      this.clockStates.set(clock, state)
      return
    }

    // Preserve unprocessed time when a host clock jumps farther than the
    // per-call safety budget. Dropping it while still moving `state.time`
    // permanently desynchronizes the simulation from the owning playhead.
    state.accumulator += target - state.time
    let steps = 0
    while (state.accumulator + 1e-9 >= fixedStep && steps < maxSubSteps) {
      this.liveStep++
      const stepStart = state.simulatedTime
      const stepEnd = stepStart + fixedStep
      this.renderRoot.updateWorldMatrix(true, false)
      for (const effect of [...this.effects]) {
        if (
          effect.clock !== clock ||
          this.parentEffects.get(effect)?.advancedStep === this.liveStep
        )
          continue
        const start = effect.clockStart ?? stepStart
        const delta = Math.max(0, stepEnd - Math.max(stepStart, start))
        if (delta > 0) effect.advance(delta)
      }
      for (const effect of [...this.effects]) {
        if (effect.clock === clock && effect.finished && !this.retainedEffects.has(effect))
          this.removeEffect(effect)
      }
      state.simulatedTime = stepEnd
      state.accumulator = Math.max(0, state.accumulator - fixedStep)
      steps++
    }
    state.time = target
    this.clockStates.set(clock, state)
    if (this.camera && steps === 0) this.updateFacingRotation(this.camera)
  }

  /** Fixed simulation step used by both live clocks and deterministic seeks. */
  getFixedStep(): number {
    return this.options.fixedStep
  }

  /** Fast-forward one already-attached instance without changing its host clock. */
  advanceEffectTo(effect: ParticleEffectInstance, targetTime: number) {
    if (this.disposed || !this.effects.has(effect)) return
    const target = Math.max(0, targetTime)
    let elapsed = 0
    const step = this.getFixedStep()
    while (elapsed + step <= target) {
      effect.advance(step, true)
      elapsed += step
    }
    if (target > elapsed + 1e-9) effect.advance(target - elapsed, true)
    if (this.camera) effect.updateFacingRotation(this.camera, false)
    effect.flushRenderBatch()
  }

  /** Register the owner callback used to rebuild a clock when it moves backward. */
  registerClock(clock: ParticleClock, rewind: (time: number) => void) {
    this.clockRewinds.set(clock, rewind)
  }

  unregisterClock(clock: ParticleClock) {
    this.clockRewinds.delete(clock)
  }

  /** Reset a host clock without changing any effect instances. */
  resetClock(clock: ParticleClock, time = 0) {
    const target = Math.max(0, time)
    this.clockStates.set(clock, {
      time: target,
      simulatedTime: target,
      accumulator: 0
    })
  }

  /** Current requested position of a host clock, if it has been advanced. */
  getClockTime(clock: ParticleClock): number | undefined {
    return this.clockStates.get(clock)?.time
  }

  private linkChildEffect(
    parent: ParticleEffectInstance,
    child: ParticleEffectInstance,
    start: number
  ) {
    const children = this.childEffects.get(parent) ?? new Set<ParticleEffectInstance>()
    children.add(child)
    this.childEffects.set(parent, children)
    this.parentEffects.set(child, {
      parent,
      root: this.parentEffects.get(parent)?.root ?? parent,
      start,
      birthStep: this.liveStep
    })
  }

  private childCount(root: ParticleEffectInstance) {
    let count = 0
    for (const link of this.parentEffects.values()) if (link.root === root) count++
    return count
  }

  private canSpawnChild(parent: ParticleEffectInstance, start: number) {
    if (this.parentEffects.size < maxLiveChildren) return true
    const root = this.parentEffects.get(parent)?.root ?? parent
    if (this.childCount(root) < maxLiveChildren) return true
    // The parent can run ahead of its children during live steps, seeks and
    // edits. Only at capacity, let earlier children expire before admission.
    for (const effect of this.parentEffects.keys()) {
      const link = this.parentEffects.get(effect)!
      if (link.root !== root || effect === parent || link.advancing) continue
      const age = start - link.start
      if (effect.active && age > effect.elapsedTimeSeconds + 1e-9) {
        link.advancing = true
        try {
          effect.seekForward(age, true)
          if (!this.belongsToReplay(effect)) effect.flushRenderBatch()
          link.advancedStep = this.liveStep
        } finally {
          link.advancing = false
        }
      }
      if (effect.finished) this.removeEffect(effect)
    }
    if (!this.effects.has(parent)) return false
    if (this.childCount(root) < maxLiveChildren) return true
    this.addDiagnosticOnce({
      severity: 'warning',
      code: 'particle-child-limit',
      message: `Skipped particle effects above the limit of ${maxLiveChildren} live children per root.`
    })
    return false
  }

  private countEffectParticles(instance?: ParticleEffectInstance): number {
    if (!instance) return 0
    const type = instance.definition.identifier ?? instance.path
    if (!type) return instance.activeParticleCount
    let count = 0
    let included = false
    for (const effect of this.effects) {
      if ((effect.definition.identifier ?? effect.path) !== type) continue
      count += effect.activeParticleCount
      included ||= effect === instance
    }
    if (!included) count += instance.activeParticleCount
    return count
  }

  private updateFacingRotation(camera: Camera, updateBatch = true) {
    this.renderRoot.updateWorldMatrix(true, false)
    for (const effect of this.effects) effect.updateFacingRotation(camera, updateBatch)
  }

  private updateClockedFacingRotation(camera: Camera) {
    this.renderRoot.updateWorldMatrix(true, false)
    for (const effect of this.effects) {
      if (effect.clock) effect.updateFacingRotation(camera)
    }
  }

  async play() {
    this.removeChildEffects()
    await Promise.all([...this.effects].map(effect => effect.play()))
  }

  pause() {
    for (const effect of this.effects) effect.pause()
  }

  async reset() {
    this.accumulator = 0
    this.clockStates.clear()
    this.removeChildEffects()
    await Promise.all([...this.effects].map(effect => effect.reset()))
    await this.flushPendingEventSpawns()
  }

  async seek(timeSeconds: number, isCurrent: () => boolean = () => true) {
    if (!Number.isFinite(timeSeconds) || !isCurrent() || this.disposed) return
    this.accumulator = 0
    const target = Math.max(0, timeSeconds)
    if (this.seekForward(target)) return
    this.clockStates.clear()
    this.removeChildEffects()
    const generation = this.eventGeneration
    const current = () => isCurrent() && !this.disposed && generation === this.eventGeneration
    const roots = [...this.effects]
    const groups = new Set<ParticleEffectInstance>()
    this.replayingRoots = groups
    try {
      for (const effect of roots) {
        if (!current()) return
        if (spawnsChildEffects(effect.definition.events)) groups.add(effect)
        await effect.seek(groups.has(effect) ? 0 : target, current)
      }
      if (!current()) return
      if (groups.size) await this.replayChildEffects(groups, target, current)
    } finally {
      if (this.replayingRoots === groups) this.replayingRoots = undefined
    }
  }

  /**
   * Forward seeks of a single standalone root continue its live state. Child
   * effects, clocks and pending event spawns keep the full deterministic replay.
   */
  private seekForward(target: number): boolean {
    const roots = [...this.effects]
    const root = roots[0]
    if (
      roots.length !== 1 ||
      !root ||
      root.clock ||
      this.parentEffects.size > 0 ||
      this.pendingEventSpawns.size > 0 ||
      this.clockStates.size > 0
    )
      return false
    // Child effects spawned mid-interval are scheduled by the replay path only.
    if (spawnsChildEffects(root.definition.events)) return false
    if (!root.seekForward(target)) return false
    return true
  }

  sourceUpdated(change: AssetChange): Promise<ParticleUpdateResult | TextureUpdateResult> {
    if (change.kind === 'particle') return this.particleUpdated(change as ParticleSourceUpdate)
    if (change.kind === 'texture') return this.textureUpdated(change as TextureSourceUpdate)
    return Promise.resolve({ affectedPaths: [], diagnostics: [] })
  }

  particleUpdated(update: ParticleSourceUpdate): Promise<ParticleUpdateResult> {
    return this.enqueue(() => this.applyParticleUpdated(update), {
      affectedPaths: [],
      diagnostics: [],
      resynchronized: false
    })
  }

  private async applyParticleUpdated(update: ParticleSourceUpdate): Promise<ParticleUpdateResult> {
    if (this.isStaleRevision(update.path, update.revision)) {
      return { affectedPaths: [], diagnostics: [], resynchronized: false }
    }
    this.revisions.set(update.path, update.revision)
    const document =
      update.content !== undefined
        ? documentValue(update.content, update.path)
        : await this.resolveParticleReference(update.path, update.path, { refresh: true })
    if (this.disposed) return { affectedPaths: [], diagnostics: [], resynchronized: false }
    if (!document) {
      const diagnostic: ParticleDiagnostic = {
        severity: 'warning',
        code: 'particle-source-missing',
        message: `Could not reload particle source ${update.path}.`,
        path: update.path
      }
      this.addDiagnosticOnce(diagnostic)
      return { affectedPaths: [update.path], diagnostics: [diagnostic], resynchronized: false }
    }

    await this.resolveTransitiveDependencies(document)
    if (this.disposed) return { affectedPaths: [], diagnostics: [], resynchronized: false }
    // The source resolved again: forget runtime problems reported for it, and
    // event effects that may resolve now (they are re-reported if not).
    this.clearRuntimeDiagnostics(
      diagnostic =>
        diagnostic.path === update.path || diagnostic.code === 'particle-event-effect-missing'
    )
    // A pending lookup can still finish if nobody requests it again.
    // Reuse its slot on a repeated lookup so the older read sees its successor
    // even if another edit invalidates the cache before it resolves.
    for (const [key, entry] of this.particleReferenceCache) {
      if (entry.pending) entry.invalidated = true
      else this.particleReferenceCache.delete(key)
    }
    this.registerDocument(document, true)
    this.primeParticleEventReferences(document)
    const affected = [...(this.dependents.get(update.path) ?? [])]
    // Effects playing the same root share its one refreshed document.
    const replacements = new Map<string, Promise<ParticleDocument | null>>([
      [update.path, Promise.resolve(document)]
    ])
    const replaced = await mapConcurrent(affected, CONCURRENT_LOADS, async effect => {
      const rootPath = effect.path
      if (!rootPath || this.disposed) return false
      let loading = replacements.get(rootPath)
      if (!loading) replacements.set(rootPath, (loading = this.refreshRoot(rootPath)))
      const replacement = await loading
      if (!replacement || !this.effects.has(effect)) return false
      // The new definition replays its own creation and timeline events.
      for (const child of this.childEffects.get(effect) ?? []) this.removeEffect(child)
      const start = this.parentEffects.get(effect)?.start ?? 0
      await effect.replace(replacement, true, time =>
        this.advanceReplacedChildren(effect, start + time)
      )
      if (!this.effects.has(effect)) return false
      this.trackInstance(effect, replacement)
      return true
    })
    if (this.disposed) return { affectedPaths: [], diagnostics: [], resynchronized: false }
    const diagnostics: ParticleDiagnostic[] = []
    const affectedPaths = new Set<string>([update.path])
    for (const [index, effect] of affected.entries()) {
      if (!replaced[index]) continue
      affectedPaths.add(effect.path!)
      diagnostics.push(...effect.diagnostics)
    }
    return {
      affectedPaths: [...affectedPaths],
      diagnostics,
      resynchronized: affected.length > 0
    }
  }

  // Replacement replays synchronously before the texture load. Keep already
  // attached children in step so nested births see the same siblings as in play.
  private advanceReplacedChildren(parent: ParticleEffectInstance, time: number) {
    const children = this.childEffects.get(parent)
    if (!children) return
    for (const child of children) {
      const age = time - this.parentEffects.get(child)!.start
      if (age > child.elapsedTimeSeconds + 1e-9) child.seekForward(age, true)
      this.advanceReplacedChildren(child, time)
    }
  }

  /** Re-read a root whose dependency changed. */
  private async refreshRoot(path: string): Promise<ParticleDocument | null> {
    const document = await this.resolveParticleReference(path, path, { refresh: true })
    if (!document) return null
    await this.resolveTransitiveDependencies(document)
    if (this.disposed) return null
    this.registerDocument(document, true)
    this.primeParticleEventReferences(document)
    return document
  }

  textureUpdated(update: TextureSourceUpdate): Promise<TextureUpdateResult> {
    return this.enqueue(() => this.applyTextureUpdated(update), {
      affectedPaths: [],
      diagnostics: []
    })
  }

  private async applyTextureUpdated(update: TextureSourceUpdate): Promise<TextureUpdateResult> {
    if (this.isStaleRevision(update.path, update.revision)) {
      return { affectedPaths: [], diagnostics: [] }
    }
    this.revisions.set(update.path, update.revision)
    const affected = [...this.effects].filter(effect => {
      const reference = effect.definition.texture
      return reference && textureMatches(reference, update.path)
    })
    this.textureGeneration++
    this.textureSources.clear()
    await mapConcurrent(affected, CONCURRENT_LOADS, effect => effect.updateTexture(update.content))
    if (this.disposed) return { affectedPaths: [], diagnostics: [] }
    return {
      affectedPaths: affected.map(effect => effect.path ?? update.path),
      diagnostics: affected.flatMap(effect => effect.diagnostics)
    }
  }

  private handleEffectEvent(event: ParticleEffectEvent) {
    if (this.disposed) return
    const parent =
      event.sourceInstance instanceof ParticleEffectInstance ? event.sourceInstance : undefined
    if (parent && !this.effects.has(parent)) return
    const generation = this.eventGeneration
    const cached = this.documents.get(event.effect)?.document
    if (cached) {
      this.trackEventSpawn(this.attachParticleEvent(event, cached, parent, generation))
      return
    }
    this.trackEventSpawn(this.resolveAndAttachParticleEvent(event, parent, generation))
  }

  private async resolveAndAttachParticleEvent(
    event: ParticleEffectEvent,
    parent: ParticleEffectInstance | undefined,
    generation: number
  ) {
    const version = this.editVersion
    const definition = parent?.definition
    const replay = parent && this.belongsToReplay(parent) ? this.replayingRoots : undefined
    const stale = () =>
      (replay && replay !== this.replayingRoots) ||
      generation !== this.eventGeneration ||
      (parent && (!this.effects.has(parent) || parent.definition !== definition))
    // A prepared alias must participate in synchronous replacement replay.
    // Yield only for sources or dependencies that still need loading.
    const resolved = this.resolveParticleReference(event.effect, event.sourcePath)
    let document = isPromise(resolved) ? await resolved : resolved
    if (version < this.clearedAt) return
    if (!document) {
      if (stale()) return
      this.addDiagnosticOnce({
        severity: 'warning',
        code: 'particle-event-effect-missing',
        message: `Could not resolve particle effect ${event.effect} requested by ${event.sourcePath ?? 'an event'}.`,
        path: event.sourcePath,
        component: `events.${event.name}.particle_effect`
      })
      return
    }
    // Dependencies may have changed since an edit. Refresh their paths,
    // but do not prime the edited copy's event references a second time.
    let started = version
    while (true) {
      if (stale() && this.isPreparedEdit(document)) return
      // Flattening the edited parent already prepared its dependency graph.
      const owner = parent?.path ? this.documents.get(parent.path)?.document : undefined
      if (
        document.dependencies?.length &&
        !(
          document.path &&
          owner?.dependencies?.includes(document.path) &&
          this.isPreparedEdit(owner)
        )
      )
        await this.resolveTransitiveDependencies(document)
      if (version < this.clearedAt) return
      const next = this.afterEdits(document, started)
      if (next === document) {
        if (!this.isPreparedEdit(document)) this.primeParticleEventReferences(document)
        break
      }
      if (stale()) return
      document = next
      started = this.editVersion
    }
    if (!stale()) return this.attachParticleEvent(event, document, parent, generation)
  }

  private particleReferenceKey(reference: string, sourcePath?: string): string {
    return `${sourcePath ?? ''}\u0000${reference}`
  }

  private resolveParticleReference(
    reference: string,
    sourcePath?: string,
    options: { refresh?: boolean } = {}
  ): Promise<ParticleDocument | null> | ParticleDocument | null {
    const key = this.particleReferenceKey(reference, sourcePath)
    const cached = this.particleReferenceCache.get(key)
    if (!options.refresh && cached && !cached.invalidated) {
      const value = cached.value
      return value && !isPromise(value) ? this.afterEdits(value, cached.version) : value
    }

    const version = this.editVersion
    const entry = cached ?? { value: null, version, pending: 0 }
    const byPath = options.refresh ? undefined : this.documents.get(reference)?.document
    const resolved = byPath ?? this.options.assets?.resolveParticle?.(reference, sourcePath)
    entry.version = version
    entry.invalidated = false
    if (isPromise(resolved)) {
      entry.pending++
      const release = () => {
        if (
          --entry.pending === 0 &&
          entry.invalidated &&
          this.particleReferenceCache.get(key) === entry
        )
          this.particleReferenceCache.delete(key)
      }
      const pending: Promise<ParticleDocument | null> = Promise.resolve(
        resolved as Promise<ParticleDocument | null>
      ).then(
        document => {
          release()
          if (!options.refresh) {
            if (version < this.clearedAt) return document
            if (entry.value !== pending) return entry.value
            if (document) document = this.afterEdits(document, version)
          }
          if (entry.value === pending) entry.value = document
          if (document) this.registerDocument(document)
          return document
        },
        error => {
          if (entry.value === pending) entry.invalidated = true
          release()
          throw error
        }
      )
      entry.value = pending
    } else {
      entry.value = resolved ?? null
      if (entry.value) this.registerDocument(entry.value)
    }
    this.particleReferenceCache.set(key, entry)
    return entry.value
  }

  /** Start resolving event children before their first trigger without delaying the root. */
  private primeParticleEventReferences(document: ParticleDocument) {
    for (const reference of particleEventReferences(document.source)) {
      const pending = this.resolveParticleReference(reference, document.path)
      if (isPromise(pending)) {
        void pending.catch(() => undefined)
      }
    }
  }

  private async attachParticleEvent(
    event: ParticleEffectEvent,
    document: ParticleDocument,
    parent: ParticleEffectInstance | undefined,
    generation: number
  ): Promise<void> {
    if (this.disposed || generation !== this.eventGeneration) return
    // Dependency resolution can yield while an animation scrub removes the
    // source graph. Do not attach a child from that stale event afterward.
    if (parent && !this.effects.has(parent)) return
    const parentStart = parent ? (this.parentEffects.get(parent)?.start ?? 0) : 0
    const startTime = event.clockTime ?? parentStart + (event.sourceTime ?? 0)
    if (parent && !this.canSpawnChild(parent, startTime)) return
    const type = event.type?.toLowerCase()
    const particleEvent = type === 'particle' || type === 'particle_with_velocity'
    const bound = type === 'emitter_bound'
    let eventPosition = event.position
    if (bound && eventPosition && event.attachment?.transform) {
      const attachmentPosition = event.attachment.transform.getWorldPosition(new Vector3())
      const attachmentBedrock: [number, number, number] = [
        attachmentPosition.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
        attachmentPosition.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
        attachmentPosition.z / BEDROCK_MODEL_UNITS_PER_BLOCK
      ]
      eventPosition = [
        eventPosition[0] - attachmentBedrock[0],
        eventPosition[1] - attachmentBedrock[1],
        eventPosition[2] - attachmentBedrock[2]
      ]
    }
    const instance = this.attachEffect(
      {
        path: document.path ?? event.effect,
        attachment: bound ? event.attachment : undefined,
        eventPosition,
        emitOne: particleEvent
          ? { velocity: type === 'particle_with_velocity' ? event.velocity : undefined }
          : undefined,
        clock: event.clock,
        clockStart: event.clockTime,
        preEffectExpression: event.preEffectExpression,
        autoStart: false,
        seed: event.seed
      },
      document
    )
    if (parent && this.effects.has(parent))
      this.linkChildEffect(parent, instance, Math.max(0, startTime))
    // A seek advances its own children after checking cancellation.
    const replaying = this.belongsToReplay(instance)
    await instance.play()
    if (replaying) return
    if (this.disposed || generation !== this.eventGeneration || !this.effects.has(instance)) return
    const age =
      event.clock && event.clockTime != null
        ? (this.clockStates.get(event.clock)?.simulatedTime ?? event.clockTime) - event.clockTime
        : (this.parentEffects.get(instance)?.root.elapsedTimeSeconds ?? 0) - startTime
    const remaining = age - instance.elapsedTimeSeconds
    if (remaining > 1e-9) this.advanceEffectTo(instance, remaining)
  }

  private trackEventSpawn(promise: Promise<void>) {
    this.pendingEventSpawns.add(promise)
    void promise.then(
      () => this.pendingEventSpawns.delete(promise),
      () => this.pendingEventSpawns.delete(promise)
    )
  }

  private async flushPendingEventSpawns() {
    while (this.pendingEventSpawns.size > 0) {
      await Promise.all([...this.pendingEventSpawns])
    }
  }

  private removeChildEffects() {
    this.eventGeneration++
    this.replayingRoots = undefined
    for (const effect of [...this.effects]) {
      if (this.parentEffects.has(effect)) this.removeEffect(effect)
    }
  }

  private belongsToReplay(effect: ParticleEffectInstance) {
    if (!this.replayingRoots) return false
    return this.replayingRoots.has(this.parentEffects.get(effect)?.root ?? effect)
  }

  /** A sibling may expire or spawn another child before the next root event.
   * Advance the whole tree together so the live budget matches playback. */
  private async replayChildEffects(
    roots: Set<ParticleEffectInstance>,
    target: number,
    isCurrent: () => boolean
  ) {
    const step = Math.max(1e-6, this.getFixedStep())
    let time = 0
    while (isCurrent()) {
      if (this.pendingEventSpawns.size) {
        await this.flushPendingEventSpawns()
        if (!isCurrent()) return
        // Live playback can continue during a child texture load. Preserve
        // that elapsed interval in addition to the requested seek.
        let advanced = time
        for (const root of roots)
          if (!root.clock) advanced = Math.max(advanced, root.elapsedTimeSeconds)
        target += advanced - time
        time = advanced
      }
      if (!isCurrent()) return
      if (time >= target) break
      time = Math.min(target, time + step)
      for (const effect of this.effects) {
        const child = this.parentEffects.get(effect)
        if (!roots.has(child?.root ?? effect)) continue
        const age = time - (child?.start ?? 0)
        if (age > effect.elapsedTimeSeconds + 1e-9) effect.seekForward(age, true)
      }
    }
    for (const effect of this.effects) {
      if (roots.has(this.parentEffects.get(effect)?.root ?? effect)) effect.flushRenderBatch()
    }
  }

  private runtimeAssets(): ParticleAssetResolver | undefined {
    const assets = this.options.assets
    if (!assets?.resolveTexture) return assets
    return {
      ...assets,
      resolveTexture: (reference, sourcePath) => this.resolveTextureSource(reference, sourcePath)
    }
  }

  private resolveTextureSource(
    reference: string,
    sourcePath?: string
  ): TextureSource | null | Promise<TextureSource | null> {
    const resolver = this.options.assets?.resolveTexture
    if (!resolver) return null
    const key = `${sourcePath ?? ''}\u0000${reference}`
    if (this.textureSources.has(key)) return this.textureSources.get(key) ?? null
    const generation = this.textureGeneration
    const source = resolver(reference, sourcePath)
    if (
      source &&
      typeof source === 'object' &&
      typeof (source as { then?: unknown }).then === 'function'
    ) {
      return Promise.resolve(source as Promise<TextureSource | null>).then(value =>
        generation === this.textureGeneration ? this.cacheTextureSource(key, value) : value
      )
    }
    return this.cacheTextureSource(key, source as TextureSource | null | undefined)
  }

  private cacheTextureSource(
    key: string,
    source: TextureSource | null | undefined
  ): TextureSource | null {
    // Only retain sources whose lifetime is owned by the runtime. Host-provided
    // release callbacks may be one-shot and must never be shared by children.
    if (source === null || typeof source === 'string' || source instanceof Uint8Array) {
      this.textureSources.set(key, source)
    }
    return source ?? null
  }

  private enqueue<T>(operation: () => Promise<T>, fallback: T): Promise<T> {
    if (this.disposed) return Promise.resolve(fallback)
    return this.updateQueue.enqueue(() => (this.disposed ? fallback : operation()))
  }

  private addDiagnosticOnce(diagnostic: ParticleDiagnostic) {
    const alreadyReported = this.runtimeDiagnostics.some(
      entry =>
        entry.code === diagnostic.code &&
        entry.message === diagnostic.message &&
        entry.path === diagnostic.path &&
        entry.component === diagnostic.component
    )
    if (!alreadyReported) this.runtimeDiagnostics.push(diagnostic)
  }

  private clearRuntimeDiagnostics(matches: (diagnostic: ParticleDiagnostic) => boolean) {
    for (let index = this.runtimeDiagnostics.length - 1; index >= 0; index--) {
      if (matches(this.runtimeDiagnostics[index]!)) this.runtimeDiagnostics.splice(index, 1)
    }
  }

  private isStaleRevision(path: string, revision: number | string): boolean {
    const previous = this.revisions.get(path)
    if (previous === undefined) return false
    // Workspace revisions are monotonic numbers. String revisions are opaque
    // IDs, so only exact duplicates can be recognized safely.
    if (typeof previous === 'number' && typeof revision === 'number') return revision <= previous
    return previous === revision
  }

  clearEffects() {
    this.clearedAt = ++this.editVersion
    this.eventGeneration++
    this.replayingRoots = undefined
    for (const effect of this.effects) effect.dispose()
    this.effects.clear()
    this.instanceDependencies.clear()
    this.dependents.clear()
    this.childEffects.clear()
    this.parentEffects.clear()
    this.retainedEffects.clear()
    this.clockStates.clear()
    this.clockRewinds.clear()
    this.textureGeneration++
    this.textureSources.clear()
    this.particleReferenceCache.clear()
    this.renderRoot.clear()
  }

  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.clearEffects()
    this.renderRoot.clear()
  }

  private registerDocument(document: ParticleDocument, edited = false) {
    if (!document.path) return
    const previous = this.documents.get(document.path)
    if (!edited && previous?.document === document) return
    this.documents.set(document.path, {
      document,
      edited,
      editedAt: edited ? ++this.editVersion : (previous?.editedAt ?? 0)
    })
  }

  private isPreparedEdit(document: ParticleDocument) {
    const current = document.path ? this.documents.get(document.path) : undefined
    return current?.edited && current.document === document
  }

  private afterEdits(document: ParticleDocument, version: number): ParticleDocument {
    const current = document.path ? this.documents.get(document.path) : undefined
    return current && current.editedAt > version ? current.document : document
  }

  private trackInstance(instance: ParticleEffectInstance, document: ParticleDocument) {
    const previous = this.instanceDependencies.get(instance)
    for (const path of previous ?? []) {
      const set = this.dependents.get(path)
      set?.delete(instance)
      if (set?.size === 0) this.dependents.delete(path)
    }
    const paths = new Set<string>([
      ...(document.path ? [document.path] : []),
      ...(document.dependencies ?? [])
    ])
    this.instanceDependencies.set(instance, paths)
    for (const path of paths) {
      const set = this.dependents.get(path) ?? new Set<ParticleEffectInstance>()
      set.add(instance)
      this.dependents.set(path, set)
    }
  }

  private async resolveTransitiveDependencies(document: ParticleDocument) {
    this.flattenDependencies(document, await this.loadDependencyGraph(document), new Set())
  }

  /** Load every reachable dependency, one level of the graph at a time. */
  private async loadDependencyGraph(root: ParticleDocument): Promise<DependencyGraph> {
    const version = this.editVersion
    const graph: DependencyGraph = new Map()
    let level = [root]
    while (level.length > 0) {
      const sources = new Map<string, string[]>()
      for (const { path, dependencies } of level) {
        if (!path || graph.has(path)) continue
        graph.set(path, new Map())
        for (const dependency of dependencies ?? []) {
          const paths = sources.get(dependency)
          if (paths) paths.push(path)
          else sources.set(dependency, [path])
        }
      }
      const loaded = await mapConcurrent(
        [...sources],
        CONCURRENT_LOADS,
        async ([dependency, paths]) => {
          const found: ParticleDocument[] = []
          // One reference at a time per dependency: the first load usually
          // registers the document the other sources then find.
          for (const path of paths) {
            let resolved =
              this.documents.get(dependency)?.document ??
              (await this.resolveParticleReference(dependency, path))
            if (!resolved) continue
            resolved = this.afterEdits(resolved, version)
            this.registerDocument(resolved)
            graph.get(path)!.set(dependency, resolved)
            found.push(resolved)
          }
          return found
        }
      )
      level = loaded.flat()
    }
    return graph
  }

  /** Give each loaded document the flat list of everything it depends on. */
  private flattenDependencies(
    document: ParticleDocument,
    graph: DependencyGraph,
    seen: Set<string>,
    prime = !this.isPreparedEdit(document)
  ) {
    const path = document.path
    if (!path || seen.has(path)) return
    seen.add(path)
    const dependencies = new Set<string>()
    for (const dependency of document.dependencies ?? []) {
      const resolved = graph.get(path)?.get(dependency)
      if (!resolved) {
        dependencies.add(dependency)
        continue
      }
      dependencies.add(resolved.path ?? dependency)
      const primeChild = prime && !this.isPreparedEdit(resolved)
      this.flattenDependencies(resolved, graph, seen, primeChild)
      if (primeChild) this.primeParticleEventReferences(resolved)
      for (const nested of resolved.dependencies ?? []) dependencies.add(nested)
    }
    document.dependencies = [...dependencies]
  }
}

function spawnsChildEffects(events: unknown): boolean {
  return visitEventRecords(events, event => Object.hasOwn(event, 'particle_effect'))
}
