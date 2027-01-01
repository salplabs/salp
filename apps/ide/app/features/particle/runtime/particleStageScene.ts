import type { ParticlePreviewMovement, ParticlePreviewSettings } from '@salplabs/editor-particle'
import {
  BEDROCK_MODEL_UNITS_PER_BLOCK,
  type ParticleConfig,
  type Vec3
} from '@salplabs/particle-renderer/core'
import type {
  ParticleEffectInstanceOptions,
  ParticleFiring,
  ParticleRuntimeOptions
} from '@salplabs/particle-renderer'
import type { Matrix4, Object3D } from '@salplabs/scene'
import {
  SCENARIO_PRESETS,
  queryValue,
  scenarioFor,
  type ScenarioValues
} from '~/workbench/studio/scenario'

/** The simulation's step; what moves with the effect advances by it too. */
export const PARTICLE_STAGE_STEP = 1 / 60

/** Blocks from the origin the moving emitter keeps, so its trail stays on stage. */
const MOVEMENT_RADIUS = 1.5

/** Blocks per second, the same as Model Studio's presets. */
export function particleMovementSpeed(movement: ParticlePreviewMovement): number {
  return SCENARIO_PRESETS.find(preset => preset.id === movement)?.values.ground_speed ?? 0
}

/** What the movement preset answers for queries the user did not set. */
export function particleQueryValue(settings: ParticlePreviewSettings, name: string): number {
  return queryValue(stageValues(settings), name)
}

/** The movement's values, with what the user set over them. */
function stageValues(settings: ParticlePreviewSettings): ScenarioValues {
  const preset = SCENARIO_PRESETS.find(entry => entry.id === settings.movement)?.values
  return { ...preset, ...settings.queries }
}

/** What the effect, and the entity it is tested on, read from the game at `now`. */
export function particleStageScenario(settings: ParticlePreviewSettings, now: () => number) {
  return scenarioFor(stageValues(settings), now, settings.tracks)
}

/** Stand `object` where the entity is at `seconds`, facing where it goes. Its matrices follow when read. */
export function placeParticleActor(
  settings: ParticlePreviewSettings,
  seconds: number,
  object: Object3D
) {
  const speed = particleMovementSpeed(settings.movement)
  const angle = (seconds * speed) / MOVEMENT_RADIUS
  const radius = speed ? MOVEMENT_RADIUS * BEDROCK_MODEL_UNITS_PER_BLOCK : 0
  object.position.set(Math.cos(angle) * radius, 0, Math.sin(angle) * radius)
  // Entities face −Z.
  object.rotation.y = speed ? Math.PI - angle : 0
}

/** Where a locator is on an entity over time, the same whenever it is asked. */
export type LocatorTrack = { poseAt(seconds: number): Matrix4 }

/** One start of a linked effect, in seconds since the file's own effect began. */
export type FiredEffect = { start: number; event: ParticleFiring['event'] }

/**
 * One run of the effect under the test situation. The stage and its traces
 * each start their own, and compute the same particles.
 */
export function createParticleStageRun(
  settings: ParticlePreviewSettings,
  locator: LocatorTrack | null = null
): {
  runtime: Pick<ParticleRuntimeOptions, 'fixedStep' | 'maxParticles' | 'molang' | 'world'>
  /**
   * `anchor` carries the emitter and belongs to this run alone. An effect
   * another one started runs from `fired`, as the simulator starts it.
   */
  instance(
    config: ParticleConfig,
    anchor: Object3D,
    fired?: FiredEffect | null
  ): ParticleEffectInstanceOptions
} {
  let now = 0
  return {
    runtime: {
      fixedStep: PARTICLE_STAGE_STEP,
      maxParticles: 1000,
      molang: {
        variable: { ...settings.variables },
        query: particleStageScenario(settings, () => now)
      },
      world: {
        ...(settings.block
          ? {
              getBlock: position =>
                settings.groundCollision && position[1] < 0
                  ? 'minecraft:stone'
                  : (settings.block ?? undefined)
            }
          : {}),
        // Never fully black, so an effect in the dark can still be judged.
        getLight: () => Math.max(0.1, settings.light / 15),
        ...(settings.groundCollision
          ? {
              isSolid: position => position[1] <= 0,
              resolveCollision: (from, to, radius) => {
                if (to[1] - radius >= 0 || from[1] - radius < 0) return null
                return { position: [to[0], radius, to[2]], normal: [0, 1, 0] }
              }
            }
          : {})
      }
    },
    instance(config, anchor, fired) {
      const start = fired?.start ?? 0
      const speed = particleMovementSpeed(settings.movement)
      const velocity: Vec3 = [0, 0, 0]
      const followed = settings.parentMode === 'locator' ? locator : null
      const stands = !speed && !followed
      let placed = false
      // Everything is a function of time, so seeks and replays repeat it exactly.
      const beforeStep = (seconds: number) => {
        const elapsed = seconds + start
        now = elapsed
        // A replay runs this for hundreds of steps in one frame.
        if (stands && placed) return
        placed = true
        anchor.scale.set(1, 1, 1)
        placeParticleActor(settings, elapsed, anchor)
        if (settings.parentMode === 'locator') {
          if (followed) {
            anchor.updateMatrix()
            anchor.matrix
              .multiply(followed.poseAt(elapsed))
              .decompose(anchor.position, anchor.quaternion, anchor.scale)
          }
          // Without an entity, a locator stands in at chest height.
          else anchor.position.y = BEDROCK_MODEL_UNITS_PER_BLOCK
        }
        if (speed) {
          const angle = (elapsed * speed) / MOVEMENT_RADIUS
          velocity[0] = -Math.sin(angle) * speed
          velocity[2] = Math.cos(angle) * speed
        }
      }
      beforeStep(0)
      const attachment: Pick<ParticleEffectInstanceOptions, 'attachment'> =
        settings.parentMode !== 'world' || speed > 0
          ? {
              attachment: {
                transform: anchor,
                mode: settings.parentMode === 'locator' ? 'locator' : 'actor',
                bounds: { min: [-0.5, 0, -0.5], max: [0.5, 2, 0.5] },
                velocity
              }
            }
          : {}
      if (fired) {
        const { position, seed, preEffectExpression, type } = fired.event
        const bound = type?.toLowerCase() === 'emitter_bound'
        const at = anchor.position
        return {
          retainOnCompletion: true,
          seed,
          preEffectExpression,
          beforeStep,
          eventPosition:
            position && bound
              ? [
                  position[0] - at.x / BEDROCK_MODEL_UNITS_PER_BLOCK,
                  position[1] - at.y / BEDROCK_MODEL_UNITS_PER_BLOCK,
                  position[2] - at.z / BEDROCK_MODEL_UNITS_PER_BLOCK
                ]
              : position,
          ...(bound ? attachment : {})
        }
      }
      return {
        playback: settings.loop && config.lifetimeMode === 'looping' ? 'looping' : 'once',
        retainOnCompletion: true,
        previewSpawner: {
          count: settings.spawnCount ?? undefined,
          interval: settings.spawnInterval ?? undefined
        },
        beforeStep,
        ...attachment
      }
    }
  }
}
