import type { ISingleAnimation } from '../Schema/Animation'
import type { Model } from '../Model'
import { Animation } from './Animation'
import {
  EntityRuntime,
  type ClipScenario,
  type EnteredState,
  type EntityDefinition,
  type EntityScenario,
  type StateEffect
} from './entityRuntime'
import type { ParticleDocument } from '@salpland/particle-renderer/core'
import type { ParticleRuntime } from '@salpland/particle-renderer/three'

/** Treat multi-second gaps between preview frames as suspension, not a burst of missed effects. */
const SUSPENDED_FRAME_SECONDS = 3

type ParticleEffectInstance = ReturnType<ParticleRuntime['attachEffect']>

/** A controller state's particle: when it started and ended (entity time), and its seed. */
type StateParticleSpawn = {
  controller: string
  particle: StateEffect
  seed: number
  start: number
  end?: number
}

/** Host-owned audio; clip tokens let additive clips stop their own sounds. */
export type AnimationSoundPlayer = {
  play: (effect: string, clip: object) => void
  stop: (clip?: object) => void
  dispose: () => void
}

/** Whose effects: the editor clips' (timeline) or the entity's (Play). */
export type EffectLayer = 'editor' | 'entity'

/** The effect layers and scenario a viewer keeps across models (`Animator.takeEffects`). */
export type AnimatorEffects = {
  particleEffects: ReadonlyMap<string, ParticleDocument>
  particleRuntime?: ParticleRuntime
  entityParticleRuntime?: ParticleRuntime
  soundPlayer?: AnimationSoundPlayer
  entitySoundPlayer?: AnimationSoundPlayer
  clipScenario: ClipScenario | null
}

export type AnimationEventCallbacks = {
  onSound?: (effect: string) => void
  onParticle?: (effect: string) => void
  onTimeline?: (event: string) => void
}

export class Animator {
  public particleRuntime?: ParticleRuntime

  protected animations = new Map<string, Animation>()
  /**
   * Particle documents by short name, shared by the editor and entity layers.
   * The host owns them (`setParticleEffects`); runtimes come and go without them.
   */
  protected particleEffects: ReadonlyMap<string, ParticleDocument> = new Map()
  /** Selected clip for timeline / onion / keyframe UI. */
  protected selectedId: string | null = null
  /** What the editor clips' queries and variables read; null uses the preview's own. */
  protected clipScenario: ClipScenario | null = null
  /** The clip whose pose is shown on its own, outside the stack. */
  protected sampledId: string | null = null
  /**
   * Clips that contribute to the additive stack.
   * Each has its own local time; `Animation.running` controls whether it advances.
   */
  protected playingIds = new Set<string>()
  /** The last frame still shows a once clip that just left the stack. */
  private restorePose = false
  /**
   * The rest layer: the entity's own clips, which its runtime plays (a wolf's
   * setup pose, a blaze's circling rods, a walk cycle when the scenario
   * walks). They compose under every editor clip and are never listed,
   * selected or stacked; `restPose` records what they leave.
   */
  protected restLayer = new Map<string, Animation>()
  private readonly bindings: {
    animation: Animation
    slot: ReturnType<EntityRuntime['clipSlot']>
  }[] = []
  /** The entity's animation runtime: which rest clips play, at what weight. */
  protected entity: EntityRuntime | null = null
  /** Rest clips that change over time while they run, so playback needs frames. */
  protected restLayerAnimated = new Set<Animation>()
  protected clockSpeed = 1
  protected eventCallbacks: AnimationEventCallbacks = {}
  protected soundPlayer?: AnimationSoundPlayer
  /**
   * The entity layer's own runtime and player: the particles and sounds its
   * clips and controller states fire while the entity runs (Play), on the
   * entity's clock rather than the timeline's.
   */
  public entityParticleRuntime?: ParticleRuntime
  protected entitySoundPlayer?: AnimationSoundPlayer
  /** The particles each controller's current state started, by controller. */
  private stateParticles = new Map<
    string,
    {
      effect: string
      document: ParticleDocument
      instance: ParticleEffectInstance
      spawn: StateParticleSpawn
    }[]
  >()
  /**
   * Every state particle started over the trace window, on the entity's time,
   * so a rewind can start the ones running at an earlier moment again.
   */
  private stateSpawns: StateParticleSpawn[] = []
  private spawnSerial = 0
  /** Sound tokens by controller, so leaving the entity stops what its states played. */
  protected stateSoundTokens = new Map<string, object>()

