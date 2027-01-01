import { createEffect, createMemo, createSignal, onCleanup, untrack } from '@solidjs/signals'
import type { ParticlePreviewSettings } from '@salplabs/editor-particle'
import { Box3, Matrix4, type Object3D } from '@salplabs/scene'
import { createMissingAssets, missingGeometries } from '~/workbench/preview/missingAssets'
import type { ParticlePreviewContext } from '~/workbench/preview/previewContext'
import type { StageEntity } from '~/features/model/featureModelPreview'
import {
  PARTICLE_STAGE_STEP,
  particleStageScenario,
  placeParticleActor,
  type LocatorTrack
} from './particleStageScene'
import { createQuietRevision } from './quietRevision'

/** Slack for effect times that sum up steps. */
const EPSILON = 1e-6

/**
 * An entity's locator over time, recorded step by step as it is first asked
 * for, so the stage, its traces and every replay read the same positions.
 */
export function recordLocator(
  entity: Pick<StageEntity, 'run' | 'tick' | 'locator'>,
  name: string,
  settings: ParticlePreviewSettings
): LocatorTrack {
  let clock = 0
  const poses: Matrix4[] = []
  const record = () => {
    const locator = entity.locator(name)
    locator?.updateWorldMatrix(true, false)
    poses.push(locator ? locator.matrixWorld.clone() : new Matrix4())
  }
  entity.run(particleStageScenario(settings, () => clock))
  record()
  return {
    poseAt(seconds) {
      const index = Math.max(0, Math.floor(seconds / PARTICLE_STAGE_STEP + EPSILON))
      while (poses.length <= index) {
        clock += PARTICLE_STAGE_STEP
        entity.tick(PARTICLE_STAGE_STEP)
        record()
      }
      return poses[index]!
    }
  }
}

type Loaded = { path: string; shown: StageEntity; moving: StageEntity }

/**
 * The entity the effect is tested on: the real model beside the particles,
 * running the same scenario by the effect's clock.
 */
export function createParticleStageEntity(options: {
  context(): ParticlePreviewContext | null
  settings: ParticlePreviewSettings
}) {
  const { settings } = options
  const [loaded, setLoaded] = createSignal<Loaded | null>(null)
  const [problem, setProblem] = createSignal<string | null>(null)
  const missing = createMissingAssets()
  let generation = 0
  const release = (entity: Loaded | null) => {
    entity?.shown.object.removeFromParent()
    entity?.shown.dispose()
    entity?.moving.dispose()
  }

  async function load(path: string | null) {
    const token = ++generation
    release(untrack(loaded))
    setLoaded(null)
    setProblem(null)
    missing.clear()
    const context = options.context()
    if (!path) return
    const entities = context?.entities
    if (!context || !entities) {
      setProblem('Entities cannot be shown here.')
      return
    }
    try {
      const [{ createStageEntity }, { decodeImageBytes }, assets] = await Promise.all([
        import('~/features/model/featureModelPreview'),
        import('~/shared/image/imageCodec'),
        entities.requestModelAssets(path)
      ])
      const owner = assets.owners.find(entry => entry.path === path) ?? assets.owners[0]
      if (token !== generation) return
      const input = owner && {
        context: { ...context, requestLightningFind: entities.requestLightningFind },
        owner,
        decode: decodeImageBytes
      }
      const [shown, moving] = input
        ? await Promise.all([
            createStageEntity({ ...input, drawn: true, onMissing: missing.report }),
            createStageEntity({ ...input, drawn: false })
          ])
        : [null, null]
      if (token === generation && owner)
        missing.report('model', [...missingGeometries(owner), ...(shown?.missing ?? [])])
      if (!shown || !moving) {
        shown?.dispose()
        moving?.dispose()
        if (token === generation) setProblem('This entity has no model that can be shown.')
        return
      }
      const next = { path, shown, moving }
      if (token !== generation) return release(next)
      setLoaded(next)
    } catch (error) {
      if (token === generation)
        setProblem(error instanceof Error ? error.message : 'The entity could not be loaded.')
    }
  }
  // Another locator on the same entity needs no new model.
  const entityPath = createMemo(() => settings.entity?.path ?? null)
  createEffect(
    () => [entityPath(), options.context()] as const,
    ([path]) => void untrack(() => load(path))
  )
  // What was missing may be there now, such as in a vanilla release just installed.
  createEffect(
    createQuietRevision(options.context),
    () =>
      untrack(() => {
        if (missing.list().length) void load(entityPath())
      }),
    { defer: true }
  )
  onCleanup(() => {
    generation++
    release(untrack(loaded))
  })

  /** Every setting the entity's movement follows. */
  const situation = createMemo(() =>
    JSON.stringify([settings.movement, { ...settings.queries }, { ...settings.tracks }])
  )
  const locator = createMemo<LocatorTrack | null>(() => {
    const entity = loaded()
    const name = settings.entity?.locator
    situation()
    if (!entity || !name || settings.parentMode !== 'locator') return null
    return untrack(() => recordLocator(entity.moving, name, settings))
  })

  let shownRun: { entity: StageEntity; situation: string } | null = null
  let clock = 0
  /** Bring the shown entity to the effect's time and place it in `scene`. */
  function follow(scene: Object3D, seconds: number) {
    const entity = untrack(loaded)?.shown
    if (!entity) return
    if (entity.object.parent !== scene) scene.add(entity.object)
    const current = untrack(situation)
    if (
      shownRun?.entity !== entity ||
      shownRun.situation !== current ||
      seconds < clock - EPSILON
    ) {
      shownRun = { entity, situation: current }
      clock = 0
      entity.run(particleStageScenario(settings, () => clock))
    }
    while (clock + PARTICLE_STAGE_STEP <= seconds + EPSILON) {
      clock += PARTICLE_STAGE_STEP
      entity.tick(PARTICLE_STAGE_STEP)
    }
    placeParticleActor(settings, seconds, entity.object)
    entity.object.updateMatrixWorld(true)
  }

  return {
    locator,
    follow,
    problem,
    /** What the entity names and no file has. */
    missing: missing.list,
    loading: () => !!settings.entity && !loaded() && !problem(),
    locators: () => loaded()?.shown.locators ?? [],
    queries: () => loaded()?.shown.queries ?? [],
    /** Changes when another entity stands on the stage. */
    shown: () => loaded()?.path ?? null,
    /** The room the shown entity takes, in model units. */
    bounds() {
      const entity = untrack(loaded)?.shown
      return entity ? new Box3().setFromObject(entity.object) : null
    }
  }
}

export type ParticleStageEntity = ReturnType<typeof createParticleStageEntity>
