import { Molang, type MolangEnvironment, type MolangProgram } from '@salplabs/molang'
import { normalizeMolangExpressions, type NormalizedMolang } from '@salplabs/molang/json'
import {
  ANIMATION_EVENT_TRACK_NAMES,
  EFFECT_TRACKS,
  type ISingleAnimation
} from '../schema/animation'
import { type Bone, MathUtils } from '@salplabs/scene'
import { reachedTime } from './animationEffect'
import { SoundEffect } from './soundEffect'
import { ParticleEffect } from './particleEffect'
import { TimelineEffect } from './timelineEffect'
import type { Animator } from './animator'
import { ClipScripts } from './clipScripts'
import { HeldVariables, type ClipScenario } from './entityRuntime'
import {
  compileBoneModifier,
  sampleCompiledChannel,
  type CompiledChannel,
  type Vec3
} from './interpolate'
import { bedrockToViewerPosition, bedrockToViewerRotation } from '../core/math'

const ZERO_VEC3: Readonly<Vec3> = [0, 0, 0]
const ONE_VEC3: Readonly<Vec3> = [1, 1, 1]

type CompiledBoneTrack = {
  readonly boneName: string
  readonly relativeToEntity: boolean
  readonly position?: CompiledChannel
  readonly rotation?: CompiledChannel
  readonly scale?: CompiledChannel
  readonly usesBindPose: boolean
}

type BoundBoneTrack = {
  readonly track: CompiledBoneTrack
  readonly name: string
  readonly bone: Bone
}

/** Default preview locomotion so walk/charge `anim_time_update` expressions advance. */
const PREVIEW_MOVE_SPEED = 1
/** Tiny clip lengths or a Molang clock jump must not replay unbounded effects. */
const MAX_EVENT_CYCLES = 64

export class Animation {
  protected animTime = 0
  /** Absolute clocks include prior loops. Local clocks start each step at the wrapped pose. */
  private clockCycle = 0
  private readDelta = false
  private readonly deltaTime = () => {
    this.readDelta = true
    return this.pendingDelta
  }
  private readLocalTime = false
  private readonly localTime = () => {
    this.readLocalTime = true
    return this.animTime
  }
  protected isRunning = false
  protected pendingDelta = 0
  /** Remaining Bedrock start/loop delay in preview seconds. */
  protected delayRemaining = 0
  protected delayPhase: 'start' | 'loop' | null = null
  /** Playback rate multiplier (1 = realtime). */
  protected speed = 1
  /**
   * Seconds this clip has played since its start, across loops, or the time it
   * was sought to. Unlike `animTime` it never depends on `anim_time_update`, so
   * queries that grow with time (distance moved, a scenario's tracks) read it.
   */
  elapsed = 0
  /** Molang's `this`: what the evaluated channel axis holds before this clip. */
  protected env: {
    this: number
    query: Record<string, unknown>
    variable: Record<string, unknown>
  } = {
    this: 0,
    query: {
      anim_time: this.localTime,
      delta_time: this.deltaTime,
      life_time: this.localTime,
      ground_speed: () => PREVIEW_MOVE_SPEED * 4.317,
      modified_distance_moved: () => this.elapsed * PREVIEW_MOVE_SPEED,
      modified_move_speed: () => PREVIEW_MOVE_SPEED,
      vertical_speed: () => 0,
      is_on_ground: () => 1,
      is_in_water: () => 0,
      health: () => 20,
      max_health: () => 20
    },
    variable: {}
    // Preview locomotion stubs — zero move speed freezes many Bedrock walk/charge clips
    // that use `anim_time_update: query.anim_time + query.delta_time * q.modified_move_speed`.
  }
  /** What the preview answers when no scenario does. */
  private readonly previewQueries = { ...this.env.query }
  private readonly heldVariables = new HeldVariables(this.env.variable)
  /** The entity's scripts, which set variables this clip reads; none without an entity. */
  private scripts: ClipScripts | null = null
  protected molang = new Molang(this.env as never, {
    useCache: true
  })
  /** The weight an entity runtime gives this clip, times its own `blend_weight`. */
  entityWeight = 1
  /** Whether the entity layer plays this clip: its particles and sounds are the entity's. */
  entityLayer = false
  protected finishedPlaying = false
  private readonly hasEvents: boolean
  protected soundEffects: SoundEffect
  protected particleEffects: ParticleEffect
  protected timelineEffects: TimelineEffect
  private readonly positionScratch: Vec3 = [0, 0, 0]
  private readonly rotationScratch: Vec3 = [0, 0, 0]
  private readonly scaleScratch: Vec3 = [0, 0, 0]
  protected animationData: NormalizedMolang<ISingleAnimation>
  private compiledTracks: CompiledBoneTrack[] = []
  private boundBoneMap: ReadonlyMap<string, Bone> | null = null
  private boundBoneMapSize = -1
  private boundTracks: BoundBoneTrack[] = []
  private animTimeUpdateProgram?: MolangProgram | number
  private blendWeightProgram: MolangProgram | number = 1