  constructor(protected model: Model) {}

  setEventCallbacks(callbacks: AnimationEventCallbacks = {}) {
    this.eventCallbacks = callbacks
  }
  emitSound(effect: string, clip?: object) {
    this.eventCallbacks.onSound?.(effect)
    if (!clip) return
    if (this.isEntityClip(clip)) this.entitySoundPlayer?.play(effect, clip)
    else this.soundPlayer?.play(effect, clip)
  }
  /** Whether `clip` is one of the entity layer's, whose effects are the entity's. */
  protected isEntityClip(clip: object): boolean {
    return (clip as Partial<Animation>).entityLayer === true
  }
  /** The particle runtime a clip spawns into: the entity's for its own clips. */
  particleRuntimeFor(clip: object): ParticleRuntime | undefined {
    return this.isEntityClip(clip) ? this.entityParticleRuntime : this.particleRuntime
  }
  /** A particle document by short name; both layers read the same documents. */
  particleEffectFor(_clip: object, shortName: string): ParticleDocument | undefined {
    return this.particleEffects.get(shortName)
  }

  /** Read particle documents from `effects`, which the host keeps up to date. */
  setParticleEffects(effects: ReadonlyMap<string, ParticleDocument>) {
    this.particleEffects = effects
  }

  /**
   * Particles named `names` became available. The current controller states'
   * particles of those names start now, so a state entered before its effects
   * loaded still shows them.
   */
  particleEffectsLoaded(names: readonly string[]) {
    const loaded = new Set(names)
    for (const state of this.entity?.activeStates(loaded) ?? [])
      this.refreshStateParticles(state, loaded)
  }

  private refreshStateParticles(
    state: EnteredState,
    loaded: ReadonlySet<string> | ReadonlyMap<string, ParticleDocument>
  ) {
    const spawned = this.stateParticles.get(state.controller) ?? []
    // A particle the state already shows from this file starts once; one whose
    // name now finds another file (owners changed) restarts with it.
    const stale = new Set(
      spawned
        .filter(
          each =>
            loaded.has(each.effect) &&
            this.particleEffects.get(each.effect)?.path !== each.document.path
        )
        .map(each => each.effect)
    )
    if (stale.size) {
      for (const each of spawned)
        if (stale.has(each.effect)) {
          // A rewound instance may stand for a spawn that already ended.
          each.spawn.end ??= this.entityTime()
          this.entityParticleRuntime?.removeEffect(each.instance)
        }
      this.stateParticles.set(
        state.controller,
        spawned.filter(each => !stale.has(each.effect))
      )
    }
    const shown = new Set(this.stateParticles.get(state.controller)?.map(each => each.effect))
    const particles = state.particles.filter(
      particle => loaded.has(particle.effect) && !shown.has(particle.effect)
    )
    if (particles.length) this.spawnStateParticles(state.controller, particles)
  }

  /** Play the entity layer's sounds through `player`; the animator owns it from now. */
  setEntitySoundPlayer(player: AnimationSoundPlayer) {
    if (this.entitySoundPlayer === player) return
    this.clearEntitySoundPlayer()
    this.entitySoundPlayer = player
  }
  clearEntitySoundPlayer(expected?: AnimationSoundPlayer): boolean {
    if (expected && this.entitySoundPlayer !== expected) return false
    const player = this.entitySoundPlayer
    this.entitySoundPlayer = undefined
    this.stateSoundTokens.clear()
    player?.dispose()
    return player !== undefined
  }

  /** Spawn the entity layer's particles (its clips' and controller states') into `runtime`. */
  setupEntityParticleRuntime(runtime: ParticleRuntime) {
    if (this.entityParticleRuntime === runtime) return
    if (this.entityParticleRuntime) this.clearEntityParticleRuntime(this.entityParticleRuntime)
    this.entityParticleRuntime = runtime
  }
  /** Detach the entity layer's particle runtime. */
  clearEntityParticleRuntime(expected?: ParticleRuntime): boolean {
    if (expected && this.entityParticleRuntime !== expected) return false
    for (const animation of this.restLayer.values()) animation.clearActiveEffects()
    this.clearStateParticles()
    const runtime = this.entityParticleRuntime
    this.entityParticleRuntime = undefined
    runtime?.dispose()
    return runtime !== undefined
  }
  setSoundPlayer(player: AnimationSoundPlayer) {
    if (this.soundPlayer === player) return
    this.clearSoundPlayer()
    this.soundPlayer = player
  }
  clearSoundPlayer(expected?: AnimationSoundPlayer): boolean {
    if (expected && this.soundPlayer !== expected) return false
    const player = this.soundPlayer
    this.soundPlayer = undefined
    player?.dispose()
    return player !== undefined
  }
  emitParticle(effect: string) {
    this.eventCallbacks.onParticle?.(effect)
  }
  emitTimeline(event: string) {
    this.eventCallbacks.onTimeline?.(event)
  }

