import type { MolangEnvironment, MolangValue } from '@salplabs/molang'
import type { AssetChange, AssetSource } from '@salplabs/asset-source'
import type {
  WorldTransform,
  Quaternion,
  Vector2,
  Vector3,
  Vector4
} from '@salplabs/pyrosome/spatial'

// Raw coordinates use Bedrock model/world space: +X east, +Y up, +Z south.
// Billboard streams use the same 16-model-units-per-block scale as models.

export type Vec2 = [number, number]
export type Vec3 = [number, number, number]
export type Vec4 = [number, number, number, number]

export type TextureSource =
  | string
  | Uint8Array
  | { image: unknown }
  | {
      url?: string
      bytes?: Uint8Array
      mime?: string
      /** Concrete project path used to resolve this source. */
      resolvedPath?: string
      /** Decoded RGBA pixels for formats the browser cannot load directly (such as TGA). */
      imageData?: {
        data: Uint8Array
        width: number
        height: number
      }
      /** Optional browser-side decode gate supplied by the IDE asset pipeline. */
      ready?: Promise<void>
      /** Release an object URL owned by the source resolver. Safe to call repeatedly. */
      release?: () => void
    }

export type ParticleDocument = {
  path?: string
  source: Record<string, unknown>
  /** Optional resolved source dependencies used for transitive hot reloads. */
  dependencies?: string[]
}

export type ParticleAssetResolver = AssetSource & {
  resolveParticle?: (
    identifier: string,
    sourcePath?: string
  ) => Promise<ParticleDocument | null> | ParticleDocument | null
  resolveTexture?: (
    reference: string,
    sourcePath?: string
  ) => Promise<TextureSource | null> | TextureSource | null
}

/** Query inputs are borrowed for the synchronous call. Copy any coordinates you retain. */
export type ParticleWorldQuery = {
  isSolid?: (position: Vec3) => boolean
  /** Optional block identifier lookup for the block-expiration components. */
  getBlock?: (position: Vec3) => string | undefined
  /** Optional normalized local light value for particle_appearance_lighting. */
  getLight?: (position: Vec3) => number
  /**
   * Resolve a swept particle movement against the world. Positions and the
   * radius are in Bedrock blocks. The returned normal points out of the
   * contacted surface and the position is the non-penetrating contact point.
   */
  resolveCollision?: (from: Vec3, to: Vec3, radius: number) => ParticleCollisionHit | null
}

export type ParticleCollisionHit = {
  position: Vec3
  normal: Vec3
}

export type ParticleDiagnostic = {
  severity: 'info' | 'warning' | 'error'
  code: string
  message: string
  path?: string
  component?: string
  details?: Record<string, string | number | boolean | undefined>
}

export type ParticleTextureStatus = {
  state: 'fallback' | 'loading' | 'ready' | 'error'
  reference?: string
  sourcePath?: string
  resolvedPath?: string
  /** True when no source file could be resolved; false means decoding failed. */
  missing?: boolean
  width?: number
  height?: number
  reason?: string
}

export type ParticleProfileSample = {
  effectPath?: string
  spawnMs: number
  /** Coarse timing for expression-adjacent simulation phases. */
  expressionPhaseMs: number
  simulationMs: number
  batchMs: number
  textureMs?: number
  activeParticles: number
  spawnedParticles?: number
  arenaCapacity?: number
  arenaGrowths?: number
  arenaPoolMisses?: number
  molangEvaluations?: number
  staticMolangEvaluations?: number
  dynamicMolangEvaluations?: number
  variableScopeCopies?: number
  renderPreparationMs?: number
}

/** Borrow the numeric bounds of each active slot without constructing inspection views. */
export type ParticleBoundsVisitor = (
  id: number,
  x: number,
  y: number,
  z: number,
  radius: number
) => void

/** Stable view of a live particle. Spatial values use rendered model units. */
export type ParticleInspection = {
  /** Birth order since the last restart. A seeded replay gives the same particle the same id. */
  readonly id: number
  /** Absolute effect time at birth, in seconds. */
  readonly bornAt: number
  readonly worldPosition: Vector3
  readonly localPosition: Vector3
  readonly worldVelocity: Vector3
  readonly localVelocity: Vector3
  readonly worldQuaternion: Quaternion
  readonly size: Vector2
  readonly color: Vector4
  readonly lifetime: number
  readonly age: number
  readonly uvX: number
  readonly uvY: number
  readonly uvWidth: number
  readonly uvHeight: number
  readonly variables: Record<string, MolangValue>
}

export type ParticleBounds = {
  min: Vec3
  max: Vec3
}

export type ParticleAttachment = {
  /** Object whose current transform represents the emitter in model units. */
  transform?: WorldTransform
  /** Coordinate basis used by particle-local offsets for model attachments. */
  mode?: 'actor' | 'locator'
  /** Entity/model bounds in Bedrock units for entity_aabb shapes. */
  bounds?: ParticleBounds
  /** Emitter velocity in Bedrock units per second. */
  velocity?: Vec3
}

/**
 * Stands in for the game code that feeds an `emitter_rate_manual` effect.
 * Part of the simulation, so seeks and replays spawn the same particles.
 */