  constructor(
    protected animator: Animator,
    animationData: ISingleAnimation
  ) {
    this.animationData = normalizeMolangExpressions(animationData)
    this.recompilePrograms()
    this.hasEvents = ANIMATION_EVENT_TRACK_NAMES.some(name => !!this.animationData[name])
    this.soundEffects = new SoundEffect(this, this.animationData[EFFECT_TRACKS.sound] ?? {})
    this.particleEffects = new ParticleEffect(
      this,
      this.animationData[EFFECT_TRACKS.particle] ?? {}
    )
    this.timelineEffects = new TimelineEffect(this, this.animationData.timeline ?? {})
  }

  private compileExpressionHandle = (expr: string): MolangProgram | number => {
    try {
      const program = this.molang.compile(expr)
      if (program.staticValue !== undefined) return program.staticValue
      return program
    } catch {
      return 0
    }
  }

  private recompilePrograms() {
    const tracks: CompiledBoneTrack[] = []
    for (const [boneName, boneData] of Object.entries(this.animationData.bones ?? {})) {
      if (!boneData) continue
      const position = compileBoneModifier(boneData.position, this.compileExpressionHandle)
      const rotation = compileBoneModifier(boneData.rotation, this.compileExpressionHandle)
      const scale = compileBoneModifier(boneData.scale, this.compileExpressionHandle)
      const relativeTo = boneData.relative_to
      tracks.push({
        boneName,
        relativeToEntity: relativeTo?.rotation === 'entity',
        position,
        rotation,
        scale,
        usesBindPose: Boolean(position?.usesThis || rotation?.usesThis)
      })
    }
    this.compiledTracks = tracks
    this.boundBoneMap = null
    this.boundBoneMapSize = -1
    this.animTimeUpdateProgram = this.animationData.anim_time_update
      ? this.compileExpressionHandle(this.animationData.anim_time_update)
      : undefined
    const rawWeight = this.animationData.blend_weight
    if (rawWeight == null || rawWeight === '') {
      this.blendWeightProgram = 1
    } else if (typeof rawWeight === 'number') {
      this.blendWeightProgram = rawWeight
    } else {
      this.blendWeightProgram = this.compileExpressionHandle(String(rawWeight))
    }
  }

  private resolveBoundTracks(boneMap: ReadonlyMap<string, Bone>): BoundBoneTrack[] {
    if (this.boundBoneMap === boneMap && this.boundBoneMapSize === boneMap.size) {
      return this.boundTracks
    }
    // Bedrock matches bone names case-insensitively (`upperbodyparts0` drives
    // a blaze's `upperBodyParts0`); exact names are tried first.
    let folded: Map<string, string> | undefined
    const bound: BoundBoneTrack[] = []
    for (let i = 0; i < this.compiledTracks.length; i++) {
      const track = this.compiledTracks[i]!
      let name = track.boneName
      let bone = boneMap.get(name)
      if (!bone) {
        if (!folded) {
          folded = new Map()
          for (const key of boneMap.keys()) folded.set(key.toLowerCase(), key)
        }
        name = folded.get(name.toLowerCase()) ?? name
        bone = boneMap.get(name)
      }
      if (bone) bound.push({ track, bone, name })
    }
    this.boundBoneMap = boneMap
    this.boundBoneMapSize = boneMap.size
    this.boundTracks = bound
    return bound
  }