  setupDefaultBonePoses() {
    for (let bone of this.model.getBoneMap().values()) {
      bone.userData.defaultRotation = bone.rotation.toArray()
      bone.userData.defaultPosition = bone.position.toArray()
    }
  }

  /**
   * Hand the effect layers (documents, runtimes, players) over without
   * disposing them, so the viewer keeps its effects when it swaps models.
   * The emitters and voices this animator's clips started end.
   */
  takeEffects(): AnimatorEffects {
    for (const animation of this.animations.values()) animation.clearActiveEffects()
    for (const animation of this.restLayer.values()) animation.clearActiveEffects()
    this.clearStateParticles()
    this.soundPlayer?.stop()
    this.entitySoundPlayer?.stop()
    this.stateSoundTokens.clear()
    const effects: AnimatorEffects = {
      particleEffects: this.particleEffects,
      particleRuntime: this.particleRuntime,
      entityParticleRuntime: this.entityParticleRuntime,
      soundPlayer: this.soundPlayer,
      entitySoundPlayer: this.entitySoundPlayer,
      clipScenario: this.clipScenario
    }
    this.particleEffects = new Map()
    this.particleRuntime = undefined
    this.entityParticleRuntime = undefined
    this.soundPlayer = undefined
    this.entitySoundPlayer = undefined
    return effects
  }
  /** Take over another animator's effect layers (`takeEffects`). */
  restoreEffects(effects: AnimatorEffects) {
    this.particleEffects = effects.particleEffects
    this.setClipScenario(effects.clipScenario)
    if (effects.particleRuntime) this.setupParticleRuntime(effects.particleRuntime)
    if (effects.entityParticleRuntime)
      this.setupEntityParticleRuntime(effects.entityParticleRuntime)
    if (effects.soundPlayer) this.setSoundPlayer(effects.soundPlayer)
    if (effects.entitySoundPlayer) this.setEntitySoundPlayer(effects.entitySoundPlayer)
  }

  dispose() {
    this.clearRestLayer()
    this.clearAnimations()
    this.clearSoundPlayer()
    this.clearParticleRuntime()
    this.clearEntitySoundPlayer()
    this.clearEntityParticleRuntime()
    for (let bone of this.model.getBoneMap().values()) {
      delete bone.userData.defaultRotation
      delete bone.userData.defaultPosition
    }
  }
  disposeAnimations() {
    this.animations.forEach(anim => anim.dispose())
  }

  setupParticleRuntime(runtime: ParticleRuntime) {
    if (this.particleRuntime && this.particleRuntime !== runtime) {
      this.clearParticleRuntime(this.particleRuntime)
    }
    this.particleRuntime = runtime
  }

