import { createEffect, untrack } from '@solidjs/signals'
import { BEDROCK_MODEL_UNITS_PER_BLOCK } from '@salplabs/particle-renderer/core'
import type { ParticleBounds } from '@salplabs/particle-renderer'
import type { ParticlePreviewSettings } from '../types'
import { covering, type createParticleParts } from './particleParts'
import type { ParticleStageEntity } from './particleStageEntity'
import type { ParticleTraces } from './particleTraces'
import type { ParticleTransport } from './particleTransport'

/** What was on the stage when the camera was last framed. */
export type FramedStage = {
  movement: string
  shown: string | null
  linkedBounds: boolean
  /** The chosen entity when the tab was left, even if it was not shown. */
  entity?: string | null
}

export function createParticleFraming({
  path,
  viewState,
  loading,
  transport,
  rootTraces,
  parts,
  entity,
  previewSettings,
  selection
}: {
  path(): string
  viewState(): { camera?: { path: string }; framed?: FramedStage } | null
  loading(): boolean
  transport: Pick<ParticleTransport, 'preview' | 'ready'>
  rootTraces: Pick<ParticleTraces, 'effect'>
  parts: Pick<ReturnType<typeof createParticleParts>, 'bounds' | 'settled'>
  entity: Pick<ParticleStageEntity, 'bounds' | 'shown' | 'loading'>
  previewSettings: Pick<ParticlePreviewSettings, 'movement' | 'entity'>
  selection: ParticleTraces['life']
}) {
  /** Everything the effect covers over its run, so the view does not depend on the moment. */
  const frame = () =>
    transport
      .preview()
      ?.frameAll(
        covering(rootTraces.effect()?.bounds ?? null, parts.bounds()) ?? undefined,
        entity.bounds()
      )
  /** The picked particle's whole path, or everything while none is picked. */
  const frameSelection = () => {
    const path = selection()
    if (!path?.points.length) return frame()
    transport.preview()?.frameAll(
      path.points.reduce<ParticleBounds | null>((box, { position, size }) => {
        const reach = Math.max(...size) * BEDROCK_MODEL_UNITS_PER_BLOCK
        return covering(box, {
          min: position.map(value => value - reach) as ParticleBounds['min'],
          max: position.map(value => value + reach) as ParticleBounds['max']
        })
      }, null) ?? undefined
    )
  }
  // An effect opens filling the stage, however small or large it is. A moving
  // emitter covers more ground and an entity takes room, so both frame again.
  let framed: FramedStage | null = null
  let framedPath: string | null = null
  // A tab that comes back keeps its camera while the entity and the linked
  // effects it was framed with load again.
  let returning = false
  const savedView = () => {
    const saved = viewState()
    return saved?.camera?.path === path() ? saved : null
  }
  const hasCamera = () => (framed && framedPath === path()) || savedView() !== null
  const entityPath = () => previewSettings.entity?.path ?? null
  createEffect(
    () =>
      [
        transport.ready(),
        rootTraces.effect(),
        previewSettings.movement,
        entity.shown(),
        !!parts.bounds(),
        entityPath(),
        !loading() && !entity.loading() && parts.settled()
      ] as const,
    ([ready, traced, movement, shown, linkedBounds, wanted, isSettled]) =>
      untrack(() => {
        if (!ready || !traced || traced.movement !== movement) return
        if (framedPath !== path()) {
          framedPath = path()
          framed = savedView()?.framed ?? null
          returning = framed !== null
        }
        const stage = { movement: JSON.stringify(movement), shown, linkedBounds }
        const isSame =
          framed?.movement === stage.movement &&
          framed.shown === shown &&
          framed.linkedBounds === linkedBounds
        if (returning && framed?.movement === stage.movement && framed.entity === wanted) {
          // What cannot come back, such as a deleted entity, leaves the camera alone too.
          if (!isSame && isSettled) framed = stage
          returning = !isSame && !isSettled
          return
        }
        returning = false
        if (isSame) return
        framed = stage
        frame()
      })
  )

  return {
    frame,
    frameSelection,
    hasCamera,
    snapshot: () =>
      framed && framedPath === path() ? { framed: { ...framed, entity: entityPath() } } : null
  }
}