export type ParticlePreviewSpawner = {
  /** Particles per spawn; the effect's own maximum when left out. */
  count?: number
  /** Seconds between spawns; without it, spawn again once every particle is gone. */
  interval?: number
}

export type ParticleEventPosition = Vec3

/** Opaque simulation clock owned by a host such as an animation clip. */
export type ParticleClock = {
  readonly id: symbol
}

/** A particle definition requested by a Bedrock emitter/particle event. */
export type ParticleEffectEvent = {
  name: string
  effect: string
  type?: string
  attachment?: ParticleAttachment
  /** World-space Bedrock position of the particle which emitted the event. */
  position?: ParticleEventPosition
  /** Bedrock velocity inherited by particle_with_velocity effects. */
  velocity?: Vec3
  /** Expression evaluated once when the child effect starts. */
  preEffectExpression?: string
  sourcePath?: string
  /** Internal clock context for effects emitted by a clocked parent. */
  clock?: ParticleClock
  /** Absolute position on the owning clock where this event was emitted. */
  clockTime?: number
  /** Local source-effect time where this event was emitted. Used by replay. */
  sourceTime?: number
  /** Internal parent instance used to clean up nested effects. */
  sourceInstance?: object
  /** Seed for the child effect, drawn from the parent's seeded source. */
  seed?: number
}

export type ParticleEffectEventHandler = (event: ParticleEffectEvent) => void

export type ParticleSoundEvent = {
  name: string
  sound: string
  position?: ParticleEventPosition
  volume?: number
  pitch?: number
  sourcePath?: string
  sourceInstance?: object
}

export type ParticleSoundEventHandler = (event: ParticleSoundEvent) => void

export type ParticleSourceUpdate = AssetChange & { kind: 'particle' }
export type TextureSourceUpdate = AssetChange & { kind: 'texture'; content?: TextureSource }

export type ParticleUpdateResult = {
  affectedPaths: string[]
  diagnostics: ParticleDiagnostic[]
  resynchronized: boolean
}

export type TextureUpdateResult = {
  affectedPaths: string[]
  diagnostics: ParticleDiagnostic[]
}

export type ParticleRuntimeOptions = {
  assets?: ParticleAssetResolver
  molang?: MolangEnvironment
  seed?: number
  fixedStep?: number
  maxSubSteps?: number
  maxParticles?: number
  world?: ParticleWorldQuery
  /** Optional handler for child effects emitted by particle lifetime events. */
  onEffectEvent?: ParticleEffectEventHandler
  /** Optional handler for Bedrock sound_effect particle events. */
  onSoundEvent?: ParticleSoundEventHandler
  /** Internal runtime hook for Bedrock's effect_particle_count query. */
  effectParticleCount?: () => number
  /** Optional phase timings; omitted entirely from the hot path when unset. */
  onProfile?: (sample: ParticleProfileSample) => void
}

export type ParticleAttachmentOptions = {
  path?: string
  attachment?: ParticleAttachment
  playback?: 'once' | 'looping'
  /** World-space Bedrock offset used by particle/emitter lifetime effects. */
  eventPosition?: Vec3
  /** A particle event emits once on startup, including when replaying an edit. */
  emitOne?: { velocity?: Vec3 }
  /** Optional host-owned simulation clock. */
  clock?: ParticleClock
  /** Absolute clock position at which this instance was created. */
  clockStart?: number
  /** Preview only: spawn particles for a manual emitter. */
  previewSpawner?: ParticlePreviewSpawner
  /**
   * Called with the absolute effect time before every simulated step. Moving
   * the attachment or answering queries from it repeats on replays and seeks.
   */
  beforeStep?: (elapsedSeconds: number) => void
  /** Expression evaluated on this emitter once, before its first update. */
  preEffectExpression?: string
  autoStart?: boolean
  /** Keep a completed root instance available for interactive replay. */
  retainOnCompletion?: boolean
  /**
   * Seed for this instance's `math.random` and emitter randoms. Defaults to
   * the runtime seed for the first root and a distinct derived seed after it.
   */
  seed?: number
}

export type ParticleEffectInstanceOptions = ParticleAttachmentOptions

export type ParticleEffectInstance = {
  hidden: boolean
  readonly visible: boolean
  readonly billboardBatch: import('./particleRendering').RendererBundle | null
  readonly path?: string
  readonly clock?: ParticleClock
  readonly clockStart?: number
  readonly diagnostics: ParticleDiagnostic[]
  readonly textureStatus: ParticleTextureStatus
  readonly definition: import('./config').ParticleConfig
  readonly timeSeconds: number
  readonly active: boolean
  /** True after a non-looping effect has finished and all particles expired. */
  readonly finished: boolean
  readonly activeParticleCount: number
  readonly particles: readonly ParticleInspection[]
  visitParticleBounds(visit: ParticleBoundsVisitor): void
  inspectParticle(id: number): ParticleInspection | undefined
  play(): Promise<void>
  /** Manually emits particles from an emitter_rate_manual definition. */
  emit(count?: number, velocity?: Vec3): void
  pause(): void
  reset(): Promise<void>
  seek(timeSeconds: number): Promise<void>
  dispose(): void
}