  /**
   * Detach a particle scene and the emitters its clips started.
   * Passing a scene makes asynchronous reload cleanup safe: an old request cannot
   * tear down a newer scene that has already been installed.
   */
  clearParticleRuntime(expected?: ParticleRuntime): boolean {
    if (expected && this.particleRuntime !== expected) return false
    for (const animation of this.animations.values()) {
      animation.clearActiveEffects()
    }
    const runtime = this.particleRuntime
    this.particleRuntime = undefined
    runtime?.dispose()
    return runtime !== undefined
  }
  addAnimation(id: string, animationData: ISingleAnimation) {
    this.upsertAnimation(id, animationData)
  }
  upsertAnimation(id: string, animationData: ISingleAnimation) {
    const previous = this.animations.get(id)
    const wasRunning = previous?.running ?? false
    const previousTime = previous?.currentTime ?? 0
    if (previous) this.soundPlayer?.stop(previous)
    previous?.dispose()
    const animation = new Animation(this, animationData)
    if (this.clipScenario) animation.setScenario(this.clipScenario)
    animation.setPlaybackSpeed(this.clockSpeed)
    animation.seek(previousTime)
    if (wasRunning) animation.play()
    this.animations.set(id, animation)
  }
  removeAnimation(id: string): boolean {
    const animation = this.animations.get(id)
    if (!animation) return false
    this.soundPlayer?.stop(animation)
    animation.dispose()
    this.animations.delete(id)
    this.playingIds.delete(id)
    if (this.selectedId === id) this.selectedId = this.listAnimationIds()[0] ?? null
    this.sampleStack()
    return true
  }
  renameAnimation(from: string, to: string): boolean {
    if (from === to) return this.animations.has(from)
    const animation = this.animations.get(from)
    if (!animation || this.animations.has(to)) return false
    const renamed = new Map<string, Animation>()
    for (const [id, value] of this.animations) renamed.set(id === from ? to : id, value)
    this.animations = renamed
    if (this.playingIds.delete(from)) this.playingIds.add(to)
    if (this.selectedId === from) this.selectedId = to
    return true
  }
  getParticleEffect(shortName: string) {
    return this.particleEffects.get(shortName)
  }

  /**
   * Start (or restart) one clip without stopping others.
   * Pass `{ exclusive: true }` for single-clip preview tabs.
   */
  play(id: string, options?: { exclusive?: boolean }): boolean {
    const animation = this.animations.get(id)
    if (!animation) return false
    if (options?.exclusive) {
      this.stopAll()
    }
    this.selectedId = id
    this.playingIds.add(id)
    animation.play()
    this.sampleStack()
    return true
  }

  /**
   * Include/exclude a clip in the additive stack.
   * Turning on starts that clip; turning off stops and removes it.
   */
  setClipPlaying(id: string, playing: boolean): boolean {
    const animation = this.animations.get(id)
    if (!animation) return false
    if (playing) {
      this.playingIds.add(id)
      animation.play()
    } else {
      return this.stop(id)
    }
    this.sampleStack()
    return true
  }

  isClipPlaying(id: string): boolean {
    return this.playingIds.has(id)
  }

  /** Clips currently in the stack (running or frozen mid-pose). */
  getPlayingAnimationIds(): string[] {
    return this.listAnimationIds().filter(id => this.playingIds.has(id))
  }

  select(id: string | null): boolean {
    if (id == null) {
      this.selectedId = null
      return true
    }
    if (!this.animations.has(id)) return false
    this.selectedId = id
    return true
  }

  /**
   * Run an entity under the editor's clips: its runtime decides which of
   * `clips` play and how strongly, every frame, under `scenario`'s queries
   * (none: a still entity, every query 0). Null clears it.
   */
  setEntity(
    entity: { definition: EntityDefinition | null; clips: Record<string, ISingleAnimation> } | null,
    scenario: EntityScenario = {}
  ) {
    this.clearRestLayer()
    this.model.resetPoseHistory?.()
    if (!entity?.definition) {
      this.resamplePreviewPose()
      return
    }
    const runtime = new EntityRuntime(
      entity.definition,
      scenario,
      id => {
        const animation = this.restLayer.get(id)
        return animation && { finished: () => animation.playedThrough }
      },
      this.model.history !== 'off'
    )
    this.entity = runtime
    for (const [id, data] of Object.entries(entity.clips)) {
      try {
        const animation = new Animation(this, data)
        animation.useEntityScope(runtime.query, runtime.variables)
        animation.entityLayer = true
        animation.setPlaybackSpeed(this.clockSpeed)
        this.restLayer.set(id, animation)
        this.bindings.push({ animation, slot: runtime.clipSlot(id) })
        if (animation.length > 0 || readsQueries(data) || firesEffects(data))
          this.restLayerAnimated.add(animation)
      } catch {
        // A clip the preview cannot evaluate leaves its bones at rest.
      }
    }
    // Settle at rest: a controller takes one transition per frame, so a few
    // frames without time reach the state the entity rests in.
    let states = ''
    for (let frame = 0; frame < 8; frame++) {
      runtime.tick(0)
      this.applyEntity(runtime, undefined)
      const next = JSON.stringify(runtime.states)
      if (next === states) break
      states = next
    }
    this.resamplePreviewPose()
  }

  /** Change the queries and held variables the entity runs under (walking, hurt, a variant). */
  setEntityScenario(scenario: EntityScenario, variables?: Readonly<Record<string, number>>) {
    this.entity?.setScenario(scenario, variables)
  }