  /**
   * Evaluate in an entity's scope: queries fall through to `query` (the
   * scenario and entity queries) after this clip's own `anim_time` and
   * `delta_time`, and `variable` is the entity's shared namespace.
   */
  useEntityScope(query: Record<string, unknown>, variables: Record<string, unknown>) {
    const own = Object.create(query) as Record<string, unknown>
    own.anim_time = this.localTime
    own.delta_time = this.deltaTime
    this.env = { this: 0, query: own, variable: variables }
    this.molang = new Molang(this.env as never, { useCache: true })
    this.recompilePrograms()
  }

  /**
   * Evaluate under a scenario: its queries replace the preview's, except the
   * clip's own time, and its scripts set the variables. Null goes back to the preview's queries.
   */
  setScenario(scenario: ClipScenario | null) {
    const { query } = this.env
    for (const name of Object.keys(query)) delete query[name]
    const { anim_time, delta_time, life_time } = this.previewQueries
    Object.assign(
      query,
      this.previewQueries,
      scenario?.queries(() => this.elapsed),
      {
        anim_time,
        delta_time,
        life_time
      }
    )
    this.heldVariables.set(scenario?.variables ?? {})
    if (this.scripts && this.scripts.source === scenario?.scripts) this.scripts.invalidate()
    else {
      this.scripts?.clear()
      this.scripts = scenario?.scripts
        ? new ClipScripts(scenario.scripts, this, query, this.env.variable, this.heldVariables)
        : null
    }
  }

  /** Whether a non-looping clip has played to its end since it last started. */
  get finished() {
    return this.finishedPlaying
  }

  /**
   * Whether the clip reached its end at least once since it last started,
   * looping clips included: what `query.all_animations_finished` reads.
   */
  get playedThrough() {
    return this.reachedEnd
  }
  protected reachedEnd = false

  /** Start again from time 0, as entering a controller state does. */
  restart() {
    this.seek(0)
    this.finishedPlaying = false
    this.reachedEnd = false
    this.play()
  }

  /** Stop and go back to the start, so the next play begins anew. */
  rewind() {
    this.stop()
    this.seek(0)
    this.finishedPlaying = false
    this.reachedEnd = false
  }

  getAnimator() {
    return this.animator
  }

  /** Execute Bedrock event and delay Molang in this clip's scope. */
  executeMolang(expr: string) {
    this.scripts?.at(this.elapsed)
    return this.molang.execute(expr)
  }

  /** Evaluate as an entity standing still at rest: motion queries read 0. */
  holdStill() {
    const still = () => 0
    Object.assign(this.env.query, {
      ground_speed: still,
      modified_distance_moved: still,
      modified_move_speed: still
    })
  }

  /** Advance anim time via anim_time_update (Bedrock / Blockbench). */
  protected advanceTime(deltaSeconds = 0) {
    const rawDelta = Math.max(0, deltaSeconds)
    const scaledDelta = rawDelta * this.speed
    this.pendingDelta = scaledDelta
    if (this.delayRemaining > 0) {
      const consumed = Math.min(this.delayRemaining, scaledDelta)
      this.delayRemaining -= consumed
      this.pendingDelta = Math.max(0, scaledDelta - consumed)
      if (this.delayRemaining > 1e-8) {
        this.pendingDelta = 0
        return
      }
      if (this.delayPhase === 'loop') this.animTime = 0
      this.delayPhase = null
    }
    // Keep distance-based walk clocks moving in the IDE preview.
    this.elapsed += this.pendingDelta
    this.scripts?.at(this.elapsed)
    if (this.animTimeUpdateProgram === undefined) {
      this.animTime += this.pendingDelta
      return
    }
    this.readLocalTime = this.readDelta = false
    const next =
      typeof this.animTimeUpdateProgram === 'number'
        ? this.animTimeUpdateProgram
        : Number(this.animTimeUpdateProgram.run(this.env as unknown as MolangEnvironment))
    if (!reachedTime(next, this.length) || !Number.isFinite(next)) this.clockCycle = 0
    if (Number.isFinite(next)) this.animTime = next
    else this.animTime += this.pendingDelta
  }