  /**
   * Evaluate the editor's clips under `scenario`, now and as clips are added,
   * and show the current pose again. A model in its bind pose stays in it.
   */
  setClipScenario(scenario: ClipScenario | null) {
    if (scenario === this.clipScenario) return
    this.clipScenario = scenario
    for (const animation of this.animations.values()) animation.setScenario(scenario)
    if (this.playingIds.size > 0) this.sampleStack()
    else if (this.sampledId) this.sample(this.sampledId)
  }

  /**
   * Run the entity alone for `seconds`, silently and without drawing between:
   * controllers finish their transitions and crossfades, and clips reach what
   * they show. The editor's clips stay where they are.
   */
  runEntity(seconds: number) {
    const entity = this.entity
    if (!entity) return
    const soundPlayer = this.entitySoundPlayer
    this.entitySoundPlayer = undefined
    try {
      const step = 1 / 20
      for (let frame = Math.round(seconds / step); frame > 0; frame--) {
        // Clips scale their time by the clock speed; the entity's time does not.
        entity.tick(step)
        this.applyEntity(entity, step / this.clockSpeed)
      }
      entity.discardEntries()
    } finally {
      this.entitySoundPlayer = soundPlayer
    }
    // Only clips in the stack join in, as when ticking: not one merely selected.
    this.sampleStack()
  }

  /** The entity's runtime, for inspection (controller states, variables). */
  getEntityRuntime(): EntityRuntime | null {
    return this.entity
  }

  /**
   * Bring the rest clips to the runtime's requests: start, restart and weight
   * those it wants, and leave the rest out. Advances them by `deltaSeconds`
   * when given, else samples them where they are.
   */
  private applyEntity(runtime: EntityRuntime, deltaSeconds: number | undefined, restart = true) {
    for (const { animation, slot } of this.bindings) {
      const request = runtime.activeRequest(slot)
      if (!request) {
        // Left out: when it is wanted again, it plays from the start.
        if (animation.running || animation.finished || animation.currentTime > 0) animation.rewind()
        continue
      }
      if (restart && request.restart) animation.restart()
      else if (!animation.running && !animation.finished) animation.play()
      // A finished once clip stops contributing; a held one keeps its pose.
      if (animation.finished && !animation.holdOnLastFrame) continue
      animation.entityWeight = request.weight
      if (deltaSeconds !== undefined && animation.running)
        animation.tick({ deltaSeconds, silent: deltaSeconds > SUSPENDED_FRAME_SECONDS })
      else animation.tick({ sampleOnly: true })
    }
  }

  /** Ids of the rest layer's clips, for diagnostics and tests. */
  getRestLayerIds(): string[] {
    return [...this.restLayer.keys()]
  }

  /** A rest layer clip, for diagnostics and tests. */
  getRestAnimation(id: string): Animation | undefined {
    return this.restLayer.get(id)
  }

  protected clearRestLayer() {
    this.entity = null
    this.clearStateParticles()
    for (const token of this.stateSoundTokens.values()) this.entitySoundPlayer?.stop(token)
    this.stateSoundTokens.clear()
    for (const animation of this.restLayer.values()) {
      this.entitySoundPlayer?.stop(animation)
      animation.dispose()
    }
    this.restLayer.clear()
    this.bindings.length = 0
    this.restLayerAnimated.clear()
  }

  setClockSpeed(speed: number) {
    this.clockSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1
    for (const animation of this.restLayer.values()) animation.setPlaybackSpeed(this.clockSpeed)
    for (const animation of this.animations.values()) {
      animation.setPlaybackSpeed(this.clockSpeed)
    }
  }

  getClockSpeed(): number {
    return this.clockSpeed
  }

  /** Pause one clip (keeps it in the stack frozen), or the selected clip when omitted. */
  pause(id?: string): boolean {
    const target = id ?? this.selectedId
    if (!target) return false
    const animation = this.animations.get(target)
    if (!animation) return false
    this.soundPlayer?.stop(animation)
    animation.pause()
    this.sampleStack()
    return true
  }

  /** Pause every stacked clip without removing their frozen poses from the stack. */
  pauseAll() {
    this.soundPlayer?.stop()
    for (const id of this.playingIds) {
      this.animations.get(id)?.pause()
    }
    this.sampleStack()
  }

  /** Stop one clip, or every clip when no id is supplied, and reset final-stack time. */
  stop(id?: string): boolean {
    if (id == null) {
      const hadPlayingAnimations = this.playingIds.size > 0
      const stoppedIds = [...this.playingIds]
      this.stopAll()
      if (hadPlayingAnimations) {
        for (const stoppedId of stoppedIds) {
          this.animations.get(stoppedId)?.seek(0)
        }
      }
      this.sampleStack()
      return hadPlayingAnimations
    }
    return this.stopClip(id)
  }

  /** Stop one clip and reset its time only when it was the final stack member. */
  protected stopClip(id: string): boolean {
    const animation = this.animations.get(id)
    if (!animation) return false
    this.soundPlayer?.stop(animation)
    animation.stop()
    this.playingIds.delete(id)
    if (this.playingIds.size === 0) animation.seek(0)
    this.sampleStack()
    return true
  }

  /** Stop every clip and clear all active event resources. */
  stopAll() {
    this.soundPlayer?.stop()
    for (const animation of this.animations.values()) {
      animation.stop()
    }
    this.playingIds.clear()
  }

  /**
   * Seek one clip's local playhead and resample the full stack.
   * Other clips keep their own times.
   */
  seek(id: string, time: number): boolean {
    const animation = this.animations.get(id)
    if (!animation) return false
    this.soundPlayer?.stop(animation)
    animation.seek(time)
    this.selectedId = id
    // A timeline seek is also the preview operation for a clip that has not
    // been added to the playback stack. Sample that clip directly so dragging
    // the playhead updates the model pose even while playback is stopped.
    if (this.playingIds.has(id)) this.sampleStack()
    else this.sample(id)
    // Rebuild after sampling so locator-bound emitters see the final stacked
    // model transforms rather than the pose from before the seek.
    animation.resyncParticleTimeline()
    return true
  }

  getAnimation(id: string) {
    return this.animations.get(id)
  }
  consumeRecentEvents(): { sounds: string[]; particles: string[]; timeline: string[] } {
    const sounds: string[] = []
    const particles: string[] = []
    const timeline: string[] = []
    for (const animation of [...this.animations.values(), ...this.restLayer.values()]) {
      for (const event of animation.consumeRecentSounds()) sounds.push(event)
      for (const event of animation.consumeRecentParticles()) particles.push(event)
      for (const event of animation.consumeRecentTimeline()) timeline.push(event)
    }
    return { sounds, particles, timeline }
  }
  listAnimationIds() {
    return [...this.animations.keys()]
  }
  getActiveAnimationId(): string | null {
    if (this.selectedId && this.animations.has(this.selectedId)) {
      return this.selectedId
    }
    const playing = this.getPlayingAnimationIds()
    if (playing[0]) return playing[0]
    return this.listAnimationIds()[0] ?? null
  }
  /**
   * Drop every editor clip. Their sounds and particles end, while the sound
   * player and particle runtime stay for the clips loaded next.
   */
  clearAnimations() {
    this.soundPlayer?.stop()
    this.disposeAnimations()
    this.animations.clear()
    this.selectedId = null
    this.playingIds.clear()
  }

  /** Reset bones to rest, then apply one clip (onion skin). */
  sample(id: string) {
    const animation = this.animations.get(id)
    if (!animation) return
    this.sampledId = id
    this.resetBonesToRest()
    animation.tick({ sampleOnly: true })
    this.model.updateLocatorScaleCompensation?.()
  }

  /** Reset bones, then additively apply every stacked clip at its own time. */
  sampleStack() {
    this.sampledId = null
    this.resetBonesToRest()
    for (const id of this.animations.keys()) {
      if (!this.playingIds.has(id)) continue
      const animation = this.animations.get(id)
      if (!animation) continue
      animation.tick({ sampleOnly: true })
    }
    this.model.updateLocatorScaleCompensation?.()
  }

  /** Reapply whichever paused/playing preview pose was visible before a geometry rebuild. */
  resamplePreviewPose() {
    if (this.playingIds.size > 0) {
      this.sampleStack()
      return
    }
    const selected = this.getActiveAnimationId()
    if (selected) this.sample(selected)
    else this.resetToBindPose()
  }