  /** A channel's own value at the current time. */
  private sampleAuthored(channel: CompiledChannel, bind: Readonly<Vec3> = ZERO_VEC3): Vec3 {
    return sampleCompiledChannel(
      channel,
      this.currentTime,
      this.env as unknown as { this: number } & MolangEnvironment,
      bind,
      this.loops,
      this.length,
      [0, 0, 0]
    )
  }

  protected blendWeight(): number {
    this.scripts?.at(this.elapsed)
    const compiled = this.blendWeightProgram
    if (typeof compiled === 'number') return compiled
    const n = Number(compiled.run(this.env as unknown as MolangEnvironment))
    return Number.isFinite(n) ? n : 1
  }

  /** Apply bone channel modifiers for the current time onto the current bone poses. */
  protected applyBoneTransforms() {
    const model = this.animator.getModel()
    const bound = this.resolveBoundTracks(model.getBoneMap())
    if (bound.length === 0) return
    const weight = this.blendWeight() * this.entityWeight
    const override = !!this.animationData.override_previous_animation
    // Entity yaw for relative_to.rotation === "entity" (Bedrock entity space).
    const entityYawDeg = MathUtils.radToDeg(model.getGroup().rotation.y)
    const time = this.currentTime
    const loop = this.loops
    const length = this.length
    const env = this.env as unknown as { this: number } & MolangEnvironment
    const posScratch = this.positionScratch
    const rotScratch = this.rotationScratch
    const scaleScratch = this.scaleScratch
    const degToRadWeight = MathUtils.DEG2RAD * weight

    for (let i = 0; i < bound.length; i++) {
      const { track, bone } = bound[i]!
      if (override) {
        const defRot = bone.userData.defaultRotation as [number, number, number] | undefined
        const defPos = bone.userData.defaultPosition as [number, number, number] | undefined
        if (defRot) bone.rotation.set(defRot[0], defRot[1], defRot[2])
        if (defPos) bone.position.set(defPos[0], defPos[1], defPos[2])
        bone.scale.set(1, 1, 1)
      }

      // Only query bind pose when a channel expression references Molang `this`.
      const bind = track.usesBindPose ? model.getBoneBindPose?.(track.boneName) : undefined

      if (track.position) {
        const pos = sampleCompiledChannel(
          track.position,
          time,
          env,
          bind?.position ?? ZERO_VEC3,
          loop,
          length,
          posScratch
        )
        // bedrockToViewerPosition: [-x, y, z]
        bone.position.x += -pos[0] * weight
        bone.position.y += pos[1] * weight
        bone.position.z += pos[2] * weight
      }

      if (track.rotation) {
        const rot = sampleCompiledChannel(
          track.rotation,
          time,
          env,
          bind?.rotation ?? ZERO_VEC3,
          loop,
          length,
          rotScratch
        )
        const rotY = track.relativeToEntity ? rot[1] + entityYawDeg : rot[1]
        // bedrockToViewerRotation: [-x, -y, z]
        bone.rotation.x += -rot[0] * degToRadWeight
        bone.rotation.y += -rotY * degToRadWeight
        bone.rotation.z += rot[2] * degToRadWeight
      }

      if (track.scale) {
        const scale = sampleCompiledChannel(
          track.scale,
          time,
          env,
          ONE_VEC3,
          loop,
          length,
          scaleScratch
        )
        bone.scale.x += (scale[0] - 1) * weight
        bone.scale.y += (scale[1] - 1) * weight
        bone.scale.z += (scale[2] - 1) * weight
      }
    }
  }

  /** Sample other times in `run`, leaving this clip's own playhead where it is. */
  private aside<T>(run: () => T): T {
    const { animTime, elapsed, pendingDelta } = this
    try {
      this.pendingDelta = 0
      return this.scripts ? this.scripts.aside(run) : run()
    } finally {
      this.animTime = animTime
      this.elapsed = elapsed
      this.pendingDelta = pendingDelta
    }
  }