  tick(deltaSeconds?: number) {
    this.resetBonesToRest(deltaSeconds)
    for (const id of this.animations.keys()) {
      if (!this.playingIds.has(id)) continue
      const animation = this.animations.get(id)
      if (!animation) continue
      if (animation.running) {
        animation.tick({ deltaSeconds, silent: (deltaSeconds ?? 0) > SUSPENDED_FRAME_SECONDS })
        // Once clips drop out of the stack when finished; hold stays frozen at end.
        if (!animation.running && !animation.loops && !animation.holdOnLastFrame) {
          this.playingIds.delete(id)
          this.restorePose = true
        }
      } else {
        animation.tick({ sampleOnly: true })
      }
    }
    this.model.updateLocatorScaleCompensation?.()
    // Particle emitters must see the final locator matrices after every clip
    // in the additive stack has applied its bone transforms.
    for (const animation of this.animations.values()) animation.flushParticleEffects()
    for (const id of this.playingIds) {
      this.animations.get(id)?.advanceParticleTimeline()
    }
    // The entity's clips fire their particles like editor clips do, into its runtime.
    for (const animation of this.restLayer.values()) {
      animation.flushParticleEffects()
      if (animation.running) animation.advanceParticleTimeline()
    }
    if (this.entity) for (const state of this.entity.takeEnteredStates()) this.enterState(state)
  }

  /**
   * A controller state was entered: the last state's particles end, and the
   * new one's particles spawn and sounds play.
   */
  protected enterState(state: EnteredState) {
    if (state.refreshParticles) return this.refreshStateParticles(state, this.particleEffects)
    this.clearStateParticles(state.controller)
    this.spawnStateParticles(state.controller, state.particles)
    let token = this.stateSoundTokens.get(state.controller)
    if (!token) this.stateSoundTokens.set(state.controller, (token = {}))
    for (const sound of state.sounds) {
      this.eventCallbacks.onSound?.(sound.effect)
      this.entitySoundPlayer?.play(sound.effect, token)
    }
  }

  protected spawnStateParticles(controller: string, particles: readonly StateEffect[]) {
    const start = this.entityTime()
    for (const particle of particles) {
      this.eventCallbacks.onParticle?.(particle.effect)
      const spawn: StateParticleSpawn = {
        controller,
        particle,
        // Fixed per start, so a rewind shows the same particles the run did.
        seed: (Math.imul(++this.spawnSerial, 0x9e3779b1) ^ 0x5bd1e995) >>> 0,
        start
      }
      if (this.attachStateParticle(spawn)) this.recordSpawn(spawn)
    }
  }

  /**
   * Attach a state particle to the entity; with `age` it starts already that
   * old (a rewind), else from its first moment. False when it cannot start.
   */
  private attachStateParticle(spawn: StateParticleSpawn, age?: number): boolean {
    const runtime = this.entityParticleRuntime
    const { particle, controller } = spawn
    const document = this.particleEffects.get(particle.effect)
    if (!runtime || !document) return false
    const bound = particle.bind_to_actor !== false
    const locator = bound && particle.locator ? this.model.getLocator(particle.locator) : undefined
    try {
      const instance = runtime.attachEffect(
        {
          path: document.path,
          attachment: bound
            ? { transform: locator ?? this.model.getGroup(), mode: locator ? 'locator' : 'actor' }
            : undefined,
          seed: spawn.seed,
          autoStart: age === undefined
        },
        document
      )
      if (age !== undefined) {
        void instance.play()
        runtime.advanceEffectTo(instance, age)
        if (instance.finished) runtime.removeEffect(instance)
      }
      const spawned = this.stateParticles.get(controller) ?? []
      spawned.push({ effect: particle.effect, document, instance, spawn })
      this.stateParticles.set(controller, spawned)
      return true
    } catch {
      // A particle the runtime cannot load leaves the state without it.
      return false
    }
  }

  private recordSpawn(spawn: StateParticleSpawn) {
    if (this.model.history === 'off') return
    this.stateSpawns.push(spawn)
    // What ended before the trace's first frame can no longer be rewound to.
    const first = this.entity?.trace[0]?.time ?? 0
    this.stateSpawns = this.stateSpawns.filter(each => each.end === undefined || each.end >= first)
  }

  /** The simulation clock also advances in previews that omit the trace. */
  private entityTime(): number {
    return this.entity?.time ?? 0
  }