  /**
   * Sample one bone channel in authored Bedrock space (no basis conversion,
   * no blend weight) at each clip-local time, for graph editors. Returns
   * null entries when the bone does not author the channel.
   */
  sampleChannel(
    bone: string,
    channel: 'position' | 'rotation' | 'scale',
    times: readonly number[]
  ): (Vec3 | null)[] {
    const compiled = this.compiledTracks.find(track => track.boneName === bone)?.[channel]
    if (!compiled) return times.map(() => null)
    return this.aside(() =>
      times.map(time => {
        this.animTime = this.elapsed = this.clampTime(time)
        this.scripts?.at(this.elapsed)
        return this.sampleAuthored(compiled)
      })
    )
  }

  /**
   * Sample this clip into plain channel values for secondary renderers such as
   * onion skins. This never writes to the live bone hierarchy.
   */
  sampleTransformsAt(time: number): Map<
    string,
    {
      position?: Vec3
      rotation?: Vec3
      scale?: Vec3
      weight: number
    }
  > {
    const model = this.animator.getModel()
    const entityYaw = model.getGroup().rotation.y
    const result = new Map<
      string,
      {
        position?: Vec3
        rotation?: Vec3
        scale?: Vec3
        weight: number
      }
    >()
    return this.aside(() => {
      this.animTime = this.elapsed = this.effectiveTime(time) ?? this.clampTime(time)
      const weight = this.blendWeight()
      for (const { track, name } of this.resolveBoundTracks(model.getBoneMap())) {
        const bind = track.usesBindPose ? model.getBoneBindPose?.(track.boneName) : undefined
        const position =
          track.position &&
          bedrockToViewerPosition(this.sampleAuthored(track.position, bind?.position))
        let rotation: Vec3 | undefined
        if (track.rotation) {
          rotation = this.sampleAuthored(track.rotation, bind?.rotation)
          if (track.relativeToEntity) rotation[1] += MathUtils.radToDeg(entityYaw)
          rotation = bedrockToViewerRotation(rotation)
        }
        const scale = track.scale && this.sampleAuthored(track.scale, ONE_VEC3)
        const previous = this.animationData.override_previous_animation
          ? undefined
          : result.get(name)
        if (previous) {
          for (let axis = 0; axis < 3; axis++) {
            if (position && previous.position) position[axis]! += previous.position[axis]!
            if (rotation && previous.rotation) rotation[axis]! += previous.rotation[axis]!
            if (scale && previous.scale) scale[axis]! += previous.scale[axis]! - 1
          }
        }
        result.set(name, {
          position: position ?? previous?.position,
          rotation: rotation ?? previous?.rotation,
          scale: scale ?? previous?.scale,
          weight
        })
      }
      return result
    })
  }

  /**
   * Map a shared playhead to this clip's sample time (Blockbench `Animation.time`).
   * Returns `null` when a once clip is past its end and should not contribute.
   */
  effectiveTime(globalTime: number): number | null {
    const length = this.length
    const t = Math.max(0, globalTime)
    if (length <= 0) return 0
    if (this.loops) {
      const wrapped = t % length
      // Match JS `%` edge: exact multiples land on 0 (start of next loop).
      return wrapped
    }
    if (this.holdOnLastFrame) {
      return Math.min(t, length)
    }
    if (t > length) return null
    return t
  }

  /**
   * Sample this clip at the shared playhead without advancing an independent clock.
   * Returns false when the clip should not contribute (once past end).
   */
  sampleAt(globalTime: number, options?: { effects?: boolean }): boolean {
    const t = this.effectiveTime(globalTime)
    if (t == null) return false
    this.animTime = t
    this.elapsed = Math.max(0, globalTime)
    this.pendingDelta = 0
    if (options?.effects) this.fireEvents()
    this.applyBoneTransforms()
    if (options?.effects) this.particleEffects.flushPending()
    return true
  }

  private fireEvents() {
    this.soundEffects.tick()
    this.particleEffects.tick()
    this.timelineEffects.tick()
  }

  private resetEvents() {
    this.soundEffects.reset()
    this.particleEffects.reset({ preservePending: true })
    this.timelineEffects.reset()
  }

  /** Expose each crossed endpoint to events, then sample the pose once at the remainder. */
  private wrapLoops(silent: boolean, previous: number) {
    const length = this.length
    // Division and % can disagree at decimal boundaries (0.5 / 0.1 is
    // five, yet 0.5 % 0.1 is almost 0.1). Snap both together near an integer.
    const ratio = this.animTime / length
    const nearest = Math.round(ratio)
    const boundary = Number.isSafeInteger(nearest) && Math.abs(ratio - nearest) <= 1e-12
    const cycle = boundary ? nearest : Math.floor(ratio)
    let cycles = cycle
    const remainder = boundary ? 0 : this.animTime % length
    if (this.animTimeUpdateProgram !== undefined) {
      // A custom clock can mix local and absolute time or start late in the entity's
      // life. Limit replay to this step's duration so old loops don't sound again.
      const local = previous + this.pendingDelta
      if (!this.readLocalTime || (!this.readDelta && !reachedTime(local, this.animTime)))
        cycles -= this.clockCycle
      cycles = Math.min(cycles, Math.max(1, Math.floor(local / length + 1e-12)))
      this.clockCycle = cycle
    }
    if (cycles <= 0) {
      this.animTime = remainder
      return
    }
    const replay = !silent && this.hasEvents
    if (replay && cycles > MAX_EVENT_CYCLES) this.resetEvents()
    for (let left = replay ? Math.min(cycles, MAX_EVENT_CYCLES) : 1; left > 0; left--) {
      if (replay) {
        this.animTime = length
        this.fireEvents()
      }
      this.animTime = 0
      this.resetEvents()
      this.delayRemaining = this.evaluateDelay(this.animationData.loop_delay)
      if (this.delayRemaining > 0) {
        this.delayPhase = 'loop'
        this.animTime = length
        return
      }
    }
    this.animTime = remainder
  }

  /** Sample only the current pose, or advance through events to the new pose. */
  tick(options?: { sampleOnly?: boolean; deltaSeconds?: number; silent?: boolean }) {
    if (options?.sampleOnly) {
      this.applyBoneTransforms()
      return
    }
    const previous = this.animTime
    if (this.isRunning) this.advanceTime(options?.deltaSeconds)
    const atEnd =
      this.length > 0 && reachedTime(this.animTime, this.length) && this.delayPhase !== 'loop'
    if (atEnd) {
      this.animTime = Math.max(this.animTime, this.length)
      this.reachedEnd = true
      if (this.loops) this.wrapLoops(!!options?.silent, previous)
    }

    if (this.delayRemaining <= 0) {
      if (options?.silent) {
        this.soundEffects.skipThrough(this.currentTime)
        this.particleEffects.skipThrough(this.currentTime)
        this.timelineEffects.skipThrough(this.currentTime)
      } else this.fireEvents()
    }
    this.applyBoneTransforms()
    if (!atEnd || this.loops) return
    this.isRunning = false
    this.finishedPlaying = true
    if (this.holdOnLastFrame) {
      this.animTime = this.length
      this.clearActiveEffects()
    } else {
      this.animTime = 0
      this.elapsed = 0
      this.resetEvents()
    }
  }

  consumeRecentSounds(): string[] {
    return this.soundEffects.consumeRecent()
  }

  consumeRecentParticles(): string[] {
    return this.particleEffects.consumeRecent()
  }

  consumeRecentTimeline(): string[] {
    return this.timelineEffects.consumeRecent()
  }

  /** Advance this clip's particle graph after the complete animation stack is sampled. */
  advanceParticleTimeline() {
    if (this.pendingDelta <= 0 || this.delayRemaining > 0) return
    this.particleEffects.advanceTo(this.currentTime)
  }

  /** Spawn particle events queued during this tick after the final pose is applied. */
  flushParticleEffects() {
    this.particleEffects.flushPending()
  }