  /**
   * Show the entity's state particles as they were at `time` of its trace (its
   * time), or as they are now with null, after a rewind lets go: each one
   * running then starts again with its own seed, as old as it was.
   */
  rewindEntityParticles(time: number | null) {
    const runtime = this.entityParticleRuntime
    if (!runtime) return
    const first = this.entity?.trace[0]?.time ?? 0
    const at = Math.max(time ?? this.entityTime(), first)
    for (const spawned of this.stateParticles.values())
      for (const { instance } of spawned) runtime.removeEffect(instance)
    this.stateParticles.clear()
    for (const spawn of this.stateSpawns) {
      if (spawn.start > at || (spawn.end !== undefined && spawn.end <= at)) continue
      this.attachStateParticle(spawn, at - spawn.start)
    }
  }

  /** Remove the particles a controller's states started, or every controller's. */
  protected clearStateParticles(controller?: string) {
    const runtime = this.entityParticleRuntime
    const now = this.entityTime()
    for (const [id, spawned] of this.stateParticles) {
      if (controller !== undefined && id !== controller) continue
      for (const { instance, spawn } of spawned) {
        runtime?.removeEffect(instance)
        spawn.end ??= now
      }
      this.stateParticles.delete(id)
    }
    if (controller === undefined) this.stateSpawns = []
  }

  /**
   * Put every bone in its bind pose, then apply the rest layer (advancing it
   * by `deltaSeconds` during playback) and record that pose as `restPose`:
   * editor clips compose on it, and pose capture measures from it.
   */
  protected resetBonesToRest(deltaSeconds?: number) {
    this.restorePose = false
    const bones = this.model.getBoneMap()
    for (let bone of bones.values()) {
      bone.rotation.set(...(bone.userData.defaultRotation as [number, number, number]))
      bone.position.set(...(bone.userData.defaultPosition as [number, number, number]))
      bone.scale.set(1, 1, 1)
    }
    if (this.entity) {
      if (deltaSeconds !== undefined) this.entity.tick(deltaSeconds * this.clockSpeed)
      this.applyEntity(this.entity, deltaSeconds, deltaSeconds !== undefined)
    }
    for (const bone of bones.values()) {
      if (!this.bindings.length) {
        bone.userData.restPose = undefined
        continue
      }
      const pose: BoneRestPose = (bone.userData.restPose ??= {
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1]
      })
      pose.position[0] = bone.position.x
      pose.position[1] = bone.position.y
      pose.position[2] = bone.position.z
      pose.rotation[0] = bone.rotation.x
      pose.rotation[1] = bone.rotation.y
      pose.rotation[2] = bone.rotation.z
      pose.scale[0] = bone.scale.x
      pose.scale[1] = bone.scale.y
      pose.scale[2] = bone.scale.z
    }
  }

  /** The pose without editor clips: the bind pose under the rest layer. */
  resetToBindPose() {
    this.sampledId = null
    this.soundPlayer?.stop()
    for (const animation of this.animations.values()) {
      animation.clearActiveEffects()
    }
    this.resetBonesToRest()
    this.model.updateLocatorScaleCompensation?.()
  }

  get shouldTick() {
    if (this.restorePose) return true
    // A finite rest clip stops once it ends, and its last pose holds without frames.
    for (const animation of this.restLayerAnimated) if (animation.running) return true
    if (this.entity?.needsFrames) return true
    for (const id of this.playingIds) {
      if (this.animations.get(id)?.running) return true
    }
    return false
  }

  getModel() {
    return this.model
  }
}

/** The pose a bone rests in, as `Animator` records it on `userData.restPose`. */
export type BoneRestPose = {
  position: [number, number, number]
  rotation: [number, number, number]
  scale: [number, number, number]
}

/**
 * Whether a clip without length still changes while it plays: its Molang
 * reads queries (`query.life_time`) or randomness. A constant setup pose
 * such as `90 - this` needs no frames.
 */
function readsQueries(clip: ISingleAnimation): boolean {
  const expressions = JSON.stringify([clip.bones, clip.blend_weight])
  return /\b(?:q|query)\.\w|math\.(?:random|die_roll)/i.test(expressions)
}

/** Whether a clip fires particles or sounds, which need frames to spawn and play. */
function firesEffects(clip: ISingleAnimation): boolean {
  const keyed = (track: unknown) =>
    !!track && typeof track === 'object' && Object.keys(track).length > 0
  return keyed(clip.particle_effects) || keyed(clip.sound_effects)
}