  /** Rebuild this clip's particle graph for a paused/scrubbed playhead. */
  resyncParticleTimeline() {
    this.particleEffects.resync(this.currentTime)
  }

  play() {
    // Restart from the beginning when replaying a finished non-looping clip
    // (hold at end, or once that still sits at/past length before reset).
    if (!this.isRunning && this.length > 0 && this.animTime >= this.length) {
      this.seek(0)
    }
    if (this.animTime <= 1e-8 && this.delayPhase === null) {
      this.delayRemaining = this.evaluateDelay(this.animationData.start_delay)
      this.delayPhase = this.delayRemaining > 0 ? 'start' : null
    }
    this.isRunning = true
    this.pendingDelta = 0
  }
  pause() {
    if (this.isRunning) {
      this.animTime = this.clampTime(this.animTime)
    }
    this.isRunning = false
  }
  /** Stop runtime effects and reset event cursors while retaining the pose time. */
  stop() {
    this.pause()
    this.soundEffects.reset()
    this.particleEffects.reset()
    this.timelineEffects.reset()
  }
  /** Clear active runtime effects without changing event cursors. */
  clearActiveEffects() {
    this.particleEffects.clearActiveEffects()
  }
  seek(time: number) {
    this.clockCycle = 0
    this.animTime = this.elapsed = this.clampTime(time)
    this.delayRemaining = 0
    this.delayPhase = null
    const eventTime = this.currentTime
    this.soundEffects.seek(eventTime)
    this.particleEffects.seek(eventTime)
    this.timelineEffects.seek(eventTime)
    this.pendingDelta = 0
  }
  dispose() {
    this.particleEffects.dispose()
  }

  protected clampTime(time: number) {
    const length = this.length
    const clamped = Math.max(0, time)
    if (length > 0) return Math.min(clamped, length)
    return clamped
  }

  protected evaluateDelay(expression: string | undefined): number {
    if (!expression) return 0
    const value = Number(this.executeMolang(expression))
    return Number.isFinite(value) ? Math.max(0, value) : 0
  }

  get currentTime() {
    if (this.loops && this.length > 0) {
      const t = Math.max(0, this.animTime)
      if (t < this.length) return t
      // At/past length (e.g. seek to end): map exact multiples to `length`
      // so the last keyframe is still addressable.
      const wrapped = t % this.length
      return wrapped === 0 ? this.length : wrapped
    }
    return this.clampTime(this.animTime)
  }
  get shouldTick() {
    return this.isRunning
  }
  /** `animation_length`, or as Bedrock reads a clip without one, its last keyframe's time. */
  get length() {
    return (
      this.animationData.animation_length ?? (this.keyedLength ??= lastKeyTime(this.animationData))
    )
  }
  private keyedLength: number | undefined
  get loops() {
    return this.animationData.loop === true
  }
  get loop() {
    return this.loops
  }
  get holdOnLastFrame() {
    return this.animationData.loop === 'hold_on_last_frame'
  }
  get running() {
    return this.isRunning
  }
  setPlaybackSpeed(speed: number) {
    this.speed = Number.isFinite(speed) && speed > 0 ? speed : 1
  }
  get playbackSpeed() {
    return this.speed
  }
}

/** The latest keyframe time in a clip's channels and effect tracks, or 0. */
function lastKeyTime(clip: ISingleAnimation): number {
  let last = 0
  const keys = (track: unknown) => {
    if (!track || typeof track !== 'object' || Array.isArray(track)) return
    for (const key of Object.keys(track)) {
      const time = Number(key)
      if (Number.isFinite(time) && time > last) last = time
    }
  }
  const bones = clip.bones && typeof clip.bones === 'object' ? Object.values(clip.bones) : []
  for (const bone of bones)
    if (bone && typeof bone === 'object')
      for (const channel of ['position', 'rotation', 'scale'] as const)
        keys((bone as Record<string, unknown>)[channel])
  for (const name of ANIMATION_EVENT_TRACK_NAMES) keys(clip[name])
  return last
}
